/**
 * WO-06 分支首事实真实子进程判据：
 *
 * - 发布前终止：无任何分支事实可见；
 * - 发布后终止：单条 thread.created 首事实已完整包含分支身份、祖先引用与初始 head；
 * - 重试：同一请求返回 duplicate 且不追加第二份事实；
 * - 并发创建：同目标不同请求只有唯一胜者，同请求一胜一 duplicate；
 * - 冲突与既有普通线程：拒绝覆盖，也不允许事后绑定谱系。
 *
 * 父子进程控制行屏障与 `go` 放行驱动，不使用 sleep 猜时序。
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
  branchThread,
  projectThreadBranch,
  threadPrefixDigest,
} from '../../src/core/thread-owned/index.js';
import type {
  BranchThreadResult,
  RuntimeFactMeta,
  ThreadEventCommitPhase,
} from '../../src/core/thread-owned/index.js';
import {
  THREAD_A,
  inputAccepted,
  postHocBranchLineageRequest,
  threadCreated,
} from './helpers.js';

const LINE_PREFIX = '@@WO06@@';
const ENV_KEY = 'WO06_WORKER_INPUT';

type WorkerMessage =
  | { readonly type: 'barrier'; readonly phase: ThreadEventCommitPhase; readonly position: number }
  | { readonly type: 'result'; readonly result: BranchThreadResult }
  | { readonly type: 'error'; readonly message: string };

interface BranchWorkerInput {
  readonly rootDir: string;
  readonly sourceThreadId: string;
  readonly newThreadId: string;
  readonly initialSessionId: string;
  readonly generation?: number;
  readonly through?: number;
  readonly createdMeta: RuntimeFactMeta;
  readonly gates?: readonly ThreadEventCommitPhase[];
  readonly crashes?: readonly ThreadEventCommitPhase[];
}

const roots: string[] = [];
const workers: BranchWorkerHandle[] = [];

afterEach(async () => {
  await Promise.all(workers.splice(0).map((worker) => worker.kill().catch(() => {})));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-branch-process-'));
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

class BranchWorkerHandle {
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

  constructor(input: BranchWorkerInput) {
    const workerScript = fileURLToPath(new URL('./fixtures/branch-worker.ts', import.meta.url));
    this.child = spawn(process.execPath, tsxLoaderArgs(workerScript), {
      env: {
        ...process.env,
        [ENV_KEY]: JSON.stringify({
          rootDir: input.rootDir,
          sourceThreadId: input.sourceThreadId,
          newThreadId: input.newThreadId,
          initialSessionId: input.initialSessionId,
          generation: input.generation,
          through: input.through,
          createdMeta: input.createdMeta,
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

function spawnBranchWorker(input: BranchWorkerInput): BranchWorkerHandle {
  const worker = new BranchWorkerHandle(input);
  workers.push(worker);
  return worker;
}

async function resultOf(worker: BranchWorkerHandle): Promise<BranchThreadResult> {
  const message = await worker.waitResult();
  expect(message.type).toBe('result');
  if (message.type !== 'result') {
    throw new Error(`worker failed: ${message.type === 'error' ? message.message : 'unknown'}`);
  }
  await worker.waitExit();
  return message.result;
}

let metaCounter = 0;
function nextMeta(prefix: string): RuntimeFactMeta {
  metaCounter += 1;
  return {
    eventId: `process-${prefix}-e-${metaCounter}`,
    idempotencyKey: `process-${prefix}-k-${metaCounter}`,
    cause: 'process-test',
  };
}

async function createSourceThread(rootDir: string): Promise<{
  readonly store: ThreadEventStore;
  readonly sourcePrefixLength: number;
  readonly ancestorDigest: string;
}> {
  const store = openJsonlThreadStore({ rootDir });
  const created = await store.commit(
    threadCreated({
      threadId: THREAD_A,
      expectedPosition: 1,
      ...nextMeta('source-create'),
      initialSessionId: 'source-session',
      generation: 1,
    }),
  );
  expect(created.status).toBe('committed');
  const input = await store.commit(
    inputAccepted({
      threadId: THREAD_A,
      expectedPosition: 2,
      ...nextMeta('source-input'),
      inputId: 'source-input-1',
    }),
  );
  expect(input.status).toBe('committed');
  const sourcePrefix = await store.readCommittedPrefix(THREAD_A);
  return {
    store,
    sourcePrefixLength: sourcePrefix.length,
    ancestorDigest: threadPrefixDigest(sourcePrefix),
  };
}

describe('WO-06 分支首事实进程屏障与并发', () => {
  it('发布前/后子进程终止：首事实原子可见，重试 duplicate 且不追加第二份事实', async () => {
    const root = await freshRoot();
    const { store, sourcePrefixLength, ancestorDigest } = await createSourceThread(root);
    const branchMeta = nextMeta('branch');
    const branchInput: BranchWorkerInput = {
      rootDir: root,
      sourceThreadId: THREAD_A,
      newThreadId: 'thread-branch-atomic',
      initialSessionId: 'branch-session',
      generation: 2,
      through: sourcePrefixLength,
      createdMeta: branchMeta,
    };

    // 发布前终止：目标 Thread 无任何可见事实。
    const beforeWorker = spawnBranchWorker({
      ...branchInput,
      crashes: ['before-publish'],
    });
    const beforeBarrier = await beforeWorker.waitBarrier('before-publish');
    expect(beforeBarrier).toMatchObject({ type: 'barrier', phase: 'before-publish', position: 1 });
    await beforeWorker.kill();
    expect(await store.readCommittedPrefix('thread-branch-atomic')).toEqual([]);
    await expect(store.readProjection('thread-branch-atomic')).rejects.toThrow();
    expect(await store.readCommittedPrefix(THREAD_A)).toHaveLength(sourcePrefixLength);

    // 重试同请求：原子创建单条首事实（身份、祖先引用、初始 head 同时可见）。
    const retryResult = await resultOf(spawnBranchWorker(branchInput));
    expect(retryResult.status).toBe('branched');
    if (retryResult.status !== 'branched') throw new Error('retry branch failed');
    expect(retryResult.fact.position).toBe(1);
    expect(retryResult.fact.kind).toBe('thread.created');
    expect(retryResult.fact.payload).toEqual({
      initialSessionId: 'branch-session',
      generation: 2,
      branchOf: {
        sourceThreadId: THREAD_A,
        sourceThrough: sourcePrefixLength,
        sourcePrefixDigest: ancestorDigest,
      },
    });
    expect(retryResult.projection).toMatchObject({
      threadId: 'thread-branch-atomic',
      headSessionId: 'branch-session',
      pendingInputIds: [],
      archived: false,
      runtimeGeneration: 2,
      authority: {
        threadId: 'thread-branch-atomic',
        sessionId: 'branch-session',
        generation: 2,
      },
    });
    expect(retryResult.lineage).toMatchObject({
      isBranch: true,
      sourceThreadId: THREAD_A,
      sourceThrough: sourcePrefixLength,
      sourcePrefixDigest: ancestorDigest,
    });
    const afterRetryPrefix = await store.readCommittedPrefix('thread-branch-atomic');
    expect(afterRetryPrefix).toHaveLength(1);
    expect(projectThreadBranch(afterRetryPrefix)).toMatchObject({
      isBranch: true,
      sourceThreadId: THREAD_A,
      sourceThrough: sourcePrefixLength,
      sourcePrefixDigest: ancestorDigest,
    });

    // 再次重试同幂等请求：duplicate，事实数量不变。
    const duplicateRetry = await branchThread({
      store,
      sourceThreadId: THREAD_A,
      newThreadId: 'thread-branch-atomic',
      initialSessionId: 'branch-session',
      generation: 2,
      through: sourcePrefixLength,
      createdMeta: branchMeta,
    });
    expect(duplicateRetry).toMatchObject({ status: 'duplicate', fact: { position: 1 } });
    expect((await store.readCommittedPrefix('thread-branch-atomic')).length).toBe(1);

    // 发布后终止：文件已提交但子进程在投影/回执前被终止；重开后单条首事实完整可恢复。
    const afterMeta = nextMeta('branch-after');
    const afterInput: BranchWorkerInput = {
      rootDir: root,
      sourceThreadId: THREAD_A,
      newThreadId: 'thread-branch-after-publish',
      initialSessionId: 'after-session',
      generation: 3,
      through: 1,
      createdMeta: afterMeta,
    };
    const afterWorker = spawnBranchWorker({
      ...afterInput,
      crashes: ['after-publish'],
    });
    const afterBarrier = await afterWorker.waitBarrier('after-publish');
    expect(afterBarrier).toMatchObject({ type: 'barrier', phase: 'after-publish', position: 1 });
    await afterWorker.kill();

    const reopened = openJsonlThreadStore({ rootDir: root });
    const sourcePrefixAfterReopen = await reopened.readCommittedPrefix(THREAD_A);
    const afterPrefixDigest = threadPrefixDigest(sourcePrefixAfterReopen.slice(0, 1));
    const afterPrefix = await reopened.readCommittedPrefix('thread-branch-after-publish');
    expect(afterPrefix).toHaveLength(1);
    expect(afterPrefix[0]).toMatchObject({
      position: 1,
      kind: 'thread.created',
      payload: {
        initialSessionId: 'after-session',
        generation: 3,
        branchOf: {
          sourceThreadId: THREAD_A,
          sourceThrough: 1,
          sourcePrefixDigest: afterPrefixDigest,
        },
      },
    });
    expect(await reopened.readBranchLineage('thread-branch-after-publish')).toMatchObject({
      isBranch: true,
      sourceThreadId: THREAD_A,
      sourceThrough: 1,
      sourcePrefixDigest: afterPrefixDigest,
    });
    expect(await reopened.readProjection('thread-branch-after-publish')).toMatchObject({
      headSessionId: 'after-session',
      runtimeGeneration: 3,
      authority: {
        threadId: 'thread-branch-after-publish',
        sessionId: 'after-session',
        generation: 3,
      },
    });

    // 发布后终止的重试仍为 duplicate，不会再有第二条事实。
    const afterDuplicate = await branchThread({
      store: reopened,
      sourceThreadId: THREAD_A,
      newThreadId: 'thread-branch-after-publish',
      initialSessionId: 'after-session',
      generation: 3,
      through: 1,
      createdMeta: afterMeta,
    });
    expect(afterDuplicate).toMatchObject({ status: 'duplicate', fact: { position: 1 } });
    expect((await reopened.readCommittedPrefix('thread-branch-after-publish')).length).toBe(1);
    expect(await reopened.readCommittedPrefix(THREAD_A)).toHaveLength(sourcePrefixLength);
  }, 30_000);

  it('并发创建唯一胜者与冲突；既有普通线程不得事后绑定谱系', async () => {
    const root = await freshRoot();
    const { store, sourcePrefixLength, ancestorDigest } = await createSourceThread(root);

    // 并发同目标不同请求：同一首位置只有一个胜者，败者 thread_already_exists。
    const raceTarget = 'thread-branch-race';
    const raceA = spawnBranchWorker({
      rootDir: root,
      sourceThreadId: THREAD_A,
      newThreadId: raceTarget,
      initialSessionId: 'race-a-session',
      generation: 1,
      through: sourcePrefixLength,
      createdMeta: nextMeta('race-a'),
      gates: ['before-publish'],
    });
    const raceB = spawnBranchWorker({
      rootDir: root,
      sourceThreadId: THREAD_A,
      newThreadId: raceTarget,
      initialSessionId: 'race-b-session',
      generation: 2,
      through: sourcePrefixLength,
      createdMeta: nextMeta('race-b'),
      gates: ['before-publish'],
    });
    await Promise.all([raceA.waitBarrier('before-publish'), raceB.waitBarrier('before-publish')]);
    raceA.sendGo();
    raceB.sendGo();
    const raceResults = await Promise.all([resultOf(raceA), resultOf(raceB)]);
    const winners = raceResults.filter((result) => result.status === 'branched');
    const losers = raceResults.filter((result) => result.status === 'rejected');
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0]).toMatchObject({ status: 'rejected', reason: 'thread_already_exists' });
    const racePrefix = await store.readCommittedPrefix(raceTarget);
    expect(racePrefix).toHaveLength(1);
    expect(racePrefix[0]).toMatchObject({ position: 1, kind: 'thread.created' });
    const raceLineage = await store.readBranchLineage(raceTarget);
    expect(raceLineage).toMatchObject({
      isBranch: true,
      sourceThreadId: THREAD_A,
      sourceThrough: sourcePrefixLength,
      sourcePrefixDigest: ancestorDigest,
    });
    const raceProjection = await store.readProjection(raceTarget);
    const winnerResult = winners[0];
    if (winnerResult.status !== 'branched') throw new Error('missing winner');
    expect(raceProjection).toEqual(winnerResult.projection);

    // 并发相同请求：一个 branched，一个 duplicate，仍只有一条首事实。
    const sameTarget = 'thread-branch-same-request';
    const sameInput: BranchWorkerInput = {
      rootDir: root,
      sourceThreadId: THREAD_A,
      newThreadId: sameTarget,
      initialSessionId: 'same-session',
      generation: 1,
      through: sourcePrefixLength,
      createdMeta: nextMeta('same'),
      gates: ['before-publish'],
    };
    const sameA = spawnBranchWorker(sameInput);
    const sameB = spawnBranchWorker(sameInput);
    await Promise.all([sameA.waitBarrier('before-publish'), sameB.waitBarrier('before-publish')]);
    sameA.sendGo();
    sameB.sendGo();
    const sameResults = await Promise.all([resultOf(sameA), resultOf(sameB)]);
    expect(sameResults.map((result) => result.status).sort()).toEqual(['branched', 'duplicate']);
    const samePrefix = await store.readCommittedPrefix(sameTarget);
    expect(samePrefix).toHaveLength(1);
    expect(samePrefix[0].payload).toMatchObject({
      initialSessionId: 'same-session',
      branchOf: {
        sourceThreadId: THREAD_A,
        sourceThrough: sourcePrefixLength,
        sourcePrefixDigest: ancestorDigest,
      },
    });

    // 既有普通线程：拒绝覆盖，也拒绝事后提交旧谱系事件。
    const normalTarget = 'thread-normal-target';
    const normalCreated = await store.commit(
      threadCreated({
        threadId: normalTarget,
        expectedPosition: 1,
        ...nextMeta('normal'),
        initialSessionId: 'normal-session',
        generation: 1,
      }),
    );
    expect(normalCreated.status).toBe('committed');
    const overwrite = await branchThread({
      store,
      sourceThreadId: THREAD_A,
      newThreadId: normalTarget,
      initialSessionId: 'overwrite-session',
      generation: 2,
      createdMeta: nextMeta('overwrite'),
    });
    expect(overwrite).toMatchObject({ status: 'rejected', reason: 'thread_already_exists' });
    const postHoc = await store.commit(
      postHocBranchLineageRequest({
        threadId: normalTarget,
        expectedPosition: 2,
        ...nextMeta('post-hoc'),
        sourceThreadId: THREAD_A,
        sourceThrough: sourcePrefixLength,
        sourcePrefixDigest: ancestorDigest,
      }),
    );
    expect(postHoc).toMatchObject({ status: 'rejected', reason: 'invalid_event' });
    const normalPrefix = await store.readCommittedPrefix(normalTarget);
    expect(normalPrefix).toHaveLength(1);
    expect(normalPrefix[0].payload).toEqual({
      initialSessionId: 'normal-session',
      generation: 1,
    });
    expect(await store.readBranchLineage(normalTarget)).toMatchObject({ isBranch: false });
    expect(await store.readCommittedPrefix(THREAD_A)).toHaveLength(sourcePrefixLength);
  }, 30_000);
});
