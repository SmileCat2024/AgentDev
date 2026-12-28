/**
 * WO-05 性质测试（纯契约 + 独立参考判据）：
 *
 * 生成捕获、恢复（证明/无证据/父版本缺失/无状态/迁移失败/缺来源/错误 scope）、
 * 装配候选阶段/提交/回退、决策、行为/观察 Hook、Runtime 恢复换代与旧代请求序列，
 * 逐步对照独立参考模型（不调用生产折叠/提交/投影）与控制/Feature/装配/决策/Hook 投影。
 */

import { describe, expect, it } from 'vitest';
import fc from 'fast-check';

import {
  commitThreadEvent,
  projectComposition,
  projectDecisions,
  projectFeatureStates,
  projectHookEffects,
  rebuildFrameworkControlProjection,
  validateCommittedPrefix,
} from '../../src/core/thread-owned/index.js';
import type {
  CompositionRevisionSpec,
  FeatureStateCapturedPayload,
  FeatureStateRestoredPayload,
  HookEffectRecordedPayload,
  ThreadEventCommitRequest,
  ThreadEventCommitResult,
  ThreadEventRejectionReason,
} from '../../src/core/thread-owned/index.js';
import { THREAD_A, oracleProjection } from './helpers.js';
import {
  createOracleState,
  oracleCloneJson,
  oracleCompositionDigest,
  oracleCompositionProjection,
  oracleDecisionsProjection,
  oracleEffectiveView,
  oracleFeatureStateKey,
  oracleFeatureStatesProjection,
  oracleHookEffectsProjection,
} from './feature-oracle.js';
import type { FeatureCompositionOracleState } from './feature-oracle.js';

type Dim = 'declared' | 'implementation' | 'behavior' | 'ax';

interface Step {
  readonly type:
    | 'capture'
    | 'restore'
    | 'stage'
    | 'commit-candidate'
    | 'rollback'
    | 'decision'
    | 'hook'
    | 'recover'
    | 'stale';
  readonly scope?: 'A' | 'B' | 'C';
  readonly outcome?:
    | 'proven'
    | 'unproven-no-adapter'
    | 'unproven-parent'
    | 'stateless'
    | 'failed'
    | 'missing-source';
  readonly dim?: Dim;
  readonly valid?: boolean;
  readonly effect?: 'allow' | 'deny' | 'rewrite' | 'error' | 'retry' | 'observe';
  readonly targetKind?: 'decision' | 'tool-call';
  readonly seed?: number;
  readonly targetSeed?: number;
  readonly detailSeed?: number;
}

const stepArbitrary: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ type: fc.constant('capture' as const), scope: fc.constantFrom('A' as const, 'B' as const), seed: fc.integer({ min: 1, max: 500 }) }) },
  {
    weight: 7,
    arbitrary: fc.record({
      type: fc.constant('restore' as const),
      scope: fc.constantFrom('A' as const, 'B' as const, 'C' as const),
      outcome: fc.constantFrom(
        'proven' as const,
        'unproven-no-adapter' as const,
        'unproven-parent' as const,
        'stateless' as const,
        'failed' as const,
        'missing-source' as const,
      ),
      seed: fc.integer({ min: 1, max: 500 }),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      type: fc.constant('stage' as const),
      dim: fc.constantFrom('declared' as const, 'implementation' as const, 'behavior' as const, 'ax' as const),
      seed: fc.integer({ min: 1, max: 500 }),
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      type: fc.constant('commit-candidate' as const),
      valid: fc.boolean(),
      seed: fc.integer({ min: 1, max: 500 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant('rollback' as const),
      seed: fc.integer({ min: 1, max: 500 }),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      type: fc.constant('decision' as const),
      seed: fc.integer({ min: 1, max: 500 }),
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      type: fc.constant('hook' as const),
      effect: fc.constantFrom(
        'allow' as const,
        'deny' as const,
        'rewrite' as const,
        'error' as const,
        'retry' as const,
        'observe' as const,
      ),
      targetKind: fc.constantFrom('decision' as const, 'tool-call' as const),
      targetSeed: fc.integer({ min: 1, max: 500 }),
      detailSeed: fc.integer({ min: 1, max: 500 }),
    }),
  },
  { weight: 2, arbitrary: fc.record({ type: fc.constant('recover' as const) }) },
  {
    weight: 3,
    arbitrary: fc.record({
      type: fc.constant('stale' as const),
      seed: fc.integer({ min: 1, max: 500 }),
    }),
  },
);

function makeSpec(dim: Dim | 'base', seed: number): CompositionRevisionSpec {
  const declared = [
    { name: '@agentdevjs/core', version: `0.3.${seed % 97}` },
    { name: '@agentdevjs/feature-a', version: `1.0.${seed % 53}` },
  ];
  const implementationIdentity = `impl-${seed % 41}`;
  const behaviorIdentity = `behavior-${seed % 37}`;
  const axSurface = [
    {
      name: 'echo',
      description: `echo ${seed % 19}`,
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          nested: { values: [seed % 11, seed % 7] },
        },
      },
      returnContract: { type: 'string', format: `v${seed % 3}` },
    },
  ];
  switch (dim) {
    case 'declared':
      return {
        declaredVersions: [...declared, { name: '@agentdevjs/feature-reload', version: `9.${seed % 29}` }],
        implementationIdentity,
        behaviorIdentity,
        axSurface,
      };
    case 'implementation':
      return {
        declaredVersions: declared,
        implementationIdentity: `${implementationIdentity}-new`,
        behaviorIdentity,
        axSurface,
      };
    case 'behavior':
      return {
        declaredVersions: declared,
        implementationIdentity,
        behaviorIdentity: `${behaviorIdentity}-new`,
        axSurface,
      };
    case 'ax':
      return {
        declaredVersions: declared,
        implementationIdentity,
        behaviorIdentity,
        axSurface: [
          {
            name: 'echo',
            description: `echo changed ${seed % 19}`,
            parameters: { type: 'object', properties: { text: { type: 'number' } } },
            returnContract: { type: 'string', format: `v-next-${seed % 3}` },
          },
        ],
      };
    case 'base':
      return { declaredVersions: declared, implementationIdentity, behaviorIdentity, axSurface };
  }
}

function makeSnapshot(tag: string, seed: number): Record<string, unknown> {
  return {
    tag,
    nested: { count: seed, list: [seed, seed + 1], flags: { [tag]: true } },
    opaque: `value-${seed}`,
  };
}

type Expected =
  | { readonly status: 'committed' }
  | { readonly status: 'rejected'; readonly reason: ThreadEventRejectionReason };

function assertProjections(
  prefix: readonly { readonly kind: string }[],
  oracle: FeatureCompositionOracleState,
): void {
  expect(rebuildFrameworkControlProjection(prefix as never)).toEqual(
    oracleProjection(prefix as never),
  );
  const validation = validateCommittedPrefix(prefix as never);
  expect(validation.valid).toBe(true);
  expect(projectFeatureStates(prefix as never)).toEqual(
    oracleFeatureStatesProjection(oracle, prefix.length),
  );
  expect(projectComposition(prefix as never)).toEqual(
    oracleCompositionProjection(oracle, prefix.length),
  );
  expect(projectDecisions(prefix as never)).toEqual(
    oracleDecisionsProjection(oracle, prefix.length),
  );
  expect(projectHookEffects(prefix as never)).toEqual(
    oracleHookEffectsProjection(oracle, prefix.length),
  );
}

describe('thread-owned feature state and composition properties (WO-05)', () => {
  it('matches an independent reference model across generated commands and projections', () => {
    const reached = {
      capture: 0,
      restoreRestored: 0,
      restoreUnproven: 0,
      restoreStateless: 0,
      restoreFailed: 0,
      wrongScope: 0,
      missingSource: 0,
      wrongParent: 0,
      stage: 0,
      commitValid: 0,
      rollback: 0,
      decision: 0,
      decisionRejected: 0,
      hook: 0,
      observe: 0,
      hookMissingTarget: 0,
      recover: 0,
      stale: 0,
      candidateActive: 0,
      noCandidate: 0,
    };

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1000 }),
        fc.array(stepArbitrary, { minLength: 18, maxLength: 26 }),
        (initialSeed, steps) => {
          let prefix: readonly import('../../src/core/thread-owned/index.js').EventEnvelope[] = [];
          let metaCounter = 0;
          const nextMeta = () => {
            metaCounter += 1;
            return {
              idempotencyKey: `k-${metaCounter}`,
              eventId: `e-${metaCounter}`,
              cause: `prop-${metaCounter}`,
            };
          };
          const commitRaw = (
            kind: string,
            payload: Record<string, unknown>,
            expectedGeneration?: number,
          ): ThreadEventCommitResult => {
            const request = {
              threadId: THREAD_A,
              expectedPosition: prefix.length + 1,
              ...(expectedGeneration === undefined ? {} : { expectedGeneration }),
              ...nextMeta(),
              kind,
              payload,
            } as unknown as ThreadEventCommitRequest;
            const before = JSON.stringify(prefix);
            const result = commitThreadEvent(prefix, request);
            expect(JSON.stringify(prefix)).toBe(before);
            return result;
          };

          const oracle = createOracleState(THREAD_A, 's0', 2);
          const create = commitThreadEvent([], {
            threadId: THREAD_A,
            expectedPosition: 1,
            idempotencyKey: 'k-create',
            eventId: 'e-create',
            cause: 'create',
            kind: 'thread.created',
            payload: { initialSessionId: 's0', generation: 2 },
          } as unknown as ThreadEventCommitRequest);
          expect(create.status).toBe('committed');
          if (create.status !== 'committed') return;
          prefix = [create.fact];

          // 固定前置：建立有效装配 revision 1 并捕获 scope A 的初始状态。
          const baseSpec = makeSpec('base', initialSeed);
          const baseDigest = oracleCompositionDigest(baseSpec);
          const establish = commitRaw(
            'composition.revision.committed',
            {
              revision: 1,
              digest: baseDigest,
              ...baseSpec,
              sessionId: 's0',
              generation: 2,
            },
            2,
          );
          expect(establish.status).toBe('committed');
          if (establish.status !== 'committed') return;
          oracle.compositions.push({
            revision: 1,
            spec: oracleCloneJson(baseSpec),
            digest: baseDigest,
          });
          prefix = [...prefix, establish.fact];

          const initialSnapshot = makeSnapshot('A', initialSeed);
          const initialCapture = commitRaw(
            'feature.state.captured',
            {
              featureId: 'feature-a',
              scope: 'scope-A',
              version: 1,
              parentVersion: null,
              source: { sessionId: 's0', generation: 2 },
              restoreReason: 'captured',
              snapshot: initialSnapshot,
            },
            2,
          );
          expect(initialCapture.status).toBe('committed');
          if (initialCapture.status !== 'committed') return;
          oracle.versions.push({
            featureId: 'feature-a',
            scope: 'scope-A',
            version: 1,
            parentVersion: null,
            source: { sessionId: 's0', generation: 2 },
            restoreReason: 'captured',
            snapshot: oracleCloneJson(initialSnapshot),
          });
          oracle.views.set(oracleFeatureStateKey('feature-a', 'scope-A'), {
            featureId: 'feature-a',
            scope: 'scope-A',
            status: 'live',
            version: 1,
            source: { sessionId: 's0', generation: 2 },
            reason: 'captured',
            detail: null,
            actor: { sessionId: 's0', generation: 2 },
          });
          prefix = [...prefix, initialCapture.fact];
          assertProjections(prefix, oracle);

          const commitExpect = (
            kind: string,
            payload: Record<string, unknown>,
            expected: Expected,
          ): ThreadEventCommitResult | null => {
            const result = commitRaw(kind, payload, oracle.generation);
            if (expected.status === 'rejected') {
              expect(result).toMatchObject({ status: 'rejected', reason: expected.reason });
              return null;
            }
            expect(result.status).toBe('committed');
            if (result.status !== 'committed') {
              throw new Error(
                `expected committed for ${kind}, got ${result.status} ${
                  'reason' in result ? result.reason : ''
                }`,
              );
            }
            prefix = [...prefix, result.fact];
            return result;
          };

          for (let stepIndex = 0; stepIndex < steps.length; stepIndex++) {
            const step = steps[stepIndex];
            const seed = (step.seed ?? 1) + stepIndex * 13;
            const featureId = 'feature-a';
            switch (step.type) {
              case 'capture': {
                const scope = `scope-${step.scope}`;
                const versions = oracle.versions.filter(
                  (version) => version.featureId === featureId && version.scope === scope,
                );
                const last = versions.length > 0 ? versions[versions.length - 1] : null;
                const version = last === null ? 1 : last.version + 1;
                const parentVersion = last === null ? null : last.version;
                const snapshot = makeSnapshot(scope, seed);
                const result = commitExpect(
                  'feature.state.captured',
                  {
                    featureId,
                    scope,
                    version,
                    parentVersion,
                    source: { sessionId: oracle.sessionId, generation: oracle.generation },
                    restoreReason: `capture-${seed}`,
                    snapshot,
                  },
                  { status: 'committed' },
                );
                if (!result || result.status !== 'committed') throw new Error('capture failed');
                oracle.versions.push({
                  featureId,
                  scope,
                  version,
                  parentVersion,
                  source: { sessionId: oracle.sessionId, generation: oracle.generation },
                  restoreReason: `capture-${seed}`,
                  snapshot: oracleCloneJson(snapshot),
                });
                oracle.views.set(oracleFeatureStateKey(featureId, scope), {
                  featureId,
                  scope,
                  status: 'live',
                  version,
                  source: { sessionId: oracle.sessionId, generation: oracle.generation },
                  reason: `capture-${seed}`,
                  detail: null,
                  actor: { sessionId: oracle.sessionId, generation: oracle.generation },
                });
                // 调用方嵌套对象在提交后修改不得污染账本/投影。
                (snapshot.nested as { count: number }).count = -1;
                assertProjections(prefix, oracle);
                // 读取面带出的嵌套快照是独立副本，修改后重新投影仍一致。
                const viewProjection = projectFeatureStates(prefix);
                const returned = viewProjection.versions[viewProjection.versions.length - 1];
                (returned.snapshot as { nested: { count: number } }).nested.count = -2;
                assertProjections(prefix, oracle);
                reached.capture += 1;
                break;
              }
              case 'restore': {
                const outcome = step.outcome ?? 'proven';
                const scope = `scope-${step.scope}`;
                const versions = oracle.versions.filter(
                  (version) => version.featureId === featureId && version.scope === scope,
                );
                const reason = `restore-${seed}`;
                if (outcome === 'missing-source') {
                  if (versions.length === 0) {
                    const result = commitExpect(
                      'feature.state.restored',
                      {
                        featureId,
                        scope,
                        version: 1,
                        source: null,
                        restoreReason: reason,
                        status: 'restored',
                        detail: null,
                        sessionId: oracle.sessionId,
                        generation: oracle.generation,
                      },
                      { status: 'rejected', reason: 'feature_state_scope_mismatch' },
                    );
                    expect(result).toBeNull();
                    reached.wrongScope += 1;
                  } else {
                    const target = versions[(step.seed ?? 1) % versions.length];
                    commitExpect(
                      'feature.state.restored',
                      {
                        featureId,
                        scope,
                        version: target.version,
                        source: null,
                        restoreReason: reason,
                        status: 'restored',
                        detail: null,
                        sessionId: oracle.sessionId,
                        generation: oracle.generation,
                      },
                      { status: 'rejected', reason: 'feature_state_source_missing' },
                    );
                    reached.missingSource += 1;
                  }
                  assertProjections(prefix, oracle);
                  break;
                }
                if (outcome === 'stateless') {
                  const detail = `stateless-${seed}`;
                  const result = commitExpect(
                    'feature.state.restored',
                    {
                      featureId,
                      scope,
                      version: null,
                      source: null,
                      restoreReason: reason,
                      status: 'stateless',
                      detail,
                      sessionId: oracle.sessionId,
                      generation: oracle.generation,
                    },
                    { status: 'committed' },
                  );
                  if (!result || result.status !== 'committed') throw new Error('stateless failed');
                  oracle.views.set(oracleFeatureStateKey(featureId, scope), {
                    featureId,
                    scope,
                    status: 'stateless',
                    version: null,
                    source: null,
                    reason,
                    detail,
                    actor: { sessionId: oracle.sessionId, generation: oracle.generation },
                  });
                  reached.restoreStateless += 1;
                  assertProjections(prefix, oracle);
                  break;
                }
                if (versions.length === 0) {
                  commitExpect(
                    'feature.state.restored',
                    {
                      featureId,
                      scope,
                      version: 1,
                      source: { sessionId: 's0', generation: oracle.generation },
                      restoreReason: reason,
                      status: 'restored',
                      detail: null,
                      sessionId: oracle.sessionId,
                      generation: oracle.generation,
                    },
                    { status: 'rejected', reason: 'feature_state_scope_mismatch' },
                  );
                  reached.wrongScope += 1;
                  assertProjections(prefix, oracle);
                  break;
                }
                const target = versions[(step.seed ?? 1) % versions.length];
                let status: 'restored' | 'unproven' | 'migration_failed';
                let detail: string | null = null;
                if (outcome === 'proven') {
                  status = 'restored';
                  detail = null;
                } else if (outcome === 'unproven-no-adapter') {
                  status = 'unproven';
                  detail = 'missing_migration_evidence';
                } else if (outcome === 'unproven-parent') {
                  status = 'unproven';
                  detail = 'parent_missing';
                } else {
                  status = 'migration_failed';
                  detail = `migration-failed-${seed}`;
                }
                const result = commitExpect(
                  'feature.state.restored',
                  {
                    featureId,
                    scope,
                    version: target.version,
                    source: { ...target.source },
                    restoreReason: reason,
                    status,
                    detail,
                    sessionId: oracle.sessionId,
                    generation: oracle.generation,
                  },
                  { status: 'committed' },
                );
                if (!result || result.status !== 'committed') throw new Error('restore failed');
                oracle.views.set(oracleFeatureStateKey(featureId, scope), {
                  featureId,
                  scope,
                  status,
                  version: status === 'restored' ? target.version : null,
                  source: status === 'restored' ? { ...target.source } : null,
                  reason,
                  detail,
                  actor: { sessionId: oracle.sessionId, generation: oracle.generation },
                });
                if (status === 'restored') reached.restoreRestored += 1;
                else if (status === 'unproven') {
                  reached.restoreUnproven += 1;
                  if (detail === 'parent_missing') reached.wrongParent += 1;
                } else reached.restoreFailed += 1;
                assertProjections(prefix, oracle);
                break;
              }
              case 'stage': {
                const effective =
                  oracle.compositions.length > 0
                    ? oracle.compositions[oracle.compositions.length - 1]
                    : null;
                const spec = makeSpec(step.dim ?? 'behavior', seed);
                const digest = oracleCompositionDigest(spec);
                const revision = (effective?.revision ?? 0) + 1;
                if (oracle.candidate !== null) {
                  commitExpect(
                    'composition.revision.staged',
                    {
                      revision,
                      digest,
                      ...spec,
                      sessionId: oracle.sessionId,
                      generation: oracle.generation,
                    },
                    { status: 'rejected', reason: 'composition_candidate_active' },
                  );
                  reached.candidateActive += 1;
                } else {
                  commitExpect(
                    'composition.revision.staged',
                    {
                      revision,
                      digest,
                      ...spec,
                      sessionId: oracle.sessionId,
                      generation: oracle.generation,
                    },
                    { status: 'committed' },
                  );
                  oracle.candidate = {
                    revision,
                    spec: oracleCloneJson(spec),
                    digest,
                  };
                  reached.stage += 1;
                }
                assertProjections(prefix, oracle);
                break;
              }
              case 'commit-candidate': {
                const candidate = oracle.candidate;
                if (candidate === null) {
                  const spec = makeSpec('behavior', seed);
                  commitExpect(
                    'composition.revision.committed',
                    {
                      revision: 2,
                      digest: oracleCompositionDigest(spec),
                      ...spec,
                      sessionId: oracle.sessionId,
                      generation: oracle.generation,
                    },
                    { status: 'rejected', reason: 'composition_candidate_not_staged' },
                  );
                  reached.noCandidate += 1;
                } else if (step.valid) {
                  commitExpect(
                    'composition.revision.committed',
                    {
                      revision: candidate.revision,
                      digest: candidate.digest,
                      ...candidate.spec,
                      sessionId: oracle.sessionId,
                      generation: oracle.generation,
                    },
                    { status: 'committed' },
                  );
                  oracle.compositions.push(candidate);
                  oracle.candidate = null;
                  reached.commitValid += 1;
                } else {
                  const reason = `validation-failed-${seed}`;
                  commitExpect(
                    'composition.revision.rolled_back',
                    {
                      revision: candidate.revision,
                      digest: candidate.digest,
                      reason,
                      sessionId: oracle.sessionId,
                      generation: oracle.generation,
                    },
                    { status: 'committed' },
                  );
                  oracle.rollbacks.push({
                    revision: candidate.revision,
                    digest: candidate.digest,
                    reason,
                  });
                  oracle.candidate = null;
                  reached.rollback += 1;
                }
                assertProjections(prefix, oracle);
                break;
              }
              case 'rollback': {
                const candidate = oracle.candidate;
                const effective =
                  oracle.compositions.length > 0
                    ? oracle.compositions[oracle.compositions.length - 1]
                    : null;
                if (candidate === null) {
                  const spec = makeSpec('ax', seed);
                  commitExpect(
                    'composition.revision.rolled_back',
                    {
                      revision: (effective?.revision ?? 0) + 1,
                      digest: oracleCompositionDigest(spec),
                      reason: 'manual-rollback',
                      sessionId: oracle.sessionId,
                      generation: oracle.generation,
                    },
                    { status: 'rejected', reason: 'composition_candidate_not_staged' },
                  );
                } else {
                  commitExpect(
                    'composition.revision.rolled_back',
                    {
                      revision: candidate.revision,
                      digest: candidate.digest,
                      reason: `manual-rollback-${seed}`,
                      sessionId: oracle.sessionId,
                      generation: oracle.generation,
                    },
                    { status: 'committed' },
                  );
                  oracle.rollbacks.push({
                    revision: candidate.revision,
                    digest: candidate.digest,
                    reason: `manual-rollback-${seed}`,
                  });
                  oracle.candidate = null;
                  reached.rollback += 1;
                }
                assertProjections(prefix, oracle);
                break;
              }
              case 'decision': {
                const effective =
                  oracle.compositions.length > 0
                    ? oracle.compositions[oracle.compositions.length - 1]
                    : null;
                const decisionId = `d-${stepIndex}-${seed}`;
                const meta = nextMeta();
                const validRefs = [...oracle.views.entries()]
                  .map(([, view]) => oracleEffectiveView(oracle, view))
                  .filter(
                    (
                      view,
                    ): view is typeof view & { readonly version: number; readonly source: NonNullable<typeof view.source> } =>
                      (view.status === 'live' || view.status === 'restored')
                      && view.version !== null,
                  )
                  .map((view) => ({
                    featureId: view.featureId,
                    scope: view.scope,
                    version: view.version,
                  }))
                  .sort((left, right) =>
                    left.featureId === right.featureId
                      ? left.scope.localeCompare(right.scope)
                      : left.featureId.localeCompare(right.featureId),
                  );
                let refs: readonly { featureId: string; scope: string; version: number }[];
                let expected: Expected;
                if (validRefs.length > 0) {
                  refs = validRefs;
                  expected = { status: 'committed' };
                } else {
                  const lastVersion = oracle.versions[oracle.versions.length - 1];
                  refs = [
                    {
                      featureId: lastVersion.featureId,
                      scope: lastVersion.scope,
                      version: lastVersion.version,
                    },
                  ];
                  expected = { status: 'rejected', reason: 'feature_state_view_unavailable' };
                }
                const decisionContextPrefix = prefix.length;
                const request = {
                  threadId: THREAD_A,
                  expectedPosition: prefix.length + 1,
                  expectedGeneration: oracle.generation,
                  ...meta,
                  kind: 'decision.recorded',
                  payload: {
                    decisionId,
                    sessionId: oracle.sessionId,
                    generation: oracle.generation,
                    compositionRevision: effective?.revision ?? 1,
                    featureStateRefs: refs,
                    contextPrefix: decisionContextPrefix,
                  },
                } as unknown as ThreadEventCommitRequest;
                const result = commitThreadEvent(prefix, request);
                if (expected.status === 'rejected') {
                  expect(result).toMatchObject({ status: 'rejected', reason: expected.reason });
                  reached.decisionRejected += 1;
                } else {
                  expect(result.status).toBe('committed');
                  if (result.status !== 'committed') throw new Error('decision failed');
                  prefix = [...prefix, result.fact];
                  oracle.decisionIds.add(decisionId);
                  oracle.decisions.push({
                    decisionId,
                    eventId: result.fact.eventId,
                    sessionId: oracle.sessionId,
                    generation: oracle.generation,
                    compositionRevision: effective?.revision ?? 1,
                    featureStateRefs: refs.map((ref) => ({ ...ref })),
                    contextPrefix: decisionContextPrefix,
                  });
                  reached.decision += 1;
                }
                assertProjections(prefix, oracle);
                break;
              }
              case 'hook': {
                const effect = step.effect ?? 'allow';
                const effective =
                  oracle.compositions.length > 0
                    ? oracle.compositions[oracle.compositions.length - 1]
                    : null;
                const targetKind = step.targetKind ?? 'tool-call';
                let targetId: string;
                let expected: Expected = { status: 'committed' };
                if (targetKind === 'decision') {
                  if (
                    oracle.decisions.length > 0
                    && (step.targetSeed ?? 1) % 2 === 0
                  ) {
                    targetId = oracle.decisions[(step.targetSeed ?? 1) % oracle.decisions.length].decisionId;
                  } else {
                    targetId = `missing-decision-${stepIndex}`;
                    expected = { status: 'rejected', reason: 'hook_target_not_found' };
                  }
                } else {
                  targetId = `call-${stepIndex}-${step.targetSeed ?? 1}`;
                }
                if (effect === 'observe') {
                  expected = { status: 'rejected', reason: 'invalid_event' };
                }
                const detail = {
                  effect,
                  nested: { n: step.detailSeed ?? 1, items: [stepIndex, step.detailSeed ?? 1] },
                };
                const request = {
                  threadId: THREAD_A,
                  expectedPosition: prefix.length + 1,
                  expectedGeneration: oracle.generation,
                  ...nextMeta(),
                  kind: 'hook.effect.recorded',
                  payload: {
                    hookName: `hook-${seed}`,
                    effect,
                    target: { kind: targetKind, id: targetId },
                    compositionRevision: effective?.revision ?? 1,
                    detail,
                    sessionId: oracle.sessionId,
                    generation: oracle.generation,
                  },
                } as unknown as ThreadEventCommitRequest;
                const result = commitThreadEvent(prefix, request);
                if (expected.status === 'rejected') {
                  expect(result).toMatchObject({ status: 'rejected', reason: expected.reason });
                  if (effect === 'observe') reached.observe += 1;
                  else if (expected.reason === 'hook_target_not_found') reached.hookMissingTarget += 1;
                } else {
                  expect(result.status).toBe('committed');
                  if (result.status !== 'committed') throw new Error('hook failed');
                  prefix = [...prefix, result.fact];
                  const payload = result.fact.payload as HookEffectRecordedPayload;
                  oracle.hooks.push({
                    eventId: result.fact.eventId,
                    hookName: payload.hookName,
                    effect: payload.effect,
                    target: { kind: payload.target.kind, id: payload.target.id },
                    compositionRevision: payload.compositionRevision,
                    detail: oracleCloneJson(payload.detail),
                    sessionId: payload.sessionId,
                    generation: payload.generation,
                  });
                  reached.hook += 1;
                  (detail.nested as { n: number }).n = -1;
                  const returned = projectHookEffects(prefix).effects[
                    projectHookEffects(prefix).effects.length - 1
                  ];
                  (returned.detail as { nested: { n: number } }).nested.n = -2;
                }
                assertProjections(prefix, oracle);
                break;
              }
              case 'recover': {
                const fromGeneration = oracle.generation;
                const result = commitExpect(
                  'runtime.recovered',
                  { fromGeneration, generation: fromGeneration + 1 },
                  { status: 'committed' },
                );
                if (!result || result.status !== 'committed') throw new Error('recover failed');
                oracle.generation = fromGeneration + 1;
                reached.recover += 1;
                assertProjections(prefix, oracle);
                break;
              }
              case 'stale': {
                const scope = `scope-${step.scope ?? 'A'}`;
                const versions = oracle.versions.filter(
                  (version) => version.featureId === featureId && version.scope === scope,
                );
                const last = versions.length > 0 ? versions[versions.length - 1] : null;
                commitExpect(
                  'feature.state.captured',
                  {
                    featureId,
                    scope,
                    version: last === null ? 1 : last.version + 1,
                    parentVersion: last === null ? null : last.version,
                    source: {
                      sessionId: oracle.sessionId,
                      generation: oracle.generation - 1,
                    },
                    restoreReason: `stale-${seed}`,
                    snapshot: makeSnapshot('stale', seed),
                  },
                  { status: 'rejected', reason: 'stale_generation' },
                );
                reached.stale += 1;
                assertProjections(prefix, oracle);
                break;
              }
            }
          }
        },
      ),
      { numRuns: 80 },
    );

    expect(reached.capture).toBeGreaterThan(0);
    expect(reached.restoreRestored).toBeGreaterThan(0);
    expect(reached.restoreUnproven).toBeGreaterThan(0);
    expect(reached.restoreStateless).toBeGreaterThan(0);
    expect(reached.restoreFailed).toBeGreaterThan(0);
    expect(reached.wrongScope).toBeGreaterThan(0);
    expect(reached.missingSource).toBeGreaterThan(0);
    expect(reached.wrongParent).toBeGreaterThan(0);
    expect(reached.stage).toBeGreaterThan(0);
    expect(reached.commitValid).toBeGreaterThan(0);
    expect(reached.rollback).toBeGreaterThan(0);
    expect(reached.decision).toBeGreaterThan(0);
    expect(reached.decisionRejected).toBeGreaterThan(0);
    expect(reached.hook).toBeGreaterThan(0);
    expect(reached.observe).toBeGreaterThan(0);
    expect(reached.recover).toBeGreaterThan(0);
    expect(reached.stale).toBeGreaterThan(0);
  }, 30_000);
});
