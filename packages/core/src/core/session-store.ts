import { copyFile, mkdir, readFile, readdir, rename, rm, unlink, writeFile } from 'fs/promises';
import { resolve } from 'path';
import { cwd } from 'process';
import type { ContextSnapshot, ContextBoundaryV2 } from './context.js';
import type { FeatureCheckpoint } from './checkpoint.js';
import type { UsageStatsSnapshot } from './usage.js';
import type { CallOutcome } from './lifecycle.js';
import type { ContextSeedInjectionFacts } from './context-seed.js';
import type { ImageInput, InputReceiptIdentity, TurnKind } from './types.js';
import { decodeSessionSnapshot, encodeSessionSnapshot } from './session-format.js';

/** Recovery evidence, not part of the transcript or a grant to execute. */
export interface StagedInputReceipt {
  receipt: InputReceiptIdentity;
  text: string;
  images?: ImageInput[];
  timestamp?: number;
  kind?: TurnKind;
  source?: string;
  activations?: string[];
  metadata?: Record<string, unknown>;
}

export interface AgentRuntimeSnapshot {
  initialized: boolean;
  callIndex: number;
  context?: ContextSnapshot;
  /** Whether this snapshot was captured within an unfinished call. */
  callState?: 'running' | 'idle';
  featureStates: FeatureCheckpoint[];
  usageStats?: UsageStatsSnapshot;
  /** 最近一次已结束 Call 的结构化终态。旧会话缺省为 undefined。 */
  lastCallOutcome?: CallOutcome;
  /** 框架构造步骤安放种子后的注入事实（ADR-0024 PR-3 注入侧 marker）。 */
  seedInjection?: ContextSeedInjectionFacts;
}

/**
 * Runtime 状态（不含 Context），用于增量 checkpoint。
 *
 * rollback 截断 Context 后，需要恢复 Feature / usage / callIndex 等
 * 非消息运行态。这些字段不能从消息长度推导，必须完整保存。
 */
export interface RuntimeStateWithoutContext {
  initialized: boolean;
  callIndex: number;
  featureStates: FeatureCheckpoint[];
  usageStats?: UsageStatsSnapshot;
  lastCallOutcome?: CallOutcome;
  seedInjection?: ContextSeedInjectionFacts;
}

/**
 * v1 call rollback snapshot — 完整 runtime 深拷贝。
 *
 * 保留用于向后兼容：老会话文件中的 checkpoint 都是这种格式，
 * 以及 v2 迁移时无法安全转换为 boundary 的 checkpoint。
 */
export interface LegacyCallRollbackSnapshot {
  kind: 'legacy-full-snapshot';
  callIndex: number;
  draftInput: string;
  runtime: AgentRuntimeSnapshot;
  legacyReason?: string;
}

/**
 * v2 增量 call rollback snapshot — 只存边界 + 运行态。
 *
 * 不再嵌入完整 Context 深拷贝，而是记录两个数组的长度边界。
 * rollback 时通过 truncateToBoundary() 按长度截断当前 Context。
 */
export interface IncrementalCallRollbackSnapshot {
  kind: 'context-boundary';
  callIndex: number;
  draftInput: string;
  contextBoundary: ContextBoundaryV2;
  runtimeState: RuntimeStateWithoutContext;
}

/**
 * Call rollback checkpoint — v1/v2 union type。
 *
 * 新 checkpoint 总是 'context-boundary'；
 * 从老会话加载的 checkpoint 可能是 'legacy-full-snapshot'。
 */
export type CallRollbackSnapshotV2 =
  | IncrementalCallRollbackSnapshot
  | LegacyCallRollbackSnapshot;

/**
 * @deprecated 使用 CallRollbackSnapshotV2 代替。
 * 保留用于 v1 会话文件的反序列化兼容。
 */
export interface CallRollbackSnapshot {
  callIndex: number;
  draftInput: string;
  runtime: AgentRuntimeSnapshot;
}

/**
 * 命名检查点 — 由 Agent 自主建立的可恢复快照
 *
 * 与 CallRollbackSnapshot 的区别：
 * - CallRollbackSnapshot 面向"回到某个用户 call 之前"，是 onCall 的副产品
 * - NamedCheckpoint 面向"Agent 主动建立的恢复点"，有稳定 ID，可跨 segment 引用
 *
 * checkpoint 表示控制工具执行完成、tool result 已写入、
 * 当前 segment 已完全结束之后的 runtime 状态（协议完整）。
 */
export interface NamedCheckpoint {
  /** 全局唯一的 checkpoint ID（由 Agent 提供） */
  id: string;
  /** 创建时间戳 */
  createdAt: number;
  /** 创建时的 callIndex */
  sourceCallIndex: number;
  /** 完整的 runtime snapshot */
  runtime: AgentRuntimeSnapshot;
}

export interface AgentSessionSnapshot {
  version: number;
  sessionId: string;
  savedAt: number;
  agentType: string;
  runtime: AgentRuntimeSnapshot;
  rollbackHistory: CallRollbackSnapshotV2[];
  /** Inputs awaiting reconciliation; never restored into Context. */
  stagedInputReceipts?: StagedInputReceipt[];
  /** 命名检查点列表（可选，用于 checkpoint/rollback 能力） */
  namedCheckpoints?: NamedCheckpoint[];
}

export interface SessionStore {
  save(sessionId: string, snapshot: AgentSessionSnapshot): Promise<string>;
  load(sessionId: string): Promise<AgentSessionSnapshot>;
  list(): Promise<string[]>;
  delete(sessionId: string): Promise<void>;
}

const DEFAULT_SESSION_DIR = resolve(cwd(), '.agentdev', 'sessions');
// 同一进程内多个 store 也可能指向同一文件；按路径串行，避免自动保存与关闭保存争用临时文件。
const pendingSessionWrites = new Map<string, Promise<string>>();

export class FileSessionStore implements SessionStore {
  constructor(private readonly baseDir: string = DEFAULT_SESSION_DIR) {}

  async save(sessionId: string, snapshot: AgentSessionSnapshot): Promise<string> {
    const filePath = this.resolvePath(sessionId);
    const key = process.platform === 'win32' ? filePath.toLowerCase() : filePath;
    const previous = pendingSessionWrites.get(key) ?? Promise.resolve();
    // 前次错误仍由其调用方接收；后续保存必须能够继续，不继承前次失败。
    const write = previous.catch(() => {}).then(async () => {
      await mkdir(this.baseDir, { recursive: true });
      // 2.2 编码：落盘前移除快照内冗余（enrichedMessages 差量化、思考文本去重），
      // 语义见 session-format.ts；内存形态不变，仅影响落盘形状。
      await this.atomicWriteJson(filePath, encodeSessionSnapshot(snapshot));
      return filePath;
    });
    pendingSessionWrites.set(key, write);
    try {
      return await write;
    } finally {
      if (pendingSessionWrites.get(key) === write) pendingSessionWrites.delete(key);
    }
  }

  /**
   * 原子写 JSON：先写临时文件，再 rename 到目标路径。
   *
   * 对齐 Claw 侧 server/thread-control/thread-store.js 的 _atomicWriteJson 模式，
   * 避免直接 writeFile 目标文件在进程崩溃/断电时留下半截损坏的 JSON（JSON.parse 会失败，
   * 且 Claw 侧会在加载时静默丢弃损坏会话）。处理跨平台差异：
   * - EPERM / EACCES：Windows 上 rename 覆盖已存在文件可能失败，先 unlink 再 rename。
   * - EXDEV：临时文件与目标位于不同设备（如不同挂载点），回退 copyFile + unlink。
   */
  private async atomicWriteJson(filePath: string, data: unknown): Promise<void> {
    const tmpPath = `${filePath}.tmp`;
    // 紧凑序列化（v2.1 起）：会话文件可达数 MB，缩进空白曾占约 21% 体积；
    // JSON.parse 对空白不敏感，读取端兼容全部历史格式。
    await writeFile(tmpPath, JSON.stringify(data), 'utf-8');
    try {
      await rename(tmpPath, filePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EPERM' || code === 'EACCES') {
        await unlink(filePath).catch(() => {});
        await rename(tmpPath, filePath);
      } else if (code === 'EXDEV') {
        await copyFile(tmpPath, filePath);
        await unlink(tmpPath).catch(() => {});
      } else {
        throw err;
      }
    }
  }

  async load(sessionId: string): Promise<AgentSessionSnapshot> {
    const filePath = this.resolvePath(sessionId);
    const content = await readFile(filePath, 'utf-8');
    // 2.2 解码：展开 enrichedMessagesDelta、重建思考文本；1 / 2 / 2.1 文件
    // 没有该键，原样返回，加载行为不变。
    return decodeSessionSnapshot(JSON.parse(content)) as AgentSessionSnapshot;
  }

  async list(): Promise<string[]> {
    await mkdir(this.baseDir, { recursive: true });
    const entries = await readdir(this.baseDir, { withFileTypes: true });
    return entries
      .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .map(entry => entry.name.replace(/\.json$/i, ''))
      .sort();
  }

  async delete(sessionId: string): Promise<void> {
    await rm(this.resolvePath(sessionId), { force: true });
  }

  private resolvePath(sessionId: string): string {
    return resolve(this.baseDir, `${sessionId}.json`);
  }
}

let defaultSessionStore: SessionStore | undefined;

export function getDefaultSessionStore(): SessionStore {
  if (!defaultSessionStore) {
    defaultSessionStore = new FileSessionStore();
  }
  return defaultSessionStore;
}
