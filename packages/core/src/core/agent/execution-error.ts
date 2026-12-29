/**
 * 执行错误分类（ReActLoopRunner 与 ThreadHost 共用）
 *
 * 把模型请求/执行链路抛出的错误统一映射为可序列化的 ExecutionError：
 * - ClassifiedAPIError → errorType + userMessage + statusCode + retryable；
 * - AuthRequiredError → auth_required（凭证恢复不可行，不可自动重试）；
 * - 其余异常 → fallbackCategory（缺省 runtime_error）。
 *
 * 唯一分类规则在此，调用方只决定入口兜底分类（ThreadHost 的模型请求
 * 入口沿用 model_request_failed）。
 */

import type { ExecutionError } from '../lifecycle.js';
import {
  AUTH_REQUIRED_CATEGORY,
  AuthRequiredError,
  ClassifiedAPIError,
} from '../api-errors.js';

const RETRYABLE_API_ERROR_TYPES: ReadonlySet<string> = new Set([
  'connection_error',
  'connection_timeout',
  'rate_limit',
  'server_overload',
  'server_error',
]);

export interface ClassifyExecutionErrorOptions {
  /** 非 ClassifiedAPIError / AuthRequiredError 的兜底分类（缺省 runtime_error）。 */
  readonly fallbackCategory?: string;
}

export function classifyExecutionError(
  error: unknown,
  options: ClassifyExecutionErrorOptions = {},
): ExecutionError {
  if (error instanceof ClassifiedAPIError) {
    return {
      category: error.errorType,
      message: error.userMessage,
      ...(typeof error.statusCode === 'number' ? { statusCode: error.statusCode } : {}),
      retryable: RETRYABLE_API_ERROR_TYPES.has(error.errorType),
    };
  }
  if (error instanceof AuthRequiredError) {
    return {
      // ADR-0028：凭证恢复不可行（重试仍被拒 / resolver 解析失败），
      // 前端据此弹"请重新登录"；不可自动重试，重试节奏由人驱动。
      category: AUTH_REQUIRED_CATEGORY,
      message: error.originalError.userMessage,
      ...(typeof error.originalError.statusCode === 'number'
        ? { statusCode: error.originalError.statusCode }
        : {}),
      retryable: false,
    };
  }
  return {
    category: options.fallbackCategory ?? 'runtime_error',
    message: error instanceof Error ? error.message : String(error),
  };
}
