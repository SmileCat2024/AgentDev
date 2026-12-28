/**
 * Session Events - 会话事件流
 *
 * 职责：
 * - 定义无头模式（headless）消费的会话事件模型（codex exec 风格）
 * - 提供进程内订阅 API，消息变更单点发射
 *
 * 与通知系统（notification.ts）的分工：
 * - notification 是 UI 状态信号：节流、轻量、面向 Web UI 进度指示
 * - session event 是审计数据：不节流、完整、面向无头模式 stdout JSONL
 *
 * 事件模型（对齐 codex exec JSONL）：
 * - thread.started  线程（会话）开始
 * - turn.started    一次用户输入触发的回合开始
 * - item.started / item.completed  会话条目生命周期
 * - turn.completed  回合完成（含 token 用量）
 * - turn.failed     回合失败
 *
 * 术语（ADR-0002/Q6，一词不混用）：本事件流里的 `thread.started` 的 thread
 * 指**会话本身**（codex exec 对外 jsonl 审计契约，永不改义）；框架的接续链概念
 * 定名 **WorkThread**（见 `core/workthread/`），一处不混用。
 *
 * item 类型：
 * - agent_message  agent 的自然语言回复
 * - reasoning      agent 的思考摘要
 * - tool_call      工具调用（参数、结果、错误、状态）
 */

import type { LLMResponse, ToolCall } from './types.js';
import type { ToolExecResult } from './context.js';

// ========== Item 模型 ==========

export interface SessionItemBase {
  /** 条目唯一 ID：tool_call 用 LLM 生成的 call.id，其余用递增 item_N */
  id: string;
  /** 所属回合（callIndex） */
  turn: number;
}

export interface AgentMessageItem extends SessionItemBase {
  type: 'agent_message';
  text: string;
}

export interface ReasoningItem extends SessionItemBase {
  type: 'reasoning';
  text: string;
}

export type ToolCallStatus = 'in_progress' | 'completed' | 'failed';

export interface ToolCallItem extends SessionItemBase {
  type: 'tool_call';
  /** 工具名称（如 shell / read / lsp_hover） */
  tool: string;
  /** 工具调用参数 */
  arguments?: unknown;
  status: ToolCallStatus;
  /** 成功时的结果内容 */
  result?: unknown;
  /** 失败时的错误信息 */
  error?: string;
  /**
   * 终止标注（ticket 023 / ADR-0005）：工具被超时/用户打断终止但仍在 settle
   * 窗口内收尾时出现。success 结果可携带此字段，无头 jsonl 审计据此区分
   * 正常完成与被终止收尾。
   */
  interrupted?: { reason: 'timeout' | 'user' };
}

export type SessionItem = AgentMessageItem | ReasoningItem | ToolCallItem;

// ========== 事件模型 ==========

export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

/**
 * 回合失败的结构化事实。
 *
 * message 只供人读；reason/category/retryable 供机器分流，
 * 与 CallOutcome 对齐（无头 CLI/JSONL 消费同一套语义）。
 */
export interface TurnFailure {
  message: string;
  /** 框架级终止原因（ExecutionReason） */
  reason?: string;
  /** 分类错误类型（APIErrorType / auth_required / runtime_error / exception）；
   *  auth_required 表示运行中凭证恢复不可行（ADR-0028），消费端应引导重新登录 */
  category?: string;
  statusCode?: number;
  retryable?: boolean;
}

export type SessionEvent =
  | {
      type: 'thread.started';
      threadId: string;
    }
  | {
      type: 'turn.started';
      turn: number;
      /** 触发输入的来源身份（ADR-0031 步骤一；缺省 = 输入身份未知） */
      source?: string;
      /** 触发输入的来源侧事件/请求标识（如 WorkThread 指令的 commandId） */
      sourceRef?: string;
    }
  | { type: 'item.started'; item: SessionItem }
  | { type: 'item.completed'; item: SessionItem }
  | {
      type: 'turn.completed';
      turn: number;
      usage?: TurnUsage;
      /**
       * 挂起标志（ADR-0019）：回合因 pendingWakeups 非空而改判 suspended。
       * 挂起不是失败，事件仍是 turn.completed，无头消费端据此区分真完成。
       */
      suspended?: boolean;
      /** 回合结束时刻的待唤醒工作快照（与 CallOutcome.pendingWakeups 同源） */
      pendingWakeups?: PendingWakeup[];
      /** 触发输入的来源身份（与 CallOutcome.source 同源） */
      source?: string;
      /** 触发输入的来源侧标识（与 CallOutcome.sourceRef 同源） */
      sourceRef?: string;
      /**
       * 本回合内经 step 边界注入（busy 排队消费）的输入 sourceRef 列表
       * （与 CallOutcome.consumedSourceRefs 同源，按注入顺序）。
       */
      consumedSourceRefs?: string[];
    }
  | {
      type: 'turn.cancelled';
      turn: number;
      error?: TurnFailure;
      /** 触发输入的来源身份（与 CallOutcome.source 同源） */
      source?: string;
      /** 触发输入的来源侧标识（与 CallOutcome.sourceRef 同源） */
      sourceRef?: string;
      /**
       * 本回合内经 step 边界注入（busy 排队消费）的输入 sourceRef 列表
       * （与 CallOutcome.consumedSourceRefs 同源）。取消/失败同样携带：
       * 已消费的身份不因回合终态形态而丢失，观察器据此判定这些输入
       * 的执行未完成（limit_reached / cancelled 下不得当作已处理）。
       */
      consumedSourceRefs?: string[];
    }
  | {
      type: 'turn.failed';
      turn: number;
      error: TurnFailure;
      /** 触发输入的来源身份（与 CallOutcome.source 同源） */
      source?: string;
      /** 触发输入的来源侧标识（与 CallOutcome.sourceRef 同源） */
      sourceRef?: string;
      /** 同 turn.cancelled.consumedSourceRefs：已消费身份不因失败丢失 */
      consumedSourceRefs?: string[];
    };

export type SessionEventListener = (event: SessionEvent) => void;

/**
 * 按实例投递的会话事件 sink：提供时不走全局订阅注册表，供 ThreadHost 等
 * 宿主把事件直接路由到自己的 observer；缺省仍走全局 emitSessionEvent。
 */
export type SessionEventSink = (event: SessionEvent) => void;

// ========== 订阅管理 ==========

const listeners = new Set<SessionEventListener>();

let nextItemSeq = 0;

function nextItemId(): string {
  return `item_${nextItemSeq++}`;
}

function dispatchSessionEvent(event: SessionEvent, sink?: SessionEventSink): void {
  if (sink) {
    sink(event);
    return;
  }
  emitSessionEvent(event);
}

/**
 * 订阅会话事件流。
 * @returns 退订函数
 */
export function subscribeSessionEvents(listener: SessionEventListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * 发射会话事件。无订阅者时零开销。
 */
export function emitSessionEvent(event: SessionEvent): void {
  if (listeners.size === 0) return;
  for (const listener of listeners) {
    try {
      listener(event);
    } catch {
      // 订阅者异常不影响主流程
    }
  }
}

// ========== 发射辅助（context / agent 调用） ==========

/**
 * 发射 assistant 响应产生的条目事件：
 * reasoning / agent_message 以 completed 出现（一次性内容），
 * 每个 toolCall 以 started 出现（等待执行结果）。
 */
export function emitAssistantResponseEvents(
  response: LLMResponse,
  turn: number,
  sink?: SessionEventSink,
): void {
  if (!sink && listeners.size === 0) return;

  if (response.reasoning && response.reasoning.trim()) {
    dispatchSessionEvent({
      type: 'item.completed',
      item: { id: nextItemId(), turn, type: 'reasoning', text: response.reasoning },
    }, sink);
  }

  if (response.content && response.content.trim()) {
    dispatchSessionEvent({
      type: 'item.completed',
      item: { id: nextItemId(), turn, type: 'agent_message', text: response.content },
    }, sink);
  }

  if (response.toolCalls) {
    for (const call of response.toolCalls) {
      dispatchSessionEvent({
        type: 'item.started',
        item: {
          id: call.id ?? nextItemId(),
          turn,
          type: 'tool_call',
          tool: call.name,
          arguments: call.arguments,
          status: 'in_progress',
        },
      }, sink);
    }
  }
}

/**
 * 发射工具结果条目事件（与 emitAssistantResponseEvents 的 started 配对，靠 call.id 关联）。
 */
export function emitToolResultEvents(
  call: ToolCall,
  result: ToolExecResult,
  turn: number,
  sink?: SessionEventSink,
): void {
  if (!sink && listeners.size === 0) return;

  dispatchSessionEvent({
    type: 'item.completed',
    item: {
      id: call.id ?? nextItemId(),
      turn,
      type: 'tool_call',
      tool: call.name,
      arguments: call.arguments,
      status: result.success ? 'completed' : 'failed',
      ...(result.success
        ? { result: result.result }
        : { error: result.error ?? 'tool execution failed' }),
      ...(result.interrupted ? { interrupted: result.interrupted } : {}),
    },
  }, sink);
}

/**
 * 发射回合完成事件（附 token 用量）。
 *
 * outcome 透传挂起事实（ADR-0019）：reason 为 suspended 时带 suspended 标志
 * 与 pendingWakeups 快照；其余 reason 不加字段，事件形状向后兼容。
 * 输入身份（source/sourceRef/consumedSourceRefs，ADR-0031 步骤一）同样从
 * outcome 透传；缺省时不加字段。
 */
export function emitTurnCompleted(
  turn: number,
  usage?: TurnUsage,
  outcome?: CallOutcome,
  sink?: SessionEventSink,
): void {
  dispatchSessionEvent({
    type: 'turn.completed',
    turn,
    ...(usage ? { usage } : {}),
    ...(outcome?.reason === 'suspended' ? { suspended: true } : {}),
    ...(outcome?.pendingWakeups && outcome.pendingWakeups.length > 0
      ? { pendingWakeups: outcome.pendingWakeups }
      : {}),
    ...(outcome?.source ? { source: outcome.source } : {}),
    ...(outcome?.sourceRef ? { sourceRef: outcome.sourceRef } : {}),
    ...(outcome?.consumedSourceRefs && outcome.consumedSourceRefs.length > 0
      ? { consumedSourceRefs: outcome.consumedSourceRefs }
      : {}),
  }, sink);
}

/**
 * 发射回合失败事件。
 *
 * 支持两种入参：
 * - CallOutcome（agent.ts 主链路）：展开为结构化 TurnFailure
 * - 简单 message（宿主致命错误等）：仅带 message
 */
import type { CallOutcome, PendingWakeup } from './lifecycle.js';

export function emitTurnFailed(
  turn: number,
  source: string | CallOutcome,
  sink?: SessionEventSink,
): void {
  if (typeof source === 'string') {
    dispatchSessionEvent({ type: 'turn.failed', turn, error: { message: source } }, sink);
    return;
  }
  dispatchSessionEvent({
    type: 'turn.failed',
    turn,
    error: {
      message: source.error?.message ?? source.response ?? source.reason,
      reason: source.reason,
      ...(source.error ? {
        category: source.error.category,
        ...(typeof source.error.statusCode === 'number' ? { statusCode: source.error.statusCode } : {}),
        ...(typeof source.error.retryable === 'boolean' ? { retryable: source.error.retryable } : {}),
      } : {}),
    },
    ...(source.source ? { source: source.source } : {}),
    ...(source.sourceRef ? { sourceRef: source.sourceRef } : {}),
    // 已消费身份不因失败丢失（ADR-0031 步骤一）：limit_reached / error 下
    // 观察器据此判定这些 busy 排队输入的执行未完成，不得当作已处理
    ...(source.consumedSourceRefs && source.consumedSourceRefs.length > 0
      ? { consumedSourceRefs: source.consumedSourceRefs }
      : {}),
  }, sink);
}

/**
 * 发射回合取消事件（中断即结果，ADR-0005：用户/宿主中断不是失败）。
 * 与 turn.failed 区分：取消代表回合被显式中断且已按中断语义收尾，
 * 消费端（无头 CLI / 线程看板）不应将其计入失败。
 */
export function emitTurnCancelled(
  turn: number,
  source?: CallOutcome,
  sink?: SessionEventSink,
): void {
  if (!source) {
    dispatchSessionEvent({ type: 'turn.cancelled', turn }, sink);
    return;
  }
  dispatchSessionEvent({
    type: 'turn.cancelled',
    turn,
    error: {
      message: source.error?.message ?? source.response ?? source.reason,
      ...(source.reason ? { reason: source.reason } : {}),
    },
    ...(source.source ? { source: source.source } : {}),
    ...(source.sourceRef ? { sourceRef: source.sourceRef } : {}),
    // 已消费身份不因取消丢失（ADR-0031 步骤一）：取消的回合里已注入的
    // busy 排队输入同样未完成，观察器据此保持等待或提示重发
    ...(source.consumedSourceRefs && source.consumedSourceRefs.length > 0
      ? { consumedSourceRefs: source.consumedSourceRefs }
      : {}),
  }, sink);
}
