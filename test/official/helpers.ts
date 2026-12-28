/**
 * WO-07 官方运行包逐包契约测试的公共夹具。
 *
 * 只创建独立临时 ThreadEventStore 与真实 `ThreadHost`；模型 API 与外部平台
 * 使用确定性替身，不读取旧 Session / WorkThread 存储，不需要真实账号或 Claw UI。
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  OutputGuardFeature,
  ThreadEventStore,
  ThreadRuntime,
  assembleThreadHost,
  openJsonlThreadStore,
  recoverThreadRuntime,
  type AgentFeature,
  type LLMClient,
  type LLMResponse,
  type Message,
  type RuntimeRecoveryResult,
  type ThreadEventCommitRequest,
  type ThreadHost,
  type ThreadHostToolResultArchive,
  type Tool,
} from '@agentdevjs/core';

export type ScriptStep = (messages: Message[], tools: Tool[]) => LLMResponse | Promise<LLMResponse>;

export class ScriptedLLM implements LLMClient {
  readonly modelName = 'scripted-model';
  readonly requests: Array<{ readonly messages: Message[]; readonly tools: Tool[] }> = [];
  private readonly queue: ScriptStep[];

  constructor(steps: ScriptStep[]) {
    this.queue = [...steps];
  }

  async chat(messages: Message[], tools: Tool[]): Promise<LLMResponse> {
    this.requests.push({
      messages: messages.map((message) => ({ ...message })),
      tools: [...tools],
    });
    const next = this.queue.shift();
    if (!next) {
      throw new Error('ScriptedLLM exhausted: unexpected extra model request');
    }
    return next(messages, tools);
  }
}

export async function makeTempRoot(prefix = 'agentdev-official-'): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

export async function createOfficialThread(
  store: ThreadEventStore,
  options: {
    readonly threadId?: string;
    readonly sessionId?: string;
    readonly generation?: number;
  } = {},
): Promise<void> {
  const threadId = options.threadId ?? 'thread-official';
  const sessionId = options.sessionId ?? 's0';
  const generation = options.generation ?? 1;
  const result = await store.commit({
    threadId,
    expectedPosition: 1,
    idempotencyKey: `create-${threadId}`,
    eventId: `create-event-${threadId}`,
    cause: 'test-setup',
    kind: 'thread.created',
    payload: { initialSessionId: sessionId, generation },
  } as ThreadEventCommitRequest);
  if (result.status !== 'committed') {
    throw new Error(`failed to create thread: ${result.status === 'rejected' ? result.reason : result.status}`);
  }
}

export interface OfficialHarnessOptions {
  readonly features?: readonly AgentFeature[];
  /** 需要临时目录构造配置的 Feature（如 shell/memory/image-reader）在此创建。 */
  readonly featureFactories?: (root: string) => readonly AgentFeature[];
  readonly llm?: LLMClient;
  readonly featureConfigs?: Readonly<Record<string, unknown>>;
  readonly withCompanion?: boolean;
  readonly companion?: AgentFeature;
  readonly threadId?: string;
  readonly sessionId?: string;
  readonly generation?: number;
  readonly config?: Record<string, unknown>;
  readonly maxSteps?: number;
  readonly systemMessage?: string;
  readonly toolResultArchive?: ThreadHostToolResultArchive;
  readonly idFactory?: (prefix: string) => string;
}

export interface OfficialHarness {
  readonly root: string;
  readonly store: ThreadEventStore;
  readonly threadId: string;
  readonly sessionId: string;
  readonly generation: number;
  readonly host: ThreadHost;
  readonly llm: ScriptedLLM;
  dispose(): Promise<void>;
}

/**
 * 创建临时存储 + Thread + ThreadHost。
 * 默认附加真实 Core `OutputGuardFeature` 作为无工具的状态型 Feature，满足
 * `decision.recorded` 对至少一个连续 Feature State View 的契约要求；被清单
 * 目标 Feature 自身的状态版本仍是逐项断言对象。
 */
export async function createOfficialHarness(
  options: OfficialHarnessOptions,
): Promise<OfficialHarness> {
  const root = await makeTempRoot();
  const store = openJsonlThreadStore({ rootDir: root });
  const threadId = options.threadId ?? 'thread-official';
  const sessionId = options.sessionId ?? 's0';
  const generation = options.generation ?? 1;
  await createOfficialThread(store, { threadId, sessionId, generation });

  const companion =
    options.withCompanion === false
      ? []
      : [options.companion ?? new OutputGuardFeature({ workdir: root })];
  const features = [
    ...companion,
    ...(options.featureFactories?.(root) ?? []),
    ...(options.features ?? []),
  ];
  const llm =
    options.llm instanceof ScriptedLLM
      ? options.llm
      : options.llm
        ? options.llm
        : new ScriptedLLM([]);
  const host = await assembleThreadHost({
    store,
    threadId,
    sessionId,
    generation,
    features,
    llm,
    ...(options.featureConfigs ? { featureConfigs: options.featureConfigs } : {}),
    ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
    ...(options.systemMessage !== undefined ? { systemMessage: options.systemMessage } : {}),
    ...(options.toolResultArchive ? { toolResultArchive: options.toolResultArchive } : {}),
    ...(options.idFactory ? { idFactory: options.idFactory } : {}),
    config: {
      name: 'official-package-test',
      workspaceDir: root,
      projectRoot: root,
      ...(options.config ?? {}),
    },
  });

  return {
    root,
    store,
    threadId,
    sessionId,
    generation,
    host,
    llm: llm as ScriptedLLM,
    async dispose(): Promise<void> {
      await host.dispose();
      await rm(root, { recursive: true, force: true });
    },
  };
}

export function scriptedLlm(steps: ScriptStep[]): ScriptedLLM {
  return new ScriptedLLM(steps);
}

export function finalOnly(content: string): ScriptStep[] {
  return [() => ({ content, stopReason: 'stop' })];
}

export function toolThenFinal(
  toolName: string,
  args: Record<string, unknown>,
  options: {
    readonly callId?: string;
    readonly final?: string;
    readonly onToolResult?: (messages: Message[]) => void;
  } = {},
): ScriptStep[] {
  return [
    () => ({
      content: '',
      toolCalls: [
        {
          id: options.callId ?? 'call-1',
          name: toolName,
          arguments: args,
        },
      ],
      stopReason: 'tool_calls',
    }),
    (messages) => {
      options.onToolResult?.(messages);
      return { content: options.final ?? 'tool completed', stopReason: 'stop' };
    },
  ];
}

export function lastToolMessage(messages: readonly Message[]): Message | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'tool') return messages[index];
  }
  return undefined;
}

export interface ParsedToolMessage {
  readonly success?: boolean;
  readonly result?: string | Record<string, unknown>;
  readonly error?: string;
}

export function parseToolMessage(message: Message | undefined): ParsedToolMessage {
  if (!message?.content) return {};
  try {
    return JSON.parse(message.content) as ParsedToolMessage;
  } catch {
    return { result: message.content };
  }
}

let metaSequence = 0;

export function runtimeMeta(cause: string): {
  readonly eventId: string;
  readonly idempotencyKey: string;
  readonly cause: string;
} {
  metaSequence += 1;
  return {
    eventId: `meta-event-${metaSequence}`,
    idempotencyKey: `meta-key-${metaSequence}`,
    cause,
  };
}

export async function succeedThread(
  store: ThreadEventStore,
  options: {
    readonly threadId: string;
    readonly fromSessionId: string;
    readonly toSessionId: string;
    readonly successionId: string;
    readonly generation?: number;
  },
): Promise<void> {
  const runtime = new ThreadRuntime({
    store,
    threadId: options.threadId,
    sessionId: options.fromSessionId,
    generation: options.generation ?? 1,
  });
  const steps = [
    await runtime.requestSuccession(options.toSessionId, options.successionId, runtimeMeta('succession.requested')),
    await runtime.prepareSuccessor(options.successionId, options.toSessionId, runtimeMeta('succession.prepared')),
    await runtime.markSuccessorReady(options.successionId, options.toSessionId, runtimeMeta('succession.ready')),
    await runtime.advanceHead(options.successionId, options.toSessionId, runtimeMeta('succession.advance')),
  ];
  for (const step of steps) {
    if (step.status !== 'committed') {
      throw new Error(
        `succession step failed: ${step.status === 'rejected' ? `${step.reason}: ${step.message}` : step.status}`,
      );
    }
  }
}

export async function stopAndRecoverThread(
  store: ThreadEventStore,
  options: {
    readonly threadId: string;
    readonly sessionId: string;
    readonly fromGeneration: number;
  },
): Promise<RuntimeRecoveryResult> {
  const runtime = new ThreadRuntime({
    store,
    threadId: options.threadId,
    sessionId: options.sessionId,
    generation: options.fromGeneration,
  });
  const stopped = await runtime.stop('test-crash', runtimeMeta('runtime.stopped'));
  if (stopped.status !== 'committed') {
    throw new Error(`stop failed: ${stopped.status}`);
  }
  return recoverThreadRuntime({
    store,
    threadId: options.threadId,
    fromGeneration: options.fromGeneration,
    meta: runtimeMeta('runtime.recovered'),
  });
}

export function eventKinds(
  facts: ReadonlyArray<{ readonly kind: string }>,
): string[] {
  return facts.map((fact) => fact.kind);
}
