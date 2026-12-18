/**
 * ADR-0074 D1–D5：基座阶段（ContextConstruct）+ 框架构造序列。
 *
 * 构造顺序：app 系统提示词 →（接续时）状态导入 → 基座阶段 →（接续时）放种子。
 * 每个 context 构造一次；新会话与接续同构；恢复会话与回退不执行。
 */

import { describe, it, expect } from 'vitest';
import { Agent } from '../src/core/agent.js';
import { Context } from '../src/core/context.js';
import { CoreLifecycle, type ContextConstructContext } from '../src/core/lifecycle.js';
import type { AgentFeature, FeatureStateSnapshot, RestoreContext, RestoreOrigin } from '../src/core/feature.js';
import type { HookDeclarations } from '../src/core/hook-declarations.js';
import type { ContextSeedConfig } from '../src/core/context-seed.js';
import { CONTINUITY_PACKAGE_SCHEMA_VERSION } from '../src/core/continuity/package.js';
import type { SessionContinuityEntry } from '../src/core/continuity/index.js';
import type { LLMClient, LLMResponse, Message, Tool } from '../src/core/types.js';

function makeSeedConfig(options: {
  packageId?: string;
  sourceSessionId?: string;
  mode?: string;
  sourceCallIndex?: number;
  seedMessages?: Array<Record<string, unknown>>;
  sourceSummary?: string;
}): ContextSeedConfig {
  const content: Record<string, unknown> = { seedMessages: options.seedMessages ?? [] };
  if (options.sourceSummary !== undefined) content.sourceSummary = options.sourceSummary;
  const identity: Record<string, unknown> = {};
  if (options.packageId) identity.packageId = options.packageId;
  if (options.sourceSessionId) identity.sourceSessionId = options.sourceSessionId;
  if (options.mode) identity.mode = options.mode;
  if (options.sourceCallIndex !== undefined) identity.sourceCallIndex = options.sourceCallIndex;
  return {
    package: {
      schemaVersion: CONTINUITY_PACKAGE_SCHEMA_VERSION,
      content,
      states: [],
      identity,
    } as ContextSeedConfig['package'],
  };
}

class EchoLLM implements LLMClient {
  async chat(_messages: Message[], _tools: Tool[]): Promise<LLMResponse> {
    return { content: 'ok' };
  }
}

const PROBE_PROTOCOL = 'test.context-construction.probe.v1';

class ProbeFeature implements AgentFeature {
  static hooks: HookDeclarations = {
    contributeBase: { lifecycle: CoreLifecycle.ContextConstruct, kind: 'observe' },
  };

  readonly name = 'probe';
  readonly dependencies: string[] = [];

  restored = false;
  restoreOrigins: RestoreOrigin[] = [];
  baseCalls: Array<ContextConstructContext['continuity']> = [];
  onRestore?: (origin?: RestoreOrigin) => void;
  onBase?: (ctx: ContextConstructContext) => void;

  constructor(private readonly events: string[] = []) {}

  getContinuityDescriptor() {
    return { protocol: PROBE_PROTOCOL };
  }

  captureState(): FeatureStateSnapshot {
    return { restored: this.restored };
  }

  restoreState(snapshot: FeatureStateSnapshot, ctx?: RestoreContext): void {
    this.restored = Boolean((snapshot as { restored?: boolean } | null)?.restored);
    if (ctx?.origin) this.restoreOrigins.push(ctx.origin);
    this.events.push(`state-import:${ctx?.origin?.kind ?? 'none'}:${ctx?.origin && 'mode' in ctx.origin ? (ctx.origin.mode ?? '') : ''}`);
    this.onRestore?.(ctx?.origin);
  }

  async contributeBase(ctx: ContextConstructContext): Promise<void> {
    this.baseCalls.push(ctx.continuity);
    this.events.push(`base:${ctx.continuity?.kind ?? 'none'}`);
    this.onBase?.(ctx);
    ctx.context.add({ role: 'system', content: 'BASE_CONTENT' });
  }
}

function makeAgent(feature?: ProbeFeature): Agent {
  const agent = new Agent({
    llm: new EchoLLM(),
    maxTurns: 1,
    name: 'construct-test',
    systemMessage: 'APP PROMPT',
  });
  if (feature) agent.use(feature);
  return agent;
}

function contents(context: Context): string[] {
  return context.getAll().map(message => String(message.content));
}

function countContaining(context: Context, text: string): number {
  return contents(context).filter(content => content.includes(text)).length;
}

const probeState: SessionContinuityEntry[] = [
  { featureName: 'probe', protocol: PROBE_PROTOCOL, state: { restored: true } },
];

describe('ADR-0074 基座阶段与框架构造序列', () => {
  it('构造顺序：app 系统提示词 → 状态导入 → 基座阶段 → 放种子', async () => {
    const events: string[] = [];
    const feature = new ProbeFeature(events);
    let agentRef: Agent;

    feature.onRestore = () => {
      const current = contents(agentRef.getContext());
      events.push(`prompt-before-state:${current.some(content => content.includes('APP PROMPT'))}`);
    };
    feature.onBase = ctx => {
      const current = contents(ctx.context);
      events.push(`state-before-base:${feature.restored}`);
      events.push(`seed-before-base:${current.some(content => content.includes('SEED_PAYLOAD'))}`);
    };

    const agent = agentRef = makeAgent(feature);
    const seed: ContextSeedConfig = makeSeedConfig({
      packageId: 'pkg-order',
      sourceSessionId: 'source-order',
      mode: 'summary-message',
      seedMessages: [{ role: 'user', content: 'SEED_PAYLOAD', turn: 3 }],
    });

    await agent.constructContext({
      continuity: {
        states: probeState,
        sourceSessionId: 'source-order',
        mode: 'summary-message',
      },
      seed,
    });

    expect(events).toEqual([
      'state-import:continuity-import:summary-message',
      'prompt-before-state:true',
      'base:continuity-import',
      'state-before-base:true',
      'seed-before-base:false',
    ]);
    expect(feature.restoreOrigins).toEqual([
      { kind: 'continuity-import', sourceSessionId: 'source-order', mode: 'summary-message' },
    ]);

    const all = contents(agent.getContext());
    const promptIndex = all.findIndex(content => content.includes('APP PROMPT'));
    const baseIndex = all.findIndex(content => content.includes('BASE_CONTENT'));
    const seedIndex = all.findIndex(content => content.includes('SEED_PAYLOAD'));
    expect(promptIndex).toBeGreaterThanOrEqual(0);
    expect(baseIndex).toBeGreaterThan(promptIndex);
    expect(seedIndex).toBeGreaterThan(baseIndex);
  });

  it('构造幂等：同一 context 反复构造只执行一次基座', async () => {
    const feature = new ProbeFeature();
    const agent = makeAgent(feature);

    await agent.constructContext();
    await agent.constructContext();
    expect(feature.baseCalls).toHaveLength(1);
    expect(countContaining(agent.getContext(), 'BASE_CONTENT')).toBe(1);
    expect(countContaining(agent.getContext(), 'APP PROMPT')).toBe(1);
    expect(agent.isContextConstructed()).toBe(true);
  });

  it('首次调用不重复注入：显式构造后 onCall 不再次执行基座/种子', async () => {
    const feature = new ProbeFeature();
    const agent = makeAgent(feature);
    const seed: ContextSeedConfig = makeSeedConfig({
      packageId: 'pkg-once',
      seedMessages: [{ role: 'user', content: 'SEED_ONCE', turn: 1 }],
    });

    await agent.constructContext({ seed });
    await agent.onCall('first input');
    await agent.constructContext({ seed });
    await agent.onCall('second input');

    expect(feature.baseCalls).toHaveLength(1);
    expect(countContaining(agent.getContext(), 'BASE_CONTENT')).toBe(1);
    expect(countContaining(agent.getContext(), 'SEED_ONCE')).toBe(1);
  });

  it('新会话：首次 onCall 自动构造基座，且只执行一次', async () => {
    const feature = new ProbeFeature();
    const agent = makeAgent(feature);

    expect(agent.isContextConstructed()).toBe(false);
    await agent.onCall('first');
    await agent.onCall('second');

    expect(feature.baseCalls).toEqual([undefined]);
    expect(countContaining(agent.getContext(), 'BASE_CONTENT')).toBe(1);
    expect(countContaining(agent.getContext(), 'APP PROMPT')).toBe(1);
  });

  it('接续：状态导入 + 基座 + 种子各只执行一次，重复构造/后续 onCall 不重复', async () => {
    const feature = new ProbeFeature();
    const agent = makeAgent(feature);
    const options = {
      continuity: {
        states: probeState,
        sourceSessionId: 'source-cont',
        mode: 'trim-transcript',
      },
      seed: makeSeedConfig({
        packageId: 'pkg-cont',
        sourceSessionId: 'source-cont',
        mode: 'trim-transcript',
        seedMessages: [{ role: 'user', content: 'SEED_CONTINUITY', turn: 2 }],
      }),
    };

    await agent.constructContext(options);
    await agent.constructContext(options);
    await agent.onCall('continue');

    expect(feature.restoreOrigins).toEqual([
      { kind: 'continuity-import', sourceSessionId: 'source-cont', mode: 'trim-transcript' },
    ]);
    expect(feature.baseCalls).toEqual([
      { kind: 'continuity-import', sourceSessionId: 'source-cont', mode: 'trim-transcript' },
    ]);
    expect(countContaining(agent.getContext(), 'BASE_CONTENT')).toBe(1);
    expect(countContaining(agent.getContext(), 'SEED_CONTINUITY')).toBe(1);
    expect(agent.getContext().getAll().filter(message => message.content === 'SEED_CONTINUITY')).toHaveLength(1);
    expect(agent.getSeedInjectionFacts()).toMatchObject({ packageId: 'pkg-cont', seedCount: 1 });
  });

  it('恢复会话不执行基座（快照已含基座内容，后续 onCall 也不补执行）', async () => {
    const firstFeature = new ProbeFeature();
    const firstAgent = makeAgent(firstFeature);
    await firstAgent.onCall('first');
    expect(firstFeature.baseCalls).toHaveLength(1);
    const snapshot = await firstAgent.createSessionSnapshot('session-restore');

    const restoredFeature = new ProbeFeature();
    const restoredAgent = makeAgent(restoredFeature);
    await restoredAgent.restoreSessionSnapshot(snapshot);

    expect(restoredFeature.baseCalls).toHaveLength(0);
    expect(restoredFeature.restoreOrigins.some(origin => origin.kind === 'session-revive')).toBe(true);

    await restoredAgent.onCall('after restore');
    expect(restoredFeature.baseCalls).toHaveLength(0);
    expect(countContaining(restoredAgent.getContext(), 'BASE_CONTENT')).toBe(1);
  });

  it('分支导入：快照恢复后只补做状态导入，不重建基座', async () => {
    const sourceFeature = new ProbeFeature();
    const sourceAgent = makeAgent(sourceFeature);
    await sourceAgent.onCall('first');
    const snapshot = await sourceAgent.createSessionSnapshot('session-branch-source');

    const branchFeature = new ProbeFeature();
    const branchAgent = makeAgent(branchFeature);
    await branchAgent.restoreSessionSnapshot(snapshot);

    await branchAgent.constructContext({
      continuity: {
        kind: 'branch-import',
        states: probeState,
        sourceSessionId: 'session-branch-source',
        mode: 'branch',
      },
    });
    await branchAgent.onCall('after branch');

    expect(branchFeature.baseCalls).toHaveLength(0);
    expect(branchFeature.restored).toBe(true);
    expect(branchFeature.restoreOrigins.at(-1)).toEqual(
      { kind: 'branch-import', sourceSessionId: 'session-branch-source', mode: 'branch' },
    );
    expect(countContaining(branchAgent.getContext(), 'BASE_CONTENT')).toBe(1);
  });

  it('回退不执行基座', async () => {
    const feature = new ProbeFeature();
    const agent = makeAgent(feature);

    await agent.onCall('first');
    expect(feature.baseCalls).toHaveLength(1);
    await agent.rollbackToCall(0);
    expect(feature.baseCalls).toHaveLength(1);

    await agent.onCall('first edited');
    expect(feature.baseCalls).toHaveLength(1);
    expect(countContaining(agent.getContext(), 'BASE_CONTENT')).toBe(1);
  });

  it('回退到首轮后基座与种子不重复、不丢失', async () => {
    const feature = new ProbeFeature();
    const agent = makeAgent(feature);

    await agent.constructContext({
      seed: makeSeedConfig({
        packageId: 'pkg-rollback',
        seedMessages: [{ role: 'user', content: 'SEED_ROLLBACK' }],
      }),
    });
    await agent.onCall('first');
    expect(feature.baseCalls).toHaveLength(1);
    expect(countContaining(agent.getContext(), 'SEED_ROLLBACK')).toBe(1);

    await agent.rollbackToCall(1);
    expect(feature.baseCalls).toHaveLength(1);
    expect(countContaining(agent.getContext(), 'BASE_CONTENT')).toBe(1);
    expect(agent.getContext().getAll().filter(message => message.content === 'SEED_ROLLBACK')).toHaveLength(1);

    await agent.onCall('first edited');
    expect(feature.baseCalls).toHaveLength(1);
    expect(agent.getContext().getAll().filter(message => message.content === 'SEED_ROLLBACK')).toHaveLength(1);
  });

  it('种子放置后首个新轮次号是旧末轮 + 1（不因构造期赋 _callIndex 产生空号）', async () => {
    const trimFeature = new ProbeFeature();
    const trimAgent = makeAgent(trimFeature);
    await trimAgent.constructContext({
      seed: makeSeedConfig({
        packageId: 'pkg-trim-turn',
        sourceSessionId: 'source-turn',
        mode: 'trim-transcript',
        sourceCallIndex: 1,
        seedMessages: [
          { role: 'user', content: 'seed turn 0', turn: 0 },
          { role: 'assistant', content: 'seed reply 0', turn: 0 },
          { role: 'user', content: 'seed turn 1', turn: 1 },
          { role: 'assistant', content: 'seed reply 1', turn: 1 },
        ],
      }),
    });
    expect(trimAgent._callIndex).toBe(1);
    await trimAgent.onCall('next turn');
    const trimUser = trimAgent.getContext().getAll().find(m => m.role === 'user' && m.content === 'next turn');
    expect(trimUser?.turn).toBe(2);

    // summary：种子只有一条 turn 0 的 system 摘要，靠 sourceCallIndex 保证新轮越过源末轮。
    const summaryFeature = new ProbeFeature();
    const summaryAgent = makeAgent(summaryFeature);
    await summaryAgent.constructContext({
      seed: makeSeedConfig({
        packageId: 'pkg-summary-turn',
        sourceSessionId: 'source-turn',
        mode: 'summarized-nine-section',
        sourceCallIndex: 4,
        seedMessages: [
          { role: 'system', content: 'SUMMARY_SEED', turn: 0 },
        ],
      }),
    });
    expect(summaryAgent._callIndex).toBe(4);
    await summaryAgent.onCall('after summary');
    const summaryUser = summaryAgent.getContext().getAll().find(m => m.role === 'user' && m.content === 'after summary');
    expect(summaryUser?.turn).toBe(5);
  });
});
