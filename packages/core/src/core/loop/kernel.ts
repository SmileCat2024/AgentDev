/**
 * 轮次循环共享编排内核
 *
 * 分工：
 * - 内核定时机：步循环、步首中断检查、空响应重试、截断判定、用量记录与模型
 *   归因时机、注入触发点、完成前检查、错误路径、预算收尾与 StepFinish 决策；
 * - 驱动定语义：端口实现决定写消息、跑工具、发错误、排空输入、持久化、轮次
 *   控制与钩子执行的具体行为；
 * - 固有差异在端口类型上是判别式 Union，内核按 kind 分派，不存在的 variant
 *   在类型上不可达。
 */

import type { CallFinishReason, ExecutionError } from '../lifecycle.js';
import type { LLMResponse } from '../types.js';
import type { ModelUsageKey } from '../usage.js';
import { createLogger, runWithLogScope } from '../logging.js';
import { getRetryDelay, sleep } from '../retry.js';
import { classifyExecutionError } from '../agent/execution-error.js';
import {
  MAX_EMPTY_RESPONSE_RETRIES,
  TRUNCATED_WITHOUT_CONTENT_MESSAGE,
  TRUNCATION_NOT_CONTINUED_MESSAGE,
  emptyResponseExhaustedMessage,
  isEmptyModelResponse,
  isLegitimateEmptyResponse,
  isOutputTruncated,
  isTruncatedWithoutContent,
  withEmptyRetries,
} from '../agent/model-request.js';
import {
  isStepFinishTruncationError,
  resolveStepFinishAction,
} from '../agent/step-policy.js';
import type {
  LoopCheckpointToken,
  LoopDrainTrigger,
  LoopResult,
  LoopRunInput,
  LoopStepFinishFacts,
  StepOutcome,
} from './types.js';
import type {
  BudgetPort,
  LoopPorts,
  StepPersistencePort,
  TranscriptPort,
  TurnControlPort,
} from './ports.js';

const logger = createLogger('agent.react');

/** 一次循环内跨 step 累积的执行状态。 */
interface LoopState {
  completed: boolean;
  finalResponse: string;
  finishReason: CallFinishReason;
  error: ExecutionError | undefined;
  providerStopReason: string | null | undefined;
  consumedSourceRefs: string[];
}

function isAbortedSignal(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && signal.aborted;
}

/** 中断信号携带的原因文本；信号没有字符串原因时返回 null。 */
function abortCause(signal: AbortSignal | undefined): string | null {
  if (signal === undefined) return null;
  const reason: unknown = signal.reason;
  return typeof reason === 'string' && reason.length > 0 ? reason : null;
}

function createCheckpointForStep(
  port: StepPersistencePort,
  step: number,
): LoopCheckpointToken | null {
  switch (port.kind) {
    case 'checkpoint':
      return port.create({ step });
    case 'none':
      return null;
  }
}

async function rollbackCheckpointForStep(
  port: StepPersistencePort,
  checkpoint: LoopCheckpointToken | null,
  step: number,
): Promise<void> {
  switch (port.kind) {
    case 'checkpoint':
      if (checkpoint !== null) await port.rollback(checkpoint, { step });
      return;
    case 'none':
      return;
  }
}

async function saveCheckpointAfterStep(port: StepPersistencePort, step: number): Promise<void> {
  switch (port.kind) {
    case 'checkpoint':
      await port.saveAfterStep({ step });
      return;
    case 'none':
      return;
  }
}

function isTurnRevoked(turnControl: TurnControlPort): boolean {
  switch (turnControl.kind) {
    case 'authority':
      return turnControl.isRevoked();
    case 'abort':
      return false;
  }
}

/**
 * 完成态终态收口：继续权被撤销时不得回报完成；仍有待唤醒后台工作时
 * 改判挂起（suspended 是中间停止，不是失败）。
 */
function finalizeCompletion(
  result: LoopResult,
  budget: BudgetPort,
  turnControl: TurnControlPort,
): LoopResult {
  if (result.finishReason !== 'completed') return result;
  if (isTurnRevoked(turnControl)) {
    return { ...result, completed: false, finishReason: 'cancelled' };
  }
  if (budget.pendingWakeupCount() > 0) {
    return { ...result, completed: false, finishReason: 'suspended' };
  }
  return result;
}

function attachConsumedSourceRefs(
  result: LoopResult,
  sourceRefs: readonly string[],
): LoopResult {
  if (sourceRefs.length === 0) return result;
  return { ...result, consumedSourceRefs: [...sourceRefs] };
}

/**
 * 执行一次轮次循环。
 *
 * 控制流顺序：步首中断检查 → StepStart 钩子 → 模型请求（空响应重试）→ 截断判定
 * → 工具批或完成判定 → 注入触发点 → 预算收尾。
 */
export async function runLoop(ports: LoopPorts, run: LoopRunInput): Promise<LoopResult> {
  const { callIndex } = run;
  const signal = run.signal;
  const {
    hookSurface,
    observation,
    budget,
    stepPersistence,
    turnControl,
    modelControl,
    continuation,
    transcript,
  } = ports;

  logger.debug('ReAct loop started', {
    callIndex,
    hasSignal: signal !== undefined,
    signalAborted: isAbortedSignal(signal),
  });

  const state: LoopState = {
    completed: false,
    finalResponse: '',
    finishReason: 'limit_reached',
    error: undefined,
    providerStopReason: undefined,
    consumedSourceRefs: [],
  };
  let lastStep = 0;

  outerLoop:
  for (let step = 0; step < budget.maxSteps; step++) {
    const stepResult = await runWithLogScope(
      { step, namespace: 'agent.step', tags: ['react-step', `step:${step}`] },
      async (): Promise<StepOutcome> => {
        const checkpoint = createCheckpointForStep(stepPersistence, step);
        observation.enterStep(step);
        lastStep = step;
        logger.debug('Step started', { step, callIndex });

        try {
          // 步首中断检查：中断裁定后的收尾模型由 turnControl 的 variant 决定。
          if (isAbortedSignal(signal)) {
            logger.info('Step skipped due to interrupt', { step });
            if (turnControl.kind === 'abort') {
              return {
                kind: 'terminal',
                result: await turnControl.interrupt(abortCause(signal)),
              };
            }
            return { kind: 'interrupted' };
          }

          await observation.publishContext();

          if (hookSurface.kind === 'forward') {
            await hookSurface.onStepStart({ step, callIndex });
          }
          await hookSurface.runReverseStepStart({ step, callIndex });

          const MAX_EMPTY_RETRIES = MAX_EMPTY_RESPONSE_RETRIES;
          let response!: LLMResponse;
          let hasToolCalls = false;
          for (let emptyAttempt = 0; emptyAttempt <= MAX_EMPTY_RETRIES; emptyAttempt++) {
            const llmStartTime = Date.now();
            // 模型归因以请求发出时刻的 meta 为准：mid-turn swap 会即时替换 llm
            // 引用，而用量在响应返回后才记录，必须用发出时的快照归因。
            const modelAtRequest = modelControl.getLLMMeta();
            response = await modelControl.requestModel({ step, callIndex, signal });
            const llmDuration = Date.now() - llmStartTime;

            logger.debug('LLM response received', {
              step,
              durationMs: llmDuration,
              toolCallsCount: response.toolCalls === undefined ? 0 : response.toolCalls.length,
              hasContent: Boolean(response.content),
              stopReason: response.stopReason,
            });
            state.providerStopReason = response.stopReason;

            // 用量按每次请求记：空响应重试会多次发请求，按 step 记会把首字算大。
            const usage = response.usage;
            if (usage !== undefined) {
              const attribution: ModelUsageKey = {
                ...(modelAtRequest.modelName ? { modelName: modelAtRequest.modelName } : {}),
                ...(modelAtRequest.presetName ? { presetName: modelAtRequest.presetName } : {}),
              };
              observation.recordUsage({
                callIndex,
                step,
                usage,
                model: attribution,
                timing: response.timing,
              });
            }

            // 截断响应不能授权工具：即使参数看起来合法，也可能只是预期批次的一部分。
            // 写入历史或征询策略钩子之前只保留正文与思考块。
            const outputTruncated = isOutputTruncated(response);
            if (outputTruncated) {
              response = { ...response, toolCalls: undefined };
              if (isTruncatedWithoutContent(response)) {
                const message = TRUNCATED_WITHOUT_CONTENT_MESSAGE;
                const truncationError: ExecutionError = {
                  category: 'output_truncated',
                  message,
                  retryable: false,
                };
                const truncationTiming = response.timing;
                await ports.emitError({
                  error: truncationError,
                  callIndex,
                  ...(response.usage !== undefined ? { usage: response.usage } : {}),
                  ...(truncationTiming !== undefined
                    ? { timing: withEmptyRetries(truncationTiming, emptyAttempt) }
                    : {}),
                });
                return {
                  kind: 'terminal',
                  result: {
                    completed: false,
                    finalResponse: message,
                    turns: step + 1,
                    finishReason: 'error',
                    error: truncationError,
                    model: { providerStopReason: state.providerStopReason },
                  },
                };
              }
            }
            hasToolCalls = Boolean(response.toolCalls && response.toolCalls.length > 0);

            // 空响应：合法结束原因不重试，异常空响应在 step 内退避重试。
            if (isEmptyModelResponse(response)) {
              const stopReason = response.stopReason;
              const isLegitimateEmpty = isLegitimateEmptyResponse(response);

              if (isLegitimateEmpty) {
                observation.recordLegitimateEmpty({ step, callIndex });
                break;
              }

              if (emptyAttempt < MAX_EMPTY_RETRIES) {
                const delayMs = getRetryDelay(emptyAttempt + 1);
                logger.info('LLM returned empty response, retrying in step', {
                  step,
                  callIndex,
                  attempt: emptyAttempt + 1,
                  delayMs,
                  stopReason,
                });
                if (isAbortedSignal(signal)) {
                  logger.info('Empty response retry skipped due to interrupt', { step });
                  if (turnControl.kind === 'abort') {
                    return {
                      kind: 'terminal',
                      result: await turnControl.interrupt(abortCause(signal)),
                    };
                  }
                  break;
                }
                await sleep(delayMs, signal);
                continue;
              }

              logger.warn('LLM returned empty response after retries', {
                step,
                callIndex,
                attempts: MAX_EMPTY_RETRIES + 1,
                stopReason,
              });
              const errorMsg = emptyResponseExhaustedMessage(MAX_EMPTY_RETRIES);
              const emptyError: ExecutionError = {
                category: 'runtime_error',
                message: errorMsg,
                retryable: true,
              };
              await ports.emitError({ error: emptyError, callIndex });
              const stopReasonAtExhaust = state.providerStopReason;
              return {
                kind: 'terminal',
                result: {
                  completed: false,
                  finalResponse: errorMsg,
                  turns: step + 1,
                  finishReason: 'error',
                  error: emptyError,
                  ...(stopReasonAtExhaust !== undefined
                    ? { model: { providerStopReason: stopReasonAtExhaust } }
                    : {}),
                },
              };
            } else {
              // 正常响应（有正文或有工具调用）提交到上下文；计时取成功那次请求，
              // 并盖戳 step 内的空响应重试次数。
              const responseTiming = response.timing;
              if (responseTiming !== undefined) {
                response = {
                  ...response,
                  timing: withEmptyRetries(responseTiming, emptyAttempt),
                };
              }
              await ports.commitAssistant({ response, callIndex, step });
            }
            break;
          }

          if (!hasToolCalls) {
            // 无工具调用：StepFinish 正向 + 反向钩子
            const facts: LoopStepFinishFacts = {
              step,
              callIndex,
              llmResponse: response,
              toolCallsCount: 0,
              waitCalled: false,
            };
            let forwardAction: string | undefined;
            if (hookSurface.kind === 'forward') {
              forwardAction = await hookSurface.onStepFinished(facts);
            }
            const decision = await hookSurface.runReverseStepFinish(facts);
            const stepFinishResolution = resolveStepFinishAction({
              hasToolCalls: false,
              ...(forwardAction !== undefined ? { forwardAction } : {}),
              decision,
            });

            if (stepFinishResolution.action === 'end') {
              state.completed = true;
              state.finalResponse = response.content;
              state.finishReason = 'completed';
              logger.info(
                stepFinishResolution.denied
                  ? 'Step ended call via reverse hook deny'
                  : 'Step ended call via forward hook',
                { step },
              );
              return { kind: 'break' };
            }

            if (stepFinishResolution.action === 'continue') {
              logger.debug('Step requested continuation without tools', { step });
              return { kind: 'continue' };
            }

            if (
              isStepFinishTruncationError({
                hasToolCalls: false,
                responseTruncated: isOutputTruncated(response),
                action: stepFinishResolution.action,
              })
            ) {
              const message = TRUNCATION_NOT_CONTINUED_MESSAGE;
              const truncationError: ExecutionError = {
                category: 'output_truncated',
                message,
                retryable: false,
              };
              await ports.emitError({ error: truncationError, callIndex });
              return {
                kind: 'terminal',
                result: {
                  completed: false,
                  finalResponse: message,
                  turns: step + 1,
                  finishReason: 'error',
                  error: truncationError,
                  model: { providerStopReason: state.providerStopReason },
                },
              };
            }

            logger.info('Step completed call naturally', { step });
            return {
              kind: 'terminal',
              result: {
                completed: true,
                finalResponse: response.content,
                turns: step + 1,
                finishReason: 'completed',
              },
            };
          }

          const toolCalls = response.toolCalls ?? [];
          // 工具批：独占拒绝 / 并发调度 / 结果提交顺序由共享策略与驱动协作完成。
          const toolBatch = await ports.runToolBatch({
            toolCalls,
            step,
            callIndex,
            signal,
          });
          const waitCalled = toolBatch.waitCalled;

          if (toolBatch.interrupted) {
            await observation.publishContext();
            const lastContent = transcript.lastAssistantContent();
            state.finalResponse =
              lastContent !== undefined ? lastContent : (response.content ?? '');
            state.completed = false;
            state.finishReason = 'cancelled';
            logger.info('Call interrupted during tool execution', { step });
            return { kind: 'interrupted' };
          }

          // 控制工具（checkpoint / rollback）在工具执行期间可能登记继续请求：
          // 此时工具结果已经提交，消息协议完整，可以安全结束当前 onCall 片段。
          const continuationRequest =
            continuation.kind === 'peek' ? continuation.peek() : null;
          if (continuationRequest) {
            await observation.publishContext();
            const lastContent = transcript.lastAssistantContent();
            state.finalResponse =
              lastContent !== undefined ? lastContent : (response.content ?? '');
            state.completed = false;
            logger.info('Call ending for continuation request', {
              step,
              kind: continuationRequest.kind,
            });
            return {
              kind: 'terminal',
              result: {
                completed: false,
                finalResponse: state.finalResponse,
                turns: step + 1,
                continuationRequest,
                finishReason: 'continued',
              },
            };
          }

          await observation.publishContext();

          // 有工具调用的 StepFinish：正向 + 反向钩子
          const facts: LoopStepFinishFacts = {
            step,
            callIndex,
            llmResponse: response,
            toolCallsCount: toolCalls.length,
            waitCalled,
          };
          let forwardAction: string | undefined;
          if (hookSurface.kind === 'forward') {
            forwardAction = await hookSurface.onStepFinished(facts);
          }
          const decision = await hookSurface.runReverseStepFinish(facts);
          const stepFinishResolution = resolveStepFinishAction({
            hasToolCalls: true,
            ...(forwardAction !== undefined ? { forwardAction } : {}),
            decision,
          });

          if (stepFinishResolution.action === 'end') {
            state.completed = true;
            state.finalResponse = response.content;
            state.finishReason = 'completed';
            logger.info(
              stepFinishResolution.denied
                ? 'Step ended call after tools via reverse hook deny'
                : 'Step ended call after tools via forward hook',
              { step },
            );
            return { kind: 'break' };
          }

          if (stepFinishResolution.action === 'continue') {
            logger.debug('Step requested continuation after tools', { step });
            return { kind: 'continue' };
          }

          logger.debug('Step finished with tool calls, continuing loop by default', { step });
          return { kind: 'next' };
        } catch (caughtError) {
          // 中断导致的错误不回滚、不按错误落地，直接走中断收尾。
          if (
            isAbortedSignal(signal)
            || (caughtError instanceof Error && caughtError.name === 'AbortError')
          ) {
            state.finishReason = 'cancelled';
            logger.info('Step aborted by interrupt signal', { step });
            if (turnControl.kind === 'abort') {
              return {
                kind: 'terminal',
                result: await turnControl.interrupt(abortCause(signal)),
              };
            }
            return { kind: 'interrupted' };
          }

          await rollbackCheckpointForStep(stepPersistence, checkpoint, step);

          // 错误类型、状态码和可重试性进入结构化错误事实，对话内容只留可读文案。
          const classified = classifyExecutionError(caughtError);
          state.error = classified;
          const errorMsg = classified.message;

          await ports.emitError({ error: classified, callIndex });
          logger.warn('Step rolled back after failure', {
            step,
            errorType: classified.category,
            error: errorMsg,
          });

          const stopReasonAtError = state.providerStopReason;
          return {
            kind: 'terminal',
            result: {
              completed: false,
              finalResponse: errorMsg,
              turns: step + 1,
              finishReason: 'error',
              error: classified,
              ...(stopReasonAtError !== undefined
                ? { model: { providerStopReason: stopReasonAtError } }
                : {}),
            },
          };
        }
      },
    );

    // 步完成后自动落盘（中断的步不落盘；落盘失败由驱动吞掉并记日志）。
    if (stepResult.kind !== 'interrupted') {
      await saveCheckpointAfterStep(stepPersistence, step);
    }

    if (stepResult.kind === 'break') {
      // 钩子结束回合：有待注入输入则撤销完成并继续同一回合。
      const drained = await ports.drainPendingInputs({ trigger: 'hook-end' });
      if (drained.injected) {
        state.consumedSourceRefs.push(...drained.sourceRefs);
        state.completed = false;
        continue outerLoop;
      }
      break;
    }
    if (stepResult.kind === 'continue') {
      const drained = await ports.drainPendingInputs({ trigger: 'continue' });
      if (drained.injected) {
        state.consumedSourceRefs.push(...drained.sourceRefs);
      }
      continue outerLoop;
    }
    if (stepResult.kind === 'interrupted') {
      break;
    }
    if (stepResult.kind === 'terminal') {
      // 终态结果（自然完成 / 错误 / 继续请求）返回前再做一次注入检查。
      const trigger: LoopDrainTrigger =
        stepResult.result.finishReason === 'error' ? 'error-completion' : 'natural-completion';
      const drained = await ports.drainPendingInputs({ trigger });
      if (drained.injected) {
        state.consumedSourceRefs.push(...drained.sourceRefs);
        continue outerLoop;
      }
      const finalized = finalizeCompletion(stepResult.result, budget, turnControl);
      return attachConsumedSourceRefs(finalized, state.consumedSourceRefs);
    }

    // 工具步结束、继续下一步前的步边界注入。
    const stepDrained = await ports.drainPendingInputs({ trigger: 'tool-step' });
    if (stepDrained.injected) {
      state.consumedSourceRefs.push(...stepDrained.sourceRefs);
      continue outerLoop;
    }
  }

  // 未完成收尾（预算耗尽或中断）
  if (!state.completed) {
    if (isAbortedSignal(signal)) {
      state.finishReason = 'cancelled';
    } else {
      state.finishReason = 'limit_reached';
    }

    const partialResult = transcript.lastMessageContent();
    let interruptResult: string | undefined = undefined;
    if (hookSurface.kind === 'forward') {
      interruptResult = await hookSurface.onInterrupt({
        reason: isAbortedSignal(signal) ? 'cancelled' : 'limit_reached',
        step: lastStep,
      });
    }
    state.finalResponse = interruptResult ?? partialResult;
  }

  await observation.endCallUsage(callIndex);

  const finalResult: LoopResult = {
    finalResponse: state.finalResponse,
    completed: state.completed,
    turns: lastStep + 1,
    finishReason: state.finishReason,
    ...(state.error !== undefined ? { error: state.error } : {}),
    ...(state.providerStopReason !== undefined
      ? { model: { providerStopReason: state.providerStopReason } }
      : {}),
    ...(state.consumedSourceRefs.length > 0
      ? { consumedSourceRefs: [...state.consumedSourceRefs] }
      : {}),
  };
  return finalizeCompletion(finalResult, budget, turnControl);
}
