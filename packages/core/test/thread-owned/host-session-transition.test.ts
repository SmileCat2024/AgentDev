/**
 * ThreadHost 常驻 Session 过渡、只读基座收集、并发拒绝与失败关闭（真实账本）。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CoreLifecycle,
  assembleThreadHost,
  openJsonlThreadStore,
  projectContextBlocks,
  projectDecisions,
  projectSessionSurface,
  type AgentFeature,
  type ContextConstructContext,
  type HookDeclarations,
  type LLMClient,
  type LLMResponse,
  type Message,
  type SuccessionArrangementPlan,
  type ThreadEventStore,
  type ThreadHost,
  type ThreadHostCallOutcome,
  type ThreadHostSessionBinding,
  type Tool,
} from '../../src/index.js';
import { createTool } from '../../src/core/tool.js';
import {
  headAdvanced,
  runtimeRecovered,
  runtimeStopped,
  successionRequested,
  successorReady,
} from './helpers.js';
import { RecordingLLM, createThread, finalStep, meta, toolCallStep } from './wo08-helpers.js';

const roots: string[] = [];

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-host-transition-'));
  roots.push(root);
  return root;
}

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

class ResidentProbeFeature implements AgentFeature {
  readonly name: string = 'resident-probe';
  readonly description = 'resident transition probe';
  static hooks: HookDeclarations = {
    contributeBase: { lifecycle: CoreLifecycle.ContextConstruct, kind: 'observe' },
  };
  initCalls = 0;
  destroyCalls = 0;
  restoreCalls = 0;
  baseCalls = 0;
  captureCalls = 0;
  counter = 0;
  readonly connections = new Map<string, number>([['conn', 1]]);

  async onInitiate(): Promise<void> {
    this.initCalls += 1;
  }

  async onDestroy(): Promise<void> {
    this.destroyCalls += 1;
  }

  getTools(): Tool[] {
    return [
      createTool({
        name: 'resident_inc',
        description: 'increment resident memory counter',
        execute: async () => {
          this.counter += 1;
          this.connections.set('conn', (this.connections.get('conn') ?? 0) + 1);
          return { counter: this.counter };
        },
      }),
    ];
  }

  contributeBase(ctx: ContextConstructContext): void {
    this.baseCalls += 1;
    ctx.context.add({ role: 'system', content: 'resident base document' });
  }

  captureState(): unknown {
    this.captureCalls += 1;
    return { counter: this.counter };
  }

  restoreState(snapshot: unknown): void {
    this.restoreCalls += 1;
    const record = snapshot as { counter?: unknown } | null;
    if (typeof record?.counter === 'number') this.counter = record.counter;
  }

  getPackageInfo(): null {
    return null;
  }
}

async function advanceHead(
  store: ThreadEventStore,
  threadId: string,
  input: {
    readonly fromSessionId: string;
    readonly toSessionId: string;
    readonly successionId: string;
    readonly plan: SuccessionArrangementPlan;
    readonly generation?: number;
  },
): Promise<void> {
  const generation = input.generation ?? 1;
  let prefix = await store.readCommittedPrefix(threadId);
  let result = await store.commit(
    successionRequested({
      threadId,
      expectedPosition: prefix.length + 1,
      expectedGeneration: generation,
      ...meta(`req-${input.successionId}`),
      successionId: input.successionId,
      candidateSessionId: input.toSessionId,
    }),
  );
  if (result.status !== 'committed') throw new Error(`succession requested failed: ${JSON.stringify(result)}`);
  prefix = await store.readCommittedPrefix(threadId);
  result = await store.commit(
    successorReady({
      threadId,
      expectedPosition: prefix.length + 1,
      expectedGeneration: generation,
      ...meta(`ready-${input.successionId}`),
      successionId: input.successionId,
      candidateSessionId: input.toSessionId,
      plan: input.plan,
    }),
  );
  if (result.status !== 'committed') throw new Error(`successor ready failed: ${JSON.stringify(result)}`);
  prefix = await store.readCommittedPrefix(threadId);
  result = await store.commit(
    headAdvanced({
      threadId,
      expectedPosition: prefix.length + 1,
      expectedGeneration: generation,
      ...meta(`advance-${input.successionId}`),
      successionId: input.successionId,
      fromSessionId: input.fromSessionId,
      toSessionId: input.toSessionId,
    }),
  );
  if (result.status !== 'committed') throw new Error(`head advance failed: ${JSON.stringify(result)}`);
}

function createResidentHost(
  store: ThreadEventStore,
  options: {
    readonly threadId: string;
    readonly sessionId?: string;
    readonly feature: ResidentProbeFeature;
    readonly llm: LLMClient;
    readonly onSessionBound?: (binding: ThreadHostSessionBinding) => void | Promise<void>;
    readonly observer?: Parameters<typeof assembleThreadHost>[0]['observer'];
  },
): Promise<ThreadHost> {
  return assembleThreadHost({
    store,
    threadId: options.threadId,
    sessionId: options.sessionId ?? 's0',
    generation: 1,
    features: [options.feature],
    llm: options.llm,
    systemMessage: 'Resident system {{who}}',
    systemContext: { who: 'v1' },
    onSessionBound: options.onSessionBound,
    observer: options.observer,
    config: { name: 'resident-host' },
  });
}

function baseIds(prefix: Parameters<typeof projectContextBlocks>[0]): string[] {
  return projectContextBlocks(prefix).blocks
    .filter((block) => block.blockId.startsWith('base:'))
    .map((block) => block.blockId);
}

describe('ThreadHost resident session transition', () => {
  it('switches sessions across multiple committed heads without recreating features or duplicating base blocks', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-resident-transitions';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const feature = new ResidentProbeFeature();
    const llm = new RecordingLLM([
      toolCallStep([{ id: 'call-s0', name: 'resident_inc', arguments: {} }]),
      finalStep('s0 done'),
      toolCallStep([{ id: 'call-s1', name: 'resident_inc', arguments: {} }]),
      finalStep('s1 done'),
      finalStep('s2 done'),
    ]);
    const bindings: ThreadHostSessionBinding[] = [];
    const scopes: string[] = [];
    const host = await createResidentHost(store, {
      threadId,
      feature,
      llm,
      onSessionBound: (binding) => {
        bindings.push(binding);
      },
      observer: {
        onSessionEvent: (_event, scope) => {
          scopes.push(`${scope.sessionId}:${scope.generation}`);
        },
      },
    });
    try {
      const first = await host.runCall('first');
      expect(first.status, JSON.stringify(first.error)).toBe('completed');
      expect(feature.counter).toBe(1);
      expect(feature.initCalls).toBe(1);
      expect(feature.baseCalls).toBe(1);
      expect(feature.restoreCalls).toBe(0);
      const facade = host.getAgentFacade();
      expect(facade._callIndex).toBe(0);

      const oldPrefixBeforePreview = await store.readCommittedPrefix(threadId);
      const oldSurfaceBeforePreview = projectSessionSurface(oldPrefixBeforePreview, { sessionId: 's0' });
      const oldContextMessages = host.getContext().getAll();
      const preview = await host.previewBaseContext({ sessionId: 's1', mode: 'trim' });
      // 只读：不写事实、不改宿主工作 Context、不修改真实 Feature 业务状态。
      expect((await store.readCommittedPrefix(threadId)).length).toBe(oldPrefixBeforePreview.length);
      expect(host.getContext().getAll()).toEqual(oldContextMessages);
      expect(feature.baseCalls).toBe(1);
      expect(host.getContext().getAll().length).toBe(oldContextMessages.length);
      expect(preview.contributions.map((item) => item.blockId)).toEqual([
        expect.stringMatching(/^base:0:/),
        expect.stringMatching(/^base:1:/),
      ]);
      expect(preview.newBlocks).toEqual([]);

      const kept = oldSurfaceBeforePreview.orderedBlockIds.filter((id) => !id.startsWith('base:'));
      const plan = {
        orderedBlockIds: [...preview.orderedBlockIds, ...kept],
      };
      await advanceHead(store, threadId, {
        fromSessionId: 's0',
        toSessionId: 's1',
        successionId: 'succ-s1',
        plan,
      });

      const oldContextView = host.getContext();
      const transition = await host.transitionSession({ toSessionId: 's1', mode: 'trim' });
      expect(transition.status).toBe('switched');
      expect(transition.changed).toBe(true);
      expect(transition.binding).toEqual({
        threadId,
        generation: 1,
        fromSessionId: 's0',
        toSessionId: 's1',
        mode: 'trim',
      });
      expect(bindings).toEqual([transition.binding]);
      expect(host.sessionId).toBe('s1');
      expect(host.runtime.sessionId).toBe('s1');
      expect(host.composition.sessionId).toBe('s1');
      expect(host.getSessionBinding()).toEqual(transition.binding);
      expect(host.getAgentFacade().getContext()).toBe(host.getContext());
      expect(host.getContext() === oldContextView).toBe(false);
      expect(feature.initCalls).toBe(1);
      expect(feature.destroyCalls).toBe(0);
      expect(feature.restoreCalls).toBe(0);
      expect(feature.connections.get('conn')).toBe(2);
      expect(host.getLLM()).toBe(llm);

      // 重复切换成功绑定：幂等，不重复通知。
      const repeat = await host.transitionSession({ toSessionId: 's1', mode: 'trim' });
      expect(repeat.status).toBe('unchanged');
      expect(repeat.changed).toBe(false);
      expect(bindings).toHaveLength(1);

      const beforeRunPrefix = await store.readCommittedPrefix(threadId);
      const beforeRunBaseIds = baseIds(beforeRunPrefix);
      const second = await host.runCall('second');
      expect(second.status, JSON.stringify(second.error)).toBe('completed');
      expect(feature.counter).toBe(2);
      expect(feature.connections.get('conn')).toBe(3);
      expect(feature.initCalls).toBe(1);
      expect(feature.destroyCalls).toBe(0);
      expect(feature.restoreCalls).toBe(0);
      expect(feature.baseCalls).toBe(2);
      expect(facade._callIndex).toBe(0);

      const afterS1Prefix = await store.readCommittedPrefix(threadId);
      expect(baseIds(afterS1Prefix)).toEqual(beforeRunBaseIds);
      const newFacts = afterS1Prefix.slice(beforeRunPrefix.length);
      expect(
        newFacts.some(
          (fact) =>
            fact.kind === 'block.committed'
            && typeof (fact.payload as { blockId?: unknown }).blockId === 'string'
            && (fact.payload as { blockId: string }).blockId.startsWith('base:'),
        ),
      ).toBe(false);
      expect(
        newFacts.some(
          (fact) =>
            fact.kind === 'block.appended'
            && typeof (fact.payload as { blockId?: unknown }).blockId === 'string'
            && (fact.payload as { blockId: string }).blockId.startsWith('base:'),
        ),
      ).toBe(false);
      const s1Surface = projectSessionSurface(afterS1Prefix, { sessionId: 's1' });
      expect(s1Surface.orderedBlockIds.slice(0, preview.orderedBlockIds.length)).toEqual(
        preview.orderedBlockIds,
      );
      expect(new Set(s1Surface.orderedBlockIds).size).toBe(s1Surface.orderedBlockIds.length);
      expect(s1Surface.orderedBlockIds.filter((id) => id.startsWith('base:'))).toEqual(
        preview.orderedBlockIds,
      );
      const s0SurfaceAfter = projectSessionSurface(afterS1Prefix, { sessionId: 's0' });
      expect(s0SurfaceAfter.orderedBlockIds).toEqual(
        projectSessionSurface(oldPrefixBeforePreview, { sessionId: 's0' }).orderedBlockIds,
      );
      expect(scopes.filter((scope) => scope.startsWith('s1:'))).not.toHaveLength(0);
      expect(scopes.filter((scope) => scope.startsWith('s0:'))).not.toHaveLength(0);

      const decisions = projectDecisions(afterS1Prefix).decisions;
      expect(decisions.length).toBeGreaterThanOrEqual(2);
      const revisions = new Set(decisions.map((decision) => decision.compositionRevision));
      expect(revisions.size).toBe(1);
      expect(decisions[0]!.featureStateRefs).not.toEqual(decisions[decisions.length - 1]!.featureStateRefs);
      expect(decisions[0]!.sessionId).toBe('s0');
      expect(decisions[decisions.length - 1]!.sessionId).toBe('s1');

      // 第三次换头：s1 -> s2（无历史 base 之外的保持内容也仍以同一 Feature 实例运行）。
      const preview2 = await host.previewBaseContext({ sessionId: 's2' });
      const s1Before = projectSessionSurface(await store.readCommittedPrefix(threadId), { sessionId: 's1' });
      await advanceHead(store, threadId, {
        fromSessionId: 's1',
        toSessionId: 's2',
        successionId: 'succ-s2',
        plan: {
          orderedBlockIds: [
            ...preview2.orderedBlockIds,
            ...s1Before.orderedBlockIds.filter((id) => !id.startsWith('base:')),
          ],
        },
      });
      const transition2 = await host.transitionSession({ toSessionId: 's2', mode: 'summary' });
      expect(transition2.status).toBe('switched');
      expect(transition2.binding.fromSessionId).toBe('s1');
      expect(transition2.binding.mode).toBe('summary');
      expect(bindings).toHaveLength(2);
      const third = await host.runCall('third');
      expect(third.status, JSON.stringify(third.error)).toBe('completed');
      expect(feature.counter).toBe(2);
      expect(feature.initCalls).toBe(1);
      expect(feature.destroyCalls).toBe(0);
      expect(feature.restoreCalls).toBe(0);
      expect(host.sessionId).toBe('s2');
      expect(host.runtime.sessionId).toBe('s2');
      expect(host.composition.sessionId).toBe('s2');
    } finally {
      await host.dispose();
    }
  });

  it('rejects stale generation and non-head transitions without moving host state or closing consumption', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-resident-reject';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });
    const feature = new ResidentProbeFeature();
    const llm = new RecordingLLM([finalStep('ok')]);
    const host = await createResidentHost(store, { threadId, feature, llm });
    try {
      const contextBefore = host.getContext();
      await expect(host.transitionSession({ toSessionId: 's-missing' })).rejects.toMatchObject({
        code: 'session_transition_rejected',
        details: expect.objectContaining({ reason: 'session_not_authority' }),
      });
      expect(host.sessionId).toBe('s0');
      expect(host.getContext()).toBe(contextBefore);
      const ok = await host.runCall('still usable');
      expect(ok.status, JSON.stringify(ok.error)).toBe('completed');

      let prefix = await store.readCommittedPrefix(threadId);
      let result = await store.commit(
        runtimeStopped({
          threadId,
          expectedPosition: prefix.length + 1,
          expectedGeneration: 1,
          ...meta('stop-runtime'),
          generation: 1,
          reason: 'test-stop',
        }),
      );
      expect(result.status).toBe('committed');
      prefix = await store.readCommittedPrefix(threadId);
      result = await store.commit(
        runtimeRecovered({
          threadId,
          expectedPosition: prefix.length + 1,
          expectedGeneration: 1,
          ...meta('recover-runtime'),
          fromGeneration: 1,
          generation: 2,
        }),
      );
      expect(result.status).toBe('committed');
      await expect(host.transitionSession({ toSessionId: 's0' })).rejects.toMatchObject({
        code: 'session_transition_rejected',
        details: expect.objectContaining({ reason: 'stale_generation' }),
      });
      expect(host.sessionId).toBe('s0');
    } finally {
      await host.dispose();
    }
  });

  it('rejects concurrent calls and concurrent transitions', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-resident-busy';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    let releaseLlm!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseLlm = resolve;
    });
    const feature = new ResidentProbeFeature();
    const llm = {
      modelName: 'resident-blocking',
      chat: async (): Promise<LLMResponse> => {
        await gate;
        return { content: 'released', stopReason: 'stop' };
      },
    } satisfies LLMClient;
    const host = await createResidentHost(store, { threadId, feature, llm });
    try {
      const accepted = await host.acceptInput('long running', { inputId: 'in-busy' });
      expect(accepted.status).toBe('accepted');
      const runPromise = host.runInput('in-busy');
      await expect(host.transitionSession({ toSessionId: 's0' })).rejects.toMatchObject({
        code: 'host_busy',
      });
      releaseLlm();
      const outcome: ThreadHostCallOutcome = await runPromise;
      expect(outcome.status).toBe('completed');
      expect(host.sessionId).toBe('s0');

      // 两个并发切换：只允许一个通过，另一个以 host_busy 拒绝。
      let releaseCallback!: () => void;
      const callbackGate = new Promise<void>((resolve) => {
        releaseCallback = resolve;
      });
      const bound: ThreadHostSessionBinding[] = [];
      const host2 = await createResidentHost(store, {
        threadId,
        feature: new ResidentProbeFeature(),
        llm: new RecordingLLM([]),
        onSessionBound: async (binding) => {
          bound.push(binding);
          await callbackGate;
        },
      });
      const preview = await host2.previewBaseContext({ sessionId: 's1' });
      const current = await store.readCommittedPrefix(threadId);
      const surface = projectSessionSurface(current, { sessionId: 's0' });
      await advanceHead(store, threadId, {
        fromSessionId: 's0',
        toSessionId: 's1',
        successionId: 'succ-race',
        plan: {
          orderedBlockIds: [
            ...preview.orderedBlockIds,
            ...surface.orderedBlockIds.filter((id) => !id.startsWith('base:')),
          ],
        },
      });
      try {
        const first = host2.transitionSession({ toSessionId: 's1', mode: 'trim' });
        // 等第一个切换进入 onSessionBound（绑定已生效但尚未返回）。
        await Promise.resolve();
        await Promise.resolve();
        await expect(host2.transitionSession({ toSessionId: 's1', mode: 'trim' })).rejects.toMatchObject({
          code: 'host_busy',
        });
        releaseCallback();
        const result = await first;
        expect(result.status).toBe('switched');
        expect(bound).toHaveLength(1);
        expect(host2.sessionId).toBe('s1');
      } finally {
        await host2.dispose();
      }
    } finally {
      await host.dispose();
    }
  });

  it('restores old memory state and closes consumption when switch fails after head advanced; retry heals', async () => {
    const root = await freshRoot();
    const realStore = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-resident-fail-closed';
    await createThread(realStore, { threadId, sessionId: 's0', generation: 1 });
    let failReads = false;
    const wrappedStore = new Proxy(realStore, {
      get(target, property) {
        if (property === 'readCommittedPrefix') {
          return async (...args: unknown[]) => {
            if (failReads) throw new Error('injected read failure');
            return (target.readCommittedPrefix as (...values: unknown[]) => Promise<unknown[]>)(...args);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as ThreadEventStore;
    const feature = new ResidentProbeFeature();
    const llm = new RecordingLLM([finalStep('s0 ok'), finalStep('s1 ok')]);
    const host = await createResidentHost(wrappedStore, { threadId, feature, llm });
    try {
      const first = await host.runCall('first');
      expect(first.status, JSON.stringify(first.error)).toBe('completed');
      const preview = await host.previewBaseContext({ sessionId: 's1' });
      const prefix = await realStore.readCommittedPrefix(threadId);
      const s0Surface = projectSessionSurface(prefix, { sessionId: 's0' });
      await advanceHead(realStore, threadId, {
        fromSessionId: 's0',
        toSessionId: 's1',
        successionId: 'succ-fail',
        plan: {
          orderedBlockIds: [
            ...preview.orderedBlockIds,
            ...s0Surface.orderedBlockIds.filter((id) => !id.startsWith('base:')),
          ],
        },
      });
      const contextBefore = host.getContext();
      const messagesBefore = contextBefore.getAll();
      failReads = true;
      await expect(host.transitionSession({ toSessionId: 's1' })).rejects.toMatchObject({
        code: 'session_transition_failed',
      });
      failReads = false;
      expect(host.sessionId).toBe('s0');
      expect(host.runtime.sessionId).toBe('s0');
      expect(host.composition.sessionId).toBe('s0');
      expect(host.getContext()).toBe(contextBefore);
      expect(host.getContext().getAll()).toEqual(messagesBefore);
      const projection = await realStore.readProjection(threadId);
      expect(projection.headSessionId).toBe('s1');
      await expect(host.acceptInput('closed')).rejects.toMatchObject({ code: 'consumption_closed' });
      await expect(host.runCall('closed')).rejects.toMatchObject({ code: 'consumption_closed' });

      const retried = await host.transitionSession({ toSessionId: 's1' });
      expect(retried.status).toBe('switched');
      expect(host.sessionId).toBe('s1');
      const after = await host.runCall('after retry');
      expect(after.status, JSON.stringify(after.error)).toBe('completed');
      expect(feature.initCalls).toBe(1);
      expect(feature.destroyCalls).toBe(0);
      expect(feature.restoreCalls).toBe(0);
    } finally {
      await host.dispose();
    }
  });

  it('previewBaseContext does not write feature/lifecycle facts and isolates feature field mutations', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-resident-preview-readonly';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    class MutatingBaseFeature extends ResidentProbeFeature {
      readonly name = 'mutating-base';
      static hooks: HookDeclarations = {
        contributeBase: { lifecycle: CoreLifecycle.ContextConstruct, kind: 'observe' },
      };
      async contributeBase(ctx: ContextConstructContext): Promise<void> {
        this.baseCalls += 1;
        this.counter += 100;
        await Promise.resolve();
        ctx.context.add({ role: 'system', content: 'mutating base doc' });
      }
    }
    const feature = new MutatingBaseFeature();
    const llm = new RecordingLLM([finalStep('ok')]);
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [feature],
      llm,
      config: { name: 'preview-readonly' },
    });
    try {
      const before = await store.readCommittedPrefix(threadId);
      const preview = await host.previewBaseContext();
      const after = await store.readCommittedPrefix(threadId);
      expect(after.length).toBe(before.length);
      expect(feature.baseCalls).toBe(0);
      expect(feature.counter).toBe(0);
      expect(feature.captureCalls).toBe(0);
      expect(preview.orderedBlockIds).toHaveLength(1);
      expect(preview.contributions[0]!.message.content).toBe('mutating base doc');
      expect(host.getContext().getAll()).toEqual([]);
    } finally {
      await host.dispose();
    }
  });
});
