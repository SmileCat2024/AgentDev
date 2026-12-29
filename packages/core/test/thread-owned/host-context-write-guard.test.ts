/**
 * ThreadHost 受控 Context 写入权：仅钩子本次有效、保留旧引用/异步晚写/facade
 * 旁路不能污染，正常 await 后追加仍有效。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ContextWriteDeniedError,
  CoreLifecycle,
  assembleThreadHost,
  openJsonlThreadStore,
  projectContextBlocks,
  type AgentFeature,
  type CallStartContext,
  type Context,
  type ContextConstructContext,
  type HookDeclarations,
  type LLMClient,
  type LLMResponse,
  type Message,
  type ThreadHost,
} from '../../src/index.js';
import { createThread, finalStep } from './wo08-helpers.js';

const roots: string[] = [];

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-context-guard-'));
  roots.push(root);
  return root;
}

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const capturingLlm = (requests: Message[][]): LLMClient => ({
  modelName: 'guard-model',
  chat: async (messages: Message[]): Promise<LLMResponse> => {
    requests.push(messages.map((message) => ({ ...message })));
    return finalStep('ok')(messages, []);
  },
});

class WriteGuardProbeFeature implements AgentFeature {
  readonly name = 'write-guard';
  readonly description = 'context write guard probe';
  static hooks: HookDeclarations = {
    contributeBase: { lifecycle: CoreLifecycle.ContextConstruct, kind: 'observe' },
    onCallStart: { lifecycle: CoreLifecycle.CallStart, kind: 'observe' },
    observeStepStart: { lifecycle: CoreLifecycle.StepStart, kind: 'observe' },
  };

  capturedBase?: Context;
  capturedCallStart?: Context;
  awaitInjected = false;
  facadeWriteError: unknown;
  structuralErrors: unknown[] = [];
  lateError: unknown;
  latePromise: Promise<void> | null = null;
  releaseLate: (() => void) | null = null;
  microtaskError: unknown;
  microtaskPromise: Promise<void> | null = null;
  host?: ThreadHost;

  observeStepStart(ctx: { readonly context: Context }): void {
    // 同步钩子不返回 Promise：同 tick 才调度的未等待微任务也应立即失去写权。
    this.microtaskPromise = Promise.resolve().then(() => {
      try {
        ctx.context.add({ role: 'system', content: 'microtask late write' });
      } catch (error) {
        this.microtaskError = error;
      }
    });
  }

  async contributeBase(ctx: ContextConstructContext): Promise<void> {
    this.capturedBase = ctx.context;
    await Promise.resolve();
    ctx.context.add({ role: 'system', content: 'awaited base message' });
    this.awaitInjected = true;
    try {
      ctx.context.clear();
    } catch (error) {
      this.structuralErrors.push(error);
    }
    try {
      ctx.context.restore({
        version: 2,
        messages: [],
        enrichedMessages: [],
        sequence: 0,
        generation: 0,
      });
    } catch (error) {
      this.structuralErrors.push(error);
    }
  }

  async onCallStart(ctx: CallStartContext): Promise<void> {
    this.capturedCallStart = ctx.context;
    await Promise.resolve();
    ctx.context.addSystemMessage('awaited call-start message', 0);
    // facade 旁路：即使在钩子窗口内也不可写。
    try {
      (ctx.agent as { getContext(): Context }).getContext().add({
        role: 'system',
        content: 'facade bypass',
      });
    } catch (error) {
      this.facadeWriteError = error;
    }
    // 宿主只读视图旁路。
    try {
      this.host?.getContext().add({ role: 'system', content: 'host view bypass' });
    } catch (error) {
      this.facadeWriteError = this.facadeWriteError ?? error;
    }
    // 捕获旧引用后异步晚写：钩子结束后必须失败，不能污染上下文。
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.releaseLate = release;
    this.latePromise = gate.then(() => {
      try {
        ctx.context.add({ role: 'system', content: 'late write' });
      } catch (error) {
        this.lateError = error;
      }
    });
  }

  captureState(): unknown {
    return {};
  }

  restoreState(): void {
    // no-op
  }

  getPackageInfo(): null {
    return null;
  }
}

describe('ThreadHost controlled context writes', () => {
  it('allows awaited hook injection, denies retained/late writes and facade or structural bypasses', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-context-guard';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });
    const feature = new WriteGuardProbeFeature();
    const requests: Message[][] = [];
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [feature],
      llm: capturingLlm(requests),
      config: { name: 'guard-host' },
    });
    feature.host = host;
    try {
      const facade = host.getAgentFacade();
      expect(facade.getContext()).toBe(host.getContext());
      const readOnly = host.getContext();
      expect(() => readOnly.add({ role: 'system', content: 'outside' })).toThrow(ContextWriteDeniedError);
      expect(() => readOnly.addSystemMessage('outside', 0)).toThrow(ContextWriteDeniedError);
      expect(() => readOnly.clear()).toThrow(ContextWriteDeniedError);
      expect(() => readOnly.restore({ version: 2, messages: [], enrichedMessages: [], sequence: 0, generation: 0 }))
        .toThrow(ContextWriteDeniedError);
      expect(() => {
        (readOnly as unknown as { messages: unknown[] }).messages.push({ role: 'system', content: 'x' });
      }).toThrow(ContextWriteDeniedError);
      expect(readOnly.getAll()).toEqual([]);

      const outcome = await host.runCall('hello');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(feature.awaitInjected).toBe(true);
      expect(feature.facadeWriteError).toBeInstanceOf(ContextWriteDeniedError);
      expect(feature.structuralErrors).toHaveLength(2);
      expect(feature.structuralErrors.every((error) => error instanceof ContextWriteDeniedError)).toBe(true);

      // 钩子内同步/await 写入均进入 Ledger 与请求。
      const prefix = await store.readCommittedPrefix(threadId);
      const messages = projectContextBlocks(prefix).blocks.map((block) => block.message);
      const contents = messages.map((message) => String(message.content));
      expect(contents).toContain('awaited base message');
      expect(contents).toContain('awaited call-start message');
      expect(contents).not.toContain('facade bypass');
      expect(contents).not.toContain('host view bypass');
      expect(requests[0]!.map((message) => message.content)).toContain('awaited base message');
      expect(requests[0]!.map((message) => message.content)).toContain('awaited call-start message');

      // 钩子结束后的晚写被拒绝，不改变上下文或账本。
      feature.releaseLate?.();
      await feature.latePromise;
      await feature.microtaskPromise;
      expect(feature.lateError).toBeInstanceOf(ContextWriteDeniedError);
      expect(feature.microtaskError).toBeInstanceOf(ContextWriteDeniedError);
      expect(host.getContext().getAll().map((message) => message.content)).not.toContain('microtask late write');
      expect(() => feature.capturedBase!.add({ role: 'system', content: 'old base ref' }))
        .toThrow(ContextWriteDeniedError);
      expect(() => feature.capturedCallStart!.addSystemMessage('old call ref', 0))
        .toThrow(ContextWriteDeniedError);
      expect(host.getContext().getAll().map((message) => message.content)).not.toContain('late write');
      expect(projectContextBlocks(await store.readCommittedPrefix(threadId)).blocks
        .map((block) => String(block.message.content))).not.toContain('late write');
      expect(projectContextBlocks(await store.readCommittedPrefix(threadId)).blocks
        .map((block) => String(block.message.content))).not.toContain('old base ref');

      // 下一轮请求也不包含任何晚写/旁路污染。
      const second = await host.runCall('second');
      expect(second.status, JSON.stringify(second.error)).toBe('completed');
      const secondRequest = requests[1]!.map((message) => String(message.content));
      expect(secondRequest).not.toContain('late write');
      expect(secondRequest).not.toContain('facade bypass');
      expect(secondRequest).not.toContain('host view bypass');
    } finally {
      await host.dispose();
    }
  });
});
