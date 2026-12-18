/**
 * TodoFeature onCallStart 的注入条件
 *
 * 任务计划简报只在用户输入开启的 call 注入。判定依据是输入身份 turnKind
 * （ADR-0019 阶段 1 对 shell 唤醒的豁免由此推广到全部非用户输入）：
 * - reminder（后台汇报唤醒）自带全部信息，唤醒的 call 不该被催促；
 * - resume（空消息续跑，如网络错误后的重试段）没有新的用户消息，上一份
 *   计划仍在上下文里，重复注入同一份只是噪声。
 */

import { describe, it, expect } from 'vitest';
import { TodoFeature } from '../index.js';
import { Agent } from '../../../core/agent.js';
import { Context } from '../../../core/context.js';
import { classifyAndWrapError } from '../../../core/api-errors.js';
import type { CallStartContext } from '../../../core/lifecycle.js';
import type { LLMClient, LLMResponse, Message, Tool } from '../../../core/types.js';

function makeCtx(overrides: Partial<CallStartContext> = {}): CallStartContext {
  const context = new Context();
  // 非首轮：上下文中已有对话历史（首调不注入的语义由状态条件判定）
  context.addUserMessage('上一轮用户输入', 0);
  return {
    input: '继续',
    context,
    ...overrides,
  } as CallStartContext;
}

function planCount(context: Context): number {
  return context.getAll().filter(
    message => message.role === 'system' && String(message.content).includes('[当前任务计划]'),
  ).length;
}

describe('TodoFeature onCallStart：任务计划只在用户输入时注入', () => {
  it('turnKind=user 时注入简报', async () => {
    const feature = new TodoFeature();
    feature.createTask('任务A', '完成构建');

    const ctx = makeCtx({ input: '修一下构建', turnKind: 'user' });
    await feature.onCallStart(ctx);

    expect(planCount(ctx.context)).toBe(1);
  });

  it('turnKind 缺席（旧宿主手工构造上下文）按用户输入注入', async () => {
    const feature = new TodoFeature();
    feature.createTask('任务A', '完成构建');

    const ctx = makeCtx();
    await feature.onCallStart(ctx);

    expect(planCount(ctx.context)).toBe(1);
  });

  it('用户输入携带其他来源的 metadata 时照常注入', async () => {
    const feature = new TodoFeature();
    feature.createTask('任务A', '完成构建');

    const ctx = makeCtx({ turnKind: 'user', metadata: { dispatch: { threadId: 't-1' } } });
    await feature.onCallStart(ctx);

    expect(planCount(ctx.context)).toBe(1);
  });

  it('turnKind=reminder 时不注入（后台汇报唤醒的 call 不被催促）', async () => {
    const feature = new TodoFeature();
    feature.createTask('任务A', '完成构建');

    const ctx = makeCtx({
      input: '[后台任务 bg-1 运行中]',
      turnKind: 'reminder',
      metadata: { shell: { taskId: 'bg-1' } },
    });
    await feature.onCallStart(ctx);

    expect(planCount(ctx.context)).toBe(0);
  });

  it('非 shell 来源的 reminder 同样不注入（不按 metadata 命名空间逐个枚举）', async () => {
    const feature = new TodoFeature();
    feature.createTask('任务A', '完成构建');

    const ctx = makeCtx({ turnKind: 'reminder', metadata: { dispatch: { threadId: 't-1' } } });
    await feature.onCallStart(ctx);

    expect(planCount(ctx.context)).toBe(0);
  });

  it('turnKind=resume 时不注入（网络错误重试段不重复同一份计划）', async () => {
    const feature = new TodoFeature();
    feature.createTask('任务A', '完成构建');

    // 重试预算内的每一段都是一个 resume call，全都不该注入
    for (let attempt = 0; attempt < 3; attempt++) {
      const ctx = makeCtx({ input: '', turnKind: 'resume' });
      await feature.onCallStart(ctx);
      expect(planCount(ctx.context)).toBe(0);
    }
  });

  it('跳过注入的 call 照常重置提醒周期', async () => {
    const feature = new TodoFeature();
    feature.createTask('任务A', '完成构建');
    (feature as any).consecutiveNoTodoTurns = 12;
    (feature as any).reminderCount = 2;

    await feature.onCallStart(makeCtx({ turnKind: 'reminder' }));

    expect((feature as any).consecutiveNoTodoTurns).toBe(0);
    expect((feature as any).reminderCount).toBe(0);
  });
});

describe('TodoFeature 在真实 Agent 上的注入次数', () => {
  class ScriptedLLM implements LLMClient {
    constructor(private script: Array<() => Promise<LLMResponse>>) {}

    async chat(_messages: Message[], _tools: Tool[]): Promise<LLMResponse> {
      const step = this.script.shift();
      return step ? step() : Promise.resolve({ content: 'done' });
    }
  }

  it('用户输入各注入一次；网络错误失败后的 resume 重试段不再注入', async () => {
    const llm = new ScriptedLLM([
      async () => ({ content: '第一次' }),
      async () => ({ content: '第二次' }),
      async () => { throw classifyAndWrapError(new Error('fetch failed')); },
      async () => ({ content: '重试成功' }),
      async () => ({ content: '再次重试成功' }),
    ]);
    const agent = new Agent({ llm, maxTurns: 1 });
    const todo = new TodoFeature();
    agent.use(todo as any);
    todo.createTask('任务A', '完成构建');

    await agent.onCall('第一轮'); // 首轮已有任务（例如接续恢复）：注入一次
    await agent.onCall('第二轮'); // 用户输入：注入一次
    await agent.onCall('第三轮'); // 用户输入：注入一次，随后模型请求因网络错误失败
    expect(agent.getLastCallOutcome()).toMatchObject({
      status: 'failed',
      error: { category: 'connection_error', retryable: true },
    });

    // 宿主的重试策略（Claw CallArbiter + force-continuation）以空消息 resume
    // 段续跑同一份转录；修复前每段都会再注入一份任务计划
    await agent.onCallDetailed('', [], [], undefined, { kind: 'resume' });
    await agent.onCallDetailed('', [], [], undefined, { kind: 'resume' });

    expect(planCount(agent.getContext())).toBe(3);
  });
});
