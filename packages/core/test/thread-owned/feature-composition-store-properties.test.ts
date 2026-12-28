/**
 * WO-05 性质测试（真实 store + ThreadFeatureComposition）：
 *
 * 生成捕获、迁移恢复、热载候选/回退、决策、行为/观察 Hook、Runtime 恢复换代、
 * 旧代请求与重新打开存储序列；逐步对照独立参考模型、零起点重建与磁盘事实清单。
 */

import { afterAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ThreadEventStore,
  openJsonlThreadStore,
  ThreadFeatureComposition,
  projectComposition,
  projectDecisions,
  projectFeatureStates,
  projectHookEffects,
  recoverThreadRuntime,
} from '../../src/core/thread-owned/index.js';
import type {
  CompositionRevisionSpec,
  EventEnvelope,
} from '../../src/core/thread-owned/index.js';
import { THREAD_A, threadCreated } from './helpers.js';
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

const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

type Dim = 'declared' | 'implementation' | 'behavior' | 'ax';

interface StoreStep {
  readonly type:
    | 'capture'
    | 'restore'
    | 'stage'
    | 'commit-candidate'
    | 'rollback'
    | 'decision'
    | 'hook'
    | 'recover'
    | 'stale'
    | 'restart';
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
}

const stepArbitrary: fc.Arbitrary<StoreStep> = fc.oneof(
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
      seed: fc.integer({ min: 1, max: 500 }),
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
  { weight: 2, arbitrary: fc.record({ type: fc.constant('restart' as const) }) },
);

const COVERAGE_STEPS: StoreStep[] = [
  { type: 'capture', scope: 'B', seed: 1 },
  { type: 'restore', scope: 'B', outcome: 'proven', seed: 2 },
  { type: 'restore', scope: 'A', outcome: 'failed', seed: 3 },
  { type: 'restore', scope: 'A', outcome: 'stateless', seed: 4 },
  { type: 'restore', scope: 'A', outcome: 'unproven-no-adapter', seed: 5 },
  { type: 'restore', scope: 'A', outcome: 'unproven-parent', seed: 6 },
  { type: 'restore', scope: 'A', outcome: 'proven', seed: 7 },
  { type: 'restore', scope: 'C', outcome: 'proven', seed: 8 },
  { type: 'restore', scope: 'A', outcome: 'missing-source', seed: 9 },
  { type: 'stage', dim: 'behavior', seed: 10 },
  { type: 'commit-candidate', valid: true, seed: 11 },
  { type: 'stage', dim: 'ax', seed: 12 },
  { type: 'commit-candidate', valid: false, seed: 13 },
  { type: 'stage', dim: 'declared', seed: 14 },
  { type: 'rollback', seed: 15 },
  { type: 'decision', seed: 16 },
  { type: 'hook', effect: 'observe', targetKind: 'tool-call', targetSeed: 1, seed: 17 },
  { type: 'hook', effect: 'allow', targetKind: 'decision', targetSeed: 2, seed: 18 },
  { type: 'recover' },
  { type: 'decision', seed: 19 },
  { type: 'stale', seed: 20 },
  { type: 'restart' },
  { type: 'restore', scope: 'A', outcome: 'proven', seed: 21 },
];

function makeSpec(dim: Dim | 'base', seed: number): CompositionRevisionSpec {
  const declared = [
    { name: '@agentdevjs/core', version: `0.3.${seed % 89}` },
    { name: '@agentdevjs/feature-a', version: `1.0.${seed % 47}` },
  ];
  const implementationIdentity = `impl-${seed % 31}`;
  const behaviorIdentity = `behavior-${seed % 29}`;
  const axSurface = [
    {
      name: 'echo',
      description: `echo ${seed % 17}`,
      parameters: { type: 'object', properties: { text: { type: 'string' } } },
      returnContract: { type: 'string' },
    },
  ];
  switch (dim) {
    case 'declared':
      return {
        declaredVersions: [...declared, { name: '@agentdevjs/feature-reload', version: `8.${seed % 23}` }],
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
            description: `echo changed ${seed % 17}`,
            parameters: { type: 'object', properties: { text: { type: 'number' } } },
            returnContract: { type: 'string', format: 'v-next' },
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
    nested: { count: seed, list: [seed, seed + 1] },
  };
}

async function assertStoreProjections(
  store: ThreadEventStore,
  oracle: FeatureCompositionOracleState,
  prefix: readonly EventEnvelope[],
): Promise<void> {
  const expectedFeature = oracleFeatureStatesProjection(oracle, prefix.length);
  const expectedComposition = oracleCompositionProjection(oracle, prefix.length);
  const expectedDecisions = oracleDecisionsProjection(oracle, prefix.length);
  const expectedHooks = oracleHookEffectsProjection(oracle, prefix.length);
  expect(await store.readFeatureStates(THREAD_A)).toEqual(expectedFeature);
  expect(await store.readComposition(THREAD_A)).toEqual(expectedComposition);
  expect(await store.readDecisions(THREAD_A)).toEqual(expectedDecisions);
  expect(await store.readHookEffects(THREAD_A)).toEqual(expectedHooks);
  expect(projectFeatureStates(prefix)).toEqual(expectedFeature);
  expect(projectComposition(prefix)).toEqual(expectedComposition);
  expect(projectDecisions(prefix)).toEqual(expectedDecisions);
  expect(projectHookEffects(prefix)).toEqual(expectedHooks);
}

describe('thread-owned feature state and composition store properties (WO-05)', () => {
  it('keeps independent oracle, disk, restart and stale-generation fences consistent', async () => {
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
      recover: 0,
      stale: 0,
      restart: 0,
    };

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 1000 }),
        fc.array(stepArbitrary, { minLength: 6, maxLength: 10 }),
        async (initialSeed, steps) => {
          const root = await mkdtemp(join(tmpdir(), 'agentdev-feature-prop-'));
          roots.push(root);
          let store = openJsonlThreadStore({ rootDir: root });
          let committed = await store.commit(
            threadCreated({
              expectedPosition: 1,
              idempotencyKey: 'k-create',
              eventId: 'e-create',
              cause: 'create',
              initialSessionId: 's0',
              generation: 2,
            }),
          );
          expect(committed.status).toBe('committed');
          let metaCounter = 0;
          const nextMeta = (tag = 'op') => {
            metaCounter += 1;
            return {
              eventId: `e-${metaCounter}-${tag}`,
              idempotencyKey: `k-${metaCounter}-${tag}`,
              cause: `prop-${tag}`,
            };
          };

          const oracle = createOracleState(THREAD_A, 's0', 2);
          let prefix = await store.readCommittedPrefix(THREAD_A);
          let api = new ThreadFeatureComposition({
            store,
            threadId: THREAD_A,
            sessionId: 's0',
            generation: oracle.generation,
          });

          const baseSpec = makeSpec('base', initialSeed);
          const baseDigest = oracleCompositionDigest(baseSpec);
          const established = await api.establishComposition(baseSpec, nextMeta('establish'));
          expect(established.status).toBe('committed');
          if (established.status === 'rejected') throw new Error(established.message);
          expect((established.fact.payload as { digest: string }).digest).toBe(baseDigest);
          oracle.compositions.push({
            revision: 1,
            spec: oracleCloneJson(baseSpec),
            digest: baseDigest,
          });
          prefix = await store.readCommittedPrefix(THREAD_A);

          const initialSnapshot = makeSnapshot('A', initialSeed);
          const initialCapture = await api.captureFeatureState(
            {
              featureId: 'feature-a',
              scope: 'scope-A',
              state: initialSnapshot,
            },
            nextMeta('init-capture'),
          );
          expect(initialCapture.status).toBe('captured');
          if (initialCapture.status === 'rejected') throw new Error(initialCapture.message);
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
          prefix = await store.readCommittedPrefix(THREAD_A);
          await assertStoreProjections(store, oracle, prefix);

          const allSteps = [...COVERAGE_STEPS, ...steps];
          for (let stepIndex = 0; stepIndex < allSteps.length; stepIndex++) {
            const step = allSteps[stepIndex];
            const seed = (step.seed ?? 1) + stepIndex * 11;
            const featureId = 'feature-a';
            const prefixBefore = await store.readCommittedPrefix(THREAD_A);
            const nextLabel = `${step.type}-${stepIndex}`;
            switch (step.type) {
              case 'capture': {
                const scope = `scope-${step.scope}`;
                const versions = oracle.versions.filter(
                  (version) => version.featureId === featureId && version.scope === scope,
                );
                const last = versions.length > 0 ? versions[versions.length - 1] : null;
                const snapshot = makeSnapshot(scope, seed);
                const pending = api.captureFeatureState(
                  {
                    featureId,
                    scope,
                    state: snapshot,
                    restoreReason: `capture-${seed}`,
                  },
                  nextMeta(nextLabel),
                );
                (snapshot.nested as { count: number }).count = -1;
                const result = await pending;
                expect(result.status).toBe('captured');
                if (result.status === 'rejected') throw new Error(result.message);
                const expectedVersion = last === null ? 1 : last.version + 1;
                expect(result.fact.payload).toMatchObject({
                  version: expectedVersion,
                  parentVersion: last === null ? null : last.version,
                  source: { sessionId: 's0', generation: oracle.generation },
                });
                oracle.versions.push({
                  featureId,
                  scope,
                  version: expectedVersion,
                  parentVersion: last === null ? null : last.version,
                  source: { sessionId: 's0', generation: oracle.generation },
                  restoreReason: `capture-${seed}`,
                  snapshot: oracleCloneJson(makeSnapshot(scope, seed)),
                });
                oracle.views.set(oracleFeatureStateKey(featureId, scope), {
                  featureId,
                  scope,
                  status: 'live',
                  version: expectedVersion,
                  source: { sessionId: 's0', generation: oracle.generation },
                  reason: `capture-${seed}`,
                  detail: null,
                  actor: { sessionId: 's0', generation: oracle.generation },
                });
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
                if (versions.length === 0) {
                  const result = await api.restoreFeatureState(
                    {
                      featureId,
                      scope,
                      reason,
                      adapter: { restore: () => ({ status: 'proven' }) },
                    },
                    nextMeta(nextLabel),
                  );
                  expect(result).toMatchObject({
                    status: 'rejected',
                    reason: 'feature_state_scope_mismatch',
                  });
                  reached.wrongScope += 1;
                  break;
                }
                const target = versions[(step.seed ?? 1) % versions.length];
                if (outcome === 'missing-source') {
                  const result = await api.restoreFeatureState(
                    { featureId, scope, reason, source: null, adapter: { restore: () => ({ status: 'proven' }) } },
                    nextMeta(nextLabel),
                  );
                  expect(result).toMatchObject({
                    status: 'rejected',
                    reason: 'feature_state_source_missing',
                  });
                  reached.missingSource += 1;
                  break;
                }
                if (outcome === 'stateless') {
                  const detail = `stateless-${seed}`;
                  const result = await api.restoreFeatureState(
                    {
                      featureId,
                      scope,
                      reason,
                      source: { ...target.source },
                      adapter: { restore: () => ({ status: 'stateless', reason: detail }) },
                    },
                    nextMeta(nextLabel),
                  );
                  expect(result.status).toBe('stateless');
                  if (result.status === 'rejected') throw new Error(result.message);
                  oracle.views.set(oracleFeatureStateKey(featureId, scope), {
                    featureId,
                    scope,
                    status: 'stateless',
                    version: null,
                    source: null,
                    reason,
                    detail,
                    actor: { sessionId: 's0', generation: oracle.generation },
                  });
                  reached.restoreStateless += 1;
                  break;
                }
                if (outcome === 'unproven-parent') {
                  const wrongParent = target.parentVersion === null ? 1 : null;
                  const result = await api.restoreFeatureState(
                    {
                      featureId,
                      scope,
                      reason,
                      version: target.version,
                      parentVersion: wrongParent,
                      source: { ...target.source },
                      adapter: { restore: () => ({ status: 'proven' }) },
                    },
                    nextMeta(nextLabel),
                  );
                  expect(result.status).toBe('unproven');
                  if (result.status === 'rejected') throw new Error(result.message);
                  oracle.views.set(oracleFeatureStateKey(featureId, scope), {
                    featureId,
                    scope,
                    status: 'unproven',
                    version: null,
                    source: null,
                    reason,
                    detail: 'parent_missing',
                    actor: { sessionId: 's0', generation: oracle.generation },
                  });
                  reached.restoreUnproven += 1;
                  reached.wrongParent += 1;
                  break;
                }
                if (outcome === 'unproven-no-adapter') {
                  const result = await api.restoreFeatureState(
                    {
                      featureId,
                      scope,
                      reason,
                      version: target.version,
                      source: { ...target.source },
                    },
                    nextMeta(nextLabel),
                  );
                  expect(result.status).toBe('unproven');
                  if (result.status === 'rejected') throw new Error(result.message);
                  oracle.views.set(oracleFeatureStateKey(featureId, scope), {
                    featureId,
                    scope,
                    status: 'unproven',
                    version: null,
                    source: null,
                    reason,
                    detail: 'missing_migration_evidence',
                    actor: { sessionId: 's0', generation: oracle.generation },
                  });
                  reached.restoreUnproven += 1;
                  break;
                }
                if (outcome === 'failed') {
                  const throwMode = seed % 3 === 0;
                  const detail = throwMode ? `adapter-threw-${seed}` : `failed-${seed}`;
                  const adapter = {
                    restore: (): { status: 'failed'; reason: string } => {
                      if (throwMode) throw new Error(detail);
                      return { status: 'failed', reason: detail };
                    },
                  };
                  const result = await api.restoreFeatureState(
                    {
                      featureId,
                      scope,
                      reason,
                      version: target.version,
                      source: { ...target.source },
                      adapter,
                    },
                    nextMeta(nextLabel),
                  );
                  expect(result.status).toBe('migration_failed');
                  if (result.status === 'rejected') throw new Error(result.message);
                  oracle.views.set(oracleFeatureStateKey(featureId, scope), {
                    featureId,
                    scope,
                    status: 'migration_failed',
                    version: null,
                    source: null,
                    reason,
                    detail,
                    actor: { sessionId: 's0', generation: oracle.generation },
                  });
                  reached.restoreFailed += 1;
                  break;
                }
                const result = await api.restoreFeatureState(
                  {
                    featureId,
                    scope,
                    reason,
                    version: target.version,
                    parentVersion: target.parentVersion,
                    source: { ...target.source },
                    adapter: { restore: () => ({ status: 'proven' }) },
                  },
                  nextMeta(nextLabel),
                );
                expect(result.status).toBe('restored');
                if (result.status === 'rejected') throw new Error(result.message);
                oracle.views.set(oracleFeatureStateKey(featureId, scope), {
                  featureId,
                  scope,
                  status: 'restored',
                  version: target.version,
                  source: { ...target.source },
                  reason,
                  detail: null,
                  actor: { sessionId: 's0', generation: oracle.generation },
                });
                reached.restoreRestored += 1;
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
                const result = await api.stageCompositionCandidate(spec, nextMeta(nextLabel));
                if (oracle.candidate !== null) {
                  expect(result).toMatchObject({
                    status: 'rejected',
                    reason: 'composition_candidate_active',
                  });
                } else {
                  expect(result.status).toBe('staged');
                  if (result.status === 'rejected') throw new Error(result.message);
                  expect(result.fact.payload).toMatchObject({ revision, digest });
                  oracle.candidate = { revision, spec: oracleCloneJson(spec), digest };
                  reached.stage += 1;
                }
                break;
              }
              case 'commit-candidate': {
                const candidate = oracle.candidate;
                if (candidate === null) {
                  await expect(
                    api.commitCompositionCandidate(
                      () => ({ valid: true }),
                      nextMeta(nextLabel),
                    ),
                  ).resolves.toMatchObject({ status: 'rejected', reason: 'composition_candidate_not_staged' });
                  break;
                }
                const throwMode = seed % 2 === 0 && !step.valid;
                const reason = throwMode ? `validator-threw-${seed}` : `invalid-${seed}`;
                const validator = () => {
                  if (throwMode) throw new Error(reason);
                  return step.valid
                    ? { valid: true }
                    : { valid: false, reason };
                };
                const result = await api.commitCompositionCandidate(
                  validator,
                  nextMeta(nextLabel),
                );
                if (step.valid) {
                  expect(result.status).toBe('committed');
                  if (result.status !== 'committed') throw new Error(result.status);
                  oracle.compositions.push(candidate);
                  oracle.candidate = null;
                  reached.commitValid += 1;
                } else {
                  expect(result.status).toBe('rolled_back');
                  if (result.status !== 'rolled_back') throw new Error(result.status);
                  expect(result.reason).toBe(reason);
                  oracle.rollbacks.push({
                    revision: candidate.revision,
                    digest: candidate.digest,
                    reason,
                  });
                  oracle.candidate = null;
                  reached.rollback += 1;
                }
                break;
              }
              case 'rollback': {
                const candidate = oracle.candidate;
                const reason = `manual-${seed}`;
                const result = await api.rollbackCompositionCandidate(
                  reason,
                  nextMeta(nextLabel),
                );
                if (candidate === null) {
                  expect(result).toMatchObject({
                    status: 'rejected',
                    reason: 'composition_candidate_not_staged',
                  });
                } else {
                  expect(result.status).toBe('rolled_back');
                  if (result.status === 'rejected') throw new Error(result.message);
                  oracle.rollbacks.push({
                    revision: candidate.revision,
                    digest: candidate.digest,
                    reason,
                  });
                  oracle.candidate = null;
                  reached.rollback += 1;
                }
                break;
              }
              case 'decision': {
                const effective =
                  oracle.compositions.length > 0
                    ? oracle.compositions[oracle.compositions.length - 1]
                    : null;
                const decisionId = `d-${stepIndex}-${seed}`;
                const validRefs = [...oracle.views.entries()]
                  .map(([, view]) => oracleEffectiveView(oracle, view))
                  .filter(
                    (
                      view,
                    ): view is typeof view & { readonly version: number } =>
                      (view.status === 'live' || view.status === 'restored')
                      && view.version !== null,
                  )
                  .map((view) => ({
                    featureId: view.featureId,
                    scope: view.scope,
                    version: view.version,
                  }))
                  .sort((left, right) => left.scope.localeCompare(right.scope));
                const result = await api.recordDecision(
                  { decisionId },
                  nextMeta(nextLabel),
                );
                if (validRefs.length === 0) {
                  expect(result).toMatchObject({
                    status: 'rejected',
                    reason: 'feature_state_view_unavailable',
                  });
                  reached.decisionRejected += 1;
                } else {
                  expect(result.status).toBe('recorded');
                  if (result.status === 'rejected') throw new Error(result.message);
                  oracle.decisionIds.add(decisionId);
                  oracle.decisions.push({
                    decisionId,
                    eventId: result.fact.eventId,
                    sessionId: 's0',
                    generation: oracle.generation,
                    compositionRevision: effective?.revision ?? 1,
                    featureStateRefs: validRefs.map((ref) => ({ ...ref })),
                    contextPrefix: prefixBefore.length,
                  });
                  reached.decision += 1;
                }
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
                let expectedRejected: 'hook_target_not_found' | null = null;
                if (targetKind === 'decision') {
                  if (oracle.decisions.length > 0 && (step.targetSeed ?? 1) % 2 === 0) {
                    targetId =
                      oracle.decisions[(step.targetSeed ?? 1) % oracle.decisions.length].decisionId;
                  } else {
                    targetId = `missing-decision-${stepIndex}`;
                    expectedRejected = 'hook_target_not_found';
                  }
                } else {
                  targetId = `call-${stepIndex}-${step.targetSeed ?? 1}`;
                }
                const detail = {
                  effect,
                  nested: { n: step.targetSeed ?? 1, list: [stepIndex] },
                };
                const result = await api.recordHookEffect(
                  {
                    hookName: `hook-${seed}`,
                    effect,
                    target: { kind: targetKind, id: targetId },
                    detail,
                  },
                  nextMeta(nextLabel),
                );
                if (effect === 'observe') {
                  expect(result).toEqual({ status: 'not_recorded', reason: 'observe_only' });
                  reached.observe += 1;
                } else if (expectedRejected !== null) {
                  expect(result).toMatchObject({ status: 'rejected', reason: expectedRejected });
                } else {
                  expect(result.status).toBe('recorded');
                  if (result.status !== 'recorded') throw new Error(result.status);
                  oracle.hooks.push({
                    eventId: result.fact.eventId,
                    hookName: `hook-${seed}`,
                    effect,
                    target: { kind: targetKind, id: targetId },
                    compositionRevision: effective?.revision ?? 1,
                    detail: oracleCloneJson(detail),
                    sessionId: 's0',
                    generation: oracle.generation,
                  });
                  reached.hook += 1;
                }
                break;
              }
              case 'recover': {
                const recovered = await recoverThreadRuntime({
                  store,
                  threadId: THREAD_A,
                  fromGeneration: oracle.generation,
                  meta: nextMeta(nextLabel),
                });
                expect(recovered.status).toBe('recovered');
                oracle.generation += 1;
                api = new ThreadFeatureComposition({
                  store,
                  threadId: THREAD_A,
                  sessionId: 's0',
                  generation: oracle.generation,
                });
                reached.recover += 1;
                break;
              }
              case 'stale': {
                const staleGeneration = oracle.generation - 1;
                const staleApi = new ThreadFeatureComposition({
                  store,
                  threadId: THREAD_A,
                  sessionId: 's0',
                  generation: staleGeneration,
                });
                const result = await staleApi.captureFeatureState(
                  {
                    featureId,
                    scope: `scope-${step.scope ?? 'A'}`,
                    state: makeSnapshot('stale', seed),
                  },
                  nextMeta(nextLabel),
                );
                expect(result).toMatchObject({ status: 'rejected', reason: 'stale_generation' });
                reached.stale += 1;
                break;
              }
              case 'restart': {
                store = openJsonlThreadStore({ rootDir: root });
                api = new ThreadFeatureComposition({
                  store,
                  threadId: THREAD_A,
                  sessionId: 's0',
                  generation: oracle.generation,
                });
                const reopenedPrefix = await store.readCommittedPrefix(THREAD_A);
                expect(JSON.stringify(reopenedPrefix)).toBe(JSON.stringify(prefixBefore));
                const control = await store.readProjection(THREAD_A);
                expect(control).toMatchObject({
                  threadId: THREAD_A,
                  through: prefixBefore.length,
                  runtimeGeneration: oracle.generation,
                  runtimeStatus: 'running',
                  headSessionId: 's0',
                });
                reached.restart += 1;
                break;
              }
            }
            const prefixAfter = await store.readCommittedPrefix(THREAD_A);
            if (step.type !== 'restart') {
              expect(prefixAfter.length).toBeGreaterThanOrEqual(prefixBefore.length);
            }
            await assertStoreProjections(store, oracle, prefixAfter);
          }

          // 终态重新打开存储验证持久化与零起点重建。
          const reopened = openJsonlThreadStore({ rootDir: root });
          const finalPrefix = await reopened.readCommittedPrefix(THREAD_A);
          await assertStoreProjections(reopened, oracle, finalPrefix);
          expect(await reopened.readProjection(THREAD_A)).toMatchObject({
            runtimeGeneration: oracle.generation,
            runtimeStatus: 'running',
            headSessionId: 's0',
          });
        },
      ),
      { numRuns: 5 },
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
    expect(reached.restart).toBeGreaterThan(0);
  }, 60_000);
});
