/**
 * 消息创建工具
 * 简单的工厂函数，直观易懂
 */

import type { EnrichedMessage, Message, MessageRole, ToolCall } from './types.js';

/**
 * 历史消息的可重放形态：沿用消息载荷，不包含原会话的用量或输入回执。
 * 旧交接包允许字符串形式的工具参数；重放不改写历史参数。
 */
export type ReplayableMessage = Omit<Message, 'turn' | 'toolCalls' | 'inputReceipt' | 'usage' | 'timing'> & {
  turn?: number | null;
  toolCalls?: Array<Omit<ToolCall, 'arguments'> & { arguments: ToolCall['arguments'] | string }>;
  /** 原始发生时刻；仅写入新 Context 的 enriched 投影。 */
  timestamp?: number;
};

/** Project a message onto the portable history contract, including when reading an older seed. */
export function toReplayableMessage(
  message: ReplayableMessage & Partial<Omit<EnrichedMessage, keyof ReplayableMessage>>,
): ReplayableMessage {
  const {
    inputReceipt: _receipt, usage: _usage, timing: _timing,
    id: _id, sequence: _sequence, agentId: _agentId, tags: _tags, parsed: _parsed,
    ...payload
  } = message;
  return payload;
}

/**
 * 创建消息
 */
export function createMessage(role: MessageRole, content: string, toolCalls?: ToolCall[], reasoning?: string, tag?: string): Message {
  return { role, content, toolCalls, reasoning, ...(tag ? { tag } : {}) };
}

/**
 * 创建系统消息
 */
export function system(content: string): Message {
  return createMessage('system', content);
}

/**
 * 创建用户消息
 */
export function user(content: string): Message {
  return createMessage('user', content);
}

/**
 * 创建助手消息
 */
export function assistant(content: string, toolCalls?: ToolCall[], reasoning?: string): Message {
  return createMessage('assistant', content, toolCalls, reasoning);
}

/**
 * 创建工具返回消息
 */
export function toolResult(toolCallId: string, content: string): Message {
  return { role: 'tool', content, toolCallId };
}

/**
 * 克隆消息数组
 */
export function cloneMessages(messages: Message[]): Message[] {
  return messages.map(m => ({ ...m }));
}
