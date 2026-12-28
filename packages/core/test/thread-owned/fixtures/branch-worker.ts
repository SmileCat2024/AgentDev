/**
 * WO-06 分支首事实进程屏障替身：
 *
 * 在父进程控制的真实子进程中执行一次 branchThread()。分支身份、祖先引用与
 * 初始 head 由单条 thread.created 首事实原子发布；父进程通过 stdout 控制行
 * 与 stdin 的 `go` 放行精确控制提交阶段，并在指定阶段终止子进程，不使用
 * sleep 猜测提交时刻。
 */

import { createInterface } from 'readline';

import {
  ThreadEventStore,
  openJsonlThreadStore,
  branchThread,
  type BranchThreadResult,
  type RuntimeFactMeta,
  type ThreadEventCommitPhase,
} from '../../../src/core/thread-owned/index.js';

const LINE_PREFIX = '@@WO06@@';
const ENV_KEY = 'WO06_WORKER_INPUT';

interface WorkerInput {
  readonly rootDir: string;
  readonly sourceThreadId: string;
  readonly newThreadId: string;
  readonly initialSessionId: string;
  readonly generation?: number;
  readonly through?: number;
  readonly createdMeta: RuntimeFactMeta;
  readonly gates: readonly ThreadEventCommitPhase[];
  readonly crashes: readonly ThreadEventCommitPhase[];
}

type WorkerMessage =
  | { readonly type: 'barrier'; readonly phase: ThreadEventCommitPhase; readonly position: number }
  | { readonly type: 'result'; readonly result: BranchThreadResult }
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

branchThread({
  store,
  sourceThreadId: input.sourceThreadId,
  newThreadId: input.newThreadId,
  initialSessionId: input.initialSessionId,
  generation: input.generation,
  through: input.through,
  createdMeta: input.createdMeta,
})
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
