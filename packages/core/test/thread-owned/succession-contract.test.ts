/**
 * WO-03 固定回归：Session succession 原子协议。
 *
 * 覆盖必须保持的边界：候选身份、冻结、准备、就绪、提交、失败、重开收口；
 * 旧 head 提交前保留但冻结新决策；交接期间输入守恒；禁止裸 head 事件绕过
 * 协议；历史 head 不可复活；旧 Session 不得在新位置消费；迟到失败不影响
 * 后次尝试；连续接续只有一个 head；磁盘、快照与重放一致。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ThreadEventStore,
  commitThreadEvent,
  planSuccessionSettlementAfterReopen,
  rebuildFrameworkControlProjection,
  settleSuccessionAfterReopen,
  validateCommittedPrefix,
} from '../../src/core/thread-owned/index.js';
import type {
  EventEnvelope,
  FrameworkControlProjection,
  ThreadEventCommitRequest,
  ThreadEventCommitResult,
} from '../../src/core/thread-owned/index.js';
import {
  THREAD_A,
  headAdvanced,
  inputAccepted,
  inputConsumed,
  oracleProjection,
  successionFailed,
  successionRequested,
  successorPrepared,
  successorReady,
  threadArchived,
  threadCreated,
} from './helpers.js';

const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-thread-succession-'));
  roots.push(root);
  return root;
}

function commitOk(prefix: readonly EventEnvelope[], request: ThreadEventCommitRequest) {
  const before = structuredClone(prefix);
  const result = commitThreadEvent(prefix, request);
  expect(result.status).toBe('committed');
  if (result.status !== 'committed') {
    throw new Error(
      `expected committed, got ${result.status} (${'reason' in result ? result.reason : ''})`,
    );
  }
  expect(prefix).toEqual(before);
  return result;
}

function rejected(result: ThreadEventCommitResult) {
  expect(result.status).toBe('rejected');
  if (result.status !== 'rejected') {
    throw new Error(`expected rejected, got ${result.status}`);
  }
  return result;
}

function duplicate(result: ThreadEventCommitResult) {
  expect(result.status).toBe('duplicate');
  if (result.status !== 'duplicate') {
    throw new Error(`expected duplicate, got ${result.status}`);
  }
  return result;
}

async function storeCommitted(promise: Promise<ThreadEventCommitResult>) {
  const result = await promise;
  expect(result.status).toBe('committed');
  if (result.status !== 'committed') {
    throw new Error(
      `expected committed, got ${result.status} (${'reason' in result ? result.reason : ''})`,
    );
  }
  return result;
}

async function listEventFiles(store: ThreadEventStore): Promise<string[]> {
  try {
    return (await readdir(store.layoutFor(THREAD_A).eventsDir)).sort(
      (left, right) => Number.parseInt(left, 10) - Number.parseInt(right, 10),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function request(
  store: ThreadEventStore,
  input: {
    readonly expectedPosition: number;
    readonly successionId: string;
    readonly candidateSessionId: string;
    readonly tag: string;
  },
) {
  return storeCommitted(
    store.commit(
      successionRequested({
        threadId: THREAD_A,
        expectedPosition: input.expectedPosition,
        idempotencyKey: `k-${input.tag}`,
        eventId: `e-${input.tag}`,
        cause: 'succession',
        successionId: input.successionId,
        candidateSessionId: input.candidateSessionId,
      }),
    ),
  );
}

async function ready(
  store: ThreadEventStore,
  input: {
    readonly expectedPosition: number;
    readonly successionId: string;
    readonly candidateSessionId: string;
    readonly tag: string;
    readonly prepare?: boolean;
  },
) {
  let position = input.expectedPosition;
  let last: Awaited<ReturnType<typeof storeCommitted>> | null = null;
  if (input.prepare) {
    last = await storeCommitted(
      store.commit(
        successorPrepared({
          threadId: THREAD_A,
          expectedPosition: position,
          idempotencyKey: `k-prep-${input.tag}`,
          eventId: `e-prep-${input.tag}`,
          cause: 'succession',
          successionId: input.successionId,
          candidateSessionId: input.candidateSessionId,
        }),
      ),
    );
    position += 1;
  }
  last = await storeCommitted(
    store.commit(
      successorReady({
        threadId: THREAD_A,
        expectedPosition: position,
        idempotencyKey: `k-ready-${input.tag}`,
        eventId: `e-ready-${input.tag}`,
        cause: 'succession',
        successionId: input.successionId,
        candidateSessionId: input.candidateSessionId,
      }),
    ),
  );
  return { result: last, nextPosition: position + 1 };
}

async function advance(
  store: ThreadEventStore,
  input: {
    readonly expectedPosition: number;
    readonly successionId: string;
    readonly fromSessionId: string;
    readonly toSessionId: string;
    readonly tag: string;
  },
) {
  return storeCommitted(
    store.commit(
      headAdvanced({
        threadId: THREAD_A,
        expectedPosition: input.expectedPosition,
        idempotencyKey: `k-advance-${input.tag}`,
        eventId: `e-advance-${input.tag}`,
        cause: 'succession',
        successionId: input.successionId,
        fromSessionId: input.fromSessionId,
        toSessionId: input.toSessionId,
      }),
    ),
  );
}

function expectProjectionConsistent(
  actual: FrameworkControlProjection,
  prefix: readonly EventEnvelope[],
): void {
  const oracle = oracleProjection(prefix);
  expect(actual).toEqual(oracle);
  expect(actual).toEqual(rebuildFrameworkControlProjection(prefix));
  const validation = validateCommittedPrefix(prefix);
  expect(validation).toEqual({ valid: true, threadId: THREAD_A, projection: oracle });
}

describe('thread-owned session succession contract (WO-03)', () => {
  it('freezes the old head, accepts inputs during handoff and commits head only from ready', () => {
    const created = commitOk([], threadCreated({ initialSessionId: 's0', generation: 2 }));
    let prefix: EventEnvelope[] = [created.fact];

    const requested = commitOk(
      prefix,
      successionRequested({
        expectedPosition: 2,
        idempotencyKey: 'k-req-1',
        eventId: 'e-req-1',
        cause: 'succession',
        successionId: 'succ-1',
        candidateSessionId: 's1',
      }),
    );
    prefix = [...prefix, requested.fact];
    expect(requested.projection).toMatchObject({
      headSessionId: 's0',
      headFrozen: true,
      authority: null,
      succession: {
        successionId: 'succ-1',
        candidateSessionId: 's1',
        phase: 'preparing',
      },
      historicalSessionIds: [],
      pendingInputIds: [],
    });
    expectProjectionConsistent(requested.projection, prefix);

    // 交接期间新输入仍可进入同一 Thread Inbox。
    const in1 = commitOk(
      prefix,
      inputAccepted({
        expectedPosition: 3,
        idempotencyKey: 'k-in-1',
        eventId: 'e-in-1',
        cause: 'input',
        inputId: 'in-1',
      }),
    );
    prefix = [...prefix, in1.fact];
    expect(in1.projection.pendingInputIds).toEqual(['in-1']);

    // 旧 head 的新决策被冻结：准备阶段不得消费输入。
    const frozenConsume = rejected(
      commitThreadEvent(
        prefix,
        inputConsumed({
          expectedPosition: 4,
          idempotencyKey: 'k-consume-frozen',
          eventId: 'e-consume-frozen',
          cause: 'consume',
          inputId: 'in-1',
          sessionId: 's0',
        }),
      ),
    );
    expect(frozenConsume.reason).toBe('succession_active');
    expect(prefix).toHaveLength(3);

    // 未就绪提交被拒绝，旧 head 保持不变。
    const unready = rejected(
      commitThreadEvent(
        prefix,
        headAdvanced({
          expectedPosition: 4,
          idempotencyKey: 'k-advance-unready',
          eventId: 'e-advance-unready',
          cause: 'succession',
          successionId: 'succ-1',
          fromSessionId: 's0',
          toSessionId: 's1',
        }),
      ),
    );
    expect(unready.reason).toBe('succession_not_ready');
    expect(prefix).toHaveLength(3);

    // 准备阶段是显式中间状态，候选身份仍匹配。
    const prepared = commitOk(
      prefix,
      successorPrepared({
        expectedPosition: 4,
        idempotencyKey: 'k-prep-1',
        eventId: 'e-prep-1',
        cause: 'succession',
        successionId: 'succ-1',
        candidateSessionId: 's1',
      }),
    );
    prefix = [...prefix, prepared.fact];
    expect(prepared.projection.succession?.phase).toBe('prepared');

    const in2 = commitOk(
      prefix,
      inputAccepted({
        expectedPosition: 5,
        idempotencyKey: 'k-in-2',
        eventId: 'e-in-2',
        cause: 'input',
        inputId: 'in-2',
      }),
    );
    prefix = [...prefix, in2.fact];
    expect(in2.projection.pendingInputIds).toEqual(['in-1', 'in-2']);

    const readyResult = commitOk(
      prefix,
      successorReady({
        expectedPosition: 6,
        idempotencyKey: 'k-ready-1',
        eventId: 'e-ready-1',
        cause: 'succession',
        successionId: 'succ-1',
        candidateSessionId: 's1',
      }),
    );
    prefix = [...prefix, readyResult.fact];
    expect(readyResult.projection.succession?.phase).toBe('ready');
    expect(readyResult.projection.pendingInputIds).toEqual(['in-1', 'in-2']);
    expect(readyResult.projection.headSessionId).toBe('s0');

    // 就绪后仍冻结，旧 Session 仍不能消费。
    expect(
      rejected(
        commitThreadEvent(
          prefix,
          inputConsumed({
            expectedPosition: 7,
            idempotencyKey: 'k-consume-ready',
            eventId: 'e-consume-ready',
            cause: 'consume',
            inputId: 'in-1',
            sessionId: 's0',
          }),
        ),
      ).reason,
    ).toBe('succession_active');

    // 身份或来源不匹配不能提交 head。
    for (const badRequest of [
      headAdvanced({
        expectedPosition: 7,
        idempotencyKey: 'k-bad-succession',
        eventId: 'e-bad-succession',
        cause: 'succession',
        successionId: 'succ-other',
        fromSessionId: 's0',
        toSessionId: 's1',
      }),
      headAdvanced({
        expectedPosition: 7,
        idempotencyKey: 'k-bad-from',
        eventId: 'e-bad-from',
        cause: 'succession',
        successionId: 'succ-1',
        fromSessionId: 's9',
        toSessionId: 's1',
      }),
      headAdvanced({
        expectedPosition: 7,
        idempotencyKey: 'k-bad-to',
        eventId: 'e-bad-to',
        cause: 'succession',
        successionId: 'succ-1',
        fromSessionId: 's0',
        toSessionId: 's2',
      }),
    ]) {
      expect(rejected(commitThreadEvent(prefix, badRequest)).reason).toBe('succession_mismatch');
    }

    const advanced = commitOk(
      prefix,
      headAdvanced({
        expectedPosition: 7,
        idempotencyKey: 'k-advance-1',
        eventId: 'e-advance-1',
        cause: 'succession',
        successionId: 'succ-1',
        fromSessionId: 's0',
        toSessionId: 's1',
      }),
    );
    prefix = [...prefix, advanced.fact];
    expect(advanced.projection).toMatchObject({
      headSessionId: 's1',
      headFrozen: false,
      authority: { threadId: THREAD_A, sessionId: 's1', generation: 2 },
      succession: null,
      historicalSessionIds: ['s0'],
      pendingInputIds: ['in-1', 'in-2'],
    });
    expectProjectionConsistent(advanced.projection, prefix);

    // 旧 Session 在新位置消费被拒绝；新 head 消费成功。
    expect(
      rejected(
        commitThreadEvent(
          prefix,
          inputConsumed({
            expectedPosition: 8,
            idempotencyKey: 'k-consume-old',
            eventId: 'e-consume-old',
            cause: 'consume',
            inputId: 'in-1',
            sessionId: 's0',
          }),
        ),
      ).reason,
    ).toBe('session_not_authority');
    expect(prefix).toHaveLength(7);

    const consumed = commitOk(
      prefix,
      inputConsumed({
        expectedPosition: 8,
        idempotencyKey: 'k-consume-new',
        eventId: 'e-consume-new',
        cause: 'consume',
        inputId: 'in-1',
        sessionId: 's1',
      }),
    );
    prefix = [...prefix, consumed.fact];
    expect(consumed.projection.pendingInputIds).toEqual(['in-2']);
    expectProjectionConsistent(consumed.projection, prefix);

    // 历史 head 不可复活为候选，也不能回到 head。
    expect(
      rejected(
        commitThreadEvent(
          prefix,
          successionRequested({
            expectedPosition: 9,
            idempotencyKey: 'k-resurrect-s0',
            eventId: 'e-resurrect-s0',
            cause: 'succession',
            successionId: 'succ-resurrect',
            candidateSessionId: 's0',
          }),
        ),
      ).reason,
    ).toBe('session_history_conflict');
    expect(
      rejected(
        commitThreadEvent(
          prefix,
          successionRequested({
            expectedPosition: 9,
            idempotencyKey: 'k-candidate-head',
            eventId: 'e-candidate-head',
            cause: 'succession',
            successionId: 'succ-head',
            candidateSessionId: 's1',
          }),
        ),
      ).reason,
    ).toBe('session_history_conflict');

    // 裸 head 事件不是受支持事件类型，不能绕过接续协议。
    const bareHead = {
      threadId: THREAD_A,
      expectedPosition: 9,
      idempotencyKey: 'k-bare-head',
      eventId: 'e-bare-head',
      cause: 'bypass',
      kind: 'session.head.committed',
      payload: { sessionId: 's9' },
    } as unknown as ThreadEventCommitRequest;
    expect(rejected(commitThreadEvent(prefix, bareHead)).reason).toBe('invalid_event');
  });

  it('isolates failed candidates, allows retry and ignores late or duplicate failures', () => {
    const created = commitOk([], threadCreated({ initialSessionId: 's0', generation: 4 }));
    let prefix: EventEnvelope[] = [created.fact];

    const req1 = commitOk(
      prefix,
      successionRequested({
        expectedPosition: 2,
        idempotencyKey: 'k-req-a',
        eventId: 'e-req-a',
        cause: 'succession',
        successionId: 'succ-a',
        candidateSessionId: 's1',
      }),
    );
    prefix = [...prefix, req1.fact];
    const in1 = commitOk(
      prefix,
      inputAccepted({
        expectedPosition: 3,
        idempotencyKey: 'k-in-1',
        eventId: 'e-in-1',
        cause: 'input',
        inputId: 'in-1',
      }),
    );
    prefix = [...prefix, in1.fact];
    const ready1 = commitOk(
      prefix,
      successorReady({
        expectedPosition: 4,
        idempotencyKey: 'k-ready-a',
        eventId: 'e-ready-a',
        cause: 'succession',
        successionId: 'succ-a',
        candidateSessionId: 's1',
      }),
    );
    prefix = [...prefix, ready1.fact];

    const failed = commitOk(
      prefix,
      successionFailed({
        expectedPosition: 5,
        idempotencyKey: 'k-fail-a',
        eventId: 'e-fail-a',
        cause: 'succession',
        successionId: 'succ-a',
        candidateSessionId: 's1',
        reason: 'validation-failed',
      }),
    );
    prefix = [...prefix, failed.fact];
    expect(failed.projection).toMatchObject({
      headSessionId: 's0',
      headFrozen: false,
      authority: { threadId: THREAD_A, sessionId: 's0', generation: 4 },
      succession: null,
      historicalSessionIds: [],
      pendingInputIds: ['in-1'],
    });
    expectProjectionConsistent(failed.projection, prefix);

    // 旧 head 恢复执行权，可消费输入；失败候选未进入历史。
    const consumed = commitOk(
      prefix,
      inputConsumed({
        expectedPosition: 6,
        idempotencyKey: 'k-consume-1',
        eventId: 'e-consume-1',
        cause: 'consume',
        inputId: 'in-1',
        sessionId: 's0',
      }),
    );
    prefix = [...prefix, consumed.fact];
    expect(consumed.projection.pendingInputIds).toEqual([]);

    // 迟到失败（无活动尝试）不影响当前状态。
    expect(
      rejected(
        commitThreadEvent(
          prefix,
          successionFailed({
            expectedPosition: 7,
            idempotencyKey: 'k-late-a-1',
            eventId: 'e-late-a-1',
            cause: 'succession',
            successionId: 'succ-a',
            candidateSessionId: 's1',
            reason: 'late',
          }),
        ),
      ).reason,
    ).toBe('succession_not_active');

    // 失败候选可以以新的 attempt 身份重试。
    const req2 = commitOk(
      prefix,
      successionRequested({
        expectedPosition: 7,
        idempotencyKey: 'k-req-b',
        eventId: 'e-req-b',
        cause: 'succession',
        successionId: 'succ-b',
        candidateSessionId: 's1',
      }),
    );
    prefix = [...prefix, req2.fact];
    const ready2 = commitOk(
      prefix,
      successorReady({
        expectedPosition: 8,
        idempotencyKey: 'k-ready-b',
        eventId: 'e-ready-b',
        cause: 'succession',
        successionId: 'succ-b',
        candidateSessionId: 's1',
      }),
    );
    prefix = [...prefix, ready2.fact];

    // 旧 attempt 的迟到失败不能影响新 attempt。
    expect(
      rejected(
        commitThreadEvent(
          prefix,
          successionFailed({
            expectedPosition: 9,
            idempotencyKey: 'k-late-a-2',
            eventId: 'e-late-a-2',
            cause: 'succession',
            successionId: 'succ-a',
            candidateSessionId: 's1',
            reason: 'late',
          }),
        ),
      ).reason,
    ).toBe('succession_mismatch');
    expect(prefix).toHaveLength(8);
    expect(commitThreadEvent(prefix, successorReady({
      expectedPosition: 9,
      idempotencyKey: 'k-ready-b-dup',
      eventId: 'e-ready-b-dup',
      cause: 'succession',
      successionId: 'succ-b',
      candidateSessionId: 's1',
    }))).toMatchObject({ status: 'rejected', reason: 'succession_phase_conflict' });

    const advanceRequest = headAdvanced({
      expectedPosition: 9,
      idempotencyKey: 'k-advance-b',
      eventId: 'e-advance-b',
      cause: 'succession',
      successionId: 'succ-b',
      fromSessionId: 's0',
      toSessionId: 's1',
    });
    const advanced = commitOk(prefix, advanceRequest);
    prefix = [...prefix, advanced.fact];
    expect(advanced.projection.headSessionId).toBe('s1');
    expect(advanced.projection.historicalSessionIds).toEqual(['s0']);

    // 重复提交返回 duplicate，不追加第二份事实、不重复写历史。
    const replay = duplicate(
      commitThreadEvent(prefix, {
        ...advanceRequest,
        eventId: 'e-advance-b-retry',
        expectedPosition: 1,
      } as ThreadEventCommitRequest),
    );
    expect(replay.fact).toEqual(advanced.fact);
    expect(replay.projection).toEqual(advanced.projection);
    expect(replay.projection.historicalSessionIds).toEqual(['s0']);

    // 提交后的迟到失败也被拒绝，不改变新 head。
    expect(
      rejected(
        commitThreadEvent(
          prefix,
          successionFailed({
            expectedPosition: 10,
            idempotencyKey: 'k-late-b',
            eventId: 'e-late-b',
            cause: 'succession',
            successionId: 'succ-b',
            candidateSessionId: 's1',
            reason: 'late-after-commit',
          }),
        ),
      ).reason,
    ).toBe('succession_not_active');
    expectProjectionConsistent(advanced.projection, prefix);

    // 同一幂等键不同内容仍是冲突。
    expect(
      commitThreadEvent(prefix, {
        ...advanceRequest,
        eventId: 'e-advance-b-conflict',
        expectedPosition: 9,
        payload: { successionId: 'succ-b', fromSessionId: 's0', toSessionId: 's2' },
      } as ThreadEventCommitRequest),
    ).toMatchObject({ status: 'rejected', reason: 'idempotency_conflict' });
  });

  it('settles pending succession after reopen, conserves inputs and keeps disk/snapshot replay consistent', async () => {
    const root = await freshRoot();
    const store = new ThreadEventStore({ rootDir: root });
    await storeCommitted(
      store.commit(
        threadCreated({
          threadId: THREAD_A,
          expectedPosition: 1,
          idempotencyKey: 'k-create',
          eventId: 'e-create',
          initialSessionId: 's0',
          generation: 7,
        }),
      ),
    );
    await storeCommitted(
      store.commit(
        inputAccepted({
          threadId: THREAD_A,
          expectedPosition: 2,
          idempotencyKey: 'k-in-1',
          eventId: 'e-in-1',
          cause: 'input',
          inputId: 'in-1',
        }),
      ),
    );
    await request(store, {
      expectedPosition: 3,
      successionId: 'succ-reopen',
      candidateSessionId: 's1',
      tag: 'reopen-req',
    });
    const readyResult = await ready(store, {
      expectedPosition: 4,
      successionId: 'succ-reopen',
      candidateSessionId: 's1',
      tag: 'reopen',
      prepare: true,
    });
    await storeCommitted(
      store.commit(
        inputAccepted({
          threadId: THREAD_A,
          expectedPosition: readyResult.nextPosition,
          idempotencyKey: 'k-in-2',
          eventId: 'e-in-2',
          cause: 'input',
          inputId: 'in-2',
        }),
      ),
    );

    // 模拟重开：新实例只从已提交事实恢复，快照显示未收口候选。
    const reopened = new ThreadEventStore({ rootDir: root });
    const prefixBefore = await reopened.readCommittedPrefix(THREAD_A);
    expect(prefixBefore).toHaveLength(6);
    const recovered = await reopened.recoverProjection(THREAD_A);
    expect(recovered.projection).toMatchObject({
      headSessionId: 's0',
      headFrozen: true,
      authority: null,
      succession: {
        successionId: 'succ-reopen',
        candidateSessionId: 's1',
        phase: 'ready',
      },
      pendingInputIds: ['in-1', 'in-2'],
    });
    expectProjectionConsistent(recovered.projection, prefixBefore);

    // 纯函数规划与 store 收口一致。
    const plan = planSuccessionSettlementAfterReopen(prefixBefore, {
      eventId: 'e-settle-plan',
      idempotencyKey: 'k-settle-plan',
      cause: 'reopen',
    });
    expect(plan.status).toBe('settle');
    if (plan.status === 'settle') {
      expect(plan.request).toMatchObject({
        expectedPosition: 7,
        kind: 'succession.failed',
        payload: {
          successionId: 'succ-reopen',
          candidateSessionId: 's1',
          reason: 'reopened',
        },
      });
    }

    // 丢弃缓存后零起点重建，仍得到同一未收口投影。
    await unlink(reopened.layoutFor(THREAD_A).snapshotFile);
    const rebuilt = await reopened.recoverProjection(THREAD_A);
    expect(rebuilt.source).toBe('rebuild');
    expect(rebuilt.snapshotStatus).toBe('missing');
    expectProjectionConsistent(rebuilt.projection, prefixBefore);

    const settled = await reopened.settleSuccessionAfterReopen(THREAD_A, {
      eventId: 'e-settle',
      idempotencyKey: 'k-settle',
      cause: 'reopen',
      reason: 'runtime-reopened',
    });
    expect(settled.status).toBe('committed');
    if (settled.status !== 'committed') {
      throw new Error(`expected committed settlement, got ${settled.status}`);
    }
    expect(settled.fact).toMatchObject({
      position: 7,
      kind: 'succession.failed',
      payload: {
        successionId: 'succ-reopen',
        candidateSessionId: 's1',
        reason: 'runtime-reopened',
      },
    });
    expect(settled.projection).toMatchObject({
      headSessionId: 's0',
      headFrozen: false,
      authority: { threadId: THREAD_A, sessionId: 's0', generation: 7 },
      succession: null,
      historicalSessionIds: [],
      pendingInputIds: ['in-1', 'in-2'],
    });
    const prefixAfter = await reopened.readCommittedPrefix(THREAD_A);
    expect(prefixAfter).toHaveLength(7);
    expectProjectionConsistent(settled.projection, prefixAfter);
    expect(await listEventFiles(reopened)).toEqual([
      '1.json',
      '2.json',
      '3.json',
      '4.json',
      '5.json',
      '6.json',
      '7.json',
    ]);

    // 收口后旧 head 恢复执行权并可消费原 Inbox；再次收口是 no-op。
    const secondSettle = await reopened.settleSuccessionAfterReopen(THREAD_A, {
      eventId: 'e-settle-again',
      idempotencyKey: 'k-settle-again',
      cause: 'reopen',
    });
    expect(secondSettle.status).toBe('no_pending_succession');
    if (secondSettle.status === 'no_pending_succession') {
      expect(secondSettle.projection).toEqual(settled.projection);
    }
    const consumed = await storeCommitted(
      reopened.commit(
        inputConsumed({
          threadId: THREAD_A,
          expectedPosition: 8,
          idempotencyKey: 'k-consume-after-settle',
          eventId: 'e-consume-after-settle',
          cause: 'consume',
          inputId: 'in-1',
          sessionId: 's0',
        }),
      ),
    );
    expect(consumed.projection.pendingInputIds).toEqual(['in-2']);
    const finalPrefix = await reopened.readCommittedPrefix(THREAD_A);
    expectProjectionConsistent(await reopened.readProjection(THREAD_A), finalPrefix);
    expect(await reopened.readProjection(THREAD_A)).toEqual(oracleProjection(finalPrefix));

    // 新 attempt 开始后，用旧 attempt 身份收口会被拒绝且不影响新尝试。
    await request(reopened, {
      expectedPosition: finalPrefix.length + 1,
      successionId: 'succ-next',
      candidateSessionId: 's2',
      tag: 'next-after-settle',
    });
    const staleSettle = await reopened.settleSuccessionAfterReopen(THREAD_A, {
      eventId: 'e-settle-stale',
      idempotencyKey: 'k-settle-stale',
      cause: 'reopen',
      successionId: 'succ-reopen',
    });
    expect(staleSettle).toMatchObject({ status: 'rejected', reason: 'succession_mismatch' });
    const afterStale = await reopened.readProjection(THREAD_A);
    expect(afterStale.succession?.successionId).toBe('succ-next');
    expect(afterStale.headFrozen).toBe(true);

    // 提交后崩溃（head advanced 已发布）：重开收口是 no-op，新 head 生效。
    const committedRoot = await freshRoot();
    const committedStore = new ThreadEventStore({ rootDir: committedRoot });
    await storeCommitted(
      committedStore.commit(
        threadCreated({
          threadId: THREAD_A,
          expectedPosition: 1,
          idempotencyKey: 'k-c-create',
          eventId: 'e-c-create',
          initialSessionId: 's0',
          generation: 9,
        }),
      ),
    );
    await request(committedStore, {
      expectedPosition: 2,
      successionId: 'succ-committed',
      candidateSessionId: 's1',
      tag: 'committed-req',
    });
    const committedReady = await ready(committedStore, {
      expectedPosition: 3,
      successionId: 'succ-committed',
      candidateSessionId: 's1',
      tag: 'committed',
    });
    await advance(committedStore, {
      expectedPosition: committedReady.nextPosition,
      successionId: 'succ-committed',
      fromSessionId: 's0',
      toSessionId: 's1',
      tag: 'committed',
    });
    const committedReopen = new ThreadEventStore({ rootDir: committedRoot });
    const committedProjection = await committedReopen.readProjection(THREAD_A);
    expect(committedProjection.headSessionId).toBe('s1');
    expect(committedProjection.headFrozen).toBe(false);
    const noop = await committedReopen.settleSuccessionAfterReopen(THREAD_A, {
      eventId: 'e-noop',
      idempotencyKey: 'k-noop',
      cause: 'reopen',
    });
    expect(noop.status).toBe('no_pending_succession');
    if (noop.status === 'no_pending_succession') {
      expect(noop.projection).toEqual(committedProjection);
    }
    expect(await listEventFiles(committedReopen)).toEqual([
      '1.json',
      '2.json',
      '3.json',
      '4.json',
    ]);

    // 纯函数收口与 store 收口同源。
    const pureSettled = settleSuccessionAfterReopen(prefixBefore, {
      eventId: 'e-pure-settle',
      idempotencyKey: 'k-pure-settle',
      cause: 'reopen',
    });
    expect(pureSettled.status).toBe('committed');
    if (pureSettled.status === 'committed') {
      expect(pureSettled.projection).toEqual(settled.projection);
    }
  });

  it('supports consecutive successions with a single head, unchanged runtime generation and input conservation', async () => {
    const root = await freshRoot();
    const store = new ThreadEventStore({ rootDir: root });
    const created = await storeCommitted(
      store.commit(
        threadCreated({
          threadId: THREAD_A,
          expectedPosition: 1,
          idempotencyKey: 'k-create',
          eventId: 'e-create',
          initialSessionId: 's0',
          generation: 5,
        }),
      ),
    );
    expect(created.projection.authority?.generation).toBe(5);
    await storeCommitted(
      store.commit(
        inputAccepted({
          threadId: THREAD_A,
          expectedPosition: 2,
          idempotencyKey: 'k-in-1',
          eventId: 'e-in-1',
          cause: 'input',
          inputId: 'in-1',
        }),
      ),
    );

    await request(store, {
      expectedPosition: 3,
      successionId: 'succ-1',
      candidateSessionId: 's1',
      tag: 'chain-req-1',
    });
    const in2 = await storeCommitted(
      store.commit(
        inputAccepted({
          threadId: THREAD_A,
          expectedPosition: 4,
          idempotencyKey: 'k-in-2',
          eventId: 'e-in-2',
          cause: 'input',
          inputId: 'in-2',
        }),
      ),
    );
    expect(in2.projection.pendingInputIds).toEqual(['in-1', 'in-2']);
    const ready1 = await ready(store, {
      expectedPosition: 5,
      successionId: 'succ-1',
      candidateSessionId: 's1',
      tag: 'chain-1',
      prepare: true,
    });
    const advance1 = await advance(store, {
      expectedPosition: ready1.nextPosition,
      successionId: 'succ-1',
      fromSessionId: 's0',
      toSessionId: 's1',
      tag: 'chain-1',
    });
    expect(advance1.projection).toMatchObject({
      headSessionId: 's1',
      headFrozen: false,
      authority: { threadId: THREAD_A, sessionId: 's1', generation: 5 },
      historicalSessionIds: ['s0'],
      pendingInputIds: ['in-1', 'in-2'],
    });

    expect(
      (
        await store.commit(
          inputConsumed({
            threadId: THREAD_A,
            expectedPosition: ready1.nextPosition + 1,
            idempotencyKey: 'k-old-consume',
            eventId: 'e-old-consume',
            cause: 'consume',
            inputId: 'in-1',
            sessionId: 's0',
          }),
        )
      ),
    ).toMatchObject({ status: 'rejected', reason: 'session_not_authority' });
    const consume1 = await storeCommitted(
      store.commit(
        inputConsumed({
          threadId: THREAD_A,
          expectedPosition: ready1.nextPosition + 1,
          idempotencyKey: 'k-consume-1',
          eventId: 'e-consume-1',
          cause: 'consume',
          inputId: 'in-1',
          sessionId: 's1',
        }),
      ),
    );
    expect(consume1.projection.pendingInputIds).toEqual(['in-2']);

    // 第二次连续接续。
    await request(store, {
      expectedPosition: ready1.nextPosition + 2,
      successionId: 'succ-2',
      candidateSessionId: 's2',
      tag: 'chain-req-2',
    });
    const in3 = await storeCommitted(
      store.commit(
        inputAccepted({
          threadId: THREAD_A,
          expectedPosition: ready1.nextPosition + 3,
          idempotencyKey: 'k-in-3',
          eventId: 'e-in-3',
          cause: 'input',
          inputId: 'in-3',
        }),
      ),
    );
    expect(in3.projection).toMatchObject({
      headSessionId: 's1',
      headFrozen: true,
      authority: null,
      pendingInputIds: ['in-2', 'in-3'],
    });
    const ready2 = await ready(store, {
      expectedPosition: ready1.nextPosition + 4,
      successionId: 'succ-2',
      candidateSessionId: 's2',
      tag: 'chain-2',
    });
    const advance2 = await advance(store, {
      expectedPosition: ready2.nextPosition,
      successionId: 'succ-2',
      fromSessionId: 's1',
      toSessionId: 's2',
      tag: 'chain-2',
    });
    expect(advance2.projection).toMatchObject({
      headSessionId: 's2',
      headFrozen: false,
      authority: { threadId: THREAD_A, sessionId: 's2', generation: 5 },
      succession: null,
      historicalSessionIds: ['s0', 's1'],
      pendingInputIds: ['in-2', 'in-3'],
    });

    // 历史 head s0/s1 不能在新位置消费。
    for (const oldSession of ['s0', 's1']) {
      expect(
        await store.commit(
          inputConsumed({
            threadId: THREAD_A,
            expectedPosition: ready2.nextPosition + 1,
            idempotencyKey: `k-old-${oldSession}`,
            eventId: `e-old-${oldSession}`,
            cause: 'consume',
            inputId: 'in-2',
            sessionId: oldSession,
          }),
        ),
      ).toMatchObject({ status: 'rejected', reason: 'session_not_authority' });
    }
    // 历史 head 不能复活为候选。
    expect(
      await store.commit(
        successionRequested({
          threadId: THREAD_A,
          expectedPosition: ready2.nextPosition + 1,
          idempotencyKey: 'k-resurrect',
          eventId: 'e-resurrect',
          cause: 'succession',
          successionId: 'succ-resurrect',
          candidateSessionId: 's0',
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'session_history_conflict' });

    const consume2 = await storeCommitted(
      store.commit(
        inputConsumed({
          threadId: THREAD_A,
          expectedPosition: ready2.nextPosition + 1,
          idempotencyKey: 'k-consume-2',
          eventId: 'e-consume-2',
          cause: 'consume',
          inputId: 'in-2',
          sessionId: 's2',
        }),
      ),
    );
    expect(consume2.projection.pendingInputIds).toEqual(['in-3']);
    expect(consume2.projection.historicalSessionIds).toEqual(['s0', 's1']);
    expect(consume2.projection.authority?.generation).toBe(5);

    // 磁盘事实、快照读取与零起点重建一致，且丢弃/损坏缓存后仍一致。
    const prefix = await store.readCommittedPrefix(THREAD_A);
    expect(prefix).toHaveLength(ready2.nextPosition + 1);
    expect(await listEventFiles(store)).toEqual(
      prefix.map((_, index) => `${index + 1}.json`),
    );
    expectProjectionConsistent(await store.readProjection(THREAD_A), prefix);
    const layout = store.layoutFor(THREAD_A);
    const snapshotText = await readFile(layout.snapshotFile, 'utf8');
    expect(JSON.parse(snapshotText)).toMatchObject({
      formatVersion: 3,
      state: {
        headSessionId: 's2',
        usedSuccessionIds: ['succ-1', 'succ-2'],
        historicalSessionIds: ['s0', 's1'],
        pendingInputIds: ['in-3'],
      },
    });
    await unlink(layout.snapshotFile);
    const rebuilt = await new ThreadEventStore({ rootDir: root }).recoverProjection(THREAD_A);
    expect(rebuilt.source).toBe('rebuild');
    expect(rebuilt.snapshotStatus).toBe('missing');
    expectProjectionConsistent(rebuilt.projection, prefix);
    expect(rebuilt.projection.headSessionId).toBe('s2');
    expect(rebuilt.projection.authority?.generation).toBe(5);
  });

  it('guarantees successionId is used once per thread while keeping original idempotency replay working', () => {
    const created = commitOk([], threadCreated({ initialSessionId: 's0', generation: 6 }));
    let prefix: EventEnvelope[] = [created.fact];

    const requestR = successionRequested({
      expectedPosition: 2,
      idempotencyKey: 'k-req-r',
      eventId: 'e-req-r',
      cause: 'succession',
      successionId: 'r',
      candidateSessionId: 's1',
    });
    const reqR = commitOk(prefix, requestR);
    prefix = [...prefix, reqR.fact];

    const failedR = commitOk(
      prefix,
      successionFailed({
        expectedPosition: 3,
        idempotencyKey: 'k-fail-r',
        eventId: 'e-fail-r',
        cause: 'succession',
        successionId: 'r',
        candidateSessionId: 's1',
        reason: 'probe-failed',
      }),
    );
    prefix = [...prefix, failedR.fact];
    expect(failedR.projection).toMatchObject({
      headSessionId: 's0',
      headFrozen: false,
      succession: null,
      historicalSessionIds: [],
    });

    // 结束后用新键重用同一 successionId：同候选与不同候选都拒绝。
    for (const candidateSessionId of ['s1', 's2']) {
      expect(
        rejected(
          commitThreadEvent(
            prefix,
            successionRequested({
              expectedPosition: 4,
              idempotencyKey: `k-reuse-${candidateSessionId}`,
              eventId: `e-reuse-${candidateSessionId}`,
              cause: 'succession',
              successionId: 'r',
              candidateSessionId,
            }),
          ),
        ).reason,
      ).toBe('succession_id_conflict');
    }

    // 迟到 ready/advance/failed 回执不得复活已结束尝试，也不得制造第二份事实。
    expect(
      rejected(
        commitThreadEvent(
          prefix,
          successorReady({
            expectedPosition: 4,
            idempotencyKey: 'k-late-ready-r',
            eventId: 'e-late-ready-r',
            cause: 'succession',
            successionId: 'r',
            candidateSessionId: 's1',
          }),
        ),
      ).reason,
    ).toBe('succession_not_active');
    expect(
      rejected(
        commitThreadEvent(
          prefix,
          headAdvanced({
            expectedPosition: 4,
            idempotencyKey: 'k-late-advance-r',
            eventId: 'e-late-advance-r',
            cause: 'succession',
            successionId: 'r',
            fromSessionId: 's0',
            toSessionId: 's1',
          }),
        ),
      ).reason,
    ).toBe('succession_not_active');
    expect(
      rejected(
        commitThreadEvent(
          prefix,
          successionFailed({
            expectedPosition: 4,
            idempotencyKey: 'k-late-fail-r',
            eventId: 'e-late-fail-r',
            cause: 'succession',
            successionId: 'r',
            candidateSessionId: 's1',
            reason: 'late',
          }),
        ),
      ).reason,
    ).toBe('succession_not_active');

    // 新 successionId 可以使用同一候选重试。
    const reqR2 = commitOk(
      prefix,
      successionRequested({
        expectedPosition: 4,
        idempotencyKey: 'k-req-r2',
        eventId: 'e-req-r2',
        cause: 'succession',
        successionId: 'r2',
        candidateSessionId: 's1',
      }),
    );
    prefix = [...prefix, reqR2.fact];
    expect(reqR2.projection.succession).toEqual({
      successionId: 'r2',
      candidateSessionId: 's1',
      phase: 'preparing',
    });

    // 活动新尝试存在时，旧尝试迟到回执是身份不匹配，不能影响新尝试。
    expect(
      rejected(
        commitThreadEvent(
          prefix,
          successorReady({
            expectedPosition: 5,
            idempotencyKey: 'k-late-ready-r2',
            eventId: 'e-late-ready-r2',
            cause: 'succession',
            successionId: 'r',
            candidateSessionId: 's1',
          }),
        ),
      ).reason,
    ).toBe('succession_mismatch');
    expect(
      rejected(
        commitThreadEvent(
          prefix,
          successionFailed({
            expectedPosition: 5,
            idempotencyKey: 'k-late-fail-r2',
            eventId: 'e-late-fail-r2',
            cause: 'succession',
            successionId: 'r',
            candidateSessionId: 's1',
            reason: 'late',
          }),
        ),
      ).reason,
    ).toBe('succession_mismatch');
    expect(
      rejected(
        commitThreadEvent(
          prefix,
          headAdvanced({
            expectedPosition: 5,
            idempotencyKey: 'k-late-advance-r2',
            eventId: 'e-late-advance-r2',
            cause: 'succession',
            successionId: 'r',
            fromSessionId: 's0',
            toSessionId: 's1',
          }),
        ),
      ).reason,
    ).toBe('succession_mismatch');

    // 同幂等键原请求保持幂等：即使尝试已失败、已有新活动尝试，仍返回原事实与当前投影。
    const replayOriginal = duplicate(
      commitThreadEvent(prefix, {
        ...requestR,
        eventId: 'e-req-r-retry',
        expectedPosition: 1,
      } as ThreadEventCommitRequest),
    );
    expect(replayOriginal.fact).toEqual(reqR.fact);
    expect(replayOriginal.projection).toEqual(reqR2.projection);
    expect(prefix).toHaveLength(4);
    expect(
      commitThreadEvent(prefix, {
        ...requestR,
        eventId: 'e-req-r-conflict',
        expectedPosition: 5,
        payload: { successionId: 'r', candidateSessionId: 's2' },
      } as ThreadEventCommitRequest),
    ).toMatchObject({ status: 'rejected', reason: 'idempotency_conflict' });

    const readyR2 = commitOk(
      prefix,
      successorReady({
        expectedPosition: 5,
        idempotencyKey: 'k-ready-r2',
        eventId: 'e-ready-r2',
        cause: 'succession',
        successionId: 'r2',
        candidateSessionId: 's1',
      }),
    );
    prefix = [...prefix, readyR2.fact];
    const advancedR2 = commitOk(
      prefix,
      headAdvanced({
        expectedPosition: 6,
        idempotencyKey: 'k-advance-r2',
        eventId: 'e-advance-r2',
        cause: 'succession',
        successionId: 'r2',
        fromSessionId: 's0',
        toSessionId: 's1',
      }),
    );
    prefix = [...prefix, advancedR2.fact];
    expect(advancedR2.projection.headSessionId).toBe('s1');
    expectProjectionConsistent(advancedR2.projection, prefix);

    // 已提交尝试的 successionId 同样不可重用，迟到 ready 也不能复活。
    for (const successionId of ['r', 'r2']) {
      expect(
        rejected(
          commitThreadEvent(
            prefix,
            successionRequested({
              expectedPosition: 7,
              idempotencyKey: `k-reuse-after-commit-${successionId}`,
              eventId: `e-reuse-after-commit-${successionId}`,
              cause: 'succession',
              successionId,
              candidateSessionId: 's2',
            }),
          ),
        ).reason,
      ).toBe('succession_id_conflict');
    }
    expect(
      rejected(
        commitThreadEvent(
          prefix,
          successorReady({
            expectedPosition: 7,
            idempotencyKey: 'k-late-ready-r2-after-commit',
            eventId: 'e-late-ready-r2-after-commit',
            cause: 'succession',
            successionId: 'r2',
            candidateSessionId: 's1',
          }),
        ),
      ).reason,
    ).toBe('succession_not_active');
    const replayAfterCommit = duplicate(
      commitThreadEvent(prefix, {
        ...requestR,
        eventId: 'e-req-r-retry-after-commit',
        expectedPosition: 1,
      } as ThreadEventCommitRequest),
    );
    expect(replayAfterCommit.fact).toEqual(reqR.fact);
    expect(replayAfterCommit.projection).toEqual(advancedR2.projection);
  });

  it('keeps used succession ids across reopen, stale snapshot tail and settlement', async () => {
    const root = await freshRoot();
    const store = new ThreadEventStore({ rootDir: root });
    const layout = store.layoutFor(THREAD_A);
    await storeCommitted(
      store.commit(
        threadCreated({
          threadId: THREAD_A,
          expectedPosition: 1,
          idempotencyKey: 'k-create',
          eventId: 'e-create',
          initialSessionId: 's0',
          generation: 8,
        }),
      ),
    );
    const requestR = successionRequested({
      threadId: THREAD_A,
      expectedPosition: 2,
      idempotencyKey: 'k-req-r',
      eventId: 'e-req-r',
      cause: 'succession',
      successionId: 'r',
      candidateSessionId: 's1',
    });
    const reqR = await storeCommitted(store.commit(requestR));
    const snapshotAtRequest = await readFile(layout.snapshotFile, 'utf8');
    await storeCommitted(
      store.commit(
        successionFailed({
          threadId: THREAD_A,
          expectedPosition: 3,
          idempotencyKey: 'k-fail-r',
          eventId: 'e-fail-r',
          cause: 'succession',
          successionId: 'r',
          candidateSessionId: 's1',
          reason: 'failed',
        }),
      ),
    );

    // 回退到 requested 后的快照，通过尾部重放重新得到已用 successionId。
    await writeFile(layout.snapshotFile, snapshotAtRequest, 'utf8');
    const staleRecovered = await store.recoverProjection(THREAD_A);
    expect(staleRecovered.source).toBe('snapshot-tail');
    expect(staleRecovered.snapshotStatus).toBe('hit');
    expect(staleRecovered.snapshotThrough).toBe(2);
    const prefixAfterFailure = await store.readCommittedPrefix(THREAD_A);
    expect(prefixAfterFailure).toHaveLength(3);
    expectProjectionConsistent(staleRecovered.projection, prefixAfterFailure);

    // 重开 + 快照尾部恢复后，已用 ID 仍拒绝新键重用（含不同候选）。
    const reopened = new ThreadEventStore({ rootDir: root });
    for (const candidateSessionId of ['s1', 's2']) {
      expect(
        await reopened.commit(
          successionRequested({
            threadId: THREAD_A,
            expectedPosition: 4,
            idempotencyKey: `k-stale-reuse-${candidateSessionId}`,
            eventId: `e-stale-reuse-${candidateSessionId}`,
            cause: 'succession',
            successionId: 'r',
            candidateSessionId,
          }),
        ),
      ).toMatchObject({ status: 'rejected', reason: 'succession_id_conflict' });
    }

    const reqR2 = await storeCommitted(
      reopened.commit(
        successionRequested({
          threadId: THREAD_A,
          expectedPosition: 4,
          idempotencyKey: 'k-req-r2',
          eventId: 'e-req-r2',
          cause: 'succession',
          successionId: 'r2',
          candidateSessionId: 's1',
        }),
      ),
    );
    const snapshotAtR2Active = await readFile(layout.snapshotFile, 'utf8');
    expect(JSON.parse(snapshotAtR2Active)).toMatchObject({
      formatVersion: 3,
      state: { usedSuccessionIds: ['r', 'r2'] },
    });

    // 同幂等键原请求跨新尝试仍为 duplicate，不追加事实。
    const replay = await reopened.commit({
      ...requestR,
      eventId: 'e-req-r-retry',
      expectedPosition: 1,
    } as ThreadEventCommitRequest);
    expect(replay.status).toBe('duplicate');
    if (replay.status === 'duplicate') {
      expect(replay.fact).toEqual(reqR.fact);
      expect(replay.projection).toEqual(reqR2.projection);
    }
    expect(await listEventFiles(reopened)).toEqual(['1.json', '2.json', '3.json', '4.json']);

    // 迟到 ready 不能匹配新尝试。
    expect(
      await reopened.commit(
        successorReady({
          threadId: THREAD_A,
          expectedPosition: 5,
          idempotencyKey: 'k-late-ready-r',
          eventId: 'e-late-ready-r',
          cause: 'succession',
          successionId: 'r',
          candidateSessionId: 's1',
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'succession_mismatch' });

    // 重开收口后 old attempt id 仍保持已使用，不能重新开启或复活。
    const settled = await reopened.settleSuccessionAfterReopen(THREAD_A, {
      eventId: 'e-settle-r2',
      idempotencyKey: 'k-settle-r2',
      cause: 'reopen',
      successionId: 'r2',
    });
    expect(settled.status).toBe('committed');
    if (settled.status !== 'committed') {
      throw new Error('expected settlement committed');
    }
    const settledProjection = settled.projection;
    expect(settledProjection).toMatchObject({
      headSessionId: 's0',
      headFrozen: false,
      succession: null,
    });
    for (const successionId of ['r', 'r2']) {
      expect(
        await reopened.commit(
          successionRequested({
            threadId: THREAD_A,
            expectedPosition: 6,
            idempotencyKey: `k-post-settle-reuse-${successionId}`,
            eventId: `e-post-settle-reuse-${successionId}`,
            cause: 'succession',
            successionId,
            candidateSessionId: 's2',
          }),
        ),
      ).toMatchObject({ status: 'rejected', reason: 'succession_id_conflict' });
    }
    const secondSettle = await reopened.settleSuccessionAfterReopen(THREAD_A, {
      eventId: 'e-settle-r2-again',
      idempotencyKey: 'k-settle-r2-again',
      cause: 'reopen',
      successionId: 'r2',
    });
    expect(secondSettle.status).toBe('no_pending_succession');
    expect(
      await reopened.commit(
        successorReady({
          threadId: THREAD_A,
          expectedPosition: 6,
          idempotencyKey: 'k-late-ready-r2-after-settle',
          eventId: 'e-late-ready-r2-after-settle',
          cause: 'succession',
          successionId: 'r2',
          candidateSessionId: 's1',
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'succession_not_active' });

    const reqR3 = await storeCommitted(
      reopened.commit(
        successionRequested({
          threadId: THREAD_A,
          expectedPosition: 6,
          idempotencyKey: 'k-req-r3',
          eventId: 'e-req-r3',
          cause: 'succession',
          successionId: 'r3',
          candidateSessionId: 's2',
        }),
      ),
    );
    expect(reqR3.projection.succession?.successionId).toBe('r3');

    // 再用更早的 v3 快照 + 尾部重放，尾部含收口与新尝试，已用集合继续累积。
    await writeFile(layout.snapshotFile, snapshotAtR2Active, 'utf8');
    const tailRecovered = await reopened.recoverProjection(THREAD_A);
    expect(tailRecovered.source).toBe('snapshot-tail');
    expect(tailRecovered.snapshotStatus).toBe('hit');
    expect(tailRecovered.snapshotThrough).toBe(4);
    const prefixAfterR3 = await reopened.readCommittedPrefix(THREAD_A);
    expect(prefixAfterR3).toHaveLength(6);
    expectProjectionConsistent(tailRecovered.projection, prefixAfterR3);
    expect(tailRecovered.projection.succession?.successionId).toBe('r3');
    expect(
      await reopened.commit(
        successionRequested({
          threadId: THREAD_A,
          expectedPosition: 7,
          idempotencyKey: 'k-tail-reuse-r3',
          eventId: 'e-tail-reuse-r3',
          cause: 'succession',
          successionId: 'r3',
          candidateSessionId: 's1',
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'succession_id_conflict' });
    expect(JSON.parse(await readFile(layout.snapshotFile, 'utf8'))).toMatchObject({
      formatVersion: 3,
      state: { usedSuccessionIds: ['r', 'r2', 'r3'] },
    });

    // 丢弃快照后零起点重建仍拒绝复用，并修复包含完整已用集合的快照。
    await unlink(layout.snapshotFile);
    const rebuilt = await new ThreadEventStore({ rootDir: root }).recoverProjection(THREAD_A);
    expect(rebuilt.source).toBe('rebuild');
    expect(rebuilt.snapshotStatus).toBe('missing');
    expectProjectionConsistent(rebuilt.projection, prefixAfterR3);
    expect(
      await reopened.commit(
        successionRequested({
          threadId: THREAD_A,
          expectedPosition: 7,
          idempotencyKey: 'k-rebuilt-reuse-r3',
          eventId: 'e-rebuilt-reuse-r3',
          cause: 'succession',
          successionId: 'r3',
          candidateSessionId: 's1',
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'succession_id_conflict' });
    expect(JSON.parse(await readFile(layout.snapshotFile, 'utf8'))).toMatchObject({
      formatVersion: 3,
      state: { usedSuccessionIds: ['r', 'r2', 'r3'] },
    });
    void settledProjection;
  });

  it('handles archive boundary consistently with an active or settled succession', () => {
    const created = commitOk([], threadCreated({ initialSessionId: 's0', generation: 1 }));
    let prefix: EventEnvelope[] = [created.fact];
    const requested = commitOk(
      prefix,
      successionRequested({
        expectedPosition: 2,
        idempotencyKey: 'k-req',
        eventId: 'e-req',
        cause: 'succession',
        successionId: 'succ-archive',
        candidateSessionId: 's1',
      }),
    );
    prefix = [...prefix, requested.fact];
    const archived = commitOk(
      prefix,
      threadArchived({
        expectedPosition: 3,
        idempotencyKey: 'k-archive',
        eventId: 'e-archive',
      }),
    );
    prefix = [...prefix, archived.fact];
    expect(archived.projection).toMatchObject({
      archived: true,
      headSessionId: 's0',
      headFrozen: false,
      succession: null,
      authority: null,
      historicalSessionIds: [],
    });
    expectProjectionConsistent(archived.projection, prefix);
    expect(
      rejected(
        commitThreadEvent(
          prefix,
          successionFailed({
            expectedPosition: 4,
            idempotencyKey: 'k-fail-after-archive',
            eventId: 'e-fail-after-archive',
            cause: 'succession',
            successionId: 'succ-archive',
            candidateSessionId: 's1',
          }),
        ),
      ).reason,
    ).toBe('thread_archived');
  });
});
