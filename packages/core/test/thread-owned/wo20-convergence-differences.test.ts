/**
 * WO-20 双驱动差分：收敛时必须保留的固有差异（B 类）。
 *
 * 断言方向是「差异存在」，防止抽共享内核时被误对齐；每例同时驱动 BasicAgent 驱动
 * （`BasicAgentParityDriver`）与 ThreadHost 驱动（`assembleThreadHost`，同一脚本 LLM / 工具集）。
 *
 * 矩阵行对照（coder/session-1798636571411-0e8390 差异矩阵）：
 * - #7  模型热替换（`modelControl: hot-swap | readonly`）：BasicAgent 驱动 `setLLM` 支持
 *       mid-turn swap；ThreadHost 驱动 LLM 实例构造时固定、无 setLLM；
 * - #16 continuation request（`continuation: peek | none`）：BasicAgent 驱动工具登记后续作
 *       即结束 call（`continued`）；ThreadHost 驱动恒无；
 * - #23 步内异常回滚 checkpoint（`stepPersistence: checkpoint | none`）：BasicAgent 驱动回滚
 *       Feature 状态并触发 before/afterRollback；ThreadHost 驱动无；
 * - #24 每步 `stepSaveFn`（`stepPersistence: checkpoint | none` 的 saveAfterStep）：BasicAgent 驱动
 *       可 `enableStepAutoSave`；ThreadHost 驱动每块即时 commit、无 step save API；
 * - #25 错误消息写入 Context（`emitError` 驱动实现差异）：BasicAgent 驱动落合成 assistant
 *       错误消息块；ThreadHost 驱动不伪造；
 * - #27 注入候选逐项 PreCallStart 准入（`drainPendingInputs` 驱动实现差异）：仅 ThreadHost 驱动
 *       （BasicAgent 驱动忙时注入不经准入，W24/W37-R4 有意差异）；
 * - #28 注入候选 `shouldInjectPendingInput` 过滤（`drainPendingInputs` 驱动实现差异）：仅 ThreadHost 驱动；
 * - #41 错误 outcome 的 reason / steps 口径（`emitError` + 驱动 outcome 映射）：BasicAgent 驱动
 *       `failed/error/steps=step+1`；ThreadHost 驱动 `error/model_request_failed/steps=只计完成步`。
 */

import { describe, expect, it } from 'vitest';

import {
  Decision,
  type LLMClient,
  type LLMResponse,
  type SessionEvent,
} from '../../src/index.js';
import { createTool } from '../../src/core/tool.js';
import type { AgentSessionSnapshot, SessionStore } from '../../src/core/session-store.js';
import {
  LoopParityFeature,
  ScriptedLLM,
  comparableOutcomeFields,
  firstRequestIndexContaining,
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
      for (const item of items) await ctx.inject(item);
      return 'enqueued';
    },
  });
}

class RecordingSessionStore implements SessionStore {
  snapshots: AgentSessionSnapshot[] = [];
  async save(_sessionId: string, snapshot: AgentSessionSnapshot): Promise<string> {
    this.snapshots.push(snapshot);
    return 'memory://wo20-stepsave';
  }
  async load(): Promise<AgentSessionSnapshot> {
    throw new Error('unused');
  }
  async list(): Promise<string[]> {
    return [];
  }
  async delete(): Promise<void> {
    // no-op
  }
}

function hasAgentErrorMessage(events: readonly SessionEvent[], text: string): boolean {
  return events.some(
    (event) =>
      event.type === 'item.completed'
      && event.item.type === 'agent_message'
      && event.item.text === text,
  );
}

describe('WO-20 loop convergence inherent differences (B)', () => {
  it('matrix #7: setLLM 热替换 BasicAgent 驱动可 mid-turn 换、ThreadHost 驱动只读固定', async () => {
    let basicAgentLlmB: ScriptedLLM | undefined;
    let hostHasSetLLM = true;
    let hostLlmAtSetup: LLMClient | undefined;
    let hostLlmAfterRun: LLMClient | undefined;

    const result = await runParityScenario({
      name: 'wo20-b7-setllm',
      prompt: 'swap model mid-turn',
      maxSteps: 3,
      makeFeature: (side, ctx) =>
        new LoopParityFeature({
          tools: [
            createTool({
              name: 'swap_model_tool',
              description: 'basicAgent swaps llm; host records missing setLLM',
              execute: async () => {
                if (side === 'basic-agent') {
                  const agent = ctx.basicAgentSession!.agent as unknown as {
                    setLLM(llm: LLMClient): void;
                  };
                  agent.setLLM(basicAgentLlmB!);
                  return 'swapped';
                }
                const host = ctx.host!.host as unknown as Record<string, unknown>;
                hostHasSetLLM = typeof host.setLLM === 'function';
                return 'readonly';
              },
            }),
          ],
        }),
      makeLlm: (side) => {
        if (side === 'basic-agent') {
          basicAgentLlmB = new ScriptedLLM([
            () => ({ content: 'basic-agent-swapped-answer', stopReason: 'end_turn' }),
          ]);
          return new ScriptedLLM([
            () => ({
              content: '',
              toolCalls: [{ id: 'call-swap', name: 'swap_model_tool', arguments: {} }],
              stopReason: 'tool_calls',
            }),
          ]);
        }
        return new ScriptedLLM([
          () => ({
            content: '',
            toolCalls: [{ id: 'call-swap', name: 'swap_model_tool', arguments: {} }],
            stopReason: 'tool_calls',
          }),
          () => ({ content: 'host-fixed-answer', stopReason: 'end_turn' }),
        ]);
      },
      setupHost: (session) => {
        hostLlmAtSetup = session.host.getLLM();
      },
      inspectHost: (session) => {
        hostLlmAfterRun = session.host.getLLM();
      },
    });

    expect(result.basicAgent.error).toBeUndefined();
    expect(result.host.error).toBeUndefined();

    // BasicAgent 驱动：mid-turn swap 生效，后续 step 由替换后的 LLM 接管。
    expect((result.basicAgent.llm as ScriptedLLM).chatCalls).toBe(1);
    expect(basicAgentLlmB?.chatCalls).toBe(1);
    expect(result.basicAgent.outcome).toMatchObject({
      status: 'completed',
      response: 'basic-agent-swapped-answer',
      steps: 2,
    });

    // ThreadHost 驱动：无 setLLM；LLM 实例在装配时固定，后续 step 仍由初始 LLM 服务。
    expect(hostHasSetLLM).toBe(false);
    expect(hostLlmAtSetup).toBe(result.host.llm);
    expect(hostLlmAfterRun).toBe(result.host.llm);
    expect((result.host.llm as ScriptedLLM).chatCalls).toBe(2);
    expect(result.host.outcome).toMatchObject({
      status: 'completed',
      response: 'host-fixed-answer',
      steps: 2,
    });
  });

  it('matrix #16: continuation request BasicAgent 驱动有（登记后结束 call）、ThreadHost 驱动恒 undefined', async () => {
    let basicAgentContinuation: unknown;
    let hostRegisterReturn: unknown = 'not-called';

    const result = await runParityScenario({
      name: 'wo20-b16-continuation',
      prompt: 'register continuation',
      maxSteps: 3,
      makeFeature: (side, _ctx) =>
        new LoopParityFeature({
          tools: [
            createTool({
              name: 'checkpoint_tool',
              description: 'register continuation request on basicAgent',
              execute: async (_args, context) => {
                const toolCtx = context as unknown as {
                  registerContinuationRequest?: (request: unknown) => unknown;
                };
                const returned = toolCtx?.registerContinuationRequest?.({
                  kind: 'checkpoint',
                  checkpointId: 'cp-1',
                });
                if (side === 'thread-host') hostRegisterReturn = returned;
                return 'checkpoint made';
              },
            }),
          ],
        }),
      makeLlm: (side) => {
        if (side === 'basic-agent') {
          return new ScriptedLLM([
            () => ({
              content: '',
              toolCalls: [{ id: 'call-cp', name: 'checkpoint_tool', arguments: {} }],
              stopReason: 'tool_calls',
            }),
          ]);
        }
        return new ScriptedLLM([
          () => ({
            content: '',
            toolCalls: [{ id: 'call-cp', name: 'checkpoint_tool', arguments: {} }],
            stopReason: 'tool_calls',
          }),
          () => ({ content: 'host-continued-answer', stopReason: 'end_turn' }),
        ]);
      },
      inspectBasicAgent: (session) => {
        basicAgentContinuation = session.agent.consumeContinuationRequest();
      },
    });

    expect(result.basicAgent.error).toBeUndefined();
    expect(result.host.error).toBeUndefined();

    // BasicAgent 驱动：登记 continuation 后停在工具步，不再请求模型，outcome 为 continued。
    expect((result.basicAgent.llm as ScriptedLLM).chatCalls).toBe(1);
    expect(basicAgentContinuation).toMatchObject({ kind: 'checkpoint', checkpointId: 'cp-1' });
    expect(result.basicAgent.outcome).toMatchObject({
      status: 'continued',
      reason: 'continued',
      steps: 1,
    });

    // ThreadHost 驱动：registerContinuationRequest 为 no-op，循环继续发出下一次模型请求。
    expect(hostRegisterReturn).toBeUndefined();
    expect((result.host.llm as ScriptedLLM).chatCalls).toBe(2);
    expect(result.host.outcome).toMatchObject({
      status: 'completed',
      response: 'host-continued-answer',
      steps: 2,
    });
    expect(
      Object.prototype.hasOwnProperty.call(result.host.outcome ?? {}, 'continuationRequest'),
    ).toBe(false);
  });

  it('matrix #23: 步内异常回滚 checkpoint BasicAgent 驱动有（恢复 Feature 状态）、ThreadHost 驱动无', async () => {
    const result = await runParityScenario({
      name: 'wo20-b23-step-rollback',
      prompt: 'step fails after state mutation',
      maxSteps: 2,
      makeFeature: () => {
        const holder: { current?: LoopParityFeature } = {};
        const feature = new LoopParityFeature({
          onStepStart: () => {
            if (holder.current) holder.current.stateCounter += 1;
          },
        });
        holder.current = feature;
        return feature;
      },
      makeLlm: () =>
        new ScriptedLLM([
          async (): Promise<LLMResponse> => {
            throw new Error('step boom');
          },
        ]),
    });

    expect(result.basicAgent.error).toBeUndefined();
    expect(result.host.error).toBeUndefined();
    const basicAgentFeature = result.basicAgent.feature as LoopParityFeature;
    const hostFeature = result.host.feature as LoopParityFeature;

    // 两侧 StepStart 都先执行并推进状态。
    expect(basicAgentFeature.stepStartCount).toBe(1);
    expect(hostFeature.stepStartCount).toBe(1);

    // BasicAgent 驱动：step catch 回滚到 step 开始快照 → 状态复原并触发 rollback 钩子。
    expect(basicAgentFeature.stateCounter).toBe(0);
    expect(basicAgentFeature.rollbackCounts).toEqual({ before: 1, after: 1 });
    expect(result.basicAgent.outcome).toMatchObject({
      status: 'failed',
      reason: 'error',
      response: 'step boom',
      steps: 1,
    });

    // ThreadHost 驱动：无步级回滚 → 状态保留，rollback 钩子不触发。
    expect(hostFeature.stateCounter).toBe(1);
    expect(hostFeature.rollbackCounts).toEqual({ before: 0, after: 0 });
    expect(result.host.outcome).toMatchObject({
      status: 'error',
      reason: 'model_request_failed',
      steps: 0,
      error: { code: 'model_request_failed', message: 'step boom' },
    });
  });

  it('matrix #24: 每步 stepSaveFn BasicAgent 驱动有（enableStepAutoSave 每步落快照）、ThreadHost 驱动无', async () => {
    const store = new RecordingSessionStore();
    let hostHasEnableStepAutoSave = true;

    const result = await runParityScenario({
      name: 'wo20-b24-step-save',
      prompt: 'two steps with step save',
      maxSteps: 3,
      makeFeature: (_side, ctx) =>
        new LoopParityFeature({
          tools: [enqueueTool('noop_tool', ctx, [])],
        }),
      makeLlm: () =>
        new ScriptedLLM([
          () => ({
            content: '',
            toolCalls: [{ id: 'call-step-save', name: 'noop_tool', arguments: {} }],
            stopReason: 'tool_calls',
          }),
          () => ({ content: 'save-final', stopReason: 'end_turn' }),
        ]),
      setupBasicAgent: (session) => {
        session.agent.enableStepAutoSave('wo20-step-save-session', store);
      },
      setupHost: (session) => {
        hostHasEnableStepAutoSave =
          typeof (session.host as unknown as Record<string, unknown>).enableStepAutoSave === 'function';
      },
    });

    expect(result.basicAgent.error).toBeUndefined();
    expect(result.host.error).toBeUndefined();

    // BasicAgent 驱动：调用边界保存 1 次 + 每个完成 step 各保存 1 次（共 3 次）。
    expect(store.snapshots).toHaveLength(3);
    expect(result.basicAgent.outcome).toMatchObject({
      status: 'completed',
      response: 'save-final',
      steps: 2,
    });

    // ThreadHost 驱动：无 step save API；块提交即事实落账（outcome 与步数保持一致）。
    expect(hostHasEnableStepAutoSave).toBe(false);
    expect(result.host.outcome).toMatchObject({
      status: 'completed',
      response: 'save-final',
      steps: 2,
    });
  });

  it('matrix #25/#41: 错误消息落块差异与错误 outcome 的 reason/steps 口径', async () => {
    const result = await runParityScenario({
      name: 'wo20-b25-b41-error',
      prompt: 'model error without pending input',
      maxSteps: 2,
      makeFeature: () => new LoopParityFeature(),
      makeLlm: () =>
        new ScriptedLLM([
          async (): Promise<LLMResponse> => {
            throw new Error('model boom');
          },
        ]),
    });

    expect(result.basicAgent.error).toBeUndefined();
    expect(result.host.error).toBeUndefined();
    expect((result.basicAgent.llm as ScriptedLLM).chatCalls).toBe(1);
    expect((result.host.llm as ScriptedLLM).chatCalls).toBe(1);

    // #41：BasicAgent 驱动 failed/error/response=错误文本/steps=step+1；
    // ThreadHost 驱动 error/model_request_failed/response 为空/steps 只计完成步。
    expect(result.basicAgent.outcome).toMatchObject({
      status: 'failed',
      reason: 'error',
      response: 'model boom',
      steps: 1,
      error: { category: 'runtime_error', message: 'model boom' },
    });
    expect(result.host.outcome).toMatchObject({
      status: 'error',
      reason: 'model_request_failed',
      response: '',
      steps: 0,
      error: { code: 'model_request_failed', message: 'model boom' },
    });

    // #25：BasicAgent 驱动把合成错误消息写入 assistant 块并发射 item.completed；ThreadHost 驱动不伪造。
    expect(hasAgentErrorMessage(result.basicAgent.sessionEvents, 'model boom')).toBe(true);
    expect(hasAgentErrorMessage(result.host.sessionEvents, 'model boom')).toBe(false);
  });

  it('matrix #27: 注入候选逐项 PreCallStart 准入仅 ThreadHost 驱动（BasicAgent 驱动忙时注入不经准入）', async () => {
    const admit = (input: string) =>
      input.includes('blocked')
        ? { action: Decision.Deny, reason: 'blocked by test admission' }
        : Decision.Continue;

    const result = await runParityScenario({
      name: 'wo20-b27-pre-call-per-item',
      prompt: 'start admission scenario',
      maxSteps: 3,
      makeFeature: (_side, ctx) =>
        new LoopParityFeature({
          tools: [
            enqueueTool('enqueue_blocked', ctx, [
              { inputId: 'q-blocked', text: 'blocked queued input', sourceRef: 'ref-blocked' },
            ]),
          ],
          admit: (admitCtx) => admit(admitCtx.input),
        }),
      makeLlm: () =>
        new ScriptedLLM([
          () => ({
            content: '',
            toolCalls: [{ id: 'call-blocked', name: 'enqueue_blocked', arguments: {} }],
            stopReason: 'tool_calls',
          }),
          () => ({ content: 'without-blocked-final', stopReason: 'end_turn' }),
        ]),
    });

    expect(result.basicAgent.error).toBeUndefined();
    expect(result.host.error).toBeUndefined();

    const basicAgentFeature = result.basicAgent.feature as LoopParityFeature;
    const hostFeature = result.host.feature as LoopParityFeature;

    // BasicAgent 驱动：PreCallStart 只在 call 边界触发；忙时注入不经过准入。
    expect(basicAgentFeature.preCallInputs).toEqual(['start admission scenario']);
    expect(firstRequestIndexContaining(result.basicAgent.llm, 'blocked queued input')).toBe(1);
    expect(result.basicAgent.outcome).toMatchObject({
      status: 'completed',
      response: 'without-blocked-final',
      steps: 2,
      consumedSourceRefs: ['ref-blocked'],
    });

    // ThreadHost 驱动：注入候选逐项经过 PreCallStart；Deny 保持 pending、不阻塞后续候选。
    expect(hostFeature.preCallInputs).toEqual([
      'start admission scenario',
      'blocked queued input',
    ]);
    expect(firstRequestIndexContaining(result.host.llm, 'blocked queued input')).toBe(-1);
    expect(comparableOutcomeFields(result.host.outcome)).toMatchObject({
      status: 'completed',
      response: 'without-blocked-final',
      steps: 2,
    });
    expect(result.host.outcome?.consumedSourceRefs).toBeUndefined();
    expect(result.host.pendingInputIds).toContain('q-blocked');
    expect(requestOutlines(result.host.llm)[1]).not.toContain('user:blocked queued input');
  });

  it('matrix #28: shouldInjectPendingInput 过滤仅 ThreadHost 驱动（BasicAgent 驱动无候选过滤，全部注入）', async () => {
    const queuedItems: ParityInjectionItem[] = [
      {
        inputId: 'q-foreign',
        text: 'foreign wakeup',
        kind: 'reminder',
        source: 'shell',
        sourceRef: 'ref-foreign',
        metadata: { workScope: 'exec-other' },
      },
      {
        inputId: 'q-local',
        text: 'local follow-up',
        sourceRef: 'ref-local',
        metadata: { workScope: 'exec-local' },
      },
    ];
    const result = await runParityScenario({
      name: 'wo20-b28-should-inject-filter',
      prompt: 'start filter scenario',
      maxSteps: 3,
      hostAssemble: {
        shouldInjectPendingInput: (input) => input.metadata?.workScope === 'exec-local',
      },
      makeFeature: (_side, ctx) =>
        new LoopParityFeature({
          tools: [enqueueTool('enqueue_two', ctx, queuedItems)],
        }),
      makeLlm: () =>
        new ScriptedLLM([
          () => ({
            content: '',
            toolCalls: [{ id: 'call-filter', name: 'enqueue_two', arguments: {} }],
            stopReason: 'tool_calls',
          }),
          () => ({ content: 'filter-final', stopReason: 'end_turn' }),
        ]),
    });

    expect(result.basicAgent.error).toBeUndefined();
    expect(result.host.error).toBeUndefined();

    // BasicAgent 驱动：没有候选过滤入口，两条都注入。
    expect(firstRequestIndexContaining(result.basicAgent.llm, 'foreign wakeup')).toBe(1);
    expect(firstRequestIndexContaining(result.basicAgent.llm, 'local follow-up')).toBe(1);
    expect(result.basicAgent.outcome).toMatchObject({
      status: 'completed',
      response: 'filter-final',
      steps: 2,
      consumedSourceRefs: ['ref-foreign', 'ref-local'],
    });

    // ThreadHost 驱动：谓词拒绝他作用域候选并保持 pending，只注入本地候选。
    expect(firstRequestIndexContaining(result.host.llm, 'foreign wakeup')).toBe(-1);
    expect(firstRequestIndexContaining(result.host.llm, 'local follow-up')).toBe(1);
    expect(result.host.outcome).toMatchObject({
      status: 'completed',
      response: 'filter-final',
      steps: 2,
      consumedSourceRefs: ['ref-local'],
      consumedInputIds: ['q-local'],
    });
    expect(result.host.pendingInputIds).toContain('q-foreign');
    expect(result.host.pendingInputIds).not.toContain('q-local');
  });
});
