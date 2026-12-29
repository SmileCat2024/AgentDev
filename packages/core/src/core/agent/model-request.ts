/**
 * 共享模型请求与响应判定（ReActLoopRunner 与 ThreadHost 共用）
 *
 * 模型请求的唯一入口：每次物理请求都经调用方传入的动态 request 回调
 * 现取当前 LLM / signal / llmOptions，并由回调自身按物理请求单独观测。
 * 本模块只负责运行中凭证失效恢复（ADR-0028）编排与空响应/截断判定。
 */

import type { LLMMeta, LLMRequestTiming, LLMResponse } from '../types.js';
import { AuthRequiredError, ClassifiedAPIError } from '../api-errors.js';
import { createLogger } from '../logging.js';

const logger = createLogger('agent.model-request');

/** 非合法空响应在 step 内的最大重试次数（超出后按空响应失败终止）。 */
export const MAX_EMPTY_RESPONSE_RETRIES = 5;

/** 截断且未产生正文时的共享错误文案。 */
export const TRUNCATED_WITHOUT_CONTENT_MESSAGE =
  '模型输出达到长度上限，但尚未产生正文。请调整输出或思考预算后重试。';

/** 截断正文未被 StepFinish 策略接受继续时的共享错误文案。 */
export const TRUNCATION_NOT_CONTINUED_MESSAGE = '模型正文输出达到长度上限，未自动继续。';

/** 空响应重试耗尽后的共享错误文案。 */
export function emptyResponseExhaustedMessage(
  maxRetries: number = MAX_EMPTY_RESPONSE_RETRIES,
): string {
  return `模型连续返回空响应（已重试 ${maxRetries} 次），请检查模型配置或稍后重试`;
}

/** 把 step 内的空响应重试次数盖到请求计时的副本上（只在有重试时写字段）。 */
export function withEmptyRetries(
  timing: LLMRequestTiming,
  emptyRetries: number,
): LLMRequestTiming {
  return emptyRetries > 0 ? { ...timing, emptyRetries } : { ...timing };
}

/** 凭证恢复控制面；由调用方按自身模型控制语义实现。 */
export interface ModelRequestRecoveryControl {
  readonly getLLMMeta: () => LLMMeta;
  readonly hasModelResolver: () => boolean;
  readonly setModel: (
    presetName: string,
    opts: { thinkingEffort?: string | null; source: string },
  ) => boolean;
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
 * - 恢复条件：hasModelResolver() 且 getLLMMeta().presetName 存在；不满足时按原错误路径终止
 * - setModel 必须透传当前 thinkingEffort：省略该 opts 时按 preset 默认档位重 resolve，
 *   会静默重置用户运行档位
 */
export async function requestModelWithAuthRecovery(
  request: () => Promise<LLMResponse>,
  control: ModelRequestRecoveryControl,
): Promise<LLMResponse> {
  try {
    return await request();
  } catch (caughtError) {
    const isAuthError =
      caughtError instanceof ClassifiedAPIError && caughtError.errorType === 'auth_error';
    if (!isAuthError) throw caughtError;
    const authError = caughtError;

    const meta = control.getLLMMeta();
    if (!control.hasModelResolver() || !meta?.presetName) throw caughtError;

    // 档位透传：meta 带 thinkingEffort 键（含显式 null 清档）则原样透传，保持用户运行档位；
    // 键不存在（从未设置）时不传，按 preset 默认档位重造。
    const swapOpts: { thinkingEffort?: string | null; source: string } = { source: 'auth-recovery' };
    if (meta.thinkingEffort !== undefined) swapOpts.thinkingEffort = meta.thinkingEffort;

    logger.info('Auth error from LLM, attempting credential recovery via setModel', {
      presetName: meta.presetName,
      statusCode: authError.statusCode,
    });
    const swapped = control.setModel(meta.presetName, swapOpts);
    if (!swapped) {
      // resolver 解析失败（名字不存在 / 凭证可能已被清理）→ 恢复不可行
      logger.warn('Auth recovery aborted: model preset could not be resolved', {
        presetName: meta.presetName,
      });
      throw new AuthRequiredError(authError);
    }

    // 用新 LLM 实例重试当前失败的那次调用（动态 request 回调会现取当前实例）
    try {
      return await request();
    } catch (retryError) {
      if (retryError instanceof ClassifiedAPIError && retryError.errorType === 'auth_error') {
        logger.warn('Auth recovery retry still rejected as auth error', {
          presetName: meta.presetName,
        });
        throw new AuthRequiredError(retryError);
      }
      throw retryError;
    }
  }
}

/** 响应因达到输出/长度上限被截断。 */
export function isOutputTruncated(response: Pick<LLMResponse, 'stopReason'>): boolean {
  return response.stopReason === 'max_tokens' || response.stopReason === 'length';
}

/** 截断且未产生正文（如思考预算耗尽）。 */
export function isTruncatedWithoutContent(
  response: Pick<LLMResponse, 'content' | 'stopReason'>,
): boolean {
  return isOutputTruncated(response) && !response.content?.trim();
}

/** 空响应：既无正文也无工具调用。 */
export function isEmptyModelResponse(
  response: Pick<LLMResponse, 'content' | 'toolCalls'>,
): boolean {
  return !response.content && !(response.toolCalls && response.toolCalls.length > 0);
}

/** 合法空响应：模型以正常结束原因主动返回空内容。 */
export function isLegitimateEmptyResponse(
  response: Pick<LLMResponse, 'stopReason'>,
): boolean {
  return response.stopReason === 'end_turn' || response.stopReason === 'stop';
}
