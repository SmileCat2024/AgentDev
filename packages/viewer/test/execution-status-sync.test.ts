import { describe, expect, it } from 'vitest';
import { ViewerWorker } from '../src/viewer-worker.js';
import type { ExecutionStatusSnapshot } from '@agentdevjs/core';

function snapshot(revision: number, running: boolean, runtimeInstanceId = 'instance-A'): ExecutionStatusSnapshot {
  return {
    runtimeInstanceId, turnId: 'turn-A', stateRevision: revision,
    stage: running ? 'tool_executing' : 'processing', callActive: true,
    charCount: 0, contentChars: 0, thinkingChars: 0, toolCallCount: 1,
    activeToolCount: running ? 1 : 0, activeToolNames: running ? ['read'] : [],
    activeToolCallIds: running ? ['tool-A'] : [], toolProgress: [], updatedAt: 1,
  };
}

describe('execution snapshot synchronization', () => {
  it('recovers a missed last publication, and rejects old connection and old revision', () => {
    const viewer = new ViewerWorker(0, false);
    const send = (link: string, msg: object) => (viewer as any).handleUDSMessage({ agentId: 'agent-A', ...msg }, {}, link);
    const register = (link: string, executionStatus: ExecutionStatusSnapshot) => send(link, { type: 'register-agent', name: 'Test', executionStatus });
    const push = (link: string, state: ExecutionStatusSnapshot) => send(link, { type: 'push-execution-status', snapshot: state });
    const read = () => viewer.getNotificationSnapshot('agent-A')!;
    const live = snapshot(4, true), settled = snapshot(5, false);
    register('old', live);
    expect(read().runtime.stage).toBe('tool_executing');

    // The producer has already settled. The last ordinary update never arrived.
    register('new', settled);
    expect(read().runtime.stage).toBe('processing');
    expect(read().runtime.activeToolCount).toBe(0);
    register('old', live);
    push('old', snapshot(6, true));
    push('new', live);
    expect(read().runtime).toMatchObject({ stateRevision: 5, activeToolCount: 0 });

    // An unchanged connection can repair a lost update with the next full publication.
    push('new', snapshot(8, true));
    expect(read().runtime).toMatchObject({ stateRevision: 8, activeToolCount: 1 });
    send('new', { type: 'push-notification', notification: { type: 'call.finish', category: 'state', timestamp: 500, data: {} } });
    expect(read().runtime.stage).toBe('tool_executing');

    const oldBinding = read().executionBinding!;
    register('replacement', snapshot(1, false, 'instance-B'));
    expect(read().executionBinding).toBeGreaterThan(oldBinding);
    expect(read().runtime).toMatchObject({ runtimeInstanceId: 'instance-B', stateRevision: 1 });
  });
});
