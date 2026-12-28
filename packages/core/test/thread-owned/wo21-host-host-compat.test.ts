/**
 * WO-21：ThreadHost 宿主兼容补齐（PH 装配前置）。
 *
 * 覆盖：
 * - 系统提示词模板渲染：TemplateComposer（{ file } + Feature 数据源 + 占位符）、
 *   字符串模板、{ file } 模板与条件模板；
 * - 渲染失败按 context_compile_failed 报错且不写事实；
 * - 相同渲染内容复用 base:0:<hash> 块身份，内容变化成为新块；
 * - facade 兼容方法：getContext() / llm / _callIndex（跨两轮与新 host 重置）/ interrupt；
 * - ThreadHost.interrupt(cause?)：带 cause / 无 cause / 空闲无操作 / 中断后下一轮恢复。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  assembleThreadHost,
  CoreLifecycle,
  openJsonlThreadStore,
  PlaceholderResolver,
  projectContextBlocks,
  TemplateComposer,
  type AgentFeature,
  type CallStartContext,
  type FeatureInitContext,
  type HookDeclarations,
  type LLMChatOptions,
  type LLMClient,
  type LLMResponse,
  type Message,
  type PlaceholderContext,
  type ThreadEventStore,
  type ThreadHostAgentFacade,
  type Tool,
  type ToolContext,
  type TurnInterruptedContext,
} from '../../src/index.js';
import { Context } from '../../src/core/context.js';
import { createTool } from '../../src/core/tool.js';
import { threadCreated } from './helpers.js';

const roots: string[] = [];

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-wo21-'));
  roots.push(root);
  return root;
}

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

type ScriptStep = (
  messages: Message[],
  tools: Tool[],
  options?: LLMChatOptions,
) => LLMResponse | Promise<LLMResponse>;

class ControllableLLM implements LLMClient {
  readonly modelName = 'wo21-scripted-model';
  chatCalls = 0;
  private readonly steps: ScriptStep[];

  constructor(steps: ScriptStep[]) {
    this.steps = [...steps];
  }

  async chat(
    messages: Message[],
    tools: Tool[],
    options?: LLMChatOptions,
  ): Promise<LLMResponse> {
    this.chatCalls += 1;
    const next = this.steps.shift();
    if (!next) throw new Error('ControllableLLM exhausted: unexpected extra model request');
    return next(messages, tools, options);
  }
}

function waitForAbort(started?: () => void): ScriptStep {
  return (_messages, _tools, options) => {
    started?.();
    return new Promise<LLMResponse>((_resolve, reject) => {
      const signal = options?.signal;
      if (!signal) {
        reject(new Error('missing abort signal'));
        return;
      }
      if (signal.aborted) {
        reject(new Error('aborted'));
        return;
      }
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  };
}

class Wo21ProbeFeature implements AgentFeature {
  readonly name = 'wo21-probe';
  readonly description = 'WO-21 host compatibility probe feature';
  static hooks: HookDeclarations = {
    observeCallStart: { lifecycle: CoreLifecycle.CallStart, kind: 'observe' },
    guardToolUse: { lifecycle: CoreLifecycle.ToolUse, kind: 'guard' },
    observeTurnInterrupted: { lifecycle: CoreLifecycle.TurnInterrupted, kind: 'observe' },
  };

  private readonly skills: Array<{ name: string; description: string }>;
  toolExecutions = 0;
  callStartContexts: CallStartContext[] = [];
  callIndicesAtStart: number[] = [];
  contextsAtStart: Context[] = [];
  llmsAtStart: Array<LLMClient | undefined> = [];
  turnInterruptedContexts: TurnInterruptedContext[] = [];

  constructor(options: { skills?: Array<{ name: string; description: string }> } = {}) {
    this.skills = options.skills ?? [];
  }

  async onInitiate(ctx: FeatureInitContext): Promise<void> {
    ctx.dataSourceRegistry.register({
      name: 'skills',
      getData: () => this.skills,
      renderItem: (item: { name: string; description: string }, template: string, context: PlaceholderContext) =>
        PlaceholderResolver.resolve(template, {
          ...context,
          name: item.name,
          description: item.description,
          this: item,
        }),
    });
  }

  getTools(): Tool[] {
    return [
      createTool({
        name: 'echo',
        description: 'echo input',
        parameters: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
        },
        execute: async (args) => {
          this.toolExecutions += 1;
          return { echo: String(args.text ?? '') };
        },
      }),
    ];
  }

  observeCallStart(ctx: CallStartContext): void {
    this.callStartContexts.push(ctx);
    const agent = ctx.agent as unknown as ThreadHostAgentFacade;
    this.callIndicesAtStart.push(agent._callIndex);
    this.contextsAtStart.push(agent.getContext());
    this.llmsAtStart.push(agent.llm);
  }

  guardToolUse(_ctx: ToolContext) {
    return undefined;
  }

  observeTurnInterrupted(ctx: TurnInterruptedContext): void {
    this.turnInterruptedContexts.push(ctx);
  }

  captureState(): unknown {
    return { toolExecutions: this.toolExecutions };
  }

  restoreState(_snapshot: unknown): void {
    // 测试不依赖 state restore，仅满足决策状态捕获契约。
  }

  getPackageInfo() {
    return null;
  }
}

async function createThread(
  store: ThreadEventStore,
  threadId: string,
  sessionId = 's0',
  generation = 1,
): Promise<void> {
  const result = await store.commit(
    threadCreated({
      threadId,
      expectedPosition: 1,
      idempotencyKey: `create-${threadId}`,
      eventId: `create-event-${threadId}`,
      cause: 'wo21-create',
      initialSessionId: sessionId,
      generation,
    }),
  );
  if (result.status !== 'committed') {
    throw new Error(`thread create failed: ${result.status}`);
  }
}

function baseSystemBlocks(prefix: Parameters<typeof projectContextBlocks>[0]) {
  return projectContextBlocks(prefix).blocks.filter(
    (block) => block.message.role === 'system' && block.blockId.startsWith('base:0:'),
  );
}

describe('WO-21 ThreadHost host compatibility', () => {
  it('renders TemplateComposer with file, feature data source and placeholders into the base system block', async () => {
    const root = await freshRoot();
    const promptFile = join(root, 'system.md');
    await writeFile(promptFile, 'Working dir: {{SYSTEM_WORKING_DIR}}', 'utf-8');
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-wo21-composer';
    await createThread(store, threadId);

    const systemContext: PlaceholderContext = { SYSTEM_WORKING_DIR: '/stale-dir', showExtra: true };
    const composer = new TemplateComposer()
      .add({ file: promptFile })
      .add('\nSkills:\n')
      .add({ skills: '- {{name}} ({{description}})' })
      .when((ctx) => ctx.showExtra === true, '\nExtra section');

    const feature = new Wo21ProbeFeature({
      skills: [
        { name: 'alpha', description: 'first skill' },
        { name: 'beta', description: 'second skill' },
      ],
    });
    const llm = new ControllableLLM([() => ({ content: 'ok', stopReason: 'end_turn' })]);
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [feature],
      llm,
      systemMessage: composer,
      systemContext,
      config: { name: 'wo21-host' },
    });

    try {
      // systemContext 按引用在渲染时读取当前值，装配后更新也应生效。
      systemContext.SYSTEM_WORKING_DIR = '/workspace';
      const outcome = await host.runCall('hi');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');

      const expected =
        'Working dir: /workspace\nSkills:\n- alpha (first skill)\n- beta (second skill)\nExtra section';
      const prefix = await store.readCommittedPrefix(threadId);
      const systemBlocks = baseSystemBlocks(prefix);
      expect(systemBlocks).toHaveLength(1);
      expect(systemBlocks[0]!.message.content).toBe(expected);
      expect(host.getContext().getAll()[0]).toEqual({ role: 'system', content: expected });
    } finally {
      await host.dispose();
    }
  });

  it('supports plain string templates and { file } templates with placeholders', async () => {
    const root = await freshRoot();
    const promptFile = join(root, 'plain.md');
    await writeFile(promptFile, 'File says {{WHO}} / {{MISSING|fallback}}', 'utf-8');
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });

    const stringThread = 'thread-wo21-string';
    await createThread(store, stringThread);
    const stringHost = await assembleThreadHost({
      store,
      threadId: stringThread,
      sessionId: 's0',
      generation: 1,
      features: [new Wo21ProbeFeature()],
      llm: new ControllableLLM([() => ({ content: 'ok', stopReason: 'end_turn' })]),
      systemMessage: 'Hello {{WHO}}',
      systemContext: { WHO: 'World' },
      config: { name: 'wo21-host' },
    });
    try {
      const outcome = await stringHost.runCall('hi');
      expect(outcome.status).toBe('completed');
      const blocks = baseSystemBlocks(await store.readCommittedPrefix(stringThread));
      expect(blocks.map((block) => block.message.content)).toEqual(['Hello World']);
    } finally {
      await stringHost.dispose();
    }

    const fileThread = 'thread-wo21-file';
    await createThread(store, fileThread);
    const fileHost = await assembleThreadHost({
      store,
      threadId: fileThread,
      sessionId: 's0',
      generation: 1,
      features: [new Wo21ProbeFeature()],
      llm: new ControllableLLM([() => ({ content: 'ok', stopReason: 'end_turn' })]),
      systemMessage: { file: promptFile },
      systemContext: { WHO: 'Template' },
      config: { name: 'wo21-host' },
    });
    try {
      const outcome = await fileHost.runCall('hi');
      expect(outcome.status).toBe('completed');
      const blocks = baseSystemBlocks(await store.readCommittedPrefix(fileThread));
      expect(blocks.map((block) => block.message.content)).toEqual([
        'File says Template / fallback',
      ]);
    } finally {
      await fileHost.dispose();
    }
  });

  it('supports raw data source and conditional TemplateSource values', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });

    const dataSourceThread = 'thread-wo21-raw-datasource';
    await createThread(store, dataSourceThread);
    const dataSourceHost = await assembleThreadHost({
      store,
      threadId: dataSourceThread,
      sessionId: 's0',
      generation: 1,
      features: [new Wo21ProbeFeature({ skills: [{ name: 'raw-skill', description: 'raw' }] })],
      llm: new ControllableLLM([() => ({ content: 'ok', stopReason: 'end_turn' })]),
      systemMessage: { skills: '- {{name}}: {{description}}' },
      config: { name: 'wo21-host' },
    });
    try {
      const outcome = await dataSourceHost.runCall('hi');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      const blocks = baseSystemBlocks(await store.readCommittedPrefix(dataSourceThread));
      expect(blocks.map((block) => block.message.content)).toEqual(['- raw-skill: raw']);
    } finally {
      await dataSourceHost.dispose();
    }

    const conditionalThread = 'thread-wo21-conditional';
    await createThread(store, conditionalThread);
    const conditionalHost = await assembleThreadHost({
      store,
      threadId: conditionalThread,
      sessionId: 's0',
      generation: 1,
      features: [new Wo21ProbeFeature()],
      llm: new ControllableLLM([() => ({ content: 'ok', stopReason: 'end_turn' })]),
      systemMessage: {
        conditional: {
          part: 'Enabled for {{WHO}}',
          condition: (ctx) => ctx.enabled === true,
        },
      },
      systemContext: { WHO: 'conditional', enabled: true },
      config: { name: 'wo21-host' },
    });
    try {
      const outcome = await conditionalHost.runCall('hi');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      const blocks = baseSystemBlocks(await store.readCommittedPrefix(conditionalThread));
      expect(blocks.map((block) => block.message.content)).toEqual(['Enabled for conditional']);
    } finally {
      await conditionalHost.dispose();
    }
  });

  it('reports context_compile_failed and writes no facts when system prompt rendering fails', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo21-render-fail';
    await createThread(store, threadId);
    const llm = new ControllableLLM([() => ({ content: 'never', stopReason: 'end_turn' })]);
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new Wo21ProbeFeature()],
      llm,
      systemMessage: { file: join(root, 'does-not-exist.md') },
      config: { name: 'wo21-host' },
    });

    try {
      const outcome = await host.runCall('hello');
      expect(outcome.status).toBe('error');
      expect(outcome.reason).toBe('context_compile_failed');
      expect(outcome.error?.code).toBe('context_compile_failed');
      expect(outcome.facts).toEqual([]);
      expect(llm.chatCalls).toBe(0);

      const prefix = await store.readCommittedPrefix(threadId);
      expect(prefix.map((fact) => fact.kind)).toEqual([
        'thread.created',
        'composition.revision.committed',
        'input.accepted',
      ]);
      expect(prefix.some((fact) => fact.kind === 'block.committed')).toBe(false);
      expect(prefix.some((fact) => fact.kind === 'input.consumed')).toBe(false);
      const projection = await store.readProjection(threadId);
      expect(projection.pendingInputIds).toHaveLength(1);
    } finally {
      await host.dispose();
    }
  });

  it('reuses base:0 block identity for identical rendered content and creates new block on change', async () => {
    const root = await freshRoot();
    const threadId = 'thread-wo21-base-identity';
    const store = openJsonlThreadStore({ rootDir: root });
    await createThread(store, threadId);

    const assemble = async (version: string, answer: string) => {
      const llm = new ControllableLLM([() => ({ content: answer, stopReason: 'end_turn' })]);
      return {
        llm,
        host: await assembleThreadHost({
          store,
          threadId,
          sessionId: 's0',
          generation: 1,
          features: [new Wo21ProbeFeature()],
          llm,
          systemMessage: 'System version {{ver}}',
          systemContext: { ver: version },
          config: { name: 'wo21-host' },
        }),
      };
    };

    const first = await assemble('1', 'answer one');
    try {
      const outcome = await first.host.runCall('one');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
    } finally {
      await first.host.dispose();
    }
    expect(baseSystemBlocks(await store.readCommittedPrefix(threadId)).map((b) => b.message.content))
      .toEqual(['System version 1']);

    // 相同内容再次装配：不重复落块。
    const second = await assemble('1', 'answer two');
    try {
      const outcome = await second.host.runCall('two');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
    } finally {
      await second.host.dispose();
    }
    let prefix = await store.readCommittedPrefix(threadId);
    expect(baseSystemBlocks(prefix).map((b) => b.message.content)).toEqual(['System version 1']);

    // 变更内容：成为新块。
    const third = await assemble('2', 'answer three');
    try {
      const outcome = await third.host.runCall('three');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
    } finally {
      await third.host.dispose();
    }
    prefix = await store.readCommittedPrefix(threadId);
    expect(baseSystemBlocks(prefix).map((b) => b.message.content)).toEqual([
      'System version 1',
      'System version 2',
    ]);
  });

  it('exposes facade compatibility: getContext, llm identity and _callIndex across rounds and hosts', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo21-facade';
    await createThread(store, threadId);

    const llm = new ControllableLLM([
      () => ({ content: 'one', stopReason: 'end_turn' }),
      () => ({ content: 'two', stopReason: 'end_turn' }),
    ]);
    const feature = new Wo21ProbeFeature();
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [feature],
      llm,
      config: { name: 'wo21-host' },
    });

    try {
      const facade = host.getAgentFacade();
      expect(facade._callIndex).toBe(-1);
      expect(facade.llm).toBe(llm);
      expect(facade.getContext()).toBe(host.getContext());

      const first = await host.runCall('first');
      expect(first.status).toBe('completed');
      expect(feature.callIndicesAtStart).toEqual([0]);
      expect(facade._callIndex).toBe(0);
      expect(feature.contextsAtStart[0]).toBe(host.getContext());
      expect(feature.llmsAtStart[0]).toBe(llm);

      const second = await host.runCall('second');
      expect(second.status).toBe('completed');
      expect(feature.callIndicesAtStart).toEqual([0, 1]);
      expect(facade._callIndex).toBe(1);
      expect(facade.interrupt('idle-after-calls')).toBe(false);
    } finally {
      await host.dispose();
    }

    // 跨 Session 的新 host 从 -1 重新开始。
    const llm2 = new ControllableLLM([() => ({ content: 'three', stopReason: 'end_turn' })]);
    const feature2 = new Wo21ProbeFeature();
    const host2 = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [feature2],
      llm: llm2,
      config: { name: 'wo21-host' },
    });
    try {
      const facade2 = host2.getAgentFacade();
      expect(facade2._callIndex).toBe(-1);
      expect(facade2.llm).toBe(llm2);
      const third = await host2.runCall('third');
      expect(third.status, JSON.stringify(third.error)).toBe('completed');
      expect(feature2.callIndicesAtStart).toEqual([0]);
      expect(facade2._callIndex).toBe(0);
      expect(feature2.contextsAtStart[0]).toBe(host2.getContext());
    } finally {
      await host2.dispose();
    }
  });

  it('interrupts the active turn with a cause, reports interruptedBy and writes no further facts from idle interrupt', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo21-interrupt-cause';
    await createThread(store, threadId);

    let resolveStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    const llm = new ControllableLLM([waitForAbort(() => resolveStarted())]);
    const feature = new Wo21ProbeFeature();
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [feature],
      llm,
      config: { name: 'wo21-host' },
      observer: {
        onSessionEvent() {
          // no-op: this case checks ledger/hooks/outcome directly.
        },
      },
    });

    try {
      const accepted = await host.acceptInput('interrupt me', { inputId: 'in-interrupt' });
      expect(accepted.status).toBe('accepted');
      const runPromise = host.runInput('in-interrupt');
      await started;

      expect(host.getAgentFacade().interrupt('context_guard')).toBe(true);
      // 已中止的当前轮再次 interrupt 不覆盖原因、不重复触发。
      expect(host.getAgentFacade().interrupt('later-cause')).toBe(false);

      const outcome = await runPromise;
      expect(outcome.status).toBe('cancelled');
      expect(outcome.reason).toBe('cancelled');
      expect(outcome.interruptedBy).toBe('context_guard');
      expect(llm.chatCalls).toBe(1);
      expect(feature.toolExecutions).toBe(0);
      expect(feature.turnInterruptedContexts).toHaveLength(1);
      expect(feature.turnInterruptedContexts[0]!.cause).toBe('context_guard');
      expect(feature.turnInterruptedContexts[0]!.callActive).toBe(true);
      expect(host.getLastCallOutcome()?.interruptedBy).toBe('context_guard');

      const prefix = await store.readCommittedPrefix(threadId);
      expect(
        projectContextBlocks(prefix).blocks.some((block) => block.message.role === 'assistant'),
      ).toBe(false);
      expect(
        projectContextBlocks(prefix).blocks.some((block) => block.message.role === 'tool'),
      ).toBe(false);

      // 空闲 interrupt 返回 false，且不产生任何事实。
      const beforeIdle = await store.readCommittedPrefix(threadId);
      expect(host.interrupt('idle-cause')).toBe(false);
      const afterIdle = await store.readCommittedPrefix(threadId);
      expect(afterIdle.length).toBe(beforeIdle.length);
    } finally {
      await host.dispose();
    }
  });

  it('interrupts without a cause (TurnInterrupted cause null, no interruptedBy) and runs the next turn normally', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo21-interrupt-no-cause';
    await createThread(store, threadId);

    let resolveStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    const llm = new ControllableLLM([
      waitForAbort(() => resolveStarted()),
      () => ({ content: 'recovered', stopReason: 'end_turn' }),
    ]);
    const feature = new Wo21ProbeFeature();
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [feature],
      llm,
      config: { name: 'wo21-host' },
    });

    try {
      const runPromise = host.runCall('first interrupted turn');
      await started;
      expect(host.interrupt()).toBe(true);
      const cancelled = await runPromise;
      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.reason).toBe('cancelled');
      expect(cancelled.interruptedBy).toBeUndefined();
      expect(llm.chatCalls).toBe(1);
      expect(feature.turnInterruptedContexts).toHaveLength(1);
      expect(feature.turnInterruptedContexts[0]!.cause).toBeNull();

      // 控制器已清理：空闲 interrupt 返回 false；下一轮正常执行。
      expect(host.interrupt()).toBe(false);
      const next = await host.runCall('second turn');
      expect(next.status, JSON.stringify(next.error)).toBe('completed');
      expect(next.response).toBe('recovered');
      expect(next.interruptedBy).toBeUndefined();
      expect(llm.chatCalls).toBe(2);
      expect(feature.turnInterruptedContexts).toHaveLength(1);
      expect(host.getAgentFacade()._callIndex).toBe(1);
    } finally {
      await host.dispose();
    }
  });
});
