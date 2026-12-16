/**
 * MemoryFeature - 读取项目文档（如 CLAUDE.md）并注入到上下文
 *
 * ADR-0074 D2/D5：项目文档属于基座内容，由框架构造步骤在每个 context
 * 构造时执行一次（ContextConstruct）；本 feature 只声明贡献什么，不判断
 * 是否首次、不维护 injected 防重状态。
 *
 * - 读取工作目录下的指定文档文件
 * - 如果文件存在，将其作为系统消息注入到上下文中
 * - 支持配置多个文档文件，相对路径以工作目录为基准
 */

import { fileURLToPath } from 'url';
import { readFileSync, existsSync } from 'fs';
import { resolve, isAbsolute } from 'path';
import { CoreLifecycle } from '@agentdevjs/core';
import type { HookDeclarations } from '@agentdevjs/core';
import type { AgentFeature, FeatureInitContext, FeatureContext, PackageInfo, FeatureManifestDefinition } from '@agentdevjs/core';
import { getPackageInfoFromSource } from '@agentdevjs/core';

export interface MemoryFeatureConfig {
  /** 读取 CLAUDE.md 的工作目录 */
  workspaceDir?: string;
  /** 宿主资源目录；如果提供，优先从这里读取文档 */
  resourceRoot?: string;
  /** 文档文件列表（相对路径以 workspaceDir 为基准），默认 ['CLAUDE.md'] */
  documents?: string[];
}

export class MemoryFeature implements AgentFeature {

  static hooks: HookDeclarations = {
    injectCLAUDEContent: { lifecycle: CoreLifecycle.ContextConstruct, kind: 'observe' as const },
  };
  readonly name = 'memory';
  readonly dependencies: string[] = [];
  readonly source = fileURLToPath(import.meta.url).replace(/\\/g, '/');
  readonly description = '自动读取并注入项目文档文件（如 CLAUDE.md）作为系统提示词。';

  private documents: string[];
  private baseDir: string;
  private _packageInfo: PackageInfo | null = null;

  constructor(config: MemoryFeatureConfig = {}) {
    this.documents = Array.isArray(config.documents) && config.documents.length > 0
      ? config.documents.filter(d => typeof d === 'string' && d.trim())
      : ['CLAUDE.md', 'AGENT.md'];
    this.baseDir = config.resourceRoot ?? config.workspaceDir ?? process.cwd();
  }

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
   * 此 Feature 没有模板，返回空数组
   */
  getTemplateNames(): string[] {
    return [];
  }

  getFeatureManifest(): FeatureManifestDefinition {
    return {
      schemaVersion: 1 as const,
      settings: {
        properties: {
          readClaudeMd: {
            type: 'boolean' as const,
            title: 'CLAUDE.md',
            description: '读取工作目录下的 CLAUDE.md 文件',
            default: true,
          },
          readAgentMd: {
            type: 'boolean' as const,
            title: 'AGENT.md',
            description: '读取工作目录下的 AGENT.md 文件',
            default: true,
          },
          extraDocs: {
            type: 'file' as const,
            title: '自定义文档',
            description: '额外的文档文件路径。相对路径（如 docs/RULES.md）以工作目录为基准，绝对路径直接使用。',
            default: [],
            maxItems: 10,
            accept: '.md,.txt',
          },
        },
      },
    };
  }

  /**
   * 初始化钩子：从 featureConfig 读取运行时配置，覆盖构造函数默认值
   */
  async onInitiate(ctx: FeatureInitContext): Promise<void> {
    const wsDir = ctx.config?.workspaceDir;
    if (wsDir) {
      this.baseDir = wsDir;
    }

    const fc = ctx.featureConfig;
    if (fc && typeof fc === 'object') {
      const c = fc as Record<string, unknown>;
      const docs: string[] = [];

      if (c.readClaudeMd !== false) docs.push('CLAUDE.md');
      if (c.readAgentMd !== false) docs.push('AGENT.md');

      if (Array.isArray(c.extraDocs)) {
        for (const d of c.extraDocs) {
          if (typeof d === 'string' && d.trim()) {
            docs.push(d.trim());
          }
        }
      }

      this.documents = docs;
    }
  }

  /**
   * 基座阶段钩子：贡献项目文档内容（每 context 构造一次由框架保证）
   */
  async injectCLAUDEContent(
    ctx: import('@agentdevjs/core').ContextConstructContext
  ): Promise<void> {
    // 每个文档作为独立的系统消息注入
    for (const doc of this.documents) {
      const filePath = isAbsolute(doc) ? doc : resolve(this.baseDir, doc);
      if (!existsSync(filePath)) {
        continue;
      }
      try {
        const content = readFileSync(filePath, 'utf-8');
        if (content && content.trim().length > 0) {
          ctx.context.add({ role: 'system', content });
        }
      } catch {
        // 容错：跳过读取失败的文件
      }
    }
  }

  /**
   * 获取钩子描述（用于调试器）
   */
  getHookDescription(lifecycle: string, methodName: string): string | undefined {
    if (lifecycle === 'ContextConstruct' && methodName === 'injectCLAUDEContent') {
      return '在上下文构造的基座阶段读取并注入项目文档文件内容';
    }
    return undefined;
  }
}
