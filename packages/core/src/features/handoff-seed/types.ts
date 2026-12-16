/**
 * Handoff-Seed 类型定义（过渡期别名，实现在 core/context-seed.ts）。
 */

export type {
  ContextSeedMessage as HandoffSeedMessage,
  ContextSeedAppendix as HandoffSeedAppendix,
  ContextSeedConfig as HandoffSeedFeatureConfig,
  ContextSeedInjectionFacts as HandoffSeedInjectionFacts,
} from '../../core/context-seed.js';
export type { ContinuityPackage as HandoffSeedPayload } from '../../core/continuity/package.js';

/**
 * 注入事实快照（ADR-0024 PR-3 marker 注入侧）。
 * `injected` 标志已随 ADR-0074 移除：注入由框架构造步骤保证每 context 一次。
 */
export interface HandoffSeedSnapshot {
  packageId?: string;
  seedCount?: number;
  firstMessageSeq?: number;
  lastMessageSeq?: number;
}
