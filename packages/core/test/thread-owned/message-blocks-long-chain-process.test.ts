/**
 * WO-14 进程级故障：block.committed（同代追加）与 thread.head.advanced（接续
 * 原子发布新块/编排/head）在发布前/发布后真实子进程被终止，重新打开同一磁盘根
 * 只能看到完整旧编排或完整新编排，不存在孤儿块或半条事实；重试幂等且不重复建块。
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
  openFileThreadStore,
  rebuildSessionSurface,
  rebuildSessionSurfaceFor,
  rebuildSurface,
  successionPlanDigest,
} from '../../src/core/thread-owned/index.js';
import type {
  EventEnvelope,
  SuccessionArrangementPlan,
  ThreadEventCommitPhase,
  ThreadEventCommitRequest,
  ThreadEventCommitResult,
} from '../../src/core/thread-owned/index.js';
import {
  THREAD_A,
  blockCommitted,
  blockMessage,
  headAdvanced,
  successorReady,
  successionRequested,
  threadCreated,
} from './helpers.js';
import { createFileStoreTestSupport } from './file-store-test-support.js';
import {
  assertAppendOnlySessions,
  assertDecisionReconstructible,
  assertOriginAcyclic,
  assertStableIdentity,
  independentHeadAt,
  independentModel,
  independentSessionBlockIds,
  independentSessionSurfaceAt,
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

let counter = 0;
function meta(tag: string) {
  counter += 1;
  return {
    idempotencyKey: `${tag}-k-${counter}`,
    eventId: `${tag}-e-${counter}`,
    cause: tag,
  };
}

async function seedRoot(rootDir: string): Promise<readonly EventEnvelope[]> {
  const store = openFileThreadStore({ rootDir });
  const facts: EventEnvelope[] = [];
  facts.push(
    expectCommitted(
      await store.commit(
        threadCreated({
          expectedPosition: 1,
          ...meta('create'),
          initialSessionId: 's1',
          generation: 1,
        }),
      ),
    ),
  );
  for (const id of ['A', 'B', 'C']) {
    facts.push(
      expectCommitted(
        await store.commit(
          blockCommitted({
            expectedPosition: facts.length + 1,
            ...meta(id),
            blockId: id,
            sourceSessionId: 's1',
            content: `body-${id}`,
          }),
        ),
      ),
    );
  }
  return facts;
}

async function listEventFiles(rootDir: string): Promise<string[]> {
  return await createFileStoreTestSupport(rootDir).listEventFileNames(THREAD_A);
}

function assertAgreement(ledger: readonly EventEnvelope[], reason: string): void {
  const model = independentModel(ledger);
  const head = independentHeadAt(model, ledger.length)!;
  const expectedHeadIds = independentSessionBlockIds(model, head, ledger.length)!;
  expect(rebuildSurface(ledger, ledger.length).map((b) => b.blockId), reason).toEqual([
    ...expectedHeadIds,
  ]);
  for (const sessionId of model.arrangements.keys()) {
    const expected = independentSessionSurfaceAt(ledger, model, sessionId, ledger.length);
    const actual = rebuildSessionSurfaceFor(ledger, sessionId, ledger.length);
    expect(actual.orderedBlockIds, reason).toEqual(expected.map((b) => b.blockId));
    expect(actual.entries.map((entry) => entry.message), reason).toEqual(
      expected.map((block) => block.message),
    );
  }
  assertStableIdentity(ledger);
  assertOriginAcyclic(ledger);
  assertAppendOnlySessions(ledger);
  assertDecisionReconstructible(ledger, rebuildSurface);
}

function blockCommitRequest(input: {
  readonly idempotencyKey?: string;
  readonly eventId?: string;
} = {}): ThreadEventCommitRequest {
  return blockCommitted({
    threadId: THREAD_A,
    expectedPosition: 5,
    idempotencyKey: input.idempotencyKey ?? 'k-b2',
    eventId: input.eventId ?? 'e-b2',
    cause: 'commit-block',
    blockId: 'D',
    sourceSessionId: 's1',
    producer: 'summarizer',
    kind: 'folded',
    derivedFrom: ['B'],
    message: blockMessage({ role: 'user', content: 'body-D', kind: 'folded' }),
  });
}

const successionPlan: SuccessionArrangementPlan = {
  orderedBlockIds: ['A', 'D', 'C'],
  newBlocks: [
    {
      blockId: 'D',
      producer: 'summarizer',
      kind: 'folded',
      derivedFrom: ['B'],
      message: blockMessage({ role: 'user', content: 'body-D', kind: 'folded' }),
    },
  ],
};

async function seedReadySuccession(rootDir: string): Promise<{
  readonly facts: EventEnvelope[];
  readonly advanceRequest: ThreadEventCommitRequest;
}> {
  const store = openFileThreadStore({ rootDir });
  const facts = [...(await seedRoot(rootDir))];
  facts.push(
    expectCommitted(
      await store.commit(
        successionRequested({
          expectedPosition: facts.length + 1,
          ...meta('req-process'),
          successionId: 'succ-process',
          candidateSessionId: 's2',
        }),
      ),
    ),
  );
  facts.push(
    expectCommitted(
      await store.commit(
        successorReady({
          expectedPosition: facts.length + 1,
          ...meta('ready-process'),
          successionId: 'succ-process',
          candidateSessionId: 's2',
          plan: successionPlan,
        }),
      ),
    ),
  );
  const advanceRequest = headAdvanced({
    threadId: THREAD_A,
    expectedPosition: facts.length + 1,
    idempotencyKey: 'k-advance-process',
    eventId: 'e-advance-process',
    cause: 'advance-process',
    successionId: 'succ-process',
    fromSessionId: 's1',
    toSessionId: 's2',
    planDigest: successionPlanDigest(successionPlan),
  });
  return { facts, advanceRequest };
}

describe('message block long chain process fault (WO-14)', () => {
  it('block.committed 发布前进程被终止：追加块不存在，重试后只追加一次', async () => {
    const root = await freshRoot();
    const seedFacts = await seedRoot(root);
    const worker = spawnWorker(root, blockCommitRequest(), ['before-publish']);
    await worker.waitBarrier('before-publish');
    await worker.kill();
    await worker.waitExit();

    const reopened = openFileThreadStore({ rootDir: root });
    const prefix = await reopened.readCommittedPrefix(THREAD_A);
    expect(prefix).toEqual(seedFacts);
    expect(await listEventFiles(root)).toEqual(['1.json', '2.json', '3.json', '4.json']);
    expect(independentModel(prefix).blocks.has('D')).toBe(false);
    expect((await reopened.readContextBlocks(THREAD_A)).blocks.map((b) => b.blockId)).toEqual([
      'A',
      'B',
      'C',
    ]);
    expect(rebuildSessionSurface(prefix, prefix.length).orderedBlockIds).toEqual(['A', 'B', 'C']);
    assertAgreement(prefix, 'after-before-publish-block');

    const retried = await reopened.commit(
      blockCommitRequest({ idempotencyKey: 'k-b2-retry', eventId: 'e-b2-retry' }),
    );
    expect(expectCommitted(retried).payload).toMatchObject({
      blockId: 'D',
      message: { role: 'user', content: 'body-D' },
    });
    expect(await listEventFiles(root)).toEqual(['1.json', '2.json', '3.json', '4.json', '5.json']);
    const afterRetry = await reopened.readCommittedPrefix(THREAD_A);
    expect(rebuildSessionSurface(afterRetry, afterRetry.length).orderedBlockIds).toEqual([
      'A',
      'B',
      'C',
      'D',
    ]);
    const replay = await reopened.commit(
      blockCommitRequest({ idempotencyKey: 'k-b2-retry', eventId: 'e-b2-retry-2' }),
    );
    expect(replay.status).toBe('duplicate');
    expect(await listEventFiles(root)).toEqual(['1.json', '2.json', '3.json', '4.json', '5.json']);
    assertAgreement(afterRetry, 'after-retry-block');
  });

  it('block.committed 发布后进程被终止：追加块完整存在且重放幂等', async () => {
    const root = await freshRoot();
    const seedFacts = await seedRoot(root);
    const worker = spawnWorker(root, blockCommitRequest(), ['after-publish']);
    await worker.waitBarrier('after-publish');
    await worker.kill();
    await worker.waitExit();

    const reopened = openFileThreadStore({ rootDir: root });
    const prefix = await reopened.readCommittedPrefix(THREAD_A);
    expect(prefix).toHaveLength(5);
    expect(prefix.slice(0, 4)).toEqual(seedFacts);
    expect(prefix[4]).toMatchObject({
      kind: 'block.committed',
      payload: { blockId: 'D', message: { role: 'user', content: 'body-D' } },
    });
    expect(await listEventFiles(root)).toEqual(['1.json', '2.json', '3.json', '4.json', '5.json']);
    expect(
      prefix.filter((fact) => fact.kind === 'block.committed' && (fact.payload as { blockId: string }).blockId === 'D'),
    ).toHaveLength(1);
    expect((await reopened.readContextBlocks(THREAD_A)).blocks.map((b) => b.blockId)).toEqual([
      'A',
      'B',
      'C',
      'D',
    ]);
    expect(rebuildSessionSurface(prefix, prefix.length).orderedBlockIds).toEqual([
      'A',
      'B',
      'C',
      'D',
    ]);
    assertAgreement(prefix, 'after-publish-block');

    const replay = await reopened.commit(blockCommitRequest());
    expect(replay.status).toBe('duplicate');
    expect(await listEventFiles(root)).toEqual(['1.json', '2.json', '3.json', '4.json', '5.json']);
    assertAgreement(await reopened.readCommittedPrefix(THREAD_A), 'after-replay-block');
  });

  it('thread.head.advanced 发布前进程被终止：旧编排与新块都不可见，重试原子发布', async () => {
    const root = await freshRoot();
    const { facts, advanceRequest } = await seedReadySuccession(root);
    const worker = spawnWorker(root, advanceRequest, ['before-publish']);
    await worker.waitBarrier('before-publish');
    await worker.kill();
    await worker.waitExit();

    const reopened = openFileThreadStore({ rootDir: root });
    const prefix = await reopened.readCommittedPrefix(THREAD_A);
    expect(prefix).toEqual(facts);
    expect(await listEventFiles(root)).toEqual(
      facts.map((_, index) => `${index + 1}.json`),
    );
    const blocks = await reopened.readContextBlocks(THREAD_A);
    expect(blocks.blocks.map((b) => b.blockId)).toEqual(['A', 'B', 'C']);
    expect(blocks.blocks.some((b) => b.blockId === 'D')).toBe(false);
    expect(rebuildSessionSurface(prefix, prefix.length)).toMatchObject({
      sessionId: 's1',
      orderedBlockIds: ['A', 'B', 'C'],
    });
    expect((await reopened.readProjection(THREAD_A)).headSessionId).toBe('s1');
    assertAgreement(prefix, 'after-before-publish-advance');

    const retried = await reopened.commit(advanceRequest);
    expect(expectCommitted(retried).kind).toBe('thread.head.advanced');
    expect(await listEventFiles(root)).toEqual(
      [...facts, retried].map((_, index) => `${index + 1}.json`),
    );
    const afterRetry = await reopened.readCommittedPrefix(THREAD_A);
    expect((await reopened.readProjection(THREAD_A)).headSessionId).toBe('s2');
    expect(rebuildSessionSurface(afterRetry, afterRetry.length).orderedBlockIds).toEqual([
      'A',
      'D',
      'C',
    ]);
    const afterBlocks = await reopened.readContextBlocks(THREAD_A);
    expect(afterBlocks.blocks.map((b) => b.blockId)).toEqual(['A', 'B', 'C', 'D']);
    assertAgreement(afterRetry, 'after-retry-advance');

    const replay = await reopened.commit(advanceRequest);
    expect(replay.status).toBe('duplicate');
    expect(await listEventFiles(root)).toEqual(
      [...facts, retried].map((_, index) => `${index + 1}.json`),
    );
    assertAgreement(await reopened.readCommittedPrefix(THREAD_A), 'after-replay-advance');
  });

  it('thread.head.advanced 发布后进程被终止：新编排与新块完整可见且无孤儿', async () => {
    const root = await freshRoot();
    const { facts, advanceRequest } = await seedReadySuccession(root);
    const worker = spawnWorker(root, advanceRequest, ['after-publish']);
    await worker.waitBarrier('after-publish');
    await worker.kill();
    await worker.waitExit();

    const reopened = openFileThreadStore({ rootDir: root });
    const prefix = await reopened.readCommittedPrefix(THREAD_A);
    expect(prefix).toHaveLength(facts.length + 1);
    expect(prefix.slice(0, facts.length)).toEqual(facts);
    expect(prefix[facts.length]).toMatchObject({ kind: 'thread.head.advanced' });
    expect(await listEventFiles(root)).toEqual(
      prefix.map((_, index) => `${index + 1}.json`),
    );
    const recovered = await reopened.recoverProjection(THREAD_A);
    expect(recovered.projection.headSessionId).toBe('s2');
    const blocks = await reopened.readContextBlocks(THREAD_A);
    expect(blocks.blocks.map((b) => b.blockId)).toEqual(['A', 'B', 'C', 'D']);
    const surface = rebuildSessionSurface(prefix, prefix.length);
    expect(surface).toMatchObject({
      sessionId: 's2',
      orderedBlockIds: ['A', 'D', 'C'],
    });
    expect(surface.entries[1]).toMatchObject({
      blockId: 'D',
      role: 'user',
      derivedFrom: ['B'],
      sourceSessionId: 's2',
      message: { content: 'body-D' },
    });
    assertAgreement(prefix, 'after-publish-advance');

    const replay = await reopened.commit(advanceRequest);
    expect(replay.status).toBe('duplicate');
    expect(await listEventFiles(root)).toEqual(
      prefix.map((_, index) => `${index + 1}.json`),
    );
    const afterReplay = await reopened.readCommittedPrefix(THREAD_A);
    expect(afterReplay).toEqual(prefix);
    expect(
      afterReplay.filter(
        (fact) => fact.kind === 'block.committed' && (fact.payload as { blockId: string }).blockId === 'D',
      ),
    ).toHaveLength(0);
    expect((await reopened.readContextBlocks(THREAD_A)).blocks.map((b) => b.blockId)).toEqual([
      'A',
      'B',
      'C',
      'D',
    ]);
    assertAgreement(afterReplay, 'after-replay-publish-advance');
    // 关闭临时 store 变量避免未使用提示。
    void ThreadEventStore;
  });
});
