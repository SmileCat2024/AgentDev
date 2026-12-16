/**
 * Handoff-Seed Feature（过渡期薄封装）。
 *
 * ADR-0074 D2/D3：种子安放已归框架构造步骤（Agent.constructContext），
 * 本 Feature 不再声明 CallStart 钩子、不再判断 isFirstCall、不再维护
 * injected 防重标志。保留它的唯一目的：兼容现有宿主装配
 * `agent.use(new HandoffSeedFeature(config))`——框架构造时会通过
 * getContextSeed() 读取种子并安放；同时保留注入事实快照兼容。
 */

import { fileURLToPath } from 'url';
import type {
  AgentFeature,
  FeatureContext,
  FeatureInitContext,
  FeatureStateSnapshot,
} from '../../core/feature.js';
import type { CallStartContext } from '../../core/lifecycle.js';
import {
  normalizeContextSeedConfig,
  placeContextSeed,
  type ContextSeedConfig,
  type ContextSeedInjectionFacts,
} from '../../core/context-seed.js';
import type { HandoffSeedFeatureConfig, HandoffSeedSnapshot } from './types.js';

const __filename = fileURLToPath(import.meta.url);

export class HandoffSeedFeature implements AgentFeature {
  readonly name = 'handoff-seed';
  readonly dependencies: string[] = [];
  readonly source = __filename.replace(/\\/g, '/');
  readonly description = 'Thin compatibility wrapper that supplies a handoff seed to framework context construction.';

  private readonly seed: ContextSeedConfig;
  private injectionFacts?: ContextSeedInjectionFacts;
  private logger?: FeatureInitContext['logger'];

  constructor(config: HandoffSeedFeatureConfig) {
    this.seed = normalizeContextSeedConfig(config);
  }

  /** 框架构造步骤读取种子配置（过渡期兼容入口）。 */
  getContextSeed(): ContextSeedConfig {
    return this.seed;
  }

  /** 框架安放种子后回写注入事实（供会话快照 marker 兼容）。 */
  recordContextSeedFacts(facts?: ContextSeedInjectionFacts): void {
    this.injectionFacts = facts ? { ...facts } : undefined;
  }

  async onInitiate(ctx: FeatureInitContext): Promise<void> {
    this.logger = ctx.logger;
    const { content, identity } = this.seed.package;
    this.logger?.info('Handoff seed feature initiated', {
      packageId: identity.packageId || null,
      sourceSessionId: identity.sourceSessionId || null,
      mode: identity.mode || null,
      seedMessageCount: content.seedMessages.length,
      hasSourceSummary: Boolean(content.sourceSummary),
    });
  }

  async onDestroy(_ctx: FeatureContext): Promise<void> {
    this.logger?.info('Handoff seed feature destroyed', {
      seedCount: this.injectionFacts?.seedCount ?? 0,
    });
  }

  captureState(): FeatureStateSnapshot {
    if (!this.injectionFacts) return {};
    const facts = this.injectionFacts;
    const snapshot: HandoffSeedSnapshot = {
      ...(facts.packageId ? { packageId: facts.packageId } : {}),
      seedCount: facts.seedCount,
      ...(Number.isFinite(facts.firstMessageSeq) ? { firstMessageSeq: facts.firstMessageSeq } : {}),
      ...(Number.isFinite(facts.lastMessageSeq) ? { lastMessageSeq: facts.lastMessageSeq } : {}),
    };
    return snapshot;
  }

  restoreState(snapshot: FeatureStateSnapshot): void {
    const state = snapshot as HandoffSeedSnapshot | null | undefined;
    this.injectionFacts = state && Number.isFinite(state.seedCount)
      ? {
          packageId: typeof state.packageId === 'string' ? state.packageId : '',
          seedCount: Number(state.seedCount),
          firstMessageSeq: Number.isFinite(state.firstMessageSeq) ? Number(state.firstMessageSeq) : undefined,
          lastMessageSeq: Number.isFinite(state.lastMessageSeq) ? Number(state.lastMessageSeq) : undefined,
        }
      : undefined;
  }

  /**
   * @deprecated 种子安放已归框架构造步骤；保留给旧直接调用方/测试。
   * 不做首次/防重判断——幂等由框架每 context 一次保证。
   */
  async injectHandoffSummary(ctx: CallStartContext): Promise<void> {
    const agentRef = ctx.agent as any;
    const result = placeContextSeed(ctx.context, this.seed, {
      callIndex: typeof agentRef?._callIndex === 'number' ? agentRef._callIndex : 0,
      projectRoot: typeof agentRef?.projectRoot === 'string' ? agentRef.projectRoot : undefined,
      getFeature: typeof agentRef?.getFeature === 'function'
        ? (name: string) => agentRef.getFeature(name)
        : undefined,
      sourceName: this.name,
    });
    if (typeof agentRef?._callIndex === 'number' && result.callIndex > agentRef._callIndex) {
      agentRef._callIndex = result.callIndex;
    }
    if (result.placed && result.facts) {
      this.recordContextSeedFacts(result.facts);
      const { content, identity } = this.seed.package;
      this.logger?.info('Injected handoff seed', {
        packageId: identity.packageId || null,
        sourceSessionId: identity.sourceSessionId || null,
        seedMessageCount: content.seedMessages.length,
      });
    }
  }
}
