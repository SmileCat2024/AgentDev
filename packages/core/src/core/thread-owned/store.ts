/**
 * Thread-Owned Persistence 0.3.0 可重启事实存储（WO-02 / WO-03 / WO-04）。
 *
 * 存储形态：per-thread 目录下按 position 命名的不可变事实文件
 * （`events/<position>.json`）。一次提交先把规范化事实写入临时文件并 fflush，
 * 再用原子硬链接发布到目标位置：链接成功即已提交，链接 EEXIST 表示同一位置
 * 已有胜者。该原语在 POSIX 与 Windows 上均由文件系统保证原子性，不需要跨进程
 * 锁，也不会留下半行或半提交事实。
 *
 * 投影快照 `projection.json` 只是缓存：它带格式版本（当前 4）、Thread 绑定、
 * 覆盖位置摘要与内容摘要。读取时只有在摘要和事实前缀都匹配时才用“快照 +
 * 尾部重放”，否则从已提交事实前缀从零重建并修复缓存。提交路径从不读取快照，
 * 幂等、顺序、世代 fence 与归档判定全部来自已提交事实前缀。账本损坏（非法
 * JSON、缺号、越序、重复键、跨线程内容等）显式抛出 ThreadOwnedStoreError，
 * 不静默截断或回退到缓存。工具三态读取面不进入快照缓存，始终从权威前缀重建。
 *
 * 存储根格式代际（WO-09）：存储根下的 `storage-root.json` 只表达目录/文件
 * 布局格式，当前代际为 1。空根首次打开时幂等创建标记；未知代际、非法标记、
 * 无标记但已有数据的根显式拒绝，且拒绝路径不改写事件或快照。
 */

import { createHash, randomUUID } from 'crypto';
import { copyFile, link, mkdir, open, readFile, readdir, rename, unlink, writeFile } from 'fs/promises';
import { join } from 'path';

import {
  ThreadOwnedValidationError,
  applyCommittedFactToState,
  commitThreadEvent,
  projectThreadEventFoldState,
  projectToolOutcomes,
  scanCommittedPrefix,
} from './contract.js';
import type { ThreadEventFoldState } from './contract.js';
import { projectBindings } from './bindings.js';
import { projectThreadBranch } from './branch.js';
import { projectContextBlocks, projectSessionSurface } from './message-blocks.js';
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
  ThreadEventKind,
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

export interface ThreadEventStoreOptions {
  readonly rootDir: string;
  /**
   * 可选确定性提交阶段屏障：仅供宿主观测或故障注入（如父进程在指定阶段终止
   * 子进程）。默认无操作；回调抛错会向上传播，已发布事实不回滚。
   */
  readonly commitBarrier?: (
    phase: ThreadEventCommitPhase,
    context: ThreadEventCommitBarrierContext,
  ) => void | Promise<void>;
}

export interface ThreadEventStoreLayout {
  readonly threadDir: string;
  readonly eventsDir: string;
  readonly tmpDir: string;
  readonly snapshotFile: string;
}

export type ThreadOwnedStoreErrorCode =
  | 'invalid_root_dir'
  | 'corrupted_ledger'
  | 'invalid_storage_marker'
  | 'unsupported_storage_generation'
  | 'unversioned_storage_root'
  | 'storage_root_io_error';

/** 存储根格式标记文件名（位于存储根，不进入任何 Thread 目录）。 */
export const THREAD_STORE_ROOT_MARKER_FILE = 'storage-root.json';
/** 当前 Thread-Owned 存储根格式代际。 */
export const THREAD_STORE_ROOT_FORMAT_GENERATION = 1;
const ROOT_MARKER_KEYS = ['formatGeneration'] as const;
const ROOT_MARKER_KEY_PATTERN = /"formatGeneration"\s*:/g;
const ROOT_MARKER_TMP_PATTERN = /^\.storage-root\.json\.[0-9]+-[0-9a-f-]+\.tmp$/;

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

const SNAPSHOT_FORMAT_VERSION = 4;
const EVENT_FILE_PATTERN = /^([1-9][0-9]*)\.json$/;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const FACT_KEYS = [
  'threadId',
  'position',
  'eventId',
  'idempotencyKey',
  'cause',
  'kind',
  'payload',
] as const;
const PAYLOAD_KEYS: Record<ThreadEventKind, readonly string[]> = {
  'thread.created': ['initialSessionId', 'generation'],
  'input.accepted': ['inputId'],
  'input.consumed': ['inputId', 'sessionId'],
  'succession.requested': ['successionId', 'candidateSessionId'],
  'session.successor.prepared': ['successionId', 'candidateSessionId'],
  'session.successor.ready': ['successionId', 'candidateSessionId'],
  'thread.head.advanced': ['successionId', 'fromSessionId', 'toSessionId'],
  'succession.failed': ['successionId', 'candidateSessionId', 'reason'],
  'runtime.stopped': ['generation', 'reason'],
  'runtime.recovered': ['fromGeneration', 'generation'],
  'tool.call.started': ['callId', 'generation', 'sessionId', 'toolName'],
  'tool.result.stored': ['callId', 'generation', 'sessionId', 'resultDigest'],
  'tool.result.delivered': ['callId', 'generation', 'sessionId'],
  'tool.outcome.reconciled': ['callId', 'generation', 'sessionId', 'outcome', 'resultDigest'],
  'binding.created': ['bindingId', 'capability', 'externalId', 'recipient', 'sessionId', 'generation'],
  'binding.result.received': ['bindingId', 'recipient', 'resultDigest', 'generation'],
  'binding.result.delivered': ['bindingId', 'recipient', 'resultDigest', 'sessionId', 'generation'],
  'binding.reconciled': [
    'bindingId',
    'outcome',
    'resultDigest',
    'reconcileRef',
    'sessionId',
    'generation',
  ],
  'feature.state.captured': [
    'featureId',
    'scope',
    'version',
    'parentVersion',
    'source',
    'restoreReason',
    'snapshot',
  ],
  'feature.state.restored': [
    'featureId',
    'scope',
    'version',
    'source',
    'restoreReason',
    'status',
    'detail',
    'sessionId',
    'generation',
  ],
  'composition.revision.staged': [
    'revision',
    'digest',
    'declaredVersions',
    'implementationIdentity',
    'behaviorIdentity',
    'axSurface',
    'sessionId',
    'generation',
  ],
  'composition.revision.committed': [
    'revision',
    'digest',
    'declaredVersions',
    'implementationIdentity',
    'behaviorIdentity',
    'axSurface',
    'sessionId',
    'generation',
  ],
  'composition.revision.rolled_back': ['revision', 'digest', 'reason', 'sessionId', 'generation'],
  'decision.recorded': [
    'decisionId',
    'sessionId',
    'generation',
    'compositionRevision',
    'featureStateRefs',
    'contextPrefix',
  ],
  'hook.effect.recorded': [
    'hookName',
    'effect',
    'target',
    'compositionRevision',
    'detail',
    'sessionId',
    'generation',
  ],
  'block.committed': ['blockId', 'sourceSessionId', 'producer', 'kind', 'derivedFrom'],
  'block.retired': ['blockId', 'status'],
  'thread.archived': [],
};
const SNAPSHOT_KEYS = ['formatVersion', 'threadId', 'through', 'prefixDigest', 'state', 'digest'] as const;
const SNAPSHOT_STATE_KEYS = [
  'headSessionId',
  'generation',
  'runtimeStatus',
  'archived',
  'succession',
  'usedSuccessionIds',
  'historicalSessionIds',
  'pendingInputIds',
  'acceptedInputIds',
  'eventIds',
  'idempotencyKeys',
] as const;
const SNAPSHOT_SUCCESSION_KEYS = ['successionId', 'candidateSessionId', 'phase'] as const;
const SUCCESSION_PHASES: readonly SuccessionPhase[] = ['preparing', 'prepared', 'ready'];
const RUNTIME_STATUSES: readonly RuntimeStatus[] = ['running', 'stopped'];

interface SnapshotSuccessionFields {
  readonly successionId: string;
  readonly candidateSessionId: SessionId;
  readonly phase: SuccessionPhase;
}

interface SnapshotStateFields {
  readonly headSessionId: SessionId;
  readonly generation: number;
  readonly runtimeStatus: RuntimeStatus;
  readonly archived: boolean;
  readonly succession: SnapshotSuccessionFields | null;
  readonly usedSuccessionIds: readonly string[];
  readonly historicalSessionIds: readonly string[];
  readonly pendingInputIds: readonly string[];
  readonly acceptedInputIds: readonly string[];
  readonly eventIds: readonly string[];
  readonly idempotencyKeys: readonly string[];
}

interface SnapshotFields {
  readonly formatVersion: 4;
  readonly threadId: ThreadId;
  readonly through: number;
  readonly prefixDigest: string;
  readonly state: SnapshotStateFields;
}

interface SnapshotFile extends SnapshotFields {
  readonly digest: string;
}

interface EventFileEntry {
  readonly position: number;
  readonly name: string;
  readonly filePath: string;
}

interface LoadedJournal {
  readonly entries: readonly EventFileEntry[];
  readonly rawBuffers: readonly Buffer[];
  readonly facts: readonly EventEnvelope[];
  readonly state: ThreadEventFoldState | null;
  readonly projection: FrameworkControlProjection | null;
}

type SnapshotLoadResult =
  | { readonly status: 'missing' }
  | { readonly status: 'invalid'; readonly reason: string }
  | { readonly status: 'valid'; readonly snapshot: SnapshotFile };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 在首个 await 之前按契约捕获一次请求值快照（含 payload），不冻结调用方。
 *
 * 调用方随后修改请求对象、替换/修改 payload 或改变 threadId，都不能影响
 * 本次调用的布局选择、契约判定和并发竞争后的重新判定。
 */
function captureCommitRequest(request: unknown): unknown {
  if (!isRecord(request)) return request;
  const payload = request.payload;
  let payloadSnapshot: unknown = payload;
  if (Array.isArray(payload)) {
    payloadSnapshot = payload.slice();
  } else if (isRecord(payload)) {
    try {
      payloadSnapshot = { ...payload };
    } catch {
      // 抛错 getter 等异常载荷保留原值，由契约层按既有诊断拒绝。
      payloadSnapshot = payload;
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

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isDigestString(value: unknown): value is string {
  return typeof value === 'string' && DIGEST_PATTERN.test(value);
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value);
  return (
    actual.length === expected.length
    && expected.every((key) => Object.prototype.hasOwnProperty.call(value, key))
  );
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type StorageRootMarkerEvaluation =
  | { readonly status: 'current' }
  | { readonly status: 'missing' }
  | { readonly status: 'invalid'; readonly message: string }
  | { readonly status: 'unsupported'; readonly message: string };

async function readStorageRootMarker(markerPath: string): Promise<StorageRootMarkerEvaluation> {
  let content: string;
  try {
    content = await readFile(markerPath, 'utf8');
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') return { status: 'missing' };
    if (code === 'EISDIR') {
      return { status: 'invalid', message: 'storage root marker must be a regular file' };
    }
    throw new ThreadOwnedStoreError(
      'storage_root_io_error',
      `storage root marker could not be read: ${errorMessage(error)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    return {
      status: 'invalid',
      message: `storage root marker is not valid JSON (${errorMessage(error)})`,
    };
  }
  if (
    !isRecord(parsed)
    || !hasExactKeys(parsed, ROOT_MARKER_KEYS)
    || content.match(ROOT_MARKER_KEY_PATTERN)?.length !== 1
  ) {
    return {
      status: 'invalid',
      message: 'storage root marker has unexpected, duplicate or missing fields',
    };
  }
  const generation = parsed.formatGeneration;
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) {
    return {
      status: 'invalid',
      message: 'storage root marker formatGeneration must be a positive safe integer',
    };
  }
  if (generation !== THREAD_STORE_ROOT_FORMAT_GENERATION) {
    return {
      status: 'unsupported',
      message: `storage root format generation ${generation} is not supported (current is ${
        THREAD_STORE_ROOT_FORMAT_GENERATION
      })`,
    };
  }
  return { status: 'current' };
}

function judgeStorageRootMarker(
  evaluation: StorageRootMarkerEvaluation,
): 'current' | 'missing' {
  if (evaluation.status === 'current') return 'current';
  if (evaluation.status === 'missing') return 'missing';
  if (evaluation.status === 'unsupported') {
    throw new ThreadOwnedStoreError('unsupported_storage_generation', evaluation.message);
  }
  throw new ThreadOwnedStoreError('invalid_storage_marker', evaluation.message);
}

async function listStorageRootEntries(rootDir: string): Promise<string[]> {
  try {
    return await readdir(rootDir);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return [];
    throw new ThreadOwnedStoreError(
      'storage_root_io_error',
      `storage root "${rootDir}" could not be inspected: ${errorMessage(error)}`,
    );
  }
}

/**
 * 幂等发布根格式标记：完整内容写入同目录临时文件并 sync，再用原子硬链接
 * 发布到最终路径。链接 EEXIST 表示另一实例已发布胜者标记，由调用方重新读取
 * 并按最终标记判定。
 */
async function initializeStorageRootMarker(rootDir: string, markerPath: string): Promise<void> {
  const bytes = Buffer.from(
    JSON.stringify({ formatGeneration: THREAD_STORE_ROOT_FORMAT_GENERATION }),
    'utf8',
  );
  const tmp = join(rootDir, `.${THREAD_STORE_ROOT_MARKER_FILE}.${process.pid}-${randomUUID()}.tmp`);
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    await mkdir(rootDir, { recursive: true });
    handle = await open(tmp, 'wx');
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = null;
    try {
      await link(tmp, markerPath);
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
    }
  } catch (error) {
    if (error instanceof ThreadOwnedStoreError) throw error;
    throw new ThreadOwnedStoreError(
      'storage_root_io_error',
      `storage root marker could not be initialized: ${errorMessage(error)}`,
    );
  } finally {
    if (handle !== null) {
      await handle.close().catch(() => {});
    }
    await unlink(tmp).catch(() => {});
  }
}

function assertThreadId(threadId: ThreadId): void {
  if (!isNonEmptyString(threadId)) {
    throw new ThreadOwnedValidationError('missing_thread', 'threadId must be a non-empty string');
  }
}

function prefixDigestOf(buffers: readonly Buffer[]): string {
  const hash = createHash('sha256');
  for (const buffer of buffers) {
    hash.update(String(buffer.length));
    hash.update(':');
    hash.update(buffer);
    hash.update('\n');
  }
  return `sha256:${hash.digest('hex')}`;
}

function snapshotDigestOf(fields: SnapshotFields): string {
  const hash = createHash('sha256');
  hash.update(
    JSON.stringify([
      fields.formatVersion,
      fields.threadId,
      fields.through,
      fields.prefixDigest,
      fields.state.headSessionId,
      fields.state.generation,
      fields.state.runtimeStatus,
      fields.state.archived,
      fields.state.succession === null
        ? null
        : [
            fields.state.succession.successionId,
            fields.state.succession.candidateSessionId,
            fields.state.succession.phase,
          ],
      fields.state.usedSuccessionIds,
      fields.state.historicalSessionIds,
      fields.state.pendingInputIds,
      fields.state.acceptedInputIds,
      fields.state.eventIds,
      fields.state.idempotencyKeys,
    ]),
  );
  return `sha256:${hash.digest('hex')}`;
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

function validateSnapshot(raw: unknown, threadId: ThreadId): SnapshotFile | string {
  if (!isRecord(raw)) return 'snapshot must be an object';
  if (!hasExactKeys(raw, SNAPSHOT_KEYS)) return 'snapshot has unexpected or missing fields';
  if (raw.formatVersion !== SNAPSHOT_FORMAT_VERSION) return 'snapshot formatVersion is unsupported';
  if (!isNonEmptyString(raw.threadId) || raw.threadId !== threadId) {
    return 'snapshot threadId does not match requested thread';
  }
  if (!isPositiveSafeInteger(raw.through)) return 'snapshot through must be a positive safe integer';
  if (!isDigestString(raw.prefixDigest)) return 'snapshot prefixDigest is invalid';
  if (!isDigestString(raw.digest)) return 'snapshot digest is invalid';
  if (!isRecord(raw.state) || !hasExactKeys(raw.state, SNAPSHOT_STATE_KEYS)) {
    return 'snapshot state has unexpected or missing fields';
  }

  const stateRaw = raw.state;
  if (!isNonEmptyString(stateRaw.headSessionId)) return 'snapshot headSessionId is invalid';
  if (!isPositiveSafeInteger(stateRaw.generation)) return 'snapshot generation is invalid';
  if (
    typeof stateRaw.runtimeStatus !== 'string'
    || !RUNTIME_STATUSES.includes(stateRaw.runtimeStatus as RuntimeStatus)
  ) {
    return 'snapshot runtimeStatus is invalid';
  }
  if (typeof stateRaw.archived !== 'boolean') return 'snapshot archived flag is invalid';

  let succession: SnapshotSuccessionFields | null = null;
  if (stateRaw.succession !== null) {
    if (!isRecord(stateRaw.succession) || !hasExactKeys(stateRaw.succession, SNAPSHOT_SUCCESSION_KEYS)) {
      return 'snapshot succession has unexpected or missing fields';
    }
    const candidate = stateRaw.succession;
    if (!isNonEmptyString(candidate.successionId)) return 'snapshot successionId is invalid';
    if (!isNonEmptyString(candidate.candidateSessionId)) {
      return 'snapshot candidateSessionId is invalid';
    }
    if (
      typeof candidate.phase !== 'string'
      || !SUCCESSION_PHASES.includes(candidate.phase as SuccessionPhase)
    ) {
      return 'snapshot succession phase is invalid';
    }
    succession = {
      successionId: candidate.successionId,
      candidateSessionId: candidate.candidateSessionId,
      phase: candidate.phase as SuccessionPhase,
    };
  }
  if (succession !== null && stateRaw.archived) {
    return 'snapshot archived thread cannot have a pending succession';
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
    return 'snapshot state sets must be arrays of non-empty strings';
  }
  if (
    !isUnique(usedSuccessionIds)
    || !isUnique(historicalSessionIds)
    || !isUnique(pendingInputIds)
    || !isUnique(acceptedInputIds)
    || !isUnique(eventIds)
    || !isUnique(idempotencyKeys)
  ) {
    return 'snapshot state sets must not contain duplicates';
  }
  if (succession !== null && !usedSuccessionIds.includes(succession.successionId)) {
    return 'snapshot active succession must be a used succession id';
  }
  if (historicalSessionIds.includes(stateRaw.headSessionId)) {
    return 'snapshot historical sessions cannot contain the head';
  }
  if (succession !== null) {
    if (succession.candidateSessionId === stateRaw.headSessionId) {
      return 'snapshot candidate cannot be the head';
    }
    if (historicalSessionIds.includes(succession.candidateSessionId)) {
      return 'snapshot candidate cannot be a historical head';
    }
  }
  const acceptedSet = new Set(acceptedInputIds);
  if (!pendingInputIds.every((inputId) => acceptedSet.has(inputId))) {
    return 'snapshot pending inputs must be accepted inputs';
  }
  const through = raw.through as number;
  if (eventIds.length !== through || idempotencyKeys.length !== through) {
    return 'snapshot state sets must match through position';
  }
  if (acceptedInputIds.length > through - 1) {
    return 'snapshot accepted input count exceeds committed positions';
  }
  if (historicalSessionIds.length > through - 1) {
    return 'snapshot historical session count exceeds committed positions';
  }
  if (usedSuccessionIds.length > through - 1) {
    return 'snapshot used succession id count exceeds committed positions';
  }

  const fields: SnapshotFields = {
    formatVersion: SNAPSHOT_FORMAT_VERSION,
    threadId,
    through,
    prefixDigest: raw.prefixDigest,
    state: {
      headSessionId: stateRaw.headSessionId,
      generation: stateRaw.generation,
      runtimeStatus: stateRaw.runtimeStatus as RuntimeStatus,
      archived: stateRaw.archived,
      succession,
      usedSuccessionIds,
      historicalSessionIds,
      pendingInputIds,
      acceptedInputIds,
      eventIds,
      idempotencyKeys,
    },
  };
  const digest = snapshotDigestOf(fields);
  if (digest !== raw.digest) return 'snapshot digest mismatch';
  return { ...fields, digest };
}

function buildSnapshot(
  threadId: ThreadId,
  state: ThreadEventFoldState,
  rawBuffers: readonly Buffer[],
): SnapshotFile {
  const fields: SnapshotFields = {
    formatVersion: SNAPSHOT_FORMAT_VERSION,
    threadId,
    through: rawBuffers.length,
    prefixDigest: prefixDigestOf(rawBuffers),
    state: {
      headSessionId: state.headSessionId,
      generation: state.generation,
      runtimeStatus: state.runtimeStatus,
      archived: state.archived,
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
    },
  };
  return { ...fields, digest: snapshotDigestOf(fields) };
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
  snapshotState: SnapshotStateFields,
): boolean {
  if (state.headSessionId !== snapshotState.headSessionId) return false;
  if (state.generation !== snapshotState.generation) return false;
  if (state.runtimeStatus !== snapshotState.runtimeStatus) return false;
  if (state.archived !== snapshotState.archived) return false;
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

const THREAD_CREATED_BRANCH_KEYS = ['initialSessionId', 'generation', 'branchOf'] as const;

function storedPayloadShapeError(kind: ThreadEventKind, payload: Record<string, unknown>): string | null {
  if (kind === 'thread.created') {
    if (
      hasExactKeys(payload, PAYLOAD_KEYS['thread.created'])
      || hasExactKeys(payload, THREAD_CREATED_BRANCH_KEYS)
    ) {
      return null;
    }
    return 'stored payload for thread.created has unexpected or missing fields';
  }
  if (!hasExactKeys(payload, PAYLOAD_KEYS[kind])) {
    return `stored payload for ${kind} has unexpected or missing fields`;
  }
  return null;
}

function storedFactShapeError(raw: unknown): string | null {
  if (!isRecord(raw)) return 'stored fact must be an object';
  if (!hasExactKeys(raw, FACT_KEYS)) return 'stored fact has unexpected or missing fields';
  if (!isRecord(raw.payload)) return 'stored fact payload must be an object';
  if (typeof raw.kind === 'string' && raw.kind in PAYLOAD_KEYS) {
    return storedPayloadShapeError(raw.kind as ThreadEventKind, raw.payload);
  }
  return null;
}

function parseStoredFact(
  buffer: Buffer,
  threadId: ThreadId,
  where: string,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(buffer.toString('utf8'));
  } catch (error) {
    throw new ThreadOwnedStoreError(
      'corrupted_ledger',
      `${where}: invalid JSON (${errorMessage(error)})`,
      { threadId, reason: 'invalid_event' },
    );
  }
  const shapeError = storedFactShapeError(parsed);
  if (shapeError !== null) {
    throw new ThreadOwnedStoreError('corrupted_ledger', `${where}: ${shapeError}`, {
      threadId,
      reason: 'invalid_event',
    });
  }
  return parsed as Record<string, unknown>;
}

async function listEventEntries(
  threadId: ThreadId,
  layout: ThreadEventStoreLayout,
): Promise<EventFileEntry[]> {
  let entries;
  try {
    entries = await readdir(layout.eventsDir, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  }

  const parsed: EventFileEntry[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) {
      throw new ThreadOwnedStoreError(
        'corrupted_ledger',
        `thread "${threadId}" events directory contains non-file entry "${entry.name}"`,
        { threadId, reason: 'invalid_event' },
      );
    }
    const match = EVENT_FILE_PATTERN.exec(entry.name);
    if (!match) {
      throw new ThreadOwnedStoreError(
        'corrupted_ledger',
        `thread "${threadId}" events directory contains unexpected entry "${entry.name}"`,
        { threadId, reason: 'invalid_event' },
      );
    }
    const position = Number(match[1]);
    if (!isPositiveSafeInteger(position)) {
      throw new ThreadOwnedStoreError(
        'corrupted_ledger',
        `thread "${threadId}" event file "${entry.name}" has an invalid position`,
        { threadId, reason: 'invalid_event' },
      );
    }
    parsed.push({
      position,
      name: entry.name,
      filePath: join(layout.eventsDir, entry.name),
    });
  }

  parsed.sort((left, right) => left.position - right.position);
  for (let index = 0; index < parsed.length; index++) {
    if (parsed[index].position !== index + 1) {
      throw new ThreadOwnedStoreError(
        'corrupted_ledger',
        `thread "${threadId}" event ledger is not contiguous: expected position ${index + 1}, found ${
          parsed[index].position
        }`,
        { threadId, reason: 'out_of_order' },
      );
    }
  }
  return parsed;
}

async function publishEventFile(
  layout: ThreadEventStoreLayout,
  position: number,
  bytes: Buffer,
): Promise<boolean> {
  await mkdir(layout.eventsDir, { recursive: true });
  await mkdir(layout.tmpDir, { recursive: true });
  const target = join(layout.eventsDir, `${position}.json`);
  const tmp = join(layout.tmpDir, `event-${position}-${process.pid}-${randomUUID()}.tmp`);
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(tmp, 'wx');
    await handle.writeFile(bytes);
    // 先落盘临时文件内容，再以原子硬链接发布；进程在任一时刻终止都不会让
    // 不完整内容出现在 events 目录。
    await handle.sync();
    await handle.close();
    handle = null;
    try {
      await link(tmp, target);
      return true;
    } catch (error) {
      if (errorCode(error) === 'EEXIST') return false;
      throw error;
    }
  } finally {
    if (handle !== null) {
      await handle.close().catch(() => {});
    }
    await unlink(tmp).catch(() => {});
  }
}

async function atomicWriteFile(tmpDir: string, target: string, content: string): Promise<void> {
  await mkdir(tmpDir, { recursive: true });
  const tmp = join(tmpDir, `snapshot-${process.pid}-${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, content, 'utf8');
    try {
      await rename(tmp, target);
    } catch (error) {
      const code = errorCode(error);
      if (code === 'EPERM' || code === 'EACCES' || code === 'EEXIST') {
        await unlink(target).catch(() => {});
        await rename(tmp, target);
      } else if (code === 'EXDEV') {
        await copyFile(tmp, target);
        await unlink(tmp).catch(() => {});
      } else {
        throw error;
      }
    }
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

export class ThreadEventStore {
  readonly rootDir: string;
  private readonly commitBarrier: ThreadEventStoreOptions['commitBarrier'];

  constructor(options: ThreadEventStoreOptions) {
    const rootDir = options?.rootDir;
    if (typeof rootDir !== 'string' || rootDir.trim().length === 0) {
      throw new ThreadOwnedStoreError(
        'invalid_root_dir',
        'ThreadEventStore requires a non-empty rootDir',
      );
    }
    this.rootDir = rootDir;
    this.commitBarrier = options.commitBarrier;
  }

  layoutFor(threadId: ThreadId): ThreadEventStoreLayout {
    assertThreadId(threadId);
    const hash = createHash('sha256').update(threadId, 'utf8').digest('hex');
    const threadDir = join(this.rootDir, 'threads', `thread-${hash}`);
    return {
      threadDir,
      eventsDir: join(threadDir, 'events'),
      tmpDir: join(threadDir, 'tmp'),
      snapshotFile: join(threadDir, 'projection.json'),
    };
  }

  /**
   * 提交一条事件；判定完全基于已提交事实前缀，绝不读取投影快照。
   *
   * 同一位置竞争由不可变事实文件的原子硬链接裁决：链接成功者为唯一胜者，
   * 失败者重新读取已提交前缀并重新判定（可能成为 duplicate、冲突或拒绝）。
   */
  async commit(request: ThreadEventCommitRequest): Promise<ThreadEventCommitResult> {
    // 必须在任何 await 之前同步取值快照；调用方持有的原请求对象不冻结。
    const requestSnapshot = captureCommitRequest(request);
    if (!isRecord(requestSnapshot) || !isNonEmptyString(requestSnapshot.threadId)) {
      return commitThreadEvent([], requestSnapshot as ThreadEventCommitRequest);
    }
    const threadId = requestSnapshot.threadId;
    const layout = this.layoutFor(threadId);
    const snapshotRequest = requestSnapshot as ThreadEventCommitRequest;
    await this.ensureRootFormat();
    let beforePublishCalled = false;

    for (;;) {
      const journal = await this.loadJournalValidated(threadId, layout);
      const result = commitThreadEvent(journal.facts, snapshotRequest);
      if (result.status !== 'committed') {
        return result;
      }

      if (!beforePublishCalled) {
        beforePublishCalled = true;
        await this.callCommitBarrier('before-publish', { threadId, fact: result.fact });
      }

      const factBytes = Buffer.from(JSON.stringify(result.fact), 'utf8');
      const published = await publishEventFile(layout, result.fact.position, factBytes);
      if (!published) {
        continue;
      }

      await this.callCommitBarrier('after-publish', { threadId, fact: result.fact });

      // 投影快照是缓存：更新失败不能让已提交事实看起来未提交。
      try {
        const next = scanCommittedPrefix([...journal.facts, result.fact]);
        if (next.ok) {
          await this.writeSnapshotBestEffort(layout, threadId, next.state, [
            ...journal.rawBuffers,
            factBytes,
          ]);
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
    const layout = this.layoutFor(threadId);
    await this.ensureRootFormat();
    const journal = await this.loadJournalValidated(threadId, layout);
    return Object.freeze([...journal.facts]);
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
   * 读取工具三态读取面：始终从已提交事实前缀重建，不读取快照缓存。
   * 因此不存在“陈旧工具缓存”被当成真相的问题。
   */
  async readToolOutcomes(threadId: ThreadId): Promise<ToolOutcomeProjection> {
    const prefix = await this.readCommittedPrefix(threadId);
    return projectToolOutcomes(prefix);
  }

  /** Feature 状态版本与当前视图：始终从已提交事实前缀重建，不读取快照缓存。 */
  async readFeatureStates(threadId: ThreadId): Promise<FeatureStateProjection> {
    const prefix = await this.readCommittedPrefix(threadId);
    return projectFeatureStates(prefix);
  }

  /** 装配历史与候选：始终从已提交事实前缀重建，不读取快照缓存。 */
  async readComposition(threadId: ThreadId): Promise<CompositionProjection> {
    const prefix = await this.readCommittedPrefix(threadId);
    return projectComposition(prefix);
  }

  /** 模型决策投影：解析决策当时的 CompositionRevision 与 Feature 状态回指。 */
  async readDecisions(threadId: ThreadId): Promise<DecisionProjection> {
    const prefix = await this.readCommittedPrefix(threadId);
    return projectDecisions(prefix);
  }

  /** 行为 Hook 结果投影：按目标决策/工具调用关联。 */
  async readHookEffects(threadId: ThreadId): Promise<HookEffectProjection> {
    const prefix = await this.readCommittedPrefix(threadId);
    return projectHookEffects(prefix);
  }

  /** Binding 读取面：始终从已提交事实前缀重建，不读取快照缓存。 */
  async readBindings(threadId: ThreadId): Promise<BindingsProjection> {
    const prefix = await this.readCommittedPrefix(threadId);
    return projectBindings(prefix);
  }

  /** 分支谱系读取面：从已提交事实前缀重建。 */
  async readBranchLineage(threadId: ThreadId): Promise<ThreadBranchProjection> {
    const prefix = await this.readCommittedPrefix(threadId);
    return projectThreadBranch(prefix);
  }

  /** 消息块读取面：全部已提交块与当前可见 surface，始终从已提交前缀重建。 */
  async readContextBlocks(threadId: ThreadId): Promise<ContextBlockProjection> {
    const prefix = await this.readCommittedPrefix(threadId);
    return projectContextBlocks(prefix);
  }

  /** Session context surface：从已提交前缀重建，不读取独立缓存。 */
  async readSessionSurface(threadId: ThreadId): Promise<SessionContextSurface> {
    const prefix = await this.readCommittedPrefix(threadId);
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
    const layout = this.layoutFor(threadId);
    await this.ensureRootFormat();
    const entries = await listEventEntries(threadId, layout);
    if (entries.length === 0) {
      throw new ThreadOwnedValidationError(
        'missing_thread',
        `thread "${threadId}" has no committed thread.created fact`,
      );
    }

    const snapshotLoad = await this.loadSnapshot(threadId, layout);
    let snapshotStatus: ThreadProjectionSnapshotStatus = snapshotLoad.status === 'valid'
      ? 'invalid'
      : snapshotLoad.status;

    if (snapshotLoad.status === 'valid') {
      const snapshot = snapshotLoad.snapshot;
      if (snapshot.through <= entries.length) {
        const prefixBuffers: Buffer[] = [];
        for (let index = 0; index < snapshot.through; index++) {
          prefixBuffers.push(await readFile(entries[index].filePath));
        }
        if (prefixDigestOf(prefixBuffers) === snapshot.prefixDigest) {
          // 快照摘要自洽还不够：用权威前缀事实独立折叠一份状态做对照。
          // 代价是每次快照读取仍要解析并折叠前缀（不做无验证加速）。
          const prefixRaw: unknown[] = [];
          for (let index = 0; index < prefixBuffers.length; index++) {
            prefixRaw.push(
              parseStoredFact(prefixBuffers[index], threadId, `events/${entries[index].name}`),
            );
          }
          const prefixScan = scanCommittedPrefix(prefixRaw as EventEnvelope[]);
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
          if (snapshotStateMatches(prefixScan.state, snapshot.state)) {
            const state = prefixScan.state;
            const tailBuffers: Buffer[] = [];
            for (let index = snapshot.through; index < entries.length; index++) {
              const entry = entries[index];
              const buffer = await readFile(entry.filePath);
              tailBuffers.push(buffer);
              const raw = parseStoredFact(buffer, threadId, `events/${entry.name}`);
              const applied = applyCommittedFactToState(
                state,
                raw,
                entry.position,
                threadId,
                `facts[${entry.position - 1}]`,
              );
              if (!applied.ok) {
                throw new ThreadOwnedStoreError(
                  'corrupted_ledger',
                  `thread "${threadId}" ledger tail is invalid: ${applied.message}`,
                  { threadId, reason: applied.reason },
                );
              }
            }
            const projection = projectThreadEventFoldState(state, entries.length);
            if (tailBuffers.length > 0) {
              await this.writeSnapshotBestEffort(layout, threadId, state, [
                ...prefixBuffers,
                ...tailBuffers,
              ]);
            }
            return {
              threadId,
              projection,
              source: 'snapshot-tail',
              snapshotStatus: 'hit',
              snapshotThrough: snapshot.through,
            };
          }
        }
        snapshotStatus = 'invalid';
      } else {
        snapshotStatus = 'invalid';
      }
    }

    const journal = await this.loadJournalValidated(threadId, layout);
    if (journal.facts.length === 0 || journal.state === null || journal.projection === null) {
      throw new ThreadOwnedValidationError(
        'missing_thread',
        `thread "${threadId}" has no committed thread.created fact`,
      );
    }
    await this.writeSnapshotBestEffort(layout, threadId, journal.state, journal.rawBuffers);
    return {
      threadId,
      projection: journal.projection,
      source: 'rebuild',
      snapshotStatus,
      snapshotThrough: null,
    };
  }

  /**
   * 确保存储根带有当前代际标记：已有当前标记直接通过；空根幂等初始化；
   * 未知代际、非法标记、无标记但已有数据均显式拒绝。拒绝路径不读取、创建、
   * 删除或改写任何 Thread 事件与快照。
   */
  private async ensureRootFormat(): Promise<void> {
    const markerPath = join(this.rootDir, THREAD_STORE_ROOT_MARKER_FILE);
    const initial = judgeStorageRootMarker(await readStorageRootMarker(markerPath));
    if (initial === 'current') return;

    const entries = await listStorageRootEntries(this.rootDir);
    const nonMarkerEntries = entries.filter((name) => !ROOT_MARKER_TMP_PATTERN.test(name));
    if (nonMarkerEntries.length > 0) {
      // 并发初始化时标记可能在检查空目录前已由另一实例发布：重新读取按最终标记判定。
      const recheck = judgeStorageRootMarker(await readStorageRootMarker(markerPath));
      if (recheck === 'current') return;
      throw new ThreadOwnedStoreError(
        'unversioned_storage_root',
        `storage root "${this.rootDir}" contains existing entries but no storage root marker`,
      );
    }

    await initializeStorageRootMarker(this.rootDir, markerPath);
    const final = judgeStorageRootMarker(await readStorageRootMarker(markerPath));
    if (final === 'current') return;
    throw new ThreadOwnedStoreError(
      'storage_root_io_error',
      `storage root "${this.rootDir}" marker could not be confirmed after initialization`,
    );
  }

  private async callCommitBarrier(
    phase: ThreadEventCommitPhase,
    context: ThreadEventCommitBarrierContext,
  ): Promise<void> {
    if (!this.commitBarrier) return;
    await this.commitBarrier(phase, context);
  }

  private async loadJournalValidated(
    threadId: ThreadId,
    layout: ThreadEventStoreLayout,
  ): Promise<LoadedJournal> {
    const entries = await listEventEntries(threadId, layout);
    const rawBuffers: Buffer[] = [];
    const rawFacts: unknown[] = [];

    for (const entry of entries) {
      const buffer = await readFile(entry.filePath);
      rawBuffers.push(buffer);
      rawFacts.push(parseStoredFact(buffer, threadId, `events/${entry.name}`));
    }

    if (entries.length === 0) {
      return { entries, rawBuffers, facts: [], state: null, projection: null };
    }

    const scan = scanCommittedPrefix(rawFacts as EventEnvelope[]);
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
      entries,
      rawBuffers,
      facts: scan.facts,
      state: scan.state,
      projection: scan.projection,
    };
  }

  private async loadSnapshot(
    threadId: ThreadId,
    layout: ThreadEventStoreLayout,
  ): Promise<SnapshotLoadResult> {
    let content: string;
    try {
      content = await readFile(layout.snapshotFile, 'utf8');
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return { status: 'missing' };
      return { status: 'invalid', reason: `snapshot read failed: ${errorMessage(error)}` };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch (error) {
      return { status: 'invalid', reason: `snapshot JSON is invalid: ${errorMessage(error)}` };
    }

    const validated = validateSnapshot(parsed, threadId);
    if (typeof validated === 'string') {
      return { status: 'invalid', reason: validated };
    }
    return { status: 'valid', snapshot: validated };
  }

  private async writeSnapshotBestEffort(
    layout: ThreadEventStoreLayout,
    threadId: ThreadId,
    state: ThreadEventFoldState,
    rawBuffers: readonly Buffer[],
  ): Promise<void> {
    try {
      const snapshot = buildSnapshot(threadId, state, rawBuffers);
      await atomicWriteFile(layout.tmpDir, layout.snapshotFile, JSON.stringify(snapshot, null, 2));
    } catch {
      // 缓存写入失败不影响权威事实与读取正确性；下次读取会重建。
    }
  }
}
