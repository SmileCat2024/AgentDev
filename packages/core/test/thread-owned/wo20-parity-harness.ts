/**
 * WO-20：BasicAgent 驱动 / ThreadHost 驱动观测面对等性 harness。
 *
 * 两个驱动接入同一循环内核（`core/loop/kernel.ts`），共享同一份确定性脚本
 * （`ScriptedLLM` + 同一套工具 Feature），断言步序列与观测面语义字段一致；
 * B 类用例（`wo20-convergence-differences.test.ts`）锁定驱动固有差异。两侧驱动：
 * - BasicAgent 驱动：`BasicAgentParityDriver`（`Agent` 子类，仅用于把 `debugHub`
 *   替换为只读采集替身），通过 `subscribeSessionEvents` 采集会话事件、通过
 *   `DebugHub.prototype.pushNotification` spy 采集节流后的通知、
 *   通过 `ExecutionStatus.publishExecutionStatus` 采集执行状态快照；
 * - ThreadHost 驱动：`assembleThreadHost` + 实例 observer 采集通知 / 会话事件 / 执行状态。
 *
 * 归一化只剥离环境相关字段（timestamp、id、耗时、runtimeInstanceId、agentId 等），
 * 保留事件 type 顺序与语义字段。驱动固有差异在各场景测试注释与对照矩阵中显式记录。
 */

import { vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  Agent,
  CoreLifecycle,
  Decision,
  DebugHub,
  assembleThreadHost,
  openJsonlThreadStore,
  subscribeSessionEvents,
  type AgentFeature,
  type CallOutcome,
  type DecisionResult,
  type ExecutionStatusSnapshot,
  type HookDeclarations,
  type LLMClient,
  type LLMResponse,
  type Message,
  type Notification,
  type PreCallStartContext,
  type SessionEvent,
  type StepFinishDecisionContext,
  type ThreadEventStore,
  type ThreadHost,
  type ThreadHostCallOutcome,
  type ThreadHostObservationScope,
  type ThreadHostObserver,
  type ThreadHostRunOptions,
  type Tool,
  type ToolExecResult,
  type UsageInfo,
  type UsageStatsSnapshot,
} from '../../src/index.js';
import { createTool } from '../../src/core/tool.js';
import { threadCreated } from './helpers.js';

export type ScenarioStep = (
  messages: Message[],
  tools: Tool[],
) => LLMResponse | Promise<LLMResponse>;

/** 确定性脚本 LLM：两侧共用同一组 step 工厂，模型名相同。 */
export class ScriptedLLM implements LLMClient {
  readonly modelName = 'wo20-parity-model';
  chatCalls = 0;
  readonly requests: Message[][] = [];
  private readonly steps: ScenarioStep[];

  constructor(steps: ScenarioStep[]) {
    this.steps = [...steps];
  }

  async chat(messages: Message[], tools: Tool[]): Promise<LLMResponse> {
    this.chatCalls += 1;
    this.requests.push(messages.map((message) => ({ ...message })));
    const next = this.steps.shift();
    if (!next) throw new Error('ScriptedLLM exhausted: unexpected extra model request');
    return next(messages, tools);
  }
}

/** 两侧共用的 Feature：确定性工具 + 可选 ToolResultTransform + TurnInterrupted 观察。 */
export class ParityFeature implements AgentFeature {
  readonly name = 'wo20-parity';
  readonly description = 'WO-20 observation parity test feature';

  static hooks: HookDeclarations = {
    transformResult: { lifecycle: CoreLifecycle.ToolResultTransform, kind: 'transform' },
    observeTurnInterrupted: { lifecycle: CoreLifecycle.TurnInterrupted, kind: 'observe' },
    guardStepFinish: { lifecycle: CoreLifecycle.StepFinish, kind: 'guard' },
  };

  echoExecutions = 0;
  failExecutions = 0;
  transformInvocations: string[] = [];
  turnInterruptedCount = 0;
  private cancelTriggered = false;

  constructor(
    private readonly options: {
      readonly onCancel?: () => void;
      readonly cancelAfterTools?: boolean;
      readonly transformResults?: boolean;
    } = {},
  ) {}

  getTools(): Tool[] {
    return [
      createTool({
        name: 'echo',
        description: 'echo input',
        parameters: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
        },
        execute: async (args) => {
          this.echoExecutions += 1;
          return { echo: String(args.text ?? '') };
        },
      }),
      createTool({
        name: 'fail_tool',
        description: 'always throws',
        execute: async () => {
          this.failExecutions += 1;
          throw new Error('tool boom');
        },
      }),
    ];
  }

  /** 场景 6：工具执行结束后的 StepFinish guard 触发取消（BasicAgent 驱动 interrupt / ThreadHost 驱动 AbortSignal）。 */
  guardStepFinish(context: { toolCallsCount?: number }): DecisionResult {
    if (
      this.options.cancelAfterTools === true
      && !this.cancelTriggered
      && (context.toolCallsCount ?? 0) > 0
    ) {
      this.cancelTriggered = true;
      this.options.onCancel?.();
    }
    return Decision.Continue;
  }

  transformResult(context: { toolName?: unknown; result?: ToolExecResult }): ToolExecResult | undefined {
    if (!this.options.transformResults) return undefined;
    const toolName = String(context.toolName ?? '');
    this.transformInvocations.push(toolName);
    const result = context.result;
    if (!result || result.success !== true || typeof result.result !== 'string') return undefined;
    return { ...result, result: `transformed:${result.result}` };
  }

  observeTurnInterrupted(): void {
    this.turnInterruptedCount += 1;
  }

  captureState(): unknown {
    return {
      echoExecutions: this.echoExecutions,
      failExecutions: this.failExecutions,
    };
  }

  restoreState(_snapshot: unknown): void {
    // 对等性测试不依赖状态恢复，仅满足 Feature 状态契约。
  }

  getPackageInfo() {
    return null;
  }
}

export interface BasicAgentObservation {
  notifications: Notification[];
  statuses: ExecutionStatusSnapshot[];
  sessionEvents: SessionEvent[];
  usage?: UsageStatsSnapshot;
  lastOutcome?: CallOutcome | null;
  executionStatus?: ExecutionStatusSnapshot;
}

export interface BasicAgentSession {
  readonly agent: Agent;
  readonly recorded: BasicAgentObservation;
  call(input: string, options?: { source?: string; sourceRef?: string; kind?: string }): Promise<CallOutcome>;
  finish(): Promise<void>;
}

class BasicAgentParityDriver extends Agent {
  attachRecordingDebugHub(hub: {
    pushNotification(agentId: string, notification: Notification): void;
    publishExecutionStatus(agentId: string): void;
  }): void {
    this.debugHub = hub as unknown as DebugHub;
  }
}

/**
 * 创建 BasicAgent 驱动采集会话。
 *
 * 注意：`emitNotification` 走 `DebugHub.getInstance().pushNotification`（非实例
 * `agent.debugHub`），因此通知 spy 装在 `DebugHub.prototype.pushNotification`；
 * `ExecutionStatus` 的持久化/完成回调走实例 `agent.debugHub`，由采集替身接收。
 */
export async function createBasicAgentSession(input: {
  readonly feature: AgentFeature;
  readonly llm: LLMClient;
  readonly maxTurns?: number;
}): Promise<BasicAgentSession> {
  const recorded: BasicAgentObservation = { notifications: [], statuses: [], sessionEvents: [] };
  const agent = new BasicAgentParityDriver({
    llm: input.llm,
    maxTurns: input.maxTurns ?? 8,
    name: 'wo20-basic-agent',
  });
  agent.use(input.feature);

  const pushSpy = vi
    .spyOn(DebugHub.prototype, 'pushNotification')
    .mockImplementation((_agentId: string, notification: Notification) => {
      recorded.notifications.push(notification);
    });

  agent.attachRecordingDebugHub({
    pushNotification: (_agentId, notification) => {
      recorded.notifications.push(notification);
    },
    publishExecutionStatus: () => {
      recorded.statuses.push(agent.readExecutionStatus());
    },
  });

  const unsubscribe = subscribeSessionEvents((event) => recorded.sessionEvents.push(event));
  let finished = false;

  return {
    agent,
    recorded,
    async call(inputText, options) {
      return await agent.onCallDetailed(
        inputText,
        undefined,
        undefined,
        undefined,
        options as never,
      );
    },
    async finish() {
      if (finished) return;
      finished = true;
      recorded.usage = agent.getUsage().toSnapshot();
      recorded.lastOutcome = agent.getLastCallOutcome();
      recorded.executionStatus = agent.readExecutionStatus();
      unsubscribe();
      pushSpy.mockRestore();
      await agent.dispose();
    },
  };
}

export interface HostRecorded {
  notifications: Array<{ notification: Notification; scope: ThreadHostObservationScope }>;
  sessionEvents: Array<{ event: SessionEvent; scope: ThreadHostObservationScope }>;
  statuses: Array<{ snapshot: ExecutionStatusSnapshot; scope: ThreadHostObservationScope }>;
}

export interface HostSession {
  readonly host: ThreadHost;
  readonly recorded: HostRecorded;
  readonly observation: {
    notifications: Notification[];
    sessionEvents: SessionEvent[];
    statuses: ExecutionStatusSnapshot[];
  };
  run(input: string, options?: ThreadHostRunOptions): Promise<ThreadHostCallOutcome>;
  readSummary(): {
    usage: UsageStatsSnapshot;
    lastOutcome: ThreadHostCallOutcome | null;
    executionStatus: ExecutionStatusSnapshot;
  };
  dispose(): Promise<void>;
}

export function createRecordingObserver(recorded: HostRecorded): ThreadHostObserver {
  return {
    onNotification(notification, scope) {
      recorded.notifications.push({ notification, scope });
    },
    onSessionEvent(event, scope) {
      recorded.sessionEvents.push({ event, scope });
    },
    onExecutionStatus(snapshot, scope) {
      recorded.statuses.push({ snapshot, scope });
    },
  };
}

export async function createHostSession(input: {
  readonly store: ThreadEventStore;
  readonly threadId: string;
  readonly feature: AgentFeature;
  readonly llm: LLMClient;
  readonly sessionId?: string;
  readonly generation?: number;
  readonly agentId?: string;
  readonly maxSteps?: number;
  readonly observer?: ThreadHostObserver;
  readonly injectPendingInputs?: boolean;
  readonly shouldInjectPendingInput?: (input: {
    readonly inputId: string;
    readonly text: string;
    readonly turnKind: string;
    readonly metadata?: Record<string, unknown>;
  }) => boolean;
}): Promise<HostSession> {
  const recorded: HostRecorded = { notifications: [], sessionEvents: [], statuses: [] };
  const observer = input.observer ?? createRecordingObserver(recorded);
  const host = await assembleThreadHost({
    store: input.store,
    threadId: input.threadId,
    sessionId: input.sessionId ?? 's0',
    generation: input.generation ?? 1,
    features: [input.feature],
    llm: input.llm,
    ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
    ...(input.maxSteps !== undefined ? { maxSteps: input.maxSteps } : {}),
    ...(input.injectPendingInputs !== undefined
      ? { injectPendingInputs: input.injectPendingInputs }
      : {}),
    ...(input.shouldInjectPendingInput !== undefined
      ? { shouldInjectPendingInput: input.shouldInjectPendingInput }
      : {}),
    ...(observer ? { observer } : {}),
    config: { name: 'wo20-host' },
  });
  const observation = {
    get notifications(): Notification[] {
      return recorded.notifications.map((entry) => entry.notification);
    },
    get sessionEvents(): SessionEvent[] {
      return recorded.sessionEvents.map((entry) => entry.event);
    },
    get statuses(): ExecutionStatusSnapshot[] {
      return recorded.statuses.map((entry) => entry.snapshot);
    },
  };
  return {
    host,
    recorded,
    observation,
    async run(inputText, options) {
      return await host.runCall(inputText, options);
    },
    readSummary() {
      return {
        usage: host.getUsage().toSnapshot(),
        lastOutcome: host.getLastCallOutcome(),
        executionStatus: host.readExecutionStatus(),
      };
    },
    async dispose() {
      await host.dispose();
    },
  };
}

export interface HostEnv {
  readonly root: string;
  readonly store: ThreadEventStore;
  createThread(threadId: string, sessionId?: string, generation?: number): Promise<void>;
  cleanup(): Promise<void>;
}

export async function createHostEnv(): Promise<HostEnv> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-wo20-'));
  const store = openJsonlThreadStore({ rootDir: root });
  return {
    root,
    store,
    async createThread(threadId, sessionId = 's0', generation = 1) {
      const result = await store.commit(
        threadCreated({
          threadId,
          expectedPosition: 1,
          idempotencyKey: `create-${threadId}`,
          eventId: `create-event-${threadId}`,
          cause: 'wo20-create',
          initialSessionId: sessionId,
          generation,
        }),
      );
      if (result.status !== 'committed') {
        throw new Error(`thread create failed: ${result.status}`);
      }
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

// ========== 归一化 ==========

export function pickUsage(usage: UsageInfo): Record<string, number | undefined> {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    ...(usage.cacheCreationTokens !== undefined ? { cacheCreationTokens: usage.cacheCreationTokens } : {}),
    ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
    ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
    ...(usage.audioTokens !== undefined ? { audioTokens: usage.audioTokens } : {}),
  };
}

export function normalizeUsageSnapshot(snapshot: UsageStatsSnapshot): unknown {
  return {
    totalUsage: pickUsage(snapshot.totalUsage),
    totalRequests: snapshot.totalRequests,
    totalCacheHitRequests: snapshot.totalCacheHitRequests,
    calls: snapshot.calls.map((call) => ({
      callIndex: call.callIndex,
      stepCount: call.stepCount,
      totalUsage: pickUsage(call.totalUsage),
      cacheHitRequests: call.cacheHitRequests,
      ...(call.modelSegments
        ? {
            modelSegments: call.modelSegments.map((segment) => ({
              modelName: segment.modelName,
              presetName: segment.presetName,
              usage: pickUsage(segment.usage),
              requests: segment.requests,
              cacheHitRequests: segment.cacheHitRequests,
            })),
          }
        : {}),
      ...(call.timing ? { timing: call.timing } : {}),
    })),
    ...(snapshot.lastRequestUsage ? { lastRequestUsage: pickUsage(snapshot.lastRequestUsage) } : {}),
    ...(snapshot.timing ? { timing: snapshot.timing } : {}),
    ...(snapshot.lastRequestTiming ? { lastRequestTiming: snapshot.lastRequestTiming } : {}),
  };
}

export interface NormalizeOutcomeOptions {
  /** 是否把 outcome.model 纳入归一化结果（默认 true）。已知差异场景可关闭后单独断言。 */
  readonly includeOutcomeModel?: boolean;
  /** 归一化后的最后一步改写（用于把已单独断言的已知差异字段归一为同一占位）。 */
  readonly transformOutcome?: (normalized: Record<string, unknown>) => Record<string, unknown>;
  /** 执行状态快照归一化后的改写（用于已单独断言的已知差异字段）。 */
  readonly transformStatusSnapshot?: (normalized: Record<string, unknown>) => Record<string, unknown>;
}

export function normalizeCallOutcomeLike(
  outcome: {
    status?: unknown;
    reason?: unknown;
    response?: unknown;
    steps?: unknown;
    error?: { category?: unknown; code?: unknown; message?: unknown; statusCode?: unknown; retryable?: unknown } | undefined;
    model?: unknown;
    pendingWakeups?: unknown;
    source?: unknown;
    sourceRef?: unknown;
    consumedSourceRefs?: unknown;
    interruptedBy?: unknown;
  } | null | undefined,
  options: NormalizeOutcomeOptions = {},
): unknown {
  if (!outcome) return null;
  const includeModel = options.includeOutcomeModel !== false;
  const normalized: Record<string, unknown> = {
    status: outcome.status,
    reason: outcome.reason,
    response: outcome.response,
    steps: outcome.steps,
    ...(outcome.error
      ? {
          error: {
            category: outcome.error.category ?? outcome.error.code,
            message: outcome.error.message,
            ...(typeof outcome.error.statusCode === 'number' ? { statusCode: outcome.error.statusCode } : {}),
            ...(typeof outcome.error.retryable === 'boolean' ? { retryable: outcome.error.retryable } : {}),
          },
        }
      : {}),
    ...(includeModel && outcome.model !== undefined ? { model: outcome.model } : {}),
    ...(outcome.pendingWakeups !== undefined ? { pendingWakeups: outcome.pendingWakeups } : {}),
    ...(outcome.source !== undefined ? { source: outcome.source } : {}),
    ...(outcome.sourceRef !== undefined ? { sourceRef: outcome.sourceRef } : {}),
    ...(outcome.consumedSourceRefs !== undefined ? { consumedSourceRefs: outcome.consumedSourceRefs } : {}),
    ...(outcome.interruptedBy !== undefined ? { interruptedBy: outcome.interruptedBy } : {}),
  };
  return options.transformOutcome ? options.transformOutcome(normalized) : normalized;
}

export function normalizeBasicAgentOutcome(
  outcome: CallOutcome | null,
  options: NormalizeOutcomeOptions = {},
): unknown {
  return normalizeCallOutcomeLike(outcome, options);
}

export function normalizeHostOutcome(
  outcome: ThreadHostCallOutcome | null,
  options: NormalizeOutcomeOptions = {},
): unknown {
  return normalizeCallOutcomeLike(outcome, options);
}

export interface SessionEventNormalizeOptions {
  /** failed tool_call item 的 error 文本是否归一为占位（调用方须已单独断言两侧原始值）。 */
  readonly canonicalizeFailedToolError?: boolean;
}

function normalizeItemPayload(
  item: Record<string, unknown>,
  options: SessionEventNormalizeOptions,
): Record<string, unknown> {
  if (item.type === 'agent_message' || item.type === 'reasoning') {
    return { type: item.type, turn: item.turn, text: item.text };
  }
  if (item.type === 'tool_call') {
    const failedError = options.canonicalizeFailedToolError
      ? '<failed-tool-error>'
      : item.error;
    return {
      type: item.type,
      turn: item.turn,
      tool: item.tool,
      arguments: item.arguments,
      status: item.status,
      ...(item.status === 'completed' ? { result: item.result } : {}),
      ...(item.status === 'failed' ? { error: failedError } : {}),
      ...(item.interrupted !== undefined ? { interrupted: item.interrupted } : {}),
    };
  }
  return item;
}

export function normalizeSessionEvent(
  event: SessionEvent,
  options: SessionEventNormalizeOptions = {},
): unknown {
  switch (event.type) {
    case 'turn.started':
      return {
        type: event.type,
        turn: event.turn,
        ...(event.source ? { source: event.source } : {}),
        ...(event.sourceRef ? { sourceRef: event.sourceRef } : {}),
      };
    case 'item.started':
    case 'item.completed':
      return {
        type: event.type,
        item: normalizeItemPayload(event.item as unknown as Record<string, unknown>, options),
      };
    case 'turn.completed':
      return {
        type: event.type,
        turn: event.turn,
        ...(event.usage ? { usage: { ...event.usage } } : {}),
        ...(event.suspended ? { suspended: true } : {}),
        ...(event.pendingWakeups ? { pendingWakeups: event.pendingWakeups } : {}),
        ...(event.source ? { source: event.source } : {}),
        ...(event.sourceRef ? { sourceRef: event.sourceRef } : {}),
        ...(event.consumedSourceRefs ? { consumedSourceRefs: event.consumedSourceRefs } : {}),
      };
    case 'turn.cancelled':
      return {
        type: event.type,
        turn: event.turn,
        ...(event.error
          ? {
              error: {
                message: event.error.message,
                ...(event.error.reason ? { reason: event.error.reason } : {}),
              },
            }
          : {}),
        ...(event.source ? { source: event.source } : {}),
        ...(event.sourceRef ? { sourceRef: event.sourceRef } : {}),
        ...(event.consumedSourceRefs ? { consumedSourceRefs: event.consumedSourceRefs } : {}),
      };
    case 'turn.failed':
      return {
        type: event.type,
        turn: event.turn,
        error: {
          message: event.error.message,
          ...(event.error.reason ? { reason: event.error.reason } : {}),
          ...(event.error.category ? { category: event.error.category } : {}),
          ...(event.error.statusCode !== undefined ? { statusCode: event.error.statusCode } : {}),
          ...(event.error.retryable !== undefined ? { retryable: event.error.retryable } : {}),
        },
        ...(event.source ? { source: event.source } : {}),
        ...(event.sourceRef ? { sourceRef: event.sourceRef } : {}),
        ...(event.consumedSourceRefs ? { consumedSourceRefs: event.consumedSourceRefs } : {}),
      };
    default:
      return event;
  }
}

export function normalizeNotification(
  notification: Notification,
  options: NormalizeOutcomeOptions = {},
): unknown {
  const data = notification.data as Record<string, unknown> | undefined;
  switch (notification.type) {
    case 'call.start':
      return { type: notification.type, category: notification.category };
    case 'llm.requesting':
    case 'llm.request-settled':
      return { type: notification.type, category: notification.category };
    case 'llm.char_count':
      return {
        type: notification.type,
        category: notification.category,
        data: {
          charCount: data?.charCount,
          phase: data?.phase,
          ...(typeof data?.thinkingChars === 'number' ? { thinkingChars: data.thinkingChars } : {}),
          ...(typeof data?.contentChars === 'number' ? { contentChars: data.contentChars } : {}),
          ...(typeof data?.toolCallCount === 'number' ? { toolCallCount: data.toolCallCount } : {}),
          ...(Array.isArray(data?.streamToolNames) ? { streamToolNames: data.streamToolNames } : {}),
        },
      };
    case 'llm.complete':
      return {
        type: notification.type,
        category: notification.category,
        data: { totalChars: data?.totalChars },
      };
    case 'llm.retry':
      return {
        type: notification.type,
        category: notification.category,
        data: {
          phase: data?.phase,
          attempt: data?.attempt,
          maxRetries: data?.maxRetries,
          ...(typeof data?.delayMs === 'number' ? { delayMs: data.delayMs } : {}),
          ...(typeof data?.errorType === 'string' ? { errorType: data.errorType } : {}),
          ...(typeof data?.statusCode === 'number' ? { statusCode: data.statusCode } : {}),
        },
      };
    case 'tool.start':
      return {
        type: notification.type,
        category: notification.category,
        data: {
          toolName: data?.toolName,
          ...(typeof data?.callId === 'string' ? { callId: data.callId } : {}),
        },
      };
    case 'tool.complete':
      return {
        type: notification.type,
        category: notification.category,
        data: {
          toolName: data?.toolName,
          success: data?.success,
          ...(typeof data?.callId === 'string' ? { callId: data.callId } : {}),
        },
      };
    case 'call.finish':
      return {
        type: notification.type,
        category: notification.category,
        outcome: normalizeCallOutcomeLike(data, options),
      };
    case 'execution.finish':
      return {
        type: notification.type,
        category: notification.category,
        outcome: normalizeCallOutcomeLike(
          data && typeof data === 'object' ? (data.outcome as Record<string, unknown>) : undefined,
          options,
        ),
      };
    default:
      return { type: notification.type, category: notification.category, data };
  }
}

export function normalizeExecutionStatus(
  snapshot: ExecutionStatusSnapshot,
  options: NormalizeOutcomeOptions = {},
): unknown {
  const normalized: Record<string, unknown> = {
    stage: snapshot.stage,
    callActive: snapshot.callActive,
    segmentActive: snapshot.segmentActive ?? null,
    charCount: snapshot.charCount,
    thinkingChars: snapshot.thinkingChars,
    contentChars: snapshot.contentChars,
    toolCallCount: snapshot.toolCallCount,
    activeToolCount: snapshot.activeToolCount,
    activeToolNames: [...snapshot.activeToolNames],
    activeToolCallIdCount: snapshot.activeToolCallIds?.length ?? 0,
    streamToolNames: snapshot.streamToolNames ?? null,
    retryAttempt: snapshot.retryAttempt ?? null,
    maxRetries: snapshot.maxRetries ?? null,
    nextRetryDelayMs: snapshot.nextRetryDelayMs ?? null,
    lastErrorType: snapshot.lastErrorType ?? null,
    lastErrorMessage: snapshot.lastErrorMessage ?? null,
    lastOutcome: snapshot.lastOutcome ? normalizeCallOutcomeLike(snapshot.lastOutcome, options) : null,
  };
  return options.transformStatusSnapshot ? options.transformStatusSnapshot(normalized) : normalized;
}

/**
 * 通知对照前剥离 ThreadHost 驱动 observe 流独有、BasicAgent 驱动 DebugHub 通道
 * 不接收的通知：请求生命周期（llm.requesting / llm.request-settled）、
 * 账本状态捕获信号（feature.state.captured）、overview 快照推送
 * （overview.updated：legacy pushOverviewSnapshot 走 DebugHub.updateAgentOverview，
 * 不经 emitNotification，BasicAgent 驱动侧的 observer 序列里天然没有），以及
 * 账本输入集合变化（inputs.changed：legacy 的待处理输入队列在 ViewerWorker，
 * 由独立的 queued-inputs 事件驱动前端刷新，不经 observer 通知）。
 */
export function stripRequestLifecycleNotifications(sequence: readonly unknown[]): unknown[] {
  return sequence.filter((entry) => {
    const type = (entry as { type?: string }).type;
    return type !== 'llm.requesting'
      && type !== 'llm.request-settled'
      && type !== 'feature.state.captured'
      && type !== 'overview.updated'
      && type !== 'inputs.changed';
  });
}

/**
 * 剥离 ThreadHost 托管执行轮在 segment 收尾时发布的额外 `processing` 快照
 * （`segmentActive:false`，紧邻终态快照之前）。独立 BasicAgent 驱动（`Agent.onCall`）
 * 未托管时 segment.finish 直接进终态，不发布这条收尾快照。
 */
export function stripManagedSegmentCloseSnapshots(sequence: readonly unknown[]): {
  kept: unknown[];
  closeSnapshots: Array<Record<string, unknown>>;
} {
  const kept: unknown[] = [];
  const closeSnapshots: Array<Record<string, unknown>> = [];
  for (let index = 0; index < sequence.length; index += 1) {
    const current = sequence[index] as Record<string, unknown>;
    const next = sequence[index + 1] as Record<string, unknown> | undefined;
    const isManagedClose =
      index > 0
      && current.stage === 'processing'
      && current.callActive === true
      && current.segmentActive === false
      && current.lastOutcome === null
      && next !== undefined
      && next.callActive === false;
    if (isManagedClose) {
      closeSnapshots.push(current);
    } else {
      kept.push(current);
    }
  }
  return { kept, closeSnapshots };
}

// ========== 步边界注入 / 收敛差分扩展 ==========

export interface BasicAgentQueuedInputItem {
  readonly text: string;
  readonly kind?: 'user' | 'reminder' | 'resume';
  readonly source?: string;
  readonly sourceRef?: string;
  readonly metadata?: Record<string, unknown>;
}

export interface BasicAgentQueueDriver {
  enqueue(item: BasicAgentQueuedInputItem): void;
  readonly pending: number;
  readonly requests: string[];
  restore(): void;
}

/**
 * 模拟 BasicAgent 驱动侧的 ViewerWorker 队列 HTTP 面：BasicAgent 驱动经由
 * `fetch(.../dequeue-input)` 逐项拉取排队输入。空队列返回 `{ input: null }`。
 */
export function installBasicAgentQueuedInputFetch(): BasicAgentQueueDriver {
  const mailbox: BasicAgentQueuedInputItem[] = [];
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (url: unknown) => {
    const target = String(url);
    requests.push(target);
    if (target.includes('/command-input/ack')) {
      return { ok: true, status: 200, json: async () => ({ acknowledged: true }) };
    }
    if (target.includes('/dequeue-input') || target.includes('/command-input/claim')) {
      const next = mailbox.shift();
      return {
        ok: true,
        status: next ? 200 : 204,
        json: async () => ({
          input: next
            ? {
                text: next.text,
                ...(next.kind !== undefined ? { kind: next.kind } : {}),
                ...(next.source !== undefined ? { source: next.source } : {}),
                ...(next.sourceRef !== undefined ? { sourceRef: next.sourceRef } : {}),
                ...(next.metadata !== undefined ? { metadata: next.metadata } : {}),
              }
            : null,
          remaining: mailbox.length,
        }),
      };
    }
    throw new Error(`unexpected fetch: ${target}`);
  });
  return {
    enqueue(item) {
      mailbox.push(item);
    },
    get pending() {
      return mailbox.length;
    },
    requests,
    restore() {
      vi.unstubAllGlobals();
    },
  };
}

/**
 * 循环收敛差分场景 Feature：提供可配置工具、PreCallStart / StepStart /
 * StepFinish 探针与可回滚状态（用于矩阵 #23 rollback 差异）。
 */
export class LoopParityFeature implements AgentFeature {
  readonly name: string;
  readonly description = 'WO-20 loop convergence parity feature';

  static hooks: HookDeclarations = {
    admitCall: { lifecycle: CoreLifecycle.PreCallStart, kind: 'guard' },
    observeStepStart: { lifecycle: CoreLifecycle.StepStart, kind: 'observe' },
    guardStepFinish: { lifecycle: CoreLifecycle.StepFinish, kind: 'guard' },
  };

  preCallInputs: string[] = [];
  stepFinishContexts: Array<{
    step: number;
    callIndex: number;
    toolCallsCount: number;
    hasActiveSubAgents?: boolean;
    hasPendingMessages?: boolean;
    hasPendingWakeups?: boolean;
    waitCalled?: boolean;
  }> = [];
  stepStartCount = 0;
  toolExecutions = 0;
  stateCounter = 0;
  rollbackCounts = { before: 0, after: 0 };

  constructor(
    private readonly options: {
      readonly name?: string;
      readonly tools?: Tool[];
      readonly admit?: (ctx: PreCallStartContext) => DecisionResult;
      readonly onStepStart?: (ctx: { readonly step: number; readonly callIndex: number }) => void;
      readonly stepFinish?: (ctx: StepFinishDecisionContext) => DecisionResult;
    } = {},
  ) {
    this.name = options.name ?? 'wo20-loop';
  }

  getTools(): Tool[] {
    return this.options.tools ?? [];
  }

  admitCall(ctx: PreCallStartContext): DecisionResult {
    this.preCallInputs.push(ctx.input);
    return this.options.admit?.(ctx) ?? Decision.Continue;
  }

  observeStepStart(ctx: { readonly step: number; readonly callIndex: number }): void {
    this.stepStartCount += 1;
    this.options.onStepStart?.(ctx);
  }

  guardStepFinish(ctx: StepFinishDecisionContext): DecisionResult {
    this.stepFinishContexts.push({
      step: ctx.step,
      callIndex: ctx.callIndex,
      toolCallsCount: ctx.toolCallsCount,
      hasActiveSubAgents: ctx.hasActiveSubAgents,
      hasPendingMessages: ctx.hasPendingMessages,
      hasPendingWakeups: ctx.hasPendingWakeups,
      waitCalled: ctx.waitCalled,
    });
    return this.options.stepFinish?.(ctx) ?? Decision.Continue;
  }

  captureState(): unknown {
    return { stateCounter: this.stateCounter, toolExecutions: this.toolExecutions };
  }

  restoreState(snapshot: unknown): void {
    if (snapshot && typeof snapshot === 'object') {
      const record = snapshot as { stateCounter?: unknown; toolExecutions?: unknown };
      if (typeof record.stateCounter === 'number') this.stateCounter = record.stateCounter;
      if (typeof record.toolExecutions === 'number') this.toolExecutions = record.toolExecutions;
    }
  }

  beforeRollback(): void {
    this.rollbackCounts.before += 1;
  }

  afterRollback(): void {
    this.rollbackCounts.after += 1;
  }

  getPackageInfo() {
    return null;
  }
}

export type ParitySide = 'basic-agent' | 'thread-host';

export interface ParityInjectionItem {
  readonly text: string;
  readonly kind?: 'user' | 'reminder' | 'resume';
  readonly source?: string;
  readonly sourceRef?: string;
  readonly inputId?: string;
  readonly metadata?: Record<string, unknown>;
}

export interface ParitySideContext {
  readonly side: ParitySide;
  inject(item: ParityInjectionItem): Promise<void>;
  cancel(): void;
  host?: HostSession;
  basicAgentSession?: BasicAgentSession;
  queue: BasicAgentQueueDriver;
}

export interface ParityScenarioSpec<TFeature extends AgentFeature = AgentFeature> {
  readonly name: string;
  readonly prompt: string;
  readonly maxSteps?: number;
  readonly basicAgentCallOptions?: {
    readonly source?: string;
    readonly sourceRef?: string;
    readonly kind?: string;
  };
  readonly hostRunOptions?: ThreadHostRunOptions;
  readonly hostAssemble?: {
    readonly injectPendingInputs?: boolean;
    readonly shouldInjectPendingInput?: (input: {
      readonly inputId: string;
      readonly text: string;
      readonly turnKind: string;
      readonly metadata?: Record<string, unknown>;
    }) => boolean;
  };
  readonly usesAbortSignal?: boolean;
  readonly makeFeature: (side: ParitySide, ctx: ParitySideContext) => TFeature;
  readonly makeLlm: (side: ParitySide, ctx: ParitySideContext) => LLMClient;
  readonly setupBasicAgent?: (session: BasicAgentSession, ctx: ParitySideContext) => void | Promise<void>;
  readonly setupHost?: (session: HostSession, ctx: ParitySideContext) => void | Promise<void>;
  readonly inspectBasicAgent?: (
    session: BasicAgentSession,
    ctx: ParitySideContext,
    outcome: CallOutcome | undefined,
  ) => void;
  readonly inspectHost?: (
    session: HostSession,
    ctx: ParitySideContext,
    outcome: ThreadHostCallOutcome | undefined,
  ) => void;
}

export interface ParityScenarioSideResult<TOutcome, TFeature extends AgentFeature = AgentFeature> {
  readonly outcome?: TOutcome;
  readonly error?: unknown;
  readonly feature: TFeature;
  readonly llm: LLMClient;
  readonly sessionEvents: SessionEvent[];
  readonly notifications: Notification[];
  readonly pendingInputIds?: string[];
  readonly queue: BasicAgentQueueDriver;
}

export interface ParityScenarioResult<TFeature extends AgentFeature = AgentFeature> {
  readonly basicAgent: ParityScenarioSideResult<CallOutcome, TFeature>;
  readonly host: ParityScenarioSideResult<ThreadHostCallOutcome, TFeature>;
}

/**
 * 同一场景脚本分别驱动 BasicAgent 驱动（`BasicAgentParityDriver`，队列经 fetch 替身）与
 * ThreadHost 驱动（`assembleThreadHost`，队列经 `acceptInput`），返回两侧原始观测。
 */
export async function runParityScenario<TFeature extends AgentFeature>(
  spec: ParityScenarioSpec<TFeature>,
): Promise<ParityScenarioResult<TFeature>> {
  const queue = installBasicAgentQueuedInputFetch();
  let basicAgentSession: BasicAgentSession | undefined;
  const basicAgentCtx: ParitySideContext = {
    side: 'basic-agent',
    queue,
    async inject(item) {
      queue.enqueue({
        text: item.text,
        ...(item.kind !== undefined ? { kind: item.kind } : {}),
        ...(item.source !== undefined ? { source: item.source } : {}),
        ...(item.sourceRef !== undefined ? { sourceRef: item.sourceRef } : {}),
        ...(item.metadata !== undefined ? { metadata: item.metadata } : {}),
      });
    },
    cancel() {
      basicAgentSession?.agent.interrupt();
    },
  };
  const basicAgentFeature = spec.makeFeature('basic-agent', basicAgentCtx);
  const basicAgentLlm = spec.makeLlm('basic-agent', basicAgentCtx);
  basicAgentSession = await createBasicAgentSession({
    feature: basicAgentFeature,
    llm: basicAgentLlm,
    maxTurns: spec.maxSteps,
  });
  basicAgentCtx.basicAgentSession = basicAgentSession;
  let basicAgentOutcome: CallOutcome | undefined;
  let basicAgentError: unknown;
  try {
    await spec.setupBasicAgent?.(basicAgentSession, basicAgentCtx);
    basicAgentOutcome = await basicAgentSession.call(spec.prompt, spec.basicAgentCallOptions);
    spec.inspectBasicAgent?.(basicAgentSession, basicAgentCtx, basicAgentOutcome);
  } catch (error) {
    basicAgentError = error;
  } finally {
    try {
      await basicAgentSession.finish();
    } finally {
      queue.restore();
    }
  }
  const basicAgentEvents = [...basicAgentSession.recorded.sessionEvents];
  const basicAgentNotifications = [...basicAgentSession.recorded.notifications];

  const env = await createHostEnv();
  let hostSession: HostSession | undefined;
  const controller = spec.usesAbortSignal ? new AbortController() : undefined;
  let hostSeq = 0;
  const hostCtx: ParitySideContext = {
    side: 'thread-host',
    queue,
    async inject(item) {
      if (!hostSession) throw new Error('host session is not ready');
      const metadata: Record<string, unknown> = { ...(item.metadata ?? {}) };
      if (item.sourceRef !== undefined) metadata.sourceRef = item.sourceRef;
      if (item.source !== undefined) metadata.source = item.source;
      const inputId = item.inputId ?? `inj-${hostSeq++}`;
      const accepted = await hostSession.host.acceptInput(item.text, {
        inputId,
        ...(item.kind !== undefined ? { turnKind: item.kind } : {}),
        ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
      });
      if (accepted.status !== 'accepted') {
        throw new Error(`acceptInput rejected: ${accepted.status}`);
      }
    },
    cancel() {
      controller?.abort();
    },
  };
  const hostFeature = spec.makeFeature('thread-host', hostCtx);
  const hostLlm = spec.makeLlm('thread-host', hostCtx);
  let hostOutcome: ThreadHostCallOutcome | undefined;
  let hostError: unknown;
  let pendingInputIds: string[] = [];
  let hostEvents: SessionEvent[] = [];
  let hostNotifications: Notification[] = [];
  try {
    await env.createThread(spec.name);
    hostSession = await createHostSession({
      store: env.store,
      threadId: spec.name,
      feature: hostFeature,
      llm: hostLlm,
      maxSteps: spec.maxSteps,
      ...(spec.hostAssemble?.injectPendingInputs !== undefined
        ? { injectPendingInputs: spec.hostAssemble.injectPendingInputs }
        : {}),
      ...(spec.hostAssemble?.shouldInjectPendingInput !== undefined
        ? { shouldInjectPendingInput: spec.hostAssemble.shouldInjectPendingInput }
        : {}),
    });
    hostCtx.host = hostSession;
    try {
      await spec.setupHost?.(hostSession, hostCtx);
      const runOptions: ThreadHostRunOptions = {
        ...(spec.hostRunOptions ?? {}),
        ...(controller ? { signal: controller.signal } : {}),
      };
      hostOutcome = await hostSession.run(spec.prompt, runOptions);
      spec.inspectHost?.(hostSession, hostCtx, hostOutcome);
    } catch (error) {
      hostError = error;
    }
    const projection = await env.store.readProjection(spec.name);
    pendingInputIds = [...projection.pendingInputIds];
    hostEvents = [...hostSession.observation.sessionEvents];
    hostNotifications = [...hostSession.observation.notifications];
  } finally {
    try {
      if (hostSession) await hostSession.dispose();
    } finally {
      await env.cleanup();
    }
  }

  return {
    basicAgent: {
      outcome: basicAgentOutcome,
      ...(basicAgentError !== undefined ? { error: basicAgentError } : {}),
      feature: basicAgentFeature,
      llm: basicAgentLlm,
      sessionEvents: basicAgentEvents,
      notifications: basicAgentNotifications,
      queue,
    },
    host: {
      outcome: hostOutcome,
      ...(hostError !== undefined ? { error: hostError } : {}),
      feature: hostFeature,
      llm: hostLlm,
      sessionEvents: hostEvents,
      notifications: hostNotifications,
      pendingInputIds,
      queue,
    },
  };
}

/**
 * 归一化消息外形（忽略 turn / 时间戳等环境字段；tool 消息只保留 callId）。
 *
 * user 消息的 source/sourceRef 是 ThreadHost 输入块的命令身份戳契约（前端乐观
 * 回显按命令 ID 收敛的依据）；BasicAgent 直连 Context 不持久化该身份戳，循环
 * 协议对齐只看正文。system 的 source（reminder 来源）仍是两侧对齐的语义字段。
 */
export function messageOutline(messages: readonly Message[]): string[] {
  return messages.map((message) => {
    if (message.role === 'tool') {
      return `tool:${String(message.toolCallId ?? '')}`;
    }
    const content =
      typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
    const source =
      message.role === 'user' ? undefined : (message as { readonly source?: unknown }).source;
    const toolCalls =
      Array.isArray(message.toolCalls) && message.toolCalls.length > 0
        ? ` toolCalls=[${message.toolCalls.map((call) => call.name).join(',')}]`
        : '';
    return `${message.role}${typeof source === 'string' && source.length > 0 ? `@${source}` : ''}:${content}${toolCalls}`;
  });
}

/** 取 ScriptedLLM 记录的全部请求的归一化外形序列（步序列视图）。 */
export function requestOutlines(llm: LLMClient): string[][] {
  const requests = (llm as { readonly requests?: Message[][] }).requests ?? [];
  return requests.map((messages) => messageOutline(messages));
}

/** 首次出现指定正文的模型请求下标；未出现返回 -1。 */
export function firstRequestIndexContaining(llm: LLMClient, text: string): number {
  const requests = (llm as { readonly requests?: Message[][] }).requests ?? [];
  return requests.findIndex((messages) => messages.some((message) => message.content === text));
}

/** 提取两侧可对齐 outcome 字段（model 与 error 词表差异单独断言）。 */
export function comparableOutcomeFields(
  outcome:
    | {
        readonly status?: unknown;
        readonly reason?: unknown;
        readonly response?: unknown;
        readonly steps?: unknown;
        readonly consumedSourceRefs?: readonly string[];
        readonly pendingWakeups?: readonly unknown[];
        readonly interruptedBy?: unknown;
      }
    | null
    | undefined,
): Record<string, unknown> | null {
  if (!outcome) return null;
  return {
    status: outcome.status,
    reason: outcome.reason,
    response: outcome.response,
    steps: outcome.steps,
    ...(outcome.consumedSourceRefs !== undefined
      ? { consumedSourceRefs: [...outcome.consumedSourceRefs] }
      : {}),
    ...(outcome.pendingWakeups !== undefined ? { pendingWakeups: outcome.pendingWakeups } : {}),
    ...(outcome.interruptedBy !== undefined ? { interruptedBy: outcome.interruptedBy } : {}),
  };
}
