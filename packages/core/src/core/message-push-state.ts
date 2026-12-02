import type { Message, MessagePushMode, PushMessagesMsg } from './types.js';

export interface MessagePushPlan {
  mode: MessagePushMode;
  messages: Message[];
  /** 与 messages 等长对齐的时间元表（毫秒；null = 无时间锚）。 */
  timestamps: (number | null)[];
  baseCount?: number;
  generation?: number;
}

function sameMessage(left: Message, right: Message): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function samePrefix(previous: Message[], next: Message[], length: number): boolean {
  for (let index = 0; index < length; index += 1) {
    if (!sameMessage(previous[index], next[index])) return false;
  }
  return true;
}

/**
 * Classify a full Context snapshot into the conservative B-protocol delta.
 *
 * The caller still owns the full snapshot. This helper only decides which
 * portion is safe to put on the wire; any ambiguous mutation becomes full.
 *
 * 时间元表与消息同切片。若调用方提供上一版的时间基线（包括已知无时间表），
 * 则时间变化也属于发布差异；未提供基线的调用方仍按正文判断。
 */
export function planMessagePush(
  previous: Message[] | undefined,
  next: Message[],
  generation = 0,
  previousGeneration = generation,
  nextTimestamps?: (number | null)[],
  previousTimestamps?: readonly (number | null)[] | null,
): MessagePushPlan | null {
  const timestampAt = (table: readonly (number | null)[] | null | undefined, i: number) => {
    const value = table?.[i];
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  };
  const alignedTimestamps = (length: number): (number | null)[] =>
    Array.from({ length }, (_, i) => timestampAt(nextTimestamps, i));
  const unchangedPrefix = (before: Message[], length: number) => {
    if (previousTimestamps !== undefined) {
      for (let i = 0; i < length; i++) {
        if (timestampAt(previousTimestamps, i) !== timestampAt(nextTimestamps, i)) return false;
      }
    }
    return samePrefix(before, next, length);
  };

  if (!previous) {
    return { mode: 'full', messages: next, timestamps: alignedTimestamps(next.length), generation };
  }

  if (generation !== previousGeneration) {
    return { mode: 'full', messages: next, timestamps: alignedTimestamps(next.length), generation };
  }

  if (previous.length === next.length && unchangedPrefix(previous, next.length)) {
    return null;
  }

  if (next.length > previous.length && unchangedPrefix(previous, previous.length)) {
    const timestamps = alignedTimestamps(next.length);
    return {
      mode: 'append',
      messages: next.slice(previous.length),
      timestamps: timestamps.slice(previous.length),
      baseCount: previous.length,
      generation,
    };
  }

  if (previous.length === next.length && next.length > 0 && unchangedPrefix(previous, next.length - 1)) {
    const timestamps = alignedTimestamps(next.length);
    return {
      mode: 'tail',
      messages: [next[next.length - 1]],
      timestamps: [timestamps[next.length - 1]],
      baseCount: previous.length,
      generation,
    };
  }

  return { mode: 'full', messages: next, timestamps: alignedTimestamps(next.length), generation };
}

export function asMessagePush(agentId: string, plan: MessagePushPlan): PushMessagesMsg {
  if (plan.mode === 'full') {
    return {
      type: 'push-messages',
      agentId,
      messages: plan.messages,
      timestamps: plan.timestamps,
      mode: 'full',
      generation: plan.generation,
    };
  }

  return {
    type: 'push-messages',
    agentId,
    messages: plan.messages,
    timestamps: plan.timestamps,
    mode: plan.mode,
    baseCount: plan.baseCount!,
    generation: plan.generation!,
  };
}
