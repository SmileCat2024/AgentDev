/**
 * WO-08 真实子进程宿主故障替身：
 * - 在子进程中装配真实 `ThreadHost` + `ThreadEventStore` + 真实外部副作用目录；
 * - 模型请求记录与外部效果位于事件账本之外，供父进程在进程被终止后核对；
 * - 到达指定运行时屏障后向 stdout 发送控制行并挂起，由父进程终止。
 *
 * 不使用 sleep 猜时序。
 */

import { createInterface } from 'node:readline';
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import {
  ThreadEventStore,
  openJsonlThreadStore,
  assembleThreadHost,
  type AgentFeature,
  type LLMClient,
  type LLMResponse,
  type Message,
  type Tool,
} from '../../../src/index.js';
import { FileEffectToolFeature, StepStartGateFeature } from '../wo08-helpers.js';

const LINE_PREFIX = '@@WO08@@';
const ENV_KEY = 'WO08_HOST_WORKER_INPUT';

interface HostWorkerInput {
  readonly rootDir: string;
  readonly witnessDir: string;
  readonly threadId: string;
  readonly sessionId: string;
  readonly generation: number;
  readonly input: string;
  readonly effectKey: string;
  readonly toolCallId: string;
  readonly gates?: readonly string[];
  readonly crashes?: readonly string[];
  readonly idPrefix?: string;
  readonly gateBeforeNextModelRequest?: boolean;
  readonly failSecondModelRequest?: boolean;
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
const input = JSON.parse(rawInput) as HostWorkerInput;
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

class WitnessLLM implements LLMClient {
  readonly modelName = 'wo08-worker-model';
  private index = 0;
  private readonly logFile: string;

  constructor(logFile: string) {
    this.logFile = logFile;
  }

  async chat(messages: Message[], tools: Tool[]): Promise<LLMResponse> {
    this.index += 1;
    await mkdir(input.witnessDir, { recursive: true });
    await appendFile(
      this.logFile,
      `${JSON.stringify({
        index: this.index,
        messages: messages.map((message) => ({
          role: message.role,
          content: message.content,
          ...(message.toolCallId !== undefined ? { toolCallId: message.toolCallId } : {}),
          ...(message.toolCalls !== undefined
            ? {
                toolCalls: message.toolCalls.map((call) => ({
                  id: call.id,
                  name: call.name,
                })),
              }
            : {}),
        })),
        tools: tools.map((tool) => tool.name),
      })}\n`,
      'utf8',
    );
    if (this.index === 1) {
      return {
        content: '',
        toolCalls: [
          {
            id: input.toolCallId,
            name: 'controlled_effect',
            arguments: { effectKey: input.effectKey },
          },
        ],
        stopReason: 'tool_calls',
      };
    }
    if (this.index === 2 && input.failSecondModelRequest) {
      throw new Error('wo08 worker second model request failed');
    }
    return { content: 'host worker done', stopReason: 'stop' };
  }
}

async function run(): Promise<unknown> {
  await mkdir(input.witnessDir, { recursive: true });
  const store = openJsonlThreadStore({ rootDir: input.rootDir });
  const feature = new FileEffectToolFeature({
    effectDir: join(input.witnessDir, 'effects'),
  });
  const features: AgentFeature[] = [feature];
  if (input.gateBeforeNextModelRequest) {
    features.push(
      new StepStartGateFeature({
        onSecondStepStart: () => handleBarrier('before-next-model-request', null, null),
      }),
    );
  }
  const llm = new WitnessLLM(join(input.witnessDir, 'model-requests.ndjson'));
  const idPrefix = input.idPrefix ?? 'wo08';
  const host = await assembleThreadHost({
    store,
    threadId: input.threadId,
    sessionId: input.sessionId,
    generation: input.generation,
    features,
    llm,
    // 故障窗口场景固定旧串行契约：显式关闭步边界注入，pending 输入留给恢复后代。
    injectPendingInputs: false,
    idFactory: (prefix) => `${idPrefix}-${prefix}`,
    runtimeBarrier(context) {
      return handleBarrier(
        context.phase,
        context.fact === null ? null : context.fact.position,
        context.callId,
      );
    },
    config: {
      name: 'wo08-host-worker',
      workspaceDir: input.witnessDir,
      projectRoot: input.witnessDir,
    },
  });
  const outcome = await host.runCall(input.input);
  return {
    status: outcome.status,
    reason: outcome.reason,
    decisionIds: outcome.decisionIds,
    toolCallIds: outcome.toolCallIds,
    error: outcome.error ?? null,
  };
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
