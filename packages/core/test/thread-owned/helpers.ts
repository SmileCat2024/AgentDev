/**
 * thread-owned 测试辅助：请求构造、独立投影参考判据与可达命令序列执行器。
 *
 * 独立判据不调用生产折叠/校验函数，只从已提交事实直接求值；生成器只产生
 * 可达合法命令序列，拒绝与篡改用例单列在固定测试与篡改性质中。
 */

import type {
  BlockMessage,
  CompositionRevisionSpec,
  EventEnvelope,
  FeatureStateSource,
  FeatureStateVersionRef,
  FrameworkControlProjection,
  HookBehaviorEffect,
  HookEffectTarget,
  RuntimeRecoveredPayload,
  RuntimeStatus,
  RuntimeStoppedPayload,
  SessionSuccessorPreparedPayload,
  SessionSuccessorReadyPayload,
  SuccessionArrangementPlan,
  SuccessionFailedPayload,
  SuccessionProjection,
  SuccessionRequestedPayload,
  ThreadCreatedPayload,
  ThreadEventCommitRequest,
  ThreadEventKind,
  ThreadHeadAdvancedPayload,
  InputAcceptedPayload,
  InputConsumedPayload,
  ToolCallStartedPayload,
  ToolOutcomeReconciledPayload,
  ToolResultDeliveredPayload,
  ToolResultStoredPayload,
} from '../../src/core/thread-owned/index.js';
import {
  commitThreadEvent,
  compositionRevisionDigest,
  rebuildFrameworkControlProjection,
  validateCommittedPrefix,
} from '../../src/core/thread-owned/index.js';

export const THREAD_A = 'thread-a';
export const THREAD_B = 'thread-b';

interface RequestOptions {
  threadId?: string;
  expectedPosition?: number;
  expectedGeneration?: number;
  idempotencyKey?: string;
  eventId?: string;
  cause?: string;
}

function buildRequest(
  options: RequestOptions,
  kind: ThreadEventKind,
  payload: Record<string, unknown>,
): ThreadEventCommitRequest {
  return {
    threadId: options.threadId ?? THREAD_A,
    expectedPosition: options.expectedPosition ?? 1,
    ...(options.expectedGeneration !== undefined
      ? { expectedGeneration: options.expectedGeneration }
      : {}),
    idempotencyKey: options.idempotencyKey ?? `key-${kind}`,
    eventId: options.eventId ?? `evt-${kind}`,
    cause: options.cause ?? 'test',
    kind,
    payload,
  } as unknown as ThreadEventCommitRequest;
}

export function threadCreated(
  options: RequestOptions & {
    initialSessionId?: string;
    generation?: number;
    branchOf?: {
      sourceThreadId: string;
      sourceThrough: number;
      sourcePrefixDigest: string;
    };
  } = {},
): ThreadEventCommitRequest {
  const payload: ThreadCreatedPayload = {
    initialSessionId: options.initialSessionId ?? 'session-0',
    generation: options.generation ?? 1,
    ...(options.branchOf === undefined ? {} : { branchOf: options.branchOf }),
  };
  return buildRequest(options, 'thread.created', payload as unknown as Record<string, unknown>);
}

export function inputAccepted(
  options: RequestOptions & {
    inputId: string;
    text?: string;
    metadata?: Record<string, unknown>;
    turnKind?: InputAcceptedPayload['turnKind'];
  },
): ThreadEventCommitRequest {
  const payload: InputAcceptedPayload = {
    inputId: options.inputId,
    text: options.text ?? `text:${options.inputId}`,
    ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
    ...(options.turnKind === undefined ? {} : { turnKind: options.turnKind }),
  };
  return buildRequest(options, 'input.accepted', payload as unknown as Record<string, unknown>);
}

export function inputConsumed(
  options: RequestOptions & { inputId: string; sessionId: string },
): ThreadEventCommitRequest {
  const payload: InputConsumedPayload = {
    inputId: options.inputId,
    sessionId: options.sessionId,
  };
  return buildRequest(options, 'input.consumed', payload as unknown as Record<string, unknown>);
}

export function successionRequested(
  options: RequestOptions & { successionId: string; candidateSessionId: string },
): ThreadEventCommitRequest {
  const payload: SuccessionRequestedPayload = {
    successionId: options.successionId,
    candidateSessionId: options.candidateSessionId,
  };
  return buildRequest(options, 'succession.requested', payload as unknown as Record<string, unknown>);
}

export function successorPrepared(
  options: RequestOptions & { successionId: string; candidateSessionId: string },
): ThreadEventCommitRequest {
  const payload: SessionSuccessorPreparedPayload = {
    successionId: options.successionId,
    candidateSessionId: options.candidateSessionId,
  };
  return buildRequest(
    options,
    'session.successor.prepared',
    payload as unknown as Record<string, unknown>,
  );
}

export function successorReady(
  options: RequestOptions & {
    successionId: string;
    candidateSessionId: string;
    plan?: SuccessionArrangementPlan;
  },
): ThreadEventCommitRequest {
  const payload: SessionSuccessorReadyPayload = {
    successionId: options.successionId,
    candidateSessionId: options.candidateSessionId,
    ...(options.plan === undefined ? {} : { plan: options.plan }),
  };
  return buildRequest(
    options,
    'session.successor.ready',
    payload as unknown as Record<string, unknown>,
  );
}

export function headAdvanced(
  options: RequestOptions & {
    successionId: string;
    fromSessionId: string;
    toSessionId: string;
    planDigest?: string;
    plan?: SuccessionArrangementPlan;
  },
): ThreadEventCommitRequest {
  const payload: ThreadHeadAdvancedPayload = {
    successionId: options.successionId,
    fromSessionId: options.fromSessionId,
    toSessionId: options.toSessionId,
    ...(options.planDigest === undefined ? {} : { planDigest: options.planDigest }),
    ...(options.plan === undefined ? {} : { plan: options.plan }),
  };
  return buildRequest(options, 'thread.head.advanced', payload as unknown as Record<string, unknown>);
}

export function successionFailed(
  options: RequestOptions & {
    successionId: string;
    candidateSessionId: string;
    reason?: string;
  },
): ThreadEventCommitRequest {
  const payload: SuccessionFailedPayload = {
    successionId: options.successionId,
    candidateSessionId: options.candidateSessionId,
    reason: options.reason ?? 'test-failure',
  };
  return buildRequest(options, 'succession.failed', payload as unknown as Record<string, unknown>);
}

export function featureStateCaptured(
  options: RequestOptions & {
    featureId?: string;
    scope?: string;
    version: number;
    parentVersion: number | null;
    source: FeatureStateSource;
    restoreReason?: string;
    snapshot: unknown;
  },
): ThreadEventCommitRequest {
  return buildRequest(options, 'feature.state.captured', {
    featureId: options.featureId ?? 'feature-a',
    scope: options.scope ?? 'thread-scope',
    version: options.version,
    parentVersion: options.parentVersion,
    source: {
      sessionId: options.source.sessionId,
      generation: options.source.generation,
    },
    restoreReason: options.restoreReason ?? 'captured',
    snapshot: options.snapshot,
  });
}

export function featureStateRestored(
  options: RequestOptions & {
    featureId?: string;
    scope?: string;
    version: number | null;
    source: FeatureStateSource | null;
    restoreReason?: string;
    status: 'restored' | 'unproven' | 'stateless' | 'migration_failed';
    detail: string | null;
    sessionId: string;
    generation: number;
  },
): ThreadEventCommitRequest {
  return buildRequest(options, 'feature.state.restored', {
    featureId: options.featureId ?? 'feature-a',
    scope: options.scope ?? 'thread-scope',
    version: options.version,
    source:
      options.source === null
        ? null
        : { sessionId: options.source.sessionId, generation: options.source.generation },
    restoreReason: options.restoreReason ?? 'restore',
    status: options.status,
    detail: options.detail,
    sessionId: options.sessionId,
    generation: options.generation,
  });
}

export function compositionRevisionStaged(
  options: RequestOptions & {
    revision: number;
    spec: CompositionRevisionSpec;
    sessionId: string;
    generation: number;
  },
): ThreadEventCommitRequest {
  return buildRequest(options, 'composition.revision.staged', {
    revision: options.revision,
    digest: compositionRevisionDigest(options.spec),
    declaredVersions: options.spec.declaredVersions,
    implementationIdentity: options.spec.implementationIdentity,
    behaviorIdentity: options.spec.behaviorIdentity,
    axSurface: options.spec.axSurface,
    sessionId: options.sessionId,
    generation: options.generation,
  });
}

export function compositionRevisionCommitted(
  options: RequestOptions & {
    revision: number;
    spec: CompositionRevisionSpec;
    sessionId: string;
    generation: number;
  },
): ThreadEventCommitRequest {
  return buildRequest(options, 'composition.revision.committed', {
    revision: options.revision,
    digest: compositionRevisionDigest(options.spec),
    declaredVersions: options.spec.declaredVersions,
    implementationIdentity: options.spec.implementationIdentity,
    behaviorIdentity: options.spec.behaviorIdentity,
    axSurface: options.spec.axSurface,
    sessionId: options.sessionId,
    generation: options.generation,
  });
}

export function compositionRevisionRolledBack(
  options: RequestOptions & {
    revision: number;
    digest: string;
    reason?: string;
    sessionId: string;
    generation: number;
  },
): ThreadEventCommitRequest {
  return buildRequest(options, 'composition.revision.rolled_back', {
    revision: options.revision,
    digest: options.digest,
    reason: options.reason ?? 'rolled-back',
    sessionId: options.sessionId,
    generation: options.generation,
  });
}

export function decisionRecorded(
  options: RequestOptions & {
    decisionId: string;
    sessionId: string;
    generation: number;
    compositionRevision: number;
    featureStateRefs: readonly FeatureStateVersionRef[];
    contextPrefix?: number;
  },
): ThreadEventCommitRequest {
  return buildRequest(options, 'decision.recorded', {
    decisionId: options.decisionId,
    sessionId: options.sessionId,
    generation: options.generation,
    compositionRevision: options.compositionRevision,
    featureStateRefs: options.featureStateRefs.map((ref) => ({
      featureId: ref.featureId,
      scope: ref.scope,
      version: ref.version,
    })),
    contextPrefix: options.contextPrefix ?? (options.expectedPosition ?? 1) - 1,
  });
}

export function blockMessage(options: {
  readonly role?: BlockMessage['role'];
  readonly content?: unknown;
  readonly kind?: string;
  readonly blockId?: string;
  readonly extra?: Record<string, unknown>;
} = {}): BlockMessage {
  const kind = options.kind ?? 'original';
  const role =
    options.role
    ?? (kind === 'assistant' || kind === 'model-output'
      ? 'assistant'
      : kind === 'system' || kind === 'summary' || kind === 'folded' || kind === 'replacement'
        ? 'system'
        : 'user');
  return {
    role,
    content: options.content ?? `content:${options.blockId ?? 'block'}`,
    ...(options.extra ?? {}),
  };
}

export function blockCommitted(
  options: RequestOptions & {
    blockId: string;
    sourceSessionId: string;
    producer?: string;
    kind?: string;
    derivedFrom?: readonly string[];
    message?: BlockMessage;
    content?: unknown;
    role?: BlockMessage['role'];
    extra?: Record<string, unknown>;
  },
): ThreadEventCommitRequest {
  return buildRequest(options, 'block.committed', {
    blockId: options.blockId,
    sourceSessionId: options.sourceSessionId,
    producer: options.producer ?? 'producer-a',
    kind: options.kind ?? 'original',
    derivedFrom: (options.derivedFrom ?? []).slice(),
    message:
      options.message
      ?? blockMessage({
        role: options.role,
        content: options.content,
        kind: options.kind,
        blockId: options.blockId,
        extra: options.extra,
      }),
  });
}

export function hookEffectRecorded(
  options: RequestOptions & {
    hookName?: string;
    effect: HookBehaviorEffect | 'observe';
    target: HookEffectTarget;
    compositionRevision: number;
    detail: unknown;
    sessionId: string;
    generation: number;
  },
): ThreadEventCommitRequest {
  return buildRequest(options, 'hook.effect.recorded', {
    hookName: options.hookName ?? 'hook-a',
    effect: options.effect,
    target: { kind: options.target.kind, id: options.target.id },
    compositionRevision: options.compositionRevision,
    detail: options.detail,
    sessionId: options.sessionId,
    generation: options.generation,
  });
}

export function threadArchived(options: RequestOptions): ThreadEventCommitRequest {
  return buildRequest(options, 'thread.archived', {});
}

export function threadUnarchived(options: RequestOptions): ThreadEventCommitRequest {
  return buildRequest(options, 'thread.unarchived', {});
}

export function threadDeleted(options: RequestOptions): ThreadEventCommitRequest {
  return buildRequest(options, 'thread.deleted', {});
}

export function runtimeStopped(
  options: RequestOptions & { generation: number; reason?: string },
): ThreadEventCommitRequest {
  const payload: RuntimeStoppedPayload = {
    generation: options.generation,
    reason: options.reason ?? 'stopped',
  };
  return buildRequest(options, 'runtime.stopped', payload as unknown as Record<string, unknown>);
}

export function runtimeRecovered(
  options: RequestOptions & { fromGeneration: number; generation: number },
): ThreadEventCommitRequest {
  const payload: RuntimeRecoveredPayload = {
    fromGeneration: options.fromGeneration,
    generation: options.generation,
  };
  return buildRequest(options, 'runtime.recovered', payload as unknown as Record<string, unknown>);
}

export function toolCallStarted(
  options: RequestOptions & {
    callId: string;
    generation: number;
    sessionId: string;
    toolName?: string;
  },
): ThreadEventCommitRequest {
  const payload: ToolCallStartedPayload = {
    callId: options.callId,
    generation: options.generation,
    sessionId: options.sessionId,
    toolName: options.toolName ?? 'controlled-tool',
  };
  return buildRequest(options, 'tool.call.started', payload as unknown as Record<string, unknown>);
}

export function toolResultStored(
  options: RequestOptions & {
    callId: string;
    generation: number;
    sessionId: string;
    resultDigest: string;
  },
): ThreadEventCommitRequest {
  const payload: ToolResultStoredPayload = {
    callId: options.callId,
    generation: options.generation,
    sessionId: options.sessionId,
    resultDigest: options.resultDigest,
  };
  return buildRequest(options, 'tool.result.stored', payload as unknown as Record<string, unknown>);
}

export function toolResultDelivered(
  options: RequestOptions & { callId: string; generation: number; sessionId: string },
): ThreadEventCommitRequest {
  const payload: ToolResultDeliveredPayload = {
    callId: options.callId,
    generation: options.generation,
    sessionId: options.sessionId,
  };
  return buildRequest(
    options,
    'tool.result.delivered',
    payload as unknown as Record<string, unknown>,
  );
}

export function toolOutcomeReconciled(
  options: RequestOptions & {
    callId: string;
    generation: number;
    sessionId: string;
    outcome: 'executed' | 'absent';
    resultDigest?: string | null;
  },
): ThreadEventCommitRequest {
  const payload: ToolOutcomeReconciledPayload = {
    callId: options.callId,
    generation: options.generation,
    sessionId: options.sessionId,
    outcome: options.outcome,
    resultDigest:
      options.outcome === 'executed' ? (options.resultDigest ?? 'digest-reconciled') : null,
  };
  return buildRequest(
    options,
    'tool.outcome.reconciled',
    payload as unknown as Record<string, unknown>,
  );
}

export function postHocBranchLineageRequest(
  options: RequestOptions & {
    sourceThreadId: string;
    sourceThrough: number;
    sourcePrefixDigest: string;
  },
): ThreadEventCommitRequest {
  return {
    ...buildRequest(options, 'thread.archived', {}),
    kind: 'thread.branched',
    payload: {
      sourceThreadId: options.sourceThreadId,
      sourceThrough: options.sourceThrough,
      sourcePrefixDigest: options.sourcePrefixDigest,
    },
  } as unknown as ThreadEventCommitRequest;
}

export function bindingCreated(
  options: RequestOptions & {
    bindingId?: string;
    capability?: string;
    externalId?: string;
    recipient?: string;
    sessionId: string;
    generation: number;
  },
): ThreadEventCommitRequest {
  return buildRequest(options, 'binding.created', {
    bindingId: options.bindingId ?? 'binding-a',
    capability: options.capability ?? 'external-job',
    externalId: options.externalId ?? 'external-1',
    recipient: options.recipient ?? 'recipient-a',
    sessionId: options.sessionId,
    generation: options.generation,
  });
}

export function bindingResultReceived(
  options: RequestOptions & {
    bindingId?: string;
    recipient?: string;
    resultDigest?: string;
    generation: number;
  },
): ThreadEventCommitRequest {
  return buildRequest(options, 'binding.result.received', {
    bindingId: options.bindingId ?? 'binding-a',
    recipient: options.recipient ?? 'recipient-a',
    resultDigest: options.resultDigest ?? 'digest-a',
    generation: options.generation,
  });
}

export function bindingResultDelivered(
  options: RequestOptions & {
    bindingId?: string;
    recipient?: string;
    resultDigest?: string;
    sessionId: string;
    generation: number;
  },
): ThreadEventCommitRequest {
  return buildRequest(options, 'binding.result.delivered', {
    bindingId: options.bindingId ?? 'binding-a',
    recipient: options.recipient ?? 'recipient-a',
    resultDigest: options.resultDigest ?? 'digest-a',
    sessionId: options.sessionId,
    generation: options.generation,
  });
}

export function bindingReconciled(
  options: RequestOptions & {
    bindingId?: string;
    outcome: 'received' | 'absent';
    resultDigest?: string | null;
    reconcileRef?: string;
    sessionId: string;
    generation: number;
  },
): ThreadEventCommitRequest {
  return buildRequest(options, 'binding.reconciled', {
    bindingId: options.bindingId ?? 'binding-a',
    outcome: options.outcome,
    resultDigest:
      options.outcome === 'received'
        ? (options.resultDigest ?? 'digest-reconciled')
        : null,
    reconcileRef: options.reconcileRef ?? 'reconcile-1',
    sessionId: options.sessionId,
    generation: options.generation,
  });
}

/**
 * 独立投影判据：直接扫描事实求最后 head、历史 head、进行中的接续候选、
 * 待处理输入与归档事实，不调用生产投影/提交实现。
 */
export function oracleProjection(prefix: readonly EventEnvelope[]): FrameworkControlProjection {
  if (prefix.length === 0) {
    throw new Error('oracle requires a non-empty committed prefix');
  }
  const first = prefix[0];
  if (first.kind !== 'thread.created') {
    throw new Error('oracle requires thread.created as the first fact');
  }

  const threadId = first.threadId;
  let headSessionId = first.payload.initialSessionId;
  let generation = first.payload.generation;
  let runtimeStatus: RuntimeStatus = 'running';
  const historicalSessionIds: string[] = [];
  let succession: SuccessionProjection | null = null;
  const acceptedInputIds: string[] = [];
  const consumedInputIds = new Set<string>();
  let archived = false;
  let deleted = false;

  for (const fact of prefix) {
    switch (fact.kind) {
      case 'thread.created':
        break;
      case 'succession.requested':
        succession = {
          successionId: fact.payload.successionId,
          candidateSessionId: fact.payload.candidateSessionId,
          phase: 'preparing',
        };
        break;
      case 'session.successor.prepared':
        if (succession !== null) {
          succession = {
            successionId: succession.successionId,
            candidateSessionId: succession.candidateSessionId,
            phase: 'prepared',
          };
        }
        break;
      case 'session.successor.ready':
        if (succession !== null) {
          succession = {
            successionId: succession.successionId,
            candidateSessionId: succession.candidateSessionId,
            phase: 'ready',
          };
        }
        break;
      case 'thread.head.advanced':
        historicalSessionIds.push(headSessionId);
        headSessionId = fact.payload.toSessionId;
        succession = null;
        break;
      case 'succession.failed':
        succession = null;
        break;
      case 'runtime.stopped':
        runtimeStatus = 'stopped';
        break;
      case 'runtime.recovered':
        generation = fact.payload.generation;
        runtimeStatus = 'running';
        break;
      case 'input.accepted':
        acceptedInputIds.push(fact.payload.inputId);
        break;
      case 'input.consumed':
        consumedInputIds.add(fact.payload.inputId);
        break;
      case 'thread.archived':
        archived = true;
        succession = null;
        runtimeStatus = 'stopped';
        break;
      case 'thread.unarchived':
        archived = false;
        succession = null;
        runtimeStatus = 'stopped';
        break;
      case 'thread.deleted':
        archived = true;
        deleted = true;
        succession = null;
        runtimeStatus = 'stopped';
        break;
    }
  }

  const headFrozen = !deleted && !archived && succession !== null;
  return {
    threadId,
    through: prefix.length,
    headSessionId,
    authority:
      deleted || archived || headFrozen || runtimeStatus !== 'running'
        ? null
        : { threadId, sessionId: headSessionId, generation },
    pendingInputIds: acceptedInputIds.filter((inputId) => !consumedInputIds.has(inputId)),
    archived,
    deleted,
    headFrozen,
    succession,
    historicalSessionIds,
    runtimeGeneration: generation,
    runtimeStatus,
  };
}

export interface AcceptedRecord {
  readonly request: ThreadEventCommitRequest;
  readonly fact: EventEnvelope;
}

export type RawAction =
  | { readonly type: 'head'; readonly sessionId: string; readonly prepare?: boolean }
  | { readonly type: 'accept'; readonly inputId: string }
  | { readonly type: 'consume'; readonly pick: number }
  | { readonly type: 'archive' }
  | { readonly type: 'unarchive' }
  | { readonly type: 'delete' }
  | { readonly type: 'recover' };

export interface HistoryScript {
  readonly initialSessionId: string;
  readonly generation: number;
  readonly actions: readonly RawAction[];
}

export interface HistoryRun {
  readonly prefix: readonly EventEnvelope[];
  readonly records: readonly AcceptedRecord[];
  readonly branches: {
    readonly head: number;
    readonly accept: number;
    readonly consume: number;
    readonly archive: number;
    readonly unarchive: number;
    readonly delete: number;
    readonly recover: number;
  };
}

/**
 * 按可达状态顺序提交一份合法历史；每一步都对照独立判据、零起点重建
 * 与前缀不变性。无法在当前状态成立的动作被跳过，不制造非法前缀。
 *
 * `head` 动作展开为完整接续序列：requested -> prepared -> ready -> head.advanced。
 */
export function runValidHistory(script: HistoryScript): HistoryRun {
  let prefix: EventEnvelope[] = [];
  const records: AcceptedRecord[] = [];
  const acceptedInputIds = new Set<string>();
  const pendingInputIds: string[] = [];
  const historicalSessionIds = new Set<string>();
  const branches = { head: 0, accept: 0, consume: 0, archive: 0, unarchive: 0, delete: 0, recover: 0 };
  let keyCounter = 0;
  let eventCounter = 0;
  let successionCounter = 0;
  let archived = false;
  let deleted = false;
  let headSessionId = script.initialSessionId;
  let generation = script.generation;
  let runtimeStatus: RuntimeStatus = 'running';
  let activeSuccession = false;

  const commitAccepted = (request: ThreadEventCommitRequest): EventEnvelope => {
    const before = structuredClone(prefix);
    const result = commitThreadEvent(prefix, request);
    if (result.status !== 'committed') {
      throw new Error(
        `expected committed, got ${result.status} (${'reason' in result ? result.reason : 'n/a'}): ${
          'message' in result ? result.message : ''
        }`,
      );
    }
    if (JSON.stringify(prefix) !== JSON.stringify(before)) {
      throw new Error('commitThreadEvent mutated the committed prefix');
    }
    const nextPrefix = [...prefix, result.fact];
    const expected = oracleProjection(nextPrefix);
    if (JSON.stringify(result.projection) !== JSON.stringify(expected)) {
      throw new Error(
        `commit projection mismatch at position ${result.fact.position}: ${JSON.stringify(
          result.projection,
        )} !== ${JSON.stringify(expected)}`,
      );
    }
    if (JSON.stringify(rebuildFrameworkControlProjection(nextPrefix)) !== JSON.stringify(expected)) {
      throw new Error(`zero-based rebuild mismatch at position ${result.fact.position}`);
    }
    const validation = validateCommittedPrefix(nextPrefix);
    if (!validation.valid || JSON.stringify(validation.projection) !== JSON.stringify(expected)) {
      throw new Error(`prefix validation mismatch at position ${result.fact.position}`);
    }
    prefix = nextPrefix;
    records.push({ request, fact: result.fact });
    return result.fact;
  };

  const nextRequest = (kind: ThreadEventKind, payload: Record<string, unknown>, cause: string) => {
    keyCounter += 1;
    eventCounter += 1;
    return buildRequest(
      {
        expectedPosition: prefix.length + 1,
        idempotencyKey: `k-${keyCounter}`,
        eventId: `e-${eventCounter}`,
        cause,
      },
      kind,
      payload,
    );
  };

  commitAccepted(
    buildRequest(
      {
        expectedPosition: 1,
        idempotencyKey: 'k-create',
        eventId: 'e-create',
        cause: 'create',
      },
      'thread.created',
      {
        initialSessionId: script.initialSessionId,
        generation: script.generation,
      },
    ),
  );

  for (const action of script.actions) {
    if (deleted) break;
    switch (action.type) {
      case 'head': {
        if (
          archived
          || runtimeStatus !== 'running'
          || activeSuccession
          || action.sessionId === headSessionId
          || historicalSessionIds.has(action.sessionId)
        ) {
          break;
        }
        successionCounter += 1;
        const successionId = `succ-${successionCounter}`;
        commitAccepted(
          nextRequest(
            'succession.requested',
            { successionId, candidateSessionId: action.sessionId },
            'succession',
          ),
        );
        activeSuccession = true;
        if (action.prepare) {
          commitAccepted(
            nextRequest(
              'session.successor.prepared',
              { successionId, candidateSessionId: action.sessionId },
              'succession',
            ),
          );
        }
        commitAccepted(
          nextRequest(
            'session.successor.ready',
            { successionId, candidateSessionId: action.sessionId },
            'succession',
          ),
        );
        commitAccepted(
          nextRequest(
            'thread.head.advanced',
            { successionId, fromSessionId: headSessionId, toSessionId: action.sessionId },
            'succession',
          ),
        );
        historicalSessionIds.add(headSessionId);
        headSessionId = action.sessionId;
        activeSuccession = false;
        branches.head += 1;
        break;
      }
      case 'accept': {
        if (archived || acceptedInputIds.has(action.inputId)) break;
        commitAccepted(nextRequest('input.accepted', { inputId: action.inputId, text: `text:${action.inputId}` }, 'input'));
        acceptedInputIds.add(action.inputId);
        pendingInputIds.push(action.inputId);
        branches.accept += 1;
        break;
      }
      case 'consume': {
        if (
          archived
          || runtimeStatus !== 'running'
          || activeSuccession
          || pendingInputIds.length === 0
        ) {
          break;
        }
        const index = action.pick % pendingInputIds.length;
        const inputId = pendingInputIds[index];
        commitAccepted(
          nextRequest('input.consumed', { inputId, sessionId: headSessionId }, 'consume'),
        );
        pendingInputIds.splice(index, 1);
        branches.consume += 1;
        break;
      }
      case 'archive': {
        if (archived) break;
        commitAccepted(nextRequest('thread.archived', {}, 'archive'));
        branches.archive += 1;
        archived = true;
        activeSuccession = false;
        runtimeStatus = 'stopped';
        break;
      }
      case 'unarchive': {
        if (!archived || deleted) break;
        commitAccepted(nextRequest('thread.unarchived', {}, 'unarchive'));
        branches.unarchive += 1;
        archived = false;
        activeSuccession = false;
        runtimeStatus = 'stopped';
        break;
      }
      case 'delete': {
        if (!archived || deleted) break;
        commitAccepted(nextRequest('thread.deleted', {}, 'delete'));
        branches.delete += 1;
        archived = true;
        deleted = true;
        activeSuccession = false;
        runtimeStatus = 'stopped';
        break;
      }
      case 'recover': {
        if (archived || deleted || runtimeStatus === 'running') break;
        commitAccepted(
          nextRequest(
            'runtime.recovered',
            { fromGeneration: generation, generation: generation + 1 },
            'recover',
          ),
        );
        branches.recover += 1;
        generation += 1;
        runtimeStatus = 'running';
        break;
      }
    }
  }

  return { prefix, records, branches };
}
