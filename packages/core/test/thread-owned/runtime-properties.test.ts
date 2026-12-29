/**
 * WO-04 性质测试：
 * 1. 独立参考状态机驱动纯函数：覆盖世代 fence、停机/恢复、输入与接续隔离、
 *    工具 started / stored / delivered / absent / unknown 与核对收敛，
 *    不调用生产迁移代码求期望值。
 * 2. 真实 store + ThreadRuntime + 外部副作用见证（计数在 Core 之外）：
 *    生成启动、执行、崩溃窗口、恢复、核对、交付、停止、旧代请求、重启与
 *    快照丢弃序列，逐步对照独立参考与外部计数，断言 NoSilentRepeat / Evidence。
 */

import { afterAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ThreadEventStore,
  openJsonlThreadStore,
  ThreadRuntime,
  commitThreadEvent,
  projectToolOutcomes,
  rebuildFrameworkControlProjection,
  recoverThreadRuntime,
  toolEffectIdempotencyKey,
  validateCommittedPrefix,
} from '../../src/core/thread-owned/index.js';
import type {
  EventEnvelope,
  FrameworkControlProjection,
  RuntimeStatus,
  ThreadEventCommitRequest,
  ThreadEventRejectionReason,
  ToolCallStatus,
  ToolEffectCheckpoint,
  ToolEffectRequest,
  ToolEffectResult,
  ToolOutcomeProjection,
  ToolReconcileEvidence,
  ToolReconcileRequest,
  ToolSideEffectAdapter,
} from '../../src/core/thread-owned/index.js';
import { THREAD_A, oracleProjection, threadCreated } from './helpers.js';
import { createFileStoreTestSupport } from './file-store-test-support.js';

const SESSIONS = ['s0', 's1', 's2'] as const;
const INPUTS = ['in-0', 'in-1', 'in-2'] as const;
const CALL_IDS = ['c0', 'c1', 'c2', 'c3', 'c4'] as const;
const propRoots: string[] = [];

afterAll(async () => {
  await Promise.all(propRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

interface RefCall {
  callId: string;
  toolName: string;
  sessionId: string;
  generation: number;
  status: 'started' | 'stored' | 'delivered' | 'absent';
  resultDigest: string | null;
}

interface RefSuccession {
  successionId: string;
  candidateSessionId: string;
  phase: 'preparing' | 'ready';
}

interface RefState {
  headSessionId: string;
  generation: number;
  runtimeStatus: RuntimeStatus;
  succession: RefSuccession | null;
  usedSuccessionIds: Set<string>;
  accepted: Set<string>;
  pending: string[];
  history: string[];
  calls: Map<string, RefCall>;
}

type Step =
  | { readonly type: 'start'; readonly callPick: number }
  | { readonly type: 'start-stale' }
  | { readonly type: 'start-payload-stale'; readonly callPick: number }
  | { readonly type: 'start-old-session'; readonly callPick: number }
  | { readonly type: 'store'; readonly callPick: number }
  | { readonly type: 'store-stale'; readonly callPick: number }
  | { readonly type: 'store-payload-stale'; readonly callPick: number }
  | { readonly type: 'deliver'; readonly callPick: number }
  | { readonly type: 'deliver-stale'; readonly callPick: number }
  | { readonly type: 'reconcile-executed'; readonly callPick: number }
  | { readonly type: 'reconcile-absent'; readonly callPick: number }
  | { readonly type: 'reconcile-stale'; readonly callPick: number }
  | { readonly type: 'stop' }
  | { readonly type: 'stop-stale' }
  | { readonly type: 'recover' }
  | { readonly type: 'recover-stale' }
  | { readonly type: 'recover-bad-next' }
  | { readonly type: 'accept'; readonly inputPick: number }
  | { readonly type: 'accept-duplicate'; readonly inputPick: number }
  | { readonly type: 'consume'; readonly inputPick: number }
  | { readonly type: 'consume-stale'; readonly inputPick: number }
  | { readonly type: 'consume-old-session'; readonly inputPick: number }
  | { readonly type: 'request-succession'; readonly candidatePick: number }
  | { readonly type: 'request-succession-stale'; readonly candidatePick: number }
  | { readonly type: 'ready' }
  | { readonly type: 'ready-mismatch' }
  | { readonly type: 'advance' }
  | { readonly type: 'fail' };

interface Prediction {
  readonly status: 'committed' | 'rejected';
  readonly reason?: ThreadEventRejectionReason;
  readonly next: RefState;
}

function callIdOf(pick: number): string {
  return CALL_IDS[pick % CALL_IDS.length];
}

function cloneRef(ref: RefState): RefState {
  return {
    headSessionId: ref.headSessionId,
    generation: ref.generation,
    runtimeStatus: ref.runtimeStatus,
    succession: ref.succession === null ? null : { ...ref.succession },
    usedSuccessionIds: new Set(ref.usedSuccessionIds),
    accepted: new Set(ref.accepted),
    pending: [...ref.pending],
    history: [...ref.history],
    calls: new Map([...ref.calls].map(([id, call]) => [id, { ...call }])),
  };
}

function refEffectiveToolStatus(ref: RefState, call: RefCall): ToolCallStatus {
  if (call.status !== 'started') return call.status;
  if (ref.runtimeStatus === 'stopped' || ref.generation !== call.generation) {
    return 'unknown';
  }
  return 'started';
}

function buildRefProjection(ref: RefState, through: number): FrameworkControlProjection {
  const frozen = ref.succession !== null;
  return {
    threadId: THREAD_A,
    through,
    headSessionId: ref.headSessionId,
    authority:
      ref.runtimeStatus === 'running' && !frozen
        ? { threadId: THREAD_A, sessionId: ref.headSessionId, generation: ref.generation }
        : null,
    pendingInputIds: [...ref.pending],
    archived: false,
    deleted: false,
    headFrozen: frozen,
    succession: ref.succession === null ? null : { ...ref.succession },
    historicalSessionIds: [...ref.history],
    runtimeGeneration: ref.generation,
    runtimeStatus: ref.runtimeStatus,
  };
}

function buildRefToolOutcomes(ref: RefState, through: number): ToolOutcomeProjection {
  return {
    threadId: THREAD_A,
    through,
    runtimeGeneration: ref.generation,
    runtimeStatus: ref.runtimeStatus,
    calls: [...ref.calls.values()].map((call) => ({
      callId: call.callId,
      toolName: call.toolName,
      sessionId: call.sessionId,
      generation: call.generation,
      status: refEffectiveToolStatus(ref, call),
      resultDigest: call.resultDigest,
    })),
  };
}

function pendingPick(ref: RefState, pick: number): string {
  if (ref.pending.length > 0) {
    return ref.pending[pick % ref.pending.length];
  }
  return INPUTS[pick % INPUTS.length];
}

function staleGeneration(generation: number): number {
  return generation === 1 ? 2 : generation - 1;
}

interface BuiltStep {
  readonly request: ThreadEventCommitRequest;
  readonly step: Step;
}

function buildRequestForStep(
  step: Step,
  ref: RefState,
  position: number,
  counter: number,
): BuiltStep {
  const stale = staleGeneration(ref.generation);
  const base = {
    threadId: THREAD_A,
    expectedPosition: position,
    idempotencyKey: `k-${counter}`,
    eventId: `e-${counter}`,
    cause: 'property',
  };
  const current = ref.generation;
  const toolPayload = (callPick: number, generation: number, sessionId: string) => ({
    callId: callIdOf(callPick),
    generation,
    sessionId,
    toolName: 'prop-tool',
  });
  const storePayload = (callPick: number, generation: number, sessionId: string) => ({
    callId: callIdOf(callPick),
    generation,
    sessionId,
    resultDigest: `digest-${callIdOf(callPick)}-${counter}`,
  });
  const deliverPayload = (callPick: number, generation: number, sessionId: string) => ({
    callId: callIdOf(callPick),
    generation,
    sessionId,
  });
  const reconcilePayload = (
    callPick: number,
    generation: number,
    sessionId: string,
    outcome: 'executed' | 'absent',
  ) => ({
    callId: callIdOf(callPick),
    generation,
    sessionId,
    outcome,
    resultDigest: outcome === 'executed' ? `digest-${callIdOf(callPick)}-${counter}` : null,
  });
  const successionRequest = (candidatePick: number) => ({
    successionId: `succ-${counter}`,
    candidateSessionId: SESSIONS[candidatePick % SESSIONS.length],
  });
  const active = ref.succession;

  const wrap = (
    kind: ThreadEventCommitRequest['kind'],
    payload: Record<string, unknown>,
    expectedGeneration: number = current,
  ): ThreadEventCommitRequest =>
    ({
      ...base,
      expectedGeneration,
      kind,
      payload,
    }) as unknown as ThreadEventCommitRequest;

  switch (step.type) {
    case 'start':
      return {
        step,
        request: wrap(
          'tool.call.started',
          toolPayload(step.callPick, current, ref.headSessionId),
        ),
      };
    case 'start-stale':
      return {
        step,
        request: wrap(
          'tool.call.started',
          toolPayload(2, current, ref.headSessionId),
          stale,
        ),
      };
    case 'start-payload-stale':
      return {
        step,
        request: wrap(
          'tool.call.started',
          toolPayload(step.callPick, stale, ref.headSessionId),
          current,
        ),
      };
    case 'start-old-session':
      return {
        step,
        request: wrap(
          'tool.call.started',
          toolPayload(step.callPick, current, `${ref.headSessionId}-old`),
          current,
        ),
      };
    case 'store':
      return {
        step,
        request: wrap(
          'tool.result.stored',
          storePayload(step.callPick, current, ref.headSessionId),
        ),
      };
    case 'store-stale':
      return {
        step,
        request: wrap(
          'tool.result.stored',
          storePayload(step.callPick, current, ref.headSessionId),
          stale,
        ),
      };
    case 'store-payload-stale':
      return {
        step,
        request: wrap(
          'tool.result.stored',
          storePayload(step.callPick, stale, ref.headSessionId),
          current,
        ),
      };
    case 'deliver':
      return {
        step,
        request: wrap(
          'tool.result.delivered',
          deliverPayload(step.callPick, current, ref.headSessionId),
        ),
      };
    case 'deliver-stale':
      return {
        step,
        request: wrap(
          'tool.result.delivered',
          deliverPayload(step.callPick, current, ref.headSessionId),
          stale,
        ),
      };
    case 'reconcile-executed':
      return {
        step,
        request: wrap(
          'tool.outcome.reconciled',
          reconcilePayload(step.callPick, current, ref.headSessionId, 'executed'),
        ),
      };
    case 'reconcile-absent':
      return {
        step,
        request: wrap(
          'tool.outcome.reconciled',
          reconcilePayload(step.callPick, current, ref.headSessionId, 'absent'),
        ),
      };
    case 'reconcile-stale':
      return {
        step,
        request: wrap(
          'tool.outcome.reconciled',
          reconcilePayload(step.callPick, current, ref.headSessionId, 'executed'),
          stale,
        ),
      };
    case 'stop':
      return {
        step,
        request: wrap('runtime.stopped', { generation: current, reason: 'property' }),
      };
    case 'stop-stale':
      return {
        step,
        request: wrap(
          'runtime.stopped',
          { generation: stale, reason: 'property' },
          stale,
        ),
      };
    case 'recover':
      return {
        step,
        request: wrap('runtime.recovered', {
          fromGeneration: current,
          generation: current + 1,
        }),
      };
    case 'recover-stale':
      return {
        step,
        request: wrap(
          'runtime.recovered',
          { fromGeneration: stale, generation: stale + 1 },
          stale,
        ),
      };
    case 'recover-bad-next':
      return {
        step,
        request: wrap('runtime.recovered', {
          fromGeneration: current,
          generation: current + 2,
        }),
      };
    case 'accept':
    case 'accept-duplicate':
      return {
        step,
        request: wrap('input.accepted', {
          inputId: INPUTS[step.inputPick % INPUTS.length],
          text: `text:${INPUTS[step.inputPick % INPUTS.length]}`,
        }),
      };
    case 'consume':
      return {
        step,
        request: wrap('input.consumed', {
          inputId: pendingPick(ref, step.inputPick),
          sessionId: ref.headSessionId,
        }),
      };
    case 'consume-stale':
      return {
        step,
        request: wrap(
          'input.consumed',
          { inputId: pendingPick(ref, step.inputPick), sessionId: ref.headSessionId },
          stale,
        ),
      };
    case 'consume-old-session':
      return {
        step,
        request: wrap('input.consumed', {
          inputId: pendingPick(ref, step.inputPick),
          sessionId: `${ref.headSessionId}-old`,
        }),
      };
    case 'request-succession':
      return {
        step,
        request: wrap('succession.requested', successionRequest(step.candidatePick)),
      };
    case 'request-succession-stale':
      return {
        step,
        request: wrap(
          'succession.requested',
          successionRequest(step.candidatePick),
          stale,
        ),
      };
    case 'ready':
    case 'ready-mismatch': {
      const id = active === null
        ? 'succ-missing'
        : step.type === 'ready-mismatch'
          ? `${active.successionId}-wrong`
          : active.successionId;
      const candidate = active === null ? SESSIONS[0] : active.candidateSessionId;
      return {
        step,
        request: wrap('session.successor.ready', { successionId: id, candidateSessionId: candidate }),
      };
    }
    case 'advance': {
      const id = active === null ? 'succ-missing' : active.successionId;
      const toSessionId = active === null ? SESSIONS[1] : active.candidateSessionId;
      return {
        step,
        request: wrap('thread.head.advanced', {
          successionId: id,
          fromSessionId: ref.headSessionId,
          toSessionId,
        }),
      };
    }
    case 'fail': {
      const id = active === null ? 'succ-missing' : active.successionId;
      const candidate = active === null ? SESSIONS[0] : active.candidateSessionId;
      return {
        step,
        request: wrap('succession.failed', {
          successionId: id,
          candidateSessionId: candidate,
          reason: 'property-failure',
        }),
      };
    }
  }
}

function commitResult(next: RefState): Prediction {
  return { status: 'committed', next };
}

function rejectRef(ref: RefState, reason: ThreadEventRejectionReason): Prediction {
  return { status: 'rejected', reason, next: ref };
}

/** 独立参考迁移：只读取参考状态与请求值，不调用生产迁移/投影实现。 */
function predictRequest(ref: RefState, request: ThreadEventCommitRequest): Prediction {
  const payload = request.payload as Record<string, unknown>;
  if (
    request.expectedGeneration !== undefined
    && request.expectedGeneration !== ref.generation
  ) {
    return rejectRef(ref, 'stale_generation');
  }
  switch (request.kind) {
    case 'thread.created':
      return rejectRef(ref, 'thread_already_exists');
    case 'input.accepted': {
      const inputId = payload.inputId as string;
      if (ref.accepted.has(inputId)) return rejectRef(ref, 'input_conflict');
      const next = cloneRef(ref);
      next.accepted.add(inputId);
      next.pending.push(inputId);
      return commitResult(next);
    }
    case 'input.consumed': {
      if (ref.runtimeStatus !== 'running') return rejectRef(ref, 'runtime_not_running');
      if (ref.succession !== null) return rejectRef(ref, 'succession_active');
      if (payload.sessionId !== ref.headSessionId) {
        return rejectRef(ref, 'session_not_authority');
      }
      const inputId = payload.inputId as string;
      if (!ref.pending.includes(inputId)) return rejectRef(ref, 'input_not_pending');
      const next = cloneRef(ref);
      next.pending.splice(next.pending.indexOf(inputId), 1);
      return commitResult(next);
    }
    case 'succession.requested': {
      if (ref.runtimeStatus !== 'running') return rejectRef(ref, 'runtime_not_running');
      const successionId = payload.successionId as string;
      const candidate = payload.candidateSessionId as string;
      if (ref.usedSuccessionIds.has(successionId)) {
        return rejectRef(ref, 'succession_id_conflict');
      }
      if (ref.succession !== null) return rejectRef(ref, 'succession_active');
      if (candidate === ref.headSessionId || ref.history.includes(candidate)) {
        return rejectRef(ref, 'session_history_conflict');
      }
      const next = cloneRef(ref);
      next.usedSuccessionIds.add(successionId);
      next.succession = { successionId, candidateSessionId: candidate, phase: 'preparing' };
      return commitResult(next);
    }
    case 'session.successor.ready': {
      if (ref.runtimeStatus !== 'running') return rejectRef(ref, 'runtime_not_running');
      const active = ref.succession;
      if (active === null) return rejectRef(ref, 'succession_not_active');
      if (
        active.successionId !== payload.successionId
        || active.candidateSessionId !== payload.candidateSessionId
      ) {
        return rejectRef(ref, 'succession_mismatch');
      }
      if (active.phase === 'ready') return rejectRef(ref, 'succession_phase_conflict');
      const next = cloneRef(ref);
      next.succession = { ...active, phase: 'ready' };
      return commitResult(next);
    }
    case 'thread.head.advanced': {
      if (ref.runtimeStatus !== 'running') return rejectRef(ref, 'runtime_not_running');
      const active = ref.succession;
      if (active === null) return rejectRef(ref, 'succession_not_active');
      if (
        active.successionId !== payload.successionId
        || active.candidateSessionId !== payload.toSessionId
        || ref.headSessionId !== payload.fromSessionId
      ) {
        return rejectRef(ref, 'succession_mismatch');
      }
      if (active.phase !== 'ready') return rejectRef(ref, 'succession_not_ready');
      if (
        payload.toSessionId === ref.headSessionId
        || ref.history.includes(payload.toSessionId as string)
      ) {
        return rejectRef(ref, 'session_history_conflict');
      }
      const next = cloneRef(ref);
      next.history.push(ref.headSessionId);
      next.headSessionId = payload.toSessionId as string;
      next.succession = null;
      return commitResult(next);
    }
    case 'succession.failed': {
      if (ref.runtimeStatus !== 'running') return rejectRef(ref, 'runtime_not_running');
      const active = ref.succession;
      if (active === null) return rejectRef(ref, 'succession_not_active');
      if (
        active.successionId !== payload.successionId
        || active.candidateSessionId !== payload.candidateSessionId
      ) {
        return rejectRef(ref, 'succession_mismatch');
      }
      const next = cloneRef(ref);
      next.succession = null;
      return commitResult(next);
    }
    case 'runtime.stopped': {
      if (payload.generation !== ref.generation) return rejectRef(ref, 'stale_generation');
      if (ref.runtimeStatus !== 'running') return rejectRef(ref, 'runtime_phase_conflict');
      const next = cloneRef(ref);
      next.runtimeStatus = 'stopped';
      return commitResult(next);
    }
    case 'runtime.recovered': {
      if (payload.fromGeneration !== ref.generation) {
        return rejectRef(ref, 'stale_generation');
      }
      if (payload.generation !== ref.generation + 1) {
        return rejectRef(ref, 'runtime_generation_conflict');
      }
      const next = cloneRef(ref);
      next.generation = payload.generation as number;
      next.runtimeStatus = 'running';
      return commitResult(next);
    }
    case 'tool.call.started': {
      const guard = toolGuard(ref, payload.generation as number, payload.sessionId as string);
      if (guard !== null) return rejectRef(ref, guard);
      const callId = payload.callId as string;
      if (ref.calls.has(callId)) return rejectRef(ref, 'tool_call_conflict');
      const next = cloneRef(ref);
      next.calls.set(callId, {
        callId,
        toolName: payload.toolName as string,
        sessionId: payload.sessionId as string,
        generation: payload.generation as number,
        status: 'started',
        resultDigest: null,
      });
      return commitResult(next);
    }
    case 'tool.result.stored': {
      const guard = toolGuard(ref, payload.generation as number, payload.sessionId as string);
      if (guard !== null) return rejectRef(ref, guard);
      const callId = payload.callId as string;
      const call = ref.calls.get(callId);
      if (!call) return rejectRef(ref, 'tool_call_not_found');
      if (refEffectiveToolStatus(ref, call) !== 'started') {
        return rejectRef(ref, 'tool_state_conflict');
      }
      const next = cloneRef(ref);
      const nextCall = next.calls.get(callId)!;
      nextCall.status = 'stored';
      nextCall.resultDigest = payload.resultDigest as string;
      return commitResult(next);
    }
    case 'tool.result.delivered': {
      const guard = toolGuard(ref, payload.generation as number, payload.sessionId as string);
      if (guard !== null) return rejectRef(ref, guard);
      const callId = payload.callId as string;
      const call = ref.calls.get(callId);
      if (!call) return rejectRef(ref, 'tool_call_not_found');
      if (call.status !== 'stored') return rejectRef(ref, 'tool_state_conflict');
      const next = cloneRef(ref);
      next.calls.get(callId)!.status = 'delivered';
      return commitResult(next);
    }
    case 'tool.outcome.reconciled': {
      const guard = toolGuard(ref, payload.generation as number, payload.sessionId as string);
      if (guard !== null) return rejectRef(ref, guard);
      const callId = payload.callId as string;
      const call = ref.calls.get(callId);
      if (!call) return rejectRef(ref, 'tool_call_not_found');
      if (refEffectiveToolStatus(ref, call) !== 'unknown') {
        return rejectRef(ref, 'tool_state_conflict');
      }
      const next = cloneRef(ref);
      const nextCall = next.calls.get(callId)!;
      if (payload.outcome === 'executed') {
        nextCall.status = 'stored';
        nextCall.resultDigest = payload.resultDigest as string;
      } else {
        nextCall.status = 'absent';
        nextCall.resultDigest = null;
      }
      return commitResult(next);
    }
    default:
      throw new Error(`unexpected kind ${String(request.kind)} in reference model`);
  }
}

function toolGuard(
  ref: RefState,
  generation: number,
  sessionId: string,
): ThreadEventRejectionReason | null {
  if (ref.runtimeStatus !== 'running') return 'runtime_not_running';
  if (generation !== ref.generation) return 'stale_generation';
  if (ref.succession !== null) return 'succession_active';
  if (sessionId !== ref.headSessionId) return 'session_not_authority';
  return null;
}

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ type: fc.constant('start' as const), callPick: fc.nat({ max: 11 }) }),
  fc.record({ type: fc.constant('start-stale' as const) }),
  fc.record({
    type: fc.constant('start-payload-stale' as const),
    callPick: fc.nat({ max: 11 }),
  }),
  fc.record({
    type: fc.constant('start-old-session' as const),
    callPick: fc.nat({ max: 11 }),
  }),
  fc.record({ type: fc.constant('store' as const), callPick: fc.nat({ max: 11 }) }),
  fc.record({ type: fc.constant('store-stale' as const), callPick: fc.nat({ max: 11 }) }),
  fc.record({
    type: fc.constant('store-payload-stale' as const),
    callPick: fc.nat({ max: 11 }),
  }),
  fc.record({ type: fc.constant('deliver' as const), callPick: fc.nat({ max: 11 }) }),
  fc.record({ type: fc.constant('deliver-stale' as const), callPick: fc.nat({ max: 11 }) }),
  fc.record({
    type: fc.constant('reconcile-executed' as const),
    callPick: fc.nat({ max: 11 }),
  }),
  fc.record({
    type: fc.constant('reconcile-absent' as const),
    callPick: fc.nat({ max: 11 }),
  }),
  fc.record({
    type: fc.constant('reconcile-stale' as const),
    callPick: fc.nat({ max: 11 }),
  }),
  fc.record({ type: fc.constant('stop' as const) }),
  fc.record({ type: fc.constant('stop-stale' as const) }),
  fc.record({ type: fc.constant('recover' as const) }),
  fc.record({ type: fc.constant('recover-stale' as const) }),
  fc.record({ type: fc.constant('recover-bad-next' as const) }),
  fc.record({ type: fc.constant('accept' as const), inputPick: fc.nat({ max: 11 }) }),
  fc.record({
    type: fc.constant('accept-duplicate' as const),
    inputPick: fc.nat({ max: 11 }),
  }),
  fc.record({ type: fc.constant('consume' as const), inputPick: fc.nat({ max: 11 }) }),
  fc.record({ type: fc.constant('consume-stale' as const), inputPick: fc.nat({ max: 11 }) }),
  fc.record({
    type: fc.constant('consume-old-session' as const),
    inputPick: fc.nat({ max: 11 }),
  }),
  fc.record({
    type: fc.constant('request-succession' as const),
    candidatePick: fc.nat({ max: 11 }),
  }),
  fc.record({
    type: fc.constant('request-succession-stale' as const),
    candidatePick: fc.nat({ max: 11 }),
  }),
  fc.record({ type: fc.constant('ready' as const) }),
  fc.record({ type: fc.constant('ready-mismatch' as const) }),
  fc.record({ type: fc.constant('advance' as const) }),
  fc.record({ type: fc.constant('fail' as const) }),
);

const scriptArb = fc.record({
  generation: fc.integer({ min: 1, max: 9 }),
  steps: fc.array(stepArb, { minLength: 10, maxLength: 20 }),
});

const coverageSteps: readonly Step[] = [
  { type: 'deliver', callPick: 0 },
  { type: 'reconcile-executed', callPick: 0 },
  { type: 'start', callPick: 0 },
  { type: 'store-payload-stale', callPick: 0 },
  { type: 'store', callPick: 0 },
  { type: 'deliver', callPick: 0 },
  { type: 'start', callPick: 1 },
  { type: 'accept', inputPick: 0 },
  { type: 'accept-duplicate', inputPick: 0 },
  { type: 'consume', inputPick: 0 },
  { type: 'consume', inputPick: 0 },
  { type: 'accept', inputPick: 1 },
  { type: 'request-succession', candidatePick: 1 },
  { type: 'consume', inputPick: 0 },
  { type: 'start', callPick: 2 },
  { type: 'ready' },
  { type: 'advance' },
  { type: 'ready' },
  { type: 'request-succession', candidatePick: 2 },
  { type: 'fail' },
  { type: 'accept', inputPick: 2 },
  { type: 'consume-old-session', inputPick: 0 },
  { type: 'consume-stale', inputPick: 0 },
  { type: 'store-stale', callPick: 0 },
  { type: 'request-succession-stale', candidatePick: 1 },
  { type: 'stop' },
  { type: 'stop' },
  { type: 'consume', inputPick: 0 },
  { type: 'start', callPick: 3 },
  { type: 'recover' },
  { type: 'start', callPick: 2 },
  { type: 'start-payload-stale', callPick: 0 },
  { type: 'start-old-session', callPick: 0 },
  { type: 'recover' },
  { type: 'reconcile-executed', callPick: 2 },
  { type: 'reconcile-absent', callPick: 1 },
  { type: 'reconcile-executed', callPick: 2 },
  { type: 'store', callPick: 2 },
  { type: 'deliver', callPick: 1 },
  { type: 'store', callPick: 3 },
  { type: 'deliver', callPick: 3 },
  { type: 'reconcile-absent', callPick: 3 },
  { type: 'start', callPick: 3 },
  { type: 'start', callPick: 0 },
  { type: 'recover-bad-next' },
  { type: 'request-succession', candidatePick: 0 },
  { type: 'request-succession', candidatePick: 2 },
  { type: 'ready-mismatch' },
  { type: 'ready' },
  { type: 'ready' },
  { type: 'advance' },
  { type: 'recover' },
  { type: 'reconcile-absent', callPick: 3 },
];

describe('thread-owned runtime and tool outcome properties (WO-04)', () => {
  it('matches an independent reference state machine for generation fencing and tool three-state transitions', () => {
    const reached = {
      startedCalls: 0,
      storedResults: 0,
      deliveredResults: 0,
      reconciledExecuted: 0,
      reconciledAbsent: 0,
      staleGeneration: 0,
      runtimeNotRunning: 0,
      runtimePhaseConflict: 0,
      runtimeGenerationConflict: 0,
      successionActive: 0,
      sessionNotAuthority: 0,
      sessionHistoryConflict: 0,
      successionMismatch: 0,
      successionPhaseConflict: 0,
      successionNotActive: 0,
      inputConflict: 0,
      inputNotPending: 0,
      toolCallConflict: 0,
      toolCallNotFound: 0,
      toolStateConflict: 0,
      stopped: 0,
      recovered: 0,
    };

    fc.assert(
      fc.property(scriptArb, (script) => {
        let ref: RefState = {
          headSessionId: 's0',
          generation: script.generation,
          runtimeStatus: 'running',
          succession: null,
          usedSuccessionIds: new Set(),
          accepted: new Set(),
          pending: [],
          history: [],
          calls: new Map(),
        };
        let prefix: EventEnvelope[] = [];
        let counter = 0;

        const createRequest = threadCreated({
          expectedPosition: 1,
          idempotencyKey: 'k-create',
          eventId: 'e-create',
          cause: 'create',
          initialSessionId: 's0',
          generation: script.generation,
        });
        const created = commitThreadEvent(prefix, createRequest);
        expect(created.status).toBe('committed');
        if (created.status !== 'committed') return;
        prefix = [created.fact];
        expect(created.projection).toEqual(buildRefProjection(ref, 1));
        expectProjectionAndOutcomes(created.projection, prefix, ref);

        const allSteps: readonly Step[] = [...coverageSteps, ...script.steps];
        for (const step of allSteps) {
          counter += 1;
          const built = buildRequestForStep(step, ref, prefix.length + 1, counter);
          const prediction = predictRequest(ref, built.request);
          const before = structuredClone(prefix);
          const result = commitThreadEvent(prefix, built.request);
          expect(prefix).toEqual(before);
          expect(result.status, `step ${step.type} (${counter})`).toBe(prediction.status);
          if (prediction.status === 'rejected') {
            expect(result, `step ${step.type} (${counter})`).toMatchObject({
              status: 'rejected',
              reason: prediction.reason,
            });
            recordRejection(reached, prediction.reason as ThreadEventRejectionReason);
            expect(projectToolOutcomes(prefix)).toEqual(
              buildRefToolOutcomes(ref, prefix.length),
            );
            continue;
          }
          if (result.status !== 'committed') return;
          ref = prediction.next;
          prefix = [...prefix, result.fact];
          recordCommit(reached, built.request);
          expect(result.fact).toMatchObject({
            position: prefix.length,
            kind: built.request.kind,
            payload: built.request.payload,
          });
          expect(result.projection).toEqual(buildRefProjection(ref, prefix.length));
          expectProjectionAndOutcomes(result.projection, prefix, ref);
          expect(ref.history).not.toContain(ref.headSessionId);
          expect(new Set(ref.history).size).toBe(ref.history.length);
          expect(ref.pending.every((inputId) => ref.accepted.has(inputId))).toBe(true);
        }

        // 历史不变式：最终前缀与参考状态一致，投影可确定性重建。
        expect(projectToolOutcomes(prefix)).toEqual(buildRefToolOutcomes(ref, prefix.length));
        expect(prefix[0].kind).toBe('thread.created');
      }),
      { numRuns: 100 },
    );

    expect(reached.startedCalls).toBeGreaterThan(0);
    expect(reached.storedResults).toBeGreaterThan(0);
    expect(reached.deliveredResults).toBeGreaterThan(0);
    expect(reached.reconciledExecuted).toBeGreaterThan(0);
    expect(reached.reconciledAbsent).toBeGreaterThan(0);
    expect(reached.staleGeneration).toBeGreaterThan(0);
    expect(reached.runtimeNotRunning).toBeGreaterThan(0);
    expect(reached.runtimePhaseConflict).toBeGreaterThan(0);
    expect(reached.runtimeGenerationConflict).toBeGreaterThan(0);
    expect(reached.successionActive).toBeGreaterThan(0);
    expect(reached.sessionNotAuthority).toBeGreaterThan(0);
    expect(reached.sessionHistoryConflict).toBeGreaterThan(0);
    expect(reached.successionMismatch).toBeGreaterThan(0);
    expect(reached.successionPhaseConflict).toBeGreaterThan(0);
    expect(reached.successionNotActive).toBeGreaterThan(0);
    expect(reached.inputConflict).toBeGreaterThan(0);
    expect(reached.inputNotPending).toBeGreaterThan(0);
    expect(reached.toolCallConflict).toBeGreaterThan(0);
    expect(reached.toolCallNotFound).toBeGreaterThan(0);
    expect(reached.toolStateConflict).toBeGreaterThan(0);
    expect(reached.stopped).toBeGreaterThan(0);
    expect(reached.recovered).toBeGreaterThan(0);
  }, 30_000);

  it('keeps external effect counts, evidence and invariants across crash windows, recovery, reconcile and restarts', async () => {
    const reached = {
      executed: 0,
      stored: 0,
      delivered: 0,
      reconciledExecuted: 0,
      reconciledAbsent: 0,
      recoveries: 0,
      stops: 0,
      stopPhaseConflicts: 0,
      staleRejected: 0,
      runtimeNotRunning: 0,
      toolCallConflicts: 0,
      toolCallNotFound: 0,
      toolStateConflicts: 0,
      crashAfterCallStarted: 0,
      crashDuringSideEffect: 0,
      crashAfterSideEffect: 0,
      crashAfterResultStored: 0,
      crashBeforeDelivery: 0,
      crashAfterDelivery: 0,
      restarts: 0,
      snapshotRebuilds: 0,
      noReconcileNeeded: 0,
      unknownObserved: 0,
      effects: 0,
      invocations: 0,
    };

    type ExecuteCrash =
      | 'none'
      | 'after-call-started'
      | 'during-side-effect'
      | 'after-side-effect'
      | 'after-result-stored';
    type DeliverCrash = 'none' | 'before-delivery' | 'after-delivery';
    type Action =
      | {
          readonly type: 'execute';
          readonly callPick: number;
          readonly crash: ExecuteCrash;
        }
      | { readonly type: 'reconcile'; readonly callPick: number }
      | { readonly type: 'deliver'; readonly callPick: number; readonly crash: DeliverCrash }
      | { readonly type: 'recover' }
      | { readonly type: 'stop' }
      | { readonly type: 'stale-attempt'; readonly callPick: number }
      | { readonly type: 'restart' }
      | { readonly type: 'delete-snapshot' };

    const actionArb: fc.Arbitrary<Action> = fc.oneof(
      fc.record({
        type: fc.constant('execute' as const),
        callPick: fc.nat({ max: 11 }),
        crash: fc.constantFrom<ExecuteCrash>(
          'none',
          'after-call-started',
          'during-side-effect',
          'after-side-effect',
          'after-result-stored',
        ),
      }),
      fc.record({ type: fc.constant('reconcile' as const), callPick: fc.nat({ max: 11 }) }),
      fc.record({
        type: fc.constant('deliver' as const),
        callPick: fc.nat({ max: 11 }),
        crash: fc.constantFrom<DeliverCrash>('none', 'before-delivery', 'after-delivery'),
      }),
      fc.record({ type: fc.constant('recover' as const) }),
      fc.record({ type: fc.constant('stop' as const) }),
      fc.record({
        type: fc.constant('stale-attempt' as const),
        callPick: fc.nat({ max: 11 }),
      }),
      fc.record({ type: fc.constant('restart' as const) }),
      fc.record({ type: fc.constant('delete-snapshot' as const) }),
    );

    const planArb = fc.record({
      initialGeneration: fc.integer({ min: 1, max: 9 }),
      actions: fc.array(actionArb, { minLength: 4, maxLength: 9 }),
    });

    const coverageActions: readonly Action[] = [
      { type: 'deliver', callPick: 0, crash: 'none' },
      { type: 'reconcile', callPick: 0 },
      { type: 'execute', callPick: 0, crash: 'none' },
      { type: 'deliver', callPick: 0, crash: 'none' },
      { type: 'execute', callPick: 1, crash: 'after-side-effect' },
      { type: 'recover' },
      { type: 'reconcile', callPick: 1 },
      { type: 'deliver', callPick: 1, crash: 'none' },
      { type: 'execute', callPick: 0, crash: 'during-side-effect' },
      { type: 'execute', callPick: 2, crash: 'after-call-started' },
      { type: 'recover' },
      { type: 'reconcile', callPick: 2 },
      { type: 'execute', callPick: 2, crash: 'none' },
      { type: 'execute', callPick: 3, crash: 'during-side-effect' },
      { type: 'recover' },
      { type: 'reconcile', callPick: 3 },
      { type: 'stop' },
      { type: 'execute', callPick: 0, crash: 'none' },
      { type: 'deliver', callPick: 0, crash: 'none' },
      { type: 'stop' },
      { type: 'recover' },
      { type: 'stale-attempt', callPick: 0 },
      { type: 'execute', callPick: 4, crash: 'after-result-stored' },
      { type: 'deliver', callPick: 4, crash: 'before-delivery' },
      { type: 'deliver', callPick: 4, crash: 'after-delivery' },
      { type: 'deliver', callPick: 4, crash: 'none' },
      { type: 'restart' },
      { type: 'delete-snapshot' },
    ];

    type WitnessCall = {
      readonly callId: string;
      readonly toolName: string;
      readonly startGeneration: number;
      rawStatus: 'started' | 'stored' | 'delivered' | 'absent';
      resultDigest: string | null;
    };
    interface WitnessRef {
      generation: number;
      runtimeStatus: RuntimeStatus;
      calls: Map<string, WitnessCall>;
      effects: Map<string, number>;
    }

    class MemAdapter implements ToolSideEffectAdapter {
      private readonly effectByKey = new Map<string, { readonly digest: string }>();
      private readonly applications = new Map<string, number>();
      private readonly executeInvocations = new Map<string, number>();
      private readonly reconcileInvocations = new Map<string, number>();

      executeInvocationsOf(callId: string): number {
        return this.executeInvocations.get(callId) ?? 0;
      }

      reconcileInvocationsOf(callId: string): number {
        return this.reconcileInvocations.get(callId) ?? 0;
      }

      applicationsOf(callId: string): number {
        return this.applications.get(callId) ?? 0;
      }

      effectCount(threadId: string, callId: string): number {
        return this.effectByKey.has(toolEffectIdempotencyKey(threadId, callId)) ? 1 : 0;
      }

      async execute(
        request: ToolEffectRequest,
        checkpoint: ToolEffectCheckpoint,
      ): Promise<ToolEffectResult> {
        this.executeInvocations.set(
          request.callId,
          this.executeInvocationsOf(request.callId) + 1,
        );
        await checkpoint('during-side-effect');
        const existing = this.effectByKey.get(request.idempotencyKey);
        if (existing) {
          return { resultDigest: existing.digest };
        }
        const digest = `digest:${request.callId}`;
        this.effectByKey.set(request.idempotencyKey, { digest });
        this.applications.set(request.callId, this.applicationsOf(request.callId) + 1);
        return { resultDigest: digest };
      }

      async reconcile(request: ToolReconcileRequest): Promise<ToolReconcileEvidence> {
        this.reconcileInvocations.set(
          request.callId,
          this.reconcileInvocationsOf(request.callId) + 1,
        );
        const effect = this.effectByKey.get(request.idempotencyKey);
        return effect
          ? { outcome: 'executed', resultDigest: effect.digest }
          : { outcome: 'absent' };
      }
    }

    function effectiveStatus(ref: WitnessRef, call: WitnessCall): ToolCallStatus {
      if (call.rawStatus !== 'started') return call.rawStatus;
      if (ref.runtimeStatus === 'stopped' || ref.generation !== call.startGeneration) {
        return 'unknown';
      }
      return 'started';
    }

    function buildWitnessProjection(ref: WitnessRef, through: number): FrameworkControlProjection {
      return {
        threadId: THREAD_A,
        through,
        headSessionId: 's0',
        authority:
          ref.runtimeStatus === 'running'
            ? { threadId: THREAD_A, sessionId: 's0', generation: ref.generation }
            : null,
        pendingInputIds: [],
        archived: false,
        deleted: false,
        headFrozen: false,
        succession: null,
        historicalSessionIds: [],
        runtimeGeneration: ref.generation,
        runtimeStatus: ref.runtimeStatus,
      };
    }

    function buildWitnessOutcomes(ref: WitnessRef, through: number): ToolOutcomeProjection {
      return {
        threadId: THREAD_A,
        through,
        runtimeGeneration: ref.generation,
        runtimeStatus: ref.runtimeStatus,
        calls: [...ref.calls.values()].map((call) => ({
          callId: call.callId,
          toolName: call.toolName,
          sessionId: 's0',
          generation: call.startGeneration,
          status: effectiveStatus(ref, call),
          resultDigest: call.resultDigest,
        })),
      };
    }

    await fc.assert(
      fc.asyncProperty(planArb, async (plan) => {
        const root = await mkdtemp(join(tmpdir(), 'agentdev-thread-runtime-props-'));
        propRoots.push(root);
        const adapter = new MemAdapter();
        const ref: WitnessRef = {
          generation: plan.initialGeneration,
          runtimeStatus: 'running',
          calls: new Map(),
          effects: new Map(),
        };
        let store = openJsonlThreadStore({ rootDir: root });
        let activeCrash: string | null = null;
        const barrier = async (phase: string): Promise<void> => {
          if (activeCrash !== null && phase === activeCrash) {
            activeCrash = null;
            throw new Error(`injected barrier stop at ${phase}`);
          }
        };
        const makeRuntime = (): ThreadRuntime =>
          new ThreadRuntime({
            store,
            threadId: THREAD_A,
            sessionId: 's0',
            generation: ref.generation,
            runtimeBarrier: (context) => barrier(context.phase),
          });
        let runtime = makeRuntime();
        let counter = 0;
        const nextMeta = (tag: string) => {
          counter += 1;
          return {
            eventId: `e-${tag}-${counter}`,
            idempotencyKey: `k-${tag}-${counter}`,
            cause: tag,
          };
        };

        const created = await store.commit(
          threadCreated({
            expectedPosition: 1,
            idempotencyKey: 'k-create',
            eventId: 'e-create',
            cause: 'create',
            initialSessionId: 's0',
            generation: plan.initialGeneration,
          }),
        );
        expect(created.status).toBe('committed');

        const assertConsistent = async (): Promise<void> => {
          const runPrefix = await store.readCommittedPrefix(THREAD_A);
          const projection = await store.readProjection(THREAD_A);
          expect(projection).toEqual(buildWitnessProjection(ref, runPrefix.length));
          expect(projection).toEqual(oracleProjection(runPrefix));
          expect(projection).toEqual(rebuildFrameworkControlProjection(runPrefix));
          expect(validateCommittedPrefix(runPrefix)).toEqual({
            valid: true,
            threadId: THREAD_A,
            projection,
          });
          const outcomes = await store.readToolOutcomes(THREAD_A);
          expect(outcomes).toEqual(buildWitnessOutcomes(ref, runPrefix.length));
          expect(outcomes).toEqual(projectToolOutcomes(runPrefix));

          for (const callId of CALL_IDS) {
            const effect = adapter.effectCount(THREAD_A, callId);
            const expectedEffect = ref.effects.get(callId) ?? 0;
            const applications = adapter.applicationsOf(callId);
            const invocations = adapter.executeInvocationsOf(callId);
            expect(effect, `effect count ${callId}`).toBe(expectedEffect);
            expect(effect, `effect <= 1 ${callId}`).toBeLessThanOrEqual(1);
            expect(applications, `applications <= 1 ${callId}`).toBeLessThanOrEqual(1);
            expect(invocations, `invocations <= 1 ${callId}`).toBeLessThanOrEqual(1);
            const call = ref.calls.get(callId);
            if (!call) {
              expect(effect, `no effect without call ${callId}`).toBe(0);
              continue;
            }
            const status = effectiveStatus(ref, call);
            if (status === 'stored' || status === 'delivered') {
              expect(effect, `stored/delivered must have effect ${callId}`).toBe(1);
            } else if (status === 'absent') {
              expect(effect, `absent must have no effect ${callId}`).toBe(0);
            }
            if (status === 'unknown') reached.unknownObserved += 1;
          }
        };

        const runAction = async (action: Action): Promise<void> => {
          const callId =
            'callPick' in action ? CALL_IDS[action.callPick % CALL_IDS.length] : CALL_IDS[0];
          switch (action.type) {
            case 'execute': {
              const call = ref.calls.get(callId);
              if (ref.runtimeStatus === 'stopped') {
                const beforeInvocations = adapter.executeInvocationsOf(callId);
                expect(
                  await runtime.executeToolCall({ callId, toolName: 't' }, adapter, nextMeta('exec')),
                ).toMatchObject({ status: 'rejected', reason: 'runtime_not_running' });
                expect(adapter.executeInvocationsOf(callId)).toBe(beforeInvocations);
                reached.runtimeNotRunning += 1;
                return;
              }
              if (call) {
                const beforeInvocations = adapter.executeInvocationsOf(callId);
                expect(
                  await runtime.executeToolCall({ callId, toolName: 't' }, adapter, nextMeta('exec')),
                ).toMatchObject({ status: 'rejected', reason: 'tool_call_conflict' });
                expect(adapter.executeInvocationsOf(callId)).toBe(beforeInvocations);
                reached.toolCallConflicts += 1;
                return;
              }
              ref.calls.set(callId, {
                callId,
                toolName: 't',
                startGeneration: ref.generation,
                rawStatus: 'started',
                resultDigest: null,
              });
              ref.effects.set(callId, 0);
              activeCrash = action.crash === 'none' ? null : action.crash;
              if (action.crash === 'none') {
                const result = await runtime.executeToolCall(
                  { callId, toolName: 't', input: { callId } },
                  adapter,
                  nextMeta('exec'),
                );
                expect(result.status).toBe('executed');
                ref.calls.get(callId)!.rawStatus = 'stored';
                ref.calls.get(callId)!.resultDigest = `digest:${callId}`;
                ref.effects.set(callId, 1);
                expect(adapter.executeInvocationsOf(callId)).toBe(1);
                reached.executed += 1;
                reached.stored += 1;
                reached.invocations += 1;
                reached.effects += 1;
              } else {
                await expect(
                  runtime.executeToolCall(
                    { callId, toolName: 't', input: { callId } },
                    adapter,
                    nextMeta('exec'),
                  ),
                ).rejects.toThrow();
                activeCrash = null;
                if (action.crash === 'after-call-started') {
                  expect(adapter.executeInvocationsOf(callId)).toBe(0);
                  reached.crashAfterCallStarted += 1;
                } else if (action.crash === 'during-side-effect') {
                  expect(adapter.executeInvocationsOf(callId)).toBe(1);
                  reached.invocations += 1;
                  reached.crashDuringSideEffect += 1;
                } else if (action.crash === 'after-side-effect') {
                  expect(adapter.executeInvocationsOf(callId)).toBe(1);
                  ref.effects.set(callId, 1);
                  reached.invocations += 1;
                  reached.effects += 1;
                  reached.crashAfterSideEffect += 1;
                } else {
                  expect(adapter.executeInvocationsOf(callId)).toBe(1);
                  ref.calls.get(callId)!.rawStatus = 'stored';
                  ref.calls.get(callId)!.resultDigest = `digest:${callId}`;
                  ref.effects.set(callId, 1);
                  reached.invocations += 1;
                  reached.effects += 1;
                  reached.crashAfterResultStored += 1;
                  reached.stored += 1;
                }
              }
              return;
            }
            case 'reconcile': {
              if (ref.runtimeStatus === 'stopped') {
                expect(
                  await runtime.reconcileToolCall(callId, adapter, nextMeta('rec')),
                ).toMatchObject({ status: 'rejected', reason: 'runtime_not_running' });
                reached.runtimeNotRunning += 1;
                return;
              }
              const call = ref.calls.get(callId);
              if (!call) {
                expect(
                  await runtime.reconcileToolCall(callId, adapter, nextMeta('rec')),
                ).toMatchObject({ status: 'rejected', reason: 'tool_call_not_found' });
                reached.toolCallNotFound += 1;
                return;
              }
              const status = effectiveStatus(ref, call);
              if (status !== 'unknown') {
                const result = await runtime.reconcileToolCall(
                  callId,
                  adapter,
                  nextMeta('rec'),
                );
                expect(result).toMatchObject({ status: 'no_reconcile_needed' });
                reached.noReconcileNeeded += 1;
                return;
              }
              const beforeReconcile = adapter.reconcileInvocationsOf(callId);
              const effect = ref.effects.get(callId) ?? 0;
              const outcome = effect === 1 ? 'executed' : 'absent';
              const result = await runtime.reconcileToolCall(callId, adapter, nextMeta('rec'));
              expect(result.status).toBe('reconciled');
              if (result.status !== 'reconciled') return;
              expect(result.outcome).toBe(outcome);
              expect(adapter.reconcileInvocationsOf(callId)).toBe(beforeReconcile + 1);
              if (outcome === 'executed') {
                call.rawStatus = 'stored';
                call.resultDigest = `digest:${callId}`;
                reached.reconciledExecuted += 1;
                reached.stored += 1;
              } else {
                call.rawStatus = 'absent';
                call.resultDigest = null;
                reached.reconciledAbsent += 1;
              }
              return;
            }
            case 'deliver': {
              if (ref.runtimeStatus === 'stopped') {
                expect(
                  await runtime.deliverToolResult(callId, nextMeta('deliver')),
                ).toMatchObject({ status: 'rejected', reason: 'runtime_not_running' });
                reached.runtimeNotRunning += 1;
                return;
              }
              const call = ref.calls.get(callId);
              if (!call) {
                expect(
                  await runtime.deliverToolResult(callId, nextMeta('deliver')),
                ).toMatchObject({ status: 'rejected', reason: 'tool_call_not_found' });
                reached.toolCallNotFound += 1;
                return;
              }
              if (call.rawStatus !== 'stored') {
                expect(
                  await runtime.deliverToolResult(callId, nextMeta('deliver')),
                ).toMatchObject({ status: 'rejected', reason: 'tool_state_conflict' });
                reached.toolStateConflicts += 1;
                return;
              }
              activeCrash = action.crash === 'none' ? null : action.crash;
              if (action.crash === 'none') {
                expect(
                  await runtime.deliverToolResult(callId, nextMeta('deliver')),
                ).toMatchObject({ status: 'committed' });
                call.rawStatus = 'delivered';
                reached.delivered += 1;
              } else {
                await expect(
                  runtime.deliverToolResult(callId, nextMeta('deliver')),
                ).rejects.toThrow();
                activeCrash = null;
                if (action.crash === 'before-delivery') {
                  reached.crashBeforeDelivery += 1;
                } else {
                  call.rawStatus = 'delivered';
                  reached.crashAfterDelivery += 1;
                  reached.delivered += 1;
                }
              }
              return;
            }
            case 'recover': {
              const fromGeneration = ref.generation;
              const result = await recoverThreadRuntime({
                store,
                threadId: THREAD_A,
                fromGeneration,
                meta: nextMeta('recover'),
              });
              expect(result.status).toBe('recovered');
              if (result.status !== 'recovered') return;
              ref.generation = fromGeneration + 1;
              ref.runtimeStatus = 'running';
              runtime = makeRuntime();
              reached.recoveries += 1;
              return;
            }
            case 'stop': {
              if (ref.runtimeStatus === 'stopped') {
                expect(await runtime.stop('again', nextMeta('stop'))).toMatchObject({
                  status: 'rejected',
                  reason: 'runtime_phase_conflict',
                });
                reached.stopPhaseConflicts += 1;
                return;
              }
              expect(await runtime.stop('explicit', nextMeta('stop'))).toMatchObject({
                status: 'committed',
              });
              ref.runtimeStatus = 'stopped';
              reached.stops += 1;
              return;
            }
            case 'stale-attempt': {
              const beforePrefix = await store.readCommittedPrefix(THREAD_A);
              const beforeInvocations = adapter.executeInvocationsOf(callId);
              const staleGen = ref.generation === 1 ? 2 : ref.generation - 1;
              const staleRuntime = new ThreadRuntime({
                store,
                threadId: THREAD_A,
                sessionId: 's0',
                generation: staleGen,
                runtimeBarrier: (context) => barrier(context.phase),
              });
              expect(
                await staleRuntime.executeToolCall(
                  { callId, toolName: 't' },
                  adapter,
                  nextMeta('stale'),
                ),
              ).toMatchObject({ status: 'rejected', reason: 'stale_generation' });
              expect(await store.readCommittedPrefix(THREAD_A)).toEqual(beforePrefix);
              expect(adapter.executeInvocationsOf(callId)).toBe(beforeInvocations);
              reached.staleRejected += 1;
              return;
            }
            case 'restart': {
              const previousProjection = await store.readProjection(THREAD_A);
              store = openJsonlThreadStore({ rootDir: root });
              runtime = makeRuntime();
              expect(await store.readProjection(THREAD_A)).toEqual(previousProjection);
              reached.restarts += 1;
              return;
            }
            case 'delete-snapshot': {
              await createFileStoreTestSupport(root).deleteSnapshot(THREAD_A);
              const recovery = await store.recoverProjection(THREAD_A);
              expect(recovery.source).toBe('rebuild');
              expect(recovery.snapshotStatus).toBe('missing');
              reached.snapshotRebuilds += 1;
              return;
            }
          }
        };

        for (const action of [...coverageActions, ...plan.actions]) {
          await runAction(action);
          await assertConsistent();
        }
      }),
      { numRuns: 5 },
    );

    expect(reached.executed).toBeGreaterThan(0);
    expect(reached.stored).toBeGreaterThan(0);
    expect(reached.delivered).toBeGreaterThan(0);
    expect(reached.reconciledExecuted).toBeGreaterThan(0);
    expect(reached.reconciledAbsent).toBeGreaterThan(0);
    expect(reached.recoveries).toBeGreaterThan(0);
    expect(reached.stops).toBeGreaterThan(0);
    expect(reached.stopPhaseConflicts).toBeGreaterThan(0);
    expect(reached.staleRejected).toBeGreaterThan(0);
    expect(reached.runtimeNotRunning).toBeGreaterThan(0);
    expect(reached.toolCallConflicts).toBeGreaterThan(0);
    expect(reached.toolCallNotFound).toBeGreaterThan(0);
    expect(reached.toolStateConflicts).toBeGreaterThan(0);
    expect(reached.crashAfterCallStarted).toBeGreaterThan(0);
    expect(reached.crashDuringSideEffect).toBeGreaterThan(0);
    expect(reached.crashAfterSideEffect).toBeGreaterThan(0);
    expect(reached.crashAfterResultStored).toBeGreaterThan(0);
    expect(reached.crashBeforeDelivery).toBeGreaterThan(0);
    expect(reached.crashAfterDelivery).toBeGreaterThan(0);
    expect(reached.restarts).toBeGreaterThan(0);
    expect(reached.snapshotRebuilds).toBeGreaterThan(0);
    expect(reached.noReconcileNeeded).toBeGreaterThan(0);
    expect(reached.unknownObserved).toBeGreaterThan(0);
    expect(reached.effects).toBeGreaterThan(0);
    expect(reached.invocations).toBeGreaterThan(0);

    await Promise.all(propRoots.map((root) => rm(root, { recursive: true, force: true })));
  }, 60_000);
});

function recordCommit(
  reached: {
    startedCalls: number;
    storedResults: number;
    deliveredResults: number;
    reconciledExecuted: number;
    reconciledAbsent: number;
    stopped: number;
    recovered: number;
  },
  request: ThreadEventCommitRequest,
): void {
  switch (request.kind) {
    case 'tool.call.started':
      reached.startedCalls += 1;
      break;
    case 'tool.result.stored':
      reached.storedResults += 1;
      break;
    case 'tool.result.delivered':
      reached.deliveredResults += 1;
      break;
    case 'tool.outcome.reconciled':
      if ((request.payload as { outcome: string }).outcome === 'executed') {
        reached.reconciledExecuted += 1;
      } else {
        reached.reconciledAbsent += 1;
      }
      break;
    case 'runtime.stopped':
      reached.stopped += 1;
      break;
    case 'runtime.recovered':
      reached.recovered += 1;
      break;
    default:
      break;
  }
}

function recordRejection(
  reached: {
    staleGeneration: number;
    runtimeNotRunning: number;
    runtimePhaseConflict: number;
    runtimeGenerationConflict: number;
    successionActive: number;
    sessionNotAuthority: number;
    sessionHistoryConflict: number;
    successionMismatch: number;
    successionPhaseConflict: number;
    successionNotActive: number;
    inputConflict: number;
    inputNotPending: number;
    toolCallConflict: number;
    toolCallNotFound: number;
    toolStateConflict: number;
  },
  reason: ThreadEventRejectionReason,
): void {
  switch (reason) {
    case 'stale_generation':
      reached.staleGeneration += 1;
      break;
    case 'runtime_not_running':
      reached.runtimeNotRunning += 1;
      break;
    case 'runtime_phase_conflict':
      reached.runtimePhaseConflict += 1;
      break;
    case 'runtime_generation_conflict':
      reached.runtimeGenerationConflict += 1;
      break;
    case 'succession_active':
      reached.successionActive += 1;
      break;
    case 'session_not_authority':
      reached.sessionNotAuthority += 1;
      break;
    case 'session_history_conflict':
      reached.sessionHistoryConflict += 1;
      break;
    case 'succession_mismatch':
      reached.successionMismatch += 1;
      break;
    case 'succession_phase_conflict':
      reached.successionPhaseConflict += 1;
      break;
    case 'succession_not_active':
      reached.successionNotActive += 1;
      break;
    case 'input_conflict':
      reached.inputConflict += 1;
      break;
    case 'input_not_pending':
      reached.inputNotPending += 1;
      break;
    case 'tool_call_conflict':
      reached.toolCallConflict += 1;
      break;
    case 'tool_call_not_found':
      reached.toolCallNotFound += 1;
      break;
    case 'tool_state_conflict':
      reached.toolStateConflict += 1;
      break;
    default:
      break;
  }
}

function expectProjectionAndOutcomes(
  projection: FrameworkControlProjection,
  prefix: readonly EventEnvelope[],
  ref: RefState,
): void {
  expect(projection).toEqual(oracleProjection(prefix));
  expect(projection).toEqual(rebuildFrameworkControlProjection(prefix));
  expect(validateCommittedPrefix(prefix)).toEqual({
    valid: true,
    threadId: THREAD_A,
    projection,
  });
  expect(projectToolOutcomes(prefix)).toEqual(buildRefToolOutcomes(ref, prefix.length));
}
