/**
 * WO-20：ThreadHost 观测面对等性验证（O4），场景 1–7 BasicAgent 驱动 ↔ ThreadHost 驱动。
 *
 * 同一份确定性场景脚本（ScriptedLLM + 同一套工具 Feature）分别驱动 BasicAgent 驱动
 * （`Agent`）与 ThreadHost 驱动（`ThreadHost`）；逐通道归一化后比较 type 顺序与语义字段。
 *
 * 驱动固有差异（设计事实，由端口类型表达；各场景独立断言原始值，并在归一化对照中按
 * 占位排除或显式映射）：
 * 1. 观察通道（`observation` 端口实现差异）：ThreadHost observer.onNotification 额外包含
 *    `llm.requesting`（以及节流窗口外的 `llm.request-settled`）与 `feature.state.captured`；
 *    BasicAgent 驱动 DebugHub 通知通道只接收 `emitNotification` 进入的通知，请求生命周期
 *    只进 ExecutionStatus 原始 observe。
 * 2. 执行状态托管（`observation` 端口实现差异）：ThreadHost 驱动托管执行轮在 segment 收尾时
 *    多发布一条 `{stage:'processing', segmentActive:false}` 快照（ExecutionStatus.beginSegment()
 *    .finish 的托管路径）；独立 BasicAgent 驱动 `Agent.onCall` 未托管时直接进终态。状态阶段序列
 *    其余部分完全一致。
 * 3. 驱动 outcome 构造差异（无端口 variant）：正常完成路径 BasicAgent 驱动 `CallOutcome` 不带
 *    `model`（内核自然完成提前返回），ThreadHostCallOutcome / call.finish 带 `{providerStopReason}`；
 *    取消路径两侧都带。
 * 4. 工具错误结果（驱动实现差异）：失败工具调用 `tool_call` item.error：BasicAgent 驱动
 *    tool-executor 未在失败 ToolExecResult 顶层设置 error，emitToolResultEvents 落回退文案
 *    `tool execution failed`；ThreadHost 驱动 `buildErrorExecResult` 设置真实错误消息，
 *    item.error 为实际 message。
 * 5. 错误路径（`emitError` 端口实现差异 + outcome 映射）：模型失败：ThreadHost 驱动以更具体的
 *    宿主错误码 `model_request_failed` 作为 ThreadHostCallOutcome.status/reason/error.code 与
 *    TurnFailure.category；BasicAgent 驱动为 `failed` / `error` / `runtime_error`。BasicAgent 驱动
 *    还会把合成错误 assistant 消息写入 Context 并因此发出 `item.completed(agent_message)`；
 *    ThreadHost 驱动不伪造错误 assistant 块/事件。BasicAgent 驱动 outcome.response 为错误文本、
 *    steps 计入失败 attempt；ThreadHost 驱动 outcome.response 为空、steps 只计完成 step。
 * 6. 中断路径（`hookSurface: forward | reverse-only` + `turnControl: authority | abort`）：
 *    BasicAgent 驱动的 onInterrupt 默认返回合成文案 `[执行被中断: cancelled]`
 *    （outcome.response 与 turn.cancelled.error.message），且 steps 计入被跳过的 attempt（2）；
 *    ThreadHost 驱动 response 为空、steps 只计完成 step（1）。TurnInterrupted 两侧都恰好派发
 *    一次（BasicAgent 驱动同步 fire，ThreadHost 驱动 await executeVoid）。
 */

import { afterAll, describe, expect, it } from 'vitest';

import {
  createLLMCharCount,
  createLLMComplete,
  createLLMRetry,
  emitNotification,
  projectDecisions,
  projectHookEffects,
  type CallOutcome,
  type ExecutionStatusSnapshot,
  type Notification,
  type SessionEvent,
  type ThreadHostCallOutcome,
  type ThreadHostRunOptions,
} from '../../src/index.js';
import {
  ParityFeature,
  ScriptedLLM,
  createHostEnv,
  createHostSession,
  createBasicAgentSession,
  normalizeExecutionStatus,
  normalizeHostOutcome,
  normalizeBasicAgentOutcome,
  normalizeNotification,
  normalizeSessionEvent,
  normalizeUsageSnapshot,
  stripManagedSegmentCloseSnapshots,
  stripRequestLifecycleNotifications,
  type BasicAgentSession,
  type NormalizeOutcomeOptions,
  type ScenarioStep,
} from './wo20-parity-harness.js';

interface ScenarioTurn {
  readonly prompt: string;
  readonly basicAgentOptions?: { readonly source?: string; readonly sourceRef?: string };
  readonly hostOptions?: ThreadHostRunOptions;
}

interface ScenarioSpec {
  readonly name: string;
  readonly turns: readonly ScenarioTurn[];
  readonly steps: () => ScenarioStep[];
  readonly makeFeature?: (side: 'basic-agent' | 'thread-host') => ParityFeature;
  readonly maxSteps?: number;
  readonly setupBasicAgent?: (session: BasicAgentSession) => void;
  readonly setupHost?: (session: Awaited<ReturnType<typeof createHostSession>>) => void;
  readonly normalize?: NormalizeOutcomeOptions;
}

interface BasicAgentSide {
  readonly outcome: CallOutcome;
  readonly outcomes: CallOutcome[];
  readonly lastCallOutcome: CallOutcome | null;
  readonly notifications: Notification[];
  readonly sessionEvents: SessionEvent[];
  readonly statuses: unknown[];
  readonly finalStatusRaw: ExecutionStatusSnapshot;
  readonly usage: unknown;
  readonly lastOutcome: unknown;
  readonly finalStatus: unknown;
  readonly feature: ParityFeature;
}

interface HostSide {
  readonly outcome: ThreadHostCallOutcome;
  readonly outcomes: ThreadHostCallOutcome[];
  readonly lastCallOutcome: ThreadHostCallOutcome | null;
  readonly notifications: Notification[];
  readonly sessionEvents: SessionEvent[];
  readonly statuses: unknown[];
  readonly finalStatusRaw: ExecutionStatusSnapshot;
  readonly usage: unknown;
  readonly lastOutcome: unknown;
  readonly finalStatus: unknown;
  readonly feature: ParityFeature;
  readonly factKinds: string[];
  readonly decisionCount: number;
  readonly hookEffects: Array<{ hookName: string; effect: string; targetKind: string }>;
}

async function runScenario(
  spec: ScenarioSpec,
): Promise<{ readonly basicAgent: BasicAgentSide; readonly host: HostSide }> {
  const makeFeature = spec.makeFeature ?? (() => new ParityFeature());
  const normalizeOptions = spec.normalize ?? {};

  const basicAgentFeature = makeFeature('basic-agent');
  const basicAgentSession = await createBasicAgentSession({
    feature: basicAgentFeature,
    llm: new ScriptedLLM(spec.steps()),
    maxTurns: spec.maxSteps,
  });
  const basicAgentOutcomes: CallOutcome[] = [];
  try {
    spec.setupBasicAgent?.(basicAgentSession);
    for (const turn of spec.turns) {
      basicAgentOutcomes.push(await basicAgentSession.call(turn.prompt, turn.basicAgentOptions));
    }
  } finally {
    await basicAgentSession.finish();
  }
  const basicAgentRecorded = basicAgentSession.recorded;
  const basicAgent: BasicAgentSide = {
    outcome: basicAgentOutcomes[basicAgentOutcomes.length - 1]!,
    outcomes: basicAgentOutcomes,
    lastCallOutcome: basicAgentRecorded.lastOutcome ?? null,
    notifications: basicAgentRecorded.notifications,
    sessionEvents: basicAgentRecorded.sessionEvents,
    statuses: basicAgentRecorded.statuses.map((snapshot) => normalizeExecutionStatus(snapshot, normalizeOptions)),
    finalStatusRaw: basicAgentRecorded.executionStatus!,
    usage: normalizeUsageSnapshot(basicAgentRecorded.usage!),
    lastOutcome: normalizeBasicAgentOutcome(basicAgentRecorded.lastOutcome ?? null, normalizeOptions),
    finalStatus: normalizeExecutionStatus(basicAgentRecorded.executionStatus!, normalizeOptions),
    feature: basicAgentFeature,
  };

  const env = await createHostEnv();
  const hostFeature = makeFeature('thread-host');
  try {
    await env.createThread(spec.name);
    const hostSession = await createHostSession({
      store: env.store,
      threadId: spec.name,
      feature: hostFeature,
      llm: new ScriptedLLM(spec.steps()),
      maxSteps: spec.maxSteps,
    });
    const hostOutcomes: ThreadHostCallOutcome[] = [];
    try {
      spec.setupHost?.(hostSession);
      for (const turn of spec.turns) {
        hostOutcomes.push(await hostSession.run(turn.prompt, turn.hostOptions));
      }
      const summary = hostSession.readSummary();
      const prefix = await env.store.readCommittedPrefix(spec.name);
      const host: HostSide = {
        outcome: hostOutcomes[hostOutcomes.length - 1]!,
        outcomes: hostOutcomes,
        lastCallOutcome: summary.lastOutcome,
        notifications: hostSession.observation.notifications,
        sessionEvents: hostSession.observation.sessionEvents,
        statuses: hostSession.observation.statuses.map((snapshot) =>
          normalizeExecutionStatus(snapshot, normalizeOptions),
        ),
        finalStatusRaw: summary.executionStatus,
        usage: normalizeUsageSnapshot(summary.usage),
        lastOutcome: normalizeHostOutcome(summary.lastOutcome, normalizeOptions),
        finalStatus: normalizeExecutionStatus(summary.executionStatus, normalizeOptions),
        feature: hostFeature,
        factKinds: prefix.map((fact) => fact.kind),
        decisionCount: projectDecisions(prefix).decisions.length,
        hookEffects: projectHookEffects(prefix).effects.map((effect) => ({
          hookName: effect.hookName,
          effect: effect.effect,
          targetKind: effect.target.kind,
        })),
      };
      return { basicAgent, host };
    } finally {
      await hostSession.dispose();
    }
  } finally {
    await env.cleanup();
  }
}

// ========== 共用断言与矩阵 ==========

function comparableNotifications(
  notifications: Notification[],
  options: NormalizeOutcomeOptions = {},
): unknown[] {
  return stripRequestLifecycleNotifications(
    notifications.map((notification) => normalizeNotification(notification, options)),
  );
}

function finishOutcomeOf(
  notifications: Notification[],
  type: 'call.finish' | 'execution.finish',
): Record<string, unknown> | undefined {
  const entry = notifications.find((notification) => notification.type === type);
  if (!entry) return undefined;
  if (type === 'call.finish') return entry.data as Record<string, unknown>;
  return (entry.data as { outcome?: Record<string, unknown> }).outcome;
}

function assertRequestLifecycleDifference(label: string, basicAgent: BasicAgentSide, host: HostSide): void {
  const basicAgentTypes = basicAgent.notifications.map((notification) => notification.type);
  const hostTypes = host.notifications.map((notification) => notification.type);
  expect(
    basicAgentTypes.some((type) => type === 'llm.requesting' || type === 'llm.request-settled'),
    `${label}: basicAgent DebugHub notification channel does not receive request lifecycle`,
  ).toBe(false);
  expect(
    hostTypes.includes('llm.requesting'),
    `${label}: ThreadHost observer receives llm.requesting`,
  ).toBe(true);
}

function assertSuccessModelDifference(
  label: string,
  basicAgent: BasicAgentSide,
  host: HostSide,
  expectedStopReason: string,
): void {
  // 驱动固有差异 3：BasicAgent 驱动自然完成路径不带 model；ThreadHost 驱动带 providerStopReason。
  expect(basicAgent.outcome.model, `${label}: basicAgent CallOutcome.model`).toBeUndefined();
  expect(host.outcome.model, `${label}: host ThreadHostCallOutcome.model`).toEqual({
    providerStopReason: expectedStopReason,
  });
  for (const notificationType of ['call.finish', 'execution.finish'] as const) {
    expect(
      finishOutcomeOf(basicAgent.notifications, notificationType)?.model,
      `${label}: basicAgent ${notificationType}.outcome.model`,
    ).toBeUndefined();
    expect(
      finishOutcomeOf(host.notifications, notificationType)?.model,
      `${label}: host ${notificationType}.outcome.model`,
    ).toEqual({ providerStopReason: expectedStopReason });
  }
}

function assertStatusParity(
  label: string,
  basicAgentStatuses: readonly unknown[],
  hostStatuses: readonly unknown[],
  expectedCloseSnapshots: number,
): void {
  // 已知差异 2：ThreadHost 托管轮在 segment 收尾时多一条 processing(segmentActive:false)。
  const { kept, closeSnapshots } = stripManagedSegmentCloseSnapshots(hostStatuses);
  expect(closeSnapshots, `${label}: managed segment close snapshot count`).toHaveLength(
    expectedCloseSnapshots,
  );
  for (const close of closeSnapshots) {
    expect(close).toMatchObject({
      stage: 'processing',
      callActive: true,
      segmentActive: false,
      lastOutcome: null,
    });
  }
  expect(kept, `${label}: execution status snapshots`).toEqual(basicAgentStatuses);
}

function stages(statuses: readonly unknown[]): string[] {
  return statuses.map((snapshot) => String((snapshot as { stage?: unknown }).stage));
}

function eventTokens(events: readonly SessionEvent[]): string[] {
  return events.map((event) => {
    switch (event.type) {
      case 'item.started':
      case 'item.completed': {
        const item = event.item;
        if (item.type === 'tool_call') {
          return `${event.type}(${item.type}:${item.tool}:${item.status})`;
        }
        return `${event.type}(${item.type})`;
      }
      case 'turn.started':
      case 'turn.completed':
      case 'turn.cancelled':
      case 'turn.failed':
        return `${event.type}(t${event.turn})`;
      default:
        return event.type;
    }
  });
}

function notificationTokens(notifications: readonly Notification[]): string[] {
  return notifications.map((notification) => {
    if (notification.type === 'llm.char_count') {
      const data = notification.data as { phase?: string };
      return `llm.char_count(${data.phase ?? ''})`;
    }
    if (notification.type === 'tool.start' || notification.type === 'tool.complete') {
      const data = notification.data as { toolName?: string; success?: boolean };
      return `${notification.type}(${data.toolName ?? ''}${data.success === undefined ? '' : `:${data.success}`})`;
    }
    return notification.type;
  });
}

interface MatrixRow {
  readonly scenario: string;
  readonly channel: string;
  readonly basicAgent: string;
  readonly host: string;
  readonly verdict: 'match' | 'match-with-known-differences';
  readonly differences: readonly string[];
}

const matrixRows: MatrixRow[] = [];

function recordMatrix(input: {
  readonly scenario: string;
  readonly basicAgent: BasicAgentSide;
  readonly host: HostSide;
  readonly turnCount: number;
  readonly differences: readonly string[];
}): void {
  void input.turnCount;
  matrixRows.push({
    scenario: input.scenario,
    channel: 'session-events',
    basicAgent: eventTokens(input.basicAgent.sessionEvents).join(' → '),
    host: eventTokens(input.host.sessionEvents).join(' → '),
    verdict: 'match-with-known-differences',
    differences: input.differences.filter((difference) => difference.startsWith('session-event')),
  });
  matrixRows.push({
    scenario: input.scenario,
    channel: 'notifications',
    basicAgent: notificationTokens(input.basicAgent.notifications).join(' → '),
    host: notificationTokens(input.host.notifications).join(' → '),
    verdict: 'match-with-known-differences',
    differences: input.differences.filter((difference) =>
      difference.startsWith('notification') || difference.startsWith('outcome-model'),
    ),
  });
  matrixRows.push({
    scenario: input.scenario,
    channel: 'execution-status',
    basicAgent: stages(input.basicAgent.statuses).join(' → '),
    host: stages(input.host.statuses).join(' → '),
    verdict: 'match-with-known-differences',
    differences: input.differences.filter((difference) => difference.startsWith('status')),
  });
  matrixRows.push({
    scenario: input.scenario,
    channel: 'outcome/usage',
    basicAgent: JSON.stringify(input.basicAgent.lastOutcome) + ' | usage=' + JSON.stringify(input.basicAgent.usage),
    host: JSON.stringify(input.host.lastOutcome) + ' | usage=' + JSON.stringify(input.host.usage),
    verdict: 'match-with-known-differences',
    differences: input.differences.filter((difference) =>
      difference.startsWith('outcome') && !difference.startsWith('outcome-model'),
    ),
  });
}

afterAll(() => {
  const lines = [
    '',
    'WO-20 observation parity matrix (scenario | channel | basicAgent | thread-host | verdict | differences)',
    ...matrixRows.map(
      (row) =>
        `${row.scenario} | ${row.channel} | ${row.basicAgent} | ${row.host} | ${row.verdict} | ${row.differences.join('; ') || '-'}`,
    ),
    '',
  ];
  console.log(lines.join('\n'));
});

// ========== 场景 1–7 ==========

describe('WO-20 observation parity (scenarios 1-7)', () => {
  it('scenario 1: plain text response', async () => {
    const normalize: NormalizeOutcomeOptions = { includeOutcomeModel: false };
    const { basicAgent, host } = await runScenario({
      name: 'wo20-s1',
      turns: [{ prompt: 'hello parity' }],
      normalize,
      steps: () => [
        () => {
          emitNotification(createLLMCharCount(12, 'content'));
          emitNotification(createLLMComplete(12));
          return { content: 'plain answer', stopReason: 'end_turn' };
        },
      ],
    });

    assertRequestLifecycleDifference('s1', basicAgent, host);
    assertSuccessModelDifference('s1', basicAgent, host, 'end_turn');
    assertStatusParity('s1', basicAgent.statuses, host.statuses, 1);
    expect(stages(basicAgent.statuses)).toEqual([
      'processing',
      'model_waiting',
      'llm_content',
      'processing',
      'processing',
      'completed',
    ]);

    const basicAgentEvents = basicAgent.sessionEvents.map((event) => normalizeSessionEvent(event));
    const hostEvents = host.sessionEvents.map((event) => normalizeSessionEvent(event));
    expect(hostEvents).toEqual(basicAgentEvents);
    expect(basicAgentEvents).toEqual([
      { type: 'turn.started', turn: 0 },
      { type: 'item.completed', item: { type: 'agent_message', turn: 0, text: 'plain answer' } },
      { type: 'turn.completed', turn: 0 },
    ]);

    expect(comparableNotifications(host.notifications, normalize)).toEqual(
      comparableNotifications(basicAgent.notifications, normalize),
    );
    expect(host.lastOutcome).toEqual(basicAgent.lastOutcome);
    expect(host.lastOutcome).toEqual(normalizeHostOutcome(host.outcome, normalize));
    expect(basicAgent.lastOutcome).toEqual(normalizeBasicAgentOutcome(basicAgent.outcome, normalize));
    expect(basicAgent.lastCallOutcome).toEqual(basicAgent.outcome);
    expect(host.lastCallOutcome).toEqual(host.outcome);
    expect(host.usage).toEqual(basicAgent.usage);

    recordMatrix({
      scenario: 's1 纯文本一问一答',
      basicAgent,
      host,
      turnCount: 1,
      differences: [
        'notification: ThreadHost observer 额外有 llm.requesting（BasicAgent 驱动 DebugHub 通道无请求生命周期通知）',
        'outcome-model: 正常完成 BasicAgent 驱动 outcome 无 model，ThreadHost 驱动带 providerStopReason=end_turn',
        'status: ThreadHost 托管 segment 收尾多一条 processing(segmentActive:false)',
      ],
    });
  });

  it('scenario 2: reasoning/thinking response', async () => {
    const normalize: NormalizeOutcomeOptions = { includeOutcomeModel: false };
    const { basicAgent, host } = await runScenario({
      name: 'wo20-s2',
      turns: [{ prompt: 'think hard' }],
      normalize,
      steps: () => [
        () => {
          emitNotification(createLLMCharCount(5, 'thinking', { thinkingChars: 5 }));
          emitNotification(createLLMCharCount(11, 'content', { thinkingChars: 5, contentChars: 6 }));
          emitNotification(createLLMComplete(11));
          return { reasoning: 'let me think', content: 'thought answer', stopReason: 'end_turn' };
        },
      ],
    });

    assertRequestLifecycleDifference('s2', basicAgent, host);
    assertSuccessModelDifference('s2', basicAgent, host, 'end_turn');
    assertStatusParity('s2', basicAgent.statuses, host.statuses, 1);

    const basicAgentStatusesRaw = basicAgent.statuses as Array<Record<string, unknown>>;
    expect(basicAgentStatusesRaw.map((snapshot) => snapshot.stage)).toEqual([
      'processing',
      'model_waiting',
      'llm_thinking',
      'llm_content',
      'processing',
      'processing',
      'completed',
    ]);
    expect(basicAgentStatusesRaw[2]).toMatchObject({ thinkingChars: 5, contentChars: 0, charCount: 5 });
    expect(basicAgentStatusesRaw[3]).toMatchObject({ thinkingChars: 5, contentChars: 6, charCount: 11 });
    // 两侧状态快照的 thinkingChars / contentChars / charCount / streamToolNames 逐条一致。
    expect(host.statuses).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: 'llm_thinking', thinkingChars: 5, contentChars: 0 }),
      expect.objectContaining({ stage: 'llm_content', thinkingChars: 5, contentChars: 6 }),
    ]));

    const basicAgentEvents = basicAgent.sessionEvents.map((event) => normalizeSessionEvent(event));
    const hostEvents = host.sessionEvents.map((event) => normalizeSessionEvent(event));
    expect(hostEvents).toEqual(basicAgentEvents);
    expect(basicAgentEvents).toEqual([
      { type: 'turn.started', turn: 0 },
      { type: 'item.completed', item: { type: 'reasoning', turn: 0, text: 'let me think' } },
      { type: 'item.completed', item: { type: 'agent_message', turn: 0, text: 'thought answer' } },
      { type: 'turn.completed', turn: 0 },
    ]);
    expect(comparableNotifications(host.notifications, normalize)).toEqual(
      comparableNotifications(basicAgent.notifications, normalize),
    );
    const charCounts = host.notifications
      .filter((notification) => notification.type === 'llm.char_count')
      .map((notification) => notification.data);
    expect(charCounts).toEqual([
      { charCount: 5, phase: 'thinking', thinkingChars: 5 },
      { charCount: 11, phase: 'content', thinkingChars: 5, contentChars: 6 },
    ]);
    expect(host.lastOutcome).toEqual(basicAgent.lastOutcome);
    expect(host.lastOutcome).toEqual(normalizeHostOutcome(host.outcome, normalize));
    expect(basicAgent.lastOutcome).toEqual(normalizeBasicAgentOutcome(basicAgent.outcome, normalize));
    expect(host.usage).toEqual(basicAgent.usage);

    recordMatrix({
      scenario: 's2 reasoning/thinking 响应',
      basicAgent,
      host,
      turnCount: 1,
      differences: [
        'notification: ThreadHost 驱动额外有 llm.requesting；char_count data（phase/charCount/thinkingChars/contentChars）一致',
        'outcome-model: 正常完成 BasicAgent 驱动无 model，ThreadHost 驱动带 providerStopReason=end_turn',
        'status: ThreadHost 驱动托管 segment 收尾多一条 processing(segmentActive:false)；thinking/content 字段一致',
      ],
    });
  });

  it('scenario 3: single tool call across two steps', async () => {
    const normalize: NormalizeOutcomeOptions = { includeOutcomeModel: false };
    const { basicAgent, host } = await runScenario({
      name: 'wo20-s3',
      turns: [{ prompt: 'use echo' }],
      normalize,
      steps: () => [
        () => {
          emitNotification(
            createLLMCharCount(3, 'tool_calling', { toolCallCount: 1, streamToolNames: ['echo'] }),
          );
          emitNotification(createLLMComplete(3));
          return {
            content: '',
            toolCalls: [{ id: 'call-echo-1', name: 'echo', arguments: { text: 'hi' } }],
            stopReason: 'tool_calls',
          };
        },
        () => {
          emitNotification(createLLMCharCount(5, 'content', { contentChars: 5 }));
          emitNotification(createLLMComplete(5));
          return {
            content: 'tool done',
            usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
            timing: { requestStartedAt: 1000, firstTokenAt: 1050, completedAt: 1200 },
            stopReason: 'end_turn',
          };
        },
      ],
    });

    assertRequestLifecycleDifference('s3', basicAgent, host);
    assertSuccessModelDifference('s3', basicAgent, host, 'end_turn');
    assertStatusParity('s3', basicAgent.statuses, host.statuses, 1);
    expect(stages(basicAgent.statuses)).toEqual([
      'processing',
      'model_waiting',
      'llm_tool_call_building',
      'processing',
      'processing',
      'tool_executing',
      'processing',
      'model_waiting',
      'llm_content',
      'processing',
      'processing',
      'completed',
    ]);

    const basicAgentEvents = basicAgent.sessionEvents.map((event) => normalizeSessionEvent(event));
    const hostEvents = host.sessionEvents.map((event) => normalizeSessionEvent(event));
    expect(hostEvents).toEqual(basicAgentEvents);
    expect(basicAgentEvents).toEqual([
      { type: 'turn.started', turn: 0 },
      {
        type: 'item.started',
        item: {
          type: 'tool_call',
          turn: 0,
          tool: 'echo',
          arguments: { text: 'hi' },
          status: 'in_progress',
        },
      },
      {
        type: 'item.completed',
        item: {
          type: 'tool_call',
          turn: 0,
          tool: 'echo',
          arguments: { text: 'hi' },
          status: 'completed',
          result: '{"echo":"hi"}',
        },
      },
      { type: 'item.completed', item: { type: 'agent_message', turn: 0, text: 'tool done' } },
      {
        type: 'turn.completed',
        turn: 0,
        usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
      },
    ]);
    expect(comparableNotifications(host.notifications, normalize)).toEqual(
      comparableNotifications(basicAgent.notifications, normalize),
    );
    // 多次 step / 多次 decision：两侧 steps=2；ThreadHost 驱动账本 2 条 decision.recorded。
    expect(basicAgent.outcome.steps).toBe(2);
    expect(host.outcome.steps).toBe(2);
    expect(host.outcome.decisionIds).toHaveLength(2);
    expect(host.decisionCount).toBe(2);
    expect(host.factKinds.filter((kind) => kind === 'decision.recorded')).toHaveLength(2);
    expect(
      host.factKinds.filter(
        (kind) => kind === 'tool.call.started' || kind === 'tool.result.stored' || kind === 'tool.result.delivered',
      ),
    ).toHaveLength(3);
    expect(host.lastOutcome).toEqual(basicAgent.lastOutcome);
    expect(host.lastOutcome).toEqual(normalizeHostOutcome(host.outcome, normalize));
    expect(basicAgent.lastOutcome).toEqual(normalizeBasicAgentOutcome(basicAgent.outcome, normalize));
    expect(host.usage).toEqual(basicAgent.usage);

    recordMatrix({
      scenario: 's3 单工具调用多 step',
      basicAgent,
      host,
      turnCount: 1,
      differences: [
        'notification: ThreadHost 驱动每步额外有 llm.requesting；tool.start/complete 与 char_count/complete 一致',
        'outcome-model: 正常完成 BasicAgent 驱动无 model，ThreadHost 驱动带 providerStopReason=end_turn',
        'status: ThreadHost 驱动托管 segment 收尾多一条 processing(segmentActive:false)；tool_executing 等阶段一致',
      ],
    });
  });

  it('scenario 4: tool failure and ToolResultTransform', async () => {
    const normalize: NormalizeOutcomeOptions = { includeOutcomeModel: false };
    const { basicAgent, host } = await runScenario({
      name: 'wo20-s4',
      turns: [{ prompt: 'run two tools' }],
      normalize,
      makeFeature: () => new ParityFeature({ transformResults: true }),
      steps: () => [
        () => {
          emitNotification(createLLMCharCount(4, 'tool_calling', { toolCallCount: 2 }));
          emitNotification(createLLMComplete(4));
          return {
            content: '',
            toolCalls: [
              { id: 'call-echo-2', name: 'echo', arguments: { text: 'hi' } },
              { id: 'call-fail-2', name: 'fail_tool', arguments: {} },
            ],
            stopReason: 'tool_calls',
          };
        },
        () => {
          emitNotification(createLLMCharCount(10, 'content', { contentChars: 10 }));
          emitNotification(createLLMComplete(10));
          return { content: 'after tools', stopReason: 'end_turn' };
        },
      ],
    });

    assertRequestLifecycleDifference('s4', basicAgent, host);
    assertSuccessModelDifference('s4', basicAgent, host, 'end_turn');
    assertStatusParity('s4', basicAgent.statuses, host.statuses, 1);

    const basicAgentEvents = basicAgent.sessionEvents.map((event) => normalizeSessionEvent(event));
    const hostEvents = host.sessionEvents.map((event) => normalizeSessionEvent(event));
    const basicAgentFailedItem = basicAgentEvents.find(
      (event): event is { type: 'item.completed'; item: Record<string, unknown> } =>
        (event as { type?: string }).type === 'item.completed'
        && (event as { item?: { type?: string; status?: string } }).item?.type === 'tool_call'
        && (event as { item?: { status?: string } }).item?.status === 'failed',
    );
    const hostFailedItem = hostEvents.find(
      (event): event is { type: 'item.completed'; item: Record<string, unknown> } =>
        (event as { type?: string }).type === 'item.completed'
        && (event as { item?: { type?: string; status?: string } }).item?.type === 'tool_call'
        && (event as { item?: { status?: string } }).item?.status === 'failed',
    );
    // 已知差异 4：失败工具 item.error BasicAgent 驱动为 emitToolResultEvents 回退文案，ThreadHost 驱动为真实错误消息。
    expect(basicAgentFailedItem?.item.error).toBe('tool execution failed');
    expect(hostFailedItem?.item.error).toBe('tool boom');

    const basicAgentCanon = basicAgent.sessionEvents.map((event) =>
      normalizeSessionEvent(event, { canonicalizeFailedToolError: true }),
    );
    const hostCanon = host.sessionEvents.map((event) =>
      normalizeSessionEvent(event, { canonicalizeFailedToolError: true }),
    );
    expect(hostCanon).toEqual(basicAgentCanon);
    expect(basicAgentCanon).toEqual([
      { type: 'turn.started', turn: 0 },
      {
        type: 'item.started',
        item: {
          type: 'tool_call',
          turn: 0,
          tool: 'echo',
          arguments: { text: 'hi' },
          status: 'in_progress',
        },
      },
      {
        type: 'item.started',
        item: {
          type: 'tool_call',
          turn: 0,
          tool: 'fail_tool',
          arguments: {},
          status: 'in_progress',
        },
      },
      {
        type: 'item.completed',
        item: {
          type: 'tool_call',
          turn: 0,
          tool: 'echo',
          arguments: { text: 'hi' },
          status: 'completed',
          result: 'transformed:{"echo":"hi"}',
        },
      },
      {
        type: 'item.completed',
        item: {
          type: 'tool_call',
          turn: 0,
          tool: 'fail_tool',
          arguments: {},
          status: 'failed',
          error: '<failed-tool-error>',
        },
      },
      { type: 'item.completed', item: { type: 'agent_message', turn: 0, text: 'after tools' } },
      { type: 'turn.completed', turn: 0 },
    ]);

    // ToolResultTransform 两侧均执行；通知 tool.complete success=false 一致。
    expect(basicAgent.feature.transformInvocations).toEqual(['echo', 'fail_tool']);
    expect(host.feature.transformInvocations).toEqual(['echo', 'fail_tool']);
    expect(
      basicAgent.notifications
        .filter((notification) => notification.type === 'tool.complete')
        .map((notification) => notification.data),
    ).toMatchObject([
      { toolName: 'echo', success: true },
      { toolName: 'fail_tool', success: false },
    ]);
    expect(comparableNotifications(host.notifications, normalize)).toEqual(
      comparableNotifications(basicAgent.notifications, normalize),
    );
    // ThreadHost 驱动 hook effect：ToolResultTransform 改写记为 rewrite，目标 tool-call。
    expect(host.factKinds.filter((kind) => kind === 'hook.effect.recorded')).toHaveLength(1);
    expect(host.hookEffects).toEqual([
      {
        hookName: 'wo20-parity.transformResult',
        effect: 'rewrite',
        targetKind: 'tool-call',
      },
    ]);
    expect(host.lastOutcome).toEqual(basicAgent.lastOutcome);
    expect(host.lastOutcome).toEqual(normalizeHostOutcome(host.outcome, normalize));
    expect(basicAgent.lastOutcome).toEqual(normalizeBasicAgentOutcome(basicAgent.outcome, normalize));
    expect(host.usage).toEqual(basicAgent.usage);

    recordMatrix({
      scenario: 's4 工具失败与 ToolResultTransform',
      basicAgent,
      host,
      turnCount: 1,
      differences: [
        'session-event: 失败 tool_call item.error BasicAgent 驱动回退文案 tool execution failed，ThreadHost 驱动真实错误消息 tool boom（其余 item/结果转换一致）',
        'notification: ThreadHost 驱动额外有 llm.requesting；tool.start/complete 一致',
        'outcome-model: 正常完成 BasicAgent 驱动无 model，ThreadHost 驱动带 providerStopReason=end_turn',
        'status: ThreadHost 驱动托管 segment 收尾多一条 processing(segmentActive:false)',
      ],
    });
  });

  it('scenario 5: LLM failure with retry notification', async () => {
    const modelFailureOutcomeTransform = (normalized: Record<string, unknown>) => {
      const hostVocabulary =
        normalized.status === 'error' && normalized.reason === 'model_request_failed';
      const error = normalized.error as Record<string, unknown> | undefined;
      return {
        ...normalized,
        status: hostVocabulary ? 'failed' : normalized.status,
        reason: hostVocabulary ? 'error' : normalized.reason,
        response: '<model-failure-response>',
        steps: '<model-failure-steps>',
        ...(error ? { error: { ...error, category: '<model-failure-category>' } } : {}),
      };
    };
    const normalize: NormalizeOutcomeOptions = {
      transformOutcome: modelFailureOutcomeTransform,
      transformStatusSnapshot: (status) => ({
        ...status,
        lastErrorType:
          status.lastErrorType === 'runtime_error' || status.lastErrorType === 'model_request_failed'
            ? '<model-failure-category>'
            : status.lastErrorType,
      }),
    };
    const { basicAgent, host } = await runScenario({
      name: 'wo20-s5',
      turns: [{ prompt: 'model will fail' }],
      normalize,
      steps: () => [
        () => {
          emitNotification(
            createLLMRetry({
              phase: 'waiting',
              attempt: 1,
              maxRetries: 2,
              delayMs: 10,
              errorType: 'rate_limit',
              statusCode: 429,
            }),
          );
          emitNotification(
            createLLMRetry({
              phase: 'requesting',
              attempt: 1,
              maxRetries: 2,
              errorType: 'rate_limit',
              statusCode: 429,
            }),
          );
          throw new Error('model boom');
        },
      ],
    });

    assertRequestLifecycleDifference('s5', basicAgent, host);
    assertStatusParity('s5', basicAgent.statuses, host.statuses, 1);
    expect(stages(basicAgent.statuses)).toEqual([
      'processing',
      'model_waiting',
      'retry_waiting',
      'retry_requesting',
      'processing',
      'failed',
    ]);
    expect(basicAgent.finalStatusRaw.lastErrorType).toBe('runtime_error');
    expect(host.finalStatusRaw.lastErrorType).toBe('model_request_failed');
    expect(basicAgent.finalStatusRaw.lastErrorMessage).toBe('model boom');
    expect(host.finalStatusRaw.lastErrorMessage).toBe('model boom');

    const basicAgentEvents = basicAgent.sessionEvents.map((event) => normalizeSessionEvent(event));
    const hostEvents = host.sessionEvents.map((event) => normalizeSessionEvent(event));
    // 驱动固有差异 5：BasicAgent 驱动将合成错误 assistant 消息写入 Context 并发 item.completed；
    // ThreadHost 不伪造错误 assistant 块/事件。
    expect(basicAgentEvents).toEqual([
      { type: 'turn.started', turn: 0 },
      { type: 'item.completed', item: { type: 'agent_message', turn: 0, text: 'model boom' } },
      {
        type: 'turn.failed',
        turn: 0,
        error: { message: 'model boom', reason: 'error', category: 'runtime_error' },
      },
    ]);
    expect(hostEvents).toEqual([
      { type: 'turn.started', turn: 0 },
      {
        type: 'turn.failed',
        turn: 0,
        error: { message: 'model boom', reason: 'error', category: 'model_request_failed' },
      },
    ]);
    const canonicalEvent = (event: unknown) => {
      const entry = event as { type?: string; error?: Record<string, unknown> };
      if (entry.type !== 'turn.failed' || !entry.error) return entry;
      return { ...entry, error: { ...entry.error, category: '<model-failure-category>' } };
    };
    const basicAgentCanonEvents = basicAgentEvents
      .filter(
        (event) =>
          !(
            (event as { type?: string }).type === 'item.completed'
            && (event as { item?: { type?: string } }).item?.type === 'agent_message'
          ),
      )
      .map(canonicalEvent);
    expect(hostEvents.map(canonicalEvent)).toEqual(basicAgentCanonEvents);
    expect(hostEvents.some((event) => (event as { type?: string }).type === 'turn.completed')).toBe(false);

    // 原始 outcome 差异（已知差异 5）。
    expect(basicAgent.outcome).toMatchObject({
      status: 'failed',
      reason: 'error',
      response: 'model boom',
      steps: 1,
      error: { category: 'runtime_error', message: 'model boom' },
    });
    expect(host.outcome).toMatchObject({
      status: 'error',
      reason: 'model_request_failed',
      response: '',
      steps: 0,
      error: { code: 'model_request_failed', message: 'model boom' },
    });
    expect(basicAgent.outcome.model).toBeUndefined();
    expect(host.outcome.model).toBeUndefined();
    for (const notificationType of ['call.finish', 'execution.finish'] as const) {
      expect(finishOutcomeOf(basicAgent.notifications, notificationType)).toMatchObject({
        status: 'failed',
        reason: 'error',
        response: 'model boom',
        steps: 1,
        error: { category: 'runtime_error', message: 'model boom' },
      });
      expect(finishOutcomeOf(host.notifications, notificationType)).toMatchObject({
        status: 'failed',
        reason: 'error',
        response: '',
        steps: 0,
        error: { category: 'model_request_failed', message: 'model boom' },
      });
    }

    // llm.retry 通知与 call.finish/execution.finish 归一化后一致（已知差异字段占位）。
    expect(comparableNotifications(host.notifications, normalize)).toEqual(
      comparableNotifications(basicAgent.notifications, normalize),
    );
    const retries = host.notifications
      .filter((notification) => notification.type === 'llm.retry')
      .map((notification) => notification.data);
    expect(retries).toEqual([
      {
        phase: 'waiting',
        attempt: 1,
        maxRetries: 2,
        delayMs: 10,
        errorType: 'rate_limit',
        statusCode: 429,
      },
      { phase: 'requesting', attempt: 1, maxRetries: 2, errorType: 'rate_limit', statusCode: 429 },
    ]);
    expect(host.lastOutcome).toEqual(basicAgent.lastOutcome);
    expect(host.lastOutcome).toEqual(normalizeHostOutcome(host.outcome, normalize));
    expect(basicAgent.lastOutcome).toEqual(normalizeBasicAgentOutcome(basicAgent.outcome, normalize));
    expect(host.usage).toEqual(basicAgent.usage);

    recordMatrix({
      scenario: 's5 LLM 失败（llm.retry + 抛错）',
      basicAgent,
      host,
      turnCount: 1,
      differences: [
        'session-event: BasicAgent 驱动额外 item.completed(agent_message=model boom)；turn.failed.error.category BasicAgent 驱动 runtime_error / ThreadHost 驱动 model_request_failed，message/reason 一致',
        'notification: ThreadHost 驱动额外 llm.requesting；llm.retry 两条一致；call.finish outcome 的 response/steps/category 为已知差异',
        'status: ThreadHost 驱动托管 segment 收尾多一条 processing(segmentActive:false)；终态 lastErrorType BasicAgent 驱动 runtime_error / ThreadHost 驱动 model_request_failed，lastErrorMessage 一致',
        'outcome: BasicAgent 驱动 status/reason=failed/error、response=model boom、steps=1、category=runtime_error；ThreadHost 驱动 status/reason=error/model_request_failed、response=""、steps=0、category=model_request_failed（message 一致）',
      ],
    });
  });

  it('scenario 6: user cancellation', async () => {
    let basicAgentCancel: (() => void) | undefined;
    let hostCancel: (() => void) | undefined;
    const controller = new AbortController();
    const cancelOutcomeTransform = (normalized: Record<string, unknown>) => ({
      ...normalized,
      response: '<cancel-response>',
      steps: '<completed-step-count>',
    });
    const normalize: NormalizeOutcomeOptions = { transformOutcome: cancelOutcomeTransform };
    const { basicAgent, host } = await runScenario({
      name: 'wo20-s6',
      turns: [{ prompt: 'cancel me', hostOptions: { signal: controller.signal } }],
      normalize,
      makeFeature: (side) =>
        new ParityFeature({
          cancelAfterTools: true,
          onCancel: () => {
            if (side === 'basic-agent') basicAgentCancel?.();
            else hostCancel?.();
          },
        }),
      setupBasicAgent: (session) => {
        basicAgentCancel = () => {
          session.agent.interrupt();
        };
      },
      setupHost: () => {
        hostCancel = () => {
          controller.abort();
        };
      },
      steps: () => [
        () => {
          emitNotification(createLLMCharCount(4, 'tool_calling', { toolCallCount: 1 }));
          emitNotification(createLLMComplete(4));
          return {
            content: '',
            toolCalls: [{ id: 'call-echo-cancel', name: 'echo', arguments: { text: 'x' } }],
            stopReason: 'tool_calls',
          };
        },
      ],
    });

    assertRequestLifecycleDifference('s6', basicAgent, host);
    assertStatusParity('s6', basicAgent.statuses, host.statuses, 1);
    expect(stages(basicAgent.statuses)).toEqual([
      'processing',
      'model_waiting',
      'llm_tool_call_building',
      'processing',
      'processing',
      'tool_executing',
      'processing',
      'cancelled',
    ]);

    // TurnInterrupted 两侧各派发一次（BasicAgent 驱动 interrupt → revokeExecutionTurn/fire；ThreadHost 驱动 AbortSignal → executeVoid）。
    expect(basicAgent.feature.turnInterruptedCount).toBe(1);
    expect(host.feature.turnInterruptedCount).toBe(1);

    const basicAgentEvents = basicAgent.sessionEvents.map((event) => normalizeSessionEvent(event));
    const hostEvents = host.sessionEvents.map((event) => normalizeSessionEvent(event));
    // 已知差异 6：取消文案与 steps 语义。
    expect(basicAgentEvents).toEqual([
      { type: 'turn.started', turn: 0 },
      {
        type: 'item.started',
        item: {
          type: 'tool_call',
          turn: 0,
          tool: 'echo',
          arguments: { text: 'x' },
          status: 'in_progress',
        },
      },
      {
        type: 'item.completed',
        item: {
          type: 'tool_call',
          turn: 0,
          tool: 'echo',
          arguments: { text: 'x' },
          status: 'completed',
          result: '{"echo":"x"}',
        },
      },
      {
        type: 'turn.cancelled',
        turn: 0,
        error: { message: '[执行被中断: cancelled]', reason: 'cancelled' },
      },
    ]);
    expect(hostEvents).toEqual([
      { type: 'turn.started', turn: 0 },
      {
        type: 'item.started',
        item: {
          type: 'tool_call',
          turn: 0,
          tool: 'echo',
          arguments: { text: 'x' },
          status: 'in_progress',
        },
      },
      {
        type: 'item.completed',
        item: {
          type: 'tool_call',
          turn: 0,
          tool: 'echo',
          arguments: { text: 'x' },
          status: 'completed',
          result: '{"echo":"x"}',
        },
      },
      { type: 'turn.cancelled', turn: 0, error: { message: '', reason: 'cancelled' } },
    ]);
    const canonicalCancelEvent = (event: unknown) => {
      const entry = event as { type?: string; error?: Record<string, unknown> };
      if (entry.type !== 'turn.cancelled' || !entry.error) return entry;
      return { ...entry, error: { ...entry.error, message: '<cancel-response-message>' } };
    };
    expect(hostEvents.map(canonicalCancelEvent)).toEqual(basicAgentEvents.map(canonicalCancelEvent));

    expect(basicAgent.outcome).toMatchObject({
      status: 'cancelled',
      reason: 'cancelled',
      response: '[执行被中断: cancelled]',
      steps: 2,
      model: { providerStopReason: 'tool_calls' },
    });
    expect(host.outcome).toMatchObject({
      status: 'cancelled',
      reason: 'cancelled',
      response: '',
      steps: 1,
      model: { providerStopReason: 'tool_calls' },
    });
    for (const notificationType of ['call.finish', 'execution.finish'] as const) {
      expect(finishOutcomeOf(basicAgent.notifications, notificationType)).toMatchObject({
        status: 'cancelled',
        reason: 'cancelled',
        response: '[执行被中断: cancelled]',
        steps: 2,
        model: { providerStopReason: 'tool_calls' },
      });
      expect(finishOutcomeOf(host.notifications, notificationType)).toMatchObject({
        status: 'cancelled',
        reason: 'cancelled',
        response: '',
        steps: 1,
        model: { providerStopReason: 'tool_calls' },
      });
    }
    expect(comparableNotifications(host.notifications, normalize)).toEqual(
      comparableNotifications(basicAgent.notifications, normalize),
    );
    expect(host.lastOutcome).toEqual(basicAgent.lastOutcome);
    expect(host.lastOutcome).toEqual(normalizeHostOutcome(host.outcome, normalize));
    expect(basicAgent.lastOutcome).toEqual(normalizeBasicAgentOutcome(basicAgent.outcome, normalize));
    expect(host.usage).toEqual(basicAgent.usage);

    recordMatrix({
      scenario: 's6 用户取消（interrupt / AbortSignal）',
      basicAgent,
      host,
      turnCount: 1,
      differences: [
        'session-event: turn.cancelled.error.message BasicAgent 驱动合成文案 [执行被中断: cancelled]，ThreadHost 驱动为空；item 与 tool 结果一致',
        'notification: ThreadHost 驱动额外 llm.requesting；call.finish outcome 的 response/steps 为已知差异（model 两侧均为 providerStopReason=tool_calls）',
        'status: ThreadHost 驱动托管 segment 收尾多一条 processing(segmentActive:false)；终态 cancelled 及 field 一致（response/steps 已知差异）',
        'outcome: BasicAgent 驱动 response=合成文案、steps=2；ThreadHost 驱动 response=""、steps=1；TurnInterrupted 两侧各 1 次',
      ],
    });
  });

  it('scenario 7: two consecutive turns', async () => {
    const normalize: NormalizeOutcomeOptions = { includeOutcomeModel: false };
    const { basicAgent, host } = await runScenario({
      name: 'wo20-s7',
      turns: [
        {
          prompt: 'turn one',
          basicAgentOptions: { source: 'platform.workthread', sourceRef: 'cmd-1' },
          hostOptions: { metadata: { source: 'platform.workthread', sourceRef: 'cmd-1' } },
        },
        {
          prompt: 'turn two',
          basicAgentOptions: { source: 'platform.workthread', sourceRef: 'cmd-2' },
          hostOptions: { metadata: { source: 'platform.workthread', sourceRef: 'cmd-2' } },
        },
      ],
      normalize,
      steps: () => [
        () => {
          emitNotification(createLLMCharCount(4, 'content', { contentChars: 4 }));
          emitNotification(createLLMComplete(4));
          return {
            content: 'answer one',
            usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
            timing: { requestStartedAt: 100, firstTokenAt: 120, completedAt: 150 },
            stopReason: 'end_turn',
          };
        },
        () => {
          emitNotification(createLLMCharCount(4, 'content', { contentChars: 4 }));
          emitNotification(createLLMComplete(4));
          return {
            content: 'answer two',
            usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
            timing: { requestStartedAt: 200, firstTokenAt: 230, completedAt: 280 },
            stopReason: 'end_turn',
          };
        },
      ],
    });

    assertRequestLifecycleDifference('s7', basicAgent, host);
    assertSuccessModelDifference('s7', basicAgent, host, 'end_turn');
    assertStatusParity('s7', basicAgent.statuses, host.statuses, 2);

    const basicAgentEvents = basicAgent.sessionEvents.map((event) => normalizeSessionEvent(event));
    const hostEvents = host.sessionEvents.map((event) => normalizeSessionEvent(event));
    expect(hostEvents).toEqual(basicAgentEvents);
    expect(basicAgentEvents).toEqual([
      { type: 'turn.started', turn: 0, source: 'platform.workthread', sourceRef: 'cmd-1' },
      { type: 'item.completed', item: { type: 'agent_message', turn: 0, text: 'answer one' } },
      {
        type: 'turn.completed',
        turn: 0,
        usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
        source: 'platform.workthread',
        sourceRef: 'cmd-1',
      },
      { type: 'turn.started', turn: 1, source: 'platform.workthread', sourceRef: 'cmd-2' },
      { type: 'item.completed', item: { type: 'agent_message', turn: 1, text: 'answer two' } },
      {
        type: 'turn.completed',
        turn: 1,
        usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
        source: 'platform.workthread',
        sourceRef: 'cmd-2',
      },
    ]);

    const basicAgentNotifications = comparableNotifications(basicAgent.notifications, normalize);
    const hostNotifications = comparableNotifications(host.notifications, normalize);
    expect(hostNotifications).toEqual(basicAgentNotifications);
    expect(
      basicAgent.notifications
        .filter((notification) => notification.type === 'call.finish')
        .map((notification) => (notification.data as { outcome?: unknown }).outcome ?? notification.data),
    ).toMatchObject([
      { response: 'answer one', source: 'platform.workthread', sourceRef: 'cmd-1' },
      { response: 'answer two', source: 'platform.workthread', sourceRef: 'cmd-2' },
    ]);
    expect(basicAgent.usage).toEqual(host.usage);
    expect(basicAgent.usage).toMatchObject({
      totalUsage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      totalRequests: 2,
      lastRequestUsage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
    });
    const basicAgentUsage = basicAgent.usage as { calls: Array<{ callIndex: number; stepCount: number; totalUsage: unknown }> };
    expect(basicAgentUsage.calls.map((call) => call.callIndex)).toEqual([0, 1]);
    expect(basicAgentUsage.calls.map((call) => call.totalUsage)).toEqual([
      { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
      { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
    ]);
    expect(host.lastOutcome).toEqual(basicAgent.lastOutcome);
    expect(host.lastOutcome).toEqual(normalizeHostOutcome(host.outcome, normalize));
    expect(basicAgent.lastOutcome).toEqual(normalizeBasicAgentOutcome(basicAgent.outcome, normalize));
    expect(basicAgent.lastCallOutcome).toEqual(basicAgent.outcome);
    expect(host.lastCallOutcome).toEqual(host.outcome);
    expect(host.outcomes.map((outcome) => outcome.response)).toEqual(['answer one', 'answer two']);
    expect(host.outcomes.map((outcome) => outcome.steps)).toEqual([1, 1]);
    expect(host.outcomes.map((outcome) => outcome.sourceRef)).toEqual(['cmd-1', 'cmd-2']);

    recordMatrix({
      scenario: 's7 两轮连续对话',
      basicAgent,
      host,
      turnCount: 2,
      differences: [
        'notification: 每轮 ThreadHost 驱动额外有 llm.requesting；call.finish/execution.finish 的 source/sourceRef 一致',
        'outcome-model: 正常完成 BasicAgent 驱动无 model，ThreadHost 驱动带 providerStopReason=end_turn',
        'status: 两轮各多一条托管 segment 收尾 processing(segmentActive:false)',
      ],
    });
  });
});
