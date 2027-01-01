/**
 * WO-20：ThreadHost 观测面对等性验证（O4），ThreadHost 驱动专用场景 8–10。
 *
 * - 场景 8：observer 回调抛错隔离 —— 本轮结果、账本事实与用量不受影响；
 * - 场景 9：接续（succession）与 Runtime 换代（recovery）后 observer scope 带
 *   对应 sessionId / generation；退位 Session host 保持只读（authority 拒绝且无回调）；
 * - 场景 10：每次 LLM 请求记录后（以及 call 结束时）observer 收到一帧 overview.updated，
 *   usageStats 为当时累计值（对齐 legacy recordUsage / endCallUsage → pushOverviewSnapshot）。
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

describe('WO-20 ThreadHost-only scenarios (8-10)', () => {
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

  it('scenario 10: observer receives one overview.updated per recorded LLM request plus one at call end', async () => {
    // 与 legacy BasicAgent 对齐：recordUsage / endCallUsage 之后各 pushOverviewSnapshot()
    // 一次，ViewerWorker 据此按请求推 overview 帧。迁移时 host 只记录不推送，前端用量
    // 整轮结束才更新一次；现在观察者必须在每次请求记录后拿到当时的 overview 快照。
    const env = await createHostEnv();
    envs.push(env);
    const threadId = 'wo20-s10-overview-per-request';
    await env.createThread(threadId);
    const session = await createHostSession({
      store: env.store,
      threadId,
      feature: new ParityFeature(),
      llm: new ScriptedLLM([
        () => ({
          content: '',
          toolCalls: [{ id: 'call-echo-s10', name: 'echo', arguments: { text: 'hi' } }],
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          stopReason: 'tool_calls',
        }),
        () => ({
          content: 'ok after tool',
          usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
          stopReason: 'end_turn',
        }),
      ]),
    });
    type OverviewPush = {
      usageStats: { totalRequests: number; totalUsage: { inputTokens: number; outputTokens: number; totalTokens: number } };
      context: { messageCount: number };
    };
    const overviewPushes = (): OverviewPush[] => session.observation.notifications
      .filter((notification) => notification.type === 'overview.updated')
      .map((notification) => notification.data as OverviewPush);
    try {
      // 空闲时不推送：快照只在用量事实变化时发出
      expect(overviewPushes()).toHaveLength(0);

      const outcome = await session.run('hello');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');

      const pushes = overviewPushes();
      // 两次请求记录各推一次 + call 结束推一次；category 为 event，不经状态节流，三帧全部到达
      expect(pushes.map((push) => push.usageStats.totalRequests)).toEqual([1, 2, 2]);
      // 最后一次快照是两次请求的累计用量
      expect(pushes.at(-1)?.usageStats.totalUsage)
        .toMatchObject({ inputTokens: 6, outputTokens: 3, totalTokens: 9 });
      // 快照携带当时的上下文消息数，随轮次推进单调不减
      const messageCounts = pushes.map((push) => push.context.messageCount);
      expect(messageCounts.every((count) => Number.isInteger(count) && count > 0)).toBe(true);
      expect(messageCounts).toEqual([...messageCounts].sort((a, b) => a - b));
    } finally {
      await session.dispose();
    }
  });

  it('scenario 11: observer receives inputs.changed when an input is accepted and again when it is consumed', async () => {
    // legacy 的队列变化由 ViewerWorker 事件驱动前端刷新暂存气泡；thread-owned 的
    // 队列就是账本事实，host 是唯一事实源。input.accepted / input.consumed 成立时
    // 各发一帧 inputs.changed，缺任一帧前端气泡就会滞留到下一次轮询。
    const env = await createHostEnv();
    envs.push(env);
    const threadId = 'wo20-s11-inputs-changed';
    await env.createThread(threadId);
    const session = await createHostSession({
      store: env.store,
      threadId,
      feature: new ParityFeature(),
      llm: new ScriptedLLM([
        () => ({ content: 'ok', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, stopReason: 'end_turn' }),
      ]),
    });
    type InputsChanged = { change: string; inputId: string };
    const changes = (): InputsChanged[] => session.observation.notifications
      .filter((notification) => notification.type === 'inputs.changed')
      .map((notification) => notification.data as InputsChanged);
    try {
      expect(changes()).toHaveLength(0);

      // 暂存路径：runtime 空闲、输入先入账本不被消费——只有 accepted 帧
      // （对应 service 层 startThreadTurn 直写后 head 冻结 / runtime 未就绪的 Inbox 暂存）
      const accepted = await session.host.acceptInput('staged', { inputId: 's11-staged' });
      expect(accepted.status).toBe('accepted');
      expect(changes()).toEqual([{ change: 'accepted', inputId: 's11-staged' }]);

      // 消费路径（Claw runtime drain 的形态）：runNextInput 取 pendingInputIds[0]
      // 执行，consumeInput 成立后第二帧，inputId 与暂存的一致
      const outcome = await session.host.runNextInput();
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(changes().map((change) => change.change)).toEqual(['accepted', 'consumed']);
      expect(changes().every((change) => change.inputId === 's11-staged')).toBe(true);
    } finally {
      await session.dispose();
    }
  });
});
