/**
 * WO-02 固定判据：可重启事实账本、缓存失效回退、跨线程隔离与损坏账本显式失败。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ThreadEventStore,
  ThreadOwnedStoreError,
  ThreadOwnedValidationError,
  createInputReceipt,
  rebuildFrameworkControlProjection,
} from '../../src/core/thread-owned/index.js';
import type {
  EventEnvelope,
  FrameworkControlProjection,
  ThreadEventCommitRequest,
  ThreadEventCommitResult,
  ThreadEventRejectionReason,
  ThreadProjectionRecovery,
} from '../../src/core/thread-owned/index.js';
import {
  THREAD_A,
  THREAD_B,
  headAdvanced,
  inputAccepted,
  inputConsumed,
  oracleProjection,
  successionRequested,
  successorReady,
  threadArchived,
  threadCreated,
} from './helpers.js';

const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-thread-store-'));
  roots.push(root);
  return root;
}

function committed(result: ThreadEventCommitResult) {
  expect(result.status).toBe('committed');
  if (result.status !== 'committed') {
    throw new Error(`expected committed, got ${result.status}`);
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

function eventFile(layout: ReturnType<ThreadEventStore['layoutFor']>, position: number): string {
  return join(layout.eventsDir, `${position}.json`);
}

async function listEventFiles(layout: ReturnType<ThreadEventStore['layoutFor']>): Promise<string[]> {
  try {
    return (await readdir(layout.eventsDir)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function expectCorrupted(
  promise: Promise<unknown>,
  expectedReason?: ThreadEventRejectionReason,
): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ThreadOwnedStoreError);
    const storeError = error as ThreadOwnedStoreError;
    expect(storeError.code).toBe('corrupted_ledger');
    if (expectedReason) {
      expect(storeError.reason).toBe(expectedReason);
    }
    return;
  }
  throw new Error('expected ThreadOwnedStoreError');
}

async function commitSuccession(
  store: ThreadEventStore,
  input: {
    readonly threadId?: string;
    readonly fromSessionId: string;
    readonly toSessionId: string;
    readonly startPosition: number;
    readonly tag: string;
  },
) {
  const threadId = input.threadId ?? THREAD_A;
  const successionId = `succ-${input.tag}`;
  const requested = committed(
    await store.commit(
      successionRequested({
        threadId,
        expectedPosition: input.startPosition,
        idempotencyKey: `k-req-${input.tag}`,
        eventId: `e-req-${input.tag}`,
        cause: 'succession',
        successionId,
        candidateSessionId: input.toSessionId,
      }),
    ),
  );
  const ready = committed(
    await store.commit(
      successorReady({
        threadId,
        expectedPosition: input.startPosition + 1,
        idempotencyKey: `k-ready-${input.tag}`,
        eventId: `e-ready-${input.tag}`,
        cause: 'succession',
        successionId,
        candidateSessionId: input.toSessionId,
      }),
    ),
  );
  const advanced = committed(
    await store.commit(
      headAdvanced({
        threadId,
        expectedPosition: input.startPosition + 2,
        idempotencyKey: `k-advance-${input.tag}`,
        eventId: `e-advance-${input.tag}`,
        cause: 'succession',
        successionId,
        fromSessionId: input.fromSessionId,
        toSessionId: input.toSessionId,
      }),
    ),
  );
  return {
    requested,
    ready,
    advanced,
    facts: [requested.fact, ready.fact, advanced.fact],
  };
}

async function history(root: string, threadId = THREAD_A) {
  const store = new ThreadEventStore({ rootDir: root });
  const created = committed(
    await store.commit(
      threadCreated({
        threadId,
        expectedPosition: 1,
        idempotencyKey: `k-create-${threadId}`,
        eventId: `e-create-${threadId}`,
        initialSessionId: 's0',
        generation: 2,
      }),
    ),
  );
  const accepted = committed(
    await store.commit(
      inputAccepted({
        threadId,
        expectedPosition: 2,
        idempotencyKey: `k-input-${threadId}`,
        eventId: `e-input-${threadId}`,
        cause: 'input',
        inputId: `in-1-${threadId}`,
      }),
    ),
  );
  const succession = await commitSuccession(store, {
    threadId,
    fromSessionId: 's0',
    toSessionId: 's1',
    startPosition: 3,
    tag: `history-${threadId}`,
  });
  return {
    store,
    created,
    accepted,
    head: succession.advanced,
    prefix: [created.fact, accepted.fact, ...succession.facts],
  };
}

function expectProjectionEqual(
  actual: FrameworkControlProjection,
  expected: FrameworkControlProjection,
): void {
  expect(actual).toEqual(expected);
}

interface SnapshotJson {
  formatVersion: number;
  threadId: string;
  through: number;
  prefixDigest: string;
  state: {
    headSessionId: string;
    generation: number;
    runtimeStatus: string;
    archived: boolean;
    succession: {
      successionId: string;
      candidateSessionId: string;
      phase: string;
    } | null;
    usedSuccessionIds: string[];
    historicalSessionIds: string[];
    pendingInputIds: string[];
    acceptedInputIds: string[];
    eventIds: string[];
    idempotencyKeys: string[];
  };
  digest: string;
}

/** 按快照格式重算自洽摘要，用来模拟“摘要正确但状态与事实不符”的错误缓存。 */
function recomputeSnapshotDigest(snapshot: Omit<SnapshotJson, 'digest'>): string {
  const hash = createHash('sha256');
  hash.update(
    JSON.stringify([
      snapshot.formatVersion,
      snapshot.threadId,
      snapshot.through,
      snapshot.prefixDigest,
      snapshot.state.headSessionId,
      snapshot.state.generation,
      snapshot.state.runtimeStatus,
      snapshot.state.archived,
      snapshot.state.succession === null
        ? null
        : [
            snapshot.state.succession.successionId,
            snapshot.state.succession.candidateSessionId,
            snapshot.state.succession.phase,
          ],
      snapshot.state.usedSuccessionIds,
      snapshot.state.historicalSessionIds,
      snapshot.state.pendingInputIds,
      snapshot.state.acceptedInputIds,
      snapshot.state.eventIds,
      snapshot.state.idempotencyKeys,
    ]),
  );
  return `sha256:${hash.digest('hex')}`;
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('thread-owned event store (WO-02)', () => {
  it('persists committed facts across store instances and handles duplicate, conflict and order checks', async () => {
    const root = await freshRoot();
    const store = new ThreadEventStore({ rootDir: root });

    expect(await store.readCommittedPrefix(THREAD_A)).toEqual([]);
    await expect(store.readProjection(THREAD_A)).rejects.toBeInstanceOf(ThreadOwnedValidationError);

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
    expect(createInputReceipt(accepted.fact)).toEqual({
      inputId: 'in-1',
      threadId: THREAD_A,
      position: 2,
      eventId: 'e-in',
    });

    const layout = store.layoutFor(THREAD_A);
    expect(await listEventFiles(layout)).toEqual(['1.json', '2.json']);

    const reopened = new ThreadEventStore({ rootDir: root });
    const recovered = await reopened.recoverProjection(THREAD_A);
    expect(recovered.source).toBe('snapshot-tail');
    expect(recovered.snapshotStatus).toBe('hit');
    expect(recovered.snapshotThrough).toBe(2);
    expectProjectionEqual(
      recovered.projection,
      oracleProjection([created.fact, accepted.fact]),
    );
    expect(recovered.projection).toEqual(
      rebuildFrameworkControlProjection([created.fact, accepted.fact]),
    );

    const succession = await commitSuccession(reopened, {
      fromSessionId: 's0',
      toSessionId: 's1',
      startPosition: 3,
      tag: 'main',
    });
    const head = succession.advanced;
    expect(head.projection.headSessionId).toBe('s1');
    expect(head.projection).toEqual(
      oracleProjection([created.fact, accepted.fact, ...succession.facts]),
    );

    const retry = {
      ...acceptRequest,
      eventId: 'e-in-retry',
      expectedPosition: 1,
    } as ThreadEventCommitRequest;
    const replayed = duplicate(await reopened.commit(retry));
    expect(replayed.fact).toEqual(accepted.fact);
    expect(replayed.projection).toEqual(
      oracleProjection([created.fact, accepted.fact, ...succession.facts]),
    );
    expect(await listEventFiles(layout)).toEqual([
      '1.json',
      '2.json',
      '3.json',
      '4.json',
      '5.json',
    ]);

    expect(
      await reopened.commit({
        ...acceptRequest,
        eventId: 'e-in-conflict',
        expectedPosition: 6,
        payload: { inputId: 'in-different' },
      } as ThreadEventCommitRequest),
    ).toMatchObject({ status: 'rejected', reason: 'idempotency_conflict' });

    expect(
      await reopened.commit(
        successionRequested({
          expectedPosition: 99,
          idempotencyKey: 'k-head-stale',
          eventId: 'e-head-stale',
          successionId: 'succ-stale',
          candidateSessionId: 's2',
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'out_of_order' });

    const archived = committed(
      await reopened.commit(
        threadArchived({
          expectedPosition: 6,
          idempotencyKey: 'k-archive',
          eventId: 'e-archive',
        }),
      ),
    );
    expect(archived.projection.archived).toBe(true);
    expect(archived.projection.authority).toBeNull();
    expect(
      await reopened.commit(
        successionRequested({
          expectedPosition: 7,
          idempotencyKey: 'k-after-archive',
          eventId: 'e-after-archive',
          successionId: 'succ-after-archive',
          candidateSessionId: 's2',
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'thread_archived' });

    const afterRestart = new ThreadEventStore({ rootDir: root });
    const finalPrefix = await afterRestart.readCommittedPrefix(THREAD_A);
    expect(finalPrefix).toHaveLength(6);
    expect(await afterRestart.readProjection(THREAD_A)).toEqual(oracleProjection(finalPrefix));
    expect(await afterRestart.readProjection(THREAD_A)).toEqual(
      rebuildFrameworkControlProjection(finalPrefix),
    );
  });

  it('isolates threads sharing the same positions, event ids and idempotency keys', async () => {
    const root = await freshRoot();
    const store = new ThreadEventStore({ rootDir: root });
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
    expect(a.fact.threadId).toBe(THREAD_A);
    expect(b.fact.threadId).toBe(THREAD_B);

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

    expect(acceptedA.projection.pendingInputIds).toEqual(['input-a']);
    expect((await store.readProjection(THREAD_B)).pendingInputIds).toEqual(['input-b']);

    const layoutA = store.layoutFor(THREAD_A);
    const layoutB = store.layoutFor(THREAD_B);
    expect(layoutA.threadDir).not.toBe(layoutB.threadDir);
    expect(await listEventFiles(layoutA)).toEqual(['1.json', '2.json']);

    // 破坏 A 的账本不影响 B。
    await writeFile(eventFile(layoutA, 2), '{broken', 'utf8');
    await expectCorrupted(store.readCommittedPrefix(THREAD_A));
    const prefixB = await store.readCommittedPrefix(THREAD_B);
    expect(prefixB).toHaveLength(2);
    expect(await store.readProjection(THREAD_B)).toEqual(oracleProjection(prefixB));
    await commitSuccession(store, {
      threadId: THREAD_B,
      fromSessionId: 'session-b',
      toSessionId: 'session-b2',
      startPosition: 3,
      tag: 'thread-b',
    });
    expect((await store.readProjection(THREAD_B)).headSessionId).toBe('session-b2');
  });

  it('replays order-sensitive head facts through a stale snapshot plus tail', async () => {
    const root = await freshRoot();
    const writer = new ThreadEventStore({ rootDir: root });
    const created = committed(
      await writer.commit(
        threadCreated({
          threadId: THREAD_A,
          expectedPosition: 1,
          idempotencyKey: 'k-create',
          eventId: 'e-create',
          initialSessionId: 's0',
          generation: 1,
        }),
      ),
    );
    const first = await commitSuccession(writer, {
      fromSessionId: 's0',
      toSessionId: 's1',
      startPosition: 2,
      tag: 'order-1',
    });
    const snapshotAtFour = await readFile(writer.layoutFor(THREAD_A).snapshotFile, 'utf8');
    expect(first.advanced.projection.headSessionId).toBe('s1');

    const requested2 = committed(
      await writer.commit(
        successionRequested({
          threadId: THREAD_A,
          expectedPosition: 5,
          idempotencyKey: 'k-req-order-2',
          eventId: 'e-req-order-2',
          cause: 'succession',
          successionId: 'succ-order-2',
          candidateSessionId: 's2',
        }),
      ),
    );
    committed(
      await writer.commit(
        successorReady({
          threadId: THREAD_A,
          expectedPosition: 6,
          idempotencyKey: 'k-ready-order-2',
          eventId: 'e-ready-order-2',
          cause: 'succession',
          successionId: 'succ-order-2',
          candidateSessionId: 's2',
        }),
      ),
    );

    const blocking = new ThreadEventStore({
      rootDir: root,
      commitBarrier(phase) {
        if (phase === 'after-publish') {
          throw new Error('injected after-publish stop');
        }
      },
    });
    const head2Request = headAdvanced({
      threadId: THREAD_A,
      expectedPosition: 7,
      idempotencyKey: 'k-advance-order-2',
      eventId: 'e-advance-order-2',
      cause: 'succession',
      successionId: 'succ-order-2',
      fromSessionId: 's1',
      toSessionId: 's2',
    });
    await expect(blocking.commit(head2Request)).rejects.toThrow('injected after-publish stop');

    const reopened = new ThreadEventStore({ rootDir: root });
    const prefix = await reopened.readCommittedPrefix(THREAD_A);
    expect(prefix).toHaveLength(7);
    expect(prefix[0].payload).toEqual({ initialSessionId: 's0', generation: 1 });
    expect(prefix[6]).toMatchObject({
      position: 7,
      kind: 'thread.head.advanced',
      payload: { successionId: 'succ-order-2', fromSessionId: 's1', toSessionId: 's2' },
    });
    const recovered = await reopened.recoverProjection(THREAD_A);
    expect(recovered.source).toBe('snapshot-tail');
    expect(recovered.snapshotStatus).toBe('hit');
    expect(recovered.snapshotThrough).toBe(6);
    expect(recovered.projection.headSessionId).toBe('s2');
    expect(recovered.projection).toEqual(oracleProjection(prefix));
    expect(recovered.projection).toEqual(rebuildFrameworkControlProjection(prefix));

    // 手工回退到更早的合法快照：前缀摘要仍匹配，尾部重放必须给出与零起点相同结果。
    await writeFile(
      reopened.layoutFor(THREAD_A).snapshotFile,
      snapshotAtFour,
      'utf8',
    );
    const stale = await reopened.recoverProjection(THREAD_A);
    expect(stale.source).toBe('snapshot-tail');
    expect(stale.snapshotThrough).toBe(4);
    expect(stale.projection).toEqual(oracleProjection(prefix));
    expect(stale.projection.historicalSessionIds).toEqual(['s0', 's1']);

    // 反向 head 顺序的另一条 Thread 必须得到不同 head。
    const other = new ThreadEventStore({ rootDir: root });
    committed(
      await other.commit(
        threadCreated({
          threadId: THREAD_B,
          expectedPosition: 1,
          idempotencyKey: 'k-create-b',
          eventId: 'e-create-b',
          initialSessionId: 's0',
          generation: 1,
        }),
      ),
    );
    await commitSuccession(other, {
      threadId: THREAD_B,
      fromSessionId: 's0',
      toSessionId: 's2',
      startPosition: 2,
      tag: 'order-b2',
    });
    await commitSuccession(other, {
      threadId: THREAD_B,
      fromSessionId: 's2',
      toSessionId: 's1',
      startPosition: 5,
      tag: 'order-b1',
    });
    expect((await other.readProjection(THREAD_B)).headSessionId).toBe('s1');
    expect((await other.readProjection(THREAD_B)).historicalSessionIds).toEqual(['s0', 's2']);
    expect(created.fact.position).toBe(1);
    expect(requested2.fact.position).toBe(5);
  });

  it('falls back to zero-based rebuild for missing, corrupt, forged, wrong-thread and oversized snapshots', async () => {
    const root = await freshRoot();
    const { store, prefix } = await history(root);
    const layout = store.layoutFor(THREAD_A);
    const expected = oracleProjection(prefix);
    const originalSnapshot = await readFile(layout.snapshotFile, 'utf8');

    const scenarios: Array<{
      readonly name: string;
      readonly status: 'missing' | 'invalid';
      readonly mutate: () => Promise<void>;
    }> = [
      {
        name: 'missing snapshot',
        status: 'missing',
        mutate: async () => {
          await unlink(layout.snapshotFile);
        },
      },
      {
        name: 'invalid JSON',
        status: 'invalid',
        mutate: async () => {
          await writeFile(layout.snapshotFile, '{"broken":', 'utf8');
        },
      },
      {
        name: 'non-object JSON',
        status: 'invalid',
        mutate: async () => {
          await writeFile(layout.snapshotFile, '[]', 'utf8');
        },
      },
      {
        name: 'tampered head without digest update',
        status: 'invalid',
        mutate: async () => {
          const parsed = JSON.parse(originalSnapshot) as {
            state: { headSessionId: string };
          };
          parsed.state.headSessionId = 'forged-head';
          await writeFile(layout.snapshotFile, JSON.stringify(parsed), 'utf8');
        },
      },
      {
        name: 'tampered digest',
        status: 'invalid',
        mutate: async () => {
          const parsed = JSON.parse(originalSnapshot) as { digest: string };
          parsed.digest = `sha256:${'0'.repeat(64)}`;
          await writeFile(layout.snapshotFile, JSON.stringify(parsed), 'utf8');
        },
      },
      {
        name: 'wrong thread binding',
        status: 'invalid',
        mutate: async () => {
          const parsed = JSON.parse(originalSnapshot) as { threadId: string };
          parsed.threadId = THREAD_B;
          await writeFile(layout.snapshotFile, JSON.stringify(parsed), 'utf8');
        },
      },
      {
        name: 'through beyond journal',
        status: 'invalid',
        mutate: async () => {
          const parsed = JSON.parse(originalSnapshot) as { through: number };
          parsed.through = 99;
          await writeFile(layout.snapshotFile, JSON.stringify(parsed), 'utf8');
        },
      },
      {
        name: 'missing pending state field',
        status: 'invalid',
        mutate: async () => {
          const parsed = JSON.parse(originalSnapshot) as {
            state: { pendingInputIds: string[] };
          };
          parsed.state.pendingInputIds = [];
          await writeFile(layout.snapshotFile, JSON.stringify(parsed), 'utf8');
        },
      },
      {
        name: 'unexpected snapshot field',
        status: 'invalid',
        mutate: async () => {
          const parsed = JSON.parse(originalSnapshot) as Record<string, unknown>;
          parsed.extra = true;
          await writeFile(layout.snapshotFile, JSON.stringify(parsed), 'utf8');
        },
      },
    ];

    for (const scenario of scenarios) {
      await writeFile(layout.snapshotFile, originalSnapshot, 'utf8');
      await scenario.mutate();
      const recovered = await new ThreadEventStore({ rootDir: root }).recoverProjection(THREAD_A);
      expect(recovered.source, scenario.name).toBe('rebuild');
      expect(recovered.snapshotStatus, scenario.name).toBe(scenario.status);
      expect(recovered.snapshotThrough, scenario.name).toBeNull();
      expectProjectionEqual(recovered.projection, expected);
      expect(recovered.projection, scenario.name).toEqual(rebuildFrameworkControlProjection(prefix));

      // 回退后缓存被修复，下一次读取可以走快照命中路径。
      const repaired = await new ThreadEventStore({ rootDir: root }).recoverProjection(THREAD_A);
      expect(repaired.source, `${scenario.name} after repair`).toBe('snapshot-tail');
      expect(repaired.snapshotStatus, `${scenario.name} after repair`).toBe('hit');
      expectProjectionEqual(repaired.projection, expected);
    }
  });

  it('never lets a forged or corrupted projection snapshot authorize writes', async () => {
    const root = await freshRoot();
    const store = new ThreadEventStore({ rootDir: root });
    const layout = store.layoutFor(THREAD_A);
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

    const forged = {
      formatVersion: 3,
      threadId: THREAD_A,
      through: 99,
      prefixDigest: `sha256:${'a'.repeat(64)}`,
      state: {
        headSessionId: 'forged-head',
        generation: 1,
        archived: false,
        succession: null,
        usedSuccessionIds: [],
        historicalSessionIds: [],
        pendingInputIds: ['ghost-input'],
        acceptedInputIds: ['ghost-input'],
        eventIds: [],
        idempotencyKeys: [],
      },
      digest: `sha256:${'b'.repeat(64)}`,
    };
    await writeFile(layout.snapshotFile, JSON.stringify(forged), 'utf8');

    // 重放已存在幂等键仍是 duplicate，不追加第二份事实。
    const replay = duplicate(await store.commit({ ...acceptRequest, eventId: 'e-retry' } as ThreadEventCommitRequest));
    expect(replay.fact).toEqual(accepted.fact);
    expect(await listEventFiles(layout)).toEqual(['1.json', '2.json']);

    // 伪造快照中的 ghost input 不能授权 input.consumed。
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
    expect(await listEventFiles(layout)).toEqual(['1.json', '2.json']);

    // 伪造的 through=99 不能授权在 position 100 写入。
    expect(
      await store.commit(
        successionRequested({
          expectedPosition: 100,
          idempotencyKey: 'k-forged-position',
          eventId: 'e-forged-position',
          successionId: 'succ-forged-position',
          candidateSessionId: 'forged-session',
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'out_of_order' });
    expect(await listEventFiles(layout)).toEqual(['1.json', '2.json']);

    // 真实位置仍按账本判定并产生来自事实前缀的投影。
    const succession = await commitSuccession(store, {
      fromSessionId: 's0',
      toSessionId: 's1',
      startPosition: 3,
      tag: 'forged-cache',
    });
    const head = succession.advanced;
    expect(head.projection.headSessionId).toBe('s1');
    expect(head.projection.pendingInputIds).toEqual(['in-1']);
    expect(head.projection).toEqual(
      oracleProjection([...prefix, ...succession.facts]),
    );

    // 提交写入了新的合法缓存；再次放入伪造缓存仍不能改变读取结果。
    const forgedAgain = {
      ...forged,
      through: 5,
      prefixDigest: `sha256:${'c'.repeat(64)}`,
      digest: `sha256:${'d'.repeat(64)}`,
    };
    await writeFile(layout.snapshotFile, JSON.stringify(forgedAgain), 'utf8');
    const recovered = await store.recoverProjection(THREAD_A);
    expect(recovered.source).toBe('rebuild');
    expect(recovered.snapshotStatus).toBe('invalid');
    expect(recovered.projection).toEqual(
      oracleProjection([...prefix, ...succession.facts]),
    );
  });

  it('fails explicitly on a corrupted ledger and never lets a valid snapshot mask it', async () => {
    const root = await freshRoot();
    const { store, prefix } = await history(root);
    const layout = store.layoutFor(THREAD_A);

    // 合法快照存在时破坏前缀事实：摘要失配 → 回退重建 → 显式损坏失败。
    await writeFile(eventFile(layout, 2), '{"truncated":', 'utf8');
    await expectCorrupted(store.readCommittedPrefix(THREAD_A), 'invalid_event');
    await expectCorrupted(store.readProjection(THREAD_A));
    await expectCorrupted(
      store.commit(
        successionRequested({
          expectedPosition: 6,
          idempotencyKey: 'k-next',
          eventId: 'e-next',
          successionId: 'succ-next',
          candidateSessionId: 's2',
        }),
      ),
      'invalid_event',
    );

    // 缺号。
    await writeFile(eventFile(layout, 2), JSON.stringify(prefix[1]), 'utf8');
    await unlink(eventFile(layout, 2));
    await expectCorrupted(store.readCommittedPrefix(THREAD_A), 'out_of_order');
    await expectCorrupted(store.readProjection(THREAD_A), 'out_of_order');

    // 恢复后验证语义损坏：位置越序。
    await writeFile(eventFile(layout, 2), JSON.stringify(prefix[1]), 'utf8');
    const badPosition = structuredClone(prefix[1]) as Record<string, unknown>;
    badPosition.position = 9;
    await writeFile(eventFile(layout, 2), JSON.stringify(badPosition), 'utf8');
    await expectCorrupted(store.readCommittedPrefix(THREAD_A), 'out_of_order');
    await expectCorrupted(store.readProjection(THREAD_A), 'out_of_order');

    // 恢复后验证重复幂等键。
    await writeFile(eventFile(layout, 2), JSON.stringify(prefix[1]), 'utf8');
    const duplicateKey = structuredClone(prefix[2]) as Record<string, unknown>;
    duplicateKey.idempotencyKey = prefix[0].idempotencyKey;
    await writeFile(eventFile(layout, 3), JSON.stringify(duplicateKey), 'utf8');
    await expectCorrupted(store.readCommittedPrefix(THREAD_A), 'idempotency_conflict');

    // 恢复后验证跨线程内容。
    await writeFile(eventFile(layout, 3), JSON.stringify(prefix[2]), 'utf8');
    const crossThread = structuredClone(prefix[2]) as Record<string, unknown>;
    crossThread.threadId = THREAD_B;
    await writeFile(eventFile(layout, 3), JSON.stringify(crossThread), 'utf8');
    await expectCorrupted(store.readCommittedPrefix(THREAD_A), 'thread_mismatch');

    // 恢复后验证意外字段与意外文件。
    await writeFile(eventFile(layout, 3), JSON.stringify(prefix[2]), 'utf8');
    const extraField = { ...structuredClone(prefix[2]), extra: 'nope' };
    await writeFile(eventFile(layout, 3), JSON.stringify(extraField), 'utf8');
    await expectCorrupted(store.readCommittedPrefix(THREAD_A), 'invalid_event');

    await writeFile(eventFile(layout, 3), JSON.stringify(prefix[2]), 'utf8');
    await writeFile(join(layout.eventsDir, 'notes.txt'), 'unexpected', 'utf8');
    await expectCorrupted(store.readCommittedPrefix(THREAD_A), 'invalid_event');
    await unlink(join(layout.eventsDir, 'notes.txt'));

    // 尾部损坏也显式失败：先制造滞后快照，再破坏尾部事实。
    const staleRoot = await freshRoot();
    const writer = new ThreadEventStore({ rootDir: staleRoot });
    const c = committed(
      await writer.commit(
        threadCreated({
          expectedPosition: 1,
          idempotencyKey: 'k-c',
          eventId: 'e-c',
          initialSessionId: 's0',
          generation: 1,
        }),
      ),
    );
    committed(
      await writer.commit(
        successionRequested({
          threadId: THREAD_A,
          expectedPosition: 2,
          idempotencyKey: 'k-req-tail',
          eventId: 'e-req-tail',
          cause: 'succession',
          successionId: 'succ-tail',
          candidateSessionId: 's1',
        }),
      ),
    );
    committed(
      await writer.commit(
        successorReady({
          threadId: THREAD_A,
          expectedPosition: 3,
          idempotencyKey: 'k-ready-tail',
          eventId: 'e-ready-tail',
          cause: 'succession',
          successionId: 'succ-tail',
          candidateSessionId: 's1',
        }),
      ),
    );
    const blocking = new ThreadEventStore({
      rootDir: staleRoot,
      commitBarrier(phase) {
        if (phase === 'after-publish') throw new Error('stop after publish');
      },
    });
    await expect(
      blocking.commit(
        headAdvanced({
          threadId: THREAD_A,
          expectedPosition: 4,
          idempotencyKey: 'k-advance-tail',
          eventId: 'e-advance-tail',
          cause: 'succession',
          successionId: 'succ-tail',
          fromSessionId: 's0',
          toSessionId: 's1',
        }),
      ),
    ).rejects.toThrow('stop after publish');
    await writeFile(eventFile(writer.layoutFor(THREAD_A), 4), '{tail-broken', 'utf8');
    await expectCorrupted(
      new ThreadEventStore({ rootDir: staleRoot }).recoverProjection(THREAD_A),
      'invalid_event',
    );
    expect(c.fact.position).toBe(1);
  });

  it('captures one request value snapshot before the first await and reuses it across retries', async () => {
    const root = await freshRoot();
    const store = new ThreadEventStore({ rootDir: root });
    const createRequest = threadCreated({
      threadId: THREAD_A,
      expectedPosition: 1,
      idempotencyKey: 'k-create',
      eventId: 'e-create',
      initialSessionId: 's0',
      generation: 1,
    });
    const createPayload = createRequest.payload as { initialSessionId: string; generation: number };

    const pending = store.commit(createRequest);
    // 同步修改调用方越对象：发生在本调用首个 await 之前。
    (createRequest as { threadId: string }).threadId = THREAD_B;
    (createRequest as { expectedPosition: number }).expectedPosition = 99;
    (createRequest as { idempotencyKey: string }).idempotencyKey = 'mutated-key';
    (createRequest as { eventId: string }).eventId = 'mutated-event';
    (createRequest as { cause: string }).cause = 'mutated-cause';
    (createRequest as { kind: string }).kind = 'input.accepted';
    createPayload.initialSessionId = 'mutated-session';
    createPayload.generation = 88;

    expect(Object.isFrozen(createRequest)).toBe(false);
    expect(Object.isFrozen(createPayload)).toBe(false);

    const created = committed(await pending);
    expect(created.fact).toMatchObject({
      threadId: THREAD_A,
      position: 1,
      kind: 'thread.created',
      cause: 'test',
      idempotencyKey: 'k-create',
      eventId: 'e-create',
      payload: { initialSessionId: 's0', generation: 1 },
    });
    expect(await store.readCommittedPrefix(THREAD_A)).toEqual([created.fact]);
    expect(await store.readCommittedPrefix(THREAD_B)).toEqual([]);
    expect((await store.readProjection(THREAD_A)).headSessionId).toBe('s0');
    expect((await store.recoverProjection(THREAD_A)).source).toBe('snapshot-tail');
    // 存储不冻结调用方载荷。
    createPayload.initialSessionId = 'still-mutable';
    expect(Object.isFrozen(createPayload)).toBe(false);

    // 首个 await 之后（屏障暂停期间）再修改原请求，仍必须使用同一快照。
    const headRequest = successionRequested({
      threadId: THREAD_A,
      expectedPosition: 2,
      idempotencyKey: 'k-head',
      eventId: 'e-head',
      cause: 'succession',
      successionId: 'succ-snapshot',
      candidateSessionId: 's1',
    });
    const headPayload = headRequest.payload as {
      successionId: string;
      candidateSessionId: string;
    };
    const entered = deferred();
    const release = deferred();
    const mutatingStore = new ThreadEventStore({
      rootDir: root,
      async commitBarrier(phase) {
        if (phase === 'before-publish') {
          entered.resolve();
          await release.promise;
        }
      },
    });
    const pendingHead = mutatingStore.commit(headRequest);
    await entered.promise;
    (headRequest as { threadId: string }).threadId = THREAD_B;
    (headRequest as { expectedPosition: number }).expectedPosition = 99;
    (headRequest as { idempotencyKey: string }).idempotencyKey = 'mutated-head-key';
    (headRequest as { eventId: string }).eventId = 'mutated-head-event';
    (headRequest as { cause: string }).cause = 'mutated-head-cause';
    (headRequest as { kind: string }).kind = 'input.accepted';
    headPayload.candidateSessionId = 'mutated-session';
    release.resolve();

    const head = committed(await pendingHead);
    expect(head.fact).toMatchObject({
      threadId: THREAD_A,
      position: 2,
      kind: 'succession.requested',
      cause: 'succession',
      idempotencyKey: 'k-head',
      eventId: 'e-head',
      payload: { successionId: 'succ-snapshot', candidateSessionId: 's1' },
    });
    expect(await store.readCommittedPrefix(THREAD_A)).toHaveLength(2);
    expect(await store.readCommittedPrefix(THREAD_B)).toEqual([]);
    expect((await store.readProjection(THREAD_A)).headSessionId).toBe('s0');
    expect((await store.readProjection(THREAD_A)).headFrozen).toBe(true);
    expect((await store.readProjection(THREAD_A)).succession).toEqual({
      successionId: 'succ-snapshot',
      candidateSessionId: 's1',
      phase: 'preparing',
    });

    // 竞争败者重新判定时也使用原请求快照，而不是已被修改的请求对象。
    const raceRoot = await freshRoot();
    const seed = new ThreadEventStore({ rootDir: raceRoot });
    committed(
      await seed.commit(
        threadCreated({
          threadId: THREAD_A,
          expectedPosition: 1,
          idempotencyKey: 'k-seed',
          eventId: 'e-seed',
          initialSessionId: 's0',
          generation: 1,
        }),
      ),
    );
    let arrivals = 0;
    const bothArrived = deferred();
    const gateA = deferred();
    const gateB = deferred();
    const racingStore = (gate: { readonly promise: Promise<void> }) =>
      new ThreadEventStore({
        rootDir: raceRoot,
        async commitBarrier(phase) {
          if (phase === 'before-publish') {
            arrivals += 1;
            if (arrivals === 2) bothArrived.resolve();
            await gate.promise;
          }
        },
      });
    const requestA = successionRequested({
      threadId: THREAD_A,
      expectedPosition: 2,
      idempotencyKey: 'k-race-a',
      eventId: 'e-race-a',
      successionId: 'succ-race-a',
      candidateSessionId: 'session-a',
    });
    const requestB = successionRequested({
      threadId: THREAD_A,
      expectedPosition: 2,
      idempotencyKey: 'k-race-b',
      eventId: 'e-race-b',
      successionId: 'succ-race-b',
      candidateSessionId: 'session-b',
    });
    const raceA = racingStore(gateA).commit(requestA);
    const raceB = racingStore(gateB).commit(requestB);
    await bothArrived.promise;
    (requestB as { threadId: string }).threadId = THREAD_B;
    (requestB as { eventId: string }).eventId = 'mutated-race-event';
    (requestB.payload as { candidateSessionId: string }).candidateSessionId =
      'mutated-race-session';
    gateA.resolve();
    gateB.resolve();
    const [resultA, resultB] = await Promise.all([raceA, raceB]);
    const committedResults = [resultA, resultB].filter((result) => result.status === 'committed');
    const rejectedResults = [resultA, resultB].filter((result) => result.status === 'rejected');
    expect(committedResults).toHaveLength(1);
    expect(rejectedResults).toHaveLength(1);
    expect(rejectedResults[0]).toMatchObject({ status: 'rejected', reason: 'out_of_order' });
    const racedPrefix = await seed.readCommittedPrefix(THREAD_A);
    expect(racedPrefix).toHaveLength(2);
    expect(racedPrefix[1].threadId).toBe(THREAD_A);
    const winnerSession = (racedPrefix[1].payload as { candidateSessionId: string })
      .candidateSessionId;
    expect(['session-a', 'session-b']).toContain(winnerSession);
    expect(await seed.readCommittedPrefix(THREAD_B)).toEqual([]);
    expect(await seed.readProjection(THREAD_A)).toEqual(oracleProjection(racedPrefix));
  });

  it('rejects self-consistent snapshots whose state disagrees with the authoritative facts', async () => {
    const root = await freshRoot();
    const { store, prefix } = await history(root);
    const layout = store.layoutFor(THREAD_A);
    const originalText = await readFile(layout.snapshotFile, 'utf8');
    const expected = oracleProjection(prefix);

    const mutations: Array<{ readonly name: string; readonly mutate: (snapshot: SnapshotJson) => void }> = [
      {
        name: 'wrong head',
        mutate: (snapshot) => {
          snapshot.state.headSessionId = 'self-consistent-forged';
        },
      },
      {
        name: 'wrong generation',
        mutate: (snapshot) => {
          snapshot.state.generation = 99;
        },
      },
      {
        name: 'wrong pending set',
        mutate: (snapshot) => {
          snapshot.state.pendingInputIds = ['ghost-input'];
          snapshot.state.acceptedInputIds = ['ghost-input'];
        },
      },
      {
        name: 'wrong accepted history',
        mutate: (snapshot) => {
          snapshot.state.acceptedInputIds = [...snapshot.state.acceptedInputIds, 'ghost-extra'];
          snapshot.state.pendingInputIds = [...snapshot.state.pendingInputIds, 'ghost-extra'];
        },
      },
      {
        name: 'wrong archived flag',
        mutate: (snapshot) => {
          snapshot.state.archived = true;
        },
      },
      {
        name: 'wrong historical head list',
        mutate: (snapshot) => {
          snapshot.state.historicalSessionIds = [];
        },
      },
      {
        name: 'wrong used succession id list',
        mutate: (snapshot) => {
          snapshot.state.usedSuccessionIds = [];
        },
      },
      {
        name: 'wrong used succession id entry',
        mutate: (snapshot) => {
          snapshot.state.usedSuccessionIds = ['ghost-succession'];
        },
      },
      {
        name: 'wrong succession state',
        mutate: (snapshot) => {
          snapshot.state.succession = {
            successionId: 'forged-succession',
            candidateSessionId: 'forged-candidate',
            phase: 'ready',
          };
        },
      },
      {
        name: 'wrong event id set',
        mutate: (snapshot) => {
          snapshot.state.eventIds = snapshot.state.eventIds.map((eventId, index) =>
            index === 0 ? 'ghost-event' : eventId,
          );
        },
      },
    ];

    for (const scenario of mutations) {
      const snapshot = JSON.parse(originalText) as SnapshotJson;
      scenario.mutate(snapshot);
      const { digest: _digest, ...fields } = snapshot;
      snapshot.digest = recomputeSnapshotDigest(fields);
      await writeFile(layout.snapshotFile, JSON.stringify(snapshot, null, 2), 'utf8');

      const recovered = await new ThreadEventStore({ rootDir: root }).recoverProjection(THREAD_A);
      expect(recovered.source, scenario.name).toBe('rebuild');
      expect(recovered.snapshotStatus, scenario.name).toBe('invalid');
      expect(recovered.snapshotThrough, scenario.name).toBeNull();
      expect(recovered.projection, scenario.name).toEqual(expected);
      expect(recovered.projection, scenario.name).toEqual(rebuildFrameworkControlProjection(prefix));

      const repaired = await new ThreadEventStore({ rootDir: root }).recoverProjection(THREAD_A);
      expect(repaired.source, `${scenario.name} after repair`).toBe('snapshot-tail');
      expect(repaired.snapshotStatus, `${scenario.name} after repair`).toBe('hit');
      expect(repaired.projection).toEqual(expected);
    }

    // 自洽但错误的快照同样不能授权写入：提交仍按权威账本判定。
    const forged = JSON.parse(originalText) as SnapshotJson;
    forged.state.headSessionId = 'self-consistent-forged';
    forged.digest = recomputeSnapshotDigest(forged);
    await writeFile(layout.snapshotFile, JSON.stringify(forged, null, 2), 'utf8');
    const succession = await commitSuccession(store, {
      fromSessionId: 's1',
      toSessionId: 's2',
      startPosition: prefix.length + 1,
      tag: 'after-self-consistent',
    });
    const head = succession.advanced;
    expect(head.projection.headSessionId).toBe('s2');
    expect(head.projection.pendingInputIds).toEqual([`in-1-${THREAD_A}`]);
    expect(head.projection.historicalSessionIds).toEqual(['s0', 's1']);
    expect(head.projection).toEqual(
      oracleProjection([...prefix, ...succession.facts]),
    );

    // 状态集合相同但 pending 顺序错误的自洽快照也必须回退，顺序敏感。
    const orderRoot = await freshRoot();
    const orderStore = new ThreadEventStore({ rootDir: orderRoot });
    const orderLayout = orderStore.layoutFor(THREAD_A);
    const orderFacts: EventEnvelope[] = [];
    orderFacts.push(
      committed(
        await orderStore.commit(
          threadCreated({
            expectedPosition: 1,
            idempotencyKey: 'k-order-create',
            eventId: 'e-order-create',
            initialSessionId: 's0',
            generation: 1,
          }),
        ),
      ).fact,
    );
    orderFacts.push(
      committed(
        await orderStore.commit(
          inputAccepted({
            expectedPosition: 2,
            idempotencyKey: 'k-order-in-1',
            eventId: 'e-order-in-1',
            cause: 'input',
            inputId: 'in-1',
          }),
        ),
      ).fact,
    );
    orderFacts.push(
      committed(
        await orderStore.commit(
          inputAccepted({
            expectedPosition: 3,
            idempotencyKey: 'k-order-in-2',
            eventId: 'e-order-in-2',
            cause: 'input',
            inputId: 'in-2',
          }),
        ),
      ).fact,
    );
    const orderSnapshot = JSON.parse(
      await readFile(orderLayout.snapshotFile, 'utf8'),
    ) as SnapshotJson;
    expect(orderSnapshot.state.pendingInputIds).toEqual(['in-1', 'in-2']);
    orderSnapshot.state.pendingInputIds = ['in-2', 'in-1'];
    orderSnapshot.digest = recomputeSnapshotDigest(orderSnapshot);
    await writeFile(orderLayout.snapshotFile, JSON.stringify(orderSnapshot, null, 2), 'utf8');
    const orderRecovered = await new ThreadEventStore({ rootDir: orderRoot }).recoverProjection(
      THREAD_A,
    );
    expect(orderRecovered.source).toBe('rebuild');
    expect(orderRecovered.snapshotStatus).toBe('invalid');
    expect(orderRecovered.projection.pendingInputIds).toEqual(['in-1', 'in-2']);
    expect(orderRecovered.projection).toEqual(oracleProjection(orderFacts));
  });

  it('rejects invalid root directories explicitly', () => {
    for (const root of ['', '   ', undefined as unknown as string]) {
      let thrown: unknown;
      try {
        new ThreadEventStore({ rootDir: root });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ThreadOwnedStoreError);
      expect((thrown as ThreadOwnedStoreError).code).toBe('invalid_root_dir');
    }
  });
});
