/**
 * Thread-Owned Persistence 0.3.0 JSONL 物理 Adapter（WO-02 / WO-09 / WO-12 / WO-16）。
 *
 * 物理布局（仅本 Adapter 与文件 Adapter 专项测试需要知道）：
 *
 *   <rootDir>/
 *     storage-root.json                        formatGeneration = 6
 *     threads/thread-<sha256(threadId)>/
 *       events.jsonl                           每行一条已提交事实（position 升序）
 *       projection.json                        投影快照缓存（独立文件）
 *
 * 每 Thread 一个仅追加 JSONL 日志，行格式为 `JSON.stringify(fact) + "\n"`，无
 * header 行。临时文件只在首次原子物化与快照替换时短暂存在。
 *
 * 首次物化在写锁内把完整日志写入同目录临时文件并 fsync，再用不覆盖的原子硬链接
 * 发布：链接成功即已提交，EEXIST 表示并发物化已有胜者。常规追加在写锁内核对
 * 日志尾位置后整行写入并 fsync；写入或同步失败时截断回追加前长度并 fsync 再抛错。
 * 末尾没有换行符的残片视为未提交的 torn tail：读取时忽略，写路径取得锁后先截断
 * 再追加。
 *
 * 跨进程写所有权由内核对象实现：Windows 用命名管道，Linux 用 abstract Unix
 * socket，同名第二个监听得到 EADDRINUSE；锁无过期，持有进程退出或崩溃后由内核
 * 立即释放。锁只覆盖单次 append 临界区（含首次物化与 torn tail 截断），读者不
 * 参与锁。
 *
 * 投影快照 `projection.json` 只是缓存：它带格式版本（当前 5）、Thread 绑定、
 * 覆盖位置摘要与内容摘要。Adapter 只判定缓存自身的编码、摘要与 Thread 绑定；
 * 与权威事实前缀的一致性由逻辑层复核。
 *
 * 存储根格式代际（WO-09 / WO-16）：存储根下的 `storage-root.json` 只表达目录/
 * 文件布局与事实词表格式，当前代际为 6。空根首次打开时幂等创建标记；旧代际、未知代际、
 * 非法标记、无标记但已有数据的根显式拒绝，且拒绝路径不改写事件或快照。该拒绝
 * 规则留在本 Adapter 内，不扩散到逻辑事实契约。
 */

import { createHash, randomUUID } from 'crypto';
import { copyFile, link, mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from 'fs/promises';
import { createServer } from 'net';
import { join, resolve } from 'path';

import { ThreadOwnedValidationError } from './contract.js';
import { ThreadEventStore, ThreadOwnedStoreError } from './store.js';
import type {
  ThreadEventCommitBarrierContext,
  ThreadEventCommitPhase,
  ThreadProjectionSnapshot,
  ThreadProjectionSnapshotLoad,
  ThreadProjectionSnapshotState,
  ThreadProjectionSnapshotSuccession,
  ThreadStoreAdapter,
} from './store.js';
import type {
  EventEnvelope,
  RuntimeStatus,
  SessionId,
  SuccessionPhase,
  ThreadEventKind,
  ThreadEventRejectionReason,
  ThreadId,
} from './types.js';

export interface JsonlThreadStoreLayout {
  readonly threadDir: string;
  readonly eventsFile: string;
  readonly snapshotFile: string;
}

/** 存储根格式标记文件名（位于存储根，不进入任何 Thread 目录）。 */
export const THREAD_STORE_ROOT_MARKER_FILE = 'storage-root.json';
/** 当前 Thread-Owned 存储根格式代际（JSONL 日志 + 归档/取消归档/软删词表）。 */
export const THREAD_STORE_ROOT_FORMAT_GENERATION = 6;
const ROOT_MARKER_KEYS = ['formatGeneration'] as const;
const ROOT_MARKER_KEY_PATTERN = /"formatGeneration"\s*:/g;
const ROOT_MARKER_TMP_PATTERN = /^\.storage-root\.json\.[0-9]+-[0-9a-f-]+\.tmp$/;

const SNAPSHOT_FORMAT_VERSION = 5;
const EVENT_LOG_FILE = 'events.jsonl';
const NEWLINE_BYTE = 0x0a;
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
  'input.accepted': ['inputId', 'text'],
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
  'block.committed': ['blockId', 'sourceSessionId', 'producer', 'kind', 'derivedFrom', 'message'],
  'block.appended': ['blockId', 'sessionId'],
  'thread.archived': [],
  'thread.unarchived': [],
  'thread.deleted': [],
};
/**
 * 除必需键（PAYLOAD_KEYS）外允许出现的存储 payload 可选键。
 *
 * `input.consumed.consumedByInputId` 由 be18e81 的步边界注入写入；只允许它可选出现，
 * 旧账本（2 键）与新账本（3 键）都通过同一套键集合校验，回滚 be18e81 后新账本仍可读。
 */
const PAYLOAD_OPTIONAL_KEYS: Partial<Record<ThreadEventKind, readonly string[]>> = {
  'input.consumed': ['consumedByInputId'],
};
const SNAPSHOT_KEYS = ['formatVersion', 'threadId', 'through', 'prefixDigest', 'state', 'digest'] as const;
const SNAPSHOT_STATE_KEYS = [
  'headSessionId',
  'generation',
  'runtimeStatus',
  'archived',
  'deleted',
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
  readonly deleted: boolean;
  readonly succession: SnapshotSuccessionFields | null;
  readonly usedSuccessionIds: readonly string[];
  readonly historicalSessionIds: readonly string[];
  readonly pendingInputIds: readonly string[];
  readonly acceptedInputIds: readonly string[];
  readonly eventIds: readonly string[];
  readonly idempotencyKeys: readonly string[];
}

interface SnapshotFields {
  readonly formatVersion: 5;
  readonly threadId: ThreadId;
  readonly through: number;
  readonly prefixDigest: string;
  readonly state: SnapshotStateFields;
}

interface SnapshotFile extends SnapshotFields {
  readonly digest: string;
}

interface SnapshotLoadResult {
  readonly status: 'missing' | 'invalid' | 'valid';
  readonly snapshot?: ThreadProjectionSnapshot;
  readonly reason?: string;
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

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value);
  return (
    actual.length === expected.length
    && expected.every((key) => Object.prototype.hasOwnProperty.call(value, key))
  );
}

function hasPayloadKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
): boolean {
  const allowed = new Set([...required, ...optional]);
  return (
    required.every((key) => Object.prototype.hasOwnProperty.call(value, key))
    && Object.keys(value).every((key) => allowed.has(key))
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

function assertThreadId(threadId: ThreadId): void {
  if (!isNonEmptyString(threadId)) {
    throw new ThreadOwnedValidationError('missing_thread', 'threadId must be a non-empty string');
  }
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
      fields.state.deleted,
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
  if (typeof stateRaw.deleted !== 'boolean') return 'snapshot deleted flag is invalid';
  if (stateRaw.deleted && !stateRaw.archived) {
    return 'snapshot deleted thread must be archived';
  }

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
  const digest = snapshotDigestOf(fields);
  if (digest !== raw.digest) return 'snapshot digest mismatch';
  return { ...fields, digest };
}

function snapshotFieldsFromPayload(snapshot: ThreadProjectionSnapshot): SnapshotFields {
  const state: ThreadProjectionSnapshotState = snapshot.state;
  const succession: ThreadProjectionSnapshotSuccession | null = state.succession === null
    ? null
    : {
        successionId: state.succession.successionId,
        candidateSessionId: state.succession.candidateSessionId,
        phase: state.succession.phase,
      };
  return {
    formatVersion: SNAPSHOT_FORMAT_VERSION,
    threadId: snapshot.threadId,
    through: snapshot.through,
    prefixDigest: snapshot.prefixDigest,
    state: {
      headSessionId: state.headSessionId,
      generation: state.generation,
      runtimeStatus: state.runtimeStatus,
      archived: state.archived,
      deleted: state.deleted,
      succession,
      usedSuccessionIds: [...state.usedSuccessionIds],
      historicalSessionIds: [...state.historicalSessionIds],
      pendingInputIds: [...state.pendingInputIds],
      acceptedInputIds: [...state.acceptedInputIds],
      eventIds: [...state.eventIds],
      idempotencyKeys: [...state.idempotencyKeys],
    },
  };
}

function buildSnapshotFile(snapshot: ThreadProjectionSnapshot): SnapshotFile {
  const fields = snapshotFieldsFromPayload(snapshot);
  return { ...fields, digest: snapshotDigestOf(fields) };
}

const THREAD_CREATED_BRANCH_KEYS = ['initialSessionId', 'generation', 'branchOf'] as const;
const INPUT_ACCEPTED_METADATA_KEYS = ['inputId', 'text', 'metadata'] as const;
const INPUT_ACCEPTED_TURN_KIND_KEYS = ['inputId', 'text', 'turnKind'] as const;
const INPUT_ACCEPTED_ALL_KEYS = ['inputId', 'text', 'metadata', 'turnKind'] as const;
const SUCCESSOR_READY_PLAN_KEYS = ['successionId', 'candidateSessionId', 'plan'] as const;
const HEAD_ADVANCED_BASE_KEYS = ['successionId', 'fromSessionId', 'toSessionId'] as const;
const HEAD_ADVANCED_DIGEST_KEYS = [
  'successionId',
  'fromSessionId',
  'toSessionId',
  'planDigest',
] as const;
const HEAD_ADVANCED_PLAN_KEYS = [
  'successionId',
  'fromSessionId',
  'toSessionId',
  'plan',
] as const;
const HEAD_ADVANCED_PLAN_DIGEST_KEYS = [
  'successionId',
  'fromSessionId',
  'toSessionId',
  'planDigest',
  'plan',
] as const;
const COMPOSITION_REVISION_WITH_DECLARATION_KEYS = [
  'revision',
  'digest',
  'declaredVersions',
  'implementationIdentity',
  'behaviorIdentity',
  'axSurface',
  'stateDeclaration',
  'sessionId',
  'generation',
] as const;
const DECISION_RECORDED_WITH_EVIDENCE_KEYS = [
  'decisionId',
  'sessionId',
  'generation',
  'compositionRevision',
  'featureStateRefs',
  'featureStateEvidence',
  'contextPrefix',
] as const;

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
  if (kind === 'input.accepted') {
    if (
      hasExactKeys(payload, PAYLOAD_KEYS['input.accepted'])
      || hasExactKeys(payload, INPUT_ACCEPTED_METADATA_KEYS)
      || hasExactKeys(payload, INPUT_ACCEPTED_TURN_KIND_KEYS)
      || hasExactKeys(payload, INPUT_ACCEPTED_ALL_KEYS)
    ) {
      return null;
    }
    return 'stored payload for input.accepted has unexpected or missing fields';
  }
  if (kind === 'session.successor.ready') {
    if (
      hasExactKeys(payload, PAYLOAD_KEYS['session.successor.ready'])
      || hasExactKeys(payload, SUCCESSOR_READY_PLAN_KEYS)
    ) {
      return null;
    }
    return 'stored payload for session.successor.ready has unexpected or missing fields';
  }
  if (kind === 'thread.head.advanced') {
    if (
      hasExactKeys(payload, HEAD_ADVANCED_BASE_KEYS)
      || hasExactKeys(payload, HEAD_ADVANCED_DIGEST_KEYS)
      || hasExactKeys(payload, HEAD_ADVANCED_PLAN_KEYS)
      || hasExactKeys(payload, HEAD_ADVANCED_PLAN_DIGEST_KEYS)
    ) {
      return null;
    }
    return 'stored payload for thread.head.advanced has unexpected or missing fields';
  }
  if (kind === 'composition.revision.staged' || kind === 'composition.revision.committed') {
    if (
      hasExactKeys(payload, PAYLOAD_KEYS[kind])
      || hasExactKeys(payload, COMPOSITION_REVISION_WITH_DECLARATION_KEYS)
    ) {
      return null;
    }
    return `stored payload for ${kind} has unexpected or missing fields`;
  }
  if (kind === 'decision.recorded') {
    if (
      hasExactKeys(payload, PAYLOAD_KEYS['decision.recorded'])
      || hasExactKeys(payload, DECISION_RECORDED_WITH_EVIDENCE_KEYS)
    ) {
      return null;
    }
    return 'stored payload for decision.recorded has unexpected or missing fields';
  }
  if (!hasPayloadKeys(payload, PAYLOAD_KEYS[kind], PAYLOAD_OPTIONAL_KEYS[kind] ?? [])) {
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

function parseStoredFactLine(
  line: string,
  threadId: ThreadId,
  where: string,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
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

async function readLedgerBuffer(layout: JsonlThreadStoreLayout): Promise<Buffer | null> {
  try {
    return await readFile(layout.eventsFile);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

async function readCommittedFactsFromJsonl(
  threadId: ThreadId,
  layout: JsonlThreadStoreLayout,
): Promise<EventEnvelope[]> {
  const buffer = await readLedgerBuffer(layout);
  if (buffer === null) return [];
  // 末尾没有换行符的残片是未提交的 torn tail，读取时直接忽略。
  const committedEnd = buffer.lastIndexOf(NEWLINE_BYTE) + 1;
  if (committedEnd === 0) return [];
  const lines = buffer.subarray(0, committedEnd).toString('utf8').split('\n');
  lines.pop();
  const facts: unknown[] = [];
  for (let index = 0; index < lines.length; index++) {
    const rawFact = parseStoredFactLine(
      lines[index],
      threadId,
      `events.jsonl line ${index + 1}`,
    );
    const position = rawFact.position;
    if (!isPositiveSafeInteger(position) || position !== index + 1) {
      throw new ThreadOwnedStoreError(
        'corrupted_ledger',
        `thread "${threadId}" event log is not contiguous: expected position ${index + 1}, found ${
          typeof position === 'number' ? position : String(position)
        }`,
        { threadId, reason: 'out_of_order' },
      );
    }
    facts.push(rawFact);
  }
  return facts as EventEnvelope[];
}

interface CommittedTail {
  readonly committedEnd: number;
  readonly hasTornTail: boolean;
  readonly tailPosition: number;
}

/** 在写锁内检查日志尾：定位最后一条完整行并核对尾部 position 连续性。 */
function inspectCommittedTail(
  buffer: Buffer,
  threadId: ThreadId,
): CommittedTail {
  const committedEnd = buffer.lastIndexOf(NEWLINE_BYTE) + 1;
  const hasTornTail = committedEnd < buffer.length;
  if (committedEnd === 0) {
    return { committedEnd: 0, hasTornTail, tailPosition: 0 };
  }
  let lineCount = 0;
  for (let index = 0; index < committedEnd; index++) {
    if (buffer[index] === NEWLINE_BYTE) lineCount += 1;
  }
  const lastLineStart = committedEnd >= 2
    ? buffer.lastIndexOf(NEWLINE_BYTE, committedEnd - 2) + 1
    : 0;
  const lastLineText = buffer.subarray(lastLineStart, committedEnd - 1).toString('utf8');
  const lastFact = parseStoredFactLine(
    lastLineText,
    threadId,
    `events.jsonl line ${lineCount}`,
  );
  const lastPosition = lastFact.position;
  if (!isPositiveSafeInteger(lastPosition) || lastPosition !== lineCount) {
    throw new ThreadOwnedStoreError(
      'corrupted_ledger',
      `thread "${threadId}" event log is not contiguous: expected position ${lineCount}, found ${
        typeof lastPosition === 'number' ? lastPosition : String(lastPosition)
      }`,
      { threadId, reason: 'out_of_order' },
    );
  }
  return { committedEnd, hasTornTail, tailPosition: lineCount };
}

async function materializeEventLog(
  layout: JsonlThreadStoreLayout,
  position: number,
  lineBytes: Buffer,
): Promise<boolean> {
  if (position !== 1) return false;
  await mkdir(layout.threadDir, { recursive: true });
  const tmp = join(
    layout.threadDir,
    `.${EVENT_LOG_FILE}.${process.pid}-${randomUUID()}.tmp`,
  );
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(tmp, 'wx');
    await handle.writeFile(lineBytes);
    // 先落盘临时文件内容，再以原子硬链接不覆盖地发布；并发物化竞争失败方
    // 看到 EEXIST 后返回 false，由逻辑层重新读取判定。
    await handle.sync();
    await handle.close();
    handle = null;
    try {
      await link(tmp, layout.eventsFile);
    } catch (error) {
      if (errorCode(error) === 'EEXIST') return false;
      throw error;
    }
    await syncDirectory(layout.threadDir);
    return true;
  } finally {
    if (handle !== null) {
      await handle.close().catch(() => {});
    }
    await unlink(tmp).catch(() => {});
  }
}

async function appendToEventLog(
  layout: JsonlThreadStoreLayout,
  threadId: ThreadId,
  position: number,
  lineBytes: Buffer,
): Promise<boolean> {
  const buffer = await readLedgerBuffer(layout);
  if (buffer === null) {
    return materializeEventLog(layout, position, lineBytes);
  }
  const tail = inspectCommittedTail(buffer, threadId);
  const handle = await open(layout.eventsFile, 'r+');
  try {
    const beforeLength = tail.committedEnd;
    if (tail.hasTornTail) {
      await handle.truncate(beforeLength);
      await handle.sync();
    }
    if (position !== tail.tailPosition + 1) {
      return false;
    }
    try {
      let written = 0;
      while (written < lineBytes.length) {
        const { bytesWritten } = await handle.write(
          lineBytes,
          written,
          lineBytes.length - written,
          beforeLength + written,
        );
        if (bytesWritten <= 0) {
          throw new Error('short write while appending JSONL fact');
        }
        written += bytesWritten;
      }
      await handle.sync();
    } catch (error) {
      try {
        await handle.truncate(beforeLength);
        await handle.sync();
      } catch {
        // 回滚尽力而为；原始写入/同步错误继续向上传播。
      }
      throw error;
    }
    return true;
  } finally {
    await handle.close().catch(() => {});
  }
}

/** 文件版本令牌：缺失返回 `'missing'`，其他 stat 失败原样抛出。 */
async function fileVersionToken(filePath: string): Promise<string> {
  try {
    const info = await stat(filePath);
    return `${info.mtimeMs}:${info.size}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return 'missing';
    throw error;
  }
}

async function atomicWriteFile(tmpDir: string, target: string, content: string): Promise<void> {
  await mkdir(tmpDir, { recursive: true });
  const tmp = join(tmpDir, `.${target.split(/[\\/]/).pop() ?? 'snapshot'}.${process.pid}-${randomUUID()}.tmp`);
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

async function syncDirectory(dirPath: string): Promise<void> {
  if (process.platform === 'win32') return;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(dirPath, 'r');
    await handle.sync();
  } catch {
    // 目录 fsync 在部分文件系统上不可用；物化内容已 fsync 且发布已完成。
  } finally {
    if (handle !== null) {
      await handle.close().catch(() => {});
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolveSleep) => {
    setTimeout(resolveSleep, ms);
  });
}

function lockEndpointFor(layout: JsonlThreadStoreLayout): string {
  const platform = process.platform;
  if (platform !== 'win32' && platform !== 'linux') {
    throw new ThreadOwnedStoreError(
      'storage_root_io_error',
      `cross-process thread write lock is unsupported on platform "${platform}"`,
    );
  }
  const normalized = platform === 'win32'
    ? resolve(layout.eventsFile).toLowerCase().replace(/\\/g, '/')
    : resolve(layout.eventsFile);
  const hash = createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 32);
  const name = `agentdev-thread-lock-${hash}`;
  return platform === 'win32' ? `\\\\.\\pipe\\${name}` : `\0${name}`;
}

export interface ThreadWriteLockHandle {
  release(): Promise<void>;
}

/**
 * 取得指定 Thread 日志的跨进程独占写锁。
 *
 * 锁是内核持有的命名对象（Windows 命名管道 / Linux abstract socket），无过期，
 * 持有进程退出或崩溃后由内核立即释放；锁忙时短暂退避重试，不做过期抢占。
 * Adapter 没有 close()，因此锁只覆盖单次 append 临界区，不跨调用持有。
 */
async function acquireJsonlWriteLock(layout: JsonlThreadStoreLayout): Promise<ThreadWriteLockHandle> {
  const endpoint = lockEndpointFor(layout);
  let delay = 1;
  for (;;) {
    const server = createServer((socket) => {
      socket.destroy();
    });
    const outcome = await new Promise<
      | { readonly ok: true }
      | { readonly ok: false; readonly code: string | undefined; readonly error: unknown }
    >((resolveAttempt) => {
      let settled = false;
      const fail = (error: unknown): void => {
        if (settled) return;
        settled = true;
        server.removeListener('listening', onListening);
        try {
          server.close();
        } catch {
          // 监听失败时句柄可能已由内核释放。
        }
        resolveAttempt({ ok: false, code: errorCode(error), error });
      };
      const onListening = (): void => {
        if (settled) return;
        settled = true;
        server.removeListener('error', fail);
        server.on('error', () => {});
        resolveAttempt({ ok: true });
      };
      server.once('error', fail);
      server.once('listening', onListening);
      try {
        server.listen(endpoint);
      } catch (error) {
        fail(error);
      }
    });
    if (outcome.ok) {
      return {
        release: () =>
          new Promise<void>((resolveRelease) => {
            try {
              server.close(() => resolveRelease());
            } catch {
              resolveRelease();
            }
          }),
      };
    }
    if (outcome.code !== 'EADDRINUSE') {
      throw new ThreadOwnedStoreError(
        'storage_root_io_error',
        `thread write lock "${endpoint.replace(/\0/g, '')}" could not be acquired: ${errorMessage(outcome.error)}`,
      );
    }
    await sleep(delay);
    delay = Math.min(delay * 2, 25);
  }
}

/** 取得 Thread 写锁（供 Adapter 与文件 Adapter 专项测试使用）。 */
export async function acquireThreadWriteLock(
  rootDir: string,
  threadId: ThreadId,
): Promise<ThreadWriteLockHandle> {
  assertThreadId(threadId);
  return await acquireJsonlWriteLock(jsonlThreadStoreLayout(rootDir, threadId));
}

/** 计算 Thread 在 JSONL Adapter 下的物理布局；仅 Adapter 与文件适配器专项测试使用。 */
export function jsonlThreadStoreLayout(rootDir: string, threadId: ThreadId): JsonlThreadStoreLayout {
  const hash = createHash('sha256').update(threadId, 'utf8').digest('hex');
  const threadDir = join(rootDir, 'threads', `thread-${hash}`);
  return {
    threadDir,
    eventsFile: join(threadDir, EVENT_LOG_FILE),
    snapshotFile: join(threadDir, 'projection.json'),
  };
}

export interface JsonlThreadStoreAdapterOptions {
  readonly rootDir: string;
}

/** 当前 JSONL 物理 Adapter：唯一已实现的 `ThreadStoreAdapter`。 */
export class JsonlThreadStoreAdapter implements ThreadStoreAdapter {
  readonly rootDir: string;

  constructor(options: JsonlThreadStoreAdapterOptions) {
    const rootDir = options?.rootDir;
    if (typeof rootDir !== 'string' || rootDir.trim().length === 0) {
      throw new ThreadOwnedStoreError(
        'invalid_root_dir',
        'JsonlThreadStoreAdapter requires a non-empty rootDir',
      );
    }
    this.rootDir = rootDir;
  }

  async ensureStorageReady(): Promise<void> {
    await this.ensureRootFormat();
  }

  async readCommittedFacts(threadId: ThreadId): Promise<readonly EventEnvelope[]> {
    assertThreadId(threadId);
    const layout = jsonlThreadStoreLayout(this.rootDir, threadId);
    return await readCommittedFactsFromJsonl(threadId, layout);
  }

  /**
   * 事件日志只追加，因此 (mtimeMs, size) 是「事实日志变化 ⇒ 令牌变化」的充分版本；
   * 尚无事件文件的 Thread 返回固定令牌 `'missing'`（空事实集的一种版本）。
   * 其他 stat 失败原样抛出：不把环境错误伪装成「无变化」而让逻辑层命中陈旧缓存。
   */
  async committedFactsVersion(threadId: ThreadId): Promise<string | null> {
    assertThreadId(threadId);
    const layout = jsonlThreadStoreLayout(this.rootDir, threadId);
    return await fileVersionToken(layout.eventsFile);
  }

  /**
   * 投影快照文件的不透明版本令牌，用于复用已校验的恢复结果；缺失返回 `'missing'`。
   * 快照被外部改写、删除或重建都会改变令牌，从而强制逻辑层重新读取并校验。
   */
  async projectionSnapshotVersion(threadId: ThreadId): Promise<string | null> {
    assertThreadId(threadId);
    const layout = jsonlThreadStoreLayout(this.rootDir, threadId);
    return await fileVersionToken(layout.snapshotFile);
  }

  async appendCommittedFact(threadId: ThreadId, fact: EventEnvelope): Promise<boolean> {
    assertThreadId(threadId);
    const layout = jsonlThreadStoreLayout(this.rootDir, threadId);
    const position = fact?.position;
    if (!isPositiveSafeInteger(position)) {
      throw new ThreadOwnedStoreError('corrupted_ledger', 'fact position must be a positive safe integer', {
        threadId,
        reason: 'invalid_event',
      });
    }
    const lineBytes = Buffer.from(`${JSON.stringify(fact)}\n`, 'utf8');
    const lock = await acquireJsonlWriteLock(layout);
    try {
      return await appendToEventLog(layout, threadId, position, lineBytes);
    } finally {
      await lock.release();
    }
  }

  async readProjectionSnapshot(threadId: ThreadId): Promise<ThreadProjectionSnapshotLoad> {
    assertThreadId(threadId);
    const layout = jsonlThreadStoreLayout(this.rootDir, threadId);
    const result = await this.loadSnapshot(threadId, layout);
    if (result.status === 'missing') return { status: 'missing' };
    if (result.status === 'invalid') {
      return { status: 'invalid', reason: result.reason ?? 'snapshot is invalid' };
    }
    return { status: 'valid', snapshot: result.snapshot as ThreadProjectionSnapshot };
  }

  async writeProjectionSnapshot(
    threadId: ThreadId,
    snapshot: ThreadProjectionSnapshot,
  ): Promise<void> {
    assertThreadId(threadId);
    const layout = jsonlThreadStoreLayout(this.rootDir, threadId);
    const snapshotFile = buildSnapshotFile({ ...snapshot, threadId });
    await atomicWriteFile(layout.threadDir, layout.snapshotFile, JSON.stringify(snapshotFile, null, 2));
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

  private async loadSnapshot(
    threadId: ThreadId,
    layout: JsonlThreadStoreLayout,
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
    return {
      status: 'valid',
      snapshot: {
        threadId: validated.threadId,
        through: validated.through,
        prefixDigest: validated.prefixDigest,
        state: validated.state,
      },
    };
  }
}

export interface OpenJsonlThreadStoreOptions {
  readonly rootDir: string;
  readonly commitBarrier?: (
    phase: ThreadEventCommitPhase,
    context: ThreadEventCommitBarrierContext,
  ) => void | Promise<void>;
}

/** 方便入口：用 JSONL 物理 Adapter 构造逻辑 Thread Store。 */
export function openJsonlThreadStore(options: OpenJsonlThreadStoreOptions): ThreadEventStore {
  return new ThreadEventStore({
    adapter: new JsonlThreadStoreAdapter({ rootDir: options.rootDir }),
    ...(options.commitBarrier === undefined ? {} : { commitBarrier: options.commitBarrier }),
  });
}
