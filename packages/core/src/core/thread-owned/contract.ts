/**
 * Thread-Owned Persistence 0.3.0 Core 最小事件边界（WO-01 / WO-03 / WO-04）。
 *
 * 提供纯函数形式的已提交前缀校验、幂等/顺序/归属判定、Session succession、
 * Runtime generation 恢复与工具三态状态机、世代 fence 与确定性投影。所有
 * 投影都从已提交事实前缀重新求出，不接受外部投影或内存状态作为写入依据；
 * 持久化存储与重启回放由 WO-02 承接。
 */

import { createHash } from 'crypto';

import type {
  AxSurfaceEntry,
  BindingCreatedPayload,
  BindingReconcileOutcome,
  BindingReconciledPayload,
  BindingResultDeliveredPayload,
  BindingResultReceivedPayload,
  BindingStatus,
  BlockCommittedPayload,
  BlockRetiredPayload,
  CommittedPrefixValidation,
  ContextBlockRetireStatus,
  ContextBlockStatus,
  CompositionDeclaredVersion,
  CompositionRevision,
  CompositionRevisionCommittedPayload,
  CompositionRevisionRolledBackPayload,
  CompositionRevisionSpec,
  CompositionRevisionStagedPayload,
  CompositionRollbackRecord,
  DecisionRecordedPayload,
  EventEnvelope,
  FeatureStateCapturedPayload,
  FeatureStateRestoreStatus,
  FeatureStateRestoredPayload,
  FeatureStateSource,
  FeatureStateVersionRef,
  FeatureStateView,
  FeatureStateViewStatus,
  FrameworkControlProjection,
  HookBehaviorEffect,
  HookEffectRecordedPayload,
  HookEffectTarget,
  InputAcceptedPayload,
  InputConsumedPayload,
  InputReceipt,
  RuntimeRecoveredPayload,
  RuntimeStatus,
  RuntimeStoppedPayload,
  SessionSuccessorPreparedPayload,
  SessionSuccessorReadyPayload,
  SuccessionFailedPayload,
  SuccessionPhase,
  SuccessionProjection,
  SuccessionRequestedPayload,
  ThreadCreatedPayload,
  ThreadEventCommitRequest,
  ThreadEventCommitResult,
  ThreadEventKind,
  ThreadEventPayloads,
  ThreadEventRejectionReason,
  ThreadHeadAdvancedPayload,
  ThreadId,
  ToolCallProjection,
  ToolCallStartedPayload,
  ToolCallStatus,
  ToolOutcomeProjection,
  ToolOutcomeReconciledPayload,
  ToolResultDeliveredPayload,
  ToolResultStoredPayload,
} from './types.js';

/** 非预期的事件契约输入（损坏前缀、非法类型等）以显式错误拒绝。 */
export class ThreadOwnedValidationError extends Error {
  readonly code = 'invalid_thread_owned_event';
  readonly reason: ThreadEventRejectionReason;

  constructor(reason: ThreadEventRejectionReason, message: string) {
    super(message);
    this.name = 'ThreadOwnedValidationError';
    this.reason = reason;
  }
}

type PayloadOfKind = {
  [K in ThreadEventKind]: ThreadEventPayloads[K];
}[ThreadEventKind];

type NormalizedPayloadResult =
  | { readonly ok: true; readonly kind: ThreadEventKind; readonly payload: PayloadOfKind }
  | { readonly ok: false; readonly message: string };

/**
 * 已提交前缀的折叠状态。
 *
 * 供前缀扫描与 WO-02 快照尾部重放共用；不从包入口公开导出。
 */
export interface SuccessionFoldState {
  readonly successionId: string;
  readonly candidateSessionId: string;
  phase: SuccessionPhase;
}

/** 折叠状态中的工具调用原始事实；unknown 不在事实中伪造，只由读取面派生。 */
export interface ToolCallFoldState {
  readonly callId: string;
  readonly toolName: string;
  readonly sessionId: string;
  /** 开始该调用的 Runtime generation。 */
  readonly generation: number;
  status: 'started' | 'stored' | 'delivered' | 'absent';
  resultDigest: string | null;
}

/** 折叠状态中的 Feature 状态版本；snapshot 为深拷贝且冻结的值快照。 */
export interface FeatureStateVersionFoldState {
  readonly featureId: string;
  readonly scope: string;
  readonly version: number;
  readonly parentVersion: number | null;
  readonly source: FeatureStateSource;
  readonly restoreReason: string;
  readonly snapshot: unknown;
}

export interface FeatureStateViewFoldState {
  readonly featureId: string;
  readonly scope: string;
  status: FeatureStateViewStatus;
  version: number | null;
  source: FeatureStateSource | null;
  readonly reason: string;
  detail: string | null;
  /** 最近一次捕获/恢复动作的 Runtime 身份；与当前世代/会话不符时读取面自动降级。 */
  readonly actor: FeatureStateSource;
}

export interface DecisionFoldState {
  readonly decisionId: string;
  readonly sessionId: string;
  readonly generation: number;
  readonly compositionRevision: number;
  readonly featureStateRefs: readonly FeatureStateVersionRef[];
  readonly contextPrefix: number;
  readonly eventId: string;
}

/** 折叠状态中的消息块；status 只由 block.retired 事实推导，不单独持久化。 */
export interface ContextBlockFoldState {
  readonly blockId: string;
  readonly sourceSessionId: string;
  readonly producer: string;
  readonly kind: string;
  readonly derivedFrom: readonly string[];
  status: ContextBlockStatus;
}

export interface HookEffectFoldState {
  readonly hookName: string;
  readonly effect: HookBehaviorEffect;
  readonly target: HookEffectTarget;
  readonly compositionRevision: number;
  readonly detail: unknown;
  readonly sessionId: string;
  readonly generation: number;
  readonly eventId: string;
}

export interface ThreadBranchFoldState {
  readonly sourceThreadId: string;
  readonly sourceThrough: number;
  readonly sourcePrefixDigest: string;
}

/** Binding 折叠状态；unknown 不在事实中伪造，由读取面按当前上下文派生。 */
export interface BindingFoldState {
  readonly bindingId: string;
  readonly capability: string;
  readonly externalId: string;
  readonly recipient: string;
  readonly createdSessionId: string;
  readonly createdGeneration: number;
  status: 'created' | 'received' | 'delivered' | 'absent';
  resultDigest: string | null;
  resultEventId: string | null;
  deliveredSessionId: string | null;
  deliveredGeneration: number | null;
  deliveryEventId: string | null;
  reconcileOutcome: BindingReconcileOutcome | null;
  reconcileRef: string | null;
  reconcileEventId: string | null;
}

export interface ThreadEventFoldState {
  readonly threadId: ThreadId;
  headSessionId: string;
  /** 当前 Runtime generation；只能由 runtime.recovered 递增。 */
  generation: number;
  /** 运行载体阶段；stopped 时撤销执行权并拒绝旧代写入。 */
  runtimeStatus: RuntimeStatus;
  archived: boolean;
  /** 进行中的接续候选；未提交候选不成为 head。 */
  succession: SuccessionFoldState | null;
  /** Thread 内已使用过的 successionId（一次尝试唯一，结束后不可复用）。 */
  readonly usedSuccessionIds: Set<string>;
  /** 已退位的历史 head（按退位顺序），不得复活。 */
  readonly historicalSessionIds: Set<string>;
  /** 有序待处理输入（Set 保持接纳顺序，删除为 O(1)）。 */
  readonly pendingInputIds: Set<string>;
  /** 已接纳过的输入 ID（pending 或已消费），阻止二次接纳。 */
  readonly acceptedInputIds: Set<string>;
  /** 工具调用状态；按开始顺序保存，callId 在 Thread 内唯一。 */
  readonly toolCalls: Map<string, ToolCallFoldState>;
  /** 分支不可变祖先引用；仅在 thread.branched 后存在。 */
  branchLineage: ThreadBranchFoldState | null;
  /** Binding 外部工作；按创建顺序保存，bindingId 在 Thread 内唯一。 */
  readonly bindings: Map<string, BindingFoldState>;
  /** 已使用的外部身份 (capability, externalId)；防止跨 Session 重复创建外部工作。 */
  readonly bindingExternalKeys: Set<string>;
  /** Feature 状态版本；按提交事实顺序保存，版本按 (featureId, scope) 独立递增。 */
  readonly featureStateVersions: FeatureStateVersionFoldState[];
  /** 每个 (featureId, scope) 的最新视图（含动作 actor，用于上下文变化降级）。 */
  readonly featureStateViews: Map<string, FeatureStateViewFoldState>;
  /** 有效组装 revision 历史；只在 composition.revision.committed 后追加。 */
  readonly compositionRevisions: CompositionRevision[];
  /** 候选组装；未提交前不是有效组装。 */
  compositionCandidate: CompositionRevision | null;
  readonly compositionRollbacks: CompositionRollbackRecord[];
  readonly decisions: DecisionFoldState[];
  readonly decisionIds: Set<string>;
  readonly hookEffects: HookEffectFoldState[];
  /** 消息块按提交顺序保存；blockId 在 Thread 内唯一。 */
  readonly contextBlocks: ContextBlockFoldState[];
  readonly contextBlockIds: Set<string>;
  readonly eventIds: Set<string>;
  readonly idempotencyKeys: Set<string>;
  readonly factsByIdempotencyKey: Map<string, EventEnvelope>;
}

function createEmptyFoldState(
  threadId: ThreadId,
  initialSessionId: string,
  generation: number,
  branchLineage: ThreadBranchFoldState | null = null,
): ThreadEventFoldState {
  return {
    threadId,
    headSessionId: initialSessionId,
    generation,
    runtimeStatus: 'running',
    archived: false,
    succession: null,
    usedSuccessionIds: new Set<string>(),
    historicalSessionIds: new Set<string>(),
    pendingInputIds: new Set<string>(),
    acceptedInputIds: new Set<string>(),
    toolCalls: new Map<string, ToolCallFoldState>(),
    branchLineage,
    bindings: new Map<string, BindingFoldState>(),
    bindingExternalKeys: new Set<string>(),
    featureStateVersions: [],
    featureStateViews: new Map<string, FeatureStateViewFoldState>(),
    compositionRevisions: [],
    compositionCandidate: null,
    compositionRollbacks: [],
    decisions: [],
    decisionIds: new Set<string>(),
    hookEffects: [],
    contextBlocks: [],
    contextBlockIds: new Set<string>(),
    eventIds: new Set<string>(),
    idempotencyKeys: new Set<string>(),
    factsByIdempotencyKey: new Map<string, EventEnvelope>(),
  };
}

export function featureStateKey(featureId: string, scope: string): string {
  return JSON.stringify([featureId, scope]);
}

export function bindingExternalKey(capability: string, externalId: string): string {
  return JSON.stringify([capability, externalId]);
}

/**
 * Feature State View 的有效读取面：捕获/恢复视图只在动作发生时的 Runtime
 * generation 与 head Session 仍有效时暴露版本；上下文变化后自动降级为
 * unproven，必须有新的显式恢复证据才能重新连续。
 */
export function resolveFeatureStateView(
  state: ThreadEventFoldState,
  view: FeatureStateViewFoldState,
): FeatureStateView {
  if (
    (view.status === 'live' || view.status === 'restored')
    && (view.actor.generation !== state.generation || view.actor.sessionId !== state.headSessionId)
  ) {
    return Object.freeze({
      featureId: view.featureId,
      scope: view.scope,
      status: 'unproven' as const,
      version: null,
      source: null,
      reason: 'context_changed',
      detail: null,
    });
  }
  return Object.freeze({
    featureId: view.featureId,
    scope: view.scope,
    status: view.status,
    version: view.version,
    source: view.source === null ? null : Object.freeze({ ...view.source }),
    reason: view.reason,
    detail: view.detail,
  });
}

function normalizeJsonValue(
  value: unknown,
  path: string,
  stack: Set<object>,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly message: string } {
  if (value === null) {
    return { ok: true, value: null };
  }
  if (typeof value === 'string' || typeof value === 'boolean') {
    return { ok: true, value };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return { ok: false, message: `${path} must be a finite JSON number` };
    }
    return { ok: true, value };
  }
  if (Array.isArray(value)) {
    if (stack.has(value)) {
      return { ok: false, message: `${path} contains a circular reference` };
    }
    stack.add(value);
    const items: unknown[] = [];
    for (let index = 0; index < value.length; index++) {
      const item = normalizeJsonValue(value[index], `${path}[${index}]`, stack);
      if (!item.ok) {
        stack.delete(value);
        return item;
      }
      items.push(item.value);
    }
    stack.delete(value);
    return { ok: true, value: items };
  }
  if (typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      return { ok: false, message: `${path} must be a JSON object, array or primitive` };
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      return { ok: false, message: `${path} must not contain symbol keys` };
    }
    if (stack.has(value)) {
      return { ok: false, message: `${path} contains a circular reference` };
    }
    stack.add(value);
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const result: Record<string, unknown> = {};
    for (const key of keys) {
      const child = normalizeJsonValue(record[key], `${path}.${key}`, stack);
      if (!child.ok) {
        stack.delete(value);
        return child;
      }
      result[key] = child.value;
    }
    stack.delete(value);
    return { ok: true, value: result };
  }
  return { ok: false, message: `${path} must be JSON-serializable` };
}

function deepFreezeValue<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const item of value) {
      deepFreezeValue(item);
    }
    return Object.freeze(value);
  }
  if (typeof value === 'object' && value !== null) {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreezeValue((value as Record<string, unknown>)[key]);
    }
    return Object.freeze(value);
  }
  return value;
}

/** 规范化并深拷贝 JSON 值（对象键排序），用于值快照与嵌套载荷隔离。 */
export function cloneJsonValue(
  value: unknown,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly message: string } {
  return normalizeJsonValue(value, 'value', new Set<object>());
}

function canonicalJsonText(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonText(item)).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJsonText(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const PREFIX_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

/** 已提交事实前缀的规范摘要（对象键排序），用于分支不可变祖先引用。 */
export function threadPrefixDigest(prefix: readonly EventEnvelope[]): string {
  const hash = createHash('sha256');
  hash.update(
    canonicalJsonText(
      prefix.map((fact) => ({
        threadId: fact.threadId,
        position: fact.position,
        eventId: fact.eventId,
        idempotencyKey: fact.idempotencyKey,
        cause: fact.cause,
        kind: fact.kind,
        payload: fact.payload,
      })),
    ),
  );
  return `sha256:${hash.digest('hex')}`;
}

/** 装配 revision 的四维内容摘要：声明版本、实现身份、有效行为身份、AX surface。 */
export function compositionRevisionDigest(spec: CompositionRevisionSpec): string {
  const hash = createHash('sha256');
  hash.update(
    canonicalJsonText([
      spec.declaredVersions.map((item) => [item.name, item.version]),
      spec.implementationIdentity,
      spec.behaviorIdentity,
      spec.axSurface.map((item) => [
        item.name,
        item.description,
        item.parameters,
        item.returnContract,
      ]),
    ]),
  );
  return `sha256:${hash.digest('hex')}`;
}

export type ScanResult =
  | {
      readonly ok: true;
      readonly threadId: ThreadId;
      readonly state: ThreadEventFoldState;
      readonly projection: FrameworkControlProjection;
      readonly facts: readonly EventEnvelope[];
    }
  | {
      readonly ok: false;
      readonly reason: ThreadEventRejectionReason;
      readonly message: string;
    };

type ApplyStateResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: ThreadEventRejectionReason;
      readonly message: string;
    };

const EVENT_KINDS: ReadonlySet<string> = new Set<ThreadEventKind>([
  'thread.created',
  'input.accepted',
  'input.consumed',
  'succession.requested',
  'session.successor.prepared',
  'session.successor.ready',
  'thread.head.advanced',
  'succession.failed',
  'runtime.stopped',
  'runtime.recovered',
  'tool.call.started',
  'tool.result.stored',
  'tool.result.delivered',
  'tool.outcome.reconciled',
  'binding.created',
  'binding.result.received',
  'binding.result.delivered',
  'binding.reconciled',
  'feature.state.captured',
  'feature.state.restored',
  'composition.revision.staged',
  'composition.revision.committed',
  'composition.revision.rolled_back',
  'decision.recorded',
  'hook.effect.recorded',
  'block.committed',
  'block.retired',
  'thread.archived',
]);

const CONTEXT_BLOCK_RETIRE_STATUSES: readonly ContextBlockRetireStatus[] = [
  'hidden',
  'replaced',
  'folded',
  'expired',
  'unavailable',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isDigestString(value: unknown): value is string {
  return typeof value === 'string' && PREFIX_DIGEST_PATTERN.test(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isInputFactPosition(value: unknown): value is number {
  // position 1 保留给 thread.created；输入接纳事实必须是 >= 2 的正安全整数。
  return isPositiveInteger(value) && value >= 2;
}

function isThreadEventKind(value: unknown): value is ThreadEventKind {
  return typeof value === 'string' && EVENT_KINDS.has(value);
}

/** 诊断格式化：不得因为 BigInt、循环引用或抛错的 toJSON 自身抛异常。 */
function describeValue(value: unknown): string {
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'bigint') {
    return `${value.toString()}n`;
  }
  if (typeof value === 'symbol') {
    return value.toString();
  }
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    value === null ||
    value === undefined
  ) {
    return String(value);
  }
  if (typeof value === 'function') {
    return '[function]';
  }
  try {
    return JSON.stringify(value) ?? Object.prototype.toString.call(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

function reject(
  reason: ThreadEventRejectionReason,
  message: string,
): ThreadEventCommitResult {
  return { status: 'rejected', reason, message };
}

function normalizeSourceField(
  value: unknown,
  path: string,
  allowNull: boolean,
): { readonly ok: true; readonly value: FeatureStateSource | null } | { readonly ok: false; readonly message: string } {
  if (value === null && allowNull) {
    return { ok: true, value: null };
  }
  if (!isRecord(value)) {
    return { ok: false, message: `${path} must be an object or null` };
  }
  if (!isNonEmptyString(value.sessionId)) {
    return { ok: false, message: `${path}.sessionId must be a non-empty string` };
  }
  if (!isPositiveInteger(value.generation)) {
    return { ok: false, message: `${path}.generation must be a positive safe integer` };
  }
  return {
    ok: true,
    value: { sessionId: value.sessionId, generation: value.generation },
  };
}

function normalizeCompositionSpecFields(
  payload: Record<string, unknown>,
): { readonly ok: true; readonly spec: CompositionRevisionSpec } | { readonly ok: false; readonly message: string } {
  if (!Array.isArray(payload.declaredVersions)) {
    return { ok: false, message: 'declaredVersions must be an array' };
  }
  const declaredVersions: CompositionDeclaredVersion[] = [];
  const declaredNames = new Set<string>();
  for (let index = 0; index < payload.declaredVersions.length; index++) {
    const entry = payload.declaredVersions[index];
    if (!isRecord(entry)) {
      return { ok: false, message: `declaredVersions[${index}] must be an object` };
    }
    if (!isNonEmptyString(entry.name)) {
      return { ok: false, message: `declaredVersions[${index}].name must be a non-empty string` };
    }
    if (!isNonEmptyString(entry.version)) {
      return { ok: false, message: `declaredVersions[${index}].version must be a non-empty string` };
    }
    if (declaredNames.has(entry.name)) {
      return { ok: false, message: `declaredVersions contains duplicate name "${entry.name}"` };
    }
    declaredNames.add(entry.name);
    declaredVersions.push({ name: entry.name, version: entry.version });
  }
  if (!isNonEmptyString(payload.implementationIdentity)) {
    return { ok: false, message: 'implementationIdentity must be a non-empty string' };
  }
  if (!isNonEmptyString(payload.behaviorIdentity)) {
    return { ok: false, message: 'behaviorIdentity must be a non-empty string' };
  }
  if (!Array.isArray(payload.axSurface)) {
    return { ok: false, message: 'axSurface must be an array' };
  }
  const axSurface: AxSurfaceEntry[] = [];
  const surfaceNames = new Set<string>();
  for (let index = 0; index < payload.axSurface.length; index++) {
    const entry = payload.axSurface[index];
    if (!isRecord(entry)) {
      return { ok: false, message: `axSurface[${index}] must be an object` };
    }
    if (!isNonEmptyString(entry.name)) {
      return { ok: false, message: `axSurface[${index}].name must be a non-empty string` };
    }
    if (typeof entry.description !== 'string') {
      return { ok: false, message: `axSurface[${index}].description must be a string` };
    }
    if (surfaceNames.has(entry.name)) {
      return { ok: false, message: `axSurface contains duplicate tool name "${entry.name}"` };
    }
    surfaceNames.add(entry.name);
    const parameters = normalizeJsonValue(entry.parameters, `axSurface[${index}].parameters`, new Set<object>());
    if (!parameters.ok) {
      return parameters;
    }
    const returnContract = normalizeJsonValue(
      entry.returnContract,
      `axSurface[${index}].returnContract`,
      new Set<object>(),
    );
    if (!returnContract.ok) {
      return returnContract;
    }
    axSurface.push({
      name: entry.name,
      description: entry.description,
      parameters: parameters.value,
      returnContract: returnContract.value,
    });
  }
  return {
    ok: true,
    spec: {
      declaredVersions,
      implementationIdentity: payload.implementationIdentity,
      behaviorIdentity: payload.behaviorIdentity,
      axSurface,
    },
  };
}

function normalizeFeatureStateRefs(
  value: unknown,
): { readonly ok: true; readonly refs: FeatureStateVersionRef[] } | { readonly ok: false; readonly message: string } {
  if (!Array.isArray(value)) {
    return { ok: false, message: 'featureStateRefs must be an array' };
  }
  const refs: FeatureStateVersionRef[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index++) {
    const entry = value[index];
    if (!isRecord(entry)) {
      return { ok: false, message: `featureStateRefs[${index}] must be an object` };
    }
    if (!isNonEmptyString(entry.featureId)) {
      return { ok: false, message: `featureStateRefs[${index}].featureId must be a non-empty string` };
    }
    if (!isNonEmptyString(entry.scope)) {
      return { ok: false, message: `featureStateRefs[${index}].scope must be a non-empty string` };
    }
    if (!isPositiveInteger(entry.version)) {
      return { ok: false, message: `featureStateRefs[${index}].version must be a positive safe integer` };
    }
    const key = featureStateKey(entry.featureId, entry.scope);
    if (seen.has(key)) {
      return { ok: false, message: `featureStateRefs contains duplicate scope for "${entry.featureId}"` };
    }
    seen.add(key);
    refs.push({ featureId: entry.featureId, scope: entry.scope, version: entry.version });
  }
  return { ok: true, refs };
}

function normalizePayload(kind: unknown, payload: unknown): NormalizedPayloadResult {
  if (!isRecord(payload)) {
    return { ok: false, message: 'payload must be an object' };
  }

  switch (kind) {
    case 'thread.created': {
      if (!isNonEmptyString(payload.initialSessionId)) {
        return { ok: false, message: 'thread.created.initialSessionId must be a non-empty string' };
      }
      if (!isPositiveInteger(payload.generation)) {
        return { ok: false, message: 'thread.created.generation must be a positive safe integer' };
      }
      if (payload.branchOf !== undefined) {
        if (!isRecord(payload.branchOf)) {
          return { ok: false, message: 'thread.created.branchOf must be an object' };
        }
        if (!isNonEmptyString(payload.branchOf.sourceThreadId)) {
          return {
            ok: false,
            message: 'thread.created.branchOf.sourceThreadId must be a non-empty string',
          };
        }
        if (!isPositiveInteger(payload.branchOf.sourceThrough)) {
          return {
            ok: false,
            message: 'thread.created.branchOf.sourceThrough must be a positive safe integer',
          };
        }
        if (!isDigestString(payload.branchOf.sourcePrefixDigest)) {
          return {
            ok: false,
            message: 'thread.created.branchOf.sourcePrefixDigest must be a sha256 digest',
          };
        }
        return {
          ok: true,
          kind,
          payload: {
            initialSessionId: payload.initialSessionId,
            generation: payload.generation,
            branchOf: {
              sourceThreadId: payload.branchOf.sourceThreadId,
              sourceThrough: payload.branchOf.sourceThrough,
              sourcePrefixDigest: payload.branchOf.sourcePrefixDigest,
            },
          },
        };
      }
      return {
        ok: true,
        kind,
        payload: {
          initialSessionId: payload.initialSessionId,
          generation: payload.generation,
        },
      };
    }
    case 'input.accepted': {
      if (!isNonEmptyString(payload.inputId)) {
        return { ok: false, message: 'input.accepted.inputId must be a non-empty string' };
      }
      return {
        ok: true,
        kind,
        payload: { inputId: payload.inputId },
      };
    }
    case 'input.consumed': {
      if (!isNonEmptyString(payload.inputId)) {
        return { ok: false, message: 'input.consumed.inputId must be a non-empty string' };
      }
      if (!isNonEmptyString(payload.sessionId)) {
        return { ok: false, message: 'input.consumed.sessionId must be a non-empty string' };
      }
      return {
        ok: true,
        kind,
        payload: { inputId: payload.inputId, sessionId: payload.sessionId },
      };
    }
    case 'succession.requested': {
      if (!isNonEmptyString(payload.successionId)) {
        return { ok: false, message: 'succession.requested.successionId must be a non-empty string' };
      }
      if (!isNonEmptyString(payload.candidateSessionId)) {
        return {
          ok: false,
          message: 'succession.requested.candidateSessionId must be a non-empty string',
        };
      }
      return {
        ok: true,
        kind,
        payload: {
          successionId: payload.successionId,
          candidateSessionId: payload.candidateSessionId,
        },
      };
    }
    case 'session.successor.prepared':
    case 'session.successor.ready': {
      if (!isNonEmptyString(payload.successionId)) {
        return { ok: false, message: `${kind}.successionId must be a non-empty string` };
      }
      if (!isNonEmptyString(payload.candidateSessionId)) {
        return { ok: false, message: `${kind}.candidateSessionId must be a non-empty string` };
      }
      return {
        ok: true,
        kind,
        payload: {
          successionId: payload.successionId,
          candidateSessionId: payload.candidateSessionId,
        },
      };
    }
    case 'thread.head.advanced': {
      if (!isNonEmptyString(payload.successionId)) {
        return { ok: false, message: 'thread.head.advanced.successionId must be a non-empty string' };
      }
      if (!isNonEmptyString(payload.fromSessionId)) {
        return {
          ok: false,
          message: 'thread.head.advanced.fromSessionId must be a non-empty string',
        };
      }
      if (!isNonEmptyString(payload.toSessionId)) {
        return { ok: false, message: 'thread.head.advanced.toSessionId must be a non-empty string' };
      }
      return {
        ok: true,
        kind,
        payload: {
          successionId: payload.successionId,
          fromSessionId: payload.fromSessionId,
          toSessionId: payload.toSessionId,
        },
      };
    }
    case 'succession.failed': {
      if (!isNonEmptyString(payload.successionId)) {
        return { ok: false, message: 'succession.failed.successionId must be a non-empty string' };
      }
      if (!isNonEmptyString(payload.candidateSessionId)) {
        return {
          ok: false,
          message: 'succession.failed.candidateSessionId must be a non-empty string',
        };
      }
      if (!isNonEmptyString(payload.reason)) {
        return { ok: false, message: 'succession.failed.reason must be a non-empty string' };
      }
      return {
        ok: true,
        kind,
        payload: {
          successionId: payload.successionId,
          candidateSessionId: payload.candidateSessionId,
          reason: payload.reason,
        },
      };
    }
    case 'runtime.stopped': {
      if (!isPositiveInteger(payload.generation)) {
        return { ok: false, message: 'runtime.stopped.generation must be a positive safe integer' };
      }
      if (!isNonEmptyString(payload.reason)) {
        return { ok: false, message: 'runtime.stopped.reason must be a non-empty string' };
      }
      return {
        ok: true,
        kind,
        payload: { generation: payload.generation, reason: payload.reason },
      };
    }
    case 'runtime.recovered': {
      if (!isPositiveInteger(payload.fromGeneration)) {
        return { ok: false, message: 'runtime.recovered.fromGeneration must be a positive safe integer' };
      }
      if (!isPositiveInteger(payload.generation)) {
        return { ok: false, message: 'runtime.recovered.generation must be a positive safe integer' };
      }
      return {
        ok: true,
        kind,
        payload: {
          fromGeneration: payload.fromGeneration,
          generation: payload.generation,
        },
      };
    }
    case 'tool.call.started': {
      if (!isNonEmptyString(payload.callId)) {
        return { ok: false, message: 'tool.call.started.callId must be a non-empty string' };
      }
      if (!isPositiveInteger(payload.generation)) {
        return { ok: false, message: 'tool.call.started.generation must be a positive safe integer' };
      }
      if (!isNonEmptyString(payload.sessionId)) {
        return { ok: false, message: 'tool.call.started.sessionId must be a non-empty string' };
      }
      if (!isNonEmptyString(payload.toolName)) {
        return { ok: false, message: 'tool.call.started.toolName must be a non-empty string' };
      }
      return {
        ok: true,
        kind,
        payload: {
          callId: payload.callId,
          generation: payload.generation,
          sessionId: payload.sessionId,
          toolName: payload.toolName,
        },
      };
    }
    case 'tool.result.stored': {
      if (!isNonEmptyString(payload.callId)) {
        return { ok: false, message: 'tool.result.stored.callId must be a non-empty string' };
      }
      if (!isPositiveInteger(payload.generation)) {
        return { ok: false, message: 'tool.result.stored.generation must be a positive safe integer' };
      }
      if (!isNonEmptyString(payload.sessionId)) {
        return { ok: false, message: 'tool.result.stored.sessionId must be a non-empty string' };
      }
      if (!isNonEmptyString(payload.resultDigest)) {
        return { ok: false, message: 'tool.result.stored.resultDigest must be a non-empty string' };
      }
      return {
        ok: true,
        kind,
        payload: {
          callId: payload.callId,
          generation: payload.generation,
          sessionId: payload.sessionId,
          resultDigest: payload.resultDigest,
        },
      };
    }
    case 'tool.result.delivered': {
      if (!isNonEmptyString(payload.callId)) {
        return { ok: false, message: 'tool.result.delivered.callId must be a non-empty string' };
      }
      if (!isPositiveInteger(payload.generation)) {
        return { ok: false, message: 'tool.result.delivered.generation must be a positive safe integer' };
      }
      if (!isNonEmptyString(payload.sessionId)) {
        return { ok: false, message: 'tool.result.delivered.sessionId must be a non-empty string' };
      }
      return {
        ok: true,
        kind,
        payload: {
          callId: payload.callId,
          generation: payload.generation,
          sessionId: payload.sessionId,
        },
      };
    }
    case 'tool.outcome.reconciled': {
      if (!isNonEmptyString(payload.callId)) {
        return { ok: false, message: 'tool.outcome.reconciled.callId must be a non-empty string' };
      }
      if (!isPositiveInteger(payload.generation)) {
        return { ok: false, message: 'tool.outcome.reconciled.generation must be a positive safe integer' };
      }
      if (!isNonEmptyString(payload.sessionId)) {
        return { ok: false, message: 'tool.outcome.reconciled.sessionId must be a non-empty string' };
      }
      if (payload.outcome !== 'executed' && payload.outcome !== 'absent') {
        return { ok: false, message: 'tool.outcome.reconciled.outcome must be "executed" or "absent"' };
      }
      if (payload.outcome === 'executed') {
        if (!isNonEmptyString(payload.resultDigest)) {
          return {
            ok: false,
            message: 'tool.outcome.reconciled.resultDigest must be a non-empty string when executed',
          };
        }
        return {
          ok: true,
          kind,
          payload: {
            callId: payload.callId,
            generation: payload.generation,
            sessionId: payload.sessionId,
            outcome: 'executed',
            resultDigest: payload.resultDigest,
          },
        };
      }
      if (payload.resultDigest !== null) {
        return {
          ok: false,
          message: 'tool.outcome.reconciled.resultDigest must be null when absent',
        };
      }
      return {
        ok: true,
        kind,
        payload: {
          callId: payload.callId,
          generation: payload.generation,
          sessionId: payload.sessionId,
          outcome: 'absent',
          resultDigest: null,
        },
      };
    }
    case 'binding.created': {
      if (!isNonEmptyString(payload.bindingId)) {
        return { ok: false, message: 'binding.created.bindingId must be a non-empty string' };
      }
      if (!isNonEmptyString(payload.capability)) {
        return { ok: false, message: 'binding.created.capability must be a non-empty string' };
      }
      if (!isNonEmptyString(payload.externalId)) {
        return { ok: false, message: 'binding.created.externalId must be a non-empty string' };
      }
      if (!isNonEmptyString(payload.recipient)) {
        return { ok: false, message: 'binding.created.recipient must be a non-empty string' };
      }
      if (!isNonEmptyString(payload.sessionId)) {
        return { ok: false, message: 'binding.created.sessionId must be a non-empty string' };
      }
      if (!isPositiveInteger(payload.generation)) {
        return { ok: false, message: 'binding.created.generation must be a positive safe integer' };
      }
      return {
        ok: true,
        kind,
        payload: {
          bindingId: payload.bindingId,
          capability: payload.capability,
          externalId: payload.externalId,
          recipient: payload.recipient,
          sessionId: payload.sessionId,
          generation: payload.generation,
        },
      };
    }
    case 'binding.result.received': {
      if (!isNonEmptyString(payload.bindingId)) {
        return { ok: false, message: 'binding.result.received.bindingId must be a non-empty string' };
      }
      if (!isNonEmptyString(payload.recipient)) {
        return { ok: false, message: 'binding.result.received.recipient must be a non-empty string' };
      }
      if (!isNonEmptyString(payload.resultDigest)) {
        return { ok: false, message: 'binding.result.received.resultDigest must be a non-empty string' };
      }
      if (!isPositiveInteger(payload.generation)) {
        return { ok: false, message: 'binding.result.received.generation must be a positive safe integer' };
      }
      return {
        ok: true,
        kind,
        payload: {
          bindingId: payload.bindingId,
          recipient: payload.recipient,
          resultDigest: payload.resultDigest,
          generation: payload.generation,
        },
      };
    }
    case 'binding.result.delivered': {
      if (!isNonEmptyString(payload.bindingId)) {
        return { ok: false, message: 'binding.result.delivered.bindingId must be a non-empty string' };
      }
      if (!isNonEmptyString(payload.recipient)) {
        return { ok: false, message: 'binding.result.delivered.recipient must be a non-empty string' };
      }
      if (!isNonEmptyString(payload.resultDigest)) {
        return { ok: false, message: 'binding.result.delivered.resultDigest must be a non-empty string' };
      }
      if (!isNonEmptyString(payload.sessionId)) {
        return { ok: false, message: 'binding.result.delivered.sessionId must be a non-empty string' };
      }
      if (!isPositiveInteger(payload.generation)) {
        return { ok: false, message: 'binding.result.delivered.generation must be a positive safe integer' };
      }
      return {
        ok: true,
        kind,
        payload: {
          bindingId: payload.bindingId,
          recipient: payload.recipient,
          resultDigest: payload.resultDigest,
          sessionId: payload.sessionId,
          generation: payload.generation,
        },
      };
    }
    case 'binding.reconciled': {
      if (!isNonEmptyString(payload.bindingId)) {
        return { ok: false, message: 'binding.reconciled.bindingId must be a non-empty string' };
      }
      if (payload.outcome !== 'received' && payload.outcome !== 'absent') {
        return { ok: false, message: 'binding.reconciled.outcome must be "received" or "absent"' };
      }
      if (!isNonEmptyString(payload.reconcileRef)) {
        return { ok: false, message: 'binding.reconciled.reconcileRef must be a non-empty string' };
      }
      if (!isNonEmptyString(payload.sessionId)) {
        return { ok: false, message: 'binding.reconciled.sessionId must be a non-empty string' };
      }
      if (!isPositiveInteger(payload.generation)) {
        return { ok: false, message: 'binding.reconciled.generation must be a positive safe integer' };
      }
      if (payload.outcome === 'received') {
        if (!isNonEmptyString(payload.resultDigest)) {
          return {
            ok: false,
            message: 'binding.reconciled.resultDigest must be a non-empty string when received',
          };
        }
        return {
          ok: true,
          kind,
          payload: {
            bindingId: payload.bindingId,
            outcome: 'received',
            resultDigest: payload.resultDigest,
            reconcileRef: payload.reconcileRef,
            sessionId: payload.sessionId,
            generation: payload.generation,
          },
        };
      }
      if (payload.resultDigest !== null) {
        return {
          ok: false,
          message: 'binding.reconciled.resultDigest must be null when absent',
        };
      }
      return {
        ok: true,
        kind,
        payload: {
          bindingId: payload.bindingId,
          outcome: 'absent',
          resultDigest: null,
          reconcileRef: payload.reconcileRef,
          sessionId: payload.sessionId,
          generation: payload.generation,
        },
      };
    }
    case 'feature.state.captured': {
      if (!isNonEmptyString(payload.featureId)) {
        return { ok: false, message: 'feature.state.captured.featureId must be a non-empty string' };
      }
      if (!isNonEmptyString(payload.scope)) {
        return { ok: false, message: 'feature.state.captured.scope must be a non-empty string' };
      }
      if (!isPositiveInteger(payload.version)) {
        return { ok: false, message: 'feature.state.captured.version must be a positive safe integer' };
      }
      if (payload.parentVersion !== null && !isPositiveInteger(payload.parentVersion)) {
        return {
          ok: false,
          message: 'feature.state.captured.parentVersion must be null or a positive safe integer',
        };
      }
      const source = normalizeSourceField(payload.source, 'feature.state.captured.source', false);
      if (!source.ok) return source;
      if (!isNonEmptyString(payload.restoreReason)) {
        return { ok: false, message: 'feature.state.captured.restoreReason must be a non-empty string' };
      }
      if (!Object.prototype.hasOwnProperty.call(payload, 'snapshot')) {
        return { ok: false, message: 'feature.state.captured.snapshot is required' };
      }
      const snapshot = normalizeJsonValue(
        payload.snapshot,
        'feature.state.captured.snapshot',
        new Set<object>(),
      );
      if (!snapshot.ok) return snapshot;
      return {
        ok: true,
        kind,
        payload: {
          featureId: payload.featureId,
          scope: payload.scope,
          version: payload.version,
          parentVersion: payload.parentVersion,
          source: source.value as FeatureStateSource,
          restoreReason: payload.restoreReason,
          snapshot: snapshot.value,
        },
      };
    }
    case 'feature.state.restored': {
      if (!isNonEmptyString(payload.featureId)) {
        return { ok: false, message: 'feature.state.restored.featureId must be a non-empty string' };
      }
      if (!isNonEmptyString(payload.scope)) {
        return { ok: false, message: 'feature.state.restored.scope must be a non-empty string' };
      }
      if (!isNonEmptyString(payload.sessionId)) {
        return { ok: false, message: 'feature.state.restored.sessionId must be a non-empty string' };
      }
      if (!isPositiveInteger(payload.generation)) {
        return { ok: false, message: 'feature.state.restored.generation must be a positive safe integer' };
      }
      if (!isNonEmptyString(payload.restoreReason)) {
        return { ok: false, message: 'feature.state.restored.restoreReason must be a non-empty string' };
      }
      const statuses: readonly FeatureStateRestoreStatus[] = [
        'restored',
        'unproven',
        'stateless',
        'migration_failed',
      ];
      if (typeof payload.status !== 'string' || !statuses.includes(payload.status as FeatureStateRestoreStatus)) {
        return {
          ok: false,
          message: 'feature.state.restored.status must be restored, unproven, stateless or migration_failed',
        };
      }
      const status = payload.status as FeatureStateRestoreStatus;
      if (status === 'stateless') {
        if (payload.version !== null) {
          return { ok: false, message: 'feature.state.restored.version must be null when stateless' };
        }
      } else if (!isPositiveInteger(payload.version)) {
        return {
          ok: false,
          message: 'feature.state.restored.version must be a positive safe integer unless stateless',
        };
      }
      const source = normalizeSourceField(payload.source, 'feature.state.restored.source', true);
      if (!source.ok) return source;
      if (status === 'stateless' && source.value !== null) {
        return { ok: false, message: 'feature.state.restored.source must be null when stateless' };
      }
      if (payload.detail !== null && !isNonEmptyString(payload.detail)) {
        return { ok: false, message: 'feature.state.restored.detail must be null or a non-empty string' };
      }
      if (
        (status === 'unproven' || status === 'migration_failed')
        && !isNonEmptyString(payload.detail)
      ) {
        return {
          ok: false,
          message: `feature.state.restored.detail is required when status is ${status}`,
        };
      }
      return {
        ok: true,
        kind,
        payload: {
          featureId: payload.featureId,
          scope: payload.scope,
          version: payload.version as number | null,
          source: source.value,
          restoreReason: payload.restoreReason,
          status,
          detail: payload.detail as string | null,
          sessionId: payload.sessionId,
          generation: payload.generation,
        },
      };
    }
    case 'composition.revision.staged':
    case 'composition.revision.committed': {
      if (!isPositiveInteger(payload.revision)) {
        return { ok: false, message: `${kind}.revision must be a positive safe integer` };
      }
      if (!isNonEmptyString(payload.sessionId)) {
        return { ok: false, message: `${kind}.sessionId must be a non-empty string` };
      }
      if (!isPositiveInteger(payload.generation)) {
        return { ok: false, message: `${kind}.generation must be a positive safe integer` };
      }
      const spec = normalizeCompositionSpecFields(payload);
      if (!spec.ok) return spec;
      const digest = compositionRevisionDigest(spec.spec);
      if (payload.digest !== digest) {
        return { ok: false, message: `${kind}.digest does not match the declared composition identity` };
      }
      return {
        ok: true,
        kind,
        payload: {
          revision: payload.revision,
          digest,
          declaredVersions: spec.spec.declaredVersions,
          implementationIdentity: spec.spec.implementationIdentity,
          behaviorIdentity: spec.spec.behaviorIdentity,
          axSurface: spec.spec.axSurface,
          sessionId: payload.sessionId,
          generation: payload.generation,
        },
      };
    }
    case 'composition.revision.rolled_back': {
      if (!isPositiveInteger(payload.revision)) {
        return { ok: false, message: 'composition.revision.rolled_back.revision must be a positive safe integer' };
      }
      if (!isNonEmptyString(payload.digest)) {
        return { ok: false, message: 'composition.revision.rolled_back.digest must be a non-empty string' };
      }
      if (!isNonEmptyString(payload.reason)) {
        return { ok: false, message: 'composition.revision.rolled_back.reason must be a non-empty string' };
      }
      if (!isNonEmptyString(payload.sessionId)) {
        return { ok: false, message: 'composition.revision.rolled_back.sessionId must be a non-empty string' };
      }
      if (!isPositiveInteger(payload.generation)) {
        return { ok: false, message: 'composition.revision.rolled_back.generation must be a positive safe integer' };
      }
      return {
        ok: true,
        kind,
        payload: {
          revision: payload.revision,
          digest: payload.digest,
          reason: payload.reason,
          sessionId: payload.sessionId,
          generation: payload.generation,
        },
      };
    }
    case 'decision.recorded': {
      if (!isNonEmptyString(payload.decisionId)) {
        return { ok: false, message: 'decision.recorded.decisionId must be a non-empty string' };
      }
      if (!isNonEmptyString(payload.sessionId)) {
        return { ok: false, message: 'decision.recorded.sessionId must be a non-empty string' };
      }
      if (!isPositiveInteger(payload.generation)) {
        return { ok: false, message: 'decision.recorded.generation must be a positive safe integer' };
      }
      if (!isPositiveInteger(payload.compositionRevision)) {
        return {
          ok: false,
          message: 'decision.recorded.compositionRevision must be a positive safe integer',
        };
      }
      const refs = normalizeFeatureStateRefs(payload.featureStateRefs);
      if (!refs.ok) return refs;
      if (refs.refs.length === 0) {
        return { ok: false, message: 'decision.recorded.featureStateRefs must not be empty' };
      }
      if (!isNonNegativeInteger(payload.contextPrefix)) {
        return {
          ok: false,
          message: 'decision.recorded.contextPrefix must be a non-negative safe integer',
        };
      }
      return {
        ok: true,
        kind,
        payload: {
          decisionId: payload.decisionId,
          sessionId: payload.sessionId,
          generation: payload.generation,
          compositionRevision: payload.compositionRevision,
          featureStateRefs: refs.refs,
          contextPrefix: payload.contextPrefix,
        },
      };
    }
    case 'hook.effect.recorded': {
      if (!isNonEmptyString(payload.hookName)) {
        return { ok: false, message: 'hook.effect.recorded.hookName must be a non-empty string' };
      }
      const effects: readonly HookBehaviorEffect[] = ['allow', 'deny', 'rewrite', 'error', 'retry'];
      if (payload.effect === 'observe') {
        return {
          ok: false,
          message: 'hook.effect.recorded.effect "observe" is pure observation and must not be committed',
        };
      }
      if (typeof payload.effect !== 'string' || !effects.includes(payload.effect as HookBehaviorEffect)) {
        return {
          ok: false,
          message: 'hook.effect.recorded.effect must be allow, deny, rewrite, error or retry',
        };
      }
      if (!isRecord(payload.target)) {
        return { ok: false, message: 'hook.effect.recorded.target must be an object' };
      }
      if (payload.target.kind !== 'decision' && payload.target.kind !== 'tool-call') {
        return {
          ok: false,
          message: 'hook.effect.recorded.target.kind must be "decision" or "tool-call"',
        };
      }
      if (!isNonEmptyString(payload.target.id)) {
        return { ok: false, message: 'hook.effect.recorded.target.id must be a non-empty string' };
      }
      if (!isPositiveInteger(payload.compositionRevision)) {
        return {
          ok: false,
          message: 'hook.effect.recorded.compositionRevision must be a positive safe integer',
        };
      }
      if (!isNonEmptyString(payload.sessionId)) {
        return { ok: false, message: 'hook.effect.recorded.sessionId must be a non-empty string' };
      }
      if (!isPositiveInteger(payload.generation)) {
        return { ok: false, message: 'hook.effect.recorded.generation must be a positive safe integer' };
      }
      if (!Object.prototype.hasOwnProperty.call(payload, 'detail')) {
        return { ok: false, message: 'hook.effect.recorded.detail is required (use null for none)' };
      }
      const detail = normalizeJsonValue(payload.detail, 'hook.effect.recorded.detail', new Set<object>());
      if (!detail.ok) return detail;
      return {
        ok: true,
        kind,
        payload: {
          hookName: payload.hookName,
          effect: payload.effect as HookBehaviorEffect,
          target: {
            kind: payload.target.kind as HookEffectTarget['kind'],
            id: payload.target.id,
          },
          compositionRevision: payload.compositionRevision,
          detail: detail.value,
          sessionId: payload.sessionId,
          generation: payload.generation,
        },
      };
    }
    case 'block.committed': {
      if (!isNonEmptyString(payload.blockId)) {
        return { ok: false, message: 'block.committed.blockId must be a non-empty string' };
      }
      if (!isNonEmptyString(payload.sourceSessionId)) {
        return {
          ok: false,
          message: 'block.committed.sourceSessionId must be a non-empty string',
        };
      }
      if (!isNonEmptyString(payload.producer)) {
        return { ok: false, message: 'block.committed.producer must be a non-empty string' };
      }
      if (!isNonEmptyString(payload.kind)) {
        return { ok: false, message: 'block.committed.kind must be a non-empty string' };
      }
      if (!Array.isArray(payload.derivedFrom)) {
        return { ok: false, message: 'block.committed.derivedFrom must be an array' };
      }
      const derivedFrom: string[] = [];
      const seenSources = new Set<string>();
      for (let index = 0; index < payload.derivedFrom.length; index++) {
        const source = payload.derivedFrom[index];
        if (!isNonEmptyString(source)) {
          return {
            ok: false,
            message: `block.committed.derivedFrom[${index}] must be a non-empty string`,
          };
        }
        if (seenSources.has(source)) {
          return {
            ok: false,
            message: `block.committed.derivedFrom contains duplicate blockId "${source}"`,
          };
        }
        seenSources.add(source);
        derivedFrom.push(source);
      }
      return {
        ok: true,
        kind,
        payload: {
          blockId: payload.blockId,
          sourceSessionId: payload.sourceSessionId,
          producer: payload.producer,
          kind: payload.kind,
          derivedFrom,
        },
      };
    }
    case 'block.retired': {
      if (!isNonEmptyString(payload.blockId)) {
        return { ok: false, message: 'block.retired.blockId must be a non-empty string' };
      }
      if (
        typeof payload.status !== 'string'
        || !CONTEXT_BLOCK_RETIRE_STATUSES.includes(payload.status as ContextBlockRetireStatus)
      ) {
        return {
          ok: false,
          message: `block.retired.status must be one of ${CONTEXT_BLOCK_RETIRE_STATUSES.join(', ')}`,
        };
      }
      return {
        ok: true,
        kind,
        payload: {
          blockId: payload.blockId,
          status: payload.status as ContextBlockRetireStatus,
        },
      };
    }
    case 'thread.archived': {
      return { ok: true, kind, payload: {} };
    }
    default:
      return { ok: false, message: `unknown event kind ${describeValue(kind)}` };
  }
}

function payloadSignature(kind: ThreadEventKind, payload: unknown): string {
  const normalized = normalizePayload(kind, payload);
  if (!normalized.ok) {
    return `invalid:${normalized.message}`;
  }
  switch (kind) {
    case 'thread.created': {
      const value = normalized.payload as ThreadCreatedPayload;
      return JSON.stringify([
        value.initialSessionId,
        value.generation,
        value.branchOf === undefined
          ? null
          : [
              value.branchOf.sourceThreadId,
              value.branchOf.sourceThrough,
              value.branchOf.sourcePrefixDigest,
            ],
      ]);
    }
    case 'input.accepted': {
      const value = normalized.payload as InputAcceptedPayload;
      return JSON.stringify([value.inputId]);
    }
    case 'input.consumed': {
      const value = normalized.payload as InputConsumedPayload;
      return JSON.stringify([value.inputId, value.sessionId]);
    }
    case 'succession.requested': {
      const value = normalized.payload as SuccessionRequestedPayload;
      return JSON.stringify([value.successionId, value.candidateSessionId]);
    }
    case 'session.successor.prepared':
    case 'session.successor.ready': {
      const value = normalized.payload as
        | SessionSuccessorPreparedPayload
        | SessionSuccessorReadyPayload;
      return JSON.stringify([value.successionId, value.candidateSessionId]);
    }
    case 'thread.head.advanced': {
      const value = normalized.payload as ThreadHeadAdvancedPayload;
      return JSON.stringify([value.successionId, value.fromSessionId, value.toSessionId]);
    }
    case 'succession.failed': {
      const value = normalized.payload as SuccessionFailedPayload;
      return JSON.stringify([value.successionId, value.candidateSessionId, value.reason]);
    }
    case 'runtime.stopped': {
      const value = normalized.payload as RuntimeStoppedPayload;
      return JSON.stringify([value.generation, value.reason]);
    }
    case 'runtime.recovered': {
      const value = normalized.payload as RuntimeRecoveredPayload;
      return JSON.stringify([value.fromGeneration, value.generation]);
    }
    case 'tool.call.started': {
      const value = normalized.payload as ToolCallStartedPayload;
      return JSON.stringify([value.callId, value.generation, value.sessionId, value.toolName]);
    }
    case 'tool.result.stored': {
      const value = normalized.payload as ToolResultStoredPayload;
      return JSON.stringify([value.callId, value.generation, value.sessionId, value.resultDigest]);
    }
    case 'tool.result.delivered': {
      const value = normalized.payload as ToolResultDeliveredPayload;
      return JSON.stringify([value.callId, value.generation, value.sessionId]);
    }
    case 'tool.outcome.reconciled': {
      const value = normalized.payload as ToolOutcomeReconciledPayload;
      return JSON.stringify([
        value.callId,
        value.generation,
        value.sessionId,
        value.outcome,
        value.resultDigest,
      ]);
    }
    case 'binding.created': {
      const value = normalized.payload as BindingCreatedPayload;
      return JSON.stringify([
        value.bindingId,
        value.capability,
        value.externalId,
        value.recipient,
        value.sessionId,
        value.generation,
      ]);
    }
    case 'binding.result.received': {
      const value = normalized.payload as BindingResultReceivedPayload;
      return JSON.stringify([
        value.bindingId,
        value.recipient,
        value.resultDigest,
        value.generation,
      ]);
    }
    case 'binding.result.delivered': {
      const value = normalized.payload as BindingResultDeliveredPayload;
      return JSON.stringify([
        value.bindingId,
        value.recipient,
        value.resultDigest,
        value.sessionId,
        value.generation,
      ]);
    }
    case 'binding.reconciled': {
      const value = normalized.payload as BindingReconciledPayload;
      return JSON.stringify([
        value.bindingId,
        value.outcome,
        value.resultDigest,
        value.reconcileRef,
        value.sessionId,
        value.generation,
      ]);
    }
    case 'feature.state.captured': {
      const value = normalized.payload as FeatureStateCapturedPayload;
      return JSON.stringify([
        value.featureId,
        value.scope,
        value.version,
        value.parentVersion,
        [value.source.sessionId, value.source.generation],
        value.restoreReason,
        value.snapshot,
      ]);
    }
    case 'feature.state.restored': {
      const value = normalized.payload as FeatureStateRestoredPayload;
      return JSON.stringify([
        value.featureId,
        value.scope,
        value.version,
        value.source === null ? null : [value.source.sessionId, value.source.generation],
        value.restoreReason,
        value.status,
        value.detail,
        value.sessionId,
        value.generation,
      ]);
    }
    case 'composition.revision.staged':
    case 'composition.revision.committed': {
      const value = normalized.payload as
        | CompositionRevisionStagedPayload
        | CompositionRevisionCommittedPayload;
      return JSON.stringify([
        value.revision,
        value.digest,
        value.declaredVersions.map((item) => [item.name, item.version]),
        value.implementationIdentity,
        value.behaviorIdentity,
        value.axSurface.map((item) => [
          item.name,
          item.description,
          item.parameters,
          item.returnContract,
        ]),
        value.sessionId,
        value.generation,
      ]);
    }
    case 'composition.revision.rolled_back': {
      const value = normalized.payload as CompositionRevisionRolledBackPayload;
      return JSON.stringify([
        value.revision,
        value.digest,
        value.reason,
        value.sessionId,
        value.generation,
      ]);
    }
    case 'decision.recorded': {
      const value = normalized.payload as DecisionRecordedPayload;
      return JSON.stringify([
        value.decisionId,
        value.sessionId,
        value.generation,
        value.compositionRevision,
        value.featureStateRefs.map((ref) => [ref.featureId, ref.scope, ref.version]),
        value.contextPrefix,
      ]);
    }
    case 'hook.effect.recorded': {
      const value = normalized.payload as HookEffectRecordedPayload;
      return JSON.stringify([
        value.hookName,
        value.effect,
        [value.target.kind, value.target.id],
        value.compositionRevision,
        value.detail,
        value.sessionId,
        value.generation,
      ]);
    }
    case 'block.committed': {
      const value = normalized.payload as BlockCommittedPayload;
      return JSON.stringify([
        value.blockId,
        value.sourceSessionId,
        value.producer,
        value.kind,
        value.derivedFrom,
      ]);
    }
    case 'block.retired': {
      const value = normalized.payload as BlockRetiredPayload;
      return JSON.stringify([value.blockId, value.status]);
    }
    case 'thread.archived':
      return '{}';
  }
}

function sameEventContent(
  existing: EventEnvelope,
  incoming: {
    readonly kind: ThreadEventKind;
    readonly cause: string;
    readonly payload: PayloadOfKind;
  },
): boolean {
  if (existing.kind !== incoming.kind || existing.cause !== incoming.cause) {
    return false;
  }
  return payloadSignature(existing.kind, existing.payload) === payloadSignature(incoming.kind, incoming.payload);
}

/**
 * 生成新的冻结事实值快照；规范化 payload 只复制已知字段，不冻结也不修改
 * 调用方的原始事实或载荷对象。
 */
function materializeFact(fields: {
  readonly threadId: ThreadId;
  readonly position: number;
  readonly eventId: string;
  readonly idempotencyKey: string;
  readonly cause: string;
  readonly kind: ThreadEventKind;
  readonly payload: unknown;
}): EventEnvelope {
  const normalized = normalizePayload(fields.kind, fields.payload);
  if (!normalized.ok) {
    throw new ThreadOwnedValidationError('invalid_event', `cannot materialize fact: ${normalized.message}`);
  }
  const payload = deepFreezeValue({ ...(normalized.payload as Record<string, unknown>) });
  return Object.freeze({
    threadId: fields.threadId,
    position: fields.position,
    eventId: fields.eventId,
    idempotencyKey: fields.idempotencyKey,
    cause: fields.cause,
    kind: normalized.kind,
    payload,
  }) as unknown as EventEnvelope;
}

export function projectThreadEventFoldState(
  state: ThreadEventFoldState,
  through: number,
): FrameworkControlProjection {
  const pendingInputIds = Object.freeze([...state.pendingInputIds]);
  const historicalSessionIds = Object.freeze([...state.historicalSessionIds]);
  const headFrozen = !state.archived && state.succession !== null;
  const succession: SuccessionProjection | null =
    !state.archived && state.succession !== null
      ? Object.freeze({
          successionId: state.succession.successionId,
          candidateSessionId: state.succession.candidateSessionId,
          phase: state.succession.phase,
        })
      : null;
  const authority =
    state.archived || headFrozen || state.runtimeStatus !== 'running'
      ? null
      : Object.freeze({
          threadId: state.threadId,
          sessionId: state.headSessionId,
          generation: state.generation,
        });
  return Object.freeze({
    threadId: state.threadId,
    through,
    headSessionId: state.headSessionId,
    authority,
    pendingInputIds,
    archived: state.archived,
    headFrozen,
    succession,
    historicalSessionIds,
    runtimeGeneration: state.generation,
    runtimeStatus: state.runtimeStatus,
  });
}

/**
 * 工具调用的读取面状态。
 *
 * 崩溃不会追加业务事实：`started` 调用一旦跨越运行时停止或 generation 变化
 * （或线程归档），其结果证据不足，读取面派生为 `unknown`，必须由能力方核对
 * 显式收敛，不能自动视为成功、失败或可重做。
 */
function effectiveToolCallStatus(
  state: ThreadEventFoldState,
  call: ToolCallFoldState,
): ToolCallStatus {
  if (call.status !== 'started') {
    return call.status;
  }
  if (state.archived || state.runtimeStatus === 'stopped' || state.generation !== call.generation) {
    return 'unknown';
  }
  return 'started';
}

/**
 * Binding 有效状态：创建的 Binding 一旦跨越运行时停止或 generation 变化（或归档），
 * 其结果证据不足，读取面派生为 unknown，必须由能力方核对显式收敛。
 */
export function resolveBindingStatus(
  state: ThreadEventFoldState,
  binding: BindingFoldState,
): BindingStatus {
  if (binding.status !== 'created') {
    return binding.status;
  }
  if (state.archived || state.runtimeStatus === 'stopped' || state.generation !== binding.createdGeneration) {
    return 'unknown';
  }
  return 'created';
}

/** 工具三态读取面：完全从已提交事实前缀重建，不依赖或写入快照缓存。 */
export function projectToolOutcomes(prefix: readonly EventEnvelope[]): ToolOutcomeProjection {
  const scan = scanCommittedPrefix(prefix);
  if (!scan.ok) {
    throw new ThreadOwnedValidationError(scan.reason, scan.message);
  }
  const calls: ToolCallProjection[] = [];
  for (const call of scan.state.toolCalls.values()) {
    calls.push(
      Object.freeze({
        callId: call.callId,
        toolName: call.toolName,
        sessionId: call.sessionId,
        generation: call.generation,
        status: effectiveToolCallStatus(scan.state, call),
        resultDigest: call.resultDigest,
      }),
    );
  }
  return Object.freeze({
    threadId: scan.threadId,
    through: prefix.length,
    runtimeGeneration: scan.state.generation,
    runtimeStatus: scan.state.runtimeStatus,
    calls: Object.freeze(calls),
  });
}

/** 仅校验运行中与当前 generation（允许接续冻结期接收外部结果）。 */
function checkRuntimeGeneration(
  state: ThreadEventFoldState,
  generation: number,
  where: string,
): ApplyStateResult {
  if (state.runtimeStatus !== 'running') {
    return {
      ok: false,
      reason: 'runtime_not_running',
      message: `${where} requires a running runtime (runtime is stopped)`,
    };
  }
  if (generation !== state.generation) {
    return {
      ok: false,
      reason: 'stale_generation',
      message: `${where} generation ${generation} is not the current runtime generation ${state.generation}`,
    };
  }
  return { ok: true };
}

/** 工具/运行时绑定事件的统一执行权校验：运行中、当前 generation、未冻结、当前 head。 */
function checkRuntimeBoundAuthority(
  state: ThreadEventFoldState,
  generation: number,
  sessionId: string,
  where: string,
): ApplyStateResult {
  if (state.runtimeStatus !== 'running') {
    return {
      ok: false,
      reason: 'runtime_not_running',
      message: `${where} requires a running runtime (runtime is stopped)`,
    };
  }
  if (generation !== state.generation) {
    return {
      ok: false,
      reason: 'stale_generation',
      message: `${where} generation ${generation} is not the current runtime generation ${state.generation}`,
    };
  }
  if (state.succession !== null) {
    return {
      ok: false,
      reason: 'succession_active',
      message: `${where} cannot run while head is frozen by succession "${state.succession.successionId}"`,
    };
  }
  if (sessionId !== state.headSessionId) {
    return {
      ok: false,
      reason: 'session_not_authority',
      message: `${where} session "${sessionId}" is not the authoritative head "${state.headSessionId}"`,
    };
  }
  return { ok: true };
}

function collectFeatureVersions(
  state: ThreadEventFoldState,
  featureId: string,
  scope: string,
): FeatureStateVersionFoldState[] {
  return state.featureStateVersions.filter(
    (version) => version.featureId === featureId && version.scope === scope,
  );
}

function hasFeatureInOtherScope(
  state: ThreadEventFoldState,
  featureId: string,
  scope: string,
): boolean {
  return state.featureStateVersions.some(
    (version) => version.featureId === featureId && version.scope !== scope,
  );
}

function frozenCompositionRevision(
  payload: CompositionRevisionCommittedPayload | CompositionRevisionStagedPayload,
): CompositionRevision {
  return deepFreezeValue({
    revision: payload.revision,
    digest: payload.digest,
    declaredVersions: payload.declaredVersions.map((item) => ({
      name: item.name,
      version: item.version,
    })),
    implementationIdentity: payload.implementationIdentity,
    behaviorIdentity: payload.behaviorIdentity,
    axSurface: payload.axSurface.map((item) => ({
      name: item.name,
      description: item.description,
      parameters: item.parameters,
      returnContract: item.returnContract,
    })),
  });
}

function applyFeatureStateCaptured(
  state: ThreadEventFoldState,
  value: FeatureStateCapturedPayload,
  where: string,
): ApplyStateResult {
  const authority = checkRuntimeBoundAuthority(
    state,
    value.source.generation,
    value.source.sessionId,
    where,
  );
  if (!authority.ok) return authority;
  const versions = collectFeatureVersions(state, value.featureId, value.scope);
  const last = versions.length > 0 ? versions[versions.length - 1] : null;
  const expectedVersion = last === null ? 1 : last.version + 1;
  if (value.version !== expectedVersion) {
    return {
      ok: false,
      reason: 'feature_state_conflict',
      message: `${where} captures version ${value.version} for "${value.featureId}/${value.scope}", expected ${expectedVersion}`,
    };
  }
  const expectedParent = last === null ? null : last.version;
  if (value.parentVersion !== expectedParent) {
    return {
      ok: false,
      reason: 'feature_state_parent_missing',
      message: `${where} captures version ${value.version} with parent ${describeValue(value.parentVersion)}, expected ${
        describeValue(expectedParent)
      }`,
    };
  }
  const source = Object.freeze({ ...value.source });
  const snapshot = deepFreezeValue(value.snapshot);
  state.featureStateVersions.push({
    featureId: value.featureId,
    scope: value.scope,
    version: value.version,
    parentVersion: value.parentVersion,
    source,
    restoreReason: value.restoreReason,
    snapshot,
  });
  state.featureStateViews.set(featureStateKey(value.featureId, value.scope), {
    featureId: value.featureId,
    scope: value.scope,
    status: 'live',
    version: value.version,
    source,
    reason: value.restoreReason,
    detail: null,
    actor: Object.freeze({ sessionId: value.source.sessionId, generation: value.source.generation }),
  });
  return { ok: true };
}

function applyFeatureStateRestored(
  state: ThreadEventFoldState,
  value: FeatureStateRestoredPayload,
  where: string,
): ApplyStateResult {
  const authority = checkRuntimeBoundAuthority(state, value.generation, value.sessionId, where);
  if (!authority.ok) return authority;
  const key = featureStateKey(value.featureId, value.scope);
  const actor = Object.freeze({ sessionId: value.sessionId, generation: value.generation });
  if (value.status === 'stateless') {
    state.featureStateViews.set(key, {
      featureId: value.featureId,
      scope: value.scope,
      status: 'stateless',
      version: null,
      source: null,
      reason: value.restoreReason,
      detail: value.detail,
      actor,
    });
    return { ok: true };
  }
  const versions = collectFeatureVersions(state, value.featureId, value.scope);
  if (versions.length === 0) {
    if (hasFeatureInOtherScope(state, value.featureId, value.scope)) {
      return {
        ok: false,
        reason: 'feature_state_scope_mismatch',
        message: `${where} restores feature "${value.featureId}" scope "${value.scope}" which has no captured versions`,
      };
    }
    return {
      ok: false,
      reason: 'feature_state_not_found',
      message: `${where} restores feature "${value.featureId}/${value.scope}" which has no captured versions`,
    };
  }
  if (value.version === null) {
    return {
      ok: false,
      reason: 'invalid_event',
      message: `${where} restores feature "${value.featureId}/${value.scope}" without a version`,
    };
  }
  const target = versions.find((version) => version.version === value.version);
  if (!target) {
    return {
      ok: false,
      reason: 'feature_state_not_found',
      message: `${where} restores missing feature state version ${value.version} for "${value.featureId}/${value.scope}"`,
    };
  }
  if (
    value.source === null
    || value.source.sessionId !== target.source.sessionId
    || value.source.generation !== target.source.generation
  ) {
    return {
      ok: false,
      reason: 'feature_state_source_missing',
      message: `${where} restores feature state version ${target.version} without matching source`,
    };
  }
  for (let number = target.version; number >= 1; number--) {
    const entry = versions.find((version) => version.version === number);
    if (!entry) {
      return {
        ok: false,
        reason: 'feature_state_parent_missing',
        message: `${where} restores feature state version ${target.version} with missing version ${number}`,
      };
    }
    const expectedParent = number === 1 ? null : number - 1;
    if (entry.parentVersion !== expectedParent) {
      return {
        ok: false,
        reason: 'feature_state_parent_missing',
        message: `${where} restores feature state version ${target.version} with broken parent chain at version ${number}`,
      };
    }
  }
  if (value.status === 'restored') {
    state.featureStateViews.set(key, {
      featureId: value.featureId,
      scope: value.scope,
      status: 'restored',
      version: target.version,
      source: Object.freeze({ ...target.source }),
      reason: value.restoreReason,
      detail: value.detail,
      actor,
    });
  } else {
    state.featureStateViews.set(key, {
      featureId: value.featureId,
      scope: value.scope,
      status: value.status,
      version: null,
      source: null,
      reason: value.restoreReason,
      detail: value.detail,
      actor,
    });
  }
  return { ok: true };
}

function applyCompositionRevisionStaged(
  state: ThreadEventFoldState,
  value: CompositionRevisionStagedPayload,
  where: string,
): ApplyStateResult {
  const authority = checkRuntimeBoundAuthority(state, value.generation, value.sessionId, where);
  if (!authority.ok) return authority;
  if (state.compositionCandidate !== null) {
    return {
      ok: false,
      reason: 'composition_candidate_active',
      message: `${where} stages a composition candidate while revision ${state.compositionCandidate.revision} is still pending`,
    };
  }
  const effective = state.compositionRevisions.length > 0
    ? state.compositionRevisions[state.compositionRevisions.length - 1]
    : null;
  if (effective === null) {
    return {
      ok: false,
      reason: 'composition_revision_not_ready',
      message: `${where} stages a composition candidate before an effective composition revision exists`,
    };
  }
  if (value.revision !== effective.revision + 1) {
    return {
      ok: false,
      reason: 'composition_revision_conflict',
      message: `${where} stages composition revision ${value.revision}, expected ${effective.revision + 1}`,
    };
  }
  state.compositionCandidate = frozenCompositionRevision(value);
  return { ok: true };
}

function applyCompositionRevisionCommitted(
  state: ThreadEventFoldState,
  value: CompositionRevisionCommittedPayload,
  where: string,
): ApplyStateResult {
  const authority = checkRuntimeBoundAuthority(state, value.generation, value.sessionId, where);
  if (!authority.ok) return authority;
  const effective = state.compositionRevisions.length > 0
    ? state.compositionRevisions[state.compositionRevisions.length - 1]
    : null;
  if (effective === null) {
    if (value.revision !== 1) {
      return {
        ok: false,
        reason: 'composition_revision_conflict',
        message: `${where} must bootstrap composition revision 1, got ${value.revision}`,
      };
    }
    if (state.compositionCandidate !== null) {
      return {
        ok: false,
        reason: 'composition_candidate_mismatch',
        message: `${where} cannot commit a candidate before the initial composition revision`,
      };
    }
    state.compositionRevisions.push(frozenCompositionRevision(value));
    return { ok: true };
  }
  const candidate = state.compositionCandidate;
  if (candidate === null) {
    return {
      ok: false,
      reason: 'composition_candidate_not_staged',
      message: `${where} commits composition revision ${value.revision} without a staged candidate`,
    };
  }
  if (candidate.revision !== value.revision || candidate.digest !== value.digest) {
    return {
      ok: false,
      reason: 'composition_candidate_mismatch',
      message: `${where} commits composition revision ${value.revision} which does not match staged candidate`,
    };
  }
  state.compositionRevisions.push(frozenCompositionRevision(value));
  state.compositionCandidate = null;
  return { ok: true };
}

function applyCompositionRevisionRolledBack(
  state: ThreadEventFoldState,
  value: CompositionRevisionRolledBackPayload,
  where: string,
): ApplyStateResult {
  const authority = checkRuntimeBoundAuthority(state, value.generation, value.sessionId, where);
  if (!authority.ok) return authority;
  const candidate = state.compositionCandidate;
  if (candidate === null) {
    return {
      ok: false,
      reason: 'composition_candidate_not_staged',
      message: `${where} rolls back composition candidate ${value.revision} without a staged candidate`,
    };
  }
  if (candidate.revision !== value.revision || candidate.digest !== value.digest) {
    return {
      ok: false,
      reason: 'composition_candidate_mismatch',
      message: `${where} rolls back composition candidate ${value.revision} which does not match staged candidate`,
    };
  }
  state.compositionRollbacks.push({
    revision: value.revision,
    digest: value.digest,
    reason: value.reason,
  });
  state.compositionCandidate = null;
  return { ok: true };
}

function applyBlockCommitted(
  state: ThreadEventFoldState,
  value: BlockCommittedPayload,
  where: string,
): ApplyStateResult {
  const authority = checkRuntimeBoundAuthority(
    state,
    state.generation,
    value.sourceSessionId,
    where,
  );
  if (!authority.ok) return authority;
  if (state.contextBlockIds.has(value.blockId)) {
    return {
      ok: false,
      reason: 'block_conflict',
      message: `${where} reuses blockId "${value.blockId}"`,
    };
  }
  for (const source of value.derivedFrom) {
    if (!state.contextBlockIds.has(source)) {
      return {
        ok: false,
        reason: 'block_source_missing',
        message: `${where} derives block "${value.blockId}" from "${source}", which is not an earlier committed block in this thread (cross-thread sources are not allowed)`,
      };
    }
  }
  state.contextBlockIds.add(value.blockId);
  state.contextBlocks.push({
    blockId: value.blockId,
    sourceSessionId: value.sourceSessionId,
    producer: value.producer,
    kind: value.kind,
    derivedFrom: [...value.derivedFrom],
    status: 'retained',
  });
  return { ok: true };
}

function applyBlockRetired(
  state: ThreadEventFoldState,
  value: BlockRetiredPayload,
  where: string,
): ApplyStateResult {
  if (state.runtimeStatus !== 'running') {
    return {
      ok: false,
      reason: 'runtime_not_running',
      message: `${where} cannot retire a block while runtime is stopped`,
    };
  }
  const block = state.contextBlocks.find((candidate) => candidate.blockId === value.blockId);
  if (!block) {
    return {
      ok: false,
      reason: 'block_not_found',
      message: `${where} retires unknown block "${value.blockId}"`,
    };
  }
  if (block.status !== 'retained') {
    return {
      ok: false,
      reason: 'block_state_conflict',
      message: `${where} cannot retire block "${value.blockId}" while it is "${block.status}"`,
    };
  }
  block.status = value.status;
  return { ok: true };
}

function applyDecisionRecorded(
  state: ThreadEventFoldState,
  value: DecisionRecordedPayload,
  where: string,
  eventId: string,
): ApplyStateResult {
  const authority = checkRuntimeBoundAuthority(state, value.generation, value.sessionId, where);
  if (!authority.ok) return authority;
  const ledgerLength = state.eventIds.size;
  if (value.contextPrefix !== ledgerLength) {
    return {
      ok: false,
      reason: 'decision_context_prefix_mismatch',
      message: `${where} records decision contextPrefix ${value.contextPrefix}, ledger length is ${ledgerLength}`,
    };
  }
  // 一旦 Thread 使用消息块，决策必须能从前缀重建出非空可见 surface（TLA Decide 守卫）。
  // 未使用消息块的 Feature 状态切片决策仍保持原有契约兼容。
  if (
    state.contextBlocks.length > 0
    && !state.contextBlocks.some((block) => block.status === 'retained')
  ) {
    return {
      ok: false,
      reason: 'decision_context_surface_empty',
      message: `${where} records a decision with no retained context block in the prefix`,
    };
  }
  if (state.decisionIds.has(value.decisionId)) {
    return {
      ok: false,
      reason: 'decision_conflict',
      message: `${where} reuses decisionId "${value.decisionId}"`,
    };
  }
  const effective = state.compositionRevisions.length > 0
    ? state.compositionRevisions[state.compositionRevisions.length - 1]
    : null;
  if (effective === null) {
    return {
      ok: false,
      reason: 'composition_revision_not_ready',
      message: `${where} records a decision before an effective composition revision exists`,
    };
  }
  if (value.compositionRevision !== effective.revision) {
    return {
      ok: false,
      reason: 'composition_revision_mismatch',
      message: `${where} records decision with composition revision ${value.compositionRevision}, effective is ${effective.revision}`,
    };
  }
  for (const ref of value.featureStateRefs) {
    const versions = collectFeatureVersions(state, ref.featureId, ref.scope);
    if (versions.length === 0) {
      if (hasFeatureInOtherScope(state, ref.featureId, ref.scope)) {
        return {
          ok: false,
          reason: 'feature_state_scope_mismatch',
          message: `${where} decision references feature "${ref.featureId}" scope "${ref.scope}" with no captured versions`,
        };
      }
      return {
        ok: false,
        reason: 'feature_state_not_found',
        message: `${where} decision references missing feature state "${ref.featureId}/${ref.scope}"`,
      };
    }
    const version = versions.find((candidate) => candidate.version === ref.version);
    if (!version) {
      return {
        ok: false,
        reason: 'feature_state_not_found',
        message: `${where} decision references missing feature state version ${ref.version} for "${ref.featureId}/${ref.scope}"`,
      };
    }
    const view = state.featureStateViews.get(featureStateKey(ref.featureId, ref.scope));
    if (!view) {
      return {
        ok: false,
        reason: 'feature_state_view_unavailable',
        message: `${where} decision references feature state "${ref.featureId}/${ref.scope}" without a proven view`,
      };
    }
    const effectiveView = resolveFeatureStateView(state, view);
    if (
      (effectiveView.status !== 'live' && effectiveView.status !== 'restored')
      || effectiveView.version !== ref.version
      || effectiveView.source === null
      || effectiveView.source.sessionId !== version.source.sessionId
      || effectiveView.source.generation !== version.source.generation
    ) {
      return {
        ok: false,
        reason: 'feature_state_view_unavailable',
        message: `${where} decision references feature state "${ref.featureId}/${ref.scope}" whose view is not continuous (${effectiveView.status})`,
      };
    }
  }
  state.decisionIds.add(value.decisionId);
  state.decisions.push({
    decisionId: value.decisionId,
    sessionId: value.sessionId,
    generation: value.generation,
    compositionRevision: value.compositionRevision,
    featureStateRefs: value.featureStateRefs.map((ref) => ({
      featureId: ref.featureId,
      scope: ref.scope,
      version: ref.version,
    })),
    contextPrefix: value.contextPrefix,
    eventId,
  });
  return { ok: true };
}

function applyHookEffectRecorded(
  state: ThreadEventFoldState,
  value: HookEffectRecordedPayload,
  where: string,
  eventId: string,
): ApplyStateResult {
  const authority = checkRuntimeBoundAuthority(state, value.generation, value.sessionId, where);
  if (!authority.ok) return authority;
  const effective = state.compositionRevisions.length > 0
    ? state.compositionRevisions[state.compositionRevisions.length - 1]
    : null;
  if (effective === null) {
    return {
      ok: false,
      reason: 'composition_revision_not_ready',
      message: `${where} records a behavior hook effect before an effective composition revision exists`,
    };
  }
  if (value.compositionRevision !== effective.revision) {
    return {
      ok: false,
      reason: 'composition_revision_mismatch',
      message: `${where} records hook effect with composition revision ${value.compositionRevision}, effective is ${effective.revision}`,
    };
  }
  if (value.target.kind === 'decision' && !state.decisionIds.has(value.target.id)) {
    return {
      ok: false,
      reason: 'hook_target_not_found',
      message: `${where} records hook effect for missing decision "${value.target.id}"`,
    };
  }
  state.hookEffects.push({
    hookName: value.hookName,
    effect: value.effect,
    target: Object.freeze({ ...value.target }),
    compositionRevision: value.compositionRevision,
    detail: deepFreezeValue(value.detail),
    sessionId: value.sessionId,
    generation: value.generation,
    eventId,
  });
  return { ok: true };
}

/**
 * 单一状态迁移/输入校验实现：scan 与 commit 共用，避免两处判定漂移。
 * 仅在成功路径修改 state；输入冲突与消费失败在修改前返回。
 */
function applyPayloadToState(
  state: ThreadEventFoldState,
  kind: ThreadEventKind,
  payload: PayloadOfKind,
  where: string,
  eventId: string,
): ApplyStateResult {
  switch (kind) {
    case 'thread.created': {
      return {
        ok: false,
        reason: 'thread_already_exists',
        message: `${where} repeats thread.created`,
      };
    }
    case 'succession.requested': {
      const value = payload as SuccessionRequestedPayload;
      if (state.runtimeStatus !== 'running') {
        return {
          ok: false,
          reason: 'runtime_not_running',
          message: `${where} requests succession while runtime is stopped`,
        };
      }
      if (state.usedSuccessionIds.has(value.successionId)) {
        return {
          ok: false,
          reason: 'succession_id_conflict',
          message: `${where} reuses successionId "${value.successionId}" which was already used in this thread`,
        };
      }
      if (state.succession !== null) {
        return {
          ok: false,
          reason: 'succession_active',
          message: `${where} requests succession while attempt "${state.succession.successionId}" is active`,
        };
      }
      if (
        value.candidateSessionId === state.headSessionId
        || state.historicalSessionIds.has(value.candidateSessionId)
      ) {
        return {
          ok: false,
          reason: 'session_history_conflict',
          message: `${where} candidate session "${value.candidateSessionId}" is the current or a historical head`,
        };
      }
      state.usedSuccessionIds.add(value.successionId);
      state.succession = {
        successionId: value.successionId,
        candidateSessionId: value.candidateSessionId,
        phase: 'preparing',
      };
      return { ok: true };
    }
    case 'session.successor.prepared': {
      const value = payload as SessionSuccessorPreparedPayload;
      if (state.runtimeStatus !== 'running') {
        return {
          ok: false,
          reason: 'runtime_not_running',
          message: `${where} prepares successor while runtime is stopped`,
        };
      }
      const active = state.succession;
      if (active === null) {
        return {
          ok: false,
          reason: 'succession_not_active',
          message: `${where} prepares successor without an active succession`,
        };
      }
      if (
        active.successionId !== value.successionId
        || active.candidateSessionId !== value.candidateSessionId
      ) {
        return {
          ok: false,
          reason: 'succession_mismatch',
          message: `${where} does not match active succession "${active.successionId}"`,
        };
      }
      if (active.phase !== 'preparing') {
        return {
          ok: false,
          reason: 'succession_phase_conflict',
          message: `${where} cannot prepare successor while phase is "${active.phase}"`,
        };
      }
      active.phase = 'prepared';
      return { ok: true };
    }
    case 'session.successor.ready': {
      const value = payload as SessionSuccessorReadyPayload;
      if (state.runtimeStatus !== 'running') {
        return {
          ok: false,
          reason: 'runtime_not_running',
          message: `${where} marks successor ready while runtime is stopped`,
        };
      }
      const active = state.succession;
      if (active === null) {
        return {
          ok: false,
          reason: 'succession_not_active',
          message: `${where} marks successor ready without an active succession`,
        };
      }
      if (
        active.successionId !== value.successionId
        || active.candidateSessionId !== value.candidateSessionId
      ) {
        return {
          ok: false,
          reason: 'succession_mismatch',
          message: `${where} does not match active succession "${active.successionId}"`,
        };
      }
      if (active.phase === 'ready') {
        return {
          ok: false,
          reason: 'succession_phase_conflict',
          message: `${where} repeats successor ready for an already ready candidate`,
        };
      }
      active.phase = 'ready';
      return { ok: true };
    }
    case 'thread.head.advanced': {
      const value = payload as ThreadHeadAdvancedPayload;
      if (state.runtimeStatus !== 'running') {
        return {
          ok: false,
          reason: 'runtime_not_running',
          message: `${where} advances head while runtime is stopped`,
        };
      }
      const active = state.succession;
      if (active === null) {
        return {
          ok: false,
          reason: 'succession_not_active',
          message: `${where} advances head without an active succession`,
        };
      }
      if (
        active.successionId !== value.successionId
        || active.candidateSessionId !== value.toSessionId
        || state.headSessionId !== value.fromSessionId
      ) {
        return {
          ok: false,
          reason: 'succession_mismatch',
          message: `${where} does not match active succession "${active.successionId}" from "${state.headSessionId}"`,
        };
      }
      if (active.phase !== 'ready') {
        return {
          ok: false,
          reason: 'succession_not_ready',
          message: `${where} cannot advance head before successor is ready (phase "${active.phase}")`,
        };
      }
      if (
        value.toSessionId === state.headSessionId
        || state.historicalSessionIds.has(value.toSessionId)
      ) {
        return {
          ok: false,
          reason: 'session_history_conflict',
          message: `${where} cannot resurrect session "${value.toSessionId}" as head`,
        };
      }
      state.historicalSessionIds.add(state.headSessionId);
      state.headSessionId = value.toSessionId;
      state.succession = null;
      return { ok: true };
    }
    case 'succession.failed': {
      const value = payload as SuccessionFailedPayload;
      if (state.runtimeStatus !== 'running') {
        return {
          ok: false,
          reason: 'runtime_not_running',
          message: `${where} fails succession while runtime is stopped`,
        };
      }
      const active = state.succession;
      if (active === null) {
        return {
          ok: false,
          reason: 'succession_not_active',
          message: `${where} fails succession without an active succession`,
        };
      }
      if (
        active.successionId !== value.successionId
        || active.candidateSessionId !== value.candidateSessionId
      ) {
        return {
          ok: false,
          reason: 'succession_mismatch',
          message: `${where} does not match active succession "${active.successionId}"`,
        };
      }
      state.succession = null;
      return { ok: true };
    }
    case 'runtime.stopped': {
      const value = payload as RuntimeStoppedPayload;
      if (value.generation !== state.generation) {
        return {
          ok: false,
          reason: 'stale_generation',
          message: `${where} stops generation ${value.generation}, current is ${state.generation}`,
        };
      }
      if (state.runtimeStatus !== 'running') {
        return {
          ok: false,
          reason: 'runtime_phase_conflict',
          message: `${where} cannot stop a runtime that is already stopped`,
        };
      }
      state.runtimeStatus = 'stopped';
      return { ok: true };
    }
    case 'runtime.recovered': {
      const value = payload as RuntimeRecoveredPayload;
      if (value.fromGeneration !== state.generation) {
        return {
          ok: false,
          reason: 'stale_generation',
          message: `${where} recovers from generation ${value.fromGeneration}, current is ${state.generation}`,
        };
      }
      if (value.generation !== state.generation + 1) {
        return {
          ok: false,
          reason: 'runtime_generation_conflict',
          message: `${where} must recover to generation ${state.generation + 1}, got ${value.generation}`,
        };
      }
      state.generation = value.generation;
      state.runtimeStatus = 'running';
      return { ok: true };
    }
    case 'tool.call.started': {
      const value = payload as ToolCallStartedPayload;
      const authority = checkRuntimeBoundAuthority(
        state,
        value.generation,
        value.sessionId,
        where,
      );
      if (!authority.ok) return authority;
      if (state.toolCalls.has(value.callId)) {
        return {
          ok: false,
          reason: 'tool_call_conflict',
          message: `${where} reuses tool callId "${value.callId}"`,
        };
      }
      state.toolCalls.set(value.callId, {
        callId: value.callId,
        toolName: value.toolName,
        sessionId: value.sessionId,
        generation: value.generation,
        status: 'started',
        resultDigest: null,
      });
      return { ok: true };
    }
    case 'tool.result.stored': {
      const value = payload as ToolResultStoredPayload;
      const authority = checkRuntimeBoundAuthority(
        state,
        value.generation,
        value.sessionId,
        where,
      );
      if (!authority.ok) return authority;
      const call = state.toolCalls.get(value.callId);
      if (!call) {
        return {
          ok: false,
          reason: 'tool_call_not_found',
          message: `${where} stores a result for unknown tool call "${value.callId}"`,
        };
      }
      if (effectiveToolCallStatus(state, call) !== 'started') {
        return {
          ok: false,
          reason: 'tool_state_conflict',
          message: `${where} cannot store a result while tool call "${value.callId}" is not in started state`,
        };
      }
      call.status = 'stored';
      call.resultDigest = value.resultDigest;
      return { ok: true };
    }
    case 'tool.result.delivered': {
      const value = payload as ToolResultDeliveredPayload;
      const authority = checkRuntimeBoundAuthority(
        state,
        value.generation,
        value.sessionId,
        where,
      );
      if (!authority.ok) return authority;
      const call = state.toolCalls.get(value.callId);
      if (!call) {
        return {
          ok: false,
          reason: 'tool_call_not_found',
          message: `${where} delivers a result for unknown tool call "${value.callId}"`,
        };
      }
      if (call.status !== 'stored') {
        return {
          ok: false,
          reason: 'tool_state_conflict',
          message: `${where} cannot deliver a result while tool call "${value.callId}" is not stored`,
        };
      }
      call.status = 'delivered';
      return { ok: true };
    }
    case 'tool.outcome.reconciled': {
      const value = payload as ToolOutcomeReconciledPayload;
      const authority = checkRuntimeBoundAuthority(
        state,
        value.generation,
        value.sessionId,
        where,
      );
      if (!authority.ok) return authority;
      const call = state.toolCalls.get(value.callId);
      if (!call) {
        return {
          ok: false,
          reason: 'tool_call_not_found',
          message: `${where} reconciles an unknown tool call "${value.callId}"`,
        };
      }
      if (effectiveToolCallStatus(state, call) !== 'unknown') {
        return {
          ok: false,
          reason: 'tool_state_conflict',
          message: `${where} can only reconcile a tool call whose outcome is unknown`,
        };
      }
      if (value.outcome === 'executed') {
        call.status = 'stored';
        call.resultDigest = value.resultDigest;
      } else {
        call.status = 'absent';
        call.resultDigest = null;
      }
      return { ok: true };
    }
    case 'binding.created': {
      const value = payload as BindingCreatedPayload;
      const authority = checkRuntimeBoundAuthority(
        state,
        value.generation,
        value.sessionId,
        where,
      );
      if (!authority.ok) return authority;
      if (state.bindings.has(value.bindingId)) {
        return {
          ok: false,
          reason: 'binding_conflict',
          message: `${where} reuses bindingId "${value.bindingId}"`,
        };
      }
      const externalKey = bindingExternalKey(value.capability, value.externalId);
      if (state.bindingExternalKeys.has(externalKey)) {
        return {
          ok: false,
          reason: 'binding_external_conflict',
          message: `${where} reuses external work "${value.capability}:${value.externalId}"`,
        };
      }
      state.bindingExternalKeys.add(externalKey);
      state.bindings.set(value.bindingId, {
        bindingId: value.bindingId,
        capability: value.capability,
        externalId: value.externalId,
        recipient: value.recipient,
        createdSessionId: value.sessionId,
        createdGeneration: value.generation,
        status: 'created',
        resultDigest: null,
        resultEventId: null,
        deliveredSessionId: null,
        deliveredGeneration: null,
        deliveryEventId: null,
        reconcileOutcome: null,
        reconcileRef: null,
        reconcileEventId: null,
      });
      return { ok: true };
    }
    case 'binding.result.received': {
      const value = payload as BindingResultReceivedPayload;
      const generationCheck = checkRuntimeGeneration(state, value.generation, where);
      if (!generationCheck.ok) return generationCheck;
      const binding = state.bindings.get(value.bindingId);
      if (!binding) {
        return {
          ok: false,
          reason: 'binding_not_found',
          message: `${where} receives a result for unknown binding "${value.bindingId}"`,
        };
      }
      if (binding.recipient !== value.recipient) {
        return {
          ok: false,
          reason: 'binding_recipient_mismatch',
          message: `${where} recipient "${value.recipient}" does not match binding "${value.bindingId}"`,
        };
      }
      if (resolveBindingStatus(state, binding) !== 'created') {
        return {
          ok: false,
          reason: 'binding_state_conflict',
          message: `${where} cannot receive a result while binding "${value.bindingId}" is not awaiting its first result`,
        };
      }
      binding.status = 'received';
      binding.resultDigest = value.resultDigest;
      binding.resultEventId = eventId;
      return { ok: true };
    }
    case 'binding.result.delivered': {
      const value = payload as BindingResultDeliveredPayload;
      const authority = checkRuntimeBoundAuthority(
        state,
        value.generation,
        value.sessionId,
        where,
      );
      if (!authority.ok) return authority;
      const binding = state.bindings.get(value.bindingId);
      if (!binding) {
        return {
          ok: false,
          reason: 'binding_not_found',
          message: `${where} delivers a result for unknown binding "${value.bindingId}"`,
        };
      }
      if (binding.recipient !== value.recipient) {
        return {
          ok: false,
          reason: 'binding_recipient_mismatch',
          message: `${where} recipient "${value.recipient}" does not match binding "${value.bindingId}"`,
        };
      }
      if (binding.status !== 'received' || binding.resultDigest !== value.resultDigest) {
        return {
          ok: false,
          reason: 'binding_state_conflict',
          message: `${where} cannot deliver binding "${value.bindingId}" without matching received result`,
        };
      }
      binding.status = 'delivered';
      binding.deliveredSessionId = value.sessionId;
      binding.deliveredGeneration = value.generation;
      binding.deliveryEventId = eventId;
      return { ok: true };
    }
    case 'binding.reconciled': {
      const value = payload as BindingReconciledPayload;
      const authority = checkRuntimeBoundAuthority(
        state,
        value.generation,
        value.sessionId,
        where,
      );
      if (!authority.ok) return authority;
      const binding = state.bindings.get(value.bindingId);
      if (!binding) {
        return {
          ok: false,
          reason: 'binding_not_found',
          message: `${where} reconciles unknown binding "${value.bindingId}"`,
        };
      }
      if (resolveBindingStatus(state, binding) !== 'unknown') {
        return {
          ok: false,
          reason: 'binding_state_conflict',
          message: `${where} can only reconcile a binding whose outcome is unknown`,
        };
      }
      if (value.outcome === 'received') {
        binding.status = 'received';
        binding.resultDigest = value.resultDigest;
        binding.resultEventId = eventId;
      } else {
        binding.status = 'absent';
        binding.resultDigest = null;
        binding.resultEventId = null;
      }
      binding.reconcileOutcome = value.outcome;
      binding.reconcileRef = value.reconcileRef;
      binding.reconcileEventId = eventId;
      return { ok: true };
    }
    case 'input.accepted': {
      const value = payload as InputAcceptedPayload;
      if (state.acceptedInputIds.has(value.inputId)) {
        return {
          ok: false,
          reason: 'input_conflict',
          message: `${where} reaccepts input "${value.inputId}"`,
        };
      }
      state.acceptedInputIds.add(value.inputId);
      state.pendingInputIds.add(value.inputId);
      return { ok: true };
    }
    case 'input.consumed': {
      const value = payload as InputConsumedPayload;
      if (state.runtimeStatus !== 'running') {
        return {
          ok: false,
          reason: 'runtime_not_running',
          message: `${where} cannot consume input while runtime is stopped`,
        };
      }
      if (state.succession !== null) {
        return {
          ok: false,
          reason: 'succession_active',
          message: `${where} cannot consume input while head is frozen by succession "${state.succession.successionId}"`,
        };
      }
      if (value.sessionId !== state.headSessionId) {
        return {
          ok: false,
          reason: 'session_not_authority',
          message: `${where} session "${value.sessionId}" is not the authoritative head "${state.headSessionId}"`,
        };
      }
      if (!state.pendingInputIds.has(value.inputId)) {
        return {
          ok: false,
          reason: 'input_not_pending',
          message: `${where} consumes input "${value.inputId}" which is not pending`,
        };
      }
      state.pendingInputIds.delete(value.inputId);
      return { ok: true };
    }
    case 'feature.state.captured': {
      return applyFeatureStateCaptured(state, payload as FeatureStateCapturedPayload, where);
    }
    case 'feature.state.restored': {
      return applyFeatureStateRestored(state, payload as FeatureStateRestoredPayload, where);
    }
    case 'composition.revision.staged': {
      return applyCompositionRevisionStaged(
        state,
        payload as CompositionRevisionStagedPayload,
        where,
      );
    }
    case 'composition.revision.committed': {
      return applyCompositionRevisionCommitted(
        state,
        payload as CompositionRevisionCommittedPayload,
        where,
      );
    }
    case 'composition.revision.rolled_back': {
      return applyCompositionRevisionRolledBack(
        state,
        payload as CompositionRevisionRolledBackPayload,
        where,
      );
    }
    case 'decision.recorded': {
      return applyDecisionRecorded(state, payload as DecisionRecordedPayload, where, eventId);
    }
    case 'hook.effect.recorded': {
      return applyHookEffectRecorded(
        state,
        payload as HookEffectRecordedPayload,
        where,
        eventId,
      );
    }
    case 'block.committed': {
      return applyBlockCommitted(state, payload as BlockCommittedPayload, where);
    }
    case 'block.retired': {
      return applyBlockRetired(state, payload as BlockRetiredPayload, where);
    }
    case 'thread.archived': {
      state.archived = true;
      state.succession = null;
      return { ok: true };
    }
  }
}

/**
 * 创建事实的谱系解析：分支身份、祖先引用与初始 head/generation 只能在同一
 * `thread.created` 首事实中原子出现；普通创建的 Thread 不会在之后获得谱系。
 */
function resolveCreatedBranchLineage(
  threadId: ThreadId,
  payload: ThreadCreatedPayload,
  where: string,
):
  | { readonly ok: true; readonly lineage: ThreadBranchFoldState | null }
  | {
      readonly ok: false;
      readonly reason: ThreadEventRejectionReason;
      readonly message: string;
    } {
  if (payload.branchOf === undefined) {
    return { ok: true, lineage: null };
  }
  if (payload.branchOf.sourceThreadId === threadId) {
    return {
      ok: false,
      reason: 'invalid_event',
      message: `${where} cannot branch thread "${threadId}" from itself`,
    };
  }
  return {
    ok: true,
    lineage: Object.freeze({
      sourceThreadId: payload.branchOf.sourceThreadId,
      sourceThrough: payload.branchOf.sourceThrough,
      sourcePrefixDigest: payload.branchOf.sourcePrefixDigest,
    }),
  };
}

export type ApplyCommittedFactResult =
  | {
      readonly ok: true;
      readonly fact: EventEnvelope;
      readonly state: ThreadEventFoldState;
    }
  | {
      readonly ok: false;
      readonly reason: ThreadEventRejectionReason;
      readonly message: string;
    };

/**
 * 校验并应用一条原始已提交事实到折叠状态。
 *
 * 前缀扫描与 WO-02 快照尾部重放共用这一实现：两处若分叉会破坏“同一前缀
 * 确定性投影”。`current` 为 null 时只接受 `thread.created`；成功返回复制并
 * 冻结的规范化事实，不修改调用方传入的 raw 对象。
 */
export function applyCommittedFactToState(
  current: ThreadEventFoldState | null,
  raw: unknown,
  expectedPosition: number,
  expectedThreadId: ThreadId | null,
  where: string,
): ApplyCommittedFactResult {
  if (!isRecord(raw)) {
    return { ok: false, reason: 'invalid_event', message: `${where} must be an object` };
  }

  const factThreadId = raw.threadId;
  if (!isNonEmptyString(factThreadId)) {
    return { ok: false, reason: 'missing_thread', message: `${where}.threadId is missing or empty` };
  }
  if (current === null) {
    if (expectedThreadId !== null && factThreadId !== expectedThreadId) {
      return {
        ok: false,
        reason: 'thread_mismatch',
        message: `${where}.threadId "${factThreadId}" does not belong to thread "${expectedThreadId}"`,
      };
    }
  } else if (factThreadId !== current.threadId) {
    return {
      ok: false,
      reason: 'thread_mismatch',
      message: `${where}.threadId "${factThreadId}" does not belong to thread "${current.threadId}"`,
    };
  }

  const kind = raw.kind;
  if (!isThreadEventKind(kind)) {
    return {
      ok: false,
      reason: 'invalid_event',
      message: `${where}.kind ${describeValue(kind)} is not recognized`,
    };
  }
  if (current === null && kind !== 'thread.created') {
    return {
      ok: false,
      reason: 'missing_thread',
      message: 'first committed fact must be thread.created',
    };
  }
  if (current !== null && kind === 'thread.created') {
    return {
      ok: false,
      reason: 'thread_already_exists',
      message: `${where} repeats thread.created`,
    };
  }

  if (raw.position !== expectedPosition) {
    return {
      ok: false,
      reason: 'out_of_order',
      message: `${where}.position must be ${expectedPosition}, got ${describeValue(raw.position)}`,
    };
  }

  if (!isNonEmptyString(raw.eventId)) {
    return { ok: false, reason: 'invalid_event', message: `${where}.eventId is missing or empty` };
  }
  if (current !== null && current.eventIds.has(raw.eventId)) {
    return {
      ok: false,
      reason: 'invalid_event',
      message: `${where}.eventId "${raw.eventId}" is duplicated`,
    };
  }

  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, reason: 'invalid_event', message: `${where}.idempotencyKey is missing or empty` };
  }
  if (current !== null && current.idempotencyKeys.has(raw.idempotencyKey)) {
    return {
      ok: false,
      reason: 'idempotency_conflict',
      message: `${where}.idempotencyKey "${raw.idempotencyKey}" is duplicated`,
    };
  }

  if (!isNonEmptyString(raw.cause)) {
    return { ok: false, reason: 'invalid_event', message: `${where}.cause is missing or empty` };
  }

  if (current !== null && current.archived) {
    return {
      ok: false,
      reason: 'thread_archived',
      message: `${where} follows thread.archived`,
    };
  }

  const normalized = normalizePayload(kind, raw.payload);
  if (!normalized.ok) {
    return {
      ok: false,
      reason: 'invalid_event',
      message: `${where}.payload is invalid: ${normalized.message}`,
    };
  }

  const fact = materializeFact({
    threadId: factThreadId,
    position: expectedPosition,
    eventId: raw.eventId,
    idempotencyKey: raw.idempotencyKey,
    cause: raw.cause,
    kind,
    payload: normalized.payload,
  });

  if (current === null) {
    const createdPayload = normalized.payload as ThreadCreatedPayload;
    const branch = resolveCreatedBranchLineage(factThreadId, createdPayload, where);
    if (!branch.ok) {
      return { ok: false, reason: branch.reason, message: branch.message };
    }
    const state = createEmptyFoldState(
      factThreadId,
      createdPayload.initialSessionId,
      createdPayload.generation,
      branch.lineage,
    );
    state.eventIds.add(fact.eventId);
    state.idempotencyKeys.add(fact.idempotencyKey);
    state.factsByIdempotencyKey.set(fact.idempotencyKey, fact);
    return { ok: true, fact, state };
  }

  const applied = applyPayloadToState(current, kind, normalized.payload, where, fact.eventId);
  if (!applied.ok) {
    return { ok: false, reason: applied.reason, message: applied.message };
  }
  current.eventIds.add(fact.eventId);
  current.idempotencyKeys.add(fact.idempotencyKey);
  current.factsByIdempotencyKey.set(fact.idempotencyKey, fact);
  return { ok: true, fact, state: current };
}

/**
 * 校验一个已提交前缀并同时求出投影与内部状态。
 *
 * 约束：首个事实必须是 thread.created；所有事实属于同一 Thread；position
 * 从 1 连续递增；eventId 与 idempotencyKey 在 Thread 内唯一；消费只能引用
 * 待处理输入；thread.archived 之后不得追加事实。
 */
export function scanCommittedPrefix(prefix: readonly EventEnvelope[]): ScanResult {
  if (!Array.isArray(prefix)) {
    return { ok: false, reason: 'invalid_event', message: 'committed prefix must be an array' };
  }
  if (prefix.length === 0) {
    return { ok: false, reason: 'missing_thread', message: 'committed prefix has no thread.created fact' };
  }

  let state: ThreadEventFoldState | null = null;
  const facts: EventEnvelope[] = [];

  for (let index = 0; index < prefix.length; index++) {
    const result = applyCommittedFactToState(
      state,
      prefix[index],
      index + 1,
      null,
      `facts[${index}]`,
    );
    if (!result.ok) {
      return { ok: false, reason: result.reason, message: result.message };
    }
    state = result.state;
    facts.push(result.fact);
  }

  const resolvedState = state as ThreadEventFoldState;
  return {
    ok: true,
    threadId: resolvedState.threadId,
    state: resolvedState,
    projection: projectThreadEventFoldState(resolvedState, prefix.length),
    facts,
  };
}

/** 校验一个已提交前缀；空前缀不构成 Thread 事实，返回 missing_thread。 */
export function validateCommittedPrefix(
  prefix: readonly EventEnvelope[],
): CommittedPrefixValidation {
  const scan = scanCommittedPrefix(prefix);
  if (!scan.ok) {
    return { valid: false, reason: scan.reason, message: scan.message };
  }
  return { valid: true, threadId: scan.threadId, projection: scan.projection };
}

/**
 * 从零起点重建 Framework Control Projection。
 *
 * 结果只取决于已提交事实前缀；前缀损坏时抛出 ThreadOwnedValidationError。
 */
export function rebuildFrameworkControlProjection(
  prefix: readonly EventEnvelope[],
): FrameworkControlProjection {
  const scan = scanCommittedPrefix(prefix);
  if (!scan.ok) {
    throw new ThreadOwnedValidationError(scan.reason, scan.message);
  }
  return scan.projection;
}

/**
 * 在已提交前缀上尝试提交一条新事件（纯函数，不修改 prefix）。
 *
 * 判定顺序：
 * 1. 已提交前缀完整性；
 * 2. Thread 归属与非空身份；
 * 3. 请求结构；
 * 4. 幂等键查找：同键同内容返回 duplicate，同键不同内容返回
 *    idempotency_conflict（先于越序与归档判定，确保重试可被识别）；
 * 5. Thread 创建/归档、顺序位置与 eventId 唯一性；
 * 6. 与 scan 共用的单次输入状态迁移校验，再从已校验状态直接求出投影。
 */
export function commitThreadEvent(
  committedPrefix: readonly EventEnvelope[],
  request: ThreadEventCommitRequest,
): ThreadEventCommitResult {
  if (!Array.isArray(committedPrefix)) {
    return reject('invalid_event', 'committed prefix must be an array');
  }

  let state: ThreadEventFoldState | null = null;
  let prefixProjection: FrameworkControlProjection | null = null;
  let prefixThreadId: ThreadId | null = null;
  if (committedPrefix.length > 0) {
    const scan = scanCommittedPrefix(committedPrefix);
    if (!scan.ok) {
      return reject(scan.reason, `committed prefix is invalid: ${scan.message}`);
    }
    state = scan.state;
    prefixProjection = scan.projection;
    prefixThreadId = scan.threadId;
  }

  if (!isRecord(request)) {
    return reject('invalid_event', 'commit request must be an object');
  }
  if (!isNonEmptyString(request.threadId)) {
    return reject('missing_thread', 'commit request has no threadId');
  }
  if (prefixThreadId !== null && request.threadId !== prefixThreadId) {
    return reject(
      'thread_mismatch',
      `request thread "${request.threadId}" does not match committed thread "${prefixThreadId}"`,
    );
  }

  const eventId = request.eventId;
  const idempotencyKey = request.idempotencyKey;
  const cause = request.cause;
  if (!isNonEmptyString(eventId)) {
    return reject('invalid_event', 'eventId is required');
  }
  if (!isNonEmptyString(idempotencyKey)) {
    return reject('invalid_event', 'idempotencyKey is required');
  }
  if (!isNonEmptyString(cause)) {
    return reject('invalid_event', 'cause is required');
  }
  const normalized = normalizePayload(request.kind, request.payload);
  if (!normalized.ok) {
    return reject('invalid_event', `request payload is invalid: ${normalized.message}`);
  }
  const kind = normalized.kind;
  const payload = normalized.payload;

  if (state !== null) {
    const existing = state.factsByIdempotencyKey.get(idempotencyKey);
    if (existing) {
      if (sameEventContent(existing, { kind, cause, payload })) {
        return {
          status: 'duplicate',
          fact: materializeFact(existing),
          projection: prefixProjection as FrameworkControlProjection,
        };
      }
      return reject(
        'idempotency_conflict',
        `idempotencyKey "${idempotencyKey}" was already committed with different content`,
      );
    }
  }

  if (state !== null && request.expectedGeneration !== undefined) {
    if (!isPositiveInteger(request.expectedGeneration)) {
      return reject('invalid_event', 'expectedGeneration must be a positive safe integer');
    }
    if (request.expectedGeneration !== state.generation) {
      return reject(
        'stale_generation',
        `expected generation ${state.generation}, got ${describeValue(request.expectedGeneration)}`,
      );
    }
  }

  const expectedPosition = committedPrefix.length + 1;

  if (state === null) {
    if (kind !== 'thread.created') {
      return reject('missing_thread', 'thread has no committed creation fact; first event must be thread.created');
    }
    if (request.expectedPosition !== expectedPosition) {
      return reject(
        'out_of_order',
        `expected position ${expectedPosition}, got ${describeValue(request.expectedPosition)}`,
      );
    }
  } else {
    if (kind === 'thread.created') {
      return reject(
        'thread_already_exists',
        `thread "${prefixThreadId}" already has a creation fact`,
      );
    }
    if (state.archived) {
      return reject('thread_archived', `thread "${prefixThreadId}" is archived`);
    }
    if (request.expectedPosition !== expectedPosition) {
      return reject(
        'out_of_order',
        `expected position ${expectedPosition}, got ${describeValue(request.expectedPosition)}`,
      );
    }
    if (state.eventIds.has(eventId)) {
      return reject('invalid_event', `eventId "${eventId}" is already committed`);
    }
  }

  const fact = materializeFact({
    threadId: request.threadId,
    position: expectedPosition,
    eventId,
    idempotencyKey,
    cause,
    kind,
    payload,
  });

  if (state === null) {
    const createdPayload = payload as ThreadCreatedPayload;
    const branch = resolveCreatedBranchLineage(
      fact.threadId,
      createdPayload,
      `position ${expectedPosition}`,
    );
    if (!branch.ok) {
      return reject(branch.reason, branch.message);
    }
    state = createEmptyFoldState(
      fact.threadId,
      createdPayload.initialSessionId,
      createdPayload.generation,
      branch.lineage,
    );
    state.eventIds.add(fact.eventId);
    state.idempotencyKeys.add(fact.idempotencyKey);
    state.factsByIdempotencyKey.set(fact.idempotencyKey, fact);
  } else {
    const applied = applyPayloadToState(
      state,
      kind,
      payload,
      `position ${expectedPosition}`,
      eventId,
    );
    if (!applied.ok) {
      return reject(applied.reason, applied.message);
    }
    state.eventIds.add(fact.eventId);
    state.idempotencyKeys.add(fact.idempotencyKey);
    state.factsByIdempotencyKey.set(fact.idempotencyKey, fact);
  }

  return {
    status: 'committed',
    fact,
    projection: projectThreadEventFoldState(state, expectedPosition),
  };
}

/**
 * 从已提交的 input.accepted 事实派生输入回执。
 *
 * 完整校验事实必要字段：threadId、eventId、idempotencyKey、cause、kind、
 * payload.inputId 与 position。position 必须是 >= 2 的正安全整数（1 保留给
 * thread.created），拒绝 NaN、Infinity、小数与非数字。
 *
 * 回执只派生事实中的字段，不证明该事实已落盘或已持久化；持久化证明由
 * 后续存储层（WO-02）承担。
 */
export function createInputReceipt(fact: EventEnvelope): InputReceipt {
  if (!isRecord(fact) || fact.kind !== 'input.accepted') {
    throw new ThreadOwnedValidationError('invalid_event', 'InputReceipt requires an input.accepted fact');
  }
  const normalized = normalizePayload('input.accepted', fact.payload);
  if (
    !normalized.ok ||
    !isNonEmptyString(fact.threadId) ||
    !isNonEmptyString(fact.eventId) ||
    !isNonEmptyString(fact.idempotencyKey) ||
    !isNonEmptyString(fact.cause) ||
    !isInputFactPosition(fact.position)
  ) {
    throw new ThreadOwnedValidationError(
      'invalid_event',
      'input.accepted fact is malformed (requires non-empty identity fields and position >= 2)',
    );
  }
  return Object.freeze({
    inputId: (normalized.payload as InputAcceptedPayload).inputId,
    threadId: fact.threadId,
    position: fact.position,
    eventId: fact.eventId,
  });
}
