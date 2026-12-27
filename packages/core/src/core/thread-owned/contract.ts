/**
 * Thread-Owned Persistence 0.3.0 Core 最小事件边界（WO-01）。
 *
 * 提供纯函数形式的已提交前缀校验、幂等/顺序/归属判定和确定性控制投影。
 * 所有投影都从已提交事实前缀重新求出，不接受外部投影或内存状态作为
 * 写入依据；持久化存储与重启回放由 WO-02 承接。
 */

import type {
  CommittedPrefixValidation,
  EventEnvelope,
  FrameworkControlProjection,
  InputAcceptedPayload,
  InputConsumedPayload,
  InputReceipt,
  SessionHeadCommittedPayload,
  ThreadCreatedPayload,
  ThreadEventCommitRequest,
  ThreadEventCommitResult,
  ThreadEventKind,
  ThreadEventPayloads,
  ThreadEventRejectionReason,
  ThreadId,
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

interface PrefixState {
  readonly threadId: ThreadId;
  headSessionId: string;
  readonly generation: number;
  archived: boolean;
  /** 有序待处理输入（Set 保持接纳顺序，删除为 O(1)）。 */
  readonly pendingInputIds: Set<string>;
  /** 已接纳过的输入 ID（pending 或已消费），阻止二次接纳。 */
  readonly acceptedInputIds: Set<string>;
  readonly eventIds: Set<string>;
  readonly factsByIdempotencyKey: Map<string, EventEnvelope>;
}

type ScanResult =
  | {
      readonly ok: true;
      readonly threadId: ThreadId;
      readonly state: PrefixState;
      readonly projection: FrameworkControlProjection;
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
  'session.head.committed',
  'input.accepted',
  'input.consumed',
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
    case 'session.head.committed': {
      if (!isNonEmptyString(payload.sessionId)) {
        return { ok: false, message: 'session.head.committed.sessionId must be a non-empty string' };
      }
      return {
        ok: true,
        kind,
        payload: { sessionId: payload.sessionId },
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
      return {
        ok: true,
        kind,
        payload: { inputId: payload.inputId },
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
    case 'session.head.committed': {
      const value = normalized.payload as SessionHeadCommittedPayload;
      return JSON.stringify([value.sessionId]);
    }
    case 'input.accepted':
    case 'input.consumed': {
      const value = normalized.payload as InputAcceptedPayload | InputConsumedPayload;
      return JSON.stringify([value.inputId]);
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

function projectState(state: PrefixState, through: number): FrameworkControlProjection {
  const pendingInputIds = Object.freeze([...state.pendingInputIds]);
  const authority = state.archived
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
  });
}

/**
 * 单一状态迁移/输入校验实现：scan 与 commit 共用，避免两处判定漂移。
 * 仅在成功路径修改 state；输入冲突与消费失败在修改前返回。
 */
function applyPayloadToState(
  state: PrefixState,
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
    case 'session.head.committed': {
      const value = payload as SessionHeadCommittedPayload;
      state.headSessionId = value.sessionId;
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
      return { ok: true };
    }
  }
}

/**
 * 校验一个已提交前缀并同时求出投影与内部状态。
 *
 * 约束：首个事实必须是 thread.created；所有事实属于同一 Thread；position
 * 从 1 连续递增；eventId 与 idempotencyKey 在 Thread 内唯一；消费只能引用
 * 待处理输入；thread.archived 之后不得追加事实。
 */
function scanCommittedPrefix(prefix: readonly EventEnvelope[]): ScanResult {
  if (!Array.isArray(prefix)) {
    return { ok: false, reason: 'invalid_event', message: 'committed prefix must be an array' };
  }
  if (prefix.length === 0) {
    return { ok: false, reason: 'missing_thread', message: 'committed prefix has no thread.created fact' };
  }

  let state: PrefixState | null = null;
  let threadId: ThreadId | null = null;

  for (let index = 0; index < prefix.length; index++) {
    const raw = prefix[index] as unknown;
    if (!isRecord(raw)) {
      return { ok: false, reason: 'invalid_event', message: `facts[${index}] must be an object` };
    }

    const factThreadId = raw.threadId;
    if (!isNonEmptyString(factThreadId)) {
      return { ok: false, reason: 'missing_thread', message: `facts[${index}].threadId is missing or empty` };
    }
    if (index === 0) {
      threadId = factThreadId;
    } else if (factThreadId !== threadId) {
      return {
        ok: false,
        reason: 'thread_mismatch',
        message: `facts[${index}].threadId "${factThreadId}" does not belong to thread "${threadId}"`,
      };
    }

    const kind = raw.kind;
    if (!isThreadEventKind(kind)) {
      return {
        ok: false,
        reason: 'invalid_event',
        message: `facts[${index}].kind ${describeValue(kind)} is not recognized`,
      };
    }
    if (index === 0 && kind !== 'thread.created') {
      return {
        ok: false,
        reason: 'missing_thread',
        message: 'first committed fact must be thread.created',
      };
    }
    if (index > 0 && kind === 'thread.created') {
      return {
        ok: false,
        reason: 'thread_already_exists',
        message: `facts[${index}] repeats thread.created`,
      };
    }

    if (raw.position !== index + 1) {
      return {
        ok: false,
        reason: 'out_of_order',
        message: `facts[${index}].position must be ${index + 1}, got ${describeValue(raw.position)}`,
      };
    }

    if (!isNonEmptyString(raw.eventId)) {
      return { ok: false, reason: 'invalid_event', message: `facts[${index}].eventId is missing or empty` };
    }
    if (state !== null && state.eventIds.has(raw.eventId)) {
      return {
        ok: false,
        reason: 'invalid_event',
        message: `facts[${index}].eventId "${raw.eventId}" is duplicated`,
      };
    }

    if (!isNonEmptyString(raw.idempotencyKey)) {
      return {
        ok: false,
        reason: 'invalid_event',
        message: `facts[${index}].idempotencyKey is missing or empty`,
      };
    }
    if (state !== null && state.factsByIdempotencyKey.has(raw.idempotencyKey)) {
      return {
        ok: false,
        reason: 'idempotency_conflict',
        message: `facts[${index}].idempotencyKey "${raw.idempotencyKey}" is duplicated`,
      };
    }

    if (!isNonEmptyString(raw.cause)) {
      return { ok: false, reason: 'invalid_event', message: `facts[${index}].cause is missing or empty` };
    }

    if (state !== null && state.archived) {
      return {
        ok: false,
        reason: 'thread_archived',
        message: `facts[${index}] follows thread.archived`,
      };
    }

    const normalized = normalizePayload(kind, raw.payload);
    if (!normalized.ok) {
      return {
        ok: false,
        reason: 'invalid_event',
        message: `facts[${index}].payload is invalid: ${normalized.message}`,
      };
    }

    if (state === null) {
      const createdPayload = normalized.payload as ThreadCreatedPayload;
      state = {
        threadId: factThreadId,
        headSessionId: createdPayload.initialSessionId,
        generation: createdPayload.generation,
        archived: false,
        pendingInputIds: new Set<string>(),
        acceptedInputIds: new Set<string>(),
        eventIds: new Set<string>([raw.eventId]),
        factsByIdempotencyKey: new Map<string, EventEnvelope>([
          [raw.idempotencyKey, prefix[index]],
        ]),
      };
      continue;
    }

    const applied = applyPayloadToState(state, kind, normalized.payload, `facts[${index}]`);
    if (!applied.ok) {
      return { ok: false, reason: applied.reason, message: applied.message };
    }
    state.eventIds.add(raw.eventId);
    state.factsByIdempotencyKey.set(raw.idempotencyKey, prefix[index]);
  }

  const resolvedState = state as PrefixState;
  return {
    ok: true,
    threadId: resolvedState.threadId,
    state: resolvedState,
    projection: projectState(resolvedState, prefix.length),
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

  let state: PrefixState | null = null;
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
      archived: false,
      pendingInputIds: new Set<string>(),
      acceptedInputIds: new Set<string>(),
      eventIds: new Set<string>([fact.eventId]),
      factsByIdempotencyKey: new Map<string, EventEnvelope>([[fact.idempotencyKey, fact]]),
    };
  } else {
    const applied = applyPayloadToState(state, kind, payload, `position ${expectedPosition}`);
    if (!applied.ok) {
      return reject(applied.reason, applied.message);
    }
    state.eventIds.add(fact.eventId);
    state.factsByIdempotencyKey.set(fact.idempotencyKey, fact);
  }

  return {
    status: 'committed',
    fact,
    projection: projectState(state, expectedPosition),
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
