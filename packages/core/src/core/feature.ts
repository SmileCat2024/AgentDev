/**
 * Feature System - 可外挂功能模块接口
 *
 * Feature 系统允许将功能（MCP、Skills、子代理等）从 Agent 核心中解耦，
 * 实现新功能的声明式注册和统一的生命周期管理。
 */

import type { Tool } from './types.js';
import type { ToolCall } from './types.js';
import type { UserInputRequest, UserInputResponse } from './types.js';
import type { LLMClient } from './types.js';
import type { LLMMeta } from './types.js';
import type { AgentConfig } from './types.js';
import type { Logger } from './logging.js';
import type { DataSourceRegistry } from '../template/data-source.js';
import type { CapabilityDefinition } from './capability.js';
import type { WakeupDeliver } from './background-access.js';
import type { Context } from './context.js';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { existsSync, readFileSync } from 'fs';

/**
 * Feature 上下文值类型
 */
export type ToolContextValue = Record<string, unknown>;

/**
 * Feature 上下文注入器
 * 返回要注入到 tool.execute() 的额外参数
 */
export type ContextInjector = (call: ToolCall) => ToolContextValue;

/**
 * Feature 初始化上下文
 */
export interface FeatureInitContext {
  /** Agent ID */
  agentId: string;
  /** Agent 配置 */
  config: AgentConfig;
  /** Feature 级结构化日志 */
  logger: Logger;
  /** Feature 特定配置 */
  featureConfig?: unknown;
  /** 获取其他 Feature */
  getFeature<T extends AgentFeature>(name: string): T | undefined;
  /** 注册工具 */
  registerTool(tool: Tool): void;
  /** Agent 级数据源注册表（per-Agent 实例，非进程全局） */
  dataSourceRegistry: DataSourceRegistry;
  /**
   * 模型控制面（ADR-0034 决策 4）。
   *
   * 与 hook ctx facade 的模型族同构（agent.ts 构造处的 setModel /
   * setThinkingEffort / getLLMMeta / hasModelResolver 直转），刻意不含
   * setLLM——Feature 不直接注入客户端实例，凭证与 preset 表留在应用层
   * resolver。生命周期内稳定可用：restoreSessionSnapshot 先跑各 Feature
   * 的 onInitiate（拿到本控制面）再恢复状态，恢复现场可直接 setModel。
   */
  modelControl: FeatureModelControl;
  /**
   * 宿主注入的用户交互通道。
   *
   * ThreadHost 宿主可直接提供该 handler，使不连接 DebugHub 的宿主也能响应
   * UserInputFeature 的交互请求；旧 Agent 路径可不提供（undefined），行为不变。
   */
  requestUserInput?: (request: UserInputRequest, timeout?: number) => Promise<UserInputResponse>;
  /**
   * 宿主注入的后台唤醒通知投递器（ThreadHost 路径）。
   *
   * 属性存在即表示宿主提供了投递通道（未显式注入时 ThreadHost 传入明确
   * 拒绝的 handler）：Feature 不得再回退到 Viewer/DebugHub HTTP 旧链路。
   * 旧 Agent 不设置该字段。
   */
  deliverWakeup?: WakeupDeliver;
}

/**
 * Feature 侧模型控制窄接口（ADR-0034 决策 4）。
 *
 * 语义与 Agent 同名方法完全一致（转发实现），此处只为接口收敛。
 */
export interface FeatureModelControl {
  /** 按 preset 名切换模型；false = preset 解析失败，模型未变 */
  setModel(presetName: string, opts?: { thinkingEffort?: string | null; source?: string }): boolean;
  /** 仅调整思考档位（null = 清除为厂商默认）；false = 无 presetName 可锚定或解析失败 */
  setThinkingEffort(effort: string | null, opts?: { source?: string }): boolean;
  /** 当前模型元数据（未绑定模型时返回空 meta，不抛错） */
  getLLMMeta(): LLMMeta;
  /** 是否已注入 modelResolver（setModel 可用性判据） */
  hasModelResolver(): boolean;
}

/**
 * restoreState 的恢复来源（ADR-0034 决策 4）。
 *
 * Feature 按 origin 区分"链级当前状态"与"历史快照值"——如模型选择对
 * rollback 忽略快照中的选择、对 session-revive / continuity-import /
 * branch-import 应用快照选择。
 */
export type RestoreOrigin =
  | { kind: 'session-revive' }                                                        // loadSession 快照恢复
  | { kind: 'continuity-import'; sourceSessionId?: string; mode?: string }            // 接续 / trim / summary 导入
  | { kind: 'branch-import'; sourceSessionId?: string; mode?: string }                // 分支继承（源当前值）
  | { kind: 'rollback' }                                                              // call / step / named checkpoint 回滚
  | { kind: 'hot-reload' };                                                           // reloadFeature 状态迁移

/** restoreState 的上下文（第二参，可选消费） */
export interface RestoreContext {
  origin: RestoreOrigin;
}

/**
 * Feature 是否声明可恢复状态契约。
 *
 * 与 legacy checkpoint 语义一致：只有同时实现 captureState 与 restoreState 的
 * Feature 才是可恢复状态；capture-only / restore-only 不参与状态捕获或恢复。
 */
export function hasRestorableState(
  feature: Pick<AgentFeature, 'captureState' | 'restoreState'> | null | undefined,
): boolean {
  return typeof feature?.captureState === 'function' && typeof feature?.restoreState === 'function';
}

/**
 * Feature 运行时上下文
 */
export interface FeatureContext {
  agentId: string;
  config: AgentConfig;
  getFeature<T extends AgentFeature>(name: string): T | undefined;
}

/**
 * Feature 快照状态
 *
 * 第一阶段只支持显式白名单状态：
 * - Feature 自己决定要保存什么
 * - 未声明的状态一律不保证恢复
 */
export type FeatureStateSnapshot = unknown;

/**
 * 包信息
 */
export interface PackageInfo {
  /** 包名，如 '@agentdevjs/shell-feature' 或 'agentdev' */
  name: string;
  /** 版本号（可选） */
  version?: string;
  /** 包根目录绝对路径 */
  root: string;
}

/**
 * 模板信息
 */
export interface TemplateInfo {
  /** 包名 */
  packageName: string;
  /** 模板名（不含扩展名） */
  templateName: string;
}

/**
 * Feature Manifest 配置项
 *
 * 用于声明 Feature 在 Agent Project 级别可配置的静态参数。
 * Claw 等消费端可根据该契约自动渲染表单。
 */
export interface FeatureManifestSettingProperty {
  type: 'string' | 'number' | 'boolean' | 'select' | 'file' | 'directory' | 'group';
  title: string;
  description?: string;
  default?: unknown;
  options?: Array<{ label: string; value: string | number | boolean }>;
  placeholder?: string;
  /** number 类型下的最小值 */
  min?: number;
  /** number 类型下的最大值 */
  max?: number;
  /** number 类型下的步进值 */
  step?: number;
  /** file 类型下的可接受文件类型，如 '.mp3,.wav' 或 'audio/*' */
  accept?: string | string[];
  /** directory 类型下的最大条目数 */
  maxItems?: number;
  /** type: 'group' 时的嵌套子属性 */
  properties?: Record<string, FeatureManifestSettingProperty>;
  /** 条件可见性：仅当同级指定属性值在 values 中时渲染此字段 */
  showWhen?: { property: string; values: (string | number | boolean)[] };
  /**
   * select 类型下的动态选项来源：options 由宿主在渲染时提供（活数据，
   * 无法静态枚举），options 字段省略。当前定义 'model-presets' =
   * 宿主模型 preset 清单。静态 options 存在时本字段被忽略。
   */
  dynamicOptions?: 'model-presets';
}

export interface FeatureManifestDefinition {
  schemaVersion: 1;
  settings?: {
    properties: Record<string, FeatureManifestSettingProperty>;
    /** 有序分区，用于 UI 分组渲染。省略则平铺全部属性 */
    sections?: Array<{
      id: string;
      title: string;
      description?: string;
      /** 分区内属性 key 的显示顺序 */
      properties: string[];
    }>;
  };
}

/**
 * Agent Feature 接口
 *
 * 可外挂的功能模块，提供工具和上下文注入
 */
export interface AgentFeature {
  /** Feature 名称 */
  readonly name: string;
  /**
   * 依赖的其他 Feature（装配时拓扑排序，工作项 A3）。
   *
   * 声明位置在类的静态属性上（实例字段无法装配时静态读取）：
   * ```typescript
   * class MyFeature implements AgentFeature {
   *   name = 'my-feature';
   *   static inject = ['storage'];
   * }
   * ```
   * 读取与校验见 feature-graph.ts（readInjectDeclarations / resolveFeatureOrder）。
   */
  // （接口本身不声明静态成员；inject 约定见上方文档）
  /**
   * Feature 源文件路径（import.meta.url）。
   *
   * 既是调试器展示的源码位置，也是框架自动发现 Feature 自带资源的唯一锚点。
   *
   * 约定：Feature 的所有静态资源放在 source 文件的同级目录下。
   * 框架会自动扫描 `dirname(source)/skills/` 发现内置 skill 并注入系统提示词。
   * 其他资源（图片、模板等）由 Feature 代码通过 import.meta.url 自行解析。
   *
   * 标准写法（由 create-feature 脚手架自动生成）：
   * ```typescript
   * readonly source = fileURLToPath(import.meta.url).replace(/\\/g, '/');
   * ```
   */
  readonly source?: string;
  /** 可选：用于调试器展示的 Feature 描述 */
  readonly description?: string;

  /**
   * 获取同步工具（已知工具列表）
   */
  getTools?(): Tool[];

  /**
   * 获取异步工具（需要连接、发现等）
   */
  getAsyncTools?(ctx: FeatureInitContext): Promise<Tool[]>;

  /**
   * 获取包信息
   * 
   * 返回 Feature 所在的包信息（包名、版本、根目录）
   * 用于统一模板路径解析和包管理
   * 
   * @returns 包信息，如果 Feature 不属于任何包则返回 null
   * 
   * @example
   * ```typescript
   * getPackageInfo(): PackageInfo | null {
   *   return {
   *     name: '@agentdevjs/shell-feature',
   *     version: '1.0.0',
   *     root: '/path/to/package/root'
   *   };
   * }
   * ```
   */
  getPackageInfo?(): PackageInfo | null;

  /**
   * 获取模板名称列表
   * 
   * 返回 Feature 提供的模板名称列表（不含扩展名）
   * 模板文件必须位于 {packageRoot}/dist/templates/{templateName}.render.js
   * 
   * @returns 模板名称数组
   * 
   * @example
   * ```typescript
   * getTemplateNames(): string[] {
   *   return ['bash', 'trash-delete', 'trash-list'];
   * }
   * ```
   */
  getTemplateNames?(): string[];

  /**
   * 声明 Feature 的项目级静态配置契约（Manifest）
   *
   * 该契约回答“这个 Feature 平时怎么工作”，
   * 与 Flow 节点中的 Mode（什么时候、以什么状态工作）是正交的。
   */
  getFeatureManifest?(): FeatureManifestDefinition | null;

  /**
   * 声明可调用命令（Capability）
   *
   * 命令以 `featureName.commandName` 在注册表内平面寻址，两类消费入口：
   * - 用户命令菜单：宿主下发清单时按 entryPoints 含 'slash' 过滤
   * - 其他 Feature：进程内 invokeCapability，entryPoint 为 'feature'；
   *   宿主前端转发的用户触发同样经注册表，entryPoint 为 'slash'。
   * entryPoints 是契约约束（不匹配返回 entry_point_denied），不是安全边界。
   */
  getCapabilities?(): CapabilityDefinition[];

  /**
   * 消费"随消息到达的能力激活通知"（可选）。
   *
   * 激活通知（capability refs 数组）作为用户输入的结构化元数据随消息
   * 本体流动：新 call 开始时（onCall 第三参）与 busy 排队消息的步边界
   * 注入时（react-loop drain）两个消息落地点，Agent 会按 ref 归属分组
   * 调用对应 feature 的本方法。refs 是完整引用（`featureName.commandName`），
   * feature 只需处理自己前缀的条目。
   *
   * 这是 prompt 型命令（skill 等）的唯一消费口——不解析输入文本，
   * 不维护跨消息的 pending 状态。
   */
  onCapabilityActivations?(refs: string[], ctx: { context: Context }): Promise<void>;

  /**
   * 消费"随消息到达的 user-turn 自由元数据"中归属本 feature 的命名空间值（可选）。
   *
   * user-turn 的 metadata 是自由键值对象，key 约定为消费方 feature 名（命名
   * 空间化）。busy 排队的消息在 react-loop 的步边界注入点派发（不经过新
   * call），Agent 按 key 定位 feature 调用本方法。call 边界的消息不调用本
   * 方法——metadata 经 CallStartContext.metadata 供 CallStart 钩子自取；
   * 两个入口互斥，同一条消息不会被重复消费。
   *
   * 值的形状由 feature 自行约定与校验；单个 feature 抛错不阻断其余派发。
   */
  onTurnMetadata?(value: unknown, ctx: { context: Context; agent?: unknown }): Promise<void>;

  /**
   * 声明上下文注入器
   */
  getContextInjectors?(): Map<string | RegExp, ContextInjector>;

  /**
   * 初始化钩子
   */
  onInitiate?(ctx: FeatureInitContext): Promise<void>;

  /**
   * 清理钩子
   */
  onDestroy?(ctx: FeatureContext): Promise<void>;

  /**
   * LLM 变更时调用（可选）
   *
   * Feature 可在此重新绑定对 LLM 的引用、更新阈值等。
   * 该钩子在 Agent.setLLM() 中被同步调用，且仅在 onCall 间隙执行。
   * oldLLM 在延迟绑定（构造时未传 llm）后的首次绑定为 undefined。
   */
  onLLMSwap?(newLLM: LLMClient, oldLLM: LLMClient | undefined): void;

  /**
   * 捕获可回滚的 Feature 状态
   *
   * 仅返回显式声明、可序列化的状态。
   * 未返回的字段不会参与 rollback。
   * 只有与 restoreState 同时实现时才构成可恢复状态契约（capture-only 不参与
   * 状态捕获、持久化与恢复）。
   */
  captureState?(): FeatureStateSnapshot;

  /**
   * 从快照恢复 Feature 状态
   *
   * @param ctx 恢复上下文：声明本次恢复的来源（session-revive / continuity
   *   import / rollback 等，见 RestoreOrigin）。框架内五类恢复入口都会
   *   传入；旧 Feature 不消费第二参，行为不变。宿主导入（接续/分支）由
   *   宿主显式传 origin。
   */
  restoreState?(snapshot: FeatureStateSnapshot, ctx?: RestoreContext): void | Promise<void>;

  /**
   * rollback 前钩子
   */
  beforeRollback?(snapshot: FeatureStateSnapshot): void | Promise<void>;

  /**
   * rollback 后钩子
   */
  afterRollback?(snapshot: FeatureStateSnapshot): void | Promise<void>;

  /**
   * 可选：为调试器提供 hook 的人类可读说明
   */
  getHookDescription?(lifecycle: string, methodName: string): string | undefined;

  /**
   * 宿主定向请求入口（可选，ADR-0018 反向通道 / ADR-0034 契约化）。
   *
   * 宿主（Claw run-prebuilt-agent 等）经 feature-comms 通道转发前端请求
   * 时按本方法存在性调用（原 duck-typing 沉淀为契约）。requestType 与
   * payload 形状由 Feature 自行约定与校验；抛错或返回 rejected promise
   * 由宿主转译为通道错误回执，不中断 Agent 运行。
   */
  onHostRequest?(requestType: string, payload: unknown, ctx: { channelId: string; sessionId?: string }): Promise<unknown>;

  // ========== 反向钩子通过 static hooks 静态声明注册，无需接口声明 ==========
  // 见 hook-declarations.ts：static hooks = { methodName: { lifecycle, kind, role? } }
  // 例如：ToolFinished, LLMFinish, StepFinish 等生命周期
}

// ========== 辅助函数 ==========

/**
 * 从 Feature 的 source 属性获取包信息
 * 
 * 通过向上查找 package.json 文件来确定包信息
 * 支持三种场景：
 * 1. 框架内置 Feature：找到 AgentDev 的 package.json
 * 2. 外部 npm 包：找到包的 package.json
 * 3. 用户本地 Feature：找到用户项目的 package.json
 * 
 * @param source Feature 的源文件路径（import.meta.url）
 * @returns 包信息，如果找不到 package.json 则返回 null
 */
export function getPackageInfoFromSource(source: string | undefined): PackageInfo | null {
  if (!source) {
    return null;
  }

  try {
    // 将 file:// URL 转换为文件系统路径
    const filePath = source.startsWith('file://') ? fileURLToPath(source) : source;
    const featureDir = dirname(filePath);
    
    // 向上查找 package.json
    let currentDir = featureDir;
    const root = process.platform === 'win32' ? currentDir.split(/[/\\]/)[0] : '';
    
    while (currentDir && currentDir !== root) {
      try {
        const packageJsonPath = join(currentDir, 'package.json');
        
        // 检查文件是否存在
        if (!existsSync(packageJsonPath)) {
          throw new Error('Not found');
        }
        
        // 读取并解析 package.json
        const content = readFileSync(packageJsonPath, 'utf-8');
        const packageJson = JSON.parse(content);
        
        // 找到了 package.json
        return {
          name: packageJson.name || 'unknown',
          version: packageJson.version,
          root: currentDir,
        };
      } catch {
        // 没找到，继续向上查找
        const parentDir = dirname(currentDir);
        if (parentDir === currentDir) {
          // 已经到达根目录，停止查找
          break;
        }
        currentDir = parentDir;
      }
    }
    
    return null;
  } catch {
    // 任何错误都返回 null
    return null;
  }
}
