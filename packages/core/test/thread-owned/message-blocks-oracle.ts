/**
 * WO-10 消息块独立参考判据：不调用生产折叠、提交或重建实现。
 *
 * 判据直接扫描已提交事实数组，给出：
 * - StableIdentity：同一 blockId 至多一条 commit；
 * - OriginAcyclic：derivedFrom 只引用更早提交的 block；
 * - DecisionReconstructible：每条决策前缀内已提交且未退役的 block 集合
 *   非空，且与传入重建器的输出（按提交顺序）完全一致。
 */

import type {
  ContextBlock,
  EventEnvelope,
  SessionId,
  ThreadId,
} from '../../src/core/thread-owned/index.js';

export interface IndependentBlock {
  readonly blockId: string;
  readonly threadId: ThreadId;
  readonly sourceSessionId: SessionId;
  readonly producer: string;
  readonly kind: string;
  readonly derivedFrom: readonly string[];
}

/** 独立从前缀事实写出“决策时可见集合”：前缀内已提交且未在前缀内退役。 */
export function independentSurface(
  ledger: readonly EventEnvelope[],
  prefix: number,
): readonly IndependentBlock[] {
  if (!Number.isSafeInteger(prefix) || prefix < 0 || prefix > ledger.length) {
    throw new Error(`independentSurface prefix ${prefix} is out of bounds for ${ledger.length}`);
  }
  const committed: IndependentBlock[] = [];
  const retired = new Set<string>();
  for (let index = 0; index < prefix; index++) {
    const fact = ledger[index];
    if (!fact) continue;
    if (fact.kind === 'block.committed') {
      committed.push({
        blockId: fact.payload.blockId,
        threadId: fact.threadId,
        sourceSessionId: fact.payload.sourceSessionId,
        producer: fact.payload.producer,
        kind: fact.payload.kind,
        derivedFrom: [...fact.payload.derivedFrom],
      });
    } else if (fact.kind === 'block.retired') {
      retired.add(fact.payload.blockId);
    }
  }
  return committed.filter((block) => !retired.has(block.blockId));
}

/** INV-016 / TLA StableIdentity：同一 blockId 至多一条 commit。 */
export function assertStableIdentity(ledger: readonly EventEnvelope[]): void {
  const seen = new Set<string>();
  for (let index = 0; index < ledger.length; index++) {
    const fact = ledger[index];
    if (!fact || fact.kind !== 'block.committed') continue;
    const blockId = fact.payload.blockId;
    if (seen.has(blockId)) {
      throw new Error(
        `StableIdentity violated: blockId "${blockId}" committed more than once (second at position ${index + 1})`,
      );
    }
    seen.add(blockId);
  }
}

/** INV-018 / TLA OriginAcyclic：派生来源必须是同账本内更早提交的 block。 */
export function assertOriginAcyclic(ledger: readonly EventEnvelope[]): void {
  const committedBefore = new Set<string>();
  for (let index = 0; index < ledger.length; index++) {
    const fact = ledger[index];
    if (!fact || fact.kind !== 'block.committed') continue;
    for (const source of fact.payload.derivedFrom) {
      if (!committedBefore.has(source)) {
        throw new Error(
          `OriginAcyclic violated: block "${fact.payload.blockId}" at position ${index + 1} derives from uncommitted source "${source}"`,
        );
      }
    }
    committedBefore.add(fact.payload.blockId);
  }
}

export function assertDecisionReconstructible(
  ledger: readonly EventEnvelope[],
  rebuild: (ledger: readonly EventEnvelope[], prefix: number) => readonly ContextBlock[],
): void {
  for (let index = 0; index < ledger.length; index++) {
    const fact = ledger[index];
    if (!fact || fact.kind !== 'decision.recorded') continue;
    const prefix = fact.payload.contextPrefix;
    const expected = independentSurface(ledger, prefix).map((block) => block.blockId);
    if (expected.length === 0) {
      throw new Error(
        `DecisionReconstructible violated: decision "${fact.payload.decisionId}" has an empty expected surface at prefix ${prefix}`,
      );
    }
    const seen = rebuild(ledger, prefix).map((block) => block.blockId);
    if (seen.length !== expected.length || seen.some((id, position) => id !== expected[position])) {
      throw new Error(
        `DecisionReconstructible violated: decision "${fact.payload.decisionId}" prefix ${prefix} rebuilt [${seen.join(', ')}] but expected [${expected.join(', ')}]`,
      );
    }
  }
}

/** 故意写错的副本（TLA 对照 ff111d7f077d）：重建器忽略退役事实。 */
export function faultyRebuildSurfaceIgnoresRetire(
  ledger: readonly EventEnvelope[],
  prefix: number,
): readonly ContextBlock[] {
  if (!Number.isSafeInteger(prefix) || prefix < 0 || prefix > ledger.length) {
    throw new Error(`faulty rebuild prefix ${prefix} is out of bounds`);
  }
  const committed: ContextBlock[] = [];
  for (let index = 0; index < prefix; index++) {
    const fact = ledger[index];
    if (!fact || fact.kind !== 'block.committed') continue;
    committed.push({
      blockId: fact.payload.blockId,
      threadId: fact.threadId,
      sourceSessionId: fact.payload.sourceSessionId,
      producer: fact.payload.producer,
      kind: fact.payload.kind,
      derivedFrom: [...fact.payload.derivedFrom],
      status: 'retained',
    });
  }
  return committed;
}

/**
 * 故意写错的副本：不做任何契约校验，直接把事实追加进账本。
 * 用于模拟“跳过重复提交检查 / 跳过来源检查”的实现，再证明判据能抓住。
 */
export function faultyAppendRawFact(
  ledger: readonly EventEnvelope[],
  kind: 'block.committed' | 'block.retired',
  payload: Record<string, unknown>,
): EventEnvelope {
  const position = ledger.length + 1;
  return {
    threadId: ledger[0]?.threadId ?? 'thread-a',
    position,
    eventId: `faulty-e-${position}`,
    idempotencyKey: `faulty-k-${position}`,
    cause: 'faulty-copy',
    kind,
    payload,
  } as unknown as EventEnvelope;
}
