/**
 * 步骤与工具批次的共享策略（ReActLoopRunner 与 ThreadHost 共用）
 *
 * 唯一实现：
 * - 批次独占（exclusive）工具违规检测与整批拒绝文案；
 * - 并发 / 串行工具调度、中断补齐与结果提交顺序；
 * - StepFinish 钩子结果的继续 / 结束规则（含截断判定）。
 *
 * 单工具执行与结果提交通道由调用方以回调注入；宿主账本、checkpoint、队列
 * 等入口各自保留，本模块不持有存储或会话写权。
 */

import type { ToolCall } from '../types.js';
import { Decision } from '../lifecycle.js';

export interface ExclusiveBatchViolation {
  readonly exclusiveNames: readonly string[];
  readonly message: string;
}

/**
 * 批次中包含 exclusive 工具且不止一个工具调用时，整批拒绝执行。
 */
export function detectExclusiveBatchViolation(
  toolCalls: readonly ToolCall[],
  isExclusive: (name: string) => boolean,
): ExclusiveBatchViolation | undefined {
  if (toolCalls.length <= 1) return undefined;
  const exclusiveNames = toolCalls
    .filter((call) => isExclusive(call.name))
    .map((call) => call.name);
  if (exclusiveNames.length === 0) return undefined;
  const namesStr = exclusiveNames.join(', ');
  const message = exclusiveNames.length === 1
    ? `The exclusive tool [${namesStr}] must be the only tool call in this assistant turn. No tool in this batch was executed. Retry with only ${namesStr}.`
    : `Multiple exclusive tools [${namesStr}] were called together. Each exclusive tool must be the only tool call in its turn. No tool in this batch was executed. Retry with a single exclusive tool.`;
  return { exclusiveNames, message };
}

export type StepFinishAction = 'end' | 'continue' | 'next' | 'complete';

export interface StepFinishResolution {
  /** end=显式结束；continue=继续循环；next=有工具调用的默认下一步；complete=无工具的默认完成 */
  readonly action: StepFinishAction;
  /** end 由正向 end / 反向 Deny 显式触发（无工具路径的默认完成不算） */
  readonly endedByHook: boolean;
  /** 反向钩子 Deny（宿主据此标记 hook_denied） */
  readonly denied: boolean;
}

export interface StepFinishRuleInput {
  readonly hasToolCalls: boolean;
  readonly forwardAction?: string;
  readonly decision: Decision;
}

/**
 * 归一化 StepFinish 控制流：正向 hook action 与反向 Decision 的唯一合并规则。
 */
export function resolveStepFinishAction(input: StepFinishRuleInput): StepFinishResolution {
  if (input.forwardAction === 'end') {
    return { action: 'end', endedByHook: true, denied: false };
  }
  if (input.decision === Decision.Deny) {
    return { action: 'end', endedByHook: true, denied: true };
  }
  if (input.decision === Decision.Approve || input.forwardAction === 'continue') {
    return { action: 'continue', endedByHook: false, denied: false };
  }
  return input.hasToolCalls
    ? { action: 'next', endedByHook: false, denied: false }
    : { action: 'complete', endedByHook: false, denied: false };
}

/**
 * 无工具调用的步骤在没有任何策略接受截断输出时，不得报成功。
 */
export function isStepFinishTruncationError(input: {
  readonly hasToolCalls: boolean;
  readonly responseTruncated: boolean;
  readonly action: StepFinishAction;
}): boolean {
  return !input.hasToolCalls && input.responseTruncated && input.action === 'complete';
}

export type ToolBatchPreparation<TImmediate, TExecute> =
  | { readonly kind: 'immediate'; readonly value: TImmediate }
  | { readonly kind: 'execute'; readonly value: TExecute };

export interface ToolBatchCallbacks<TImmediate, TExecute, TRun> {
  readonly isExclusive: (name: string) => boolean;
  readonly isParallelizable: (name: string) => boolean;
  readonly prepare: (
    call: ToolCall,
    index: number,
  ) => Promise<ToolBatchPreparation<TImmediate, TExecute>>
    | ToolBatchPreparation<TImmediate, TExecute>;
  readonly execute: (
    call: ToolCall,
    index: number,
    prepared: TExecute,
  ) => Promise<TRun>;
  readonly commitExclusiveRejected: (
    toolCalls: readonly ToolCall[],
    violation: ExclusiveBatchViolation,
  ) => Promise<void> | void;
  readonly commitImmediate?: (
    call: ToolCall,
    index: number,
    prepared: TImmediate,
  ) => Promise<void> | void;
  readonly commitExecuted: (
    call: ToolCall,
    index: number,
    prepared: TExecute,
    run: TRun,
  ) => Promise<boolean | void> | boolean | void;
  readonly commitPadded: (
    call: ToolCall,
    index: number,
  ) => Promise<void> | void;
  /**
   * 并发阶段单工具执行异常时，入口可把异常转成该工具的结果继续批次
   * （旧 Agent 行为）；未提供时异常向入口传播（ThreadHost 行为）。
   */
  readonly recoverParallelFailure?: (
    call: ToolCall,
    index: number,
    reason: unknown,
  ) => TRun;
}

export interface ToolBatchRunResult {
  readonly interrupted: boolean;
  readonly waitCalled: boolean;
}

type BatchEntry<TImmediate, TExecute, TRun> =
  | { readonly kind: 'immediate'; readonly call: ToolCall; readonly prepared: TImmediate }
  | {
      readonly kind: 'executed';
      readonly call: ToolCall;
      readonly prepared: TExecute;
      readonly run: TRun;
    }
  | { readonly kind: 'padded'; readonly call: ToolCall };

/**
 * 唯一的批次调度实现：
 * 1. exclusive 违规 → 整批拒绝回调；
 * 2. 并发阶段（parallelizable 工具）先顺序 prepare，再并发 execute；
 * 3. 串行阶段按原始顺序 prepare / execute；
 * 4. 中断或缺失条目补齐为 padded，按原始调用顺序提交结果。
 */
export async function runToolBatch<TImmediate, TExecute, TRun>(input: {
  readonly toolCalls: readonly ToolCall[];
  readonly signal?: AbortSignal;
  readonly callbacks: ToolBatchCallbacks<TImmediate, TExecute, TRun>;
}): Promise<ToolBatchRunResult> {
  const { toolCalls, signal, callbacks } = input;
  const violation = detectExclusiveBatchViolation(toolCalls, callbacks.isExclusive);
  if (violation) {
    await callbacks.commitExclusiveRejected(toolCalls, violation);
    return { interrupted: false, waitCalled: false };
  }

  const entries: Array<BatchEntry<TImmediate, TExecute, TRun> | undefined> =
    new Array(toolCalls.length);
  const markPadded = (index: number): void => {
    if (entries[index]) return;
    entries[index] = { kind: 'padded', call: toolCalls[index]! };
  };
  let waitCalled = false;

  if (signal?.aborted) {
    for (let index = 0; index < toolCalls.length; index += 1) markPadded(index);
  } else {
    const allIndices = toolCalls.map((_, index) => index);
    const parallelIndices = allIndices.filter((index) =>
      callbacks.isParallelizable(toolCalls[index]!.name),
    );
    const serialIndices = allIndices.filter((index) => !parallelIndices.includes(index));

    if (parallelIndices.length > 0) {
      const executable: Array<{
        readonly index: number;
        readonly call: ToolCall;
        readonly prepared: TExecute;
      }> = [];
      const preparedIndices = new Set<number>();
      for (const index of parallelIndices) {
        if (signal?.aborted) {
          for (const remaining of parallelIndices) {
            if (!preparedIndices.has(remaining)) markPadded(remaining);
          }
          break;
        }
        const call = toolCalls[index]!;
        const preparation = await callbacks.prepare(call, index);
        preparedIndices.add(index);
        if (preparation.kind === 'immediate') {
          entries[index] = { kind: 'immediate', call, prepared: preparation.value };
        } else {
          executable.push({ index, call, prepared: preparation.value });
        }
      }
      if (executable.length > 0) {
        const settled = await Promise.allSettled(
          executable.map(async (entry) => ({
            entry,
            outcome: await callbacks.execute(entry.call, entry.index, entry.prepared),
          })),
        );
        for (let i = 0; i < settled.length; i += 1) {
          const item = settled[i]!;
          const entry = executable[i]!;
          if (item.status === 'fulfilled') {
            entries[entry.index] = {
              kind: 'executed',
              call: entry.call,
              prepared: entry.prepared,
              run: item.value.outcome,
            };
          } else if (callbacks.recoverParallelFailure) {
            entries[entry.index] = {
              kind: 'executed',
              call: entry.call,
              prepared: entry.prepared,
              run: callbacks.recoverParallelFailure(entry.call, entry.index, item.reason),
            };
          } else {
            throw item.reason;
          }
        }
      }
    }

    for (const index of serialIndices) {
      if (signal?.aborted) {
        for (const remaining of serialIndices) {
          if (remaining >= index) markPadded(remaining);
        }
        break;
      }
      const call = toolCalls[index]!;
      if (call.name === 'wait') waitCalled = true;
      const preparation = await callbacks.prepare(call, index);
      if (preparation.kind === 'immediate') {
        entries[index] = { kind: 'immediate', call, prepared: preparation.value };
        continue;
      }
      const run = await callbacks.execute(call, index, preparation.value);
      entries[index] = { kind: 'executed', call, prepared: preparation.value, run };
    }
  }

  let userTerminated = false;
  let anyPadded = false;
  for (let index = 0; index < toolCalls.length; index += 1) {
    if (!entries[index]) markPadded(index);
    const entry = entries[index]!;
    if (entry.kind === 'padded') {
      anyPadded = true;
      await callbacks.commitPadded(entry.call, index);
      continue;
    }
    if (entry.kind === 'immediate') {
      if (!callbacks.commitImmediate) {
        throw new Error('tool batch preparation returned an immediate entry without commitImmediate callback');
      }
      await callbacks.commitImmediate(entry.call, index, entry.prepared);
      continue;
    }
    const terminated = await callbacks.commitExecuted(
      entry.call,
      index,
      entry.prepared,
      entry.run,
    );
    if (terminated === true) userTerminated = true;
  }

  return {
    interrupted: signal?.aborted === true || userTerminated || anyPadded,
    waitCalled,
  };
}
