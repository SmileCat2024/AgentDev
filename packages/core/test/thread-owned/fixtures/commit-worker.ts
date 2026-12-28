/**
 * WO-02 进程屏障替身：在父进程控制的真实子进程中执行一次 ThreadEventStore.commit。
 *
 * 不依赖睡眠猜时序：到达指定提交阶段后向 stdout 发送带前缀的控制行，等待
 * 父进程发送 `go`（放行）或在 `crash` 阶段终止进程。父进程通过同一协议收集
 * 结果或观察崩溃后的存储状态。
 */

import { createInterface } from 'readline';

import {
  ThreadEventStore,
  openJsonlThreadStore,
  type ThreadEventCommitPhase,
  type ThreadEventCommitRequest,
  type ThreadEventCommitResult,
} from '../../../src/core/thread-owned/index.js';

const LINE_PREFIX = '@@WO02@@';
const ENV_KEY = 'WO02_WORKER_INPUT';

interface WorkerInput {
  readonly rootDir: string;
  readonly request: ThreadEventCommitRequest;
  readonly gates: readonly ThreadEventCommitPhase[];
  readonly crashes: readonly ThreadEventCommitPhase[];
}

type WorkerMessage =
  | { readonly type: 'barrier'; readonly phase: ThreadEventCommitPhase; readonly position: number }
  | { readonly type: 'result'; readonly result: ThreadEventCommitResult }
  | { readonly type: 'error'; readonly message: string };

const rawInput = process.env[ENV_KEY];
if (!rawInput) {
  throw new Error(`missing ${ENV_KEY}`);
}
const input = JSON.parse(rawInput) as WorkerInput;
const gates = new Set(input.gates);
const crashes = new Set(input.crashes);
const usedPhases = new Set<ThreadEventCommitPhase>();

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

const store = openJsonlThreadStore({
  rootDir: input.rootDir,
  async commitBarrier(phase, context) {
    if (usedPhases.has(phase)) return;
    if (!gates.has(phase) && !crashes.has(phase)) return;
    usedPhases.add(phase);
    send({
      type: 'barrier',
      phase,
      position: context.fact.position,
    });
    if (crashes.has(phase)) {
      await new Promise<void>(() => {});
      return;
    }
    await waitForGo();
  },
});

store
  .commit(input.request)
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
