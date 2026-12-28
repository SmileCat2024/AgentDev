/**
 * 逻辑 Thread Store 共享契约测试：同一套断言同时驱动文件 Adapter 与内存 Adapter，
 * 证明逻辑调用方只依赖 `ThreadStoreAdapter` 语义接口，不依赖目录文件物理布局。
 */

import { describe, expect, it } from 'vitest';

import {
  ThreadOwnedValidationError,
  projectFeatureStates,
  rebuildFrameworkControlProjection,
} from '../../src/core/thread-owned/index.js';
import type {
  ThreadEventCommitBarrierContext,
  ThreadEventCommitPhase,
  ThreadEventStore,
  ThreadProjectionSnapshot,
} from '../../src/core/thread-owned/index.js';
import {
  THREAD_A,
  THREAD_B,
  featureStateCaptured,
  inputAccepted,
  inputConsumed,
  oracleProjection,
  successionRequested,
  successorReady,
  threadCreated,
} from './helpers.js';

export interface LogicalStoreHarness {
  open(options?: {
    readonly commitBarrier?: (
      phase: ThreadEventCommitPhase,
      context: ThreadEventCommitBarrierContext,
    ) => void | Promise<void>;
  }): Promise<ThreadEventStore>;
  readProjectionSnapshot(threadId: string): Promise<ThreadProjectionSnapshot | null>;
  writeProjectionSnapshot(threadId: string, snapshot: ThreadProjectionSnapshot): Promise<void>;
  dropProjectionSnapshot(threadId: string): Promise<void>;
  close(): Promise<void>;
}

function committed(result: Awaited<ReturnType<ThreadEventStore['commit']>>) {
  expect(result.status).toBe('committed');
  if (result.status !== 'committed') {
    throw new Error(`expected committed, got ${result.status}`);
  }
  return result;
}

export function registerLogicalStoreContract(
  adapterName: string,
  createHarness: () => Promise<LogicalStoreHarness>,
): void {
  describe(`logical thread store contract (${adapterName} adapter)`, () => {
    it('persists committed facts across reopen and keeps duplicate/conflict/order semantics', async () => {
      const harness = await createHarness();
      try {
        const store = await harness.open();
        expect(await store.readCommittedPrefix(THREAD_A)).toEqual([]);
        await expect(store.readProjection(THREAD_A)).rejects.toBeInstanceOf(
          ThreadOwnedValidationError,
        );

        const createRequest = threadCreated({
          expectedPosition: 1,
          idempotencyKey: 'k-create',
          eventId: 'e-create',
          initialSessionId: 's0',
          generation: 3,
        });
        const created = committed(await store.commit(createRequest));
        expect(created.projection).toEqual(oracleProjection([created.fact]));

        const acceptRequest = inputAccepted({
          expectedPosition: 2,
          idempotencyKey: 'k-in',
          eventId: 'e-in',
          cause: 'input',
          inputId: 'in-1',
        });
        const accepted = committed(await store.commit(acceptRequest));
        expect(accepted.projection.pendingInputIds).toEqual(['in-1']);

        // 模拟重启：同一后端新 Store/Adapter 实例只从已提交事实恢复。
        const reopened = await harness.open();
        const prefix = await reopened.readCommittedPrefix(THREAD_A);
        expect(prefix).toEqual([created.fact, accepted.fact]);
        expect(prefix[0]).not.toBe(created.fact);
        expect(prefix[0]!.payload).not.toBe(created.fact.payload);
        const recovered = await reopened.recoverProjection(THREAD_A);
        expect(recovered.source).toBe('snapshot-tail');
        expect(recovered.snapshotStatus).toBe('hit');
        expect(recovered.snapshotThrough).toBe(2);
        expect(recovered.projection).toEqual(oracleProjection(prefix));
        expect(recovered.projection).toEqual(rebuildFrameworkControlProjection(prefix));

        const replay = await reopened.commit({
          ...acceptRequest,
          eventId: 'e-retry',
          expectedPosition: 1,
        });
        expect(replay.status).toBe('duplicate');
        if (replay.status === 'duplicate') expect(replay.fact).toEqual(accepted.fact);

        expect(
          await reopened.commit({
            ...acceptRequest,
            eventId: 'e-conflict',
            expectedPosition: 3,
            payload: { inputId: 'in-different', text: 'different' },
          }),
        ).toMatchObject({ status: 'rejected', reason: 'idempotency_conflict' });

        expect(
          await reopened.commit(
            successionRequested({
              expectedPosition: 99,
              idempotencyKey: 'k-stale',
              eventId: 'e-stale',
              successionId: 'succ-stale',
              candidateSessionId: 's2',
            }),
          ),
        ).toMatchObject({ status: 'rejected', reason: 'out_of_order' });

        expect(await reopened.readCommittedPrefix(THREAD_A)).toEqual(prefix);
      } finally {
        await harness.close();
      }
    });

    it('isolates threads and exposes cursor slices from the logical facts', async () => {
      const harness = await createHarness();
      try {
        const store = await harness.open();
        const shared = {
          expectedPosition: 1,
          idempotencyKey: 'shared-key',
          eventId: 'shared-event',
        };
        const a = committed(
          await store.commit(
            threadCreated({
              threadId: THREAD_A,
              ...shared,
              initialSessionId: 'session-a',
              generation: 1,
            }),
          ),
        );
        const b = committed(
          await store.commit(
            threadCreated({
              threadId: THREAD_B,
              ...shared,
              initialSessionId: 'session-b',
              generation: 4,
            }),
          ),
        );
        const acceptedA = committed(
          await store.commit(
            inputAccepted({
              threadId: THREAD_A,
              expectedPosition: 2,
              idempotencyKey: 'shared-key-2',
              eventId: 'shared-event-2',
              cause: 'input',
              inputId: 'input-a',
            }),
          ),
        );
        committed(
          await store.commit(
            inputAccepted({
              threadId: THREAD_B,
              expectedPosition: 2,
              idempotencyKey: 'shared-key-2',
              eventId: 'shared-event-2',
              cause: 'input',
              inputId: 'input-b',
            }),
          ),
        );

        expect(await store.readCommittedPrefix(THREAD_A)).toEqual([a.fact, acceptedA.fact]);
        expect((await store.readProjection(THREAD_A)).pendingInputIds).toEqual(['input-a']);
        expect((await store.readProjection(THREAD_B)).pendingInputIds).toEqual(['input-b']);

        const sliceFromZero = await store.readFactsAfter(THREAD_A, 0);
        expect(sliceFromZero).toMatchObject({ threadId: THREAD_A, cursor: 0, through: 2 });
        expect(sliceFromZero.facts).toEqual([a.fact, acceptedA.fact]);
        const tail = await store.readFactsAfter(THREAD_A, 1);
        expect(tail.facts).toEqual([acceptedA.fact]);
        await expect(store.readFactsAfter(THREAD_A, 3)).rejects.toBeInstanceOf(
          ThreadOwnedValidationError,
        );
        await expect(store.readFactsAfter(THREAD_A, -1)).rejects.toBeInstanceOf(
          ThreadOwnedValidationError,
        );
        expect(await store.readCommittedPrefix(THREAD_B)).toHaveLength(2);
        void b;
      } finally {
        await harness.close();
      }
    });

    it('never lets a projection cache authorize writes and rebuilds after cache invalidation', async () => {
      const harness = await createHarness();
      try {
        const store = await harness.open();
        const created = committed(
          await store.commit(
            threadCreated({
              expectedPosition: 1,
              idempotencyKey: 'k-create',
              eventId: 'e-create',
              initialSessionId: 's0',
              generation: 1,
            }),
          ),
        );
        const acceptRequest = inputAccepted({
          expectedPosition: 2,
          idempotencyKey: 'k-in',
          eventId: 'e-in',
          cause: 'input',
          inputId: 'in-1',
        });
        const accepted = committed(await store.commit(acceptRequest));
        const prefix = [created.fact, accepted.fact];

        // 自洽但状态与事实不符的缓存：必须失效回退并修复。
        const snapshot = await harness.readProjectionSnapshot(THREAD_A);
        expect(snapshot).not.toBeNull();
        const forged: ThreadProjectionSnapshot = {
          ...snapshot!,
          state: {
            ...snapshot!.state,
            headSessionId: 'forged-head',
            pendingInputIds: ['ghost-input'],
            acceptedInputIds: ['ghost-input'],
          },
        };
        await harness.writeProjectionSnapshot(THREAD_A, forged);

        // 伪造缓存不能授权 input.consumed 或越序位置。
        expect(
          await store.commit(
            inputConsumed({
              expectedPosition: 3,
              idempotencyKey: 'k-consume-ghost',
              eventId: 'e-consume-ghost',
              cause: 'consume',
              inputId: 'ghost-input',
              sessionId: 's0',
            }),
          ),
        ).toMatchObject({ status: 'rejected', reason: 'input_not_pending' });
        expect(
          await store.commit(
            successionRequested({
              expectedPosition: 100,
              idempotencyKey: 'k-forged-position',
              eventId: 'e-forged-position',
              successionId: 'succ-forged',
              candidateSessionId: 's1',
            }),
          ),
        ).toMatchObject({ status: 'rejected', reason: 'out_of_order' });

        const rebuilt = await store.recoverProjection(THREAD_A);
        expect(rebuilt.source).toBe('rebuild');
        expect(rebuilt.snapshotStatus).toBe('invalid');
        expect(rebuilt.projection).toEqual(oracleProjection(prefix));
        expect(rebuilt.projection).toEqual(rebuildFrameworkControlProjection(prefix));

        const repaired = await store.recoverProjection(THREAD_A);
        expect(repaired.source).toBe('snapshot-tail');
        expect(repaired.snapshotStatus).toBe('hit');

        await harness.dropProjectionSnapshot(THREAD_A);
        const missing = await store.recoverProjection(THREAD_A);
        expect(missing.source).toBe('rebuild');
        expect(missing.snapshotStatus).toBe('missing');
        expect(missing.projection).toEqual(oracleProjection(prefix));

        // 重放已提交请求仍为 duplicate，不追加第二份事实。
        const replay = await store.commit({ ...acceptRequest, eventId: 'e-retry' });
        expect(replay.status).toBe('duplicate');
        expect(await store.readCommittedPrefix(THREAD_A)).toEqual(prefix);
      } finally {
        await harness.close();
      }
    });

    it('recovers a fact published before the projection barrier and replays it as duplicate', async () => {
      const harness = await createHarness();
      try {
        const store = await harness.open();
        committed(
          await store.commit(
            threadCreated({
              expectedPosition: 1,
              idempotencyKey: 'k-create',
              eventId: 'e-create',
              initialSessionId: 's0',
              generation: 1,
            }),
          ),
        );
        const crashing = await harness.open({
          commitBarrier(phase) {
            if (phase === 'after-publish') {
              throw new Error('injected after-publish stop');
            }
          },
        });
        const request = successionRequested({
          expectedPosition: 2,
          idempotencyKey: 'k-req-crash',
          eventId: 'e-req-crash',
          cause: 'succession',
          successionId: 'succ-crash',
          candidateSessionId: 's1',
        });
        await expect(crashing.commit(request)).rejects.toThrow('injected after-publish stop');

        const reopened = await harness.open();
        const prefix = await reopened.readCommittedPrefix(THREAD_A);
        expect(prefix).toHaveLength(2);
        expect(prefix[1]).toMatchObject({ position: 2, kind: 'succession.requested' });
        const recovered = await reopened.recoverProjection(THREAD_A);
        expect(recovered.source).toBe('snapshot-tail');
        expect(recovered.snapshotStatus).toBe('hit');
        expect(recovered.snapshotThrough).toBe(1);
        expect(recovered.projection).toEqual(oracleProjection(prefix));

        const retried = await reopened.commit(request);
        expect(retried.status).toBe('duplicate');
        expect(await reopened.readCommittedPrefix(THREAD_A)).toEqual(prefix);
      } finally {
        await harness.close();
      }
    });

    it('rebuilds logical Feature state and message surface projections from facts', async () => {
      const harness = await createHarness();
      try {
        const store = await harness.open();
        committed(
          await store.commit(
            threadCreated({
              expectedPosition: 1,
              idempotencyKey: 'k-create',
              eventId: 'e-create',
              initialSessionId: 's0',
              generation: 1,
            }),
          ),
        );
        committed(
          await store.commit(
            featureStateCaptured({
              expectedPosition: 2,
              idempotencyKey: 'k-state-1',
              eventId: 'e-state-1',
              version: 1,
              parentVersion: null,
              source: { sessionId: 's0', generation: 1 },
              snapshot: { cursor: 7, nested: { ok: true } },
            }),
          ),
        );
        committed(
          await store.commit(
            inputAccepted({
              expectedPosition: 3,
              idempotencyKey: 'k-in',
              eventId: 'e-in',
              cause: 'input',
              inputId: 'in-1',
            }),
          ),
        );

        const reopened = await harness.open();
        const prefix = await reopened.readCommittedPrefix(THREAD_A);
        expect(await reopened.readFeatureStates(THREAD_A)).toEqual(
          projectFeatureStates(prefix),
        );
        expect((await reopened.readFeatureStates(THREAD_A)).views[0]).toMatchObject({
          featureId: 'feature-a',
          status: 'live',
          version: 1,
        });
        expect(await reopened.readContextBlocks(THREAD_A)).toMatchObject({
          threadId: THREAD_A,
          blocks: [],
        });
        expect((await reopened.readSessionSurface(THREAD_A)).entries).toEqual([]);
      } finally {
        await harness.close();
      }
    });

    it('settles a reopened succession from committed facts', async () => {
      const harness = await createHarness();
      try {
        const store = await harness.open();
        committed(
          await store.commit(
            threadCreated({
              expectedPosition: 1,
              idempotencyKey: 'k-create',
              eventId: 'e-create',
              initialSessionId: 's0',
              generation: 1,
            }),
          ),
        );
        committed(
          await store.commit(
            successionRequested({
              expectedPosition: 2,
              idempotencyKey: 'k-req',
              eventId: 'e-req',
              cause: 'succession',
              successionId: 'succ-reopen',
              candidateSessionId: 's1',
            }),
          ),
        );
        committed(
          await store.commit(
            successorReady({
              expectedPosition: 3,
              idempotencyKey: 'k-ready',
              eventId: 'e-ready',
              cause: 'succession',
              successionId: 'succ-reopen',
              candidateSessionId: 's1',
            }),
          ),
        );
        const reopened = await harness.open();
        const projection = await reopened.readProjection(THREAD_A);
        expect(projection.headFrozen).toBe(true);
        expect(projection.succession).toEqual({
          successionId: 'succ-reopen',
          candidateSessionId: 's1',
          phase: 'ready',
        });
        const settled = await reopened.settleSuccessionAfterReopen(THREAD_A, {
          eventId: 'e-settle',
          idempotencyKey: 'k-settle',
          cause: 'reopen',
          successionId: 'succ-reopen',
        });
        expect(settled.status).toBe('committed');
        if (settled.status === 'committed') {
          expect(settled.fact.kind).toBe('succession.failed');
          expect(settled.projection).toMatchObject({
            headSessionId: 's0',
            headFrozen: false,
            succession: null,
          });
        }
        const settledPrefix = await reopened.readCommittedPrefix(THREAD_A);
        expect(settledPrefix).toHaveLength(4);
        expect(settledPrefix[3]!.kind).toBe('succession.failed');
        expect(await reopened.readProjection(THREAD_A)).toEqual(oracleProjection(settledPrefix));
      } finally {
        await harness.close();
      }
    });
  });
}
