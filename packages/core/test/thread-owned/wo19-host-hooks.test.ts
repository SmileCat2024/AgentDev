/**
 * WO-19：ThreadHost Hook 补齐（O3）。
 *
 * 全部走真实 `ThreadHost` / `ThreadEventStore` / `ThreadRuntime`，模型与工具均为确定性替身，
 * 不触发真实网络请求。覆盖：
 * - PreCallStart 准入 guard：拒绝时返回 rejected/admission_denied，不消费输入、不写账本事实、
 *   不发 call.start / turn.started；随后可用 runInput(inputId) 执行其它输入；
 * - PreCallStart 允许：上下文形状（input / options / metadata / agent）与既有 Hook 顺序；
 * - TurnInterrupted：AbortSignal 取消（预取消与中途取消）各派发一次，未取消不派发；
 * - 其余 Hook 上下文逐字段回归（CallStart / StepStart / StepFinish / ToolUse / ToolFinished /
 *   CallFinish / TurnSettled）。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  assembleThreadHost,
  CoreLifecycle,
  Decision,
  openJsonlThreadStore,
  type AgentFeature,
  type CallFinishContext,
  type CallStartContext,
  type DecisionResult,
  type HookDeclarations,
  type LLMClient,
  type LLMResponse,
  type Message,
  type Notification,
  type PreCallStartContext,
  type SessionEvent,
  type StepFinishDecisionContext,
  type StepStartContext,
  type ThreadEventStore,
  type ThreadHostObservationScope,
  type ThreadHostObserver,
  type Tool,
  type ToolContext,
  type ToolFinishedDecisionContext,
  type TurnInterruptedContext,
  type TurnSettledContext,
} from '../../src/index.js';
import { Context } from '../../src/core/context.js';
import { createTool } from '../../src/core/tool.js';
import { threadCreated } from './helpers.js';

const roots: string[] = [];

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-wo19-'));
  roots.push(root);
  return root;
}

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

type ScriptStep = (messages: Message[], tools: Tool[]) => LLMResponse | Promise<LLMResponse>;

class ScriptedLLM implements LLMClient {
  readonly modelName = 'wo19-scripted-model';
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

class Wo19HooksFeature implements AgentFeature {
  readonly name = 'wo19-hooks';
  readonly description = 'WO-19 hook context alignment test feature';
  static hooks: HookDeclarations = {
    admitCall: { lifecycle: CoreLifecycle.PreCallStart, kind: 'guard' },
    observeCallStart: { lifecycle: CoreLifecycle.CallStart, kind: 'observe' },
    observeStepStart: { lifecycle: CoreLifecycle.StepStart, kind: 'observe' },
    guardStepFinish: { lifecycle: CoreLifecycle.StepFinish, kind: 'guard' },
    guardToolUse: { lifecycle: CoreLifecycle.ToolUse, kind: 'guard' },
    observeToolFinished: { lifecycle: CoreLifecycle.ToolFinished, kind: 'observe' },
    observeCallFinish: { lifecycle: CoreLifecycle.CallFinish, kind: 'observe' },
    observeTurnInterrupted: { lifecycle: CoreLifecycle.TurnInterrupted, kind: 'observe' },
    observeTurnSettled: { lifecycle: CoreLifecycle.TurnSettled, kind: 'observe' },
  };

  denyPredicate?: (ctx: PreCallStartContext) => boolean;
  abortController?: AbortController;

  executions = 0;
  order: string[] = [];
  preCallContexts: PreCallStartContext[] = [];
  callStartContexts: CallStartContext[] = [];
  stepStartContexts: StepStartContext[] = [];
  stepFinishContexts: StepFinishDecisionContext[] = [];
  toolUseContexts: ToolContext[] = [];
  toolFinishedContexts: ToolFinishedDecisionContext[] = [];
  callFinishContexts: CallFinishContext[] = [];
  turnInterruptedContexts: TurnInterruptedContext[] = [];
  turnSettledContexts: TurnSettledContext[] = [];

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
          this.executions += 1;
          return { echo: String(args.text ?? '') };
        },
      }),
      createTool({
        name: 'wait',
        description: 'wait tool used to verify StepFinish waitCalled',
        execute: async () => {
          this.executions += 1;
          return 'waited';
        },
      }),
      createTool({
        name: 'abort_tool',
        description: 'aborts the run while the tool is executing',
        execute: async () => {
          this.executions += 1;
          this.abortController?.abort();
          return 'aborted';
        },
      }),
    ];
  }

  admitCall(ctx: PreCallStartContext): DecisionResult {
    this.order.push('precall');
    this.preCallContexts.push(ctx);
    return this.denyPredicate?.(ctx)
      ? { action: Decision.Deny, reason: 'held for user' }
      : Decision.Continue;
  }

  observeCallStart(ctx: CallStartContext): void {
    this.order.push('callstart');
    this.callStartContexts.push(ctx);
  }

  observeStepStart(ctx: StepStartContext): void {
    this.order.push('stepstart');
    this.stepStartContexts.push(ctx);
  }

  guardToolUse(ctx: ToolContext): DecisionResult {
    this.order.push('tooluse');
    this.toolUseContexts.push(ctx);
    return Decision.Continue;
  }

  observeToolFinished(ctx: ToolFinishedDecisionContext): void {
    this.order.push('toolfinished');
    this.toolFinishedContexts.push(ctx);
  }

  guardStepFinish(ctx: StepFinishDecisionContext): DecisionResult {
    this.order.push('stepfinish');
    this.stepFinishContexts.push(ctx);
    return Decision.Continue;
  }

  observeCallFinish(ctx: CallFinishContext): void {
    this.order.push('callfinish');
    this.callFinishContexts.push(ctx);
  }

  observeTurnInterrupted(ctx: TurnInterruptedContext): void {
    this.order.push('turninterrupted');
    this.turnInterruptedContexts.push(ctx);
  }

  observeTurnSettled(ctx: TurnSettledContext): void {
    this.order.push('turnsettled');
    this.turnSettledContexts.push(ctx);
  }

  captureState(): unknown {
    return { executions: this.executions };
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
      cause: 'wo19-create',
      initialSessionId: sessionId,
      generation,
    }),
  );
  if (result.status !== 'committed') {
    throw new Error(`thread create failed: ${result.status}`);
  }
}

interface ObservationRecord {
  readonly notifications: Array<{ readonly notification: Notification; readonly scope: ThreadHostObservationScope }>;
  readonly sessionEvents: Array<{ readonly event: SessionEvent; readonly scope: ThreadHostObservationScope }>;
}

function createObserver(record: ObservationRecord): ThreadHostObserver {
  return {
    onNotification(notification, scope) {
      record.notifications.push({ notification, scope });
    },
    onSessionEvent(event, scope) {
      record.sessionEvents.push({ event, scope });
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
  readonly injectPendingInputs?: boolean;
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
    ...(input.injectPendingInputs !== undefined
      ? { injectPendingInputs: input.injectPendingInputs }
      : {}),
    config: { name: 'wo19-host' },
  });
}

describe('WO-19 ThreadHost hooks (O3)', () => {
  it('denies PreCallStart before call side effects, keeps input pending and allows another input', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo19-admission-deny';
    await createThread(store, threadId);
    const observed: ObservationRecord = { notifications: [], sessionEvents: [] };
    const llm = new ScriptedLLM([() => ({ content: 'allowed answer', stopReason: 'end_turn' })]);
    const feature = new Wo19HooksFeature();
    feature.denyPredicate = (ctx) => ctx.input === 'blocked input';

    const host = await assembleHost({
      store,
      threadId,
      llm,
      feature,
      observer: createObserver(observed),
      // 本条验证被拒输入保持 pending 且不进入本次执行：显式关闭步边界注入。
      injectPendingInputs: false,
    });

    try {
      const blocked = await host.acceptInput('blocked input', {
        inputId: 'input-blocked',
        metadata: { channel: 'input', source: 'platform.workthread', sourceRef: 'cmd-9' },
        turnKind: 'reminder',
      });
      expect(blocked.status).toBe('accepted');
      const allowed = await host.acceptInput('allowed input', { inputId: 'input-allowed' });
      expect(allowed.status).toBe('accepted');

      const denied = await host.runInput('input-blocked', { metadata: { override: 'yes' } });
      expect(denied.status).toBe('rejected');
      expect(denied.reason).toBe('admission_denied');
      expect(denied.inputId).toBe('input-blocked');
      expect(denied.error).toEqual({ code: 'admission_denied', message: 'held for user' });
      expect(denied.facts).toEqual([]);
      expect(denied.decisionIds).toEqual([]);
      expect(denied.toolCallIds).toEqual([]);

      expect(feature.preCallContexts).toHaveLength(1);
      const admission = feature.preCallContexts[0]!;
      expect(admission.input).toBe('blocked input');
      expect(admission.options).toEqual({
        kind: 'reminder',
        source: 'platform.workthread',
        sourceRef: 'cmd-9',
      });
      expect(admission.metadata).toEqual({
        channel: 'input',
        source: 'platform.workthread',
        sourceRef: 'cmd-9',
        override: 'yes',
      });
      expect(admission.agent as unknown).toBe(host.getAgentFacade());

      // 拒绝：输入不消费、不写任何账本事实、无本轮开始后的通知与事件。
      const prefixAfterDeny = await store.readCommittedPrefix(threadId);
      expect(prefixAfterDeny.some((fact) => fact.kind === 'input.consumed')).toBe(false);
      expect(prefixAfterDeny.some((fact) => fact.kind === 'hook.effect.recorded')).toBe(false);
      const projectionAfterDeny = await store.readProjection(threadId);
      expect(projectionAfterDeny.pendingInputIds).toEqual(['input-blocked', 'input-allowed']);
      expect(observed.sessionEvents).toEqual([]);
      expect(
        observed.notifications.some(({ notification }) => notification.type === 'call.start'),
      ).toBe(false);
      expect(
        observed.notifications.some(({ notification }) => notification.type === 'call.finish'),
      ).toBe(false);
      expect(llm.chatCalls).toBe(0);
      expect(feature.callStartContexts).toHaveLength(0);
      expect(host.getCurrentTurnId()).toBeNull();

      // 按 inputId 选择另一条输入，绕过被拒输入正常执行。
      const success = await host.runInput('input-allowed');
      expect(success.status).toBe('completed');
      expect(success.inputId).toBe('input-allowed');
      expect(success.response).toBe('allowed answer');
      expect(llm.chatCalls).toBe(1);
      expect(feature.preCallContexts.map((ctx) => ctx.input)).toEqual([
        'blocked input',
        'allowed input',
      ]);
      expect(feature.callStartContexts).toHaveLength(1);
      expect(feature.callStartContexts[0]?.input).toBe('allowed input');

      const prefixAfterAllow = await store.readCommittedPrefix(threadId);
      const consumedIds = prefixAfterAllow
        .filter((fact) => fact.kind === 'input.consumed')
        .map((fact) => (fact.payload as { inputId?: string }).inputId);
      expect(consumedIds).toEqual(['input-allowed']);
      expect(prefixAfterAllow.some((fact) => fact.kind === 'hook.effect.recorded')).toBe(false);
      const projectionAfterAllow = await store.readProjection(threadId);
      expect(projectionAfterAllow.pendingInputIds).toEqual(['input-blocked']);
      expect(
        observed.sessionEvents.filter(({ event }) => event.type === 'turn.started'),
      ).toHaveLength(1);
    } finally {
      await host.dispose();
    }
  });

  it('runs PreCallStart before CallStart and keeps the existing hook lifecycle on allow', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo19-admission-allow';
    await createThread(store, threadId);
    const llm = new ScriptedLLM([() => ({ content: 'ok', stopReason: 'end_turn' })]);
    const feature = new Wo19HooksFeature();

    const host = await assembleHost({ store, threadId, llm, feature });

    try {
      const outcome = await host.runCall('hello');
      expect(outcome.status).toBe('completed');
      expect(outcome.response).toBe('ok');

      expect(feature.preCallContexts).toHaveLength(1);
      const admission = feature.preCallContexts[0]!;
      expect(admission.input).toBe('hello');
      expect(admission.options).toEqual({ kind: 'user' });
      expect(admission.metadata).toBeUndefined();
      expect(admission.agent as unknown).toBe(host.getAgentFacade());

      expect(feature.order).toEqual([
        'precall',
        'callstart',
        'stepstart',
        'stepfinish',
        'callfinish',
        'turnsettled',
      ]);
      expect(feature.callStartContexts[0]).toMatchObject({
        input: 'hello',
        isFirstCall: true,
        turnKind: 'user',
      });
    } finally {
      await host.dispose();
    }
  });

  it('dispatches TurnInterrupted once when the AbortSignal cancels the run before execution', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo19-interrupted-pre-aborted';
    await createThread(store, threadId);
    const observed: ObservationRecord = { notifications: [], sessionEvents: [] };
    const llm = new ScriptedLLM([() => ({ content: 'never called', stopReason: 'end_turn' })]);
    const feature = new Wo19HooksFeature();

    const host = await assembleHost({
      store,
      threadId,
      llm,
      feature,
      observer: createObserver(observed),
    });

    try {
      const controller = new AbortController();
      controller.abort();
      const outcome = await host.runCall('interrupt me', { signal: controller.signal });

      expect(outcome.status).toBe('cancelled');
      expect(outcome.reason).toBe('cancelled');
      expect(llm.chatCalls).toBe(0);

      expect(feature.turnInterruptedContexts).toHaveLength(1);
      const interrupted = feature.turnInterruptedContexts[0]!;
      expect(interrupted.turnId.length).toBeGreaterThan(0);
      expect(interrupted.runtimeInstanceId).toBe(`${threadId}:s0:1`);
      expect(interrupted.cause).toBeNull();
      expect(typeof interrupted.revokedAt).toBe('number');
      expect(interrupted.callActive).toBe(true);
      expect(interrupted.agent as unknown).toBe(host.getAgentFacade());

      expect(feature.turnSettledContexts).toHaveLength(1);
      expect(feature.turnSettledContexts[0]?.turnId).toBe(interrupted.turnId);
      expect(feature.turnSettledContexts[0]?.revoked).toBe(false);
      expect(feature.turnSettledContexts[0]?.cause).toBeNull();

      expect(feature.callFinishContexts).toHaveLength(1);
      expect(feature.callFinishContexts[0]?.completed).toBe(false);
      expect(feature.callFinishContexts[0]?.finishReason).toBe('cancelled');

      const sessionTypes = observed.sessionEvents.map(({ event }) => event.type);
      expect(sessionTypes).toEqual(['turn.started', 'turn.cancelled']);
      expect(sessionTypes.filter((type) => type === 'turn.cancelled')).toHaveLength(1);
      expect(
        observed.notifications.filter(({ notification }) => notification.type === 'call.finish'),
      ).toHaveLength(1);
      expect(
        observed.notifications.filter(({ notification }) => notification.type === 'execution.finish'),
      ).toHaveLength(1);
      expect(feature.order.filter((entry) => entry === 'turninterrupted')).toHaveLength(1);
      expect(feature.order.indexOf('turninterrupted')).toBeLessThan(
        feature.order.indexOf('callfinish'),
      );
    } finally {
      await host.dispose();
    }
  });

  it('dispatches TurnInterrupted exactly once when abort happens during tool execution', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo19-interrupted-mid-run';
    await createThread(store, threadId);
    const observed: ObservationRecord = { notifications: [], sessionEvents: [] };
    const llm = new ScriptedLLM([
      () => ({
        content: 'calling abort tool',
        toolCalls: [{ id: 'abort-1', name: 'abort_tool', arguments: {} }],
        stopReason: 'tool_calls',
      }),
      () => ({ content: 'must not be called', stopReason: 'end_turn' }),
    ]);
    const feature = new Wo19HooksFeature();
    const controller = new AbortController();
    feature.abortController = controller;

    const host = await assembleHost({
      store,
      threadId,
      llm,
      feature,
      observer: createObserver(observed),
    });

    try {
      const outcome = await host.runCall('abort during tool', { signal: controller.signal });

      expect(outcome.status).toBe('cancelled');
      expect(outcome.reason).toBe('cancelled');
      expect(llm.chatCalls).toBe(1);
      expect(feature.turnInterruptedContexts).toHaveLength(1);
      expect(feature.turnInterruptedContexts[0]?.cause).toBeNull();
      expect(feature.turnInterruptedContexts[0]?.callActive).toBe(true);
      expect(feature.turnInterruptedContexts[0]?.turnId).toBe(
        feature.turnSettledContexts[0]?.turnId,
      );
      expect(feature.callFinishContexts).toHaveLength(1);
      expect(feature.turnSettledContexts).toHaveLength(1);
      expect(feature.order.filter((entry) => entry === 'turninterrupted')).toHaveLength(1);
      expect(
        observed.sessionEvents.filter(({ event }) => event.type === 'turn.cancelled'),
      ).toHaveLength(1);
      expect(
        observed.sessionEvents.filter(({ event }) => event.type === 'turn.started'),
      ).toHaveLength(1);
      expect(
        observed.notifications.filter(({ notification }) => notification.type === 'call.finish'),
      ).toHaveLength(1);
    } finally {
      await host.dispose();
    }
  });

  it('does not dispatch TurnInterrupted when the run is not aborted', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo19-not-interrupted';
    await createThread(store, threadId);
    const llm = new ScriptedLLM([() => ({ content: 'done', stopReason: 'end_turn' })]);
    const feature = new Wo19HooksFeature();

    const host = await assembleHost({ store, threadId, llm, feature });

    try {
      const outcome = await host.runCall('normal run');
      expect(outcome.status).toBe('completed');
      expect(feature.turnInterruptedContexts).toEqual([]);
      expect(feature.turnSettledContexts).toHaveLength(1);
      expect(feature.turnSettledContexts[0]?.revoked).toBe(false);
    } finally {
      await host.dispose();
    }
  });

  it('populates hook contexts with the legacy field shapes across the call lifecycle', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo19-context-fields';
    await createThread(store, threadId);
    const llm = new ScriptedLLM([
      () => ({
        content: 'calling wait',
        toolCalls: [{ id: 'wait-1', name: 'wait', arguments: {} }],
        stopReason: 'tool_calls',
      }),
      () => ({ content: 'done', stopReason: 'end_turn' }),
    ]);
    const feature = new Wo19HooksFeature();

    const host = await assembleHost({ store, threadId, llm, feature });

    try {
      const outcome = await host.runCall('run wait');
      expect(outcome.status).toBe('completed');
      expect(outcome.steps).toBe(2);

      expect(feature.order).toEqual([
        'precall',
        'callstart',
        'stepstart',
        'tooluse',
        'toolfinished',
        'stepfinish',
        'stepstart',
        'stepfinish',
        'callfinish',
        'turnsettled',
      ]);

      const callStart = feature.callStartContexts[0]!;
      expect(callStart.input).toBe('run wait');
      expect(callStart.isFirstCall).toBe(true);
      expect(callStart.turnKind).toBe('user');
      expect(callStart.context).toBeInstanceOf(Context);
      expect(callStart.agent).toBe(host.getAgentFacade());
      expect(callStart.metadata).toBeUndefined();

      expect(feature.stepStartContexts).toHaveLength(2);
      feature.stepStartContexts.forEach((ctx, index) => {
        expect(ctx.step).toBe(index);
        expect(ctx.callIndex).toBe(0);
        expect(ctx.input).toBe('run wait');
        expect(ctx.context).toBeInstanceOf(Context);
        expect(ctx.agent).toBe(host.getAgentFacade());
      });

      const toolUse = feature.toolUseContexts[0]!;
      expect(toolUse.call.name).toBe('wait');
      expect(toolUse.call.id).toBe('wait-1');
      expect(toolUse.tool.name).toBe('wait');
      expect(toolUse.step).toBe(0);
      expect(toolUse.input).toBe('run wait');
      expect(toolUse.context).toBeInstanceOf(Context);
      expect(toolUse.getFeature('wo19-hooks')).toBe(feature);
      expect(toolUse.getFeature('missing-feature')).toBeUndefined();

      const toolFinished = feature.toolFinishedContexts[0]!;
      expect(toolFinished.toolName).toBe('wait');
      expect(toolFinished.success).toBe(true);
      expect(toolFinished.data).toBe('waited');
      expect(toolFinished.delivered?.success).toBe(true);
      expect(toolFinished.call.name).toBe('wait');
      expect(toolFinished.tool.name).toBe('wait');
      expect(toolFinished.step).toBe(0);
      expect(toolFinished.input).toBe('run wait');
      expect(toolFinished.context).toBeInstanceOf(Context);
      expect(toolFinished.getFeature('wo19-hooks')).toBe(feature);
      expect(toolFinished.duration).toBeGreaterThanOrEqual(0);

      expect(feature.stepFinishContexts).toHaveLength(2);
      const step0Finish = feature.stepFinishContexts[0]!;
      expect(step0Finish.step).toBe(0);
      expect(step0Finish.callIndex).toBe(0);
      expect(step0Finish.input).toBe('run wait');
      expect(step0Finish.llmResponse.content).toBe('calling wait');
      expect(step0Finish.toolCallsCount).toBe(1);
      expect(step0Finish.waitCalled).toBe(true);
      expect(step0Finish.hasActiveSubAgents).toBe(false);
      expect(step0Finish.hasPendingMessages).toBe(false);
      expect(step0Finish.hasPendingWakeups).toBe(false);
      expect(step0Finish.context).toBeInstanceOf(Context);
      expect(step0Finish.agent).toBe(host.getAgentFacade());

      const step1Finish = feature.stepFinishContexts[1]!;
      expect(step1Finish.step).toBe(1);
      expect(step1Finish.callIndex).toBe(0);
      expect(step1Finish.llmResponse.content).toBe('done');
      expect(step1Finish.toolCallsCount).toBe(0);
      expect(step1Finish.waitCalled).toBe(false);
      expect(step1Finish.hasActiveSubAgents).toBe(false);
      expect(step1Finish.hasPendingMessages).toBe(false);
      expect(step1Finish.hasPendingWakeups).toBe(false);

      expect(feature.callFinishContexts).toHaveLength(1);
      const callFinish = feature.callFinishContexts[0]!;
      expect(callFinish.input).toBe('run wait');
      expect(callFinish.response).toBe('done');
      expect(callFinish.steps).toBe(2);
      expect(callFinish.completed).toBe(true);
      expect(callFinish.finishReason).toBe('completed');
      expect(callFinish.outcome.status).toBe('completed');
      expect(callFinish.context).toBeInstanceOf(Context);

      expect(feature.turnSettledContexts).toHaveLength(1);
      const settled = feature.turnSettledContexts[0]!;
      expect(settled.turnId.length).toBeGreaterThan(0);
      expect(settled.runtimeInstanceId).toBe(`${threadId}:s0:1`);
      expect(settled.outcome.status).toBe('completed');
      expect(settled.revoked).toBe(false);
      expect(settled.cause).toBeNull();
      expect(settled.agent as unknown).toBe(host.getAgentFacade());
      expect(feature.turnInterruptedContexts).toEqual([]);
    } finally {
      await host.dispose();
    }
  });
});
