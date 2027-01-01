/**
 * WO-29 / D-11：ThreadHost 步边界注入 pending 输入（`injectPendingInputs`）。
 *
 * 与 BasicAgent 驱动同语义的 drainQueuedInputs/_drainAndInjectQueuedInputs：
 * - 多步工具循环期间到达的 user 输入 / reminder 在下一步模型请求可见；
 * - 成功收尾前的注入（驱动「队列检查」时机）不结束回合、继续同一回合；
 * - reminder 落带 source 的 system 消息，user 落 user 消息；resume 消费即弃；
 * - 注入项记 input.consumed(consumedByInputId) + block.committed(input:<id>)
 *   并随本回合 outcome 带 consumedInputIds / consumedSourceRefs；
 * - PreCallStart Deny 保持 pending 且不阻塞后续候选；取消/中断不注入；
 * - 默认开启（不传 `injectPendingInputs`）；显式传 `false` 时保持延迟消费契约
 *   （pending 输入等当前回合结束后由下一轮消费）。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CoreLifecycle,
  Decision,
  assembleThreadHost,
  openJsonlThreadStore,
  projectContextBlocks,
  type AgentFeature,
  type DecisionResult,
  type HookDeclarations,
  type LLMResponse,
  type Notification,
  type PreCallStartContext,
  type ThreadEventStore,
  type ThreadHost,
  type ThreadHostObserver,
  type Tool,
} from '../../src/index.js';
import { createTool } from '../../src/core/tool.js';
import { createThread, finalStep, toolCallStep } from './wo08-helpers.js';
import { RecordingLLM } from './wo08-helpers.js';

const roots: string[] = [];

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-wo29-'));
  roots.push(root);
  return root;
}

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

class InjectFeature implements AgentFeature {
  readonly name: string;
  readonly description = 'WO-29 step-boundary injection probe feature';
  static hooks: HookDeclarations = {
    admitCall: { lifecycle: CoreLifecycle.PreCallStart, kind: 'guard' },
  };
  private readonly tools: Tool[];
  private readonly deny?: (ctx: PreCallStartContext) => boolean;
  preCallInputs: string[] = [];

  constructor(
    name: string,
    options: {
      readonly tools?: Tool[];
      readonly deny?: (ctx: PreCallStartContext) => boolean;
    } = {},
  ) {
    this.name = name;
    this.tools = options.tools ?? [];
    this.deny = options.deny;
  }

  getTools(): Tool[] {
    return this.tools;
  }

  admitCall(ctx: PreCallStartContext): DecisionResult {
    this.preCallInputs.push(ctx.input);
    return this.deny?.(ctx)
      ? { action: Decision.Deny, reason: 'route denied for test' }
      : Decision.Continue;
  }

  captureState(): unknown {
    return { preCallInputs: [...this.preCallInputs] };
  }

  restoreState(): void {
    // 本测试不依赖业务状态恢复。
  }
}

async function assembleHost(
  store: ThreadEventStore,
  threadId: string,
  feature: AgentFeature,
  llm: RecordingLLM,
  options: {
    readonly injectPendingInputs?: boolean;
    readonly shouldInjectPendingInput?: (input: {
      readonly inputId: string;
      readonly text: string;
      readonly turnKind: string;
      readonly metadata?: Record<string, unknown>;
    }) => boolean;
    readonly observer?: ThreadHostObserver;
  } = {},
): Promise<ThreadHost> {
  return assembleThreadHost({
    store,
    threadId,
    sessionId: 's0',
    generation: 1,
    features: [feature],
    llm,
    ...(options.injectPendingInputs !== undefined
      ? { injectPendingInputs: options.injectPendingInputs }
      : {}),
    ...(options.shouldInjectPendingInput !== undefined
      ? { shouldInjectPendingInput: options.shouldInjectPendingInput }
      : {}),
    ...(options.observer !== undefined ? { observer: options.observer } : {}),
    config: { name: 'wo29-inject-pending' },
  });
}

function factsOf(prefix: readonly { kind: string; position: number; payload: unknown }[]) {
  return {
    consumed: (inputId: string) =>
      prefix.filter(
        (fact) =>
          fact.kind === 'input.consumed'
          && (fact.payload as { inputId?: string }).inputId === inputId,
      ),
    block: (blockId: string) =>
      prefix.find(
        (fact) =>
          fact.kind === 'block.committed'
          && (fact.payload as { blockId?: string }).blockId === blockId,
      ),
  };
}

describe('WO-29 ThreadHost step-boundary pending input injection', () => {
  it('多步工具循环中到达的 user 输入在下一步模型请求可见，并记入账本与 outcome', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'wo29-tool-step-user';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    let host!: ThreadHost;
    const tools: Tool[] = [
      createTool({
        name: 'followup_tool',
        description: 'accepts a user follow-up while running',
        execute: async () => {
          const accepted = await host.acceptInput('顺便把 X 也改了', {
            inputId: 'u2',
            metadata: { sourceRef: 'req-2' },
          });
          expect(accepted.status).toBe('accepted');
          return 'tool done';
        },
      }),
    ];
    const llm = new RecordingLLM([
      toolCallStep([{ id: 'tc-1', name: 'followup_tool', arguments: {} }]),
      finalStep('all done'),
    ]);
    const feature = new InjectFeature('wo29-tool-step', { tools });
    host = await assembleHost(store, threadId, feature, llm, { injectPendingInputs: true });

    try {
      await host.acceptInput('开始任务', { inputId: 'u1' });
      const outcome = await host.runInput('u1');

      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.response).toBe('all done');
      expect(outcome.steps).toBe(2);
      expect(outcome.consumedInputIds).toEqual(['u2']);
      expect(outcome.consumedSourceRefs).toEqual(['req-2']);

      // 第二次模型请求：用户消息出现在工具结果之后。
      expect(llm.requests).toHaveLength(2);
      const secondMessages = llm.requests[1]!.messages;
      const toolIndex = secondMessages.findIndex((message) => message.role === 'tool');
      const injectedIndex = secondMessages.findIndex(
        (message) => message.role === 'user' && message.content === '顺便把 X 也改了',
      );
      expect(toolIndex).toBeGreaterThanOrEqual(0);
      expect(injectedIndex).toBeGreaterThan(toolIndex);

      // 账本：input.consumed 带 consumedByInputId，块位于工具块之后，不再 pending。
      const prefix = await store.readCommittedPrefix(threadId);
      const facts = factsOf(prefix);
      const consumed = facts.consumed('u2');
      expect(consumed).toHaveLength(1);
      expect(consumed[0]!.payload).toMatchObject({
        inputId: 'u2',
        sessionId: 's0',
        consumedByInputId: 'u1',
      });
      const blocks = projectContextBlocks(prefix).blocks;
      const toolBlock = blocks.find((block) => block.message.role === 'tool');
      const injectedBlock = blocks.find((block) => block.blockId === 'input:u2');
      expect(toolBlock).toBeDefined();
      expect(injectedBlock).toBeDefined();
      expect(injectedBlock!.message.role).toBe('user');
      expect(injectedBlock!.message.content).toBe('顺便把 X 也改了');
      const toolCommit = prefix.find(
        (fact) =>
          fact.kind === 'block.committed'
          && (fact.payload as { blockId?: string }).blockId === toolBlock!.blockId,
      );
      expect(facts.block('input:u2')!.position).toBeGreaterThan(toolCommit!.position);
      const projection = await store.readProjection(threadId);
      expect(projection.pendingInputIds).not.toContain('u2');
    } finally {
      await host.dispose();
    }
  });

  it('步边界注入消费发出 inputs.changed(consumed) 通知，顺序在注入事实提交之后、下一次 llm.requesting 之前', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'wo29-inject-inputs-changed';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    let host!: ThreadHost;
    const tools: Tool[] = [
      createTool({
        name: 'followup_tool',
        description: 'accepts a user follow-up while running',
        execute: async () => {
          const accepted = await host.acceptInput('顺便把 X 也改了', {
            inputId: 'u2',
            metadata: { sourceRef: 'req-2' },
          });
          expect(accepted.status).toBe('accepted');
          // 通知节流窗口 100ms（state 类）：等过窗口，保证第二步 llm.requesting
          // 不被节流丢弃，才能断言注入消费帧先于它到达。
          await new Promise((resolve) => setTimeout(resolve, 120));
          return 'tool done';
        },
      }),
    ];
    const llm = new RecordingLLM([
      toolCallStep([{ id: 'tc-1', name: 'followup_tool', arguments: {} }]),
      finalStep('all done'),
    ]);
    const feature = new InjectFeature('wo29-inject-inputs-changed', { tools });
    const notifications: Notification[] = [];
    host = await assembleHost(store, threadId, feature, llm, {
      injectPendingInputs: true,
      observer: {
        onNotification: (notification) => {
          notifications.push(notification);
        },
      },
    });

    try {
      await host.acceptInput('开始任务', { inputId: 'u1' });
      const outcome = await host.runInput('u1');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.consumedInputIds).toEqual(['u2']);

      // 账本输入集合变化：accepted 与 consumed 成对；注入消费（u2）与回合开始消费（u1）
      // 同序发帧，前端排队气泡据此清理。
      const changes = notifications
        .filter((notification) => notification.type === 'inputs.changed')
        .map((notification) => notification.data);
      expect(changes).toEqual([
        { change: 'accepted', inputId: 'u1' },
        { change: 'consumed', inputId: 'u1' },
        { change: 'accepted', inputId: 'u2' },
        { change: 'consumed', inputId: 'u2' },
      ]);

      const consumedU2Index = notifications.findIndex(
        (notification) =>
          notification.type === 'inputs.changed'
          && (notification.data as { change?: string; inputId?: string }).change === 'consumed'
          && (notification.data as { inputId?: string }).inputId === 'u2',
      );
      const requestingIndexes = notifications
        .map((notification, index) => (notification.type === 'llm.requesting' ? index : -1))
        .filter((index) => index >= 0);
      const callFinishIndex = notifications.findIndex(
        (notification) => notification.type === 'call.finish',
      );
      expect(consumedU2Index).toBeGreaterThanOrEqual(0);
      expect(requestingIndexes).toHaveLength(2);
      expect(consumedU2Index).toBeLessThan(requestingIndexes[1]!);
      expect(callFinishIndex).toBeGreaterThan(consumedU2Index);
    } finally {
      await host.dispose();
    }
  });

  it('reminder 落带 source 的 system 消息而不是 user 消息，sourceRef 进入 outcome', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'wo29-tool-step-reminder';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    let host!: ThreadHost;
    const tools: Tool[] = [
      createTool({
        name: 'wakeup_tool',
        description: 'delivers a background reminder while running',
        execute: async () => {
          const accepted = await host.acceptInput('后台任务完成', {
            inputId: 'wakeup:shell-evt-1',
            turnKind: 'reminder',
            metadata: {
              source: 'shell',
              shell: { taskId: 'bg-1', taskIds: ['bg-1'] },
              sourceRef: 'shell-evt-1',
            },
          });
          expect(accepted.status).toBe('accepted');
          return 'tool done';
        },
      }),
    ];
    const llm = new RecordingLLM([
      toolCallStep([{ id: 'tc-1', name: 'wakeup_tool', arguments: {} }]),
      finalStep('handled reminder'),
    ]);
    const feature = new InjectFeature('wo29-reminder', { tools });
    host = await assembleHost(store, threadId, feature, llm, { injectPendingInputs: true });

    try {
      await host.acceptInput('跑后台任务', { inputId: 'u1' });
      const outcome = await host.runInput('u1');

      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.consumedInputIds).toEqual(['wakeup:shell-evt-1']);
      expect(outcome.consumedSourceRefs).toEqual(['shell-evt-1']);

      const secondMessages = llm.requests[1]!.messages;
      const reminderIndex = secondMessages.findIndex(
        (message) => message.role === 'system' && message.content === '后台任务完成',
      );
      expect(reminderIndex).toBeGreaterThanOrEqual(0);
      expect((secondMessages[reminderIndex] as { source?: string }).source).toBe('shell');
      expect(
        secondMessages.some(
          (message) => message.role === 'user' && message.content === '后台任务完成',
        ),
      ).toBe(false);

      const prefix = await store.readCommittedPrefix(threadId);
      const block = factsOf(prefix).block('input:wakeup:shell-evt-1');
      expect(block).toBeDefined();
      expect(block!.payload).toMatchObject({
        blockId: 'input:wakeup:shell-evt-1',
        kind: 'system',
        message: { role: 'system', source: 'shell', content: '后台任务完成' },
      });
    } finally {
      await host.dispose();
    }
  });

  it('成功收尾前到达的输入不结束回合，继续同一回合的下一次模型请求', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'wo29-finish-boundary';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    let host!: ThreadHost;
    const llm = new RecordingLLM([
      async (): Promise<LLMResponse> => {
        const accepted = await host.acceptInput('收尾前追加', {
          inputId: 'u2',
          metadata: { sourceRef: 'req-finish' },
        });
        expect(accepted.status).toBe('accepted');
        return { content: 'first reply', stopReason: 'stop' };
      },
      finalStep('second reply'),
    ]);
    const feature = new InjectFeature('wo29-finish');
    host = await assembleHost(store, threadId, feature, llm, { injectPendingInputs: true });

    try {
      await host.acceptInput('先回答这个', { inputId: 'u1' });
      const outcome = await host.runInput('u1');

      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.response).toBe('second reply');
      expect(outcome.consumedInputIds).toEqual(['u2']);
      expect(outcome.consumedSourceRefs).toEqual(['req-finish']);
      expect(llm.requests).toHaveLength(2);
      const secondMessages = llm.requests[1]!.messages;
      const assistantIndex = secondMessages.findIndex(
        (message) => message.role === 'assistant' && message.content === 'first reply',
      );
      const injectedIndex = secondMessages.findIndex(
        (message) => message.role === 'user' && message.content === '收尾前追加',
      );
      expect(assistantIndex).toBeGreaterThanOrEqual(0);
      expect(injectedIndex).toBeGreaterThan(assistantIndex);
    } finally {
      await host.dispose();
    }
  });

  it('默认开启：不传 injectPendingInputs 时，忙时追加输入进入当前回合', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'wo29-default-on';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    let host!: ThreadHost;
    const tools: Tool[] = [
      createTool({
        name: 'followup_tool',
        description: 'accepts a user follow-up while running',
        execute: async () => {
          const accepted = await host.acceptInput('下一轮再说', {
            inputId: 'u2',
            metadata: { sourceRef: 'req-later' },
          });
          expect(accepted.status).toBe('accepted');
          return 'tool done';
        },
      }),
    ];
    const llm = new RecordingLLM([
      toolCallStep([{ id: 'tc-1', name: 'followup_tool', arguments: {} }]),
      finalStep('first turn done'),
    ]);
    const feature = new InjectFeature('wo29-default-on', { tools });
    host = await assembleHost(store, threadId, feature, llm);

    try {
      await host.acceptInput('开始任务', { inputId: 'u1' });
      const outcome = await host.runInput('u1');

      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.response).toBe('first turn done');
      expect(outcome.consumedInputIds).toEqual(['u2']);
      expect(outcome.consumedSourceRefs).toEqual(['req-later']);
      expect(llm.requests).toHaveLength(2);
      expect(
        llm.requests[1]!.messages.some(
          (message) => message.role === 'user' && message.content === '下一轮再说',
        ),
      ).toBe(true);
      const projection = await store.readProjection(threadId);
      expect(projection.pendingInputIds).not.toContain('u2');
    } finally {
      await host.dispose();
    }
  });

  it('显式启用（injectPendingInputs: true）：行为与默认开启一致', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'wo29-explicit-on';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    let host!: ThreadHost;
    const tools: Tool[] = [
      createTool({
        name: 'followup_tool',
        description: 'accepts a user follow-up while running',
        execute: async () => {
          const accepted = await host.acceptInput('显式开启追加', {
            inputId: 'u2',
            metadata: { sourceRef: 'req-explicit-on' },
          });
          expect(accepted.status).toBe('accepted');
          return 'tool done';
        },
      }),
    ];
    const llm = new RecordingLLM([
      toolCallStep([{ id: 'tc-1', name: 'followup_tool', arguments: {} }]),
      finalStep('explicit on done'),
    ]);
    const feature = new InjectFeature('wo29-explicit-on', { tools });
    host = await assembleHost(store, threadId, feature, llm, { injectPendingInputs: true });

    try {
      await host.acceptInput('开始任务', { inputId: 'u1' });
      const outcome = await host.runInput('u1');

      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.response).toBe('explicit on done');
      expect(outcome.consumedInputIds).toEqual(['u2']);
      expect(outcome.consumedSourceRefs).toEqual(['req-explicit-on']);
      expect(llm.requests).toHaveLength(2);
      expect(
        llm.requests[1]!.messages.some(
          (message) => message.role === 'user' && message.content === '显式开启追加',
        ),
      ).toBe(true);
    } finally {
      await host.dispose();
    }
  });

  it('显式关闭（injectPendingInputs: false）：pending 输入不进入当前回合，保持 pending 由下一轮消费', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'wo29-explicit-off';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    let host!: ThreadHost;
    const tools: Tool[] = [
      createTool({
        name: 'followup_tool',
        description: 'accepts a user follow-up while running',
        execute: async () => {
          const accepted = await host.acceptInput('下一轮再说', {
            inputId: 'u2',
            metadata: { sourceRef: 'req-later' },
          });
          expect(accepted.status).toBe('accepted');
          return 'tool done';
        },
      }),
    ];
    const llm = new RecordingLLM([
      toolCallStep([{ id: 'tc-1', name: 'followup_tool', arguments: {} }]),
      finalStep('first turn done'),
      finalStep('second turn done'),
    ]);
    const feature = new InjectFeature('wo29-off', { tools });
    host = await assembleHost(store, threadId, feature, llm, { injectPendingInputs: false });

    try {
      await host.acceptInput('开始任务', { inputId: 'u1' });
      const outcome = await host.runInput('u1');

      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.response).toBe('first turn done');
      expect(outcome.consumedInputIds).toBeUndefined();
      expect(outcome.consumedSourceRefs).toBeUndefined();
      expect(
        llm.requests[1]!.messages.some(
          (message) => message.content === '下一轮再说',
        ),
      ).toBe(false);
      let projection = await store.readProjection(threadId);
      expect(projection.pendingInputIds).toContain('u2');

      const second = await host.runInput('u2');
      expect(second.status, JSON.stringify(second.error)).toBe('completed');
      expect(second.response).toBe('second turn done');
      expect(llm.requests[2]!.messages.some(
        (message) => message.role === 'user' && message.content === '下一轮再说',
      )).toBe(true);
      projection = await store.readProjection(threadId);
      expect(projection.pendingInputIds).not.toContain('u2');
    } finally {
      await host.dispose();
    }
  });

  it('取消/中断时不注入：已消费的保留，未消费的仍 pending', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'wo29-cancel';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const controller = new AbortController();
    let host!: ThreadHost;
    const tools: Tool[] = [
      createTool({
        name: 'abort_tool',
        description: 'accepts an input then aborts the run',
        execute: async () => {
          await host.acceptInput('中断时追加', { inputId: 'u2' });
          controller.abort();
          return 'aborted';
        },
      }),
    ];
    const llm = new RecordingLLM([
      toolCallStep([{ id: 'tc-1', name: 'abort_tool', arguments: {} }]),
      finalStep('must not be called'),
    ]);
    const feature = new InjectFeature('wo29-cancel', { tools });
    host = await assembleHost(store, threadId, feature, llm, { injectPendingInputs: true });

    try {
      await host.acceptInput('会被中断的任务', { inputId: 'u1' });
      const outcome = await host.runInput('u1', { signal: controller.signal });

      expect(outcome.status).toBe('cancelled');
      expect(outcome.consumedInputIds).toBeUndefined();
      expect(llm.requests).toHaveLength(1);
      const prefix = await store.readCommittedPrefix(threadId);
      expect(factsOf(prefix).block('input:u2')).toBeUndefined();
      expect(factsOf(prefix).consumed('u2')).toHaveLength(0);
      const projection = await store.readProjection(threadId);
      expect(projection.pendingInputIds).toContain('u2');
    } finally {
      await host.dispose();
    }
  });

  it('PreCallStart Deny：被拒候选保持 pending，不阻塞后续候选注入', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'wo29-admission';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    let host!: ThreadHost;
    const tools: Tool[] = [
      createTool({
        name: 'multi_accept_tool',
        description: 'accepts one blocked and one allowed input',
        execute: async () => {
          await host.acceptInput('blocked input', { inputId: 'u2' });
          await host.acceptInput('allowed input', {
            inputId: 'u3',
            metadata: { sourceRef: 'req-3' },
          });
          return 'tool done';
        },
      }),
    ];
    const llm = new RecordingLLM([
      toolCallStep([{ id: 'tc-1', name: 'multi_accept_tool', arguments: {} }]),
      finalStep('done with allowed'),
    ]);
    const feature = new InjectFeature('wo29-admission', {
      tools,
      deny: (ctx) => ctx.input.includes('blocked'),
    });
    host = await assembleHost(store, threadId, feature, llm, { injectPendingInputs: true });

    try {
      await host.acceptInput('开始任务', { inputId: 'u1' });
      const outcome = await host.runInput('u1');

      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.consumedInputIds).toEqual(['u3']);
      expect(outcome.consumedSourceRefs).toEqual(['req-3']);
      const secondMessages = llm.requests[1]!.messages;
      expect(secondMessages.some((message) => message.content === 'allowed input')).toBe(true);
      expect(secondMessages.some((message) => message.content === 'blocked input')).toBe(false);
      const projection = await store.readProjection(threadId);
      expect(projection.pendingInputIds).toContain('u2');
      expect(projection.pendingInputIds).not.toContain('u3');
    } finally {
      await host.dispose();
    }
  });

  it('shouldInjectPendingInput 过滤：返回 false 的候选保持 pending，其余候选照常注入', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'wo29-predicate';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    let host!: ThreadHost;
    const tools: Tool[] = [
      createTool({
        name: 'accept_two_tools',
        description: 'accepts a foreign-scope input and a local one',
        execute: async () => {
          await host.acceptInput('他作用域残留唤醒', {
            inputId: 'u2',
            turnKind: 'reminder',
            metadata: { source: 'shell', workScope: 'exec-other', sourceRef: 'ref-other' },
          });
          await host.acceptInput('本作用域追加', {
            inputId: 'u3',
            metadata: { workScope: 'exec-local', sourceRef: 'ref-local' },
          });
          return 'tool done';
        },
      }),
    ];
    const llm = new RecordingLLM([
      toolCallStep([{ id: 'tc-1', name: 'accept_two_tools', arguments: {} }]),
      finalStep('predicate done'),
    ]);
    const feature = new InjectFeature('wo29-predicate', { tools });
    host = await assembleHost(store, threadId, feature, llm, {
      injectPendingInputs: true,
      shouldInjectPendingInput: (input) => input.metadata?.workScope === 'exec-local',
    });

    try {
      await host.acceptInput('开始任务', { inputId: 'u1' });
      const outcome = await host.runInput('u1');

      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.consumedInputIds).toEqual(['u3']);
      expect(outcome.consumedSourceRefs).toEqual(['ref-local']);
      const secondMessages = llm.requests[1]!.messages;
      expect(secondMessages.some((message) => message.content === '本作用域追加')).toBe(true);
      expect(secondMessages.some((message) => message.content === '他作用域残留唤醒')).toBe(false);
      const projection = await store.readProjection(threadId);
      expect(projection.pendingInputIds).toContain('u2');
      expect(projection.pendingInputIds).not.toContain('u3');
    } finally {
      await host.dispose();
    }
  });

  it('resume 候选消费即弃：不落块、不进 consumedSourceRefs，仍记 consumedInputIds', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'wo29-resume-drop';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    let host!: ThreadHost;
    const tools: Tool[] = [
      createTool({
        name: 'accept_resume_tool',
        description: 'accepts a busy resume item and a user follow-up',
        execute: async () => {
          await host.acceptInput('', {
            inputId: 'r-busy',
            turnKind: 'resume',
            metadata: { rootInputId: 'u1', source: 'api-retry', sourceRef: 'resume-ref' },
          });
          await host.acceptInput('跟随输入', {
            inputId: 'u3',
            metadata: { sourceRef: 'req-3' },
          });
          return 'tool done';
        },
      }),
    ];
    const llm = new RecordingLLM([
      toolCallStep([{ id: 'tc-1', name: 'accept_resume_tool', arguments: {} }]),
      finalStep('done'),
    ]);
    const feature = new InjectFeature('wo29-resume', { tools });
    const notifications: Notification[] = [];
    host = await assembleHost(store, threadId, feature, llm, {
      injectPendingInputs: true,
      observer: {
        onNotification: (notification) => {
          notifications.push(notification);
        },
      },
    });

    try {
      await host.acceptInput('开始任务', { inputId: 'u1' });
      const outcome = await host.runInput('u1');

      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.consumedInputIds).toEqual(['r-busy', 'u3']);
      expect(outcome.consumedSourceRefs).toEqual(['req-3']);
      // resume 类（消费即弃）走同一注入循环，同样发 inputs.changed(consumed) 帧。
      expect(
        notifications
          .filter((notification) => notification.type === 'inputs.changed')
          .map((notification) => notification.data),
      ).toEqual([
        { change: 'accepted', inputId: 'u1' },
        { change: 'consumed', inputId: 'u1' },
        { change: 'accepted', inputId: 'r-busy' },
        { change: 'accepted', inputId: 'u3' },
        { change: 'consumed', inputId: 'r-busy' },
        { change: 'consumed', inputId: 'u3' },
      ]);
      const prefix = await store.readCommittedPrefix(threadId);
      expect(factsOf(prefix).consumed('r-busy')).toHaveLength(1);
      expect(factsOf(prefix).block('input:r-busy')).toBeUndefined();
      expect(factsOf(prefix).block('input:u3')).toBeDefined();
      const secondMessages = llm.requests[1]!.messages;
      expect(secondMessages.some((message) => message.role === 'user' && message.content === '跟随输入')).toBe(true);
      expect(secondMessages.some((message) => message.role === 'user' && message.content === '')).toBe(false);
      const projection = await store.readProjection(threadId);
      expect(projection.pendingInputIds).toEqual([]);
    } finally {
      await host.dispose();
    }
  });

  it('W37-R3 模型错误后按与 BasicAgent 驱动同语义的 drain 注入并继续同一 call', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'wo29-error-inject';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    let host!: ThreadHost;
    const llm = new RecordingLLM([
      async () => {
        const accepted = await host.acceptInput('模型报错后追加', {
          inputId: 'u2',
          metadata: { sourceRef: 'err-ref' },
        });
        expect(accepted.status).toBe('accepted');
        throw new Error('upstream model failed');
      },
      finalStep('recovered after error'),
    ]);
    const feature = new InjectFeature('wo29-error-inject');
    host = await assembleHost(store, threadId, feature, llm, { injectPendingInputs: true });

    try {
      await host.acceptInput('先跑任务', { inputId: 'u1' });
      const outcome = await host.runInput('u1');

      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.response).toBe('recovered after error');
      expect(outcome.consumedInputIds).toEqual(['u2']);
      expect(outcome.consumedSourceRefs).toEqual(['err-ref']);
      expect(llm.requests).toHaveLength(2);
      const secondMessages = llm.requests[1]!.messages;
      expect(
        secondMessages.some(
          (message) => message.role === 'user' && message.content === '模型报错后追加',
        ),
      ).toBe(true);
      const prefix = await store.readCommittedPrefix(threadId);
      expect(factsOf(prefix).consumed('u2')[0]!.payload).toMatchObject({
        inputId: 'u2',
        consumedByInputId: 'u1',
      });
      expect(factsOf(prefix).block('input:u2')).toBeDefined();
    } finally {
      await host.dispose();
    }
  });

  it('W37-R3 无正文截断后按与 BasicAgent 驱动同语义的 drain 注入并继续同一 call', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'wo29-truncated-empty-inject';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    let host!: ThreadHost;
    const llm = new RecordingLLM([
      async () => {
        await host.acceptInput('截断后追加', {
          inputId: 'u2',
          metadata: { sourceRef: 'trunc-ref' },
        });
        return { content: '', reasoning: 'thought only', stopReason: 'length' };
      },
      finalStep('recovered after truncation'),
    ]);
    const feature = new InjectFeature('wo29-truncated-empty-inject');
    host = await assembleHost(store, threadId, feature, llm, { injectPendingInputs: true });

    try {
      await host.acceptInput('先跑任务', { inputId: 'u1' });
      const outcome = await host.runInput('u1');

      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.response).toBe('recovered after truncation');
      expect(outcome.consumedInputIds).toEqual(['u2']);
      expect(outcome.consumedSourceRefs).toEqual(['trunc-ref']);
      expect(llm.requests).toHaveLength(2);
      expect(
        llm.requests[1]!.messages.some(
          (message) => message.role === 'user' && message.content === '截断后追加',
        ),
      ).toBe(true);
    } finally {
      await host.dispose();
    }
  });

  it('W37-R3 长度截断未继续后按与 BasicAgent 驱动同语义的 drain 注入并继续同一 call', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'wo29-truncated-body-inject';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    let host!: ThreadHost;
    const llm = new RecordingLLM([
      async () => {
        await host.acceptInput('正文截断后追加', {
          inputId: 'u2',
          metadata: { sourceRef: 'trunc-body-ref' },
        });
        return { content: 'partial body', stopReason: 'length' };
      },
      finalStep('recovered after truncated body'),
    ]);
    const feature = new InjectFeature('wo29-truncated-body-inject');
    host = await assembleHost(store, threadId, feature, llm, { injectPendingInputs: true });

    try {
      await host.acceptInput('先写正文', { inputId: 'u1' });
      const outcome = await host.runInput('u1');

      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.response).toBe('recovered after truncated body');
      expect(outcome.consumedInputIds).toEqual(['u2']);
      expect(outcome.consumedSourceRefs).toEqual(['trunc-body-ref']);
      expect(llm.requests).toHaveLength(2);
      const secondMessages = llm.requests[1]!.messages;
      const assistantIndex = secondMessages.findIndex(
        (message) => message.role === 'assistant' && message.content === 'partial body',
      );
      const injectedIndex = secondMessages.findIndex(
        (message) => message.role === 'user' && message.content === '正文截断后追加',
      );
      expect(assistantIndex).toBeGreaterThanOrEqual(0);
      expect(injectedIndex).toBeGreaterThan(assistantIndex);
    } finally {
      await host.dispose();
    }
  });

  it('W37-R3 错误 + 取消/中断：不注入，未消费输入保持 pending', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'wo29-error-abort';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const controller = new AbortController();
    let host!: ThreadHost;
    const llm = new RecordingLLM([
      async () => {
        await host.acceptInput('中断时追加', { inputId: 'u2' });
        controller.abort();
        throw new Error('model failed after abort');
      },
      finalStep('must not be called'),
    ]);
    const feature = new InjectFeature('wo29-error-abort');
    host = await assembleHost(store, threadId, feature, llm, { injectPendingInputs: true });

    try {
      await host.acceptInput('会被中断的任务', { inputId: 'u1' });
      const outcome = await host.runInput('u1', { signal: controller.signal });

      expect(outcome.status).toBe('cancelled');
      expect(outcome.consumedInputIds).toBeUndefined();
      expect(llm.requests).toHaveLength(1);
      const prefix = await store.readCommittedPrefix(threadId);
      expect(factsOf(prefix).block('input:u2')).toBeUndefined();
      expect(factsOf(prefix).consumed('u2')).toHaveLength(0);
      const projection = await store.readProjection(threadId);
      expect(projection.pendingInputIds).toContain('u2');
    } finally {
      await host.dispose();
    }
  });
});
