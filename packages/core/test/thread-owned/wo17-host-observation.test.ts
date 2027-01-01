/**
 * WO-17：ThreadHost 观测接口与通知通道（O1）。
 *
 * 全部走真实 `ThreadHost` / `ThreadEventStore` / `ThreadRuntime`，模型与工具均为确定性替身，
 * 不触发真实网络请求。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  assembleThreadHost,
  createLLMCharCount,
  createLLMComplete,
  createLLMRetry,
  emitNotification,
  openJsonlThreadStore,
  type AgentFeature,
  type ExecutionStatusSnapshot,
  type HookDeclarations,
  type LLMClient,
  type LLMResponse,
  type Message,
  type Notification,
  type SessionEvent,
  type ThreadEventStore,
  type ThreadHostObservationScope,
  type ThreadHostObserver,
  type Tool,
} from '../../src/index.js';
import { createTool } from '../../src/core/tool.js';
import { threadCreated } from './helpers.js';

const roots: string[] = [];

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-wo17-'));
  roots.push(root);
  return root;
}

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

type ScriptStep = (messages: Message[], tools: Tool[]) => LLMResponse | Promise<LLMResponse>;

class ScriptedLLM implements LLMClient {
  readonly modelName = 'wo17-scripted-model';
  private readonly steps: ScriptStep[];

  constructor(steps: ScriptStep[]) {
    this.steps = [...steps];
  }

  async chat(messages: Message[], tools: Tool[]): Promise<LLMResponse> {
    const next = this.steps.shift();
    if (!next) throw new Error('ScriptedLLM exhausted: unexpected extra model request');
    return next(messages, tools);
  }
}

interface ObserveFeatureOptions {
  readonly toolGate?: Promise<void>;
  readonly onToolEnter?: () => void;
  readonly name?: string;
}

class ObserveFeature implements AgentFeature {
  readonly name: string;
  readonly description = 'WO-17 observation test feature';
  static hooks: HookDeclarations = {};
  echoExecutions = 0;
  failExecutions = 0;
  private readonly toolGate?: Promise<void>;
  private readonly onToolEnter?: () => void;

  constructor(options: ObserveFeatureOptions = {}) {
    this.name = options.name ?? 'wo17-observe';
    this.toolGate = options.toolGate;
    this.onToolEnter = options.onToolEnter;
  }

  getTools(): Tool[] {
    return [
      createTool({
        name: 'echo',
        description: 'echo input',
        parameters: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
        },
        execute: async (args) => {
          this.echoExecutions += 1;
          return { echo: String(args.text ?? '') };
        },
      }),
      createTool({
        name: 'fail_tool',
        description: 'always throws',
        execute: async () => {
          this.failExecutions += 1;
          throw new Error('tool boom');
        },
      }),
      createTool({
        name: 'gated_tool',
        description: 'waits for external gate then emits a notification',
        execute: async () => {
          this.onToolEnter?.();
          if (this.toolGate) await this.toolGate;
          emitNotification(createLLMComplete(1));
          return 'gated-done';
        },
      }),
    ];
  }

  captureState(): unknown {
    return { echoExecutions: this.echoExecutions, failExecutions: this.failExecutions };
  }

  restoreState(_snapshot: unknown): void {
    // 测试不依赖状态恢复，仅满足状态捕获契约。
  }

  getPackageInfo() {
    return null;
  }
}

async function createThread(
  store: ThreadEventStore,
  threadId: string,
  sessionId = 's0',
  generation = 1,
): Promise<void> {
  const result = await store.commit(
    threadCreated({
      threadId,
      expectedPosition: 1,
      idempotencyKey: `create-${threadId}`,
      eventId: `create-event-${threadId}`,
      cause: 'wo17-create',
      initialSessionId: sessionId,
      generation,
    }),
  );
  if (result.status !== 'committed') {
    throw new Error(`thread create failed: ${result.status}`);
  }
}

interface RecordedObservation {
  notifications: Array<{ readonly notification: Notification; readonly scope: ThreadHostObservationScope }>;
  statuses: Array<{ readonly snapshot: ExecutionStatusSnapshot; readonly scope: ThreadHostObservationScope }>;
  sessionEvents: Array<{ readonly event: SessionEvent; readonly scope: ThreadHostObservationScope }>;
}

function emptyRecorded(): RecordedObservation {
  return { notifications: [], statuses: [], sessionEvents: [] };
}

function createObserver(recorded: RecordedObservation): ThreadHostObserver {
  return {
    onNotification(notification, scope) {
      recorded.notifications.push({ notification, scope });
    },
    onSessionEvent(event, scope) {
      recorded.sessionEvents.push({ event, scope });
    },
    onExecutionStatus(snapshot, scope) {
      recorded.statuses.push({ snapshot, scope });
    },
  };
}

async function assembleObservedHost(input: {
  readonly store: ThreadEventStore;
  readonly threadId: string;
  readonly llm: LLMClient;
  readonly feature: AgentFeature;
  readonly observer?: ThreadHostObserver;
  readonly agentId?: string;
  readonly sessionId?: string;
  readonly generation?: number;
}) {
  return await assembleThreadHost({
    store: input.store,
    threadId: input.threadId,
    sessionId: input.sessionId ?? 's0',
    generation: input.generation ?? 1,
    features: [input.feature],
    llm: input.llm,
    ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
    ...(input.observer ? { observer: input.observer } : {}),
    config: { name: 'wo17-host' },
  });
}

describe('WO-17 ThreadHost observation (O1)', () => {
  it('routes LLM notifications emitted during chat to observer.onNotification in order with throttling', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo17-llm-notify';
    await createThread(store, threadId);
    const observed = emptyRecorded();
    const llm = new ScriptedLLM([
      () => {
        emitNotification(createLLMCharCount(4, 'thinking'));
        emitNotification(createLLMCharCount(6, 'content'));
        // 同一 phase 且处于 100ms 节流窗口内：应被丢弃
        emitNotification(createLLMCharCount(7, 'content'));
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
        emitNotification(createLLMCharCount(9, 'tool_calling'));
        emitNotification(createLLMComplete(9));
        return { content: 'final answer', stopReason: 'stop' };
      },
    ]);

    const host = await assembleObservedHost({
      store,
      threadId,
      llm,
      feature: new ObserveFeature(),
      observer: createObserver(observed),
      agentId: 'wo17-agent',
    });

    try {
      const outcome = await host.runCall('hello');
      expect(outcome.status).toBe('completed');
      expect(outcome.response).toBe('final answer');

      const types = observed.notifications
        .map(({ notification }) => notification.type)
        .filter((type) => type !== 'llm.request-settled');
      expect(types).toEqual([
        // 账本输入集合变化：接受（input.accepted）与消费（input.consumed）各一帧，
        // 均在首个 LLM 请求开始（call.start）之前成立。
        'inputs.changed',
        'inputs.changed',
        'call.start',
        'feature.state.captured',
        'llm.requesting',
        'llm.char_count',
        'llm.char_count',
        'llm.retry',
        'llm.char_count',
        'llm.complete',
        'call.finish',
        'execution.finish',
        // legacy pushOverviewSnapshot 的对应物：call 结束（endCall 后）推一次
        // overview 快照给观察者；在 finishCallObservation（call.finish /
        // execution.finish）之后。
        'overview.updated',
      ]);

      const charCounts = observed.notifications
        .filter(({ notification }) => notification.type === 'llm.char_count')
        .map(({ notification }) => notification.data as { charCount: number; phase: string });
      expect(charCounts.map((data) => data.phase)).toEqual(['thinking', 'content', 'tool_calling']);
      expect(charCounts.map((data) => data.charCount)).toEqual([4, 6, 9]);

      const retry = observed.notifications.find(({ notification }) => notification.type === 'llm.retry');
      expect(retry?.notification.data).toMatchObject({
        phase: 'waiting',
        attempt: 1,
        maxRetries: 2,
        delayMs: 10,
        errorType: 'rate_limit',
        statusCode: 429,
      });

      const callFinish = observed.notifications.find(
        ({ notification }) => notification.type === 'call.finish',
      );
      expect(callFinish?.notification.data).toMatchObject({
        status: 'completed',
        reason: 'completed',
        response: 'final answer',
      });

      for (const { scope } of observed.notifications) {
        expect(scope).toEqual({
          threadId,
          sessionId: 's0',
          generation: 1,
          agentId: 'wo17-agent',
        });
      }
    } finally {
      await host.dispose();
    }
  });

  it('emits a feature.state.captured notification after captureFeatureStates with captured featureIds in assembly order', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo17-capture-notify';
    await createThread(store, threadId);
    const observed = emptyRecorded();
    const llm = new ScriptedLLM([() => ({ content: 'ok', stopReason: 'stop' })]);
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new ObserveFeature(), new ObserveFeature({ name: 'wo17-observe-b' })],
      llm,
      observer: createObserver(observed),
      config: { name: 'wo17-host' },
    });

    try {
      observed.notifications.length = 0;
      await host.captureFeatureStates('wo17-check');

      const capturedNotifications = observed.notifications.filter(
        ({ notification }) => notification.type === 'feature.state.captured',
      );
      expect(capturedNotifications).toHaveLength(1);
      expect(capturedNotifications[0].notification.data).toEqual({
        featureIds: ['wo17-observe', 'wo17-observe-b'],
        reason: 'wo17-check',
      });
      expect(capturedNotifications[0].notification.category).toBe('event');
    } finally {
      await host.dispose();
    }
  });

  it('publishes ExecutionStatus snapshots across stage transitions and exposes readExecutionStatus', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo17-status';
    await createThread(store, threadId);
    const observed = emptyRecorded();
    const llm = new ScriptedLLM([
      () => {
        emitNotification(createLLMCharCount(2, 'content'));
        emitNotification(createLLMComplete(2));
        return {
          content: '',
          toolCalls: [{ id: 'call-echo-1', name: 'echo', arguments: { text: 'hi' } }],
          stopReason: 'tool_calls',
        };
      },
      () => {
        emitNotification(createLLMCharCount(5, 'content'));
        emitNotification(createLLMComplete(5));
        return { content: 'done', stopReason: 'stop' };
      },
    ]);

    const host = await assembleObservedHost({
      store,
      threadId,
      llm,
      feature: new ObserveFeature(),
      observer: createObserver(observed),
    });

    try {
      const outcome = await host.runCall('use tool');
      expect(outcome.status).toBe('completed');
      expect(outcome.response).toBe('done');

      const stages = observed.statuses.map(({ snapshot }) => snapshot.stage);
      const expectedOrder = ['processing', 'model_waiting', 'llm_content', 'tool_executing', 'completed'];
      let cursor = -1;
      for (const stage of expectedOrder) {
        cursor = stages.indexOf(stage, cursor + 1);
        expect(cursor, `missing stage ${stage} in [${stages.join(', ')}]`).toBeGreaterThanOrEqual(0);
      }

      for (const { snapshot, scope } of observed.statuses) {
        expect(snapshot.runtimeInstanceId).toBe(`${threadId}:s0:1`);
        expect(scope).toEqual({ threadId, sessionId: 's0', generation: 1 });
        expect('agentId' in scope).toBe(false);
      }

      const latest = host.readExecutionStatus();
      expect(latest.stage).toBe('completed');
      expect(latest.callActive).toBe(false);
      expect(latest.runtimeInstanceId).toBe(`${threadId}:s0:1`);
      expect(latest.lastOutcome?.status).toBe('completed');
      expect(latest.turnId).toBeTruthy();

      const executionFinish = observed.notifications.find(
        ({ notification }) => notification.type === 'execution.finish',
      );
      expect(executionFinish?.notification.data).toMatchObject({
        turnId: latest.turnId,
        runtimeInstanceId: `${threadId}:s0:1`,
      });
      expect(observed.statuses.at(-1)?.snapshot).toMatchObject({
        stage: 'completed',
        callActive: false,
      });
      expect(observed.sessionEvents.map(({ event }) => event.type)).toEqual([
        'turn.started',
        'item.started',
        'item.completed',
        'item.completed',
        'turn.completed',
      ]);
      for (const { scope } of observed.sessionEvents) {
        expect(scope).toEqual({ threadId, sessionId: 's0', generation: 1 });
      }
    } finally {
      await host.dispose();
    }
  });

  it('emits tool.start and tool.complete notifications carrying toolCall.id as callId', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo17-tools';
    await createThread(store, threadId);
    const observed = emptyRecorded();
    const llm = new ScriptedLLM([
      () => ({
        content: '',
        toolCalls: [
          { id: 'call-ok', name: 'echo', arguments: { text: 'yo' } },
          { id: 'call-fail', name: 'fail_tool', arguments: {} },
        ],
        stopReason: 'tool_calls',
      }),
      () => ({ content: 'after tools', stopReason: 'stop' }),
    ]);

    const host = await assembleObservedHost({
      store,
      threadId,
      llm,
      feature: new ObserveFeature(),
      observer: createObserver(observed),
    });

    try {
      const outcome = await host.runCall('run tools');
      expect(outcome.status).toBe('completed');
      expect(outcome.response).toBe('after tools');

      const starts = observed.notifications
        .filter(({ notification }) => notification.type === 'tool.start')
        .map(({ notification }) => notification.data);
      expect(starts).toEqual([
        { toolName: 'echo', callId: 'call-ok' },
        { toolName: 'fail_tool', callId: 'call-fail' },
      ]);

      const completes = observed.notifications
        .filter(({ notification }) => notification.type === 'tool.complete')
        .map(({ notification }) => notification.data as Record<string, unknown>);
      expect(completes).toHaveLength(2);
      expect(completes[0]).toMatchObject({
        toolName: 'echo',
        success: true,
        callId: 'call-ok',
      });
      expect(typeof completes[0]?.duration).toBe('number');
      expect(completes[1]).toMatchObject({
        toolName: 'fail_tool',
        success: false,
        callId: 'call-fail',
      });
      expect(typeof completes[1]?.duration).toBe('number');
    } finally {
      await host.dispose();
    }
  });

  it('isolates observer callback failures from the call result and ledger facts', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadFailing = 'thread-wo17-throw';
    const threadBaseline = 'thread-wo17-baseline';
    await createThread(store, threadFailing);
    await createThread(store, threadBaseline);

    const makeSteps = (): ScriptStep[] => [
      () => ({
        content: '',
        toolCalls: [{ id: 'call-1', name: 'echo', arguments: { text: 'x' } }],
        stopReason: 'tool_calls',
      }),
      () => ({ content: 'ok', stopReason: 'stop' }),
    ];

    let notificationCalls = 0;
    let statusCalls = 0;
    const throwingObserver: ThreadHostObserver = {
      onNotification() {
        notificationCalls += 1;
        throw new Error('observer notification boom');
      },
      onExecutionStatus() {
        statusCalls += 1;
        throw new Error('observer status boom');
      },
    };

    const failingHost = await assembleObservedHost({
      store,
      threadId: threadFailing,
      llm: new ScriptedLLM(makeSteps()),
      feature: new ObserveFeature(),
      observer: throwingObserver,
    });
    const baselineHost = await assembleObservedHost({
      store,
      threadId: threadBaseline,
      llm: new ScriptedLLM(makeSteps()),
      feature: new ObserveFeature(),
    });

    try {
      const failingOutcome = await failingHost.runCall('hello');
      const baselineOutcome = await baselineHost.runCall('hello');

      expect(notificationCalls).toBeGreaterThan(0);
      expect(statusCalls).toBeGreaterThan(0);
      expect(failingOutcome.status).toBe('completed');
      expect(failingOutcome.response).toBe('ok');
      expect(failingOutcome.steps).toBe(baselineOutcome.steps);
      expect(failingOutcome.decisionIds).toHaveLength(baselineOutcome.decisionIds.length);
      expect(failingOutcome.toolCallIds).toHaveLength(baselineOutcome.toolCallIds.length);
      expect(failingOutcome.facts.map((fact) => fact.kind)).toEqual(
        baselineOutcome.facts.map((fact) => fact.kind),
      );

      const failingPrefix = await store.readCommittedPrefix(threadFailing);
      const baselinePrefix = await store.readCommittedPrefix(threadBaseline);
      expect(failingPrefix.map((fact) => fact.kind)).toEqual(
        baselinePrefix.map((fact) => fact.kind),
      );
    } finally {
      await failingHost.dispose();
      await baselineHost.dispose();
    }
  });

  it('keeps observers isolated across multiple ThreadHost instances in the same process', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadA = 'thread-wo17-a';
    const threadB = 'thread-wo17-b';
    await createThread(store, threadA, 's0', 1);
    await createThread(store, threadB, 's1', 2);

    const observedA = emptyRecorded();
    const observedB = emptyRecorded();
    const step = (text: string): ScriptStep => async () => {
      await Promise.resolve();
      emitNotification(createLLMCharCount(3, 'content'));
      return { content: text, stopReason: 'stop' };
    };

    const hostA = await assembleObservedHost({
      store,
      threadId: threadA,
      sessionId: 's0',
      generation: 1,
      llm: new ScriptedLLM([step('from-a')]),
      feature: new ObserveFeature(),
      observer: createObserver(observedA),
      agentId: 'agent-a',
    });
    const hostB = await assembleObservedHost({
      store,
      threadId: threadB,
      sessionId: 's1',
      generation: 2,
      llm: new ScriptedLLM([step('from-b')]),
      feature: new ObserveFeature(),
      observer: createObserver(observedB),
      agentId: 'agent-b',
    });

    try {
      const [outcomeA, outcomeB] = await Promise.all([
        hostA.runCall('hello-a'),
        hostB.runCall('hello-b'),
      ]);
      expect(outcomeA.status).toBe('completed');
      expect(outcomeA.response).toBe('from-a');
      expect(outcomeB.status).toBe('completed');
      expect(outcomeB.response).toBe('from-b');

      expect(observedA.notifications.length).toBeGreaterThan(0);
      expect(observedB.notifications.length).toBeGreaterThan(0);
      for (const { scope } of observedA.notifications) {
        expect(scope).toEqual({
          threadId: threadA,
          sessionId: 's0',
          generation: 1,
          agentId: 'agent-a',
        });
      }
      for (const { scope } of observedB.notifications) {
        expect(scope).toEqual({
          threadId: threadB,
          sessionId: 's1',
          generation: 2,
          agentId: 'agent-b',
        });
      }
      for (const { scope } of observedA.statuses) {
        expect(scope.threadId).toBe(threadA);
        expect(scope.sessionId).toBe('s0');
        expect(scope.generation).toBe(1);
      }
      for (const { scope } of observedB.statuses) {
        expect(scope.threadId).toBe(threadB);
        expect(scope.sessionId).toBe('s1');
        expect(scope.generation).toBe(2);
      }
      expect(
        observedA.notifications.filter(({ notification }) => notification.type === 'call.start'),
      ).toHaveLength(1);
      expect(
        observedB.notifications.filter(({ notification }) => notification.type === 'call.start'),
      ).toHaveLength(1);
      expect(observedA.sessionEvents.length).toBeGreaterThan(0);
      expect(observedB.sessionEvents.length).toBeGreaterThan(0);
      for (const { scope } of observedA.sessionEvents) {
        expect(scope).toEqual({
          threadId: threadA,
          sessionId: 's0',
          generation: 1,
          agentId: 'agent-a',
        });
      }
      for (const { scope } of observedB.sessionEvents) {
        expect(scope).toEqual({
          threadId: threadB,
          sessionId: 's1',
          generation: 2,
          agentId: 'agent-b',
        });
      }
    } finally {
      await hostA.dispose();
      await hostB.dispose();
    }
  });

  it('stops observer callbacks after dispose returns', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo17-dispose';
    await createThread(store, threadId);
    const observed = emptyRecorded();

    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const llm = new ScriptedLLM([
      () => ({
        content: '',
        toolCalls: [{ id: 'call-gated', name: 'gated_tool', arguments: {} }],
        stopReason: 'tool_calls',
      }),
      () => ({ content: 'done', stopReason: 'stop' }),
    ]);

    const host = await assembleObservedHost({
      store,
      threadId,
      llm,
      feature: new ObserveFeature({ toolGate: gate, onToolEnter: markEntered }),
      observer: createObserver(observed),
    });

    const run = host.runCall('wait');
    await entered;
    await host.dispose();
    const notificationsAtDispose = observed.notifications.length;
    const statusesAtDispose = observed.statuses.length;
    releaseGate();
    const outcome = await run;

    expect(outcome.status).toBe('completed');
    expect(outcome.response).toBe('done');
    expect(observed.notifications).toHaveLength(notificationsAtDispose);
    expect(observed.statuses).toHaveLength(statusesAtDispose);
  });
});
