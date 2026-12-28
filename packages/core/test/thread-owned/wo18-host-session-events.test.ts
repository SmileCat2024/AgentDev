/**
 * WO-18：ThreadHost 会话事件、outcome 与 usage（O2）。
 *
 * 全部走真实 `ThreadHost` / `ThreadEventStore` / `ThreadRuntime`，模型与工具均为确定性替身，
 * 不触发真实网络请求。覆盖：
 * - 成功完成的事件顺序、usage 汇总、getUsage()/toSnapshot() 与 getLastCallOutcome()；
 * - 模型失败（turn.failed 结构化 TurnFailure，无伪造 turn.completed）；
 * - AbortSignal 取消（turn.cancelled）；
 * - outcome 对齐字段：model.providerStopReason、pendingWakeups、source/sourceRef 透传；
 * - turn 号递增与换 Session（新 host）从 0 重置；
 * - 不向旧全局 subscribeSessionEvents 订阅者投递；多 host 隔离；dispose 后无回调；
 * - observer.onSessionEvent 抛错不影响本轮。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  assembleThreadHost,
  openJsonlThreadStore,
  subscribeSessionEvents,
  type AgentFeature,
  type HookDeclarations,
  type LLMClient,
  type LLMResponse,
  type Message,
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
  const root = await mkdtemp(join(tmpdir(), 'agentdev-wo18-'));
  roots.push(root);
  return root;
}

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

type ScriptStep = (messages: Message[], tools: Tool[]) => LLMResponse | Promise<LLMResponse>;

class ScriptedLLM implements LLMClient {
  readonly modelName = 'wo18-scripted-model';
  chatCalls = 0;
  private readonly steps: ScriptStep[];

  constructor(steps: ScriptStep[]) {
    this.steps = [...steps];
  }

  async chat(messages: Message[], tools: Tool[]): Promise<LLMResponse> {
    this.chatCalls += 1;
    const next = this.steps.shift();
    if (!next) throw new Error('ScriptedLLM exhausted: unexpected extra model request');
    return next(messages, tools);
  }
}

interface Wo18FeatureOptions {
  readonly toolGate?: Promise<void>;
  readonly onToolEnter?: () => void;
}

class Wo18Feature implements AgentFeature {
  readonly name = 'wo18';
  readonly description = 'WO-18 session events test feature';
  static hooks: HookDeclarations = {};
  echoExecutions = 0;
  private readonly toolGate?: Promise<void>;
  private readonly onToolEnter?: () => void;

  constructor(options: Wo18FeatureOptions = {}) {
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
        name: 'gated_tool',
        description: 'waits for external gate',
        execute: async () => {
          this.onToolEnter?.();
          if (this.toolGate) await this.toolGate;
          return 'gated-done';
        },
      }),
    ];
  }

  captureState(): unknown {
    return { echoExecutions: this.echoExecutions };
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
      cause: 'wo18-create',
      initialSessionId: sessionId,
      generation,
    }),
  );
  if (result.status !== 'committed') {
    throw new Error(`thread create failed: ${result.status}`);
  }
}

interface SessionEventRecord {
  readonly event: SessionEvent;
  readonly scope: ThreadHostObservationScope;
}

interface RecordedObservation {
  readonly sessionEvents: SessionEventRecord[];
}

function emptyRecorded(): RecordedObservation {
  return { sessionEvents: [] };
}

function createObserver(recorded: RecordedObservation): ThreadHostObserver {
  return {
    onSessionEvent(event, scope) {
      recorded.sessionEvents.push({ event, scope });
    },
  };
}

async function assembleHost(input: {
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
    config: { name: 'wo18-host' },
  });
}

function eventTypes(recorded: RecordedObservation): string[] {
  return recorded.sessionEvents.map(({ event }) => event.type);
}

function agentMessages(recorded: RecordedObservation): string[] {
  const messages: string[] = [];
  for (const { event } of recorded.sessionEvents) {
    if (event.type === 'item.completed' && event.item.type === 'agent_message') {
      messages.push(event.item.text);
    }
  }
  return messages;
}

describe('WO-18 ThreadHost session events, outcome and usage (O2)', () => {
  it('emits ordered turn/item events with usage and aligned outcome fields on completion', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo18-success';
    await createThread(store, threadId);
    const recorded = emptyRecorded();
    const llm = new ScriptedLLM([
      () => ({
        content: '',
        reasoning: 'plan the call',
        toolCalls: [{ id: 'call-1', name: 'echo', arguments: { text: 'hi' } }],
        usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
        timing: { requestStartedAt: 1000, firstTokenAt: 1050, completedAt: 1200 },
        stopReason: 'tool_calls',
      }),
      () => ({
        content: 'final answer',
        reasoning: 'wrap up',
        usage: { inputTokens: 20, outputTokens: 6, totalTokens: 26 },
        timing: { requestStartedAt: 2000, firstTokenAt: 2100, completedAt: 2300 },
        stopReason: 'end_turn',
      }),
    ]);

    const host = await assembleHost({
      store,
      threadId,
      llm,
      feature: new Wo18Feature(),
      observer: createObserver(recorded),
      agentId: 'wo18-agent',
    });

    try {
      const outcome = await host.runCall('hello', {
        metadata: { source: 'platform.workthread', sourceRef: 'cmd-7' },
      });

      expect(outcome.status).toBe('completed');
      expect(outcome.reason).toBe('completed');
      expect(outcome.response).toBe('final answer');
      expect(outcome.steps).toBe(2);
      expect(outcome.model).toEqual({ providerStopReason: 'end_turn' });
      expect(outcome.source).toBe('platform.workthread');
      expect(outcome.sourceRef).toBe('cmd-7');
      expect(outcome.pendingWakeups).toBeUndefined();
      expect(outcome.decisionIds).toHaveLength(2);
      expect(outcome.toolCallIds).toHaveLength(1);

      const events = recorded.sessionEvents.map(({ event }) => event);
      expect(events.map((event) => event.type)).toEqual([
        'turn.started',
        'item.completed',
        'item.started',
        'item.completed',
        'item.completed',
        'item.completed',
        'turn.completed',
      ]);
      expect(events[0]).toMatchObject({
        type: 'turn.started',
        turn: 0,
        source: 'platform.workthread',
        sourceRef: 'cmd-7',
      });
      expect(events[1]).toMatchObject({
        type: 'item.completed',
        item: { type: 'reasoning', text: 'plan the call', turn: 0 },
      });
      expect(events[2]).toMatchObject({
        type: 'item.started',
        item: {
          id: 'call-1',
          type: 'tool_call',
          tool: 'echo',
          status: 'in_progress',
          turn: 0,
        },
      });
      expect(events[3]).toMatchObject({
        type: 'item.completed',
        item: {
          id: 'call-1',
          type: 'tool_call',
          tool: 'echo',
          status: 'completed',
          turn: 0,
          result: JSON.stringify({ echo: 'hi' }),
        },
      });
      expect(events[4]).toMatchObject({
        type: 'item.completed',
        item: { type: 'reasoning', text: 'wrap up', turn: 0 },
      });
      expect(events[5]).toMatchObject({
        type: 'item.completed',
        item: { type: 'agent_message', text: 'final answer', turn: 0 },
      });
      expect(events[6]).toMatchObject({
        type: 'turn.completed',
        turn: 0,
        usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40 },
        source: 'platform.workthread',
        sourceRef: 'cmd-7',
      });
      expect((events[6] as { suspended?: boolean }).suspended).toBeUndefined();
      expect(events.some((event) => event.type === 'thread.started')).toBe(false);

      const snapshot = host.getUsage().toSnapshot();
      expect(snapshot.totalUsage).toMatchObject({
        inputTokens: 30,
        outputTokens: 10,
        totalTokens: 40,
      });
      expect(snapshot.totalRequests).toBe(2);
      expect(snapshot.calls).toHaveLength(1);
      expect(snapshot.calls[0]).toMatchObject({
        callIndex: 0,
        stepCount: 2,
        totalUsage: { inputTokens: 30, outputTokens: 10, totalTokens: 40 },
      });
      expect(typeof snapshot.calls[0]?.endTime).toBe('number');
      expect(snapshot.calls[0]?.modelSegments?.[0]).toMatchObject({
        modelName: 'wo18-scripted-model',
        requests: 2,
      });
      expect(snapshot.lastRequestUsage).toMatchObject({
        inputTokens: 20,
        outputTokens: 6,
        totalTokens: 26,
      });
      expect(snapshot.lastRequestTiming).toMatchObject({
        requestStartedAt: 2000,
        firstTokenAt: 2100,
        completedAt: 2300,
      });
      expect(snapshot.timing).toMatchObject({
        requests: 2,
        requestMs: 500,
        outputTokens: 10,
      });

      expect(host.getLastCallOutcome()).toEqual(outcome);
      for (const { scope } of recorded.sessionEvents) {
        expect(scope).toEqual({
          threadId,
          sessionId: 's0',
          generation: 1,
          agentId: 'wo18-agent',
        });
      }
    } finally {
      await host.dispose();
    }
  });

  it('emits turn.failed with a structured TurnFailure when the model request throws', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo18-failure';
    await createThread(store, threadId);
    const recorded = emptyRecorded();
    const llm = new ScriptedLLM([
      () => {
        throw new Error('model boom');
      },
    ]);

    const host = await assembleHost({
      store,
      threadId,
      llm,
      feature: new Wo18Feature(),
      observer: createObserver(recorded),
    });

    try {
      const outcome = await host.runCall('hello');
      expect(outcome.status).toBe('error');
      expect(outcome.reason).toBe('model_request_failed');
      expect(outcome.error).toEqual({
        code: 'model_request_failed',
        message: 'model boom',
      });
      expect(outcome.model).toBeUndefined();

      const events = recorded.sessionEvents.map(({ event }) => event);
      expect(events.map((event) => event.type)).toEqual(['turn.started', 'turn.failed']);
      expect(events[1]).toMatchObject({
        type: 'turn.failed',
        turn: 0,
        error: {
          message: 'model boom',
          reason: 'error',
          category: 'model_request_failed',
        },
      });
      expect(events.some((event) => event.type === 'turn.completed')).toBe(false);

      expect(host.getLastCallOutcome()?.status).toBe('error');
      expect(host.getUsage().toSnapshot().totalRequests).toBe(0);
    } finally {
      await host.dispose();
    }
  });

  it('emits turn.cancelled when the AbortSignal is already aborted', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo18-cancel';
    await createThread(store, threadId);
    const recorded = emptyRecorded();
    const llm = new ScriptedLLM([() => ({ content: 'never called', stopReason: 'end_turn' })]);

    const host = await assembleHost({
      store,
      threadId,
      llm,
      feature: new Wo18Feature(),
      observer: createObserver(recorded),
    });

    try {
      const controller = new AbortController();
      controller.abort();
      const outcome = await host.runCall('hello', { signal: controller.signal });

      expect(outcome.status).toBe('cancelled');
      expect(outcome.reason).toBe('cancelled');
      expect(llm.chatCalls).toBe(0);

      const events = recorded.sessionEvents.map(({ event }) => event);
      expect(events.map((event) => event.type)).toEqual(['turn.started', 'turn.cancelled']);
      expect(events[1]).toMatchObject({
        type: 'turn.cancelled',
        turn: 0,
        error: { reason: 'cancelled' },
      });
      expect(
        events.some((event) => event.type === 'turn.completed' || event.type === 'turn.failed'),
      ).toBe(false);
      expect(host.getLastCallOutcome()?.status).toBe('cancelled');
    } finally {
      await host.dispose();
    }
  });

  it('passes pendingWakeups, source/sourceRef and providerStopReason through outcome and turn.completed', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo18-outcome-fields';
    await createThread(store, threadId);
    const recorded = emptyRecorded();
    const llm = new ScriptedLLM([
      () => ({
        content: 'done',
        usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
        stopReason: 'content_filter',
      }),
    ]);

    const host = await assembleHost({
      store,
      threadId,
      llm,
      feature: new Wo18Feature(),
      observer: createObserver(recorded),
    });

    try {
      const accepted = await host.acceptInput('wake me', {
        inputId: 'input-1',
        metadata: { source: 'feishu', sourceRef: 'msg-9' },
      });
      expect(accepted.status).toBe('accepted');
      host.registerPendingWorkProvider('shell', () => [
        { source: 'shell', id: 'w-1', summary: 'sleep 100' },
      ]);

      const outcome = await host.runNextInput();
      expect(outcome.status).toBe('completed');
      expect(outcome.source).toBe('feishu');
      expect(outcome.sourceRef).toBe('msg-9');
      expect(outcome.model).toEqual({ providerStopReason: 'content_filter' });
      expect(outcome.pendingWakeups).toEqual([
        { source: 'shell', id: 'w-1', summary: 'sleep 100' },
      ]);

      const events = recorded.sessionEvents.map(({ event }) => event);
      expect(events[0]).toMatchObject({
        type: 'turn.started',
        turn: 0,
        source: 'feishu',
        sourceRef: 'msg-9',
      });
      const completed = events.find((event) => event.type === 'turn.completed');
      expect(completed).toMatchObject({
        type: 'turn.completed',
        turn: 0,
        source: 'feishu',
        sourceRef: 'msg-9',
        pendingWakeups: [{ source: 'shell', id: 'w-1', summary: 'sleep 100' }],
        usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
      });
      expect((completed as { suspended?: boolean } | undefined)?.suspended).toBeUndefined();
    } finally {
      await host.dispose();
    }
  });

  it('increments turn numbers within a session and resets to 0 for a new session host', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadA = 'thread-wo18-turn-a';
    const threadB = 'thread-wo18-turn-b';
    await createThread(store, threadA, 's0', 1);
    await createThread(store, threadB, 's1', 1);

    const recordedA = emptyRecorded();
    const hostA = await assembleHost({
      store,
      threadId: threadA,
      sessionId: 's0',
      generation: 1,
      llm: new ScriptedLLM([
        () => ({
          content: 'first',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          stopReason: 'end_turn',
        }),
        () => ({
          content: 'second',
          usage: { inputTokens: 2, outputTokens: 2, totalTokens: 4 },
          stopReason: 'end_turn',
        }),
      ]),
      feature: new Wo18Feature(),
      observer: createObserver(recordedA),
    });

    const recordedB = emptyRecorded();
    const hostB = await assembleHost({
      store,
      threadId: threadB,
      sessionId: 's1',
      generation: 1,
      llm: new ScriptedLLM([
        () => ({
          content: 'third',
          usage: { inputTokens: 3, outputTokens: 3, totalTokens: 6 },
          stopReason: 'end_turn',
        }),
      ]),
      feature: new Wo18Feature(),
      observer: createObserver(recordedB),
    });

    try {
      expect((await hostA.runCall('one')).status).toBe('completed');
      expect((await hostA.runCall('two')).status).toBe('completed');

      const turnSequenceA = recordedA.sessionEvents
        .filter(({ event }) => event.type === 'turn.started' || event.type === 'turn.completed')
        .map(({ event }) => (event.type === 'turn.started' || event.type === 'turn.completed' ? event.turn : -1));
      expect(turnSequenceA).toEqual([0, 0, 1, 1]);
      expect(hostA.getUsage().toSnapshot().calls.map((call) => call.callIndex)).toEqual([0, 1]);
      expect(hostA.getUsage().toSnapshot().totalUsage).toMatchObject({
        inputTokens: 3,
        outputTokens: 3,
        totalTokens: 6,
      });

      expect((await hostB.runCall('three')).status).toBe('completed');
      const turnSequenceB = recordedB.sessionEvents
        .filter(({ event }) => event.type === 'turn.started' || event.type === 'turn.completed')
        .map(({ event }) => (event.type === 'turn.started' || event.type === 'turn.completed' ? event.turn : -1));
      expect(turnSequenceB).toEqual([0, 0]);
      expect(hostB.getUsage().toSnapshot().totalRequests).toBe(1);
      expect(hostB.getUsage().toSnapshot().calls[0]?.callIndex).toBe(0);
    } finally {
      await hostA.dispose();
      await hostB.dispose();
    }
  });

  it('does not deliver ThreadHost session events to legacy global subscribers', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo18-global-isolation';
    await createThread(store, threadId);
    const recorded = emptyRecorded();
    const globalEvents: SessionEvent[] = [];
    const unsubscribe = subscribeSessionEvents((event) => globalEvents.push(event));

    const host = await assembleHost({
      store,
      threadId,
      llm: new ScriptedLLM([() => ({ content: 'local only', stopReason: 'end_turn' })]),
      feature: new Wo18Feature(),
      observer: createObserver(recorded),
    });

    try {
      const outcome = await host.runCall('hello');
      expect(outcome.status).toBe('completed');
      expect(recorded.sessionEvents.length).toBeGreaterThan(0);
      expect(globalEvents).toEqual([]);
    } finally {
      unsubscribe();
      await host.dispose();
    }
  });

  it('isolates session events across ThreadHost instances in the same process', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadA = 'thread-wo18-isolate-a';
    const threadB = 'thread-wo18-isolate-b';
    await createThread(store, threadA, 's0', 1);
    await createThread(store, threadB, 's1', 2);

    const recordedA = emptyRecorded();
    const recordedB = emptyRecorded();
    const hostA = await assembleHost({
      store,
      threadId: threadA,
      sessionId: 's0',
      generation: 1,
      llm: new ScriptedLLM([() => ({ content: 'from-a', stopReason: 'end_turn' })]),
      feature: new Wo18Feature(),
      observer: createObserver(recordedA),
      agentId: 'agent-a',
    });
    const hostB = await assembleHost({
      store,
      threadId: threadB,
      sessionId: 's1',
      generation: 2,
      llm: new ScriptedLLM([() => ({ content: 'from-b', stopReason: 'end_turn' })]),
      feature: new Wo18Feature(),
      observer: createObserver(recordedB),
      agentId: 'agent-b',
    });

    try {
      const [outcomeA, outcomeB] = await Promise.all([
        hostA.runCall('hello-a'),
        hostB.runCall('hello-b'),
      ]);
      expect(outcomeA.status).toBe('completed');
      expect(outcomeB.status).toBe('completed');

      expect(eventTypes(recordedA)).toEqual(['turn.started', 'item.completed', 'turn.completed']);
      expect(eventTypes(recordedB)).toEqual(['turn.started', 'item.completed', 'turn.completed']);
      expect(agentMessages(recordedA)).toEqual(['from-a']);
      expect(agentMessages(recordedB)).toEqual(['from-b']);
      for (const { scope } of recordedA.sessionEvents) {
        expect(scope).toEqual({
          threadId: threadA,
          sessionId: 's0',
          generation: 1,
          agentId: 'agent-a',
        });
      }
      for (const { scope } of recordedB.sessionEvents) {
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

  it('stops session event callbacks after dispose returns', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo18-dispose';
    await createThread(store, threadId);
    const recorded = emptyRecorded();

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
      () => ({ content: 'done', stopReason: 'end_turn' }),
    ]);

    const host = await assembleHost({
      store,
      threadId,
      llm,
      feature: new Wo18Feature({ toolGate: gate, onToolEnter: markEntered }),
      observer: createObserver(recorded),
    });

    const run = host.runCall('wait');
    await entered;
    await host.dispose();
    const sessionEventsAtDispose = recorded.sessionEvents.length;
    releaseGate();
    const outcome = await run;

    expect(outcome.status).toBe('completed');
    expect(outcome.response).toBe('done');
    expect(sessionEventsAtDispose).toBeGreaterThan(0);
    expect(eventTypes(recorded)).not.toContain('turn.completed');
    expect(recorded.sessionEvents).toHaveLength(sessionEventsAtDispose);
  });

  it('isolates observer.onSessionEvent failures from the call result', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo18-observer-throw';
    await createThread(store, threadId);

    let sessionEventCalls = 0;
    const throwingObserver: ThreadHostObserver = {
      onSessionEvent() {
        sessionEventCalls += 1;
        throw new Error('session observer boom');
      },
    };
    const llm = new ScriptedLLM([
      () => ({
        content: '',
        toolCalls: [{ id: 'call-1', name: 'echo', arguments: { text: 'x' } }],
        stopReason: 'tool_calls',
      }),
      () => ({ content: 'ok', stopReason: 'end_turn' }),
    ]);

    const host = await assembleHost({
      store,
      threadId,
      llm,
      feature: new Wo18Feature(),
      observer: throwingObserver,
    });

    try {
      const outcome = await host.runCall('hello');
      expect(outcome.status).toBe('completed');
      expect(outcome.response).toBe('ok');
      expect(outcome.decisionIds).toHaveLength(2);
      expect(outcome.toolCallIds).toHaveLength(1);
      expect(sessionEventCalls).toBeGreaterThan(0);
    } finally {
      await host.dispose();
    }
  });
});
