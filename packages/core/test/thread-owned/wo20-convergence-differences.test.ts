/**
 * WO-20 双驱动差分：收敛时必须保留的固有差异（B 类）。
 *
 * 断言方向是「差异存在」，防止抽共享内核时被误对齐；每例同时驱动旧
 * `LegacyParityAgent` 与 `assembleThreadHost`（同一脚本 LLM / 工具集）。
 *
 * 矩阵行对照（coder/session-1798636571411-0e8390 差异矩阵）：
 * - #7  模型热替换：旧 `setLLM` 支持 mid-turn swap；新 LLM 实例构造时固定、无 setLLM；
 * - #16 continuation request：旧工具登记后续作即结束 call（`continued`）；新恒无；
 * - #23 步内异常回滚 checkpoint：旧回滚 Feature 状态并触发 before/afterRollback；新无；
 * - #24 每步 `stepSaveFn`：旧可 `enableStepAutoSave`；新每块即时 commit、无 step save API；
 * - #25 错误消息写入 Context：旧落合成 assistant 错误消息块；新不伪造；
 * - #27 注入候选逐项 PreCallStart 准入：仅新（旧忙时注入不经准入，W24/W37-R4 有意差异）；
 * - #28 注入候选 `shouldInjectPendingInput` 过滤：仅新；
 * - #41 错误 outcome 的 reason / steps 口径：旧 `failed/error/steps=step+1`；新
 *       `error/model_request_failed/steps=只计完成步`。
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
  it('matrix #7: setLLM 热替换旧可 mid-turn 换、新只读固定', async () => {
    let legacyLlmB: ScriptedLLM | undefined;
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
              description: 'legacy swaps llm; host records missing setLLM',
              execute: async () => {
                if (side === 'legacy') {
                  const agent = ctx.legacySession!.agent as unknown as {
                    setLLM(llm: LLMClient): void;
                  };
                  agent.setLLM(legacyLlmB!);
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
        if (side === 'legacy') {
          legacyLlmB = new ScriptedLLM([
            () => ({ content: 'legacy-swapped-answer', stopReason: 'end_turn' }),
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

    expect(result.legacy.error).toBeUndefined();
    expect(result.host.error).toBeUndefined();

    // 旧侧：mid-turn swap 生效，后续 step 由新 LLM 接管。
    expect((result.legacy.llm as ScriptedLLM).chatCalls).toBe(1);
    expect(legacyLlmB?.chatCalls).toBe(1);
    expect(result.legacy.outcome).toMatchObject({
      status: 'completed',
      response: 'legacy-swapped-answer',
      steps: 2,
    });

    // 新侧：无 setLLM；LLM 实例在装配时固定，后续 step 仍由初始 LLM 服务。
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

  it('matrix #16: continuation request 旧有（登记后结束 call）、新恒 undefined', async () => {
    let legacyContinuation: unknown;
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
              description: 'register continuation request on legacy',
              execute: async (_args, context) => {
                const toolCtx = context as unknown as {
                  registerContinuationRequest?: (request: unknown) => unknown;
                };
                const returned = toolCtx?.registerContinuationRequest?.({
                  kind: 'checkpoint',
                  checkpointId: 'cp-1',
                });
                if (side === 'host') hostRegisterReturn = returned;
                return 'checkpoint made';
              },
            }),
          ],
        }),
      makeLlm: (side) => {
        if (side === 'legacy') {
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
      inspectLegacy: (session) => {
        legacyContinuation = session.agent.consumeContinuationRequest();
      },
    });

    expect(result.legacy.error).toBeUndefined();
    expect(result.host.error).toBeUndefined();

    // 旧侧：登记 continuation 后停在工具步，不再请求模型，outcome 为 continued。
    expect((result.legacy.llm as ScriptedLLM).chatCalls).toBe(1);
    expect(legacyContinuation).toMatchObject({ kind: 'checkpoint', checkpointId: 'cp-1' });
    expect(result.legacy.outcome).toMatchObject({
      status: 'continued',
      reason: 'continued',
      steps: 1,
    });

    // 新侧：registerContinuationRequest 为 no-op，循环继续发出下一次模型请求。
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

  it('matrix #23: 步内异常回滚 checkpoint 旧有（恢复 Feature 状态）、新无', async () => {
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

    expect(result.legacy.error).toBeUndefined();
    expect(result.host.error).toBeUndefined();
    const legacyFeature = result.legacy.feature as LoopParityFeature;
    const hostFeature = result.host.feature as LoopParityFeature;

    // 两侧 StepStart 都先执行并推进状态。
    expect(legacyFeature.stepStartCount).toBe(1);
    expect(hostFeature.stepStartCount).toBe(1);

    // 旧侧：step catch 回滚到 step 开始快照 → 状态复原并触发 rollback 钩子。
    expect(legacyFeature.stateCounter).toBe(0);
    expect(legacyFeature.rollbackCounts).toEqual({ before: 1, after: 1 });
    expect(result.legacy.outcome).toMatchObject({
      status: 'failed',
      reason: 'error',
      response: 'step boom',
      steps: 1,
    });

    // 新侧：无步级回滚 → 状态保留，rollback 钩子不触发。
    expect(hostFeature.stateCounter).toBe(1);
    expect(hostFeature.rollbackCounts).toEqual({ before: 0, after: 0 });
    expect(result.host.outcome).toMatchObject({
      status: 'error',
      reason: 'model_request_failed',
      steps: 0,
      error: { code: 'model_request_failed', message: 'step boom' },
    });
  });

  it('matrix #24: 每步 stepSaveFn 旧有（enableStepAutoSave 每步落快照）、新无', async () => {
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
      setupLegacy: (session) => {
        session.agent.enableStepAutoSave('wo20-step-save-session', store);
      },
      setupHost: (session) => {
        hostHasEnableStepAutoSave =
          typeof (session.host as unknown as Record<string, unknown>).enableStepAutoSave === 'function';
      },
    });

    expect(result.legacy.error).toBeUndefined();
    expect(result.host.error).toBeUndefined();

    // 旧侧：调用边界保存 1 次 + 每个完成 step 各保存 1 次（共 3 次）。
    expect(store.snapshots).toHaveLength(3);
    expect(result.legacy.outcome).toMatchObject({
      status: 'completed',
      response: 'save-final',
      steps: 2,
    });

    // 新侧：无 step save API；块提交即事实落账（outcome 与步数保持一致）。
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

    expect(result.legacy.error).toBeUndefined();
    expect(result.host.error).toBeUndefined();
    expect((result.legacy.llm as ScriptedLLM).chatCalls).toBe(1);
    expect((result.host.llm as ScriptedLLM).chatCalls).toBe(1);

    // #41：旧 failed/error/response=错误文本/steps=step+1；新 error/model_request_failed/
    // response 为空/steps 只计完成步。
    expect(result.legacy.outcome).toMatchObject({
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

    // #25：旧侧把合成错误消息写入 assistant 块并发射 item.completed；新侧不伪造。
    expect(hasAgentErrorMessage(result.legacy.sessionEvents, 'model boom')).toBe(true);
    expect(hasAgentErrorMessage(result.host.sessionEvents, 'model boom')).toBe(false);
  });

  it('matrix #27: 注入候选逐项 PreCallStart 准入仅新（旧忙时注入不经准入）', async () => {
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

    expect(result.legacy.error).toBeUndefined();
    expect(result.host.error).toBeUndefined();

    const legacyFeature = result.legacy.feature as LoopParityFeature;
    const hostFeature = result.host.feature as LoopParityFeature;

    // 旧侧：PreCallStart 只在 call 边界触发；忙时注入不经过准入。
    expect(legacyFeature.preCallInputs).toEqual(['start admission scenario']);
    expect(firstRequestIndexContaining(result.legacy.llm, 'blocked queued input')).toBe(1);
    expect(result.legacy.outcome).toMatchObject({
      status: 'completed',
      response: 'without-blocked-final',
      steps: 2,
      consumedSourceRefs: ['ref-blocked'],
    });

    // 新侧：注入候选逐项经过 PreCallStart；Deny 保持 pending、不阻塞后续候选。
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

  it('matrix #28: shouldInjectPendingInput 过滤仅新（旧无候选过滤，全部注入）', async () => {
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

    expect(result.legacy.error).toBeUndefined();
    expect(result.host.error).toBeUndefined();

    // 旧侧：没有候选过滤入口，两条都注入。
    expect(firstRequestIndexContaining(result.legacy.llm, 'foreign wakeup')).toBe(1);
    expect(firstRequestIndexContaining(result.legacy.llm, 'local follow-up')).toBe(1);
    expect(result.legacy.outcome).toMatchObject({
      status: 'completed',
      response: 'filter-final',
      steps: 2,
      consumedSourceRefs: ['ref-foreign', 'ref-local'],
    });

    // 新侧：谓词拒绝他作用域候选并保持 pending，只注入本地候选。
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
