/**
 * ThreadHost / ThreadFeatureComposition Feature 状态捕获写放大收敛：
 * - before-decision 同内容跨 step 不新增事实，状态变化追加版本；
 * - 显式 captureFeatureStates 仍落定新版本；
 * - 跨 Session 新来源仍捕获；
 * - 只有同时实现 captureState+restoreState 的 Feature 才是可恢复状态：
 *   capture-only 不落 feature.state.captured，空 restoreState 不伪造 restored/proven；
 * - 批量捕获复用一次已验证 prefix/state，损坏账本显式失败。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ThreadFeatureComposition,
  ThreadOwnedStoreError,
  ThreadRuntime,
  assembleThreadHost,
  openJsonlThreadStore,
  projectComposition,
  projectDecisions,
  projectFeatureStates,
  type AgentFeature,
  type HookDeclarations,
  type ThreadEventStore,
  type Tool,
} from '../../src/index.js';
import { createTool } from '../../src/core/tool.js';
import {
  RecordingLLM,
  createThread,
  finalStep,
  meta,
  toolCallStep,
} from './wo08-helpers.js';

const roots: string[] = [];

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-capture-dedupe-'));
  roots.push(root);
  return root;
}

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

class BumpFeature implements AgentFeature {
  readonly name = 'bump-feature';
  readonly description = 'feature whose state changes on bump tool';
  static hooks: HookDeclarations = {};
  count = 0;

  getTools(): Tool[] {
    return [
      createTool({
        name: 'bump',
        description: 'bump counter',
        parameters: { type: 'object', properties: {} },
        execute: async () => {
          this.count += 1;
          return { count: this.count };
        },
      }),
      createTool({
        name: 'noop',
        description: 'no state change',
        parameters: { type: 'object', properties: {} },
        execute: async () => 'noop',
      }),
    ];
  }

  captureState(): unknown {
    return { count: this.count };
  }

  restoreState(snapshot: unknown): void {
    const state = snapshot as { count?: unknown } | null;
    this.count = typeof state?.count === 'number' ? state.count : 0;
  }

  getPackageInfo(): null {
    return null;
  }
}

class CaptureOnlyFeature implements AgentFeature {
  readonly name = 'capture-only-feature';
  readonly description = 'captureState without restoreState';
  static hooks: HookDeclarations = {};
  seen = 0;

  getTools(): Tool[] {
    return [
      createTool({
        name: 'touch',
        description: 'mutate capture-only probe state',
        parameters: { type: 'object', properties: {} },
        execute: async () => {
          this.seen += 1;
          return { seen: this.seen };
        },
      }),
    ];
  }

  captureState(): unknown {
    return { seen: this.seen };
  }

  getPackageInfo(): null {
    return null;
  }
}

function batchMeta(prefix: string): () => { eventId: string; idempotencyKey: string; cause: string } {
  let counter = 0;
  return () => {
    counter += 1;
    return {
      eventId: `e-${prefix}-${counter}`,
      idempotencyKey: `k-${prefix}-${counter}`,
      cause: prefix,
    };
  };
}

function refVersion(
  decision: { readonly featureStateRefs: readonly { readonly featureId: string; readonly version: number }[] },
  featureId: string,
): number | undefined {
  return decision.featureStateRefs.find((ref) => ref.featureId === featureId)?.version;
}

describe('ThreadHost feature capture write amplification', () => {
  it('skips unchanged before-decision captures across steps and records state changes', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-capture-dedupe';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const bump = new BumpFeature();
    const captureOnly = new CaptureOnlyFeature();
    const llm = new RecordingLLM([
      toolCallStep([{ id: 'call-noop', name: 'noop', arguments: {} }]),
      toolCallStep([{ id: 'call-bump', name: 'bump', arguments: {} }]),
      finalStep('done'),
    ]);
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [bump, captureOnly],
      llm,
      config: { name: 'capture-dedupe', workspaceDir: root, projectRoot: root },
    });
    try {
      const outcome = await host.runCall('run');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.steps).toBe(3);

      const prefix = await store.readCommittedPrefix(threadId);
      const states = projectFeatureStates(prefix);
      const bumpVersions = states.versions.filter((version) => version.featureId === bump.name);
      const captureOnlyVersions = states.versions.filter(
        (version) => version.featureId === captureOnly.name,
      );
      // bump：初始 0 捕获一次，中间 noop 不变跳过，bump 后变化的 step 追加一次。
      expect(bumpVersions.map((version) => version.snapshot)).toEqual([
        { count: 0 },
        { count: 1 },
      ]);
      // capture-only 不是可恢复状态：全程不写 feature.state.captured。
      expect(captureOnlyVersions).toEqual([]);
      expect(prefix.some((fact) =>
        fact.kind === 'feature.state.captured'
        && (fact.payload as { readonly featureId?: string }).featureId === captureOnly.name,
      )).toBe(false);
      const capturedFacts = prefix.filter((fact) => fact.kind === 'feature.state.captured');
      expect(capturedFacts).toHaveLength(2);

      const decisions = projectDecisions(prefix).decisions;
      expect(decisions).toHaveLength(3);
      expect(decisions.map((decision) => refVersion(decision, bump.name))).toEqual([1, 1, 2]);
      expect(
        decisions.map((decision) => refVersion(decision, captureOnly.name)),
      ).toEqual([undefined, undefined, undefined]);

      // 显式捕获仍显式落定新版本（不受自动去重影响）；capture-only 不参与捕获。
      const manual = await host.captureFeatureStates('manual-check');
      expect(manual.map((entry) => entry.featureId)).toEqual([bump.name]);
      expect(manual.every((entry) => entry.status === 'live')).toBe(true);
      const afterManual = projectFeatureStates(await store.readCommittedPrefix(threadId));
      const bumpAfterManual = afterManual.versions.filter(
        (version) => version.featureId === bump.name,
      );
      expect(bumpAfterManual).toHaveLength(3);
      expect(bumpAfterManual.at(-1)?.restoreReason).toBe('manual-check');
    } finally {
      await host.dispose();
    }
  });

  it('allows new-source capture after session succession without fabricating capture-only state', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-capture-transition';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const bump1 = new BumpFeature();
    const captureOnly1 = new CaptureOnlyFeature();
    const host1 = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [bump1, captureOnly1],
      llm: new RecordingLLM([finalStep('s0 done')]),
      config: { name: 'capture-transition', workspaceDir: root, projectRoot: root },
    });
    try {
      const first = await host1.runCall('seed');
      expect(first.status, JSON.stringify(first.error)).toBe('completed');
    } finally {
      await host1.dispose();
    }

    const runtime = new ThreadRuntime({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
    });
    expect((await runtime.requestSuccession('s1', 'succ-1', meta('succ-request'))).status).toBe(
      'committed',
    );
    expect((await runtime.prepareSuccessor('succ-1', 's1', meta('succ-prepare'))).status).toBe(
      'committed',
    );
    expect((await runtime.markSuccessorReady('succ-1', 's1', meta('succ-ready'))).status).toBe(
      'committed',
    );
    expect(
      (await runtime.advanceHead('succ-1', 's1', meta('succ-advance'))).status,
    ).toBe('committed');

    const bump2 = new BumpFeature();
    const captureOnly2 = new CaptureOnlyFeature();
    const host2 = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's1',
      generation: 1,
      features: [bump2, captureOnly2],
      llm: new RecordingLLM([finalStep('s1 done')]),
      config: { name: 'capture-transition', workspaceDir: root, projectRoot: root },
    });
    try {
      const restored = await host2.restoreFeatureStates('session-succession');
      expect(restored.map((entry) => entry.featureId)).toEqual([bump2.name]);
      const byFeature = new Map(restored.map((entry) => [entry.featureId, entry]));
      expect(byFeature.get(bump2.name)).toMatchObject({ status: 'restored', version: 1 });

      const afterRestore = await store.readFeatureStates(threadId);
      expect(
        afterRestore.views.find((view) => view.featureId === captureOnly2.name),
      ).toBeUndefined();

      const second = await host2.runCall('continue');
      expect(second.status, JSON.stringify(second.error)).toBe('completed');

      const afterRun = await store.readFeatureStates(threadId);
      const bumpVersions = afterRun.versions.filter((version) => version.featureId === bump2.name);
      expect(bumpVersions.map((version) => version.version)).toEqual([1, 2]);
      expect(bumpVersions[1]).toMatchObject({
        source: { sessionId: 's1', generation: 1 },
        snapshot: { count: 0 },
      });
      expect(afterRun.views.find((view) => view.featureId === bump2.name)).toMatchObject({
        status: 'live',
        version: 2,
        source: { sessionId: 's1', generation: 1 },
      });
      // capture-only 未实现 restoreState：不得伪造 restored，也从不产生捕获版本/视图。
      const captureOnlyVersions = afterRun.versions.filter(
        (version) => version.featureId === captureOnly2.name,
      );
      expect(captureOnlyVersions).toEqual([]);
      expect(afterRun.views.find((view) => view.featureId === captureOnly2.name)).toBeUndefined();

      const lastDecision = projectDecisions(await store.readCommittedPrefix(threadId)).decisions.at(-1)!;
      expect(lastDecision.featureStateRefs.map((ref) => ref.featureId)).toEqual([bump2.name]);
      expect(lastDecision.featureStateRefs[0]).toMatchObject({
        featureId: bump2.name,
        version: 2,
        source: { sessionId: 's1', generation: 1 },
      });
    } finally {
      await host2.dispose();
    }
  });

  it('treats capture-only features as stateless and never fabricates restored/proven for missing restoreState', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-capture-only';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const captureOnly = new CaptureOnlyFeature();
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [captureOnly],
      llm: new RecordingLLM([
        toolCallStep([{ id: 'capture-only-touch-1', name: 'touch', arguments: {} }]),
        toolCallStep([{ id: 'capture-only-touch-2', name: 'touch', arguments: {} }]),
        finalStep('stateless done'),
      ]),
      config: { name: 'capture-only', workspaceDir: root, projectRoot: root },
    });
    try {
      const outcome = await host.runCall('hello');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      // capture-only 状态每步都在变化，但不构成可恢复状态，不得每步写 feature.state.captured。
      expect(captureOnly.seen).toBe(2);
      expect(await host.captureFeatureStates('manual')).toEqual([]);

      const prefix = await store.readCommittedPrefix(threadId);
      expect(prefix.some((fact) => fact.kind === 'feature.state.captured')).toBe(false);
      expect(prefix.some((fact) => fact.kind === 'feature.state.restored')).toBe(false);
      const decision = projectDecisions(prefix).decisions.at(-1)!;
      expect(decision.featureStateRefs).toEqual([]);
      expect(decision.featureStateEvidence).toEqual({ kind: 'stateless-assembly' });
      expect(projectComposition(prefix).effectiveRevision?.stateDeclaration).toEqual({
        kind: 'stateless',
        statefulFeatures: [],
      });
    } finally {
      await host.dispose();
    }

    // 模拟历史账本里遗留的 captured 状态：feature 缺 restoreState（空 restore）时
    // 恢复必须显式跳过，不得伪造 restored/proven。
    const scope = `thread:${threadId}`;
    const composition = new ThreadFeatureComposition({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
    });
    const legacyCaptured = await composition.captureFeatureState(
      { featureId: captureOnly.name, scope, state: { seen: 9 } },
      meta('legacy-capture'),
    );
    expect(legacyCaptured.status).toBe('captured');

    const host2 = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new CaptureOnlyFeature()],
      llm: new RecordingLLM([finalStep('never')]),
      config: { name: 'capture-only', workspaceDir: root, projectRoot: root },
    });
    try {
      const restored = await host2.restoreFeatureStates('empty-restore', {
        featureIds: [captureOnly.name],
      });
      expect(restored).toEqual([
        expect.objectContaining({
          featureId: captureOnly.name,
          status: 'skipped',
          reason: 'not_stateful',
        }),
      ]);
      const afterPrefix = await store.readCommittedPrefix(threadId);
      expect(afterPrefix.some((fact) => fact.kind === 'feature.state.restored')).toBe(false);
      const afterStates = projectFeatureStates(afterPrefix);
      expect(afterStates.views.find((view) => view.featureId === captureOnly.name)?.status)
        .not.toBe('restored');
    } finally {
      await host2.dispose();
    }
  });
});

describe('ThreadFeatureComposition batched capture', () => {
  it('reuses one validated prefix per batch, dedupes unchanged content and reports corrupt ledgers', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-batch-capture';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    let prefixReads = 0;
    const countedStore = new Proxy(store, {
      get(target, property) {
        if (property === 'readCommittedPrefix') {
          return async (...args: unknown[]) => {
            prefixReads += 1;
            return (target.readCommittedPrefix as (...values: unknown[]) => Promise<unknown[]>)(...args);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as ThreadEventStore;
    const composition = new ThreadFeatureComposition({
      store: countedStore,
      threadId,
      sessionId: 's0',
      generation: 1,
    });
    const entries = [
      { featureId: 'feature-a', scope: `thread:${threadId}`, captureState: () => ({ v: 1 }) },
      { featureId: 'feature-b', scope: `thread:${threadId}`, captureState: () => ({ v: 2 }) },
      { featureId: 'feature-c', scope: `thread:${threadId}`, captureState: () => ({ v: 3 }) },
    ];
    const options = {
      automatic: true,
      dedupeUnchanged: true,
      nextMeta: batchMeta('batch'),
    };

    const first = await composition.captureFeatureStates(entries, options);
    if (first.status !== 'completed') throw new Error(first.message);
    expect(prefixReads).toBe(1);
    expect(first.facts).toHaveLength(3);
    expect(first.entries.map((entry) => entry.status)).toEqual([
      'captured',
      'captured',
      'captured',
    ]);

    const second = await composition.captureFeatureStates(entries, options);
    if (second.status !== 'completed') throw new Error(second.message);
    expect(prefixReads).toBe(2);
    expect(second.facts).toHaveLength(0);
    expect(second.entries.map((entry) => entry.status)).toEqual([
      'unchanged',
      'unchanged',
      'unchanged',
    ]);
    expect(second.projection.views.every((view) => view.status === 'live')).toBe(true);

    const third = await composition.captureFeatureStates(
      [
        { featureId: 'feature-a', scope: `thread:${threadId}`, captureState: () => ({ v: 9 }) },
        { featureId: 'feature-b', scope: `thread:${threadId}`, captureState: () => ({ v: 2 }) },
        { featureId: 'feature-c', scope: `thread:${threadId}`, captureState: () => ({ v: 3 }) },
      ],
      options,
    );
    if (third.status !== 'completed') throw new Error(third.message);
    expect(prefixReads).toBe(3);
    expect(third.facts).toHaveLength(1);
    expect(third.entries.map((entry) => entry.status)).toEqual([
      'captured',
      'unchanged',
      'unchanged',
    ]);
    const versionsA = third.projection.versions.filter((version) => version.featureId === 'feature-a');
    expect(versionsA.map((version) => [version.version, version.parentVersion])).toEqual([
      [1, null],
      [2, 1],
    ]);

    // 损坏前缀：批量捕获显式失败，不写任何事实。
    const realPrefix = await store.readCommittedPrefix(threadId);
    const corruptStore = new Proxy(store, {
      get(target, property) {
        if (property === 'readCommittedPrefix') {
          return async () => [{ ...realPrefix[0]!, position: 999 }];
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as ThreadEventStore;
    const corruptComposition = new ThreadFeatureComposition({
      store: corruptStore,
      threadId,
      sessionId: 's0',
      generation: 1,
    });
    const corrupt = await corruptComposition.captureFeatureStates(entries, options);
    expect(corrupt.status).toBe('rejected');
    expect((await store.readCommittedPrefix(threadId)).length).toBe(realPrefix.length);

    const throwingStore = new Proxy(store, {
      get(target, property) {
        if (property === 'readCommittedPrefix') {
          return async () => {
            throw new ThreadOwnedStoreError('corrupted_ledger', 'corrupted ledger test', {
              threadId,
              reason: 'invalid_event',
            });
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as ThreadEventStore;
    const throwingComposition = new ThreadFeatureComposition({
      store: throwingStore,
      threadId,
      sessionId: 's0',
      generation: 1,
    });
    await expect(throwingComposition.captureFeatureStates(entries, options)).rejects.toMatchObject({
      code: 'corrupted_ledger',
    });
  });

  it('still captures a new source version across a session transition with identical content', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-batch-transition';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const scope = `thread:${threadId}`;
    const compositionS0 = new ThreadFeatureComposition({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
    });
    const first = await compositionS0.captureFeatureStates(
      [{ featureId: 'feature-a', scope, captureState: () => ({ v: 1 }) }],
      { automatic: true, dedupeUnchanged: true, nextMeta: batchMeta('s0') },
    );
    if (first.status !== 'completed') throw new Error(first.message);
    expect(first.facts).toHaveLength(1);

    const runtime = new ThreadRuntime({ store, threadId, sessionId: 's0', generation: 1 });
    expect((await runtime.requestSuccession('s1', 'succ-batch', meta('succ-req'))).status).toBe(
      'committed',
    );
    expect((await runtime.prepareSuccessor('succ-batch', 's1', meta('succ-prep'))).status).toBe(
      'committed',
    );
    expect((await runtime.markSuccessorReady('succ-batch', 's1', meta('succ-ready'))).status).toBe(
      'committed',
    );
    expect((await runtime.advanceHead('succ-batch', 's1', meta('succ-advance'))).status).toBe(
      'committed',
    );

    const compositionS1 = new ThreadFeatureComposition({
      store,
      threadId,
      sessionId: 's1',
      generation: 1,
    });
    const second = await compositionS1.captureFeatureStates(
      [{ featureId: 'feature-a', scope, captureState: () => ({ v: 1 }) }],
      {
        automatic: true,
        dedupeUnchanged: true,
        allowSessionTransition: true,
        nextMeta: batchMeta('s1'),
      },
    );
    if (second.status !== 'completed') throw new Error(second.message);
    expect(second.facts).toHaveLength(1);
    expect(second.entries[0]?.status).toBe('captured');
    const versions = second.projection.versions.filter((version) => version.featureId === 'feature-a');
    expect(versions.map((version) => version.version)).toEqual([1, 2]);
    expect(versions[1]).toMatchObject({
      parentVersion: 1,
      source: { sessionId: 's1', generation: 1 },
      snapshot: { v: 1 },
    });
    expect(second.projection.views.find((view) => view.featureId === 'feature-a')).toMatchObject({
      status: 'live',
      version: 2,
      source: { sessionId: 's1', generation: 1 },
    });
  });
});
