/**
 * Thread-Owned Persistence 0.3.0 逻辑事实存储（WO-02 / WO-03 / WO-04 / WO-12）。
 *
 * 本模块只定义逻辑 Thread Store 及其物理 Adapter 契约（`ThreadStoreAdapter`）：
 * 有序提交、幂等、Thread 归属、已提交前缀与游标切片、投影恢复与投影缓存权威
 * 关系。物理布局、文件原子发布、同步屏障、临时文件、快照文件编码与存储根格式
 * 代际拒绝规则都在 Adapter 内（当前唯一实现见 `jsonl-store-adapter.ts`）。
 *
 * 投影快照只是缓存：逻辑层只有在快照覆盖位置、事实前缀摘要与前缀折叠状态
 * 全部与权威事实匹配时才采用“快照 + 尾部重放”，否则从已提交事实前缀从零重建
 * 并尽力修复缓存；提交路径从不读取快照。账本损坏（越序、重复键、跨线程内容等）
 * 显式抛出 ThreadOwnedStoreError，不静默截断或回退到缓存。工具三态读取面不进入
 * 快照缓存，始终从权威前缀重建。
 *
 * 进程内 journal/派生投影缓存同样只是加速：以 Adapter 暴露的已提交版本令牌
 * （JSONL 为 mtime+size）为键，只复用「完整校验通过」的同一版本事实折叠结果；
 * 版本变化（append、外部改写）、校验失败或 Adapter 无版本语义时都不复用。损坏
 * 账本在任何读取路径显式失败，不会被缓存掩盖。
 */

import { createHash } from 'crypto';

import {
  ThreadOwnedValidationError,
  commitThreadEvent,
  projectToolOutcomes,
  scanCommittedPrefix,
} from './contract.js';
import type { ThreadEventFoldState } from './contract.js';
import { projectBindings } from './bindings.js';
import { projectThreadBranch } from './branch.js';
import {
  projectContextBlocks,
  projectSessionSurface,
  rebuildSessionSurface,
  rebuildSessionSurfaceFor,
} from './message-blocks.js';
import {
  projectComposition,
  projectDecisions,
  projectFeatureStates,
  projectHookEffects,
} from './feature-composition.js';
import { planSuccessionSettlementAfterReopen } from './succession.js';
import type {
  SuccessionReopenSettlement,
  SuccessionReopenSettlementOptions,
} from './succession.js';
import type {
  BindingsProjection,
  CompositionProjection,
  ContextBlockProjection,
  DecisionProjection,
  EventEnvelope,
  FeatureStateProjection,
  FrameworkControlProjection,
  HookEffectProjection,
  RuntimeStatus,
  SessionContextSurface,
  SessionId,
  SuccessionPhase,
  ThreadBranchProjection,
  ThreadEventCommitRequest,
  ThreadEventCommitResult,
  ThreadEventRejectionReason,
  ThreadFactSlice,
  ThreadId,
  ToolOutcomeProjection,
} from './types.js';

export type ThreadEventCommitPhase = 'before-publish' | 'after-publish' | 'after-projection';

export interface ThreadEventCommitBarrierContext {
  readonly threadId: ThreadId;
  readonly fact: EventEnvelope;
}

export type ThreadOwnedStoreErrorCode =
  | 'invalid_root_dir'
  | 'corrupted_ledger'
  | 'invalid_storage_marker'
  | 'unsupported_storage_generation'
  | 'unversioned_storage_root'
  | 'storage_root_io_error';

/** 存储层显式失败：损坏账本等非正常事件拒绝路径。 */
export class ThreadOwnedStoreError extends Error {
  readonly code: ThreadOwnedStoreErrorCode;
  readonly threadId: ThreadId | null;
  readonly reason: ThreadEventRejectionReason | null;

  constructor(
    code: ThreadOwnedStoreErrorCode,
    message: string,
    options: { readonly threadId?: ThreadId; readonly reason?: ThreadEventRejectionReason } = {},
  ) {
    super(message);
    this.name = 'ThreadOwnedStoreError';
    this.code = code;
    this.threadId = options.threadId ?? null;
    this.reason = options.reason ?? null;
  }
}

/** 读取指定 Session 或指定历史前缀处 head Session 的 surface 选项。 */
export interface ThreadSessionSurfaceOptions {
  readonly sessionId?: SessionId;
  readonly prefix?: number;
}

export type ThreadProjectionRecoverySource = 'snapshot-tail' | 'rebuild';
export type ThreadProjectionSnapshotStatus = 'hit' | 'missing' | 'invalid';

export interface ThreadProjectionRecovery {
  readonly threadId: ThreadId;
  readonly projection: FrameworkControlProjection;
  /** 本次读取实际使用的投影来源。 */
  readonly source: ThreadProjectionRecoverySource;
  /** 快照读取结果；source 为 rebuild 时用于区分“缺失”与“失效回退”。 */
  readonly snapshotStatus: ThreadProjectionSnapshotStatus;
  /** 快照覆盖的最后位置；未命中时为 null。 */
  readonly snapshotThrough: number | null;
}

/** 投影缓存载荷中的接续候选字段（逻辑折叠状态的可序列化视图）。 */
export interface ThreadProjectionSnapshotSuccession {
  readonly successionId: string;
  readonly candidateSessionId: SessionId;
  readonly phase: SuccessionPhase;
}

/** 投影缓存载荷：控制投影所需折叠状态的可序列化视图。 */
export interface ThreadProjectionSnapshotState {
  readonly headSessionId: SessionId;
  readonly generation: number;
  readonly runtimeStatus: RuntimeStatus;
  readonly archived: boolean;
  readonly deleted: boolean;
  readonly succession: ThreadProjectionSnapshotSuccession | null;
  readonly usedSuccessionIds: readonly string[];
  readonly historicalSessionIds: readonly string[];
  readonly pendingInputIds: readonly string[];
  readonly acceptedInputIds: readonly string[];
  readonly eventIds: readonly string[];
  readonly idempotencyKeys: readonly string[];
}

/** 投影缓存载荷：由逻辑层构建，Adapter 只负责物理编码与读取。 */
export interface ThreadProjectionSnapshot {
  readonly threadId: ThreadId;
  readonly through: number;
  readonly prefixDigest: string;
  readonly state: ThreadProjectionSnapshotState;
}

/** Adapter 对自身缓存格式/摘要完整性的判定；与事实的一致性仍由逻辑层复核。 */
export type ThreadProjectionSnapshotLoad =
  | { readonly status: 'missing' }
  | { readonly status: 'invalid'; readonly reason?: string }
  | { readonly status: 'valid'; readonly snapshot: ThreadProjectionSnapshot };

/**
 * 物理 Thread Store Adapter 契约（小而深，只暴露逻辑存储需要的语义操作）。
 *
 * 职责边界：
 * - Adapter 负责存储根格式代际检查与初始化、Thread 底层存储的惰性初始化、
 *   事实读取与原子追加、投影缓存载荷的持久化与自身完整性校验、物理损坏到
 *   `ThreadOwnedStoreError('corrupted_ledger')` 的映射；
 * - 逻辑层负责提交契约、事实前缀语义校验、投影构建与缓存权威判定。
 *
 * 不要求 Adapter 暴露目录路径、事件文件名、快照文件名、临时文件或硬链接。
 * Thread 存储由首次 `appendCommittedFact` 惰性初始化；`ensureStorageReady`
 * 覆盖存储根格式检查与空根初始化。
 */
export interface ThreadStoreAdapter {
  /** 校验存储根格式；空根幂等初始化。拒绝路径不改写任何已存事实或缓存。 */
  ensureStorageReady(): Promise<void>;
  /**
   * 读取 Thread 的全部已提交事实（position 升序）。缺 Thread 返回空数组；
   * 物理编码损坏或位置不连续抛 `ThreadOwnedStoreError('corrupted_ledger')`。
   * 返回的每个事实必须是独立值（调用方修改不能影响后续读取）。
   */
  readCommittedFacts(threadId: ThreadId): Promise<readonly EventEnvelope[]>;
  /**
   * 已提交事实日志的不透明版本令牌，供逻辑存储的只读缓存判定新鲜度（对应
   * 旧 WorkThreadStore 的 mtime+size 版本缓存）。只承诺「事实日志变化 ⇒
   * 令牌变化」；不暴露路径、文件名或任何布局细节。无文件语义（如内存适配器）
   * 返回 null——逻辑层据此不跨调用缓存该 Thread 的 journal 与派生投影。
   */
  committedFactsVersion?(threadId: ThreadId): Promise<string | null>;
  /**
   * 投影快照的不透明版本令牌，供逻辑层缓存已验证的恢复结果。只承诺「快照变化 ⇒
   * 令牌变化」；缺失用固定令牌表达。无文件语义的适配器返回 null（不缓存恢复结果）。
   */
  projectionSnapshotVersion?(threadId: ThreadId): Promise<string | null>;
  /**
   * 原子追加一条事实到其 position 对应位置。返回 true 表示本次发布成为该位置
   * 的唯一事实；返回 false 表示该位置已被其他写者占据（竞争失败，由逻辑层重新
   * 读取并重新判定）。
   */
  appendCommittedFact(threadId: ThreadId, fact: EventEnvelope): Promise<boolean>;
  /** 读取投影缓存；只判定缓存自身的编码/摘要/Thread 绑定，不验证与事实一致。 */
  readProjectionSnapshot(threadId: ThreadId): Promise<ThreadProjectionSnapshotLoad>;
  /** 写入投影缓存载荷；失败可抛错，由逻辑层按“缓存尽力而为”处理。 */
  writeProjectionSnapshot(threadId: ThreadId, snapshot: ThreadProjectionSnapshot): Promise<void>;
}

export interface ThreadEventStoreOptions {
  readonly adapter: ThreadStoreAdapter;
  /**
   * 可选确定性提交阶段屏障：仅供宿主观测或故障注入（如父进程在指定阶段终止
   * 子进程）。默认无操作；回调抛错会向上传播，已发布事实不回滚。
   */
  readonly commitBarrier?: (
    phase: ThreadEventCommitPhase,
    context: ThreadEventCommitBarrierContext,
  ) => void | Promise<void>;
}

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const RUNTIME_STATUSES: readonly RuntimeStatus[] = ['running', 'stopped'];
const SUCCESSION_PHASES: readonly SuccessionPhase[] = ['preparing', 'prepared', 'ready'];

interface LoadedJournal {
  readonly facts: readonly EventEnvelope[];
  readonly state: ThreadEventFoldState | null;
  readonly projection: FrameworkControlProjection | null;
}

/**
 * 按已提交版本令牌复用的已验证 journal 缓存。
 *
 * 只登记完整校验通过（scanCommittedPrefix + Thread 归属）的结果；版本令牌变化、
 * append、校验失败都会移除条目，下一次读取重新从 Adapter 读取并显式失败。派生
 * 投影按 key 惰性登记，同样只对已校验的同一事实版本有效。
 */
interface JournalCacheEntry {
  readonly version: string;
  readonly journal: LoadedJournal;
  prefixDigest: string | null;
  readonly derived: Map<string, unknown>;
  recovery: { readonly snapshotVersion: string; readonly recovery: ThreadProjectionRecovery } | null;
}

/** 派生投影缓存值的读取副本：值快照读取面必须按读取克隆。 */
function cloneCachedProjection<T>(value: T): T {
  return structuredClone(value) as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isDigestString(value: unknown): value is string {
  return typeof value === 'string' && DIGEST_PATTERN.test(value);
}

function assertThreadId(threadId: ThreadId): void {
  if (!isNonEmptyString(threadId)) {
    throw new ThreadOwnedValidationError('missing_thread', 'threadId must be a non-empty string');
  }
}

/**
 * 在首个 await 之前按契约捕获一次请求值快照（含 payload），不冻结调用方。
 *
 * 调用方随后修改请求对象、替换/修改 payload 或改变 threadId，都不能影响
 * 本次调用的布局选择、契约判定和并发竞争后的重新判定。
 */
function deepCaptureValue(value: unknown, seen: Map<object, unknown>): unknown {
  if (Array.isArray(value)) {
    const existing = seen.get(value);
    if (existing !== undefined) return existing;
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const item of value) copy.push(deepCaptureValue(item, seen));
    return copy;
  }
  if (isRecord(value)) {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return value;
    const existing = seen.get(value);
    if (existing !== undefined) return existing;
    const copy: Record<string, unknown> = {};
    seen.set(value, copy);
    for (const key of Object.keys(value)) {
      copy[key] = deepCaptureValue(value[key], seen);
    }
    return copy;
  }
  return value;
}

function captureCommitRequest(request: unknown): unknown {
  if (!isRecord(request)) return request;
  const payload = request.payload;
  let payloadSnapshot: unknown = payload;
  if (Array.isArray(payload)) {
    payloadSnapshot = payload.slice();
  } else if (isRecord(payload)) {
    try {
      const deep = deepCaptureValue(payload, new Map<object, unknown>());
      payloadSnapshot = isRecord(deep) ? deep : { ...payload };
    } catch {
      try {
        payloadSnapshot = { ...payload };
      } catch {
        // 抛错 getter 等异常载荷保留原值，由契约层按既有诊断拒绝。
        payloadSnapshot = payload;
      }
    }
  }
  return {
    threadId: request.threadId,
    expectedPosition: request.expectedPosition,
    expectedGeneration: request.expectedGeneration,
    idempotencyKey: request.idempotencyKey,
    eventId: request.eventId,
    cause: request.cause,
    kind: request.kind,
    payload: payloadSnapshot,
  };
}

/**
 * 事实前缀摘要：逐条对规范 JSON 字节做长度前缀哈希。
 *
 * 与文件 Adapter 写入事件文件的 `JSON.stringify(fact)` 字节一致，因此既有
 * 投影缓存格式可以原样保留；缓存只用于加速，摘要失配即回退重建。
 */
function prefixDigestOfFacts(facts: readonly EventEnvelope[]): string {
  const hash = createHash('sha256');
  for (const fact of facts) {
    const buffer = Buffer.from(JSON.stringify(fact), 'utf8');
    hash.update(String(buffer.length));
    hash.update(':');
    hash.update(buffer);
    hash.update('\n');
  }
  return `sha256:${hash.digest('hex')}`;
}

function snapshotStateOf(state: ThreadEventFoldState): ThreadProjectionSnapshotState {
  return {
    headSessionId: state.headSessionId,
    generation: state.generation,
    runtimeStatus: state.runtimeStatus,
    archived: state.archived,
    deleted: state.deleted,
    succession: state.succession === null
      ? null
      : {
          successionId: state.succession.successionId,
          candidateSessionId: state.succession.candidateSessionId,
          phase: state.succession.phase,
        },
    usedSuccessionIds: [...state.usedSuccessionIds],
    historicalSessionIds: [...state.historicalSessionIds],
    pendingInputIds: [...state.pendingInputIds],
    acceptedInputIds: [...state.acceptedInputIds],
    eventIds: [...state.eventIds],
    idempotencyKeys: [...state.idempotencyKeys],
  };
}

function buildProjectionSnapshot(
  threadId: ThreadId,
  facts: readonly EventEnvelope[],
  state: ThreadEventFoldState,
): ThreadProjectionSnapshot {
  return {
    threadId,
    through: facts.length,
    prefixDigest: prefixDigestOfFacts(facts),
    state: snapshotStateOf(state),
  };
}

function readStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const result: string[] = [];
  for (const item of value) {
    if (!isNonEmptyString(item)) return null;
    result.push(item);
  }
  return result;
}

function isUnique(items: readonly string[]): boolean {
  return new Set(items).size === items.length;
}

function sameStringSet(actual: ReadonlySet<string>, expected: readonly string[]): boolean {
  if (actual.size !== expected.length) return false;
  for (const item of expected) {
    if (!actual.has(item)) return false;
  }
  return true;
}

/**
 * 独立校验快照状态与已提交事实前缀的折叠状态一致。
 *
 * 只校验摘要自洽不足以证明快照来自该事实前缀：错误但自洽的快照会变成第二
 * 真相。这里用权威事实前缀重新折叠出的状态逐字段对照（含 pending 顺序与
 * 集合内容），不匹配就按快照失效回退重建。
 */
function snapshotStateMatches(
  state: ThreadEventFoldState,
  snapshotState: ThreadProjectionSnapshotState,
): boolean {
  if (state.headSessionId !== snapshotState.headSessionId) return false;
  if (state.generation !== snapshotState.generation) return false;
  if (state.runtimeStatus !== snapshotState.runtimeStatus) return false;
  if (state.archived !== snapshotState.archived) return false;
  if (state.deleted !== snapshotState.deleted) return false;
  if (state.succession === null) {
    if (snapshotState.succession !== null) return false;
  } else {
    if (snapshotState.succession === null) return false;
    if (state.succession.successionId !== snapshotState.succession.successionId) return false;
    if (state.succession.candidateSessionId !== snapshotState.succession.candidateSessionId) {
      return false;
    }
    if (state.succession.phase !== snapshotState.succession.phase) return false;
  }
  if (!sameStringSet(state.usedSuccessionIds, snapshotState.usedSuccessionIds)) return false;
  const historical = [...state.historicalSessionIds];
  if (historical.length !== snapshotState.historicalSessionIds.length) return false;
  for (let index = 0; index < historical.length; index++) {
    if (historical[index] !== snapshotState.historicalSessionIds[index]) return false;
  }
  const pending = [...state.pendingInputIds];
  if (pending.length !== snapshotState.pendingInputIds.length) return false;
  for (let index = 0; index < pending.length; index++) {
    if (pending[index] !== snapshotState.pendingInputIds[index]) return false;
  }
  return (
    sameStringSet(state.acceptedInputIds, snapshotState.acceptedInputIds)
    && sameStringSet(state.eventIds, snapshotState.eventIds)
    && sameStringSet(state.idempotencyKeys, snapshotState.idempotencyKeys)
  );
}

/**
 * Adapter 返回的缓存载荷格式复核：确认字段形状、Thread 绑定与集合结构合法，
 * 避免损坏缓存伪装成有效载荷参与权威判定。
 */
function normalizeSnapshotPayload(
  raw: unknown,
  threadId: ThreadId,
): ThreadProjectionSnapshot | null {
  if (!isRecord(raw)) return null;
  if (raw.threadId !== threadId) return null;
  if (!isPositiveSafeInteger(raw.through)) return null;
  if (!isDigestString(raw.prefixDigest)) return null;
  if (!isRecord(raw.state)) return null;
  const stateRaw = raw.state;
  if (!isNonEmptyString(stateRaw.headSessionId)) return null;
  if (!isPositiveSafeInteger(stateRaw.generation)) return null;
  if (
    typeof stateRaw.runtimeStatus !== 'string'
    || !RUNTIME_STATUSES.includes(stateRaw.runtimeStatus as RuntimeStatus)
  ) {
    return null;
  }
  if (typeof stateRaw.archived !== 'boolean') return null;
  if (typeof stateRaw.deleted !== 'boolean') return null;
  if (stateRaw.deleted && !stateRaw.archived) return null;

  let succession: ThreadProjectionSnapshotSuccession | null = null;
  if (stateRaw.succession !== null) {
    if (!isRecord(stateRaw.succession)) return null;
    const candidate = stateRaw.succession;
    if (!isNonEmptyString(candidate.successionId)) return null;
    if (!isNonEmptyString(candidate.candidateSessionId)) return null;
    if (
      typeof candidate.phase !== 'string'
      || !SUCCESSION_PHASES.includes(candidate.phase as SuccessionPhase)
    ) {
      return null;
    }
    succession = {
      successionId: candidate.successionId,
      candidateSessionId: candidate.candidateSessionId,
      phase: candidate.phase as SuccessionPhase,
    };
  }

  const usedSuccessionIds = readStringArray(stateRaw.usedSuccessionIds);
  const historicalSessionIds = readStringArray(stateRaw.historicalSessionIds);
  const pendingInputIds = readStringArray(stateRaw.pendingInputIds);
  const acceptedInputIds = readStringArray(stateRaw.acceptedInputIds);
  const eventIds = readStringArray(stateRaw.eventIds);
  const idempotencyKeys = readStringArray(stateRaw.idempotencyKeys);
  if (
    usedSuccessionIds === null
    || historicalSessionIds === null
    || pendingInputIds === null
    || acceptedInputIds === null
    || eventIds === null
    || idempotencyKeys === null
  ) {
    return null;
  }
  if (
    !isUnique(usedSuccessionIds)
    || !isUnique(historicalSessionIds)
    || !isUnique(pendingInputIds)
    || !isUnique(acceptedInputIds)
    || !isUnique(eventIds)
    || !isUnique(idempotencyKeys)
  ) {
    return null;
  }
  if (succession !== null && !usedSuccessionIds.includes(succession.successionId)) return null;
  if (historicalSessionIds.includes(stateRaw.headSessionId)) return null;
  if (succession !== null) {
    if (succession.candidateSessionId === stateRaw.headSessionId) return null;
    if (historicalSessionIds.includes(succession.candidateSessionId)) return null;
  }
  const acceptedSet = new Set(acceptedInputIds);
  if (!pendingInputIds.every((inputId) => acceptedSet.has(inputId))) return null;
  const through = raw.through;
  if (eventIds.length !== through || idempotencyKeys.length !== through) return null;
  if (acceptedInputIds.length > through - 1) return null;
  if (historicalSessionIds.length > through - 1) return null;
  if (usedSuccessionIds.length > through - 1) return null;

  return {
    threadId,
    through,
    prefixDigest: raw.prefixDigest,
    state: {
      headSessionId: stateRaw.headSessionId,
      generation: stateRaw.generation,
      runtimeStatus: stateRaw.runtimeStatus as RuntimeStatus,
      archived: stateRaw.archived,
      deleted: stateRaw.deleted,
      succession,
      usedSuccessionIds,
      historicalSessionIds,
      pendingInputIds,
      acceptedInputIds,
      eventIds,
      idempotencyKeys,
    },
  };
}

export class ThreadEventStore {
  private readonly adapter: ThreadStoreAdapter;
  private readonly commitBarrier: ThreadEventStoreOptions['commitBarrier'];
  private readonly journalCache = new Map<ThreadId, JournalCacheEntry>();

  constructor(options: ThreadEventStoreOptions) {
    const adapter = options?.adapter;
    if (
      typeof adapter !== 'object'
      || adapter === null
      || typeof adapter.ensureStorageReady !== 'function'
      || typeof adapter.readCommittedFacts !== 'function'
      || typeof adapter.appendCommittedFact !== 'function'
      || typeof adapter.readProjectionSnapshot !== 'function'
      || typeof adapter.writeProjectionSnapshot !== 'function'
    ) {
      throw new TypeError('ThreadEventStore requires a ThreadStoreAdapter');
    }
    this.adapter = adapter;
    this.commitBarrier = options.commitBarrier;
  }

  /**
   * 提交一条事件；判定完全基于已提交事实前缀，绝不读取投影快照。
   *
   * 同一位置竞争由 Adapter 的原子追加裁决：成功者为唯一胜者，失败者重新读取
   * 已提交前缀并重新判定（可能成为 duplicate、冲突或拒绝）。
   */
  async commit(request: ThreadEventCommitRequest): Promise<ThreadEventCommitResult> {
    // 必须在任何 await 之前同步取值快照；调用方持有的原请求对象不冻结。
    const requestSnapshot = captureCommitRequest(request);
    if (!isRecord(requestSnapshot) || !isNonEmptyString(requestSnapshot.threadId)) {
      return commitThreadEvent([], requestSnapshot as ThreadEventCommitRequest);
    }
    const threadId = requestSnapshot.threadId;
    const snapshotRequest = requestSnapshot as ThreadEventCommitRequest;
    await this.adapter.ensureStorageReady();
    let beforePublishCalled = false;

    for (;;) {
      const { journal } = await this.loadJournalCached(threadId);
      const result = commitThreadEvent(journal.facts, snapshotRequest);
      if (result.status !== 'committed') {
        return result;
      }

      if (!beforePublishCalled) {
        beforePublishCalled = true;
        await this.callCommitBarrier('before-publish', { threadId, fact: result.fact });
      }

      let published: boolean;
      try {
        published = await this.adapter.appendCommittedFact(threadId, result.fact);
      } catch (error) {
        // 追加可能已触碰日志（含失败回滚），无论结果如何旧版本缓存都不再可信。
        this.journalCache.delete(threadId);
        throw error;
      }
      if (!published) {
        // 竞争失败：其他写者可能已追加事实，必须丢弃缓存并重新读取判定。
        this.journalCache.delete(threadId);
        continue;
      }
      // 事实已发布：旧版本缓存立即失效，后续读取按新版本令牌重新校验。
      this.journalCache.delete(threadId);

      await this.callCommitBarrier('after-publish', { threadId, fact: result.fact });

      // 投影快照是缓存：更新失败不能让已提交事实看起来未提交。
      try {
        const nextFacts = [...journal.facts, result.fact];
        const next = scanCommittedPrefix(nextFacts);
        if (next.ok) {
          await this.writeSnapshotBestEffort(threadId, nextFacts, next.state);
        }
      } catch {
        // 忽略缓存错误；后续读取会从权威事实前缀重建。
      }

      await this.callCommitBarrier('after-projection', { threadId, fact: result.fact });
      return result;
    }
  }

  /** 读取并完整校验已提交事实前缀；缺 Thread 时返回空数组，损坏账本显式失败。 */
  async readCommittedPrefix(threadId: ThreadId): Promise<readonly EventEnvelope[]> {
    assertThreadId(threadId);
    await this.adapter.ensureStorageReady();
    const { journal } = await this.loadJournalCached(threadId);
    return Object.freeze([...journal.facts]);
  }

  /**
   * 已提交事实日志的版本令牌（透传 Adapter）。Adapter 不提供时返回 null，
   * 调用方据此不得跨请求缓存该 Thread 的派生投影。不读取、不校验事实本身。
   */
  async committedFactsVersion(threadId: ThreadId): Promise<string | null> {
    assertThreadId(threadId);
    if (typeof this.adapter.committedFactsVersion !== 'function') return null;
    return await this.adapter.committedFactsVersion(threadId);
  }

  /**
   * 按最后确认位置读取其后的已提交事实切片（游标断线对账）。
   * `cursor` 必须位于 0..已提交位置；返回事实的顺序与账本 position 一致。
   */
  async readFactsAfter(threadId: ThreadId, cursor: number): Promise<ThreadFactSlice> {
    assertThreadId(threadId);
    if (typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < 0) {
      throw new ThreadOwnedValidationError(
        'invalid_event',
        'cursor must be a non-negative safe integer',
      );
    }
    const prefix = await this.readCommittedPrefix(threadId);
    if (cursor > prefix.length) {
      throw new ThreadOwnedValidationError(
        'invalid_event',
        `cursor ${cursor} exceeds committed position ${prefix.length}`,
      );
    }
    return Object.freeze({
      threadId,
      cursor,
      through: prefix.length,
      facts: Object.freeze(prefix.slice(cursor).map((fact) => fact)),
    });
  }

  /** 读取控制投影：优先“有效快照 + 尾部重放”，失效则从零重建并修复缓存。 */
  async readProjection(threadId: ThreadId): Promise<FrameworkControlProjection> {
    const recovery = await this.recoverProjection(threadId);
    return recovery.projection;
  }

  /**
   * 读取工具三态读取面：从已提交事实前缀重建；同一已提交版本复用已验证派生投影，
   * 不读取快照缓存，因此不存在“陈旧工具缓存”被当成真相的问题。
   */
  async readToolOutcomes(threadId: ThreadId): Promise<ToolOutcomeProjection> {
    return await this.readDerivedProjection(threadId, 'tool-outcomes', projectToolOutcomes);
  }

  /** Feature 状态版本与当前视图：从已提交事实前缀重建，同版本复用已验证投影。 */
  async readFeatureStates(threadId: ThreadId): Promise<FeatureStateProjection> {
    return await this.readDerivedProjection(
      threadId,
      'feature-states',
      projectFeatureStates,
      cloneCachedProjection,
    );
  }

  /** 装配历史与候选：从已提交事实前缀重建，同版本复用已验证投影。 */
  async readComposition(threadId: ThreadId): Promise<CompositionProjection> {
    return await this.readDerivedProjection(threadId, 'composition', projectComposition);
  }

  /** 模型决策投影：解析决策当时的 CompositionRevision 与 Feature 状态回指。 */
  async readDecisions(threadId: ThreadId): Promise<DecisionProjection> {
    return await this.readDerivedProjection(threadId, 'decisions', projectDecisions);
  }

  /** 行为 Hook 结果投影：按目标决策/工具调用关联；detail 按读取克隆。 */
  async readHookEffects(threadId: ThreadId): Promise<HookEffectProjection> {
    return await this.readDerivedProjection(
      threadId,
      'hook-effects',
      projectHookEffects,
      cloneCachedProjection,
    );
  }

  /** Binding 读取面：从已提交事实前缀重建，同版本复用已验证投影。 */
  async readBindings(threadId: ThreadId): Promise<BindingsProjection> {
    return await this.readDerivedProjection(threadId, 'bindings', projectBindings);
  }

  /** 分支谱系读取面：从已提交事实前缀重建，同版本复用已验证投影。 */
  async readBranchLineage(threadId: ThreadId): Promise<ThreadBranchProjection> {
    return await this.readDerivedProjection(threadId, 'branch-lineage', projectThreadBranch);
  }

  /** 消息块读取面：全部已提交块与当前可见 surface，同版本复用已验证投影。 */
  async readContextBlocks(threadId: ThreadId): Promise<ContextBlockProjection> {
    return await this.readDerivedProjection(threadId, 'context-blocks', projectContextBlocks);
  }

  /**
   * Session context surface：从已提交前缀重建；默认 head 序列同版本复用已验证投影。
   * 可指定 `sessionId` 读取指定代历史，或指定 `prefix` 读取当时 head 序列。
   */
  async readSessionSurface(
    threadId: ThreadId,
    options: ThreadSessionSurfaceOptions = {},
  ): Promise<SessionContextSurface> {
    if (options.prefix === undefined && options.sessionId === undefined) {
      return await this.readDerivedProjection(
        threadId,
        'session-surface',
        projectSessionSurface,
      );
    }
    assertThreadId(threadId);
    await this.adapter.ensureStorageReady();
    const { journal } = await this.loadJournalCached(threadId);
    const prefix = journal.facts;
    if (options.prefix !== undefined) {
      if (
        typeof options.prefix !== 'number'
        || !Number.isSafeInteger(options.prefix)
        || options.prefix < 0
        || options.prefix > prefix.length
      ) {
        throw new ThreadOwnedValidationError(
          'invalid_event',
          `context prefix must be an integer in 0..${prefix.length}`,
        );
      }
      return options.sessionId === undefined
        ? rebuildSessionSurface(prefix, options.prefix)
        : rebuildSessionSurfaceFor(prefix, options.sessionId, options.prefix);
    }
    if (options.sessionId !== undefined) {
      return rebuildSessionSurfaceFor(prefix, options.sessionId, prefix.length);
    }
    return projectSessionSurface(prefix);
  }

  /**
   * 重开进程后收口遗留候选：读取已提交前缀，若存在进行中的 succession，
   * 追加匹配该候选身份的 `succession.failed`，恢复旧 head 执行权并保留 Inbox。
   * 若期间已有新的接续尝试，固定原 attempt ID 后只会拒绝，不影响后次尝试。
   */
  async settleSuccessionAfterReopen(
    threadId: ThreadId,
    options: SuccessionReopenSettlementOptions,
  ): Promise<SuccessionReopenSettlement> {
    assertThreadId(threadId);
    let pinnedSuccessionId = options.successionId;
    let lastRejection: SuccessionReopenSettlement = {
      status: 'rejected',
      reason: 'out_of_order',
      message: `thread "${threadId}" kept changing during reopen settlement`,
    };
    for (let attempt = 0; attempt < 8; attempt++) {
      const prefix = await this.readCommittedPrefix(threadId);
      const plan = planSuccessionSettlementAfterReopen(prefix, {
        ...options,
        successionId: pinnedSuccessionId,
      });
      if (plan.status === 'no_pending_succession' || plan.status === 'rejected') {
        return plan;
      }
      if (pinnedSuccessionId === undefined) {
        pinnedSuccessionId = (
          plan.request.payload as { readonly successionId: string }
        ).successionId;
      }
      const result = await this.commit(plan.request);
      if (result.status === 'rejected' && result.reason === 'out_of_order') {
        lastRejection = result;
        continue;
      }
      return result;
    }
    return lastRejection;
  }

  async recoverProjection(threadId: ThreadId): Promise<ThreadProjectionRecovery> {
    assertThreadId(threadId);
    await this.adapter.ensureStorageReady();
    const { journal, entry } = await this.loadJournalCached(threadId);
    if (journal.facts.length === 0) {
      throw new ThreadOwnedValidationError(
        'missing_thread',
        `thread "${threadId}" has no committed thread.created fact`,
      );
    }
    const snapshotVersion = await this.readSnapshotVersion(threadId);
    if (
      entry !== null
      && snapshotVersion !== null
      && entry.recovery !== null
      && entry.recovery.snapshotVersion === snapshotVersion
    ) {
      return { ...entry.recovery.recovery };
    }

    const snapshotLoad = await this.adapter.readProjectionSnapshot(threadId);
    let snapshotStatus: ThreadProjectionSnapshotStatus = snapshotLoad.status === 'valid'
      ? 'invalid'
      : snapshotLoad.status;

    if (snapshotLoad.status === 'valid') {
      const snapshot = normalizeSnapshotPayload(snapshotLoad.snapshot, threadId);
      if (snapshot !== null && snapshot.through <= journal.facts.length) {
        const snapshotMatches = this.snapshotMatchesValidatedJournal(
          threadId,
          journal,
          entry,
          snapshot,
        );
        if (snapshotMatches && journal.projection !== null && journal.state !== null) {
          if (journal.facts.length > snapshot.through) {
            await this.writeSnapshotBestEffort(threadId, journal.facts, journal.state, entry);
          }
          return this.rememberRecovery(threadId, entry, snapshotVersion, {
            threadId,
            projection: journal.projection,
            source: 'snapshot-tail',
            snapshotStatus: 'hit',
            snapshotThrough: snapshot.through,
          });
        }
        snapshotStatus = 'invalid';
      } else {
        snapshotStatus = 'invalid';
      }
    }

    if (journal.state === null || journal.projection === null) {
      throw new ThreadOwnedValidationError(
        'missing_thread',
        `thread "${threadId}" has no committed thread.created fact`,
      );
    }
    await this.writeSnapshotBestEffort(threadId, journal.facts, journal.state, entry);
    return this.rememberRecovery(threadId, entry, snapshotVersion, {
      threadId,
      projection: journal.projection,
      source: 'rebuild',
      snapshotStatus,
      snapshotThrough: null,
    });
  }

  /**
   * 登记已校验的恢复结果（键含事实版本与快照版本）。快照版本取读取前的令牌：
   * 若本次读取刚修复/推进了快照文件，新文件版本会改变令牌，下一次调用按新快照
   * 重新确认 snapshot-tail 命中，而不会把“刚刚 rebuild”的旧结论冒充当前快照状态。
   */
  private rememberRecovery(
    threadId: ThreadId,
    entry: JournalCacheEntry | null,
    snapshotVersion: string | null,
    recovery: ThreadProjectionRecovery,
  ): ThreadProjectionRecovery {
    if (
      entry !== null
      && snapshotVersion !== null
      && this.journalCache.get(threadId) === entry
    ) {
      entry.recovery = { snapshotVersion, recovery };
    }
    return { ...recovery };
  }

  private async readSnapshotVersion(threadId: ThreadId): Promise<string | null> {
    if (typeof this.adapter.projectionSnapshotVersion !== 'function') return null;
    return await this.adapter.projectionSnapshotVersion(threadId);
  }

  /**
   * 校验快照覆盖位置与已验证 journal 一致：前缀摘要与折叠状态都要对上。
   * 覆盖完整前缀时直接对照已验证 journal（同版本复用，不再重扫全量事实）；
   * 滞后快照才回退为重新校验该前缀并做尾部重放对照。
   */
  private snapshotMatchesValidatedJournal(
    threadId: ThreadId,
    journal: LoadedJournal,
    entry: JournalCacheEntry | null,
    snapshot: ThreadProjectionSnapshot,
  ): boolean {
    if (snapshot.through === journal.facts.length) {
      if (journal.state === null) return false;
      if (this.prefixDigestOf(journal.facts, entry) !== snapshot.prefixDigest) return false;
      return snapshotStateMatches(journal.state, snapshot.state);
    }
    const prefixFacts = journal.facts.slice(0, snapshot.through);
    if (prefixDigestOfFacts(prefixFacts) !== snapshot.prefixDigest) return false;
    // 快照摘要自洽还不够：用权威前缀事实独立折叠一份状态做对照。
    const prefixScan = scanCommittedPrefix(prefixFacts);
    if (!prefixScan.ok) {
      throw new ThreadOwnedStoreError(
        'corrupted_ledger',
        `thread "${threadId}" ledger prefix is invalid: ${prefixScan.message}`,
        { threadId, reason: prefixScan.reason },
      );
    }
    if (prefixScan.threadId !== threadId) {
      throw new ThreadOwnedStoreError(
        'corrupted_ledger',
        `thread "${threadId}" ledger prefix belongs to thread "${prefixScan.threadId}"`,
        { threadId, reason: 'thread_mismatch' },
      );
    }
    return snapshotStateMatches(prefixScan.state, snapshot.state);
  }

  private prefixDigestOf(
    facts: readonly EventEnvelope[],
    entry: JournalCacheEntry | null,
  ): string {
    if (entry === null) return prefixDigestOfFacts(facts);
    if (entry.prefixDigest === null) {
      entry.prefixDigest = prefixDigestOfFacts(facts);
    }
    return entry.prefixDigest;
  }

  private async readDerivedProjection<T>(
    threadId: ThreadId,
    key: string,
    compute: (prefix: readonly EventEnvelope[]) => T,
    copy: (value: T) => T = (value) => value,
  ): Promise<T> {
    assertThreadId(threadId);
    await this.adapter.ensureStorageReady();
    const { journal, entry } = await this.loadJournalCached(threadId);
    if (entry === null) return compute(journal.facts);
    if (entry.derived.has(key)) {
      return copy(entry.derived.get(key) as T);
    }
    const value = compute(journal.facts);
    if (this.journalCache.get(threadId) === entry) {
      entry.derived.set(key, value);
    }
    return copy(value);
  }

  private async callCommitBarrier(
    phase: ThreadEventCommitPhase,
    context: ThreadEventCommitBarrierContext,
  ): Promise<void> {
    if (!this.commitBarrier) return;
    await this.commitBarrier(phase, context);
  }

  /**
   * 读取已提交事实日志：Adapter 提供版本令牌时按令牌复用已验证 journal，
   * 令牌变化 / append / 校验失败都会丢弃条目并重新从 Adapter 读取。
   * 无版本语义（返回 null）时不缓存，保持每次读取都由 Adapter 提供独立值。
   */
  private async loadJournalCached(
    threadId: ThreadId,
  ): Promise<{ readonly journal: LoadedJournal; readonly entry: JournalCacheEntry | null }> {
    const version = await this.readFactsVersion(threadId);
    if (version === null) {
      this.journalCache.delete(threadId);
      return { journal: await this.loadJournalValidatedRaw(threadId), entry: null };
    }
    const cached = this.journalCache.get(threadId);
    if (cached !== undefined && cached.version === version) {
      return { journal: cached.journal, entry: cached };
    }
    this.journalCache.delete(threadId);
    let journal: LoadedJournal;
    try {
      journal = await this.loadJournalValidatedRaw(threadId);
    } catch (error) {
      // 损坏账本不登记缓存：下次读取仍重新校验并显式失败。
      this.journalCache.delete(threadId);
      throw error;
    }
    // 读期间可能发生并发追加：只有令牌未变时才把本次内容登记为该版本。
    if ((await this.readFactsVersion(threadId)) !== version) {
      return { journal, entry: null };
    }
    const entry: JournalCacheEntry = {
      version,
      journal,
      prefixDigest: null,
      derived: new Map(),
      recovery: null,
    };
    this.journalCache.set(threadId, entry);
    return { journal, entry };
  }

  private async readFactsVersion(threadId: ThreadId): Promise<string | null> {
    if (typeof this.adapter.committedFactsVersion !== 'function') return null;
    return await this.adapter.committedFactsVersion(threadId);
  }

  private async loadJournalValidatedRaw(threadId: ThreadId): Promise<LoadedJournal> {
    const rawFacts = await this.adapter.readCommittedFacts(threadId);
    return this.loadJournalFromRaw(threadId, rawFacts);
  }

  private loadJournalFromRaw(
    threadId: ThreadId,
    rawFacts: readonly EventEnvelope[],
  ): LoadedJournal {
    if (rawFacts.length === 0) {
      return { facts: Object.freeze([]), state: null, projection: null };
    }
    const scan = scanCommittedPrefix(rawFacts);
    if (!scan.ok) {
      throw new ThreadOwnedStoreError(
        'corrupted_ledger',
        `thread "${threadId}" ledger is invalid: ${scan.message}`,
        { threadId, reason: scan.reason },
      );
    }
    if (scan.threadId !== threadId) {
      throw new ThreadOwnedStoreError(
        'corrupted_ledger',
        `thread "${threadId}" ledger belongs to thread "${scan.threadId}"`,
        { threadId, reason: 'thread_mismatch' },
      );
    }
    return {
      facts: Object.freeze(scan.facts),
      state: scan.state,
      projection: scan.projection,
    };
  }

  private async writeSnapshotBestEffort(
    threadId: ThreadId,
    facts: readonly EventEnvelope[],
    state: ThreadEventFoldState,
    entry: JournalCacheEntry | null = null,
  ): Promise<void> {
    try {
      const snapshot = buildProjectionSnapshot(threadId, facts, state);
      // 已经为快照算过一次全量前缀摘要，顺手登记给同版本 journal 复用。
      if (entry !== null && this.journalCache.get(threadId) === entry) {
        entry.prefixDigest = snapshot.prefixDigest;
      }
      await this.adapter.writeProjectionSnapshot(threadId, snapshot);
    } catch {
      // 缓存写入失败不影响权威事实与读取正确性；下次读取会重建。
    }
  }
}
