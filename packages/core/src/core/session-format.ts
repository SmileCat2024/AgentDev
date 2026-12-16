/**
 * 会话快照格式 2.2 编解码。
 *
 * 2.2 在 2.1（v2 schema + 紧凑序列化）之上，把快照内四类冗余从落盘形态中移除：
 * 1. enrichedMessages 与 messages 的第二份消息：能按顺序对齐的条目只落
 *    「对应下标 + 差异字段」（新键 enrichedMessagesDelta），对不上的原样落盘。
 *    不复用 enrichedMessages 键装链接结构——旧版本代码读到缺键会按 messages
 *    补建（消息内容不丢），键还在但内容变成链接对象则会被当成消息。
 * 2. 助手消息里 reasoning 与 thinkingBlocks 各段文本拼接完全相等时只留
 *    thinkingBlocks（含 per-block signature，是更完整的一份，且是 LLM wire
 *    重放所需）；reasoning 由拼接精确重建。原本就没有 reasoning 的消息以
 *    reasoning: null 哨兵标记，避免解码端误重建。
 * 3. 版本 1 的 legacy-full-snapshot 回退条目由迁移脚本按加载期同一规则转换
 *    （convertLegacyRollbackEntry），可转换的落成 context-boundary。
 * 4. 缩进空白由紧凑序列化解决（2.1 起，FileSessionStore 落盘路径）。
 *
 * 约束：
 * - encode/decode 均为纯函数：不读时钟、不用随机，同一输入多次编码结果相同。
 * - 不改 Context.toJSON / Context.restore 的内存形态；解码产物即现行内存形状。
 * - 一个会话文件自包含：所有引用都指向同文件内的 messages，不跨文件。
 * - 读取端对版本 1 / 2 / 2.1 保持原行为：文件里没有 enrichedMessagesDelta
 *   键时 decode 原样返回，不做任何重建。
 */

import type {
  AgentSessionSnapshot,
  AgentRuntimeSnapshot,
  IncrementalCallRollbackSnapshot,
  LegacyCallRollbackSnapshot,
  RuntimeStateWithoutContext,
} from './session-store.js';
import type { ContextSnapshot } from './context.js';

/** 2.2 落盘格式版本号。唯一权威盖戳点在 encodeSessionSnapshotDetailed。 */
export const SESSION_SNAPSHOT_FORMAT_VERSION = 2.2;

/** enrichedMessages 差量在 2.2 文件中的键名。 */
const ENRICHED_DELTA_KEY = 'enrichedMessagesDelta';

type PlainObject = Record<string, unknown>;

/** 把消息里 thinkingBlocks 各段文本拼接成一份 reasoning（与审计口径一致）。 */
function joinThinking(blocks: unknown): string {
  if (!Array.isArray(blocks)) return '';
  let out = '';
  for (const block of blocks) {
    out += block && typeof block === 'object' && typeof (block as PlainObject).thinking === 'string'
      ? ((block as PlainObject).thinking as string)
      : '';
  }
  return out;
}

/** 是否适用思考文本编码（有非空 thinkingBlocks 才有必要区分哨兵与重建）。 */
function hasThinkingBlocks(message: PlainObject): boolean {
  return Array.isArray(message.thinkingBlocks) && message.thinkingBlocks.length > 0;
}

/**
 * 按 JSON 语义规范化一个值：undefined 键剔除、undefined 数组元素转 null、
 * 非 null/undefined 对象与数组递归。等价于 JSON.parse(JSON.stringify(v))
 * 的键序保持版本，但不经字符串序列化。
 */
function canonicalizeValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  const out: PlainObject = {};
  for (const [key, val] of Object.entries(value as PlainObject)) {
    if (val === undefined) continue;
    out[key] = canonicalizeValue(val);
  }
  return out;
}

/**
 * 消息对象的落盘规范化：剔除 undefined 值键（JSON 语义），并施加思考文本编码。
 * - reasoning === joinThinking(thinkingBlocks) → 丢 reasoning（解码重建）
 * - 本来就没有 reasoning → 写 reasoning: null 哨兵（解码端据以区分，不重建）
 */
function canonicalizeMessage(message: unknown): PlainObject {
  const source = (message ?? {}) as PlainObject;
  const out: PlainObject = {};
  for (const [key, val] of Object.entries(source)) {
    if (val === undefined) continue;
    out[key] = val;
  }
  if (hasThinkingBlocks(out)) {
    if (typeof out.reasoning === 'string') {
      if (out.reasoning === joinThinking(out.thinkingBlocks)) delete out.reasoning;
    } else if (!('reasoning' in out)) {
      out.reasoning = null;
    }
  }
  return out;
}

/** 解码端思考文本还原：哨兵剥离 + 由 thinkingBlocks 精确重建 reasoning。 */
function restoreThinking(message: unknown): void {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return;
  const msg = message as PlainObject;
  if (!hasThinkingBlocks(msg)) return;
  if (msg.reasoning === null) {
    delete msg.reasoning;
  } else if (!('reasoning' in msg)) {
    msg.reasoning = joinThinking(msg.thinkingBlocks);
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const aKeys = Object.keys(a as PlainObject);
  const bKeys = Object.keys(b as PlainObject);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!deepEqual((a as PlainObject)[key], (b as PlainObject)[key])) return false;
  }
  return true;
}

/** 双 FNV-1a 64 位内容指纹（十六进制）。仅用于分组候选，正确性由 === 终验保证。 */
function contentFingerprint(content: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ content.length;
  for (let i = 0; i < content.length; i++) {
    const c = content.charCodeAt(i);
    h1 = (h1 ^ c) >>> 0;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 = (h2 ^ ((c << 3) | (i & 7))) >>> 0;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16)}${h2.toString(16)}`;
}

/** 对齐身份键：role + toolCallId + content 长度 + 内容指纹。 */
function alignmentKey(role: unknown, toolCallId: unknown, content: unknown): string {
  const contentText = typeof content === 'string' ? content : String(content ?? '');
  return `${String(role)}\u001F${toolCallId == null ? '' : String(toolCallId)}\u001F${contentText.length}\u001F${contentFingerprint(contentText)}`;
}

interface EnrichedMessagesDelta {
  /** [enriched 下标, messages 下标, 差异新增/不同字段, 第一份有而本条没有的字段] */
  refs: Array<[number, number, PlainObject | null, string[] | null]>;
  /** 对不上的条目：[enriched 下标, 原样规范化条目] */
  fulls: Array<[number, PlainObject]>;
  /** 原快照是否携带 enrichedMessages 键（解码端据以还原「存在 vs 缺失」）。 */
  present: boolean;
}

/**
 * 在 messages 里为一条 enriched 条目找对应下标：按顺序贪心对齐（下标严格
 * 递增），身份键走哈希索引，候选以内容 === 终验。找不到返回 -1。
 */
function findAlignmentIndex(
  index: Map<string, number[]>,
  messages: PlainObject[],
  entry: PlainObject,
  cursor: number,
): number {
  const key = alignmentKey(entry.role, entry.toolCallId, entry.content);
  const candidates = index.get(key);
  if (!candidates) return -1;
  // candidates 按构建顺序天然递增；二分找第一个 >= cursor 的候选。
  let lo = 0;
  let hi = candidates.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (candidates[mid] < cursor) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i < candidates.length; i++) {
    const j = candidates[i];
    const candidate = messages[j];
    if (
      candidate.role === entry.role
      && (candidate.toolCallId ?? null) === (entry.toolCallId ?? null)
      && candidate.content === entry.content
    ) {
      return j;
    }
  }
  return -1;
}

/** 差量：本条相对对应条目多出/值不同的字段（set），以及反向缺失的字段（unset）。 */
function diffAgainstMessage(entry: PlainObject, base: PlainObject): [PlainObject | null, string[] | null] {
  const set: PlainObject = {};
  const unset: string[] = [];
  for (const key of Object.keys(entry)) {
    const inBase = Object.prototype.hasOwnProperty.call(base, key);
    if (!inBase || !deepEqual(entry[key], base[key])) set[key] = entry[key];
  }
  for (const key of Object.keys(base)) {
    if (!Object.prototype.hasOwnProperty.call(entry, key)) unset.push(key);
  }
  return [Object.keys(set).length > 0 ? set : null, unset.length > 0 ? unset : null];
}

export interface EncodeContextStats {
  /** 按对应下标落盘的第二份条目数 */
  matchedEnrichedMessages: number;
  /** 原样落盘（对不上）的第二份条目数 */
  verbatimEnrichedMessages: number;
  /** 去掉了一份的思考文本条数（reasoning === 拼接结果） */
  droppedReasoningMessages: number;
}

function encodeContext(context: unknown, stats: EncodeContextStats | null): unknown {
  if (!context || typeof context !== 'object') return context;
  const source = context as ContextSnapshot & PlainObject;

  const countDropped = (message: unknown): void => {
    const msg = (message ?? {}) as PlainObject;
    if (hasThinkingBlocks(msg) && typeof msg.reasoning === 'string'
      && msg.reasoning === joinThinking(msg.thinkingBlocks)) {
      if (stats) stats.droppedReasoningMessages += 1;
    }
  };

  const messages = Array.isArray(source.messages)
    ? source.messages.map((m) => {
      countDropped(m);
      return canonicalizeMessage(m);
    })
    : source.messages;

  let delta: EnrichedMessagesDelta;
  if (Array.isArray(source.enrichedMessages)) {
    const index = new Map<string, number[]>();
    if (Array.isArray(messages)) {
      messages.forEach((message, messageIndex) => {
        const key = alignmentKey(message.role, message.toolCallId, message.content);
        const bucket = index.get(key);
        if (bucket) bucket.push(messageIndex);
        else index.set(key, [messageIndex]);
      });
    }
    const refs: EnrichedMessagesDelta['refs'] = [];
    const fulls: EnrichedMessagesDelta['fulls'] = [];
    let cursor = 0;
    for (let i = 0; i < source.enrichedMessages.length; i++) {
      countDropped(source.enrichedMessages[i]);
      const entry = canonicalizeMessage(source.enrichedMessages[i]);
      const matchedAt = findAlignmentIndex(index, messages, entry, cursor);
      if (matchedAt >= 0) {
        cursor = matchedAt + 1;
        const [set, unset] = diffAgainstMessage(entry, messages[matchedAt]);
        refs.push([i, matchedAt, set, unset]);
        if (stats) stats.matchedEnrichedMessages += 1;
      } else {
        fulls.push([i, entry]);
        if (stats) stats.verbatimEnrichedMessages += 1;
      }
    }
    delta = { refs, fulls, present: true };
  } else {
    delta = { refs: [], fulls: [], present: false };
  }

  const tombstones = Array.isArray(source.tombstones)
    ? source.tombstones.map((t) => {
      const entry = { ...(t as unknown as PlainObject) };
      if (Array.isArray(entry.removedMessages)) entry.removedMessages = entry.removedMessages.map(canonicalizeMessage);
      if (Array.isArray(entry.removedEnrichedMessages)) entry.removedEnrichedMessages = entry.removedEnrichedMessages.map(canonicalizeMessage);
      return entry;
    })
    : source.tombstones;

  const out: PlainObject = { ...source, messages, tombstones };
  delete out.enrichedMessages;
  out[ENRICHED_DELTA_KEY] = delta;
  return out;
}

function decodeContext(context: unknown): unknown {
  if (!context || typeof context !== 'object') return context;
  const source = context as PlainObject;
  const delta = source[ENRICHED_DELTA_KEY] as EnrichedMessagesDelta | undefined;
  if (!delta || typeof delta !== 'object') return source;

  const messages = Array.isArray(source.messages) ? source.messages : [];
  const byIndex = new Map<number, PlainObject>();
  for (const ref of delta.refs ?? []) {
    const [enrichedIndex, messageIndex, set, unset] = ref;
    const base = messages[messageIndex];
    const entry: PlainObject = base && typeof base === 'object' ? { ...(base as PlainObject) } : {};
    if (set) {
      for (const key of Object.keys(set)) entry[key] = canonicalizeValue(set[key]);
    }
    if (unset) {
      for (const key of unset) delete entry[key];
    }
    // 深拷贝隔离：重建条目不得与 messages 共享嵌套引用（与 JSON.parse 产出的
    // 独立对象语义一致，避免运行期原地改动一侧波及另一侧）。
    byIndex.set(enrichedIndex, canonicalizeValue(entry) as PlainObject);
  }
  for (const full of delta.fulls ?? []) {
    const [enrichedIndex, entry] = full;
    byIndex.set(enrichedIndex, canonicalizeValue(entry) as PlainObject);
  }

  const out: PlainObject = { ...source };
  delete out[ENRICHED_DELTA_KEY];
  if (delta.present) {
    const enriched: PlainObject[] = [];
    for (const [, entry] of [...byIndex.entries()].sort((a, b) => a[0] - b[0])) enriched.push(entry);
    out.enrichedMessages = enriched;
  }

  // 思考文本还原放在组装完成后统一做：refs 条目经差量继承/覆盖后与 messages
  // 条目走同一套规则（哨兵剥离、缺失重建）。
  const restoreAll = (list: unknown): void => {
    if (Array.isArray(list)) for (const message of list) restoreThinking(message);
  };
  restoreAll(out.messages);
  restoreAll(out.enrichedMessages);
  if (Array.isArray(out.tombstones)) {
    for (const tombstone of out.tombstones as PlainObject[]) {
      restoreAll(tombstone?.removedMessages);
      restoreAll(tombstone?.removedEnrichedMessages);
    }
  }
  return out;
}

function decodeRuntime(runtime: unknown): unknown {
  if (!runtime || typeof runtime !== 'object') return runtime;
  const out = { ...(runtime as PlainObject) };
  if (out.context) out.context = decodeContext(out.context);
  return out;
}

/**
 * 编码：内存形态快照 → 2.2 落盘形态。纯函数，不改动输入。
 * 覆盖三处嵌入 context：runtime.context、回退条目的 runtime.context、
 * namedCheckpoints 各项的 runtime.context（按条目是否带 runtime.context
 * 分派，不看 kind——无 kind 的 v1 条目同样被编码）。
 * 输出统一盖 version = SESSION_SNAPSHOT_FORMAT_VERSION：凡经编码器写出的
 * 文件必然是 2.2 形状，标签与内容相符。
 */
export function encodeSessionSnapshot(snapshot: AgentSessionSnapshot): AgentSessionSnapshot {
  return encodeSessionSnapshotDetailed(snapshot).snapshot;
}

/** 同 encodeSessionSnapshot，附带结构性计数（迁移脚本汇总用）。 */
export function encodeSessionSnapshotDetailed(snapshot: AgentSessionSnapshot): {
  snapshot: AgentSessionSnapshot;
  stats: EncodeContextStats;
} {
  const stats: EncodeContextStats = { matchedEnrichedMessages: 0, verbatimEnrichedMessages: 0, droppedReasoningMessages: 0 };
  if (!snapshot || typeof snapshot !== 'object') return { snapshot, stats };
  const source = snapshot as AgentSessionSnapshot & PlainObject;
  const out: PlainObject = { ...source, version: SESSION_SNAPSHOT_FORMAT_VERSION };
  if (source.runtime) {
    const runtime = source.runtime as AgentRuntimeSnapshot & PlainObject;
    out.runtime = { ...runtime, context: encodeContext(runtime.context, stats) };
  }
  if (Array.isArray(source.rollbackHistory)) {
    out.rollbackHistory = source.rollbackHistory.map((entry) => {
      const runtime = (entry as LegacyCallRollbackSnapshot).runtime;
      // 按 runtime.context 形态分派：有 runtime（无论有无 kind）就编码其
      // context；context-boundary 条目没有 runtime，原样通过。
      if (runtime) {
        return { ...(entry as unknown as PlainObject), runtime: { ...runtime, context: encodeContext(runtime.context, stats) } };
      }
      return entry;
    });
  }
  if (Array.isArray(source.namedCheckpoints)) {
    out.namedCheckpoints = source.namedCheckpoints.map((cp) => (
      cp?.runtime
        ? { ...(cp as unknown as PlainObject), runtime: { ...cp.runtime, context: encodeContext(cp.runtime.context, stats) } }
        : cp
    ));
  }
  return { snapshot: out as unknown as AgentSessionSnapshot, stats };
}

/**
 * 解码：2.2 落盘形态 → 内存形态。按 runtime.context 是否带差量键分派（不看
 * kind）：带键的条目展开重建，无差量键的条目（版本 1 / 2 / 2.1 文件的全部
 * 条目）原样返回，行为与旧加载路径完全一致。
 */
export function decodeSessionSnapshot(parsed: unknown): AgentSessionSnapshot {
  if (!parsed || typeof parsed !== 'object') return parsed as AgentSessionSnapshot;
  const source = parsed as PlainObject;
  const out: PlainObject = { ...source };
  if (source.runtime) out.runtime = decodeRuntime(source.runtime);
  if (Array.isArray(source.rollbackHistory)) {
    out.rollbackHistory = (source.rollbackHistory as PlainObject[]).map((entry) => (
      entry?.runtime
        ? { ...entry, runtime: decodeRuntime(entry.runtime) }
        : entry
    ));
  }
  if (Array.isArray(source.namedCheckpoints)) {
    out.namedCheckpoints = (source.namedCheckpoints as PlainObject[]).map((cp) => (
      cp?.runtime ? { ...cp, runtime: decodeRuntime(cp.runtime) } : cp
    ));
  }
  return out as unknown as AgentSessionSnapshot;
}

/** 加载期旧回退条目转换的当前上下文锚（长度 + generation）。 */
export interface RollbackConversionAnchor {
  messagesLength: number;
  generation: number;
}

/**
 * 把反序列化的 checkpoint entry 归一化为 v2 union 格式（加载期与迁移脚本共用）。
 *
 * - 有 kind 字段 → 已是 v2 格式，原样返回
 * - 无 kind 但有 runtime → v1 格式：runtime.context.messages 长度是当前消息
 *   前缀（长度不超前）时转 context-boundary；否则保留 legacy-full-snapshot
 *
 * @param current 当前上下文锚；实时路径传活跃 Context 的长度与 generation，
 *                脚本路径传同文件主 runtime.context 的长度与 generation
 *                （generation 缺失的历史文件传 1，与 Context.restore 对
 *                无 generation 快照的取值一致）。
 */
export function convertLegacyRollbackEntry(
  entry: Record<string, unknown>,
  current: RollbackConversionAnchor | null,
): IncrementalCallRollbackSnapshot | LegacyCallRollbackSnapshot {
  if (entry.kind === 'context-boundary' || entry.kind === 'legacy-full-snapshot') {
    return entry as unknown as IncrementalCallRollbackSnapshot | LegacyCallRollbackSnapshot;
  }

  // v1 格式：{ callIndex, draftInput, runtime }
  const callIndex = typeof entry.callIndex === 'number' ? entry.callIndex : -1;
  const draftInput = typeof entry.draftInput === 'string' ? entry.draftInput : '';
  const runtime = entry.runtime as AgentRuntimeSnapshot | undefined;

  if (!runtime) {
    return {
      kind: 'legacy-full-snapshot',
      callIndex,
      draftInput,
      runtime: { initialized: false, callIndex, context: undefined, featureStates: [] },
      legacyReason: 'v1 entry missing runtime',
    };
  }

  const context = runtime.context as (ContextSnapshot & PlainObject) | undefined;
  const cpMessages = context?.messages;
  if (current && context && Array.isArray(cpMessages) && cpMessages.length <= current.messagesLength) {
    const enrichedLen = Array.isArray(context.enrichedMessages)
      ? context.enrichedMessages.length
      : cpMessages.length;
    const runtimeState: RuntimeStateWithoutContext = {
      initialized: runtime.initialized,
      callIndex: runtime.callIndex,
      featureStates: runtime.featureStates ?? [],
      ...(runtime.usageStats ? { usageStats: runtime.usageStats } : {}),
      ...(runtime.seedInjection ? { seedInjection: runtime.seedInjection } : {}),
    };
    return {
      kind: 'context-boundary',
      callIndex,
      draftInput,
      contextBoundary: {
        messagesLength: cpMessages.length,
        enrichedMessagesLength: enrichedLen,
        sequence: context.sequence ?? enrichedLen,
        generation: current.generation,
      },
      runtimeState,
    };
  }

  return {
    kind: 'legacy-full-snapshot',
    callIndex,
    draftInput,
    runtime,
    legacyReason: 'v1 checkpoint not a prefix of current context',
  };
}
