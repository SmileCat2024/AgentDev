/**
 * WO-20：ThreadHost 观测面对等性验证（O4），ThreadHost 驱动专用场景 8–9。
 *
 * - 场景 8：observer 回调抛错隔离 —— 本轮结果、账本事实与用量不受影响；
 * - 场景 9：接续（succession）与 Runtime 换代（recovery）后 observer scope 带
 *   对应 sessionId / generation；退位 Session host 保持只读（authority 拒绝且无回调）。
 */

import { afterAll, describe, expect, it } from 'vitest';

import {
  ThreadRuntime,
  type ThreadHostObservationScope,
} from '../../src/index.js';
import {
  ParityFeature,
  ScriptedLLM,
  createHostEnv,
  createHostSession,
  normalizeUsageSnapshot,
  type HostRecorded,
} from './wo20-parity-harness.js';

const envs: Array<Awaited<ReturnType<typeof createHostEnv>>> = [];

afterAll(async () => {
  await Promise.all(envs.splice(0).map((env) => env.cleanup()));
});

let metaCounter = 0;
function nextMeta(tag: string) {
  metaCounter += 1;
  return {
    idempotencyKey: `wo20-${tag}-key-${metaCounter}`,
    eventId: `wo20-${tag}-event-${metaCounter}`,
    cause: tag,
  };
}

function scopeSnapshot(recorded: HostRecorded): {
  readonly notifications: readonly ThreadHostObservationScope[];
  readonly sessionEvents: readonly ThreadHostObservationScope[];
  readonly statuses: readonly ThreadHostObservationScope[];
} {
  return {
    notifications: recorded.notifications.map((entry) => entry.scope),
    sessionEvents: recorded.sessionEvents.map((entry) => entry.scope),
    statuses: recorded.statuses.map((entry) => entry.scope),
  };
}

describe('WO-20 ThreadHost-only scenarios (8-9)', () => {
  it('scenario 8: observer callback failures are isolated from result, ledger and usage', async () => {
    const env = await createHostEnv();
    envs.push(env);
    const threadFailing = 'wo20-s8-observer-throws';
    const threadBaseline = 'wo20-s8-baseline';
    await env.createThread(threadFailing);
    await env.createThread(threadBaseline);

    const makeSteps = () => [
      () => ({
        content: '',
        toolCalls: [{ id: 'call-echo-s8', name: 'echo', arguments: { text: 'hi' } }],
        stopReason: 'tool_calls',
      }),
      () => ({
        content: 'ok after tool',
        usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
        timing: { requestStartedAt: 100, firstTokenAt: 120, completedAt: 140 },
        stopReason: 'end_turn',
      }),
    ];

    let notificationCalls = 0;
    let statusCalls = 0;
    let sessionEventCalls = 0;
    const throwingObserver = {
      onNotification(): void {
        notificationCalls += 1;
        throw new Error('observer notification boom');
      },
      onSessionEvent(): void {
        sessionEventCalls += 1;
        throw new Error('observer session event boom');
      },
      onExecutionStatus(): void {
        statusCalls += 1;
        throw new Error('observer execution status boom');
      },
    };

    const failingFeature = new ParityFeature();
    const failingSession = await createHostSession({
      store: env.store,
      threadId: threadFailing,
      feature: failingFeature,
      llm: new ScriptedLLM(makeSteps()),
      observer: throwingObserver,
    });
    const baselineFeature = new ParityFeature();
    const baselineSession = await createHostSession({
      store: env.store,
      threadId: threadBaseline,
      feature: baselineFeature,
      llm: new ScriptedLLM(makeSteps()),
    });

    try {
      const failingOutcome = await failingSession.run('hello');
      const baselineOutcome = await baselineSession.run('hello');

      expect(notificationCalls).toBeGreaterThan(0);
      expect(sessionEventCalls).toBeGreaterThan(0);
      expect(statusCalls).toBeGreaterThan(0);

      expect(failingOutcome.status).toBe('completed');
      expect(failingOutcome.response).toBe('ok after tool');
      expect(failingOutcome.error).toBeUndefined();
      expect(failingOutcome.steps).toBe(baselineOutcome.steps);
      expect(failingOutcome.decisionIds).toHaveLength(baselineOutcome.decisionIds.length);
      expect(failingOutcome.toolCallIds).toHaveLength(baselineOutcome.toolCallIds.length);
      expect(failingOutcome.facts.map((fact) => fact.kind)).toEqual(
        baselineOutcome.facts.map((fact) => fact.kind),
      );
      expect(failingFeature.echoExecutions).toBe(1);
      expect(baselineFeature.echoExecutions).toBe(1);

      const failingPrefix = await env.store.readCommittedPrefix(threadFailing);
      const baselinePrefix = await env.store.readCommittedPrefix(threadBaseline);
      expect(failingPrefix.map((fact) => fact.kind)).toEqual(
        baselinePrefix.map((fact) => fact.kind),
      );
      expect(failingPrefix.some((fact) => fact.kind === 'decision.recorded')).toBe(true);
      expect(failingPrefix.some((fact) => fact.kind === 'tool.call.started')).toBe(true);
      expect(failingPrefix.some((fact) => fact.kind === 'tool.result.stored')).toBe(true);
      expect(failingPrefix.some((fact) => fact.kind === 'tool.result.delivered')).toBe(true);

      const failingUsage = normalizeUsageSnapshot(failingSession.host.getUsage().toSnapshot());
      const baselineUsage = normalizeUsageSnapshot(baselineSession.host.getUsage().toSnapshot());
      expect(failingUsage).toEqual(baselineUsage);
      expect(failingUsage).toMatchObject({
        totalUsage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
        totalRequests: 1,
      });
    } finally {
      await failingSession.dispose();
      await baselineSession.dispose();
    }
  });

  it('scenario 9a: observer scope follows session succession and keeps old session host read-only', async () => {
    const env = await createHostEnv();
    envs.push(env);
    const threadId = 'wo20-s9-succession';
    const agentId = 'wo20-s9-agent';
    await env.createThread(threadId, 's0', 1);

    const host1 = await createHostSession({
      store: env.store,
      threadId,
      sessionId: 's0',
      generation: 1,
      feature: new ParityFeature(),
      llm: new ScriptedLLM([() => ({ content: 'first answer', stopReason: 'end_turn' })]),
      agentId,
    });

    try {
      const first = await host1.run('first from s0');
      expect(first.status).toBe('completed');
      const firstScopes = scopeSnapshot(host1.recorded);
      const allFirstScopes = [
        ...firstScopes.notifications,
        ...firstScopes.sessionEvents,
        ...firstScopes.statuses,
      ];
      expect(allFirstScopes.length).toBeGreaterThan(0);
      for (const scope of allFirstScopes) {
        expect(scope).toEqual({ threadId, sessionId: 's0', generation: 1, agentId });
      }
      expect(
        host1.observation.sessionEvents.find((event) => event.type === 'turn.started'),
      ).toMatchObject({ type: 'turn.started', turn: 0 });

      const runtime = new ThreadRuntime({
        store: env.store,
        threadId,
        sessionId: 's0',
        generation: 1,
      });
      expect((await runtime.requestSuccession('s1', 'succ-s9', nextMeta('succ-request'))).status).toBe(
        'committed',
      );
      expect((await runtime.prepareSuccessor('succ-s9', 's1', nextMeta('succ-prepare'))).status).toBe(
        'committed',
      );
      expect((await runtime.markSuccessorReady('succ-s9', 's1', nextMeta('succ-ready'))).status).toBe(
        'committed',
      );
      expect((await runtime.advanceHead('succ-s9', 's1', nextMeta('succ-advance'))).status).toBe(
        'committed',
      );

      const countsBeforeReject = {
        notifications: host1.recorded.notifications.length,
        sessionEvents: host1.recorded.sessionEvents.length,
        statuses: host1.recorded.statuses.length,
      };
      const lateFromOldSession = await host1.run('late from s0');
      expect(lateFromOldSession.status).toBe('rejected');
      expect(lateFromOldSession.reason).toBe('session_not_authority');
      expect(host1.recorded.notifications.length).toBe(countsBeforeReject.notifications);
      expect(host1.recorded.sessionEvents.length).toBe(countsBeforeReject.sessionEvents);
      expect(host1.recorded.statuses.length).toBe(countsBeforeReject.statuses);
      const projectionAfterSuccession = await env.store.readProjection(threadId);
      expect(projectionAfterSuccession.headSessionId).toBe('s1');
      const ledgerAfterReject = await env.store.readCommittedPrefix(threadId);
      expect(JSON.stringify(ledgerAfterReject)).not.toContain('late from s0');
    } finally {
      await host1.dispose();
    }

    const host2 = await createHostSession({
      store: env.store,
      threadId,
      sessionId: 's1',
      generation: 1,
      feature: new ParityFeature(),
      llm: new ScriptedLLM([() => ({ content: 'second answer', stopReason: 'end_turn' })]),
      agentId,
    });
    try {
      // 换代后的 host 需先恢复 Feature 状态视图才能记录模型决策（既有连续状态契约，非观测面行为）。
      await host2.host.restoreFeatureStates('wo20-s9-session-succession');
      const second = await host2.run('second from s1');
      expect(second.status, JSON.stringify(second.error ?? second.reason)).toBe('completed');
      const secondScopes = scopeSnapshot(host2.recorded);
      const allSecondScopes = [
        ...secondScopes.notifications,
        ...secondScopes.sessionEvents,
        ...secondScopes.statuses,
      ];
      expect(allSecondScopes.length).toBeGreaterThan(0);
      for (const scope of allSecondScopes) {
        expect(scope).toEqual({ threadId, sessionId: 's1', generation: 1, agentId });
      }
      const secondEvents = host2.observation.sessionEvents;
      const started = secondEvents.find((event) => event.type === 'turn.started');
      expect(started).toMatchObject({ type: 'turn.started', turn: 0 });
      const completed = secondEvents.find((event) => event.type === 'turn.completed');
      expect(completed).toMatchObject({ type: 'turn.completed', turn: 0 });
      expect(JSON.stringify(host2.observation.sessionEvents)).not.toContain('first answer');
    } finally {
      await host2.dispose();
    }
  });

  it('scenario 9b: observer scope follows runtime generation recovery', async () => {
    const env = await createHostEnv();
    envs.push(env);
    const threadId = 'wo20-s9-recovery';
    await env.createThread(threadId, 's0', 1);

    const host1 = await createHostSession({
      store: env.store,
      threadId,
      sessionId: 's0',
      generation: 1,
      feature: new ParityFeature(),
      llm: new ScriptedLLM([() => ({ content: 'before crash', stopReason: 'end_turn' })]),
    });
    try {
      const first = await host1.run('before crash');
      expect(first.status).toBe('completed');
      const scopes = scopeSnapshot(host1.recorded);
      for (const scope of [...scopes.notifications, ...scopes.sessionEvents, ...scopes.statuses]) {
        expect(scope).toEqual({ threadId, sessionId: 's0', generation: 1 });
        expect('agentId' in scope).toBe(false);
      }
      const countsBeforeControl = {
        notifications: host1.recorded.notifications.length,
        sessionEvents: host1.recorded.sessionEvents.length,
        statuses: host1.recorded.statuses.length,
      };
      expect((await host1.host.stopRuntime('simulated crash')).status).toBe('committed');
      const recovered = await host1.host.recoverRuntime();
      expect(recovered.status).toBe('recovered');
      expect(recovered.generation).toBe(2);
      expect(host1.recorded.notifications.length).toBe(countsBeforeControl.notifications);
      expect(host1.recorded.sessionEvents.length).toBe(countsBeforeControl.sessionEvents);
      expect(host1.recorded.statuses.length).toBe(countsBeforeControl.statuses);
    } finally {
      await host1.dispose();
    }

    const host2 = await createHostSession({
      store: env.store,
      threadId,
      sessionId: 's0',
      generation: 2,
      feature: new ParityFeature(),
      llm: new ScriptedLLM([() => ({ content: 'after recovery', stopReason: 'end_turn' })]),
    });
    try {
      await host2.host.restoreFeatureStates('wo20-s9-runtime-recovery');
      const second = await host2.run('after recovery');
      expect(second.status, JSON.stringify(second.error ?? second.reason)).toBe('completed');
      const scopes = scopeSnapshot(host2.recorded);
      for (const scope of [...scopes.notifications, ...scopes.sessionEvents, ...scopes.statuses]) {
        expect(scope).toEqual({ threadId, sessionId: 's0', generation: 2 });
        expect('agentId' in scope).toBe(false);
      }
      expect(host2.host.readExecutionStatus().runtimeInstanceId).toBe(`${threadId}:s0:2`);
      const started = host2.observation.sessionEvents.find((event) => event.type === 'turn.started');
      expect(started).toMatchObject({ type: 'turn.started', turn: 0 });
    } finally {
      await host2.dispose();
    }
  });
});
