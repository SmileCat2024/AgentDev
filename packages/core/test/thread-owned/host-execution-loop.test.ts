/**
 * ThreadHost 执行循环与原 Agent 的对照回归（真实 ThreadHost / store / 确定性脚本 LLM）。
 *
 * 覆盖：
 * - 多工具结果：exclusive 批次整批拒绝、parallelizable 并发且结果按原始顺序落块与交付；
 * - 失败/中断/恢复：工具超时终止协议、外部中断竞态与批内剩余结果补齐；
 * - 连续两次输入；
 * - StepFinish 与 pending/wait：pendingWakeups 挂起终态；
 * - 正常/异常终态：输出截断、空响应重试。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CoreLifecycle,
  Decision,
  assembleThreadHost,
  openJsonlThreadStore,
  projectContextBlocks,
  projectToolOutcomes,
  type AgentFeature,
  type DecisionResult,
  type HookDeclarations,
  type LLMClient,
  type LLMResponse,
  type Message,
  type StepFinishDecisionContext,
  type ThreadEventStore,
  type ThreadHost,
  type Tool,
  type ToolExecutionContext,
} from '../../src/index.js';
import { createTool } from '../../src/core/tool.js';
import { createThread, finalStep, toolCallStep } from './wo08-helpers.js';

const roots: string[] = [];

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-host-exec-'));
  roots.push(root);
  return root;
}

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

class ScriptedLLM implements LLMClient {
  readonly modelName = 'host-exec-scripted-model';
  chatCalls = 0;
  readonly requests: Message[][] = [];
  private readonly steps: Array<(messages: Message[]) => LLMResponse | Promise<LLMResponse>>;

  constructor(steps: Array<(messages: Message[]) => LLMResponse | Promise<LLMResponse>>) {
    this.steps = [...steps];
  }

  async chat(messages: Message[]): Promise<LLMResponse> {
    this.chatCalls += 1;
    this.requests.push(messages.map((message) => ({ ...message })));
    const next = this.steps.shift();
    if (!next) throw new Error('ScriptedLLM exhausted: unexpected extra model request');
    return next(messages);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class HookFeature implements AgentFeature {
  readonly name: string;
  readonly description = 'host execution loop probe feature';
  static hooks: HookDeclarations = {
    guardStepFinish: { lifecycle: CoreLifecycle.StepFinish, kind: 'guard' },
  };
  stepFinishCalls = 0;
  stepFinishContexts: StepFinishDecisionContext[] = [];
  private readonly decide?: (ctx: StepFinishDecisionContext) => DecisionResult;

  constructor(
    name: string,
    options: {
      readonly tools?: Tool[];
      readonly decide?: (ctx: StepFinishDecisionContext) => DecisionResult;
    } = {},
  ) {
    this.name = name;
    this.tools = options.tools ?? [];
    this.decide = options.decide;
  }

  private readonly tools: Tool[];

  getTools(): Tool[] {
    return this.tools;
  }

  guardStepFinish(ctx: StepFinishDecisionContext): DecisionResult {
    this.stepFinishCalls += 1;
    this.stepFinishContexts.push(ctx);
    return this.decide?.(ctx) ?? Decision.Continue;
  }

  captureState(): unknown {
    return { stepFinishCalls: this.stepFinishCalls };
  }

  restoreState(): void {
    // 本回归不依赖业务状态恢复。
  }
}

async function assembleHost(
  store: ThreadEventStore,
  threadId: string,
  feature: AgentFeature,
  llm: LLMClient,
  options: { readonly maxSteps?: number; readonly injectPendingInputs?: boolean } = {},
): Promise<ThreadHost> {
  return assembleThreadHost({
    store,
    threadId,
    sessionId: 's0',
    generation: 1,
    features: [feature],
    llm,
    ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
    ...(options.injectPendingInputs !== undefined
      ? { injectPendingInputs: options.injectPendingInputs }
      : {}),
    config: { name: 'host-execution-loop' },
  });
}

describe('ThreadHost execution loop parity', () => {
  it('rejects an exclusive mixed batch as a whole and lets the model retry', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-exec-exclusive';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const executed: string[] = [];
    const tools: Tool[] = [
      createTool({
        name: 'checkpoint',
        description: 'exclusive checkpoint',
        executionMode: 'exclusive',
        execute: async () => {
          executed.push('checkpoint');
          return 'checkpoint created';
        },
      }),
      createTool({
        name: 'read_file',
        description: 'normal read',
        execute: async () => {
          executed.push('read_file');
          return 'file content';
        },
      }),
    ];
    const llm = new ScriptedLLM([
      () => ({
        content: 'Calling both.',
        toolCalls: [
          { id: 'tc-1', name: 'checkpoint', arguments: {} },
          { id: 'tc-2', name: 'read_file', arguments: {} },
        ],
        stopReason: 'tool_calls',
      }),
      (messages) => {
        const toolMessages = messages.filter((message) => message.role === 'tool');
        expect(toolMessages).toHaveLength(2);
        expect(toolMessages.every((message) => String(message.content).includes('must be the only tool call'))).toBe(true);
        return {
          content: 'Retrying with only checkpoint.',
          toolCalls: [{ id: 'tc-3', name: 'checkpoint', arguments: {} }],
          stopReason: 'tool_calls',
        };
      },
      () => ({ content: 'Task completed.', stopReason: 'stop' }),
    ]);
    const feature = new HookFeature('exec-exclusive', { tools });
    const host = await assembleHost(store, threadId, feature, llm);
    try {
      const outcome = await host.runCall('run exclusive batch');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(executed).toEqual(['checkpoint']);
      const blocks = projectContextBlocks(await store.readCommittedPrefix(threadId)).blocks;
      const rejected = blocks.filter(
        (block) => block.message.role === 'tool' && String(block.message.content).includes('must be the only tool call'),
      );
      expect(rejected).toHaveLength(2);
    } finally {
      await host.dispose();
    }
  });

  it('executes parallelizable tools concurrently and delivers results in original call order', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-exec-parallel';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    let firstResolved = false;
    let secondStarted = false;
    const started: string[] = [];
    const tools: Tool[] = [
      createTool({
        name: 'slow_a',
        description: 'parallel slow a',
        parallelizable: true,
        execute: async () => {
          started.push('slow_a');
          const deadline = Date.now() + 150;
          while (!secondStarted && Date.now() < deadline) {
            await sleep(5);
          }
          firstResolved = secondStarted;
          return 'slow_a_result';
        },
      }),
      createTool({
        name: 'slow_b',
        description: 'parallel slow b',
        parallelizable: true,
        execute: async () => {
          started.push('slow_b');
          secondStarted = true;
          return 'slow_b_result';
        },
      }),
    ];
    const llm = new ScriptedLLM([
      toolCallStep([
        { id: 'tc-a', name: 'slow_a', arguments: {} },
        { id: 'tc-b', name: 'slow_b', arguments: {} },
      ]),
      (messages) => {
        const toolMessages = messages.filter((message) => message.role === 'tool');
        expect(toolMessages.map((message) => message.toolCallId)).toEqual(['tc-a', 'tc-b']);
        expect(toolMessages.map((message) => message.content)).toEqual([
          JSON.stringify({ success: true, result: 'slow_a_result' }),
          JSON.stringify({ success: true, result: 'slow_b_result' }),
        ]);
        return { content: 'parallel done', stopReason: 'stop' };
      },
    ]);
    const feature = new HookFeature('exec-parallel', { tools });
    const host = await assembleHost(store, threadId, feature, llm);
    try {
      const outcome = await host.runCall('run parallel tools');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(started).toHaveLength(2);
      expect(firstResolved).toBe(true);
      const prefix = await store.readCommittedPrefix(threadId);
      const toolMessages = projectContextBlocks(prefix).blocks
        .filter((block) => block.message.role === 'tool')
        .map((block) => String(block.message.toolCallId));
      expect(toolMessages).toEqual(['tc-a', 'tc-b']);
      const outcomes = projectToolOutcomes(prefix).calls.map((call) => call.status);
      expect(outcomes).toEqual(['delivered', 'delivered']);
    } finally {
      await host.dispose();
    }
  });

  it('enforces declared tool timeout and continues the loop with interrupted timeout metadata', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-exec-timeout';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    let observedTermination: string | null = null;
    let observedAbort = false;
    const tools: Tool[] = [
      createTool({
        name: 'slow_tool',
        description: 'slow tool observing timeout',
        timeout: { defaultMs: 40, maxMs: 200 },
        execute: async (_args, context?: ToolExecutionContext) => {
          const deadline = Date.now() + 500;
          while (!context?.signal?.aborted && Date.now() < deadline) {
            await sleep(5);
          }
          observedAbort = context?.signal?.aborted === true;
          observedTermination = context?.termination?.() ?? null;
          return context?.signal?.aborted ? 'partial output after timeout' : 'finished too late';
        },
      }),
    ];
    const llm = new ScriptedLLM([
      toolCallStep([{ id: 'tc-1', name: 'slow_tool', arguments: {} }]),
      () => ({ content: 'retry done', stopReason: 'stop' }),
    ]);
    const feature = new HookFeature('exec-timeout', { tools });
    const host = await assembleHost(store, threadId, feature, llm);
    try {
      const outcome = await host.runCall('run slow tool');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(observedAbort).toBe(true);
      expect(observedTermination).toBe('timeout');
      const blocks = projectContextBlocks(await store.readCommittedPrefix(threadId)).blocks;
      const toolBlock = blocks.find((block) => block.message.role === 'tool')!;
      expect(JSON.parse(String(toolBlock.message.content))).toMatchObject({
        success: true,
        result: 'partial output after timeout',
        interrupted: { reason: 'timeout' },
      });
    } finally {
      await host.dispose();
    }
  });

  it('cancels promptly when interrupted during a tool that ignores the signal', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-exec-abort-stuck';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    let started = false;
    const tools: Tool[] = [
      createTool({
        name: 'stuck_tool',
        description: 'ignores abort signal',
        execute: async () => {
          started = true;
          await sleep(1500);
          return 'too late';
        },
      }),
    ];
    const llm = new ScriptedLLM([
      toolCallStep([{ id: 'tc-1', name: 'stuck_tool', arguments: {} }]),
    ]);
    const feature = new HookFeature('exec-abort-stuck', { tools });
    const host = await assembleHost(store, threadId, feature, llm);
    try {
      const controller = new AbortController();
      const startedAt = Date.now();
      const run = host.runCall('abort stuck tool', { signal: controller.signal });
      while (!started) await sleep(2);
      controller.abort();
      const outcome = await run;
      const elapsed = Date.now() - startedAt;
      expect(outcome.status).toBe('cancelled');
      expect(outcome.reason).toBe('cancelled');
      expect(elapsed).toBeLessThan(800);
      const blocks = projectContextBlocks(await store.readCommittedPrefix(threadId)).blocks;
      const toolBlock = blocks.find((block) => block.message.role === 'tool')!;
      expect(JSON.parse(String(toolBlock.message.content))).toMatchObject({
        success: false,
        result: { error: 'Interrupted by user' },
      });
    } finally {
      await host.dispose();
    }
  });

  it('pads remaining tool results when interrupted mid-batch and skips StepFinish for the aborted step', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-exec-abort-batch';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    let secondExecuted = false;
    const controller = new AbortController();
    const tools: Tool[] = [
      createTool({
        name: 'abort_first',
        description: 'aborts the controller during execution',
        execute: async () => {
          controller.abort();
          return 'aborted first';
        },
      }),
      createTool({
        name: 'never_second',
        description: 'must not execute after abort',
        execute: async () => {
          secondExecuted = true;
          return 'second';
        },
      }),
    ];
    const llm = new ScriptedLLM([
      toolCallStep([
        { id: 'tc-1', name: 'abort_first', arguments: {} },
        { id: 'tc-2', name: 'never_second', arguments: {} },
      ]),
      (messages) => {
        const toolMessages = messages.filter((message) => message.role === 'tool');
        expect(toolMessages.map((message) => message.toolCallId)).toEqual(['tc-1', 'tc-2']);
        expect(
          messages.some((message) => String(message.content).includes('reconcile before retrying')),
        ).toBe(false);
        return { content: 'next turn', stopReason: 'stop' };
      },
    ]);
    const feature = new HookFeature('exec-abort-batch', { tools });
    const host = await assembleHost(store, threadId, feature, llm);
    try {
      const outcome = await host.runCall('abort batch', { signal: controller.signal });
      expect(outcome.status).toBe('cancelled');
      expect(secondExecuted).toBe(false);
      expect(feature.stepFinishCalls).toBe(0);

      const prefix = await store.readCommittedPrefix(threadId);
      const toolBlocks = projectContextBlocks(prefix).blocks.filter(
        (block) => block.message.role === 'tool',
      );
      expect(toolBlocks.map((block) => block.message.toolCallId)).toEqual(['tc-1', 'tc-2']);
      const second = JSON.parse(String(toolBlocks[1]!.message.content));
      expect(second).toMatchObject({
        success: false,
        result: { error: 'Interrupted by user' },
      });

      const next = await host.runCall('next input');
      expect(next.status, JSON.stringify(next.error)).toBe('completed');
    } finally {
      await host.dispose();
    }
  });

  it('treats truncated output as an output_truncated error unless a guard continues it', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-exec-truncated';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const llm = new ScriptedLLM([
      () => ({
        content: 'partial body',
        toolCalls: [{ id: 'tc-1', name: 'write_tool', arguments: {} }],
        stopReason: 'max_tokens',
      }),
    ]);
    let toolExecuted = false;
    const tools: Tool[] = [
      createTool({
        name: 'write_tool',
        description: 'should not execute on truncated response',
        execute: async () => {
          toolExecuted = true;
          return 'written';
        },
      }),
    ];
    const feature = new HookFeature('exec-truncated', { tools });
    const host = await assembleHost(store, threadId, feature, llm);
    try {
      const outcome = await host.runCall('truncated');
      expect(outcome.status).toBe('error');
      expect(outcome.reason).toBe('output_truncated');
      expect(outcome.error).toMatchObject({ code: 'output_truncated' });
      expect(toolExecuted).toBe(false);
      expect(llm.chatCalls).toBe(1);
      expect(feature.stepFinishCalls).toBe(1);
      const blocks = projectContextBlocks(await store.readCommittedPrefix(threadId)).blocks;
      const assistant = blocks.find((block) => block.message.role === 'assistant')!;
      expect(assistant.message.content).toBe('partial body');
      expect(assistant.message.toolCalls).toBeUndefined();
    } finally {
      await host.dispose();
    }
  });

  it('treats reasoning-only truncated output as an immediate error without StepFinish hooks', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-exec-truncated-empty';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const llm = new ScriptedLLM([
      () => ({ content: '', reasoning: 'thought only', stopReason: 'length' }),
    ]);
    const feature = new HookFeature('exec-truncated-empty');
    const host = await assembleHost(store, threadId, feature, llm);
    try {
      const outcome = await host.runCall('empty truncated');
      expect(outcome.status).toBe('error');
      expect(outcome.reason).toBe('output_truncated');
      expect(feature.stepFinishCalls).toBe(0);
      expect(llm.chatCalls).toBe(1);
    } finally {
      await host.dispose();
    }
  });

  it('allows a StepFinish guard to continue a truncated body without executing its stripped tool calls', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-exec-truncated-continue';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const llm = new ScriptedLLM([
      () => ({
        content: 'partial body',
        toolCalls: [{ id: 'tc-1', name: 'write_tool', arguments: {} }],
        stopReason: 'length',
      }),
      (messages) => {
        const partial = messages.find((message) => message.content === 'partial body')!;
        expect(partial.role).toBe('assistant');
        expect(partial.toolCalls).toBeUndefined();
        expect(messages.some((message) => message.role === 'tool')).toBe(false);
        return { content: 'done', stopReason: 'stop' };
      },
    ]);
    let toolExecuted = false;
    const tools: Tool[] = [
      createTool({
        name: 'write_tool',
        description: 'must not execute',
        execute: async () => {
          toolExecuted = true;
          return 'written';
        },
      }),
    ];
    const feature = new HookFeature('exec-truncated-continue', {
      tools,
      decide: (ctx) => {
        if (ctx.llmResponse.stopReason === 'max_tokens' || ctx.llmResponse.stopReason === 'length') {
          ctx.context.add({ role: 'system', content: 'Continue the truncated body.' });
          return Decision.Approve;
        }
        return Decision.Continue;
      },
    });
    const host = await assembleHost(store, threadId, feature, llm);
    try {
      const outcome = await host.runCall('continue truncated');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(toolExecuted).toBe(false);
      expect(llm.chatCalls).toBe(2);
    } finally {
      await host.dispose();
    }
  });

  it('retries a non-legitimate empty response within the step and then completes', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-exec-empty-retry';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const llm = new ScriptedLLM([
      () => ({ content: '', stopReason: 'error' }),
      () => ({ content: 'done after retry', stopReason: 'end_turn' }),
    ]);
    const feature = new HookFeature('exec-empty-retry');
    const host = await assembleHost(store, threadId, feature, llm);
    try {
      const outcome = await host.runCall('retry empty');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.response).toBe('done after retry');
      expect(llm.chatCalls).toBe(2);
    } finally {
      await host.dispose();
    }
  });

  it('gives user interruption precedence over a declared tool timeout and cancels', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-exec-user-before-timeout';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    let started = false;
    let observedTermination: string | null = null;
    const tools: Tool[] = [
      createTool({
        name: 'long_tool',
        description: 'long tool with generous timeout',
        timeout: { defaultMs: 60_000, maxMs: 60_000 },
        execute: async (_args, context?: ToolExecutionContext) => {
          started = true;
          while (!context?.signal?.aborted) await sleep(5);
          observedTermination = context?.termination?.() ?? null;
          return 'partial before user interrupt';
        },
      }),
    ];
    const llm = new ScriptedLLM([
      toolCallStep([{ id: 'tc-1', name: 'long_tool', arguments: {} }]),
    ]);
    const feature = new HookFeature('exec-user-before-timeout', { tools });
    const host = await assembleHost(store, threadId, feature, llm);
    try {
      const controller = new AbortController();
      const run = host.runCall('interrupt long tool', { signal: controller.signal });
      while (!started) await sleep(2);
      controller.abort();
      const outcome = await run;
      expect(outcome.status).toBe('cancelled');
      expect(observedTermination).toBe('user');
      const blocks = projectContextBlocks(await store.readCommittedPrefix(threadId)).blocks;
      const toolBlock = blocks.find((block) => block.message.role === 'tool')!;
      expect(JSON.parse(String(toolBlock.message.content))).toMatchObject({
        success: true,
        result: 'partial before user interrupt',
        interrupted: { reason: 'user' },
      });
    } finally {
      await host.dispose();
    }
  });

  it('marks a StepFinish-denied turn with pending wakeups as suspended', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-exec-suspended-deny';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const llm = new ScriptedLLM([finalStep('standby')]);
    const feature = new HookFeature('exec-suspended-deny', {
      decide: () => Decision.Deny,
    });
    const host = await assembleHost(store, threadId, feature, llm);
    try {
      host.registerPendingWorkProvider('shell', () => [
        { source: 'shell', id: 'bg-1', summary: 'waiting' },
      ]);
      const outcome = await host.runCall('stand by');
      expect(outcome.status).toBe('continued');
      expect(outcome.reason).toBe('suspended');
      expect(outcome.pendingWakeups).toEqual([
        { source: 'shell', id: 'bg-1', summary: 'waiting' },
      ]);
    } finally {
      await host.dispose();
    }
  });

  it('marks a completed turn with pending wakeups as suspended/continued', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-exec-suspended';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const llm = new ScriptedLLM([finalStep('done with background work')]);
    const feature = new HookFeature('exec-suspended');
    const host = await assembleHost(store, threadId, feature, llm);
    try {
      host.registerPendingWorkProvider('shell', () => [
        { source: 'shell', id: 'bg-1', summary: 'npm run build' },
      ]);
      const outcome = await host.runCall('build it');
      expect(outcome.status).toBe('continued');
      expect(outcome.reason).toBe('suspended');
      expect(outcome.pendingWakeups).toEqual([
        { source: 'shell', id: 'bg-1', summary: 'npm run build' },
      ]);
    } finally {
      await host.dispose();
    }
  });

  it('commits mixed parallel/serial batch results in original call order while keeping execution phases', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-exec-mixed-order';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const executed: string[] = [];
    const tools: Tool[] = [
      createTool({
        name: 'read_parallel',
        description: 'parallel read',
        parallelizable: true,
        execute: async () => {
          executed.push('read_parallel');
          return 'p';
        },
      }),
      createTool({
        name: 'write_serial',
        description: 'serial write',
        execute: async () => {
          executed.push('write_serial');
          return 's';
        },
      }),
    ];
    const llm = new ScriptedLLM([
      toolCallStep([
        { id: 'tc-1', name: 'read_parallel', arguments: {} },
        { id: 'tc-2', name: 'write_serial', arguments: {} },
      ]),
      (messages) => {
        const toolMessages = messages.filter((message) => message.role === 'tool');
        expect(toolMessages.map((message) => message.toolCallId)).toEqual(['tc-1', 'tc-2']);
        expect(toolMessages.map((message) => message.content)).toEqual([
          JSON.stringify({ success: true, result: 'p' }),
          JSON.stringify({ success: true, result: 's' }),
        ]);
        return { content: 'mixed done', stopReason: 'stop' };
      },
    ]);
    const feature = new HookFeature('exec-mixed-order', { tools });
    const host = await assembleHost(store, threadId, feature, llm);
    try {
      const outcome = await host.runCall('mixed batch');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(executed).toEqual(['read_parallel', 'write_serial']);
    } finally {
      await host.dispose();
    }
  });

  it('runs multiple pending inputs in order through runPendingInputs', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-exec-pending-inputs';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const llm = new ScriptedLLM([
      () => ({ content: 'first pending answer', stopReason: 'stop' }),
      (messages) => {
        expect(messages.some((message) => message.content === 'first pending input')).toBe(true);
        expect(messages.some((message) => message.content === 'first pending answer')).toBe(true);
        return { content: 'second pending answer', stopReason: 'stop' };
      },
    ]);
    const feature = new HookFeature('exec-pending-inputs');
    // 本条验证 runPendingInputs 逐条按顺序消费的旧串行契约：显式关闭步边界注入。
    const host = await assembleHost(store, threadId, feature, llm, {
      injectPendingInputs: false,
    });
    try {
      expect((await host.acceptInput('first pending input', { inputId: 'in-1' })).status).toBe('accepted');
      expect((await host.acceptInput('second pending input', { inputId: 'in-2' })).status).toBe('accepted');
      const outcomes = await host.runPendingInputs();
      expect(outcomes.map((outcome) => outcome.inputId)).toEqual(['in-1', 'in-2']);
      expect(outcomes.map((outcome) => outcome.response)).toEqual([
        'first pending answer',
        'second pending answer',
      ]);
      expect(outcomes.every((outcome) => outcome.status === 'completed')).toBe(true);
      expect(host.getCallIndex()).toBe(1);
    } finally {
      await host.dispose();
    }
  });

  it('keeps limit_reached as the stronger terminal state when pending wakeups exist', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-exec-limit-pending';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const tools: Tool[] = [
      createTool({
        name: 'loop_tool',
        description: 'always called',
        execute: async () => 'ok',
      }),
    ];
    const llm = new ScriptedLLM([
      toolCallStep([{ id: 'tc-1', name: 'loop_tool', arguments: {} }]),
    ]);
    const feature = new HookFeature('exec-limit-pending', { tools });
    const host = await assembleHost(store, threadId, feature, llm, { maxSteps: 1 });
    try {
      host.registerPendingWorkProvider('shell', () => [
        { source: 'shell', id: 'bg-1', summary: 'still running' },
      ]);
      const outcome = await host.runCall('loop');
      expect(outcome.status).toBe('limit_reached');
      expect(outcome.reason).toBe('limit_reached');
      expect(outcome.pendingWakeups).toEqual([
        { source: 'shell', id: 'bg-1', summary: 'still running' },
      ]);
    } finally {
      await host.dispose();
    }
  });

  it('runs two consecutive inputs with tools and preserves prior history and delivery evidence', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-exec-two-inputs';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const tools: Tool[] = [
      createTool({
        name: 'echo_tool',
        description: 'echo',
        execute: async (args) => ({ echo: String(args.text ?? '') }),
      }),
    ];
    const llm = new ScriptedLLM([
      toolCallStep([{ id: 'tc-1', name: 'echo_tool', arguments: { text: 'one' } }]),
      () => ({
        content: 'first final',
        stopReason: 'stop',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      }),
      (messages) => {
        expect(messages.some((message) => message.content === 'first final')).toBe(true);
        expect(messages.some((message) => message.role === 'tool' && message.toolCallId === 'tc-1')).toBe(true);
        return {
          content: 'second final',
          stopReason: 'stop',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
      },
    ]);
    const feature = new HookFeature('exec-two-inputs', { tools });
    const host = await assembleHost(store, threadId, feature, llm);
    try {
      const first = await host.runCall('first input');
      expect(first.status, JSON.stringify(first.error)).toBe('completed');
      const second = await host.runCall('second input');
      expect(second.status, JSON.stringify(second.error)).toBe('completed');
      expect(second.response).toBe('second final');
      const prefix = await store.readCommittedPrefix(threadId);
      const outcomes = projectToolOutcomes(prefix).calls;
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]!.status).toBe('delivered');
      expect(host.getCallIndex()).toBe(1);
      expect(host.getUsage().toSnapshot().calls.map((call) => call.callIndex)).toEqual([0, 1]);
    } finally {
      await host.dispose();
    }
  });
});
