/**
 * OpencodeBasicFeature - 基础文件操作工具集
 * 来自 opencode 项目的优秀基础文件工具实现
 *
 * 包含工具：
 * - read: 文件读取（支持 offset/limit 分页）
 * - write: 文件写入（覆盖模式）
 * - edit: 文件编辑（智能匹配策略）
 * - ls: 目录列表（树形结构）
 * - glob: 文件模式搜索
 * - grep: 内容搜索（基于 ripgrep）
 *
 * 安全机制：
 * - "先读后写"保护：write 工具前必须先 read 过该文件
 */

import { fileURLToPath } from 'url';
import { promises as fs } from 'fs';
import { Decision } from '../../core/lifecycle.js';
import type { HookDeclarations } from '../../core/hook-declarations.js';
import { CoreLifecycle } from '../../core/lifecycle.js';
import type { AgentFeature, FeatureStateSnapshot, PackageInfo } from '../../core/feature.js';
import type { ToolContext } from '../../core/lifecycle.js';
import type { FeatureInitContext } from '../../core/feature.js';
import type { DecisionResult } from '../../core/lifecycle.js';
import { getPackageInfoFromSource } from '../../core/feature.js';
import {
  createReadTool,
  createWriteTool,
  createEditTool,
  createBatchReplaceTool,
  createLsTool,
  createGlobTool,
  createGrepTool,
  tryNamedPathArg,
  resolveWorkspacePath,
  createReadDedupState,
  serializeReadDedupState,
  deserializeReadDedupState,
} from './tools.js';

const __filename = fileURLToPath(import.meta.url);

export interface OpencodeBasicFeatureConfig {
  workspaceDir?: string;
}

/**
 * OpencodeBasic Feature - 基础文件操作工具集
 */
export class OpencodeBasicFeature implements AgentFeature {

  static hooks: HookDeclarations = {
    validateWriteOperation: { lifecycle: CoreLifecycle.ToolUse, kind: 'guard' as const, role: 'advisor' as const },
  };
  readonly name = 'opencode-basic';
  readonly source = __filename.replace(/\\/g, '/');
  readonly description = '提供读写文件、编辑、列目录、glob 和 grep 等基础工程化工具。包含"先读后写"安全保护机制。';

  /**
   * 存储已读取文件的路径（绝对路径）
   * 在整个 Session 生命周期中保持，用于验证 write 操作
   */
  private readFiles = new Set<string>();

  /**
   * 本实例私有的 read 去重状态，注入给 read/write/edit/batch_replace 工具
   */
  private readonly readDedupState = createReadDedupState();

  /**
   * 缓存包信息
   */
  private _packageInfo: PackageInfo | null = null;

  /**
   * 获取包信息（统一打包方案）
   */
  getPackageInfo(): PackageInfo | null {
    if (!this._packageInfo) {
      this._packageInfo = getPackageInfoFromSource(this.source);
    }
    return this._packageInfo;
  }

  /**
   * 获取模板名称列表（统一打包方案）
   */
  getTemplateNames(): string[] {
    return [
      'read',
      'write',
      'edit',
      'batch_replace',
      'ls',
      'glob',
      'grep',
    ];
  }

  /**
   * Logger 实例，用于记录结构化日志
   */
  private logger: any;
  private readonly workspaceDir: string;

  constructor(config: OpencodeBasicFeatureConfig = {}) {
    // eslint-disable-next-line no-restricted-syntax -- 防御性默认值，共享进程下返回 Claw 根目录；宿主应显式传 workspaceDir
    this.workspaceDir = config.workspaceDir || process.cwd();
  }

  /**
   * Feature 初始化时清空读取历史
   */
  async onInitiate(ctx: FeatureInitContext): Promise<void> {
    this.readFiles.clear();
    this.readDedupState.entries.clear();
    this.logger = ctx.logger;
    this.logger?.info('OpencodeBasic read history initialized', {
      feature: 'opencode-basic',
      lifecycle: 'AgentInitiate'
    });
  }

  captureState(): FeatureStateSnapshot {
    return {
      readFiles: Array.from(this.readFiles),
      readDedupState: serializeReadDedupState(this.readDedupState),
    };
  }

  restoreState(snapshot: FeatureStateSnapshot): void {
    const state = snapshot as { readFiles?: string[]; readDedupState?: unknown };
    this.readFiles = new Set(state.readFiles ?? []);
    deserializeReadDedupState(this.readDedupState, state.readDedupState);
  }

  /**
   * 工具使用前拦截器
   * - 记录 read 操作的文件路径
   * - 验证 write 操作是否已先读取（write 创建的新文件自动豁免）；
   *   edit 不经此闸门（盲改防护已按摩擦治理决策撤除，编辑安全由 edit 自身
   *   的精确匹配与唯一性要求承担）
   */
  async validateWriteOperation(ctx: ToolContext): Promise<DecisionResult> {
    const toolName = ctx.call.name;

    // 记录 read 操作
    if (toolName === 'read') {
      // 无可用路径（缺失/空串/纯白）时不抛错：抛错会被框架捕获并记为
      // Reverse hook execution failed 噪音日志；放行即可，read 自身会
      // 给出面向模型的缺参报错。
      const filePath = tryNamedPathArg(ctx.call.arguments || {}, 'filePath', 'filepath', 'path');
      if (filePath === undefined) return Decision.Continue;
      const normalizedPath = resolveWorkspacePath(filePath, this.workspaceDir);
      this.readFiles.add(normalizedPath);

      this.logger?.info('File read tracked', {
        filePath: normalizedPath,
        totalReadFiles: this.readFiles.size,
        feature: 'opencode-basic',
        lifecycle: 'ToolUse',
        hookMethod: 'validateWriteOperation'
      });

      return Decision.Continue;
    }

    // 验证 write 操作
    if (toolName === 'write') {
      // 无可用路径时无"已存在文件"可查，闸门无职责：直接放行，交由
      // write 自身的废路径兜底（内容落 .agentdev/temp）处理。
      const filePath = tryNamedPathArg(ctx.call.arguments || {}, 'filePath', 'filepath', 'path');
      if (filePath === undefined) return Decision.Continue;
      const normalizedPath = resolveWorkspacePath(filePath, this.workspaceDir);

      // 检查文件是否存在
      const exists = await fs.stat(normalizedPath)
        .then(() => true)
        .catch(() => false);

      // 新建文件，允许并记录，后续对同一文件的 write 不再被此闸门拦截
      if (!exists) {
        this.readFiles.add(normalizedPath);

        this.logger?.info('Write allowed for new file', {
          filePath: normalizedPath,
          feature: 'opencode-basic',
          lifecycle: 'ToolUse',
          hookMethod: 'validateWriteOperation'
        });
        return Decision.Continue;
      }

      // 修改现有文件，检查是否已读或已 write 过
      if (!this.readFiles.has(normalizedPath)) {
        this.logger?.warn(`${toolName} blocked: file not read in this session`, {
          filePath: normalizedPath,
          readFiles: Array.from(this.readFiles),
          feature: 'opencode-basic',
          lifecycle: 'ToolUse',
          hookMethod: 'validateWriteOperation'
        });

        return {
          action: Decision.Deny,
          reason: `文件 ${filePath} 在当前会话中未读取过。请先使用 read 工具查看文件内容后再进行修改。`
        };
      }

      this.logger?.info(`${toolName} allowed: file was read or written previously`, {
        filePath: normalizedPath,
        feature: 'opencode-basic',
        lifecycle: 'ToolUse',
        hookMethod: 'validateWriteOperation'
      });

      return Decision.Continue;
    }

    // 其他工具，放行
    return Decision.Continue;
  }

  /**
   * 获取所有工具
   */
  getTools() {
    return [
      createReadTool(this.workspaceDir, this.readDedupState),
      createWriteTool(this.workspaceDir, this.readDedupState),
      createEditTool(this.workspaceDir, this.readDedupState),
      createBatchReplaceTool(this.workspaceDir, this.readDedupState),
      createLsTool(this.workspaceDir),
      createGlobTool(this.workspaceDir),
      createGrepTool(this.workspaceDir),
    ];
  }

}
