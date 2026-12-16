/**
 * Continuity 协议层（ADR-0074 D7）。
 *
 * 框架只提供协议描述符校验与按 protocol 注册的适配器开放面；具体协议名与
 * 业务状态规范化由宿主（或 Feature 自身）提供，框架不写死任何宿主协议。
 *
 * 未登记的 protocol（含 GENERIC_CONTINUITY_PROTOCOL）走通用透传：state 原样
 * 进出，只剥离 continuity descriptor 保留字段。
 */

import type { AgentSessionSnapshot } from '../session-store.js';
import type { RestoreOrigin } from '../feature.js';
import type { SessionContinuityEntry } from './package.js';
import {
  readContinuityDescriptor,
  stripContinuityField,
} from './participant.js';

/** 状态导入适配器上下文（宿主 adapter 可读取来源与接续形态）。 */
export interface ContinuityImportAdapterOptions {
  /** 恢复来源类型（continuity-import / branch-import 等）。 */
  kind: RestoreOrigin['kind'];
  /** 源会话 id。 */
  sourceSessionId?: string;
  /** 接续形态（trim / summary 等），透传自 RestoreOrigin.mode。 */
  mode?: string;
  /** 目标 feature 名。 */
  featureName: string;
  /** 协议标识。 */
  protocol: string;
  /** 条目导入模式。 */
  importMode: 'replace' | 'merge';
}

/**
 * Protocol Adapter 合约：
 * - `exportAdapter(rawSnapshot) => state | null`：从源会话 feature 快照提取
 *   可转移状态；返回 null/undefined 表示当前无可转移状态（条目丢弃）。
 * - `importAdapter(state, options) => state | null`：导入前变换状态（如注入
 *   metadata）；返回 null/undefined 表示跳过该 feature 的导入。
 */
export interface ContinuityProtocolAdapter<TState = unknown> {
  exportAdapter?: (rawSnapshot: unknown) => TState | null | undefined;
  importAdapter?: (state: TState, options: ContinuityImportAdapterOptions) => TState | null | undefined;
}

function cloneJsonValue(value: unknown): unknown {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

function cleanProtocol(protocol: unknown): string {
  return typeof protocol === 'string' ? protocol.trim() : '';
}

/** 按 protocol 注册的适配器注册表（开放命名空间，不是 feature 注册表）。 */
export class ContinuityProtocolRegistry {
  private readonly adapters = new Map<string, ContinuityProtocolAdapter>();

  register(protocol: string, adapter: ContinuityProtocolAdapter): void {
    const normalized = cleanProtocol(protocol);
    if (!normalized) throw new Error('Continuity protocol must be a non-empty string');
    if (!adapter || typeof adapter !== 'object') {
      throw new Error('Continuity protocol adapter must be an object');
    }
    this.adapters.set(normalized, adapter);
  }

  unregister(protocol: string): boolean {
    const normalized = cleanProtocol(protocol);
    if (!normalized) return false;
    return this.adapters.delete(normalized);
  }

  get(protocol: string): ContinuityProtocolAdapter | undefined {
    const normalized = cleanProtocol(protocol);
    if (!normalized) return undefined;
    return this.adapters.get(normalized);
  }

  has(protocol: string): boolean {
    return this.get(protocol) !== undefined;
  }

  clear(): void {
    this.adapters.clear();
  }

  /** 导出：adapter 存在时交由其提取；否则剥离 descriptor 后克隆透传。 */
  exportState(protocol: string, rawSnapshot: unknown): unknown | null {
    const adapter = this.get(protocol);
    if (adapter?.exportAdapter) {
      const state = adapter.exportAdapter(rawSnapshot);
      return state === undefined ? null : state;
    }
    const stripped = cloneJsonValue(stripContinuityField(rawSnapshot));
    return stripped === undefined ? null : stripped;
  }

  /** 导入：adapter 存在时交由其变换；否则 state 原样透传。 */
  importState(
    protocol: string,
    state: unknown,
    options: ContinuityImportAdapterOptions,
  ): unknown | null {
    const adapter = this.get(protocol);
    if (adapter?.importAdapter) {
      const transformed = adapter.importAdapter(state, options);
      return transformed === undefined ? null : transformed;
    }
    return state;
  }
}

/** 进程默认协议适配器注册表。宿主启动时按 protocol 注册适配器。 */
export const defaultContinuityProtocolRegistry = new ContinuityProtocolRegistry();

/** 向默认注册表登记一个 protocol adapter。 */
export function registerContinuityProtocolAdapter(
  protocol: string,
  adapter: ContinuityProtocolAdapter,
): void {
  defaultContinuityProtocolRegistry.register(protocol, adapter);
}

/** 从默认注册表移除一个 protocol adapter。 */
export function unregisterContinuityProtocolAdapter(protocol: string): boolean {
  return defaultContinuityProtocolRegistry.unregister(protocol);
}

/** 读取默认注册表中的 protocol adapter。 */
export function getContinuityProtocolAdapter(protocol: string): ContinuityProtocolAdapter | undefined {
  return defaultContinuityProtocolRegistry.get(protocol);
}

export interface ExportContinuityStatesOptions {
  /** 适配器注册表；缺省使用默认注册表。 */
  registry?: ContinuityProtocolRegistry;
  /** 接续形态；写入每条 state 条目的 mode。 */
  mode?: string;
}

/**
 * 从源会话快照导出所有自声明 continuity 的 feature 状态条目。
 *
 * 遍历 runtime.featureStates，仅采集 snapshot 内携带合法 continuity descriptor
 * 的 feature；通过协议注册表的 export adapter 提取状态（未登记走透传），
 * adapter 返回 null/undefined 的条目丢弃。
 */
export function exportContinuityStates(
  sessionSnapshot: AgentSessionSnapshot | null | undefined,
  options: ExportContinuityStatesOptions = {},
): SessionContinuityEntry[] {
  const registry = options.registry ?? defaultContinuityProtocolRegistry;
  const checkpoints = Array.isArray(sessionSnapshot?.runtime?.featureStates)
    ? sessionSnapshot.runtime.featureStates
    : [];
  const states: SessionContinuityEntry[] = [];

  for (const checkpoint of checkpoints) {
    const featureName = typeof checkpoint?.featureName === 'string' ? checkpoint.featureName.trim() : '';
    if (!featureName) continue;

    const rawSnapshot = checkpoint?.snapshot;
    const descriptor = readContinuityDescriptor(rawSnapshot);
    if (!descriptor) continue;

    const state = registry.exportState(descriptor.protocol, rawSnapshot);
    if (state === null || state === undefined) continue;

    const mode = cleanProtocol(options.mode);
    states.push({
      featureName,
      protocol: descriptor.protocol,
      state,
      ...(mode ? { mode } : {}),
      importMode: descriptor.importMode === 'merge' ? 'merge' : 'replace',
    });
  }

  return states;
}
