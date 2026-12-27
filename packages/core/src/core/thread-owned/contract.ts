/**
 * Thread-Owned Persistence 0.3.0 Core 最小事件边界（WO-01 / WO-03 / WO-04）。
 *
 * 提供纯函数形式的已提交前缀校验、幂等/顺序/归属判定、Session succession、
 * Runtime generation 恢复与工具三态状态机、世代 fence 与确定性投影。所有
 * 投影都从已提交事实前缀重新求出，不接受外部投影或内存状态作为写入依据；
 * 持久化存储与重启回放由 WO-02 承接。
 */

import type {
  CommittedPrefixValidation,
  EventEnvelope,
  FrameworkControlProjection,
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
  readonly eventIds: Set<string>;
  readonly idempotencyKeys: Set<string>;
  readonly factsByIdempotencyKey: Map<string, EventEnvelope>;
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
  'thread.archived',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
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
      return JSON.stringify([value.initialSessionId, value.generation]);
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
  const payload = Object.freeze({ ...(normalized.payload as Record<string, unknown>) });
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

/**
 * 单一状态迁移/输入校验实现：scan 与 commit 共用，避免两处判定漂移。
 * 仅在成功路径修改 state；输入冲突与消费失败在修改前返回。
 */
function applyPayloadToState(
  state: ThreadEventFoldState,
  kind: ThreadEventKind,
  payload: PayloadOfKind,
  where: string,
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
    case 'thread.archived': {
      state.archived = true;
      state.succession = null;
      return { ok: true };
    }
  }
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
    const state: ThreadEventFoldState = {
      threadId: factThreadId,
      headSessionId: createdPayload.initialSessionId,
      generation: createdPayload.generation,
      runtimeStatus: 'running',
      archived: false,
      succession: null,
      usedSuccessionIds: new Set<string>(),
      historicalSessionIds: new Set<string>(),
      pendingInputIds: new Set<string>(),
      acceptedInputIds: new Set<string>(),
      toolCalls: new Map(),
      eventIds: new Set<string>([fact.eventId]),
      idempotencyKeys: new Set<string>([fact.idempotencyKey]),
      factsByIdempotencyKey: new Map<string, EventEnvelope>([[fact.idempotencyKey, fact]]),
    };
    return { ok: true, fact, state };
  }

  const applied = applyPayloadToState(current, kind, normalized.payload, where);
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
    state = {
      threadId: fact.threadId,
      headSessionId: createdPayload.initialSessionId,
      generation: createdPayload.generation,
      runtimeStatus: 'running',
      archived: false,
      succession: null,
      usedSuccessionIds: new Set<string>(),
      historicalSessionIds: new Set<string>(),
      pendingInputIds: new Set<string>(),
      acceptedInputIds: new Set<string>(),
      toolCalls: new Map(),
      eventIds: new Set<string>([fact.eventId]),
      idempotencyKeys: new Set<string>([fact.idempotencyKey]),
      factsByIdempotencyKey: new Map<string, EventEnvelope>([[fact.idempotencyKey, fact]]),
    };
  } else {
    const applied = applyPayloadToState(state, kind, payload, `position ${expectedPosition}`);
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
