/**
 * WO-03 进程屏障替身：在父进程控制的真实子进程中执行一次 ThreadEventStore.commit。
 *
 * 父进程通过 stdout 控制行与 stdin 的 `go` 放行精确控制提交阶段；子进程可
 * 在指定屏障阶段被父进程终止。用于真实进程崩溃后的 succession 收口与
 * 并发提交唯一胜者取证，不使用 sleep 猜时序。
 */

import { createInterface } from 'readline';

import {
  ThreadEventStore,
  openJsonlThreadStore,
  type ThreadEventCommitPhase,
  type ThreadEventCommitRequest,
  type ThreadEventCommitResult,
} from '../../../src/core/thread-owned/index.js';

const LINE_PREFIX = '@@WO03@@';
const ENV_KEY = 'WO03_WORKER_INPUT';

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
