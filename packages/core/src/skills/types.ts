/**
 * Agent Skills 类型定义
 */

/**
 * Skill 元数据
 */
export interface SkillMetadata {
  /** Skill 名称 */
  name: string;
  /** Skill 描述 */
  description: string;
  /** SKILL.md 完整路径 */
  path: string;
  /**
   * 是否禁用模型主动调用（frontmatter `disable-model-invocation`）。
   * true 时技能对模型不可见（系统提示词技能列表与技能摘要变量均排除），
   * invoke_skill 工具拒绝执行；仅保留用户/编排经 capability 激活的通道。
   * 缺省或 false 时不设置该字段。
   */
  disableModelInvocation?: boolean;
}

/**
 * Skills 加载器配置
 */
export interface SkillsOptions {
  /** skills 目录，默认 baseDir/.agentdev/skills */
  dir?: string;
  /**
   * 是否扫描全局技能目录（框架数据目录下的 skills/，数据目录由
   * AGENTDEV_DATA_DIR 解析，未设置时为 ~/.agentdev），默认 true
   */
  scanGlobalDir?: boolean;
  /** 是否扫描 baseDir/.agentdev/skills，默认 true */
  scanAgentdevDir?: boolean;
  /** 是否扫描 baseDir/.agents/skills，默认 true */
  scanAgentsDir?: boolean;
  /** 是否扫描 baseDir/.claude/skills，默认 false */
  scanClaudeDir?: boolean;
  /** 是否扫描 baseDir/.codex/skills，默认 false */
  scanCodexDir?: boolean;
  /** 额外 skills 目录列表，至多 5 个。相对路径以 baseDir 为基准 */
  extraDirs?: string[];
  /**
   * 相对路径的基准目录。
   * 项目级相对路径（dir、各 scan*Dir 开关对应的项目目录、extraDirs）
   * 都以 baseDir 为基准解析；全局技能目录以框架数据目录为基准。
   * 默认 process.cwd()。
   */
  baseDir?: string;
}
