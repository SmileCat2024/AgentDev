/**
 * ADR-0074 D6：checkpoint 边界与运行态快照在本轮注入之前捕获。
 *
 * - executeCall：边界/运行态前移到激活派发与 CallStart 钩子之前；
 *   回退截到边界即整轮连同本轮注入一起消失，再次 onCall 重新产出。
 * - 基座内容在第一个 checkpoint 之前，回退到首轮后仍存在且不重复。
 * - 插话路径：先捕获锚点再派发激活/metadata，回退到锚点后派发行不存在。
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { Agent } from '../src/core/agent.js';
import { CoreLifecycle, type CallStartContext, type ContextConstructContext } from '../src/core/lifecycle.js';
import type { HookDeclarations } from '../src/core/hook-declarations.js';
import type { AgentFeature, FeatureStateSnapshot } from '../src/core/feature.js';
import type { CapabilityDefinition } from '../src/core/capability.js';
import type { Context } from '../src/core/context.js';
import type { LLMClient, LLMResponse, Message, Tool } from '../src/core/types.js';

class EchoLLM implements LLMClient {
  async chat(messages: Message[], _tools: Tool[]): Promise<LLMResponse> {
    const lastUser = [...messages].reverse().find(message => message.role === 'user')?.content ?? '';
    return { content: `reply:${lastUser}` };
  }
}

interface TurnInjectionState {
  baseContributions: number;
  callStartRuns: number;
  activationDispatches: number;
  metadataDispatches: number;
  stateMarker: number;
}

class TurnInjectionFeature implements AgentFeature {
  readonly name = 'turn-injection';
  readonly dependencies: string[] = [];

  baseContributions = 0;
  callStartRuns = 0;
  activationDispatches = 0;
  metadataDispatches = 0;
  stateMarker = 0;

  static hooks: HookDeclarations = {
    contributeBase: { lifecycle: CoreLifecycle.ContextConstruct, kind: 'observe' as const },
    onCallStartHook: { lifecycle: CoreLifecycle.CallStart, kind: 'observe' as const },
  };

  getCapabilities(): CapabilityDefinition[] {
    return [
      {
        name: 'ping',
        kind: 'prompt',
        entryPoints: ['slash', 'feature'],
        execute: async () => 'pong',
      },
    ];
  }

  async contributeBase(ctx: ContextConstructContext): Promise<void> {
    this.baseContributions += 1;
    ctx.context.addSystemMessage('BASE_CONTENT', 0);
  }

  async onCallStartHook(ctx: CallStartContext): Promise<void> {
    this.callStartRuns += 1;
    this.stateMarker += 1;
    ctx.context.addSystemMessage(`CALLSTART_ROW:${ctx.input}`, (ctx.agent as { _callIndex?: number } | undefined)?._callIndex);
  }

  async onCapabilityActivations(refs: string[], ctx: { context: Context }): Promise<void> {
    this.activationDispatches += 1;
    this.stateMarker += 10;
    ctx.context.addSystemMessage(`ACTIVATION_ROW:${refs.join(',')}`, undefined);
  }

  async onTurnMetadata(_value: unknown, ctx: { context: Context }): Promise<void> {
    this.metadataDispatches += 1;
    this.stateMarker += 100;
    ctx.context.addSystemMessage('METADATA_ROW', undefined);
  }

  captureState(): FeatureStateSnapshot {
    const state: TurnInjectionState = {
      baseContributions: this.baseContributions,
      callStartRuns: this.callStartRuns,
      activationDispatches: this.activationDispatches,
      metadataDispatches: this.metadataDispatches,
      stateMarker: this.stateMarker,
    };
    return state;
  }

  restoreState(snapshot: FeatureStateSnapshot): void {
    const state = snapshot as TurnInjectionState | null;
    if (!state) return;
    this.baseContributions = state.baseContributions;
    this.callStartRuns = state.callStartRuns;
    this.activationDispatches = state.activationDispatches;
    this.metadataDispatches = state.metadataDispatches;
    this.stateMarker = state.stateMarker;
  }
}

function contents(agent: Agent): string[] {
  return agent.getContext().getAll().map(message => String(message.content));
}

function countContaining(agent: Agent, text: string): number {
  return contents(agent).filter(content => content.includes(text)).length;
}

describe('ADR-0074 D6 checkpoint boundary precedes turn injections', () => {
  it('轮次注入随回退消失，再次 onCall 重新注入且只有一份', async () => {
    const feature = new TurnInjectionFeature();
    const agent = new Agent({ llm: new EchoLLM(), maxTurns: 2 }).use(feature);

    await agent.onCall('first');
    const lengthAfterFirst = agent.getContext().getAll().length;
    expect(feature.callStartRuns).toBe(1);

    await agent.onCall('second', undefined, ['turn-injection.ping']);

    // 边界在本轮注入之前：第二个 checkpoint 的边界不含第二个 CALLSTART 行与激活行
    const checkpoints = (agent as unknown as { _callCheckpoints: Array<Record<string, any>> })._callCheckpoints;
    const secondCheckpoint = checkpoints.find(entry => entry.callIndex === 1);
    expect(secondCheckpoint).toBeDefined();
    expect(secondCheckpoint!.contextBoundary.messagesLength).toBe(lengthAfterFirst);
    expect(secondCheckpoint!.runtimeState.callIndex).toBe(0);
    expect(secondCheckpoint!.runtimeState.featureStates).toBeDefined();

    // 本轮注入已落地
    expect(countContaining(agent, 'ACTIVATION_ROW')).toBe(1);
    expect(countContaining(agent, 'CALLSTART_ROW:second')).toBe(1);
    expect(feature.activationDispatches).toBe(1);
    expect(feature.stateMarker).toBe(12); // first(1) + second callStart(1) + activation(10)

    // 回退到第二轮之前：本轮注入行与用户消息一并消失
    await agent.rollbackToCall(1);
    expect(contents(agent).includes('second')).toBe(false);
    expect(countContaining(agent, 'ACTIVATION_ROW')).toBe(0);
    expect(countContaining(agent, 'CALLSTART_ROW:second')).toBe(0);
    expect(countContaining(agent, 'CALLSTART_ROW:first')).toBe(1);

    // 运行态随边界一起恢复：feature 状态回到本轮调用前
    expect(feature.callStartRuns).toBe(1);
    expect(feature.activationDispatches).toBe(0);
    expect(feature.stateMarker).toBe(1);

    // 再次 onCall：本轮投影重新产出且只有一份
    await agent.onCall('second edited', undefined, ['turn-injection.ping']);
    expect(countContaining(agent, 'ACTIVATION_ROW')).toBe(1);
    expect(countContaining(agent, 'CALLSTART_ROW:second edited')).toBe(1);
    expect(countContaining(agent, 'CALLSTART_ROW:first')).toBe(1);
    expect(contents(agent).filter(content => content === 'second edited')).toHaveLength(1);
    expect(feature.activationDispatches).toBe(1);
    expect(feature.callStartRuns).toBe(2);
    expect(feature.baseContributions).toBe(1);
    expect(countContaining(agent, 'BASE_CONTENT')).toBe(1);
  });

  it('基座内容在回退到首轮后仍存在且不重复', async () => {
    const feature = new TurnInjectionFeature();
    const agent = new Agent({
      llm: new EchoLLM(),
      maxTurns: 1,
      systemMessage: 'APP_PROMPT',
    }).use(feature);

    await agent.constructContext({
      seed: {
        package: {
          schemaVersion: 2,
          content: { seedMessages: [{ role: 'user', content: 'SEED_BASE' }] },
          states: [],
          identity: { packageId: 'pkg-boundary-base' },
        },
      },
    });

    await agent.onCall('first');
    expect(countContaining(agent, 'APP_PROMPT')).toBe(1);
    expect(countContaining(agent, 'BASE_CONTENT')).toBe(1);
    expect(countContaining(agent, 'SEED_BASE')).toBe(1);
    expect(feature.baseContributions).toBe(1);

    const checkpoints = (agent as unknown as { _callCheckpoints: Array<Record<string, any>> })._callCheckpoints;
    expect(checkpoints[0].callIndex).toBe(1);
    expect(checkpoints[0].runtimeState.callIndex).toBe(0);

    // 回退到首轮之前：基座在第一个边界之前，不受截断影响
    await agent.rollbackToCall(1);
    expect(contents(agent).includes('first')).toBe(false);
    expect(contents(agent).includes('CALLSTART_ROW:first')).toBe(false);
    expect(countContaining(agent, 'APP_PROMPT')).toBe(1);
    expect(countContaining(agent, 'BASE_CONTENT')).toBe(1);
    expect(countContaining(agent, 'SEED_BASE')).toBe(1);
    expect(feature.baseContributions).toBe(1);
    expect(feature.callStartRuns).toBe(0);

    // 再次调用不重建基座、不重复种子，本轮注入仍只有一份
    await agent.onCall('first edited');
    expect(countContaining(agent, 'APP_PROMPT')).toBe(1);
    expect(countContaining(agent, 'BASE_CONTENT')).toBe(1);
    expect(countContaining(agent, 'SEED_BASE')).toBe(1);
    expect(countContaining(agent, 'CALLSTART_ROW:first edited')).toBe(1);
    expect(feature.baseContributions).toBe(1);
    expect(feature.callStartRuns).toBe(1);
  });

  it('插话锚点先于激活/metadata 派发：回退到锚点后派发行不在上下文里', async () => {
    const mailbox: Array<{ text: string; capabilityActivations?: string[]; metadata?: Record<string, unknown> }> = [
      {
        text: 'interject-now',
        capabilityActivations: ['turn-injection.ping'],
        metadata: { 'turn-injection': { note: 'interjection' } },
      },
    ];
    vi.stubGlobal('fetch', async (url: unknown) => {
      if (String(url).includes('/dequeue-input')) {
        return {
          ok: true,
          json: async () => ({ input: mailbox.shift() ?? null, remaining: mailbox.length }),
        };
      }
      throw new Error(`unexpected fetch: ${String(url)}`);
    });

    try {
      const feature = new TurnInjectionFeature();
      const agent = new Agent({ llm: new EchoLLM(), maxTurns: 3 }).use(feature);

      await agent.onCall('turn-one');

      expect(contents(agent).filter(content => content === 'interject-now')).toHaveLength(1);
      expect(countContaining(agent, 'ACTIVATION_ROW')).toBe(1);
      expect(countContaining(agent, 'METADATA_ROW')).toBe(1);
      expect(feature.activationDispatches).toBe(1);
      expect(feature.metadataDispatches).toBe(1);

      // 插话锚点 callIndex 为 0.5（当前 call 0 与下一 call 1 的二分序列）
      const rollback = await agent.rollbackToCall(0.5);
      expect(rollback.draftInput).toBe('interject-now');

      // 回退到插话前锚点：插话消息与它之前派发的注入行都不在上下文里
      expect(contents(agent).filter(content => content === 'interject-now')).toHaveLength(0);
      expect(countContaining(agent, 'ACTIVATION_ROW')).toBe(0);
      expect(countContaining(agent, 'METADATA_ROW')).toBe(0);
      expect(contents(agent).filter(content => content === 'turn-one')).toHaveLength(1);

      // 锚点运行态同样反映派发前：feature 状态回到插话派发之前
      expect(feature.activationDispatches).toBe(0);
      expect(feature.metadataDispatches).toBe(0);
      expect(feature.callStartRuns).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});
