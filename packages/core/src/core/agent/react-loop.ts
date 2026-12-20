/**
 * ReAct 循环执行器
 *
 * 封装完整的 ReAct 循环逻辑
 *
 * 概念：
 * - Call（调用）: 用户一次完整的输入-输出交互
 * - Step（步骤）: ReAct 循环中的单次迭代（一次 LLM 调用 + 工具执行）
 */

import type { Context } from '../context.js';
import type { ToolExecResult } from '../context.js';
import type { ToolRegistry } from '../tool.js';
import type { ToolCall, LLMResponse, Message, UsageInfo, ImageInput, LLMMeta, TurnKind, Tool, InputReceiptIdentity, WorkThreadCommandIdentity, LLMRequestTiming } from '../types.js';
import type { HookResult, StepFinishDecisionContext, PendingWakeup, ExecutionError } from '../lifecycle.js';
import type { CallFinishReason, CallOutcome } from '../lifecycle.js';
import type { ReActResult, DebugPusher } from './types.js';
import type { AgentFeature } from '../feature.js';
import type { HooksRegistry } from '../hooks-registry.js';
import type { CallContinuationRequest } from '../continuation.js';
import type { ModelUsageKey } from '../usage.js';
import type { StagedInputReceipt } from '../session-store.js';
import { CoreLifecycle, Decision, normalizeDecision } from '../lifecycle.js';
import { createStepCheckpoint, rollbackToStepCheckpoint } from '../checkpoint.js';
import { createLogger, runWithLogScope } from '../logging.js';
import { ClassifiedAPIError, AuthRequiredError, AUTH_REQUIRED_CATEGORY } from '../api-errors.js';
import { getRetryDelay, sleep } from '../retry.js';
import { withObservedModelRequest } from '../notification.js';

const logger = createLogger('agent.react');
// ADR-0023 改写事件日志：与 tool-executor 同 namespace（agent.tool），
// 便于按命名空间聚合审计改写对照记录。
const toolLogger = createLogger('agent.tool');

/**
 * ReAct 循环执行器类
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
   * 由 Agent.setLLM() 调用，确保 ReAct 循环在下一次 step 中使用新 LLM。
   */
  swapLLM(llm: any): void {
    this.agent.llm = llm;
  }

  /**
   * LLM 调用 + 运行中凭证失效恢复（ADR-0028）
   *
   * auth 错误（HTTP 401/403 → errorType 'auth_error'）表示请求已到达服务端
   * 但被拒绝——凭证以字符串快照焊死在 LLM 实例里，运行中失效后无自愈路径。
   * 恢复编排：setModel 以当前 preset 重 resolve 换新实例（凭证轮换 = 实例轮换），
   * 然后用新实例把当前失败的那次调用重试一次。
   *
   * 边界：
   * - 每次 auth 错误只做一轮恢复；重试仍 auth 错误则以 auth_required 终止，无冷却自动循环
   * - 仅覆盖请求被拒形态；流中途连接断开走 connection_error 既有语义
   * - 恢复条件：已注入 modelResolver 且 getLLMMeta().presetName 存在；不满足时按原错误路径终止
   * - setModel 必须透传当前 thinkingEffort：省略该 opts 时按 preset 默认档位重 resolve，
   *   会静默重置用户运行档位
   */
  private async chatWithAuthRecovery(
    messages: Message[],
    tools: Tool[],
    signal: AbortSignal | undefined,
  ): Promise<LLMResponse> {
    const request = () => withObservedModelRequest(() =>
      this.agent.llm.chat(messages, tools, signal ? { signal } : undefined) as Promise<LLMResponse>);
    try {
      return await request();
    } catch (caughtError) {
      const isAuthError = caughtError instanceof ClassifiedAPIError && caughtError.errorType === 'auth_error';
      if (!isAuthError) throw caughtError;
      const authError = caughtError;

      const meta = this.agent.getLLMMeta();
      if (!this.agent.hasModelResolver() || !meta?.presetName) throw caughtError;

      // 档位透传：meta 带 thinkingEffort 键（含显式 null 清档）则原样透传，保持用户运行档位；
      // 键不存在（从未设置）时不传，按 preset 默认档位重造。
      const swapOpts: { thinkingEffort?: string | null; source: string } = { source: 'auth-recovery' };
      if (meta.thinkingEffort !== undefined) swapOpts.thinkingEffort = meta.thinkingEffort;

      logger.info('Auth error from LLM, attempting credential recovery via setModel', {
        presetName: meta.presetName,
        statusCode: authError.statusCode,
      });
      const swapped = this.agent.setModel(meta.presetName, swapOpts);
      if (!swapped) {
        // resolver 解析失败（名字不存在 / 凭证可能已被清理）→ 恢复不可行
        logger.warn('Auth recovery aborted: model preset could not be resolved', { presetName: meta.presetName });
        throw new AuthRequiredError(authError);
      }

      // 用新 LLM 实例重试当前失败的那次调用（setLLM 已同步本 runner 的 llm 引用）
      try {
        return await request();
      } catch (retryError) {
        if (retryError instanceof ClassifiedAPIError && retryError.errorType === 'auth_error') {
          logger.warn('Auth recovery retry still rejected as auth error', { presetName: meta.presetName });
          throw new AuthRequiredError(retryError);
        }
        throw retryError;
      }
    }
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
    const { callIndex, signal } = options;
    const drainQueuedInputs = (label: string) => options.consumeQueuedInputs === false
      ? { injected: false, sourceRefs: [] }
      : this._drainAndInjectQueuedInputs(context, callIndex, label);
    logger.debug('ReAct loop started', { callIndex, hasSignal: !!signal, signalAborted: signal?.aborted });

    // ========== ReAct 循环 ==========
    let completed = false;
    let finalResponse = '';
    let finishReason: CallFinishReason = 'limit_reached';
    let error: CallOutcome['error'];
    let providerStopReason: string | null | undefined;
    // 本回合内经 step 边界注入的排队输入身份（按注入顺序累积；ADR-0031 步骤一）
    const consumedSourceRefs: string[] = [];

    outerLoop:
    for (let step = 0; step < this.agent.maxTurns; step++) {
      const stepResult = await runWithLogScope({
        step,
        namespace: 'agent.step',
        tags: ['react-step', `step:${step}`],
      }, async () => {
        const checkpoint = createStepCheckpoint(context, this.agent.features);
        this.agent._currentStep = step;
        logger.debug('Step started', { step, callIndex });

        try {
          // 检查中断信号
          if (signal?.aborted) {
            logger.info('Step skipped due to interrupt', { step });
            return 'interrupted' as const;
          }

          // 推送消息到 DebugHub
          this.pushToDebug(context.getAll(), false, context.getTimestamps());

          // ========== Step Start ==========
          await this.executeHookFn(
            'onStepStart',
            () => this.onStepStartFn({ step, callIndex, context, input, agent: this.agent }),
            { input, step }
          );

          // 执行反向钩子 @StepStart（void 返回，仅做处理）
          await this.hooksRegistry.executeVoid(CoreLifecycle.StepStart, { step, callIndex, context, input, agent: this.agent });

          // 执行 LLM 调用（空响应时 step 内重试）
          const MAX_EMPTY_RETRIES = 5;
          let response!: LLMResponse;
          let hasToolCalls = false;
          for (let emptyAttempt = 0; emptyAttempt <= MAX_EMPTY_RETRIES; emptyAttempt++) {
            const llmStartTime = Date.now();
            // 模型归因以请求发出时刻的 meta 为准：mid-turn swap 会即时替换 llm
            // 引用，而用量在响应返回后才记录，必须用发出时的快照归因。
            const modelAtRequest = this.agent.getLLMMeta();
            response = await runWithLogScope({
              lifecycle: 'LLM',
              namespace: 'agent.llm',
              tags: ['llm'],
            }, async () => await this.chatWithAuthRecovery(
              context.getAll(),
              this.agent.tools.getAll(),
              signal
            ));
            const llmDuration = Date.now() - llmStartTime;

            logger.debug('LLM response received', {
              step,
              durationMs: llmDuration,
              toolCallsCount: response.toolCalls?.length ?? 0,
              hasContent: !!response.content,
              stopReason: response.stopReason,
            });
            providerStopReason = response.stopReason;

            // 收集用量数据（计时按每次请求记：空响应重试会多次发请求，按 step 记会把首字算大）
            if (response.usage) {
              this.agent.recordUsage(callIndex, step, response.usage, {
                ...(modelAtRequest.modelName ? { modelName: modelAtRequest.modelName } : {}),
                ...(modelAtRequest.presetName ? { presetName: modelAtRequest.presetName } : {}),
              }, response.timing);
            }

            // A truncated response cannot authorize tools: even valid-looking
            // arguments may be only part of the intended batch. Keep text and
            // thinking only, before writing history or consulting policy hooks.
            const outputTruncated = response.stopReason === 'max_tokens' || response.stopReason === 'length';
            if (outputTruncated) {
              response = { ...response, toolCalls: undefined };
              if (!response.content?.trim()) {
                const message = '模型输出达到长度上限，但尚未产生正文。请调整输出或思考预算后重试。';
                const truncationError: ExecutionError = { category: 'output_truncated', message, retryable: false };
                context.addAssistantMessage({
                  content: message,
                  usage: response.usage,
                  ...(response.timing ? { timing: withEmptyRetries(response.timing, emptyAttempt) } : {}),
                  execution: { status: 'failed', reason: 'error', error: truncationError },
                }, callIndex);
                this.pushToDebug(context.getAll(), false, context.getTimestamps());
                return {
                  completed: false, finalResponse: message, turns: step + 1,
                  finishReason: 'error' as const, error: truncationError,
                  model: { providerStopReason },
                };
              }
            }
            hasToolCalls = !!(response.toolCalls && response.toolCalls.length > 0);

            // 空响应重试逻辑：无 content 且无 toolCalls
            if (!response.content && !hasToolCalls) {
              const stopReason = response.stopReason;
              const isLegitimateEmpty = stopReason === 'end_turn' || stopReason === 'stop';

              if (isLegitimateEmpty) {
                // 合法空响应（模型主动结束但无内容），不重试
                this.pushToDebug([
                  ...context.getAll(),
                  { role: 'assistant', content: '[Info: LLM returned empty response with end_turn]', turn: callIndex },
                ], true, [...context.getTimestamps(), Date.now()]);
                break; // 跳出重试循环，进入正常完成流程
              }

              // 异常空响应，尝试重试
              if (emptyAttempt < MAX_EMPTY_RETRIES) {
                const delayMs = getRetryDelay(emptyAttempt + 1);
                logger.info('LLM returned empty response, retrying in step', {
                  step,
                  callIndex,
                  attempt: emptyAttempt + 1,
                  delayMs,
                  stopReason,
                });
                // 重试过程不进消息流：退避总等待仅数秒，保持对话区干净
                // 检查中断信号
                if (signal?.aborted) {
                  logger.info('Empty response retry skipped due to interrupt', { step });
                  break;
                }
                await sleep(delayMs, signal);
                continue; // 重试 LLM 调用
              }

              // 重试耗尽：按失败终态落正式消息（execution 盖戳随会话快照持久化），
              // 渲染与 API 错误同构。此前是 viewer-only 幽灵消息，runtime 重启后消失。
              logger.warn('LLM returned empty response after retries', {
                step,
                callIndex,
                attempts: MAX_EMPTY_RETRIES + 1,
                stopReason,
              });
              const errorMsg = `模型连续返回空响应（已重试 ${MAX_EMPTY_RETRIES} 次），请检查模型配置或稍后重试`;
              const emptyError: ExecutionError = {
                category: 'runtime_error',
                message: errorMsg,
                retryable: true,
              };
              context.addAssistantMessage({
                content: errorMsg,
                execution: { status: 'failed', reason: 'error', error: emptyError },
              }, callIndex);
              this.pushToDebug(context.getAll(), false, context.getTimestamps());
              return {
                completed: false,
                finalResponse: errorMsg,
                turns: step + 1,
                finishReason: 'error' as const,
                error: emptyError,
                ...(providerStopReason !== undefined ? { model: { providerStopReason } } : {}),
              };
            } else {
              // 正常响应（有 content 或有 toolCalls），添加到 context。
              // 消息上的计时取成功那次请求，并盖戳 step 内的空响应重试次数。
              if (response.timing) {
                response = { ...response, timing: withEmptyRetries(response.timing, emptyAttempt) };
              }
              context.addAssistantMessage(response, callIndex);
              this.pushToDebug(context.getAll(), false, context.getTimestamps());
            }
            break; // 正常响应或重试结束，跳出重试循环
          }

          if (!hasToolCalls) {
          // 无工具调用：执行 StepFinish 钩子
            const stepFinishResult = await this.executeHookFn(
              'onStepFinished',
              () => this.onStepFinishedFn({
                step,
                callIndex,
                context,
                input,
                agent: this.agent,
                llmResponse: response,
                toolCallsCount: 0,
              }),
              { input, step }
            );

          // 执行反向钩子 @StepFinish（有流程控制）
            const stepFinishDecisionCtx: StepFinishDecisionContext = {
              step,
              callIndex,
              context,
              input,
              agent: this.agent,
              llmResponse: response,
              toolCallsCount: 0,
              hasActiveSubAgents: this.checkActiveSubAgents(),
              hasPendingMessages: this.checkPendingMessages(),
              hasPendingWakeups: this.checkPendingWakeups(),
              waitCalled: false,
            };
            const decisionResult = await this.hooksRegistry.executeDecision(CoreLifecycle.StepFinish, stepFinishDecisionCtx);
            const stepFinishDecision = normalizeDecision(decisionResult);

          // 处理钩子返回的控制流指令
             if (stepFinishResult?.action === 'end') {
               completed = true;
               finalResponse = response.content;
               finishReason = 'completed';
               logger.info('Step ended call via forward hook', { step });
               return 'break';
             }

           // 处理反向钩子的决策
             if (stepFinishDecision === Decision.Deny) {
               completed = true;
               finalResponse = response.content;
               finishReason = 'completed';
               logger.info('Step ended call via reverse hook deny', { step });
               return 'break';
             }

          // 如果反向钩子要求继续（Approve），不结束循环
            if (stepFinishDecision === Decision.Approve || stepFinishResult?.action === 'continue') {
              logger.debug('Step requested continuation without tools', { step });
              return 'continue';
            }

            // No policy accepted the partial output (disabled or budget spent).
            // Preserve the body, but never report a truncated response as success.
            if (response.stopReason === 'max_tokens' || response.stopReason === 'length') {
              const message = '模型正文输出达到长度上限，未自动继续。';
              const truncationError: ExecutionError = { category: 'output_truncated', message, retryable: false };
              context.addAssistantMessage({
                content: message,
                execution: { status: 'failed', reason: 'error', error: truncationError },
              }, callIndex);
              this.pushToDebug(context.getAll(), false, context.getTimestamps());
              return {
                completed: false, finalResponse: message, turns: step + 1,
                finishReason: 'error' as const, error: truncationError,
                model: { providerStopReason },
              };
            }

          // 真正结束
            logger.info('Step completed call naturally', { step });
             return { completed: true, finalResponse: response.content, turns: step + 1, finishReason: 'completed' as const };
          }

          // hasToolCalls 已确认，提取非空引用
          const toolCalls = response.toolCalls!;

        // 执行工具
          let waitCalled = false;
          let interrupted = false;
          let batchRejected = false;

          // ========== Exclusive batch pre-check ==========
          // 如果批次中包含 exclusive 工具且不止一个工具调用，整批拒绝执行
          if (toolCalls.length > 1) {
            const exclusiveNames = toolCalls
              .filter(call => this.agent.tools.isExclusive(call.name))
              .map(call => call.name);

            if (exclusiveNames.length > 0) {
              batchRejected = true;
              const namesStr = exclusiveNames.join(', ');
              const errorMsg = exclusiveNames.length === 1
                ? `The exclusive tool [${namesStr}] must be the only tool call in this assistant turn. No tool in this batch was executed. Retry with only ${namesStr}.`
                : `Multiple exclusive tools [${namesStr}] were called together. Each exclusive tool must be the only tool call in its turn. No tool in this batch was executed. Retry with a single exclusive tool.`;

              for (const call of toolCalls) {
                const failResult: ToolExecResult = {
                  success: false,
                  result: { error: errorMsg },
                };
                context.addToolMessage(call, failResult, callIndex);
              }
              this.pushToDebug(context.getAll(), false, context.getTimestamps());
              logger.info('Exclusive batch violation, all tools rejected', { step, exclusiveNames, batchSize: toolCalls.length });
            }
          }

          // ========== 结果收集 Map ==========
          const resultsMap = new Map<string, ToolExecResult>();
          // 是否有工具以 user 终止收尾（timeout 终止不算，见下方注入循环）
          let userTerminated = false;

          if (!batchRejected) {
            // ========== 分流 ==========
            const parallelCalls = toolCalls.filter(
              call => this.agent.tools.isParallelizable(call.name)
            );
            const serialCalls = toolCalls.filter(
              call => !this.agent.tools.isParallelizable(call.name)
            );

            // ========== Phase 1: 并发执行 parallelizable 工具 ==========
            if (parallelCalls.length > 0) {
              if (!signal?.aborted) {
                const parallelResults = await Promise.allSettled(
                  parallelCalls.map(call =>
                    this.executeToolFn(call, input, context, step, callIndex)
                  )
                );
                parallelCalls.forEach((call, i) => {
                  const settled = parallelResults[i];
                  if (settled.status === 'fulfilled') {
                    resultsMap.set(call.id, settled.value);
                  } else {
                    const errorMsg = settled.reason instanceof Error
                      ? settled.reason.message : String(settled.reason);
                    resultsMap.set(call.id, {
                      success: false,
                      result: { error: errorMsg },
                    });
                  }
                });
              } else {
                // 中断：为所有 parallelizable 工具补齐 interrupted result
                for (const call of parallelCalls) {
                  resultsMap.set(call.id, {
                    success: false,
                    result: { error: 'Interrupted by user' },
                  });
                }
                interrupted = true;
              }
            }

            // ========== Phase 2: 串行执行剩余工具 ==========
            for (let i = 0; i < serialCalls.length; i++) {
              const call = serialCalls[i];

              // 在执行每个工具前检查中断信号
              if (signal?.aborted) {
                interrupted = true;
                // 为当前及剩余的 serial 工具补齐 interrupted result
                for (let j = i; j < serialCalls.length; j++) {
                  resultsMap.set(serialCalls[j].id, {
                    success: false,
                    result: { error: 'Interrupted by user' },
                  });
                  logger.info('Tool result padded for interrupt', { toolName: serialCalls[j].name, toolIndex: j });
                }
                break;
              }

              if (call.name === 'wait') {
                waitCalled = true;
              }
              const result = await this.executeToolFn(call, input, context, step, callIndex);
              resultsMap.set(call.id, result);
            }

          // ========== 统一注入：按原始顺序写入 context ==========
          for (const call of toolCalls) {
            const result = resultsMap.get(call.id);
            if (result) {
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
              context.addToolMessage(call, result, callIndex);
              // timeout 终止不退出循环（ADR-0005）：模型看到元数据后自行决策
              // （重试 / 调大 timeout / 换路线）；user 终止才结束当前 call。
              if (result.interrupted?.reason === 'user') {
                userTerminated = true;
              }
            } else {
              // 安全网：结果缺失
              context.addToolMessage(call, {
                success: false,
                result: { error: 'Tool result missing (internal error)' },
              }, callIndex);
            }
          }
        } // end if (!batchRejected)

        // 如果在 tool 执行中被用户中断，结束当前 call。
        // 同时检查 signal?.aborted：当 abort 在并行工具 race 或单个工具执行期间触发时，
        // interrupted 标志不会被设置（只有 pre-check 和 serial 循环头部会设），
        // 但工具已通过 ToolInterruptError 返回了 error result，此时应立即退出。
        //
        // timeout 终止（interrupted.reason === 'timeout'）不在此列：结果已带元数据
        // 写入 context，循环继续，由模型决定下一步。
        if (interrupted || signal?.aborted || userTerminated) {
            this.pushToDebug(context.getAll(), false, context.getTimestamps());
            const lastContent = context.getAll().filter(m => m.role === 'assistant' && m.content).pop();
            finalResponse = lastContent?.content ?? response.content ?? '';
            completed = false;
            finishReason = 'cancelled';
            logger.info('Call interrupted during tool execution', { step });
            return 'interrupted' as const;
          }

          // ========== Continuation request check ==========
          // 控制工具（checkpoint/rollback）在执行期间可能登记了 continuation request。
          // 此时 tool result 已写入 Context，协议完整，可以安全结束当前 onCall segment。
          // 宿主将在 onCall 返回后通过 consumeContinuationRequest() 获取请求。
          const continuationRequest = this.agent.peekContinuationRequest?.();
          if (continuationRequest) {
            this.pushToDebug(context.getAll(), false, context.getTimestamps());
            const lastContent = context.getAll().filter(m => m.role === 'assistant' && m.content).pop();
            finalResponse = lastContent?.content ?? response.content ?? '';
            completed = false;
            logger.info('Call ending for continuation request', { step, kind: continuationRequest.kind });
            return { completed: false, finalResponse, turns: step + 1, continuationRequest, finishReason: 'continued' as const };
          }

          // 推送消息到 DebugHub
          this.pushToDebug(context.getAll(), false, context.getTimestamps());

        // ========== Step Finished（有工具调用）==========
          const stepFinishResult = await this.executeHookFn(
            'onStepFinished',
            () => this.onStepFinishedFn({
              step,
              callIndex,
              context,
              input,
              agent: this.agent,
              llmResponse: response,
              toolCallsCount: response.toolCalls?.length ?? 0,
            }),
            { input, step }
          );

        // 执行反向钩子 @StepFinish（有流程控制）
          const stepFinishDecisionCtx: StepFinishDecisionContext = {
            step,
            callIndex,
            context,
            input,
            agent: this.agent,
            llmResponse: response,
            toolCallsCount: response.toolCalls?.length ?? 0,
            hasActiveSubAgents: this.checkActiveSubAgents(),
            hasPendingMessages: this.checkPendingMessages(),
            hasPendingWakeups: this.checkPendingWakeups(),
            waitCalled,
          };
          const stepFinishDecisionResult = await this.hooksRegistry.executeDecision(CoreLifecycle.StepFinish, stepFinishDecisionCtx);
          const stepFinishDecision = normalizeDecision(stepFinishDecisionResult);

        // 处理钩子返回的控制流指令
           if (stepFinishResult?.action === 'end') {
             completed = true;
             finalResponse = response.content;
             finishReason = 'completed';
             logger.info('Step ended call after tools via forward hook', { step });
             return 'break';
           }

        // 处理反向钩子的决策
           if (stepFinishDecision === Decision.Deny) {
             completed = true;
             finalResponse = response.content;
             finishReason = 'completed';
             logger.info('Step ended call after tools via reverse hook deny', { step });
             return 'break';
           }

          if (stepFinishDecision === Decision.Approve || stepFinishResult?.action === 'continue') {
            logger.debug('Step requested continuation after tools', { step });
            return 'continue';
          }

          logger.debug('Step finished with tool calls, continuing loop by default', { step });
          return 'next';
        } catch (caughtError) {
          // 如果是中断导致的错误，不回滚，直接传播
          if (signal?.aborted || (caughtError instanceof Error && caughtError.name === 'AbortError')) {
            finishReason = 'cancelled';
            logger.info('Step aborted by interrupt signal', { step });
            return 'interrupted' as const;
          }

          await rollbackToStepCheckpoint(checkpoint, context, this.agent.features);

          // 将展示文案与机器语义拆开：错误类型、状态码和可重试性进入 outcome，
          // 对话消息只保留用户可读内容，消费端不再解析人为前缀。
          const isApiError = caughtError instanceof ClassifiedAPIError;
          const isAuthRequired = caughtError instanceof AuthRequiredError;
          const errorMsg = isApiError
            ? caughtError.userMessage
            : isAuthRequired
              ? caughtError.originalError.userMessage
              : (caughtError instanceof Error ? caughtError.message : String(caughtError));
          error = isApiError
            ? {
                category: caughtError.errorType,
                message: caughtError.userMessage,
                ...(typeof caughtError.statusCode === 'number' ? { statusCode: caughtError.statusCode } : {}),
                retryable: caughtError.errorType === 'connection_error'
                  || caughtError.errorType === 'connection_timeout'
                  || caughtError.errorType === 'rate_limit'
                  || caughtError.errorType === 'server_overload'
                  || caughtError.errorType === 'server_error',
              }
            : isAuthRequired
              ? {
                  // ADR-0028：凭证恢复不可行（重试仍被拒 / resolver 解析失败），
                  // 前端据此弹"请重新登录"；不可自动重试，重试节奏由人驱动。
                  category: AUTH_REQUIRED_CATEGORY,
                  message: errorMsg,
                  ...(typeof caughtError.originalError.statusCode === 'number'
                    ? { statusCode: caughtError.originalError.statusCode }
                    : {}),
                  retryable: false,
                }
              : { category: 'runtime_error', message: errorMsg };

          // 错误消息进入 context，保持 context/viewer 一致性。
          // execution 元数据盖戳到消息上：展示端据此渲染终态样式，
          // 不再依赖文本前缀，且随会话快照持久化、重渲染后稳定。
          context.addAssistantMessage({
            content: errorMsg,
            execution: { status: 'failed', reason: 'error', error },
          }, callIndex);
          this.pushToDebug(context.getAll(), false, context.getTimestamps());
          logger.warn('Step rolled back after failure', { step, errorType: error.category, error: errorMsg });

          // 返回错误消息而非抛出，确保前端能在对话中看到错误说明。
          return {
            completed: false,
            finalResponse: errorMsg,
            turns: step + 1,
            finishReason: 'error' as const,
            error,
            ...(providerStopReason !== undefined ? { model: { providerStopReason } } : {}),
          };
        }
      });

      // Step 完成后自动保存 session（如果启用了 stepSave）
      if (this.agent.stepSaveFn && stepResult !== 'interrupted') {
        try {
          await this.agent.stepSaveFn();
        } catch (saveError) {
          logger.warn('Step auto-save failed', { step, error: saveError instanceof Error ? saveError.message : String(saveError) });
        }
      }

      if (stepResult === 'break') {
        // Hook 触发的完成：检查是否有排队消息，如果有则注入并继续循环
        const drained = await drainQueuedInputs('Hook 结束后队列检查');
        if (drained.injected) {
          consumedSourceRefs.push(...drained.sourceRefs);
          // hook end 置位的 completed 必须撤销：新输入只是注入，尚未被模型
          // 处理——若本次 continue 后预算耗尽，终态必须落 limit_reached，
          // 不得带着 completed=true 误报完成（ADR-0031 步骤一）。
          completed = false;
          continue outerLoop;
        }
        break;
      }
      if (stepResult === 'continue') {
        const drained = await drainQueuedInputs('Step 继续前队列检查');
        if (drained.injected) {
          consumedSourceRefs.push(...drained.sourceRefs);
        }
        continue outerLoop;
      }

      if (stepResult === 'interrupted') {
        // 用户中断：不触发 onInterrupt 钩子（已在上面补齐 tool result）
        break;
      }
      if (typeof stepResult === 'object') {
        // 自然完成：检查是否有排队消息，如果有则注入并继续循环
        // 否则这些消息会永远卡在队列里（因为 return 后不会再有 step 边界检查）
        const drained = await drainQueuedInputs('Call 完成后队列检查');
        if (drained.injected) {
          consumedSourceRefs.push(...drained.sourceRefs);
          continue outerLoop;
        }
        if (consumedSourceRefs.length > 0) {
          return { ...stepResult, consumedSourceRefs: [...consumedSourceRefs] };
        }
        return stepResult;
      }

      // ========== Step 级别队列检查 ==========
      // 在每个 step 结束后检查是否有排队消息，如果有则全部注入并继续循环
      const stepDrained = await drainQueuedInputs('Step 级别队列');
      if (stepDrained.injected) {
        consumedSourceRefs.push(...stepDrained.sourceRefs);
        continue outerLoop;
      }
    }

    // 未完成处理（max_steps 或 interrupted）
    if (!completed) {
      // 区分中断 vs 最大步数：中断时 signal.aborted 为 true
      if (signal?.aborted) {
        finishReason = 'cancelled';
      } else {
        finishReason = 'limit_reached';
      }

      const partialResult = context.getAll()[context.getAll().length - 1]?.content || '';

      // 触发中断钩子
      const interruptResult = await this.executeHookFn(
        'onInterrupt',
        () => this.onInterruptFn({
          reason: signal?.aborted ? 'cancelled' : 'limit_reached',
          step: this.agent._currentStep,
          context,
        }),
        { input, step: this.agent._currentStep }
      );

      finalResponse = interruptResult as string ?? partialResult;
    }

    // 标记 Call 结束
    this.agent.endCallUsage(callIndex);

    return {
      finalResponse,
      completed,
      turns: this.agent._currentStep + 1,
      finishReason,
      ...(error ? { error } : {}),
      ...(providerStopReason !== undefined ? { model: { providerStopReason } } : {}),
      ...(consumedSourceRefs.length > 0 ? { consumedSourceRefs: [...consumedSourceRefs] } : {}),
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
   * suspended 盖戳集中在 agent.ts 的 call 出口单点。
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

/**
 * 把 step 内的空响应重试次数盖到请求计时的副本上（只在有重试时写字段）。
 */
function withEmptyRetries(timing: LLMRequestTiming, emptyRetries: number): LLMRequestTiming {
  return emptyRetries > 0 ? { ...timing, emptyRetries } : { ...timing };
}
