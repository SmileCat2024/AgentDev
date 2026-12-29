/**
 * ThreadHost 真实能力目录 / invoke / 激活与 metadata 派发互斥。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CoreLifecycle,
  THREAD_INPUT_ACTIVATIONS_METADATA_KEY,
  assembleThreadHost,
  openJsonlThreadStore,
  projectContextBlocks,
  type AgentFeature,
  type CallStartContext,
  type CapabilityDefinition,
  type Context,
  type HookDeclarations,
  type LLMClient,
  type LLMResponse,
  type Message,
} from '../../src/index.js';
import { createThread } from './wo08-helpers.js';

const roots: string[] = [];

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-host-capability-'));
  roots.push(root);
  return root;
}

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function scriptLlm(requests: Message[][]): LLMClient {
  return {
    modelName: 'capability-model',
    chat: async (messages: Message[]): Promise<LLMResponse> => {
      requests.push(messages.map((message) => ({ ...message })));
      return { content: 'ok', stopReason: 'stop' };
    },
  };
}

class CapabilityProbeFeature implements AgentFeature {
  readonly name = 'cap-probe';
  readonly description = 'capability and metadata probe';
  static hooks: HookDeclarations = {
    readMetadataOnStart: { lifecycle: CoreLifecycle.CallStart, kind: 'observe' },
  };
  initDone = false;
  invokeCalls: Array<Record<string, unknown>> = [];
  activations: string[][] = [];
  callStartMetadata: Array<Record<string, unknown> | undefined> = [];
  turnMetadataCalls: Array<{ readonly value: unknown; readonly contextMessages: number }> = [];
  metadataOnlyTurnMetadataCalls: unknown[] = [];
  lastContext?: Context;

  async onInitiate(): Promise<void> {
    this.initDone = true;
  }

  getCapabilities(): CapabilityDefinition[] {
    if (!this.initDone) return [];
    return [
      {
        name: 'echo',
        title: 'Echo',
        kind: 'invoke',
        entryPoints: ['slash', 'feature'],
        execute: async (args) => {
          this.invokeCalls.push({ ...args });
          return { echoed: args.text ?? null };
        },
      },
      {
        name: 'prompt',
        title: 'Prompt capability',
        kind: 'prompt',
        entryPoints: ['slash', 'feature'],
        execute: async () => ({ activated: true }),
      },
    ];
  }

  async onCapabilityActivations(refs: string[], ctx: { context: Context }): Promise<void> {
    this.activations.push([...refs]);
    this.lastContext = ctx.context;
    for (const ref of refs) {
      ctx.context.add({ role: 'system', source: this.name, content: `activation:${ref}` });
    }
  }

  readMetadataOnStart(ctx: CallStartContext): void {
    this.callStartMetadata.push(
      ctx.metadata && typeof ctx.metadata === 'object'
        ? { ...(ctx.metadata as Record<string, unknown>) }
        : undefined,
    );
  }

  async onTurnMetadata(value: unknown, ctx: { context: Context }): Promise<void> {
    this.turnMetadataCalls.push({
      value,
      contextMessages: ctx.context.getAll().length,
    });
    ctx.context.add({ role: 'system', source: this.name, content: `metadata:${JSON.stringify(value)}` });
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

class MetadataOnlyFeature implements AgentFeature {
  readonly name = 'meta-only';
  readonly description = 'only consumes onTurnMetadata';
  turnMetadataCalls: unknown[] = [];
  static hooks: HookDeclarations = {};

  async onTurnMetadata(value: unknown): Promise<void> {
    this.turnMetadataCalls.push(value);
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

describe('ThreadHost capability surface and metadata dispatch', () => {
  it('lists real capabilities after onInitiate, invokes with entry point checks, and dispatches input activations', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-capability';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });
    const feature = new CapabilityProbeFeature();
    const requests: Message[][] = [];
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [feature],
      llm: scriptLlm(requests),
      config: { name: 'capability-host' },
    });
    try {
      expect(feature.initDone).toBe(true);
      const all = await host.getCapabilitySnapshot();
      expect(all.map((item) => item.ref).sort()).toEqual(['cap-probe.echo', 'cap-probe.prompt']);
      const slash = await host.getCapabilitySnapshot({ entryPoint: 'slash' });
      expect(slash.map((item) => item.ref).sort()).toEqual(['cap-probe.echo', 'cap-probe.prompt']);
      const promptCapability = all.find((item) => item.ref === 'cap-probe.prompt')!;
      expect(promptCapability.kind).toBe('prompt');

      const invoked = await host.invokeCapability('cap-probe.echo', { text: 'hello' }, 'feature');
      expect(invoked).toEqual({ ok: true, result: { echoed: 'hello' } });
      expect(feature.invokeCalls).toEqual([{ text: 'hello' }]);
      const notFound = await host.invokeCapability('missing.ref', {}, 'feature');
      expect(notFound).toMatchObject({ ok: false, code: 'not_found' });

      // 输入激活持久化进 metadata 保留键，读取时从 Feature metadata 剥离。
      const accepted = await host.acceptInput('activate me', {
        inputId: 'in-activation',
        activations: ['cap-probe.prompt', 'cap-probe.prompt'],
        metadata: { 'meta-probe': { value: 1 } },
      });
      expect(accepted.status).toBe('accepted');
      if (accepted.status === 'accepted' || accepted.status === 'duplicate') {
        const stored = accepted.fact.payload as { metadata?: Record<string, unknown> };
        expect(stored.metadata?.[THREAD_INPUT_ACTIVATIONS_METADATA_KEY]).toEqual(['cap-probe.prompt']);
      }
      const outcome = await host.runInput('in-activation');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(feature.activations).toEqual([['cap-probe.prompt']]);
      expect(feature.callStartMetadata).toHaveLength(1);
      expect(feature.callStartMetadata[0]).toEqual({ 'meta-probe': { value: 1 } });
      expect(feature.turnMetadataCalls).toHaveLength(0);

      const prefix = await store.readCommittedPrefix(threadId);
      const contents = projectContextBlocks(prefix).blocks.map((block) => String(block.message.content));
      expect(contents).toContain('activation:cap-probe.prompt');
      const requestContents = requests[0]!.map((message) => String(message.content));
      const activationIndex = requestContents.indexOf('activation:cap-probe.prompt');
      const userIndex = requestContents.indexOf('activate me');
      expect(activationIndex).toBeGreaterThanOrEqual(0);
      expect(userIndex).toBeGreaterThan(activationIndex);

      // feature 入口的 prompt 能力：invoke 成功后在当前上下文即时注入激活贡献。
      const beforeInterleaved = host.getContext().getAll();
      const promptInvoked = await host.invokeCapability('cap-probe.prompt', {}, 'feature');
      expect(promptInvoked).toEqual({ ok: true, result: { activated: true } });
      expect(feature.activations).toEqual([['cap-probe.prompt'], ['cap-probe.prompt']]);
      const afterInterleaved = host.getContext().getAll();
      expect(afterInterleaved.length).toBeGreaterThan(beforeInterleaved.length);
      expect(afterInterleaved.map((message) => String(message.content)))
        .toContain('activation:cap-probe.prompt');
      const next = await host.runCall('after invoke');
      expect(next.status, JSON.stringify(next.error)).toBe('completed');
      const nextContents = requests[1]!.map((message) => String(message.content));
      expect(nextContents).toContain('activation:cap-probe.prompt');

      // slash 入口不重复派发激活（由消息本体携带）。
      await host.invokeCapability('cap-probe.prompt', {}, 'slash');
      expect(feature.activations).toHaveLength(2);
    } finally {
      await host.dispose();
    }
  });

  it('keeps call-boundary metadata on CallStart only and dispatches onTurnMetadata explicitly', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-metadata';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });
    const feature = new CapabilityProbeFeature();
    const metadataOnly = new MetadataOnlyFeature();
    const requests: Message[][] = [];
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [feature, metadataOnly],
      llm: scriptLlm(requests),
      config: { name: 'metadata-host' },
    });
    try {
      const outcome = await host.runCall('with metadata', {
        metadata: {
          'cap-probe': { value: 'call-start' },
          'meta-only': { value: 'not-dispatched-at-call-boundary' },
        },
      });
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(feature.callStartMetadata[0]).toEqual({
        'cap-probe': { value: 'call-start' },
        'meta-only': { value: 'not-dispatched-at-call-boundary' },
      });
      // 旧 Agent 语义：call 边界只走 CallStartContext.metadata，不额外调用 onTurnMetadata。
      expect(feature.turnMetadataCalls).toHaveLength(0);
      expect(metadataOnly.turnMetadataCalls).toHaveLength(0);

      await host.dispatchTurnMetadata({ 'cap-probe': { value: 'mid-call' }, 'meta-only': { ok: true } });
      expect(feature.turnMetadataCalls).toEqual([
        { value: { value: 'mid-call' }, contextMessages: expect.any(Number) },
      ]);
      expect(metadataOnly.turnMetadataCalls).toEqual([{ ok: true }]);
      expect(host.getContext().getAll().map((message) => String(message.content)))
        .toContain(`metadata:${JSON.stringify({ value: 'mid-call' })}`);

      const next = await host.runCall('next');
      expect(next.status, JSON.stringify(next.error)).toBe('completed');
      expect(requests[1]!.map((message) => String(message.content)))
        .toContain(`metadata:${JSON.stringify({ value: 'mid-call' })}`);
      // 仍不在 call 边界重复派发 onTurnMetadata。
      expect(feature.turnMetadataCalls).toHaveLength(1);
      expect(metadataOnly.turnMetadataCalls).toHaveLength(1);
    } finally {
      await host.dispose();
    }
  });
});
