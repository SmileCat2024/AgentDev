/**
 * WO-02 真实子进程故障与并发判据：
 * - 提交前终止：无可见事实；
 * - 已提交未更新投影终止：事实唯一、滞后快照 + 尾部恢复一致；
 * - 投影完成未回执终止：重试 duplicate、不二次追加；
 * - 跨进程同位置并发：仅一个胜者，败者按同一请求快照重新判定。
 *
 * 时序完全由父子进程屏障与 `go` 放行驱动，不使用 sleep 猜测提交时刻。
 */

import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  ThreadEventStore,
  openJsonlThreadStore,
  rebuildFrameworkControlProjection,
} from '../../src/core/thread-owned/index.js';
import type {
  ThreadEventCommitPhase,
  ThreadEventCommitRequest,
  ThreadEventCommitResult,
} from '../../src/core/thread-owned/index.js';
import {
  THREAD_A,
  inputAccepted,
  oracleProjection,
  successionRequested,
  threadCreated,
} from './helpers.js';
import { createFileStoreTestSupport } from './file-store-test-support.js';

const LINE_PREFIX = '@@WO02@@';
const ENV_KEY = 'WO02_WORKER_INPUT';

type WorkerMessage =
  | { readonly type: 'barrier'; readonly phase: ThreadEventCommitPhase; readonly position: number }
  | { readonly type: 'result'; readonly result: ThreadEventCommitResult }
  | { readonly type: 'error'; readonly message: string };

const roots: string[] = [];
const workers: WorkerHandle[] = [];

afterEach(async () => {
  await Promise.all(workers.splice(0).map((worker) => worker.kill().catch(() => {})));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-thread-process-'));
  roots.push(root);
  return root;
}

function tsxLoaderArgs(workerScript: string): string[] {
  const require = createRequire(import.meta.url);
  const loaderUrl = pathToFileURL(require.resolve('tsx')).href;
  const [major, minor] = process.versions.node.split('.').map((part) => Number(part));
  const supportsImport =
    major > 20 || (major === 20 && minor >= 6) || (major === 18 && minor >= 19);
  return supportsImport
    ? ['--import', loaderUrl, workerScript]
    : ['--loader', loaderUrl, workerScript];
}

class WorkerHandle {
  readonly child: ChildProcessWithoutNullStreams;
  private readonly queued: WorkerMessage[] = [];
  private readonly waiters: Array<{
    readonly predicate: (message: WorkerMessage) => boolean;
    readonly resolve: (message: WorkerMessage) => void;
    readonly reject: (error: Error) => void;
  }> = [];
  private stderrText = '';
  private closed = false;
  private exitInfo: { code: number | null; signal: NodeJS.Signals | null } = {
    code: null,
    signal: null,
  };
  private readonly exitPromise: Promise<void>;

  constructor(input: {
    readonly rootDir: string;
    readonly request: ThreadEventCommitRequest;
    readonly gates?: readonly ThreadEventCommitPhase[];
    readonly crashes?: readonly ThreadEventCommitPhase[];
  }) {
    const workerScript = fileURLToPath(new URL('./fixtures/commit-worker.ts', import.meta.url));
    this.child = spawn(process.execPath, tsxLoaderArgs(workerScript), {
      env: {
        ...process.env,
        [ENV_KEY]: JSON.stringify({
          rootDir: input.rootDir,
          request: input.request,
          gates: input.gates ?? [],
          crashes: input.crashes ?? [],
        }),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const lines = createInterface({ input: this.child.stdout });
    lines.on('line', (line) => {
      if (!line.startsWith(LINE_PREFIX)) return;
      const message = JSON.parse(line.slice(LINE_PREFIX.length)) as WorkerMessage;
      const waiterIndex = this.waiters.findIndex((waiter) => waiter.predicate(message));
      if (waiterIndex >= 0) {
        const [waiter] = this.waiters.splice(waiterIndex, 1);
        waiter.resolve(message);
      } else {
        this.queued.push(message);
      }
    });
    this.child.stderr.on('data', (chunk: Buffer | string) => {
      this.stderrText += chunk.toString();
    });
    this.child.on('error', (error) => {
      this.closed = true;
      this.rejectAll(new Error(`worker process error: ${error.message}`));
    });
    this.exitPromise = new Promise<void>((resolve) => {
      this.child.on('close', (code, signal) => {
        this.closed = true;
        this.exitInfo = { code, signal };
        this.rejectAll(
          new Error(
            `worker closed before expected message (code=${code}, signal=${signal}): ${this.stderrText}`,
          ),
        );
        resolve();
      });
    });
  }

  private rejectAll(error: Error): void {
    for (const waiter of this.waiters.splice(0)) {
      waiter.reject(error);
    }
  }

  next(predicate: (message: WorkerMessage) => boolean): Promise<WorkerMessage> {
    const queuedIndex = this.queued.findIndex(predicate);
    if (queuedIndex >= 0) {
      return Promise.resolve(this.queued.splice(queuedIndex, 1)[0]);
    }
    if (this.closed) {
      return Promise.reject(
        new Error(
          `worker closed before expected message (code=${this.exitInfo.code}, signal=${this.exitInfo.signal}): ${this.stderrText}`,
        ),
      );
    }
    return new Promise<WorkerMessage>((resolve, reject) => {
      this.waiters.push({ predicate, resolve, reject });
    });
  }

  waitBarrier(phase: ThreadEventCommitPhase): Promise<WorkerMessage> {
    return this.next((message) => message.type === 'barrier' && message.phase === phase);
  }

  waitResult(): Promise<WorkerMessage> {
    return this.next((message) => message.type === 'result' || message.type === 'error');
  }

  sendGo(): void {
    this.child.stdin.write('go\n');
  }

  async kill(): Promise<void> {
    if (this.closed) return;
    this.child.kill('SIGKILL');
    await this.exitPromise;
  }

  async waitExit(): Promise<void> {
    await this.exitPromise;
  }
}

function spawnWorker(
  rootDir: string,
  request: ThreadEventCommitRequest,
  options: {
    readonly gates?: readonly ThreadEventCommitPhase[];
    readonly crashes?: readonly ThreadEventCommitPhase[];
  } = {},
): WorkerHandle {
  const worker = new WorkerHandle({ rootDir, request, ...options });
  workers.push(worker);
  return worker;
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

function resultOf(message: WorkerMessage): ThreadEventCommitResult {
  if (message.type === 'error') {
    throw new Error(`worker error: ${message.message}`);
  }
  if (message.type !== 'result') {
    throw new Error(`unexpected worker message: ${message.type}`);
  }
  return message.result;
}

async function readEventPositions(rootDir: string): Promise<number[]> {
  return await createFileStoreTestSupport(rootDir).readEventPositions(THREAD_A);
}

async function assertJsonlLogIntact(rootDir: string, expectedLength: number): Promise<void> {
  const support = createFileStoreTestSupport(rootDir);
  const lines = await support.readEventLines(THREAD_A);
  expect(lines).toHaveLength(expectedLength);
  for (const line of lines) {
    const parsed = JSON.parse(line) as { readonly position?: unknown };
    expect(typeof parsed.position).toBe('number');
  }
  expect(await readEventPositions(rootDir)).toEqual(
    Array.from({ length: expectedLength }, (_, index) => index + 1),
  );
  expect(((await support.readEventLogText(THREAD_A)) as string).endsWith('\n')).toBe(true);
}

async function seedThread(rootDir: string) {
  const store = openJsonlThreadStore({ rootDir });
  const created = committed(
    await store.commit(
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
  const accepted = committed(
    await store.commit(
      inputAccepted({
        threadId: THREAD_A,
        expectedPosition: 2,
        idempotencyKey: 'k-input',
        eventId: 'e-input',
        cause: 'input',
        inputId: 'in-1',
      }),
    ),
  );
  const prefix = [created.fact, accepted.fact];
  const snapshotText = (await createFileStoreTestSupport(rootDir).readSnapshotText(THREAD_A)) as string;
  return { store, prefix, snapshotText };
}

function headRequest(sessionId: string, suffix = 'one'): ThreadEventCommitRequest {
  return successionRequested({
    threadId: THREAD_A,
    expectedPosition: 3,
    idempotencyKey: `k-head-${suffix}`,
    eventId: `e-head-${suffix}`,
    cause: 'succession',
    successionId: `succ-${suffix}`,
    candidateSessionId: sessionId,
  });
}

describe('thread-owned event store process barriers (WO-02)', () => {
  it('commit crash before publish leaves no visible fact and a retry commits once', async () => {
    const root = await freshRoot();
    const seed = await seedThread(root);
    const request = headRequest('s1');

    const worker = spawnWorker(root, request, { crashes: ['before-publish'] });
    await worker.waitBarrier('before-publish');
    await worker.kill();

    const reopened = openJsonlThreadStore({ rootDir: root });
    const prefix = await reopened.readCommittedPrefix(THREAD_A);
    expect(prefix).toEqual(seed.prefix);
    expect(await readEventPositions(root)).toEqual([1, 2]);
    const recovered = await reopened.recoverProjection(THREAD_A);
    expect(recovered.projection).toEqual(oracleProjection(seed.prefix));
    expect(recovered.projection).toEqual(rebuildFrameworkControlProjection(seed.prefix));

    // 丢弃缓存后重放同一命令：事实不存在，因此正常提交且只出现一份。
    await createFileStoreTestSupport(root).deleteSnapshot(THREAD_A);
    const retried = committed(await reopened.commit(request));
    expect(retried.fact.position).toBe(3);
    const finalPrefix = await reopened.readCommittedPrefix(THREAD_A);
    expect(finalPrefix).toHaveLength(3);
    expect(finalPrefix[2]).toEqual(retried.fact);
    expect(await readEventPositions(root)).toEqual([1, 2, 3]);
    expect(await reopened.readProjection(THREAD_A)).toEqual(oracleProjection(finalPrefix));
    expect(await reopened.readProjection(THREAD_A)).toEqual(
      rebuildFrameworkControlProjection(finalPrefix),
    );
  });

  it('commit crash after publish before projection recovers stale snapshot plus tail and retries as duplicate', async () => {
    const root = await freshRoot();
    const seed = await seedThread(root);
    const request = headRequest('s1');

    const worker = spawnWorker(root, request, { crashes: ['after-publish'] });
    await worker.waitBarrier('after-publish');
    await worker.kill();

    const support = createFileStoreTestSupport(root);
    expect(await support.readSnapshotText(THREAD_A)).toBe(seed.snapshotText);

    const reopened = openJsonlThreadStore({ rootDir: root });
    const prefix = await reopened.readCommittedPrefix(THREAD_A);
    expect(prefix).toHaveLength(3);
    expect(prefix[2]).toMatchObject({
      position: 3,
      kind: 'succession.requested',
      payload: { successionId: 'succ-one', candidateSessionId: 's1' },
    });
    expect(await readEventPositions(root)).toEqual([1, 2, 3]);

    const recovered = await reopened.recoverProjection(THREAD_A);
    expect(recovered.source).toBe('snapshot-tail');
    expect(recovered.snapshotStatus).toBe('hit');
    expect(recovered.snapshotThrough).toBe(2);
    expect(recovered.projection).toEqual(oracleProjection(prefix));
    expect(recovered.projection).toEqual(rebuildFrameworkControlProjection(prefix));
    expect(recovered.projection.headSessionId).toBe('s0');
    expect(recovered.projection.headFrozen).toBe(true);
    expect(recovered.projection.succession).toEqual({
      successionId: 'succ-one',
      candidateSessionId: 's1',
      phase: 'preparing',
    });

    // 使用滞后快照重放同一命令：duplicate，不追加第二份事实。
    const replay = duplicate(await reopened.commit(request));
    expect(replay.fact).toEqual(prefix[2]);
    expect(await readEventPositions(root)).toEqual([1, 2, 3]);

    // 损坏快照后重放同一命令：仍为 duplicate，且读取回退重建结果一致。
    await support.writeSnapshotText(THREAD_A, '{"broken":');
    const replayWithBrokenCache = duplicate(await reopened.commit(request));
    expect(replayWithBrokenCache.fact).toEqual(prefix[2]);
    expect(await readEventPositions(root)).toEqual([1, 2, 3]);
    const rebuilt = await reopened.recoverProjection(THREAD_A);
    expect(rebuilt.source).toBe('rebuild');
    expect(rebuilt.snapshotStatus).toBe('invalid');
    expect(rebuilt.projection).toEqual(oracleProjection(prefix));

    // 丢弃缓存再重放：仍不追加事实。
    await support.deleteSnapshot(THREAD_A);
    const replayWithoutCache = duplicate(await reopened.commit(request));
    expect(replayWithoutCache.fact).toEqual(prefix[2]);
    expect(await readEventPositions(root)).toEqual([1, 2, 3]);
    const rebuiltMissing = await reopened.recoverProjection(THREAD_A);
    expect(rebuiltMissing.source).toBe('rebuild');
    expect(rebuiltMissing.snapshotStatus).toBe('missing');
    expect(rebuiltMissing.projection).toEqual(oracleProjection(prefix));
  });

  it('commit crash after projection before receipt retries as duplicate without a second fact', async () => {
    const root = await freshRoot();
    await seedThread(root);
    const request = headRequest('s1');

    const worker = spawnWorker(root, request, { crashes: ['after-projection'] });
    await worker.waitBarrier('after-projection');
    await worker.kill();

    const reopened = openJsonlThreadStore({ rootDir: root });
    const prefix = await reopened.readCommittedPrefix(THREAD_A);
    expect(prefix).toHaveLength(3);
    expect(await readEventPositions(root)).toEqual([1, 2, 3]);

    const recovered = await reopened.recoverProjection(THREAD_A);
    expect(recovered.source).toBe('snapshot-tail');
    expect(recovered.snapshotStatus).toBe('hit');
    expect(recovered.snapshotThrough).toBe(3);
    expect(recovered.projection).toEqual(oracleProjection(prefix));
    expect(recovered.projection).toEqual(rebuildFrameworkControlProjection(prefix));

    const replay = duplicate(await reopened.commit(request));
    expect(replay.fact).toEqual(prefix[2]);
    expect(await readEventPositions(root)).toEqual([1, 2, 3]);

    // 丢弃缓存后再重放仍只保留一份事实。
    await createFileStoreTestSupport(root).deleteSnapshot(THREAD_A);
    const replayAfterDiscard = duplicate(await reopened.commit(request));
    expect(replayAfterDiscard.fact).toEqual(prefix[2]);
    expect(await readEventPositions(root)).toEqual([1, 2, 3]);
    const rebuilt = await reopened.recoverProjection(THREAD_A);
    expect(rebuilt.source).toBe('rebuild');
    expect(rebuilt.snapshotStatus).toBe('missing');
    expect(rebuilt.projection).toEqual(oracleProjection(prefix));
  });

  it('cross-process concurrent same-position writers leave exactly one winner', async () => {
    const root = await freshRoot();
    const seed = await seedThread(root);
    const requests = [
      headRequest('session-one', 'one'),
      headRequest('session-two', 'two'),
      headRequest('session-three', 'three'),
    ];
    const competitors = requests.map((request) =>
      spawnWorker(root, request, { gates: ['before-publish'] }),
    );
    const barriers = await Promise.all(
      competitors.map((worker) => worker.waitBarrier('before-publish')),
    );
    expect(barriers.map((barrier) => (barrier.type === 'barrier' ? barrier.position : -1))).toEqual([
      3, 3, 3,
    ]);
    for (const worker of competitors) worker.sendGo();
    const results = (
      await Promise.all(competitors.map((worker) => worker.waitResult()))
    ).map(resultOf);
    await Promise.all(competitors.map((worker) => worker.waitExit()));

    const winners = results.filter((result) => result.status === 'committed');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(winners).toHaveLength(1);
    expect(rejected).toHaveLength(2);
    for (const result of rejected) {
      expect(result).toMatchObject({ status: 'rejected', reason: 'out_of_order' });
    }

    const reopened = openJsonlThreadStore({ rootDir: root });
    const prefix = await reopened.readCommittedPrefix(THREAD_A);
    expect(prefix).toHaveLength(3);
    expect(prefix.slice(0, 2)).toEqual(seed.prefix);
    const winnerFact = winners[0].status === 'committed' ? winners[0].fact : null;
    expect(winnerFact).not.toBeNull();
    expect(prefix[2]).toEqual(winnerFact);
    expect(await readEventPositions(root)).toEqual([1, 2, 3]);
    expect((await reopened.readProjection(THREAD_A)).succession?.candidateSessionId).toMatch(
      /^session-(one|two|three)$/,
    );
    expect(await reopened.readProjection(THREAD_A)).toEqual(oracleProjection(prefix));
    await assertJsonlLogIntact(root, 3);
  });

  it('cross-process concurrent identical requests produce one fact and one duplicate', async () => {
    const root = await freshRoot();
    const seed = await seedThread(root);
    const request = headRequest('s1', 'shared');
    const competitors = [
      spawnWorker(root, request, { gates: ['before-publish'] }),
      spawnWorker(root, request, { gates: ['before-publish'] }),
    ];
    await Promise.all(competitors.map((worker) => worker.waitBarrier('before-publish')));
    for (const worker of competitors) worker.sendGo();
    const results = (
      await Promise.all(competitors.map((worker) => worker.waitResult()))
    ).map(resultOf);
    await Promise.all(competitors.map((worker) => worker.waitExit()));

    const committedResults = results.filter((result) => result.status === 'committed');
    const duplicateResults = results.filter((result) => result.status === 'duplicate');
    expect(committedResults).toHaveLength(1);
    expect(duplicateResults).toHaveLength(1);
    const winner = committedResults[0].status === 'committed' ? committedResults[0].fact : null;
    const loser = duplicateResults[0].status === 'duplicate' ? duplicateResults[0].fact : null;
    expect(winner).not.toBeNull();
    expect(loser).toEqual(winner);

    const reopened = openJsonlThreadStore({ rootDir: root });
    const prefix = await reopened.readCommittedPrefix(THREAD_A);
    expect(prefix).toHaveLength(3);
    expect(prefix.slice(0, 2)).toEqual(seed.prefix);
    expect(prefix[2]).toEqual(winner);
    expect(await readEventPositions(root)).toEqual([1, 2, 3]);
    expect(await reopened.readProjection(THREAD_A)).toEqual(oracleProjection(prefix));
    await assertJsonlLogIntact(root, 3);
  });
});
