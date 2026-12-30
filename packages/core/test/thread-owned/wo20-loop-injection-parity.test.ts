/**
 * WO-20 双驱动差分：BasicAgent 驱动 / ThreadHost 驱动的注入触发点、注入协议与终态映射对等（A 类）。
 *
 * 同一 `ScriptedLLM` 场景脚本分别驱动：
 * - BasicAgent 驱动：`BasicAgentParityDriver`（排队输入经 Viewer HTTP fetch 替身投递）；
 * - ThreadHost 驱动：`assembleThreadHost`（排队输入经 `acceptInput` 投递）。
 *
 * 场景与前置调查差异矩阵（coder/session-1798636571411-0e8390）行号对照：
 * - #17 hook end 后的队列检查；
 * - #18 StepFinish continue 步边界注入；
 * - #19 自然完成前队列检查；
 * - #20 错误完成前注入（W37-R3）；
 * - #21 工具步结束队列检查；
 * - #22 中断/取消路径不注入；
 * - #31 resume 消费即弃（不落消息）；
 * - #33 reminder / user 注入形态；
 * - #34 注入项 sourceRef 累积；
 * - #38 pendingWakeups → suspended 映射；
 * - #40 预算耗尽 → limit_reached；
 * - #39 StepFinish 上下文 hasActiveSubAgents / hasPendingMessages（两侧均取自 subagent Feature 池）。
 *
 * 驱动固有差异（既有 wo20-observation-parity.test.ts:7-29 登记，本文件按需只断言相关通道）：
 * 正常完成 BasicAgent 驱动 outcome 不带 model、ThreadHost 驱动带 providerStopReason；
 * ThreadHost observer 额外有 llm.requesting；托管 segment 收尾多一条 processing 快照；
 * 错误消息是否落 assistant 块（#25）；取消 response 文案与 steps 口径（wo20 #6）。
 */

import { describe, expect, it } from 'vitest';

import { Decision, type LLMResponse, type Message } from '../../src/index.js';
import { createTool } from '../../src/core/tool.js';
import {
  LoopParityFeature,
  ScriptedLLM,
  comparableOutcomeFields,
  firstRequestIndexContaining,
  normalizeSessionEvent,
  requestOutlines,
  runParityScenario,
  type ParityInjectionItem,
  type ParitySideContext,
} from './wo20-parity-harness.js';

function enqueueTool(
  name: string,
  ctx: ParitySideContext,
  items: readonly ParityInjectionItem[],
) {
  return createTool({
    name,
    description: 'enqueue queued inputs while tool executes',
    execute: async () => {
      for (const item of items) {
        await ctx.inject(item);
      }
      return 'enqueued';
    },
  });
}

function normalizedEvents(events: Parameters<typeof normalizeSessionEvent>[0][]): unknown[] {
  return events.map((event) => normalizeSessionEvent(event));
}

describe('WO-20 loop convergence parity (A: injection triggers & protocol)', () => {
  it('matrix #18: StepFinish continue 分支步边界注入两侧一致', async () => {
    const result = await runParityScenario({
      name: 'wo20-a18-continue',
      prompt: 'start continue scenario',
      maxSteps: 3,
      makeFeature: () =>
        new LoopParityFeature({
          stepFinish: (ctx) =>
            ctx.step === 0 && ctx.toolCallsCount === 0 ? Decision.Approve : Decision.Continue,
        }),
      makeLlm: (_side, ctx) =>
        new ScriptedLLM([
          async () => {
            await ctx.inject({ text: 'queued-in-continue', sourceRef: 'ref-continue' });
            return { content: 'step-0', stopReason: 'end_turn' };
          },
          () => ({ content: 'step-1-final', stopReason: 'end_turn' }),
        ]),
    });

    expect(result.basicAgent.error).toBeUndefined();
    expect(result.host.error).toBeUndefined();
    expect((result.basicAgent.llm as ScriptedLLM).requests).toHaveLength(2);
    expect((result.host.llm as ScriptedLLM).requests).toHaveLength(2);
    // 注入发生在 continue 分支：下一步模型请求才可见。
    expect(firstRequestIndexContaining(result.basicAgent.llm, 'queued-in-continue')).toBe(1);
    expect(firstRequestIndexContaining(result.host.llm, 'queued-in-continue')).toBe(1);
    expect(requestOutlines(result.host.llm)).toEqual(requestOutlines(result.basicAgent.llm));
    expect(normalizedEvents(result.host.sessionEvents)).toEqual(
      normalizedEvents(result.basicAgent.sessionEvents),
    );
    expect(comparableOutcomeFields(result.host.outcome)).toEqual(
      comparableOutcomeFields(result.basicAgent.outcome),
    );
    expect(result.basicAgent.outcome).toMatchObject({
      status: 'completed',
      reason: 'completed',
      response: 'step-1-final',
      steps: 2,
      consumedSourceRefs: ['ref-continue'],
    });
    expect(result.host.outcome).toMatchObject({
      status: 'completed',
      reason: 'completed',
      response: 'step-1-final',
      steps: 2,
      consumedSourceRefs: ['ref-continue'],
    });
  });

  it('matrix #19: 自然完成前队列检查两侧一致（继续同一 call）', async () => {
    const result = await runParityScenario({
      name: 'wo20-a19-natural-finish',
      prompt: 'start natural finish scenario',
      maxSteps: 3,
      makeFeature: () => new LoopParityFeature(),
      makeLlm: (_side, ctx) =>
        new ScriptedLLM([
          async () => {
            await ctx.inject({ text: 'queued-before-natural-finish', sourceRef: 'ref-natural' });
            return { content: 'first-answer', stopReason: 'end_turn' };
          },
          () => ({ content: 'second-answer', stopReason: 'end_turn' }),
        ]),
    });

    expect(result.basicAgent.error).toBeUndefined();
    expect(result.host.error).toBeUndefined();
    expect((result.basicAgent.llm as ScriptedLLM).requests).toHaveLength(2);
    expect((result.host.llm as ScriptedLLM).requests).toHaveLength(2);
    expect(firstRequestIndexContaining(result.basicAgent.llm, 'queued-before-natural-finish')).toBe(1);
    expect(firstRequestIndexContaining(result.host.llm, 'queued-before-natural-finish')).toBe(1);
    expect(requestOutlines(result.host.llm)).toEqual(requestOutlines(result.basicAgent.llm));
    expect(normalizedEvents(result.host.sessionEvents)).toEqual(
      normalizedEvents(result.basicAgent.sessionEvents),
    );
    expect(comparableOutcomeFields(result.host.outcome)).toEqual(
      comparableOutcomeFields(result.basicAgent.outcome),
    );
    expect(result.basicAgent.outcome).toMatchObject({
      status: 'completed',
      reason: 'completed',
      response: 'second-answer',
      steps: 2,
      consumedSourceRefs: ['ref-natural'],
    });
    expect(result.host.outcome).toMatchObject({
      status: 'completed',
      reason: 'completed',
      response: 'second-answer',
      steps: 2,
      consumedSourceRefs: ['ref-natural'],
    });
  });

  it('matrix #17: hook end 后的队列检查两侧一致（撤销完成并继续同一 call）', async () => {
    const result = await runParityScenario({
      name: 'wo20-a17-hook-end',
      prompt: 'start hook end scenario',
      maxSteps: 3,
      makeFeature: (_side, ctx) =>
        new LoopParityFeature({
          tools: [enqueueTool('enqueue_at_hook_end', ctx, [
            { text: 'queued-after-hook-end', sourceRef: 'ref-hook-end' },
          ])],
          stepFinish: (sfCtx) =>
            sfCtx.step === 0 && sfCtx.toolCallsCount > 0
              ? Decision.Deny
              : Decision.Continue,
        }),
      makeLlm: () =>
        new ScriptedLLM([
          () => ({
            content: '',
            toolCalls: [{ id: 'call-hook-end', name: 'enqueue_at_hook_end', arguments: {} }],
            stopReason: 'tool_calls',
          }),
          () => ({ content: 'after-hook-end-final', stopReason: 'end_turn' }),
        ]),
    });

    expect(result.basicAgent.error).toBeUndefined();
    expect(result.host.error).toBeUndefined();
    expect((result.basicAgent.llm as ScriptedLLM).requests).toHaveLength(2);
    expect((result.host.llm as ScriptedLLM).requests).toHaveLength(2);
    expect(firstRequestIndexContaining(result.basicAgent.llm, 'queued-after-hook-end')).toBe(1);
    expect(firstRequestIndexContaining(result.host.llm, 'queued-after-hook-end')).toBe(1);
    expect(requestOutlines(result.host.llm)).toEqual(requestOutlines(result.basicAgent.llm));
    expect(normalizedEvents(result.host.sessionEvents)).toEqual(
      normalizedEvents(result.basicAgent.sessionEvents),
    );
    expect(comparableOutcomeFields(result.host.outcome)).toEqual(
      comparableOutcomeFields(result.basicAgent.outcome),
    );
    expect(result.basicAgent.outcome).toMatchObject({
      status: 'completed',
      reason: 'completed',
      response: 'after-hook-end-final',
      steps: 2,
      consumedSourceRefs: ['ref-hook-end'],
    });
    expect(result.host.outcome).toMatchObject({
      status: 'completed',
      reason: 'completed',
      response: 'after-hook-end-final',
      steps: 2,
      consumedSourceRefs: ['ref-hook-end'],
    });
  });

  it('matrix #21: 工具步结束队列检查两侧一致（下一步请求可见）', async () => {
    const result = await runParityScenario({
      name: 'wo20-a21-tool-step-end',
      prompt: 'start tool step scenario',
      maxSteps: 3,
      makeFeature: (_side, ctx) =>
        new LoopParityFeature({
          tools: [enqueueTool('enqueue_at_tool_end', ctx, [
            { text: 'queued-after-tool', sourceRef: 'ref-tool-end' },
          ])],
        }),
      makeLlm: () =>
        new ScriptedLLM([
          () => ({
            content: '',
            toolCalls: [{ id: 'call-tool-end', name: 'enqueue_at_tool_end', arguments: {} }],
            stopReason: 'tool_calls',
          }),
          () => ({ content: 'after-tool-final', stopReason: 'end_turn' }),
        ]),
    });

    expect(result.basicAgent.error).toBeUndefined();
    expect(result.host.error).toBeUndefined();
    expect((result.basicAgent.llm as ScriptedLLM).requests).toHaveLength(2);
    expect((result.host.llm as ScriptedLLM).requests).toHaveLength(2);
    expect(firstRequestIndexContaining(result.basicAgent.llm, 'queued-after-tool')).toBe(1);
    expect(firstRequestIndexContaining(result.host.llm, 'queued-after-tool')).toBe(1);
    expect(requestOutlines(result.host.llm)).toEqual(requestOutlines(result.basicAgent.llm));
    expect(normalizedEvents(result.host.sessionEvents)).toEqual(
      normalizedEvents(result.basicAgent.sessionEvents),
    );
    expect(comparableOutcomeFields(result.host.outcome)).toEqual(
      comparableOutcomeFields(result.basicAgent.outcome),
    );
    expect(result.basicAgent.outcome).toMatchObject({
      status: 'completed',
      reason: 'completed',
      response: 'after-tool-final',
      steps: 2,
      consumedSourceRefs: ['ref-tool-end'],
    });
    expect(result.host.outcome).toMatchObject({
      status: 'completed',
      reason: 'completed',
      response: 'after-tool-final',
      steps: 2,
      consumedSourceRefs: ['ref-tool-end'],
    });
  });

  it('matrix #20: 错误完成前注入两侧一致（W37-R3；错误消息落块差异 #25 单独断言）', async () => {
    const result = await runParityScenario({
      name: 'wo20-a20-error-before-finish',
      prompt: 'start error inject scenario',
      maxSteps: 3,
      makeFeature: () => new LoopParityFeature(),
      makeLlm: (_side, ctx) =>
        new ScriptedLLM([
          async (): Promise<LLMResponse> => {
            await ctx.inject({ text: 'queued-after-error', sourceRef: 'ref-error' });
            throw new Error('model boom');
          },
          () => ({ content: 'recovered-after-error', stopReason: 'end_turn' }),
        ]),
    });

    expect(result.basicAgent.error).toBeUndefined();
    expect(result.host.error).toBeUndefined();
    expect((result.basicAgent.llm as ScriptedLLM).requests).toHaveLength(2);
    expect((result.host.llm as ScriptedLLM).requests).toHaveLength(2);
    expect(firstRequestIndexContaining(result.basicAgent.llm, 'queued-after-error')).toBe(1);
    expect(firstRequestIndexContaining(result.host.llm, 'queued-after-error')).toBe(1);
    expect(comparableOutcomeFields(result.host.outcome)).toEqual(
      comparableOutcomeFields(result.basicAgent.outcome),
    );
    expect(result.basicAgent.outcome).toMatchObject({
      status: 'completed',
      reason: 'completed',
      response: 'recovered-after-error',
      steps: 2,
      consumedSourceRefs: ['ref-error'],
    });
    expect(result.host.outcome).toMatchObject({
      status: 'completed',
      reason: 'completed',
      response: 'recovered-after-error',
      steps: 2,
      consumedSourceRefs: ['ref-error'],
    });

    // #25 已知差异（固有）：BasicAgent 驱动把错误消息写入 assistant 块，ThreadHost 驱动不伪造。
    const basicAgentSecondRequest = (result.basicAgent.llm as ScriptedLLM).requests[1]!;
    const hostSecondRequest = (result.host.llm as ScriptedLLM).requests[1]!;
    expect(
      basicAgentSecondRequest.some(
        (message) => message.role === 'assistant' && message.content === 'model boom',
      ),
    ).toBe(true);
    expect(
      hostSecondRequest.some(
        (message) => message.role === 'assistant' && message.content === 'model boom',
      ),
    ).toBe(false);
  });

  it('matrix #22: 中断/取消路径不注入 pending 输入（两侧一致）', async () => {
    const result = await runParityScenario({
      name: 'wo20-a22-cancel',
      prompt: 'start cancel scenario',
      maxSteps: 3,
      usesAbortSignal: true,
      makeFeature: (_side, ctx) =>
        new LoopParityFeature({
          tools: [
            createTool({
              name: 'cancel_during_tool',
              description: 'enqueue input then cancel the run',
              execute: async () => {
                await ctx.inject({
                  inputId: 'q-cancel',
                  text: 'queued-on-cancel',
                  sourceRef: 'ref-cancel',
                });
                ctx.cancel();
                return 'aborted tool';
              },
            }),
          ],
        }),
      makeLlm: () =>
        new ScriptedLLM([
          () => ({
            content: '',
            toolCalls: [{ id: 'call-cancel', name: 'cancel_during_tool', arguments: {} }],
            stopReason: 'tool_calls',
          }),
        ]),
    });

    expect(result.basicAgent.error).toBeUndefined();
    expect(result.host.error).toBeUndefined();
    expect((result.basicAgent.llm as ScriptedLLM).requests).toHaveLength(1);
    expect((result.host.llm as ScriptedLLM).requests).toHaveLength(1);
    // 取消后没有第二次模型请求，注入项从未进入请求。
    expect(firstRequestIndexContaining(result.basicAgent.llm, 'queued-on-cancel')).toBe(-1);
    expect(firstRequestIndexContaining(result.host.llm, 'queued-on-cancel')).toBe(-1);
    expect(result.basicAgent.outcome).toMatchObject({
      status: 'cancelled',
      reason: 'cancelled',
    });
    expect(result.host.outcome).toMatchObject({
      status: 'cancelled',
      reason: 'cancelled',
    });
    expect(result.basicAgent.outcome?.consumedSourceRefs).toBeUndefined();
    expect(result.host.outcome?.consumedSourceRefs).toBeUndefined();
    // BasicAgent 驱动队列未被 drain（邮件仍在）；ThreadHost 驱动输入保持 pending。
    expect(result.basicAgent.queue.pending).toBe(1);
    expect(result.host.pendingInputIds).toContain('q-cancel');
  });

  it('matrix #31/#33/#34: reminder/user 注入形态、resume 消费即弃与 sourceRef 累积两侧一致', async () => {
    const queuedItems: ParityInjectionItem[] = [
      { inputId: 'q-user-1', text: 'user follow-up', sourceRef: 'ref-user-1' },
      {
        inputId: 'q-reminder',
        text: 'reminder body',
        kind: 'reminder',
        source: 'shell',
        sourceRef: 'ref-reminder',
      },
      { inputId: 'q-resume', text: '', kind: 'resume', sourceRef: 'ref-resume' },
      { inputId: 'q-user-2', text: 'second user follow-up', sourceRef: 'ref-user-2' },
    ];
    const result = await runParityScenario({
      name: 'wo20-a31-33-34-protocol',
      prompt: 'start protocol scenario',
      maxSteps: 3,
      makeFeature: (_side, ctx) =>
        new LoopParityFeature({
          tools: [enqueueTool('enqueue_protocol_inputs', ctx, queuedItems)],
        }),
      makeLlm: () =>
        new ScriptedLLM([
          () => ({
            content: '',
            toolCalls: [
              { id: 'call-protocol', name: 'enqueue_protocol_inputs', arguments: {} },
            ],
            stopReason: 'tool_calls',
          }),
          () => ({ content: 'protocol-final', stopReason: 'end_turn' }),
        ]),
    });

    expect(result.basicAgent.error).toBeUndefined();
    expect(result.host.error).toBeUndefined();
    expect((result.basicAgent.llm as ScriptedLLM).requests).toHaveLength(2);
    expect((result.host.llm as ScriptedLLM).requests).toHaveLength(2);
    expect(requestOutlines(result.host.llm)).toEqual(requestOutlines(result.basicAgent.llm));

    for (const side of [result.basicAgent, result.host]) {
      const second = (side.llm as ScriptedLLM).requests[1]!;
      const userFollowupIndex = second.findIndex(
        (message: Message) => message.role === 'user' && message.content === 'user follow-up',
      );
      const reminderIndex = second.findIndex(
        (message: Message) => message.role === 'system' && message.content === 'reminder body',
      );
      const secondUserIndex = second.findIndex(
        (message: Message) => message.role === 'user' && message.content === 'second user follow-up',
      );
      expect(userFollowupIndex).toBeGreaterThanOrEqual(0);
      expect(reminderIndex).toBeGreaterThan(userFollowupIndex);
      expect(secondUserIndex).toBeGreaterThan(reminderIndex);
      // reminder 带 source 的 system 消息；resume 消费即弃，不产生空 user 消息。
      expect((second[reminderIndex] as { source?: string }).source).toBe('shell');
      expect(
        second.some((message: Message) => message.role === 'user' && message.content === ''),
      ).toBe(false);
    }

    // sourceRef 累积按注入顺序；resume 不进 sourceRef，但ThreadHost 驱动记 consumedInputIds。
    expect(comparableOutcomeFields(result.host.outcome)).toEqual(
      comparableOutcomeFields(result.basicAgent.outcome),
    );
    expect(result.basicAgent.outcome).toMatchObject({
      status: 'completed',
      reason: 'completed',
      response: 'protocol-final',
      steps: 2,
      consumedSourceRefs: ['ref-user-1', 'ref-reminder', 'ref-user-2'],
    });
    expect(result.host.outcome).toMatchObject({
      status: 'completed',
      reason: 'completed',
      response: 'protocol-final',
      steps: 2,
      consumedSourceRefs: ['ref-user-1', 'ref-reminder', 'ref-user-2'],
      consumedInputIds: ['q-user-1', 'q-reminder', 'q-resume', 'q-user-2'],
    });
    expect(normalizedEvents(result.host.sessionEvents)).toEqual(
      normalizedEvents(result.basicAgent.sessionEvents),
    );
  });

  it('matrix #38: pendingWakeups → suspended 映射两侧一致', async () => {
    const wakeups = [{ source: 'shell', id: 'bg-1', summary: 'waiting for build' }];
    const result = await runParityScenario({
      name: 'wo20-a38-suspended',
      prompt: 'start suspended scenario',
      maxSteps: 2,
      makeFeature: () => new LoopParityFeature(),
      makeLlm: () =>
        new ScriptedLLM([() => ({ content: 'standby', stopReason: 'end_turn' })]),
      setupBasicAgent: (session) => {
        session.agent.registerPendingWorkProvider('shell', () => wakeups);
      },
      setupHost: (session) => {
        session.host.registerPendingWorkProvider('shell', () => wakeups);
      },
    });

    expect(result.basicAgent.error).toBeUndefined();
    expect(result.host.error).toBeUndefined();
    expect(requestOutlines(result.host.llm)).toEqual(requestOutlines(result.basicAgent.llm));
    expect(comparableOutcomeFields(result.host.outcome)).toEqual(
      comparableOutcomeFields(result.basicAgent.outcome),
    );
    expect(result.basicAgent.outcome).toMatchObject({
      status: 'continued',
      reason: 'suspended',
      response: 'standby',
      steps: 1,
      pendingWakeups: wakeups,
    });
    expect(result.host.outcome).toMatchObject({
      status: 'continued',
      reason: 'suspended',
      response: 'standby',
      steps: 1,
      pendingWakeups: wakeups,
    });
    expect(result.basicAgent.outcome?.consumedSourceRefs).toBeUndefined();
    expect(result.host.outcome?.consumedSourceRefs).toBeUndefined();
    const basicAgentCompleted = result.basicAgent.sessionEvents.find(
      (event) => event.type === 'turn.completed',
    );
    const hostCompleted = result.host.sessionEvents.find(
      (event) => event.type === 'turn.completed',
    );
    expect(basicAgentCompleted).toMatchObject({ suspended: true, pendingWakeups: wakeups });
    expect(hostCompleted).toMatchObject({ suspended: true, pendingWakeups: wakeups });
    expect((result.host.llm as ScriptedLLM).requests).toHaveLength(1);
    expect((result.basicAgent.llm as ScriptedLLM).requests).toHaveLength(1);
  });

  it('matrix #40: 预算耗尽 → limit_reached（reason/steps/事件一致；返回 status 词表差异单独锁定）', async () => {
    const result = await runParityScenario({
      name: 'wo20-a40-limit-reached',
      prompt: 'start limit scenario',
      maxSteps: 1,
      makeFeature: (_side, ctx) =>
        new LoopParityFeature({
          tools: [
            createTool({
              name: 'echo_limit',
              description: 'echo for budget exhaustion',
              execute: async () => 'ok',
            }),
          ],
        }),
      makeLlm: () =>
        new ScriptedLLM([
          () => ({
            content: '',
            toolCalls: [{ id: 'call-limit', name: 'echo_limit', arguments: {} }],
            stopReason: 'tool_calls',
          }),
        ]),
    });

    expect(result.basicAgent.error).toBeUndefined();
    expect(result.host.error).toBeUndefined();
    expect((result.basicAgent.llm as ScriptedLLM).requests).toHaveLength(1);
    expect((result.host.llm as ScriptedLLM).requests).toHaveLength(1);
    // 共同终态口径：reason = limit_reached、steps 计 1。
    expect(result.basicAgent.outcome).toMatchObject({
      reason: 'limit_reached',
      steps: 1,
    });
    expect(result.host.outcome).toMatchObject({
      reason: 'limit_reached',
      response: '',
      steps: 1,
    });
    const basicAgentFailed = result.basicAgent.sessionEvents.find((event) => event.type === 'turn.failed');
    const hostFailed = result.host.sessionEvents.find((event) => event.type === 'turn.failed');
    expect(basicAgentFailed).toMatchObject({
      type: 'turn.failed',
      error: { reason: 'limit_reached' },
    });
    expect(hostFailed).toMatchObject({
      type: 'turn.failed',
      error: { message: '', reason: 'limit_reached' },
    });
    // 矩阵 #40 的「钩子差异」：BasicAgent 驱动 post-loop 调 onInterrupt（BaseAgent 默认合成
    // 文案覆写 response）；ThreadHost 驱动无 onInterrupt，response 保持空。
    expect(result.basicAgent.outcome?.response).toBe('[执行被中断: limit_reached]');
    expect(result.host.outcome?.response).toBe('');
    expect(basicAgentFailed).toMatchObject({
      error: { message: '[执行被中断: limit_reached]' },
    });
    // 返回 CallOutcome.status 的词表差异（BasicAgent 驱动无 limit_reached 枚举 → failed；ThreadHost 驱动 → limit_reached）。
    expect(result.basicAgent.outcome?.status).toBe('failed');
    expect(result.host.outcome?.status).toBe('limit_reached');
  });

  // 矩阵 #39：StepFinish 上下文 hasActiveSubAgents / hasPendingMessages。
  // 两侧均从 subagent Feature.agentPool 取值（ThreadHost 驱动组装决策上下文时查询）。
  it('matrix #39: StepFinish 上下文 hasActiveSubAgents/hasPendingMessages 两侧一致', async () => {
    const result = await runParityScenario({
      name: 'wo20-a39-stepfinish-facts',
      prompt: 'stepfinish facts',
      maxSteps: 2,
      makeFeature: () => {
        const feature = new LoopParityFeature({ name: 'subagent' });
        (feature as unknown as {
          agentPool: { hasActiveAgents(): boolean; hasPendingMessages(): boolean };
        }).agentPool = {
          hasActiveAgents: () => true,
          hasPendingMessages: () => true,
        };
        return feature;
      },
      makeLlm: () => new ScriptedLLM([() => ({ content: 'done', stopReason: 'end_turn' })]),
    });
    const basicAgentFacts = (result.basicAgent.feature as LoopParityFeature).stepFinishContexts[0];
    const hostFacts = (result.host.feature as LoopParityFeature).stepFinishContexts[0];
    expect(hostFacts?.hasActiveSubAgents).toBe(basicAgentFacts?.hasActiveSubAgents);
    expect(hostFacts?.hasPendingMessages).toBe(basicAgentFacts?.hasPendingMessages);
  });
});
