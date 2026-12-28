/**
 * WO-11 进程级故障：block.committed 发布前/发布后真实子进程被终止，
 * 重新打开同一磁盘根后只能看到“完整事件存在”或“完整事件不存在”两种事实状态，
 * 不存在半条 block 事实。复用 WO-03 的子进程屏障替身，不使用 sleep 猜时序。
 */

import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  ThreadEventStore,
  rebuildSessionSurface,
  rebuildSurface,
} from '../../src/core/thread-owned/index.js';
import type {
  EventEnvelope,
  ThreadEventCommitPhase,
  ThreadEventCommitRequest,
  ThreadEventCommitResult,
} from '../../src/core/thread-owned/index.js';
import {
  THREAD_A,
  blockCommitted,
  threadCreated,
} from './helpers.js';
import {
  assertDecisionReconstructible,
  assertOriginAcyclic,
  assertStableIdentity,
  independentSurface,
} from './message-blocks-oracle.js';

const LINE_PREFIX = '@@WO03@@';
const ENV_KEY = 'WO03_WORKER_INPUT';

type WorkerMessage =
  | { readonly type: 'barrier'; readonly phase: ThreadEventCommitPhase; readonly position: number }
  | { readonly type: 'result'; readonly result: ThreadEventCommitResult }
  | { readonly type: 'error'; readonly message: string };

const roots: string[] = [];
const workers: BlockWorkerHandle[] = [];

afterEach(async () => {
  await Promise.all(workers.splice(0).map((worker) => worker.kill().catch(() => {})));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-message-blocks-process-'));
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

class BlockWorkerHandle {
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
    readonly crashes: readonly ThreadEventCommitPhase[];
  }) {
    const workerScript = fileURLToPath(new URL('./fixtures/succession-worker.ts', import.meta.url));
    this.child = spawn(process.execPath, tsxLoaderArgs(workerScript), {
      env: {
        ...process.env,
        [ENV_KEY]: JSON.stringify({
          rootDir: input.rootDir,
          request: input.request,
          gates: [],
          crashes: input.crashes,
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
  crashes: readonly ThreadEventCommitPhase[],
): BlockWorkerHandle {
  const worker = new BlockWorkerHandle({ rootDir, request, crashes });
  workers.push(worker);
  return worker;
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

async function seedRoot(rootDir: string): Promise<readonly EventEnvelope[]> {
  const store = new ThreadEventStore({ rootDir });
  const facts: EventEnvelope[] = [];
  facts.push(
    expectCommitted(
      await store.commit(
        threadCreated({
          threadId: THREAD_A,
          expectedPosition: 1,
          idempotencyKey: 'k-create',
          eventId: 'e-create',
          cause: 'create',
          initialSessionId: 's1',
          generation: 1,
        }),
      ),
    ),
  );
  facts.push(
    expectCommitted(
      await store.commit(
        blockCommitted({
          threadId: THREAD_A,
          expectedPosition: 2,
          idempotencyKey: 'k-root-b1',
          eventId: 'e-root-b1',
          cause: 'commit-block',
          blockId: 'root-b1',
          sourceSessionId: 's1',
          producer: 'user-input',
          kind: 'user',
        }),
      ),
    ),
  );
  return facts;
}

function blockCommitRequest(input: {
  readonly idempotencyKey?: string;
  readonly eventId?: string;
} = {}): ThreadEventCommitRequest {
  return blockCommitted({
    threadId: THREAD_A,
    expectedPosition: 3,
    idempotencyKey: input.idempotencyKey ?? 'k-b2',
    eventId: input.eventId ?? 'e-b2',
    cause: 'commit-block',
    blockId: 'b2',
    sourceSessionId: 's1',
    producer: 'summarizer',
    kind: 'summary',
    derivedFrom: ['root-b1'],
  });
}

async function listEventFiles(rootDir: string): Promise<string[]> {
  const store = new ThreadEventStore({ rootDir });
  try {
    return (await readdir(store.layoutFor(THREAD_A).eventsDir)).sort(
      (left, right) => Number.parseInt(left, 10) - Number.parseInt(right, 10),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

describe('message block long chain process fault (WO-11)', () => {
  it('block.committed 发布前进程被终止：事件不存在，重开账本没有半条事实', async () => {
    const root = await freshRoot();
    const seedFacts = await seedRoot(root);
    const worker = spawnWorker(root, blockCommitRequest(), ['before-publish']);
    await worker.waitBarrier('before-publish');
    await worker.kill();
    await worker.waitExit();

    const reopened = new ThreadEventStore({ rootDir: root });
    const prefix = await reopened.readCommittedPrefix(THREAD_A);
    expect(prefix).toEqual(seedFacts);
    expect(await listEventFiles(root)).toEqual(['1.json', '2.json']);
    expect(
      prefix.some((fact) => fact.kind === 'block.committed' && fact.payload.blockId === 'b2'),
    ).toBe(false);

    const blocks = await reopened.readContextBlocks(THREAD_A);
    expect(blocks.blocks.map((block) => block.blockId)).toEqual(['root-b1']);
    expect(blocks.surface.map((block) => block.blockId)).toEqual(['root-b1']);
    expect(rebuildSessionSurface(prefix, prefix.length).orderedBlockIds).toEqual(['root-b1']);
    expect(independentSurface(prefix, prefix.length).map((block) => block.blockId)).toEqual([
      'root-b1',
    ]);
    assertStableIdentity(prefix);
    assertOriginAcyclic(prefix);
    assertDecisionReconstructible(prefix, rebuildSurface);

    // 缺失事件可在同一位置重新提交，证明账本没有留下不可恢复的半状态。
    const retried = await reopened.commit(
      blockCommitRequest({ idempotencyKey: 'k-b2-retry', eventId: 'e-b2-retry' }),
    );
    expect(retried.status).toBe('committed');
    expect(await listEventFiles(root)).toEqual(['1.json', '2.json', '3.json']);
    const afterRetry = await reopened.readCommittedPrefix(THREAD_A);
    expect(rebuildSessionSurface(afterRetry, afterRetry.length).orderedBlockIds).toEqual([
      'root-b1',
      'b2',
    ]);
    assertStableIdentity(afterRetry);
    assertOriginAcyclic(afterRetry);
  });

  it('block.committed 发布后进程被终止：事件完整存在，重开只有一份事实', async () => {
    const root = await freshRoot();
    const seedFacts = await seedRoot(root);
    const worker = spawnWorker(root, blockCommitRequest(), ['after-publish']);
    await worker.waitBarrier('after-publish');
    await worker.kill();
    await worker.waitExit();

    const reopened = new ThreadEventStore({ rootDir: root });
    const prefix = await reopened.readCommittedPrefix(THREAD_A);
    expect(prefix).toHaveLength(3);
    expect(prefix.slice(0, 2)).toEqual(seedFacts);
    expect(prefix[2]).toMatchObject({
      threadId: THREAD_A,
      position: 3,
      kind: 'block.committed',
      payload: {
        blockId: 'b2',
        sourceSessionId: 's1',
        producer: 'summarizer',
        kind: 'summary',
        derivedFrom: ['root-b1'],
      },
    });
    expect(await listEventFiles(root)).toEqual(['1.json', '2.json', '3.json']);
    const blockFacts = prefix.filter((fact) => fact.kind === 'block.committed');
    expect(blockFacts).toHaveLength(2);
    expect(blockFacts.filter((fact) => fact.payload.blockId === 'b2')).toHaveLength(1);

    const blocks = await reopened.readContextBlocks(THREAD_A);
    expect(blocks.blocks.map((block) => block.blockId)).toEqual(['root-b1', 'b2']);
    expect(blocks.surface.map((block) => block.blockId)).toEqual(['root-b1', 'b2']);
    expect(blocks.blocks[1]).toMatchObject({ derivedFrom: ['root-b1'] });
    expect(rebuildSessionSurface(prefix, prefix.length).orderedBlockIds).toEqual(['root-b1', 'b2']);
    const independent = independentSurface(prefix, prefix.length);
    expect(independent.map((block) => block.blockId)).toEqual(['root-b1', 'b2']);
    expect(independent[1]).toMatchObject({ derivedFrom: ['root-b1'] });

    assertStableIdentity(prefix);
    assertOriginAcyclic(prefix);
    assertDecisionReconstructible(prefix, rebuildSurface);

    // 同一幂等键重放只返回已提交事实，不产生第二份 block 事实。
    const replay = await reopened.commit(blockCommitRequest());
    expect(replay.status).toBe('duplicate');
    expect(await listEventFiles(root)).toEqual(['1.json', '2.json', '3.json']);
  });
});
