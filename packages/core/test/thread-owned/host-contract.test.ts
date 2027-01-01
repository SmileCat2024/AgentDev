/**
 * WO-07 官方宿主装配固定契约测试。
 *
 * 全部走真实 `ThreadHost` / `ThreadEventStore` / `ThreadRuntime` 与真实 Core
 * 内置 Feature（ExampleFeature / OutputGuardFeature）；模型请求使用确定性
 * LLMClient 替身（外部网络平台替身）。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CoreLifecycle,
  Decision,
  ExampleFeature,
  OutputGuardFeature,
  ThreadEventStore,
  openJsonlThreadStore,
  ThreadHostError,
  ThreadRuntime,
  assembleThreadHost,
  projectDecisions,
  projectFeatureStates,
  projectHookEffects,
  projectToolOutcomes,
  type EventEnvelope,
  type LLMClient,
  type LLMResponse,
  type Message,
  type Tool,
  type ToolCall,
  type ToolContext,
  type DecisionResult,
  type HookDeclarations,
  type ToolExecutionContext,
} from '../../src/index.js';
import { createTool, type ToolResultValue } from '../../src/core/tool.js';
import { threadCreated } from './helpers.js';

const roots: string[] = [];

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-host-'));
  roots.push(root);
  return root;
}

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

type ScriptStep = (messages: Message[], tools: Tool[]) => LLMResponse | Promise<LLMResponse>;

class ScriptedLLM implements LLMClient {
  readonly modelName = 'scripted-model';
  readonly requests: Array<{ readonly messages: Message[]; readonly tools: Tool[] }> = [];
  private readonly queue: ScriptStep[];

  constructor(steps: ScriptStep[]) {
    this.queue = [...steps];
  }

  async chat(messages: Message[], tools: Tool[]): Promise<LLMResponse> {
    this.requests.push({
      messages: messages.map((message) => ({ ...message })),
      tools: [...tools],
    });
    const next = this.queue.shift();
    if (!next) throw new Error('ScriptedLLM exhausted');
    return next(messages, tools);
  }
}

async function createThread(
  store: ThreadEventStore,
  threadId = 'thread-host',
  sessionId = 's0',
  generation = 1,
): Promise<void> {
  const result = await store.commit(
    threadCreated({
      threadId,
      expectedPosition: 1,
      idempotencyKey: `create-${threadId}`,
      eventId: `create-event-${threadId}`,
      cause: 'create',
      initialSessionId: sessionId,
      generation,
    }),
  );
  if (result.status !== 'committed') {
    throw new Error(`thread create failed: ${result.status}`);
  }
}

class ProbeFeature {
  readonly name = 'probe';
  readonly description = 'test probe';
  static hooks: HookDeclarations = {
    denyBlockedTool: { lifecycle: CoreLifecycle.ToolUse, kind: 'guard', role: 'advisor' },
    observeCallStart: { lifecycle: CoreLifecycle.CallStart, kind: 'observe' },
  };
  echoExecutions = 0;
  bigExecutions = 0;
  blockedExecutions = 0;
  callStartObserved = 0;
  lastEchoContext: ToolExecutionContext | undefined;

  getTools(): Tool[] {
    return [
      createTool({
        name: 'echo_tool',
        description: 'echo text and injected context',
        parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
        execute: async (args, context) => {
          this.echoExecutions += 1;
          this.lastEchoContext = context;
          return {
            echo: String(args.text ?? ''),
            injected: (context as { probeInjected?: unknown } | undefined)?.probeInjected ?? null,
          };
        },
      }),
      createTool({
        name: 'big_tool',
        description: 'return oversized output',
        execute: async (): Promise<ToolResultValue> => {
          this.bigExecutions += 1;
          return 'A'.repeat(600);
        },
      }),
      createTool({
        name: 'blocked_tool',
        description: 'should be denied by guard',
        execute: async () => {
          this.blockedExecutions += 1;
          return 'never';
        },
      }),
    ];
  }

  getContextInjectors() {
    return new Map<string | RegExp, (call: ToolCall) => Record<string, unknown>>([
      ['echo_tool', () => ({ probeInjected: { ok: true } })],
    ]);
  }

  denyBlockedTool(ctx: ToolContext): DecisionResult {
    if (ctx.call.name === 'blocked_tool') {
      return { action: Decision.Deny, reason: 'blocked by probe' };
    }
    return Decision.Continue;
  }

  observeCallStart(): void {
    this.callStartObserved += 1;
  }

  getPackageInfo() {
    return null;
  }
}

class CounterFeature {
  readonly name = 'counter';
  readonly description = 'stateful counter probe';
  static hooks: HookDeclarations = {};
  count = 0;
  restoreCalls = 0;

  getTools(): Tool[] {
    return [
      createTool({
        name: 'inc_tool',
        description: 'increment counter',
        execute: async () => {
          this.count += 1;
          return { count: this.count };
        },
      }),
    ];
  }

  captureState(): unknown {
    return { count: this.count };
  }

  restoreState(snapshot: unknown): void {
    this.restoreCalls += 1;
    const state = snapshot as { count?: unknown } | null;
    this.count = typeof state?.count === 'number' ? state.count : 0;
  }

  getPackageInfo() {
    return null;
  }
}

class BrokenRestoreFeature extends CounterFeature {
  readonly name = 'broken-restore';

  restoreState(): void {
    throw new Error('restore boom');
  }
}

class FailAsyncFeature {
  readonly name = 'fail-async';
  static hooks: HookDeclarations = {};
  async getAsyncTools(): Promise<Tool[]> {
    throw new Error('async tools boom');
  }
}

class TrackDestroyFeature {
  readonly name = 'track-destroy';
  static hooks: HookDeclarations = {};
  destroyed = 0;
  async onDestroy(): Promise<void> {
    this.destroyed += 1;
  }
}

class BadHookFeature {
  readonly name = 'bad-hook';
  static hooks: HookDeclarations = {
    missingMethod: { lifecycle: CoreLifecycle.CallStart, kind: 'observe' },
  };
}

describe('WO-07 ThreadHost assembly and composition', () => {
  it('assembles real Features, records four-dimensional composition identity, and re-assembles idempotently', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-assembly';
    await createThread(store, threadId);

    const makeFeatures = () => [
      new ExampleFeature(),
      new OutputGuardFeature({ workdir: root, hardLimit: 500, fieldLimit: 80 }),
    ];
    const llm = new ScriptedLLM([]);
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: makeFeatures(),
      llm,
      config: { name: 'host-assembly', workspaceDir: root, projectRoot: root },
    });

    const declaration = host.getDeclaration();
    expect(declaration.features.map((feature) => feature.featureName)).toEqual([
      'example-feature',
      'output-guard',
    ]);
    expect(declaration.features[0]).toMatchObject({
      packageName: '@agentdevjs/core',
      stateful: true,
      tools: ['example_tool'],
    });
    expect(declaration.hooks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          feature: 'example-feature',
          lifecycle: CoreLifecycle.CallStart,
          kind: 'observe',
        }),
        expect.objectContaining({
          feature: 'output-guard',
          lifecycle: CoreLifecycle.ToolResultTransform,
          kind: 'transform',
        }),
      ]),
    );
    expect(declaration.tools).toContain('example_tool');
    expect(declaration.compositionSpec.declaredVersions).toEqual([
      { name: '@agentdevjs/core', version: expect.any(String) },
    ]);
    expect(declaration.compositionSpec.axSurface.map((entry) => entry.name)).toContain('example_tool');
    expect(host.getCompositionRevision()).toBe(1);

    const composition = await store.readComposition(threadId);
    expect(composition.effectiveRevision).toMatchObject({
      revision: 1,
      digest: declaration.compositionDigest,
      implementationIdentity: declaration.compositionSpec.implementationIdentity,
      behaviorIdentity: declaration.compositionSpec.behaviorIdentity,
    });
    const prefixAfterAssembly = await store.readCommittedPrefix(threadId);
    expect(prefixAfterAssembly.map((fact) => fact.kind)).toEqual([
      'thread.created',
      'composition.revision.committed',
    ]);
    await host.dispose();

    // 同一装配重新接入：摘要一致，不追加新的 composition 事实。
    const reassembled = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: makeFeatures(),
      llm,
      config: { name: 'host-assembly', workspaceDir: root, projectRoot: root },
    });
    expect(reassembled.getCompositionRevision()).toBe(1);
    expect(reassembled.getDeclaration().compositionDigest).toBe(declaration.compositionDigest);
    expect(await store.readCommittedPrefix(threadId)).toHaveLength(prefixAfterAssembly.length);
    await reassembled.dispose();

    // 装配内容变化：历史 revision 保留，新的有效 revision 2 经 stage+validate+commit。
    const changed = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new ExampleFeature()],
      llm,
      config: { name: 'host-assembly', workspaceDir: root, projectRoot: root },
    });
    expect(changed.getCompositionRevision()).toBe(2);
    const history = await store.readComposition(threadId);
    expect(history.revisions.map((revision) => revision.revision)).toEqual([1, 2]);
    expect(history.effectiveRevision?.revision).toBe(2);
    expect(history.revisions[0]?.digest).toBe(declaration.compositionDigest);
    await changed.dispose();
  });

  it('registers discovered tools before sealing the assembly and rejects stale init handles', async () => {
    const store = openJsonlThreadStore({ rootDir: await freshRoot() });
    const threadId = 'sealed-tools';
    await createThread(store, threadId);
    const [first, late] = new ProbeFeature().getTools();
    let register!: (tool: Tool) => void;
    const feature = { name: 'discovery', description: 'discovery',
      async getAsyncTools(ctx: { registerTool(tool: Tool): void }) {
        register = ctx.registerTool;
        register(first);
        return [];
      },
    };
    const host = await assembleThreadHost({ store, threadId, sessionId: 's0', generation: 1,
      features: [feature], llm: new ScriptedLLM([]) });
    try {
      expect(host.getDeclaration().tools).toContain(first.name);
      const before = host.getToolSnapshot();
      expect(() => register(late)).toThrow(/assembly/i);
      expect(host.getToolSnapshot()).toEqual(before);
      expect(host.getDeclaration().tools).not.toContain(late.name);
    } finally { await host.dispose(); }
  });

  it('rejects invalid declarations and cleans up initialized Features on init failure without writing facts', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-error-boundary';
    await createThread(store, threadId);
    const llm = new ScriptedLLM([]);

    await expect(
      assembleThreadHost({
        store,
        threadId,
        sessionId: 's0',
        generation: 1,
        features: [new BadHookFeature() as never],
        llm,
      }),
    ).rejects.toMatchObject({ code: 'feature_assembly_invalid' });
    expect(await store.readCommittedPrefix(threadId)).toHaveLength(1);

    const destroyed: string[] = [];
    const partial = Object.assign(new FailAsyncFeature(), { onDestroy() { destroyed.push('partial'); } });
    const tracked = new TrackDestroyFeature();
    const destroy = tracked.onDestroy.bind(tracked);
    tracked.onDestroy = (...args) => { destroyed.push('tracked'); return destroy(...args); };
    const untouched = Object.assign(new TrackDestroyFeature(), { name: 'untouched' });
    await expect(
      assembleThreadHost({
        store,
        threadId,
        sessionId: 's0',
        generation: 1,
        features: [tracked as never, partial as never, untouched as never],
        llm,
      }),
    ).rejects.toMatchObject({
      code: 'feature_init_failed',
      details: expect.objectContaining({ feature: 'fail-async', stage: 'getAsyncTools' }),
    });
    expect(tracked.destroyed).toBe(1);
    expect(destroyed).toEqual(['partial', 'tracked']);
    expect(untouched.destroyed).toBe(0);
    expect(await store.readCommittedPrefix(threadId)).toHaveLength(1);
    expect(await store.readComposition(threadId)).toMatchObject({
      effectiveRevision: null,
      revisions: [],
    });
  });
});

describe('WO-07 ThreadHost model / tool / hook / state chain', () => {
  it('records Thread facts for model decisions, tool three-state, hook effects and Feature state versions', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-call-chain';
    await createThread(store, threadId);
    const probe = new ProbeFeature();

    const llm = new ScriptedLLM([
      (messages, tools) => {
        expect(tools.map((tool) => tool.name)).toEqual(
          expect.arrayContaining(['example_tool', 'echo_tool', 'big_tool', 'blocked_tool']),
        );
        expect(messages.at(-1)).toMatchObject({ role: 'user', content: 'hello' });
        return {
          content: '',
          toolCalls: [{ id: 'call-echo', name: 'echo_tool', arguments: { text: 'hi' } }],
          stopReason: 'tool_calls',
        };
      },
      (messages) => {
        const toolMessage = messages.filter((message) => message.role === 'tool').at(-1);
        const envelope = JSON.parse(toolMessage?.content ?? '{}') as {
          success?: boolean;
          result?: string;
        };
        expect(envelope.success).toBe(true);
        expect(JSON.parse(envelope.result ?? '{}')).toMatchObject({
          echo: 'hi',
          injected: { ok: true },
        });
        return {
          content: '',
          toolCalls: [{ id: 'call-big', name: 'big_tool', arguments: {} }],
          stopReason: 'tool_calls',
        };
      },
      (messages) => {
        const toolMessage = messages.filter((message) => message.role === 'tool').at(-1);
        expect(toolMessage?.content).not.toContain('A'.repeat(300));
        expect(toolMessage?.content.length ?? 0).toBeLessThan(600);
        return {
          content: '',
          toolCalls: [{ id: 'call-blocked', name: 'blocked_tool', arguments: {} }],
          stopReason: 'tool_calls',
        };
      },
      (messages) => {
        const toolMessage = messages.filter((message) => message.role === 'tool').at(-1);
        expect(toolMessage?.content).toContain('blocked by probe');
        return { content: 'final answer', stopReason: 'stop' };
      },
    ]);

    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [
        probe as never,
        new OutputGuardFeature({ workdir: root, hardLimit: 500, fieldLimit: 80 }),
        new ExampleFeature(),
      ],
      llm,
      config: { name: 'host-chain', workspaceDir: root, projectRoot: root },
    });

    try {
      const outcome = await host.runCall('hello');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.reason).toBe('completed');
      expect(outcome.response).toBe('final answer');
      expect(outcome.steps).toBe(4);
      expect(outcome.decisionIds).toHaveLength(4);
      expect(outcome.toolCallIds).toHaveLength(2);
      expect(probe.echoExecutions).toBe(1);
      expect(probe.bigExecutions).toBe(1);
      expect(probe.blockedExecutions).toBe(0);
      expect(probe.callStartObserved).toBe(1);
      expect(probe.lastEchoContext).toMatchObject({ probeInjected: { ok: true } });
      expect(llm.requests).toHaveLength(4);

      const prefix = await store.readCommittedPrefix(threadId);
      const kinds = prefix.map((fact) => fact.kind);
      expect(kinds.filter((kind) => kind === 'input.accepted')).toHaveLength(1);
      expect(kinds.filter((kind) => kind === 'input.consumed')).toHaveLength(1);
      expect(kinds.filter((kind) => kind === 'decision.recorded')).toHaveLength(4);
      expect(kinds.filter((kind) => kind === 'tool.call.started')).toHaveLength(2);
      expect(kinds.filter((kind) => kind === 'tool.result.stored')).toHaveLength(2);
      expect(kinds.filter((kind) => kind === 'tool.result.delivered')).toHaveLength(2);
      expect(kinds.filter((kind) => kind === 'hook.effect.recorded')).toHaveLength(2);

      const decisions = projectDecisions(prefix);
      expect(decisions.decisions).toHaveLength(4);
      for (const decision of decisions.decisions) {
        expect(decision.compositionRevision).toBe(1);
        expect(decision.featureStateRefs.map((ref) => ref.featureId).sort()).toEqual([
          'example-feature',
          'output-guard',
        ]);
      }

      const effects = projectHookEffects(prefix);
      expect(effects.effects).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            hookName: 'output-guard.handleToolResultTransform',
            effect: 'rewrite',
            target: expect.objectContaining({ kind: 'tool-call' }),
          }),
          expect.objectContaining({
            hookName: 'probe.denyBlockedTool',
            effect: 'deny',
            target: expect.objectContaining({ kind: 'tool-call' }),
          }),
        ]),
      );
      expect(effects.effects.some((effect) => effect.hookName.includes('observeCallStart'))).toBe(false);

      const toolOutcomes = projectToolOutcomes(prefix);
      expect(toolOutcomes.calls).toHaveLength(2);
      expect(toolOutcomes.calls.every((call) => call.status === 'delivered')).toBe(true);

      const states = projectFeatureStates(prefix);
      // 4 个 step 的 before-decision 捕获对未变化状态不追加新版本：
      // output-guard 仅在一次真实截断后变化（初始 + 截断后 = 2）；example-feature 全程内容不变（1）。
      expect(states.versions.filter((version) => version.featureId === 'output-guard')).toHaveLength(2);
      expect(states.versions.filter((version) => version.featureId === 'example-feature')).toHaveLength(1);
      expect(states.views.every((view) => view.status === 'live')).toBe(true);

      const toolMessages = host.getMessages().filter((message) => message.role === 'tool');
      expect(toolMessages).toHaveLength(3);
      expect(toolMessages[1]?.content).not.toContain('A'.repeat(300));
    } finally {
      await host.dispose();
    }
  });

  it('restores Feature state after Session succession and Runtime recovery, with explicit provenance', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-state-restore';
    await createThread(store, threadId);

    const makeCallLlm = (callTool: boolean, final: string) =>
      new ScriptedLLM([
        ...(callTool
          ? [
              (): LLMResponse => ({
                content: '',
                toolCalls: [{ id: 'inc-1', name: 'inc_tool', arguments: {} }],
                stopReason: 'tool_calls',
              }),
            ]
          : []),
        (): LLMResponse => ({ content: final, stopReason: 'stop' }),
      ]);

    const feature1 = new CounterFeature();
    const host1 = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [feature1 as never],
      llm: makeCallLlm(true, 'first done'),
      config: { name: 'counter-host', workspaceDir: root, projectRoot: root },
    });
    const first = await host1.runCall('inc');
    expect(first.status).toBe('completed');
    expect(feature1.count).toBe(1);
    const captured = await host1.captureFeatureStates('manual-before-succession');
    expect(captured).toEqual([
      expect.objectContaining({ featureId: 'counter', status: 'live', version: expect.any(Number) }),
    ]);
    await host1.dispose();

    // 正常 Session 接续：同一 Runtime generation，只换 head。
    const runtime = new ThreadRuntime({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
    });
    let counter = 100;
    const meta = () => ({ eventId: `e-${counter++}`, idempotencyKey: `k-${counter}`, cause: 'succession' });
    expect((await runtime.requestSuccession('s1', 'succ-1', meta())).status).toBe('committed');
    expect((await runtime.prepareSuccessor('succ-1', 's1', meta())).status).toBe('committed');
    expect((await runtime.markSuccessorReady('succ-1', 's1', meta())).status).toBe('committed');
    expect((await runtime.advanceHead('succ-1', 's1', meta())).status).toBe('committed');

    const beforeRestore = await store.readFeatureStates(threadId);
    expect(beforeRestore.views).toEqual([
      expect.objectContaining({ featureId: 'counter', status: 'unproven', version: null }),
    ]);

    const feature2 = new CounterFeature();
    const llm2 = makeCallLlm(false, 'second done');
    const host2 = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's1',
      generation: 1,
      features: [feature2 as never],
      llm: llm2,
      config: { name: 'counter-host', workspaceDir: root, projectRoot: root },
    });
    try {
      expect(host2.getCompositionRevision()).toBe(1);
      expect(feature2.count).toBe(0);
      const restored = await host2.restoreFeatureStates('session-succession');
      expect(restored).toEqual([
        expect.objectContaining({
          featureId: 'counter',
          status: 'restored',
          version: expect.any(Number),
        }),
      ]);
      expect(feature2.count).toBe(1);
      expect(feature2.restoreCalls).toBe(1);
      const afterRestore = await store.readFeatureStates(threadId);
      expect(afterRestore.views[0]).toMatchObject({
        featureId: 'counter',
        status: 'restored',
        source: { sessionId: 's0', generation: 1 },
      });

      const second = await host2.runCall('continue');
      expect(second.status).toBe('completed');
      expect(second.response).toBe('second done');

      // Runtime 恢复换代：Session 不变，generation 递增；旧 host 写入被 fence 拒绝。
      const stopped = await host2.stopRuntime('crash');
      expect(stopped.status).toBe('committed');
      const recovered = await host2.recoverRuntime();
      expect(recovered.status).toBe('recovered');
      if (recovered.status !== 'recovered') throw new Error(recovered.message);
      expect(recovered.generation).toBe(2);
      const prefixAfterRecovery = await store.readCommittedPrefix(threadId);
      const staleOutcome = await host2.runCall('stale');
      expect(staleOutcome.status).toBe('rejected');
      expect(staleOutcome.reason).toBe('stale_generation');
      expect(await store.readCommittedPrefix(threadId)).toHaveLength(prefixAfterRecovery.length);
    } finally {
      await host2.dispose();
    }

    const feature3 = new CounterFeature();
    const host3 = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's1',
      generation: 2,
      features: [feature3 as never],
      llm: makeCallLlm(false, 'third done'),
      config: { name: 'counter-host', workspaceDir: root, projectRoot: root },
    });
    try {
      const recoveryRestore = await host3.restoreFeatureStates('runtime-recovery');
      expect(recoveryRestore[0]).toMatchObject({ featureId: 'counter', status: 'restored' });
      expect(feature3.count).toBe(1);
      const third = await host3.runCall('after recovery');
      expect(third.status).toBe('completed');
      expect(third.response).toBe('third done');
      const prefix = await store.readCommittedPrefix(threadId);
      const decisions = projectDecisions(prefix);
      expect(decisions.decisions.at(-1)).toMatchObject({
        sessionId: 's1',
        generation: 2,
        compositionRevision: 1,
      });
    } finally {
      await host3.dispose();
    }
  });

  it('surfaces model failure and restore migration failure explicitly without fabricating decisions or continuity', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-failures';
    await createThread(store, threadId);

    const failingLlm: LLMClient = {
      modelName: 'failing',
      async chat(): Promise<LLMResponse> {
        throw new Error('model offline');
      },
    };
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new ExampleFeature()],
      llm: failingLlm,
      config: { name: 'failure-host', workspaceDir: root, projectRoot: root },
    });
    try {
      const outcome = await host.runCall('will fail');
      expect(outcome.status).toBe('error');
      expect(outcome.reason).toBe('model_request_failed');
      expect(outcome.error).toEqual({ code: 'model_request_failed', message: 'model offline' });
      const prefix = await store.readCommittedPrefix(threadId);
      expect(prefix.some((fact: EventEnvelope) => fact.kind === 'decision.recorded')).toBe(false);
    } finally {
      await host.dispose();
    }

    // 恢复失败不能伪装成连续状态，也不能在无连续视图时记录决策。
    const restoreThread = 'thread-restore-failure';
    await createThread(store, restoreThread);
    const broken1 = new BrokenRestoreFeature();
    const host1 = await assembleThreadHost({
      store,
      threadId: restoreThread,
      sessionId: 's0',
      generation: 1,
      features: [broken1 as never],
      llm: new ScriptedLLM([() => ({ content: 'ok', stopReason: 'stop' })]),
      config: { name: 'broken-host', workspaceDir: root, projectRoot: root },
    });
    await host1.captureFeatureStates('capture-before-recovery');
    await host1.dispose();

    const runtime = new ThreadRuntime({
      store,
      threadId: restoreThread,
      sessionId: 's0',
      generation: 1,
    });
    expect(
      (await runtime.stop('crash', { eventId: 'stop-e', idempotencyKey: 'stop-k', cause: 'stop' })).status,
    ).toBe('committed');

    const recoveredStore = openJsonlThreadStore({ rootDir: root });
    const { recoverThreadRuntime } = await import('../../src/core/thread-owned/index.js');
    const recovered = await recoverThreadRuntime({
      store: recoveredStore,
      threadId: restoreThread,
      fromGeneration: 1,
      meta: { eventId: 'recover-e', idempotencyKey: 'recover-k', cause: 'recover' },
    });
    expect(recovered.status).toBe('recovered');

    const broken3 = new BrokenRestoreFeature();
    const llm3 = new ScriptedLLM([() => ({ content: 'should not run', stopReason: 'stop' })]);
    const host3 = await assembleThreadHost({
      store: recoveredStore,
      threadId: restoreThread,
      sessionId: 's0',
      generation: 2,
      features: [broken3 as never],
      llm: llm3,
      config: { name: 'broken-host', workspaceDir: root, projectRoot: root },
    });
    try {
      const restoreResults = await host3.restoreFeatureStates('runtime-recovery');
      expect(restoreResults).toEqual([
        expect.objectContaining({
          featureId: 'broken-restore',
          status: 'migration_failed',
          detail: 'restore boom',
        }),
      ]);
      const outcome = await host3.runCall('after broken restore');
      expect(outcome.status).toBe('error');
      expect(outcome.reason).toBe('decision_state_unavailable');
      expect(llm3.requests).toHaveLength(0);
    } finally {
      await host3.dispose();
    }
  });
});

describe('WO-07 ThreadHost controlled concurrency', () => {
  it('lets only one concurrent caller consume the same input and keeps side effects single', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-concurrency';
    await createThread(store, threadId);

    const hostA = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new ExampleFeature()],
      llm: new ScriptedLLM([() => ({ content: 'A', stopReason: 'stop' })]),
      config: { name: 'race-a', workspaceDir: root, projectRoot: root },
    });
    const hostB = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new ExampleFeature()],
      llm: new ScriptedLLM([() => ({ content: 'B', stopReason: 'stop' })]),
      config: { name: 'race-b', workspaceDir: root, projectRoot: root },
    });
    try {
      const accepted = await hostA.acceptInput('race me', { inputId: 'race-input' });
      expect(accepted.status).toBe('accepted');
      const [first, second] = await Promise.all([
        hostA.runInput('race-input'),
        hostB.runInput('race-input'),
      ]);
      const outcomes = [first, second];
      expect(outcomes.filter((outcome) => outcome.status === 'completed')).toHaveLength(1);
      expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toHaveLength(1);
      const prefix = await store.readCommittedPrefix(threadId);
      expect(prefix.filter((fact) => fact.kind === 'input.consumed')).toHaveLength(1);
      expect(prefix.filter((fact) => fact.kind === 'decision.recorded')).toHaveLength(1);
    } finally {
      await hostA.dispose();
      await hostB.dispose();
    }
  });
});
