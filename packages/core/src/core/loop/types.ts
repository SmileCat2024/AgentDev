/**
 * 轮次循环内核与驱动之间的数据形状
 *
 * 这些类型只携带内核与驱动交换的事实：消息提交、工具结果、错误落地、
 * 注入结果、用量记录与终态结果。Context、事件账本、Agent 本体等运行时
 * 对象都留在驱动内部，不出现在类型里。
 */

import type { ToolExecResult } from '../context.js';
import type { CallContinuationRequest } from '../continuation.js';
import type { CallFinishReason, CallOutcome, ExecutionError } from '../lifecycle.js';
import type { LLMRequestTiming, LLMResponse, ToolCall, UsageInfo } from '../types.js';
import type { ModelUsageKey } from '../usage.js';

/** 内核一次循环执行的输入（与驱动语义无关的控制参数）。 */
export interface LoopRunInput {
  /** 当前 call 序号（用户交互序号）。 */
  readonly callIndex: number;
  /** 中断信号；未提供表示本轮没有外部中断通道。 */
  readonly signal: AbortSignal | undefined;
}

/** 内核一次循环执行的终态结果。 */
export interface LoopResult {
  finalResponse: string;
  completed: boolean;
  turns: number;
  finishReason: CallFinishReason;
  continuationRequest?: CallContinuationRequest;
  error?: CallOutcome['error'];
  model?: CallOutcome['model'];
  consumedSourceRefs?: string[];
}

/** StepStart 钩子事实。 */
export interface LoopStepStartFacts {
  readonly step: number;
  readonly callIndex: number;
}

/** StepFinish 钩子事实（正向与反向共用同一组事实）。 */
export interface LoopStepFinishFacts {
  readonly step: number;
  readonly callIndex: number;
  readonly llmResponse: LLMResponse;
  readonly toolCallsCount: number;
  readonly waitCalled: boolean;
}

/** 中断收尾钩子事实。 */
export interface LoopInterruptFacts {
  readonly reason: 'cancelled' | 'limit_reached';
  readonly step: number;
}

/** assistant 消息提交请求。 */
export interface LoopAssistantCommit {
  readonly response: LLMResponse;
  readonly callIndex: number;
  readonly step: number;
}

/** 工具结果提交请求。 */
export interface LoopToolResultCommit {
  readonly call: ToolCall;
  readonly result: ToolExecResult;
  readonly callIndex: number;
}

/** 工具批执行输入。 */
export interface LoopToolBatchInput {
  readonly toolCalls: readonly ToolCall[];
  readonly step: number;
  readonly callIndex: number;
  readonly signal: AbortSignal | undefined;
}

/** 工具批执行结果（共享批次策略的产出）。 */
export interface LoopBatchResult {
  readonly interrupted: boolean;
  readonly waitCalled: boolean;
}

/** 一次物理模型请求的用量记录（模型归因取请求发出时刻的快照）。 */
export interface LoopUsageRecord {
  readonly callIndex: number;
  readonly step: number;
  readonly usage: UsageInfo;
  readonly model: ModelUsageKey;
  readonly timing: LLMRequestTiming | undefined;
}

/** 错误终态落地请求。 */
export interface LoopErrorEmission {
  readonly error: ExecutionError;
  readonly callIndex: number;
  readonly usage?: UsageInfo;
  readonly timing?: LLMRequestTiming;
}

/**
 * 注入触发点（内核枚举时机，驱动实现语义）。
 *
 * - continue：StepFinish 要求继续下一步前的检查
 * - natural-completion：自然完成前的检查
 * - hook-end：钩子结束回合后的检查
 * - error-completion：错误终态前的检查
 * - tool-step：工具步结束、继续下一步前的检查
 */
export type LoopDrainTrigger =
  | 'continue'
  | 'natural-completion'
  | 'hook-end'
  | 'error-completion'
  | 'tool-step';

/** 注入结果：本批是否有输入被注入，以及被注入输入的 sourceRef 列表。 */
export interface LoopDrainResult {
  readonly injected: boolean;
  readonly sourceRefs: string[];
}

/** 内核不解释的步级持久化令牌，驱动在 create 中返回、在 rollback 中原样收回。 */
export type LoopCheckpointToken = unknown;

/** 物理模型请求输入（驱动按自身模型控制语义组装并发出请求）。 */
export interface LoopModelRequestInput {
  readonly step: number;
  readonly callIndex: number;
  readonly signal: AbortSignal | undefined;
}

/** 单步执行产出：内核据此分派控制流。 */
export type StepOutcome =
  | { readonly kind: 'interrupted' }
  | { readonly kind: 'break' }
  | { readonly kind: 'continue' }
  | { readonly kind: 'next' }
  | { readonly kind: 'terminal'; readonly result: LoopResult };
