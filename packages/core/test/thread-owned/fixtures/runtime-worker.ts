/**
 * WO-04 真实子进程屏障替身：
 * - `execute` 模式在子进程中驱动 `ThreadRuntime.executeToolCall` / `deliverToolResult`，
 *   外部副作用由 FileEffectAdapter 写入独立目录；
 * - `recover` 模式在子进程中执行 `recoverThreadRuntime` 并可在提交路径屏障处被终止。
 *
 * 父进程通过 stdout 控制行与 stdin 的 `go` 放行精确控制屏障；到达 crash 阶段后
 * 子进程挂起等待父进程终止。不使用 sleep 猜测时序。
 */

import { createInterface } from 'readline';

import {
  ThreadEventStore,
  openJsonlThreadStore,
  ThreadRuntime,
  recoverThreadRuntime,
  type RuntimeFactMeta,
  type ThreadEventCommitPhase,
} from '../../../src/core/thread-owned/index.js';
import { FileEffectAdapter } from './file-effect-adapter.js';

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

const rawInput = process.env[ENV_KEY];
if (!rawInput) {
  throw new Error(`missing ${ENV_KEY}`);
}
const input = JSON.parse(rawInput) as WorkerInput;
const gates = new Set(input.gates ?? []);
const crashes = new Set(input.crashes ?? []);
const usedPhases = new Set<string>();

function send(message: WorkerMessage): void {
  process.stdout.write(`${LINE_PREFIX}${JSON.stringify(message)}\n`);
}

function sendFinal(message: WorkerMessage, exitCode: number): void {
  process.stdout.write(`${LINE_PREFIX}${JSON.stringify(message)}\n`, () => {
    process.exit(exitCode);
  });
}

let goCredits = 0;
const goWaiters: Array<() => void> = [];
const reader = createInterface({ input: process.stdin });
reader.on('line', (line) => {
  if (line.trim() !== 'go') return;
  if (goWaiters.length > 0) {
    goWaiters.shift()!();
    return;
  }
  goCredits += 1;
});

function waitForGo(): Promise<void> {
  if (goCredits > 0) {
    goCredits -= 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    goWaiters.push(resolve);
  });
}

function handleBarrier(
  phase: string,
  position: number | null,
  callId: string | null,
): Promise<void> | void {
  if (usedPhases.has(phase)) return undefined;
  if (!gates.has(phase) && !crashes.has(phase)) return undefined;
  usedPhases.add(phase);
  send({ type: 'barrier', phase, position, callId });
  if (crashes.has(phase)) {
    return new Promise<void>(() => {});
  }
  return waitForGo();
}

async function run(): Promise<unknown> {
  const store = openJsonlThreadStore({
    rootDir: input.rootDir,
    commitBarrier(phase: ThreadEventCommitPhase, context) {
      return handleBarrier(phase, context.fact.position, null);
    },
  });

  if (input.mode === 'recover') {
    if (input.fromGeneration === undefined) {
      throw new Error('recover mode requires fromGeneration');
    }
    return recoverThreadRuntime({
      store,
      threadId: input.threadId,
      fromGeneration: input.fromGeneration,
      meta: input.meta,
    });
  }

  if (input.effectDir === undefined || input.generation === undefined || input.callId === undefined) {
    throw new Error('execute mode requires effectDir, generation and callId');
  }
  const adapter = new FileEffectAdapter(input.effectDir);
  const runtime = new ThreadRuntime({
    store,
    threadId: input.threadId,
    sessionId: input.sessionId,
    generation: input.generation,
    runtimeBarrier(context) {
      return handleBarrier(
        context.phase,
        context.fact === null ? null : context.fact.position,
        context.callId,
      );
    },
  });
  const execution = await runtime.executeToolCall(
    {
      callId: input.callId,
      toolName: input.toolName ?? 'controlled-tool',
      input: input.input,
    },
    adapter,
    input.meta,
  );
  let delivered: unknown = null;
  if (input.deliver && execution.status === 'executed') {
    delivered = await runtime.deliverToolResult(
      input.callId,
      input.deliverMeta ?? {
        eventId: `${input.meta.eventId}:deliver`,
        idempotencyKey: `${input.meta.idempotencyKey}:deliver`,
        cause: 'deliver',
      },
    );
  }
  return { execution, delivered };
}

run()
  .then((result) => {
    reader.close();
    sendFinal({ type: 'result', result }, 0);
  })
  .catch((error: unknown) => {
    reader.close();
    sendFinal(
      {
        type: 'error',
        message: error instanceof Error ? error.message : String(error),
      },
      1,
    );
  });
