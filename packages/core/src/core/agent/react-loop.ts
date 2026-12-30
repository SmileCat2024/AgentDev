/**
 * ReAct 循环执行器（BasicAgent 驱动）
 *
 * 轮次循环的编排在共享内核 `../loop/kernel.ts`；本类是该内核对 BasicAgent 侧
 * 的驱动实现（另一驱动是 `../thread-owned/host.ts` 的 ThreadHost）。本类不自行
 * 编排步循环，只实现内核的能力端口，把 BasicAgent 侧的语义接到内核上：
 *
 * - Context 写入（assistant / tool / 错误消息）与 DebugHub 推送；
 * - 工具批执行（共享批次策略 + 工具调用改写应用）；
 * - Viewer 队列拉取与注入（`_drainAndInjectQueuedInputs`）；
 * - 步级 checkpoint / 回滚 / 每步自动落盘；
 * - TurnAuthority 继续权撤销与正向钩子面；
 * - 模型热替换与带鉴权恢复的物理请求。
 *
 * 对外签名（构造函数、`swapLLM`、`run(input, context, options)` 与
 * `ReActResult` 形状）保持稳定，Agent 侧驱动方式不变。
 */

import type { Context } from '../context.js';
import type { ToolExecResult } from '../context.js';
import type { ToolRegistry } from '../tool.js';
import type { ToolCall, LLMResponse, Message, UsageInfo, ImageInput, LLMMeta, TurnKind, InputReceiptIdentity, LLMRequestTiming } from '../types.js';
import type { HookResult, StepFinishDecisionContext, PendingWakeup } from '../lifecycle.js';
import type { Decision } from '../lifecycle.js';
import type { ReActResult, DebugPusher } from './types.js';
import type { AgentFeature } from '../feature.js';
import type { HooksRegistry } from '../hooks-registry.js';
import type { CallContinuationRequest } from '../continuation.js';
import type { ModelUsageKey } from '../usage.js';
import type { StagedInputReceipt } from '../session-store.js';
import type { StepCheckpoint } from '../checkpoint.js';
import { CoreLifecycle, normalizeDecision } from '../lifecycle.js';
import { createStepCheckpoint, rollbackToStepCheckpoint } from '../checkpoint.js';
import { createLogger, runWithLogScope } from '../logging.js';
import { withObservedModelRequest } from '../notification.js';
import { requestModelWithAuthRecovery } from './model-request.js';
import { runToolBatch } from './step-policy.js';
import { buildErrorExecResult, buildInterruptedToolResult } from './tool-execution.js';
import { runLoop } from '../loop/kernel.js';
import type { LoopPorts } from '../loop/ports.js';
import type { LoopDrainTrigger, LoopDrainResult, LoopToolResultCommit } from '../loop/types.js';

const logger = createLogger('agent.react');
// ADR-0023 改写事件日志：与 tool-executor 同 namespace（agent.tool），
// 便于按命名空间聚合审计改写对照记录。
const toolLogger = createLogger('agent.tool');

/** 注入触发点 → 队列日志标签（内核枚举时机，驱动决定日志文案）。 */
const DRAIN_TRIGGER_LABELS: Record<LoopDrainTrigger, string> = {
  'continue': 'Step 继续前队列检查',
  'natural-completion': 'Call 完成后队列检查',
  'hook-end': 'Hook 结束后队列检查',
  'error-completion': 'Call 完成后队列检查',
  'tool-step': 'Step 级别队列',
};

/**
 * BasicAgent 驱动类：实现 `LoopPorts` 端口并调用 `runLoop`，把 BasicAgent 的
 * 消息写入、工具批执行、队列注入、checkpoint 与正向钩子语义接到共享内核。
 */
export class ReActLoopRunner {
  private hooksRegistry: HooksRegistry;

  constructor(
    private agent: {
      llm: any;
      tools: ToolRegistry;
      maxTurns: number;  // 实际是 maxSteps，但保留兼容性
      debugEnabled: boolean;
      agentId?: string;
      getRuntimeInputIdentity?: () => { threadId?: string; headGeneration?: number; runtimeInstanceId?: string; hostOwnedInput?: boolean };
      getExecutionTurnId?: () => string | null;
      /** 撤销本轮继续权（ADR-0066）：Feature 在 StepFinish 等位置经 facade 触达本体。 */
      revokeExecutionTurn?: (turnId: string, cause?: string | null) => unknown;
      isExecutionTurnRevoked?: (turnId: string) => boolean;
      _currentStep: number;
      _agentId?: string;
      _parentPool?: any;
      debugPusher?: DebugPusher;
      features?: Map<string, AgentFeature>;
      hooksRegistry: HooksRegistry;
      recordUsage(callIndex: number, step: number, usage: UsageInfo, model?: ModelUsageKey, timing?: LLMRequestTiming): void;
      endCallUsage(callIndex: number): void;
      dispatchTurnActivations(refs: string[], context: Context): Promise<void>;
      dispatchTurnMetadata(metadata: Record<string, unknown>, context: Context): Promise<void>;
      captureInterjectionCheckpoint(draftInput: string, context: Context): Promise<number>;
      consumeQueuedInput(context: Context, input: StagedInputReceipt, acknowledge: (receipt: InputReceiptIdentity) => Promise<void>): Promise<boolean>;
      stepSaveFn?: () => Promise<void>;
      peekContinuationRequest?: () => CallContinuationRequest | null;
      collectPendingWakeups(): PendingWakeup[];
      // 模型热切换族（ADR-0009）：StepStart 等 hook ctx 的 agent 引用是本 facade，
      // 必须转发到 Agent 本体，否则 Feature 侧 ctx.agent.setModel 与直调不等价。
      setModel(presetName: string, opts?: { thinkingEffort?: string | null; source?: string }): boolean;
      setThinkingEffort(effort: string | null, opts?: { source?: string }): boolean;
      setLLM(llm: any, meta?: LLMMeta): void;
      getLLMMeta(): LLMMeta;
      // ADR-0028：恢复编排据此判断 setModel 是否可用，不靠捕获装配异常
      hasModelResolver(): boolean;
    },
    private executeHookFn: (
      hookName: string,
      hookFn: () => Promise<any>,
      options: { input?: string; step?: number }
    ) => Promise<any>,
    private executeToolFn: (
      call: ToolCall,
      input: string,
      context: Context,
      step: number,
      callIndex: number
    ) => Promise<ToolExecResult>,
    private onStepStartFn: (ctx: any) => Promise<void>,
    private onStepFinishedFn: (ctx: any) => Promise<HookResult | undefined>,
    private onInterruptFn: (ctx: any) => Promise<void>
  ) {
    this.hooksRegistry = agent.hooksRegistry;
  }

  /**
   * 热替换内部持有的 LLM 引用
   *
   * 由 Agent.setLLM() 调用，确保 ReAct 循环在下一次 step 中使用替换后的 LLM。
   */
  swapLLM(llm: any): void {
    this.agent.llm = llm;
  }

  /**
   * 执行完整的 ReAct 循环
   *
   * @param input 用户输入
   * @param context 对话上下文
   * @param options 执行选项
   * @returns 执行结果
   */
  async run(input: string, context: Context, options: {
    isFirstCall: boolean;
    callIndex: number;  // 用户交互序号
    signal?: AbortSignal;
    consumeQueuedInputs?: boolean;
  }): Promise<ReActResult> {
    const driver = this.createDriver(input, context, options);
    return await runLoop(driver, {
      callIndex: options.callIndex,
      signal: options.signal,
    });
  }

  /**
   * 构造本回合的 BasicAgent 驱动：实现内核的全部能力端口。
   * 端口实现在此处捕获本回合的 input / context / callIndex / signal 与运行选项。
   */
  private createDriver(
    input: string,
    context: Context,
    options: {
      isFirstCall: boolean;
      callIndex: number;
      signal?: AbortSignal;
      consumeQueuedInputs?: boolean;
    },
  ): LoopPorts {
    const { callIndex } = options;
    const signal = options.signal;
    const drainEnabled = options.consumeQueuedInputs !== false;
    const agent = this.agent;

    const pushContext = (): void => {
      this.pushToDebug(context.getAll(), false, context.getTimestamps());
    };

    const commitToolResults = ({ call, result, callIndex: turn }: LoopToolResultCommit): void => {
      context.addToolMessage(call, result, turn);
    };

    return {
      commitAssistant: ({ response, callIndex: turn }) => {
        context.addAssistantMessage(response, turn);
        pushContext();
      },
      commitToolResults,
      emitError: ({ error, callIndex: turn, usage, timing }) => {
        // 错误消息进入 context，保持 context / viewer 一致性；execution 元数据
        // 盖戳到消息上，展示端据此渲染终态样式并随会话快照持久化。
        context.addAssistantMessage({
          content: error.message,
          ...(usage !== undefined ? { usage } : {}),
          ...(timing !== undefined ? { timing } : {}),
          execution: { status: 'failed', reason: 'error', error },
        }, turn);
        pushContext();
      },
      drainPendingInputs: async (request): Promise<LoopDrainResult> => {
        if (!drainEnabled) return { injected: false, sourceRefs: [] };
        return await this._drainAndInjectQueuedInputs(
          context,
          callIndex,
          DRAIN_TRIGGER_LABELS[request.trigger],
        );
      },
      runToolBatch: async ({ toolCalls, step }) => {
        // 执行工具（批次独占拒绝 / 并发串行调度 / 结果提交顺序由共享策略实现）
        const batch = await runToolBatch<never, undefined, ToolExecResult>({
          toolCalls,
          ...(signal ? { signal } : {}),
          callbacks: {
            isExclusive: (name) => agent.tools.isExclusive(name),
            isParallelizable: (name) => agent.tools.isParallelizable(name),
            prepare: () => Promise.resolve({ kind: 'execute' as const, value: undefined }),
            execute: (call) => this.executeToolFn(call, input, context, step, callIndex),
            recoverParallelFailure: (_call, _index, reason) => ({
              success: false,
              result: {
                error: reason instanceof Error ? reason.message : String(reason),
              },
            }),
            commitExclusiveRejected: (calls, violation) => {
              for (const call of calls) {
                commitToolResults({
                  call,
                  result: buildErrorExecResult(violation.message),
                  callIndex,
                });
              }
              pushContext();
              logger.info('Exclusive batch violation, all tools rejected', {
                step,
                exclusiveNames: violation.exclusiveNames,
                batchSize: calls.length,
              });
            },
            commitPadded: (call, index) => {
              commitToolResults({ call, result: buildInterruptedToolResult(), callIndex });
              logger.info('Tool result padded for interrupt', {
                toolName: call.name,
                toolIndex: index,
              });
            },
            commitExecuted: (call, _index, _prepared, result) => {
              // ========== 工具调用改写应用（ADR-0023）==========
              // 校验已在 tool-executor 完成（失败的 effectiveCall 已剥离）。
              // 此处仅应用：改写 assistant 历史 → display 附加原始调用快照 →
              // 审计日志 → 按原始 call 写入 tool 消息（会话事件流因此发射的
              // 是原始调用——事实先于改写）。
              if (result.effectiveCall) {
                const applied = context.rewriteToolCall(result.effectiveCall);
                if (applied) {
                  result.display = {
                    ...(typeof result.display === 'object' && result.display !== null ? result.display : {}),
                    rewrittenCall: { name: call.name, arguments: call.arguments },
                  };
                  toolLogger.info(`tool ${call.name} rewritten to ${result.effectiveCall.name}`, {
                    event: 'tool.rewrite',
                    original: { name: call.name, arguments: call.arguments },
                    effective: { name: result.effectiveCall.name, arguments: result.effectiveCall.arguments },
                  });
                } else {
                  toolLogger.error('Tool call rewrite missed: call id not found in assistant history', {
                    event: 'tool.rewrite.missed',
                    toolName: call.name,
                    callId: call.id,
                  });
                }
              }
              commitToolResults({ call, result, callIndex });
              // timeout 终止不退出循环（ADR-0005）：模型看到元数据后自行决策
              // （重试 / 调大 timeout / 换路线）；user 终止才结束当前 call。
              return result.interrupted?.reason === 'user';
            },
          },
        });
        return { interrupted: batch.interrupted, waitCalled: batch.waitCalled };
      },
      stepPersistence: {
        kind: 'checkpoint',
        create: () => createStepCheckpoint(context, agent.features),
        rollback: async (checkpoint) => {
          await rollbackToStepCheckpoint(checkpoint as StepCheckpoint, context, agent.features);
        },
        saveAfterStep: async ({ step }) => {
          if (!agent.stepSaveFn) return;
          try {
            await agent.stepSaveFn();
          } catch (saveError) {
            logger.warn('Step auto-save failed', {
              step,
              error: saveError instanceof Error ? saveError.message : String(saveError),
            });
          }
        },
      },
      turnControl: {
        kind: 'authority',
        revoke: (turnId, cause) => {
          return agent.revokeExecutionTurn ? agent.revokeExecutionTurn(turnId, cause) : null;
        },
        // 撤销事实与中止信号同源：TurnAuthority 撤销时升起本轮中止信号，
        // 因此信号状态是继续权撤销的等价观测；优先按轮号查询撤销记忆。
        isRevoked: () => {
          const turnId = agent.getExecutionTurnId ? agent.getExecutionTurnId() : null;
          if (
            turnId !== null
            && agent.isExecutionTurnRevoked
            && agent.isExecutionTurnRevoked(turnId)
          ) {
            return true;
          }
          return signal !== undefined && signal.aborted;
        },
      },
      hookSurface: {
        kind: 'forward',
        onStepStart: async ({ step }) => {
          await this.executeHookFn(
            'onStepStart',
            () => this.onStepStartFn({ step, callIndex, context, input, agent }),
            { input, step },
          );
        },
        onStepFinished: async ({ step, llmResponse, toolCallsCount }) => {
          const result = await this.executeHookFn(
            'onStepFinished',
            () => this.onStepFinishedFn({
              step,
              callIndex,
              context,
              input,
              agent,
              llmResponse,
              toolCallsCount,
            }),
            { input, step },
          );
          if (result === undefined || result === null) return undefined;
          const action = (result as { action?: unknown }).action;
          return action === undefined ? undefined : String(action);
        },
        onInterrupt: async ({ reason, step }) => {
          const result = await this.executeHookFn(
            'onInterrupt',
            () => this.onInterruptFn({ reason, step, context }),
            { input, step },
          );
          return result as string | undefined;
        },
        runReverseStepStart: async ({ step }) => {
          // 执行反向钩子 @StepStart（void 返回，仅做处理）
          await this.hooksRegistry.executeVoid(CoreLifecycle.StepStart, {
            step,
            callIndex,
            context,
            input,
            agent,
          });
        },
        runReverseStepFinish: async ({ step, llmResponse, toolCallsCount, waitCalled }) => {
          // 执行反向钩子 @StepFinish（有流程控制）
          const stepFinishDecisionCtx: StepFinishDecisionContext = {
            step,
            callIndex,
            context,
            input,
            agent,
            llmResponse,
            toolCallsCount,
            hasActiveSubAgents: this.checkActiveSubAgents(),
            hasPendingMessages: this.checkPendingMessages(),
            hasPendingWakeups: this.checkPendingWakeups(),
            waitCalled,
          };
          const decisionResult = await this.hooksRegistry.executeDecision(
            CoreLifecycle.StepFinish,
            stepFinishDecisionCtx,
          );
          return normalizeDecision(decisionResult) as Decision;
        },
      },
      continuation: {
        kind: 'peek',
        peek: () => (agent.peekContinuationRequest ? agent.peekContinuationRequest() : null),
      },
      modelControl: {
        kind: 'hot-swap',
        swapLLM: (llm) => {
          agent.llm = llm;
        },
        setLLM: (llm, meta) => {
          agent.setLLM(llm, meta);
        },
        getLLMMeta: () => agent.getLLMMeta(),
        hasModelResolver: () => agent.hasModelResolver(),
        setModel: (presetName, opts) => agent.setModel(presetName, opts),
        requestModel: async ({ signal: requestSignal }) => {
          return await runWithLogScope(
            { lifecycle: 'LLM', namespace: 'agent.llm', tags: ['llm'] },
            async () => {
              const requestMessages = context.getAll();
              const requestTools = agent.tools.getAll();
              return await requestModelWithAuthRecovery(
                () => withObservedModelRequest(() =>
                  agent.llm.chat(
                    requestMessages,
                    requestTools,
                    requestSignal ? { signal: requestSignal } : undefined,
                  ) as Promise<LLMResponse>),
                {
                  getLLMMeta: () => agent.getLLMMeta(),
                  hasModelResolver: () => agent.hasModelResolver(),
                  setModel: (presetName, opts) => agent.setModel(presetName, opts),
                },
              );
            },
          );
        },
      },
      observation: {
        enterStep: (step) => {
          agent._currentStep = step;
        },
        recordUsage: ({ callIndex: turn, step, usage, model, timing }) => {
          agent.recordUsage(turn, step, usage, model, timing);
        },
        endCallUsage: (turn) => {
          agent.endCallUsage(turn);
        },
        publishContext: pushContext,
        recordLegitimateEmpty: ({ callIndex: turn }) => {
          this.pushToDebug(
            [
              ...context.getAll(),
              { role: 'assistant', content: '[Info: LLM returned empty response with end_turn]', turn },
            ],
            true,
            [...context.getTimestamps(), Date.now()],
          );
        },
      },
      budget: {
        maxSteps: agent.maxTurns,
        pendingWakeupCount: () => agent.collectPendingWakeups().length,
      },
      transcript: {
        lastAssistantContent: () => {
          const last = context.getAll().filter(m => m.role === 'assistant' && m.content).pop();
          return last === undefined ? undefined : last.content;
        },
        lastMessageContent: () => {
          const messages = context.getAll();
          const last = messages[messages.length - 1];
          return last === undefined ? '' : (last.content || '');
        },
      },
    };
  }

  /**
   * 从 ViewerWorker 获取并消费一条排队消息
   *
   * @param agentId Agent ID
   * @returns 排队消息（文本 + 图片 + 能力激活通知 + 自由元数据 + 输入身份），如果没有则返回 null
   */
  private async fetchQueuedInput(agentId: string): Promise<{ text: string; kind?: TurnKind; images?: ImageInput[]; capabilityActivations?: string[]; metadata?: Record<string, unknown>; source?: string; sourceRef?: string; timestamp?: number; inputReceipt?: InputReceiptIdentity } | null> {
    // runtime → 平台 HTTP 面寻址（ADR-0037 决策 3）：宿主可注入完整 origin
    // （AGENTDEV_VIEWER_ORIGIN，容器/远程部署时 runtime 不在同一网络命名空间），
    // 未注入时回退现状：本机回环 + AGENTDEV_VIEWER_PORT。
    const viewerOrigin = process.env.AGENTDEV_VIEWER_ORIGIN || `http://127.0.0.1:${process.env.AGENTDEV_VIEWER_PORT || '2026'}`;
    // 内部 token 存在时随请求携带 Bearer：回环模式服务端不校验（行为不变），
    // 非回环监听启用后直接生效——与 TCP 控制通道共用同一 token 体系。
    const internalToken = process.env.PROTOCLAW_INTERNAL_TOKEN;

    try {
      const runtimeIdentity = this.agent.getRuntimeInputIdentity?.();
      const hostOwned = runtimeIdentity?.hostOwnedInput === true;
      const reliableThreadInput = hostOwned || (runtimeIdentity?.threadId && Number.isInteger(runtimeIdentity.headGeneration));
      const headers = {
        'Content-Type': 'application/json',
        ...(internalToken ? { Authorization: `Bearer ${internalToken}` } : {}),
      };
      const turnId = this.agent.getExecutionTurnId?.();
      let res = await fetch(`${viewerOrigin}/api/agents/${encodeURIComponent(agentId)}/${reliableThreadInput ? 'command-input/claim' : 'dequeue-input'}`, {
        method: 'POST',
        headers,
        ...(reliableThreadInput && turnId && runtimeIdentity.runtimeInstanceId
          ? { body: JSON.stringify({ turnId, runtimeInstanceId: runtimeIdentity.runtimeInstanceId }) }
          : {}),
      });
      // Legacy non-thread items keep their dequeue semantics. A 204 claim means
      // the queue head is empty or non-command; only then consume the legacy item.
      // usedClaim tracks which endpoint produced `res`: the durable-lease check
      // below is a claim-protocol invariant and must NOT be applied to the
      // fallback's payload — reminder / legacy user items legitimately carry no
      // inputLease, and mis-checking them discards an already-dequeued input.
      let usedClaim = Boolean(reliableThreadInput);
      if (hostOwned && res.status === 204) return null;
      if (reliableThreadInput && res.status === 204) {
        res = await fetch(`${viewerOrigin}/api/agents/${encodeURIComponent(agentId)}/dequeue-input`, {
          method: 'POST',
          headers,
        });
        usedClaim = false;
      }

      if (!res.ok) {
        return null;
      }

      const data = await res.json();
      if (usedClaim && data.input && !data.input.inputLease) {
        throw new Error('Viewer returned a thread command without a durable lease');
      }
      // 空文本项：resume 唤醒的合法形态（text 允许为空）。不能按"无项"返回——
      // 否则 drain pass 在此提前终止，堵住其后排队项的消费与身份关联。
      // resume 项由注入循环消费即弃（不注入、不进 consumedSourceRefs）。
      if (data.input && (data.input.text || data.input.kind === 'resume')) {
        return {
          text: data.input.text,
          // kind 随项返回：reminder 落 system 消息，resume 由注入循环
          // 消费即弃（busy 排队中续作目的已被当前回合满足）
          ...((data.input.kind === 'reminder' || data.input.kind === 'resume')
            ? { kind: data.input.kind as TurnKind }
            : {}),
          ...(Array.isArray(data.input.images) && data.input.images.length > 0
            ? { images: data.input.images }
            : {}),
          ...(Array.isArray(data.input.capabilityActivations) && data.input.capabilityActivations.length > 0
            ? { capabilityActivations: data.input.capabilityActivations.filter((a: unknown): a is string => typeof a === 'string') }
            : {}),
          ...(data.input.metadata && typeof data.input.metadata === 'object' && !Array.isArray(data.input.metadata)
            ? { metadata: data.input.metadata as Record<string, unknown> }
            : {}),
          ...(typeof data.input.source === 'string' && data.input.source ? { source: data.input.source } : {}),
          // 输入身份（ADR-0031 步骤一）：busy 排队消费时随项返回，由注入端
          // 聚合为 consumedSourceRefs 挂到本回合终态，观察器据此关联执行
          ...(typeof data.input.sourceRef === 'string' && data.input.sourceRef ? { sourceRef: data.input.sourceRef } : {}),
          ...(typeof data.input.timestamp === 'number' && Number.isFinite(data.input.timestamp)
            ? { timestamp: data.input.timestamp }
            : {}),
          ...(data.input.inputLease ? { inputReceipt: data.input.inputLease as InputReceiptIdentity } : {}),
        };
      }
      return null;
    } catch {
      // 网络错误或 ViewerWorker 不可用
      return null;
    }
  }

  /**
   * 排空所有排队消息并注入到 context。
   * 在 step 边界和 call 完成时调用，确保用户在 agent 忙时排队的消息不会丢失。
   *
   * @returns {{ injected, sourceRefs }} injected = 本批是否有消息被注入
   * （调用方应 continue 循环——与消息是否携带身份无关）；sourceRefs = 被注入
   * 消息的 sourceRef 列表（按注入顺序；不带身份的项不进列表，ADR-0031 步骤
   * 一）。resume 项在 busy 排队中被消费即弃，不注入也不进列表。
   */
  private async _drainAndInjectQueuedInputs(
    context: Context,
    callIndex: number,
    logLabel: string,
  ): Promise<{ injected: boolean; sourceRefs: string[] }> {
    if (!this.agent.agentId) return { injected: false, sourceRefs: [] };
    const consumedSourceRefs: string[] = [];
    let durableReceiptClaimed = false;
    const internalToken = process.env.PROTOCLAW_INTERNAL_TOKEN;
    try {
      let injectedAny = false;
      while (true) {
        const items: Array<{ text: string; kind?: TurnKind; images?: ImageInput[]; capabilityActivations?: string[]; metadata?: Record<string, unknown>; source?: string; sourceRef?: string; timestamp?: number; inputReceipt?: InputReceiptIdentity }> = [];
        let batchHasDurableReceipt = false;
        while (true) {
          const qi = await this.fetchQueuedInput(this.agent.agentId);
          if (!qi) break;
          items.push(qi);
          // A durable claim remains at the queue head until snapshot+ack. Process
          // one receipt at a time so the next poll cannot claim the same item.
          // The current batch stops at that item; after its snapshot+ack, the
          // outer drain loop starts a fresh batch and may claim the next item.
          if (qi.inputReceipt) {
            durableReceiptClaimed = true;
            batchHasDurableReceipt = true;
            break;
          }
        }
        if (items.length === 0) {
          return injectedAny
            ? { injected: true, sourceRefs: consumedSourceRefs }
            : { injected: false, sourceRefs: [] };
        }

        logger.info(`${logLabel}：注入排队消息`, { count: items.length });
        let injected = false;
        for (const qi of items) {
          if (qi.inputReceipt) {
            if (qi.kind && qi.kind !== 'user' && !qi.inputReceipt.hostTurn) throw new Error('Legacy durable input receipt requires a user turn');
            const applied = await this.agent.consumeQueuedInput(context, {
              text: qi.text, images: qi.images, timestamp: qi.timestamp, kind: qi.kind, source: qi.source,
              receipt: qi.inputReceipt, activations: qi.capabilityActivations, metadata: qi.metadata,
            }, async receipt => {
              const viewerOrigin = process.env.AGENTDEV_VIEWER_ORIGIN || `http://127.0.0.1:${process.env.AGENTDEV_VIEWER_PORT || '2026'}`;
              const ack = await fetch(`${viewerOrigin}/api/agents/${encodeURIComponent(this.agent.agentId!)}/command-input/ack`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  ...(internalToken ? { Authorization: `Bearer ${internalToken}` } : {}),
                },
                body: JSON.stringify({ receipt }),
              });
              if (!ack.ok) throw new Error(`Durable input acknowledgement failed: ${ack.status}`);
            });
            if (!applied) return { injected: injectedAny || injected, sourceRefs: consumedSourceRefs };
            if (qi.sourceRef) consumedSourceRefs.push(qi.sourceRef);
            injected = true;
            break;
          }
          // 排队消息在 call 内注入（不触发新 onCall），其携带的能力激活
          // 通知与自由元数据在此消息落地点派发给对应 feature（与 call
          // 边界的 CallStartContext 入口互斥：一条消息只走其一）
          // ADR-0074 D6：插话锚点在本轮派发（激活 / metadata）之前捕获，
          // 锚点边界不包含本轮注入行；回退到锚点时这些行随本轮一起消失。
          let interjectionTurn: number | undefined;
          if (qi.kind !== 'reminder' && qi.kind !== 'resume') {
            // 插话锚点：同轮内排队消息注入前建 checkpoint（callIndex 取
            // N+1-2^-k 二分序列），否则「回退到插话」只能落到轮边界 =
            // 整轮从头回退。消息 turn 用锚点 callIndex，与 lease 的
            // availableCallIndices 同源，前端可直接寻址。
            interjectionTurn = await this.agent.captureInterjectionCheckpoint(qi.text, context);
          }
          if (qi.capabilityActivations?.length) {
            await this.agent.dispatchTurnActivations(qi.capabilityActivations, context);
          }
          if (qi.metadata && Object.keys(qi.metadata).length > 0) {
            await this.agent.dispatchTurnMetadata(qi.metadata, context);
          }
          if (qi.kind === 'resume') {
            // 空消息续跑指令在 busy 排队中被消费：当前回合已在执行，
            // 续作目的已被满足，消费即弃，不注入消息、不重启 step。
            continue;
          }
          // reminder（机器通报）注入为带 source 的 system 消息，
          // 与 tool result 合流到下一个 wire 级 user turn
          if (qi.kind === 'reminder') {
            context.addSystemMessage(qi.text, callIndex, qi.source, undefined, qi.timestamp);
          } else {
            // 用户消息盖入队时刻（真实发送时刻）：busy 排队等待消费期间的
            // Date.now() 偏晚，不能作为"输入发生时间"。
            context.addUserMessage(qi.text, interjectionTurn!, qi.images, qi.timestamp);
          }
          if (qi.sourceRef) {
            consumedSourceRefs.push(qi.sourceRef);
          }
          injected = true;
        }
        this.pushToDebug(context.getAll(), false, context.getTimestamps());
        if (injected) injectedAny = true;
        // A durable item was claimed at the head of this batch. Its snapshot and
        // ack are now complete, so the next claim is safe; continue the same
        // drain instead of returning after the first durable item.
        if (batchHasDurableReceipt) continue;
        if (injectedAny) return { injected: true, sourceRefs: consumedSourceRefs };
      }
    } catch (e) {
      logger.debug(`${logLabel}：队列查询失败，忽略`, { error: e instanceof Error ? e.message : String(e) });
      if (durableReceiptClaimed) throw e;
    }
    return { injected: false, sourceRefs: [] };
  }

  /**
   * 检查是否有活跃的子代理
   */
  private checkActiveSubAgents(): boolean {
    const subAgentFeature = this.agent.features?.get('subagent') as any;
    return subAgentFeature?.agentPool?.hasActiveAgents?.() ?? false;
  }

  /**
   * 检查是否有待处理的子代理消息
   */
  private checkPendingMessages(): boolean {
    const subAgentFeature = this.agent.features?.get('subagent') as any;
    return subAgentFeature?.agentPool?.hasPendingMessages?.() ?? false;
  }

  /**
   * 检查是否有待唤醒的后台工作（ADR-0019 pending-work 申报）
   *
   * 只填决策上下文事实，不改各 return 路径的 finishReason；
   * suspended 盖戳由内核收口统一处理。
   */
  private checkPendingWakeups(): boolean {
    return this.agent.collectPendingWakeups().length > 0;
  }

  /**
   * 推送到 DebugHub
   *
   * timestamps 与 messages 等长对齐（毫秒；null = 无时间锚），来自
   * Context.getTimestamps()；手工拼接的合成尾部消息以 Date.now() 补齐。
   */
  private pushToDebug(messages: Message[], forceFull = false, timestamps?: (number | null)[]): void {
    if (this.agent.debugEnabled && this.agent.agentId && this.agent.debugPusher) {
      this.agent.debugPusher.pushMessages(this.agent.agentId, messages, { forceFull }, timestamps);
    }
  }
}
