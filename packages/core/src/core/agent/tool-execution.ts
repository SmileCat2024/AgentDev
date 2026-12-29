/**
 * 工具终止执行协议（ReActLoopRunner 的工具执行器与 ThreadHost 共用）
 *
 * 以原 ToolExecutor 为权威抽取唯一实现：外部 AbortSignal 竞态、声明 timeout
 * 的合并 signal、settle 窗口与一次性资源清理都在此完成。
 */

import type { Tool, ToolCall, ToolExecutionContext, ToolTerminationReason } from '../types.js';
import type { ToolExecResult } from '../context.js';
import { isWithImagesResult } from '../tool-result-images.js';
import { isWithDisplayResult } from '../tool-result-display.js';
import { isWithRewriteResult } from '../tool-call-rewrite.js';

/**
 * settle 窗口时长（ticket 023 / ADR-0005）。
 *
 * 终止信号（超时/用户打断）触发后，不再立即 reject，而是给工具最多这个时长
 * 优雅收尾：窗口内 resolve 的结果正常返回（success: true + interrupted 标注）；
 * 超窗未收尾才降级为 ToolInterruptError 路径。
 */
export const TOOL_TERMINATION_SETTLE_MS = 1000;

/** 合并 controller 的终止原因 → 结果标注的 reason 映射相同；此处仅约束类型。 */
export type ToolTerminationSource = ToolTerminationReason;

/** 执行并清空清理函数列表（abort listener / 超时计时器等一次性资源）。 */
function runCleanupFns(fns: Array<() => void>): void {
  for (const fn of fns.splice(0)) {
    try {
      fn();
    } catch {
      // 清理失败不影响主流程
    }
  }
}

/**
 * 工具中断错误
 *
 * 当 AbortSignal 触发时，Promise.race 中此错误被抛出，
 * 使工具执行立即结束，不等实际工具完成。
 */
export class ToolInterruptError extends Error {
  constructor(public readonly reason: ToolTerminationSource = 'user') {
    super(reason === 'timeout' ? 'Tool timed out' : 'Interrupted by user');
    this.name = 'AbortError';
  }
}

/** 解析生效超时值：clamp(fromArg ? args[fromArg] : defaultMs, 1, maxMs)。 */
export function resolveToolTimeoutMs(tool: Pick<Tool, 'timeout'>, call: ToolCall): number | undefined {
  const timeoutSpec = tool.timeout;
  if (
    !timeoutSpec
    || typeof timeoutSpec.defaultMs !== 'number'
    || typeof timeoutSpec.maxMs !== 'number'
    || timeoutSpec.maxMs <= 0
  ) {
    return undefined;
  }
  const requested = timeoutSpec.fromArg
    ? (call.arguments as Record<string, unknown> | undefined)?.[timeoutSpec.fromArg]
    : timeoutSpec.defaultMs;
  return Math.min(
    Math.max(Number.isFinite(requested) ? Number(requested) : timeoutSpec.defaultMs, 1),
    timeoutSpec.maxMs,
  );
}

export interface ToolTerminationExecutionInput {
  readonly tool: Tool;
  readonly call: ToolCall;
  readonly context: ToolExecutionContext;
  readonly externalSignal?: AbortSignal;
  readonly execute: (context: ToolExecutionContext) => Promise<unknown>;
}

export type ToolExecutionOutcome =
  | {
      readonly success: true;
      readonly data: unknown;
      readonly interrupted?: { reason: ToolTerminationSource };
    }
  | {
      readonly success: false;
      readonly error: string;
      readonly interrupted?: { reason: ToolTerminationSource };
    };

/**
 * 按原 ToolExecutor 的终止协议执行单个工具：
 * - 未声明 timeout 的工具与外部 signal 竞态，中断时立即返回；
 * - 声明 timeout 的工具合并外部 signal 与框架超时，注入 termination 查询，
 *   并在终止后给出 settle 窗口；
 * - 所有 abort listener / 计时器在返回前清理。
 */
export async function executeToolWithTermination(
  input: ToolTerminationExecutionInput,
): Promise<ToolExecutionOutcome> {
  const timeoutMs = resolveToolTimeoutMs(input.tool, input.call);
  let toolContext = input.context;

  if (timeoutMs === undefined) {
    // ---------- 未声明 timeout：现状路径，行为与改动前逐字节一致 ----------
    const signal = input.externalSignal;
    if (signal) {
      toolContext = { ...toolContext, signal };
    }
    try {
      if (signal?.aborted) {
        throw new ToolInterruptError();
      }
      let data: unknown;
      if (signal) {
        let removeAbortListener: (() => void) | undefined;
        const abortPromise = new Promise<never>((_, reject) => {
          const onAbort = () => reject(new ToolInterruptError());
          signal.addEventListener('abort', onAbort, { once: true });
          removeAbortListener = () => signal.removeEventListener('abort', onAbort);
        });
        try {
          data = await Promise.race([
            input.execute(toolContext),
            abortPromise,
          ]);
        } finally {
          removeAbortListener?.();
        }
        // 如果工具完成后发现已被中断，仍然标记为 interrupted
        if (signal.aborted) {
          throw new ToolInterruptError();
        }
      } else {
        data = await input.execute(toolContext);
      }
      return { success: true, data };
    } catch (error) {
      const externalSignal = input.externalSignal;
      const isInterrupt = error instanceof ToolInterruptError
        || (error instanceof Error
          && error.name === 'AbortError'
          && externalSignal?.aborted === true);
      return {
        success: false,
        error: isInterrupt
          ? (error instanceof ToolInterruptError && error.reason === 'timeout'
            ? 'Tool timed out'
            : 'Interrupted by user')
          : (error instanceof Error ? error.message : String(error)),
      };
    }
  }

  // ---------- 声明 timeout：合并 signal + settle 窗口 ----------
  const cleanupFns: Array<() => void> = [];
  let mergedSignal: AbortSignal | undefined;
  // 当前 call 的唯一终止事实。所有终止路径（包括 settle 超窗）都消费它，
  // 禁止在下游按异常类型猜测 timeout/user。
  let terminationReason: ToolTerminationSource | null = null;
  let terminationDeadline: number | null = null;

  try {
    const externalSignal = input.externalSignal;

    // per-call 合并 AbortController：外部用户中断与框架超时汇入同一个
    // 合并 signal 传给工具；终止原因由执行器记录，经 termination()
    // 查询（不往 AbortSignal 上挂非标属性）。
    const mergedController = new AbortController();
    mergedSignal = mergedController.signal;
    let cleanupExternalListener: (() => void) | undefined;
    if (externalSignal) {
      const onExternalAbort = () => {
        if (terminationReason === null) {
          terminationReason = 'user';
          terminationDeadline = Date.now() + TOOL_TERMINATION_SETTLE_MS;
        }
        mergedController.abort(externalSignal.reason);
      };
      if (externalSignal.aborted) {
        onExternalAbort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
        cleanupExternalListener = () => externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }

    const timeoutTimer = setTimeout(() => {
      if (!mergedController.signal.aborted) {
        terminationReason = 'timeout';
        terminationDeadline = Date.now() + TOOL_TERMINATION_SETTLE_MS;
      }
      mergedController.abort(new Error(`Tool timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    // 注册到统一清理：覆盖内层 race 之前提前 throw 的路径
    // （如下方 signal.aborted 预检查），保证计时器必然被回收
    cleanupFns.push(() => clearTimeout(timeoutTimer));

    const signal = mergedController.signal;
    toolContext = { ...toolContext, signal };

    // 覆盖 termination()：接通本调用的终止原因记录；
    // 暴露生效 timeoutMs（进度发射用，ticket 025）
    toolContext = {
      ...toolContext,
      termination: () => terminationReason,
      terminationDeadline: () => terminationDeadline,
      timeoutMs,
    };

    // 终止信号触发后不再立即 reject：先给工具最多 TOOL_TERMINATION_SETTLE_MS
    // 的 settle 窗口优雅收尾。窗口内 resolve → 结果正常返回并标注 interrupted；
    // 窗口内 throw → 走下方现有 catch；超窗未收尾 → 降级为 ToolInterruptError。
    let data: unknown;
    try {
      // 已中断则直接跳过 settle（无输出可保留）
      if (signal.aborted) {
        throw new ToolInterruptError(terminationReason ?? 'user');
      }
      // 创建 abort 监听 Promise，并在 race 结束后清理 listener
      let removeAbortListener: (() => void) | undefined;
      const abortPromise = new Promise<'aborted'>((resolve) => {
        const onAbort = () => resolve('aborted');
        signal.addEventListener('abort', onAbort, { once: true });
        removeAbortListener = () => signal.removeEventListener('abort', onAbort);
      });
      const toolPromise = input.execute(toolContext);
      try {
        const raced = await Promise.race([
          toolPromise.then(() => 'completed' as const),
          abortPromise,
        ]);
        if (raced === 'completed') {
          data = await toolPromise;
        } else {
          // 进入 settle 窗口：等工具在窗口内自行收尾
          let settled = false;
          let fireSettleExpiry: (() => void) | undefined;
          const settlePromise = new Promise<'expired'>((resolve) => {
            fireSettleExpiry = () => resolve('expired');
          });
          const remainingSettleMs = Math.max(
            0,
            (terminationDeadline ?? (Date.now() + TOOL_TERMINATION_SETTLE_MS)) - Date.now(),
          );
          const settleTimer = setTimeout(() => fireSettleExpiry?.(), remainingSettleMs);
          // 工具先收尾时回收窗口定时器（Promise.race 不会取消输家）
          cleanupFns.push(() => clearTimeout(settleTimer));
          try {
            const settleRaced = await Promise.race([
              toolPromise.then(() => { settled = true; return 'settled' as const; }),
              settlePromise,
            ]);
            if (settleRaced === 'settled') {
              data = await toolPromise;
              // settle 窗口内完成但原因缺失（如工具自 abort），以用户中断兜底标注
              if (terminationReason === null) {
                terminationReason = 'user';
              }
            }
          } finally {
            // settle 结束后若工具仍在跑，静默回收其结果/错误，避免 unhandled rejection
            if (!settled) {
              void toolPromise.catch(() => {});
            }
          }
          if (!settled) {
            throw new ToolInterruptError(terminationReason ?? 'user');
          }
        }
      } finally {
        removeAbortListener?.();
        clearTimeout(timeoutTimer);
        cleanupExternalListener?.();
      }
    } finally {
      runCleanupFns(cleanupFns);
    }

    const interruptedMeta = terminationReason !== null
      ? { reason: terminationReason }
      : undefined;
    return { success: true, data, ...(interruptedMeta ? { interrupted: interruptedMeta } : {}) };
  } catch (error) {
    runCleanupFns(cleanupFns);
    const isInterrupt = error instanceof ToolInterruptError
      || (error instanceof Error
        && error.name === 'AbortError'
        && mergedSignal?.aborted === true);
    const interruptReason = error instanceof ToolInterruptError
      ? error.reason
      : terminationReason;
    const message = isInterrupt
      ? (interruptReason === 'timeout' ? 'Tool timed out' : 'Interrupted by user')
      : (error instanceof Error ? error.message : String(error));
    return {
      success: false,
      error: message,
      ...(isInterrupt && interruptReason && terminationDeadline !== null
        ? { interrupted: { reason: interruptReason } }
        : {}),
    };
  }
}

/**
 * 工具成功返回值 → ToolExecResult（保留 images / display / effectiveCall
 * 分离协议，可选携带终止标注）。
 */
export function buildSuccessExecResult(
  data: unknown,
  interrupted?: { reason: ToolTerminationSource },
): ToolExecResult {
  if (isWithImagesResult(data)) {
    return {
      success: true,
      result: data.text,
      images: data.images,
      ...(interrupted ? { interrupted } : {}),
    };
  }
  if (isWithDisplayResult(data)) {
    return {
      success: true,
      result: data.text,
      display: data.display,
      ...(interrupted ? { interrupted } : {}),
    };
  }
  if (isWithRewriteResult(data)) {
    return {
      success: true,
      result: data.text,
      effectiveCall: data.effectiveCall,
      ...(data.display !== undefined ? { display: data.display } : {}),
      ...(interrupted ? { interrupted } : {}),
    };
  }
  return {
    success: true,
    result: typeof data === 'string' ? data : JSON.stringify(data),
    ...(interrupted ? { interrupted } : {}),
  };
}

export interface ToolExecResultOptions {
  /** ThreadHost 的失败结果携带顶层 error 字段（既有存储/事件契约）。 */
  readonly includeErrorField?: boolean;
}

export function buildErrorExecResult(
  message: string,
  interrupted?: { reason: ToolTerminationSource },
  options: ToolExecResultOptions = {},
): ToolExecResult {
  return {
    success: false,
    result: { error: message },
    ...(options.includeErrorField ? { error: message } : {}),
    ...(interrupted ? { interrupted } : {}),
  };
}

/** 批内未执行 / 被中断补齐的占位工具结果（两入口共用同一结果形状）。 */
export function buildInterruptedToolResult(): ToolExecResult {
  return { success: false, result: { error: 'Interrupted by user' } };
}

export function toToolExecResult(
  outcome: ToolExecutionOutcome,
  options: ToolExecResultOptions = {},
): ToolExecResult {
  if (outcome.success) {
    return buildSuccessExecResult(outcome.data, outcome.interrupted);
  }
  return buildErrorExecResult(outcome.error, outcome.interrupted, options);
}
