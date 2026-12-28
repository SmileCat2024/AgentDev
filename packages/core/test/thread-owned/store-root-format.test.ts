/**
 * WO-09 固定判据：Thread-Owned 存储根最小格式代际边界。
 *
 * 覆盖空根初始化与重开、并发初始化、当前代际正常读写与 Thread 隔离、
 * 未知代际/非法标记/无标记非空根显式拒绝且数据不变、初始化/标记读取异常
 * 不伪造 Thread 事实，以及生成合法事件历史在根标记加入前后的投影一致性。
 */

import { afterAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  THREAD_STORE_ROOT_FORMAT_GENERATION,
  THREAD_STORE_ROOT_MARKER_FILE,
  ThreadEventStore,
  ThreadOwnedStoreError,
  rebuildFrameworkControlProjection,
} from '../../src/core/thread-owned/index.js';
import type {
  ThreadEventCommitResult,
  ThreadOwnedStoreErrorCode,
} from '../../src/core/thread-owned/index.js';
import {
  THREAD_A,
  THREAD_B,
  headAdvanced,
  inputAccepted,
  oracleProjection,
  runValidHistory,
  successionRequested,
  successorReady,
  threadCreated,
} from './helpers.js';
import type { HistoryScript, RawAction } from './helpers.js';

const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-thread-root-format-'));
  roots.push(root);
  return root;
}

async function freshRootPath(): Promise<string> {
  const base = await freshRoot();
  return join(base, 'nested', 'store-root');
}

function markerPath(root: string): string {
  return join(root, THREAD_STORE_ROOT_MARKER_FILE);
}

function markerContent(): string {
  return JSON.stringify({ formatGeneration: THREAD_STORE_ROOT_FORMAT_GENERATION });
}

function committed(result: ThreadEventCommitResult) {
  expect(result.status).toBe('committed');
  if (result.status !== 'committed') {
    throw new Error(`expected committed, got ${result.status}`);
  }
  return result;
}

async function expectStoreError(
  promise: Promise<unknown>,
  code: ThreadOwnedStoreErrorCode,
): Promise<ThreadOwnedStoreError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ThreadOwnedStoreError);
    const storeError = error as ThreadOwnedStoreError;
    expect(storeError.code).toBe(code);
    return storeError;
  }
  throw new Error(`expected ThreadOwnedStoreError(${code})`);
}

interface TreeEntry {
  readonly kind: 'dir' | 'file';
  readonly content?: string;
}

/** 递归记录存储根的事实、快照、标记与其他文件字节，用于断言拒绝路径不修改数据。 */
async function snapshotTree(root: string): Promise<Record<string, TreeEntry>> {
  const result: Record<string, TreeEntry> = {};
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        result[relative] = { kind: 'dir' };
        await walk(full, relative);
      } else if (entry.isFile()) {
        result[relative] = {
          kind: 'file',
          content: (await readFile(full)).toString('base64'),
        };
      } else {
        result[relative] = { kind: 'file' };
      }
    }
  };
  await walk(root, '');
  return result;
}

async function createThread(
  store: ThreadEventStore,
  threadId: string,
  tag: string,
  initialSessionId = 's0',
): Promise<ThreadEventCommitResult> {
  return store.commit(
    threadCreated({
      threadId,
      expectedPosition: 1,
      idempotencyKey: `k-create-${tag}`,
      eventId: `e-create-${tag}`,
      initialSessionId,
      generation: 1,
    }),
  );
}

async function acceptInput(
  store: ThreadEventStore,
  threadId: string,
  tag: string,
  position: number,
  inputId: string,
): Promise<ThreadEventCommitResult> {
  return store.commit(
    inputAccepted({
      threadId,
      expectedPosition: position,
      idempotencyKey: `k-in-${tag}`,
      eventId: `e-in-${tag}`,
      inputId,
    }),
  );
}

/** 建立带事件和投影快照的当前代际根。 */
async function seededRoot(): Promise<{ root: string; store: ThreadEventStore }> {
  const root = await freshRoot();
  const store = new ThreadEventStore({ rootDir: root });
  committed(await createThread(store, THREAD_A, 'a'));
  committed(await acceptInput(store, THREAD_A, 'a', 2, 'in-a'));
  return { root, store };
}

describe('thread-owned storage root generation (WO-09)', () => {
  it('initializes a new empty root with a current-generation marker and reopens it', async () => {
    const root = await freshRootPath();
    const store = new ThreadEventStore({ rootDir: root });

    expect(await store.readCommittedPrefix(THREAD_A)).toEqual([]);
    expect(await readFile(markerPath(root), 'utf8')).toBe(markerContent());
    // 初始化只写根级标记，不创建 Thread 目录、不写事件。
    expect((await readdir(root)).sort()).toEqual([THREAD_STORE_ROOT_MARKER_FILE]);

    const reopened = new ThreadEventStore({ rootDir: root });
    committed(
      await reopened.commit(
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
    expect(await reopened.readCommittedPrefix(THREAD_A)).toHaveLength(1);
    expect(await readFile(markerPath(root), 'utf8')).toBe(markerContent());
  });

  it('initializes an unmarked existing empty root without creating thread facts', async () => {
    const root = await freshRoot();
    expect(await readdir(root)).toEqual([]);

    const store = new ThreadEventStore({ rootDir: root });
    expect(await store.readCommittedPrefix(THREAD_A)).toEqual([]);
    expect((await readdir(root)).sort()).toEqual([THREAD_STORE_ROOT_MARKER_FILE]);
    expect(await readFile(markerPath(root), 'utf8')).toBe(markerContent());
    expect((await snapshotTree(root))['threads']).toBeUndefined();
  });

  it('concurrent initialization from two instances leaves exactly one legal marker', async () => {
    for (let round = 0; round < 6; round++) {
      const root = await freshRoot();
      const left = new ThreadEventStore({ rootDir: root });
      const right = new ThreadEventStore({ rootDir: root });

      const results = await Promise.all([
        createThread(left, THREAD_A, `left-${round}`),
        createThread(right, THREAD_B, `right-${round}`),
      ]);
      for (const result of results) committed(result);

      expect((await readdir(root)).sort()).toEqual([
        THREAD_STORE_ROOT_MARKER_FILE,
        'threads',
      ].sort());
      expect(await readFile(markerPath(root), 'utf8')).toBe(markerContent());
      expect(JSON.parse(await readFile(markerPath(root), 'utf8'))).toEqual({
        formatGeneration: THREAD_STORE_ROOT_FORMAT_GENERATION,
      });

      const reopened = new ThreadEventStore({ rootDir: root });
      expect(await reopened.readCommittedPrefix(THREAD_A)).toHaveLength(1);
      expect(await reopened.readCommittedPrefix(THREAD_B)).toHaveLength(1);
    }
  });

  it('keeps current-generation commits, restart, projection recovery and thread isolation', async () => {
    const root = await freshRoot();
    const store = new ThreadEventStore({ rootDir: root });

    const createdA = committed(await createThread(store, THREAD_A, 'a', 's-a0'));
    const acceptedA = committed(await acceptInput(store, THREAD_A, 'a', 2, 'in-a1'));
    const requestedA = committed(
      await store.commit(
        successionRequested({
          threadId: THREAD_A,
          expectedPosition: 3,
          idempotencyKey: 'k-req-a',
          eventId: 'e-req-a',
          cause: 'succession',
          successionId: 'succ-a',
          candidateSessionId: 's-a1',
        }),
      ),
    );
    const readyA = committed(
      await store.commit(
        successorReady({
          threadId: THREAD_A,
          expectedPosition: 4,
          idempotencyKey: 'k-ready-a',
          eventId: 'e-ready-a',
          cause: 'succession',
          successionId: 'succ-a',
          candidateSessionId: 's-a1',
        }),
      ),
    );
    const advancedA = committed(
      await store.commit(
        headAdvanced({
          threadId: THREAD_A,
          expectedPosition: 5,
          idempotencyKey: 'k-advance-a',
          eventId: 'e-advance-a',
          cause: 'succession',
          successionId: 'succ-a',
          fromSessionId: 's-a0',
          toSessionId: 's-a1',
        }),
      ),
    );
    const createdB = committed(await createThread(store, THREAD_B, 'b', 's-b0'));
    const acceptedB = committed(await acceptInput(store, THREAD_B, 'b', 2, 'in-b1'));

    const prefixA = [createdA.fact, acceptedA.fact, requestedA.fact, readyA.fact, advancedA.fact];
    const prefixB = [createdB.fact, acceptedB.fact];
    const expectedA = oracleProjection(prefixA);
    const expectedB = oracleProjection(prefixB);

    const reopened = new ThreadEventStore({ rootDir: root });
    expect(await reopened.readCommittedPrefix(THREAD_A)).toEqual(prefixA);
    expect(await reopened.readCommittedPrefix(THREAD_B)).toEqual(prefixB);

    const recoveredA = await reopened.recoverProjection(THREAD_A);
    expect(recoveredA.projection).toEqual(expectedA);
    expect(recoveredA.projection).toEqual(rebuildFrameworkControlProjection(prefixA));
    expect(await reopened.readProjection(THREAD_B)).toEqual(expectedB);

    // 丢弃 A 的快照后仍从事实前缀重建出同一投影，且 B 不受影响。
    await unlink(reopened.layoutFor(THREAD_A).snapshotFile);
    const rebuiltA = await reopened.recoverProjection(THREAD_A);
    expect(rebuiltA.source).toBe('rebuild');
    expect(rebuiltA.projection).toEqual(expectedA);
    expect(await reopened.readProjection(THREAD_B)).toEqual(expectedB);
    expect(await readFile(markerPath(root), 'utf8')).toBe(markerContent());
  });

  it('rejects unknown storage generations without changing events or snapshots', async () => {
    const { root, store } = await seededRoot();
    const originalPrefix = await store.readCommittedPrefix(THREAD_A);
    for (const generation of [2, 99]) {
      await writeFile(markerPath(root), JSON.stringify({ formatGeneration: generation }), 'utf8');
      const before = await snapshotTree(root);

      const reopened = new ThreadEventStore({ rootDir: root });
      await expectStoreError(
        reopened.readCommittedPrefix(THREAD_A),
        'unsupported_storage_generation',
      );
      await expectStoreError(
        reopened.commit(
          threadCreated({
            threadId: THREAD_B,
            expectedPosition: 1,
            idempotencyKey: `k-thread-b-${generation}`,
            eventId: `e-thread-b-${generation}`,
            initialSessionId: 's-b0',
            generation: 1,
          }),
        ),
        'unsupported_storage_generation',
      );
      await expectStoreError(
        reopened.recoverProjection(THREAD_A),
        'unsupported_storage_generation',
      );
      await expectStoreError(reopened.readProjection(THREAD_A), 'unsupported_storage_generation');

      expect(await snapshotTree(root)).toEqual(before);
      expect(await readFile(markerPath(root), 'utf8')).toBe(
        JSON.stringify({ formatGeneration: generation }),
      );
    }
    // 恢复当前标记后原事实仍可读取，事件与快照未被拒绝路径改写。
    await writeFile(markerPath(root), markerContent(), 'utf8');
    const reopened = new ThreadEventStore({ rootDir: root });
    expect(await reopened.readCommittedPrefix(THREAD_A)).toEqual(originalPrefix);
    expect(await reopened.readProjection(THREAD_A)).toEqual(oracleProjection(originalPrefix));
  });

  it('rejects invalid storage markers without changing content', async () => {
    const { root } = await seededRoot();
    const invalidMarkers = [
      '{broken',
      '[]',
      '{}',
      JSON.stringify({ formatGeneration: 1, extra: true }),
      '{"formatGeneration":1,"formatGeneration":1}',
      JSON.stringify({ formatGeneration: '1' }),
      JSON.stringify({ formatGeneration: 0 }),
      JSON.stringify({ formatGeneration: -1 }),
      JSON.stringify({ formatGeneration: 1.5 }),
      JSON.stringify({ generation: 1 }),
    ];

    for (const markerText of invalidMarkers) {
      await writeFile(markerPath(root), markerText, 'utf8');
      const before = await snapshotTree(root);

      const reopened = new ThreadEventStore({ rootDir: root });
      await expectStoreError(reopened.readCommittedPrefix(THREAD_A), 'invalid_storage_marker');
      await expectStoreError(
        reopened.commit(
          threadCreated({
            threadId: THREAD_B,
            expectedPosition: 1,
            idempotencyKey: 'k-thread-b-invalid',
            eventId: 'e-thread-b-invalid',
            initialSessionId: 's-b0',
            generation: 1,
          }),
        ),
        'invalid_storage_marker',
      );
      await expectStoreError(reopened.recoverProjection(THREAD_A), 'invalid_storage_marker');

      expect(await snapshotTree(root)).toEqual(before);
      expect(await readFile(markerPath(root), 'utf8')).toBe(markerText);
    }
  });

  it('rejects an unmarked root that already contains thread data without modifying it', async () => {
    const { root } = await seededRoot();
    await unlink(markerPath(root));
    const before = await snapshotTree(root);
    expect(before[THREAD_STORE_ROOT_MARKER_FILE]).toBeUndefined();

    const reopened = new ThreadEventStore({ rootDir: root });
    await expectStoreError(reopened.readCommittedPrefix(THREAD_A), 'unversioned_storage_root');
    await expectStoreError(
      reopened.commit(
        threadCreated({
          threadId: THREAD_B,
          expectedPosition: 1,
          idempotencyKey: 'k-thread-b-unmarked',
          eventId: 'e-thread-b-unmarked',
          initialSessionId: 's-b0',
          generation: 1,
        }),
      ),
      'unversioned_storage_root',
    );
    await expectStoreError(reopened.recoverProjection(THREAD_A), 'unversioned_storage_root');

    expect(await snapshotTree(root)).toEqual(before);
    expect((await readdir(root)).includes(THREAD_STORE_ROOT_MARKER_FILE)).toBe(false);
  });

  it('rejects an unmarked non-empty root with foreign entries and leaves them untouched', async () => {
    const root = await freshRoot();
    await writeFile(join(root, 'foreign.txt'), 'keep-me', 'utf8');
    const before = await snapshotTree(root);

    const store = new ThreadEventStore({ rootDir: root });
    await expectStoreError(store.readCommittedPrefix(THREAD_A), 'unversioned_storage_root');
    expect(await snapshotTree(root)).toEqual(before);
    expect((await readdir(root)).sort()).toEqual(['foreign.txt']);
  });

  it('does not fabricate thread facts when marker initialization or reading fails', async () => {
    // 根路径是普通文件：初始化无法创建目录与标记，不得写出任何事件。
    const base = await freshRoot();
    const fileRoot = join(base, 'not-a-directory');
    await writeFile(fileRoot, 'original', 'utf8');
    const fileStore = new ThreadEventStore({ rootDir: fileRoot });
    await expectStoreError(
      fileStore.commit(
        threadCreated({
          threadId: THREAD_A,
          expectedPosition: 1,
          idempotencyKey: 'k-file-root',
          eventId: 'e-file-root',
          initialSessionId: 's0',
          generation: 1,
        }),
      ),
      'storage_root_io_error',
    );
    await expectStoreError(fileStore.readCommittedPrefix(THREAD_A), 'storage_root_io_error');
    expect(await readFile(fileRoot, 'utf8')).toBe('original');

    // 标记路径是目录：显式拒绝非法标记，不创建 Thread 目录或事件文件。
    const dirRoot = await freshRoot();
    await mkdir(markerPath(dirRoot));
    const dirStore = new ThreadEventStore({ rootDir: dirRoot });
    await expectStoreError(
      dirStore.commit(
        threadCreated({
          threadId: THREAD_A,
          expectedPosition: 1,
          idempotencyKey: 'k-marker-dir',
          eventId: 'e-marker-dir',
          initialSessionId: 's0',
          generation: 1,
        }),
      ),
      'invalid_storage_marker',
    );
    await expectStoreError(dirStore.readCommittedPrefix(THREAD_A), 'invalid_storage_marker');
    expect(await readdir(dirRoot)).toEqual([THREAD_STORE_ROOT_MARKER_FILE]);
  });

  it('keeps projection results identical before and after adding the root marker for generated histories', async () => {
    const nonEmptyText = fc
      .string({ minLength: 1, maxLength: 8 })
      .filter((value) => value.trim().length > 0);
    const actionArb: fc.Arbitrary<RawAction> = fc.oneof(
      fc.record({
        type: fc.constant('head' as const),
        sessionId: nonEmptyText,
        prepare: fc.boolean(),
      }),
      fc.record({
        type: fc.constant('accept' as const),
        inputId: nonEmptyText,
      }),
      fc.record({
        type: fc.constant('consume' as const),
        pick: fc.nat({ max: 20 }),
      }),
      fc.record({
        type: fc.constant('archive' as const),
      }),
    );
    const scriptArb: fc.Arbitrary<HistoryScript> = fc.record({
      initialSessionId: nonEmptyText,
      generation: fc.integer({ min: 1, max: 5 }),
      actions: fc.array(actionArb, { minLength: 4, maxLength: 8 }),
    });

    await fc.assert(
      fc.asyncProperty(scriptArb, async (script) => {
        const run = runValidHistory(script);
        const root = await freshRoot();
        const store = new ThreadEventStore({ rootDir: root });
        for (const record of run.records) {
          const result = committed(await store.commit(record.request));
          expect(result.fact).toEqual(record.fact);
        }

        const prefix = await store.readCommittedPrefix(THREAD_A);
        expect(prefix).toEqual(run.prefix);
        const expected = oracleProjection(prefix);
        const projectionWithMarker = await store.readProjection(THREAD_A);
        expect(projectionWithMarker).toEqual(expected);
        expect(projectionWithMarker).toEqual(rebuildFrameworkControlProjection(prefix));

        const withMarker = await snapshotTree(root);
        expect(withMarker[THREAD_STORE_ROOT_MARKER_FILE]).toBeDefined();

        // 移除标记：非空根被拒绝，数据不变；重新加入同一当前代际标记后投影结果一致。
        await unlink(markerPath(root));
        const withoutMarker = await snapshotTree(root);
        await expectStoreError(
          new ThreadEventStore({ rootDir: root }).readProjection(THREAD_A),
          'unversioned_storage_root',
        );
        expect(await snapshotTree(root)).toEqual(withoutMarker);

        await writeFile(markerPath(root), markerContent(), 'utf8');
        const reopened = new ThreadEventStore({ rootDir: root });
        expect(await reopened.readProjection(THREAD_A)).toEqual(projectionWithMarker);
        expect(await reopened.readProjection(THREAD_A)).toEqual(expected);
        expect(await reopened.readCommittedPrefix(THREAD_A)).toEqual(prefix);
        expect(await snapshotTree(root)).toEqual(withMarker);
      }),
      { numRuns: 8 },
    );
  }, 30_000);
});
