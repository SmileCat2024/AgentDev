/**
 * WO-14 消息块与 Session 编排独立参考判据：不调用生产折叠、提交或重建实现。
 *
 * 直接扫描已提交事实数组，独立重建：
 * - 已发布块库（block.committed 与 head.advanced 发布的 ready 方案新块）；
 * - 每个 Session 的初始有序引用 + 本代追加；
 * - head 时间线、每个前缀的 head surface 与决策请求位置。
 */

import type {
  BlockMessage,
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
  readonly message: BlockMessage;
}

export interface IndependentArrangement {
  readonly sessionId: SessionId;
  readonly initialBlockIds: readonly string[];
  readonly initialPosition: number;
  readonly appended: readonly { readonly blockId: string; readonly position: number }[];
}

export interface IndependentDecision {
  readonly decisionId: string;
  readonly sessionId: SessionId;
  readonly contextPrefix: number;
  readonly position: number;
}

export interface IndependentModel {
  readonly blocks: ReadonlyMap<string, IndependentBlock>;
  readonly arrangements: ReadonlyMap<string, IndependentArrangement>;
  readonly timeline: readonly { readonly position: number; readonly sessionId: SessionId }[];
  readonly decisions: readonly IndependentDecision[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function payloadOf(fact: EventEnvelope): Record<string, unknown> {
  return fact.payload as unknown as Record<string, unknown>;
}

export function independentModel(ledger: readonly EventEnvelope[]): IndependentModel {
  const blocks = new Map<string, IndependentBlock>();
  const arrangements = new Map<string, IndependentArrangement>();
  const timeline: { position: number; sessionId: SessionId }[] = [];
  const decisions: IndependentDecision[] = [];
  const stagedPlans = new Map<string, Record<string, unknown> | null>();
  let headSessionId = '';

  const appendToHead = (blockId: string, position: number): void => {
    const arrangement = arrangements.get(headSessionId);
    if (!arrangement) {
      throw new Error(`oracle: head session "${headSessionId}" has no arrangement`);
    }
    (arrangement.appended as { blockId: string; position: number }[]).push({ blockId, position });
  };

  for (const fact of ledger) {
    const payload = payloadOf(fact);
    switch (fact.kind) {
      case 'thread.created': {
        headSessionId = String(payload.initialSessionId);
        arrangements.set(headSessionId, {
          sessionId: headSessionId,
          initialBlockIds: [],
          initialPosition: 1,
          appended: [],
        });
        timeline.push({ position: 1, sessionId: headSessionId });
        break;
      }
      case 'block.committed': {
        const block: IndependentBlock = {
          blockId: String(payload.blockId),
          threadId: fact.threadId,
          sourceSessionId: String(payload.sourceSessionId),
          producer: String(payload.producer),
          kind: String(payload.kind),
          derivedFrom: [...(payload.derivedFrom as readonly string[])],
          message: payload.message as BlockMessage,
        };
        blocks.set(block.blockId, block);
        appendToHead(block.blockId, fact.position);
        break;
      }
      case 'block.appended': {
        appendToHead(String(payload.blockId), fact.position);
        break;
      }
      case 'session.successor.ready': {
        const successionId = String(payload.successionId);
        const plan = isRecord(payload.plan) ? payload.plan : null;
        stagedPlans.set(successionId, plan);
        break;
      }
      case 'thread.head.advanced': {
        const successionId = String(payload.successionId);
        const fromSessionId = String(payload.fromSessionId);
        const toSessionId = String(payload.toSessionId);
        if (headSessionId !== fromSessionId) {
          throw new Error(`oracle: head mismatch at ${fact.position}`);
        }
        const parent = arrangements.get(headSessionId);
        if (!parent) throw new Error(`oracle: missing parent arrangement`);
        const parentSequence = [
          ...parent.initialBlockIds,
          ...parent.appended.map((entry) => entry.blockId),
        ];
        const plan = stagedPlans.get(successionId) ?? null;
        let sequence: string[];
        if (plan === null) {
          sequence = [...parentSequence];
        } else {
          const newBlocks = Array.isArray(plan.newBlocks)
            ? (plan.newBlocks as Record<string, unknown>[])
            : [];
          for (const raw of newBlocks) {
            const blockId = String(raw.blockId);
            const block: IndependentBlock = {
              blockId,
              threadId: fact.threadId,
              sourceSessionId: toSessionId,
              producer: String(raw.producer),
              kind: String(raw.kind),
              derivedFrom: [...(raw.derivedFrom as readonly string[])],
              message: raw.message as BlockMessage,
            };
            blocks.set(blockId, block);
          }
          if (Array.isArray(plan.orderedBlockIds)) {
            sequence = [...(plan.orderedBlockIds as readonly string[])];
          } else {
            sequence = [
              ...parentSequence,
              ...newBlocks.map((raw) => String(raw.blockId)),
            ];
          }
        }
        arrangements.set(toSessionId, {
          sessionId: toSessionId,
          initialBlockIds: sequence,
          initialPosition: fact.position,
          appended: [],
        });
        timeline.push({ position: fact.position, sessionId: toSessionId });
        headSessionId = toSessionId;
        stagedPlans.delete(successionId);
        break;
      }
      case 'succession.failed': {
        stagedPlans.delete(String(payload.successionId));
        break;
      }
      case 'decision.recorded': {
        decisions.push({
          decisionId: String(payload.decisionId),
          sessionId: String(payload.sessionId),
          contextPrefix: Number(payload.contextPrefix),
          position: fact.position,
        });
        break;
      }
      default:
        break;
    }
  }
  return { blocks, arrangements, timeline, decisions };
}

export function independentHeadAt(model: IndependentModel, prefix: number): SessionId | null {
  let head: SessionId | null = null;
  for (const entry of model.timeline) {
    if (entry.position <= prefix) head = entry.sessionId;
    else break;
  }
  return head;
}

export function independentSessionBlockIds(
  model: IndependentModel,
  sessionId: SessionId,
  prefix: number,
): readonly string[] | null {
  const arrangement = model.arrangements.get(sessionId);
  if (!arrangement || prefix < arrangement.initialPosition) return null;
  const ids = [...arrangement.initialBlockIds];
  for (const entry of arrangement.appended) {
    if (entry.position <= prefix) ids.push(entry.blockId);
  }
  return ids;
}

export function independentSessionSurfaceAt(
  ledger: readonly EventEnvelope[],
  model: IndependentModel,
  sessionId: SessionId,
  prefix: number,
): readonly IndependentBlock[] {
  const ids = independentSessionBlockIds(model, sessionId, prefix);
  if (ids === null) {
    throw new Error(`oracle: session "${sessionId}" does not exist at prefix ${prefix}`);
  }
  return ids.map((blockId) => {
    const block = model.blocks.get(blockId);
    if (!block) throw new Error(`oracle: missing block "${blockId}"`);
    return block;
  });
}

/** 独立从前缀事实写出“当时 head Session 的有序正文”。 */
export function independentSurface(
  ledger: readonly EventEnvelope[],
  prefix: number,
): readonly IndependentBlock[] {
  if (!Number.isSafeInteger(prefix) || prefix < 0 || prefix > ledger.length) {
    throw new Error(`independentSurface prefix ${prefix} is out of bounds for ${ledger.length}`);
  }
  const model = independentModel(ledger.slice(0, prefix));
  const head = independentHeadAt(model, prefix);
  if (head === null) return [];
  return independentSessionSurfaceAt(ledger.slice(0, prefix), model, head, prefix);
}

/** INV-016 / TLA StableIdentity：已发布块 ID 至多绑定一份不可变消息正文。 */
export function assertStableIdentity(ledger: readonly EventEnvelope[]): void {
  const seen = new Map<string, string>();
  const staged = new Map<string, Record<string, unknown> | null>();
  for (const fact of ledger) {
    const payload = payloadOf(fact);
    if (fact.kind === 'session.successor.ready') {
      staged.set(String(payload.successionId), isRecord(payload.plan) ? payload.plan : null);
    } else if (fact.kind === 'succession.failed') {
      staged.delete(String(payload.successionId));
    } else if (fact.kind === 'block.committed') {
      const blockId = String(payload.blockId);
      if (seen.has(blockId)) {
        throw new Error(
          `StableIdentity violated: blockId "${blockId}" committed more than once (position ${fact.position})`,
        );
      }
      seen.set(blockId, JSON.stringify(payload.message ?? null));
    } else if (fact.kind === 'thread.head.advanced') {
      const successionId = String(payload.successionId);
      const plan = staged.get(successionId) ?? null;
      staged.delete(successionId);
      if (isRecord(plan) && Array.isArray(plan.newBlocks)) {
        for (const raw of plan.newBlocks as Record<string, unknown>[]) {
          const blockId = String(raw.blockId);
          if (seen.has(blockId)) {
            throw new Error(
              `StableIdentity violated: plan new block "${blockId}" reuses published blockId (position ${fact.position})`,
            );
          }
          seen.set(blockId, JSON.stringify(raw.message ?? null));
        }
      }
    }
  }
}

/** INV-018 / TLA OriginAcyclic：派生来源必须是同 Thread 更早已发布块，且不能来自同方案新块。 */
export function assertOriginAcyclic(ledger: readonly EventEnvelope[]): void {
  const published = new Set<string>();
  const staged = new Map<string, Record<string, unknown> | null>();
  for (const fact of ledger) {
    const payload = payloadOf(fact);
    if (fact.kind === 'session.successor.ready') {
      staged.set(String(payload.successionId), isRecord(payload.plan) ? payload.plan : null);
    } else if (fact.kind === 'succession.failed') {
      staged.delete(String(payload.successionId));
    } else if (fact.kind === 'block.committed') {
      const blockId = String(payload.blockId);
      for (const source of payload.derivedFrom as readonly string[]) {
        if (!published.has(source)) {
          throw new Error(
            `OriginAcyclic violated: block "${blockId}" at position ${fact.position} derives from uncommitted source "${source}"`,
          );
        }
      }
      if (published.has(blockId)) {
        throw new Error(`OriginAcyclic violated: duplicate block "${blockId}"`);
      }
      published.add(blockId);
    } else if (fact.kind === 'thread.head.advanced') {
      const successionId = String(payload.successionId);
      const plan = staged.get(successionId) ?? null;
      staged.delete(successionId);
      if (isRecord(plan) && Array.isArray(plan.newBlocks)) {
        const planBlocks = (plan.newBlocks as Record<string, unknown>[]).map((raw) => ({
          blockId: String(raw.blockId),
          derivedFrom: (raw.derivedFrom as readonly string[]) ?? [],
        }));
        for (const block of planBlocks) {
          for (const source of block.derivedFrom) {
            if (!published.has(source)) {
              throw new Error(
                `OriginAcyclic violated: plan block "${block.blockId}" at position ${fact.position} derives from uncommitted source "${source}"`,
              );
            }
          }
        }
        for (const block of planBlocks) {
          if (published.has(block.blockId)) {
            throw new Error(
              `OriginAcyclic violated: plan block "${block.blockId}" reuses published blockId`,
            );
          }
        }
        for (const block of planBlocks) published.add(block.blockId);
      }
    }
  }
}

/**
 * INV-017 独立判据：同一 Session 任意前缀 p ≤ q 的有序正文，p 是 q 的前缀；
 * 离开该 Session 后其序列恒等；同时验证 head 时间线不复活历史 Session。
 */
export function assertAppendOnlySessions(ledger: readonly EventEnvelope[]): void {
  const model = independentModel(ledger);
  for (const fact of ledger) {
    if (fact.kind === 'block.committed' || fact.kind === 'block.appended') {
      const expectedHead = independentHeadAt(model, fact.position - 1);
      const payload = payloadOf(fact);
      const source = String(fact.kind === 'block.committed' ? payload.sourceSessionId : payload.sessionId);
      if (expectedHead !== source) {
        throw new Error(
          `AppendOnly violated: block "${String(payload.blockId)}" at position ${fact.position} written by "${source}" while head is "${String(expectedHead)}"`,
        );
      }
    }
  }
  for (const arrangement of model.arrangements.values()) {
    const nextHead = model.timeline.find((entry) => entry.position > arrangement.initialPosition);
    const leftHeadAt = nextHead ? nextHead.position : Number.POSITIVE_INFINITY;
    for (let p = arrangement.initialPosition; p <= ledger.length; p++) {
      const atP = independentSessionBlockIds(model, arrangement.sessionId, p);
      if (atP === null) throw new Error(`oracle: session missing at own prefix ${p}`);
      for (let q = p; q <= ledger.length; q++) {
        const atQ = independentSessionBlockIds(model, arrangement.sessionId, q);
        if (atQ === null) throw new Error(`oracle: session missing at later prefix ${q}`);
        if (atQ.length < atP.length || atP.some((id, index) => atQ[index] !== id)) {
          throw new Error(
            `AppendOnly violated: session "${arrangement.sessionId}" sequence at ${p} [${atP.join(', ')}] is not a prefix of sequence at ${q} [${atQ.join(', ')}]`,
          );
        }
        if (p >= leftHeadAt) {
          if (atP.length !== atQ.length || atP.some((id, index) => id !== atQ[index])) {
            throw new Error(
              `AppendOnly violated: session "${arrangement.sessionId}" changed after leaving head (${p} vs ${q})`,
            );
          }
        }
      }
    }
  }
}

export function independentBodies(
  blocks: readonly IndependentBlock[],
): readonly {
  readonly blockId: string;
  readonly role: string;
  readonly content: unknown;
  readonly sourceSessionId: SessionId;
  readonly producer: string;
  readonly kind: string;
  readonly derivedFrom: readonly string[];
}[] {
  return blocks.map((block) => ({
    blockId: block.blockId,
    role: block.message.role,
    content: block.message.content,
    sourceSessionId: block.sourceSessionId,
    producer: block.producer,
    kind: block.kind,
    derivedFrom: [...block.derivedFrom],
  }));
}

/**
 * 独立工具结构判据（不复用生产校验器）：
 * 孤立结果、错配结果、重复结果、未闭合调用按 allowOpenTail 判定。
 */
export function independentToolStructureError(
  messages: readonly BlockMessage[],
  allowOpenTail: boolean,
): string | null {
  const open = new Set<string>();
  const all = new Set<string>();
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    const calls = message.role === 'assistant' && Array.isArray(message.toolCalls)
      ? message.toolCalls
      : [];
    if (calls.length > 0) {
      if (open.size > 0) return `new calls while open at ${index}`;
      for (const call of calls) {
        if (all.has(call.id)) return `duplicate call id ${call.id}`;
        all.add(call.id);
        open.add(call.id);
      }
    } else if (message.role === 'tool') {
      if (!message.toolCallId || !open.has(message.toolCallId)) {
        return `orphan or duplicate result at ${index}`;
      }
      open.delete(message.toolCallId);
    } else if (open.size > 0) {
      return `non-result message while calls open at ${index}`;
    }
  }
  if (open.size > 0 && !allowOpenTail) return `unclosed calls: ${[...open].join(', ')}`;
  return null;
}

export function assertDecisionReconstructible(
  ledger: readonly EventEnvelope[],
  rebuild: (ledger: readonly EventEnvelope[], prefix: number) => readonly ContextBlock[],
): void {
  for (const fact of ledger) {
    if (fact.kind !== 'decision.recorded') continue;
    const payload = payloadOf(fact);
    const decisionId = String(payload.decisionId);
    const sessionId = String(payload.sessionId);
    const prefix = Number(payload.contextPrefix);
    if (!Number.isSafeInteger(prefix) || prefix < 0 || prefix >= fact.position) {
      throw new Error(
        `DecisionReconstructible violated: decision "${decisionId}" prefix ${prefix} is not within prior committed facts (position ${fact.position})`,
      );
    }
    const prior = ledger.slice(0, prefix);
    const model = independentModel(prior);
    const expectedHead = independentHeadAt(model, prefix);
    if (expectedHead !== sessionId) {
      throw new Error(
        `DecisionReconstructible violated: decision "${decisionId}" session "${sessionId}" is not head "${String(expectedHead)}" at prefix ${prefix}`,
      );
    }
    const expected = independentSessionSurfaceAt(prior, model, sessionId, prefix);
    const seen = rebuild(ledger, prefix);
    if (seen.length !== expected.length) {
      throw new Error(
        `DecisionReconstructible violated: decision "${decisionId}" prefix ${prefix} rebuilt ${seen.length} blocks, expected ${expected.length}`,
      );
    }
    for (let index = 0; index < expected.length; index++) {
      const want = expected[index]!;
      const got = seen[index]!;
      if (got.blockId !== want.blockId) {
        throw new Error(
          `DecisionReconstructible violated: decision "${decisionId}" prefix ${prefix} position ${index} rebuilt "${got.blockId}", expected "${want.blockId}"`,
        );
      }
      if (got.message.role !== want.message.role) {
        throw new Error(
          `DecisionReconstructible violated: decision "${decisionId}" block "${want.blockId}" role mismatch`,
        );
      }
      if (JSON.stringify(got.message) !== JSON.stringify(want.message)) {
        throw new Error(
          `DecisionReconstructible violated: decision "${decisionId}" block "${want.blockId}" body mismatch`,
        );
      }
      if (
        got.sourceSessionId !== want.sourceSessionId
        || got.producer !== want.producer
        || got.kind !== want.kind
        || JSON.stringify(got.derivedFrom) !== JSON.stringify(want.derivedFrom)
      ) {
        throw new Error(
          `DecisionReconstructible violated: decision "${decisionId}" block "${want.blockId}" source metadata mismatch`,
        );
      }
    }
  }
}

/** 故意写错的副本：按块提交顺序返回，忽略 Session 编排的重排/省略。 */
export function faultyRebuildSurfaceIgnoresArrangement(
  ledger: readonly EventEnvelope[],
  prefix: number,
): readonly ContextBlock[] {
  const model = independentModel(ledger.slice(0, prefix));
  return [...model.blocks.values()].map((block) => ({
    blockId: block.blockId,
    threadId: block.threadId,
    sourceSessionId: block.sourceSessionId,
    producer: block.producer,
    kind: block.kind,
    derivedFrom: block.derivedFrom,
    message: block.message,
  }));
}

/** 故意写错的副本：忽略决策请求位置，用最终日志的 head surface 回放。 */
export function faultyRebuildSurfaceUsesLatestLedger(
  ledger: readonly EventEnvelope[],
  _prefix: number,
): readonly ContextBlock[] {
  const model = independentModel(ledger);
  const head = independentHeadAt(model, ledger.length);
  if (head === null) return [];
  return independentSessionSurfaceAt(ledger, model, head, ledger.length).map((block) => ({
    blockId: block.blockId,
    threadId: block.threadId,
    sourceSessionId: block.sourceSessionId,
    producer: block.producer,
    kind: block.kind,
    derivedFrom: block.derivedFrom,
    message: block.message,
  }));
}

export function faultyAppendRawFact(
  ledger: readonly EventEnvelope[],
  kind: 'block.committed' | 'session.successor.ready' | 'thread.head.advanced' | 'decision.recorded',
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
