/**
 * WO-14 消息块与 Session 编排长链路（真实文件 Store）：
 * - 多代追加、选择、重排、省略、折叠与重新选择旧块；
 * - 默认整序继承、显式空序列与失败方案无泄漏；
 * - 决策请求切点回放、重开逐字段一致、分支隔离与编译失败不改写事实。
 */

import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  branchThread,
  openJsonlThreadStore,
  projectContextBlocks,
  projectDecisions,
  projectSessionSurface,
  rebuildSessionSurface,
  rebuildSessionSurfaceFor,
  rebuildSurface,
  successionPlanDigest,
} from '../../src/core/thread-owned/index.js';
import type {
  CompositionRevisionSpec,
  EventEnvelope,
  SessionContextSurface,
  SuccessionArrangementPlan,
  ThreadEventCommitRequest,
  ThreadEventCommitResult,
} from '../../src/core/thread-owned/index.js';
import {
  THREAD_A,
  THREAD_B,
  blockCommitted,
  blockMessage,
  compositionRevisionCommitted,
  decisionRecorded,
  featureStateCaptured,
  headAdvanced,
  successorReady,
  successionFailed,
  successionRequested,
  threadCreated,
} from './helpers.js';
import { createFileStoreTestSupport } from './file-store-test-support.js';
import {
  assertAppendOnlySessions,
  assertDecisionReconstructible,
  assertOriginAcyclic,
  assertStableIdentity,
  independentBodies,
  independentHeadAt,
  independentModel,
  independentSessionBlockIds,
  independentSessionSurfaceAt,
} from './message-blocks-oracle.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

let metaCounter = 0;

function nextMeta(tag: string) {
  metaCounter += 1;
  return {
    idempotencyKey: `${tag}-k-${metaCounter}`,
    eventId: `${tag}-e-${metaCounter}`,
    cause: tag,
  };
}

const BASE_SPEC: CompositionRevisionSpec = {
  declaredVersions: [{ name: '@agentdevjs/core', version: '0.3.0' }],
  implementationIdentity: 'impl-1',
  behaviorIdentity: 'behavior-1',
  axSurface: [],
};

async function freshStore(): Promise<{ readonly root: string; store: ReturnType<typeof openJsonlThreadStore> }> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-message-blocks-long-chain-'));
  roots.push(root);
  return { root, store: openJsonlThreadStore({ rootDir: root }) };
}

function expectCommitted(result: ThreadEventCommitResult): EventEnvelope {
  expect(result.status).toBe('committed');
  if (result.status !== 'committed') {
    throw new Error(
      `expected committed, got ${result.status} (${'reason' in result ? result.reason : ''})`,
    );
  }
  return result.fact;
}

async function commitOk(
  store: ReturnType<typeof openJsonlThreadStore>,
  request: ThreadEventCommitRequest,
): Promise<EventEnvelope> {
  return expectCommitted(await store.commit(request));
}

async function nextPosition(store: ReturnType<typeof openJsonlThreadStore>): Promise<number> {
  return (await store.readCommittedPrefix(THREAD_A)).length + 1;
}

async function appendBlock(
  store: ReturnType<typeof openJsonlThreadStore>,
  options: {
    readonly blockId: string;
    readonly sessionId: string;
    readonly threadId?: string;
    readonly producer?: string;
    readonly kind?: string;
    readonly derivedFrom?: readonly string[];
    readonly role?: 'user' | 'assistant' | 'system' | 'tool';
    readonly content?: unknown;
    readonly message?: ReturnType<typeof blockMessage>;
  },
): Promise<EventEnvelope> {
  const threadId = options.threadId ?? THREAD_A;
  const position = (await store.readCommittedPrefix(threadId)).length + 1;
  return commitOk(
    store,
    blockCommitted({
      threadId,
      expectedPosition: position,
      ...nextMeta(options.blockId),
      blockId: options.blockId,
      sourceSessionId: options.sessionId,
      producer: options.producer,
      kind: options.kind,
      derivedFrom: options.derivedFrom,
      role: options.role,
      content: options.content,
      message: options.message,
    }),
  );
}

async function ensureCompositionAndFeature(
  store: ReturnType<typeof openThreadStoreType>,
  threadId: string,
  sessionId: string,
  version: number,
  parentVersion: number | null,
): Promise<void> {
  const prefix = await store.readCommittedPrefix(threadId);
  if (!prefix.some((fact) => fact.kind === 'composition.revision.committed')) {
    await commitOk(
      store,
      compositionRevisionCommitted({
        threadId,
        expectedPosition: prefix.length + 1,
        ...nextMeta('composition'),
        revision: 1,
        spec: BASE_SPEC,
        sessionId,
        generation: 1,
      }),
    );
  }
  const position = (await store.readCommittedPrefix(threadId)).length + 1;
  await commitOk(
    store,
    featureStateCaptured({
      threadId,
      expectedPosition: position,
      ...nextMeta('capture'),
      featureId: 'feature-a',
      scope: 'thread-scope',
      version,
      parentVersion,
      source: { sessionId, generation: 1 },
      snapshot: { version },
    }),
  );
}

type openThreadStoreType = Awaited<ReturnType<typeof freshStore>>['store'];

async function advance(
  store: openThreadStoreType,
  options: {
    readonly threadId?: string;
    readonly successionId: string;
    readonly fromSessionId: string;
    readonly toSessionId: string;
    readonly plan?: SuccessionArrangementPlan;
    readonly planDigest?: string;
  },
): Promise<{ readonly facts: EventEnvelope[] }> {
  const threadId = options.threadId ?? THREAD_A;
  const facts: EventEnvelope[] = [];
  facts.push(
    await commitOk(
      store,
      successionRequested({
        threadId,
        expectedPosition: (await store.readCommittedPrefix(threadId)).length + 1,
        ...nextMeta('req'),
        successionId: options.successionId,
        candidateSessionId: options.toSessionId,
      }),
    ),
  );
  facts.push(
    await commitOk(
      store,
      successorReady({
        threadId,
        expectedPosition: (await store.readCommittedPrefix(threadId)).length + 1,
        ...nextMeta('ready'),
        successionId: options.successionId,
        candidateSessionId: options.toSessionId,
        plan: options.plan,
      }),
    ),
  );
  facts.push(
    await commitOk(
      store,
      headAdvanced({
        threadId,
        expectedPosition: (await store.readCommittedPrefix(threadId)).length + 1,
        ...nextMeta('advance'),
        successionId: options.successionId,
        fromSessionId: options.fromSessionId,
        toSessionId: options.toSessionId,
        planDigest:
          options.planDigest
          ?? (options.plan === undefined ? undefined : successionPlanDigest(options.plan)),
      }),
    ),
  );
  return { facts };
}

async function assertStoreAgreement(
  store: openThreadStoreType,
  threadId: string,
  reason: string,
): Promise<EventEnvelope[]> {
  const ledger = await store.readCommittedPrefix(threadId);
  const model = independentModel(ledger);
  const blocks = await store.readContextBlocks(threadId);
  expect(blocks.blocks.map((block) => block.blockId), reason).toEqual([...model.blocks.keys()]);
  for (const block of blocks.blocks) {
    const expected = model.blocks.get(block.blockId)!;
    expect(block.message, reason).toEqual(expected.message);
    expect(block.sourceSessionId, reason).toBe(expected.sourceSessionId);
    expect(block.producer, reason).toBe(expected.producer);
    expect(block.kind, reason).toBe(expected.kind);
    expect(block.derivedFrom, reason).toEqual([...expected.derivedFrom]);
  }
  for (const sessionId of model.arrangements.keys()) {
    for (let prefix = 1; prefix <= ledger.length; prefix++) {
      const expectedIds = independentSessionBlockIds(model, sessionId, prefix);
      if (expectedIds === null) continue;
      const expected = independentSessionSurfaceAt(ledger, model, sessionId, prefix);
      const actual = rebuildSessionSurfaceFor(ledger, sessionId, prefix);
      expect(actual.orderedBlockIds, `${reason} ${sessionId}@${prefix}`).toEqual(
        expected.map((block) => block.blockId),
      );
      expect(
        independentBodies(expected).map((entry) => ({
          blockId: entry.blockId,
          role: entry.role,
          content: entry.content,
          sourceSessionId: entry.sourceSessionId,
          producer: entry.producer,
          kind: entry.kind,
          derivedFrom: [...entry.derivedFrom],
        })),
        `${reason} ${sessionId}@${prefix}`,
      ).toEqual(
        actual.entries.map((entry) => ({
          blockId: entry.blockId,
          role: entry.role,
          content: entry.message.content,
          sourceSessionId: entry.sourceSessionId,
          producer: entry.producer,
          kind: entry.kind,
          derivedFrom: [...entry.derivedFrom],
        })),
      );
    }
  }
  const head = independentHeadAt(model, ledger.length)!;
  const headExpected = independentSessionBlockIds(model, head, ledger.length)!;
  const headSurface = await store.readSessionSurface(threadId);
  expect(headSurface.sessionId, reason).toBe(head);
  expect(headSurface.orderedBlockIds, reason).toEqual([...headExpected]);
  for (const sessionId of model.arrangements.keys()) {
    const expected = independentSessionSurfaceAt(ledger, model, sessionId, ledger.length);
    const actual = await store.readSessionSurface(threadId, { sessionId });
    expect(actual.orderedBlockIds, reason).toEqual(expected.map((block) => block.blockId));
  }
  assertStableIdentity(ledger);
  assertOriginAcyclic(ledger);
  assertAppendOnlySessions(ledger);
  assertDecisionReconstructible(ledger, rebuildSurface);
  return ledger;
}

describe('message block long chains (WO-14)', () => {
  it('executes [A,B,C] -> [A,D,C] -> [B,C] with reordered new folded block, reselected old block and decision cuts', async () => {
    const { root, store } = await freshStore();
    await commitOk(
      store,
      threadCreated({
        expectedPosition: 1,
        ...nextMeta('create'),
        initialSessionId: 's1',
        generation: 1,
      }),
    );
    await appendBlock(store, { blockId: 'A', sessionId: 's1', content: { text: 'A' } });
    await appendBlock(store, { blockId: 'B', sessionId: 's1', content: 'B' });
    await appendBlock(store, { blockId: 'C', sessionId: 's1', content: ['C'] });
    await ensureCompositionAndFeature(store, THREAD_A, 's1', 1, null);
    const cutS1 = (await store.readCommittedPrefix(THREAD_A)).length;
    const d1 = await commitOk(
      store,
      decisionRecorded({
        expectedPosition: cutS1 + 1,
        expectedGeneration: 1,
        ...nextMeta('d1'),
        decisionId: 'd1',
        sessionId: 's1',
        generation: 1,
        compositionRevision: 1,
        featureStateRefs: [{ featureId: 'feature-a', scope: 'thread-scope', version: 1 }],
        contextPrefix: cutS1,
      }),
    );
    expect(d1.kind).toBe('decision.recorded');

    const plan2: SuccessionArrangementPlan = {
      orderedBlockIds: ['A', 'D', 'C'],
      newBlocks: [
        {
          blockId: 'D',
          producer: 'summarizer',
          kind: 'folded',
          derivedFrom: ['B'],
          message: blockMessage({ role: 'user', content: 'folded-B', kind: 'folded' }),
        },
      ],
    };
    await advance(store, {
      successionId: 'succ-2',
      fromSessionId: 's1',
      toSessionId: 's2',
      plan: plan2,
    });
    // 旧 head 写被拒。
    expect(
      await store.commit(
        blockCommitted({
          expectedPosition: (await store.readCommittedPrefix(THREAD_A)).length + 1,
          ...nextMeta('old-s1'),
          blockId: 'old-s1',
          sourceSessionId: 's1',
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'session_not_authority' });

    await ensureCompositionAndFeature(store, THREAD_A, 's2', 2, 1);
    const cutS2 = (await store.readCommittedPrefix(THREAD_A)).length;
    await commitOk(
      store,
      decisionRecorded({
        expectedPosition: cutS2 + 1,
        expectedGeneration: 1,
        ...nextMeta('d2'),
        decisionId: 'd2',
        sessionId: 's2',
        generation: 1,
        compositionRevision: 1,
        featureStateRefs: [{ featureId: 'feature-a', scope: 'thread-scope', version: 2 }],
        contextPrefix: cutS2,
      }),
    );

    await advance(store, {
      successionId: 'succ-3',
      fromSessionId: 's2',
      toSessionId: 's3',
      plan: { orderedBlockIds: ['B', 'C'] },
    });
    await ensureCompositionAndFeature(store, THREAD_A, 's3', 3, 2);
    const cutS3BeforeE = (await store.readCommittedPrefix(THREAD_A)).length;
    await commitOk(
      store,
      decisionRecorded({
        expectedPosition: cutS3BeforeE + 1,
        expectedGeneration: 1,
        ...nextMeta('d3'),
        decisionId: 'd3',
        sessionId: 's3',
        generation: 1,
        compositionRevision: 1,
        featureStateRefs: [{ featureId: 'feature-a', scope: 'thread-scope', version: 3 }],
        contextPrefix: cutS3BeforeE,
      }),
    );
    await appendBlock(store, { blockId: 'E', sessionId: 's3', content: 'E' });
    // 响应后记录：引用请求时更早的切点，不回退成响应时的最新位置。
    await commitOk(
      store,
      decisionRecorded({
        expectedPosition: (await store.readCommittedPrefix(THREAD_A)).length + 1,
        expectedGeneration: 1,
        ...nextMeta('d4-late'),
        decisionId: 'd4-late',
        sessionId: 's3',
        generation: 1,
        compositionRevision: 1,
        featureStateRefs: [{ featureId: 'feature-a', scope: 'thread-scope', version: 3 }],
        contextPrefix: cutS3BeforeE,
      }),
    );

    const ledger = await assertStoreAgreement(store, THREAD_A, 'fixed-arrangement');
    expect(projectSessionSurface(ledger, { sessionId: 's1' }).orderedBlockIds).toEqual([
      'A',
      'B',
      'C',
    ]);
    expect(projectSessionSurface(ledger, { sessionId: 's2' }).orderedBlockIds).toEqual([
      'A',
      'D',
      'C',
    ]);
    expect(projectSessionSurface(ledger, { sessionId: 's3' }).orderedBlockIds).toEqual([
      'B',
      'C',
      'E',
    ]);
    expect(projectDecisions(ledger).decisions.map((d) => d.contextPrefix)).toEqual([
      cutS1,
      cutS2,
      cutS3BeforeE,
      cutS3BeforeE,
    ]);
    expect(rebuildSurface(ledger, cutS2).map((block) => block.blockId)).toEqual(['A', 'D', 'C']);
    expect(rebuildSurface(ledger, cutS3BeforeE).map((block) => block.blockId)).toEqual(['B', 'C']);

    // 重开同一根，所有 Session / 前缀 / 决策读取面逐字段一致。
    const reopened = openJsonlThreadStore({ rootDir: root });
    const reopenedLedger = await assertStoreAgreement(reopened, THREAD_A, 'fixed-arrangement-reopen');
    expect(reopenedLedger).toEqual(ledger);
    expect(await reopened.readDecisions(THREAD_A)).toEqual(projectDecisions(ledger));
    for (const prefix of [1, cutS1, cutS2, cutS3BeforeE, ledger.length]) {
      expect(rebuildSessionSurface(ledger, prefix)).toEqual(rebuildSessionSurface(ledger, prefix));
    }
  });

  it('folds tool call and result into a new generation without faking a tool result', async () => {
    const { root, store } = await freshStore();
    await commitOk(
      store,
      threadCreated({
        expectedPosition: 1,
        ...nextMeta('create'),
        initialSessionId: 's1',
        generation: 1,
      }),
    );
    await appendBlock(store, {
      blockId: 'call',
      sessionId: 's1',
      producer: 'model-output',
      kind: 'assistant',
      role: 'assistant',
      message: {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'call-1', name: 'read_file', arguments: { path: '/tmp/a.txt', nested: { line: 1 } } },
        ],
      },
    });
    // 活动阶段未闭合尾部可追加，结果关闭调用。
    await appendBlock(store, {
      blockId: 'result',
      sessionId: 's1',
      producer: 'tool-runner',
      kind: 'tool',
      message: { role: 'tool', content: 'file-body', toolCallId: 'call-1' },
    });
    await ensureCompositionAndFeature(store, THREAD_A, 's1', 1, null);
    const cut = (await store.readCommittedPrefix(THREAD_A)).length;
    await commitOk(
      store,
      decisionRecorded({
        expectedPosition: cut + 1,
        expectedGeneration: 1,
        ...nextMeta('d-tool'),
        decisionId: 'd-tool',
        sessionId: 's1',
        generation: 1,
        compositionRevision: 1,
        featureStateRefs: [{ featureId: 'feature-a', scope: 'thread-scope', version: 1 }],
        contextPrefix: cut,
      }),
    );

    await advance(store, {
      successionId: 'succ-fold',
      fromSessionId: 's1',
      toSessionId: 's2',
      plan: {
        orderedBlockIds: ['folded'],
        newBlocks: [
          {
            blockId: 'folded',
            producer: 'summarizer',
            kind: 'folded',
            derivedFrom: ['call', 'result'],
            message: { role: 'user', content: 'read_file returned file-body' },
          },
        ],
      },
    });

    const ledger = await assertStoreAgreement(store, THREAD_A, 'tool-fold');
    expect(projectSessionSurface(ledger).orderedBlockIds).toEqual(['folded']);
    expect(projectSessionSurface(ledger, { sessionId: 's1' }).orderedBlockIds).toEqual([
      'call',
      'result',
    ]);
    expect(projectContextBlocks(ledger).blocks.map((block) => block.blockId)).toEqual([
      'call',
      'result',
      'folded',
    ]);
    const folded = projectContextBlocks(ledger).blocks.find((block) => block.blockId === 'folded')!;
    expect(folded.derivedFrom).toEqual(['call', 'result']);
    expect(folded.message.role).toBe('user');
    // 折叠块不伪装工具结果。
    expect(
      await store.commit(
        blockCommitted({
          expectedPosition: (await store.readCommittedPrefix(THREAD_A)).length + 1,
          ...nextMeta('fake-tool-fold'),
          blockId: 'fake-fold',
          sourceSessionId: 's2',
          kind: 'folded',
          derivedFrom: ['call'],
          message: { role: 'tool', content: 'fake', toolCallId: 'call-1' },
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'invalid_event' });

    const reopened = openJsonlThreadStore({ rootDir: root });
    await assertStoreAgreement(reopened, THREAD_A, 'tool-fold-reopen');
  });

  it('keeps default inheritance, explicit empty sequence and failed plans leak-free across reopen', async () => {
    const { root, store } = await freshStore();
    await commitOk(
      store,
      threadCreated({
        expectedPosition: 1,
        ...nextMeta('create'),
        initialSessionId: 's1',
        generation: 1,
      }),
    );
    await appendBlock(store, { blockId: 'A', sessionId: 's1' });
    await appendBlock(store, { blockId: 'B', sessionId: 's1' });

    await advance(store, {
      successionId: 'succ-inherit',
      fromSessionId: 's1',
      toSessionId: 's2',
    });
    expect((await store.readSessionSurface(THREAD_A)).orderedBlockIds).toEqual(['A', 'B']);
    await appendBlock(store, { blockId: 'C', sessionId: 's2' });
    expect((await store.readSessionSurface(THREAD_A)).orderedBlockIds).toEqual(['A', 'B', 'C']);

    await advance(store, {
      successionId: 'succ-empty',
      fromSessionId: 's2',
      toSessionId: 's3',
      plan: { orderedBlockIds: [] },
    });
    expect((await store.readSessionSurface(THREAD_A)).orderedBlockIds).toEqual([]);
    await appendBlock(store, { blockId: 'D', sessionId: 's3' });
    expect((await store.readSessionSurface(THREAD_A)).orderedBlockIds).toEqual(['D']);
    expect((await store.readSessionSurface(THREAD_A, { sessionId: 's2' })).orderedBlockIds).toEqual([
      'A',
      'B',
      'C',
    ]);

    // 失败方案包含新块 X：不得发布或泄漏到任何可引用集合。
    const failedPlan: SuccessionArrangementPlan = {
      orderedBlockIds: ['D', 'X'],
      newBlocks: [
        {
          blockId: 'X',
          producer: 'summarizer',
          kind: 'folded',
          derivedFrom: ['D'],
          message: blockMessage({ role: 'user', content: 'never-published' }),
        },
      ],
    };
    await commitOk(
      store,
      successionRequested({
        expectedPosition: (await store.readCommittedPrefix(THREAD_A)).length + 1,
        ...nextMeta('req-fail-plan'),
        successionId: 'succ-fail-plan',
        candidateSessionId: 's4',
      }),
    );
    await commitOk(
      store,
      successorReady({
        expectedPosition: (await store.readCommittedPrefix(THREAD_A)).length + 1,
        ...nextMeta('ready-fail-plan'),
        successionId: 'succ-fail-plan',
        candidateSessionId: 's4',
        plan: failedPlan,
      }),
    );
    await commitOk(
      store,
      successionFailed({
        expectedPosition: (await store.readCommittedPrefix(THREAD_A)).length + 1,
        ...nextMeta('fail-plan'),
        successionId: 'succ-fail-plan',
        candidateSessionId: 's4',
        reason: 'cancelled',
      }),
    );
    expect((await store.readSessionSurface(THREAD_A)).sessionId).toBe('s3');
    expect((await store.readContextBlocks(THREAD_A)).blocks.map((b) => b.blockId)).not.toContain('X');
    expect((await store.readSessionSurface(THREAD_A)).orderedBlockIds).toEqual(['D']);

    // 已被拒绝的失败方案新块不能被后续方案引用（不进入已提交块集合）。
    expect(
      await store.commit(
        successionRequested({
          expectedPosition: (await store.readCommittedPrefix(THREAD_A)).length + 1,
          ...nextMeta('req-after-fail'),
          successionId: 'succ-after-fail',
          candidateSessionId: 's4',
        }),
      ),
    ).toMatchObject({ status: 'committed' });
    expect(
      await store.commit(
        successorReady({
          expectedPosition: (await store.readCommittedPrefix(THREAD_A)).length + 1,
          ...nextMeta('ready-after-fail'),
          successionId: 'succ-after-fail',
          candidateSessionId: 's4',
          plan: { orderedBlockIds: ['D', 'X'] },
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'block_not_found' });
    await commitOk(
      store,
      successorReady({
        expectedPosition: (await store.readCommittedPrefix(THREAD_A)).length + 1,
        ...nextMeta('ready-after-fail-settle'),
        successionId: 'succ-after-fail',
        candidateSessionId: 's4',
        plan: { orderedBlockIds: ['D'] },
      }),
    );
    await commitOk(
      store,
      headAdvanced({
        expectedPosition: (await store.readCommittedPrefix(THREAD_A)).length + 1,
        ...nextMeta('advance-after-fail'),
        successionId: 'succ-after-fail',
        fromSessionId: 's3',
        toSessionId: 's4',
        planDigest: successionPlanDigest({ orderedBlockIds: ['D'] }),
      }),
    );

    const ledger = await assertStoreAgreement(store, THREAD_A, 'inherit-empty-fail');
    expect(projectSessionSurface(ledger, { sessionId: 's1' }).orderedBlockIds).toEqual(['A', 'B']);
    expect(projectSessionSurface(ledger, { sessionId: 's2' }).orderedBlockIds).toEqual([
      'A',
      'B',
      'C',
    ]);
    expect(projectSessionSurface(ledger, { sessionId: 's3' }).orderedBlockIds).toEqual(['D']);
    expect(projectSessionSurface(ledger, { sessionId: 's4' }).orderedBlockIds).toEqual(['D']);
    expect(projectContextBlocks(ledger).blocks.map((b) => b.blockId)).not.toContain('X');

    // 重开后无泄漏；新代表面保持。
    const reopened = openJsonlThreadStore({ rootDir: root });
    const reopenedLedger = await assertStoreAgreement(reopened, THREAD_A, 'inherit-empty-fail-reopen');
    expect(reopenedLedger).toEqual(ledger);
    expect((await reopened.readContextBlocks(THREAD_A)).blocks.map((b) => b.blockId)).not.toContain('X');
  });

  it('isolates branch thread blocks and rejects cross-thread plan/source references', async () => {
    const { root, store } = await freshStore();
    await commitOk(
      store,
      threadCreated({
        expectedPosition: 1,
        ...nextMeta('root-create'),
        initialSessionId: 's1',
        generation: 1,
      }),
    );
    await appendBlock(store, { blockId: 'root-A', sessionId: 's1' });
    await appendBlock(store, { blockId: 'root-B', sessionId: 's1' });

    const branch = await branchThread({
      store,
      sourceThreadId: THREAD_A,
      newThreadId: THREAD_B,
      initialSessionId: 'bs1',
      generation: 1,
      createdMeta: {
        eventId: 'branch-e-create',
        idempotencyKey: 'branch-k-create',
        cause: 'branch',
      },
    });
    expect(branch.status).toBe('branched');
    expect((await store.readSessionSurface(THREAD_B)).orderedBlockIds).toEqual([]);

    await appendBlock(store, {
      blockId: 'branch-A',
      sessionId: 'bs1',
      threadId: THREAD_B,
    });
    expect(
      await store.commit(
        blockCommitted({
          threadId: THREAD_B,
          expectedPosition: (await store.readCommittedPrefix(THREAD_B)).length + 1,
          ...nextMeta('branch-cross'),
          blockId: 'branch-cross',
          sourceSessionId: 'bs1',
          derivedFrom: ['root-A'],
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'block_source_missing' });

    // 分支计划不能引用根 Thread 块。
    await commitOk(
      store,
      successionRequested({
        threadId: THREAD_B,
        expectedPosition: (await store.readCommittedPrefix(THREAD_B)).length + 1,
        ...nextMeta('branch-req'),
        successionId: 'branch-succ',
        candidateSessionId: 'bs2',
      }),
    );
    expect(
      await store.commit(
        successorReady({
          threadId: THREAD_B,
          expectedPosition: (await store.readCommittedPrefix(THREAD_B)).length + 1,
          ...nextMeta('branch-ready-cross'),
          successionId: 'branch-succ',
          candidateSessionId: 'bs2',
          plan: { orderedBlockIds: ['root-A'] },
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'block_not_found' });
    await commitOk(
      store,
      successorReady({
        threadId: THREAD_B,
        expectedPosition: (await store.readCommittedPrefix(THREAD_B)).length + 1,
        ...nextMeta('branch-ready'),
        successionId: 'branch-succ',
        candidateSessionId: 'bs2',
        plan: { orderedBlockIds: ['branch-A'] },
      }),
    );
    await commitOk(
      store,
      headAdvanced({
        threadId: THREAD_B,
        expectedPosition: (await store.readCommittedPrefix(THREAD_B)).length + 1,
        ...nextMeta('branch-advance'),
        successionId: 'branch-succ',
        fromSessionId: 'bs1',
        toSessionId: 'bs2',
        planDigest: successionPlanDigest({ orderedBlockIds: ['branch-A'] }),
      }),
    );

    const rootLedger = await assertStoreAgreement(store, THREAD_A, 'branch-root');
    const branchLedger = await assertStoreAgreement(store, THREAD_B, 'branch-isolated');
    expect(projectContextBlocks(branchLedger).blocks.map((b) => b.blockId)).toEqual(['branch-A']);
    expect(projectSessionSurface(rootLedger).orderedBlockIds).toEqual(['root-A', 'root-B']);

    const reopened = openJsonlThreadStore({ rootDir: root });
    await assertStoreAgreement(reopened, THREAD_A, 'branch-root-reopen');
    await assertStoreAgreement(reopened, THREAD_B, 'branch-reopen');
  });

  it('publishes new blocks and head atomically under competing head.advanced writers', async () => {
    const { root, store } = await freshStore();
    await commitOk(
      store,
      threadCreated({
        expectedPosition: 1,
        ...nextMeta('create-race'),
        initialSessionId: 's1',
        generation: 1,
      }),
    );
    await appendBlock(store, { blockId: 'A', sessionId: 's1' });
    await appendBlock(store, { blockId: 'B', sessionId: 's1' });
    const plan: SuccessionArrangementPlan = {
      orderedBlockIds: ['A', 'B', 'D'],
      newBlocks: [
        {
          blockId: 'D',
          producer: 'summarizer',
          kind: 'folded',
          derivedFrom: ['B'],
          message: blockMessage({ role: 'user', content: 'D', kind: 'folded' }),
        },
      ],
    };
    await commitOk(
      store,
      successionRequested({
        expectedPosition: (await store.readCommittedPrefix(THREAD_A)).length + 1,
        ...nextMeta('race-req'),
        successionId: 'succ-race-plan',
        candidateSessionId: 's2',
      }),
    );
    await commitOk(
      store,
      successorReady({
        expectedPosition: (await store.readCommittedPrefix(THREAD_A)).length + 1,
        ...nextMeta('race-ready'),
        successionId: 'succ-race-plan',
        candidateSessionId: 's2',
        plan,
      }),
    );
    const nextPosition = (await store.readCommittedPrefix(THREAD_A)).length + 1;

    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
    let arrived = 0;
    let bothArrived!: () => void;
    const both = new Promise<void>((resolve) => { bothArrived = resolve; });
    const racingStore = (gate: Promise<void>) =>
      openJsonlThreadStore({
        rootDir: root,
        async commitBarrier(phase) {
          if (phase === 'before-publish') {
            arrived += 1;
            if (arrived === 2) bothArrived();
            await gate;
          }
        },
      });
    const requestA = headAdvanced({
      expectedPosition: nextPosition,
      ...nextMeta('race-advance-a'),
      successionId: 'succ-race-plan',
      fromSessionId: 's1',
      toSessionId: 's2',
      planDigest: successionPlanDigest(plan),
    });
    const requestB = headAdvanced({
      expectedPosition: nextPosition,
      ...nextMeta('race-advance-b'),
      successionId: 'succ-race-plan',
      fromSessionId: 's1',
      toSessionId: 's2',
      planDigest: successionPlanDigest(plan),
    });
    const first = racingStore(firstGate).commit(requestA);
    const second = racingStore(secondGate).commit(requestB);
    await both;
    releaseFirst();
    releaseSecond();
    const [resultA, resultB] = await Promise.all([first, second]);
    const committed = [resultA, resultB].filter((result) => result.status === 'committed');
    const rejected = [resultA, resultB].filter((result) => result.status === 'rejected');
    expect(committed).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({ status: 'rejected', reason: 'out_of_order' });

    const ledger = await assertStoreAgreement(store, THREAD_A, 'race-plan');
    expect(ledger.filter((fact) => fact.kind === 'thread.head.advanced')).toHaveLength(1);
    expect(
      ledger.filter(
        (fact) => fact.kind === 'block.committed' && (fact.payload as { blockId: string }).blockId === 'D',
      ),
    ).toHaveLength(0);
    expect(projectContextBlocks(ledger).blocks.map((block) => block.blockId)).toEqual([
      'A',
      'B',
      'D',
    ]);
    expect((await store.readProjection(THREAD_A)).headSessionId).toBe('s2');
    expect(projectSessionSurface(ledger).orderedBlockIds).toEqual(['A', 'B', 'D']);
    // 竞争败者或胜者请求重放均幂等，不重建块。
    const winnerRequest = resultA.status === 'committed' ? requestA : requestB;
    const replay = await store.commit(winnerRequest);
    expect(replay.status).toBe('duplicate');
    expect((await store.readContextBlocks(THREAD_A)).blocks.map((block) => block.blockId)).toEqual([
      'A',
      'B',
      'D',
    ]);
  });

  it('keeps event bytes and logical reads unchanged when provider compilation fails', async () => {
    const { root, store } = await freshStore();
    await commitOk(
      store,
      threadCreated({
        expectedPosition: 1,
        ...nextMeta('create'),
        initialSessionId: 's1',
        generation: 1,
      }),
    );
    await appendBlock(store, { blockId: 'A', sessionId: 's1', content: 'A' });
    await appendBlock(store, { blockId: 'B', sessionId: 's1', content: 'B' });
    await ensureCompositionAndFeature(store, THREAD_A, 's1', 1, null);
    const cut = (await store.readCommittedPrefix(THREAD_A)).length;
    await commitOk(
      store,
      decisionRecorded({
        expectedPosition: cut + 1,
        expectedGeneration: 1,
        ...nextMeta('decision'),
        decisionId: 'd-compile',
        sessionId: 's1',
        generation: 1,
        compositionRevision: 1,
        featureStateRefs: [{ featureId: 'feature-a', scope: 'thread-scope', version: 1 }],
        contextPrefix: cut,
      }),
    );

    const readRawBytes = async (): Promise<string | null> =>
      createFileStoreTestSupport(root).readEventLogBase64(THREAD_A);
    const bytesBefore = await readRawBytes();
    const ledgerBefore = await assertStoreAgreement(store, THREAD_A, 'before-compile');
    const decisionsBefore = await store.readDecisions(THREAD_A);
    const blocksBefore = await store.readContextBlocks(THREAD_A);
    const surfaceBefore = await store.readSessionSurface(THREAD_A);

    const compile = (surface: SessionContextSurface) =>
      surface.entries.map((entry) => {
        if (entry.blockId === 'B') throw new Error('provider compile failed on B');
        return { role: entry.role, content: entry.message.content };
      });
    expect(() => compile(rebuildSessionSurface(ledgerBefore, ledgerBefore.length))).toThrow(
      /provider compile failed on B/,
    );

    expect(await readRawBytes()).toEqual(bytesBefore);
    expect(await assertStoreAgreement(store, THREAD_A, 'after-compile')).toEqual(ledgerBefore);
    expect(await store.readDecisions(THREAD_A)).toEqual(decisionsBefore);
    expect(await store.readContextBlocks(THREAD_A)).toEqual(blocksBefore);
    expect(await store.readSessionSurface(THREAD_A)).toEqual(surfaceBefore);

    const reopened = openJsonlThreadStore({ rootDir: root });
    await assertStoreAgreement(reopened, THREAD_A, 'compile-reopen');
  });
});
