/**
 * WO-06 性质测试（纯契约 + 独立参考判据）：
 *
 * 生成 Binding 建立（含重复 ID / 重复外部身份）、程序已知结果接收、模型交付、
 * 换代核对、Session 接续、Runtime 停止/恢复与旧代请求序列；逐步对照独立
 * 参考模型、控制投影、Binding 投影、分支谱系投影与零起点重建。
 */

import { describe, expect, it } from 'vitest';
import fc from 'fast-check';

import {
  commitThreadEvent,
  projectBindings,
  projectThreadBranch,
  rebuildFrameworkControlProjection,
  validateCommittedPrefix,
} from '../../src/core/thread-owned/index.js';
import type {
  ThreadEventCommitRequest,
  ThreadEventCommitResult,
  ThreadEventRejectionReason,
} from '../../src/core/thread-owned/index.js';
import {
  THREAD_A,
  bindingCreated,
  bindingReconciled,
  bindingResultDelivered,
  bindingResultReceived,
  headAdvanced,
  runtimeRecovered,
  runtimeStopped,
  successorReady,
  successionRequested,
  threadCreated,
} from './helpers.js';
import {
  oracleBindingsProjection,
  oracleBindingEffectiveStatus,
  oracleBindingEntries,
  oracleThreadBranchProjection,
  oracleThreadContext,
} from './binding-oracle.js';
import type { EventEnvelope } from '../../src/core/thread-owned/index.js';

type Step =
  | {
      readonly type: 'create';
      readonly bindingSeed: number;
      readonly capabilitySeed: number;
      readonly externalSeed: number;
      readonly recipientSeed: number;
      readonly staleGeneration?: boolean;
    }
  | {
      readonly type: 'receive';
      readonly bindingSeed: number;
      readonly recipientSeed: number;
      readonly digestSeed: number;
      readonly wrongRecipient?: boolean;
      readonly staleGeneration?: boolean;
      readonly missing?: boolean;
    }
  | {
      readonly type: 'deliver';
      readonly bindingSeed: number;
      readonly recipientSeed: number;
      readonly digestSeed: number;
      readonly wrongRecipient?: boolean;
      readonly wrongDigest?: boolean;
      readonly staleSession?: boolean;
      readonly staleGeneration?: boolean;
    }
  | {
      readonly type: 'reconcile';
      readonly bindingSeed: number;
      readonly outcome: 'received' | 'absent';
      readonly reconcileSeed: number;
      readonly missing?: boolean;
      readonly staleGeneration?: boolean;
    }
  | { readonly type: 'recover' }
  | { readonly type: 'stop' }
  | { readonly type: 'succession'; readonly sessionSeed: number };

const stepArbitrary: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      type: fc.constant('create' as const),
      bindingSeed: fc.integer({ min: 1, max: 3 }),
      capabilitySeed: fc.integer({ min: 1, max: 2 }),
      externalSeed: fc.integer({ min: 1, max: 3 }),
      recipientSeed: fc.integer({ min: 1, max: 2 }),
      staleGeneration: fc.boolean(),
    }),
  },
  {
    weight: 6,
    arbitrary: fc.record({
      type: fc.constant('receive' as const),
      bindingSeed: fc.integer({ min: 1, max: 4 }),
      recipientSeed: fc.integer({ min: 1, max: 2 }),
      digestSeed: fc.integer({ min: 1, max: 3 }),
      wrongRecipient: fc.boolean(),
      staleGeneration: fc.boolean(),
      missing: fc.boolean(),
    }),
  },
  {
    weight: 6,
    arbitrary: fc.record({
      type: fc.constant('deliver' as const),
      bindingSeed: fc.integer({ min: 1, max: 4 }),
      recipientSeed: fc.integer({ min: 1, max: 2 }),
      digestSeed: fc.integer({ min: 1, max: 3 }),
      wrongRecipient: fc.boolean(),
      wrongDigest: fc.boolean(),
      staleSession: fc.boolean(),
      staleGeneration: fc.boolean(),
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      type: fc.constant('reconcile' as const),
      bindingSeed: fc.integer({ min: 1, max: 4 }),
      outcome: fc.constantFrom('received' as const, 'absent' as const),
      reconcileSeed: fc.integer({ min: 1, max: 4 }),
      missing: fc.boolean(),
      staleGeneration: fc.boolean(),
    }),
  },
  { weight: 2, arbitrary: fc.record({ type: fc.constant('recover' as const) }) },
  { weight: 1, arbitrary: fc.record({ type: fc.constant('stop' as const) }) },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant('succession' as const),
      sessionSeed: fc.integer({ min: 1, max: 500 }),
    }),
  },
);

const COVERAGE_PRELUDE: readonly Step[] = [
  {
    type: 'create',
    bindingSeed: 1,
    capabilitySeed: 1,
    externalSeed: 1,
    recipientSeed: 1,
  },
  {
    type: 'receive',
    bindingSeed: 1,
    recipientSeed: 2,
    digestSeed: 1,
    wrongRecipient: true,
  },
  { type: 'receive', bindingSeed: 1, recipientSeed: 1, digestSeed: 1 },
  {
    type: 'deliver',
    bindingSeed: 1,
    recipientSeed: 2,
    digestSeed: 1,
    wrongRecipient: true,
  },
  {
    type: 'deliver',
    bindingSeed: 1,
    recipientSeed: 1,
    digestSeed: 1,
    wrongDigest: true,
  },
  {
    type: 'deliver',
    bindingSeed: 1,
    recipientSeed: 1,
    digestSeed: 1,
    staleSession: true,
  },
  { type: 'deliver', bindingSeed: 1, recipientSeed: 1, digestSeed: 1 },
  {
    type: 'create',
    bindingSeed: 1,
    capabilitySeed: 2,
    externalSeed: 2,
    recipientSeed: 1,
  },
  {
    type: 'create',
    bindingSeed: 2,
    capabilitySeed: 1,
    externalSeed: 1,
    recipientSeed: 1,
  },
  {
    type: 'create',
    bindingSeed: 2,
    capabilitySeed: 2,
    externalSeed: 2,
    recipientSeed: 2,
  },
  { type: 'succession', sessionSeed: 1 },
  {
    type: 'deliver',
    bindingSeed: 1,
    recipientSeed: 1,
    digestSeed: 1,
    staleSession: true,
  },
  {
    type: 'receive',
    bindingSeed: 2,
    recipientSeed: 2,
    digestSeed: 2,
    staleGeneration: true,
  },
  { type: 'recover' },
  {
    type: 'receive',
    bindingSeed: 2,
    recipientSeed: 2,
    digestSeed: 2,
  },
  {
    type: 'reconcile',
    bindingSeed: 2,
    outcome: 'received',
    reconcileSeed: 2,
  },
  { type: 'deliver', bindingSeed: 2, recipientSeed: 2, digestSeed: 2 },
  {
    type: 'create',
    bindingSeed: 3,
    capabilitySeed: 1,
    externalSeed: 3,
    recipientSeed: 1,
  },
  { type: 'stop' },
  {
    type: 'receive',
    bindingSeed: 3,
    recipientSeed: 1,
    digestSeed: 3,
  },
  {
    type: 'reconcile',
    bindingSeed: 3,
    outcome: 'absent',
    reconcileSeed: 2,
  },
  { type: 'recover' },
  {
    type: 'reconcile',
    bindingSeed: 3,
    outcome: 'absent',
    reconcileSeed: 3,
  },
];

interface Expected {
  readonly status: 'committed';
}

type Expectation = Expected | { readonly status: 'rejected'; readonly reason: ThreadEventRejectionReason };

function bindingIdFor(seed: number): string {
  return `binding-${seed}`;
}

function capabilityFor(seed: number): string {
  return `cap-${seed}`;
}

function externalFor(seed: number): string {
  return `ext-${seed}`;
}

function recipientFor(seed: number): string {
  return `rec-${seed}`;
}

function digestFor(seed: number): string {
  return `digest-${seed}`;
}

function assertProjections(prefix: readonly EventEnvelope[]): void {
  expect(projectBindings(prefix)).toEqual(oracleBindingsProjection(prefix));
  expect(projectThreadBranch(prefix)).toEqual(oracleThreadBranchProjection(prefix));
  expect(rebuildFrameworkControlProjection(prefix)).toEqual(
    (() => {
      const scan = validateCommittedPrefix(prefix);
      if (!scan.valid) throw new Error(scan.message);
      return scan.projection;
    })(),
  );
}

describe('WO-06 Binding / 分支 / 游标独立性质判据', () => {
  it('生成可达/冲突/旧代序列并与独立参考模型差分', () => {
    let counter = 0;
    const reached = {
      create: 0,
      createIdConflict: 0,
      createExternalConflict: 0,
      receive: 0,
      receiveWrongRecipient: 0,
      receiveStateConflict: 0,
      deliver: 0,
      deliverWrongSession: 0,
      deliverWrongRecipient: 0,
      deliverWrongDigest: 0,
      reconcileReceived: 0,
      reconcileAbsent: 0,
      reconcileRejected: 0,
      recover: 0,
      stop: 0,
      succession: 0,
      stale: 0,
      frozenOrOldSession: 0,
      unknownProjected: 0,
    };
    const nextMeta = () => {
      counter += 1;
      return {
        idempotencyKey: `prop-k-${counter}`,
        eventId: `prop-e-${counter}`,
        cause: 'property-test',
      };
    };

    fc.assert(
      fc.property(
        fc.array(stepArbitrary, { minLength: 8, maxLength: 28 }),
        (randomSteps) => {
          let prefix: EventEnvelope[] = [];
          const steps = [...COVERAGE_PRELUDE, ...randomSteps];
          let oldSessionId: string | null = null;
          let lastSuccessionId = 0;

          const created = commitThreadEvent(
            [],
            threadCreated({
              threadId: THREAD_A,
              expectedPosition: 1,
              ...nextMeta(),
              initialSessionId: 'session-0',
              generation: 1,
            }),
          );
          expect(created.status).toBe('committed');
          if (created.status !== 'committed') throw new Error('thread creation failed');
          prefix = [created.fact];
          assertProjections(prefix);

          const commitExpect = (
            request: ThreadEventCommitRequest,
            expected: Expectation,
          ): ThreadEventCommitResult => {
            const before = JSON.stringify(prefix);
            const result = commitThreadEvent(prefix, request);
            if (expected.status === 'rejected') {
              expect(result).toMatchObject({
                status: 'rejected',
                reason: expected.reason,
              });
              expect(JSON.stringify(prefix)).toBe(before);
              return result;
            }
            expect(result.status).toBe('committed');
            if (result.status !== 'committed') {
              throw new Error(`expected committed, got ${result.status}`);
            }
            expect(JSON.stringify(prefix)).toBe(before);
            prefix = [...prefix, result.fact];
            const control = validateCommittedPrefix(prefix);
            expect(control.valid).toBe(true);
            if (control.valid) {
              expect(result.projection).toEqual(control.projection);
            }
            assertProjections(prefix);
            return result;
          };

          for (let stepIndex = 0; stepIndex < steps.length; stepIndex++) {
            const step = steps[stepIndex];
            const context = oracleThreadContext(prefix);
            const entries = oracleBindingEntries(prefix);
            const nextRequest = (
              kind: string,
              payload: Record<string, unknown>,
              expectedGeneration = context.generation,
            ) =>
              ({
                threadId: THREAD_A,
                expectedPosition: prefix.length + 1,
                expectedGeneration,
                ...nextMeta(),
                kind,
                payload,
              }) as unknown as ThreadEventCommitRequest;

            switch (step.type) {
              case 'create': {
                const bindingId = bindingIdFor(step.bindingSeed);
                const capability = capabilityFor(step.capabilitySeed);
                const externalId = externalFor(step.externalSeed);
                const recipient = recipientFor(step.recipientSeed);
                const payloadGeneration = step.staleGeneration
                  ? context.generation + 1
                  : context.generation;
                let expected: Expectation = { status: 'committed' };
                if (context.runtimeStatus !== 'running') {
                  expected = { status: 'rejected', reason: 'runtime_not_running' };
                } else if (payloadGeneration !== context.generation) {
                  expected = { status: 'rejected', reason: 'stale_generation' };
                } else if (context.frozen) {
                  expected = { status: 'rejected', reason: 'succession_active' };
                } else if (context.headSessionId !== context.headSessionId) {
                  expected = { status: 'rejected', reason: 'session_not_authority' };
                } else if (entries.some((entry) => entry.bindingId === bindingId)) {
                  expected = { status: 'rejected', reason: 'binding_conflict' };
                } else if (
                  entries.some(
                    (entry) =>
                      entry.capability === capability && entry.externalId === externalId,
                  )
                ) {
                  expected = { status: 'rejected', reason: 'binding_external_conflict' };
                }
                const result = commitExpect(
                  bindingCreated({
                    threadId: THREAD_A,
                    expectedPosition: prefix.length + 1,
                    expectedGeneration: context.generation,
                    ...nextMeta(),
                    bindingId,
                    capability,
                    externalId,
                    recipient,
                    sessionId: context.headSessionId,
                    generation: payloadGeneration,
                  }),
                  expected,
                );
                if (expected.status === 'committed') reached.create += 1;
                else if (expected.reason === 'binding_conflict') reached.createIdConflict += 1;
                else if (expected.reason === 'binding_external_conflict') {
                  reached.createExternalConflict += 1;
                } else if (expected.reason === 'stale_generation') reached.stale += 1;
                else if (expected.reason === 'succession_active') reached.frozenOrOldSession += 1;
                void result;
                break;
              }
              case 'receive': {
                const bindingId = step.missing
                  ? `missing-${step.bindingSeed}`
                  : bindingIdFor(step.bindingSeed);
                const recipient = recipientFor(step.recipientSeed);
                const resultDigest = digestFor(step.digestSeed);
                const payloadGeneration = step.staleGeneration
                  ? context.generation + 1
                  : context.generation;
                const entry = entries.find((candidate) => candidate.bindingId === bindingId) ?? null;
                const effective = entry === null
                  ? null
                  : oracleBindingEffectiveStatus(context, entry);
                let expected: Expectation = { status: 'committed' };
                if (context.runtimeStatus !== 'running') {
                  expected = { status: 'rejected', reason: 'runtime_not_running' };
                } else if (payloadGeneration !== context.generation) {
                  expected = { status: 'rejected', reason: 'stale_generation' };
                } else if (entry === null) {
                  expected = { status: 'rejected', reason: 'binding_not_found' };
                } else if (entry.recipient !== recipient) {
                  expected = { status: 'rejected', reason: 'binding_recipient_mismatch' };
                } else if (effective !== 'created') {
                  expected = { status: 'rejected', reason: 'binding_state_conflict' };
                }
                commitExpect(
                  bindingResultReceived({
                    threadId: THREAD_A,
                    expectedPosition: prefix.length + 1,
                    expectedGeneration: context.generation,
                    ...nextMeta(),
                    bindingId,
                    recipient,
                    resultDigest,
                    generation: payloadGeneration,
                  }),
                  expected,
                );
                if (expected.status === 'committed') reached.receive += 1;
                else if (expected.reason === 'binding_recipient_mismatch') {
                  reached.receiveWrongRecipient += 1;
                } else if (expected.reason === 'binding_state_conflict') {
                  reached.receiveStateConflict += 1;
                } else if (expected.reason === 'stale_generation') reached.stale += 1;
                break;
              }
              case 'deliver': {
                const bindingId = bindingIdFor(step.bindingSeed);
                const recipient = step.wrongRecipient
                  ? `wrong-${recipientFor(step.recipientSeed)}`
                  : recipientFor(step.recipientSeed);
                const resultDigest = step.wrongDigest
                  ? `wrong-${digestFor(step.digestSeed)}`
                  : digestFor(step.digestSeed);
                const payloadGeneration = step.staleGeneration
                  ? context.generation + 1
                  : context.generation;
                const sessionId = step.staleSession && oldSessionId !== null
                  ? oldSessionId
                  : context.headSessionId;
                const entry = entries.find((candidate) => candidate.bindingId === bindingId) ?? null;
                let expected: Expectation = { status: 'committed' };
                if (context.runtimeStatus !== 'running') {
                  expected = { status: 'rejected', reason: 'runtime_not_running' };
                } else if (payloadGeneration !== context.generation) {
                  expected = { status: 'rejected', reason: 'stale_generation' };
                } else if (context.frozen) {
                  expected = { status: 'rejected', reason: 'succession_active' };
                } else if (sessionId !== context.headSessionId) {
                  expected = { status: 'rejected', reason: 'session_not_authority' };
                } else if (entry === null) {
                  expected = { status: 'rejected', reason: 'binding_not_found' };
                } else if (entry.recipient !== recipient) {
                  expected = { status: 'rejected', reason: 'binding_recipient_mismatch' };
                } else if (entry.status !== 'received' || entry.resultDigest !== resultDigest) {
                  expected = { status: 'rejected', reason: 'binding_state_conflict' };
                }
                commitExpect(
                  bindingResultDelivered({
                    threadId: THREAD_A,
                    expectedPosition: prefix.length + 1,
                    expectedGeneration: context.generation,
                    ...nextMeta(),
                    bindingId,
                    recipient,
                    resultDigest,
                    sessionId,
                    generation: payloadGeneration,
                  }),
                  expected,
                );
                if (expected.status === 'committed') reached.deliver += 1;
                else if (expected.reason === 'session_not_authority') {
                  reached.deliverWrongSession += 1;
                  reached.frozenOrOldSession += 1;
                } else if (expected.reason === 'binding_recipient_mismatch') {
                  reached.deliverWrongRecipient += 1;
                } else if (expected.reason === 'binding_state_conflict') {
                  reached.deliverWrongDigest += 1;
                } else if (expected.reason === 'stale_generation') reached.stale += 1;
                break;
              }
              case 'reconcile': {
                const bindingId = step.missing
                  ? `missing-${step.bindingSeed}`
                  : bindingIdFor(step.bindingSeed);
                const payloadGeneration = step.staleGeneration
                  ? context.generation + 1
                  : context.generation;
                const entry = entries.find((candidate) => candidate.bindingId === bindingId) ?? null;
                const effective = entry === null
                  ? null
                  : oracleBindingEffectiveStatus(context, entry);
                let expected: Expectation = { status: 'committed' };
                if (context.runtimeStatus !== 'running') {
                  expected = { status: 'rejected', reason: 'runtime_not_running' };
                } else if (payloadGeneration !== context.generation) {
                  expected = { status: 'rejected', reason: 'stale_generation' };
                } else if (context.frozen) {
                  expected = { status: 'rejected', reason: 'succession_active' };
                } else if (context.headSessionId !== context.headSessionId) {
                  expected = { status: 'rejected', reason: 'session_not_authority' };
                } else if (entry === null) {
                  expected = { status: 'rejected', reason: 'binding_not_found' };
                } else if (effective !== 'unknown') {
                  expected = { status: 'rejected', reason: 'binding_state_conflict' };
                }
                commitExpect(
                  bindingReconciled({
                    threadId: THREAD_A,
                    expectedPosition: prefix.length + 1,
                    expectedGeneration: context.generation,
                    ...nextMeta(),
                    bindingId,
                    outcome: step.outcome,
                    resultDigest: step.outcome === 'received' ? digestFor(step.reconcileSeed) : null,
                    reconcileRef: `ref-${step.reconcileSeed}`,
                    sessionId: context.headSessionId,
                    generation: payloadGeneration,
                  }),
                  expected,
                );
                if (expected.status === 'committed') {
                  if (step.outcome === 'received') reached.reconcileReceived += 1;
                  else reached.reconcileAbsent += 1;
                } else {
                  reached.reconcileRejected += 1;
                  if (expected.reason === 'stale_generation') reached.stale += 1;
                }
                break;
              }
              case 'recover': {
                const fromGeneration = context.generation;
                commitExpect(
                  nextRequest(
                    'runtime.recovered',
                    { fromGeneration, generation: fromGeneration + 1 },
                    fromGeneration,
                  ),
                  { status: 'committed' },
                );
                reached.recover += 1;
                break;
              }
              case 'stop': {
                const expected: Expectation =
                  context.runtimeStatus === 'running'
                    ? { status: 'committed' }
                    : { status: 'rejected', reason: 'runtime_phase_conflict' };
                commitExpect(
                  runtimeStopped({
                    threadId: THREAD_A,
                    expectedPosition: prefix.length + 1,
                    expectedGeneration: context.generation,
                    ...nextMeta(),
                    generation: context.generation,
                  }),
                  expected,
                );
                if (expected.status === 'committed') reached.stop += 1;
                break;
              }
              case 'succession': {
                if (context.runtimeStatus !== 'running') {
                  break;
                }
                lastSuccessionId += 1;
                const successionId = `prop-succ-${lastSuccessionId}`;
                const candidateSessionId = `session-prop-${stepIndex}-${step.sessionSeed}`;
                if (
                  candidateSessionId === context.headSessionId
                  || context.historicalSessionIds.includes(candidateSessionId)
                ) {
                  break;
                }
                commitExpect(
                  nextRequest('succession.requested', { successionId, candidateSessionId }),
                  { status: 'committed' },
                );
                commitExpect(
                  nextRequest('session.successor.ready', { successionId, candidateSessionId }),
                  { status: 'committed' },
                );
                const previousHead = context.headSessionId;
                commitExpect(
                  nextRequest('thread.head.advanced', {
                    successionId,
                    fromSessionId: previousHead,
                    toSessionId: candidateSessionId,
                  }),
                  { status: 'committed' },
                );
                oldSessionId = previousHead;
                reached.succession += 1;
                break;
              }
            }

            const projection = oracleBindingsProjection(prefix);
            if (projection.pendingReconciliationIds.length > 0) {
              reached.unknownProjected += 1;
            }
            assertProjections(prefix);
          }
        },
      ),
      { numRuns: 40 },
    );

    expect(reached.create).toBeGreaterThan(0);
    expect(reached.createIdConflict).toBeGreaterThan(0);
    expect(reached.createExternalConflict).toBeGreaterThan(0);
    expect(reached.receive).toBeGreaterThan(0);
    expect(reached.receiveWrongRecipient).toBeGreaterThan(0);
    expect(reached.receiveStateConflict).toBeGreaterThan(0);
    expect(reached.deliver).toBeGreaterThan(0);
    expect(reached.deliverWrongSession).toBeGreaterThan(0);
    expect(reached.deliverWrongRecipient).toBeGreaterThan(0);
    expect(reached.deliverWrongDigest).toBeGreaterThan(0);
    expect(reached.reconcileReceived).toBeGreaterThan(0);
    expect(reached.reconcileAbsent).toBeGreaterThan(0);
    expect(reached.reconcileRejected).toBeGreaterThan(0);
    expect(reached.recover).toBeGreaterThan(0);
    expect(reached.stop).toBeGreaterThan(0);
    expect(reached.succession).toBeGreaterThan(0);
    expect(reached.stale).toBeGreaterThan(0);
    expect(reached.frozenOrOldSession).toBeGreaterThan(0);
    expect(reached.unknownProjected).toBeGreaterThan(0);
  }, 30_000);
});
