/**
 * WO-08 V6 长链路验收（进程内场景）：
 * 使用真实 `ThreadHost` / `ThreadEventStore` / `ThreadRuntime` / `ThreadBindings` /
 * `ThreadCursorReconciler` 与真实临时落盘，模型与外部平台使用确定性替身。
 *
 * 覆盖验证计划 V6 场景 1、4、5、6、7、8；场景 2、3、9 的真实子进程故障在
 * `wo08-long-chain-process.test.ts`。
 */

import { afterEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ThreadBindings,
  ThreadCursorReconciler,
  ThreadEventStore,
  openJsonlThreadStore,
  ThreadFeatureComposition,
  ThreadRuntime,
  assembleThreadHost,
  branchThread,
  buildOfficialCompositionSpec,
  createInputReceipt,
  describeOfficialFeature,
  projectBindings,
  projectDecisions,
  projectHookEffects,
  projectThreadBranch,
  projectToolOutcomes,
  threadPrefixDigest,
  type EventEnvelope,
} from '../../src/index.js';
import {
  BrokenRestoreFeature,
  CounterFeature,
  DeleteToolResultFeature,
  DenyStepFinishFeature,
  HookBehaviorFeature,
  RecordingLLM,
  StatelessProbeFeature,
  TempRoots,
  TunableFeature,
  TunableObserveBehaviorFeature,
  finalStep,
  meta,
  toolCallStep,
  toolMessagesOf,
  userContents,
  createThread,
} from './wo08-helpers.js';

const roots = new TempRoots();

afterEach(async () => {
  await roots.cleanup();
});

function counterStep(tag: string) {
  return toolCallStep([{ id: `${tag}-inc`, name: 'inc_tool', arguments: {} }]);
}

async function expectCommitted(result: { status: string; reason?: string; message?: string }): Promise<void> {
  if (result.status !== 'committed') {
    throw new Error(
      `expected committed, got ${result.status}${result.reason ? ` (${result.reason})` : ''}: ${result.message ?? ''}`,
    );
  }
  expect(result.status).toBe('committed');
}

describe('WO-08 V6 long-chain acceptance', () => {
  it('V6-1 连续接续保持同一 Runtime 与 Thread，交接输入可消费、外部结果延后交付且 Binding 不重复', async () => {
    const root = await roots.make('agentdev-wo08-v61-');
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo08-v61';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const feature0 = new CounterFeature();
    const llm0 = new RecordingLLM([counterStep('s0'), finalStep('s0 final')]);
    const host0 = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [feature0],
      llm: llm0,
      idFactory: (prefix) => `v61-h0-${prefix}`,
      config: { name: 'wo08-v61', workspaceDir: root, projectRoot: root },
    });

    const out0 = await host0.runCall('session zero request');
    expect(out0.status, JSON.stringify(out0.error)).toBe('completed');
    expect(out0.response).toBe('s0 final');
    expect(feature0.count).toBe(1);
    expect(llm0.requests).toHaveLength(2);
    expect(userContents(llm0.requests[0]!.messages)).toContain('session zero request');
    expect(toolMessagesOf(llm0.requests[1]!.messages)).toHaveLength(1);

    const bindings0 = new ThreadBindings({ store, threadId, sessionId: 's0', generation: 1 });
    const created = await bindings0.createBinding(
      {
        bindingId: 'binding-ext-1',
        capability: 'external-job',
        externalId: 'job-1',
        recipient: 'recipient-a',
      },
      meta('v61-bind-create'),
    );
    expect(created.status).toBe('created');
    if (created.status !== 'created') throw new Error('binding create failed');
    expect(created.binding).toMatchObject({
      status: 'created',
      programKnowsResult: false,
      modelKnowsResult: false,
    });

    const runtime0 = new ThreadRuntime({ store, threadId, sessionId: 's0', generation: 1 });
    await expectCommitted(await runtime0.requestSuccession('s1', 'succ-61-1', meta('v61-succ1-request')));
    await expectCommitted(
      await runtime0.prepareSuccessor('succ-61-1', 's1', meta('v61-succ1-prepare')),
    );
    await expectCommitted(await runtime0.markSuccessorReady('succ-61-1', 's1', meta('v61-succ1-ready')));

    // 交接冻结期间：旧 head 不能消费/决策，但 Thread Inbox 可继续接纳输入，外部结果可先进入程序已知。
    const handoverAccepted = await host0.acceptInput('handover input one', {
      inputId: 'in-handover-1',
    });
    expect(handoverAccepted.status).toBe('accepted');
    if (handoverAccepted.status === 'rejected') throw new Error(handoverAccepted.message);
    expect(handoverAccepted.receipt.position).toBeGreaterThanOrEqual(2);
    expect(
      (await runtime0.consumeInput('in-handover-1', meta('v61-consume-frozen'))).status,
    ).toBe('rejected');
    const frozenOutcome = await host0.runCall('frozen call');
    expect(frozenOutcome.status).toBe('rejected');
    expect(frozenOutcome.reason).toBe('succession_active');

    const received = await bindings0.receiveResult(
      {
        bindingId: 'binding-ext-1',
        recipient: 'recipient-a',
        resultDigest: 'digest-ext-1',
      },
      meta('v61-bind-receive'),
    );
    expect(received.status).toBe('received');
    if (received.status !== 'received') throw new Error('binding receive failed');
    expect(received.binding).toMatchObject({
      status: 'received',
      programKnowsResult: true,
      modelKnowsResult: false,
    });
    const oldDeliver = await bindings0.deliverResult(
      {
        bindingId: 'binding-ext-1',
        recipient: 'recipient-a',
        resultDigest: 'digest-ext-1',
      },
      meta('v61-old-deliver-frozen'),
    );
    expect(oldDeliver.status).toBe('rejected');
    if (oldDeliver.status !== 'rejected') throw new Error('expected rejection');
    expect(oldDeliver.reason).toBe('succession_active');

    await expectCommitted(await runtime0.advanceHead('succ-61-1', 's1', meta('v61-succ1-advance')));

    const firstProjection = await store.readProjection(threadId);
    expect(firstProjection).toMatchObject({
      threadId,
      headSessionId: 's1',
      runtimeGeneration: 1,
      historicalSessionIds: ['s0'],
      pendingInputIds: ['in-handover-1'],
      headFrozen: false,
    });
    expect(firstProjection.authority).toEqual({ threadId, sessionId: 's1', generation: 1 });
    expect((await store.readCommittedPrefix(threadId)).some((f) => f.kind === 'runtime.recovered')).toBe(
      false,
    );
    expect((await host0.runCall('stale session zero')).reason).toBe('session_not_authority');

    const feature1 = new CounterFeature();
    const llm1 = new RecordingLLM([counterStep('s1'), finalStep('s1 final')]);
    const host1 = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's1',
      generation: 1,
      features: [feature1],
      llm: llm1,
      idFactory: (prefix) => `v61-h1-${prefix}`,
      config: { name: 'wo08-v61', workspaceDir: root, projectRoot: root },
    });
    try {
      expect(host1.getCompositionRevision()).toBe(1);
      const restored = await host1.restoreFeatureStates('session-succession');
      expect(restored).toEqual([
        expect.objectContaining({
          featureId: 'counter',
          status: 'restored',
          version: expect.any(Number),
        }),
      ]);
      expect(feature1.count).toBe(1);

      const adopted = await host1.adoptPendingInput({
        inputId: 'in-handover-1',
        text: 'handover input one',
      });
      expect(adopted.status).toBe('adopted');
      if (adopted.status !== 'adopted') throw new Error(adopted.message);
      expect(adopted.receipt).toEqual(handoverAccepted.receipt);
      expect(adopted.projection.pendingInputIds).toEqual(['in-handover-1']);

      const out1 = await host1.runNextInput();
      expect(out1.status, JSON.stringify(out1.error)).toBe('completed');
      expect(out1.response).toBe('s1 final');
      expect(out1.inputId).toBe('in-handover-1');
      expect(llm1.requests).toHaveLength(2);
      expect(userContents(llm1.requests[0]!.messages)).toContain('handover input one');
      expect(feature1.count).toBe(2);
      expect((await store.readProjection(threadId)).pendingInputIds).toEqual([]);

      const bindings1 = new ThreadBindings({ store, threadId, sessionId: 's1', generation: 1 });
      const duplicateExternal = await bindings1.createBinding(
        {
          bindingId: 'binding-ext-2',
          capability: 'external-job',
          externalId: 'job-1',
          recipient: 'recipient-a',
        },
        meta('v61-bind-dup-external'),
      );
      expect(duplicateExternal.status).toBe('rejected');
      if (duplicateExternal.status !== 'rejected') throw new Error('expected rejection');
      expect(duplicateExternal.reason).toBe('binding_external_conflict');
      const duplicateId = await bindings1.createBinding(
        {
          bindingId: 'binding-ext-1',
          capability: 'external-job',
          externalId: 'job-2',
          recipient: 'recipient-a',
        },
        meta('v61-bind-dup-id'),
      );
      expect(duplicateId.status).toBe('rejected');
      if (duplicateId.status !== 'rejected') throw new Error('expected rejection');
      expect(duplicateId.reason).toBe('binding_conflict');

      // 外部结果仍未交付给模型：第二次接续并继续延后交付。
      const beforeSecondDelivery = await store.readBindings(threadId);
      expect(beforeSecondDelivery.bindings).toHaveLength(1);
      expect(beforeSecondDelivery.bindings[0]).toMatchObject({
        bindingId: 'binding-ext-1',
        status: 'received',
        programKnowsResult: true,
        modelKnowsResult: false,
      });

      const runtime1 = new ThreadRuntime({ store, threadId, sessionId: 's1', generation: 1 });
      await expectCommitted(await runtime1.requestSuccession('s2', 'succ-61-2', meta('v61-succ2-request')));
      await expectCommitted(
        await runtime1.prepareSuccessor('succ-61-2', 's2', meta('v61-succ2-prepare')),
      );
      await expectCommitted(await runtime1.markSuccessorReady('succ-61-2', 's2', meta('v61-succ2-ready')));
      const handoverTwo = await host1.acceptInput('handover input two', {
        inputId: 'in-handover-2',
      });
      expect(handoverTwo.status).toBe('accepted');
      if (handoverTwo.status === 'rejected') throw new Error(handoverTwo.message);
      await expectCommitted(await runtime1.advanceHead('succ-61-2', 's2', meta('v61-succ2-advance')));

      const secondProjection = await store.readProjection(threadId);
      expect(secondProjection).toMatchObject({
        headSessionId: 's2',
        runtimeGeneration: 1,
        historicalSessionIds: ['s0', 's1'],
        pendingInputIds: ['in-handover-2'],
      });
      expect(secondProjection.authority).toEqual({ threadId, sessionId: 's2', generation: 1 });
      expect((await host1.runCall('stale session one')).reason).toBe('session_not_authority');

      const feature2 = new CounterFeature();
      const llm2 = new RecordingLLM([counterStep('s2'), finalStep('s2 final')]);
      const host2 = await assembleThreadHost({
        store,
        threadId,
        sessionId: 's2',
        generation: 1,
        features: [feature2],
        llm: llm2,
        idFactory: (prefix) => `v61-h2-${prefix}`,
        config: { name: 'wo08-v61', workspaceDir: root, projectRoot: root },
      });
      try {
        const restored2 = await host2.restoreFeatureStates('session-succession');
        expect(restored2[0]).toMatchObject({ featureId: 'counter', status: 'restored' });
        expect(feature2.count).toBe(2);
        const adopted2 = await host2.adoptPendingInput({
          inputId: 'in-handover-2',
          text: 'handover input two',
        });
        expect(adopted2.status).toBe('adopted');
        if (adopted2.status !== 'adopted') throw new Error(adopted2.message);
        expect(adopted2.receipt).toEqual(handoverTwo.receipt);
        const out2 = await host2.runNextInput();
        expect(out2.status, JSON.stringify(out2.error)).toBe('completed');
        expect(out2.response).toBe('s2 final');
        expect(llm2.requests[0]!.messages.some((m) => m.content.includes('handover input two'))).toBe(
          true,
        );

        const bindings2 = new ThreadBindings({ store, threadId, sessionId: 's2', generation: 1 });
        const delivered = await bindings2.deliverResult(
          {
            bindingId: 'binding-ext-1',
            recipient: 'recipient-a',
            resultDigest: 'digest-ext-1',
          },
          meta('v61-bind-deliver-s2'),
        );
        expect(delivered.status).toBe('delivered');
        if (delivered.status !== 'delivered') throw new Error('binding delivery failed');
        expect(delivered.binding).toMatchObject({
          status: 'delivered',
          programKnowsResult: true,
          modelKnowsResult: true,
          deliveredSessionId: 's2',
          deliveredGeneration: 1,
        });
      } finally {
        await host2.dispose();
      }
    } finally {
      await host1.dispose();
      await host0.dispose();
    }

    const prefix = await store.readCommittedPrefix(threadId);
    expect(prefix.map((fact) => fact.position)).toEqual(
      Array.from({ length: prefix.length }, (_, index) => index + 1),
    );
    const kinds = prefix.map((fact) => fact.kind);
    expect(kinds.filter((kind) => kind === 'input.accepted')).toHaveLength(3);
    expect(kinds.filter((kind) => kind === 'input.consumed')).toHaveLength(3);
    expect(kinds.filter((kind) => kind === 'binding.created')).toHaveLength(1);
    expect(kinds.filter((kind) => kind === 'binding.result.received')).toHaveLength(1);
    expect(kinds.filter((kind) => kind === 'binding.result.delivered')).toHaveLength(1);
    expect(kinds.some((kind) => kind === 'runtime.recovered')).toBe(false);
    expect(kinds.some((kind) => kind === 'thread.head.advanced')).toBe(true);

    // 每个已接纳 ID 都能定位：接纳事实派生回执，消费事实指向对应 Session。
    const acceptedFacts = prefix.filter((fact) => fact.kind === 'input.accepted');
    const consumedFacts = prefix.filter((fact) => fact.kind === 'input.consumed');
    for (const acceptedFact of acceptedFacts) {
      const receipt = createInputReceipt(acceptedFact);
      expect(receipt.inputId).toBe(
        (acceptedFact.payload as { readonly inputId: string }).inputId,
      );
      expect(receipt.position).toBe(acceptedFact.position);
    }
    const consumedBySession = new Map<string, string>();
    for (const consumedFact of consumedFacts) {
      const payload = consumedFact.payload as {
        readonly inputId: string;
        readonly sessionId: string;
      };
      consumedBySession.set(payload.inputId, payload.sessionId);
    }
    expect(Array.from(consumedBySession.values())).toEqual(['s0', 's1', 's2']);

    // 旧 Session 的模型输入与来源可回查：决策、状态版本来源与旧宿主模型请求均能对应。
    const decisions = projectDecisions(prefix);
    expect(decisions.decisions.map((decision) => decision.sessionId)).toEqual([
      's0',
      's0',
      's1',
      's1',
      's2',
      's2',
    ]);
    for (const decision of decisions.decisions) {
      expect(decision.generation).toBe(1);
      expect(decision.compositionRevision).toBe(1);
      expect(decision.featureStateRefs).toHaveLength(1);
      expect(decision.featureStateRefs[0]).toMatchObject({
        featureId: 'counter',
        source: { sessionId: decision.sessionId, generation: 1 },
      });
    }
    expect(userContents(host0.getMessages())).toContain('session zero request');
    expect(userContents(host1.getMessages())).toContain('handover input one');
    expect(llm0.requests).toHaveLength(2);
    expect(llm1.requests).toHaveLength(2);
    const finalBindings = projectBindings(prefix);
    expect(finalBindings.bindings).toHaveLength(1);
    expect(finalBindings.bindings[0]).toMatchObject({
      bindingId: 'binding-ext-1',
      status: 'delivered',
      createdSessionId: 's0',
      deliveredSessionId: 's2',
    });
  }, 120_000);

  it('V6-4 状态来源回指：错误 scope/缺来源拒绝、缺父版本与迁移失败显式降级、无状态可区分', async () => {
    const root = await roots.make('agentdev-wo08-v64-');
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo08-v64';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const counter1 = new CounterFeature();
    const stateless1 = new StatelessProbeFeature();
    const broken1 = new BrokenRestoreFeature();
    const llm1 = new RecordingLLM([counterStep('v64-s0'), finalStep('s0 seed final')]);
    const host1 = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [counter1, stateless1, broken1],
      llm: llm1,
      idFactory: (prefix) => `v64-h1-${prefix}`,
      config: { name: 'wo08-v64', workspaceDir: root, projectRoot: root },
    });
    try {
      const out = await host1.runCall('seed states');
      expect(out.status, JSON.stringify(out.error)).toBe('completed');
      const manual = await host1.captureFeatureStates('manual-version');
      expect(manual.map((entry) => entry.featureId).sort()).toEqual([
        'broken-probe',
        'counter',
        'stateless-probe',
      ]);
      expect(manual.every((entry) => entry.status === 'live')).toBe(true);
    } finally {
      await host1.dispose();
    }

    const statesBefore = await store.readFeatureStates(threadId);
    const counterVersions = statesBefore.versions.filter((version) => version.featureId === 'counter');
    expect(counterVersions.length).toBeGreaterThanOrEqual(3);
    const latest = counterVersions[counterVersions.length - 1]!;
    expect(latest.source).toEqual({ sessionId: 's0', generation: 1 });
    expect(latest.parentVersion).toBe(latest.version - 1);
    expect(latest.restoreReason).toBe('manual-version');
    expect(statesBefore.views.every((view) => view.status === 'live')).toBe(true);

    const runtime = new ThreadRuntime({ store, threadId, sessionId: 's0', generation: 1 });
    await expectCommitted(await runtime.requestSuccession('s1', 'succ-64-1', meta('v64-succ-request')));
    await expectCommitted(await runtime.prepareSuccessor('succ-64-1', 's1', meta('v64-succ-prepare')));
    await expectCommitted(await runtime.markSuccessorReady('succ-64-1', 's1', meta('v64-succ-ready')));
    await expectCommitted(await runtime.advanceHead('succ-64-1', 's1', meta('v64-succ-advance')));

    const afterSuccession = await store.readFeatureStates(threadId);
    expect(afterSuccession.views).toHaveLength(3);
    for (const view of afterSuccession.views) {
      expect(view).toMatchObject({
        status: 'unproven',
        version: null,
        source: null,
        reason: 'context_changed',
      });
    }

    const scope = `thread:${threadId}`;
    const comp = new ThreadFeatureComposition({ store, threadId, sessionId: 's1', generation: 1 });
    const beforeRejects = (await store.readCommittedPrefix(threadId)).length;
    const wrongScope = await comp.restoreFeatureState(
      {
        featureId: 'counter',
        scope: 'other-scope',
        reason: 'wrong-scope',
        version: latest.version,
        source: latest.source,
      },
      meta('v64-wrong-scope'),
    );
    expect(wrongScope).toMatchObject({ status: 'rejected', reason: 'feature_state_scope_mismatch' });
    const missingSource = await comp.restoreFeatureState(
      {
        featureId: 'counter',
        scope,
        reason: 'missing-source',
        version: latest.version,
        source: null,
      },
      meta('v64-missing-source'),
    );
    expect(missingSource).toMatchObject({ status: 'rejected', reason: 'feature_state_source_missing' });
    expect((await store.readCommittedPrefix(threadId)).length).toBe(beforeRejects);

    const missingParent = await comp.restoreFeatureState(
      {
        featureId: 'counter',
        scope,
        reason: 'missing-parent',
        version: latest.version,
        parentVersion: null,
        source: latest.source,
        adapter: { restore: () => ({ status: 'proven' }) },
      },
      meta('v64-missing-parent'),
    );
    expect(missingParent.status).toBe('unproven');
    if (missingParent.status === 'rejected') throw new Error(missingParent.message);
    expect(missingParent.view).toMatchObject({
      status: 'unproven',
      version: null,
      source: null,
      detail: 'parent_missing',
    });

    const noAdapter = await comp.restoreFeatureState(
      {
        featureId: 'counter',
        scope,
        reason: 'no-adapter',
        version: latest.version,
        parentVersion: latest.parentVersion,
        source: latest.source,
      },
      meta('v64-no-adapter'),
    );
    expect(noAdapter.status).toBe('unproven');
    if (noAdapter.status === 'rejected') throw new Error(noAdapter.message);
    expect(noAdapter.view.detail).toBe('missing_migration_evidence');

    const counter2 = new CounterFeature();
    const stateless2 = new StatelessProbeFeature();
    const broken2 = new BrokenRestoreFeature();
    const llm2 = new RecordingLLM([finalStep('s1 restored final')]);
    const host2 = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's1',
      generation: 1,
      features: [counter2, stateless2, broken2],
      llm: llm2,
      idFactory: (prefix) => `v64-h2-${prefix}`,
      config: { name: 'wo08-v64', workspaceDir: root, projectRoot: root },
    });
    try {
      const restored = await host2.restoreFeatureStates('session-succession');
      const byFeature = new Map(restored.map((entry) => [entry.featureId, entry]));
      expect(byFeature.get('counter')).toMatchObject({
        status: 'restored',
        version: latest.version,
      });
      expect(counter2.count).toBe(1);
      expect(byFeature.get('stateless-probe')).toMatchObject({
        status: 'stateless',
        version: null,
        detail: 'feature declares no restoreState',
      });
      expect(byFeature.get('broken-probe')).toMatchObject({
        status: 'migration_failed',
        version: null,
        detail: 'restore boom',
      });
      const viewAfterRestore = await store.readFeatureStates(threadId);
      expect(
        viewAfterRestore.views.find((view) => view.featureId === 'counter'),
      ).toMatchObject({
        status: 'restored',
        version: latest.version,
        source: { sessionId: 's0', generation: 1 },
      });
      expect(
        viewAfterRestore.views.find((view) => view.featureId === 'stateless-probe'),
      ).toMatchObject({ status: 'stateless', version: null, source: null });
      expect(
        viewAfterRestore.views.find((view) => view.featureId === 'broken-probe'),
      ).toMatchObject({ status: 'migration_failed', version: null, source: null });

      const out = await host2.runCall('after restore');
      expect(out.status, JSON.stringify(out.error)).toBe('completed');
      const decisions = await store.readDecisions(threadId);
      const lastDecision = decisions.decisions.at(-1)!;
      expect(lastDecision.sessionId).toBe('s1');
      expect(lastDecision.generation).toBe(1);
      expect(lastDecision.featureStateRefs.map((ref) => ref.featureId)).toEqual(['counter']);
      expect(lastDecision.featureStateRefs[0]!.source).toEqual({
        sessionId: 's1',
        generation: 1,
      });

      const stopped = await host2.stopRuntime('crash');
      await expectCommitted(stopped);
      const recovered = await host2.recoverRuntime();
      expect(recovered.status).toBe('recovered');
    } finally {
      await host2.dispose();
    }

    const afterRecovery = await store.readFeatureStates(threadId);
    expect(
      afterRecovery.views.find((view) => view.featureId === 'counter'),
    ).toMatchObject({ status: 'unproven', version: null, source: null });

    const counter3 = new CounterFeature();
    const stateless3 = new StatelessProbeFeature();
    const broken3 = new BrokenRestoreFeature();
    const llm3 = new RecordingLLM([finalStep('s1 gen2 final')]);
    const host3 = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's1',
      generation: 2,
      features: [counter3, stateless3, broken3],
      llm: llm3,
      idFactory: (prefix) => `v64-h3-${prefix}`,
      config: { name: 'wo08-v64', workspaceDir: root, projectRoot: root },
    });
    try {
      const noEvidence = await host3.runCall('no state evidence');
      expect(noEvidence.status).toBe('error');
      expect(noEvidence.reason).toBe('decision_state_unavailable');
      expect(llm3.requests).toHaveLength(0);

      const restored3 = await host3.restoreFeatureStates('runtime-recovery');
      const map3 = new Map(restored3.map((entry) => [entry.featureId, entry]));
      expect(map3.get('counter')).toMatchObject({ status: 'restored' });
      expect(map3.get('stateless-probe')).toMatchObject({ status: 'stateless' });
      expect(map3.get('broken-probe')).toMatchObject({ status: 'migration_failed' });
      const views3 = await store.readFeatureStates(threadId);
      const counterView3 = views3.views.find((view) => view.featureId === 'counter')!;
      expect(counterView3.status).toBe('restored');
      expect(counterView3.source).toEqual({ sessionId: 's1', generation: 1 });
      const sourceVersion = views3.versions.find(
        (version) =>
          version.featureId === 'counter' &&
          version.version === counterView3.version,
      );
      expect(sourceVersion?.source).toEqual({ sessionId: 's1', generation: 1 });

      const recoveredOut = await host3.runCall('after recovery');
      expect(recoveredOut.status, JSON.stringify(recoveredOut.error)).toBe('completed');
      expect(recoveredOut.response).toBe('s1 gen2 final');
      const lastDecision = (await store.readDecisions(threadId)).decisions.at(-1)!;
      expect(lastDecision).toMatchObject({
        sessionId: 's1',
        generation: 2,
        compositionRevision: 1,
      });
      expect(lastDecision.featureStateRefs.map((ref) => ref.featureId)).toEqual(['counter']);
    } finally {
      await host3.dispose();
    }
  }, 120_000);

  it('V6-5 装配四维身份、热重载失败回退与 Hook 行为关联（含纯观察不落事实）', async () => {
    const root = await roots.make('agentdev-wo08-v65-');
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo08-v65';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const decideWith = async (features: unknown[], tag: string) => {
      const llm = new RecordingLLM([finalStep(`${tag} final`)]);
      const host = await assembleThreadHost({
        store,
        threadId,
        sessionId: 's0',
        generation: 1,
        features: features as never,
        llm,
        idFactory: (prefix) => `v65-${tag}-${prefix}`,
        config: { name: 'wo08-v65', workspaceDir: root, projectRoot: root },
      });
      return { host, llm };
    };

    const decisions: string[] = [];
    const base1 = await decideWith([new TunableFeature()], 'rev1');
    const out1 = await base1.host.runCall('rev1 call');
    expect(out1.status, JSON.stringify(out1.error)).toBe('completed');
    decisions.push(out1.decisionIds[0]!);
    await base1.host.dispose();

    const ax2 = await decideWith(
      [new TunableFeature({ toolDescription: 'tunable tool v2' })],
      'rev2',
    );
    expect(ax2.host.getCompositionRevision()).toBe(2);
    const out2 = await ax2.host.runCall('rev2 call');
    expect(out2.status, JSON.stringify(out2.error)).toBe('completed');
    decisions.push(out2.decisionIds[0]!);
    await ax2.host.dispose();

    const impl3 = await decideWith(
      [
        new TunableFeature({
          toolDescription: 'tunable tool v2',
          source: 'wo08://tunable-implementation-v2',
        }),
      ],
      'rev3',
    );
    expect(impl3.host.getCompositionRevision()).toBe(3);
    await impl3.host.dispose();

    const behaviorFeature4 = new TunableObserveBehaviorFeature({
      toolDescription: 'tunable tool v2',
      source: 'wo08://tunable-implementation-v2',
    });
    const behavior4 = await decideWith([behaviorFeature4], 'rev4');
    expect(behavior4.host.getCompositionRevision()).toBe(4);
    const out4 = await behavior4.host.runCall('rev4 call');
    expect(out4.status, JSON.stringify(out4.error)).toBe('completed');
    decisions.push(out4.decisionIds[0]!);
    expect(behaviorFeature4.observedStart).toBe(1);
    await behavior4.host.dispose();

    const declared5 = await decideWith(
      [
        new TunableObserveBehaviorFeature({
          toolDescription: 'tunable tool v2',
          source: 'wo08://tunable-implementation-v2',
          packageVersion: '2.0.0',
        }),
      ],
      'rev5',
    );
    expect(declared5.host.getCompositionRevision()).toBe(5);
    const compositionBeforeRollback = await store.readComposition(threadId);
    expect(compositionBeforeRollback.revisions.map((revision) => revision.revision)).toEqual([
      1, 2, 3, 4, 5,
    ]);
    const [r1, r2, r3, r4, r5] = compositionBeforeRollback.revisions;
    expect(r1!.declaredVersions).toEqual([{ name: '@agentdevjs/wo08-test', version: '1.0.0' }]);
    expect(r2!.axSurface[0]!.description).toBe('tunable tool v2');
    expect(r2!.declaredVersions).toEqual(r1!.declaredVersions);
    expect(r2!.implementationIdentity).toBe(r1!.implementationIdentity);
    expect(r2!.behaviorIdentity).toBe(r1!.behaviorIdentity);
    expect(r2!.axSurface).not.toEqual(r1!.axSurface);

    expect(r3!.implementationIdentity).not.toBe(r2!.implementationIdentity);
    expect(r3!.declaredVersions).toEqual(r2!.declaredVersions);
    expect(r3!.behaviorIdentity).toBe(r2!.behaviorIdentity);
    expect(r3!.axSurface).toEqual(r2!.axSurface);

    expect(r4!.behaviorIdentity).not.toBe(r3!.behaviorIdentity);
    expect(r4!.implementationIdentity).toBe(r3!.implementationIdentity);
    expect(r4!.declaredVersions).toEqual(r3!.declaredVersions);
    expect(r4!.axSurface).toEqual(r3!.axSurface);

    expect(r5!.declaredVersions).toEqual([{ name: '@agentdevjs/wo08-test', version: '2.0.0' }]);
    expect(r5!.implementationIdentity).not.toBe(r4!.implementationIdentity);
    expect(r5!.behaviorIdentity).toBe(r4!.behaviorIdentity);
    expect(r5!.axSurface).toEqual(r4!.axSurface);

    // 历史决策回指当时装配 revision 与 AX surface；后续重载不改变已记录关系。
    const decisionProjection = projectDecisions(await store.readCommittedPrefix(threadId));
    const byId = new Map(decisionProjection.decisions.map((decision) => [decision.decisionId, decision]));
    expect(byId.get(decisions[0]!)!.compositionRevision).toBe(1);
    expect(byId.get(decisions[0]!)!.composition.axSurface[0]!.description).toBe('tunable tool v1');
    expect(byId.get(decisions[1]!)!.compositionRevision).toBe(2);
    expect(byId.get(decisions[1]!)!.composition.axSurface[0]!.description).toBe('tunable tool v2');
    expect(byId.get(decisions[2]!)!.compositionRevision).toBe(4);
    expect(byId.get(decisions[2]!)!.composition.behaviorIdentity).toBe(r4!.behaviorIdentity);

    // 模拟热重载候选校验失败：候选绝不替换有效 revision。
    const candidateFeature = new TunableObserveBehaviorFeature({
      toolDescription: 'candidate tool v6',
      source: 'wo08://tunable-implementation-v2',
      packageVersion: '2.0.0',
    });
    const candidateTools = candidateFeature.getTools();
    const candidateDeclarations = [describeOfficialFeature(candidateFeature, candidateTools)];
    const builtCandidate = buildOfficialCompositionSpec({
      features: [candidateFeature],
      declarations: candidateDeclarations,
      tools: candidateTools,
    });
    const staged = await declared5.host.composition.stageCompositionCandidate(
      builtCandidate.spec,
      meta('v65-stage-candidate'),
    );
    expect(staged.status).toBe('staged');
    if (staged.status === 'rejected') throw new Error(staged.message);
    expect(staged.projection.effectiveRevision?.revision).toBe(5);
    expect(staged.projection.candidateRevision).toMatchObject({ revision: 6 });
    const rolledBack = await declared5.host.composition.commitCompositionCandidate(
      () => ({ valid: false, reason: 'wo08 simulated validation failure' }),
      meta('v65-commit-candidate'),
    );
    expect(rolledBack.status).toBe('rolled_back');
    if (rolledBack.status !== 'rolled_back') throw new Error('candidate rollback failed');
    expect(rolledBack.projection).toMatchObject({
      effectiveRevision: expect.objectContaining({ revision: 5 }),
      candidateRevision: null,
    });
    expect(rolledBack.projection.revisions.map((revision) => revision.revision)).toEqual([
      1, 2, 3, 4, 5,
    ]);
    expect(rolledBack.projection.rollbacks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          revision: 6,
          reason: 'wo08 simulated validation failure',
        }),
      ]),
    );
    // 同一宿主在确认有效 revision 未变后仍可记录决策并回指 revision 5。
    const decisionRecorded = await declared5.host.composition.recordDecision(
      { decisionId: 'decision-after-rollback' },
      meta('v65-decision-after-rollback'),
    );
    expect(decisionRecorded.status).toBe('recorded');
    await declared5.host.dispose();

    // Hook 行为关联：改写、拒绝、抛错、变换与纯观察。
    const hookThread = 'thread-wo08-v65-hooks';
    await createThread(store, { threadId: hookThread, sessionId: 'h0', generation: 1 });
    const hookFeature = new HookBehaviorFeature();
    const hookLlm = new RecordingLLM([
      toolCallStep([
        { id: 'call-rewrite', name: 'rewrite_tool', arguments: { value: 'original' } },
        { id: 'call-deny', name: 'deny_tool', arguments: {} },
        { id: 'call-error', name: 'error_tool', arguments: {} },
        { id: 'call-plain', name: 'plain_tool', arguments: {} },
      ]),
      finalStep('hooks done'),
    ]);
    const hookHost = await assembleThreadHost({
      store,
      threadId: hookThread,
      sessionId: 'h0',
      generation: 1,
      features: [hookFeature],
      llm: hookLlm,
      idFactory: (prefix) => `v65-hooks-${prefix}`,
      config: { name: 'wo08-v65-hooks', workspaceDir: root, projectRoot: root },
    });
    try {
      const outcome = await hookHost.runCall('exercise hooks');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.response).toBe('hooks done');
      expect(hookFeature.observed).toBe(1);
      expect(hookFeature.executedArgs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ tool: 'rewrite_tool', value: 'rewritten-by-hook' }),
          expect.objectContaining({ tool: 'error_tool' }),
          expect.objectContaining({ tool: 'plain_tool' }),
        ]),
      );
      expect(hookFeature.executedArgs.some((args) => args.tool === 'deny_tool')).toBe(false);
      expect(outcome.toolCallIds).toHaveLength(3);

      const finalRequest = hookLlm.requests[1]!;
      const toolMessages = toolMessagesOf(finalRequest.messages);
      expect(toolMessages).toHaveLength(4);
      const contents = toolMessages.map((message) => message.content).join('\n');
      expect(contents).toContain('rewritten-by-hook');
      expect(contents).toContain('denied-by-wo08');
      expect(contents).toContain('transformed');

      const prefix = await store.readCommittedPrefix(hookThread);
      const effects = projectHookEffects(prefix).effects;
      const guardEffects = effects.filter(
        (effect) => effect.hookName === 'wo08-hooks.toolUseGuard',
      );
      expect(guardEffects).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            effect: 'rewrite',
            target: expect.objectContaining({ kind: 'tool-call' }),
          }),
          expect.objectContaining({
            effect: 'deny',
            target: expect.objectContaining({ kind: 'tool-call' }),
          }),
          expect.objectContaining({
            effect: 'error',
            target: expect.objectContaining({ kind: 'tool-call' }),
          }),
        ]),
      );
      expect(guardEffects).toHaveLength(3);
      expect(guardEffects.find((effect) => effect.effect === 'rewrite')?.target.id).toMatch(
        /:call-rewrite$/,
      );
      expect(guardEffects.find((effect) => effect.effect === 'deny')?.target.id).toMatch(
        /:call-deny$/,
      );
      expect(guardEffects.find((effect) => effect.effect === 'error')?.target.id).toMatch(
        /:call-error$/,
      );
      const transformEffects = effects.filter(
        (effect) => effect.hookName === 'wo08-hooks.transformResult',
      );
      expect(transformEffects).toHaveLength(3);
      expect(transformEffects.every((effect) => effect.effect === 'rewrite')).toBe(true);
      expect(transformEffects.map((effect) => effect.target.id).sort()).toEqual(
        [...outcome.toolCallIds].sort(),
      );
      expect(effects.some((effect) => (effect.effect as string) === 'observe')).toBe(false);
      expect(effects.some((effect) => effect.hookName.includes('observeCallStart'))).toBe(false);
      expect(effects.every((effect) => effect.compositionRevision === 1)).toBe(true);
      expect(effects.every((effect) => effect.sessionId === 'h0' && effect.generation === 1)).toBe(
        true,
      );

      const tools = projectToolOutcomes(prefix);
      expect(tools.calls).toHaveLength(3);
      expect(tools.calls.every((call) => call.status === 'delivered')).toBe(true);
    } finally {
      await hookHost.dispose();
    }
  }, 120_000);

  it('V6-6 分支拥有独立身份/head/Inbox/状态/执行权，外部结果只路由到正确 Binding 接收者', async () => {
    const root = await roots.make('agentdev-wo08-v66-');
    const store = openJsonlThreadStore({ rootDir: root });
    const rootThread = 'thread-wo08-v66-root';
    const branchThreadId = 'thread-wo08-v66-branch';
    await createThread(store, { threadId: rootThread, sessionId: 's0', generation: 1 });

    const rootCounter = new CounterFeature();
    const rootLlm = new RecordingLLM([
      counterStep('shared'),
      finalStep('root one final'),
      finalStep('root recovered final'),
    ]);
    const rootHost = await assembleThreadHost({
      store,
      threadId: rootThread,
      sessionId: 's0',
      generation: 1,
      features: [rootCounter],
      featureStateScope: 'scope-shared',
      llm: rootLlm,
      idFactory: (prefix) => prefix,
      config: { name: 'wo08-v66-root', workspaceDir: root, projectRoot: root },
    });

    const rootPrefixAtBranch = await store.readCommittedPrefix(rootThread);
    const expectedDigest = threadPrefixDigest(rootPrefixAtBranch);
    const branched = await branchThread({
      store,
      sourceThreadId: rootThread,
      newThreadId: branchThreadId,
      initialSessionId: 'b0',
      generation: 1,
      createdMeta: meta('v66-branch-create'),
    });
    expect(branched.status).toBe('branched');
    if (branched.status !== 'branched') throw new Error('branch creation failed');
    expect(branched.sourceThrough).toBe(rootPrefixAtBranch.length);
    expect(branched.sourcePrefixDigest).toBe(expectedDigest);
    expect(branched.lineage).toMatchObject({
      isBranch: true,
      sourceThreadId: rootThread,
      sourceThrough: rootPrefixAtBranch.length,
      sourcePrefixDigest: expectedDigest,
    });

    const branchCounter = new CounterFeature();
    const branchLlm = new RecordingLLM([
      counterStep('shared'),
      finalStep('branch one final'),
      finalStep('branch continues final'),
    ]);
    const branchHost = await assembleThreadHost({
      store,
      threadId: branchThreadId,
      sessionId: 'b0',
      generation: 1,
      features: [branchCounter],
      featureStateScope: 'scope-shared',
      llm: branchLlm,
      idFactory: (prefix) => prefix,
      config: { name: 'wo08-v66-branch', workspaceDir: root, projectRoot: root },
    });
    try {
      const rootAccepted = await rootHost.acceptInput('root input one', {
        inputId: 'root-input-one',
      });
      const branchAccepted = await branchHost.acceptInput('branch input one', {
        inputId: 'branch-input-one',
      });
      expect(rootAccepted.status).toBe('accepted');
      expect(branchAccepted.status).toBe('accepted');

      const [rootOut, branchOut] = await Promise.all([
        rootHost.runInput('root-input-one'),
        branchHost.runInput('branch-input-one'),
      ]);
      expect(rootOut.status, JSON.stringify(rootOut.error)).toBe('completed');
      expect(branchOut.status, JSON.stringify(branchOut.error)).toBe('completed');
      expect(rootOut.response).toBe('root one final');
      expect(branchOut.response).toBe('branch one final');
      expect(rootOut.toolCallIds).toHaveLength(1);
      expect(branchOut.toolCallIds).toEqual(rootOut.toolCallIds);
      const sharedCallId = rootOut.toolCallIds[0]!;

      const rootPrefixAfterCall = await store.readCommittedPrefix(rootThread);
      const branchPrefixAfterCall = await store.readCommittedPrefix(branchThreadId);
      expect(rootPrefixAfterCall.some((fact) => fact.threadId !== rootThread)).toBe(false);
      expect(branchPrefixAfterCall.some((fact) => fact.threadId !== branchThreadId)).toBe(false);
      expect(
        rootPrefixAfterCall.some(
          (fact) =>
            fact.kind === 'tool.call.started' &&
            (fact.payload as { callId: string }).callId === sharedCallId,
        ),
      ).toBe(true);
      expect(
        branchPrefixAfterCall.some(
          (fact) =>
            fact.kind === 'tool.call.started' &&
            (fact.payload as { callId: string }).callId === sharedCallId,
        ),
      ).toBe(true);
      expect(
        rootPrefixAfterCall.some(
          (fact) =>
            fact.kind === 'input.accepted' &&
            (fact.payload as { inputId: string }).inputId === 'branch-input-one',
        ),
      ).toBe(false);
      expect(
        branchPrefixAfterCall.some(
          (fact) =>
            fact.kind === 'input.accepted' &&
            (fact.payload as { inputId: string }).inputId === 'root-input-one',
        ),
      ).toBe(false);

      // 同一 (featureId, scope) 在两条分支各自独立版本；源 Thread 继续追加不改祖先引用。
      const rootStates = await store.readFeatureStates(rootThread);
      const branchStates = await store.readFeatureStates(branchThreadId);
      const rootVersions = rootStates.versions.filter(
        (version) => version.featureId === 'counter' && version.scope === 'scope-shared',
      );
      const branchVersions = branchStates.versions.filter(
        (version) => version.featureId === 'counter' && version.scope === 'scope-shared',
      );
      expect(rootVersions).toHaveLength(2);
      expect(branchVersions).toHaveLength(2);
      expect(rootVersions[0]).toMatchObject({ version: 1, source: { sessionId: 's0', generation: 1 } });
      expect(branchVersions[0]).toMatchObject({ version: 1, source: { sessionId: 'b0', generation: 1 } });
      expect(rootVersions[1]!.snapshot).toEqual({ count: 1 });
      expect(branchVersions[1]!.snapshot).toEqual({ count: 1 });
      expect(
        projectThreadBranch(branchPrefixAfterCall),
      ).toMatchObject({
        isBranch: true,
        sourceThreadId: rootThread,
        sourceThrough: rootPrefixAtBranch.length,
        sourcePrefixDigest: expectedDigest,
      });
      expect(projectThreadBranch(rootPrefixAfterCall).isBranch).toBe(false);

      // Binding 按 Thread 归属，同一个外部身份可在两条分支独立存在，路由互不串线。
      const rootBindings = new ThreadBindings({
        store,
        threadId: rootThread,
        sessionId: 's0',
        generation: 1,
      });
      const branchBindings = new ThreadBindings({
        store,
        threadId: branchThreadId,
        sessionId: 'b0',
        generation: 1,
      });
      const rootCreate = await rootBindings.createBinding(
        {
          bindingId: 'binding-root',
          capability: 'external',
          externalId: 'job-shared',
          recipient: 'recipient-root',
        },
        meta('v66-root-bind-create'),
      );
      const branchCreate = await branchBindings.createBinding(
        {
          bindingId: 'binding-branch',
          capability: 'external',
          externalId: 'job-shared',
          recipient: 'recipient-branch',
        },
        meta('v66-branch-bind-create'),
      );
      expect(rootCreate.status).toBe('created');
      expect(branchCreate.status).toBe('created');

      const rootReceive = await rootBindings.receiveResult(
        { bindingId: 'binding-root', recipient: 'recipient-root', resultDigest: 'digest-root' },
        meta('v66-root-bind-receive'),
      );
      const branchReceive = await branchBindings.receiveResult(
        { bindingId: 'binding-branch', recipient: 'recipient-branch', resultDigest: 'digest-branch' },
        meta('v66-branch-bind-receive'),
      );
      expect(rootReceive.status).toBe('received');
      expect(branchReceive.status).toBe('received');
      if (rootReceive.status !== 'received' || branchReceive.status !== 'received') {
        throw new Error('binding receive failed');
      }
      expect(rootReceive.binding).toMatchObject({
        status: 'received',
        programKnowsResult: true,
        modelKnowsResult: false,
      });
      expect(branchReceive.binding).toMatchObject({
        status: 'received',
        programKnowsResult: true,
        modelKnowsResult: false,
      });

      const crossThreadRoot = await rootBindings.deliverResult(
        { bindingId: 'binding-branch', recipient: 'recipient-branch', resultDigest: 'digest-branch' },
        meta('v66-root-cross'),
      );
      expect(crossThreadRoot).toMatchObject({ status: 'rejected', reason: 'binding_not_found' });
      const crossThreadBranch = await branchBindings.deliverResult(
        { bindingId: 'binding-root', recipient: 'recipient-root', resultDigest: 'digest-root' },
        meta('v66-branch-cross'),
      );
      expect(crossThreadBranch).toMatchObject({ status: 'rejected', reason: 'binding_not_found' });
      const wrongRecipientRoot = await rootBindings.deliverResult(
        { bindingId: 'binding-root', recipient: 'recipient-branch', resultDigest: 'digest-root' },
        meta('v66-root-wrong-recipient'),
      );
      expect(wrongRecipientRoot).toMatchObject({
        status: 'rejected',
        reason: 'binding_recipient_mismatch',
      });
      const wrongRecipientBranch = await branchBindings.deliverResult(
        { bindingId: 'binding-branch', recipient: 'recipient-root', resultDigest: 'digest-branch' },
        meta('v66-branch-wrong-recipient'),
      );
      expect(wrongRecipientBranch).toMatchObject({
        status: 'rejected',
        reason: 'binding_recipient_mismatch',
      });

      // 交付前模型请求不得出现程序已知结果。
      const rootRequestsBeforeDeliver = JSON.stringify(rootLlm.requests);
      const branchRequestsBeforeDeliver = JSON.stringify(branchLlm.requests);
      expect(rootRequestsBeforeDeliver).not.toContain('digest-root');
      expect(branchRequestsBeforeDeliver).not.toContain('digest-branch');

      const rootDeliver = await rootBindings.deliverResult(
        { bindingId: 'binding-root', recipient: 'recipient-root', resultDigest: 'digest-root' },
        meta('v66-root-bind-deliver'),
      );
      const branchDeliver = await branchBindings.deliverResult(
        { bindingId: 'binding-branch', recipient: 'recipient-branch', resultDigest: 'digest-branch' },
        meta('v66-branch-bind-deliver'),
      );
      expect(rootDeliver.status).toBe('delivered');
      expect(branchDeliver.status).toBe('delivered');
      if (rootDeliver.status !== 'delivered' || branchDeliver.status !== 'delivered') {
        throw new Error('binding deliver failed');
      }
      expect(rootDeliver.binding).toMatchObject({
        status: 'delivered',
        programKnowsResult: true,
        modelKnowsResult: true,
        deliveredSessionId: 's0',
      });
      expect(branchDeliver.binding).toMatchObject({
        status: 'delivered',
        programKnowsResult: true,
        modelKnowsResult: true,
        deliveredSessionId: 'b0',
      });

      const pendingRootBinding = await rootBindings.createBinding(
        {
          bindingId: 'binding-root-pending',
          capability: 'external',
          externalId: 'job-pending',
          recipient: 'recipient-root',
        },
        meta('v66-root-pending-create'),
      );
      expect(pendingRootBinding.status).toBe('created');

      const rootPrefixBeforeRecovery = await store.readCommittedPrefix(rootThread);
      const branchPrefixBeforeRecovery = await store.readCommittedPrefix(branchThreadId);

      const stopped = await rootHost.stopRuntime('crash');
      expect(stopped.status).toBe('committed');
      const recovered = await rootHost.recoverRuntime();
      expect(recovered.status).toBe('recovered');
      const staleRoot = await rootHost.runCall('stale root');
      expect(staleRoot.status).toBe('rejected');
      expect(staleRoot.reason).toBe('stale_generation');

      // 根恢复换代：未收到结果的 Binding 进入 unknown，分支完全不受影响。
      const rootBindingsAfterRecovery = (await store.readBindings(rootThread)).bindings;
      expect(
        rootBindingsAfterRecovery.find((binding) => binding.bindingId === 'binding-root-pending'),
      ).toMatchObject({ status: 'unknown', programKnowsResult: false });
      expect(
        (await store.readBindings(rootThread)).pendingReconciliationIds,
      ).toEqual(['binding-root-pending']);
      const branchBindingsAfterRecovery = await store.readBindings(branchThreadId);
      expect(branchBindingsAfterRecovery.pendingReconciliationIds).toEqual([]);
      expect(
        branchBindingsAfterRecovery.bindings.find((binding) => binding.bindingId === 'binding-branch'),
      ).toMatchObject({ status: 'delivered', modelKnowsResult: true });
      expect(await store.readCommittedPrefix(branchThreadId)).toEqual(branchPrefixBeforeRecovery);
      expect((await store.readProjection(branchThreadId)).runtimeGeneration).toBe(1);
      const rootAfterRecoveryPrefix = await store.readCommittedPrefix(rootThread);
      expect(rootAfterRecoveryPrefix.length).toBeGreaterThan(rootPrefixBeforeRecovery.length);
      expect(
        projectThreadBranch(branchPrefixAfterCall).sourcePrefixDigest,
      ).toBe(expectedDigest);

      // 分支在根恢复后继续追加事实、推进状态版本，根前缀不因分支操作改变。
      const rootPrefixLenNow = (await store.readCommittedPrefix(rootThread)).length;
      const branchContinue = await branchHost.runCall('branch continues');
      expect(branchContinue.status, JSON.stringify(branchContinue.error)).toBe('completed');
      expect(branchContinue.response).toBe('branch continues final');
      expect((await store.readCommittedPrefix(rootThread)).length).toBe(rootPrefixLenNow);
      const branchStatesAfter = await store.readFeatureStates(branchThreadId);
      const branchVersionsAfter = branchStatesAfter.versions.filter(
        (version) => version.featureId === 'counter' && version.scope === 'scope-shared',
      );
      expect(branchVersionsAfter).toHaveLength(3);
      expect(branchVersionsAfter.every((version) => version.source.sessionId === 'b0')).toBe(true);
      expect(
        branchStatesAfter.views.find(
          (view) => view.featureId === 'counter' && view.scope === 'scope-shared',
        ),
      ).toMatchObject({ status: 'live' });
    } finally {
      await branchHost.dispose();
      await rootHost.dispose();
    }

    const rootCounter2 = new CounterFeature();
    const rootLlm2 = new RecordingLLM([finalStep('root recovered final')]);
    const rootHost2 = await assembleThreadHost({
      store,
      threadId: rootThread,
      sessionId: 's0',
      generation: 2,
      features: [rootCounter2],
      featureStateScope: 'scope-shared',
      llm: rootLlm2,
      idFactory: (prefix) => `root2-${prefix}`,
      config: { name: 'wo08-v66-root', workspaceDir: root, projectRoot: root },
    });
    try {
      const restored = await rootHost2.restoreFeatureStates('runtime-recovery');
      expect(restored[0]).toMatchObject({ featureId: 'counter', status: 'restored' });
      const rootOut2 = await rootHost2.runCall('root recovered');
      expect(rootOut2.status, JSON.stringify(rootOut2.error)).toBe('completed');
      expect(rootOut2.response).toBe('root recovered final');
      const rootDecisions = projectDecisions(await store.readCommittedPrefix(rootThread));
      expect(rootDecisions.decisions.at(-1)).toMatchObject({
        sessionId: 's0',
        generation: 2,
        compositionRevision: 1,
      });
      const rootBindings2 = new ThreadBindings({
        store,
        threadId: rootThread,
        sessionId: 's0',
        generation: 2,
      });
      const reconciled = await rootBindings2.reconcileBinding(
        {
          bindingId: 'binding-root-pending',
          reconcileRef: 'v66-reconcile-root',
          outcome: 'received',
          resultDigest: 'digest-pending',
        },
        meta('v66-root-reconcile'),
      );
      expect(reconciled.status).toBe('reconciled');
      if (reconciled.status === 'rejected') throw new Error(reconciled.message);
      expect(reconciled.binding).toMatchObject({
        status: 'received',
        programKnowsResult: true,
        modelKnowsResult: false,
        reconcileRef: 'v66-reconcile-root',
      });
    } finally {
      await rootHost2.dispose();
    }

    const branchFinalStates = await store.readFeatureStates(branchThreadId);
    expect(
      branchFinalStates.views.find(
        (view) => view.featureId === 'counter' && view.scope === 'scope-shared',
      ),
    ).toMatchObject({ status: 'live' });
    const branchFinalPrefix = await store.readCommittedPrefix(branchThreadId);
    expect(projectThreadBranch(branchFinalPrefix).sourcePrefixDigest).toBe(expectedDigest);
  }, 180_000);

  it('V6-7 断线、重复、乱序与丢弃通知按游标对账，重连不重复执行业务', async () => {
    const root = await roots.make('agentdev-wo08-v67-');
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo08-v67';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const feature = new CounterFeature();
    const llm = new RecordingLLM([
      counterStep('v67-first'),
      finalStep('first final'),
      finalStep('second final'),
      finalStep('third final'),
    ]);
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [feature],
      llm,
      idFactory: (prefix) => `v67-${prefix}`,
      // 本条验证离线期间排队输入保持 pending 的游标对账：显式关闭步边界注入。
      injectPendingInputs: false,
      config: { name: 'wo08-v67', workspaceDir: root, projectRoot: root },
    });
    try {
      const firstOutcome = await host.runCall('first input');
      expect(firstOutcome.status, JSON.stringify(firstOutcome.error)).toBe('completed');
      const prefix1 = await store.readCommittedPrefix(threadId);
      expect(prefix1.length).toBeGreaterThanOrEqual(6);

      const processedFacts = new Map<number, EventEnvelope>();
      const businessCounts = new Map<number, number>();
      const businessOrder: number[] = [];
      const handler = (context: {
        readonly position: number;
        readonly fact: EventEnvelope;
      }): void => {
        processedFacts.set(context.position, context.fact);
        businessCounts.set(context.position, (businessCounts.get(context.position) ?? 0) + 1);
        businessOrder.push(context.position);
      };
      const reconciler = new ThreadCursorReconciler({
        store,
        threadId,
        cursor: 0,
        onNotification: handler,
      });

      const applied1 = await reconciler.applyNotification({
        threadId,
        position: 1,
        eventId: prefix1[0]!.eventId,
      });
      const applied2 = await reconciler.applyNotification({
        threadId,
        position: 2,
        eventId: prefix1[1]!.eventId,
      });
      expect(applied1).toMatchObject({ status: 'applied', position: 1, cursor: 1 });
      expect(applied2).toMatchObject({ status: 'applied', position: 2, cursor: 2 });
      expect(reconciler.cursor).toBe(2);

      // 断线期间继续通过真实宿主追加事实，不投递中间通知。
      const secondOutcome = await host.runCall('second input while offline');
      expect(secondOutcome.status, JSON.stringify(secondOutcome.error)).toBe('completed');
      const offlineAccepted = await host.acceptInput('queued while offline', {
        inputId: 'offline-input',
      });
      expect(offlineAccepted.status).toBe('accepted');
      const prefix2 = await store.readCommittedPrefix(threadId);
      const through2 = prefix2.length;
      expect(through2).toBeGreaterThan(prefix1.length + 2);

      const duplicate = await reconciler.applyNotification({
        threadId,
        position: 2,
        eventId: prefix2[1]!.eventId,
      });
      expect(duplicate).toMatchObject({ status: 'duplicate', position: 2, cursor: 2 });
      const outOfOrder = await reconciler.applyNotification({
        threadId,
        position: through2,
        eventId: prefix2[through2 - 1]!.eventId,
      });
      expect(outOfOrder).toMatchObject({
        status: 'out_of_order',
        position: through2,
        cursor: 2,
        expectedPosition: 3,
      });
      const wrongEventId = await reconciler.applyNotification({
        threadId,
        position: 3,
        eventId: 'wrong-event-id',
      });
      expect(wrongEventId).toMatchObject({
        status: 'rejected',
        reason: 'invalid_event',
        cursor: 2,
      });
      const wrongThread = await reconciler.applyNotification({
        threadId: 'another-thread',
        position: 3,
      });
      expect(wrongThread).toMatchObject({
        status: 'rejected',
        reason: 'thread_mismatch',
        cursor: 2,
      });
      expect(reconciler.cursor).toBe(2);
      expect(businessCounts.get(2)).toBe(1);
      expect(businessOrder).toEqual([1, 2]);

      const reconciled = await reconciler.reconcile();
      expect(reconciled).toMatchObject({
        status: 'reconciled',
        fromCursor: 2,
        cursor: through2,
        through: through2,
      });
      expect(reconciled.appliedPositions).toEqual(
        Array.from({ length: through2 - 2 }, (_, index) => index + 3),
      );
      expect(businessOrder).toEqual(
        Array.from({ length: through2 }, (_, index) => index + 1),
      );
      for (let index = 0; index < through2; index += 1) {
        const position = index + 1;
        expect(processedFacts.get(position)?.eventId).toBe(prefix2[index]!.eventId);
        expect(businessCounts.get(position)).toBe(1);
      }

      // 重复通知与再次 reconcile 不触发第二次业务执行。
      for (let position = 2; position <= through2; position += 1) {
        const again = await reconciler.applyNotification({
          threadId,
          position,
          eventId: prefix2[position - 1]!.eventId,
        });
        expect(again).toMatchObject({ status: 'duplicate', position, cursor: through2 });
      }
      const noopReconcile = await reconciler.reconcile();
      expect(noopReconcile).toMatchObject({
        status: 'reconciled',
        fromCursor: through2,
        cursor: through2,
        through: through2,
        appliedPositions: [],
      });
      expect(businessOrder).toHaveLength(through2);

      // 重连前继续追加事实；新进程实例以持久化的最后确认位置恢复对账。
      const savedCursor = reconciler.cursor;
      const thirdOutcome = await host.runCall('third input while offline');
      expect(thirdOutcome.status, JSON.stringify(thirdOutcome.error)).toBe('completed');
      const prefix3 = await store.readCommittedPrefix(threadId);
      const through3 = prefix3.length;
      expect(through3).toBeGreaterThan(through2);

      const reopenedStore = openJsonlThreadStore({ rootDir: root });
      const reconciler2 = new ThreadCursorReconciler({
        store: reopenedStore,
        threadId,
        cursor: savedCursor,
        onNotification: handler,
      });
      const staleNotification = await reconciler2.applyNotification({
        threadId,
        position: savedCursor,
        eventId: prefix3[savedCursor - 1]!.eventId,
      });
      expect(staleNotification).toMatchObject({
        status: 'duplicate',
        position: savedCursor,
        cursor: savedCursor,
      });
      const futureNotification = await reconciler2.applyNotification({
        threadId,
        position: through3 + 1,
      });
      expect(futureNotification).toMatchObject({
        status: 'out_of_order',
        position: through3 + 1,
        cursor: savedCursor,
      });
      const reconciled2 = await reconciler2.reconcile();
      expect(reconciled2).toMatchObject({
        status: 'reconciled',
        fromCursor: savedCursor,
        cursor: through3,
        through: through3,
      });
      expect(businessOrder).toEqual(
        Array.from({ length: through3 }, (_, index) => index + 1),
      );
      for (let index = 0; index < through3; index += 1) {
        const position = index + 1;
        expect(processedFacts.get(position)?.eventId).toBe(prefix3[index]!.eventId);
        expect(businessCounts.get(position)).toBe(1);
      }
      const duplicateAfterReconnect = await reconciler2.applyNotification({
        threadId,
        position: 2,
        eventId: prefix3[1]!.eventId,
      });
      expect(duplicateAfterReconnect).toMatchObject({ status: 'duplicate', cursor: through3 });
      expect(businessOrder).toHaveLength(through3);
    } finally {
      await host.dispose();
    }
  }, 120_000);

  it('V6-8 官方运行包清单与验证入口逐包覆盖，宿主装配不依赖旧 Session/WorkThread', async () => {
    const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
    const packageDirs = (await readdir(join(repoRoot, 'packages'), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(packageDirs).toHaveLength(19);

    const scriptSource = await readFile(
      join(repoRoot, 'scripts', 'verify-official-packages.mjs'),
      'utf8',
    );
    const orderMatch = scriptSource.match(/const PACKAGE_ORDER = \[([\s\S]*?)\];/);
    expect(orderMatch).not.toBeNull();
    const declaredDirs = Array.from(orderMatch![1]!.matchAll(/'([^']+)'/g)).map(
      (match) => match[1]!,
    );
    expect([...declaredDirs].sort()).toEqual(packageDirs);

    for (const dir of packageDirs) {
      const packageJson = JSON.parse(
        await readFile(join(repoRoot, 'packages', dir, 'package.json'), 'utf8'),
      ) as { name: string; version: string; main?: string };
      expect(packageJson.name).toMatch(/^@agentdevjs\//);
      expect(packageJson.version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(packageJson.main).toBe('dist/index.js');
      const contractTest =
        dir === 'create-feature'
          ? join(repoRoot, 'packages', dir, 'test', 'create-feature-scaffold.test.ts')
          : join(repoRoot, 'packages', dir, 'test', 'official-host.test.ts');
      expect(existsSync(contractTest), `${dir} contract test missing`).toBe(true);
      expect(scriptSource).toContain(`'${dir}'`);
    }

    const hostSource = await readFile(
      join(repoRoot, 'packages', 'core', 'src', 'core', 'thread-owned', 'host.ts'),
      'utf8',
    );
    const officialSource = await readFile(
      join(repoRoot, 'packages', 'core', 'src', 'core', 'thread-owned', 'official.ts'),
      'utf8',
    );
    for (const [name, source] of [
      ['host.ts', hostSource],
      ['official.ts', officialSource],
    ] as const) {
      const importLines = source
        .split(/\r?\n/)
        .filter((line) => line.trimStart().startsWith('import'))
        .join('\n');
      expect(importLines, `${name} imports legacy storage`).not.toMatch(
        /AgentSession|FileSessionStore|WorkThread|session-store|workthread/,
      );
    }
    expect(hostSource).toContain('assembleThreadHost');
    expect(officialSource).toContain('validateOfficialFeatureAssembly');
  });

  it('WO-08 交付确认正反回归：仅下一次含目标工具结果的模型请求成功后才提交 delivered', async () => {
    const root = await roots.make('agentdev-wo08-delivery-timing-');
    const store = openJsonlThreadStore({ rootDir: root });

    const makeHost = async (
      threadId: string,
      features: unknown[],
      llm: RecordingLLM,
      extra: { readonly maxSteps?: number } = {},
    ) =>
      assembleThreadHost({
        store,
        threadId,
        sessionId: 's0',
        generation: 1,
        features: features as never,
        llm,
        ...(extra.maxSteps !== undefined ? { maxSteps: extra.maxSteps } : {}),
        idFactory: (prefix) => `${threadId}-${prefix}`,
        config: { name: 'wo08-delivery-timing', workspaceDir: root, projectRoot: root },
      });

    // 正向：下一次模型请求包含目标工具结果且取得响应后才提交 delivered。
    const positiveThread = 'thread-wo08-delivery-positive';
    await createThread(store, { threadId: positiveThread, sessionId: 's0', generation: 1 });
    let deliveredBeforeSecondResponse: number | null = null;
    let secondRequestHadToolResult = false;
    const positiveLlm = new RecordingLLM([
      toolCallStep([{ id: 'positive-inc', name: 'inc_tool', arguments: {} }]),
      async (messages) => {
        secondRequestHadToolResult = toolMessagesOf(messages).some(
          (message) => message.toolCallId === 'positive-inc',
        );
        const beforeResponse = await store.readCommittedPrefix(positiveThread);
        deliveredBeforeSecondResponse = beforeResponse.filter(
          (fact) => fact.kind === 'tool.result.delivered',
        ).length;
        return { content: 'positive final', stopReason: 'stop' };
      },
    ]);
    const positiveHost = await makeHost(positiveThread, [new CounterFeature()], positiveLlm);
    try {
      const outcome = await positiveHost.runCall('positive timing');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.response).toBe('positive final');
      expect(secondRequestHadToolResult).toBe(true);
      expect(deliveredBeforeSecondResponse).toBe(0);
      const prefix = await store.readCommittedPrefix(positiveThread);
      expect(prefix.filter((fact) => fact.kind === 'tool.result.delivered')).toHaveLength(1);
      expect(projectToolOutcomes(prefix).calls[0]?.status).toBe('delivered');
    } finally {
      await positiveHost.dispose();
    }

    // 负向：下一次模型请求失败（未取得响应）不得提交 delivered。
    const failedThread = 'thread-wo08-delivery-failed-request';
    await createThread(store, { threadId: failedThread, sessionId: 's0', generation: 1 });
    const failedLlm = new RecordingLLM([
      toolCallStep([{ id: 'failed-inc', name: 'inc_tool', arguments: {} }]),
      () => {
        throw new Error('second model request failed');
      },
    ]);
    const failedHost = await makeHost(failedThread, [new CounterFeature()], failedLlm);
    try {
      const outcome = await failedHost.runCall('failed next request');
      expect(outcome.status).toBe('error');
      expect(outcome.reason).toBe('model_request_failed');
      expect(failedLlm.requests).toHaveLength(2);
      const prefix = await store.readCommittedPrefix(failedThread);
      expect(prefix.some((fact) => fact.kind === 'tool.result.stored')).toBe(true);
      expect(prefix.some((fact) => fact.kind === 'tool.result.delivered')).toBe(false);
      expect(projectToolOutcomes(prefix).calls[0]?.status).toBe('stored');
    } finally {
      await failedHost.dispose();
    }

    // Hook 尝试删除已提交工具结果：已提交前缀不可被改写，请求仍按账本包含结果，
    // 下一次请求成功取得响应后才确认 delivered。
    const deleteThread = 'thread-wo08-delivery-hook-delete';
    await createThread(store, { threadId: deleteThread, sessionId: 's0', generation: 1 });
    const deleteLlm = new RecordingLLM([
      toolCallStep([{ id: 'delete-inc', name: 'inc_tool', arguments: {} }]),
      finalStep('hook deletion ignored'),
    ]);
    const deleteHost = await makeHost(
      deleteThread,
      [new CounterFeature(), new DeleteToolResultFeature()],
      deleteLlm,
    );
    try {
      const outcome = await deleteHost.runCall('hook deletes result');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(deleteLlm.requests).toHaveLength(2);
      expect(toolMessagesOf(deleteLlm.requests[1]!.messages)).toHaveLength(1);
      expect(toolMessagesOf(deleteLlm.requests[1]!.messages)[0]?.toolCallId).toBe('delete-inc');
      const prefix = await store.readCommittedPrefix(deleteThread);
      expect(prefix.some((fact) => fact.kind === 'tool.result.stored')).toBe(true);
      expect(prefix.some((fact) => fact.kind === 'tool.result.delivered')).toBe(true);
      expect(projectToolOutcomes(prefix).calls[0]?.status).toBe('delivered');
    } finally {
      await deleteHost.dispose();
    }

    // 负向：Hook 跳过下一次模型请求（StepFinish guard 拒绝）不得提交 delivered。
    const skipThread = 'thread-wo08-delivery-hook-skip';
    await createThread(store, { threadId: skipThread, sessionId: 's0', generation: 1 });
    const skipLlm = new RecordingLLM([
      toolCallStep([{ id: 'skip-inc', name: 'inc_tool', arguments: {} }]),
      finalStep('should never be requested'),
    ]);
    const skipHost = await makeHost(
      skipThread,
      [new CounterFeature(), new DenyStepFinishFeature()],
      skipLlm,
    );
    try {
      const outcome = await skipHost.runCall('hook skips next request');
      expect(outcome.status).toBe('completed');
      expect(outcome.reason).toBe('hook_denied');
      expect(skipLlm.requests).toHaveLength(1);
      const prefix = await store.readCommittedPrefix(skipThread);
      expect(prefix.some((fact) => fact.kind === 'tool.result.stored')).toBe(true);
      expect(prefix.some((fact) => fact.kind === 'tool.result.delivered')).toBe(false);
      expect(projectToolOutcomes(prefix).calls[0]?.status).toBe('stored');
    } finally {
      await skipHost.dispose();
    }

    // 负向：达到最大步数而没有下一次模型请求不得提交 delivered。
    const noNextThread = 'thread-wo08-delivery-no-next-request';
    await createThread(store, { threadId: noNextThread, sessionId: 's0', generation: 1 });
    const noNextLlm = new RecordingLLM([
      toolCallStep([{ id: 'no-next-inc', name: 'inc_tool', arguments: {} }]),
      finalStep('should never be requested'),
    ]);
    const noNextHost = await makeHost(noNextThread, [new CounterFeature()], noNextLlm, {
      maxSteps: 1,
    });
    try {
      const outcome = await noNextHost.runCall('no next request');
      expect(outcome.status).toBe('limit_reached');
      expect(noNextLlm.requests).toHaveLength(1);
      const prefix = await store.readCommittedPrefix(noNextThread);
      expect(prefix.some((fact) => fact.kind === 'tool.result.stored')).toBe(true);
      expect(prefix.some((fact) => fact.kind === 'tool.result.delivered')).toBe(false);
      expect(projectToolOutcomes(prefix).calls[0]?.status).toBe('stored');
    } finally {
      await noNextHost.dispose();
    }
  }, 120_000);
});
