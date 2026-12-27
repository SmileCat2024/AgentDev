/**
 * WO-04 真实子进程故障与并发判据：
 * - 受控工具在副作用前 / 执行中 / 生效后存结果前 / 存结果后交付前 /
 *   交付后确认前被终止，重启恢复后按能力方证据显式收敛，绝不静默重做；
 * - 外部副作用计数与调用日志位于 Core 账本之外，逐步对照；
 * - 旧代请求不能写入；恢复进程屏障与多进程竞争恢复只有唯一胜者；
 * - 同一工具调用的重复恢复不会产生第二次副作用。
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
  ThreadRuntime,
  projectToolOutcomes,
  rebuildFrameworkControlProjection,
  recoverThreadRuntime,
} from '../../src/core/thread-owned/index.js';
import type {
  RuntimeFactMeta,
  RuntimeRecoveryResult,
} from '../../src/core/thread-owned/index.js';
import {
  THREAD_A,
  inputAccepted,
  oracleProjection,
  threadCreated,
} from './helpers.js';
import {
  FileEffectAdapter,
  effectCountForCall,
  effectDigest,
  executeInvocationCountForCall,
  reconcileInvocationCountForCall,
  totalEffectCount,
} from './fixtures/file-effect-adapter.js';

const LINE_PREFIX = '@@WO04@@';
const ENV_KEY = 'WO04_WORKER_INPUT';

interface WorkerInput {
  readonly mode: 'execute' | 'recover';
  readonly rootDir: string;
  readonly effectDir?: string;
  readonly threadId: string;
  readonly sessionId: string;
  readonly generation?: number;
  readonly fromGeneration?: number;
  readonly callId?: string;
  readonly toolName?: string;
  readonly input?: unknown;
  readonly deliver?: boolean;
  readonly meta: RuntimeFactMeta;
  readonly deliverMeta?: RuntimeFactMeta;
  readonly gates?: readonly string[];
  readonly crashes?: readonly string[];
}

type WorkerMessage =
  | {
      readonly type: 'barrier';
      readonly phase: string;
      readonly position: number | null;
      readonly callId: string | null;
    }
  | { readonly type: 'result'; readonly result: unknown }
  | { readonly type: 'error'; readonly message: string };

const roots: string[] = [];
const workers: WorkerHandle[] = [];

afterEach(async () => {
  await Promise.all(workers.splice(0).map((worker) => worker.kill().catch(() => {})));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function freshDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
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

  constructor(input: WorkerInput) {
    const workerScript = fileURLToPath(new URL('./fixtures/runtime-worker.ts', import.meta.url));
    this.child = spawn(process.execPath, tsxLoaderArgs(workerScript), {
      env: {
        ...process.env,
        [ENV_KEY]: JSON.stringify(input),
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

  waitBarrier(phase: string): Promise<WorkerMessage> {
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

function spawnWorker(input: WorkerInput): WorkerHandle {
  const worker = new WorkerHandle(input);
  workers.push(worker);
  return worker;
}

function resultOf(message: WorkerMessage): unknown {
  if (message.type === 'error') {
    throw new Error(`worker error: ${message.message}`);
  }
  if (message.type !== 'result') {
    throw new Error(`unexpected worker message: ${message.type}`);
  }
  return message.result;
}

function workerMeta(tag: string): RuntimeFactMeta {
  return {
    eventId: `e-${tag}`,
    idempotencyKey: `k-${tag}`,
    cause: tag,
  };
}

function parentMeta(tag: string): RuntimeFactMeta {
  return {
    eventId: `e-parent-${tag}`,
    idempotencyKey: `k-parent-${tag}`,
    cause: tag,
  };
}

async function seedThread(rootDir: string, generation: number): Promise<ThreadEventStore> {
  const store = new ThreadEventStore({ rootDir });
  const created = await store.commit(
    threadCreated({
      expectedPosition: 1,
      idempotencyKey: 'k-create',
      eventId: 'e-create',
      cause: 'create',
      initialSessionId: 's0',
      generation,
    }),
  );
  expect(created.status).toBe('committed');
  const input = await store.commit(
    inputAccepted({
      expectedPosition: 2,
      idempotencyKey: 'k-in-1',
      eventId: 'e-in-1',
      cause: 'input',
      inputId: 'in-1',
    }),
  );
  expect(input.status).toBe('committed');
  return store;
}

function executeInput(
  rootDir: string,
  effectDir: string,
  options: {
    readonly callId: string;
    readonly crashPhase: string;
    readonly generation: number;
    readonly deliver?: boolean;
    readonly toolName?: string;
  },
): WorkerInput {
  return {
    mode: 'execute',
    rootDir,
    effectDir,
    threadId: THREAD_A,
    sessionId: 's0',
    generation: options.generation,
    callId: options.callId,
    toolName: options.toolName ?? 'controlled-tool',
    input: { callId: options.callId },
    deliver: options.deliver ?? false,
    meta: workerMeta(`exec-${options.callId}-${options.crashPhase}`),
    deliverMeta: workerMeta(`deliver-${options.callId}-${options.crashPhase}`),
    crashes: [options.crashPhase],
  };
}

function runtimeFor(store: ThreadEventStore, generation: number): ThreadRuntime {
  return new ThreadRuntime({
    store,
    threadId: THREAD_A,
    sessionId: 's0',
    generation,
  });
}

async function recoverParent(
  store: ThreadEventStore,
  fromGeneration: number,
  tag: string,
): Promise<RuntimeRecoveryResult> {
  return recoverThreadRuntime({
    store,
    threadId: THREAD_A,
    fromGeneration,
    meta: parentMeta(tag),
  });
}

async function listEventFiles(store: ThreadEventStore): Promise<string[]> {
  try {
    return (await readdir(store.layoutFor(THREAD_A).eventsDir)).sort(
      (left, right) => Number.parseInt(left, 10) - Number.parseInt(right, 10),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

describe('thread-owned runtime recovery and tool process barriers (WO-04)', () => {
  it('crash before side effect or during execution leaves unknown, reconciles absent and never redoes', async () => {
    for (const scenario of [
      { phase: 'after-call-started', expectedInvocations: 0 },
      { phase: 'during-side-effect', expectedInvocations: 1 },
    ] as const) {
      const root = await freshDir('agentdev-wo04-runtime-');
      const effectDir = await freshDir('agentdev-wo04-effects-');
      await seedThread(root, 3);

      const worker = spawnWorker(
        executeInput(root, effectDir, {
          callId: 'c1',
          crashPhase: scenario.phase,
          generation: 3,
        }),
      );
      await worker.waitBarrier(scenario.phase);
      await worker.kill();
      await worker.waitExit();

      expect(await totalEffectCount(effectDir)).toBe(0);
      expect(await effectCountForCall(effectDir, 'c1')).toBe(0);
      expect(await executeInvocationCountForCall(effectDir, 'c1')).toBe(
        scenario.expectedInvocations,
      );

      const store = new ThreadEventStore({ rootDir: root });
      const beforeRecovery = await store.readCommittedPrefix(THREAD_A);
      expect(beforeRecovery).toHaveLength(3);
      expect(beforeRecovery[2]).toMatchObject({
        position: 3,
        kind: 'tool.call.started',
        payload: { callId: 'c1', generation: 3, sessionId: 's0' },
      });

      const recovered = await recoverParent(store, 3, `recover-${scenario.phase}`);
      expect(recovered.status).toBe('recovered');
      if (recovered.status !== 'recovered') return;
      expect(recovered.projection).toMatchObject({
        runtimeGeneration: 4,
        runtimeStatus: 'running',
        headSessionId: 's0',
        pendingInputIds: ['in-1'],
        authority: { threadId: THREAD_A, sessionId: 's0', generation: 4 },
      });
      let outcomes = await store.readToolOutcomes(THREAD_A);
      expect(outcomes.calls.find((call) => call.callId === 'c1')).toMatchObject({
        status: 'unknown',
        generation: 3,
        resultDigest: null,
      });

      // 旧 generation 的输入 / 接续 / 工具请求全部拒绝且不触发副作用。
      const oldRuntime = runtimeFor(store, 3);
      expect(
        await oldRuntime.executeToolCall(
          { callId: 'c1', toolName: 'controlled-tool' },
          new FileEffectAdapter(effectDir),
          parentMeta(`old-exec-${scenario.phase}`),
        ),
      ).toMatchObject({ status: 'rejected', reason: 'stale_generation' });
      expect(await oldRuntime.consumeInput('in-1', parentMeta(`old-consume-${scenario.phase}`))).toMatchObject({
        status: 'rejected',
        reason: 'stale_generation',
      });
      expect(
        await oldRuntime.requestSuccession('s1', 'succ-old', parentMeta(`old-succ-${scenario.phase}`)),
      ).toMatchObject({ status: 'rejected', reason: 'stale_generation' });
      expect(await executeInvocationCountForCall(effectDir, 'c1')).toBe(
        scenario.expectedInvocations,
      );
      expect(await totalEffectCount(effectDir)).toBe(0);
      expect(await store.readProjection(THREAD_A)).toMatchObject({ pendingInputIds: ['in-1'] });

      const runtime = runtimeFor(store, 4);
      const adapter = new FileEffectAdapter(effectDir);
      const reconciled = await runtime.reconcileToolCall(
        'c1',
        adapter,
        parentMeta(`reconcile-${scenario.phase}`),
      );
      expect(reconciled.status).toBe('reconciled');
      if (reconciled.status === 'reconciled') {
        expect(reconciled.outcome).toBe('absent');
        expect(reconciled.call).toMatchObject({ status: 'absent', resultDigest: null });
      }
      expect(await reconcileInvocationCountForCall(effectDir, 'c1')).toBe(1);

      // 重复恢复与重复核对不产生第二次副作用、也不再调用能力方核对。
      const recoveredAgain = await recoverParent(store, 4, `recover-again-${scenario.phase}`);
      expect(recoveredAgain.status).toBe('recovered');
      const runtime5 = runtimeFor(store, 5);
      expect(
        await runtime5.reconcileToolCall('c1', adapter, parentMeta(`reconcile-again-${scenario.phase}`)),
      ).toMatchObject({ status: 'no_reconcile_needed' });
      expect(await reconcileInvocationCountForCall(effectDir, 'c1')).toBe(1);
      expect(await executeInvocationCountForCall(effectDir, 'c1')).toBe(
        scenario.expectedInvocations,
      );
      expect(await totalEffectCount(effectDir)).toBe(0);

      // 相同 callId 不静默重做；显式发起新 callId 才允许新的外部副作用。
      expect(
        await runtime5.executeToolCall(
          { callId: 'c1', toolName: 'controlled-tool' },
          adapter,
          parentMeta(`redo-c1-${scenario.phase}`),
        ),
      ).toMatchObject({ status: 'rejected', reason: 'tool_call_conflict' });
      expect(await executeInvocationCountForCall(effectDir, 'c1')).toBe(
        scenario.expectedInvocations,
      );
      expect(await totalEffectCount(effectDir)).toBe(0);

      outcomes = await store.readToolOutcomes(THREAD_A);
      expect(outcomes.calls.find((call) => call.callId === 'c1')).toMatchObject({
        status: 'absent',
        resultDigest: null,
      });

      const explicitNew = await runtime5.executeToolCall(
        { callId: 'c2', toolName: 'controlled-tool' },
        adapter,
        parentMeta(`explicit-c2-${scenario.phase}`),
      );
      expect(explicitNew.status).toBe('executed');
      expect(await totalEffectCount(effectDir)).toBe(1);
      expect(await effectCountForCall(effectDir, 'c2')).toBe(1);
      expect(await executeInvocationCountForCall(effectDir, 'c2')).toBe(1);

      const prefix = await store.readCommittedPrefix(THREAD_A);
      const projection = await store.readProjection(THREAD_A);
      expect(projection).toEqual(oracleProjection(prefix));
      expect(projection).toEqual(rebuildFrameworkControlProjection(prefix));
      expect(await store.readToolOutcomes(THREAD_A)).toEqual(projectToolOutcomes(prefix));
      expect(await listEventFiles(store)).toEqual(prefix.map((_, index) => `${index + 1}.json`));
    }
  }, 30_000);

  it('crash after side effect before result commit reconciles executed, separates delivery and never repeats', async () => {
    const root = await freshDir('agentdev-wo04-runtime-');
    const effectDir = await freshDir('agentdev-wo04-effects-');
    await seedThread(root, 3);

    const worker = spawnWorker(
      executeInput(root, effectDir, {
        callId: 'c1',
        crashPhase: 'after-side-effect',
        generation: 3,
      }),
    );
    await worker.waitBarrier('after-side-effect');
    await worker.kill();
    await worker.waitExit();

    expect(await totalEffectCount(effectDir)).toBe(1);
    expect(await effectCountForCall(effectDir, 'c1')).toBe(1);
    expect(await executeInvocationCountForCall(effectDir, 'c1')).toBe(1);
    expect(effectDigest('c1', 'controlled-tool')).toMatch(/^sha256:/);

    const store = new ThreadEventStore({ rootDir: root });
    const before = await store.readCommittedPrefix(THREAD_A);
    expect(before).toHaveLength(3);
    expect(before.some((fact) => fact.kind === 'tool.result.stored')).toBe(false);

    const recovered = await recoverParent(store, 3, 'recover-after-effect');
    expect(recovered.status).toBe('recovered');
    const runtime4 = runtimeFor(store, 4);
    let outcomes = await store.readToolOutcomes(THREAD_A);
    expect(outcomes.calls.find((call) => call.callId === 'c1')?.status).toBe('unknown');

    const adapter = new FileEffectAdapter(effectDir);
    const reconciled = await runtime4.reconcileToolCall('c1', adapter, parentMeta('reconcile-executed'));
    expect(reconciled.status).toBe('reconciled');
    if (reconciled.status !== 'reconciled') return;
    expect(reconciled.outcome).toBe('executed');
    expect(reconciled.call).toMatchObject({
      status: 'stored',
      resultDigest: effectDigest('c1', 'controlled-tool'),
    });
    expect(reconciled.fact).toMatchObject({
      kind: 'tool.outcome.reconciled',
      payload: { outcome: 'executed', resultDigest: effectDigest('c1', 'controlled-tool') },
    });

    // 已存结果不等于模型已收到；再次恢复后仍为 stored，不是 unknown 也不自动交付。
    const recoveredAgain = await recoverParent(store, 4, 'recover-after-reconcile');
    expect(recoveredAgain.status).toBe('recovered');
    outcomes = await store.readToolOutcomes(THREAD_A);
    expect(outcomes.calls.find((call) => call.callId === 'c1')?.status).toBe('stored');
    const runtime5 = runtimeFor(store, 5);
    expect(await runtime5.reconcileToolCall('c1', adapter, parentMeta('reconcile-again'))).toMatchObject({
      status: 'no_reconcile_needed',
    });
    expect(await reconcileInvocationCountForCall(effectDir, 'c1')).toBe(1);
    expect(await executeInvocationCountForCall(effectDir, 'c1')).toBe(1);

    const delivered = await runtime5.deliverToolResult('c1', parentMeta('deliver-c1'));
    expect(delivered.status).toBe('committed');
    outcomes = await store.readToolOutcomes(THREAD_A);
    expect(outcomes.calls.find((call) => call.callId === 'c1')).toMatchObject({
      status: 'delivered',
      resultDigest: effectDigest('c1', 'controlled-tool'),
    });
    expect(await totalEffectCount(effectDir)).toBe(1);
    expect(await executeInvocationCountForCall(effectDir, 'c1')).toBe(1);

    // 已交付后再交付/再次执行都不会重做副作用。
    expect(await runtime5.deliverToolResult('c1', parentMeta('deliver-again'))).toMatchObject({
      status: 'rejected',
      reason: 'tool_state_conflict',
    });
    expect(
      await runtime5.executeToolCall(
        { callId: 'c1', toolName: 'controlled-tool' },
        adapter,
        parentMeta('exec-again'),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'tool_call_conflict' });
    expect(await totalEffectCount(effectDir)).toBe(1);
    expect(await executeInvocationCountForCall(effectDir, 'c1')).toBe(1);

    const prefix = await store.readCommittedPrefix(THREAD_A);
    expect(await store.readProjection(THREAD_A)).toEqual(oracleProjection(prefix));
    expect(await store.readProjection(THREAD_A)).toEqual(rebuildFrameworkControlProjection(prefix));
    expect(await store.readToolOutcomes(THREAD_A)).toEqual(projectToolOutcomes(prefix));
  }, 30_000);

  it('crash after result stored before delivery keeps stored evidence and requires separate delivery', async () => {
    const root = await freshDir('agentdev-wo04-runtime-');
    const effectDir = await freshDir('agentdev-wo04-effects-');
    await seedThread(root, 3);

    const worker = spawnWorker(
      executeInput(root, effectDir, {
        callId: 'c1',
        crashPhase: 'before-delivery',
        generation: 3,
        deliver: true,
      }),
    );
    await worker.waitBarrier('before-delivery');
    await worker.kill();
    await worker.waitExit();

    expect(await totalEffectCount(effectDir)).toBe(1);
    expect(await executeInvocationCountForCall(effectDir, 'c1')).toBe(1);

    const store = new ThreadEventStore({ rootDir: root });
    const prefix = await store.readCommittedPrefix(THREAD_A);
    expect(prefix).toHaveLength(4);
    expect(prefix.map((fact) => fact.kind)).toEqual([
      'thread.created',
      'input.accepted',
      'tool.call.started',
      'tool.result.stored',
    ]);
    const recovered = await recoverParent(store, 3, 'recover-before-delivery');
    expect(recovered.status).toBe('recovered');
    const runtime4 = runtimeFor(store, 4);
    let outcomes = await store.readToolOutcomes(THREAD_A);
    expect(outcomes.calls.find((call) => call.callId === 'c1')?.status).toBe('stored');

    const adapter = new FileEffectAdapter(effectDir);
    expect(await runtime4.reconcileToolCall('c1', adapter, parentMeta('reconcile-stored'))).toMatchObject({
      status: 'no_reconcile_needed',
    });
    expect(await reconcileInvocationCountForCall(effectDir, 'c1')).toBe(0);

    const delivered = await runtime4.deliverToolResult('c1', parentMeta('deliver-c1'));
    expect(delivered.status).toBe('committed');
    outcomes = await store.readToolOutcomes(THREAD_A);
    expect(outcomes.calls.find((call) => call.callId === 'c1')?.status).toBe('delivered');
    expect(await totalEffectCount(effectDir)).toBe(1);
    expect(await executeInvocationCountForCall(effectDir, 'c1')).toBe(1);
    expect(await store.readProjection(THREAD_A)).toEqual(
      oracleProjection(await store.readCommittedPrefix(THREAD_A)),
    );
  }, 30_000);

  it('crash after delivery confirmation keeps delivered evidence and rejects repeat delivery or execution', async () => {
    const root = await freshDir('agentdev-wo04-runtime-');
    const effectDir = await freshDir('agentdev-wo04-effects-');
    await seedThread(root, 3);

    const worker = spawnWorker(
      executeInput(root, effectDir, {
        callId: 'c1',
        crashPhase: 'after-delivery',
        generation: 3,
        deliver: true,
      }),
    );
    await worker.waitBarrier('after-delivery');
    await worker.kill();
    await worker.waitExit();

    expect(await totalEffectCount(effectDir)).toBe(1);
    expect(await executeInvocationCountForCall(effectDir, 'c1')).toBe(1);
    const store = new ThreadEventStore({ rootDir: root });
    const prefix = await store.readCommittedPrefix(THREAD_A);
    expect(prefix).toHaveLength(5);
    expect(prefix[4]).toMatchObject({ kind: 'tool.result.delivered' });

    const recovered = await recoverParent(store, 3, 'recover-after-delivery');
    expect(recovered.status).toBe('recovered');
    const runtime4 = runtimeFor(store, 4);
    let outcomes = await store.readToolOutcomes(THREAD_A);
    expect(outcomes.calls.find((call) => call.callId === 'c1')?.status).toBe('delivered');

    const adapter = new FileEffectAdapter(effectDir);
    expect(await runtime4.reconcileToolCall('c1', adapter, parentMeta('reconcile-delivered'))).toMatchObject({
      status: 'no_reconcile_needed',
    });
    expect(await reconcileInvocationCountForCall(effectDir, 'c1')).toBe(0);
    expect(await runtime4.deliverToolResult('c1', parentMeta('deliver-again'))).toMatchObject({
      status: 'rejected',
      reason: 'tool_state_conflict',
    });
    expect(
      await runtime4.executeToolCall(
        { callId: 'c1', toolName: 'controlled-tool' },
        adapter,
        parentMeta('exec-after-delivery'),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'tool_call_conflict' });
    expect(await totalEffectCount(effectDir)).toBe(1);
    expect(await executeInvocationCountForCall(effectDir, 'c1')).toBe(1);
    expect(await store.readCommittedPrefix(THREAD_A)).toHaveLength(6);
  }, 30_000);

  it('recovery commit barriers keep durable generation boundary and idempotent retry', async () => {
    const root = await freshDir('agentdev-wo04-runtime-');
    await seedThread(root, 1);

    // 提交前终止：没有可见恢复事实；重试后只生成一代。
    const crashBefore = spawnWorker({
      mode: 'recover',
      rootDir: root,
      threadId: THREAD_A,
      sessionId: 's0',
      fromGeneration: 1,
      meta: workerMeta('recover-before-publish'),
      crashes: ['before-publish'],
    });
    await crashBefore.waitBarrier('before-publish');
    await crashBefore.kill();
    await crashBefore.waitExit();

    let store = new ThreadEventStore({ rootDir: root });
    expect(await store.readCommittedPrefix(THREAD_A)).toHaveLength(2);
    expect(await store.readProjection(THREAD_A)).toMatchObject({
      runtimeGeneration: 1,
      runtimeStatus: 'running',
    });

    const firstRetry = await recoverParent(store, 1, 'recover-retry-after-crash');
    expect(firstRetry.status).toBe('recovered');
    if (firstRetry.status === 'recovered') {
      expect(firstRetry.fact.position).toBe(3);
      expect(firstRetry.generation).toBe(2);
    }
    expect(await listEventFiles(store)).toEqual(['1.json', '2.json', '3.json']);

    // 已提交未更新投影终止：恢复事实已持久生效；重试同一幂等键仍为同一事实。
    const meta = workerMeta('recover-after-publish');
    const crashAfter = spawnWorker({
      mode: 'recover',
      rootDir: root,
      threadId: THREAD_A,
      sessionId: 's0',
      fromGeneration: 2,
      meta,
      crashes: ['after-publish'],
    });
    await crashAfter.waitBarrier('after-publish');
    await crashAfter.kill();
    await crashAfter.waitExit();

    store = new ThreadEventStore({ rootDir: root });
    const prefix = await store.readCommittedPrefix(THREAD_A);
    expect(prefix).toHaveLength(4);
    expect(prefix[3]).toMatchObject({
      position: 4,
      kind: 'runtime.recovered',
      payload: { fromGeneration: 2, generation: 3 },
    });
    const recovered = await store.recoverProjection(THREAD_A);
    expect(recovered.source).toBe('snapshot-tail');
    expect(recovered.projection).toMatchObject({ runtimeGeneration: 3, runtimeStatus: 'running' });

    const retry = await recoverThreadRuntime({
      store,
      threadId: THREAD_A,
      fromGeneration: 2,
      meta,
    });
    expect(retry.status).toBe('recovered');
    if (retry.status === 'recovered') {
      expect(retry.fact).toEqual(prefix[3]);
      expect(retry.generation).toBe(3);
    }
    expect(await store.readCommittedPrefix(THREAD_A)).toHaveLength(4);
    expect(
      await recoverParent(store, 2, 'recover-stale-late'),
    ).toMatchObject({ status: 'rejected', reason: 'stale_generation' });
  }, 30_000);

  it('cross-process competing recovery leaves exactly one winner and one generation', async () => {
    const root = await freshDir('agentdev-wo04-runtime-');
    await seedThread(root, 1);

    const metas = [0, 1, 2].map((index) => workerMeta(`recover-race-${index}`));
    const competitors = metas.map((meta) =>
      spawnWorker({
        mode: 'recover',
        rootDir: root,
        threadId: THREAD_A,
        sessionId: 's0',
        fromGeneration: 1,
        meta,
        gates: ['before-publish'],
      }),
    );
    const barriers = await Promise.all(
      competitors.map((worker) => worker.waitBarrier('before-publish')),
    );
    expect(
      barriers.map((barrier) => (barrier.type === 'barrier' ? barrier.position : -1)),
    ).toEqual([3, 3, 3]);
    for (const worker of competitors) worker.sendGo();
    const results = (
      await Promise.all(competitors.map((worker) => worker.waitResult()))
    ).map(resultOf) as RuntimeRecoveryResult[];
    await Promise.all(competitors.map((worker) => worker.waitExit()));

    const winners = results.filter((result) => result.status === 'recovered');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(winners).toHaveLength(1);
    expect(rejected).toHaveLength(2);
    for (const result of rejected) {
      expect(result).toMatchObject({ status: 'rejected', reason: 'stale_generation' });
    }

    const reopened = new ThreadEventStore({ rootDir: root });
    const prefix = await reopened.readCommittedPrefix(THREAD_A);
    expect(prefix).toHaveLength(3);
    expect(prefix[2]).toMatchObject({
      position: 3,
      kind: 'runtime.recovered',
      payload: { fromGeneration: 1, generation: 2 },
    });
    expect(await reopened.readProjection(THREAD_A)).toMatchObject({
      runtimeGeneration: 2,
      runtimeStatus: 'running',
      headSessionId: 's0',
      pendingInputIds: ['in-1'],
      authority: { threadId: THREAD_A, sessionId: 's0', generation: 2 },
    });
    expect(await listEventFiles(reopened)).toEqual(['1.json', '2.json', '3.json']);

    const winnerFact = winners[0].status === 'recovered' ? winners[0].fact : null;
    const winnerMeta = metas[results.findIndex((result) => result.status === 'recovered')];
    expect(winnerFact).toEqual(prefix[2]);

    // 迟到旧代恢复与竞争失败者的迟到请求都不能产生第三代。
    expect(await recoverParent(reopened, 1, 'recover-late')).toMatchObject({
      status: 'rejected',
      reason: 'stale_generation',
    });
    const retryWinner = await recoverThreadRuntime({
      store: reopened,
      threadId: THREAD_A,
      fromGeneration: 1,
      meta: winnerMeta,
    });
    expect(retryWinner.status).toBe('recovered');
    if (retryWinner.status === 'recovered') {
      expect(retryWinner.fact).toEqual(prefix[2]);
      expect(retryWinner.generation).toBe(2);
    }
    expect(await reopened.readCommittedPrefix(THREAD_A)).toHaveLength(3);

    // 只有显式的新一代恢复才推进 generation。
    const next = await recoverParent(reopened, 2, 'recover-next');
    expect(next.status).toBe('recovered');
    if (next.status === 'recovered') {
      expect(next.generation).toBe(3);
    }
    expect(await reopened.readCommittedPrefix(THREAD_A)).toHaveLength(4);
  }, 30_000);
});
