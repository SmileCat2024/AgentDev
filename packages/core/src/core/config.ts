/**
 * 配置加载
 * 从 config 目录读取 JSON 配置文件
 *
 * 提供两种方式：
 * - loadConfig() - 异步加载（用于特殊场景）
 * - loadConfigSync() - 同步加载（推荐，用于 Agent 构造）
 */

import { readFile, readdir } from 'fs/promises';
import { readFileSync, existsSync } from 'fs';
import { resolve, join } from 'path';
import { cwd } from 'process';

/**
 * 自定义请求头条目
 * - valueMode 'static': 使用 value 原样
 * - valueMode 'uuid':    每次请求生成新的 UUID v4
 * - valueMode 'random':  每次请求生成新的随机数
 */
export interface CustomHeaderEntry {
  key: string;
  value: string;
  valueMode?: 'static' | 'uuid' | 'random';
}

/**
 * 思考力度档位
 *
 * 各厂商支持的值不同，配置层接受所有值的并集，
 * 各 provider 自行筛选自己支持的值，不支持的忽略。
 */
export type ThinkingEffort =
  | 'none'      // 关闭思考（Anthropic → thinking.disabled，OpenAI → effort: none）
  | 'minimal'   // OpenAI 专属
  | 'low'       // 两家通用
  | 'medium'    // 两家通用
  | 'high'      // 两家通用
  | 'xhigh'     // 两家通用
  | 'max';      // Anthropic 专属

/** OpenAI 支持的思考力度档位（供 UI 和校验使用） */
export const OPENAI_THINKING_EFFORTS: readonly ThinkingEffort[] = [
  'none', 'minimal', 'low', 'medium', 'high', 'xhigh',
];

/** Anthropic 支持的思考力度档位（供 UI 和校验使用） */
export const ANTHROPIC_THINKING_EFFORTS: readonly ThinkingEffort[] = [
  'none', 'low', 'medium', 'high', 'xhigh', 'max',
];

/**
 * 统一配置类型
 * 字段允许冗余，各 LLM 实现只取自己需要的
 */
export interface ModelConfig {
  provider: 'openai' | 'anthropic' | string;
  apiKey: string;
  model: string;
  baseUrl?: string;
  maxTokens?: number;
  thinkingEffort?: ThinkingEffort;
  thinkingBudgetTokens?: number;
  thinkingKeepTurns?: number;
  providerOptions?: Record<string, unknown>;
  /** 追加到每次 LLM API 请求的自定义请求头 */
  customHeaders?: CustomHeaderEntry[];
  /** OpenAI 专用接口面：chat / responses */
  apiSurface?: 'chat' | 'responses';
  /** Responses 后端契约。codex 用于 ChatGPT 管理的 Codex Responses 端点。 */
  responsesProfile?: 'standard' | 'codex';
  /** 是否启用视觉（多模态图片输入）支持，默认 false */
  vision?: boolean;
  /**
   * 单次模型请求的最大重试次数（不含首次）。
   * 缺省时由 LLM 工厂自动填充 DEFAULT_MODEL_MAX_RETRIES。
   */
  maxRetries?: number;
  /**
   * 单次模型调用的空闲时限（毫秒）：持续该时长收不到任何远端活动（响应头、
   * 流式数据）即以 TimeoutError 中止本次调用，交由上层按中断处理（不重试）。
   * 显式配置时同时约束首段（请求发出 → 第一个数据）与 chunk 间隔两段；缺省时
   * 间隔由 DEFAULT_MODEL_TIMEOUT_MS（60s）、首段由 DEFAULT_MODEL_FIRST_TOKEN_TIMEOUT_MS
   * （120s）分别填充；transform 场景（非流式摘要）由装配层显式设置
   * TRANSFORM_MODEL_TIMEOUT_MS（两段同值）。
   */
  timeoutMs?: number;
  /**
   * HTTP 传输层请求体压缩。'gzip' 时对 JSON 请求体做 gzip 并附
   * Content-Encoding 头；缺省关闭。仅用于明确接受压缩请求体的链路（如经过
   * 请求体上限较小的反向代理的 Claw 模型共享）。
   */
  requestCompression?: 'gzip';
  // 未来可扩展
  region?: string;
  projectId?: string;
}

export interface AgentConfigFile {
  defaultModel: ModelConfig;
  agent: {
    maxTurns: number;
    temperature: number;
  };
}

/**
 * 获取项目根目录
 *
 * 使用 process.cwd() 而不是模块路径，以支持 npm link 环境
 */
function getProjectRoot(): string {
  return cwd();
}

/**
 * 读取配置文件（异步版本）
 * @param name 配置文件名（不含路径和扩展名），默认 'default'
 */
export async function loadConfig(name: string = 'default'): Promise<AgentConfigFile> {
  const projectRoot = getProjectRoot();
  const configDir = join(projectRoot, 'config');
  const configPath = resolve(configDir, `${name}.json`);

  if (!existsSync(configPath)) {
    throw new Error(
      `配置文件不存在: ${configPath}\n` +
      `请在项目目录下创建 config/${name}.json 文件，\n` +
      `或通过 config.llm 参数直接传入 LLM 实例。`
    );
  }

  const content = await readFile(configPath, 'utf-8');
  const raw = JSON.parse(content);

  // 替换环境变量 ${VAR_NAME}
  return replaceEnvVars(raw) as AgentConfigFile;
}

/**
 * 读取配置文件（同步版本，推荐用于 Agent 构造）
 * @param name 配置文件名（不含路径和扩展名），默认 'default'
 */
export function loadConfigSync(name: string = 'default'): AgentConfigFile {
  const projectRoot = getProjectRoot();
  const configDir = join(projectRoot, 'config');
  const configPath = resolve(configDir, `${name}.json`);

  if (!existsSync(configPath)) {
    throw new Error(
      `配置文件不存在: ${configPath}\n` +
      `请在项目目录下创建 config/${name}.json 文件，\n` +
      `或通过 config.llm 参数直接传入 LLM 实例。`
    );
  }

  const content = readFileSync(configPath, 'utf-8');
  const raw = JSON.parse(content);

  // 替换环境变量 ${VAR_NAME}
  return replaceEnvVars(raw) as AgentConfigFile;
}

/**
 * 列出所有可用的配置文件
 */
export async function listConfigs(): Promise<string[]> {
  const projectRoot = getProjectRoot();
  const configDir = join(projectRoot, 'config');

  try {
    const files = await readdir(configDir);
    return files
      .filter(f => f.endsWith('.json'))
      .map(f => f.replace('.json', ''));
  } catch {
    return [];
  }
}

/**
 * 递归替换对象中的环境变量
 */
function replaceEnvVars(obj: any): any {
  if (typeof obj === 'string') {
    // 匹配 ${VAR_NAME} 格式
    return obj.replace(/\$\{([^}]+)\}/g, (_, varName) => {
      return process.env[varName] || '';
    });
  }

  if (Array.isArray(obj)) {
    return obj.map(replaceEnvVars);
  }

  if (obj && typeof obj === 'object') {
    const result: any = {};
    for (const [key, value] of Object.entries(obj)) {
      result[key] = replaceEnvVars(value);
    }
    return result;
  }

  return obj;
}
