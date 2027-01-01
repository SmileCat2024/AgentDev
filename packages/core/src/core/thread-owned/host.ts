/**
 * Thread-Owned Persistence 0.3.0 公共宿主装配（WO-07）。
 *
 * `ThreadHost` 是 Claw 等宿主可以直接调用的公共装配入口：
 * - 通过真实 `AgentFeature` 生命周期装配官方运行包（依赖拓扑、Hook 静态声明、
 *   manifest 与工具重名预检、getTools/getAsyncTools/onInitiate、onDestroy）；
 * - 把装配内容写成 Core 的 `CompositionRevision` 四维身份；
 * - 由 Thread 事实账本驱动输入接纳/消费、模型决策回指、工具三态、影响行为的
 *   Hook 关联与 Feature 状态版本捕获/恢复；
 * - 全程不依赖 0.2.x `AgentSession`、`FileSessionStore`、`WorkThread` 持久化路径
 *   或 0.2.x 会话快照格式。
 *
 * 外部网络平台（模型 API、平台网关、远端 MCP）由调用方传入确定性替身；本模块
 * 只消费 `LLMClient`、真实 Feature 与 Core 公共契约。
 */

import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import {
  getPackageInfoFromSource,
  hasRestorableState,
  type AgentFeature,
  type ContextInjector,
  type FeatureContext,
  type FeatureInitContext,
  type FeatureModelControl,
  type PackageInfo,
  type RestoreOrigin,
} from '../feature.js';
import { Context, withMessageSource, type ToolExecResult } from '../context.js';
import {
  CapabilityRegistry,
  type CapabilityContext,
  type CapabilityEntryPoint,
  type CapabilityInvokeResult,
  type CapabilitySnapshot,
} from '../capability.js';
import type { WakeupDeliver } from '../background-access.js';
import { getToolRenderConfig } from '../render.js';
import {
  createContextWriteWindow,
  createGuardedContextView,
  createReadOnlyContextView,
  type ContextWriteGuardState,
} from './context-access.js';
import { ToolRegistry } from '../tool.js';
import { DataSourceRegistry } from '../../template/data-source.js';
import type { SkillMetadata } from '../../skills/types.js';
import { injectFeatureSkills } from '../feature-skill-collection.js';
import { TemplateComposer } from '../../template/composer.js';
import { TemplateLoader } from '../../template/loader.js';
import { PlaceholderResolver } from '../../template/resolver.js';
import type { PlaceholderContext, TemplateSource } from '../../template/types.js';
import {
  HooksRegistry,
  orderHooks,
  type RegisteredHook,
} from '../hooks-registry.js';
import {
  CoreLifecycle,
  Decision,
  normalizeDecision,
} from '../lifecycle.js';
import type {
  CallFinishContext,
  CallOutcome,
  DecisionResult,
  ExecutionError,
  ExecutionReason,
  ExecutionStatus,
  ModelRequestOutcome,
  PendingWakeup,
  PreCallStartContext,
  StepFinishDecisionContext,
  ToolContext,
  ToolFinishedDecisionContext,
  ToolResultTransformContext,
  TurnInterruptedContext,
  TurnSettledContext,
} from '../lifecycle.js';
import type {
  AgentConfig,
  AgentOverviewSnapshot,
  CallTurnOptions,
  ExecutionStatusSnapshot,
  FeatureInspectorSnapshot,
  HookInspectorSnapshot,
  HookLifecycleSnapshot,
  InlineRenderTemplate,
  LLMChatOptions,
  LLMClient,
  LLMMeta,
  LLMResponse,
  EnrichedMessage,
  Message,
  Notification,
  Tool,
  ToolCall,
  ToolExecutionContext,
  ToolTerminationReason,
  TurnKind,
  UserInputRequest,
  UserInputResponse,
} from '../types.js';
import {
  emitAssistantResponseEvents,
  emitToolResultEvents,
  emitTurnCancelled,
  emitTurnCompleted,
  emitTurnFailed,
  type SessionEvent,
  type SessionEventSink,
} from '../session-events.js';
import { UsageStats } from '../usage.js';
import {
  createCallFinish,
  createCallStart,
  createToolComplete,
  createToolStart,
  emitNotification,
  passNotificationThrottle,
  runWithNotificationScope,
  withObservedModelRequest,
  type NotificationThrottleState,
} from '../notification.js';
import { ExecutionStatus as ExecutionStatusTracker } from '../execution-status.js';
import { createLogger, runWithLogScope, type Logger } from '../logging.js';
import { classifyExecutionError } from '../agent/execution-error.js';
import {
  MAX_EMPTY_RESPONSE_RETRIES,
  TRUNCATED_WITHOUT_CONTENT_MESSAGE,
  emptyResponseExhaustedMessage,
  requestModelWithAuthRecovery,
} from '../agent/model-request.js';
import {
  buildErrorExecResult,
  buildInterruptedToolResult,
  executeToolWithTermination,
  toToolExecResult,
} from '../agent/tool-execution.js';
import { runToolBatch } from '../agent/step-policy.js';
import { runLoop } from '../loop/kernel.js';
import type { LoopPorts } from '../loop/ports.js';
import type { LoopResult } from '../loop/types.js';
import type { DataSourceRegistry as DataSourceRegistryType } from '../../template/data-source.js';

import type { ThreadEventStore } from './store.js';
import {
  ThreadRuntime,
  recoverThreadRuntime,
  toolEffectIdempotencyKey,
  type RuntimeBarrier,
  type RuntimeFactMeta,
  type RuntimeRecoveryResult,
  type ThreadRuntimeOptions,
  type ToolEffectCheckpoint,
  type ToolEffectRequest,
  type ToolEffectResult,
  type ToolReconcileEvidence,
  type ToolReconcileRequest,
  type ToolSideEffectAdapter,
} from './runtime.js';
import {
  ThreadFeatureComposition,
} from './feature-composition.js';
import {
  buildOfficialCompositionSpec,
  describeOfficialFeature,
  sha256Prefixed,
  stableStringify,
  validateOfficialFeatureAssembly,
  ThreadHostError,
  type OfficialFeatureDeclaration,
  type OfficialHookDeclaration,
} from './official.js';
import type {
  BlockImage,
  BlockMessage,
  CompositionRevisionSpec,
  ContextBlock,
  ContextBlockKind,
  EventEnvelope,
  FeatureStateProjection,
  FeatureStateVersionRef,
  FeatureStateView,
  FeatureStateViewStatus,
  HookBehaviorEffect,
  HookEffectTarget,
  InputAcceptedPayload,
  InputConsumedPayload,
  InputReceipt,
  NewContextBlockInput,
  SessionId,
  ThreadEventCommitRequest,
  ThreadEventCommitResult,
  ThreadEventRejectionReason,
  ThreadId,
} from './types.js';
import {
  ThreadOwnedValidationError,
  cloneJsonValue,
  compositionRevisionDigest,
  createInputReceipt,
  projectToolOutcomes,
  rebuildFrameworkControlProjection,
} from './contract.js';
import {
  compileSessionMessages,
  projectContextBlocks,
  projectSessionSurface,
} from './message-blocks.js';

export type {
  OfficialFeatureDeclaration,
  OfficialHookDeclaration,
  ThreadHostErrorCode,
  ThreadHostErrorDetails,
} from './official.js';
export { ThreadHostError } from './official.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 输入 `metadata` 中保留给能力激活列表的键。
 *
 * `input.accepted` payload 形状不变：激活列表随 metadata 持久化，由
 * `ThreadHost` 在读取输入时还原为独立的 turns activations，并从传给
 * Feature / CallStart 的 metadata 中剥离。
 */
export const THREAD_INPUT_ACTIVATIONS_METADATA_KEY = 'capabilityActivations';

function normalizeActivationRefs(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const refs: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    if (entry.length === 0 || seen.has(entry)) continue;
    seen.add(entry);
    refs.push(entry);
  }
  return refs.length > 0 ? refs : undefined;
}

function mergeActivationRefs(...groups: Array<readonly string[] | undefined>): string[] | undefined {
  const refs: string[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    if (!group) continue;
    for (const ref of group) {
      if (typeof ref !== 'string' || ref.length === 0 || seen.has(ref)) continue;
      seen.add(ref);
      refs.push(ref);
    }
  }
  return refs.length > 0 ? refs : undefined;
}

function splitInputMetadata(metadata: Record<string, unknown> | undefined): {
  readonly metadata: Record<string, unknown> | undefined;
  readonly activations: string[] | undefined;
} {
  if (!isRecord(metadata)) return { metadata: undefined, activations: undefined };
  const rest: Record<string, unknown> = {};
  let activations: string[] | undefined;
  for (const [key, value] of Object.entries(metadata)) {
    if (key === THREAD_INPUT_ACTIVATIONS_METADATA_KEY) {
      activations = normalizeActivationRefs(value);
      continue;
    }
    rest[key] = value;
  }
  return {
    metadata: Object.keys(rest).length > 0 ? rest : undefined,
    activations,
  };
}

function createUnavailableWakeupDeliver(): WakeupDeliver {
  return async () => {
    throw new Error('Background wakeup delivery is not available in this ThreadHost');
  };
}

function normalizeTransitionMode(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function summarizeToolDescription(description: string | undefined): string {
  if (!description) return '';
  const normalized = description.replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  return normalized.length > 180 ? `${normalized.slice(0, 177)}...` : normalized;
}

function structuredCloneSafe<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

/**
 * 只读基座预览用的 Feature 影子副本：隔离 ContextConstruct 钩子对 Feature
 * 可写业务字段的修改（普通对象/数组/Map/Set/Date 递归复制，函数与外部资源
 * 实例保持共享引用），原始 Feature 实例与连接不被触碰。
 */
function clonePreviewValue(value: unknown, seen: Map<object, unknown>): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const cloned: unknown[] = [];
    seen.set(value, cloned);
    for (const item of value) cloned.push(clonePreviewValue(item, seen));
    return cloned;
  }
  if (value instanceof Map) {
    const cloned = new Map<unknown, unknown>();
    seen.set(value, cloned);
    for (const [key, item] of value) {
      cloned.set(clonePreviewValue(key, seen), clonePreviewValue(item, seen));
    }
    return cloned;
  }
  if (value instanceof Set) {
    const cloned = new Set<unknown>();
    seen.set(value, cloned);
    for (const item of value) cloned.add(clonePreviewValue(item, seen));
    return cloned;
  }
  if (value instanceof Date) return new Date(value.getTime());
  const prototype = Object.getPrototypeOf(value);
  if (prototype === Object.prototype || prototype === null) {
    const cloned: Record<string, unknown> = {};
    seen.set(value, cloned);
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      cloned[key] = clonePreviewValue(item, seen);
    }
    return cloned;
  }
  return value;
}

function cloneFeatureForPreview(feature: AgentFeature): AgentFeature {
  const seen = new Map<object, unknown>();
  const prototype = Object.getPrototypeOf(feature);
  const clone = Object.create(prototype) as AgentFeature;
  seen.set(feature, clone);
  for (const key of Reflect.ownKeys(feature)) {
    const descriptor = Object.getOwnPropertyDescriptor(feature, key);
    if (!descriptor) continue;
    if ('value' in descriptor) {
      Object.defineProperty(clone, key, {
        ...descriptor,
        value: clonePreviewValue(descriptor.value, seen),
      });
    } else {
      Object.defineProperty(clone, key, descriptor);
    }
  }
  return clone;
}

/** 从 input/options metadata 里读取来源身份字符串；缺省或空串返回 undefined。 */
function readMetadataString(
  metadata: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = metadata[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * 从 input/options metadata 读取 images 元数据（Claw 持久图片库 fenced path）。
 *
 * 只接受对象数组；每个合法图片项必须是对象且携带非空字符串 `path`，仅保留
 * `path` / `mediaType` / `source` 三个允许字段（非空字符串），其余字段与非法项
 * 一律忽略；没有任何合法项时返回 undefined，保持无图输入行为不变。
 */
function readMetadataImages(
  metadata: Record<string, unknown>,
): BlockImage[] | undefined {
  const raw = metadata.images;
  if (!Array.isArray(raw)) return undefined;
  const images: BlockImage[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const path = entry.path;
    if (typeof path !== 'string' || path.length === 0) continue;
    const image: Record<string, unknown> = { path };
    const mediaType = entry.mediaType;
    if (typeof mediaType === 'string' && mediaType.length > 0) image.mediaType = mediaType;
    const source = entry.source;
    if (typeof source === 'string' && source.length > 0) image.source = source;
    images.push(image as BlockImage);
  }
  return images.length > 0 ? images : undefined;
}

/**
 * 构造用户输入正文块：仅在有合法 images 时写入 images 字段。
 * `turnKind:'resume'` 输入不落消息块（见 runInputScoped），不会走到这里。
 */
function buildInputBlockMessage(
  content: string,
  metadata: Record<string, unknown>,
  turnKind?: TurnKind,
): BlockMessage {
  if (turnKind === 'reminder') {
    const source = readMetadataString(metadata, 'source') ?? 'reminder';
    return { role: 'system', source, content };
  }
  const images = readMetadataImages(metadata);
  return {
    role: 'user',
    content,
    ...(images !== undefined && images.length > 0
      ? { images: images.map((image) => ({ ...image })) }
      : {}),
  } as BlockMessage;
}

interface ThreadHostOutcomeExtras {
  readonly model?: ModelRequestOutcome;
  readonly pendingWakeups?: PendingWakeup[];
  readonly source?: string;
  readonly sourceRef?: string;
  readonly consumedSourceRefs?: string[];
  readonly consumedInputIds?: string[];
  readonly interruptedBy?: string;
}

/** ThreadHostCallOutcome / CallOutcome 共同承受的对齐字段；缺省的不写键。 */
function pickOutcomeExtras(input: {
  readonly model?: ModelRequestOutcome;
  readonly pendingWakeups?: readonly PendingWakeup[];
  readonly source?: string;
  readonly sourceRef?: string;
  readonly consumedSourceRefs?: readonly string[];
  readonly consumedInputIds?: readonly string[];
  readonly interruptedBy?: string;
}): ThreadHostOutcomeExtras {
  return {
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.pendingWakeups && input.pendingWakeups.length > 0
      ? { pendingWakeups: [...input.pendingWakeups] }
      : {}),
    ...(input.source !== undefined ? { source: input.source } : {}),
    ...(input.sourceRef !== undefined ? { sourceRef: input.sourceRef } : {}),
    ...(input.consumedSourceRefs && input.consumedSourceRefs.length > 0
      ? { consumedSourceRefs: [...input.consumedSourceRefs] }
      : {}),
    ...(input.consumedInputIds && input.consumedInputIds.length > 0
      ? { consumedInputIds: [...input.consumedInputIds] }
      : {}),
    ...(input.interruptedBy !== undefined ? { interruptedBy: input.interruptedBy } : {}),
  };
}

/** host 失败结果保留顶层 error 字段（既有存储/会话事件契约）。 */
function buildHostErrorExecResult(
  message: string,
  interrupted?: { reason: ToolTerminationReason },
): ToolExecResult {
  return buildErrorExecResult(message, interrupted, { includeErrorField: true });
}

function digestToolResult(result: ToolExecResult): string {
  const payload = {
    success: result.success,
    result: result.result,
    ...(result.error !== undefined ? { error: result.error } : {}),
    ...(result.interrupted !== undefined ? { interrupted: result.interrupted } : {}),
    ...(result.images !== undefined ? { images: result.images } : {}),
    ...(result.display !== undefined ? { display: result.display } : {}),
  };
  try {
    return sha256Prefixed(payload);
  } catch {
    return sha256Prefixed({ fallback: String(payload.result) });
  }
}

function cloneMessage(message: Message): Message {
  const cloned = cloneJsonValue(message);
  if (cloned.ok) return cloned.value as unknown as Message;
  return { ...message };
}

/**
 * 模型请求/工作上下文消息的 wire 形状：块消息正文持久化了展示用时间锚
 * timestamp，但 0.2.x 会话快照格式只在 enriched 侧保存消息时间、wire Message
 * 不带时间；进入模型请求与工作 Context 前剥离，保持与持久化 Message 的 wire
 * 形状一致（其余字段沿用块正文）。
 */
function toWireMessages(messages: readonly Message[]): Message[] {
  return messages.map((message) => {
    if (!Object.prototype.hasOwnProperty.call(message, 'timestamp')) return message;
    const { timestamp: _timestamp, ...wire } = message as Message & { timestamp?: unknown };
    return wire as Message;
  });
}

function messageToBlockMessage(message: Message): BlockMessage {
  return { ...message } as unknown as BlockMessage;
}

/**
 * 块消息持久化的发生时刻（毫秒）：0.2.x 会话快照格式把消息时间锚存在
 * enriched 侧；Thread-Owned 账本事实包络本身不带时间字段，消息块正文是唯一
 * 可持久化承载点（BlockMessage 允许附加 JSON 字段；已带合法 timestamp 的调用方值原样保留）。
 */
function blockMessageWithTimestamp(message: BlockMessage, now: number): BlockMessage {
  const existing = (message as { timestamp?: unknown }).timestamp;
  if (typeof existing === 'number' && Number.isFinite(existing) && existing > 0) {
    return message;
  }
  return { ...message, timestamp: now } as BlockMessage;
}

function roleBlockKind(role: string): string {
  return role === 'system' || role === 'user' || role === 'assistant' || role === 'tool'
    ? role
    : 'system';
}

function buildAssistantBlockMessage(response: LLMResponse): BlockMessage {
  const usage = response.usage
    ? {
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
        ...(response.usage.reasoningTokens ? { reasoningTokens: response.usage.reasoningTokens } : {}),
      }
    : undefined;
  const timing = response.timing ? { ...response.timing } : undefined;
  const message: Record<string, unknown> = {
    role: 'assistant',
    content: response.content ?? '',
  };
  if (response.toolCalls !== undefined) message.toolCalls = response.toolCalls;
  if (response.reasoning !== undefined) message.reasoning = response.reasoning;
  if (response.thinkingBlocks !== undefined) message.thinkingBlocks = response.thinkingBlocks;
  if (usage !== undefined) message.usage = usage;
  if (timing !== undefined) message.timing = timing;
  if (typeof (response as { source?: unknown }).source === 'string') {
    message.source = (response as { source: string }).source;
  }
  if ((response as { tag?: unknown }).tag !== undefined) {
    message.tag = (response as { tag: unknown }).tag;
  }
  return message as unknown as BlockMessage;
}

function buildToolBlockMessage(
  call: ToolCall,
  result: ToolExecResult,
  source: string | undefined,
): BlockMessage {
  const content = JSON.stringify({
    success: result.success,
    result: result.result,
    ...(result.error ? { error: result.error } : {}),
    ...(result.interrupted ? { interrupted: result.interrupted } : {}),
  });
  const images = result.images?.length ? result.images : undefined;
  const message: Record<string, unknown> = {
    role: 'tool',
    toolCallId: call.id,
    content,
  };
  if (images !== undefined) message.images = images;
  if (result.display !== undefined) message.display = result.display;
  if (source !== undefined && source.trim().length > 0) message.source = source;
  return message as unknown as BlockMessage;
}

class ThreadHostLedgerRejection extends Error {
  readonly reason: ThreadEventRejectionReason;

  constructor(reason: ThreadEventRejectionReason, message: string) {
    super(message);
    this.name = 'ThreadHostLedgerRejection';
    this.reason = reason;
  }
}

export interface ThreadHostToolResultEntry {
  readonly threadId: ThreadId;
  readonly callId: string;
  readonly toolName: string;
  readonly resultDigest: string;
  readonly result: ToolExecResult;
  readonly createdAt: number;
}

/** 宿主自有的工具结果内容档案；Core 账本只保存结果摘要。 */
export interface ThreadHostToolResultArchive {
  get(
    threadId: ThreadId,
    callId: string,
    resultDigest?: string,
  ): ThreadHostToolResultEntry | undefined | Promise<ThreadHostToolResultEntry | undefined>;
  put(
    entry: ThreadHostToolResultEntry,
  ): void | Promise<void>;
}

export class InMemoryThreadHostToolResultArchive implements ThreadHostToolResultArchive {
  private readonly entries = new Map<string, ThreadHostToolResultEntry>();

  get(threadId: ThreadId, callId: string, resultDigest?: string): ThreadHostToolResultEntry | undefined {
    const entry = this.entries.get(`${threadId}:${callId}`);
    if (!entry) return undefined;
    if (resultDigest !== undefined && entry.resultDigest !== resultDigest) return undefined;
    return entry;
  }

  put(entry: ThreadHostToolResultEntry): void {
    this.entries.set(`${entry.threadId}:${entry.callId}`, entry);
  }

  clear(): void {
    this.entries.clear();
  }
}

export interface ThreadHostPendingInput {
  readonly inputId: string;
  readonly text: string;
  readonly metadata?: Record<string, unknown>;
  readonly turnKind?: TurnKind;
  readonly acceptedAt: number;
}

export interface ThreadHostInputOptions {
  readonly inputId?: string;
  readonly metadata?: Record<string, unknown>;
  readonly turnKind?: TurnKind;
  /** 随本条输入流动的能力激活通知（capability refs；持久化进 metadata 保留键）。 */
  readonly activations?: readonly string[];
}

export interface ThreadHostRunOptions {
  readonly signal?: AbortSignal;
  readonly metadata?: Record<string, unknown>;
  readonly turnKind?: TurnKind;
  readonly maxSteps?: number;
  readonly llmOptions?: Omit<LLMChatOptions, 'signal'>;
  /** 本轮临时附带的能力激活通知；与输入落账的激活列表合并去重。 */
  readonly activations?: readonly string[];
  /** 覆盖宿主级 `injectPendingInputs`（宿主级默认开启）；仅影响这一次 runInput。 */
  readonly injectPendingInputs?: boolean;
}

export type ThreadHostAcceptInputResult =
  | {
      readonly status: 'accepted' | 'duplicate';
      readonly inputId: string;
      readonly fact: EventEnvelope;
      readonly projection: Awaited<ReturnType<ThreadEventStore['readProjection']>>;
      readonly receipt: InputReceipt;
    }
  | {
      readonly status: 'rejected';
      readonly reason: ThreadEventRejectionReason;
      readonly message: string;
    };

export interface ThreadHostPendingInputAdoption {
  readonly inputId: string;
  readonly text: string;
  readonly metadata?: Record<string, unknown>;
  readonly turnKind?: TurnKind;
}

export type ThreadHostAdoptPendingInputResult =
  | {
      readonly status: 'adopted';
      readonly inputId: string;
      readonly fact: EventEnvelope;
      readonly projection: Awaited<ReturnType<ThreadEventStore['readProjection']>>;
      readonly receipt: InputReceipt;
    }
  | {
      readonly status: 'rejected';
      readonly reason: ThreadEventRejectionReason;
      readonly message: string;
    };

export interface ThreadHostCallOutcome {
  readonly status: 'completed' | 'continued' | 'rejected' | 'error' | 'cancelled' | 'limit_reached';
  readonly reason: string;
  readonly inputId: string | null;
  readonly response: string;
  readonly steps: number;
  readonly decisionIds: readonly string[];
  readonly toolCallIds: readonly string[];
  readonly facts: readonly EventEnvelope[];
  readonly error?: {
    readonly code: string;
    readonly message: string;
    readonly statusCode?: number;
    readonly retryable?: boolean;
  };
  /** 最后一次模型请求的来源信息（对齐 CallOutcome.model；拿到 stopReason 才带）。 */
  readonly model?: ModelRequestOutcome;
  /** 回合结束时刻仍待唤醒的工作快照；非空才带。 */
  readonly pendingWakeups?: PendingWakeup[];
  /** 触发输入的来源身份（来自 input/options metadata 的 source 字符串；无则省略）。 */
  readonly source?: string;
  /** 触发输入的来源侧标识（来自 input/options metadata 的 sourceRef 字符串；无则省略）。 */
  readonly sourceRef?: string;
  /**
   * 本回合内经 step 边界注入消费的排队输入 sourceRef 列表（按注入顺序）。
   * 仅 `injectPendingInputs` 启用且发生注入时出现；resume 项消费即弃，不进列表。
   */
  readonly consumedSourceRefs?: string[];
  /** 本回合内经 step 边界注入消费的输入 inputId 列表（按注入顺序；含 resume）。 */
  readonly consumedInputIds?: string[];
  /** 外部打断申报原因；当前 ThreadHost 不产生，保留字段对齐 CallOutcome。 */
  readonly interruptedBy?: string;
  readonly startedAt: number;
  readonly finishedAt: number;
}

export interface ThreadHostFeatureStateCaptureResult {
  readonly featureId: string;
  readonly scope: string;
  readonly status: FeatureStateViewStatus;
  readonly version: number | null;
  readonly fact?: EventEnvelope;
}

export interface ThreadHostRestoreFeatureStateOptions {
  readonly featureIds?: readonly string[];
  readonly versions?: Readonly<Record<string, number>>;
  readonly restoreOrigin?: RestoreOrigin;
}

export interface ThreadHostRestoreFeatureStateResult {
  readonly featureId: string;
  readonly scope: string;
  readonly status:
    | 'restored'
    | 'unproven'
    | 'stateless'
    | 'migration_failed'
    | 'skipped'
    | 'rejected';
  readonly version: number | null;
  readonly reason?: string;
  readonly detail?: string | null;
  readonly fact?: EventEnvelope;
  readonly view?: FeatureStateView;
}

export interface ThreadHostDeclaration {
  readonly agentId: string;
  readonly features: readonly OfficialFeatureDeclaration[];
  readonly hooks: readonly OfficialHookDeclaration[];
  readonly tools: readonly string[];
  readonly compositionSpec: CompositionRevisionSpec;
  readonly compositionDigest: string;
  readonly compositionRevision: number;
}

/** 观察回调携带的身份：事件发生时的 Thread / Session / generation（及可选宿主 agentId）。 */
export interface ThreadHostObservationScope {
  readonly threadId: ThreadId;
  readonly sessionId: SessionId;
  readonly generation: number;
  readonly agentId?: string;
}

/**
 * 按实例挂载的实时观察面。
 *
 * 回调同步调用；抛错由宿主捕获并记日志，不影响本轮结果与已提交事实；
 * dispose 返回后不再回调。未提供时所有通道为 no-op。
 */
export interface ThreadHostObserver {
  onNotification?(notification: Notification, scope: ThreadHostObservationScope): void;
  onSessionEvent?(event: SessionEvent, scope: ThreadHostObservationScope): void;
  onExecutionStatus?(snapshot: ExecutionStatusSnapshot, scope: ThreadHostObservationScope): void;
}

/** 同一 generation 内 Session 绑定切换完成后的宿主可观测生效点。 */
export interface ThreadHostSessionBinding {
  readonly threadId: ThreadId;
  readonly generation: number;
  readonly fromSessionId: SessionId;
  readonly toSessionId: SessionId;
  readonly mode: string | null;
}

export type ThreadHostSessionBoundHandler = (
  binding: ThreadHostSessionBinding,
) => void | Promise<void>;

export interface ThreadHostTransitionSessionOptions {
  readonly toSessionId: SessionId;
  /** 本次接续形态（trim / summary 等），随绑定生效点回传宿主。 */
  readonly mode?: string;
}

export interface ThreadHostTransitionSessionResult {
  readonly status: 'switched' | 'unchanged';
  readonly changed: boolean;
  readonly binding: ThreadHostSessionBinding;
  readonly contextConstructed: boolean;
}

export interface ThreadHostBaseContextPreviewOptions {
  /** 目标（候选）Session 身份；缺省使用当前 Session。 */
  readonly sessionId?: SessionId;
  /** 接续来源 Session；缺省使用当前 Session。 */
  readonly sourceSessionId?: SessionId;
  readonly mode?: string;
}

export interface ThreadHostBaseContribution {
  readonly blockId: string;
  readonly producer: string;
  readonly kind: ContextBlockKind;
  readonly message: BlockMessage;
  /** 该稳定 blockId 是否已存在于本 Thread 的已提交块库。 */
  readonly exists: boolean;
  readonly newBlock?: NewContextBlockInput;
}

/** 接续计划确定前的只读新基座收集结果（不写事实、不改宿主/Feature 状态）。 */
export interface ThreadHostBaseContextPreview {
  readonly threadId: ThreadId;
  readonly fromSessionId: SessionId;
  readonly sessionId: SessionId;
  readonly mode: string | null;
  readonly systemMessage: string;
  readonly contributions: readonly ThreadHostBaseContribution[];
  readonly orderedBlockIds: readonly string[];
  readonly newBlocks: readonly NewContextBlockInput[];
}

export interface ThreadHostToolRenderSnapshot {
  readonly call: string;
  readonly result: string;
  readonly inlineCall?: InlineRenderTemplate;
  readonly inlineResult?: InlineRenderTemplate;
}

export interface ThreadHostToolSnapshotEntry {
  readonly name: string;
  readonly description: string;
  readonly parameters?: Record<string, unknown>;
  readonly render: ThreadHostToolRenderSnapshot;
  readonly executionMode?: 'normal' | 'exclusive';
  readonly parallelizable: boolean;
  readonly rewritable: boolean;
  readonly timeout?: Tool['timeout'];
  readonly source: string | null;
  readonly state: 'enabled' | 'disabled' | 'removed' | 'superseded';
  readonly enabled: boolean;
}

export interface ThreadHostTemplateEntry {
  readonly root: number;
  readonly rel: string;
}

/** 工具模板加载所需窄查询：宿主资源根与模板条目（与 0.2.x Viewer 注册载荷同形）。 */
export interface ThreadHostTemplateSnapshot {
  readonly resourceRoots: readonly string[];
  readonly entries: Readonly<Record<string, ThreadHostTemplateEntry>>;
}

export interface ThreadHostOptions {
  readonly store: ThreadEventStore;
  readonly threadId: ThreadId;
  readonly sessionId: SessionId;
  readonly generation: number;
  readonly features: readonly AgentFeature[];
  readonly llm?: LLMClient;
  readonly agentId?: string;
  readonly config?: Partial<AgentConfig>;
  readonly featureConfigs?: Readonly<Record<string, unknown>>;
  readonly systemMessage?: TemplateSource;
  /** 系统提示词占位符上下文；按对象引用在渲染时读取当前值（不深拷贝）。 */
  readonly systemContext?: PlaceholderContext;
  readonly maxSteps?: number;
  /**
   * 步边界注入 Thread Inbox 的 pending 输入（默认开启，显式传 false 关闭）。
   * 启用时一次 runInput 在工具步/继续步的边界与成功收尾前消费其余 pending
   * 输入并注入当前回合（user → user 消息、reminder → 带 source 的 system 消息、
   * resume → 消费即弃），使其在下一次模型请求可见；outcome 带
   * consumedInputIds / consumedSourceRefs。关闭时保持「一次 runInput 只消费
   * 一条输入」的既有契约。
   */
  readonly injectPendingInputs?: boolean;
  /**
   * 步边界注入候选的可选过滤谓词（仅 `injectPendingInputs` 启用时生效）：返回
   * false 的 pending 输入本轮不注入、保持 pending（例如宿主按执行作用域拒绝
   * 上一任务残留的跨作用域唤醒串入当前任务轮）。缺省接受所有候选。
   */
  readonly shouldInjectPendingInput?: (input: {
    readonly inputId: string;
    readonly text: string;
    readonly turnKind: TurnKind;
    readonly metadata?: Record<string, unknown>;
  }) => boolean;
  readonly runtimeBarrier?: RuntimeBarrier;
  readonly toolResultArchive?: ThreadHostToolResultArchive;
  /** 能力方核对证据；未提供时宿主仅用本实例效果日志与结果档案判断，绝不伪造 absent。 */
  readonly toolReconcile?: (
    request: ToolReconcileRequest,
  ) => ToolReconcileEvidence | Promise<ToolReconcileEvidence>;
  readonly modelControl?: Partial<FeatureModelControl>;
  readonly observer?: ThreadHostObserver;
  readonly logger?: Logger;
  readonly idFactory?: (prefix: string) => string;
  readonly now?: () => number;
  readonly featureStateScope?: string;
  /** 宿主注入的用户交互通道；传给 FeatureInitContext.requestUserInput，不写事实、不影响账本。 */
  readonly requestUserInput?: (
    request: UserInputRequest,
    timeout?: number,
  ) => Promise<UserInputResponse>;
  /**
   * 宿主注入的后台唤醒通知投递器；传给 FeatureInitContext.deliverWakeup。
   * 未注入时向 Feature 提供明确拒绝的 handler（ThreadHost 永不回退 Viewer HTTP）。
   */
  readonly deliverWakeup?: WakeupDeliver;
  /**
   * 新 Session 绑定生效点：`transitionSession` 成功切换后（新 Context、runtime、
   * composition、observer scope 均已生效）调用；同一绑定重复调用不重复通知。
   */
  readonly onSessionBound?: ThreadHostSessionBoundHandler;
}

type ObservationSegment = {
  observe: (event: Notification) => void;
  finish: (outcome: CallOutcome) => void;
};

/** 单次 runInput 的观察作用域状态（节流窗口、执行状态 segment 与收口标记）。 */
interface RunObservationState {
  readonly throttle: NotificationThrottleState;
  segment?: ObservationSegment;
  started: boolean;
  finished: boolean;
  /** 本轮是否已派发过 TurnInterrupted（AbortSignal 导致取消终态时每轮至多一次）。 */
  turnInterrupted: boolean;
}

interface ThreadHostSessionTransitionSnapshot {
  readonly sessionId: SessionId;
  readonly runtime: ThreadRuntime;
  readonly composition: ThreadFeatureComposition;
  readonly runtimeInstanceId: string;
  readonly context: Context;
  readonly contextView: Context;
  readonly committedSurfaceMessages: Message[];
  readonly pendingContributions: Message[];
  readonly contextConstructed: boolean;
  readonly sessionContinuity:
    | { readonly kind: 'continuity-import'; readonly sourceSessionId?: SessionId; readonly mode?: string }
    | null;
  readonly callCounter: number;
  readonly turnCounter: number;
  readonly currentTurnId: string | null;
  readonly usageStats: UsageStats;
  readonly lastCallOutcome: ThreadHostCallOutcome | null;
  readonly executionStatus: ExecutionStatusTracker;
  readonly pendingToolDeliveries: Map<string, { readonly toolName: string; readonly toolCallId: string | undefined; readonly content: string }>;
  readonly activeTurnController: AbortController | null;
  readonly activeTurnCause: string | null;
  readonly lastSessionBindingValue: ThreadHostSessionBinding | null;
  readonly sessionTransitionContinuity: boolean;
  readonly consumptionClosed: { readonly reason: string; readonly message: string } | null;
}

type PreparedToolOutcome =
  | {
      readonly kind: 'immediate';
      readonly result: ToolExecResult;
      readonly tool: Tool | undefined;
      readonly toolSource: string | undefined;
      readonly hookContext: Context;
      readonly startedAt: number;
    }
  | {
      readonly kind: 'execute';
      readonly tool: Tool;
      readonly toolSource: string | undefined;
      readonly hookContext: Context;
      readonly executionContext: ToolExecutionContext;
    };

type PreparedToolRunOutcome =
  | {
      readonly status: 'executed';
      readonly result: ToolExecResult;
      readonly facts: readonly EventEnvelope[];
    }
  | {
      readonly status: 'failed';
      readonly error: Error;
      readonly facts: readonly EventEnvelope[];
    };

/** 宿主对外暴露的最小 Agent 兼容外观：仅满足官方 Feature 在钩子/tool 上下文里的既有约定。 */
export class ThreadHostAgentFacade {
  private readonly host: ThreadHost;
  private currentInput = '';

  constructor(host: ThreadHost) {
    this.host = host;
  }

  get agentId(): string {
    return this.host.agentId;
  }

  get config(): AgentConfig {
    return this.host.getConfig();
  }

  getFeature<T extends AgentFeature>(name: string): T | undefined {
    return this.host.getFeature<T>(name);
  }

  /** 宿主当前上下文（与 BasicAgent 的 `getContext()` 同名查询口）。 */
  getContext(): Context {
    return this.host.getContext();
  }

  /** 宿主当前 LLMClient（与 BasicAgent 的 `llm` 同名查询口，供 context-guard 包装 `llm.chat`）。 */
  get llm(): LLMClient | undefined {
    return this.host.getLLM();
  }

  /** 与 BasicAgent 同语义的 call 序号：初始 -1，首个 call 为 0 并在该 call 内保持，结束后保留最近值。 */
  get _callIndex(): number {
    return this.host.getCallIndex();
  }

  /** 中断当前正在运行的轮次（空闲时无操作返回 false）。 */
  interrupt(cause?: string): boolean {
    return this.host.interrupt(cause);
  }

  getUserInput(): string {
    return this.currentInput;
  }

  setUserInput(input: string): void {
    this.currentInput = input;
  }

  registerPendingWorkProvider(source: string, provider: () => PendingWakeup[]): () => void {
    return this.host.registerPendingWorkProvider(source, provider);
  }

  getExecutionTurnId(): string | null {
    return this.host.getExecutionTurnId();
  }

  onExecutionTurnRevoked(_listener: (revocation: unknown) => void): () => void {
    return () => undefined;
  }

  getLLMMeta(): LLMMeta {
    return this.host.getModelControl().getLLMMeta();
  }

  hasModelResolver(): boolean {
    return this.host.getModelControl().hasModelResolver();
  }

  setModel(presetName: string, opts?: { thinkingEffort?: string | null; source?: string }): boolean {
    return this.host.getModelControl().setModel(presetName, opts);
  }

  setThinkingEffort(effort: string | null, opts?: { source?: string }): boolean {
    return this.host.getModelControl().setThinkingEffort(effort, opts);
  }

  /** 平台 Feature（QQ/飞书/企微/微信/Rokid 等）经 agentRef.onCall 入站时的桥接。 */
  async onCall(
    input: string,
    _options?: unknown,
    _third?: unknown,
    metadata?: Record<string, unknown>,
  ): Promise<string> {
    const outcome = await this.host.runCall(
      input,
      metadata ? { metadata } : {},
    );
    return outcome.response;
  }

  /** 由宿主在每次 call 边界写入当前输入缓存（CallStart 钩子读取）。 */
  setCurrentInput(input: string): void {
    this.currentInput = input;
  }

  /** 导出当前缓存（CallStart 改写后的生效输入）。 */
  getCurrentInput(): string {
    return this.currentInput;
  }

  /** Session 切换时清理会话级的输入缓存（实例身份保持不变）。 */
  resetSessionState(): void {
    this.currentInput = '';
  }
}

export class ThreadHost {
  readonly store: ThreadEventStore;
  readonly threadId: ThreadId;
  readonly generation: number;
  readonly agentId: string;

  private _sessionId: SessionId;
  private _runtime: ThreadRuntime;
  private _composition: ThreadFeatureComposition;

  private readonly options: ThreadHostOptions;
  private readonly llm: LLMClient | undefined;
  private readonly features = new Map<string, AgentFeature>();
  private readonly orderedFeatures: AgentFeature[];
  private readonly tools = new ToolRegistry();
  private readonly hooksRegistry = new HooksRegistry();
  private readonly capabilities = new CapabilityRegistry();
  private readonly dataSourceRegistry: DataSourceRegistry = new DataSourceRegistry();
  private readonly contextInjectors: Array<{ pattern: string | RegExp; injector: ContextInjector }> = [];
  private readonly featureTools = new Map<string, Tool[]>();
  private context: Context;
  private contextView: Context;
  /** 权威账本当前 Session surface 的工作副本快照；模型请求只以账本块为准。 */
  private committedSurfaceMessages: Message[] = [];
  /** Hook 在提交前贡献的新消息；提交成功后成为块，不改写已提交前缀。 */
  private pendingContributions: Message[] = [];
  private readonly pendingWorkProviders = new Map<string, () => PendingWakeup[]>();
  private readonly toolResults = new Map<string, ThreadHostToolResultEntry>();
  /**
   * 已存结果但尚未取得模型交付证据的工具消息：只有在后续实际 `llm.chat`
   * 请求包含对应工具结果且取得响应后，才提交 `tool.result.delivered`。
   */
  private readonly pendingToolDeliveries = new Map<
    string,
    {
      readonly toolName: string;
      readonly toolCallId: string | undefined;
      readonly content: string;
    }
  >();
  private readonly effectJournal = new Map<
    string,
    { state: 'started' | 'completed'; digest?: string; toolName: string }
  >();
  private readonly toolResultArchive: ThreadHostToolResultArchive;
  private readonly logger: Logger;
  private readonly maxSteps: number;
  private readonly featureStateScope: string;
  private readonly idPrefix: string;
  private readonly now: () => number;
  private readonly configValue: AgentConfig;
  private readonly wakeupDeliver: WakeupDeliver;
  private runtimeInstanceId: string;
  private executionStatus: ExecutionStatusTracker;
  private readonly templateLoader = new TemplateLoader();
  /** 当前轮合并后的 AbortController（interrupt() 与 options.signal 共用）。 */
  private activeTurnController: AbortController | null = null;
  /** 当前轮外部打断申报原因；无申报或经 AbortSignal 取消时为 null。 */
  private activeTurnCause: string | null = null;
  private readonly initializedFeatures: AgentFeature[] = [];
  private readonly facade: ThreadHostAgentFacade;
  private usageStats = new UsageStats();
  private readonly sessionEventSink: SessionEventSink = (event) => {
    this.deliverObserverSessionEvent(event);
  };
  private lastCallOutcome: ThreadHostCallOutcome | null = null;
  private observerClosed = false;

  private contextConstructed = false;
  private disposed = false;
  private executingDepth = 0;
  private transitioning = false;
  private consumptionClosed: { readonly reason: string; readonly message: string } | null = null;
  private sessionContinuity:
    | {
        readonly kind: 'continuity-import';
        readonly sourceSessionId?: SessionId;
        readonly mode?: string;
      }
    | null = null;
  private lastSessionBindingValue: ThreadHostSessionBinding | null = null;
  private lastNotifiedSessionBindingKey: string | null = null;
  /** 正常接续切换后 Feature 实例内存连续：允许下一轮自动捕获在新 Session 证明为 live。 */
  private sessionTransitionContinuity = false;
  private idCounter = 0;
  private inputCounter = 0;
  private decisionCounter = 0;
  private callCounter = 0;
  private turnCounter = 0;
  private currentTurnId: string | null = null;
  private acceptingInitTools = true;
  private declarationValue: ThreadHostDeclaration | null = null;
  private effectiveRevision = 0;

  private constructor(options: ThreadHostOptions, orderedFeatures: AgentFeature[]) {
    this.options = options;
    this.store = options.store;
    this.threadId = options.threadId;
    this._sessionId = options.sessionId;
    this.generation = options.generation;
    this.agentId = options.agentId ?? `${options.threadId}:${options.sessionId}`;
    this.orderedFeatures = orderedFeatures;
    this.llm = options.llm ?? options.config?.llm;
    this.maxSteps = options.maxSteps ?? 8;
    this.featureStateScope = options.featureStateScope ?? `thread:${options.threadId}`;
    this.idPrefix = options.idFactory ? `factory` : randomUUID().slice(0, 8);
    this.now = options.now ?? (() => Date.now());
    this.wakeupDeliver = options.deliverWakeup ?? createUnavailableWakeupDeliver();
    this.runtimeInstanceId = `${this.threadId}:${this._sessionId}:${this.generation}`;
    this.context = new Context();
    this.contextView = createReadOnlyContextView(this.context);
    this.executionStatus = new ExecutionStatusTracker(
      () => this.publishExecutionStatusToObserver(),
      (turnId, outcome) => this.publishExecutionFinishToObserver(turnId, outcome),
    );
    this.toolResultArchive =
      options.toolResultArchive ?? new InMemoryThreadHostToolResultArchive();
    this.logger =
      options.logger ??
      createLogger('thread.host', {
        agentId: this.agentId,
        tags: ['thread-host', `thread:${this.threadId}`],
      });

    const config: AgentConfig = { ...(options.config ?? {}) };
    if (this.llm) config.llm = this.llm;
    if (options.systemMessage !== undefined) config.systemMessage = options.systemMessage;
    const existingFeatures = isRecord(config.features) ? config.features : {};
    config.features = {
      ...existingFeatures,
      ...(options.featureConfigs ?? {}),
    };
    this.configValue = config;

    for (const feature of orderedFeatures) {
      this.features.set(feature.name, feature);
    }

    this._runtime = new ThreadRuntime({
      store: this.store,
      threadId: this.threadId,
      sessionId: this._sessionId,
      generation: this.generation,
      ...(options.runtimeBarrier ? { runtimeBarrier: options.runtimeBarrier } : {}),
    } satisfies ThreadRuntimeOptions);
    this._composition = new ThreadFeatureComposition({
      store: this.store,
      threadId: this.threadId,
      sessionId: this._sessionId,
      generation: this.generation,
    });
    this.facade = new ThreadHostAgentFacade(this);
  }

  get sessionId(): SessionId {
    return this._sessionId;
  }

  get runtime(): ThreadRuntime {
    return this._runtime;
  }

  get composition(): ThreadFeatureComposition {
    return this._composition;
  }

  static async assemble(options: ThreadHostOptions): Promise<ThreadHost> {
    if (!options || !isRecord(options)) {
      throw new ThreadHostError('invalid_options', 'ThreadHost requires an options object');
    }
    if (!options.store) {
      throw new ThreadHostError('invalid_options', 'ThreadHost requires a ThreadEventStore');
    }
    if (typeof options.threadId !== 'string' || options.threadId.trim().length === 0) {
      throw new ThreadHostError('invalid_options', 'ThreadHost requires a non-empty threadId');
    }
    if (typeof options.sessionId !== 'string' || options.sessionId.trim().length === 0) {
      throw new ThreadHostError('invalid_options', 'ThreadHost requires a non-empty sessionId');
    }
    if (!Number.isSafeInteger(options.generation) || options.generation < 1) {
      throw new ThreadHostError('invalid_options', 'ThreadHost requires a positive integer generation');
    }
    if (!Array.isArray(options.features)) {
      throw new ThreadHostError('invalid_options', 'ThreadHost requires a features array');
    }

    const validation = validateOfficialFeatureAssembly(options.features);
    const host = new ThreadHost(options, [...validation.order]);
    try {
      await host.initialize();
      return host;
    } catch (error) {
      await host.dispose();
      throw error;
    }
  }

  getDeclaration(): ThreadHostDeclaration {
    if (!this.declarationValue) {
      throw new ThreadHostError('invalid_options', 'ThreadHost is not assembled');
    }
    return this.declarationValue;
  }

  getConfig(): AgentConfig {
    return this.configValue;
  }

  /** 当前 LLMClient（与 BasicAgent 的 `llm` 对齐的查询口）。 */
  getLLM(): LLMClient | undefined {
    return this.llm;
  }

  /** 与 BasicAgent 同语义的 call 序号：初始 -1，首个 call 为 0，结束后保留最近值。 */
  getCallIndex(): number {
    return this.callCounter - 1;
  }

  /**
   * 中断当前正在运行的轮次。
   *
   * 轮进行中时中止当前轮并返回 true；空闲（或当前轮已中止）返回 false 且不写事实。
   * `cause` 随 TurnInterrupted 与 Cancelled outcome 的 `interruptedBy` 透传。
   */
  interrupt(cause?: string): boolean {
    const controller = this.activeTurnController;
    if (!controller || controller.signal.aborted) return false;
    this.activeTurnCause = typeof cause === 'string' && cause.length > 0 ? cause : null;
    controller.abort(new Error(this.activeTurnCause ?? 'Interrupted'));
    return true;
  }

  getAgentFacade(): ThreadHostAgentFacade {
    return this.facade;
  }

  getFeature<T extends AgentFeature>(name: string): T | undefined {
    return this.features.get(name) as T | undefined;
  }

  getTools(): readonly Tool[] {
    return this.tools.getAll();
  }

  getContext(): Context {
    return this.contextView;
  }

  getMessages(): Message[] {
    return this.context.getAll();
  }

  /**
   * 按当前 Feature 数据源注册表与 `systemContext` 预览系统提示词渲染结果。
   *
   * 只读：不写任何事实、不提交块。无 `systemMessage` 时返回 `''`；渲染失败按
   * `context_compile_failed` / `system-prompt` 形状抛出。
   */
  async previewSystemMessage(): Promise<string> {
    try {
      return await this.renderSystemMessage();
    } catch (error) {
      throw new ThreadHostError(
        'context_compile_failed',
        `system prompt could not be rendered: ${errorMessage(error)}`,
        { stage: 'system-prompt', reason: 'system_prompt_render_failed' },
      );
    }
  }

  getCompositionRevision(): number {
    return this.effectiveRevision;
  }

  getCurrentTurnId(): string | null {
    return this.currentTurnId;
  }

  getExecutionTurnId(): string | null {
    return this.currentTurnId;
  }

  /** 最新实时执行状态快照（与 BasicAgent 同名查询口）。 */
  readExecutionStatus(): ExecutionStatusSnapshot {
    return this.executionStatus.read(this.runtimeInstanceId);
  }

  /** 最近一次成功切换后的 Session 绑定（未切换过时为 null）。 */
  getSessionBinding(): ThreadHostSessionBinding | null {
    return this.lastSessionBindingValue ? { ...this.lastSessionBindingValue } : null;
  }

  /** 当前观察回调携带的 scope（Session 切换后自动跟随新绑定）。 */
  getObservationScope(): ThreadHostObservationScope {
    return this.observationScope();
  }

  /** 当前实例累计用量统计（与 BasicAgent 同名查询口）。 */
  getUsage(): UsageStats {
    return this.usageStats;
  }

  /**
   * 与 BasicAgent.pushOverviewSnapshot 同义：legacy 把 buildOverviewSnapshot()
   * 推到 DebugHub.updateAgentOverview，ViewerWorker 据此按请求推 overview 帧；
   * thread-owned 的观察者是宿主 runtime，由它把这份 overview 快照转成 usage IPC。
   * getOverviewSnapshot() 与 buildOverviewSnapshot() 同一算法，这里不另造形状。
   * category 为 event：不经状态节流（丢一帧即丢一次用量更新）。
   */
  private pushOverviewSnapshot(): void {
    try {
      this.deliverObserverNotification({
        type: 'overview.updated',
        category: 'event',
        timestamp: Date.now(),
        data: this.getOverviewSnapshot(),
      });
    } catch (error) {
      this.logger.warn('overview snapshot notification failed', {
        message: errorMessage(error),
      });
    }
  }

  /**
   * 账本 pending 输入集合变化（input.accepted / input.consumed 成立）的通知。
   * legacy 的队列在 ViewerWorker，有独立 queued-inputs 事件驱动前端快照刷新；
   * thread-owned 的队列就是账本事实，host 是唯一事实源。通知只带变化种类与
   * inputId，pending 集合以投影为准（前端收帧后重拉 /threads），不在通知里复制状态。
   * category 为 event：接受与消费可能在同一轮内相继发生，两帧都要到达。
   */
  private notifyInputsChanged(change: 'accepted' | 'consumed', inputId: string): void {
    try {
      this.deliverObserverNotification({
        type: 'inputs.changed',
        category: 'event',
        timestamp: Date.now(),
        data: { change, inputId },
      });
    } catch (error) {
      this.logger.warn('inputs changed notification failed', {
        change,
        inputId,
        message: errorMessage(error),
      });
    }
  }

  /** 最近一次经 runInput 落定的 outcome（与 BasicAgent 同名查询口）。 */
  getLastCallOutcome(): ThreadHostCallOutcome | null {
    return this.lastCallOutcome ? { ...this.lastCallOutcome } : null;
  }

  getModelControl(): FeatureModelControl {
    const overrides = this.options.modelControl;
    return {
      setModel:
        overrides?.setModel ??
        (() => false),
      setThinkingEffort:
        overrides?.setThinkingEffort ??
        (() => false),
      getLLMMeta:
        overrides?.getLLMMeta ??
        (() => (this.llm?.modelName ? { modelName: this.llm.modelName } : {})),
      hasModelResolver:
        overrides?.hasModelResolver ??
        (() => typeof overrides?.setModel === 'function'),
    };
  }

  registerPendingWorkProvider(source: string, provider: () => PendingWakeup[]): () => void {
    this.pendingWorkProviders.set(source, provider);
    return () => {
      if (this.pendingWorkProviders.get(source) === provider) {
        this.pendingWorkProviders.delete(source);
      }
    };
  }

  collectPendingWakeups(): PendingWakeup[] {
    const wakeups: PendingWakeup[] = [];
    for (const provider of this.pendingWorkProviders.values()) {
      try {
        const items = provider();
        if (Array.isArray(items)) wakeups.push(...items);
      } catch {
        // 待唤醒申报是旁路事实层，单个 provider 异常不影响主链路。
      }
    }
    return wakeups;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (let index = this.initializedFeatures.length - 1; index >= 0; index -= 1) {
      const feature = this.initializedFeatures[index];
      if (typeof feature.onDestroy !== 'function') continue;
      try {
        await feature.onDestroy({
          agentId: this.agentId,
          config: this.configValue,
          getFeature: <T extends AgentFeature>(name: string): T | undefined =>
            this.features.get(name) as T | undefined,
        } satisfies FeatureContext);
      } catch (error) {
        this.logger.warn('feature onDestroy failed during host dispose', {
          feature: feature.name,
          message: errorMessage(error),
        });
      }
    }
    this.initializedFeatures.length = 0;
    this.pendingWorkProviders.clear();
    this.observerClosed = true;
  }

  async readFeatureStates(): Promise<FeatureStateProjection> {
    return this.store.readFeatureStates(this.threadId);
  }

  /**
   * 同一 runtime generation 内切换到已提交 head Session（常驻 Host，Feature 实例
   * 与业务内存保持不变）。
   *
   * 前置校验全部读取已提交事实：generation 必须与当前已提交代际一致、运行中、
   * 未冻结且 `toSessionId` 是当前权威 head；并发执行中的调用（runCall / runInput）
   * 或并发过渡一律以 `host_busy` 拒绝。校验拒绝不改动任何宿主状态也不关闭消费。
   * 切换成功后 Context、runtime/composition 绑定、observer scope 与会话级计数
   * 一并切换，并调用 `onSessionBound` 生效点（含 from/to/mode）；对同一已生效
   * 绑定重复调用返回 `unchanged` 且不重复通知。切换中的意外失败恢复原内存状态、
   * 关闭后续消费（不回滚已提交 head），由 `consumption_closed` 显式拒绝。
   */
  async transitionSession(
    options: ThreadHostTransitionSessionOptions,
  ): Promise<ThreadHostTransitionSessionResult> {
    this.ensureNotDisposed();
    if (
      !isRecord(options)
      || typeof options.toSessionId !== 'string'
      || options.toSessionId.trim().length === 0
    ) {
      throw new ThreadHostError('invalid_options', 'transitionSession requires a non-empty toSessionId');
    }
    const toSessionId = options.toSessionId;
    const mode = normalizeTransitionMode(options.mode);
    const fromSessionId = this._sessionId;
    if (this.transitioning || this.executingDepth > 0) {
      throw new ThreadHostError(
        'host_busy',
        'ThreadHost cannot transition session while a call or another transition is in progress',
        {
          operation: 'transition-session',
          fromSessionId,
          toSessionId,
          generation: this.generation,
        },
      );
    }

    this.transitioning = true;
    try {
      const rejection = await this.validateSessionTransition(toSessionId);
      if (rejection) {
        throw new ThreadHostError('session_transition_rejected', rejection.message, {
          reason: rejection.reason,
          fromSessionId,
          toSessionId,
          generation: this.generation,
        });
      }

      if (fromSessionId === toSessionId) {
        const binding: ThreadHostSessionBinding = this.lastSessionBindingValue
          && this.lastSessionBindingValue.toSessionId === toSessionId
          ? { ...this.lastSessionBindingValue }
          : {
              threadId: this.threadId,
              generation: this.generation,
              fromSessionId,
              toSessionId,
              mode,
            };
        await this.notifySessionBound(binding);
        return {
          status: 'unchanged',
          changed: false,
          binding,
          contextConstructed: this.contextConstructed,
        };
      }

      const snapshot = this.captureTransitionSnapshot();
      try {
        const binding: ThreadHostSessionBinding = {
          threadId: this.threadId,
          generation: this.generation,
          fromSessionId,
          toSessionId,
          mode,
        };
        this.applySessionBinding(toSessionId, fromSessionId, mode);
        await this.syncWorkingContext();
        this.lastSessionBindingValue = binding;
        await this.notifySessionBound(binding);
        return {
          status: 'switched',
          changed: true,
          binding: { ...binding },
          contextConstructed: this.contextConstructed,
        };
      } catch (error) {
        this.restoreTransitionSnapshot(snapshot);
        const reason = error instanceof ThreadHostError ? error.code : 'session_transition_failed';
        const message = errorMessage(error);
        this.consumptionClosed = { reason, message };
        throw new ThreadHostError(
          'session_transition_failed',
          `ThreadHost could not switch to session "${toSessionId}": ${message}`,
          {
            reason,
            fromSessionId,
            toSessionId,
            generation: this.generation,
            cause: message,
          },
        );
      }
    } finally {
      this.transitioning = false;
    }
  }

  /**
   * 在接续计划确定前只读收集新 Session 的基座内容（系统提示词 + ContextConstruct）。
   *
   * 使用隔离 scratch Context 与一次性写窗口执行 ContextConstruct 钩子，不写账本
   * 事实、不改宿主工作 Context / pendingContributions / contextConstructed，也不
   * 触发业务状态提交。返回与 ensureBaseContext 同源的稳定 blockId（base:<i>:<hash16>）
   * 与待引入 newBlocks；宿主可据此把新基座放在新 Session 编排首位，切换后基座
   * 只消费既有块，不在种子尾部重复追加。
   */
  async previewBaseContext(
    options: ThreadHostBaseContextPreviewOptions = {},
  ): Promise<ThreadHostBaseContextPreview> {
    this.ensureNotDisposed();
    if (this.transitioning || this.executingDepth > 0) {
      throw new ThreadHostError(
        'host_busy',
        'ThreadHost cannot preview base context while a call or a transition is in progress',
        {
          operation: 'preview-base-context',
          sessionId: this._sessionId,
          generation: this.generation,
        },
      );
    }
    const fromSessionId = typeof options.sourceSessionId === 'string' && options.sourceSessionId.trim().length > 0
      ? options.sourceSessionId
      : this._sessionId;
    const sessionId = typeof options.sessionId === 'string' && options.sessionId.trim().length > 0
      ? options.sessionId
      : this._sessionId;
    const mode = normalizeTransitionMode(options.mode);
    const systemMessage = await this.previewSystemMessage();
    const prefix = await this.store.readCommittedPrefix(this.threadId);

    const scratch = new Context();
    const baseline: Message[] = [];
    if (systemMessage.trim().length > 0) {
      const message: Message = { role: 'system', content: systemMessage };
      scratch.add(message);
      baseline.push(message);
    }
    const continuity =
      typeof options.sourceSessionId === 'string'
      || mode !== null
      || (typeof options.sessionId === 'string' && options.sessionId.trim().length > 0)
        ? {
            kind: 'continuity-import' as const,
            sourceSessionId: fromSessionId,
            ...(mode !== null ? { mode } : {}),
          }
        : undefined;
    const previewFeatures = new Map<string, AgentFeature>();
    for (const feature of this.orderedFeatures) {
      try {
        previewFeatures.set(feature.name, cloneFeatureForPreview(feature));
      } catch {
        previewFeatures.set(feature.name, feature);
      }
    }
    const previewAgent = this.createPreviewFacade(scratch, previewFeatures);
    const hooks = this.hooksRegistry
      .get(CoreLifecycle.ContextConstruct)
      .filter((hook) => hook.enabled);
    for (const hook of orderHooks(hooks)) {
      const previewFeature = previewFeatures.get(hook.feature.name) ?? hook.feature;
      const method = (previewFeature as unknown as Record<string, unknown>)[hook.methodName];
      if (typeof method !== 'function') continue;
      const before = scratch.toJSON();
      const window = createContextWriteWindow();
      const featureContext = this.bindHookContext(
        hook,
        {
          context: scratch,
          agent: previewAgent,
          ...(continuity !== undefined ? { continuity } : {}),
        },
        scratch,
        window.guard,
      );
      try {
        await this.invokeWithWriteWindow(window, () =>
          runWithLogScope(
            {
              feature: hook.feature.name,
              lifecycle: CoreLifecycle.ContextConstruct,
              hookMethod: hook.methodName,
              hookKind: hook.kind,
              namespace: 'thread.host.hook',
              tags: [`feature:${hook.feature.name}`, 'hook:ContextConstruct', 'preview'],
            },
            () => (method as (this: unknown, ctx: unknown) => unknown).call(previewFeature, featureContext),
          ),
        );
      } catch (error) {
        scratch.restore(before);
        this.logger.warn('context construct preview hook failed', {
          feature: hook.feature.name,
          lifecycle: CoreLifecycle.ContextConstruct,
          method: hook.methodName,
          message: errorMessage(error),
        });
      }
    }

    let messages = scratch.getAll();
    const baselineIntact = messages.length >= baseline.length
      && baseline.every((message, index) => stableStringify(messages[index]) === stableStringify(message));
    if (!baselineIntact) {
      this.logger.warn('context construct preview attempted to modify base prefix; baseline kept', {
        threadId: this.threadId,
        sessionId,
      });
      messages = baseline.map((message) => ({ ...message }));
    }

    const existingIds = new Set(
      projectContextBlocks(prefix).blocks.map((block) => block.blockId),
    );
    const contributions: ThreadHostBaseContribution[] = [];
    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index]!;
      const source = typeof message.source === 'string' && message.source.trim().length > 0
        ? message.source.trim()
        : 'host-system';
      const hash = sha256Prefixed(message).slice('sha256:'.length, 'sha256:'.length + 16);
      const blockId = `base:${index}:${hash}`;
      const blockMessage = messageToBlockMessage(message);
      const kind = roleBlockKind(message.role);
      const exists = existingIds.has(blockId);
      const newBlock: NewContextBlockInput | undefined = exists
        ? undefined
        : {
            blockId,
            producer: source,
            kind,
            derivedFrom: [],
            message: blockMessage,
          };
      contributions.push(Object.freeze({
        blockId,
        producer: source,
        kind,
        message: blockMessage,
        exists,
        ...(newBlock ? { newBlock } : {}),
      }));
    }
    const orderedBlockIds = contributions.map((contribution) => contribution.blockId);
    return Object.freeze({
      threadId: this.threadId,
      fromSessionId,
      sessionId,
      mode,
      systemMessage,
      contributions: Object.freeze(contributions),
      orderedBlockIds: Object.freeze(orderedBlockIds),
      newBlocks: Object.freeze(
        contributions
          .map((contribution) => contribution.newBlock)
          .filter((block): block is NewContextBlockInput => block !== undefined),
      ),
    });
  }

  /** Capability 清单快照（宿主命令/技能菜单消费；与 BasicAgent 同签名）。 */
  async getCapabilitySnapshot(
    filter?: { readonly entryPoint?: CapabilityEntryPoint },
  ): Promise<CapabilitySnapshot[]> {
    this.ensureNotDisposed();
    return this.capabilities.list(filter);
  }

  /** 调用已注册 capability 命令（与 BasicAgent 同语义的 entryPoints 契约检查）。 */
  async invokeCapability(
    ref: string,
    args: Record<string, unknown>,
    entryPoint: CapabilityEntryPoint,
    opts?: { readonly timeoutMs?: number },
  ): Promise<CapabilityInvokeResult> {
    this.ensureNotDisposed();
    if (this.transitioning) {
      throw new ThreadHostError(
        'host_busy',
        'ThreadHost cannot invoke a capability while a session transition is in progress',
        { operation: 'invoke-capability', ref, sessionId: this._sessionId, generation: this.generation },
      );
    }
    const capabilityLogger = createLogger('capability', { agentId: this.agentId });
    const capabilityContext: CapabilityContext = {
      agentId: this.agentId,
      getFeature: <T extends AgentFeature>(name: string): T | undefined =>
        this.features.get(name) as T | undefined,
      logger: capabilityLogger,
    };
    const startedAt = this.now();
    const result = await this.capabilities.invoke(
      ref,
      {
        args,
        entryPoint,
        ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      },
      capabilityContext,
    );
    const base = {
      ref,
      entryPoint,
      durationMs: this.now() - startedAt,
      argKeys: Object.keys(args ?? {}),
    };
    if (result.ok) {
      capabilityLogger.info('capability invoked', base);
      if (entryPoint === 'feature' && this.capabilities.kindOf(ref) === 'prompt') {
        await this.dispatchTurnActivations([ref]);
      }
    } else if (result.code === 'not_found' || result.code === 'entry_point_denied') {
      capabilityLogger.warn('capability invoke rejected', { ...base, code: result.code, message: result.message });
    } else {
      capabilityLogger.error('capability invoke failed', { ...base, code: result.code, message: result.message });
    }
    return result;
  }

  /**
   * 把随输入/调用流动的能力激活通知派发给所属 Feature（onCapabilityActivations）。
   *
   * refs 按注册归属去重分组；每个 Feature 获得本次调用专属的受控可写 Context
   * 视图，调用结束即撤销。单个 Feature 失败只回滚它本次产生的贡献并记日志，不
   * 阻断其余派发。成功追加进入 pendingContributions，由后续 flush 落块。
   */
  async dispatchTurnActivations(refs: readonly string[]): Promise<void> {
    this.ensureNotDisposed();
    await this.dispatchFeatureActivations(refs, 'turn-activation');
  }

  /**
   * 运行中插话/步边界元数据派发入口（与 BasicAgent 的 dispatchTurnMetadata 同形）。
   *
   * 消费入口互斥：call 边界的 metadata 只经 CallStartContext.metadata 交 Feature
   * 自取（本方法不会在 runInput 的 call 边界自动调用），消费方不会重复收到。
   */
  async dispatchTurnMetadata(metadata: Record<string, unknown>): Promise<void> {
    this.ensureNotDisposed();
    if (!isRecord(metadata)) return;
    const metadataLogger = createLogger('turn-metadata', { agentId: this.agentId });
    for (const [key, value] of Object.entries(metadata)) {
      if (key === THREAD_INPUT_ACTIVATIONS_METADATA_KEY) continue;
      const feature = this.features.get(key);
      if (!feature || typeof (feature as unknown as { onTurnMetadata?: unknown }).onTurnMetadata !== 'function') {
        metadataLogger.warn('turn metadata dropped (no owning feature handler)', { key });
        continue;
      }
      const window = createContextWriteWindow();
      const context = withMessageSource(
        createGuardedContextView(this.context, window.guard),
        feature.name,
      );
      try {
        await this.invokeWithWriteWindow(window, () =>
          runWithLogScope(
            {
              feature: feature.name,
              namespace: 'thread.host.turn-metadata',
              tags: [`feature:${feature.name}`, 'turn-metadata'],
            },
            () =>
              (feature as unknown as {
                onTurnMetadata(value: unknown, ctx: { context: Context; agent: unknown }): Promise<void> | void;
              }).onTurnMetadata(value, { context, agent: this.facade }),
          ),
        );
        this.captureWorkingContributions();
        metadataLogger.info('turn metadata dispatched', { key });
      } catch (error) {
        this.restoreWorkingContext([...this.committedSurfaceMessages, ...this.pendingContributions]);
        metadataLogger.error('turn metadata dispatch failed', {
          key,
          error: errorMessage(error),
        });
      }
    }
  }

  /**
   * 工具模板/工具面板窄查询：工具名、摘要、参数 schema、规范化 render 配置、
   * 来源与启停态；不暴露 execute 函数。
   */
  getToolSnapshot(): readonly ThreadHostToolSnapshotEntry[] {
    return Object.freeze(this.tools.getEntries().map((entry) => {
      const tool = entry.tool;
      const renderConfig = getToolRenderConfig(tool.name, tool.render);
      const callIsInline = typeof tool.render?.call === 'object' && tool.render.call !== null;
      const resultIsInline = typeof tool.render?.result === 'object' && tool.render.result !== null;
      const callName = typeof renderConfig.call === 'string' ? renderConfig.call : 'json';
      const resultName = typeof renderConfig.result === 'string' ? renderConfig.result : 'json';
      return Object.freeze({
        name: tool.name,
        description: tool.description,
        ...(tool.parameters !== undefined
          ? { parameters: structuredCloneSafe(tool.parameters) as Record<string, unknown> }
          : {}),
        render: Object.freeze({
          call: callIsInline ? '__inline__' : callName,
          result: resultIsInline ? '__inline__' : resultName,
          ...(callIsInline ? { inlineCall: tool.render!.call as InlineRenderTemplate } : {}),
          ...(resultIsInline ? { inlineResult: tool.render!.result as InlineRenderTemplate } : {}),
        }),
        ...(tool.executionMode !== undefined ? { executionMode: tool.executionMode } : {}),
        parallelizable: tool.parallelizable === true,
        rewritable: tool.rewritable === true,
        ...(tool.timeout !== undefined ? { timeout: { ...tool.timeout } } : {}),
        source: entry.source ?? null,
        state: entry.state,
        enabled: entry.enabled,
      });
    }));
  }

  /**
   * 工具模板加载窄查询：Feature 包资源根与模板名 → 根内相对路径。
   * 与 0.2.x Viewer 注册的资源条目形状一致，供宿主把模板映射为可加载 URL。
   */
  getTemplateSnapshot(): ThreadHostTemplateSnapshot {
    const resourceRoots: string[] = [];
    const resourceRootIds = new Map<string, number>();
    const entries: Record<string, ThreadHostTemplateEntry> = {};
    for (const feature of this.orderedFeatures) {
      let packageInfo: PackageInfo | null;
      try {
        packageInfo = feature.getPackageInfo?.() ?? getPackageInfoFromSource(feature.source);
      } catch {
        packageInfo = null;
      }
      if (!packageInfo) continue;
      let rootAbs: string;
      try {
        rootAbs = realpathSync(packageInfo.root);
      } catch {
        continue;
      }
      let rootId = resourceRootIds.get(rootAbs);
      if (rootId === undefined) {
        rootId = resourceRoots.length;
        resourceRoots.push(rootAbs);
        resourceRootIds.set(rootAbs, rootId);
      }
      let templateNames: string[];
      try {
        templateNames = feature.getTemplateNames?.() ?? [];
      } catch {
        templateNames = [];
      }
      for (const templateName of templateNames) {
        const candidates = [
          join(rootAbs, 'dist', 'templates', `${templateName}.render.js`),
          join(rootAbs, 'dist', 'features', feature.name, 'templates', `${templateName}.render.js`),
        ];
        const templatePath = candidates.find((candidate) => existsSync(candidate));
        if (!templatePath) continue;
        try {
          entries[templateName] = Object.freeze({
            root: rootId,
            rel: relative(rootAbs, realpathSync(templatePath)).split(sep).join('/'),
          });
        } catch {
          // 模板文件不可解析时跳过该条目，由宿主显式告警；不伪造模板路径。
        }
      }
    }
    return Object.freeze({
      resourceRoots: Object.freeze([...resourceRoots]),
      entries: Object.freeze(entries),
    });
  }

  /** 观测窄查询：已注册 Hook 生命周期快照（含启用态、角色、来源）。 */
  getHookSnapshot(): readonly HookLifecycleSnapshot[] {
    return Object.freeze(this.hooksRegistry.getSnapshot());
  }

  /** 观测窄查询：Feature / Hook / 工具面板快照（与 `HookInspectorSnapshot` 同形）。 */
  getHookInspectorSnapshot(): HookInspectorSnapshot {
    const hookGroups = this.hooksRegistry.getSnapshot();
    const hookCountByFeature = new Map<string, number>();
    for (const group of hookGroups) {
      for (const entry of group.entries) {
        hookCountByFeature.set(
          entry.featureName,
          (hookCountByFeature.get(entry.featureName) ?? 0) + 1,
        );
      }
    }
    type ToolInspectorEntry = FeatureInspectorSnapshot['tools'][number];
    const toolsBySource = new Map<string, ToolInspectorEntry[]>();
    for (const entry of this.tools.getEntries()) {
      const sourceKey = entry.source ?? '__no_source__';
      const list = toolsBySource.get(sourceKey) ?? [];
      const renderCall = typeof entry.tool.render?.call === 'string'
        ? entry.tool.render.call
        : entry.tool.render?.call
          ? 'inline'
          : undefined;
      const renderResult = typeof entry.tool.render?.result === 'string'
        ? entry.tool.render.result
        : entry.tool.render?.result
          ? 'inline'
          : undefined;
      list.push({
        name: entry.tool.name,
        description: summarizeToolDescription(entry.tool.description),
        state: entry.state,
        enabled: entry.enabled,
        ...(renderCall !== undefined ? { renderCall } : {}),
        ...(renderResult !== undefined ? { renderResult } : {}),
        ...(entry.tool.parameters !== undefined
          ? { parameters: structuredCloneSafe(entry.tool.parameters) as Record<string, unknown> }
          : {}),
      });
      toolsBySource.set(sourceKey, list);
    }
    const features: FeatureInspectorSnapshot[] = this.orderedFeatures.map((feature) => {
      const tools = toolsBySource.get(feature.name) ?? [];
      const activeToolCount = tools.filter((tool) => tool.state !== 'superseded').length;
      const enabledToolCount = tools.filter((tool) => tool.state === 'enabled').length;
      const disabledToolCount = tools.filter((tool) => tool.state === 'disabled').length;
      const removedToolCount = tools.filter((tool) => tool.state === 'removed').length;
      const status: FeatureInspectorSnapshot['status'] =
        activeToolCount === 0
          ? 'enabled'
          : removedToolCount === activeToolCount
            ? 'removed'
            : disabledToolCount === activeToolCount
              ? 'disabled'
              : enabledToolCount === activeToolCount
                ? 'enabled'
                : 'partial';
      return {
        name: feature.name,
        enabled: status === 'enabled',
        status,
        hookCount: hookCountByFeature.get(feature.name) ?? 0,
        toolCount: tools.length,
        enabledToolCount,
        ...(typeof feature.source === 'string' ? { source: feature.source } : {}),
        ...(typeof feature.description === 'string' ? { description: feature.description } : {}),
        tools,
      };
    });
    const featureNames = new Set(this.features.keys());
    const standaloneTools: NonNullable<HookInspectorSnapshot['standaloneTools']> = [];
    for (const [sourceKey, tools] of toolsBySource) {
      if (featureNames.has(sourceKey)) continue;
      for (const tool of tools) {
        standaloneTools.push({
          ...tool,
          ...(sourceKey !== '__no_source__' ? { source: sourceKey } : {}),
        });
      }
    }
    return {
      lifecycleOrder: hookGroups.map((group) => group.lifecycle),
      features,
      hooks: hookGroups,
      ...(standaloneTools.length > 0 ? { standaloneTools } : {}),
    };
  }

  /** 观测窄查询：当前上下文计量、用量、执行状态与模型元数据概览。 */
  getOverviewSnapshot(): AgentOverviewSnapshot {
    const messages = this.context.getAll();
    const contextChars = messages.reduce((sum, message) => {
      const contentLength = typeof message.content === 'string' ? message.content.length : 0;
      const reasoningLength = typeof message.reasoning === 'string' ? message.reasoning.length : 0;
      const thinkingLength = Array.isArray(message.thinkingBlocks)
        ? message.thinkingBlocks.reduce(
            (blockSum, block) => blockSum + ((block as { thinking?: string }).thinking?.length ?? 0),
            0,
          )
        : 0;
      const toolCallLength = Array.isArray(message.toolCalls)
        ? JSON.stringify(message.toolCalls).length
        : 0;
      return sum + contentLength + reasoningLength + thinkingLength + toolCallLength;
    }, 0);
    const toolCallCount = messages.reduce(
      (sum, message) => sum + (message.toolCalls?.length ?? 0),
      0,
    );
    const turnCount = messages.reduce(
      (maxTurn, message) => Math.max(maxTurn, typeof message.turn === 'number' ? message.turn + 1 : maxTurn),
      0,
    );
    const meta = this.getModelControl().getLLMMeta();
    return {
      updatedAt: this.now(),
      context: {
        messageCount: messages.length,
        charCount: contextChars,
        toolCallCount,
        turnCount,
      },
      usageStats: this.usageStats.toSnapshot(),
      runtime: this.readExecutionStatus(),
      ...(meta.modelRevision !== undefined ? { modelRevision: meta.modelRevision } : {}),
      ...(meta.provider !== undefined ? { provider: meta.provider } : {}),
      ...(meta.modelName !== undefined ? { modelName: meta.modelName } : {}),
      ...(meta.presetName !== undefined ? { presetName: meta.presetName } : {}),
      ...(meta.thinkingEffort !== undefined ? { thinkingEffort: meta.thinkingEffort } : {}),
      ...(meta.contextLength !== undefined ? { contextLength: meta.contextLength } : {}),
      ...(meta.compressRatio !== undefined ? { compressRatio: meta.compressRatio } : {}),
    };
  }

  async acceptInput(
    input: string,
    options: ThreadHostInputOptions = {},
  ): Promise<ThreadHostAcceptInputResult> {
    this.ensureConsumable();
    if (typeof input !== 'string') {
      throw new ThreadHostError('invalid_options', 'acceptInput requires string input');
    }
    const inputId =
      options.inputId ??
      this.makeId('input');
    const split = splitInputMetadata(options.metadata);
    const activations = mergeActivationRefs(
      split.activations,
      normalizeActivationRefs(options.activations),
    );
    const storedMetadata = {
      ...(split.metadata ?? {}),
      ...(activations !== undefined ? { [THREAD_INPUT_ACTIVATIONS_METADATA_KEY]: activations } : {}),
    };
    const meta = this.nextMeta('input.accept');
    const payload: InputAcceptedPayload = {
      inputId,
      text: input,
      ...(Object.keys(storedMetadata).length > 0 ? { metadata: storedMetadata } : {}),
      ...(options.turnKind !== undefined ? { turnKind: options.turnKind } : {}),
    };

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const prefix = await this.store.readCommittedPrefix(this.threadId);
      const existing = this.findAcceptedInput(prefix, inputId);
      if (existing) {
        const duplicate = this.duplicateAcceptedInputResult(existing, prefix, inputId, input);
        if (duplicate) return duplicate;
        return {
          status: 'rejected',
          reason: 'input_conflict',
          message: `input "${inputId}" already has different content in this thread`,
        };
      }
      const result = await this.store.commit({
        threadId: this.threadId,
        expectedPosition: prefix.length + 1,
        expectedGeneration: this.generation,
        idempotencyKey: meta.idempotencyKey,
        eventId: meta.eventId,
        cause: meta.cause,
        kind: 'input.accepted',
        payload,
      } as ThreadEventCommitRequest);
      if (result.status === 'committed' || result.status === 'duplicate') {
        if (result.status === 'duplicate') {
          const duplicate = this.duplicateAcceptedInputResult(
            result.fact,
            prefix,
            inputId,
            input,
          );
          if (duplicate) return duplicate;
          return {
            status: 'rejected',
            reason: 'idempotency_conflict',
            message: `input "${inputId}" duplicate fact has different content`,
          };
        }
        this.notifyInputsChanged('accepted', inputId);
        return {
          status: 'accepted',
          inputId,
          fact: result.fact,
          projection: result.projection,
          receipt: createInputReceipt(result.fact),
        };
      }
      if (result.reason === 'out_of_order') continue;
      if (result.reason === 'input_conflict') {
        const nextPrefix = await this.store.readCommittedPrefix(this.threadId);
        const existingFact = this.findAcceptedInput(nextPrefix, inputId);
        if (existingFact) {
          const duplicate = this.duplicateAcceptedInputResult(
            existingFact,
            nextPrefix,
            inputId,
            input,
          );
          if (duplicate) return duplicate;
          return {
            status: 'rejected',
            reason: 'input_conflict',
            message: `input "${inputId}" already has different content in this thread`,
          };
        }
      }
      return { status: 'rejected', reason: result.reason, message: result.message };
    }
    return {
      status: 'rejected',
      reason: 'out_of_order',
      message: `input "${inputId}" acceptance did not settle after retries`,
    };
  }

  /**
   * 兼容入口：输入正文在接纳时已进入 `input.accepted` 事实，重启/接续/恢复
   * 后无需再由宿主内存补齐。此处仅校验账本中的正文并返回同一回执，不追加
   * 第二份接纳事实；正文不一致时返回 `input_conflict`。
   */
  async adoptPendingInput(
    input: ThreadHostPendingInputAdoption,
  ): Promise<ThreadHostAdoptPendingInputResult> {
    this.ensureConsumable();
    if (!isRecord(input) || typeof input.inputId !== 'string' || input.inputId.trim().length === 0) {
      throw new ThreadHostError('invalid_options', 'adoptPendingInput requires a non-empty inputId');
    }
    if (typeof input.text !== 'string') {
      throw new ThreadHostError('invalid_options', 'adoptPendingInput requires string text');
    }
    const prefix = await this.store.readCommittedPrefix(this.threadId);
    if (prefix.length === 0) {
      return {
        status: 'rejected',
        reason: 'missing_thread',
        message: `thread "${this.threadId}" has no committed thread.created fact`,
      };
    }
    const projection = rebuildFrameworkControlProjection(prefix);
    if (!projection.pendingInputIds.includes(input.inputId)) {
      return {
        status: 'rejected',
        reason: 'input_not_pending',
        message: `input "${input.inputId}" is not pending in thread "${this.threadId}"`,
      };
    }
    const fact = this.findAcceptedInput(prefix, input.inputId);
    if (!fact) {
      return {
        status: 'rejected',
        reason: 'input_not_pending',
        message: `input "${input.inputId}" has no committed acceptance fact`,
      };
    }
    const accepted = fact.payload as InputAcceptedPayload;
    if (accepted.text !== input.text) {
      return {
        status: 'rejected',
        reason: 'input_conflict',
        message: `input "${input.inputId}" already has different committed content in this thread`,
      };
    }
    return {
      status: 'adopted',
      inputId: input.inputId,
      fact,
      projection,
      receipt: createInputReceipt(fact),
    };
  }

  private findAcceptedInput(
    prefix: readonly EventEnvelope[],
    inputId: string,
  ): EventEnvelope | undefined {
    return prefix.find(
      (candidate) =>
        candidate.kind === 'input.accepted'
        && (candidate.payload as InputAcceptedPayload).inputId === inputId,
    );
  }

  private duplicateAcceptedInputResult(
    fact: EventEnvelope,
    prefix: readonly EventEnvelope[],
    inputId: string,
    input: string,
  ): ThreadHostAcceptInputResult | null {
    if (fact.kind !== 'input.accepted') return null;
    const accepted = fact.payload as InputAcceptedPayload;
    if (accepted.text !== input) return null;
    return {
      status: 'duplicate',
      inputId,
      fact,
      projection: rebuildFrameworkControlProjection(prefix),
      receipt: createInputReceipt(fact),
    };
  }

  private async withExecutionGuard<T>(operation: string, fn: () => Promise<T>): Promise<T> {
    this.ensureConsumable();
    if (this.transitioning) {
      throw new ThreadHostError(
        'host_busy',
        'ThreadHost cannot start a call while a session transition is in progress',
        { operation, sessionId: this._sessionId, generation: this.generation },
      );
    }
    this.executingDepth += 1;
    try {
      return await fn();
    } finally {
      this.executingDepth -= 1;
    }
  }

  private ensureConsumable(): void {
    this.ensureNotDisposed();
    if (this.consumptionClosed) {
      throw new ThreadHostError(
        'consumption_closed',
        `ThreadHost consumption is closed after a failed session transition: ${this.consumptionClosed.message}`,
        {
          reason: this.consumptionClosed.reason,
          sessionId: this._sessionId,
          generation: this.generation,
        },
      );
    }
  }

  private async validateSessionTransition(
    toSessionId: SessionId,
  ): Promise<{ readonly reason: ThreadEventRejectionReason; readonly message: string } | null> {
    let projection: Awaited<ReturnType<ThreadEventStore['readProjection']>>;
    try {
      projection = await this.store.readProjection(this.threadId);
    } catch (error) {
      if (error instanceof ThreadOwnedValidationError) {
        return { reason: error.reason, message: error.message };
      }
      return {
        reason: 'missing_thread',
        message: `thread "${this.threadId}" projection could not be read: ${errorMessage(error)}`,
      };
    }
    if (projection.deleted) {
      return {
        reason: 'thread_deleted',
        message: `thread "${this.threadId}" is deleted`,
      };
    }
    if (projection.archived) {
      return {
        reason: 'thread_archived',
        message: `thread "${this.threadId}" is archived`,
      };
    }
    if (projection.runtimeGeneration !== this.generation) {
      return {
        reason: 'stale_generation',
        message: `runtime generation ${this.generation} is not the current generation ${projection.runtimeGeneration}`,
      };
    }
    if (projection.runtimeStatus !== 'running') {
      return {
        reason: 'runtime_not_running',
        message: `thread "${this.threadId}" runtime is stopped`,
      };
    }
    if (projection.headFrozen) {
      return {
        reason: 'succession_active',
        message: `thread "${this.threadId}" head is frozen by an active succession`,
      };
    }
    if (projection.headSessionId !== toSessionId) {
      return {
        reason: 'session_not_authority',
        message: `session "${toSessionId}" is not the authoritative head "${projection.headSessionId}"`,
      };
    }
    if (
      this._sessionId !== toSessionId
      && !projection.historicalSessionIds.includes(this._sessionId)
    ) {
      return {
        reason: 'session_not_authority',
        message: `session "${this._sessionId}" is not a historical predecessor of head "${toSessionId}"`,
      };
    }
    return null;
  }

  private captureTransitionSnapshot(): ThreadHostSessionTransitionSnapshot {
    return {
      sessionId: this._sessionId,
      runtime: this._runtime,
      composition: this._composition,
      runtimeInstanceId: this.runtimeInstanceId,
      context: this.context,
      contextView: this.contextView,
      committedSurfaceMessages: this.committedSurfaceMessages,
      pendingContributions: this.pendingContributions,
      contextConstructed: this.contextConstructed,
      sessionContinuity: this.sessionContinuity,
      callCounter: this.callCounter,
      turnCounter: this.turnCounter,
      currentTurnId: this.currentTurnId,
      usageStats: this.usageStats,
      lastCallOutcome: this.lastCallOutcome,
      executionStatus: this.executionStatus,
      pendingToolDeliveries: new Map(this.pendingToolDeliveries),
      activeTurnController: this.activeTurnController,
      activeTurnCause: this.activeTurnCause,
      lastSessionBindingValue: this.lastSessionBindingValue,
      sessionTransitionContinuity: this.sessionTransitionContinuity,
      consumptionClosed: this.consumptionClosed,
    };
  }

  private restoreTransitionSnapshot(snapshot: ThreadHostSessionTransitionSnapshot): void {
    this._sessionId = snapshot.sessionId;
    this._runtime = snapshot.runtime;
    this._composition = snapshot.composition;
    this.runtimeInstanceId = snapshot.runtimeInstanceId;
    this.context = snapshot.context;
    this.contextView = snapshot.contextView;
    this.committedSurfaceMessages = snapshot.committedSurfaceMessages;
    this.pendingContributions = snapshot.pendingContributions;
    this.contextConstructed = snapshot.contextConstructed;
    this.sessionContinuity = snapshot.sessionContinuity;
    this.callCounter = snapshot.callCounter;
    this.turnCounter = snapshot.turnCounter;
    this.currentTurnId = snapshot.currentTurnId;
    this.usageStats = snapshot.usageStats;
    this.lastCallOutcome = snapshot.lastCallOutcome;
    this.executionStatus = snapshot.executionStatus;
    this.pendingToolDeliveries.clear();
    for (const [key, value] of snapshot.pendingToolDeliveries) {
      this.pendingToolDeliveries.set(key, value);
    }
    this.activeTurnController = snapshot.activeTurnController;
    this.activeTurnCause = snapshot.activeTurnCause;
    this.lastSessionBindingValue = snapshot.lastSessionBindingValue;
    this.sessionTransitionContinuity = snapshot.sessionTransitionContinuity;
    this.consumptionClosed = snapshot.consumptionClosed;
    this.facade.resetSessionState();
  }

  private applySessionBinding(toSessionId: SessionId, fromSessionId: SessionId, mode: string | null): void {
    this._sessionId = toSessionId;
    this.sessionTransitionContinuity = true;
    this._runtime = new ThreadRuntime({
      store: this.store,
      threadId: this.threadId,
      sessionId: toSessionId,
      generation: this.generation,
      ...(this.options.runtimeBarrier ? { runtimeBarrier: this.options.runtimeBarrier } : {}),
    } satisfies ThreadRuntimeOptions);
    this._composition = new ThreadFeatureComposition({
      store: this.store,
      threadId: this.threadId,
      sessionId: toSessionId,
      generation: this.generation,
    });
    this.runtimeInstanceId = `${this.threadId}:${toSessionId}:${this.generation}`;
    this.context = new Context();
    this.contextView = createReadOnlyContextView(this.context);
    this.committedSurfaceMessages = [];
    this.pendingContributions = [];
    this.contextConstructed = false;
    this.sessionContinuity = {
      kind: 'continuity-import',
      sourceSessionId: fromSessionId,
      ...(mode !== null ? { mode } : {}),
    };
    this.callCounter = 0;
    this.turnCounter = 0;
    this.currentTurnId = null;
    this.usageStats = new UsageStats();
    this.lastCallOutcome = null;
    this.pendingToolDeliveries.clear();
    this.executionStatus = new ExecutionStatusTracker(
      () => this.publishExecutionStatusToObserver(),
      (turnId, outcome) => this.publishExecutionFinishToObserver(turnId, outcome),
    );
    this.activeTurnController = null;
    this.activeTurnCause = null;
    this.consumptionClosed = null;
    this.facade.resetSessionState();
  }

  private async notifySessionBound(binding: ThreadHostSessionBinding): Promise<void> {
    const handler = this.options.onSessionBound;
    if (typeof handler !== 'function') return;
    const key = `${binding.fromSessionId}->${binding.toSessionId}@${binding.generation}:${binding.mode ?? ''}`;
    if (this.lastNotifiedSessionBindingKey === key) return;
    try {
      await handler({ ...binding });
      this.lastNotifiedSessionBindingKey = key;
    } catch (error) {
      this.logger.warn('onSessionBound callback failed', {
        ...binding,
        message: errorMessage(error),
      });
    }
  }

  private createPreviewFacade(
    previewContext: Context,
    previewFeatures: Map<string, AgentFeature>,
  ): ThreadHostAgentFacade {
    const facade = this.facade;
    return new Proxy(facade, {
      get(target, property) {
        if (property === '_callIndex') return -1;
        if (property === 'getContext') {
          return () => createReadOnlyContextView(previewContext);
        }
        if (property === 'getFeature') {
          return <T extends AgentFeature>(name: string): T | undefined =>
            previewFeatures.get(name) as T | undefined;
        }
        if (property === 'registerPendingWorkProvider') {
          return () => () => undefined;
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as ThreadHostAgentFacade;
  }

  /**
   * 在受控写入窗口内执行 Feature 回调：同步返回时窗口在调用栈内立即撤销
   * （阻止同 tick 的未等待微任务晚写），返回 Promise 时保持到 Promise 落定，
   * 保证正常 `await` 注入可用。
   */
  private async invokeWithWriteWindow<T>(
    window: { revoke(): void },
    invoke: () => T | Promise<T>,
  ): Promise<T> {
    try {
      const result = invoke();
      if (
        result !== null
        && (typeof result === 'object' || typeof result === 'function')
        && typeof (result as { then?: unknown }).then === 'function'
      ) {
        return await (result as Promise<T>);
      }
      return result as T;
    } finally {
      window.revoke();
    }
  }

  private async dispatchFeatureActivations(
    refs: readonly string[] | undefined,
    source: string,
  ): Promise<void> {
    if (!Array.isArray(refs) || refs.length === 0) return;
    const activationLogger = createLogger('capability', { agentId: this.agentId });
    const byFeature = new Map<string, string[]>();
    const unknown: string[] = [];
    for (const ref of refs) {
      if (typeof ref !== 'string' || ref.length === 0) continue;
      const owner = this.capabilities.ownerOf(ref);
      if (!owner) {
        unknown.push(ref);
        continue;
      }
      const group = byFeature.get(owner) ?? [];
      if (!group.includes(ref)) group.push(ref);
      byFeature.set(owner, group);
    }
    if (unknown.length > 0) {
      activationLogger.warn('turn activations ignored (refs not registered)', { refs: unknown, source });
    }
    for (const [featureName, groupRefs] of byFeature) {
      const feature = this.features.get(featureName) as
        | (AgentFeature & {
            onCapabilityActivations?: (
              refs: string[],
              ctx: { context: Context },
            ) => Promise<void> | void;
          })
        | undefined;
      if (!feature || typeof feature.onCapabilityActivations !== 'function') continue;
      const window = createContextWriteWindow();
      const context = withMessageSource(
        createGuardedContextView(this.context, window.guard),
        feature.name,
      );
      try {
        await this.invokeWithWriteWindow(window, () =>
          runWithLogScope(
            {
              feature: featureName,
              namespace: 'thread.host.activation',
              tags: [`feature:${featureName}`, 'turn-activation'],
            },
            () => feature.onCapabilityActivations!(groupRefs, { context }),
          ),
        );
        this.captureWorkingContributions();
        activationLogger.info('turn activations dispatched', {
          feature: featureName,
          refs: groupRefs,
          source,
        });
      } catch (error) {
        this.restoreWorkingContext([...this.committedSurfaceMessages, ...this.pendingContributions]);
        activationLogger.error('turn activation dispatch failed', {
          feature: featureName,
          refs: groupRefs,
          source,
          error: errorMessage(error),
        });
      }
    }
  }

  async runCall(
    input: string,
    options: ThreadHostRunOptions = {},
  ): Promise<ThreadHostCallOutcome> {
    return this.withExecutionGuard('run-call', async () => {
      const startedAt = this.now();
      const projection = await this.store.readProjection(this.threadId);
      const authority = this.authorityRejection(projection);
      if (authority) {
        return this.rejectedOutcome(authority.reason, authority.message, startedAt, null);
      }
      const accepted = await this.acceptInput(input, options);
      if (accepted.status === 'rejected') {
        return this.rejectedOutcome(accepted.reason, accepted.message, startedAt, null);
      }
      return this.runInput(accepted.inputId, options);
    });
  }

  async runNextInput(
    options: ThreadHostRunOptions = {},
  ): Promise<ThreadHostCallOutcome> {
    return this.withExecutionGuard('run-next-input', async () => {
      const projection = await this.store.readProjection(this.threadId);
      const authority = this.authorityRejection(projection);
      if (authority) {
        return this.rejectedOutcome(authority.reason, authority.message, this.now(), null);
      }
      const next = projection.pendingInputIds[0];
      if (!next) {
        return this.rejectedOutcome('input_not_pending', 'thread has no pending input', this.now(), null);
      }
      return this.runInput(next, options);
    });
  }

  async runPendingInputs(
    options: ThreadHostRunOptions & { readonly max?: number } = {},
  ): Promise<ThreadHostCallOutcome[]> {
    return this.withExecutionGuard('run-pending-inputs', async () => {
      const outcomes: ThreadHostCallOutcome[] = [];
      const limit = options.max ?? Number.MAX_SAFE_INTEGER;
      while (outcomes.length < limit) {
        const projection = await this.store.readProjection(this.threadId);
        if (projection.pendingInputIds.length === 0) break;
        const outcome = await this.runNextInput(options);
        outcomes.push(outcome);
        if (outcome.status === 'rejected' || outcome.status === 'error') break;
      }
      return outcomes;
    });
  }

  async runInput(
    inputId: string,
    options: ThreadHostRunOptions = {},
  ): Promise<ThreadHostCallOutcome> {
    return this.withExecutionGuard('run-input', async () => {
      const startedAt = this.now();
      if (!this.llm) {
        throw new ThreadHostError(
          'invalid_options',
          'ThreadHost.runInput requires an LLMClient (options.llm or options.config.llm)',
        );
      }
    const projection = await this.store.readProjection(this.threadId);
    const authority = this.authorityRejection(projection);
    if (authority) {
      return this.rejectedOutcome(authority.reason, authority.message, startedAt, inputId);
    }
    if (!projection.pendingInputIds.includes(inputId)) {
      return this.rejectedOutcome(
        'input_not_pending',
        `input "${inputId}" is not pending in thread "${this.threadId}"`,
        startedAt,
        inputId,
      );
    }
    const prefix = await this.store.readCommittedPrefix(this.threadId);
    const acceptedFact = this.findAcceptedInput(prefix, inputId);
    const accepted = acceptedFact?.payload as InputAcceptedPayload | undefined;
    if (!accepted || typeof accepted.text !== 'string') {
      return this.rejectedOutcome(
        'input_not_pending',
        `input "${inputId}" has no committed body in thread "${this.threadId}"`,
        startedAt,
        inputId,
      );
    }
    const pending: ThreadHostPendingInput = {
      inputId,
      text: accepted.text,
      ...(accepted.metadata !== undefined ? { metadata: { ...accepted.metadata } } : {}),
      ...(accepted.turnKind !== undefined ? { turnKind: accepted.turnKind } : {}),
      acceptedAt: this.now(),
    };
    const facts: EventEnvelope[] = [];
    const decisionIds: string[] = [];
    const toolCallIds: string[] = [];
    const callIndex = this.callCounter;
    const observation: RunObservationState = {
      throttle: { lastNotificationTime: 0, lastLLMPhase: null },
      started: false,
      finished: false,
      turnInterrupted: false,
    };
    const observe = (notification: Notification): void => {
      // 执行状态消费未节流原始序列（与 BasicAgent 的 beginSegment().observe 一致）
      observation.segment?.observe(notification);
      // onNotification 按 DebugHub 口径节流后投递
      if (passNotificationThrottle(notification, observation.throttle)) {
        this.deliverObserverNotification(notification);
      }
    };
    const turnAbort = this.beginTurnAbort(options.signal);
    const effectiveOptions: ThreadHostRunOptions = {
      ...options,
      signal: turnAbort.controller.signal,
    };
    try {
      const outcome = await runWithNotificationScope(
        this.agentId,
        () =>
          this.runInputScoped({
            inputId,
            pending,
            options: effectiveOptions,
            startedAt,
            prefix,
            facts,
            decisionIds,
            toolCallIds,
            callIndex,
            observation,
          }),
        observe,
      );
      this.usageStats.endCall(callIndex);
      // legacy 的 endCallUsage = endCall + pushOverviewSnapshot；thread-owned 的 loop
      // 直接调 endCall，call 结束的 overview 快照在这里推。
      this.pushOverviewSnapshot();
      this.lastCallOutcome = outcome;
      return outcome;
    } finally {
      this.endTurnAbort(turnAbort);
    }
    });
  }

  /** 创建当前轮 AbortController，并把外部 options.signal 合并进来。 */
  private beginTurnAbort(externalSignal?: AbortSignal): {
    readonly controller: AbortController;
    readonly detach: () => void;
  } {
    const controller = new AbortController();
    let detach: () => void = () => undefined;
    if (externalSignal) {
      const signal = externalSignal;
      if (signal.aborted) {
        controller.abort(signal.reason);
      } else {
        const onAbort = (): void => {
          controller.abort(signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        detach = () => {
          signal.removeEventListener('abort', onAbort);
        };
      }
    }
    this.activeTurnController = controller;
    this.activeTurnCause = null;
    return { controller, detach };
  }

  private endTurnAbort(turnAbort: {
    readonly controller: AbortController;
    readonly detach: () => void;
  }): void {
    turnAbort.detach();
    if (this.activeTurnController === turnAbort.controller) {
      this.activeTurnController = null;
      this.activeTurnCause = null;
    }
  }

  private async runInputScoped(input: {
    readonly inputId: string;
    readonly pending: ThreadHostPendingInput;
    readonly options: ThreadHostRunOptions;
    readonly startedAt: number;
    readonly prefix: readonly EventEnvelope[];
    readonly facts: EventEnvelope[];
    readonly decisionIds: string[];
    readonly toolCallIds: string[];
    readonly callIndex: number;
    readonly observation: RunObservationState;
  }): Promise<ThreadHostCallOutcome> {
    const {
      inputId,
      pending,
      options,
      startedAt,
      prefix,
      facts,
      decisionIds,
      toolCallIds,
      callIndex,
      observation,
    } = input;
    const pendingSplit = splitInputMetadata(pending.metadata);
    const optionsSplit = splitInputMetadata(options.metadata);
    const metadata = {
      ...(pendingSplit.metadata ?? {}),
      ...(optionsSplit.metadata ?? {}),
    };
    const activations = mergeActivationRefs(
      pendingSplit.activations,
      optionsSplit.activations,
      normalizeActivationRefs(options.activations),
    );
    const source = readMetadataString(metadata, 'source');
    const sourceRef = readMetadataString(metadata, 'sourceRef');
    const images = readMetadataImages(metadata);
    const turnKind: TurnKind = options.turnKind ?? pending.turnKind ?? 'user';
    let turnId = '';
    // 步边界注入产生的消费身份（本回合 outcome 携带，见 executeCall）。
    const consumedInputIds: string[] = [];
    const consumedSourceRefs: string[] = [];

    try {
      // PreCallStart 准入 guard 先于任何 Call 生命周期副作用：拒绝时
      // 不消费输入、不写账本事实、不发 call.start / turn.started，输入保持 pending。
      const admission = await this.hooksRegistry.executeDecision(
        CoreLifecycle.PreCallStart,
        {
          input: pending.text,
          options: {
            kind: turnKind,
            ...(source !== undefined ? { source } : {}),
            ...(sourceRef !== undefined ? { sourceRef } : {}),
          } satisfies CallTurnOptions,
          ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
          agent: this.facade as unknown as PreCallStartContext['agent'],
        } satisfies PreCallStartContext,
      );
      if (normalizeDecision(admission) === Decision.Deny) {
        const reason =
          typeof admission === 'object' &&
          typeof admission.reason === 'string' &&
          admission.reason.length > 0
            ? admission.reason
            : 'input admission denied by PreCallStart hook';
        return this.rejectedOutcome(
          'admission_denied',
          reason,
          startedAt,
          inputId,
          { facts, decisionIds, toolCallIds },
          pickOutcomeExtras({
            ...(source !== undefined ? { source } : {}),
            ...(sourceRef !== undefined ? { sourceRef } : {}),
            pendingWakeups: this.collectPendingWakeups(),
          }),
        );
      }
      await this.repairOpenToolTail(facts);
      if (this.pendingContributions.length > 0) {
        await this.flushPendingContributions({ factSink: facts });
      }
      await this.ensureBaseContext(facts);
      await this.repairConsumedInputContributions(facts);
      await this.syncWorkingContext();
      this.callCounter += 1;
      this.turnCounter += 1;
      turnId = this.makeId('turn');
      this.currentTurnId = turnId;
      this.facade.setCurrentInput(pending.text);
      // 随本条输入流动的能力激活先于 CallStart 反向钩子与用户消息落位
      // （BasicAgent 同序）；贡献进入 pendingContributions，随后与 CallStart 贡献一并落块。
      if (activations !== undefined && activations.length > 0) {
        await this.dispatchFeatureActivations(activations, 'input-activation');
      }
      await this.dispatchObserveHooks(CoreLifecycle.CallStart, {
        input: pending.text,
        context: this.context,
        isFirstCall: callIndex === 0,
        agent: this.facade,
        ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
        turnKind,
      });
      let effectiveInput = this.facade.getCurrentInput();
      const existingInputBlock = this.findBlockInPrefix(prefix, `input:${inputId}`);
      if (existingInputBlock !== undefined) {
        effectiveInput =
          typeof existingInputBlock.message.content === 'string'
            ? existingInputBlock.message.content
            : effectiveInput;
        this.facade.setCurrentInput(effectiveInput);
      }
      await this.flushPendingContributions({
        idPrefix: `call-start:${inputId}`,
        factSink: facts,
        fallbackProducer: 'host-hook',
      });
      const consume = await this.runtime.consumeInput(inputId, this.nextMeta('input.consume'));
      if (consume.status === 'rejected') {
        return this.rejectedOutcome(consume.reason, consume.message, startedAt, inputId, {
          facts,
          decisionIds,
          toolCallIds,
        }, pickOutcomeExtras({
          ...(source !== undefined ? { source } : {}),
          ...(sourceRef !== undefined ? { sourceRef } : {}),
          pendingWakeups: this.collectPendingWakeups(),
        }));
      }
      if (consume.status === 'duplicate') {
        return this.rejectedOutcome(
          'input_not_pending',
          `input "${inputId}" was already consumed`,
          startedAt,
          inputId,
          { facts, decisionIds, toolCallIds },
          pickOutcomeExtras({
            ...(source !== undefined ? { source } : {}),
            ...(sourceRef !== undefined ? { sourceRef } : {}),
            pendingWakeups: this.collectPendingWakeups(),
          }),
        );
      }
      facts.push(consume.fact);
      this.notifyInputsChanged('consumed', inputId);
      // turnKind:'resume'：续作输入只记 input.consumed，不提交 input:<id> 消息块
      // （对 kind:'resume' 不追加消息）；否则空文本会变成模型可见的合成空 user 消息。
      if (turnKind !== 'resume') {
        const contribution = await this.commitInputContribution(inputId, effectiveInput, facts, buildInputBlockMessage(effectiveInput, metadata, turnKind));
        effectiveInput = contribution.content;
        this.facade.setCurrentInput(effectiveInput);
      }
      await this.syncWorkingContext();
      this.executionStatus.beginTurn(turnId);
      observation.segment = this.executionStatus.beginSegment();
      observation.started = true;
      emitNotification(createCallStart());
      this.deliverObserverSessionEvent({
        type: 'turn.started',
        turn: callIndex,
        ...(source !== undefined ? { source } : {}),
        ...(sourceRef !== undefined ? { sourceRef } : {}),
      });
      return await this.executeCall({
        pending,
        effectiveInput,
        options,
        startedAt,
        facts,
        decisionIds,
        toolCallIds,
        callIndex,
        turnId,
        observation,
        consumedInputIds,
        consumedSourceRefs,
        ...(source !== undefined ? { source } : {}),
        ...(sourceRef !== undefined ? { sourceRef } : {}),
      });
    } catch (error) {
      this.currentTurnId = null;
      if (error instanceof ThreadHostLedgerRejection) {
        this.settleObservationOnFailure(
          observation,
          turnId,
          startedAt,
          error.reason,
          error.message,
        );
        return this.rejectedOutcome(error.reason, error.message, startedAt, inputId, {
          facts,
          decisionIds,
          toolCallIds,
        }, pickOutcomeExtras({
          consumedInputIds,
          consumedSourceRefs,
          ...(source !== undefined ? { source } : {}),
          ...(sourceRef !== undefined ? { sourceRef } : {}),
          pendingWakeups: this.collectPendingWakeups(),
        }));
      }
      if (error instanceof ThreadHostError) {
        this.settleObservationOnFailure(
          observation,
          turnId,
          startedAt,
          error.code,
          error.message,
        );
        return {
          status: 'error',
          reason: error.code,
          inputId,
          response: '',
          steps: 0,
          decisionIds,
          toolCallIds,
          facts,
          error: { code: error.code, message: error.message },
          ...pickOutcomeExtras({
            consumedInputIds,
            consumedSourceRefs,
            ...(source !== undefined ? { source } : {}),
            ...(sourceRef !== undefined ? { sourceRef } : {}),
            pendingWakeups: this.collectPendingWakeups(),
          }),
          startedAt,
          finishedAt: this.now(),
        };
      }
      this.settleObservationOnFailure(
        observation,
        turnId,
        startedAt,
        'exception',
        errorMessage(error),
      );
      throw error;
    } finally {
      // 兜底：已开启的观察轮次若未收口，以失败终态收口，避免执行状态悬挂在活动轮。
      if (observation.started && !observation.finished) {
        this.finishCallObservation(observation, turnId, {
          status: 'failed',
          reason: 'error',
          response: '',
          steps: 0,
          startedAt,
          finishedAt: this.now(),
          error: { category: 'exception', message: 'call ended without an outcome' },
        });
      }
    }
  }

  // ========== 内部：账本驱动上下文 ==========

  private findBlockInPrefix(
    prefix: readonly EventEnvelope[],
    blockId: string,
  ): ContextBlock | undefined {
    return projectContextBlocks(prefix).blocks.find((block) => block.blockId === blockId);
  }

  /**
   * 用账本已提交 surface（+ 未提交贡献）重建工作 Context。
   *
   * 消息身份契约：重建是同一工作上下文内的副本同步，不是新会话。与当前
   * 内容相同的已存在消息必须保留其 enriched 身份（id / sequence / timestamp
   * 等），只有真正新增的消息才从单调分配器领取新序号。否则每轮多次
   * syncWorkingContext 都会把已有消息重新丰富化，导致 user sequence 漂移、
   * 依赖稳定消息身份的 Feature 把同一轮误判为新输入。
   */
  private restoreWorkingContext(messages: readonly Message[]): void {
    const nextMessages = messages.map((message) => cloneMessage(message));
    const previousMessages = this.context.getAll();
    const previousEnriched = this.context.getAllEnriched();
    const preservedEnriched: EnrichedMessage[] = [];
    let matched = 0;
    while (
      matched < previousMessages.length
      && matched < nextMessages.length
      && matched < previousEnriched.length
      && stableStringify(previousMessages[matched]) === stableStringify(nextMessages[matched])
    ) {
      preservedEnriched.push(previousEnriched[matched]!);
      matched += 1;
    }
    this.context.restore({
      version: 2,
      messages: nextMessages,
      enrichedMessages: preservedEnriched,
      // 分配器只前进不回退：被丢弃的消息序号不复用于新消息。
      sequence: this.context.captureBoundary().sequence,
      generation: this.context.getGeneration(),
    });
  }

  private async syncWorkingContext(
    prefixOverride?: readonly EventEnvelope[],
  ): Promise<readonly EventEnvelope[]> {
    const prefix = prefixOverride ?? await this.store.readCommittedPrefix(this.threadId);
    let messages: Message[];
    try {
      messages = toWireMessages(compileSessionMessages(prefix, this.sessionId, prefix.length, {
        allowOpenToolTail: true,
      }));
    } catch (error) {
      throw new ThreadHostError(
        'context_compile_failed',
        `working context could not be compiled from committed blocks: ${errorMessage(error)}`,
        {
          stage: 'working-context',
          ...(error instanceof ThreadOwnedValidationError
            ? { reason: error.reason }
            : { reason: 'block_structure_invalid' }),
        },
      );
    }
    this.committedSurfaceMessages = messages.map((message) => cloneMessage(message));
    this.restoreWorkingContext([...this.committedSurfaceMessages, ...this.pendingContributions]);
    return prefix;
  }

  private captureWorkingContributions(): void {
    const after = this.context.getAll();
    const baseline = this.committedSurfaceMessages;
    let matches = after.length >= baseline.length;
    if (matches) {
      for (let index = 0; index < baseline.length; index += 1) {
        if (stableStringify(after[index]) !== stableStringify(baseline[index])) {
          matches = false;
          break;
        }
      }
    }
    if (!matches) {
      this.logger.warn('hook attempted to modify committed context; committed prefix kept', {
        threadId: this.threadId,
        sessionId: this.sessionId,
        committedMessages: baseline.length,
        observedMessages: after.length,
      });
      this.restoreWorkingContext([...baseline, ...this.pendingContributions]);
      return;
    }
    this.pendingContributions = after
      .slice(baseline.length)
      .map((message) => cloneMessage(message));
  }

  private async commitBlockMessage(input: {
    readonly blockId?: string;
    readonly producer: string;
    readonly kind: string;
    readonly message: BlockMessage;
    readonly factSink?: EventEnvelope[];
  }): Promise<{ readonly fact: EventEnvelope | null; readonly message: BlockMessage }> {
    const blockId = input.blockId ?? this.makeId('block');
    const meta = this.nextMeta('block.commit');
    const message = blockMessageWithTimestamp(input.message, this.now());
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const prefix = await this.store.readCommittedPrefix(this.threadId);
      if (input.blockId !== undefined) {
        const existing = this.findBlockInPrefix(prefix, blockId);
        if (existing) {
          const surface = projectSessionSurface(prefix, { sessionId: this.sessionId });
          if (surface.orderedBlockIds.includes(blockId)) {
            return { fact: null, message: existing.message };
          }
          // 稳定块身份已存在但被显式编排从当前 Session 省略：只追加引用，
          // 不重复创建块，也不改写前一代 Session 的只读有序引用。
          const appendMeta = this.nextMeta('block.append');
          const appended = await this.store.commit({
            threadId: this.threadId,
            expectedPosition: prefix.length + 1,
            expectedGeneration: this.generation,
            idempotencyKey: appendMeta.idempotencyKey,
            eventId: appendMeta.eventId,
            cause: appendMeta.cause,
            kind: 'block.appended',
            payload: { blockId, sessionId: this.sessionId },
          } as ThreadEventCommitRequest);
          if (appended.status === 'committed' || appended.status === 'duplicate') {
            if (input.factSink) input.factSink.push(appended.fact);
            return { fact: appended.fact, message: existing.message };
          }
          if (appended.reason === 'out_of_order') continue;
          if (
            appended.reason === 'block_conflict'
            || appended.reason === 'idempotency_conflict'
          ) {
            const nextPrefix = await this.store.readCommittedPrefix(this.threadId);
            const nextSurface = projectSessionSurface(nextPrefix, { sessionId: this.sessionId });
            if (nextSurface.orderedBlockIds.includes(blockId)) {
              return { fact: null, message: existing.message };
            }
          }
          if (
            appended.reason === 'stale_generation'
            || appended.reason === 'session_not_authority'
            || appended.reason === 'thread_archived'
            || appended.reason === 'runtime_not_running'
            || appended.reason === 'succession_active'
          ) {
            throw new ThreadHostLedgerRejection(appended.reason, appended.message);
          }
          throw new ThreadHostError(
            'context_commit_failed',
            `block "${blockId}" could not be appended to session "${this.sessionId}": ${appended.message}`,
            { reason: appended.reason },
          );
        }
      }
      const result = await this.store.commit({
        threadId: this.threadId,
        expectedPosition: prefix.length + 1,
        expectedGeneration: this.generation,
        idempotencyKey: meta.idempotencyKey,
        eventId: meta.eventId,
        cause: meta.cause,
        kind: 'block.committed',
        payload: {
          blockId,
          sourceSessionId: this.sessionId,
          producer: input.producer,
          kind: input.kind,
          derivedFrom: [],
          message,
        },
      } as ThreadEventCommitRequest);
      if (result.status === 'committed' || result.status === 'duplicate') {
        if (input.factSink) input.factSink.push(result.fact);
        const payload = result.fact.payload as unknown as { readonly message: BlockMessage };
        return { fact: result.fact, message: payload.message };
      }
      if (result.reason === 'out_of_order') continue;
      if (
        (result.reason === 'block_conflict' || result.reason === 'idempotency_conflict')
        && input.blockId !== undefined
      ) {
        const nextPrefix = await this.store.readCommittedPrefix(this.threadId);
        const existing = this.findBlockInPrefix(nextPrefix, blockId);
        if (existing) return { fact: null, message: existing.message };
      }
      if (
        result.reason === 'stale_generation'
        || result.reason === 'session_not_authority'
        || result.reason === 'thread_archived'
        || result.reason === 'runtime_not_running'
        || result.reason === 'succession_active'
      ) {
        throw new ThreadHostLedgerRejection(result.reason, result.message);
      }
      throw new ThreadHostError(
        'context_commit_failed',
        `block "${blockId}" could not be committed: ${result.message}`,
        { reason: result.reason },
      );
    }
    throw new ThreadHostError(
      'context_commit_failed',
      `block "${blockId}" did not settle after retries`,
    );
  }

  private async flushPendingContributions(options: {
    readonly idPrefix?: string;
    readonly factSink?: EventEnvelope[];
    readonly fallbackProducer?: string;
  } = {}): Promise<void> {
    if (this.pendingContributions.length === 0) return;
    const pending = [...this.pendingContributions];
    let committedCount = 0;
    try {
      for (let index = 0; index < pending.length; index += 1) {
        const message = pending[index]!;
        const source = typeof message.source === 'string' && message.source.trim().length > 0
          ? message.source.trim()
          : options.fallbackProducer ?? 'host-hook';
        const blockId = options.idPrefix === undefined
          ? undefined
          : `${options.idPrefix}:${index}:${sha256Prefixed(message).slice('sha256:'.length, 'sha256:'.length + 16)}`;
        await this.commitBlockMessage({
          ...(blockId === undefined ? {} : { blockId }),
          producer: source,
          kind: roleBlockKind(message.role),
          message: messageToBlockMessage(message),
          ...(options.factSink ? { factSink: options.factSink } : {}),
        });
        committedCount = index + 1;
      }
      this.pendingContributions = [];
    } catch (error) {
      this.pendingContributions = pending.slice(committedCount);
      throw error;
    }
    await this.syncWorkingContext();
  }

  private async commitInputContribution(
    inputId: string,
    effectiveInput: string,
    factSink: EventEnvelope[],
    message: BlockMessage,
  ): Promise<{ readonly content: string; readonly message: BlockMessage }> {
    // 用户输入块的身份戳：前端按命令 ID（Claw 侧 commandId === inputId）把乐观
    // 回显临时行收敛到权威 transcript，匹配依据就是 source:"thread" +
    // sourceRef:inputId，与 WorkThread bridge 投递契约同一形状。reminder 块
    // （role:"system"，source 由 metadata 决定）不是用户输入，不盖这两个字段。
    const blockMessage: BlockMessage = message.role === 'user'
      ? { ...message, source: 'thread', sourceRef: inputId }
      : message;
    const committed = await this.commitBlockMessage({
      blockId: `input:${inputId}`,
      producer: typeof message.source === 'string' ? message.source : 'user-input',
      kind: roleBlockKind(message.role),
      message: blockMessage,
      factSink,
    });
    const content = typeof committed.message.content === 'string'
      ? committed.message.content
      : effectiveInput;
    return { content, message: committed.message };
  }

  /**
   * 反向恢复窗口：consume 已成立但输入正文贡献块从未提交（或未被当前
   * Session 引用）。在非冻结的当前 head 上为每条已消费输入补齐稳定块引用，
   * 使下一次请求恢复该输入且重启后不重复；前一代 Session 保持只读，不越权补写。
   */
  private async repairConsumedInputContributions(factSink: EventEnvelope[]): Promise<void> {
    const prefix = await this.store.readCommittedPrefix(this.threadId);
    const consumed = prefix.filter(
      (fact) =>
        fact.kind === 'input.consumed'
        && (fact.payload as InputConsumedPayload).sessionId === this.sessionId,
    );
    if (consumed.length === 0) return;
    const referenced = new Set(
      projectSessionSurface(prefix, { sessionId: this.sessionId }).orderedBlockIds,
    );
    let repaired = false;
    for (const fact of consumed) {
      const inputId = (fact.payload as InputConsumedPayload).inputId;
      const blockId = `input:${inputId}`;
      if (referenced.has(blockId)) continue;
      const acceptedFact = this.findAcceptedInput(prefix, inputId);
      const accepted = acceptedFact?.payload as InputAcceptedPayload | undefined;
      if (!accepted || typeof accepted.text !== 'string') {
        this.logger.warn('consumed input has no committed body to restore', {
          threadId: this.threadId,
          sessionId: this.sessionId,
          inputId,
        });
        continue;
      }
      // resume 输入按设计没有消息块（只记消费事实），恢复时不得补出空 user 块。
      if (accepted.turnKind === 'resume') continue;
      const existing = this.findBlockInPrefix(prefix, blockId);
      await this.commitInputContribution(inputId, accepted.text, factSink,
        existing?.message ?? buildInputBlockMessage(accepted.text, accepted.metadata ?? {}, accepted.turnKind));
      referenced.add(blockId);
      repaired = true;
    }
    if (repaired) await this.syncWorkingContext();
  }

  /**
   * 按当前 Feature 数据源注册表与 `systemContext` 渲染系统提示词。
   *
   * 与 `TemplateResolver.resolve()` 同语义：字符串与 `{ file }` 走
   * `PlaceholderResolver.resolve`，`TemplateComposer` 直接 `render`；
   * 裸数据源 / 条件模板交给等价 composer 渲染。`systemContext` 按对象引用在
   * 每次渲染时读取当前值，不在装配阶段快照。
   */
  private async renderSystemMessage(): Promise<string> {
    const systemMessage = this.configValue.systemMessage;
    if (systemMessage === undefined) return '';
    const context: PlaceholderContext = { ...(this.options.systemContext ?? {}) };
    if (typeof systemMessage === 'string') {
      return systemMessage.trim().length > 0
        ? PlaceholderResolver.resolve(systemMessage, context)
        : '';
    }
    if (systemMessage instanceof TemplateComposer) {
      systemMessage.setDataSourceRegistry(this.dataSourceRegistry);
      return (await systemMessage.render(context)).content;
    }
    const sourceRecord = isRecord(systemMessage)
      ? (systemMessage as unknown as Record<string, unknown>)
      : undefined;
    if (sourceRecord && typeof sourceRecord.file === 'string') {
      const content = await this.templateLoader.load(sourceRecord.file);
      return PlaceholderResolver.resolve(content, context);
    }
    const composer = new TemplateComposer(this.templateLoader);
    composer.setDataSourceRegistry(this.dataSourceRegistry);
    composer.add(systemMessage as TemplateSource);
    return (await composer.render(context)).content;
  }

  private async ensureBaseContext(facts: EventEnvelope[]): Promise<void> {
    if (this.contextConstructed) return;
    await this.syncWorkingContext();
    this.pendingContributions = [];
    const systemMessage = await this.previewSystemMessage();
    if (systemMessage.trim().length > 0) {
      this.pendingContributions.push({ role: 'system', content: systemMessage });
      this.restoreWorkingContext([...this.committedSurfaceMessages, ...this.pendingContributions]);
    }
    await this.dispatchObserveHooks(CoreLifecycle.ContextConstruct, {
      context: this.context,
      agent: this.facade,
      ...(this.sessionContinuity ? { continuity: { ...this.sessionContinuity } } : {}),
    });
    await this.flushPendingContributions({
      idPrefix: 'base',
      factSink: facts,
      fallbackProducer: 'host-system',
    });
    this.contextConstructed = true;
  }

  private async repairOpenToolTail(facts: EventEnvelope[]): Promise<void> {
    const prefix = await this.store.readCommittedPrefix(this.threadId);
    let messages: Message[];
    try {
      messages = compileSessionMessages(prefix, this.sessionId, prefix.length, {
        allowOpenToolTail: true,
      });
    } catch (error) {
      throw new ThreadHostError(
        'context_compile_failed',
        `thread context could not be inspected for open tool tail: ${errorMessage(error)}`,
        { stage: 'tool-tail-repair' },
      );
    }
    const openCalls = new Map<string, string>();
    for (const message of messages) {
      if (message.role === 'assistant' && Array.isArray(message.toolCalls)) {
        for (const call of message.toolCalls) {
          if (isRecord(call) && typeof call.id === 'string' && call.id.trim().length > 0) {
            openCalls.set(call.id, typeof call.name === 'string' ? call.name : 'unknown');
          }
        }
      } else if (message.role === 'tool' && typeof message.toolCallId === 'string') {
        openCalls.delete(message.toolCallId);
      }
    }
    if (openCalls.size === 0) return;
    const outcomes = projectToolOutcomes(prefix).calls;
    for (const [callId, toolName] of openCalls) {
      const outcome = [...outcomes].reverse().find(
        (candidate) =>
          candidate.toolName === toolName
          && (candidate.callId === callId || candidate.callId.endsWith(`:${callId}`)),
      );
      let message: BlockMessage | null = null;
      if (
        outcome
        && (outcome.status === 'stored' || outcome.status === 'delivered')
        && outcome.resultDigest
      ) {
        try {
          const entry = await this.toolResultArchive.get(
            this.threadId,
            outcome.callId,
            outcome.resultDigest,
          );
          if (entry) {
            message = buildToolBlockMessage(
              { id: callId, name: toolName, arguments: {} },
              entry.result,
              undefined,
            );
          }
        } catch {
          message = null;
        }
      }
      if (message === null) {
        const reason = outcome && (outcome.status === 'stored' || outcome.status === 'delivered')
          ? 'tool result content is unavailable after runtime recovery; the recorded side effect is not re-executed'
          : 'tool call outcome is unknown or incomplete after runtime recovery; reconcile before retrying';
        message = buildToolBlockMessage(
          { id: callId, name: toolName, arguments: {} },
          buildHostErrorExecResult(reason),
          undefined,
        );
      }
      await this.commitBlockMessage({
        blockId: `recovery-tool:${this.sessionId}:${callId}`,
        producer: outcome ? 'host-recovery' : 'tool-runner',
        kind: 'tool',
        message,
        factSink: facts,
      });
    }
  }

  async captureFeatureStates(
    reason = 'host-capture',
  ): Promise<ThreadHostFeatureStateCaptureResult[]> {
    this.ensureNotDisposed();
    const captured = await this.captureFeatureStatesInternal(reason);
    if (captured.projection === null) return [];
    const projection = captured.projection;
    return this.orderedFeatures
      .filter((feature) => hasRestorableState(feature))
      .map((feature) => {
        const view = projection.views.find(
          (candidate) =>
            candidate.featureId === feature.name && candidate.scope === this.featureStateScope,
        );
        const fact = captured.facts.find(
          (candidate) =>
            candidate.kind === 'feature.state.captured' &&
            (candidate.payload as { readonly featureId?: string }).featureId === feature.name,
        );
        return {
          featureId: feature.name,
          scope: this.featureStateScope,
          status: view?.status ?? 'unproven',
          version: view?.version ?? null,
          ...(fact ? { fact } : {}),
        };
      });
  }

  async restoreFeatureStates(
    reason: string,
    options: ThreadHostRestoreFeatureStateOptions = {},
  ): Promise<ThreadHostRestoreFeatureStateResult[]> {
    this.ensureNotDisposed();
    const projection = await this.store.readFeatureStates(this.threadId);
    const selected = new Set(
      options.featureIds ??
        this.orderedFeatures
          .filter((feature) => hasRestorableState(feature))
          .map((feature) => feature.name),
    );
    const results: ThreadHostRestoreFeatureStateResult[] = [];
    for (const feature of this.orderedFeatures) {
      if (!selected.has(feature.name)) continue;
      if (!hasRestorableState(feature)) {
        results.push({
          featureId: feature.name,
          scope: this.featureStateScope,
          status: 'skipped',
          version: null,
          reason: 'not_stateful',
        });
        continue;
      }
      const versions = projection.versions.filter(
        (version) =>
          version.featureId === feature.name && version.scope === this.featureStateScope,
      );
      if (versions.length === 0) {
        results.push({
          featureId: feature.name,
          scope: this.featureStateScope,
          status: 'skipped',
          version: null,
          reason: 'no_captured_state',
        });
        continue;
      }
      const wantedVersion = options.versions?.[feature.name];
      const target =
        wantedVersion === undefined
          ? versions[versions.length - 1]
          : versions.find((version) => version.version === wantedVersion);
      if (!target) {
        results.push({
          featureId: feature.name,
          scope: this.featureStateScope,
          status: 'skipped',
          version: null,
          reason: 'version_not_found',
        });
        continue;
      }
      const origin: RestoreOrigin = options.restoreOrigin ?? { kind: 'session-revive' };
      const result = await this.composition.restoreFeatureState(
        {
          featureId: feature.name,
          scope: this.featureStateScope,
          reason,
          version: target.version,
          parentVersion: target.parentVersion,
          source: target.source,
          adapter: {
            restore: async (request) => {
              // 双重检查：可恢复判定已在入口过滤，缺失 restoreState 绝不伪造 proven。
              if (typeof feature.restoreState !== 'function') {
                return { status: 'stateless', reason: 'feature declares no restoreState' };
              }
              try {
                await feature.restoreState(request.snapshot, { origin });
                return { status: 'proven' };
              } catch (error) {
                return {
                  status: 'failed',
                  reason: errorMessage(error).trim() || 'restore_state_failed',
                };
              }
            },
          },
        },
        this.nextMeta('feature.restore'),
      );
      if (result.status === 'rejected') {
        results.push({
          featureId: feature.name,
          scope: this.featureStateScope,
          status: 'rejected',
          version: target.version,
          reason: result.reason,
          detail: result.message,
        });
        continue;
      }
      results.push({
        featureId: feature.name,
        scope: this.featureStateScope,
        status: result.status,
        version: result.view.version,
        ...(result.status !== 'restored' && result.view.detail
          ? { detail: result.view.detail }
          : {}),
        fact: result.fact,
        view: result.view,
      });
    }
    return results;
  }

  async stopRuntime(
    reason: string,
    meta: RuntimeFactMeta = this.nextMeta('runtime.stop'),
  ): Promise<ThreadEventCommitResult> {
    this.ensureNotDisposed();
    return this.runtime.stop(reason, meta);
  }

  async recoverRuntime(
    meta: RuntimeFactMeta = this.nextMeta('runtime.recover'),
  ): Promise<RuntimeRecoveryResult> {
    this.ensureNotDisposed();
    return recoverThreadRuntime({
      store: this.store,
      threadId: this.threadId,
      fromGeneration: this.generation,
      meta,
    });
  }

  // ========== 内部：装配 ==========

  private async initialize(): Promise<void> {
    const projection = await this.store.readProjection(this.threadId).catch((error) => {
      throw new ThreadHostError(
        'thread_not_found',
        `thread "${this.threadId}" cannot be read: ${errorMessage(error)}`,
        { reason: 'missing_thread' },
      );
    });
    const authority = this.authorityRejection(projection);
    if (authority) {
      throw new ThreadHostError('thread_not_authorized', authority.message, {
        reason: authority.reason,
      });
    }

    // 与 BasicAgent 同源：初始化各 Feature 前收集自带 skills 并注入 SkillFeature。
    const skillFeature = this.features.get('skill') as unknown as
      | { addFeatureSkills?: (skills: SkillMetadata[]) => void }
      | undefined;
    await injectFeatureSkills(this.orderedFeatures, skillFeature);

    for (const feature of this.orderedFeatures) {
      // getAsyncTools/onInitiate 可能先申请资源再抛错；进入初始化即交由 dispose 逆序回收。
      this.initializedFeatures.push(feature);
      await this.initSingleFeature(feature);
    }

    // Seal before reading tools: staging the revision below is asynchronous.
    this.acceptingInitTools = false;
    const allTools = this.tools.getAll();
    const declarations = this.orderedFeatures.map((feature) =>
      describeOfficialFeature(feature, this.featureTools.get(feature.name) ?? []),
    );
    const built = buildOfficialCompositionSpec({
      features: this.orderedFeatures,
      declarations,
      tools: allTools,
    });
    const statefulFeatures = declarations
      .filter((declaration) => declaration.stateful)
      .map((declaration) => declaration.featureName)
      .sort();
    const compositionSpec: CompositionRevisionSpec = {
      ...built.spec,
      stateDeclaration:
        statefulFeatures.length === 0
          ? { kind: 'stateless', statefulFeatures: [] }
          : { kind: 'stateful', statefulFeatures },
    };
    const compositionDigest = compositionRevisionDigest(compositionSpec);

    const compositionProjection = await this.store.readComposition(this.threadId);
    let effective = compositionProjection.effectiveRevision;
    if (effective === null) {
      const established = await this.composition.establishComposition(
        compositionSpec,
        this.nextMeta('composition.establish'),
      );
      if (established.status === 'rejected') {
        throw new ThreadHostError('composition_failed', established.message, {
          reason: established.reason,
        });
      }
      effective = established.projection.effectiveRevision;
    } else if (effective.digest !== compositionDigest) {
      const staged = await this.composition.stageCompositionCandidate(
        compositionSpec,
        this.nextMeta('composition.stage'),
      );
      if (staged.status === 'rejected') {
        throw new ThreadHostError('composition_failed', staged.message, {
          reason: staged.reason,
        });
      }
      const committed = await this.composition.commitCompositionCandidate(
        (candidate) =>
          candidate.digest === compositionDigest
            ? { valid: true }
            : { valid: false, reason: 'composition_digest_mismatch' },
        this.nextMeta('composition.commit'),
      );
      if (committed.status === 'rejected') {
        throw new ThreadHostError('composition_failed', committed.message, {
          reason: committed.reason,
        });
      }
      if (committed.status === 'rolled_back') {
        throw new ThreadHostError(
          'composition_failed',
          `composition candidate validation failed: ${committed.reason}`,
          { reason: 'composition_rolled_back' },
        );
      }
      effective = committed.projection.effectiveRevision;
    }
    if (!effective) {
      throw new ThreadHostError(
        'composition_failed',
        'composition revision was not established for this host',
      );
    }
    const revision = effective.revision;
    this.effectiveRevision = revision;
    this.declarationValue = Object.freeze({
      agentId: this.agentId,
      features: Object.freeze(declarations),
      hooks: Object.freeze(declarations.flatMap((declaration) => [...declaration.hooks])),
      tools: Object.freeze(allTools.map((tool) => tool.name)),
      compositionSpec,
      compositionDigest,
      compositionRevision: revision,
    });
    await this.repairConsumedInputContributions([]);
  }

  private async initSingleFeature(feature: AgentFeature): Promise<void> {
    const name = feature.name;
    const featureLogger = createLogger(`feature.${name}`, {
      agentId: this.agentId,
      feature: name,
      tags: [`feature:${name}`],
    });
    const initContext: FeatureInitContext = {
      agentId: this.agentId,
      config: this.configValue,
      logger: featureLogger,
      featureConfig: (this.configValue.features as Record<string, unknown> | undefined)?.[name],
      getFeature: <T extends AgentFeature>(featureName: string): T | undefined =>
        this.features.get(featureName) as T | undefined,
      registerTool: (tool) => {
        this.ensureNotDisposed();
        if (!this.acceptingInitTools) {
          throw new ThreadHostError('invalid_options', 'Tool discovery must finish during assembly; reassemble to change tools');
        }
        this.tools.register(tool, name);
        const list = this.featureTools.get(name) ?? [];
        list.push(tool);
        this.featureTools.set(name, list);
      },
      dataSourceRegistry: this.dataSourceRegistry as DataSourceRegistryType,
      modelControl: this.getModelControl(),
      // ThreadHost 永不回落到 DebugHub/Viewer 回退链路：未注入时给出明确拒绝 handler。
      requestUserInput:
        this.options.requestUserInput ??
        (async (_request: UserInputRequest, _timeout?: number): Promise<UserInputResponse> => {
          throw new Error('Interactive input is not available in this ThreadHost');
        }),
      // 后台唤醒投递通道同样永不走 Viewer HTTP：未注入时提供明确拒绝的 handler。
      deliverWakeup: this.wakeupDeliver,
    };

    let stage: 'getTools' | 'getAsyncTools' | 'onInitiate' | 'capabilities' | 'hooks' = 'getTools';
    try {
      const syncTools = feature.getTools?.() ?? [];
      for (const tool of syncTools) {
        this.tools.register(tool, name);
        const list = this.featureTools.get(name) ?? [];
        list.push(tool);
        this.featureTools.set(name, list);
      }
      stage = 'getAsyncTools';
      if (feature.getAsyncTools) {
        const asyncTools = await runWithLogScope(
          { feature: name, namespace: `feature.${name}`, tags: [`feature:${name}`] },
          () => feature.getAsyncTools!(initContext),
        );
        for (const tool of asyncTools ?? []) {
          this.tools.register(tool, name);
          const list = this.featureTools.get(name) ?? [];
          list.push(tool);
          this.featureTools.set(name, list);
        }
      }
      stage = 'onInitiate';
      if (feature.onInitiate) {
        await runWithLogScope(
          { feature: name, namespace: `feature.${name}`, tags: [`feature:${name}`] },
          () => feature.onInitiate!(initContext),
        );
      }
      stage = 'capabilities';
      const capabilityDefinitions = runWithLogScope(
        { feature: name, namespace: `feature.${name}`, tags: [`feature:${name}`] },
        () => feature.getCapabilities?.() ?? [],
      ) ?? [];
      for (const definition of capabilityDefinitions) {
        this.capabilities.register(name, definition);
      }
      stage = 'hooks';
      this.hooksRegistry.collectFromFeature(feature);
      if (feature.getContextInjectors) {
        for (const [pattern, injector] of feature.getContextInjectors()) {
          this.contextInjectors.push({ pattern, injector });
        }
      }
    } catch (error) {
      throw new ThreadHostError(
        'feature_init_failed',
        `feature "${name}" failed during ${stage}: ${errorMessage(error)}`,
        { feature: name, stage, cause: errorMessage(error) },
      );
    }
  }

  // ========== 内部：call 循环 ==========

  /** 子代理 Feature 池的活跃代理事实（StepFinish 决策上下文）。 */
  private hasActiveSubAgents(): boolean {
    const subAgentFeature = this.features.get('subagent') as unknown as {
      readonly agentPool?: { hasActiveAgents?: () => boolean };
    } | undefined;
    return subAgentFeature?.agentPool?.hasActiveAgents?.() ?? false;
  }

  /** 子代理 Feature 池的待处理消息事实（StepFinish 决策上下文）。 */
  private hasPendingMessages(): boolean {
    const subAgentFeature = this.features.get('subagent') as unknown as {
      readonly agentPool?: { hasPendingMessages?: () => boolean };
    } | undefined;
    return subAgentFeature?.agentPool?.hasPendingMessages?.() ?? false;
  }

  private async executeCall(input: {
    readonly pending: ThreadHostPendingInput;
    readonly effectiveInput: string;
    readonly options: ThreadHostRunOptions;
    readonly startedAt: number;
    readonly facts: EventEnvelope[];
    readonly decisionIds: string[];
    readonly toolCallIds: string[];
    readonly callIndex: number;
    readonly turnId: string;
    readonly observation: RunObservationState;
    readonly consumedInputIds: string[];
    readonly consumedSourceRefs: string[];
    readonly source?: string;
    readonly sourceRef?: string;
  }): Promise<ThreadHostCallOutcome> {
    const {
      pending,
      effectiveInput,
      options,
      startedAt,
      facts,
      decisionIds,
      toolCallIds,
      callIndex,
      turnId,
      observation,
      consumedInputIds,
      consumedSourceRefs,
      source,
      sourceRef,
    } = input;
    const maxSteps = options.maxSteps ?? this.maxSteps;
    let lastResponse = '';
    let steps = 0;
    let providerStopReason: string | null | undefined;
    const cancelCause = (): string | undefined => this.activeTurnCause ?? undefined;
    const currentModel = (): ModelRequestOutcome | undefined =>
      providerStopReason !== undefined ? { providerStopReason } : undefined;
    const buildExtras = (pendingWakeups: readonly PendingWakeup[]): ThreadHostOutcomeExtras =>
      pickOutcomeExtras({
        pendingWakeups,
        consumedInputIds,
        consumedSourceRefs,
        ...(source !== undefined ? { source } : {}),
        ...(sourceRef !== undefined ? { sourceRef } : {}),
        ...(currentModel() !== undefined ? { model: currentModel() } : {}),
      });
    // 步边界注入开关（宿主级默认开启，显式 false 关闭；runInput 选项可覆盖）。
    const injectPendingInputs = options.injectPendingInputs ?? this.options.injectPendingInputs !== false;
    // 本轮内 PreCallStart 拒绝或因故未能消费的候选：本回合内跳过，不再每步重评。
    const skippedInputIds = new Set<string>();
    /**
     * 步边界注入：消费 Thread Inbox 中其余 pending 输入并注入当前回合
     * （循环内核 `drainPendingInputs` 端口在 ThreadHost 侧的语义实现）：
     * - user → user 消息块（含 images）；reminder → 带 source 的 system 消息块；
     * - resume → 消费即弃（只记 input.consumed，不落块、不进 consumedSourceRefs）；
     * - 注入不产生新 turn/outcome，consumedInputIds/consumedSourceRefs 随本回合
     *   终态 outcome 落定；被注入项的 blockId 仍为 `input:<inputId>`；
     * - 每项消费事实提交后发 inputs.changed(consumed)（与回合开始消费路径同序：
     *   先提交事实、再通知）；消费端（Claw 前端排队气泡）依赖该通知清理对应
     *   pending 项，缺帧则气泡滞留。resume 类（消费即弃）走同一循环，同样通知。
     * 必须只在工具结果块全部提交之后调用（工具尾部闭合，块结构校验才通过）。
     */
    const drainPendingInputsIntoCall = async (): Promise<{
      readonly injected: boolean;
      readonly stopped: boolean;
    }> => {
      let injected = false;
      while (true) {
        const projection = await this.store.readProjection(this.threadId);
        const candidate = projection.pendingInputIds.find(
          (inputId) => inputId !== pending.inputId && !skippedInputIds.has(inputId),
        );
        if (candidate === undefined) break;
        const prefix = await this.store.readCommittedPrefix(this.threadId);
        const acceptedFact = this.findAcceptedInput(prefix, candidate);
        const accepted = acceptedFact?.payload as InputAcceptedPayload | undefined;
        if (!accepted || typeof accepted.text !== 'string') {
          skippedInputIds.add(candidate);
          continue;
        }
        const split = splitInputMetadata(accepted.metadata);
        const metadata = split.metadata ?? {};
        const turnKind: TurnKind = accepted.turnKind ?? 'user';
        // 宿主可选过滤（如按执行作用域拒绝跨作用域残留唤醒串入当前任务轮）。
        if (
          this.options.shouldInjectPendingInput !== undefined
          && this.options.shouldInjectPendingInput({
            inputId: candidate,
            text: accepted.text,
            turnKind,
            ...(accepted.metadata !== undefined ? { metadata: accepted.metadata } : {}),
          }) === false
        ) {
          skippedInputIds.add(candidate);
          continue;
        }
        const injectSource = readMetadataString(metadata, 'source');
        const injectSourceRef = readMetadataString(metadata, 'sourceRef');
        // 逐项 PreCallStart 准入（上下文与正常输入同形）；Deny 时输入保持 pending，
        // 本回合跳过该项（不阻塞其它候选）。
        const admission = await this.hooksRegistry.executeDecision(
          CoreLifecycle.PreCallStart,
          {
            input: accepted.text,
            options: {
              kind: turnKind,
              ...(injectSource !== undefined ? { source: injectSource } : {}),
              ...(injectSourceRef !== undefined ? { sourceRef: injectSourceRef } : {}),
            } satisfies CallTurnOptions,
            ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
            agent: this.facade as unknown as PreCallStartContext['agent'],
          } satisfies PreCallStartContext,
        );
        if (normalizeDecision(admission) === Decision.Deny) {
          skippedInputIds.add(candidate);
          continue;
        }
        const consume = await this.runtime.consumeInput(
          candidate,
          this.nextMeta('input.consume.inject'),
          { consumedByInputId: pending.inputId },
        );
        if (consume.status === 'rejected') {
          if (consume.reason === 'input_not_pending') {
            skippedInputIds.add(candidate);
            continue;
          }
          // head 冻结 / 执行权失效等：停止本轮注入，剩余输入留给后继 head 或下一轮。
          return { injected, stopped: true };
        }
        if (consume.status === 'duplicate') {
          skippedInputIds.add(candidate);
          continue;
        }
        facts.push(consume.fact);
        consumedInputIds.push(candidate);
        this.notifyInputsChanged('consumed', candidate);
        // 随注入项流动的能力激活与 metadata（消费入口与 call 边界互斥：注入项
        // 没有 CallStart，BasicAgent 插话路径同源在此派发）。
        if (split.activations !== undefined && split.activations.length > 0) {
          await this.dispatchFeatureActivations(split.activations, 'input-activation');
        }
        if (Object.keys(metadata).length > 0) {
          await this.dispatchTurnMetadata(metadata);
        }
        // 激活/元数据产生的贡献先落块，再落本条输入消息（BasicAgent 插话路径同序）。
        if (this.pendingContributions.length > 0) {
          await this.flushPendingContributions({ factSink: facts });
        }
        if (turnKind !== 'resume') {
          try {
            await this.commitInputContribution(
              candidate,
              accepted.text,
              facts,
              buildInputBlockMessage(accepted.text, metadata, turnKind),
            );
          } catch (error) {
            if (error instanceof ThreadHostLedgerRejection) {
              // 落块被拒（如接续冻结）：已消费事实成立，正文块由恢复路径补齐。
              return { injected, stopped: true };
            }
            throw error;
          }
          if (injectSourceRef !== undefined) consumedSourceRefs.push(injectSourceRef);
          injected = true;
        }
      }
      if (injected) {
        await this.syncWorkingContext();
      }
      return { injected, stopped: false };
    };
    // 共享编排内核的 ThreadHost 驱动：核心控制流（步循环、中断检查、空响应重试、
    // 截断判定、用量归因、注入触发点、StepFinish 决策与预算收尾）由内核承担；
    // 下列端口实现 ThreadHost 独有的账本提交、工具三态、钩子派发与准入语义。
    let haveFatal = false;
    let fatalError: unknown;
    const captureFatal = (error: unknown): unknown => {
      if (!haveFatal) {
        haveFatal = true;
        fatalError = error;
      }
      return error;
    };

    let cancelledOutcome: ThreadHostCallOutcome | null = null;
    const finishAsCancelled = async (): Promise<ThreadHostCallOutcome> => {
      await this.dispatchTurnInterrupted({
        observation,
        turnId,
        cause: this.activeTurnCause,
      });
      this.currentTurnId = null;
      return this.finishCall({
        status: 'cancelled',
        reason: 'cancelled',
        inputId: pending.inputId,
        response: lastResponse,
        steps,
        facts,
        decisionIds,
        toolCallIds,
        startedAt,
        input: effectiveInput,
        callIndex,
        turnId,
        observation,
        consumedInputIds,
        consumedSourceRefs,
        ...(source !== undefined ? { source } : {}),
        ...(sourceRef !== undefined ? { sourceRef } : {}),
        ...(currentModel() !== undefined ? { model: currentModel() } : {}),
        ...(cancelCause() !== undefined ? { interruptedBy: cancelCause()! } : {}),
      });
    };

    let preparedStep: number | undefined;
    let preparedFeatureStateRefs: readonly FeatureStateVersionRef[] = [];
    let preparedRequestPrefix = 0;
    let preparedRequestLedgerPrefix: readonly EventEnvelope[] = [];
    let preparedRequestMessages: Message[] = [];
    let decisionState:
      | { readonly step: number; readonly decisionId: string; readonly target: HookEffectTarget }
      | undefined;
    let deliveriesConfirmedForStep: number | undefined;
    let modelFailure: ExecutionError | undefined;
    let stepFinishDenied = false;

    /**
     * 每步首次模型请求前的准备：捕获 Feature 状态快照并编译请求历史。
     * 同一 step 的多次空响应重试复用同一份快照与请求消息。
     */
    const ensurePrepared = async (step: number): Promise<void> => {
      if (preparedStep === step) return;
      const captured = await this.captureFeatureStatesInternal(
        `before-decision:${callIndex}:${step}`,
      );
      facts.push(...captured.facts);
      if (captured.refs.length === 0 && !captured.statelessAssembly) {
        throw new ThreadHostError(
          'decision_state_unavailable',
          'cannot record a model decision without a continuous feature state view; assemble at least one Feature that implements captureState and restoreState',
          { stage: 'decision' },
        );
      }
      let requestPrefix: number;
      let requestLedgerPrefix: readonly EventEnvelope[];
      let requestMessages: Message[];
      try {
        const prefix = await this.store.readCommittedPrefix(this.threadId);
        requestLedgerPrefix = prefix;
        requestPrefix = prefix.length;
        requestMessages = toWireMessages(
          compileSessionMessages(prefix, this.sessionId, requestPrefix),
        );
      } catch (error) {
        throw new ThreadHostError(
          'context_compile_failed',
          `model request context could not be compiled: ${errorMessage(error)}`,
          {
            stage: 'request',
            ...(error instanceof ThreadOwnedValidationError ? { reason: error.reason } : {}),
          },
        );
      }
      preparedStep = step;
      preparedFeatureStateRefs = captured.refs;
      preparedRequestPrefix = requestPrefix;
      preparedRequestLedgerPrefix = requestLedgerPrefix;
      preparedRequestMessages = requestMessages;
    };

    /**
     * 响应成功取得后确认工具结果交付：只有实际发给模型的请求包含目标工具结果，
     * 才确认 `tool.result.delivered`。
     */
    const ensureDeliveries = async (step: number): Promise<void> => {
      if (preparedStep !== step) await ensurePrepared(step);
      if (deliveriesConfirmedForStep === step) return;
      this.enqueueStoredToolDeliveries(preparedRequestLedgerPrefix, preparedRequestMessages);
      await this.confirmPendingToolDeliveries(preparedRequestMessages, facts);
      deliveriesConfirmedForStep = step;
    };

    /** 记录本步模型决策（StepFinish 决策目标与工具调用账本 id 的前缀）。 */
    const ensureDecision = async (
      step: number,
    ): Promise<{ readonly decisionId: string; readonly target: HookEffectTarget }> => {
      if (preparedStep !== step) await ensurePrepared(step);
      if (decisionState !== undefined && decisionState.step === step) {
        return { decisionId: decisionState.decisionId, target: decisionState.target };
      }
      const decisionId = this.makeId('decision');
      const recorded = await this.composition.recordDecision(
        {
          decisionId,
          featureStateRefs: preparedFeatureStateRefs,
          contextPrefix: preparedRequestPrefix,
        },
        this.nextMeta('decision.record'),
      );
      if (recorded.status === 'rejected') {
        throw new ThreadHostError(
          'decision_state_unavailable',
          `decision "${decisionId}" rejected: ${recorded.message}`,
          { reason: recorded.reason, decisionId },
        );
      }
      facts.push(recorded.fact);
      decisionIds.push(decisionId);
      const target: HookEffectTarget = { kind: 'decision', id: decisionId };
      decisionState = { step, decisionId, target };
      return { decisionId, target };
    };

    const hostPorts: LoopPorts = {
      commitAssistant: async ({ response, callIndex: turn, step }) => {
        try {
          await ensureDeliveries(step);
          lastResponse = response.content ?? '';
          await this.commitBlockMessage({
            producer: 'model-output',
            kind: 'assistant',
            message: buildAssistantBlockMessage(response),
            factSink: facts,
          });
          emitAssistantResponseEvents(response, turn, this.sessionEventSink);
          await this.syncWorkingContext();
        } catch (error) {
          throw captureFatal(error);
        }
      },
      commitToolResults: async ({ call, result }) => {
        try {
          await this.commitToolResultBlock(call, result, undefined, facts);
        } catch (error) {
          throw captureFatal(error);
        }
      },
      runToolBatch: async ({ toolCalls, step, callIndex: turn }) => {
        try {
          const decision = await ensureDecision(step);
          const toolBatch = await this.executeToolBatch({
            toolCalls,
            decisionId: decision.decisionId,
            step,
            callIndex: turn,
            input: effectiveInput,
            ...(options.signal ? { signal: options.signal } : {}),
            facts,
            toolCallIds,
          });
          await this.flushPendingContributions({ factSink: facts });
          return { interrupted: toolBatch.interrupted, waitCalled: toolBatch.waitCalled };
        } catch (error) {
          throw captureFatal(error);
        }
      },
      emitError: () => {
        // ThreadHost 不向账本伪造 assistant 错误消息块；错误事实经内核终态回流到 outcome。
      },
      drainPendingInputs: async () => {
        if (!injectPendingInputs || options.signal?.aborted || haveFatal) {
          return { injected: false, sourceRefs: [] };
        }
        const before = consumedSourceRefs.length;
        const drained = await drainPendingInputsIntoCall();
        return {
          injected: drained.injected,
          sourceRefs: drained.injected ? consumedSourceRefs.slice(before) : [],
        };
      },
      stepPersistence: { kind: 'none' },
      turnControl: {
        kind: 'abort',
        interrupt: async () => {
          try {
            const outcome = await finishAsCancelled();
            cancelledOutcome = outcome;
            return {
              finalResponse: outcome.response,
              completed: false,
              turns: outcome.steps,
              finishReason: 'cancelled',
            };
          } catch (error) {
            throw captureFatal(error);
          }
        },
      },
      hookSurface: {
        kind: 'reverse-only',
        runReverseStepStart: async ({ step, callIndex: turn }) => {
          try {
            await this.dispatchObserveHooks(CoreLifecycle.StepStart, {
              step,
              callIndex: turn,
              context: this.context,
              input: effectiveInput,
              agent: this.facade,
            });
            await this.flushPendingContributions({ factSink: facts });
          } catch (error) {
            throw captureFatal(error);
          }
        },
        runReverseStepFinish: async ({
          step,
          callIndex: turn,
          llmResponse,
          toolCallsCount,
          waitCalled,
        }) => {
          try {
            await ensureDeliveries(step);
            lastResponse = llmResponse.content ?? '';
            const decision = await ensureDecision(step);
            const stepFinishDecision = await this.dispatchGuardHooks(
              CoreLifecycle.StepFinish,
              {
                step,
                callIndex: turn,
                context: this.context,
                input: effectiveInput,
                agent: this.facade,
                llmResponse,
                toolCallsCount,
                hasActiveSubAgents: this.hasActiveSubAgents(),
                hasPendingMessages: this.hasPendingMessages(),
                hasPendingWakeups: this.collectPendingWakeups().length > 0,
                waitCalled,
              } satisfies StepFinishDecisionContext,
              decision.target,
              facts,
            );
            steps = step + 1;
            stepFinishDenied = stepFinishDecision.decision === Decision.Deny;
            await this.flushPendingContributions({ factSink: facts });
            return stepFinishDecision.decision;
          } catch (error) {
            throw captureFatal(error);
          }
        },
      },
      continuation: { kind: 'none' },
      modelControl: {
        kind: 'readonly',
        getLLMMeta: () => this.getModelControl().getLLMMeta(),
        hasModelResolver: () => this.getModelControl().hasModelResolver(),
        setModel: (presetName, opts) => this.getModelControl().setModel(presetName, opts),
        requestModel: async ({ step }) => {
          try {
            if (preparedStep !== step) await ensurePrepared(step);
          } catch (error) {
            throw captureFatal(error);
          }
          modelFailure = undefined;
          const requestMessages = preparedRequestMessages;
          const requestModelOnce = (): Promise<LLMResponse> =>
            runWithLogScope(
              { namespace: 'thread.host.llm', tags: ['llm'] },
              () =>
                withObservedModelRequest(() => {
                  const llm = this.getLLM();
                  if (!llm) {
                    throw new ThreadHostError(
                      'model_request_failed',
                      'ThreadHost.runInput requires an LLMClient (options.llm or options.config.llm)',
                      { stage: 'request' },
                    );
                  }
                  const chatOptions: LLMChatOptions | undefined = options.signal
                    ? { ...(options.llmOptions ?? {}), signal: options.signal }
                    : options.llmOptions;
                  return llm.chat(requestMessages, this.tools.getAll(), chatOptions);
                }),
            );
          try {
            const response = await requestModelWithAuthRecovery(requestModelOnce, {
              getLLMMeta: () => this.getModelControl().getLLMMeta(),
              hasModelResolver: () => this.getModelControl().hasModelResolver(),
              setModel: (presetName, opts) => this.getModelControl().setModel(presetName, opts),
            });
            providerStopReason = response.stopReason;
            return response;
          } catch (error) {
            if (
              !options.signal?.aborted
              && !(error instanceof Error && error.name === 'AbortError')
            ) {
              modelFailure = classifyExecutionError(error, {
                fallbackCategory: 'model_request_failed',
              });
            }
            throw error;
          }
        },
      },
      observation: {
        enterStep: () => {
          preparedStep = undefined;
          preparedFeatureStateRefs = [];
          preparedRequestPrefix = 0;
          preparedRequestLedgerPrefix = [];
          preparedRequestMessages = [];
          decisionState = undefined;
          deliveriesConfirmedForStep = undefined;
          modelFailure = undefined;
          stepFinishDenied = false;
        },
        recordUsage: ({ callIndex: turn, step, usage, model, timing }) => {
          this.usageStats.record(turn, step, usage, model, timing);
          this.pushOverviewSnapshot();
        },
        endCallUsage: (turn) => {
          this.usageStats.endCall(turn);
        },
        publishContext: async () => {
          try {
            await this.syncWorkingContext();
          } catch (error) {
            throw captureFatal(error);
          }
        },
        recordLegitimateEmpty: () => {
          // 合法空响应不落消息、不发事件。
        },
      },
      budget: {
        maxSteps,
        pendingWakeupCount: () => this.collectPendingWakeups().length,
      },
      transcript: {
        lastAssistantContent: () => (lastResponse.length > 0 ? lastResponse : undefined),
        lastMessageContent: () => lastResponse,
      },
    };

    const finishFromLoopResult = async (result: LoopResult): Promise<ThreadHostCallOutcome> => {
      const common = {
        inputId: pending.inputId,
        facts,
        decisionIds,
        toolCallIds,
        startedAt,
        input: effectiveInput,
        callIndex,
        turnId,
        observation,
        consumedInputIds,
        consumedSourceRefs,
        ...(source !== undefined ? { source } : {}),
        ...(sourceRef !== undefined ? { sourceRef } : {}),
      };
      if (result.finishReason === 'cancelled') {
        return await finishAsCancelled();
      }
      this.currentTurnId = null;
      if (result.finishReason === 'error') {
        const failure = modelFailure ?? result.error;
        const emptyExhausted =
          failure?.category === 'runtime_error'
          && failure.message === emptyResponseExhaustedMessage(MAX_EMPTY_RESPONSE_RETRIES);
        const reason = emptyExhausted ? 'empty_response' : (failure?.category ?? 'error');
        const message = failure?.message ?? 'unknown error';
        const error = {
          code: reason,
          message,
          ...(failure === modelFailure && typeof failure?.statusCode === 'number'
            ? { statusCode: failure.statusCode }
            : {}),
          ...(failure === modelFailure && typeof failure?.retryable === 'boolean'
            ? { retryable: failure.retryable }
            : {}),
        };
        const truncatedWithoutContent =
          failure?.category === 'output_truncated'
          && failure.message === TRUNCATED_WITHOUT_CONTENT_MESSAGE;
        const response = emptyExhausted || truncatedWithoutContent ? '' : lastResponse;
        return await this.finishCall({
          ...common,
          status: 'error',
          reason,
          response,
          steps,
          error,
          ...(currentModel() !== undefined ? { model: currentModel() } : {}),
        });
      }
      if (result.finishReason === 'limit_reached') {
        return await this.finishCall({
          ...common,
          status: 'limit_reached',
          reason: 'limit_reached',
          response: lastResponse,
          steps,
          ...(currentModel() !== undefined ? { model: currentModel() } : {}),
        });
      }
      // 完成态（含内核改判的 suspended）：suspended 由 finishCall 结合待唤醒工作统一裁定。
      return await this.finishCall({
        ...common,
        status: 'completed',
        reason: stepFinishDenied ? 'hook_denied' : 'completed',
        response: lastResponse,
        steps,
        ...(currentModel() !== undefined ? { model: currentModel() } : {}),
      });
    };

    try {
      const result = await runLoop(hostPorts, {
        callIndex,
        signal: options.signal,
      });
      if (haveFatal) throw fatalError;
      if (cancelledOutcome !== null) return cancelledOutcome;
      return await finishFromLoopResult(result);
    } catch (error) {
      this.currentTurnId = null;
      if (error instanceof ThreadHostLedgerRejection) {
        const finishedAt = this.now();
        const observationOutcome: CallOutcome = {
          status: 'failed',
          reason: 'error',
          response: lastResponse,
          steps,
          startedAt,
          finishedAt,
          error: { category: error.reason, message: error.message },
          ...buildExtras(this.collectPendingWakeups()),
        };
        this.finishCallObservation(observation, turnId, observationOutcome);
        this.emitTurnSessionEvent({ turn: callIndex, outcome: observationOutcome });
        return {
          status: 'rejected',
          reason: error.reason,
          inputId: pending.inputId,
          response: lastResponse,
          steps,
          decisionIds,
          toolCallIds,
          facts,
          error: { code: error.reason, message: error.message },
          ...buildExtras(this.collectPendingWakeups()),
          startedAt,
          finishedAt,
        };
      }
      if (error instanceof ThreadHostError) {
        const finishedAt = this.now();
        const observationOutcome: CallOutcome = {
          status: 'failed',
          reason: 'error',
          response: lastResponse,
          steps,
          startedAt,
          finishedAt,
          error: { category: error.code, message: error.message },
          ...buildExtras(this.collectPendingWakeups()),
        };
        this.finishCallObservation(observation, turnId, observationOutcome);
        this.emitTurnSessionEvent({ turn: callIndex, outcome: observationOutcome });
        return {
          status: 'error',
          reason: error.code,
          inputId: pending.inputId,
          response: lastResponse,
          steps,
          decisionIds,
          toolCallIds,
          facts,
          error: { code: error.code, message: error.message },
          ...buildExtras(this.collectPendingWakeups()),
          startedAt,
          finishedAt,
        };
      }
      const finishedAt = this.now();
      const observationOutcome: CallOutcome = {
        status: 'failed',
        reason: 'error',
        response: lastResponse,
        steps,
        startedAt,
        finishedAt,
        error: { category: 'exception', message: errorMessage(error) },
        ...buildExtras(this.collectPendingWakeups()),
      };
      this.finishCallObservation(observation, turnId, observationOutcome);
      this.emitTurnSessionEvent({ turn: callIndex, outcome: observationOutcome });
      throw error;
    }
  }

  private async finishCall(input: {
    readonly status: 'completed' | 'error' | 'cancelled' | 'limit_reached';
    readonly reason: string;
    readonly inputId: string;
    readonly response: string;
    readonly steps: number;
    readonly facts: EventEnvelope[];
    readonly decisionIds: string[];
    readonly toolCallIds: string[];
    readonly startedAt: number;
    readonly input: string;
    readonly callIndex: number;
    readonly turnId: string;
    readonly observation: RunObservationState;
    readonly error?: {
      readonly code: string;
      readonly message: string;
      readonly statusCode?: number;
      readonly retryable?: boolean;
    };
    readonly consumedInputIds?: readonly string[];
    readonly consumedSourceRefs?: readonly string[];
    readonly source?: string;
    readonly sourceRef?: string;
    readonly model?: ModelRequestOutcome;
    readonly interruptedBy?: string;
  }): Promise<ThreadHostCallOutcome> {
    const finishedAt = this.now();
    const pendingWakeups = this.collectPendingWakeups();
    const suspended = input.status === 'completed' && pendingWakeups.length > 0;
    const executionStatus: ExecutionStatus = suspended
      ? 'continued'
      : input.status === 'completed'
        ? 'completed'
        : input.status === 'cancelled'
          ? 'cancelled'
          : 'failed';
    const executionReason: ExecutionReason = suspended
      ? 'suspended'
      : input.status === 'completed'
        ? input.reason === 'hook_denied'
          ? 'completed'
          : 'completed'
        : input.status === 'cancelled'
          ? 'cancelled'
          : input.status === 'limit_reached'
            ? 'limit_reached'
            : 'error';
    const executionError: ExecutionError | undefined = input.error
      ? {
          category: input.error.code,
          message: input.error.message,
          ...(typeof input.error.statusCode === 'number'
            ? { statusCode: input.error.statusCode }
            : {}),
          ...(typeof input.error.retryable === 'boolean'
            ? { retryable: input.error.retryable }
            : {}),
        }
      : undefined;
    const extras = pickOutcomeExtras({
      pendingWakeups,
      ...(input.consumedInputIds !== undefined ? { consumedInputIds: input.consumedInputIds } : {}),
      ...(input.consumedSourceRefs !== undefined ? { consumedSourceRefs: input.consumedSourceRefs } : {}),
      ...(input.source !== undefined ? { source: input.source } : {}),
      ...(input.sourceRef !== undefined ? { sourceRef: input.sourceRef } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.interruptedBy !== undefined ? { interruptedBy: input.interruptedBy } : {}),
    });
    const outcome: CallOutcome = {
      status: executionStatus,
      reason: executionReason,
      response: input.response,
      steps: input.steps,
      startedAt: input.startedAt,
      finishedAt,
      ...(executionError ? { error: executionError } : {}),
      ...extras,
    };

    await this.dispatchObserveHooks(CoreLifecycle.CallFinish, {
      input: input.input,
      context: this.context,
      response: input.response,
      steps: input.steps,
      completed: executionStatus === 'completed',
      finishReason: executionReason,
      outcome,
    } satisfies CallFinishContext);
    this.finishCallObservation(input.observation, input.turnId, outcome);
    this.emitTurnSessionEvent({ turn: input.callIndex, outcome });
    await this.dispatchObserveHooks(CoreLifecycle.TurnSettled, {
      turnId: input.turnId,
      runtimeInstanceId: this.runtimeInstanceId,
      outcome,
      revoked: false,
      cause: null,
      agent: this.facade as unknown as TurnSettledContext['agent'],
    });
    await this.flushPendingContributions({ factSink: input.facts });

    return {
      status: suspended ? 'continued' : input.status,
      reason: suspended ? 'suspended' : input.reason,
      inputId: input.inputId,
      response: input.response,
      steps: input.steps,
      decisionIds: input.decisionIds,
      toolCallIds: input.toolCallIds,
      facts: input.facts,
      ...(input.error ? { error: input.error } : {}),
      ...extras,
      startedAt: input.startedAt,
      finishedAt,
    };
  }

  private async prepareToolCall(input: {
    readonly toolCall: ToolCall;
    readonly ledgerCallId: string;
    readonly step: number;
    readonly input: string;
    readonly signal?: AbortSignal;
    readonly facts: EventEnvelope[];
  }): Promise<PreparedToolOutcome> {
    const { toolCall, ledgerCallId, step, input: callInput, facts } = input;
    const toolName = toolCall.name;
    const tool = this.tools.get(toolName);
    const toolSource = this.tools.getSource(toolName);
    await this.syncWorkingContext();
    const hookContext = toolSource
      ? withMessageSource(this.context, toolSource)
      : this.context;
    const toolContextForHook: ToolContext = {
      call: toolCall,
      tool: tool as Tool,
      step,
      input: callInput,
      context: hookContext,
      getFeature: <T extends AgentFeature>(name: string): T | undefined =>
        this.features.get(name) as T | undefined,
    };
    const target: HookEffectTarget = { kind: 'tool-call', id: ledgerCallId };

    const guard = await this.dispatchGuardHooks(
      CoreLifecycle.ToolUse,
      toolContextForHook,
      target,
      facts,
    );
    if (guard.decision === Decision.Deny) {
      return {
        kind: 'immediate',
        result: buildHostErrorExecResult(guard.reason ?? 'Tool blocked by reverse hook'),
        tool,
        toolSource,
        hookContext,
        startedAt: this.now(),
      };
    }
    if (!tool || this.tools.isDisabled(toolName)) {
      const message = !tool
        ? `Tool "${toolName}" not found`
        : 'This tool is currently disabled and cannot be used.';
      return {
        kind: 'immediate',
        result: buildHostErrorExecResult(message),
        tool,
        toolSource,
        hookContext,
        startedAt: this.now(),
      };
    }

    let executionContext: ToolExecutionContext | undefined;
    for (const { pattern, injector } of this.contextInjectors) {
      const matches =
        typeof pattern === 'string'
          ? pattern === toolName
          : pattern.test(toolName);
      if (matches) {
        executionContext = {
          ...(executionContext ?? {}),
          ...injector(toolCall),
        };
      }
    }
    executionContext = {
      ...(executionContext ?? {}),
      ...(toolCall.id !== undefined ? { callId: toolCall.id } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      termination: () => null,
      registerContinuationRequest: () => undefined,
    };
    return { kind: 'execute', tool, toolSource, hookContext, executionContext };
  }

  private async runPreparedTool(input: {
    readonly prepared: Extract<PreparedToolOutcome, { kind: 'execute' }>;
    readonly toolCall: ToolCall;
    readonly ledgerCallId: string;
    readonly step: number;
    readonly callIndex: number;
    readonly input: string;
  }): Promise<PreparedToolRunOutcome> {
    const toolName = input.toolCall.name;
    const adapter = this.createToolSideEffectAdapter({
      tool: input.prepared.tool,
      toolCall: input.toolCall,
      ledgerCallId: input.ledgerCallId,
      toolName,
      executionContext: input.prepared.executionContext,
    });
    let run;
    try {
      run = await this.runtime.executeToolCall(
        {
          callId: input.ledgerCallId,
          toolName,
          input: input.toolCall.arguments,
        },
        adapter,
        this.nextMeta('tool.execute'),
      );
    } catch (error) {
      return {
        status: 'failed',
        facts: [],
        error: error instanceof Error ? error : new Error(String(error)),
      };
    }
    if (run.status === 'rejected') {
      return {
        status: 'failed',
        facts: [],
        error: new ThreadHostError(
          'tool_execution_failed',
          `tool "${toolName}" was rejected before execution: ${run.message}`,
          { reason: run.reason, callId: input.ledgerCallId, toolName },
        ),
      };
    }
    if (run.status === 'partial') {
      return {
        status: 'failed',
        facts: [run.started],
        error: new ThreadHostError(
          'tool_execution_failed',
          `tool "${toolName}" started but its result was not persisted: ${run.message}`,
          { reason: run.reason, callId: input.ledgerCallId, toolName },
        ),
      };
    }
    const entry = this.toolResults.get(input.ledgerCallId);
    if (!entry) {
      return {
        status: 'failed',
        facts: [run.started, run.stored],
        error: new ThreadHostError(
          'tool_execution_failed',
          `tool "${toolName}" completed without a host result entry`,
          { callId: input.ledgerCallId, toolName },
        ),
      };
    }
    return { status: 'executed', result: entry.result, facts: [run.started, run.stored] };
  }

  private async commitImmediateToolResult(input: {
    readonly toolCall: ToolCall;
    readonly prepared: Extract<PreparedToolOutcome, { kind: 'immediate' }>;
    readonly step: number;
    readonly callIndex: number;
    readonly input: string;
    readonly facts: EventEnvelope[];
  }): Promise<void> {
    await this.commitToolResultBlock(
      input.toolCall,
      input.prepared.result,
      input.prepared.toolSource,
      input.facts,
    );
    emitToolResultEvents(
      input.toolCall,
      input.prepared.result,
      input.callIndex,
      this.sessionEventSink,
    );
    await this.syncWorkingContext();
    await this.dispatchToolFinishedObserve({
      toolCall: input.toolCall,
      tool: input.prepared.tool,
      step: input.step,
      input: input.input,
      context: input.prepared.hookContext,
      result: input.prepared.result,
      startedAt: input.prepared.startedAt,
    });
  }

  private async commitPaddedInterruptedToolResult(input: {
    readonly toolCall: ToolCall;
    readonly callIndex: number;
    readonly facts: EventEnvelope[];
  }): Promise<void> {
    const result: ToolExecResult = buildInterruptedToolResult();
    await this.commitToolResultBlock(input.toolCall, result, undefined, input.facts);
    emitToolResultEvents(input.toolCall, result, input.callIndex, this.sessionEventSink);
    await this.syncWorkingContext();
  }

  private async finalizeExecutedTool(input: {
    readonly toolCall: ToolCall;
    readonly ledgerCallId: string;
    readonly prepared: Extract<PreparedToolOutcome, { kind: 'execute' }>;
    readonly step: number;
    readonly callIndex: number;
    readonly input: string;
    readonly startedAt: number;
    readonly runFacts: readonly EventEnvelope[];
    readonly rawResult: ToolExecResult;
    readonly facts: EventEnvelope[];
    readonly toolCallIds: string[];
  }): Promise<boolean> {
    const toolName = input.toolCall.name;
    input.facts.push(...input.runFacts);
    input.toolCallIds.push(input.ledgerCallId);
    let deliveredResult = input.rawResult;
    const transformed = await this.dispatchTransformHooks({
      toolCall: input.toolCall,
      ledgerCallId: input.ledgerCallId,
      toolName,
      tool: input.prepared.tool,
      step: input.step,
      result: deliveredResult,
      facts: input.facts,
    });
    deliveredResult = transformed;

    if (
      deliveredResult.effectiveCall &&
      input.prepared.tool.rewritable === true &&
      deliveredResult.effectiveCall.id === input.toolCall.id &&
      this.tools.has(deliveredResult.effectiveCall.name)
    ) {
      // 已提交的 assistant 块不可改写；工具执行参数改写仅作用于本次执行/结果，
      // 历史变换必须走 Session 接续编排。
      this.logger.debug('effectiveCall rewrite is not applied to committed assistant block', {
        threadId: this.threadId,
        toolName,
        callId: input.ledgerCallId,
      });
    }

    const committedResult = await this.commitToolResultBlock(
      input.toolCall,
      deliveredResult,
      input.prepared.toolSource,
      input.facts,
    );
    emitToolResultEvents(
      input.toolCall,
      deliveredResult,
      input.callIndex,
      this.sessionEventSink,
    );
    await this.syncWorkingContext();
    const blockMessage = committedResult.message;
    this.pendingToolDeliveries.set(input.ledgerCallId, {
      toolName,
      toolCallId: typeof blockMessage.toolCallId === 'string'
        ? blockMessage.toolCallId
        : input.toolCall.id,
      content: typeof blockMessage.content === 'string' ? blockMessage.content : '',
    });
    await this.dispatchToolFinishedObserve({
      toolCall: input.toolCall,
      tool: input.prepared.tool,
      step: input.step,
      input: input.input,
      context: input.prepared.hookContext,
      result: deliveredResult,
      startedAt: input.startedAt,
    });
    return deliveredResult.interrupted?.reason === 'user';
  }

  private async executeToolBatch(input: {
    readonly toolCalls: readonly ToolCall[];
    readonly decisionId: string;
    readonly step: number;
    readonly callIndex: number;
    readonly input: string;
    readonly signal?: AbortSignal;
    readonly facts: EventEnvelope[];
    readonly toolCallIds: string[];
  }): Promise<{ readonly interrupted: boolean; readonly waitCalled: boolean }> {
    const { toolCalls, decisionId, step, callIndex, input: callInput, signal, facts, toolCallIds } = input;
    const ledgerCallIdAt = (index: number): string =>
      `${decisionId}:${index}:${toolCalls[index]!.id || 'call'}`;
    type ImmediateEntry = {
      readonly prepared: Extract<PreparedToolOutcome, { kind: 'immediate' }>;
      readonly ledgerCallId: string;
    };
    type ExecuteEntry = {
      readonly prepared: Extract<PreparedToolOutcome, { kind: 'execute' }>;
      readonly ledgerCallId: string;
    };
    type RunEntry = {
      readonly startedAt: number;
      readonly result: ToolExecResult;
      readonly facts: readonly EventEnvelope[];
    };
    return await runToolBatch<ImmediateEntry, ExecuteEntry, RunEntry>({
      toolCalls,
      ...(signal ? { signal } : {}),
      callbacks: {
        isExclusive: (name) => this.tools.isExclusive(name),
        isParallelizable: (name) => this.tools.isParallelizable(name),
        prepare: async (toolCall, index) => {
          const ledgerCallId = ledgerCallIdAt(index);
          const prepared = await this.prepareToolCall({
            toolCall,
            ledgerCallId,
            step,
            input: callInput,
            ...(signal ? { signal } : {}),
            facts,
          });
          if (prepared.kind === 'immediate') {
            return { kind: 'immediate', value: { prepared, ledgerCallId } };
          }
          return { kind: 'execute', value: { prepared, ledgerCallId } };
        },
        execute: async (toolCall, _index, entry) => {
          const startedAt = this.now();
          const outcome = await this.runPreparedTool({
            prepared: entry.prepared,
            toolCall,
            ledgerCallId: entry.ledgerCallId,
            step,
            callIndex,
            input: callInput,
          });
          if (outcome.status === 'failed') {
            facts.push(...outcome.facts);
            throw outcome.error;
          }
          return { startedAt, result: outcome.result, facts: outcome.facts };
        },
        commitExclusiveRejected: async (calls, violation) => {
          for (const call of calls) {
            const failResult: ToolExecResult = buildErrorExecResult(violation.message);
            await this.commitToolResultBlock(call, failResult, undefined, facts);
            emitToolResultEvents(call, failResult, callIndex, this.sessionEventSink);
            await this.syncWorkingContext();
          }
        },
        commitImmediate: async (toolCall, _index, entry) => {
          await this.commitImmediateToolResult({
            toolCall,
            prepared: entry.prepared,
            step,
            callIndex,
            input: callInput,
            facts,
          });
        },
        commitExecuted: async (toolCall, _index, entry, run) => {
          return await this.finalizeExecutedTool({
            toolCall,
            ledgerCallId: entry.ledgerCallId,
            prepared: entry.prepared,
            step,
            callIndex,
            input: callInput,
            startedAt: run.startedAt,
            runFacts: run.facts,
            rawResult: run.result,
            facts,
            toolCallIds,
          });
        },
        commitPadded: async (toolCall) => {
          await this.commitPaddedInterruptedToolResult({
            toolCall,
            callIndex,
            facts,
          });
        },
      },
    });
  }

  /**
   * 以“实际发给模型的请求包含目标工具结果且返回了响应”为正向证据，确认对应
   * 工具调用的 `tool.result.delivered`。Hook 删除/跳过工具消息、请求失败或没有
   * 下一次请求时保持未确认（账本仍为 stored），绝不伪造交付事实。
   */
  /**
   * 重启/恢复后从权威事实重建“结果已持久但尚未确认交付”的候选：
   * 仅当运行时结果为 stored、真实工具结果块（producer=tool-runner）已提交且
   * 实际请求包含同一结果正文时才登记。unknown/reconcile 占位或已被接续略去的
   * 结果不会被误确认。
   */
  private enqueueStoredToolDeliveries(
    prefix: readonly EventEnvelope[],
    requestMessages: readonly Message[],
  ): void {
    const stored = projectToolOutcomes(prefix).calls.filter((call) => call.status === 'stored');
    if (stored.length === 0) return;
    const blocks = projectContextBlocks(prefix).blocks;
    for (const call of stored) {
      if (this.pendingToolDeliveries.has(call.callId)) continue;
      const supported = blocks.filter(
        (block) =>
          block.message.role === 'tool'
          && block.producer === 'tool-runner'
          && typeof block.message.toolCallId === 'string'
          && call.callId.endsWith(`:${block.message.toolCallId}`),
      );
      const block = supported[supported.length - 1];
      if (!block || typeof block.message.toolCallId !== 'string') continue;
      const content = typeof block.message.content === 'string' ? block.message.content : '';
      const present = requestMessages.some(
        (message) =>
          message.role === 'tool'
          && message.toolCallId === block.message.toolCallId
          && message.content === content,
      );
      if (!present) continue;
      this.pendingToolDeliveries.set(call.callId, {
        toolName: call.toolName,
        toolCallId: block.message.toolCallId,
        content,
      });
    }
  }

  private async confirmPendingToolDeliveries(
    requestMessages: readonly Message[],
    facts: EventEnvelope[],
  ): Promise<void> {
    if (this.pendingToolDeliveries.size === 0) return;
    const consumedIndexes = new Set<number>();
    for (const [ledgerCallId, pending] of [...this.pendingToolDeliveries.entries()]) {
      const matchIndex = requestMessages.findIndex(
        (message, index) =>
          !consumedIndexes.has(index)
          && message.role === 'tool'
          && message.toolCallId === pending.toolCallId
          && message.content === pending.content,
      );
      if (matchIndex < 0) continue;
      consumedIndexes.add(matchIndex);
      const delivery = await this.runtime.deliverToolResult(
        ledgerCallId,
        this.nextMeta('tool.deliver'),
      );
      if (delivery.status === 'rejected') {
        throw new ThreadHostError(
          'tool_execution_failed',
          `tool "${pending.toolName}" result was sent to the model but delivery evidence was rejected: ${delivery.message}`,
          { reason: delivery.reason, callId: ledgerCallId, toolName: pending.toolName },
        );
      }
      facts.push(delivery.fact);
      this.pendingToolDeliveries.delete(ledgerCallId);
    }
  }

  private createToolSideEffectAdapter(input: {
    readonly tool: Tool;
    readonly toolCall: ToolCall;
    readonly ledgerCallId: string;
    readonly toolName: string;
    readonly executionContext: ToolExecutionContext;
  }): ToolSideEffectAdapter {
    const { tool, toolCall, ledgerCallId, toolName, executionContext } = input;
    return {
      execute: async (
        request: ToolEffectRequest,
        checkpoint: ToolEffectCheckpoint,
      ): Promise<ToolEffectResult> => {
        const key = request.idempotencyKey;
        if (this.effectJournal.get(key)?.state === 'completed') {
         throw new ThreadHostError(
            'tool_execution_failed',
            `tool "${toolName}" side effect already completed for idempotency key`,
            { callId: ledgerCallId, toolName },
          );
        }
        this.effectJournal.set(key, { state: 'started', toolName });
        await checkpoint('during-side-effect');
        emitNotification(createToolStart(toolName, toolCall.id));
        const executionStartedAt = this.now();
        const outcome = await executeToolWithTermination({
          tool,
          call: toolCall,
          context: executionContext,
          ...(executionContext.signal ? { externalSignal: executionContext.signal } : {}),
          execute: (executionContextForTool) =>
            tool.execute(toolCall.arguments ?? {}, executionContextForTool),
        });
        const result = toToolExecResult(outcome, { includeErrorField: true });
        emitNotification(
          createToolComplete(
            toolName,
            result.success,
            Math.max(0, this.now() - executionStartedAt),
            toolCall.id,
          ),
        );
        const digest = digestToolResult(result);
        this.effectJournal.set(key, { state: 'completed', digest, toolName });
        const entry: ThreadHostToolResultEntry = {
          threadId: this.threadId,
          callId: ledgerCallId,
          toolName,
          resultDigest: digest,
          result,
          createdAt: this.now(),
        };
        this.toolResults.set(ledgerCallId, entry);
        await this.toolResultArchive.put(entry);
        return { resultDigest: digest };
      },
      reconcile: async (request: ToolReconcileRequest): Promise<ToolReconcileEvidence> => {
        if (this.options.toolReconcile) {
          return this.options.toolReconcile(request);
        }
        const journal = this.effectJournal.get(request.idempotencyKey);
        if (journal?.state === 'completed' && journal.digest) {
          return { outcome: 'executed', resultDigest: journal.digest };
        }
        const entry =
          this.toolResults.get(request.callId) ??
          (await this.toolResultArchive.get(this.threadId, request.callId));
        if (entry) {
          return { outcome: 'executed', resultDigest: entry.resultDigest };
        }
        throw new ThreadHostError(
          'tool_reconcile_unavailable',
          `cannot prove whether "${request.toolName}" side effect happened; provide toolReconcile capability evidence`,
          {
            callId: request.callId,
            toolName: request.toolName,
            idempotencyKey: toolEffectIdempotencyKey(this.threadId, request.callId),
          },
        );
      },
    };
  }

  private async commitToolResultBlock(
    toolCall: ToolCall,
    result: ToolExecResult,
    source: string | undefined,
    facts: EventEnvelope[],
  ): Promise<{ readonly message: BlockMessage }> {
    return this.commitBlockMessage({
      producer: 'tool-runner',
      kind: 'tool',
      message: buildToolBlockMessage(toolCall, result, source),
      factSink: facts,
    });
  }

  private async dispatchToolFinishedObserve(input: {
    readonly toolCall: ToolCall;
    readonly tool: Tool | undefined;
    readonly step: number;
    readonly input: string;
    readonly context: Context;
    readonly result: ToolExecResult;
    readonly startedAt: number;
  }): Promise<void> {
    const { toolCall, tool, step, input: callInput, context, result, startedAt } = input;
    const decisionContext: ToolFinishedDecisionContext = {
      success: result.success,
      delivered: result,
      data: result.result,
      ...(result.error !== undefined ? { error: result.error } : {}),
      duration: Math.max(0, this.now() - startedAt),
      call: toolCall,
      tool: tool as Tool,
      step,
      input: callInput,
      context,
      getFeature: <T extends AgentFeature>(name: string): T | undefined =>
        this.features.get(name) as T | undefined,
      toolName: toolCall.name,
    };
    await this.dispatchObserveHooks(CoreLifecycle.ToolFinished, decisionContext);
  }

  // ========== 内部：Hooks ==========

  /**
   * 回合因 AbortSignal / interrupt() 进入取消终态时派发 TurnInterrupted（每轮至多一次）。
   * 上下文形状与 `TurnInterruptedContext` 一致；ThreadHost 没有 TurnAuthority 撤销模型，
   * 因此 `callActive` 按触发时仍在执行填 true，`cause` 取打断方申报值（缺省 null）。
   */
  private async dispatchTurnInterrupted(input: {
    readonly observation: RunObservationState;
    readonly turnId: string;
    readonly cause?: string | null;
  }): Promise<void> {
    if (input.observation.turnInterrupted) return;
    input.observation.turnInterrupted = true;
    await this.dispatchObserveHooks(CoreLifecycle.TurnInterrupted, {
      turnId: input.turnId,
      runtimeInstanceId: this.runtimeInstanceId,
      cause: input.cause ?? null,
      revokedAt: this.now(),
      callActive: true,
      agent: this.facade as unknown as TurnInterruptedContext['agent'],
    } satisfies TurnInterruptedContext);
  }

  private async dispatchObserveHooks(
    lifecycle: CoreLifecycle,
    context: Record<string, unknown> | object,
  ): Promise<void> {
    const hooks = this.hooksRegistry.get(lifecycle).filter((hook) => hook.enabled);
    if (hooks.length === 0) return;
    for (const hook of orderHooks(hooks)) {
      const method = (hook.feature as unknown as Record<string, unknown>)[hook.methodName];
      if (typeof method !== 'function') continue;
      const window = createContextWriteWindow();
      const featureContext = this.bindHookContext(hook, context, this.context, window.guard);
      try {
        await this.invokeWithWriteWindow(window, () =>
          runWithLogScope(
            {
              feature: hook.feature.name,
              lifecycle,
              hookMethod: hook.methodName,
              hookKind: hook.kind,
              namespace: 'thread.host.hook',
              tags: [`feature:${hook.feature.name}`, `hook:${lifecycle}`],
            },
            () => (method as (this: unknown, ctx: unknown) => unknown).call(hook.feature, featureContext),
          ),
        );
        this.captureWorkingContributions();
      } catch (error) {
        this.restoreWorkingContext([...this.committedSurfaceMessages, ...this.pendingContributions]);
        this.logger.warn('observe hook execution failed', {
          feature: hook.feature.name,
          lifecycle,
          method: hook.methodName,
          message: errorMessage(error),
        });
      }
    }
  }

  private async dispatchGuardHooks(
    lifecycle: CoreLifecycle,
    context: Record<string, unknown> | object,
    target: HookEffectTarget,
    facts: EventEnvelope[],
  ): Promise<{ readonly decision: Decision; readonly reason?: string; readonly metadata?: Record<string, unknown> }> {
    const hooks = this.hooksRegistry.get(lifecycle).filter((hook) => hook.enabled);
    if (hooks.length === 0) return { decision: Decision.Continue };
    for (const hook of orderHooks(hooks)) {
      const method = (hook.feature as unknown as Record<string, unknown>)[hook.methodName];
      if (typeof method !== 'function') continue;
      const window = createContextWriteWindow();
      const featureContext = this.bindHookContext(hook, context, this.context, window.guard);
      const argumentsBefore = this.snapshotToolArguments(context);
      let returned: unknown;
      let hookFailed = false;
      try {
        returned = await this.invokeWithWriteWindow(window, () =>
          runWithLogScope(
            {
              feature: hook.feature.name,
              lifecycle,
              hookMethod: hook.methodName,
              hookKind: hook.kind,
              namespace: 'thread.host.hook',
              tags: [`feature:${hook.feature.name}`, `hook:${lifecycle}`],
            },
            () => (method as (this: unknown, ctx: unknown) => unknown).call(hook.feature, featureContext),
          ),
        );
      } catch (error) {
        hookFailed = true;
        this.restoreWorkingContext([...this.committedSurfaceMessages, ...this.pendingContributions]);
        const message = errorMessage(error);
        this.logger.warn('hook execution failed', {
          feature: hook.feature.name,
          lifecycle,
          method: hook.methodName,
          message,
        });
        if (hook.kind === 'guard') {
          await this.recordHookEffect(
            hook,
            'error',
            target,
            { feature: hook.feature.name, method: hook.methodName, message },
            facts,
          );
        }
      }
      if (hookFailed) continue;
      this.captureWorkingContributions();
      if (hook.kind !== 'guard') continue;
      const argumentsAfter = this.snapshotToolArguments(context);
      if (
        argumentsBefore !== null &&
        argumentsAfter !== null &&
        argumentsBefore !== argumentsAfter
      ) {
        await this.recordHookEffect(
          hook,
          'rewrite',
          target,
          {
            feature: hook.feature.name,
            method: hook.methodName,
            ...(isRecord(context) && isRecord(context.call) && typeof context.call.name === 'string'
              ? { toolName: context.call.name }
              : {}),
          },
          facts,
        );
      }
      const decision = normalizeDecision(returned as DecisionResult);
      if (decision === Decision.Deny || decision === Decision.Approve) {
        const reason =
          isRecord(returned) && typeof returned.reason === 'string'
            ? returned.reason
            : undefined;
        await this.recordHookEffect(
          hook,
          decision === Decision.Deny ? 'deny' : 'allow',
          target,
          {
            feature: hook.feature.name,
            method: hook.methodName,
            ...(reason ? { reason } : {}),
          },
          facts,
        );
        return {
          decision,
          ...(reason ? { reason } : {}),
          ...(isRecord(returned) && isRecord(returned.metadata)
            ? { metadata: returned.metadata }
            : {}),
        };
      }
    }
    return { decision: Decision.Continue };
  }

  private async dispatchTransformHooks(input: {
    readonly toolCall: ToolCall;
    readonly ledgerCallId: string;
    readonly toolName: string;
    readonly tool: Tool;
    readonly step: number;
    readonly result: ToolExecResult;
    readonly facts: EventEnvelope[];
  }): Promise<ToolExecResult> {
    const hooks = this.hooksRegistry
      .get(CoreLifecycle.ToolResultTransform)
      .filter((hook) => hook.enabled);
    if (hooks.length === 0) return input.result;
    const target: HookEffectTarget = { kind: 'tool-call', id: input.ledgerCallId };
    let current = input.result;
    for (const hook of hooks) {
      const method = (hook.feature as unknown as Record<string, unknown>)[hook.methodName];
      if (typeof method !== 'function') continue;
      const transformContext: ToolResultTransformContext = {
        toolName: input.toolName,
        call: input.toolCall,
        result: current,
        step: input.step,
      };
      let returned: unknown;
      try {
        returned = await runWithLogScope(
          {
            feature: hook.feature.name,
            lifecycle: CoreLifecycle.ToolResultTransform,
            hookMethod: hook.methodName,
            hookKind: 'transform',
            namespace: 'thread.host.hook',
            tags: [`feature:${hook.feature.name}`, 'hook:ToolResultTransform'],
          },
          () => (method as (this: unknown, ctx: unknown) => unknown).call(hook.feature, transformContext),
        );
      } catch (error) {
        const message = errorMessage(error);
        this.logger.warn('transform hook execution failed', {
          feature: hook.feature.name,
          method: hook.methodName,
          message,
        });
        await this.recordHookEffect(
          hook,
          'error',
          target,
          { feature: hook.feature.name, method: hook.methodName, message },
          input.facts,
        );
        continue;
      }
      if (returned === undefined) continue;
      const next = returned as ToolExecResult;
      let changed: boolean;
      try {
        changed = sha256Prefixed(current) !== sha256Prefixed(next);
      } catch {
        changed = true;
      }
      if (changed) {
        current = next;
        await this.recordHookEffect(
          hook,
          'rewrite',
          target,
          {
            feature: hook.feature.name,
            method: hook.methodName,
            toolName: input.toolName,
          },
          input.facts,
        );
      }
    }
    return current;
  }

  private snapshotToolArguments(context: Record<string, unknown> | object): string | null {
    if (!isRecord(context) || !isRecord(context.call)) return null;
    try {
      return stableStringify(context.call.arguments ?? {});
    } catch {
      return null;
    }
  }

  private bindHookContext(
    hook: RegisteredHook,
    context: Record<string, unknown> | object,
    baseContext: Context = this.context,
    guard?: ContextWriteGuardState,
  ): Record<string, unknown> | object {
    if (isRecord(context) && 'context' in context && context.context instanceof Context) {
      const writable = guard
        ? createGuardedContextView(baseContext, guard)
        : baseContext;
      return {
        ...context,
        context: withMessageSource(writable, hook.feature.name),
      };
    }
    return context;
  }

  private async recordHookEffect(
    hook: RegisteredHook,
    effect: HookBehaviorEffect,
    target: HookEffectTarget,
    detail: unknown,
    facts: EventEnvelope[],
  ): Promise<void> {
    const result = await this.composition.recordHookEffect(
      {
        hookName: `${hook.feature.name}.${hook.methodName}`,
        effect,
        target,
        detail,
      },
      this.nextMeta('hook.effect'),
    );
    if (result.status === 'rejected') {
      throw new ThreadHostError(
        'hook_effect_failed',
        `hook effect "${effect}" could not be recorded: ${result.message}`,
        { reason: result.reason, hook: `${hook.feature.name}.${hook.methodName}` },
      );
    }
    if (result.status === 'not_recorded') return;
    facts.push(result.fact);
  }

  // ========== 内部：Feature 状态 ==========

  private async captureFeatureStatesInternal(reason: string): Promise<{
    readonly facts: readonly EventEnvelope[];
    readonly refs: FeatureStateVersionRef[];
    readonly statelessAssembly: boolean;
    readonly projection: FeatureStateProjection | null;
  }> {
    const stateful = this.orderedFeatures.filter((feature) => hasRestorableState(feature));
    if (stateful.length === 0) {
      return { facts: [], refs: [], statelessAssembly: true, projection: null };
    }
    const automatic = reason.startsWith('before-decision');
    // 正常 Session 接续不重建 Feature 实例，业务内存连续，但前一代 live 视图
    // 因 head 改变按契约派生为 unproven(context_changed)；此时允许下一次
    // 自动捕获在新 Session 下显式记录新的状态版本。其它 unproven/恢复
    // 失败仍不得把缺失的连续性伪装成 live，必须由宿主显式收敛。
    const result = await this.composition.captureFeatureStates(
      stateful.map((feature) => ({
        featureId: feature.name,
        scope: this.featureStateScope,
        restoreReason: reason,
        captureState: () => {
          try {
            return feature.captureState!();
          } catch (error) {
            throw new ThreadHostError(
              'state_capture_failed',
              `feature "${feature.name}" captureState failed: ${errorMessage(error)}`,
              { feature: feature.name },
            );
          }
        },
      })),
      {
        automatic,
        allowSessionTransition: this.sessionTransitionContinuity,
        dedupeUnchanged: automatic,
        nextMeta: () => this.nextMeta('feature.capture'),
      },
    );
    if (result.status === 'rejected') {
      throw new ThreadHostError(
        'state_capture_failed',
        `feature state capture rejected: ${result.message}`,
        { reason: result.reason },
      );
    }
    const { facts, projection } = result;
    const statefulNames = new Set(stateful.map((feature) => feature.name));
    const refs: FeatureStateVersionRef[] = [];
    for (const view of projection.views) {
      if (
        !statefulNames.has(view.featureId) ||
        view.scope !== this.featureStateScope ||
        (view.status !== 'live' && view.status !== 'restored') ||
        view.version === null
      ) {
        continue;
      }
      refs.push({
        featureId: view.featureId,
        scope: view.scope,
        version: view.version,
      });
    }
    const capturedFeatureIds = facts
      .map((fact) => (fact.payload as { readonly featureId?: string }).featureId)
      .filter((featureId): featureId is string => typeof featureId === 'string');
    // 账本状态快照已落定：以通知信号告知观察面本次捕获了哪些 feature，
    // 订阅方据此重读投影（一次捕获多个 feature 只发一条；同内容去重不产生事实时不发）。
    if (capturedFeatureIds.length > 0) {
      this.deliverObserverNotification({
        type: 'feature.state.captured',
        category: 'event',
        timestamp: Date.now(),
        data: { featureIds: capturedFeatureIds, reason },
      });
    }
    return { facts, refs, statelessAssembly: false, projection };
  }

  // ========== 内部：观察面投递 ==========

  private observationScope(): ThreadHostObservationScope {
    return {
      threadId: this.threadId,
      sessionId: this.sessionId,
      generation: this.generation,
      ...(this.options.agentId !== undefined ? { agentId: this.options.agentId } : {}),
    };
  }

  private deliverObserverNotification(notification: Notification): void {
    const observer = this.options.observer;
    if (!observer?.onNotification || this.observerClosed) return;
    try {
      observer.onNotification(notification, this.observationScope());
    } catch (error) {
      this.logger.warn('observer.onNotification failed', {
        type: notification.type,
        message: errorMessage(error),
      });
    }
  }

  private deliverObserverSessionEvent(event: SessionEvent): void {
    const observer = this.options.observer;
    if (!observer?.onSessionEvent || this.observerClosed) return;
    try {
      observer.onSessionEvent(event, this.observationScope());
    } catch (error) {
      this.logger.warn('observer.onSessionEvent failed', {
        type: event.type,
        message: errorMessage(error),
      });
    }
  }

  /**
   * 回合终态会话事件：completed → turn.completed（带本 call 用量汇总与 outcome 透传字段），
   * cancelled → turn.cancelled，其余失败（含 limit_reached / rejected / error）→ turn.failed。
   */
  private emitTurnSessionEvent(input: {
    readonly turn: number;
    readonly outcome: CallOutcome;
  }): void {
    if (input.outcome.status === 'completed' || input.outcome.reason === 'suspended') {
      const callUsage = this.usageStats.getCallUsage(input.turn)?.totalUsage;
      emitTurnCompleted(
        input.turn,
        callUsage
          ? {
              inputTokens: callUsage.inputTokens,
              outputTokens: callUsage.outputTokens,
              totalTokens: callUsage.totalTokens,
            }
          : undefined,
        input.outcome,
        this.sessionEventSink,
      );
      return;
    }
    if (input.outcome.status === 'cancelled') {
      emitTurnCancelled(input.turn, input.outcome, this.sessionEventSink);
      return;
    }
    emitTurnFailed(input.turn, input.outcome, this.sessionEventSink);
  }

  private publishExecutionStatusToObserver(): void {
    const observer = this.options.observer;
    if (!observer?.onExecutionStatus || this.observerClosed) return;
    const snapshot = this.executionStatus.read(this.runtimeInstanceId);
    try {
      observer.onExecutionStatus(snapshot, this.observationScope());
    } catch (error) {
      this.logger.warn('observer.onExecutionStatus failed', {
        runtimeInstanceId: snapshot.runtimeInstanceId,
        message: errorMessage(error),
      });
    }
  }

  private publishExecutionFinishToObserver(turnId: string, outcome: CallOutcome): void {
    if (this.observerClosed) return;
    this.deliverObserverNotification({
      type: 'execution.finish',
      category: 'event',
      timestamp: outcome.finishedAt,
      data: {
        turnId,
        runtimeInstanceId: this.readExecutionStatus().runtimeInstanceId,
        outcome,
      },
    });
  }

  /** 单次 call 的观察收口：call.finish 通知、segment 收尾与执行状态终态（幂等）。 */
  private finishCallObservation(
    observation: RunObservationState,
    turnId: string,
    outcome: CallOutcome,
  ): void {
    if (!observation.started || observation.finished) return;
    observation.finished = true;
    emitNotification(createCallFinish(outcome));
    observation.segment?.finish(outcome);
    observation.segment = undefined;
    this.executionStatus.finishTurn(turnId, outcome);
  }

  private settleObservationOnFailure(
    observation: RunObservationState,
    turnId: string,
    startedAt: number,
    category: string,
    message: string,
  ): void {
    this.finishCallObservation(observation, turnId, {
      status: 'failed',
      reason: 'error',
      response: '',
      steps: 0,
      startedAt,
      finishedAt: this.now(),
      error: { category, message },
    });
  }

  // ========== 内部：辅助 ==========

  private authorityRejection(
    projection: Awaited<ReturnType<ThreadEventStore['readProjection']>>,
  ): { readonly reason: ThreadEventRejectionReason; readonly message: string } | null {
    if (projection.deleted) {
      return { reason: 'thread_deleted', message: `thread "${this.threadId}" is deleted` };
    }
    if (projection.archived) {
      return { reason: 'thread_archived', message: `thread "${this.threadId}" is archived` };
    }
    if (projection.runtimeGeneration !== this.generation) {
      return {
        reason: 'stale_generation',
        message: `runtime generation ${this.generation} is not the current generation ${projection.runtimeGeneration}`,
      };
    }
    if (projection.runtimeStatus !== 'running') {
      return {
        reason: 'runtime_not_running',
        message: `thread "${this.threadId}" runtime is stopped`,
      };
    }
    if (projection.headFrozen) {
      return {
        reason: 'succession_active',
        message: `thread "${this.threadId}" head is frozen by succession`,
      };
    }
    if (projection.headSessionId !== this.sessionId) {
      return {
        reason: 'session_not_authority',
        message: `session "${this.sessionId}" is not the authoritative head "${projection.headSessionId}"`,
      };
    }
    return null;
  }

  private rejectedOutcome(
    reason: ThreadEventRejectionReason | string,
    message: string,
    startedAt: number,
    inputId: string | null,
    progress?: {
      readonly facts?: EventEnvelope[];
      readonly decisionIds?: string[];
      readonly toolCallIds?: string[];
    },
    extras?: ThreadHostOutcomeExtras,
  ): ThreadHostCallOutcome {
    return {
      status: 'rejected',
      reason: String(reason),
      inputId,
      response: '',
      steps: 0,
      decisionIds: progress?.decisionIds ?? [],
      toolCallIds: progress?.toolCallIds ?? [],
      facts: progress?.facts ?? [],
      error: { code: String(reason), message },
      ...(extras ?? {}),
      startedAt,
      finishedAt: this.now(),
    };
  }

  private ensureNotDisposed(): void {
    if (this.disposed) {
      throw new ThreadHostError('host_disposed', 'ThreadHost has been disposed');
    }
  }

  private makeId(prefix: string): string {
    this.idCounter += 1;
    if (this.options.idFactory) {
      return this.options.idFactory(`${prefix}-${this.idCounter}`);
    }
    return `${prefix}-${this.idPrefix}-${this.idCounter}`;
  }

  private nextMeta(cause: string): RuntimeFactMeta {
    return {
      eventId: this.makeId('event'),
      idempotencyKey: this.makeId('key'),
      cause,
    };
  }
}

export async function assembleThreadHost(options: ThreadHostOptions): Promise<ThreadHost> {
  return ThreadHost.assemble(options);
}
