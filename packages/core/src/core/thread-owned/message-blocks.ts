/**
 * Thread-Owned Persistence 0.3.0 消息块逻辑契约与 Session surface（WO-10）。
 *
 * 账本是唯一持久状态：`block.committed` 固定 block 身份与 derivedFrom，
 * `block.retired` 只派生状态；Session surface 由重建器从前缀事实导出，
 * 不是独立存储。重建器只读取给定前缀，不读取任何前缀之外的事实。
 */

import { ThreadOwnedValidationError, scanCommittedPrefix } from './contract.js';
import type {
  ContextBlock,
  ContextBlockProjection,
  ContextBlockRole,
  EventEnvelope,
  SessionContextSurface,
  SessionContextSurfaceEntry,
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

function freezeDerivedFrom(derivedFrom: readonly string[]): readonly string[] {
  return Object.freeze([...derivedFrom]);
}

function freezeBlock(block: ContextBlock): ContextBlock {
  return Object.freeze({
    blockId: block.blockId,
    threadId: block.threadId,
    sourceSessionId: block.sourceSessionId,
    producer: block.producer,
    kind: block.kind,
    derivedFrom: freezeDerivedFrom(block.derivedFrom),
    status: block.status,
  });
}

/** 逻辑 role 投影：供应商编译层只消费该投影，不反向泄漏供应商 block 结构。 */
export function projectContextBlockRole(kind: string): ContextBlockRole {
  if (kind === 'system' || kind === 'summary' || kind === 'replacement') {
    return 'system';
  }
  if (kind === 'tool' || kind === 'folded') {
    return 'tool';
  }
  if (kind === 'assistant' || kind === 'model-output') {
    return 'assistant';
  }
  return 'user';
}

/**
 * 消息块重建器（TLA `Rebuild(xs, n)` 对应）：
 * 返回前缀内已提交且在该前缀内未退役的 block，按提交顺序。
 * 只读取 `ledger[0..prefix)`，不读取任何前缀之外的事实。
 */
export function rebuildSurface(
  ledger: readonly EventEnvelope[],
  prefix: number,
): readonly ContextBlock[] {
  assertPrefixBound(ledger, prefix);
  const committed: ContextBlock[] = [];
  const retired = new Set<string>();
  for (let index = 0; index < prefix; index++) {
    const fact = ledger[index];
    if (!fact) continue;
    if (fact.kind === 'block.committed') {
      const payload = fact.payload;
      committed.push({
        blockId: payload.blockId,
        threadId: fact.threadId,
        sourceSessionId: payload.sourceSessionId,
        producer: payload.producer,
        kind: payload.kind,
        derivedFrom: payload.derivedFrom,
        status: 'retained',
      });
    } else if (fact.kind === 'block.retired') {
      retired.add(fact.payload.blockId);
    }
  }
  return Object.freeze(
    committed
      .filter((block) => !retired.has(block.blockId))
      .map((block) => freezeBlock(block)),
  );
}

/** 全部已提交块（含派生状态）与当前 surface 的读取面；从已提交前缀重建。 */
export function projectContextBlocks(
  prefix: readonly EventEnvelope[],
): ContextBlockProjection {
  const scan = scanCommittedPrefix(prefix);
  if (!scan.ok) {
    throw new ThreadOwnedValidationError(scan.reason, scan.message);
  }
  const blocks = scan.state.contextBlocks.map((block) =>
    freezeBlock({
      blockId: block.blockId,
      threadId: scan.threadId,
      sourceSessionId: block.sourceSessionId,
      producer: block.producer,
      kind: block.kind,
      derivedFrom: block.derivedFrom,
      status: block.status,
    }),
  );
  return Object.freeze({
    threadId: scan.threadId,
    through: prefix.length,
    blocks: Object.freeze(blocks),
    surface: rebuildSurface(prefix, prefix.length),
  });
}

function buildSessionSurface(
  threadId: ThreadId,
  sessionId: string,
  ledger: readonly EventEnvelope[],
  prefix: number,
): SessionContextSurface {
  const blocks = rebuildSurface(ledger, prefix);
  const entries: SessionContextSurfaceEntry[] = blocks.map((block) =>
    Object.freeze({
      blockId: block.blockId,
      role: projectContextBlockRole(block.kind),
      kind: block.kind,
      sourceSessionId: block.sourceSessionId,
      producer: block.producer,
      derivedFrom: freezeDerivedFrom(block.derivedFrom),
      status: block.status,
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
  return buildSessionSurface(scan.threadId, scan.state.headSessionId, ledger, prefix);
}

/** 已提交前缀的当前 Session surface。 */
export function projectSessionSurface(
  prefix: readonly EventEnvelope[],
): SessionContextSurface {
  const scan = scanCommittedPrefix(prefix);
  if (!scan.ok) {
    throw new ThreadOwnedValidationError(scan.reason, scan.message);
  }
  return buildSessionSurface(scan.threadId, scan.state.headSessionId, prefix, prefix.length);
}
