/**
 * Thread-Owned Persistence 0.3.0 不可变消息块与 Session 编排读取面（WO-14）。
 *
 * 账本是唯一持久状态：
 * - `block.committed` 固定块身份、来源、正文，并追加到当前 Session 的有序引用尾部；
 * - 接续在 `session.successor.ready` 确认方案，在 `thread.head.advanced` 原子发布
 *   新块、整份初始有序引用与新 head；
 * - 同一 Session 内只追加，旧代永不变化；接续可自由选择、重排、省略旧块。
 * 不存在全局退役编辑语义，也不独立持久化 surface。
 */

import {
  ThreadOwnedValidationError,
  cloneJsonValue,
  resolveSessionArrangementBlockIds,
  scanCommittedPrefix,
  validateBlockToolStructure,
} from './contract.js';
import type { ThreadEventFoldState } from './contract.js';
import type { Message } from '../types.js';
import type {
  BlockMessage,
  ContextBlock,
  ContextBlockProjection,
  ContextBlockRole,
  EventEnvelope,
  SessionContextSurface,
  SessionContextSurfaceEntry,
  SessionId,
  ThreadId,
} from './types.js';

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function assertPrefixBound(ledger: readonly EventEnvelope[], prefix: number): void {
  if (!Array.isArray(ledger)) {
    throw new ThreadOwnedValidationError('invalid_event', 'ledger must be an array');
  }
  if (!isNonNegativeInteger(prefix) || prefix > ledger.length) {
    throw new ThreadOwnedValidationError(
      'invalid_event',
      `context prefix must be an integer in 0..${ledger.length}`,
    );
  }
}

function deepFreeze<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    return Object.freeze(value);
  }
  if (typeof value === 'object' && value !== null) {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    return Object.freeze(value);
  }
  return value;
}

/** 读取面克隆块正文：调用方修改读回对象不能改变账本事实。 */
function cloneBlockMessage(message: BlockMessage): BlockMessage {
  const cloned = cloneJsonValue(message);
  if (!cloned.ok) {
    throw new ThreadOwnedValidationError(
      'invalid_event',
      `stored block message is not valid JSON: ${cloned.message}`,
    );
  }
  return deepFreeze(cloned.value) as BlockMessage;
}

function freezeDerivedFrom(derivedFrom: readonly string[]): readonly string[] {
  return Object.freeze([...derivedFrom]);
}

function cloneBlock(
  state: ThreadEventFoldState,
  threadId: ThreadId,
  blockId: string,
): ContextBlock {
  const block = state.contextBlocksById.get(blockId);
  if (!block) {
    throw new ThreadOwnedValidationError(
      'block_not_found',
      `session arrangement references missing block "${blockId}"`,
    );
  }
  return Object.freeze({
    blockId: block.blockId,
    threadId,
    sourceSessionId: block.sourceSessionId,
    producer: block.producer,
    kind: block.kind,
    derivedFrom: freezeDerivedFrom(block.derivedFrom),
    message: cloneBlockMessage(block.message),
  });
}

/** 逻辑 role 映射（仅兼容旧调用方；surface 条目角色以消息正文 role 为准）。 */
export function projectContextBlockRole(kind: string): ContextBlockRole {
  if (kind === 'system' || kind === 'summary' || kind === 'replacement') {
    return 'system';
  }
  if (kind === 'tool') {
    return 'tool';
  }
  if (kind === 'assistant' || kind === 'model-output') {
    return 'assistant';
  }
  return 'user';
}

function blocksForSession(
  state: ThreadEventFoldState,
  threadId: ThreadId,
  sessionId: SessionId,
  prefix: number,
): readonly ContextBlock[] {
  const ids = resolveSessionArrangementBlockIds(state, sessionId, prefix);
  if (ids === null) {
    throw new ThreadOwnedValidationError(
      'invalid_event',
      `session "${sessionId}" has no arrangement at prefix ${prefix}`,
    );
  }
  return Object.freeze(ids.map((blockId) => cloneBlock(state, threadId, blockId)));
}

function buildSessionSurface(
  state: ThreadEventFoldState,
  threadId: ThreadId,
  sessionId: SessionId,
  prefix: number,
): SessionContextSurface {
  const blocks = blocksForSession(state, threadId, sessionId, prefix);
  const entries: SessionContextSurfaceEntry[] = blocks.map((block) =>
    Object.freeze({
      blockId: block.blockId,
      role: block.message.role,
      kind: block.kind,
      sourceSessionId: block.sourceSessionId,
      producer: block.producer,
      derivedFrom: freezeDerivedFrom(block.derivedFrom),
      message: block.message,
    }),
  );
  return Object.freeze({
    threadId,
    sessionId,
    prefix,
    orderedBlockIds: Object.freeze(blocks.map((block) => block.blockId)),
    entries: Object.freeze(entries),
  });
}

/**
 * 从任意前缀重建该前缀 head Session 的有序正文序列。
 * 只校验并读取 `ledger[0..prefix)`；前缀之外的事实不参与结果。
 */
export function rebuildSurface(
  ledger: readonly EventEnvelope[],
  prefix: number,
): readonly ContextBlock[] {
  if (prefix === 0) return Object.freeze([]);
  assertPrefixBound(ledger, prefix);
  const slice = ledger.slice(0, prefix);
  const scan = scanCommittedPrefix(slice);
  if (!scan.ok) {
    throw new ThreadOwnedValidationError(scan.reason, scan.message);
  }
  return blocksForSession(scan.state, scan.threadId, scan.state.headSessionId, prefix);
}

/** 全部已提交块（含不可变正文与来源）与当前 head surface 的读取面。 */
export function projectContextBlocks(
  prefix: readonly EventEnvelope[],
): ContextBlockProjection {
  const scan = scanCommittedPrefix(prefix);
  if (!scan.ok) {
    throw new ThreadOwnedValidationError(scan.reason, scan.message);
  }
  const blocks = Object.freeze(
    scan.state.contextBlocks.map((block) => cloneBlock(scan.state, scan.threadId, block.blockId)),
  );
  return Object.freeze({
    threadId: scan.threadId,
    through: prefix.length,
    blocks,
    surface: blocksForSession(
      scan.state,
      scan.threadId,
      scan.state.headSessionId,
      prefix.length,
    ),
  });
}

/**
 * 从任意前缀重建 head Session 的 context surface。
 * 只校验并读取 `ledger[0..prefix)`；前缀之外的事实不参与结果。
 */
export function rebuildSessionSurface(
  ledger: readonly EventEnvelope[],
  prefix: number,
): SessionContextSurface {
  assertPrefixBound(ledger, prefix);
  const slice = ledger.slice(0, prefix);
  const scan = scanCommittedPrefix(slice);
  if (!scan.ok) {
    throw new ThreadOwnedValidationError(scan.reason, scan.message);
  }
  return buildSessionSurface(scan.state, scan.threadId, scan.state.headSessionId, prefix);
}

/**
 * 按指定 Session 在某个前缀处重建有序正文序列（可读取已离开的旧代历史）。
 */
export function rebuildSessionSurfaceFor(
  ledger: readonly EventEnvelope[],
  sessionId: SessionId,
  prefix: number,
): SessionContextSurface {
  assertPrefixBound(ledger, prefix);
  const slice = ledger.slice(0, prefix);
  const scan = scanCommittedPrefix(slice);
  if (!scan.ok) {
    throw new ThreadOwnedValidationError(scan.reason, scan.message);
  }
  return buildSessionSurface(scan.state, scan.threadId, sessionId, prefix);
}

/** 已提交前缀的当前 head 或指定 Session surface。 */
export function projectSessionSurface(
  prefix: readonly EventEnvelope[],
  options: { readonly sessionId?: SessionId } = {},
): SessionContextSurface {
  const scan = scanCommittedPrefix(prefix);
  if (!scan.ok) {
    throw new ThreadOwnedValidationError(scan.reason, scan.message);
  }
  const sessionId = options.sessionId ?? scan.state.headSessionId;
  return buildSessionSurface(scan.state, scan.threadId, sessionId, prefix.length);
}

export interface CompileSessionMessagesOptions {
  /** 活动阶段允许未闭合工具尾部；模型请求编译必须保持关闭（默认 false）。 */
  readonly allowOpenToolTail?: boolean;
}

/**
 * 将单个不可变块正文编译为模型调用入口使用的独立 Message 对象。
 * 返回深拷贝，调用方/适配器修改不会反向改写账本事实；保留结构化内容与多模态引用。
 */
export function compileBlockMessage(message: BlockMessage): Message {
  const cloned = cloneJsonValue(message);
  if (!cloned.ok) {
    throw new ThreadOwnedValidationError(
      'invalid_event',
      `block message cannot be compiled: ${cloned.message}`,
    );
  }
  return cloned.value as unknown as Message;
}

/**
 * 按指定 Session 与已提交前缀编译模型请求消息序列。
 *
 * 默认要求工具调用/结果结构闭合；存在未闭合调用时显式拒绝，不能把非法组合
 * 发给模型。活动阶段读取工作副本可使用 `allowOpenToolTail: true`。
 */
export function compileSessionMessages(
  ledger: readonly EventEnvelope[],
  sessionId: SessionId,
  prefix: number,
  options: CompileSessionMessagesOptions = {},
): Message[] {
  const surface = rebuildSessionSurfaceFor(ledger, sessionId, prefix);
  if (!options.allowOpenToolTail) {
    const toolError = validateBlockToolStructure(
      surface.entries.map((entry) => entry.message),
      false,
    );
    if (toolError !== null) {
      throw new ThreadOwnedValidationError(
        'block_tool_structure_invalid',
        `session "${sessionId}" at prefix ${prefix} cannot be compiled: ${toolError}`,
      );
    }
  }
  return surface.entries.map((entry) => compileBlockMessage(entry.message));
}
