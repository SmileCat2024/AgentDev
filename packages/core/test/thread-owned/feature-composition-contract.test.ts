/**
 * WO-05 固定判据：FeatureStateVersion、CompositionRevision、热重载回退、
 * 决策回指与行为 Hook 关联。
 *
 * 通过真实可调用接口（ThreadFeatureComposition / ThreadRuntime / ThreadEventStore）
 * 驱动；另以 commitThreadEvent 直连纯契约验证非法形状与稳定拒绝原因。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ThreadEventStore,
  openJsonlThreadStore,
  ThreadFeatureComposition,
  ThreadOwnedValidationError,
  ThreadRuntime,
  commitThreadEvent,
  compositionRevisionDigest,
  projectComposition,
  projectDecisions,
  projectFeatureStates,
  projectHookEffects,
  recoverThreadRuntime,
} from '../../src/core/thread-owned/index.js';
import type {
  CompositionRevisionSpec,
  EventEnvelope,
  FeatureStateSource,
  ThreadEventCommitRequest,
} from '../../src/core/thread-owned/index.js';
import {
  THREAD_A,
  compositionRevisionCommitted,
  compositionRevisionRolledBack,
  compositionRevisionStaged,
  decisionRecorded,
  featureStateCaptured,
  featureStateRestored,
  hookEffectRecorded,
  threadCreated,
} from './helpers.js';

const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-thread-feature-'));
  roots.push(root);
  return root;
}

function meta(tag: string) {
  return {
    eventId: `e-${tag}`,
    idempotencyKey: `k-${tag}`,
    cause: tag,
  };
}

const BASE_SPEC: CompositionRevisionSpec = {
  declaredVersions: [
    { name: '@agentdevjs/core', version: '0.3.0' },
    { name: '@agentdevjs/feature-a', version: '1.0.0' },
  ],
  implementationIdentity: 'impl-1',
  behaviorIdentity: 'behavior-1',
  axSurface: [
    {
      name: 'echo',
      description: 'echo text',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          nested: { items: [{ type: 'string' }] },
        },
      },
      returnContract: { type: 'string' },
    },
  ],
};

function variant(
  change: 'declared' | 'implementation' | 'behavior' | 'ax',
): CompositionRevisionSpec {
  const copy = structuredClone(BASE_SPEC);
  switch (change) {
    case 'declared':
      return {
        ...copy,
        declaredVersions: [{ name: '@agentdevjs/core', version: '0.3.1' }],
      };
    case 'implementation':
      return { ...copy, implementationIdentity: 'impl-2' };
    case 'behavior':
      return { ...copy, behaviorIdentity: 'behavior-2' };
    case 'ax':
      return {
        ...copy,
        axSurface: [
          {
            ...copy.axSurface[0],
            parameters: {
              type: 'object',
              properties: { text: { type: 'number' } },
            },
          },
        ],
      };
  }
}

async function createThread(
  store: ThreadEventStore,
  sessionId = 's0',
  generation = 1,
): Promise<void> {
  const result = await store.commit(
    threadCreated({
      expectedPosition: 1,
      idempotencyKey: 'k-create',
      eventId: 'e-create',
      cause: 'create',
      initialSessionId: sessionId,
      generation,
    }),
  );
  expect(result.status).toBe('committed');
}

function controller(
  store: ThreadEventStore,
  sessionId = 's0',
  generation = 1,
): ThreadFeatureComposition {
  return new ThreadFeatureComposition({
    store,
    threadId: THREAD_A,
    sessionId,
    generation,
  });
}

const provenAdapter = {
  restore: () => ({ status: 'proven' as const }),
};

describe('thread-owned feature state and composition contract (WO-05)', () => {
  it('captures versioned feature state snapshots with nested value isolation across scopes', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    await createThread(store);
    const api = controller(store);

    const inputState = { nested: { count: 1, tags: ['a'] }, flag: true };
    const pending = api.captureFeatureState(
      { featureId: 'feature-a', scope: 'scope-1', state: inputState },
      meta('cap-1'),
    );
    // 在首个 await 之后、提交之前修改调用方嵌套对象：值快照必须保持原值。
    inputState.nested.count = 99;
    inputState.nested.tags.push('mutated');
    const cap1 = await pending;
    expect(cap1.status).toBe('captured');
    if (cap1.status === 'rejected') throw new Error(cap1.message);
    expect(cap1.fact).toMatchObject({
      position: 2,
      kind: 'feature.state.captured',
      payload: {
        featureId: 'feature-a',
        scope: 'scope-1',
        version: 1,
        parentVersion: null,
        source: { sessionId: 's0', generation: 1 },
        restoreReason: 'captured',
      },
    });
    expect(cap1.version).toMatchObject({
      featureId: 'feature-a',
      scope: 'scope-1',
      version: 1,
      parentVersion: null,
      source: { sessionId: 's0', generation: 1 },
      restoreReason: 'captured',
    });
    expect(cap1.version.snapshot).toEqual({
      nested: { count: 1, tags: ['a'] },
      flag: true,
    });
    expect(cap1.view).toMatchObject({
      featureId: 'feature-a',
      scope: 'scope-1',
      status: 'live',
      version: 1,
      source: { sessionId: 's0', generation: 1 },
      reason: 'captured',
      detail: null,
    });

    // 读取面返回的值快照是独立副本：修改它不污染账本与后续读取。
    (cap1.version.snapshot as { nested: { count: number } }).nested.count = 777;
    const afterMutation = await store.readFeatureStates(THREAD_A);
    expect((afterMutation.versions[0].snapshot as { nested: { count: number } }).nested.count).toBe(1);

    const cap2 = await api.captureFeatureState(
      { featureId: 'feature-a', scope: 'scope-1', state: { nested: { count: 2 } } },
      meta('cap-2'),
    );
    expect(cap2.status).toBe('captured');
    if (cap2.status === 'rejected') throw new Error(cap2.message);
    expect(cap2.version).toMatchObject({ version: 2, parentVersion: 1 });
    expect(cap2.view).toMatchObject({ status: 'live', version: 2 });

    const scope2 = await api.captureFeatureState(
      { featureId: 'feature-a', scope: 'scope-2', state: { nested: { count: 10 } } },
      meta('cap-scope-2'),
    );
    expect(scope2.status).toBe('captured');
    if (scope2.status === 'rejected') throw new Error(scope2.message);
    expect(scope2.version).toMatchObject({
      scope: 'scope-2',
      version: 1,
      parentVersion: null,
    });

    const projection = await store.readFeatureStates(THREAD_A);
    expect(projection).toEqual(projectFeatureStates(await store.readCommittedPrefix(THREAD_A)));
    expect(projection.versions.map((item) => [item.scope, item.version, item.parentVersion])).toEqual([
      ['scope-1', 1, null],
      ['scope-1', 2, 1],
      ['scope-2', 1, null],
    ]);
    expect(projection.views).toEqual([
      {
        featureId: 'feature-a',
        scope: 'scope-1',
        status: 'live',
        version: 2,
        source: { sessionId: 's0', generation: 1 },
        reason: 'captured',
        detail: null,
      },
      {
        featureId: 'feature-a',
        scope: 'scope-2',
        status: 'live',
        version: 1,
        source: { sessionId: 's0', generation: 1 },
        reason: 'captured',
        detail: null,
      },
    ]);

    // 重启后从已提交事实重建相同版本与视图。
    const reopened = openJsonlThreadStore({ rootDir: root });
    const restarted = await reopened.readFeatureStates(THREAD_A);
    expect(restarted).toEqual(projection);
  });

  it('never lets wrong scope, missing source, missing parent or failed migration pretend continuity', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    await createThread(store);
    const api = controller(store);

    await api.captureFeatureState(
      { featureId: 'feature-a', scope: 'scope-1', state: { step: 1 } },
      meta('cap-1'),
    );
    await api.captureFeatureState(
      { featureId: 'feature-a', scope: 'scope-1', state: { step: 2 } },
      meta('cap-2'),
    );
    expect(
      (await api.establishComposition(BASE_SPEC, meta('establish'))).status,
    ).toBe('committed');
    const firstDecision = await api.recordDecision({ decisionId: 'd-live' }, meta('dec-live'));
    expect(firstDecision.status).toBe('recorded');

    // 正常接续：换 Session 不换 generation；旧捕获视图因上下文变化自动降级。
    const runtime = new ThreadRuntime({
      store,
      threadId: THREAD_A,
      sessionId: 's0',
      generation: 1,
    });
    expect(
      (await runtime.requestSuccession('s1', 'succ-1', meta('succ-request'))).status,
    ).toBe('committed');
    expect(
      (await runtime.markSuccessorReady('succ-1', 's1', meta('succ-ready'))).status,
    ).toBe('committed');
    expect(
      (await runtime.advanceHead('succ-1', 's1', meta('succ-advance'))).status,
    ).toBe('committed');

    const afterSuccession = await store.readFeatureStates(THREAD_A);
    expect(afterSuccession.views[0]).toMatchObject({
      featureId: 'feature-a',
      scope: 'scope-1',
      status: 'unproven',
      version: null,
      source: null,
      reason: 'context_changed',
    });
    const apiS1 = controller(store, 's1', 1);

    // 旧 Session 不能写入 Feature 状态或决策。
    expect(
      await api.captureFeatureState(
        { featureId: 'feature-a', scope: 'scope-1', state: { step: 3 } },
        meta('cap-old-session'),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'session_not_authority' });
    expect(await api.recordDecision({ decisionId: 'd-old' }, meta('dec-old'))).toMatchObject({
      status: 'rejected',
      reason: 'session_not_authority',
    });

    // 上下文变化后没有恢复证据：新 Session 不得用未证明视图记录决策。
    expect(
      await apiS1.recordDecision({ decisionId: 'd-unproven' }, meta('dec-unproven')),
    ).toMatchObject({ status: 'rejected', reason: 'feature_state_view_unavailable' });

    // 错误 scope：跨 scope 不互相冒充。
    expect(
      await apiS1.restoreFeatureState(
        { featureId: 'feature-a', scope: 'scope-3', reason: 'succession' },
        meta('restore-wrong-scope'),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'feature_state_scope_mismatch' });

    // 缺来源：不追加事实，不把旧版本恢复为连续。
    const prefixBeforeMissingSource = await store.readCommittedPrefix(THREAD_A);
    expect(
      await apiS1.restoreFeatureState(
        { featureId: 'feature-a', scope: 'scope-1', reason: 'succession', source: null },
        meta('restore-missing-source'),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'feature_state_source_missing' });
    expect(await store.readCommittedPrefix(THREAD_A)).toHaveLength(prefixBeforeMissingSource.length);

    // 缺父版本证据：显式降级为 unproven，view 不暴露版本。
    const missingParent = await apiS1.restoreFeatureState(
      {
        featureId: 'feature-a',
        scope: 'scope-1',
        reason: 'succession',
        parentVersion: null,
        adapter: provenAdapter,
      },
      meta('restore-missing-parent'),
    );
    expect(missingParent.status).toBe('unproven');
    if (missingParent.status === 'rejected') throw new Error(missingParent.message);
    expect(missingParent.view).toMatchObject({
      status: 'unproven',
      version: null,
      source: null,
      detail: 'parent_missing',
    });

    // 无迁移证明适配器：显式降级，而不是伪装连续。
    const noEvidence = await apiS1.restoreFeatureState(
      { featureId: 'feature-a', scope: 'scope-1', reason: 'succession' },
      meta('restore-no-adapter'),
    );
    expect(noEvidence.status).toBe('unproven');
    if (noEvidence.status === 'rejected') throw new Error(noEvidence.message);
    expect(noEvidence.view).toMatchObject({
      status: 'unproven',
      version: null,
      detail: 'missing_migration_evidence',
    });

    // 迁移失败与无状态必须区分；二者都不暴露连续版本。
    const failedMigration = await apiS1.restoreFeatureState(
      {
        featureId: 'feature-a',
        scope: 'scope-1',
        reason: 'succession',
        adapter: {
          restore: () => ({ status: 'failed', reason: 'schema migration rejected' }),
        },
      },
      meta('restore-failed'),
    );
    expect(failedMigration.status).toBe('migration_failed');
    if (failedMigration.status === 'rejected') throw new Error(failedMigration.message);
    expect(failedMigration.fact.payload).toMatchObject({
      status: 'migration_failed',
      version: 2,
      source: { sessionId: 's0', generation: 1 },
      detail: 'schema migration rejected',
    });
    expect(failedMigration.view).toMatchObject({
      status: 'migration_failed',
      version: null,
      source: null,
    });

    const stateless = await apiS1.restoreFeatureState(
      {
        featureId: 'feature-a',
        scope: 'scope-1',
        reason: 'succession',
        adapter: {
          restore: () => ({ status: 'stateless', reason: 'feature keeps no business state' }),
        },
      },
      meta('restore-stateless'),
    );
    expect(stateless.status).toBe('stateless');
    if (stateless.status === 'rejected') throw new Error(stateless.message);
    expect(stateless.fact.payload).toMatchObject({
      status: 'stateless',
      version: null,
      source: null,
      detail: 'feature keeps no business state',
    });
    expect(stateless.view).toMatchObject({
      status: 'stateless',
      version: null,
      source: null,
    });
    expect(
      await apiS1.recordDecision({ decisionId: 'd-stateless' }, meta('dec-stateless')),
    ).toMatchObject({ status: 'rejected', reason: 'feature_state_view_unavailable' });

    // 显式来源 + 父版本 + 迁移证据齐全才恢复连续视图；视图回指版本与原始来源。
    const restored = await apiS1.restoreFeatureState(
      {
        featureId: 'feature-a',
        scope: 'scope-1',
        reason: 'session-succession',
        version: 2,
        parentVersion: 1,
        source: { sessionId: 's0', generation: 1 },
        adapter: provenAdapter,
      },
      meta('restore-proven'),
    );
    expect(restored.status).toBe('restored');
    if (restored.status === 'rejected') throw new Error(restored.message);
    expect(restored.fact.payload).toMatchObject({
      featureId: 'feature-a',
      scope: 'scope-1',
      version: 2,
      source: { sessionId: 's0', generation: 1 },
      restoreReason: 'session-succession',
      status: 'restored',
      detail: null,
      sessionId: 's1',
      generation: 1,
    });
    expect(restored.view).toMatchObject({
      status: 'restored',
      version: 2,
      source: { sessionId: 's0', generation: 1 },
      reason: 'session-succession',
    });

    const secondDecision = await apiS1.recordDecision({ decisionId: 'd-s1' }, meta('dec-s1'));
    expect(secondDecision.status).toBe('recorded');
    if (secondDecision.status === 'rejected') throw new Error(secondDecision.message);
    expect(secondDecision.decision).toMatchObject({
      decisionId: 'd-s1',
      sessionId: 's1',
      generation: 1,
      compositionRevision: 1,
    });
    expect(secondDecision.decision.featureStateRefs).toEqual([
      {
        featureId: 'feature-a',
        scope: 'scope-1',
        version: 2,
        source: { sessionId: 's0', generation: 1 },
      },
    ]);

    // Runtime 恢复换代：视图再次降级；旧代所有写入被 fence 拒绝且不追加事实。
    const recovered = await recoverThreadRuntime({
      store,
      threadId: THREAD_A,
      fromGeneration: 1,
      meta: meta('recover-1'),
    });
    expect(recovered.status).toBe('recovered');
    const afterRecovery = await store.readFeatureStates(THREAD_A);
    expect(afterRecovery.views[0]).toMatchObject({
      status: 'unproven',
      version: null,
      reason: 'context_changed',
    });
    const prefixBeforeStale = await store.readCommittedPrefix(THREAD_A);
    const staleAdapter = provenAdapter;
    expect(
      await apiS1.captureFeatureState(
        { featureId: 'feature-a', scope: 'scope-1', state: { step: 3 } },
        meta('stale-capture'),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'stale_generation' });
    expect(
      await apiS1.restoreFeatureState(
        { featureId: 'feature-a', scope: 'scope-1', reason: 'recovery', adapter: staleAdapter },
        meta('stale-restore'),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'stale_generation' });
    expect(
      await apiS1.recordDecision({ decisionId: 'd-stale' }, meta('stale-decision')),
    ).toMatchObject({ status: 'rejected', reason: 'stale_generation' });
    expect(
      await apiS1.recordHookEffect(
        { hookName: 'h', effect: 'allow', target: { kind: 'decision', id: 'd-s1' } },
        meta('stale-hook'),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'stale_generation' });
    expect(
      await apiS1.stageCompositionCandidate(variant('behavior'), meta('stale-stage')),
    ).toMatchObject({ status: 'rejected', reason: 'stale_generation' });
    expect(await store.readCommittedPrefix(THREAD_A)).toHaveLength(prefixBeforeStale.length);

    // 新一代、同一 Session 恢复：仍需显式证明；恢复后可继续记录决策。
    const apiGen2 = controller(store, 's1', 2);
    expect(
      await apiGen2.recordDecision({ decisionId: 'd-gen2-unproven' }, meta('dec-gen2-unproven')),
    ).toMatchObject({ status: 'rejected', reason: 'feature_state_view_unavailable' });
    const restoredGen2 = await apiGen2.restoreFeatureState(
      { featureId: 'feature-a', scope: 'scope-1', reason: 'runtime-recovery', adapter: provenAdapter },
      meta('restore-gen2'),
    );
    expect(restoredGen2.status).toBe('restored');
    if (restoredGen2.status === 'rejected') throw new Error(restoredGen2.message);
    expect(restoredGen2.view).toMatchObject({
      status: 'restored',
      version: 2,
      source: { sessionId: 's0', generation: 1 },
    });
    const gen2Decision = await apiGen2.recordDecision(
      { decisionId: 'd-gen2' },
      meta('dec-gen2'),
    );
    expect(gen2Decision.status).toBe('recorded');
    if (gen2Decision.status === 'rejected') throw new Error(gen2Decision.message);
    expect(gen2Decision.decision).toMatchObject({
      sessionId: 's1',
      generation: 2,
      compositionRevision: 1,
    });

    // 重启后降级/恢复关系与决策来源保持一致。
    const reopened = openJsonlThreadStore({ rootDir: root });
    const prefix = await reopened.readCommittedPrefix(THREAD_A);
    expect(await reopened.readFeatureStates(THREAD_A)).toEqual(projectFeatureStates(prefix));
    expect(await reopened.readDecisions(THREAD_A)).toEqual(projectDecisions(prefix));
    expect((await reopened.readDecisions(THREAD_A)).decisions.map((d) => d.decisionId)).toEqual([
      'd-live',
      'd-s1',
      'd-gen2',
    ]);
  });

  it('separates four composition identity dimensions and keeps historical decision back-references stable', async () => {
    const baseDigest = compositionRevisionDigest(BASE_SPEC);
    for (const change of ['declared', 'implementation', 'behavior', 'ax'] as const) {
      const root = await freshRoot();
      const store = openJsonlThreadStore({ rootDir: root });
      await createThread(store);
      const api = controller(store);
      await api.captureFeatureState(
        { featureId: 'feature-a', scope: 'scope-1', state: { count: 1 } },
        meta(`cap-${change}`),
      );
      expect((await api.establishComposition(BASE_SPEC, meta(`est-${change}`))).status).toBe(
        'committed',
      );
      const d1 = await api.recordDecision({ decisionId: 'd-1' }, meta(`d1-${change}`));
      expect(d1.status).toBe('recorded');
      if (d1.status === 'rejected') throw new Error(d1.message);
      expect(d1.decision.compositionRevision).toBe(1);
      expect(d1.decision.composition.digest).toBe(baseDigest);

      const changed = variant(change);
      expect(compositionRevisionDigest(changed)).not.toBe(baseDigest);

      const staged = await api.stageCompositionCandidate(changed, meta(`stage-${change}`));
      expect(staged.status).toBe('staged');
      if (staged.status === 'rejected') throw new Error(staged.message);
      // 候选不替换有效 revision。
      expect(staged.projection.effectiveRevision).toMatchObject({ revision: 1 });
      expect(staged.projection.candidateRevision).toMatchObject({ revision: 2 });
      expect(staged.projection.revisions.map((revision) => revision.revision)).toEqual([1]);

      let validatedDigest: string | null = null;
      const committed = await api.commitCompositionCandidate((revision) => {
        validatedDigest = revision.digest;
        return { valid: true };
      }, meta(`commit-${change}`));
      expect(committed.status).toBe('committed');
      if (committed.status === 'rejected') throw new Error(committed.message);
      expect(validatedDigest).toBe(compositionRevisionDigest(changed));
      expect(committed.projection.effectiveRevision).toMatchObject({ revision: 2 });
      expect(committed.projection.candidateRevision).toBeNull();
      expect(committed.projection.revisions.map((revision) => revision.revision)).toEqual([1, 2]);
      expect(committed.projection.revisions[0].digest).toBe(baseDigest);
      expect(committed.projection.revisions[1].digest).toBe(compositionRevisionDigest(changed));

      const d2 = await api.recordDecision({ decisionId: 'd-2' }, meta(`d2-${change}`));
      expect(d2.status).toBe('recorded');
      if (d2.status === 'rejected') throw new Error(d2.message);
      expect(d2.decision.compositionRevision).toBe(2);
      expect(d2.decision.composition).toEqual(
        projectComposition(await store.readCommittedPrefix(THREAD_A)).effectiveRevision,
      );

      const decisions = await store.readDecisions(THREAD_A);
      expect(decisions.decisions.map((decision) => decision.decisionId)).toEqual(['d-1', 'd-2']);
      expect(decisions.decisions[0].compositionRevision).toBe(1);
      expect(decisions.decisions[0].composition.implementationIdentity).toBe(
        BASE_SPEC.implementationIdentity,
      );
      expect(decisions.decisions[0].composition.behaviorIdentity).toBe(
        BASE_SPEC.behaviorIdentity,
      );
      expect(decisions.decisions[1].compositionRevision).toBe(2);
      const expectedChanged = variant(change);
      expect(decisions.decisions[1].composition).toMatchObject({
        revision: 2,
        declaredVersions: expectedChanged.declaredVersions,
        implementationIdentity: expectedChanged.implementationIdentity,
        behaviorIdentity: expectedChanged.behaviorIdentity,
        axSurface: expectedChanged.axSurface,
      });
    }
  });

  it('rolls back failed hot-reload candidates without replacing the effective composition', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    await createThread(store);
    const api = controller(store);
    await api.captureFeatureState(
      { featureId: 'feature-a', scope: 'scope-1', state: { count: 1 } },
      meta('cap'),
    );
    await api.establishComposition(BASE_SPEC, meta('establish'));
    await api.recordDecision({ decisionId: 'd-1' }, meta('d1'));

    const candidateSpec = variant('behavior');
    const candidateDigest = compositionRevisionDigest(candidateSpec);
    await api.stageCompositionCandidate(candidateSpec, meta('stage-fail'));

    const failed = await api.commitCompositionCandidate(
      () => ({ valid: false, reason: 'schema check failed' }),
      meta('validate-fail'),
    );
    expect(failed.status).toBe('rolled_back');
    if (failed.status !== 'rolled_back') throw new Error(failed.status);
    expect(failed.reason).toBe('schema check failed');
    expect(failed.fact).toMatchObject({
      kind: 'composition.revision.rolled_back',
      payload: {
        revision: 2,
        digest: candidateDigest,
        reason: 'schema check failed',
      },
    });
    expect(failed.projection.effectiveRevision).toMatchObject({ revision: 1 });
    expect(failed.projection.candidateRevision).toBeNull();
    expect(failed.projection.rollbacks).toEqual([
      { revision: 2, digest: candidateDigest, reason: 'schema check failed' },
    ]);

    const stillBase = await api.recordDecision({ decisionId: 'd-2' }, meta('d2'));
    expect(stillBase.status).toBe('recorded');
    if (stillBase.status === 'rejected') throw new Error(stillBase.message);
    expect(stillBase.decision.compositionRevision).toBe(1);

    // 校验器抛错同样回退，不把候选投影为有效装配。
    const stagedAgain = await api.stageCompositionCandidate(candidateSpec, meta('stage-throw'));
    expect(stagedAgain.status).toBe('staged');
    const threw = await api.commitCompositionCandidate(() => {
      throw new Error('validator exploded');
    }, meta('validate-throw'));
    expect(threw.status).toBe('rolled_back');
    if (threw.status !== 'rolled_back') throw new Error(threw.status);
    expect(threw.reason).toBe('validator exploded');
    expect(threw.projection.effectiveRevision).toMatchObject({ revision: 1 });
    expect(threw.projection.rollbacks).toHaveLength(2);

    // 通过候选：校验器收到隔离副本，修改它不能污染候选/有效装配。
    await api.stageCompositionCandidate(candidateSpec, meta('stage-ok'));
    const committed = await api.commitCompositionCandidate((revision) => {
      const parameter = revision.axSurface[0].parameters as { properties: { text: { type: string } } };
      parameter.properties.text.type = 'corrupted';
      return { valid: true };
    }, meta('validate-ok'));
    expect(committed.status).toBe('committed');
    if (committed.status === 'rejected') throw new Error(committed.message);
    expect(committed.projection.effectiveRevision).toMatchObject({
      revision: 2,
      behaviorIdentity: 'behavior-2',
    });
    expect(
      (committed.projection.effectiveRevision?.axSurface[0].parameters as {
        properties: { text: { type: string } };
      }).properties.text.type,
    ).toBe('string');
    const d3 = await api.recordDecision({ decisionId: 'd-3' }, meta('d3'));
    expect(d3.status).toBe('recorded');
    if (d3.status === 'rejected') throw new Error(d3.message);
    expect(d3.decision.compositionRevision).toBe(2);
    const decisions = await store.readDecisions(THREAD_A);
    expect(decisions.decisions.map((decision) => decision.compositionRevision)).toEqual([1, 1, 2]);

    // 候选活动冲突 / 无候选操作拒绝。
    await api.stageCompositionCandidate(candidateSpec, meta('stage-active'));
    expect(
      await api.stageCompositionCandidate(candidateSpec, meta('stage-active-again')),
    ).toMatchObject({ status: 'rejected', reason: 'composition_candidate_active' });
    const manual = await api.rollbackCompositionCandidate('manual rollback', meta('rollback-manual'));
    expect(manual.status).toBe('rolled_back');
    if (manual.status === 'rejected') throw new Error(manual.message);
    expect(manual.projection.effectiveRevision).toMatchObject({ revision: 2 });
    expect(
      await api.rollbackCompositionCandidate('again', meta('rollback-again')),
    ).toMatchObject({ status: 'rejected', reason: 'composition_candidate_not_staged' });
    expect(
      await api.commitCompositionCandidate(() => ({ valid: true }), meta('commit-empty')),
    ).toMatchObject({ status: 'rejected', reason: 'composition_candidate_not_staged' });

    // 非法校验器返回值显式失败，不追加事实。
    await api.stageCompositionCandidate(candidateSpec, meta('stage-bad-validator'));
    const prefixBeforeBad = await store.readCommittedPrefix(THREAD_A);
    await expect(
      api.commitCompositionCandidate(
        (() => ({ valid: 'yes' })) as unknown as () => { valid: boolean },
        meta('validate-bad-shape'),
      ),
    ).rejects.toBeInstanceOf(ThreadOwnedValidationError);
    expect(await store.readCommittedPrefix(THREAD_A)).toHaveLength(prefixBeforeBad.length);
  });

  it('associates behavior-affecting hook results with decisions or tool calls and excludes pure observation', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    await createThread(store);
    const api = controller(store);

    // 未建立有效装配前，行为 Hook 与决策都不可落账。
    expect(
      await api.recordHookEffect(
        { hookName: 'guard', effect: 'allow', target: { kind: 'tool-call', id: 'call-0' } },
        meta('hook-before-composition'),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'composition_revision_not_ready' });
    expect(
      await api.recordDecision({ decisionId: 'd-before' }, meta('decision-before-composition')),
    ).toMatchObject({ status: 'rejected', reason: 'composition_revision_not_ready' });

    await api.captureFeatureState(
      { featureId: 'feature-a', scope: 'scope-1', state: { count: 1 } },
      meta('cap'),
    );
    await api.establishComposition(BASE_SPEC, meta('establish'));
    expect((await api.recordDecision({ decisionId: 'd-1' }, meta('d1'))).status).toBe('recorded');

    const runtime = new ThreadRuntime({
      store,
      threadId: THREAD_A,
      sessionId: 's0',
      generation: 1,
    });
    expect(
      (await runtime.startToolCall({ callId: 'call-1', toolName: 'echo' }, meta('start-call')))
        .status,
    ).toBe('committed');

    const detail = { nested: { reason: 'ok' } };
    const pendingAllow = api.recordHookEffect(
      {
        hookName: 'tool-guard',
        effect: 'allow',
        target: { kind: 'tool-call', id: 'call-1' },
        detail,
      },
      meta('hook-allow'),
    );
    detail.nested.reason = 'mutated';
    const allow = await pendingAllow;
    expect(allow.status).toBe('recorded');
    if (allow.status !== 'recorded') throw new Error(allow.status);
    expect(allow.effect).toMatchObject({
      hookName: 'tool-guard',
      effect: 'allow',
      target: { kind: 'tool-call', id: 'call-1' },
      compositionRevision: 1,
      detail: { nested: { reason: 'ok' } },
    });
    // 读取面 detail 是独立副本。
    (allow.effect.detail as { nested: { reason: string } }).nested.reason = 'mutated-read';
    expect(
      (await store.readHookEffects(THREAD_A)).effects[0].detail,
    ).toEqual({ nested: { reason: 'ok' } });

    for (const [tag, input] of [
      [
        'deny',
        { hookName: 'tool-guard', effect: 'deny' as const, target: { kind: 'tool-call' as const, id: 'call-never-started' }, detail: null },
      ],
      [
        'rewrite',
        { hookName: 'input-rewrite', effect: 'rewrite' as const, target: { kind: 'decision' as const, id: 'd-1' }, detail: { before: 'a', after: 'b' } },
      ],
      [
        'error',
        { hookName: 'hook-error', effect: 'error' as const, target: { kind: 'decision' as const, id: 'd-1' }, detail: { message: 'boom' } },
      ],
      [
        'retry',
        { hookName: 'tool-retry', effect: 'retry' as const, target: { kind: 'tool-call' as const, id: 'call-1' }, detail: { attempt: 2 } },
      ],
    ] as const) {
      const result = await api.recordHookEffect(input, meta(`hook-${tag}`));
      expect(result.status).toBe('recorded');
      if (result.status === 'rejected') throw new Error(result.message);
    }

    // 纯观察 Hook 不读写账本、不制造业务事实。
    const prefixBeforeObserve = await store.readCommittedPrefix(THREAD_A);
    const observe = await api.recordHookEffect(
      {
        hookName: 'observer',
        effect: 'observe',
        target: { kind: 'decision', id: 'd-1' },
        detail: { trace: 'only' },
      },
      meta('hook-observe'),
    );
    expect(observe).toEqual({ status: 'not_recorded', reason: 'observe_only' });
    expect(await store.readCommittedPrefix(THREAD_A)).toHaveLength(prefixBeforeObserve.length);

    // 纯观察即使直连纯契约也被拒绝，不会作为事件标签进入账本。
    const directObserve = commitThreadEvent(
      prefixBeforeObserve,
      hookEffectRecorded({
        expectedPosition: prefixBeforeObserve.length + 1,
        expectedGeneration: 1,
        idempotencyKey: 'k-direct-observe',
        eventId: 'e-direct-observe',
        cause: 'direct',
        effect: 'observe',
        target: { kind: 'decision', id: 'd-1' },
        compositionRevision: 1,
        detail: { trace: 'only' },
        sessionId: 's0',
        generation: 1,
      }),
    );
    expect(directObserve).toMatchObject({ status: 'rejected', reason: 'invalid_event' });

    // 目标决策不存在：拒绝关联，不追加事实。
    const prefixBeforeMissing = await store.readCommittedPrefix(THREAD_A);
    expect(
      await api.recordHookEffect(
        { hookName: 'guard', effect: 'deny', target: { kind: 'decision', id: 'missing' } },
        meta('hook-missing-target'),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'hook_target_not_found' });
    expect(await store.readCommittedPrefix(THREAD_A)).toHaveLength(prefixBeforeMissing.length);

    const projection = await store.readHookEffects(THREAD_A);
    expect(projection).toEqual(projectHookEffects(await store.readCommittedPrefix(THREAD_A)));
    expect(
      projection.effects.map((effect) => [
        effect.effect,
        effect.target.kind,
        effect.target.id,
        effect.compositionRevision,
      ]),
    ).toEqual([
      ['allow', 'tool-call', 'call-1', 1],
      ['deny', 'tool-call', 'call-never-started', 1],
      ['rewrite', 'decision', 'd-1', 1],
      ['error', 'decision', 'd-1', 1],
      ['retry', 'tool-call', 'call-1', 1],
    ]);
  });

  it('rejects malformed feature, composition, decision and hook facts at the pure contract boundary', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    await createThread(store);
    const prefix1 = await store.readCommittedPrefix(THREAD_A);

    const commit = (request: ThreadEventCommitRequest, prefix = prefix1) =>
      commitThreadEvent(prefix, request);

    // 缺来源 / 缺快照 / 非法嵌套值。
    const missingSource = featureStateCaptured({
      expectedPosition: 2,
      expectedGeneration: 1,
      idempotencyKey: 'k-missing-source',
      eventId: 'e-missing-source',
      version: 1,
      parentVersion: null,
      source: { sessionId: 's0', generation: 1 },
      snapshot: { a: 1 },
    });
    (missingSource.payload as { source?: unknown }).source = { generation: 1 };
    expect(commit(missingSource)).toMatchObject({ status: 'rejected', reason: 'invalid_event' });

    const missingSnapshot = featureStateCaptured({
      expectedPosition: 2,
      expectedGeneration: 1,
      idempotencyKey: 'k-missing-snapshot',
      eventId: 'e-missing-snapshot',
      version: 1,
      parentVersion: null,
      source: { sessionId: 's0', generation: 1 },
      snapshot: { a: 1 },
    });
    delete (missingSnapshot.payload as { snapshot?: unknown }).snapshot;
    expect(commit(missingSnapshot)).toMatchObject({ status: 'rejected', reason: 'invalid_event' });

    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;
    expect(
      commit(
        featureStateCaptured({
          expectedPosition: 2,
          expectedGeneration: 1,
          idempotencyKey: 'k-circular',
          eventId: 'e-circular',
          version: 1,
          parentVersion: null,
          source: { sessionId: 's0', generation: 1 },
          snapshot: circular,
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'invalid_event' });

    // 版本链与父版本校验。
    const captured1 = commit(
      featureStateCaptured({
        expectedPosition: 2,
        expectedGeneration: 1,
        idempotencyKey: 'k-cap-1',
        eventId: 'e-cap-1',
        version: 1,
        parentVersion: null,
        source: { sessionId: 's0', generation: 1 },
        snapshot: { a: 1 },
      }),
    );
    expect(captured1.status).toBe('committed');
    if (captured1.status !== 'committed') return;
    const prefix2 = [...prefix1, captured1.fact];
    expect(
      commit(
        featureStateCaptured({
          expectedPosition: 3,
          expectedGeneration: 1,
          idempotencyKey: 'k-cap-missing-parent',
          eventId: 'e-cap-missing-parent',
          version: 2,
          parentVersion: null,
          source: { sessionId: 's0', generation: 1 },
          snapshot: { a: 2 },
        }),
        prefix2,
      ),
    ).toMatchObject({ status: 'rejected', reason: 'feature_state_parent_missing' });
    expect(
      commit(
        featureStateCaptured({
          expectedPosition: 3,
          expectedGeneration: 1,
          idempotencyKey: 'k-cap-wrong-version',
          eventId: 'e-cap-wrong-version',
          version: 3,
          parentVersion: 1,
          source: { sessionId: 's0', generation: 1 },
          snapshot: { a: 2 },
        }),
        prefix2,
      ),
    ).toMatchObject({ status: 'rejected', reason: 'feature_state_conflict' });

    // 恢复事件的形状与来源校验。
    expect(
      commit(
        featureStateRestored({
          expectedPosition: 3,
          expectedGeneration: 1,
          idempotencyKey: 'k-restore-stateless-nonnull',
          eventId: 'e-restore-stateless-nonnull',
          version: 1,
          source: { sessionId: 's0', generation: 1 },
          status: 'stateless',
          detail: 'no state',
          sessionId: 's0',
          generation: 1,
        }),
        prefix2,
      ),
    ).toMatchObject({ status: 'rejected', reason: 'invalid_event' });
    expect(
      commit(
        featureStateRestored({
          expectedPosition: 3,
          expectedGeneration: 1,
          idempotencyKey: 'k-restore-source-missing',
          eventId: 'e-restore-source-missing',
          version: 1,
          source: null,
          status: 'restored',
          detail: null,
          sessionId: 's0',
          generation: 1,
        }),
        prefix2,
      ),
    ).toMatchObject({ status: 'rejected', reason: 'feature_state_source_missing' });
    expect(
      commit(
        featureStateRestored({
          expectedPosition: 3,
          expectedGeneration: 1,
          idempotencyKey: 'k-restore-unproven-detail',
          eventId: 'e-restore-unproven-detail',
          version: 1,
          source: { sessionId: 's0', generation: 1 },
          status: 'unproven',
          detail: null,
          sessionId: 's0',
          generation: 1,
        }),
        prefix2,
      ),
    ).toMatchObject({ status: 'rejected', reason: 'invalid_event' });

    // 装配摘要、阶段与候选约束。
    const badDigestRequest = compositionRevisionCommitted({
      expectedPosition: 2,
      expectedGeneration: 1,
      idempotencyKey: 'k-bad-digest',
      eventId: 'e-bad-digest',
      revision: 1,
      spec: BASE_SPEC,
      sessionId: 's0',
      generation: 1,
    });
    (badDigestRequest.payload as { digest: string }).digest = 'sha256:deadbeef';
    expect(commit(badDigestRequest)).toMatchObject({ status: 'rejected', reason: 'invalid_event' });

    const established = commit(
      compositionRevisionCommitted({
        expectedPosition: 2,
        expectedGeneration: 1,
        idempotencyKey: 'k-establish',
        eventId: 'e-establish',
        revision: 1,
        spec: BASE_SPEC,
        sessionId: 's0',
        generation: 1,
      }),
    );
    expect(established.status).toBe('committed');
    if (established.status !== 'committed') return;
    const prefix3 = [...prefix1, established.fact];
    expect(
      commit(
        compositionRevisionCommitted({
          expectedPosition: 3,
          expectedGeneration: 1,
          idempotencyKey: 'k-commit-without-stage',
          eventId: 'e-commit-without-stage',
          revision: 2,
          spec: variant('behavior'),
          sessionId: 's0',
          generation: 1,
        }),
        prefix3,
      ),
    ).toMatchObject({ status: 'rejected', reason: 'composition_candidate_not_staged' });
    expect(
      commit(
        compositionRevisionStaged({
          expectedPosition: 3,
          expectedGeneration: 1,
          idempotencyKey: 'k-stage-wrong-rev',
          eventId: 'e-stage-wrong-rev',
          revision: 3,
          spec: variant('behavior'),
          sessionId: 's0',
          generation: 1,
        }),
        prefix3,
      ),
    ).toMatchObject({ status: 'rejected', reason: 'composition_revision_conflict' });
    const staged = commit(
      compositionRevisionStaged({
        expectedPosition: 3,
        expectedGeneration: 1,
        idempotencyKey: 'k-stage',
        eventId: 'e-stage',
        revision: 2,
        spec: variant('behavior'),
        sessionId: 's0',
        generation: 1,
      }),
      prefix3,
    );
    expect(staged.status).toBe('committed');
    if (staged.status !== 'committed') return;
    const prefix4 = [...prefix3, staged.fact];
    expect(
      commit(
        compositionRevisionStaged({
          expectedPosition: 4,
          expectedGeneration: 1,
          idempotencyKey: 'k-stage-again',
          eventId: 'e-stage-again',
          revision: 3,
          spec: variant('ax'),
          sessionId: 's0',
          generation: 1,
        }),
        prefix4,
      ),
    ).toMatchObject({ status: 'rejected', reason: 'composition_candidate_active' });
    const stagedDigest = compositionRevisionDigest(variant('behavior'));
    expect(
      commit(
        compositionRevisionRolledBack({
          expectedPosition: 4,
          expectedGeneration: 1,
          idempotencyKey: 'k-rollback-mismatch',
          eventId: 'e-rollback-mismatch',
          revision: 2,
          digest: 'sha256:wrong',
          reason: 'bad',
          sessionId: 's0',
          generation: 1,
        }),
        prefix4,
      ),
    ).toMatchObject({ status: 'rejected', reason: 'composition_candidate_mismatch' });
    const rolledBack = commit(
      compositionRevisionRolledBack({
        expectedPosition: 4,
        expectedGeneration: 1,
        idempotencyKey: 'k-rollback',
        eventId: 'e-rollback',
        revision: 2,
        digest: stagedDigest,
        reason: 'bad',
        sessionId: 's0',
        generation: 1,
      }),
      prefix4,
    );
    expect(rolledBack.status).toBe('committed');
    if (rolledBack.status !== 'committed') return;
    const prefix5 = [...prefix4, rolledBack.fact];

    // 决策必须引用存在且连续的视图与当前有效 revision。
    const source: FeatureStateSource = { sessionId: 's0', generation: 1 };
    const prefixWithState = [...prefix5];
    const capture = commit(
      featureStateCaptured({
        expectedPosition: prefixWithState.length + 1,
        expectedGeneration: 1,
        idempotencyKey: 'k-pure-cap',
        eventId: 'e-pure-cap',
        version: 1,
        parentVersion: null,
        source,
        snapshot: { a: 1 },
      }),
      prefixWithState,
    );
    expect(capture.status).toBe('committed');
    if (capture.status !== 'committed') return;
    const statePrefix = [...prefixWithState, capture.fact];

    expect(
      commit(
        decisionRecorded({
          expectedPosition: statePrefix.length + 1,
          expectedGeneration: 1,
          idempotencyKey: 'k-dec-empty-refs',
          eventId: 'e-dec-empty-refs',
          decisionId: 'd-empty',
          sessionId: 's0',
          generation: 1,
          compositionRevision: 1,
          featureStateRefs: [],
        }),
        statePrefix,
      ),
    ).toMatchObject({ status: 'rejected', reason: 'invalid_event' });
    expect(
      commit(
        decisionRecorded({
          expectedPosition: statePrefix.length + 1,
          expectedGeneration: 1,
          idempotencyKey: 'k-dec-wrong-rev',
          eventId: 'e-dec-wrong-rev',
          decisionId: 'd-wrong-rev',
          sessionId: 's0',
          generation: 1,
          compositionRevision: 2,
          featureStateRefs: [
            { featureId: 'feature-a', scope: 'thread-scope', version: 1 },
          ],
        }),
        statePrefix,
      ),
    ).toMatchObject({ status: 'rejected', reason: 'composition_revision_mismatch' });
    const decision = commit(
      decisionRecorded({
        expectedPosition: statePrefix.length + 1,
        expectedGeneration: 1,
        idempotencyKey: 'k-dec-ok',
        eventId: 'e-dec-ok',
        decisionId: 'd-ok',
        sessionId: 's0',
        generation: 1,
        compositionRevision: 1,
        featureStateRefs: [
          { featureId: 'feature-a', scope: 'thread-scope', version: 1 },
        ],
      }),
      statePrefix,
    );
    expect(decision.status).toBe('committed');
    if (decision.status !== 'committed') return;
    const decisionPrefix = [...statePrefix, decision.fact];

    // Hook 关联：决策目标必须存在；observe 拒绝；非法嵌套 detail 拒绝。
    expect(
      commit(
        hookEffectRecorded({
          expectedPosition: decisionPrefix.length + 1,
          expectedGeneration: 1,
          idempotencyKey: 'k-hook-missing-target',
          eventId: 'e-hook-missing-target',
          effect: 'deny',
          target: { kind: 'decision', id: 'missing' },
          compositionRevision: 1,
          detail: null,
          sessionId: 's0',
          generation: 1,
        }),
        decisionPrefix,
      ),
    ).toMatchObject({ status: 'rejected', reason: 'hook_target_not_found' });
    expect(
      commit(
        hookEffectRecorded({
          expectedPosition: decisionPrefix.length + 1,
          expectedGeneration: 1,
          idempotencyKey: 'k-hook-observe',
          eventId: 'e-hook-observe',
          effect: 'observe',
          target: { kind: 'decision', id: 'd-ok' },
          compositionRevision: 1,
          detail: null,
          sessionId: 's0',
          generation: 1,
        }),
        decisionPrefix,
      ),
    ).toMatchObject({ status: 'rejected', reason: 'invalid_event' });
    expect(
      commit(
        hookEffectRecorded({
          expectedPosition: decisionPrefix.length + 1,
          expectedGeneration: 1,
          idempotencyKey: 'k-hook-circular',
          eventId: 'e-hook-circular',
          effect: 'rewrite',
          target: { kind: 'decision', id: 'd-ok' },
          compositionRevision: 1,
          detail: circular,
          sessionId: 's0',
          generation: 1,
        }),
        decisionPrefix,
      ),
    ).toMatchObject({ status: 'rejected', reason: 'invalid_event' });
    expect(
      commit(
        hookEffectRecorded({
          expectedPosition: decisionPrefix.length + 1,
          expectedGeneration: 1,
          idempotencyKey: 'k-hook-ok',
          eventId: 'e-hook-ok',
          effect: 'rewrite',
          target: { kind: 'decision', id: 'd-ok' },
          compositionRevision: 1,
          detail: { rewritten: true },
          sessionId: 's0',
          generation: 1,
        }),
        decisionPrefix,
      ),
    ).toMatchObject({ status: 'committed' });
  });
});
