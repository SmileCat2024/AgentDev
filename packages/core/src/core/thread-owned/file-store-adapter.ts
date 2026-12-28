/**
 * Thread-Owned Persistence 0.3.0 当前目录文件物理 Adapter（WO-02 / WO-09 / WO-12）。
 *
 * 物理布局（仅本 Adapter 与文件 Adapter 专项测试需要知道）：
 *
 *   <rootDir>/
 *     storage-root.json
 *     threads/thread-<sha256(threadId)>/
 *       events/<position>.json
 *       projection.json
 *       tmp/
 *
 * 一次提交先把规范化事实写入临时文件并 fflush，再用原子硬链接发布到目标位置：
 * 链接成功即已提交，链接 EEXIST 表示同一位置已有胜者。该原语在 POSIX 与
 * Windows 上均由文件系统保证原子性，不需要跨进程锁，也不会留下半行或半提交
 * 事实。
 *
 * 投影快照 `projection.json` 只是缓存：它带格式版本（当前 4）、Thread 绑定、
 * 覆盖位置摘要与内容摘要。Adapter 只判定缓存自身的编码、摘要与 Thread 绑定；
 * 与权威事实前缀的一致性由逻辑层复核。
 *
 * 存储根格式代际（WO-09）：存储根下的 `storage-root.json` 只表达目录/文件
 * 布局格式，当前代际为 1。空根首次打开时幂等创建标记；未知代际、非法标记、
 * 无标记但已有数据的根显式拒绝，且拒绝路径不改写事件或快照。该拒绝规则留在
 * 本 Adapter 内，不扩散到逻辑事实契约。
 */

import { createHash, randomUUID } from 'crypto';
import { copyFile, link, mkdir, open, readFile, readdir, rename, unlink, writeFile } from 'fs/promises';
import { join } from 'path';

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

export interface FileThreadStoreLayout {
  readonly threadDir: string;
  readonly eventsDir: string;
  readonly tmpDir: string;
  readonly snapshotFile: string;
}

/** 存储根格式标记文件名（位于存储根，不进入任何 Thread 目录）。 */
export const THREAD_STORE_ROOT_MARKER_FILE = 'storage-root.json';
/** 当前 Thread-Owned 文件存储根格式代际（WO-15 恢复边界：输入块追加当前 Session）。 */
export const THREAD_STORE_ROOT_FORMAT_GENERATION = 4;
const ROOT_MARKER_KEYS = ['formatGeneration'] as const;
const ROOT_MARKER_KEY_PATTERN = /"formatGeneration"\s*:/g;
const ROOT_MARKER_TMP_PATTERN = /^\.storage-root\.json\.[0-9]+-[0-9a-f-]+\.tmp$/;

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
  layout: FileThreadStoreLayout,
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
  layout: FileThreadStoreLayout,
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

/** 计算 Thread 在文件 Adapter 下的物理布局；仅 Adapter 与文件适配器专项测试使用。 */
export function fileThreadStoreLayout(rootDir: string, threadId: ThreadId): FileThreadStoreLayout {
  const hash = createHash('sha256').update(threadId, 'utf8').digest('hex');
  const threadDir = join(rootDir, 'threads', `thread-${hash}`);
  return {
    threadDir,
    eventsDir: join(threadDir, 'events'),
    tmpDir: join(threadDir, 'tmp'),
    snapshotFile: join(threadDir, 'projection.json'),
  };
}

export interface FileThreadStoreAdapterOptions {
  readonly rootDir: string;
}

/** 当前目录文件物理 Adapter：唯一已实现的 `ThreadStoreAdapter`。 */
export class FileThreadStoreAdapter implements ThreadStoreAdapter {
  readonly rootDir: string;

  constructor(options: FileThreadStoreAdapterOptions) {
    const rootDir = options?.rootDir;
    if (typeof rootDir !== 'string' || rootDir.trim().length === 0) {
      throw new ThreadOwnedStoreError(
        'invalid_root_dir',
        'FileThreadStoreAdapter requires a non-empty rootDir',
      );
    }
    this.rootDir = rootDir;
  }

  async ensureStorageReady(): Promise<void> {
    await this.ensureRootFormat();
  }

  async readCommittedFacts(threadId: ThreadId): Promise<readonly EventEnvelope[]> {
    assertThreadId(threadId);
    const layout = fileThreadStoreLayout(this.rootDir, threadId);
    const entries = await listEventEntries(threadId, layout);
    const rawFacts: unknown[] = [];
    for (const entry of entries) {
      const buffer = await readFile(entry.filePath);
      rawFacts.push(parseStoredFact(buffer, threadId, `events/${entry.name}`));
    }
    return rawFacts as EventEnvelope[];
  }

  async appendCommittedFact(threadId: ThreadId, fact: EventEnvelope): Promise<boolean> {
    assertThreadId(threadId);
    const layout = fileThreadStoreLayout(this.rootDir, threadId);
    const position = fact?.position;
    if (!isPositiveSafeInteger(position)) {
      throw new ThreadOwnedStoreError('corrupted_ledger', 'fact position must be a positive safe integer', {
        threadId,
        reason: 'invalid_event',
      });
    }
    const factBytes = Buffer.from(JSON.stringify(fact), 'utf8');
    return publishEventFile(layout, position, factBytes);
  }

  async readProjectionSnapshot(threadId: ThreadId): Promise<ThreadProjectionSnapshotLoad> {
    assertThreadId(threadId);
    const layout = fileThreadStoreLayout(this.rootDir, threadId);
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
    const layout = fileThreadStoreLayout(this.rootDir, threadId);
    const snapshotFile = buildSnapshotFile({ ...snapshot, threadId });
    await atomicWriteFile(layout.tmpDir, layout.snapshotFile, JSON.stringify(snapshotFile, null, 2));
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
    layout: FileThreadStoreLayout,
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

export interface OpenFileThreadStoreOptions {
  readonly rootDir: string;
  readonly commitBarrier?: (
    phase: ThreadEventCommitPhase,
    context: ThreadEventCommitBarrierContext,
  ) => void | Promise<void>;
}

/** 方便入口：用当前目录文件 Adapter 构造逻辑 Thread Store。 */
export function openFileThreadStore(options: OpenFileThreadStoreOptions): ThreadEventStore {
  return new ThreadEventStore({
    adapter: new FileThreadStoreAdapter({ rootDir: options.rootDir }),
    ...(options.commitBarrier === undefined ? {} : { commitBarrier: options.commitBarrier }),
  });
}
