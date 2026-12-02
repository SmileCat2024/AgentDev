import { describe, it, expect } from 'vitest';
import { ViewerWorker } from '../src/viewer-worker.js';

/**
 * 运行状态副本的契约（ADR-0065）：状态条看到的是执行事实。
 *
 * 两项承诺，各自独立可验：
 *
 * 1. 工具按调用实例计数。同名工具并发时是两个实例，结算其中一个不能让另一
 *    个消失；最后一个结算后立刻离开「正在执行工具」，不等结果消息上屏。
 * 2. 副本带单调版本。迟到的旧副本不能覆盖已确认的新状态，页面才能靠版本
 *    而不是到达顺序决定是否提交。
 */

function getTestUdsPath(): string {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\agentdev-runtime-state-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }
  return `/tmp/agentdev-runtime-state-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.sock`;
}

function createWorker(agentId: string): ViewerWorker {
  const worker = new ViewerWorker(0, false, getTestUdsPath());
  worker.getOrCreateSession(agentId, 'Runtime State Test');
  return worker;
}

function push(worker: ViewerWorker, agentId: string, type: string, data: Record<string, unknown> = {}): void {
  worker.handlePushNotification({
    agentId,
    notification: { type, category: type.startsWith('tool.') ? 'event' : 'state', timestamp: Date.now(), data },
  });
}

function runtime(worker: ViewerWorker, agentId: string) {
  return worker.getNotificationSnapshot(agentId)!.runtime;
}

describe('ViewerWorker runtime state: tools are counted per call instance', () => {
  it('keeps both instances of a concurrently running same-named tool, and settles them independently', () => {
    const agentId = 'per-instance';
    const worker = createWorker(agentId);
    push(worker, agentId, 'call.start');
    push(worker, agentId, 'tool.start', { toolName: 'read', callId: 'call-a' });
    push(worker, agentId, 'tool.start', { toolName: 'read', callId: 'call-b' });

    // Two live calls of the same tool are two instances, not one name.
    expect(runtime(worker, agentId).activeToolCount).toBe(2);
    expect(runtime(worker, agentId).activeToolCallIds).toEqual(['call-a', 'call-b']);
    expect(runtime(worker, agentId).stage).toBe('tool_executing');

    // Settling one must not take the other with it.
    push(worker, agentId, 'tool.complete', { toolName: 'read', callId: 'call-a', success: true });
    expect(runtime(worker, agentId).activeToolCount).toBe(1);
    expect(runtime(worker, agentId).activeToolCallIds).toEqual(['call-b']);
    expect(runtime(worker, agentId).stage).toBe('tool_executing');

    // The last settle leaves "executing tools" immediately — the result message
    // has not arrived, and the progress bar must not wait for it.
    push(worker, agentId, 'tool.complete', { toolName: 'read', callId: 'call-b', success: true });
    expect(runtime(worker, agentId).activeToolCount).toBe(0);
    expect(runtime(worker, agentId).stage).toBe('awaiting_runtime');
    expect(runtime(worker, agentId).callActive).toBe(true);
  });

  it('ignores a duplicate start and a completion for an unknown instance', () => {
    const agentId = 'duplicate-edges';
    const worker = createWorker(agentId);
    push(worker, agentId, 'call.start');
    push(worker, agentId, 'tool.start', { toolName: 'read', callId: 'call-a' });
    push(worker, agentId, 'tool.start', { toolName: 'read', callId: 'call-a' });

    expect(runtime(worker, agentId).activeToolCount).toBe(1);

    push(worker, agentId, 'tool.complete', { toolName: 'read', callId: 'call-unknown', success: true });
    expect(runtime(worker, agentId).activeToolCount).toBe(1);
  });

  it('drops every active instance when the turn finishes', () => {
    const agentId = 'turn-finish-clears';
    const worker = createWorker(agentId);
    push(worker, agentId, 'call.start');
    push(worker, agentId, 'tool.start', { toolName: 'read', callId: 'call-a' });
    push(worker, agentId, 'tool.start', { toolName: 'edit', callId: 'call-b' });

    push(worker, agentId, 'call.finish', { status: 'completed', reason: 'completed' });
    expect(runtime(worker, agentId).activeToolCount).toBe(0);
    expect(runtime(worker, agentId).activeToolCallIds).toEqual([]);

    // A later turn starts from an empty table, not the previous turn's leaks.
    push(worker, agentId, 'call.start');
    expect(runtime(worker, agentId).activeToolCount).toBe(0);
  });

  it('falls back to name-based counting when the execution side sends no callId', () => {
    const agentId = 'legacy-no-callid';
    const worker = createWorker(agentId);
    push(worker, agentId, 'call.start');
    push(worker, agentId, 'tool.start', { toolName: 'read' });
    push(worker, agentId, 'tool.start', { toolName: 'read' });

    // Without instance identity the two edges cannot be told apart; counting
    // them as one is the pre-existing behaviour, never an inflated count.
    expect(runtime(worker, agentId).activeToolCount).toBe(1);
    push(worker, agentId, 'tool.complete', { toolName: 'read', success: true });
    expect(runtime(worker, agentId).activeToolCount).toBe(0);
  });
});

describe('ViewerWorker runtime state: the copy carries a monotonic revision', () => {
  it('increases the revision on every published state and never decreases across a turn boundary', () => {
    const agentId = 'revision-monotonic';
    const worker = createWorker(agentId);

    push(worker, agentId, 'call.start');
    const first = runtime(worker, agentId).stateRevision!;
    push(worker, agentId, 'llm.char_count', { phase: 'thinking', charCount: 5 });
    const second = runtime(worker, agentId).stateRevision!;
    push(worker, agentId, 'call.finish', { status: 'completed', reason: 'completed' });
    const third = runtime(worker, agentId).stateRevision!;
    push(worker, agentId, 'call.start');
    const fourth = runtime(worker, agentId).stateRevision!;

    expect(first).toBeGreaterThan(0);
    expect(second).toBeGreaterThan(first);
    expect(third).toBeGreaterThan(second);
    // The turn boundary is not a reset: a stale frame from the previous turn
    // must stay recognisably older than the new turn's copy.
    expect(fourth).toBeGreaterThan(third);
  });

  it('does not raise the revision for a notification that changes no runtime state', () => {
    const agentId = 'revision-unchanged';
    const worker = createWorker(agentId);
    push(worker, agentId, 'call.start');
    const before = runtime(worker, agentId).stateRevision!;

    push(worker, agentId, 'some.unmapped.event');
    expect(runtime(worker, agentId).stateRevision).toBe(before);
  });
});
