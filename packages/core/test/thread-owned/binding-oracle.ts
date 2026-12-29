/**
 * WO-06 独立参考模型：只扫描已提交事实推导 Binding、分支谱系与控制上下文，
 * 不调用生产折叠、提交或投影实现；用于 fast-check 与差分对照。
 */

import type {
  BindingProjection,
  BindingReconcileOutcome,
  BindingsProjection,
  EventEnvelope,
  RuntimeStatus,
  ThreadBranchProjection,
  ThreadId,
} from '../../src/core/thread-owned/index.js';

export interface OracleThreadContext {
  readonly threadId: ThreadId;
  headSessionId: string;
  generation: number;
  runtimeStatus: RuntimeStatus;
  archived: boolean;
  deleted: boolean;
  frozen: boolean;
  readonly historicalSessionIds: string[];
  readonly usedSuccessionIds: Set<string>;
}

export interface OracleBindingEntry {
  readonly bindingId: string;
  readonly capability: string;
  readonly externalId: string;
  readonly recipient: string;
  readonly createdSessionId: string;
  readonly createdGeneration: number;
  status: 'created' | 'received' | 'delivered' | 'absent';
  resultDigest: string | null;
  resultEventId: string | null;
  deliveredSessionId: string | null;
  deliveredGeneration: number | null;
  deliveryEventId: string | null;
  reconcileOutcome: BindingReconcileOutcome | null;
  reconcileRef: string | null;
  reconcileEventId: string | null;
}

export function oracleThreadContext(prefix: readonly EventEnvelope[]): OracleThreadContext {
  const first = prefix[0];
  if (!first || first.kind !== 'thread.created') {
    throw new Error('oracle requires thread.created as the first fact');
  }
  const context: OracleThreadContext = {
    threadId: first.threadId,
    headSessionId: first.payload.initialSessionId,
    generation: first.payload.generation,
    runtimeStatus: 'running',
    archived: false,
    deleted: false,
    frozen: false,
    historicalSessionIds: [],
    usedSuccessionIds: new Set(),
  };
  for (const fact of prefix) {
    switch (fact.kind) {
      case 'succession.requested':
        context.frozen = true;
        context.usedSuccessionIds.add(fact.payload.successionId);
        break;
      case 'succession.failed':
        context.frozen = false;
        break;
      case 'thread.head.advanced':
        context.historicalSessionIds.push(context.headSessionId);
        context.headSessionId = fact.payload.toSessionId;
        context.frozen = false;
        break;
      case 'runtime.stopped':
        context.runtimeStatus = 'stopped';
        break;
      case 'runtime.recovered':
        context.generation = fact.payload.generation;
        context.runtimeStatus = 'running';
        break;
      case 'thread.archived':
        context.archived = true;
        context.runtimeStatus = 'stopped';
        context.frozen = false;
        break;
      case 'thread.unarchived':
        context.archived = false;
        context.runtimeStatus = 'stopped';
        context.frozen = false;
        break;
      case 'thread.deleted':
        context.archived = true;
        context.deleted = true;
        context.runtimeStatus = 'stopped';
        context.frozen = false;
        break;
    }
  }
  return context;
}

function oracleExternalKey(capability: string, externalId: string): string {
  return JSON.stringify([capability, externalId]);
}

export function oracleBindingEntries(prefix: readonly EventEnvelope[]): OracleBindingEntry[] {
  const entries = new Map<string, OracleBindingEntry>();
  for (const fact of prefix) {
    switch (fact.kind) {
      case 'binding.created':
        entries.set(fact.payload.bindingId, {
          bindingId: fact.payload.bindingId,
          capability: fact.payload.capability,
          externalId: fact.payload.externalId,
          recipient: fact.payload.recipient,
          createdSessionId: fact.payload.sessionId,
          createdGeneration: fact.payload.generation,
          status: 'created',
          resultDigest: null,
          resultEventId: null,
          deliveredSessionId: null,
          deliveredGeneration: null,
          deliveryEventId: null,
          reconcileOutcome: null,
          reconcileRef: null,
          reconcileEventId: null,
        });
        break;
      case 'binding.result.received': {
        const entry = entries.get(fact.payload.bindingId);
        if (!entry) throw new Error('oracle received result for unknown binding');
        entry.status = 'received';
        entry.resultDigest = fact.payload.resultDigest;
        entry.resultEventId = fact.eventId;
        break;
      }
      case 'binding.result.delivered': {
        const entry = entries.get(fact.payload.bindingId);
        if (!entry) throw new Error('oracle delivered result for unknown binding');
        entry.status = 'delivered';
        entry.deliveredSessionId = fact.payload.sessionId;
        entry.deliveredGeneration = fact.payload.generation;
        entry.deliveryEventId = fact.eventId;
        break;
      }
      case 'binding.reconciled': {
        const entry = entries.get(fact.payload.bindingId);
        if (!entry) throw new Error('oracle reconciled unknown binding');
        entry.status = fact.payload.outcome === 'received' ? 'received' : 'absent';
        entry.resultDigest = fact.payload.resultDigest;
        entry.resultEventId = fact.payload.outcome === 'received' ? fact.eventId : null;
        entry.reconcileOutcome = fact.payload.outcome;
        entry.reconcileRef = fact.payload.reconcileRef;
        entry.reconcileEventId = fact.eventId;
        break;
      }
    }
  }
  return [...entries.values()];
}

export function oracleBindingEffectiveStatus(
  context: OracleThreadContext,
  entry: OracleBindingEntry,
): BindingProjection['status'] {
  if (entry.status !== 'created') return entry.status;
  if (
    context.deleted
    || context.archived
    || context.runtimeStatus === 'stopped'
    || context.generation !== entry.createdGeneration
  ) {
    return 'unknown';
  }
  return 'created';
}

export function oracleBindingsProjection(prefix: readonly EventEnvelope[]): BindingsProjection {
  const context = oracleThreadContext(prefix);
  const bindings: BindingProjection[] = [];
  const pendingReconciliationIds: string[] = [];
  for (const entry of oracleBindingEntries(prefix)) {
    const status = oracleBindingEffectiveStatus(context, entry);
    if (status === 'unknown') pendingReconciliationIds.push(entry.bindingId);
    bindings.push({
      bindingId: entry.bindingId,
      capability: entry.capability,
      externalId: entry.externalId,
      recipient: entry.recipient,
      status,
      createdSessionId: entry.createdSessionId,
      createdGeneration: entry.createdGeneration,
      programKnowsResult: status === 'received' || status === 'delivered',
      modelKnowsResult: status === 'delivered',
      resultDigest: entry.resultDigest,
      resultEventId: entry.resultEventId,
      deliveredSessionId: entry.deliveredSessionId,
      deliveredGeneration: entry.deliveredGeneration,
      deliveryEventId: entry.deliveryEventId,
      reconcileOutcome: entry.reconcileOutcome,
      reconcileRef: entry.reconcileRef,
      reconcileEventId: entry.reconcileEventId,
    });
  }
  return {
    threadId: context.threadId,
    through: prefix.length,
    bindings,
    pendingReconciliationIds,
  };
}

export function oracleThreadBranchProjection(
  prefix: readonly EventEnvelope[],
): ThreadBranchProjection {
  const first = prefix[0];
  if (!first || first.kind !== 'thread.created') {
    throw new Error('oracle requires thread.created as the first fact');
  }
  const branchOf = first.payload.branchOf;
  return {
    threadId: first.threadId,
    through: prefix.length,
    isBranch: branchOf !== undefined,
    sourceThreadId: branchOf === undefined ? null : branchOf.sourceThreadId,
    sourceThrough: branchOf === undefined ? null : branchOf.sourceThrough,
    sourcePrefixDigest: branchOf === undefined ? null : branchOf.sourcePrefixDigest,
  };
}

export function oracleExternalKeyOf(capability: string, externalId: string): string {
  return oracleExternalKey(capability, externalId);
}
