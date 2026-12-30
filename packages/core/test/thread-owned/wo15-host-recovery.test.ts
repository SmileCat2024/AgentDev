/**
 * WO-15 宿主请求与恢复验收。
 *
 * 全部走真实 ThreadHost / ThreadEventStore / ThreadRuntime / JSONL 文件存储，
 * 模型请求使用捕获实际请求的确定性 LLM 替身；请求正文与决策位置由
 * message-blocks-oracle 独立重建后逐项比较，不手工拼装请求账本。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CoreLifecycle,
  ThreadEventStore,
  ThreadOwnedValidationError,
  ThreadRuntime,
  assembleThreadHost,
  branchThread,
  compileSessionMessages,
  openJsonlThreadStore,
  projectContextBlocks,
  projectDecisions,
  projectToolOutcomes,
  type AgentFeature,
  type BlockMessage,
  type EventEnvelope,
  type HookDeclarations,
  type LLMResponse,
  type Message,
  type ThreadHost,
  type Tool,
} from '../../src/index.js';
import { createTool } from '../../src/core/tool.js';
import {
  blockCommitted,
  headAdvanced,
  inputAccepted,
  inputConsumed,
  successorReady,
  threadCreated,
} from './helpers.js';
import {
  assertAppendOnlySessions,
  independentModel,
  independentSessionSurfaceAt,
  independentSurface,
  independentToolStructureError,
} from './message-blocks-oracle.js';
import { RecordingLLM, finalStep, meta, toolCallStep } from './wo08-helpers.js';

const roots: string[] = [];

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-wo15-'));
  roots.push(root);
  return root;
}

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function createHostThread(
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
      cause: 'wo15-create',
      initialSessionId: sessionId,
      generation,
    }),
  );
  if (result.status !== 'committed') {
    throw new Error(`thread create failed: ${result.status}`);
  }
}

function hostConfig(root: string) {
  return { name: 'wo15-host', workspaceDir: root, projectRoot: root };
}

function decisionFact(ledger: readonly EventEnvelope[], eventId: string): EventEnvelope {
  const fact = ledger.find((candidate) => candidate.eventId === eventId);
  if (!fact) throw new Error(`decision fact "${eventId}" not found`);
  return fact;
}

function expectRequestReplaysDecision(
  ledger: readonly EventEnvelope[],
  requestMessages: readonly Message[],
  decision: { readonly eventId: string; readonly contextPrefix: number },
): void {
  const fact = decisionFact(ledger, decision.eventId);
  expect(fact.kind).toBe('decision.recorded');
  expect(decision.contextPrefix).toBeGreaterThan(0);
  expect(decision.contextPrefix).toBeLessThan(fact.position);
  // 时间锚只持久化在块正文（展示用），模型请求 wire 形状不含 timestamp（旧版 enriched 口径）。
  const expected = independentSurface(ledger, decision.contextPrefix).map((block) => {
    const { timestamp: _timestamp, ...wire } = block.message as Record<string, unknown>;
    return wire;
  });
  expect(requestMessages).toEqual(expected);
}

class StatefulProbeFeature implements AgentFeature {
  readonly name = 'wo15-state';
  readonly description = 'WO-15 stateful decision continuity probe';
  static hooks: HookDeclarations = {};
  count = 0;
  restoreCalls = 0;

  getPackageInfo() {
    return null;
  }

  captureState(): unknown {
    return { count: this.count };
  }

  restoreState(snapshot: unknown): void {
    this.restoreCalls += 1;
    const state = snapshot as { count?: unknown } | null;
    this.count = typeof state?.count === 'number' ? state.count : 0;
  }
}

class BaseContextHookFeature implements AgentFeature {
  readonly name = 'wo15-base-hook';
  readonly description = 'WO-15 ContextConstruct system document probe';
  static hooks: HookDeclarations = {
    injectBaseDoc: { lifecycle: CoreLifecycle.ContextConstruct, kind: 'observe' },
  };

  getPackageInfo() {
    return null;
  }

  captureState(): unknown {
    return {};
  }

  restoreState(): void {
    // 无业务状态，仅用于提供连续 Feature State View。
  }

  injectBaseDoc(context: { readonly context?: { add(message: Message): unknown } }): void {
    context.context?.add({ role: 'system', content: 'wo15 base hook doc' });
  }
}

class ToolProbeFeature implements AgentFeature {
  readonly name = 'wo15-tools';
  readonly description = 'WO-15 host tool/effect probe';
  static hooks: HookDeclarations = {};
  executions = 0;
  restoreCalls = 0;
  readonly onSideEffect: (() => number) | undefined;

  constructor(onSideEffect?: () => number) {
    this.onSideEffect = onSideEffect;
  }

  getPackageInfo() {
    return null;
  }

  getTools(): Tool[] {
    return [
      createTool({
        name: 'wo15_echo',
        description: 'return supplied value and external effect count',
        parameters: {
          type: 'object',
          properties: { value: { type: 'string' } },
          required: ['value'],
        },
        execute: async (args) => {
          this.executions += 1;
          const effectCount = this.onSideEffect ? this.onSideEffect() : this.executions;
          return { echo: String(args.value ?? ''), effectCount };
        },
      }),
    ];
  }

  captureState(): unknown {
    return { executions: this.executions };
  }

  restoreState(snapshot: unknown): void {
    this.restoreCalls += 1;
    const state = snapshot as { executions?: unknown } | null;
    this.executions = typeof state?.executions === 'number' ? state.executions : 0;
  }
}

interface PendingHistoryHookOptions {
  readonly injectAndRewriteOnFirstCall?: boolean;
  readonly injectAtFirstStep?: boolean;
  readonly attemptHistoryEdit?: boolean;
}

class PendingHistoryHookFeature implements AgentFeature {
  readonly name = 'wo15-hooks';
  readonly description = 'WO-15 pending contribution and history edit probe';
  static hooks: HookDeclarations = {
    onCallStartPending: { lifecycle: CoreLifecycle.CallStart, kind: 'observe' },
    onStepStartEditHistory: { lifecycle: CoreLifecycle.StepStart, kind: 'observe' },
    onStepStartPending: { lifecycle: CoreLifecycle.StepStart, kind: 'observe' },
  };
  private readonly options: PendingHistoryHookOptions;
  callStartCount = 0;
  stepInjectionCount = 0;
  historyEditAttempts = 0;

  constructor(options: PendingHistoryHookOptions = {}) {
    this.options = options;
  }

  getPackageInfo() {
    return null;
  }

  captureState(): unknown {
    return {
      callStartCount: this.callStartCount,
      stepInjectionCount: this.stepInjectionCount,
    };
  }

  restoreState(snapshot: unknown): void {
    const state = snapshot as
      | { callStartCount?: unknown; stepInjectionCount?: unknown }
      | null;
    if (typeof state?.callStartCount === 'number') this.callStartCount = state.callStartCount;
    if (typeof state?.stepInjectionCount === 'number') {
      this.stepInjectionCount = state.stepInjectionCount;
    }
  }

  onCallStartPending(context: {
    readonly input?: unknown;
    readonly context?: { add(message: Message): unknown };
    readonly agent?: { setUserInput?: (value: string) => void };
  }): void {
    this.callStartCount += 1;
    if (!this.options.injectAndRewriteOnFirstCall || this.callStartCount !== 1) return;
    context.context?.add({ role: 'system', content: 'wo15-callstart-injected' });
    if (typeof context.input === 'string') {
      context.agent?.setUserInput?.(`rewritten:${context.input}`);
    }
  }

  onStepStartEditHistory(context: {
    readonly context?: {
      toJSON(): unknown;
      restore(snapshot: unknown): unknown;
    };
  }): void {
    if (!this.options.attemptHistoryEdit) return;
    if (!context.context) return;
    const snapshot = context.context.toJSON() as {
      readonly messages?: Message[];
      readonly [key: string]: unknown;
    };
    const messages = snapshot.messages ?? [];
    if (messages.length === 0) return;
    this.historyEditAttempts += 1;
    context.context.restore({
      ...snapshot,
      messages: messages.map((message, index) =>
        index === 0 ? { ...message, content: 'HACKED-COMMITTED-PREFIX' } : message,
      ),
    });
  }

  onStepStartPending(context: {
    readonly step?: unknown;
    readonly context?: { add(message: Message): unknown };
  }): void {
    if (!this.options.injectAtFirstStep || this.stepInjectionCount > 0) return;
    if (Number(context.step ?? 0) !== 0) return;
    this.stepInjectionCount += 1;
    context.context?.add({ role: 'system', content: 'wo15-step-injected-0' });
  }
}

describe('WO-15 ThreadHost request and recovery closure', () => {
  it('persists accepted input body, reconstructs requests from committed blocks and survives restart without duplicates', async () => {
    const root = await freshRoot();
    const threadId = 'wo15-input-restart';
    const store = openJsonlThreadStore({ rootDir: root });
    await createHostThread(store, threadId);

    const host1 = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new StatefulProbeFeature(), new BaseContextHookFeature()],
      systemMessage: 'wo15 base system',
      llm: new RecordingLLM([]),
      config: hostConfig(root),
    });
    const accepted = await host1.acceptInput('persisted body', {
      inputId: 'in-1',
      metadata: { origin: 'acceptance' },
      turnKind: 'user',
    });
    expect(accepted.status).toBe('accepted');
    await host1.dispose();

    // 重新打开同一存储根：接纳事实本身已携带正文。
    const store2 = openJsonlThreadStore({ rootDir: root });
    const afterAccept = await store2.readCommittedPrefix(threadId);
    const acceptedFact = afterAccept.find((fact) => fact.kind === 'input.accepted');
    expect(acceptedFact?.payload).toEqual({
      inputId: 'in-1',
      text: 'persisted body',
      metadata: { origin: 'acceptance' },
      turnKind: 'user',
    });

    const llm1 = new RecordingLLM([finalStep('answer one')]);
    const host2 = await assembleThreadHost({
      store: store2,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new StatefulProbeFeature(), new BaseContextHookFeature()],
      systemMessage: 'wo15 base system',
      llm: llm1,
      config: hostConfig(root),
    });
    try {
      const first = await host2.runNextInput();
      expect(first.status, JSON.stringify(first.error)).toBe('completed');
      expect(first.response).toBe('answer one');
      expect(llm1.requests).toHaveLength(1);
      expect(llm1.requests[0]!.messages).toEqual([
        { role: 'system', content: 'wo15 base system' },
        { role: 'system', content: 'wo15 base hook doc', source: 'wo15-base-hook' },
        { role: 'user', content: 'persisted body', source: 'thread', sourceRef: 'in-1' },
      ]);

      const duplicate = await host2.acceptInput('persisted body', { inputId: 'in-1' });
      expect(duplicate.status).toBe('duplicate');
      const conflict = await host2.acceptInput('different body', { inputId: 'in-1' });
      expect(conflict).toMatchObject({ status: 'rejected', reason: 'input_conflict' });
      const consumedAgain = await host2.runInput('in-1');
      expect(consumedAgain).toMatchObject({ status: 'rejected', reason: 'input_not_pending' });

      const afterFirst = await store2.readCommittedPrefix(threadId);
      expect(afterFirst.filter((fact) => fact.kind === 'input.accepted')).toHaveLength(1);
      expect(
        projectContextBlocks(afterFirst).blocks.filter((block) => block.kind === 'user'),
      ).toHaveLength(1);
    } finally {
      await host2.dispose();
    }

    // 再次进程级重启：新宿主从账本块编译历史，不重复输入/响应。
    const llm2 = new RecordingLLM([finalStep('answer two')]);
    const store3 = openJsonlThreadStore({ rootDir: root });
    const host3 = await assembleThreadHost({
      store: store3,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new StatefulProbeFeature(), new BaseContextHookFeature()],
      systemMessage: 'wo15 base system',
      llm: llm2,
      config: hostConfig(root),
    });
    try {
      const second = await host3.runCall('second body');
      expect(second.status, JSON.stringify(second.error)).toBe('completed');
      expect(second.response).toBe('answer two');
      const ledger = await store3.readCommittedPrefix(threadId);
      // 重启重新执行基础构造钩子，但相同基础块按幂等身份复用，不重复注入。
      expect(
        projectContextBlocks(ledger).blocks
          .filter((block) => block.message.role === 'system')
          .map((block) => block.message.content),
      ).toEqual(['wo15 base system', 'wo15 base hook doc']);
      expect(llm2.requests[0]!.messages).toEqual([
        { role: 'system', content: 'wo15 base system' },
        { role: 'system', content: 'wo15 base hook doc', source: 'wo15-base-hook' },
        { role: 'user', content: 'persisted body', source: 'thread', sourceRef: 'in-1' },
        { role: 'assistant', content: 'answer one' },
        { role: 'user', content: 'second body', source: 'thread', sourceRef: expect.any(String) },
      ]);
      const decisions = projectDecisions(ledger).decisions;
      expect(decisions).toHaveLength(2);
      expectRequestReplaysDecision(ledger, llm1.requests[0]!.messages, decisions[0]!);
      expectRequestReplaysDecision(ledger, llm2.requests[0]!.messages, decisions[1]!);
      expect(decisions.every((decision) => decision.compositionRevision === 1)).toBe(true);
      expect(decisions.every((decision) => decision.featureStateRefs.length > 0)).toBe(true);
    } finally {
      await host3.dispose();
    }
  });

  it('persists hook pending contributions and tool/result blocks in real order; in-flight input and history edits stay out of the request prefix', async () => {
    const root = await freshRoot();
    const threadId = 'wo15-tool-order';
    const store = openJsonlThreadStore({ rootDir: root });
    await createHostThread(store, threadId);
    const external = { effects: 0 };
    const feature = new ToolProbeFeature(() => {
      external.effects += 1;
      return external.effects;
    });
    const hooks = new PendingHistoryHookFeature({
      injectAndRewriteOnFirstCall: true,
      injectAtFirstStep: true,
      attemptHistoryEdit: true,
    });
    const inflight: { acceptedMatched: boolean } = { acceptedMatched: false };
    let host: ThreadHost | undefined;
    let requestPrefixSnapshot: readonly EventEnvelope[] = [];

    const llm = new RecordingLLM([
      async (messages: Message[]) => {
        expect(messages.map((message) => message.content)).toEqual([
          'wo15-callstart-injected',
          'rewritten:hello',
          'wo15-step-injected-0',
        ]);
        requestPrefixSnapshot = await store.readCommittedPrefix(threadId);
        const acceptedInflight = await host!.acceptInput('in-flight input', {
          inputId: 'inflight-1',
        });
        inflight.acceptedMatched = acceptedInflight.status === 'accepted';
        return {
          content: '',
          toolCalls: [{ id: 'wo15-call-1', name: 'wo15_echo', arguments: { value: 'x' } }],
          stopReason: 'tool_calls',
        } satisfies LLMResponse;
      },
      (messages: Message[]) => {
        expect(messages.some((message) => message.role === 'user' && message.content === 'in-flight input')).toBe(false);
        const toolMessages = messages.filter((message) => message.role === 'tool');
        expect(toolMessages).toHaveLength(1);
        expect(toolMessages[0]!.toolCallId).toBe('wo15-call-1');
        return { content: 'tool flow done', stopReason: 'stop' } satisfies LLMResponse;
      },
      (messages: Message[]) => {
        expect(messages.filter((message) => message.role === 'user').map((message) => message.content)).toEqual([
          'rewritten:hello',
          'in-flight input',
        ]);
        return { content: 'inflight done', stopReason: 'stop' } satisfies LLMResponse;
      },
    ]);

    host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [feature, hooks],
      llm,
      // 本条验证 in-flight 输入不混入当前步骤请求前缀：显式关闭步边界注入。
      injectPendingInputs: false,
      config: hostConfig(root),
    });
    try {
      const outcome = await host.runCall('hello', { inputId: 'in-1' });
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.response).toBe('tool flow done');
      expect(outcome.steps).toBe(2);
      expect(inflight.acceptedMatched).toBe(true);
      expect(external.effects).toBe(1);
      expect(feature.executions).toBe(1);
      expect(hooks.historyEditAttempts).toBeGreaterThan(0);

      const ledger = await store.readCommittedPrefix(threadId);
      const blocks = projectContextBlocks(ledger).blocks;
      expect(blocks.map((block) => [block.kind, block.message.role, block.message.content])).toEqual([
        ['system', 'system', 'wo15-callstart-injected'],
        ['user', 'user', 'rewritten:hello'],
        ['system', 'system', 'wo15-step-injected-0'],
        ['assistant', 'assistant', ''],
        ['tool', 'tool', expect.any(String)],
        ['assistant', 'assistant', 'tool flow done'],
      ]);
      expect(blocks.every((block) => block.message.content !== 'HACKED-COMMITTED-PREFIX')).toBe(true);
      const inputBlock = blocks.find((block) => block.blockId === 'input:in-1');
      expect(inputBlock?.message).toMatchObject({ role: 'user', content: 'rewritten:hello' });
      const acceptedFact = ledger.find((fact) => fact.kind === 'input.accepted');
      expect(acceptedFact?.payload).toMatchObject({ inputId: 'in-1', text: 'hello' });
      expect(
        independentToolStructureError(blocks.map((block) => block.message as BlockMessage), false),
      ).toBeNull();

      const outcomes = projectToolOutcomes(ledger);
      expect(outcomes.calls).toHaveLength(1);
      expect(outcomes.calls[0]?.status).toBe('delivered');
      expect(ledger.filter((fact) => fact.kind === 'tool.result.stored')).toHaveLength(1);
      expect(ledger.filter((fact) => fact.kind === 'tool.result.delivered')).toHaveLength(1);

      const decisions = projectDecisions(ledger).decisions;
      expect(decisions).toHaveLength(2);
      expect(decisions[0]!.contextPrefix).toBe(requestPrefixSnapshot.length);
      expectRequestReplaysDecision(ledger, llm.requests[0]!.messages, decisions[0]!);
      expectRequestReplaysDecision(ledger, llm.requests[1]!.messages, decisions[1]!);
      // 决策引用的是请求发起前固定的原点；响应产生的 assistant 块与在途接纳都在其后。
      const firstAssistantFact = ledger.find(
        (fact) =>
          fact.kind === 'block.committed'
          && (fact.payload as { readonly message?: { readonly role?: string } }).message?.role === 'assistant',
      );
      const inflightFact = ledger.find(
        (fact) =>
          fact.kind === 'input.accepted'
          && (fact.payload as { readonly inputId?: string }).inputId === 'inflight-1',
      );
      expect(firstAssistantFact).toBeDefined();
      expect(inflightFact).toBeDefined();
      expect(decisions[0]!.contextPrefix).toBeLessThan(inflightFact!.position);
      expect(inflightFact!.position).toBeLessThan(firstAssistantFact!.position);
      expect(firstAssistantFact!.position).toBeLessThan(decisionFact(ledger, decisions[0]!.eventId).position);
      // 第一条请求的原点前缀不包含在途输入；后续请求按真实顺序只包含一次。
      const firstRequestPrefix = independentSurface(requestPrefixSnapshot, requestPrefixSnapshot.length);
      expect(firstRequestPrefix.some((block) => JSON.stringify(block.message).includes('in-flight'))).toBe(false);

      // 消费在途输入：其正文来自接纳事实，旧历史不重复。
      const second = await host.runNextInput();
      expect(second.status, JSON.stringify(second.error)).toBe('completed');
      expect(second.response).toBe('inflight done');
      expect(llm.requests).toHaveLength(3);
      const finalLedger = await store.readCommittedPrefix(threadId);
      expect(finalLedger.filter((fact) => fact.kind === 'input.accepted')).toHaveLength(2);
      expect(
        projectContextBlocks(finalLedger).blocks.filter(
          (block) => block.message.role === 'user' && block.message.content === 'in-flight input',
        ),
      ).toHaveLength(1);
      const finalDecisions = projectDecisions(finalLedger).decisions;
      expect(finalDecisions).toHaveLength(3);
      expectRequestReplaysDecision(finalLedger, llm.requests[2]!.messages, finalDecisions[2]!);
      expect(
        projectContextBlocks(finalLedger).blocks.filter(
          (block) =>
            block.message.role === 'system' && block.message.content === 'wo15-callstart-injected',
        ),
      ).toHaveLength(1);
    } finally {
      await host.dispose();
    }
  });

  it('does not fabricate decisions or history after model request failure, and rejects illegal compile input without mutating the ledger', async () => {
    const root = await freshRoot();
    const threadId = 'wo15-request-failure';
    const store = openJsonlThreadStore({ rootDir: root });
    await createHostThread(store, threadId);
    const llm = new RecordingLLM([
      () => {
        throw new Error('model offline');
      },
      finalStep('after failure answer'),
    ]);
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new StatefulProbeFeature()],
      llm,
      config: hostConfig(root),
    });
    try {
      const failed = await host.runCall('first input');
      expect(failed.status).toBe('error');
      expect(failed.reason).toBe('model_request_failed');
      const afterFailure = await store.readCommittedPrefix(threadId);
      expect(afterFailure.some((fact) => fact.kind === 'decision.recorded')).toBe(false);
      expect(
        projectContextBlocks(afterFailure).blocks.some((block) => block.message.role === 'assistant'),
      ).toBe(false);
      expect(host.getMessages().map((message) => message.role)).toEqual(['user']);

      const recovered = await host.runCall('second input');
      expect(recovered.status, JSON.stringify(recovered.error)).toBe('completed');
      expect(recovered.response).toBe('after failure answer');
      const ledger = await store.readCommittedPrefix(threadId);
      expect(llm.requests[1]!.messages).toEqual([
        { role: 'user', content: 'first input', source: 'thread', sourceRef: expect.any(String) },
        { role: 'user', content: 'second input', source: 'thread', sourceRef: expect.any(String) },
      ]);
      const decisions = projectDecisions(ledger).decisions;
      expect(decisions).toHaveLength(1);
      expectRequestReplaysDecision(ledger, llm.requests[1]!.messages, decisions[0]!);
    } finally {
      await host.dispose();
    }

    // 编译契约：存在未闭合工具调用的前缀不得发给模型；失败不写入/篡改事实。
    const compileThread = 'wo15-compile-failure';
    await createHostThread(store, compileThread);
    const blockResult = await store.commit({
      threadId: compileThread,
      expectedPosition: 2,
      idempotencyKey: 'compile-block-key',
      eventId: 'compile-block-event',
      cause: 'wo15-compile',
      kind: 'block.committed',
      payload: {
        blockId: 'open-assistant',
        sourceSessionId: 's0',
        producer: 'test',
        kind: 'assistant',
        derivedFrom: [],
        message: {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'open-call', name: 'wo15_echo', arguments: { value: 'x' } }],
        },
      },
    } as never);
    expect(blockResult.status).toBe('committed');
    const prefixBeforeCompile = await store.readCommittedPrefix(compileThread);
    expect(() => compileSessionMessages(prefixBeforeCompile, 's0', prefixBeforeCompile.length)).toThrow(
      ThreadOwnedValidationError,
    );
    expect(await store.readCommittedPrefix(compileThread)).toEqual(prefixBeforeCompile);
    expect(projectDecisions(prefixBeforeCompile).decisions).toHaveLength(0);
  });

  it('restores feature state and history after runtime recovery without re-executing completed side effects, and fences late old-generation output', async () => {
    const root = await freshRoot();
    const threadId = 'wo15-recovery';
    const store = openJsonlThreadStore({ rootDir: root });
    await createHostThread(store, threadId);
    const external = { effects: 0 };
    const feature1 = new ToolProbeFeature(() => {
      external.effects += 1;
      return external.effects;
    });
    const llm1 = new RecordingLLM([
      toolCallStep([{ id: 'side-1', name: 'wo15_echo', arguments: { value: 'one' } }]),
      finalStep('first complete'),
    ]);
    const host1 = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [feature1],
      llm: llm1,
      config: hostConfig(root),
    });
    try {
      const first = await host1.runCall('first');
      expect(first.status, JSON.stringify(first.error)).toBe('completed');
      expect(first.response).toBe('first complete');
      expect(external.effects).toBe(1);
      const captured = await host1.captureFeatureStates('before-recovery');
      expect(captured[0]).toMatchObject({ featureId: 'wo15-tools', status: 'live' });
      expect((await host1.stopRuntime('simulated crash')).status).toBe('committed');
      const recovered = await host1.recoverRuntime();
      expect(recovered.status).toBe('recovered');
    } finally {
      await host1.dispose();
    }

    const feature2 = new ToolProbeFeature(() => {
      external.effects += 1;
      return external.effects;
    });
    const llm2 = new RecordingLLM([finalStep('second complete')]);
    const host2 = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 2,
      features: [feature2],
      llm: llm2,
      config: hostConfig(root),
    });
    try {
      const restored = await host2.restoreFeatureStates('runtime-recovery');
      expect(restored[0]).toMatchObject({ featureId: 'wo15-tools', status: 'restored' });
      expect(feature2.executions).toBe(1);
      const second = await host2.runCall('second');
      expect(second.status, JSON.stringify(second.error)).toBe('completed');
      expect(second.response).toBe('second complete');
      // 完成过的工具副作用不在恢复后重做。
      expect(external.effects).toBe(1);
      expect(feature2.executions).toBe(1);
      const ledger = await store.readCommittedPrefix(threadId);
      expect(llm2.requests[0]!.messages).toEqual([
        { role: 'user', content: 'first', source: 'thread', sourceRef: expect.any(String) },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'side-1', name: 'wo15_echo', arguments: { value: 'one' } }],
        },
        {
          role: 'tool',
          toolCallId: 'side-1',
          content: expect.stringContaining('one'),
          source: 'wo15-tools',
        },
        { role: 'assistant', content: 'first complete' },
        { role: 'user', content: 'second', source: 'thread', sourceRef: expect.any(String) },
      ]);
      const outcomes = projectToolOutcomes(ledger);
      expect(outcomes.calls).toHaveLength(1);
      expect(outcomes.calls[0]?.status).toBe('delivered');
      expect(ledger.filter((fact) => fact.kind === 'tool.result.stored')).toHaveLength(1);
      expect(ledger.filter((fact) => fact.kind === 'tool.result.delivered')).toHaveLength(1);
      const decisions = projectDecisions(ledger).decisions;
      expect(decisions).toHaveLength(3);
      expect(decisions.at(-1)).toMatchObject({ sessionId: 's0', generation: 2, compositionRevision: 1 });
      expectRequestReplaysDecision(ledger, llm2.requests[0]!.messages, decisions.at(-1)!);
    } finally {
      await host2.dispose();
    }

    // 旧代在途响应迟到：请求早已发出，恢复换代后才返回；不得写入 assistant/decision。
    const lateThread = 'wo15-late-generation';
    await createHostThread(store, lateThread);
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    let releaseResolve!: () => void;
    const release = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
    const lateLlm = new RecordingLLM([
      async () => {
        enteredResolve();
        await release;
        return { content: 'LATE OLD GENERATION OUTPUT', stopReason: 'stop' };
      },
    ]);
    const lateHost = await assembleThreadHost({
      store,
      threadId: lateThread,
      sessionId: 's0',
      generation: 1,
      features: [new StatefulProbeFeature()],
      llm: lateLlm,
      config: hostConfig(root),
    });
    try {
      const pendingRun = lateHost.runCall('late input');
      await entered;
      expect((await lateHost.stopRuntime('crash while in flight')).status).toBe('committed');
      const recovered = await lateHost.recoverRuntime();
      expect(recovered.status).toBe('recovered');
      releaseResolve();
      const lateOutcome = await pendingRun;
      expect(lateOutcome.status).toBe('rejected');
      expect(lateOutcome.reason).toBe('stale_generation');
      const afterLate = await store.readCommittedPrefix(lateThread);
      expect(JSON.stringify(afterLate)).not.toContain('LATE OLD GENERATION OUTPUT');
      expect(afterLate.some((fact) => fact.kind === 'decision.recorded')).toBe(false);
      expect(
        projectContextBlocks(afterLate).blocks.some((block) => block.message.role === 'assistant'),
      ).toBe(false);
      const staleAccept = await lateHost.runCall('stale after recovery');
      expect(staleAccept.status).toBe('rejected');
      expect(staleAccept.reason).toBe('stale_generation');
    } finally {
      await lateHost.dispose();
    }
    const lateLlm2 = new RecordingLLM([finalStep('after late done')]);
    const lateHost2 = await assembleThreadHost({
      store,
      threadId: lateThread,
      sessionId: 's0',
      generation: 2,
      features: [new StatefulProbeFeature()],
      llm: lateLlm2,
      config: hostConfig(root),
    });
    try {
      await lateHost2.restoreFeatureStates('after-late-recovery');
      const afterLateRun = await lateHost2.runCall('after late input');
      expect(afterLateRun.status, JSON.stringify(afterLateRun.error)).toBe('completed');
      expect(afterLateRun.response).toBe('after late done');
      const ledger = await store.readCommittedPrefix(lateThread);
      expect(JSON.stringify(ledger)).not.toContain('LATE OLD GENERATION OUTPUT');
      expect(lateLlm2.requests[0]!.messages).toEqual([
        { role: 'user', content: 'late input', source: 'thread', sourceRef: expect.any(String) },
        { role: 'user', content: 'after late input', source: 'thread', sourceRef: expect.any(String) },
      ]);
      const decisions = projectDecisions(ledger).decisions;
      expect(decisions).toHaveLength(1);
      expect(decisions[0]).toMatchObject({ generation: 2, sessionId: 's0' });
      expectRequestReplaysDecision(ledger, lateLlm2.requests[0]!.messages, decisions[0]!);
    } finally {
      await lateHost2.dispose();
    }
  });

  it('rebuilds requests from the successor Session arrangement, keeps history read-only, and isolates branched threads', async () => {
    const root = await freshRoot();
    const threadId = 'wo15-succession';
    const store = openJsonlThreadStore({ rootDir: root });
    await createHostThread(store, threadId);
    const llm1 = new RecordingLLM([finalStep('a1'), finalStep('a2')]);
    const host1 = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new StatefulProbeFeature()],
      llm: llm1,
      config: hostConfig(root),
    });
    try {
      expect((await host1.runCall('turn one', { inputId: 'u1' })).status).toBe('completed');
      expect((await host1.runCall('turn two', { inputId: 'u2' })).status).toBe('completed');
      expect(await host1.captureFeatureStates('before-succession')).toHaveLength(1);
    } finally {
      await host1.dispose();
    }

    const beforeSuccession = await store.readCommittedPrefix(threadId);
    const beforeBlocks = projectContextBlocks(beforeSuccession).blocks;
    const user1 = beforeBlocks.find((block) => block.blockId === 'input:u1')!;
    const user2 = beforeBlocks.find((block) => block.blockId === 'input:u2')!;
    const assistantBlocks = beforeBlocks.filter((block) => block.message.role === 'assistant');
    const assistant1 = assistantBlocks.find((block) => block.message.content === 'a1')!;
    const assistant2 = assistantBlocks.find((block) => block.message.content === 'a2')!;
    const s0IdsBefore = independentSessionBlockIdsFor(beforeSuccession, 's0');

    const runtime = new ThreadRuntime({ store, threadId, sessionId: 's0', generation: 1 });
    expect((await runtime.requestSuccession('s1', 'succ-1', meta('succ-request'))).status).toBe('committed');
    expect((await runtime.prepareSuccessor('succ-1', 's1', meta('succ-prepare'))).status).toBe('committed');
    const afterPrepare = await store.readCommittedPrefix(threadId);
    const ready = await store.commit(
      successorReady({
        threadId,
        expectedPosition: afterPrepare.length + 1,
        expectedGeneration: 1,
        ...meta('succ-ready'),
        successionId: 'succ-1',
        candidateSessionId: 's1',
        plan: {
          orderedBlockIds: ['folded-summary', user2.blockId, assistant2.blockId],
          newBlocks: [
            {
              blockId: 'folded-summary',
              producer: 'wo15-succession-test',
              kind: 'summary',
              derivedFrom: [user1.blockId, assistant1.blockId],
              message: { role: 'system', content: 'folded summary of turn one' },
            },
          ],
        },
      }),
    );
    expect(ready.status).toBe('committed');
    const afterReady = await store.readCommittedPrefix(threadId);
    expect(
      (
        await store.commit(
          headAdvanced({
            threadId,
            expectedPosition: afterReady.length + 1,
            expectedGeneration: 1,
            ...meta('succ-advance'),
            successionId: 'succ-1',
            fromSessionId: 's0',
            toSessionId: 's1',
          }),
        )
      ).status,
    ).toBe('committed');

    const feature2 = new StatefulProbeFeature();
    const llm2 = new RecordingLLM([finalStep('a3')]);
    const host2 = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's1',
      generation: 1,
      features: [feature2],
      llm: llm2,
      config: hostConfig(root),
    });
    try {
      const restored = await host2.restoreFeatureStates('session-succession');
      expect(restored[0]).toMatchObject({ featureId: 'wo15-state', status: 'restored' });
      const third = await host2.runCall('turn three', { inputId: 'u3' });
      expect(third.status, JSON.stringify(third.error)).toBe('completed');
      expect(third.response).toBe('a3');
      const ledger = await store.readCommittedPrefix(threadId);
      const decisions = projectDecisions(ledger).decisions;
      expect(decisions).toHaveLength(3);
      expect(decisions.at(-1)).toMatchObject({
        sessionId: 's1',
        generation: 1,
        compositionRevision: 1,
      });
      expect(decisions.at(-1)!.featureStateRefs.length).toBeGreaterThan(0);
      expectRequestReplaysDecision(ledger, llm2.requests[0]!.messages, decisions.at(-1)!);
      expect(llm2.requests[0]!.messages).toEqual([
        { role: 'system', content: 'folded summary of turn one' },
        { role: 'user', content: 'turn two', source: 'thread', sourceRef: 'u2' },
        { role: 'assistant', content: 'a2' },
        { role: 'user', content: 'turn three', source: 'thread', sourceRef: 'u3' },
      ]);
      // 旧 Session 保持只读历史：[u1,a1,u2,a2] 不变，新块只追加到 s1。
      const model = independentModel(ledger);
      expect(independentSessionBlockIdsFor(ledger, 's0')).toEqual(s0IdsBefore);
      expect(independentSessionSurfaceAt(ledger, model, 's0', ledger.length).map((b) => b.blockId)).toEqual(
        s0IdsBefore,
      );
      expect(independentSessionSurfaceAt(ledger, model, 's1', ledger.length).map((b) => b.message.content)).toEqual([
        'folded summary of turn one',
        'turn two',
        'a2',
        'turn three',
        'a3',
      ]);
      assertAppendOnlySessions(ledger);
    } finally {
      await host2.dispose();
    }

    // 分支创建独立 Thread：不复制/共享块，源 Thread 不被分支运行改写。
    const sourcePrefixBeforeBranch = await store.readCommittedPrefix(threadId);
    const branched = await branchThread({
      store,
      sourceThreadId: threadId,
      newThreadId: 'wo15-branch',
      initialSessionId: 'b0',
      generation: 1,
      createdMeta: meta('branch-create'),
    });
    expect(branched.status).toBe('branched');
    const branchLlm = new RecordingLLM([finalStep('branch answer')]);
    const branchHost = await assembleThreadHost({
      store,
      threadId: 'wo15-branch',
      sessionId: 'b0',
      generation: 1,
      features: [new StatefulProbeFeature()],
      llm: branchLlm,
      config: hostConfig(root),
    });
    try {
      const branchOutcome = await branchHost.runCall('branch input');
      expect(branchOutcome.status, JSON.stringify(branchOutcome.error)).toBe('completed');
      expect(branchLlm.requests[0]!.messages).toEqual([
        { role: 'user', content: 'branch input', source: 'thread', sourceRef: expect.any(String) },
      ]);
      const branchLedger = await store.readCommittedPrefix('wo15-branch');
      expect(projectDecisions(branchLedger).decisions).toHaveLength(1);
      expect(await store.readCommittedPrefix(threadId)).toEqual(sourcePrefixBeforeBranch);
    } finally {
      await branchHost.dispose();
    }
  });

  it('appends an existing input contribution to an explicit successor Session arrangement instead of relying on inheritance or duplicating the block', async () => {
    const root = await freshRoot();
    const threadId = 'wo15-explicit-omit-input';
    const store = openJsonlThreadStore({ rootDir: root });
    await createHostThread(store, threadId, 's0', 1);

    // 合法中间态：输入已接纳并在旧 head s0 提交输入正文块，但在 consume 前终止。
    const accepted = await store.commit(
      inputAccepted({
        threadId,
        expectedPosition: 2,
        expectedGeneration: 1,
        ...meta('explicit-accept'),
        inputId: 'in-1',
        text: 'explicit omitted input',
      }),
    );
    expect(accepted.status).toBe('committed');
    const block = await store.commit(
      blockCommitted({
        threadId,
        expectedPosition: 3,
        expectedGeneration: 1,
        ...meta('explicit-block'),
        blockId: 'input:in-1',
        sourceSessionId: 's0',
        producer: 'user-input',
        kind: 'user',
        message: { role: 'user', content: 'explicit omitted input' },
      }),
    );
    expect(block.status).toBe('committed');

    // 接续到 s1，显式编排不包含旧 input 块，只用新 preamble 作为初始内容。
    const runtime = new ThreadRuntime({ store, threadId, sessionId: 's0', generation: 1 });
    expect((await runtime.requestSuccession('s1', 'succ-explicit', meta('explicit-request'))).status).toBe('committed');
    expect((await runtime.prepareSuccessor('succ-explicit', 's1', meta('explicit-prepare'))).status).toBe('committed');
    const afterPrepare = await store.readCommittedPrefix(threadId);
    expect(
      (
        await store.commit(
          successorReady({
            threadId,
            expectedPosition: afterPrepare.length + 1,
            expectedGeneration: 1,
            ...meta('explicit-ready'),
            successionId: 'succ-explicit',
            candidateSessionId: 's1',
            plan: {
              orderedBlockIds: ['s1-preamble'],
              newBlocks: [
                {
                  blockId: 's1-preamble',
                  producer: 'wo15-test',
                  kind: 'system',
                  derivedFrom: [],
                  message: { role: 'system', content: 'successor preamble' },
                },
              ],
            },
          }),
        )
      ).status,
    ).toBe('committed');
    const afterReady = await store.readCommittedPrefix(threadId);
    expect(
      (
        await store.commit(
          headAdvanced({
            threadId,
            expectedPosition: afterReady.length + 1,
            expectedGeneration: 1,
            ...meta('explicit-advance'),
            successionId: 'succ-explicit',
            fromSessionId: 's0',
            toSessionId: 's1',
          }),
        )
      ).status,
    ).toBe('committed');

    const llm1 = new RecordingLLM([finalStep('s1 explicit answer')]);
    const host1 = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's1',
      generation: 1,
      features: [new StatefulProbeFeature()],
      llm: llm1,
      config: hostConfig(root),
    });
    try {
      const first = await host1.runNextInput();
      expect(first.status, JSON.stringify(first.error)).toBe('completed');
      expect(first.response).toBe('s1 explicit answer');
      expect(llm1.requests[0]!.messages).toEqual([
        { role: 'system', content: 'successor preamble' },
        { role: 'user', content: 'explicit omitted input' },
      ]);
      const ledger = await store.readCommittedPrefix(threadId);
      const blocks = projectContextBlocks(ledger).blocks;
      expect(blocks.filter((entry) => entry.blockId === 'input:in-1')).toHaveLength(1);
      expect(
        blocks.filter(
          (entry) =>
            entry.message.role === 'user' && entry.message.content === 'explicit omitted input',
        ),
      ).toHaveLength(1);
      const decisions = projectDecisions(ledger).decisions;
      expect(decisions).toHaveLength(1);
      expectRequestReplaysDecision(ledger, llm1.requests[0]!.messages, decisions[0]!);
    } finally {
      await host1.dispose();
    }

    // 新 head 重启后继续请求：旧输入只按稳定块身份出现一次，不再重复追加。
    const llm2 = new RecordingLLM([finalStep('s1 restart answer')]);
    const host2 = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's1',
      generation: 1,
      features: [new StatefulProbeFeature()],
      llm: llm2,
      config: hostConfig(root),
    });
    try {
      const second = await host2.runCall('after explicit restart');
      expect(second.status, JSON.stringify(second.error)).toBe('completed');
      expect(llm2.requests[0]!.messages).toEqual([
        { role: 'system', content: 'successor preamble' },
        { role: 'user', content: 'explicit omitted input' },
        { role: 'assistant', content: 's1 explicit answer' },
        { role: 'user', content: 'after explicit restart', source: 'thread', sourceRef: expect.any(String) },
      ]);
      const ledger = await store.readCommittedPrefix(threadId);
      expect(
        projectContextBlocks(ledger).blocks.filter(
          (entry) =>
            entry.message.role === 'user' && entry.message.content === 'explicit omitted input',
        ),
      ).toHaveLength(1);
      const decisions = projectDecisions(ledger).decisions;
      expect(decisions).toHaveLength(2);
      expectRequestReplaysDecision(ledger, llm2.requests[0]!.messages, decisions[1]!);
    } finally {
      await host2.dispose();
    }
  });

  it('repairs a consumed input whose contribution block was never committed, without duplicating it after restart', async () => {
    const root = await freshRoot();
    const threadId = 'wo15-consumed-without-block';
    const store = openJsonlThreadStore({ rootDir: root });
    await createHostThread(store, threadId, 's0', 1);

    // 反向合法窗口：consume 已成立，但输入正文贡献块尚未提交。
    expect(
      (
        await store.commit(
          inputAccepted({
            threadId,
            expectedPosition: 2,
            expectedGeneration: 1,
            ...meta('reverse-accept'),
            inputId: 'reverse-1',
            text: 'reverse consumed body',
          }),
        )
      ).status,
    ).toBe('committed');
    expect(
      (
        await store.commit(
          inputConsumed({
            threadId,
            expectedPosition: 3,
            expectedGeneration: 1,
            ...meta('reverse-consume'),
            inputId: 'reverse-1',
            sessionId: 's0',
          }),
        )
      ).status,
    ).toBe('committed');

    const llm1 = new RecordingLLM([finalStep('after reverse recovery')]);
    const host1 = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new StatefulProbeFeature()],
      llm: llm1,
      config: hostConfig(root),
    });
    const afterAssembly = await store.readCommittedPrefix(threadId);
    expect(
      projectContextBlocks(afterAssembly).surface.map((entry) => entry.message),
    ).toEqual([
      {
        role: 'user',
        content: 'reverse consumed body',
        source: 'thread',
        sourceRef: 'reverse-1',
        timestamp: expect.any(Number),
      },
    ]);
    try {
      const next = await host1.runCall('next input');
      expect(next.status, JSON.stringify(next.error)).toBe('completed');
      expect(next.response).toBe('after reverse recovery');
      expect(llm1.requests[0]!.messages).toEqual([
        { role: 'user', content: 'reverse consumed body', source: 'thread', sourceRef: 'reverse-1' },
        { role: 'user', content: 'next input', source: 'thread', sourceRef: expect.any(String) },
      ]);
      const ledger = await store.readCommittedPrefix(threadId);
      expect(
        projectContextBlocks(ledger).blocks.filter(
          (entry) =>
            entry.message.role === 'user' && entry.message.content === 'reverse consumed body',
        ),
      ).toHaveLength(1);
      const decisions = projectDecisions(ledger).decisions;
      expect(decisions).toHaveLength(1);
      expectRequestReplaysDecision(ledger, llm1.requests[0]!.messages, decisions[0]!);
    } finally {
      await host1.dispose();
    }

    const llm2 = new RecordingLLM([finalStep('after reverse restart')]);
    const host2 = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new StatefulProbeFeature()],
      llm: llm2,
      config: hostConfig(root),
    });
    try {
      const third = await host2.runCall('third input');
      expect(third.status, JSON.stringify(third.error)).toBe('completed');
      expect(llm2.requests[0]!.messages).toEqual([
        { role: 'user', content: 'reverse consumed body', source: 'thread', sourceRef: 'reverse-1' },
        { role: 'user', content: 'next input', source: 'thread', sourceRef: expect.any(String) },
        { role: 'assistant', content: 'after reverse recovery' },
        { role: 'user', content: 'third input', source: 'thread', sourceRef: expect.any(String) },
      ]);
      const ledger = await store.readCommittedPrefix(threadId);
      expect(
        projectContextBlocks(ledger).blocks.filter(
          (entry) =>
            entry.message.role === 'user' && entry.message.content === 'reverse consumed body',
        ),
      ).toHaveLength(1);
      const decisions = projectDecisions(ledger).decisions;
      expect(decisions).toHaveLength(2);
      expectRequestReplaysDecision(ledger, llm2.requests[0]!.messages, decisions[1]!);
    } finally {
      await host2.dispose();
    }
  });

  it('does not materialize an unconsumed accepted input into the Session request', async () => {
    const root = await freshRoot();
    const threadId = 'wo15-unconsumed-input';
    const store = openJsonlThreadStore({ rootDir: root });
    await createHostThread(store, threadId, 's0', 1);
    expect(
      (
        await store.commit(
          inputAccepted({
            threadId,
            expectedPosition: 2,
            expectedGeneration: 1,
            ...meta('pending-accept'),
            inputId: 'pending-1',
            text: 'pending unprocessed body',
          }),
        )
      ).status,
    ).toBe('committed');

    const llm = new RecordingLLM([finalStep('only consumed input')]);
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new StatefulProbeFeature()],
      llm,
      // 本条验证未消费的已接纳输入不物化进本次请求：显式关闭步边界注入。
      injectPendingInputs: false,
      config: hostConfig(root),
    });
    try {
      const outcome = await host.runCall('actual input', { inputId: 'actual-1' });
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(llm.requests[0]!.messages).toEqual([
        { role: 'user', content: 'actual input', source: 'thread', sourceRef: 'actual-1' },
      ]);
      const ledger = await store.readCommittedPrefix(threadId);
      expect(
        projectContextBlocks(ledger).blocks.some(
          (entry) =>
            entry.message.role === 'user' && entry.message.content === 'pending unprocessed body',
        ),
      ).toBe(false);
      expect((await store.readProjection(threadId)).pendingInputIds).toEqual(['pending-1']);
      const decisions = projectDecisions(ledger).decisions;
      expect(decisions).toHaveLength(1);
      expectRequestReplaysDecision(ledger, llm.requests[0]!.messages, decisions[0]!);
    } finally {
      await host.dispose();
    }
  });
});

function independentSessionBlockIdsFor(
  ledger: readonly EventEnvelope[],
  sessionId: string,
): readonly string[] {
  const model = independentModel(ledger);
  const surface = independentSessionSurfaceAt(ledger, model, sessionId, ledger.length);
  return surface.map((block) => block.blockId);
}
