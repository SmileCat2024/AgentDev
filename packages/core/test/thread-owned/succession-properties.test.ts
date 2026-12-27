/**
 * WO-03 性质测试：独立参考状态机驱动纯函数与真实账本。
 *
 * 判定不调用生产状态迁移推导期望值，而是由测试内独立模型逐步计算。
 * 覆盖候选身份、冻结、准备/就绪、提交、失败、重开收口、历史 head 不可复活、
 * 旧 Session 不能消费、未就绪提交、迟到失败、输入守恒、连续接续以及
 * 磁盘/快照/重启重放一致性。
 */

import { afterAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { mkdtemp, readdir, rm, unlink, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ThreadEventStore,
  commitThreadEvent,
  rebuildFrameworkControlProjection,
  validateCommittedPrefix,
} from '../../src/core/thread-owned/index.js';
import type {
  EventEnvelope,
  FrameworkControlProjection,
  ThreadEventCommitRequest,
  ThreadEventCommitResult,
} from '../../src/core/thread-owned/index.js';
import {
  THREAD_A,
  headAdvanced,
  inputAccepted,
  inputConsumed,
  oracleProjection,
  successionFailed,
  successionRequested,
  successorPrepared,
  successorReady,
  threadCreated,
} from './helpers.js';

const SESSIONS = ['s0', 's1', 's2', 's3'] as const;
const INPUTS = ['in-0', 'in-1', 'in-2', 'in-3', 'in-4'] as const;

interface RefSuccession {
  readonly successionId: string;
  readonly candidateSessionId: string;
  phase: 'preparing' | 'prepared' | 'ready';
}

interface RefState {
  headSessionId: string;
  readonly generation: number;
  succession: RefSuccession | null;
  readonly usedSuccessionIds: Set<string>;
  readonly history: string[];
  readonly accepted: Set<string>;
  readonly pending: string[];
}

type Step =
  | { readonly type: 'request'; readonly candidatePick: number }
  | { readonly type: 'request-used'; readonly candidatePick: number }
  | { readonly type: 'prepare-match' }
  | { readonly type: 'prepare-mismatch' }
  | { readonly type: 'ready-match' }
  | { readonly type: 'ready-mismatch' }
  | { readonly type: 'advance-match' }
  | { readonly type: 'advance-wrong-from' }
  | { readonly type: 'advance-wrong-to' }
  | { readonly type: 'fail-match' }
  | { readonly type: 'fail-stale' }
  | { readonly type: 'accept'; readonly inputPick: number }
  | { readonly type: 'consume-current'; readonly inputPick: number }
  | { readonly type: 'consume-old'; readonly inputPick: number }
  | { readonly type: 'consume-other'; readonly inputPick: number };

interface BuiltRequest {
  readonly request: ThreadEventCommitRequest;
  readonly step: Step;
}

interface Prediction {
  readonly status: 'committed' | 'rejected';
  readonly reason?: string;
  readonly next: RefState;
}

function cloneRef(ref: RefState): RefState {
  return {
    headSessionId: ref.headSessionId,
    generation: ref.generation,
    succession: ref.succession === null ? null : { ...ref.succession },
    usedSuccessionIds: new Set(ref.usedSuccessionIds),
    history: [...ref.history],
    accepted: new Set(ref.accepted),
    pending: [...ref.pending],
  };
}

function buildProjection(ref: RefState, through: number): FrameworkControlProjection {
  const headFrozen = ref.succession !== null;
  return {
    threadId: THREAD_A,
    through,
    headSessionId: ref.headSessionId,
    authority: headFrozen
      ? null
      : { threadId: THREAD_A, sessionId: ref.headSessionId, generation: ref.generation },
    pendingInputIds: [...ref.pending],
    archived: false,
    headFrozen,
    succession: ref.succession === null ? null : { ...ref.succession },
    historicalSessionIds: [...ref.history],
    runtimeGeneration: ref.generation,
    runtimeStatus: 'running',
  };
}

function pickInput(step: { readonly inputPick: number }, ref: RefState, mode: string): string {
  if (mode === 'consume' && ref.pending.length > 0) {
    return ref.pending[step.inputPick % ref.pending.length];
  }
  return INPUTS[step.inputPick % INPUTS.length];
}

function buildRequest(
  step: Step,
  ref: RefState,
  position: number,
  key: string,
): BuiltRequest {
  const active = ref.succession;
  const common = {
    threadId: THREAD_A,
    expectedPosition: position,
    idempotencyKey: `k-${key}`,
    eventId: `e-${key}`,
    cause: 'property',
  };
  switch (step.type) {
    case 'request':
    case 'request-used': {
      const candidate = SESSIONS[step.candidatePick % SESSIONS.length];
      const usedIds = [...ref.usedSuccessionIds];
      const successionId =
        step.type === 'request-used' && usedIds.length > 0
          ? usedIds[usedIds.length - 1]
          : `succ-${key}`;
      return {
        step,
        request: successionRequested({
          ...common,
          successionId,
          candidateSessionId: candidate,
        }),
      };
    }
    case 'prepare-match':
    case 'prepare-mismatch': {
      const id = active ? active.successionId : `succ-${key}`;
      const candidate = active ? active.candidateSessionId : SESSIONS[0];
      const mismatch = step.type === 'prepare-mismatch';
      return {
        step,
        request: successorPrepared({
          ...common,
          successionId: mismatch ? `${id}-wrong` : id,
          candidateSessionId: candidate,
        }),
      };
    }
    case 'ready-match':
    case 'ready-mismatch': {
      const id = active ? active.successionId : `succ-${key}`;
      const candidate = active ? active.candidateSessionId : SESSIONS[0];
      const mismatch = step.type === 'ready-mismatch';
      return {
        step,
        request: successorReady({
          ...common,
          successionId: mismatch ? `${id}-wrong` : id,
          candidateSessionId: candidate,
        }),
      };
    }
    case 'advance-match':
    case 'advance-wrong-from':
    case 'advance-wrong-to': {
      const id = active ? active.successionId : `succ-${key}`;
      const toSessionId =
        step.type === 'advance-wrong-to'
          ? `${active ? active.candidateSessionId : SESSIONS[0]}-wrong`
          : active
            ? active.candidateSessionId
            : SESSIONS[0];
      const fromSessionId =
        step.type === 'advance-wrong-from' ? `${ref.headSessionId}-wrong` : ref.headSessionId;
      return {
        step,
        request: headAdvanced({
          ...common,
          successionId: id,
          fromSessionId,
          toSessionId,
        }),
      };
    }
    case 'fail-match':
    case 'fail-stale': {
      const id = active ? active.successionId : `succ-${key}`;
      const candidate = active ? active.candidateSessionId : SESSIONS[0];
      return {
        step,
        request: successionFailed({
          ...common,
          successionId: step.type === 'fail-stale' ? `${id}-stale` : id,
          candidateSessionId: candidate,
          reason: 'property-failure',
        }),
      };
    }
    case 'accept': {
      const inputId = INPUTS[step.inputPick % INPUTS.length];
      return { step, request: inputAccepted({ ...common, inputId }) };
    }
    case 'consume-current':
    case 'consume-old':
    case 'consume-other': {
      const inputId = pickInput(step, ref, 'consume');
      let sessionId = ref.headSessionId;
      if (step.type === 'consume-old') {
        sessionId = ref.history.length > 0 ? ref.history[0] : `${ref.headSessionId}-old`;
      } else if (step.type === 'consume-other') {
        sessionId = `${ref.headSessionId}-other`;
      }
      return { step, request: inputConsumed({ ...common, inputId, sessionId }) };
    }
  }
}

function rejectPrediction(
  ref: RefState,
  reason: string,
): Prediction {
  return { status: 'rejected', reason, next: ref };
}

/** 独立参考迁移：判定顺序与公开契约一致，但不调用生产实现。 */
function predict(ref: RefState, built: BuiltRequest): Prediction {
  const { step, request } = built;
  const payload = request.payload as Record<string, string>;
  const active = ref.succession;
  switch (request.kind) {
    case 'succession.requested': {
      if (ref.usedSuccessionIds.has(payload.successionId)) {
        return rejectPrediction(ref, 'succession_id_conflict');
      }
      if (active !== null) return rejectPrediction(ref, 'succession_active');
      if (
        payload.candidateSessionId === ref.headSessionId
        || ref.history.includes(payload.candidateSessionId)
      ) {
        return rejectPrediction(ref, 'session_history_conflict');
      }
      const next = cloneRef(ref);
      next.usedSuccessionIds.add(payload.successionId);
      next.succession = {
        successionId: payload.successionId,
        candidateSessionId: payload.candidateSessionId,
        phase: 'preparing',
      };
      return { status: 'committed', next };
    }
    case 'session.successor.prepared': {
      if (active === null) return rejectPrediction(ref, 'succession_not_active');
      if (
        active.successionId !== payload.successionId
        || active.candidateSessionId !== payload.candidateSessionId
      ) {
        return rejectPrediction(ref, 'succession_mismatch');
      }
      if (active.phase !== 'preparing') return rejectPrediction(ref, 'succession_phase_conflict');
      const next = cloneRef(ref);
      next.succession = { ...active, phase: 'prepared' };
      return { status: 'committed', next };
    }
    case 'session.successor.ready': {
      if (active === null) return rejectPrediction(ref, 'succession_not_active');
      if (
        active.successionId !== payload.successionId
        || active.candidateSessionId !== payload.candidateSessionId
      ) {
        return rejectPrediction(ref, 'succession_mismatch');
      }
      if (active.phase === 'ready') return rejectPrediction(ref, 'succession_phase_conflict');
      const next = cloneRef(ref);
      next.succession = { ...active, phase: 'ready' };
      return { status: 'committed', next };
    }
    case 'thread.head.advanced': {
      if (active === null) return rejectPrediction(ref, 'succession_not_active');
      if (
        active.successionId !== payload.successionId
        || active.candidateSessionId !== payload.toSessionId
        || ref.headSessionId !== payload.fromSessionId
      ) {
        return rejectPrediction(ref, 'succession_mismatch');
      }
      if (active.phase !== 'ready') return rejectPrediction(ref, 'succession_not_ready');
      if (
        payload.toSessionId === ref.headSessionId
        || ref.history.includes(payload.toSessionId)
      ) {
        return rejectPrediction(ref, 'session_history_conflict');
      }
      const next = cloneRef(ref);
      next.history.push(ref.headSessionId);
      next.headSessionId = payload.toSessionId;
      next.succession = null;
      return { status: 'committed', next };
    }
    case 'succession.failed': {
      if (active === null) return rejectPrediction(ref, 'succession_not_active');
      if (
        active.successionId !== payload.successionId
        || active.candidateSessionId !== payload.candidateSessionId
      ) {
        return rejectPrediction(ref, 'succession_mismatch');
      }
      const next = cloneRef(ref);
      next.succession = null;
      return { status: 'committed', next };
    }
    case 'input.accepted': {
      if (ref.accepted.has(payload.inputId)) return rejectPrediction(ref, 'input_conflict');
      const next = cloneRef(ref);
      next.accepted.add(payload.inputId);
      next.pending.push(payload.inputId);
      return { status: 'committed', next };
    }
    case 'input.consumed': {
      if (active !== null) return rejectPrediction(ref, 'succession_active');
      if (payload.sessionId !== ref.headSessionId) {
        return rejectPrediction(ref, 'session_not_authority');
      }
      if (!ref.pending.includes(payload.inputId)) {
        return rejectPrediction(ref, 'input_not_pending');
      }
      const next = cloneRef(ref);
      next.pending.splice(next.pending.indexOf(payload.inputId), 1);
      return { status: 'committed', next };
    }
    default:
      throw new Error(`unexpected kind ${String(request.kind)} in reference model`);
  }
}

interface Reached {
  requests: number;
  prepared: number;
  ready: number;
  advanced: number;
  failed: number;
  accepted: number;
  consumed: number;
  rejectedFrozenConsume: number;
  rejectedOldSession: number;
  rejectedUnready: number;
  rejectedHistory: number;
  rejectedStaleFailure: number;
  rejectedSuccessionIdReuse: number;
  consecutiveHeadAdvances: number;
  maxConsecutiveHeadAdvances: number;
}

function freshReached(): Reached {
  return {
    requests: 0,
    prepared: 0,
    ready: 0,
    advanced: 0,
    failed: 0,
    accepted: 0,
    consumed: 0,
    rejectedFrozenConsume: 0,
    rejectedOldSession: 0,
    rejectedUnready: 0,
    rejectedHistory: 0,
    rejectedStaleFailure: 0,
    rejectedSuccessionIdReuse: 0,
    consecutiveHeadAdvances: 0,
    maxConsecutiveHeadAdvances: 0,
  };
}

function recordCommitted(reached: Reached, request: ThreadEventCommitRequest): void {
  switch (request.kind) {
    case 'succession.requested':
      reached.requests += 1;
      break;
    case 'session.successor.prepared':
      reached.prepared += 1;
      break;
    case 'session.successor.ready':
      reached.ready += 1;
      break;
    case 'thread.head.advanced':
      reached.advanced += 1;
      reached.consecutiveHeadAdvances += 1;
      reached.maxConsecutiveHeadAdvances = Math.max(
        reached.maxConsecutiveHeadAdvances,
        reached.consecutiveHeadAdvances,
      );
      break;
    case 'succession.failed':
      reached.failed += 1;
      reached.consecutiveHeadAdvances = 0;
      break;
    case 'input.accepted':
      reached.accepted += 1;
      break;
    case 'input.consumed':
      reached.consumed += 1;
      break;
  }
}

function recordRejected(
  reached: Reached,
  step: Step,
  reason: string,
): void {
  if (reason === 'succession_active' && step.type.startsWith('consume')) {
    reached.rejectedFrozenConsume += 1;
  }
  if (reason === 'session_not_authority') reached.rejectedOldSession += 1;
  if (reason === 'succession_not_ready') reached.rejectedUnready += 1;
  if (reason === 'session_history_conflict') reached.rejectedHistory += 1;
  if (reason === 'succession_id_conflict') reached.rejectedSuccessionIdReuse += 1;
  if (
    (step.type === 'fail-stale' || step.type === 'fail-match')
    && reason === 'succession_mismatch'
  ) {
    reached.rejectedStaleFailure += 1;
  }
}

function commitRequestKey(counter: number, prefix: string): string {
  return `${prefix}-${counter}`;
}

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ type: fc.constant('request' as const), candidatePick: fc.nat({ max: 7 }) }),
  fc.record({ type: fc.constant('request-used' as const), candidatePick: fc.nat({ max: 7 }) }),
  fc.record({ type: fc.constant('prepare-match' as const) }),
  fc.record({ type: fc.constant('prepare-mismatch' as const) }),
  fc.record({ type: fc.constant('ready-match' as const) }),
  fc.record({ type: fc.constant('ready-mismatch' as const) }),
  fc.record({ type: fc.constant('advance-match' as const) }),
  fc.record({ type: fc.constant('advance-wrong-from' as const) }),
  fc.record({ type: fc.constant('advance-wrong-to' as const) }),
  fc.record({ type: fc.constant('fail-match' as const) }),
  fc.record({ type: fc.constant('fail-stale' as const) }),
  fc.record({ type: fc.constant('accept' as const), inputPick: fc.nat({ max: 7 }) }),
  fc.record({
    type: fc.constant('consume-current' as const),
    inputPick: fc.nat({ max: 7 }),
  }),
  fc.record({ type: fc.constant('consume-old' as const), inputPick: fc.nat({ max: 7 }) }),
  fc.record({ type: fc.constant('consume-other' as const), inputPick: fc.nat({ max: 7 }) }),
);

const scriptArb = fc.record({
  generation: fc.integer({ min: 1, max: 9 }),
  candidateAIndex: fc.integer({ min: 0, max: 2 }),
  candidateBIndex: fc.integer({ min: 0, max: 2 }),
  inputA: fc.integer({ min: 0, max: 4 }),
  inputB: fc.integer({ min: 0, max: 3 }),
  steps: fc.array(stepArb, { minLength: 12, maxLength: 22 }),
});

function coverageStepsFor(script: {
  readonly candidateAIndex: number;
  readonly candidateBIndex: number;
  readonly inputA: number;
  readonly inputB: number;
}): Step[] {
  const poolPosA = script.candidateAIndex % 3;
  const poolPosB = (poolPosA + 1 + (script.candidateBIndex % 3)) % 3;
  const poolPosC = [0, 1, 2].find((position) => position !== poolPosA && position !== poolPosB)!;
  const pickA = poolPosA + 1;
  const pickB = poolPosB + 1;
  const pickC = poolPosC + 1;
  const inputPickA = script.inputA % INPUTS.length;
  const inputPickB = (inputPickA + 1 + (script.inputB % (INPUTS.length - 1))) % INPUTS.length;
  return [
    { type: 'request', candidatePick: pickA },
    { type: 'request-used', candidatePick: pickB },
    { type: 'accept', inputPick: inputPickA },
    { type: 'consume-current', inputPick: inputPickA },
    { type: 'advance-match' },
    { type: 'ready-match' },
    { type: 'advance-match' },
    { type: 'request', candidatePick: 0 },
    { type: 'request', candidatePick: pickB },
    { type: 'accept', inputPick: inputPickB },
    { type: 'prepare-match' },
    { type: 'fail-stale' },
    { type: 'ready-match' },
    { type: 'advance-match' },
    { type: 'consume-old', inputPick: inputPickA },
    { type: 'consume-current', inputPick: inputPickA },
    { type: 'request', candidatePick: pickC },
    { type: 'fail-match' },
    { type: 'request-used', candidatePick: pickA },
    { type: 'request', candidatePick: pickC },
  ];
}

describe('thread-owned session succession properties (WO-03)', () => {
  it('matches an independent reference state machine and preserves invariants across generated commands', () => {
    const reached = freshReached();

    fc.assert(
      fc.property(scriptArb, (script) => {
        let ref: RefState = {
          headSessionId: 's0',
          generation: script.generation,
          succession: null,
          usedSuccessionIds: new Set(),
          history: [],
          accepted: new Set(),
          pending: [],
        };
        let prefix: EventEnvelope[] = [];
        let counter = 0;
        const records: Array<{
          readonly request: ThreadEventCommitRequest;
          readonly fact: EventEnvelope;
        }> = [];

        const createRequest = threadCreated({
          expectedPosition: 1,
          idempotencyKey: `k-create-${script.generation}`,
          eventId: `e-create-${script.generation}`,
          cause: 'create',
          initialSessionId: ref.headSessionId,
          generation: ref.generation,
        });
        const created = commitThreadEvent(prefix, createRequest);
        expect(created.status).toBe('committed');
        if (created.status !== 'committed') return;
        prefix = [created.fact];
        records.push({ request: createRequest, fact: created.fact });
        expect(created.projection).toEqual(buildProjection(ref, 1));
        expectProjection(
          created.projection,
          prefix,
        );

        const allSteps: readonly Step[] = [...coverageStepsFor(script), ...script.steps];
        for (const step of allSteps) {
          counter += 1;
          const built = buildRequest(
            step,
            ref,
            prefix.length + 1,
            commitRequestKey(counter, 'p'),
          );
          const prediction = predict(ref, built);
          const before = structuredClone(prefix);
          const result = commitThreadEvent(prefix, built.request);
          expect(prefix).toEqual(before);
          expect(result.status, `step ${step.type} key ${counter}`).toBe(prediction.status);
          if (prediction.status === 'rejected') {
            expect(result).toMatchObject({ status: 'rejected', reason: prediction.reason });
            recordRejected(reached, step, prediction.reason as string);
            expect(oracleProjection(prefix)).toEqual(buildProjection(ref, prefix.length));
            continue;
          }
          if (result.status !== 'committed') return;
          ref = prediction.next;
          prefix = [...prefix, result.fact];
          records.push({ request: built.request, fact: result.fact });
          recordCommitted(reached, built.request);

          expect(result.fact).toMatchObject({
            position: prefix.length,
            kind: built.request.kind,
            payload: built.request.payload,
          });
          const expectedProjection = buildProjection(ref, prefix.length);
          expect(result.projection).toEqual(expectedProjection);
          expectProjection(result.projection, prefix);
          expect(ref.history).not.toContain(ref.headSessionId);
          expect(new Set(ref.history).size).toBe(ref.history.length);
          expect(ref.history.length).toBeLessThanOrEqual(prefix.length - 1);
          expect(ref.pending.every((inputId) => ref.accepted.has(inputId))).toBe(true);
          expect(ref.pending.length).toBeLessThanOrEqual(ref.accepted.size);
        }

        // 历史不变式：head、历史、待处理输入与生成事实前缀一致。
        expect(prefix[0].kind).toBe('thread.created');
        expect(new Set(ref.history).has(ref.headSessionId)).toBe(false);
        expect(new Set(ref.history).size).toBe(ref.history.length);
        expect(ref.pending.length).toBe(new Set(ref.pending).size);
        const finalProjection = buildProjection(ref, prefix.length);
        expect(oracleProjection(prefix)).toEqual(finalProjection);
        expect(rebuildFrameworkControlProjection(prefix)).toEqual(finalProjection);
        expect(validateCommittedPrefix(prefix)).toEqual({
          valid: true,
          threadId: THREAD_A,
          projection: finalProjection,
        });

        // 任取一条已提交事实重放为 duplicate：不追加事实、不重复写历史。
        if (records.length > 1) {
          const picked = records[1 + (counter % (records.length - 1))];
          const replay = commitThreadEvent(prefix, {
            ...picked.request,
            eventId: `${picked.request.eventId}-retry`,
            expectedPosition: 1,
          } as ThreadEventCommitRequest);
          expect(replay.status).toBe('duplicate');
          if (replay.status === 'duplicate') {
            expect(replay.fact).toEqual(picked.fact);
            expect(replay.projection).toEqual(finalProjection);
          }
        }
      }),
      { numRuns: 120 },
    );

    expect(reached.requests).toBeGreaterThan(0);
    expect(reached.prepared).toBeGreaterThan(0);
    expect(reached.ready).toBeGreaterThan(0);
    expect(reached.advanced).toBeGreaterThan(0);
    expect(reached.failed).toBeGreaterThan(0);
    expect(reached.accepted).toBeGreaterThan(0);
    expect(reached.consumed).toBeGreaterThan(0);
    expect(reached.rejectedFrozenConsume).toBeGreaterThan(0);
    expect(reached.rejectedOldSession).toBeGreaterThan(0);
    expect(reached.rejectedUnready).toBeGreaterThan(0);
    expect(reached.rejectedHistory).toBeGreaterThan(0);
    expect(reached.rejectedStaleFailure).toBeGreaterThan(0);
    expect(reached.rejectedSuccessionIdReuse).toBeGreaterThan(0);
    expect(reached.maxConsecutiveHeadAdvances).toBeGreaterThanOrEqual(2);
  });

  it('keeps pure, disk, snapshot, restart and reopen-settlement projections identical', async () => {
    const roots: string[] = [];
    afterAllRoots(roots);
    const reached = {
      commits: 0,
      advances: 0,
      duplicates: 0,
      settledFailures: 0,
      restarts: 0,
      snapshotTail: 0,
      snapshotRebuild: 0,
      consecutiveHeads: 0,
    };

    type StoreExtraStep =
      | { readonly type: 'restart' }
      | { readonly type: 'settle' }
      | { readonly type: 'mutate-delete' }
      | { readonly type: 'mutate-corrupt' }
      | { readonly type: 'mutate-forged' };
    const storeStepArb: fc.Arbitrary<Step | StoreExtraStep> = fc.oneof(
      stepArb,
      fc.record({ type: fc.constant('restart' as const) }),
      fc.record({ type: fc.constant('settle' as const) }),
      fc.record({ type: fc.constant('mutate-delete' as const) }),
      fc.record({ type: fc.constant('mutate-corrupt' as const) }),
      fc.record({ type: fc.constant('mutate-forged' as const) }),
    );

    const planArb = fc.record({
      generation: fc.integer({ min: 1, max: 9 }),
      candidateAIndex: fc.integer({ min: 0, max: 2 }),
      candidateBIndex: fc.integer({ min: 0, max: 2 }),
      inputA: fc.constantFrom('in-a0', 'in-a1'),
      inputB: fc.constantFrom('in-b0', 'in-b1'),
      tail: fc.array(storeStepArb, { minLength: 3, maxLength: 6 }),
    });

    await fc.assert(
      fc.asyncProperty(planArb, async (plan) => {
        const root = await mkdtemp(join(tmpdir(), 'agentdev-thread-succ-props-'));
        roots.push(root);
        let store = new ThreadEventStore({ rootDir: root });
        const layout = store.layoutFor(THREAD_A);
        const candidatePool = ['s1', 's2', 's3'] as const;
        const candidateA = candidatePool[plan.candidateAIndex];
        const candidateB =
          candidatePool[(plan.candidateAIndex + 1 + plan.candidateBIndex) % 3];
        const candidateC = candidatePool.find(
          (value) => value !== candidateA && value !== candidateB,
        ) as string;

        let ref: RefState = {
          headSessionId: 's0',
          generation: plan.generation,
          succession: null,
          usedSuccessionIds: new Set(),
          history: [],
          accepted: new Set(),
          pending: [],
        };
        let facts: EventEnvelope[] = [];
        let counter = 0;
        let lastRequest: ThreadEventCommitRequest | null = null;
        let lastFact: EventEnvelope | null = null;
        let consecutive = 0;

        const created = await store.commit(
          threadCreated({
            expectedPosition: 1,
            idempotencyKey: 'k-create',
            eventId: 'e-create',
            cause: 'create',
            initialSessionId: 's0',
            generation: plan.generation,
          }),
        );
        expect(created.status).toBe('committed');
        if (created.status !== 'committed') return;
        facts = [created.fact];
        lastRequest = threadCreated({
          expectedPosition: 1,
          idempotencyKey: 'k-create',
          eventId: 'e-create',
          cause: 'create',
          initialSessionId: 's0',
          generation: plan.generation,
        });
        lastFact = created.fact;

        const runStep = async (step: Step): Promise<void> => {
          counter += 1;
          const built = buildRequest(step, ref, facts.length + 1, `s-${counter}`);
          const prediction = predict(ref, built);
          const result = await store.commit(built.request);
          expect(result.status, `step ${step.type}`).toBe(prediction.status);
          if (prediction.status === 'rejected') {
            expect(result).toMatchObject({ status: 'rejected', reason: prediction.reason });
            expect(await store.readCommittedPrefix(THREAD_A)).toEqual(facts);
            return;
          }
          if (result.status !== 'committed') return;
          ref = prediction.next;
          facts.push(result.fact);
          lastRequest = built.request;
          lastFact = result.fact;
          reached.commits += 1;
          if (built.request.kind === 'thread.head.advanced') {
            reached.advances += 1;
            consecutive += 1;
            if (consecutive >= 2) reached.consecutiveHeads += 1;
          } else if (built.request.kind === 'succession.failed') {
            reached.settledFailures += 1;
            consecutive = 0;
          }
          const expectedProjection = buildProjection(ref, facts.length);
          expect(result.projection).toEqual(expectedProjection);
          expectProjection(result.projection, facts);
          expect(await store.readCommittedPrefix(THREAD_A)).toEqual(facts);
          const files = await listEventFiles(store);
          expect(files).toHaveLength(facts.length);
        };

        const verifyRecovery = async (expectedSource?: 'snapshot-tail' | 'rebuild'): Promise<void> => {
          const recovered = await store.recoverProjection(THREAD_A);
          const expectedProjection = buildProjection(ref, facts.length);
          expect(recovered.projection).toEqual(expectedProjection);
          expect(recovered.projection).toEqual(oracleProjection(facts));
          expect(recovered.projection).toEqual(rebuildFrameworkControlProjection(facts));
          if (expectedSource) expect(recovered.source).toBe(expectedSource);
          if (recovered.source === 'snapshot-tail') reached.snapshotTail += 1;
          else reached.snapshotRebuild += 1;
        };

        // 生成计划的前置部分：两次连续成功接续、输入守恒、旧 Session 拒绝、
        // 未收口候选、重复提交与快照失效回退。
        await runStep({ type: 'request', candidatePick: ['s1', 's2', 's3'].indexOf(candidateA) + 1 });
        await runStep({ type: 'accept', inputPick: alternatePick(plan.inputA) });
        await runStep({ type: 'prepare-match' });
        await runStep({ type: 'ready-match' });
        await runStep({ type: 'advance-match' });
        await runDuplicate();

        await runStep({ type: 'request', candidatePick: ['s1', 's2', 's3'].indexOf(candidateB) + 1 });
        await runStep({ type: 'accept', inputPick: alternatePick(plan.inputB) });
        await runStep({ type: 'ready-match' });
        await runStep({ type: 'advance-match' });
        await runStep({ type: 'consume-old', inputPick: 0 });
        await runStep({ type: 'consume-current', inputPick: 0 });

        await runStep({ type: 'request', candidatePick: ['s1', 's2', 's3'].indexOf(candidateC) + 1 });
        store = new ThreadEventStore({ rootDir: root });
        reached.restarts += 1;
        await verifyRecovery();
        const settleResult = await store.settleSuccessionAfterReopen(THREAD_A, {
          eventId: 'e-settle-front',
          idempotencyKey: 'k-settle-front',
          cause: 'reopen',
        });
        expect(settleResult.status).toBe('committed');
        if (settleResult.status === 'committed') {
          ref = { ...ref, succession: null };
          facts.push(settleResult.fact);
          lastRequest = null;
          lastFact = settleResult.fact;
          reached.settledFailures += 1;
          reached.commits += 1;
          expect(settleResult.projection).toEqual(buildProjection(ref, facts.length));
          expectProjection(settleResult.projection, facts);
        }
        await runStep({ type: 'prepare-mismatch' });
        await runStep({ type: 'advance-wrong-from' });
        await runStep({ type: 'request-used', candidatePick: 1 });

        // 强制一次快照失效回退，再验证缓存修复命中。
        await rm(layout.snapshotFile, { force: true });
        await verifyRecovery('rebuild');
        await verifyRecovery('snapshot-tail');

        async function runDuplicate(): Promise<void> {
          if (lastRequest === null || lastFact === null) return;
          const duplicateResult = await store.commit({
            ...lastRequest,
            eventId: `${lastRequest.eventId}-dup`,
            expectedPosition: 1,
          } as ThreadEventCommitRequest);
          expect(duplicateResult.status).toBe('duplicate');
          if (duplicateResult.status === 'duplicate') {
            expect(duplicateResult.fact).toEqual(lastFact);
            expect(duplicateResult.projection).toEqual(buildProjection(ref, facts.length));
            reached.duplicates += 1;
          }
        }

        for (const step of plan.tail) {
          if (step.type === 'restart') {
            store = new ThreadEventStore({ rootDir: root });
            reached.restarts += 1;
            await verifyRecovery();
            continue;
          }
          if (
            step.type === 'mutate-delete'
            || step.type === 'mutate-corrupt'
            || step.type === 'mutate-forged'
          ) {
            if (step.type === 'mutate-delete') {
              await unlink(layout.snapshotFile).catch(() => {});
            } else if (step.type === 'mutate-corrupt') {
              await mkdir(layout.threadDir, { recursive: true });
              await writeFile(layout.snapshotFile, '{"broken":', 'utf8');
            } else {
              await mkdir(layout.threadDir, { recursive: true });
              await writeFile(
                layout.snapshotFile,
                JSON.stringify({
                  formatVersion: 3,
                  threadId: THREAD_A,
                  through: 99,
                  prefixDigest: `sha256:${'a'.repeat(64)}`,
                  state: {
                    headSessionId: 'forged-head',
                    generation: plan.generation,
                    archived: false,
                    succession: null,
                    usedSuccessionIds: [],
                    historicalSessionIds: [],
                    pendingInputIds: [],
                    acceptedInputIds: [],
                    eventIds: [],
                    idempotencyKeys: [],
                  },
                  digest: `sha256:${'b'.repeat(64)}`,
                }),
                'utf8',
              );
            }
            await verifyRecovery('rebuild');
            continue;
          }
          if (step.type === 'settle') {
            const expectedActive = ref.succession;
            const settle = await store.settleSuccessionAfterReopen(THREAD_A, {
              eventId: `e-settle-${counter}`,
              idempotencyKey: `k-settle-${counter}`,
              cause: 'reopen',
              successionId: expectedActive === null ? undefined : 'succ-stale-value',
            });
            if (expectedActive === null) {
              expect(settle.status).toBe('no_pending_succession');
            } else {
              // 故意使用不匹配的旧 attempt 身份：不能影响当前尝试。
              expect(settle).toMatchObject({ status: 'rejected', reason: 'succession_mismatch' });
              expect(await store.readProjection(THREAD_A)).toEqual(
                buildProjection(ref, facts.length),
              );
            }
            continue;
          }
          await runStep(step);
          if (counter % 3 === 0) await verifyRecovery();
        }

        await verifyRecovery();
        expect(await listEventFiles(store)).toEqual(
          facts.map((_, index) => `${index + 1}.json`),
        );
        expect(new Set(ref.history).has(ref.headSessionId)).toBe(false);
        expect(rebuildFrameworkControlProjection(facts)).toEqual(
          buildProjection(ref, facts.length),
        );
        expect(validateCommittedPrefix(facts)).toEqual({
          valid: true,
          threadId: THREAD_A,
          projection: buildProjection(ref, facts.length),
        });
      }),
      { numRuns: 8 },
    );

    expect(reached.commits).toBeGreaterThan(0);
    expect(reached.advances).toBeGreaterThanOrEqual(2);
    expect(reached.duplicates).toBeGreaterThan(0);
    expect(reached.settledFailures).toBeGreaterThan(0);
    expect(reached.snapshotRebuild).toBeGreaterThan(0);
    expect(reached.snapshotTail).toBeGreaterThan(0);
    expect(reached.consecutiveHeads).toBeGreaterThan(0);
    expect(reached.restarts).toBeGreaterThan(0);

    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  }, 30_000);
});

function alternatePick(value: string): number {
  let hash = 0;
  for (const char of value) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash % 5;
}

function expectProjection(
  actual: FrameworkControlProjection,
  prefix: readonly EventEnvelope[],
): void {
  expect(actual).toEqual(oracleProjection(prefix));
  expect(actual).toEqual(rebuildFrameworkControlProjection(prefix));
  expect(validateCommittedPrefix(prefix)).toEqual({
    valid: true,
    threadId: THREAD_A,
    projection: actual,
  });
}

async function listEventFiles(store: ThreadEventStore): Promise<string[]> {
  try {
    return (await readdir(store.layoutFor(THREAD_A).eventsDir)).sort(
      (left, right) => Number.parseInt(left, 10) - Number.parseInt(right, 10),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

// 小工具：把异步清理挂到测试文件结束，避免临时目录残留。
function afterAllRoots(roots: string[]): void {
  afterAll(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  });
}
