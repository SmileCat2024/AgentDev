/**
 * Thread-Owned 生命周期边界：归档后仅允许显式取消归档或审计软删；取消归档不恢复
 * 执行权直到新 generation；软删终态不可复活；失败接续可安全重新申请且不重复消费。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ThreadRuntime,
  commitThreadEvent,
  openJsonlThreadStore,
  rebuildFrameworkControlProjection,
  recoverThreadRuntime,
  validateCommittedPrefix,
} from '../../src/core/thread-owned/index.js';
import type {
  EventEnvelope,
  ThreadEventCommitRequest,
  ThreadEventCommitResult,
  ThreadEventRejectionReason,
} from '../../src/core/thread-owned/index.js';
import {
  THREAD_A,
  headAdvanced,
  inputAccepted,
  inputConsumed,
  oracleProjection,
  runtimeRecovered,
  runtimeStopped,
  successionFailed,
  successionRequested,
  successorReady,
  threadArchived,
  threadCreated,
  threadDeleted,
  threadUnarchived,
} from './helpers.js';
import { createFileStoreTestSupport } from './file-store-test-support.js';

const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-thread-lifecycle-'));
  roots.push(root);
  return root;
}

function commitOk(prefix: readonly EventEnvelope[], request: ThreadEventCommitRequest) {
  const result = commitThreadEvent(prefix, request);
  expect(result.status).toBe('committed');
  if (result.status !== 'committed') {
    throw new Error(`expected committed, got ${result.status}`);
  }
  return result;
}

function rejectionOf(
  prefix: readonly EventEnvelope[],
  request: ThreadEventCommitRequest,
): ThreadEventRejectionReason {
  const result = commitThreadEvent(prefix, request);
  expect(result.status).toBe('rejected');
  if (result.status !== 'rejected') {
    throw new Error(`expected rejected, got ${result.status}`);
  }
  return result.reason;
}

/** 提交成功时同时核对 oracle、零起点重建与前缀校验。 */
function commitConsistent(
  prefix: readonly EventEnvelope[],
  request: ThreadEventCommitRequest,
): { readonly prefix: EventEnvelope[]; readonly result: Extract<ThreadEventCommitResult, { status: 'committed' }> } {
  const result = commitOk(prefix, request);
  const next = [...prefix, result.fact];
  const expected = oracleProjection(next);
  expect(result.projection).toEqual(expected);
  expect(rebuildFrameworkControlProjection(next)).toEqual(expected);
  expect(validateCommittedPrefix(next)).toEqual({
    valid: true,
    threadId: THREAD_A,
    projection: expected,
  });
  return { prefix: next, result };
}

describe('thread-owned archive / unarchive / delete contract', () => {
  it('allows only explicit unarchive or audited soft delete after archive, and delete is terminal', () => {
    let prefix: EventEnvelope[] = [];
    const created = commitConsistent(prefix, threadCreated({ expectedPosition: 1, generation: 1 }));
    prefix = created.prefix;

    // 未归档时不能取消归档或删除。
    expect(
      rejectionOf(
        prefix,
        threadUnarchived({
          expectedPosition: 2,
          idempotencyKey: 'k-unarchive-before',
          eventId: 'e-unarchive-before',
        }),
      ),
    ).toBe('thread_not_archived');
    expect(
      rejectionOf(
        prefix,
        threadDeleted({
          expectedPosition: 2,
          idempotencyKey: 'k-delete-before',
          eventId: 'e-delete-before',
        }),
      ),
    ).toBe('thread_not_archived');

    const archived = commitConsistent(
      prefix,
      threadArchived({
        expectedPosition: 2,
        idempotencyKey: 'k-archive',
        eventId: 'e-archive',
      }),
    );
    prefix = archived.prefix;
    expect(archived.result.projection).toMatchObject({
      archived: true,
      deleted: false,
      runtimeStatus: 'stopped',
      runtimeGeneration: 1,
      authority: null,
      headSessionId: 'session-0',
    });

    // 归档后除显式取消归档/软删外一律拒绝。
    expect(
      rejectionOf(
        prefix,
        inputAccepted({
          expectedPosition: 3,
          idempotencyKey: 'k-input-archived',
          eventId: 'e-input-archived',
          inputId: 'in-archived',
        }),
      ),
    ).toBe('thread_archived');
    expect(
      rejectionOf(
        prefix,
        runtimeRecovered({
          expectedPosition: 3,
          idempotencyKey: 'k-recover-archived',
          eventId: 'e-recover-archived',
          fromGeneration: 1,
          generation: 2,
        }),
      ),
    ).toBe('thread_archived');
    expect(
      rejectionOf(
        prefix,
        threadArchived({
          expectedPosition: 3,
          idempotencyKey: 'k-archive-again',
          eventId: 'e-archive-again',
        }),
      ),
    ).toBe('thread_archived');
    expect(
      rejectionOf(
        prefix,
        threadCreated({
          expectedPosition: 3,
          idempotencyKey: 'k-create-again',
          eventId: 'e-create-again',
        }),
      ),
    ).toBe('thread_already_exists');

    // 显式取消归档：清 archived，但运行载体保持 stopped 且无执行权。
    const unarchived = commitConsistent(
      prefix,
      threadUnarchived({
        expectedPosition: 3,
        idempotencyKey: 'k-unarchive',
        eventId: 'e-unarchive',
      }),
    );
    prefix = unarchived.prefix;
    expect(unarchived.result.projection).toMatchObject({
      archived: false,
      deleted: false,
      runtimeStatus: 'stopped',
      runtimeGeneration: 1,
      authority: null,
      headSessionId: 'session-0',
    });
    expect(rejectionOf(prefix, threadUnarchived({
      expectedPosition: 4,
      idempotencyKey: 'k-unarchive-twice',
      eventId: 'e-unarchive-twice',
    }))).toBe('thread_not_archived');
    expect(rejectionOf(prefix, threadDeleted({
      expectedPosition: 4,
      idempotencyKey: 'k-delete-unarchived',
      eventId: 'e-delete-unarchived',
    }))).toBe('thread_not_archived');

    // 取消归档后没有执行权，旧 generation 不能消费；新代恢复才重获执行权。
    const accepted = commitConsistent(
      prefix,
      inputAccepted({
        expectedPosition: 4,
        idempotencyKey: 'k-input-after-unarchive',
        eventId: 'e-input-after-unarchive',
        inputId: 'in-after-unarchive',
      }),
    );
    prefix = accepted.prefix;
    expect(rejectionOf(prefix, inputConsumed({
      expectedPosition: 5,
      idempotencyKey: 'k-consume-old-gen',
      eventId: 'e-consume-old-gen',
      inputId: 'in-after-unarchive',
      sessionId: 'session-0',
    }))).toBe('runtime_not_running');

    const recovered = commitConsistent(
      prefix,
      runtimeRecovered({
        expectedPosition: 5,
        idempotencyKey: 'k-recover',
        eventId: 'e-recover',
        fromGeneration: 1,
        generation: 2,
      }),
    );
    prefix = recovered.prefix;
    expect(recovered.result.projection).toMatchObject({
      archived: false,
      deleted: false,
      runtimeStatus: 'running',
      runtimeGeneration: 2,
      authority: { threadId: THREAD_A, sessionId: 'session-0', generation: 2 },
    });
    // 旧 generation 的 fence 继续拒绝。
    const oldGeneration = {
      threadId: THREAD_A,
      expectedPosition: 6,
      expectedGeneration: 1,
      idempotencyKey: 'k-stale-consume',
      eventId: 'e-stale-consume',
      cause: 'consume',
      kind: 'input.consumed',
      payload: { inputId: 'in-after-unarchive', sessionId: 'session-0' },
    } as ThreadEventCommitRequest;
    expect(rejectionOf(prefix, oldGeneration)).toBe('stale_generation');

    // 重新归档后审计软删：进入不可复活终态。
    const archivedAgain = commitConsistent(
      prefix,
      threadArchived({
        expectedPosition: 6,
        idempotencyKey: 'k-archive-2',
        eventId: 'e-archive-2',
      }),
    );
    prefix = archivedAgain.prefix;
    const deleted = commitConsistent(
      prefix,
      threadDeleted({
        expectedPosition: 7,
        idempotencyKey: 'k-delete',
        eventId: 'e-delete',
      }),
    );
    prefix = deleted.prefix;
    expect(deleted.result.projection).toMatchObject({
      archived: true,
      deleted: true,
      runtimeStatus: 'stopped',
      runtimeGeneration: 2,
      authority: null,
      pendingInputIds: ['in-after-unarchive'],
      headSessionId: 'session-0',
    });

    // 删除后一切追加事实均拒绝，且不能通过取消归档复活。
    expect(rejectionOf(prefix, threadUnarchived({
      expectedPosition: 8,
      idempotencyKey: 'k-unarchive-deleted',
      eventId: 'e-unarchive-deleted',
    }))).toBe('thread_deleted');
    expect(rejectionOf(prefix, threadDeleted({
      expectedPosition: 8,
      idempotencyKey: 'k-delete-again',
      eventId: 'e-delete-again',
    }))).toBe('thread_deleted');
    expect(rejectionOf(prefix, runtimeRecovered({
      expectedPosition: 8,
      idempotencyKey: 'k-recover-deleted',
      eventId: 'e-recover-deleted',
      fromGeneration: 2,
      generation: 3,
    }))).toBe('thread_deleted');
    expect(rejectionOf(prefix, inputAccepted({
      expectedPosition: 8,
      idempotencyKey: 'k-input-deleted',
      eventId: 'e-input-deleted',
      inputId: 'in-deleted',
    }))).toBe('thread_deleted');

    // 原删除请求同幂等键重放仍为 duplicate，不制造第二份事实、不复活。
    const replay = commitThreadEvent(prefix, threadDeleted({
      expectedPosition: 1,
      idempotencyKey: 'k-delete',
      eventId: 'e-delete-retry',
    }) as ThreadEventCommitRequest);
    expect(replay.status).toBe('duplicate');
    if (replay.status === 'duplicate') {
      expect(replay.fact).toEqual(deleted.result.fact);
      expect(replay.projection).toMatchObject({ archived: true, deleted: true, authority: null });
    }
    expect(prefix).toHaveLength(7);
  });

  it('can re-request a failed succession safely without duplicate input consumption', () => {
    let prefix: EventEnvelope[] = [];
    const created = commitConsistent(prefix, threadCreated({ expectedPosition: 1, generation: 4 }));
    prefix = created.prefix;
    const accepted1 = commitConsistent(prefix, inputAccepted({
      expectedPosition: 2,
      idempotencyKey: 'k-in-1',
      eventId: 'e-in-1',
      inputId: 'in-1',
    }));
    prefix = accepted1.prefix;
    const accepted2 = commitConsistent(prefix, inputAccepted({
      expectedPosition: 3,
      idempotencyKey: 'k-in-2',
      eventId: 'e-in-2',
      inputId: 'in-2',
    }));
    prefix = accepted2.prefix;

    const requested = commitConsistent(prefix, successionRequested({
      expectedPosition: 4,
      idempotencyKey: 'k-req-a',
      eventId: 'e-req-a',
      cause: 'succession',
      successionId: 'succ-a',
      candidateSessionId: 'session-1',
    }));
    prefix = requested.prefix;
    // 冻结期仍可接纳新输入，但不能消费。
    const accepted3 = commitConsistent(prefix, inputAccepted({
      expectedPosition: 5,
      idempotencyKey: 'k-in-3',
      eventId: 'e-in-3',
      inputId: 'in-3',
    }));
    prefix = accepted3.prefix;
    expect(rejectionOf(prefix, inputConsumed({
      expectedPosition: 6,
      idempotencyKey: 'k-consume-frozen',
      eventId: 'e-consume-frozen',
      inputId: 'in-1',
      sessionId: 'session-0',
    }))).toBe('succession_active');

    const failed = commitConsistent(prefix, successionFailed({
      expectedPosition: 6,
      idempotencyKey: 'k-fail-a',
      eventId: 'e-fail-a',
      successionId: 'succ-a',
      candidateSessionId: 'session-1',
      reason: 'plan-failed',
    }));
    prefix = failed.prefix;
    expect(failed.result.projection).toMatchObject({
      headSessionId: 'session-0',
      headFrozen: false,
      succession: null,
      pendingInputIds: ['in-1', 'in-2', 'in-3'],
      authority: { threadId: THREAD_A, sessionId: 'session-0', generation: 4 },
      runtimeGeneration: 4,
    });

    // 旧 head 恢复执行权，只消费一次 in-1。
    const consumed = commitConsistent(prefix, inputConsumed({
      expectedPosition: 7,
      idempotencyKey: 'k-consume-1',
      eventId: 'e-consume-1',
      inputId: 'in-1',
      sessionId: 'session-0',
    }));
    prefix = consumed.prefix;
    expect(consumed.result.projection.pendingInputIds).toEqual(['in-2', 'in-3']);

    // 失败 attempt 的 successionId 不可重用；新 attempt 复用同一候选身份是安全的。
    expect(rejectionOf(prefix, successionRequested({
      expectedPosition: 8,
      idempotencyKey: 'k-req-reuse',
      eventId: 'e-req-reuse',
      cause: 'succession',
      successionId: 'succ-a',
      candidateSessionId: 'session-1',
    }))).toBe('succession_id_conflict');
    const retried = commitConsistent(prefix, successionRequested({
      expectedPosition: 8,
      idempotencyKey: 'k-req-b',
      eventId: 'e-req-b',
      cause: 'succession',
      successionId: 'succ-b',
      candidateSessionId: 'session-1',
    }));
    prefix = retried.prefix;
    const ready = commitConsistent(prefix, successorReady({
      expectedPosition: 9,
      idempotencyKey: 'k-ready-b',
      eventId: 'e-ready-b',
      cause: 'succession',
      successionId: 'succ-b',
      candidateSessionId: 'session-1',
    }));
    prefix = ready.prefix;
    const advanced = commitConsistent(prefix, headAdvanced({
      expectedPosition: 10,
      idempotencyKey: 'k-advance-b',
      eventId: 'e-advance-b',
      cause: 'succession',
      successionId: 'succ-b',
      fromSessionId: 'session-0',
      toSessionId: 'session-1',
    }));
    prefix = advanced.prefix;
    expect(advanced.result.projection).toMatchObject({
      headSessionId: 'session-1',
      historicalSessionIds: ['session-0'],
      pendingInputIds: ['in-2', 'in-3'],
      runtimeGeneration: 4,
      succession: null,
      headFrozen: false,
    });
    expect(prefix.filter((fact) => fact.kind === 'input.consumed')).toHaveLength(1);

    // 重试接续与旧 head 消费都没有重复消费同一输入。
    expect(rejectionOf(prefix, inputConsumed({
      expectedPosition: 11,
      idempotencyKey: 'k-consume-dup',
      eventId: 'e-consume-dup',
      inputId: 'in-1',
      sessionId: 'session-1',
    }))).toBe('input_not_pending');
    const consumed2 = commitConsistent(prefix, inputConsumed({
      expectedPosition: 11,
      idempotencyKey: 'k-consume-2',
      eventId: 'e-consume-2',
      inputId: 'in-2',
      sessionId: 'session-1',
    }));
    prefix = consumed2.prefix;
    expect(consumed2.result.projection.pendingInputIds).toEqual(['in-3']);
    expect(prefix.filter((fact) => fact.kind === 'input.consumed')).toHaveLength(2);
  });
});

describe('thread-owned lifecycle store and runtime authority', () => {
  it('persists archive → unarchive → new generation → delete across reopen and snapshot rebuild', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const support = createFileStoreTestSupport(root);

    await store.commit(threadCreated({
      expectedPosition: 1,
      idempotencyKey: 'k-create',
      eventId: 'e-create',
      initialSessionId: 's0',
      generation: 1,
    }));
    await store.commit(threadArchived({
      expectedPosition: 2,
      idempotencyKey: 'k-archive',
      eventId: 'e-archive',
      cause: 'archive',
    }));

    // 归档态恢复被拒绝，取消归档后旧代仍无执行权。
    await expect(recoverThreadRuntime({
      store,
      threadId: THREAD_A,
      fromGeneration: 1,
      meta: { eventId: 'e-recover-archived', idempotencyKey: 'k-recover-archived', cause: 'recover' },
    })).resolves.toMatchObject({ status: 'rejected', reason: 'thread_archived' });
    await store.commit(threadUnarchived({
      expectedPosition: 3,
      idempotencyKey: 'k-unarchive',
      eventId: 'e-unarchive',
      cause: 'unarchive',
    }));
    const oldRuntime = new ThreadRuntime({ store, threadId: THREAD_A, sessionId: 's0', generation: 1 });
    await expect(oldRuntime.authority()).resolves.toMatchObject({
      ok: false,
      reason: 'runtime_not_running',
    });

    const recovered = await recoverThreadRuntime({
      store,
      threadId: THREAD_A,
      fromGeneration: 1,
      meta: { eventId: 'e-recover', idempotencyKey: 'k-recover', cause: 'recover' },
    });
    expect(recovered.status).toBe('recovered');
    await expect(oldRuntime.authority()).resolves.toMatchObject({
      ok: false,
      reason: 'stale_generation',
    });
    const newRuntime = new ThreadRuntime({ store, threadId: THREAD_A, sessionId: 's0', generation: 2 });
    await expect(newRuntime.authority()).resolves.toMatchObject({ ok: true });

    await store.commit(threadArchived({
      expectedPosition: 5,
      idempotencyKey: 'k-archive-2',
      eventId: 'e-archive-2',
      cause: 'archive',
    }));
    await store.commit(threadDeleted({
      expectedPosition: 6,
      idempotencyKey: 'k-delete',
      eventId: 'e-delete',
      cause: 'delete',
    }));

    const prefix = await store.readCommittedPrefix(THREAD_A);
    expect(prefix.map((fact) => fact.kind)).toEqual([
      'thread.created',
      'thread.archived',
      'thread.unarchived',
      'runtime.recovered',
      'thread.archived',
      'thread.deleted',
    ]);
    const expected = oracleProjection(prefix);
    expect(await store.readProjection(THREAD_A)).toEqual(expected);
    expect(expected).toMatchObject({
      archived: true,
      deleted: true,
      runtimeStatus: 'stopped',
      runtimeGeneration: 2,
      authority: null,
    });

    const snapshot = await support.readSnapshotJson<{
      formatVersion: number;
      state: { archived: boolean; deleted: boolean; runtimeStatus: string };
    }>(THREAD_A);
    expect(snapshot.formatVersion).toBe(5);
    expect(snapshot.state).toMatchObject({
      archived: true,
      deleted: true,
      runtimeStatus: 'stopped',
    });

    // 重启后快照命中与丢弃快照重建结果一致，删除终态继续拒绝一切追加。
    const reopened = openJsonlThreadStore({ rootDir: root });
    const hit = await reopened.recoverProjection(THREAD_A);
    expect(hit.source).toBe('snapshot-tail');
    expect(hit.projection).toEqual(expected);
    await support.deleteSnapshot(THREAD_A);
    const rebuilt = await reopened.recoverProjection(THREAD_A);
    expect(rebuilt.source).toBe('rebuild');
    expect(rebuilt.projection).toEqual(expected);
    await expect(reopened.commit(threadUnarchived({
      expectedPosition: 7,
      idempotencyKey: 'k-unarchive-deleted',
      eventId: 'e-unarchive-deleted',
    }))).resolves.toMatchObject({ status: 'rejected', reason: 'thread_deleted' });
    await expect(recoverThreadRuntime({
      store: reopened,
      threadId: THREAD_A,
      fromGeneration: 2,
      meta: { eventId: 'e-recover-deleted', idempotencyKey: 'k-recover-deleted', cause: 'recover' },
    })).resolves.toMatchObject({ status: 'rejected', reason: 'thread_deleted' });

    // 自洽但 deleted/archived 约束错误的快照必须失效回退。
    const goodSnapshot = await reopened.recoverProjection(THREAD_A);
    expect(goodSnapshot.source).toBe('snapshot-tail');
    const text = await support.readSnapshotText(THREAD_A);
    const forged = JSON.parse(text as string) as {
      state: { archived: boolean; deleted: boolean };
      digest: string;
    };
    forged.state.deleted = true;
    forged.state.archived = false;
    await support.writeSnapshotJson(THREAD_A, forged);
    const invalid = await reopened.recoverProjection(THREAD_A);
    expect(invalid.source).toBe('rebuild');
    expect(invalid.snapshotStatus).toBe('invalid');
    expect(invalid.projection).toEqual(expected);
  });

  it('rejects deleted runtime authority for existing runtime calls', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    await store.commit(threadCreated({
      expectedPosition: 1,
      idempotencyKey: 'k-create',
      eventId: 'e-create',
      initialSessionId: 's0',
      generation: 1,
    }));
    await store.commit(runtimeStopped({
      expectedPosition: 2,
      idempotencyKey: 'k-stop',
      eventId: 'e-stop',
      generation: 1,
      reason: 'archive',
    }));
    await store.commit(threadArchived({
      expectedPosition: 3,
      idempotencyKey: 'k-archive',
      eventId: 'e-archive',
      cause: 'archive',
    }));
    await store.commit(threadDeleted({
      expectedPosition: 4,
      idempotencyKey: 'k-delete',
      eventId: 'e-delete',
      cause: 'delete',
    }));
    const runtime = new ThreadRuntime({ store, threadId: THREAD_A, sessionId: 's0', generation: 1 });
    await expect(runtime.authority()).resolves.toMatchObject({
      ok: false,
      reason: 'thread_deleted',
    });
    await expect(runtime.consumeInput('in-1', {
      eventId: 'e-consume',
      idempotencyKey: 'k-consume',
      cause: 'consume',
    })).resolves.toMatchObject({ status: 'rejected', reason: 'thread_deleted' });
  });
});
