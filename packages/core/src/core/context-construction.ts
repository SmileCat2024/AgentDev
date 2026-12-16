/**
 * Context 构造（ADR-0074 D2/D3）。
 *
 * 框架持有构造顺序：
 *   app 系统提示词 →（接续时）状态导入 → 基座阶段 →（接续时）放种子 → 构造完成
 *
 * 基座阶段由 CoreLifecycle.ContextConstruct 反向钩子承载：每个 context 构造
 * 一次，新会话与接续同构。恢复会话与回退不重新构造。
 */

import type { AgentFeature, RestoreOrigin } from './feature.js';
import type { SessionContinuityEntry } from './continuity/package.js';
import {
  defaultContinuityProtocolRegistry,
  type ContinuityProtocolRegistry,
} from './continuity/protocol.js';
import { validateContinuityDescriptor } from './continuity/participant.js';
import type { ContextSeedConfig } from './context-seed.js';

export interface ContextContinuityImport {
  /** 接续包中自声明 continuity 的 feature 状态条目（states） */
  states: SessionContinuityEntry[];
  /**
   * 导入来源：
   * - 'continuity-import'（默认）：trim / summary 接续，重建基座并放种子；
   * - 'branch-import'：分支继承，快照切片已含基座，只导入状态。
   */
  kind?: 'continuity-import' | 'branch-import';
  sourceSessionId?: string;
  /** 接续形态（trim-transcript / summary-message / branch 等），透传给 restoreState。 */
  mode?: string;
}

export interface ContextConstructOptions {
  /** 接续时的状态导入描述；新会话不传。 */
  continuity?: ContextContinuityImport;
  /** 接续种子配置；由框架在基座阶段之后安放。 */
  seed?: ContextSeedConfig;
}

export interface ContextConstructContinuityInfo {
  kind: 'continuity-import' | 'branch-import';
  sourceSessionId?: string;
  mode?: string;
}

export interface ImportContextContinuityStatesOptions {
  /** 协议适配器注册表；缺省使用默认注册表。 */
  registry?: ContinuityProtocolRegistry;
}

/**
 * 状态导入：只对自声明 continuity descriptor 且 protocol 匹配的 feature
 * 调用 restoreState，origin 带 continuity-import / branch-import 与 mode。
 *
 * 协议描述符校验与协议适配器共用 continuity 协议层：descriptor 非法或
 * protocol 不匹配的条目跳过；匹配条目经注册表 import adapter 变换后导入
 * （adapter 返回 null/undefined 表示跳过）。
 */
export async function importContextContinuityStates(
  features: Map<string, AgentFeature>,
  entries: SessionContinuityEntry[] | undefined,
  origin: RestoreOrigin,
  options: ImportContextContinuityStatesOptions = {},
): Promise<string[]> {
  const imported: string[] = [];
  if (!Array.isArray(entries)) return imported;
  const registry = options.registry ?? defaultContinuityProtocolRegistry;

  for (const entry of entries) {
    const featureName = typeof entry?.featureName === 'string' ? entry.featureName.trim() : '';
    if (!featureName) continue;

    const feature = features.get(featureName);
    if (!feature || typeof feature.restoreState !== 'function') continue;

    const continuityFeature = feature as AgentFeature & {
      getContinuityDescriptor?: () => { protocol?: string; importMode?: 'replace' | 'merge' } | null;
    };
    const descriptor = typeof continuityFeature.getContinuityDescriptor === 'function'
      ? validateContinuityDescriptor(continuityFeature.getContinuityDescriptor())
      : null;
    const protocol = typeof entry.protocol === 'string' ? entry.protocol.trim() : '';
    if (!descriptor || !protocol || descriptor.protocol !== protocol) continue;

    const rawImportMode = (entry as { importMode?: unknown }).importMode;
    if (rawImportMode !== undefined && rawImportMode !== 'replace' && rawImportMode !== 'merge') continue;
    const importMode: 'replace' | 'merge' = rawImportMode === 'merge'
      || (rawImportMode === undefined && descriptor.importMode === 'merge')
      ? 'merge'
      : 'replace';

    const entryMode = typeof entry.mode === 'string' && entry.mode.trim() ? entry.mode.trim() : '';
    const effectiveOrigin: RestoreOrigin = {
      ...origin,
      ...(entryMode ? { mode: entryMode } : {}),
    };

    const state = registry.importState(protocol, entry.state, {
      kind: effectiveOrigin.kind,
      ...('sourceSessionId' in effectiveOrigin && effectiveOrigin.sourceSessionId
        ? { sourceSessionId: effectiveOrigin.sourceSessionId }
        : {}),
      ...('mode' in effectiveOrigin && effectiveOrigin.mode ? { mode: effectiveOrigin.mode } : {}),
      featureName,
      protocol,
      importMode,
    });
    if (state === null || state === undefined) continue;

    await feature.restoreState(state, { origin: effectiveOrigin });
    imported.push(featureName);
  }

  return imported;
}
