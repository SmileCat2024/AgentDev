/**
 * WO-03 真实子进程故障与并发判据：
 * - 接续提交前（head advanced 发布前）终止：旧 head 保持、遗留候选可收口、
 *   交接期间接纳的输入守恒；
 * - 提交后投影前终止：新 head 已持久生效，重开读取与收口一致；
 * - 多进程同位置提交 head advanced：只有一个胜者，新 head 唯一。
 *
 * 屏障由父子进程控制行与 go 放行驱动，不使用 sleep 猜时序。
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
  rebuildFrameworkControlProjection,
} from '../../src/core/thread-owned/index.js';
import type {
  EventEnvelope,
  ThreadEventCommitPhase,
  ThreadEventCommitRequest,
  ThreadEventCommitResult,
} from '../../src/core/thread-owned/index.js';
import {
  THREAD_A,
  headAdvanced,
  inputAccepted,
  inputConsumed,
  oracleProjection,
  successionRequested,
  successorPrepared,
  successorReady,
  threadCreated,
} from './helpers.js';

const LINE_PREFIX = '@@WO03@@';
const ENV_KEY = 'WO03_WORKER_INPUT';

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
  const root = await mkdtemp(join(tmpdir(), 'agentdev-thread-succ-process-'));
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
    const workerScript = fileURLToPath(new URL('./fixtures/succession-worker.ts', import.meta.url));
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

function resultOf(message: WorkerMessage): ThreadEventCommitResult {
  if (message.type === 'error') {
    throw new Error(`worker error: ${message.message}`);
  }
  if (message.type !== 'result') {
    throw new Error(`unexpected worker message: ${message.type}`);
  }
  return message.result;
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

/**
 * 种子前缀：created(s0) -> input(in-1) -> requested(succ-1,s1) -> prepared ->
 * ready -> input(in-2)。返回推进 head 所需的最后位置与请求。
 */
async function seedReadySuccession(rootDir: string) {
  const store = new ThreadEventStore({ rootDir });
  const facts: EventEnvelope[] = [];
  facts.push(
    committed(
      await store.commit(
        threadCreated({
          threadId: THREAD_A,
          expectedPosition: 1,
          idempotencyKey: 'k-create',
          eventId: 'e-create',
          initialSessionId: 's0',
          generation: 3,
        }),
      ),
    ).fact,
  );
  facts.push(
    committed(
      await store.commit(
        inputAccepted({
          threadId: THREAD_A,
          expectedPosition: 2,
          idempotencyKey: 'k-in-1',
          eventId: 'e-in-1',
          cause: 'input',
          inputId: 'in-1',
        }),
      ),
    ).fact,
  );
  facts.push(
    committed(
      await store.commit(
        successionRequested({
          threadId: THREAD_A,
          expectedPosition: 3,
          idempotencyKey: 'k-req',
          eventId: 'e-req',
          cause: 'succession',
          successionId: 'succ-1',
          candidateSessionId: 's1',
        }),
      ),
    ).fact,
  );
  facts.push(
    committed(
      await store.commit(
        successorPrepared({
          threadId: THREAD_A,
          expectedPosition: 4,
          idempotencyKey: 'k-prep',
          eventId: 'e-prep',
          cause: 'succession',
          successionId: 'succ-1',
          candidateSessionId: 's1',
        }),
      ),
    ).fact,
  );
  facts.push(
    committed(
      await store.commit(
        successorReady({
          threadId: THREAD_A,
          expectedPosition: 5,
          idempotencyKey: 'k-ready',
          eventId: 'e-ready',
          cause: 'succession',
          successionId: 'succ-1',
          candidateSessionId: 's1',
        }),
      ),
    ).fact,
  );
  facts.push(
    committed(
      await store.commit(
        inputAccepted({
          threadId: THREAD_A,
          expectedPosition: 6,
          idempotencyKey: 'k-in-2',
          eventId: 'e-in-2',
          cause: 'input',
          inputId: 'in-2',
        }),
      ),
    ).fact,
  );
  const advanceRequest = headAdvanced({
    threadId: THREAD_A,
    expectedPosition: 7,
    idempotencyKey: 'k-advance',
    eventId: 'e-advance',
    cause: 'succession',
    successionId: 'succ-1',
    fromSessionId: 's0',
    toSessionId: 's1',
  });
  return { store, facts, advanceRequest };
}

describe('thread-owned succession process barriers (WO-03)', () => {
  it('crash before publishing head advanced keeps old head, conserves inputs and reopen settles the candidate', async () => {
    const root = await freshRoot();
    const seed = await seedReadySuccession(root);

    const worker = spawnWorker(root, seed.advanceRequest, { crashes: ['before-publish'] });
    await worker.waitBarrier('before-publish');
    await worker.kill();
    await worker.waitExit();

    const reopened = new ThreadEventStore({ rootDir: root });
    const prefix = await reopened.readCommittedPrefix(THREAD_A);
    expect(prefix).toEqual(seed.facts);
    expect(await listEventFiles(root)).toEqual([
      '1.json',
      '2.json',
      '3.json',
      '4.json',
      '5.json',
      '6.json',
    ]);
    const recovered = await reopened.recoverProjection(THREAD_A);
    expect(recovered.snapshotStatus).toBe('hit');
    expect(recovered.projection).toMatchObject({
      headSessionId: 's0',
      headFrozen: true,
      authority: null,
      succession: {
        successionId: 'succ-1',
        candidateSessionId: 's1',
        phase: 'ready',
      },
      pendingInputIds: ['in-1', 'in-2'],
      historicalSessionIds: [],
    });
    expect(recovered.projection).toEqual(oracleProjection(prefix));
    expect(recovered.projection).toEqual(rebuildFrameworkControlProjection(prefix));

    // 重开收口：遗留候选失败，旧 head 恢复执行权，输入守恒。
    const settled = await reopened.settleSuccessionAfterReopen(THREAD_A, {
      eventId: 'e-settle',
      idempotencyKey: 'k-settle',
      cause: 'reopen',
      reason: 'candidate-lost-before-commit',
      successionId: 'succ-1',
    });
    expect(settled.status).toBe('committed');
    if (settled.status === 'committed') {
      expect(settled.fact).toMatchObject({
        position: 7,
        kind: 'succession.failed',
        payload: {
          successionId: 'succ-1',
          candidateSessionId: 's1',
          reason: 'candidate-lost-before-commit',
        },
      });
      expect(settled.projection).toMatchObject({
        headSessionId: 's0',
        headFrozen: false,
        authority: { threadId: THREAD_A, sessionId: 's0', generation: 3 },
        succession: null,
        pendingInputIds: ['in-1', 'in-2'],
        historicalSessionIds: [],
      });
    }
    expect(await listEventFiles(root)).toEqual([
      '1.json',
      '2.json',
      '3.json',
      '4.json',
      '5.json',
      '6.json',
      '7.json',
    ]);

    // 旧 attempt 已失败收口，迟到提交同一推进请求也不能悄悄复活候选。
    expect(
      await reopened.commit({
        ...seed.advanceRequest,
        expectedPosition: 8,
      } as ThreadEventCommitRequest),
    ).toMatchObject({ status: 'rejected', reason: 'succession_not_active' });
    expect(await listEventFiles(root)).toHaveLength(7);

    // 进程重开并收口后，已用 successionId 不能以新键重用（含不同候选）。
    for (const candidateSessionId of ['s1', 's2']) {
      expect(
        await reopened.commit(
          successionRequested({
            threadId: THREAD_A,
            expectedPosition: 8,
            idempotencyKey: `k-reuse-after-reopen-${candidateSessionId}`,
            eventId: `e-reuse-after-reopen-${candidateSessionId}`,
            cause: 'succession',
            successionId: 'succ-1',
            candidateSessionId,
          }),
        ),
      ).toMatchObject({ status: 'rejected', reason: 'succession_id_conflict' });
    }
    // 新 successionId 仍可重试同一候选。
    const retried = committed(
      await reopened.commit(
        successionRequested({
          threadId: THREAD_A,
          expectedPosition: 8,
          idempotencyKey: 'k-new-succession-after-reopen',
          eventId: 'e-new-succession-after-reopen',
          cause: 'succession',
          successionId: 'succ-2',
          candidateSessionId: 's1',
        }),
      ),
    );
    expect(retried.projection.succession?.successionId).toBe('succ-2');
  });

  it('crash after publishing head advanced is durable, recovers new head and does not settle a phantom candidate', async () => {
    const root = await freshRoot();
    const seed = await seedReadySuccession(root);

    const worker = spawnWorker(root, seed.advanceRequest, { crashes: ['after-publish'] });
    await worker.waitBarrier('after-publish');
    await worker.kill();
    await worker.waitExit();

    const reopened = new ThreadEventStore({ rootDir: root });
    const prefix = await reopened.readCommittedPrefix(THREAD_A);
    expect(prefix).toHaveLength(7);
    expect(prefix[6]).toMatchObject({
      position: 7,
      kind: 'thread.head.advanced',
      payload: { successionId: 'succ-1', fromSessionId: 's0', toSessionId: 's1' },
    });
    const recovered = await reopened.recoverProjection(THREAD_A);
    expect(recovered.source).toBe('snapshot-tail');
    expect(recovered.snapshotStatus).toBe('hit');
    expect(recovered.snapshotThrough).toBe(6);
    expect(recovered.projection).toMatchObject({
      headSessionId: 's1',
      headFrozen: false,
      authority: { threadId: THREAD_A, sessionId: 's1', generation: 3 },
      succession: null,
      pendingInputIds: ['in-1', 'in-2'],
      historicalSessionIds: ['s0'],
    });
    expect(recovered.projection).toEqual(oracleProjection(prefix));
    expect(recovered.projection).toEqual(rebuildFrameworkControlProjection(prefix));

    const settled = await reopened.settleSuccessionAfterReopen(THREAD_A, {
      eventId: 'e-settle-noop',
      idempotencyKey: 'k-settle-noop',
      cause: 'reopen',
    });
    expect(settled.status).toBe('no_pending_succession');
    if (settled.status === 'no_pending_succession') {
      expect(settled.projection).toEqual(recovered.projection);
    }

    // 旧 Session 在新位置消费被拒绝；新 head 消费产物成功。
    expect(
      await reopened.commit(
        inputConsumed({
          threadId: THREAD_A,
          expectedPosition: 8,
          idempotencyKey: 'k-consume-old',
          eventId: 'e-consume-old',
          cause: 'consume',
          inputId: 'in-1',
          sessionId: 's0',
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'session_not_authority' });
    const consumed = committed(
      await reopened.commit(
        inputConsumed({
          threadId: THREAD_A,
          expectedPosition: 8,
          idempotencyKey: 'k-consume-new',
          eventId: 'e-consume-new',
          cause: 'consume',
          inputId: 'in-1',
          sessionId: 's1',
        }),
      ),
    );
    expect(consumed.projection.pendingInputIds).toEqual(['in-2']);
  });

  it('cross-process concurrent head advanced commits leave exactly one winner and a single head', async () => {
    const root = await freshRoot();
    const seed = await seedReadySuccession(root);
    const competitors = [0, 1, 2].map((index) =>
      spawnWorker(
        root,
        headAdvanced({
          threadId: THREAD_A,
          expectedPosition: 7,
          idempotencyKey: `k-advance-race-${index}`,
          eventId: `e-advance-race-${index}`,
          cause: 'succession',
          successionId: 'succ-1',
          fromSessionId: 's0',
          toSessionId: 's1',
        }),
        { gates: ['before-publish'] },
      ),
    );
    const barriers = await Promise.all(
      competitors.map((worker) => worker.waitBarrier('before-publish')),
    );
    expect(barriers.map((barrier) => (barrier.type === 'barrier' ? barrier.position : -1))).toEqual([
      7, 7, 7,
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

    const reopened = new ThreadEventStore({ rootDir: root });
    const prefix = await reopened.readCommittedPrefix(THREAD_A);
    expect(prefix).toHaveLength(7);
    expect(prefix.slice(0, 6)).toEqual(seed.facts);
    const winnerFact = winners[0].status === 'committed' ? winners[0].fact : null;
    expect(prefix[6]).toEqual(winnerFact);
    expect(await listEventFiles(root)).toEqual([
      '1.json',
      '2.json',
      '3.json',
      '4.json',
      '5.json',
      '6.json',
      '7.json',
    ]);
    const projection = await reopened.readProjection(THREAD_A);
    expect(projection).toMatchObject({
      headSessionId: 's1',
      headFrozen: false,
      succession: null,
      historicalSessionIds: ['s0'],
      pendingInputIds: ['in-1', 'in-2'],
    });
    expect(projection).toEqual(oracleProjection(prefix));
    expect(projection).toEqual(rebuildFrameworkControlProjection(prefix));
  });
});
