/**
 * Context Seed 安放（ADR-0074 D2/D3/D7）。
 *
 * 种子是连续性边界交给新代的载荷，属于框架对构造包的消费，因此安放逻辑
 * 归框架构造步骤持有，不由 feature 在 CallStart 里注入。消费面是规范接续包
 * `ContinuityPackage`：content（种子、摘要、重要文件/技能、附录）与
 * identity（源会话 id、接续形态、轮次编号起点）。
 */

import { existsSync, readFileSync } from 'fs';
import { join, resolve, normalize, dirname } from 'path';
import type { Context } from './context.js';
import type { JsonValue } from './types.js';
import { scanFilesAndSkills } from './continuity/transforms/summary.js';
import {
  validateContinuityPackage,
  type ContinuityAppendix,
  type ContinuityContent,
  type ContinuityIdentity,
  type ContinuityPackage,
  type SessionSeedMessage,
} from './continuity/package.js';
import type { SkillFeature } from '../features/skill/index.js';

const MAX_FILE_CHARS = 8000;
const MAX_TOTAL_FILE_CHARS = 30000;
const MAX_SKILL_CHARS = 5000;
const MAX_TOTAL_SKILL_CHARS = 15000;

export type ContextSeedMessage = SessionSeedMessage;
export type ContextSeedAppendix = ContinuityAppendix;

export interface ContextSeedConfig {
  /**
   * 规范接续包（连续性边界产物）。
   *
   * `content` 与 `identity` 用于种子安放与轮次起点推进；`states` 由
   * constructContext 的 `continuity` 导入路径消费（同一包，不重复造形状）。
   */
  package: ContinuityPackage;
}

/**
 * seed 注入事实（ADR-0024 PR-3 marker 双落盘的注入侧）。
 *
 * 与消息数组同盘同源，供流读取交叉校验（handoff 声明数 = 记录数 =
 * head 数组 seq 区间长度）。
 */
export interface ContextSeedInjectionFacts {
  packageId: string;
  seedCount: number;
  firstMessageSeq?: number;
  lastMessageSeq?: number;
}

export interface PlaceContextSeedOptions {
  /** 当前运行时的轮次起点（通常为 Agent._callIndex）。 */
  callIndex?: number;
  projectRoot?: string;
  getFeature?: (name: string) => unknown;
  /** 注入消息的来源标签，默认 'handoff-seed'。 */
  sourceName?: string;
}

export interface ContextSeedPlacementResult {
  placed: boolean;
  /** 推进后的轮次起点（未推进时等于输入 callIndex）。 */
  callIndex: number;
  facts?: ContextSeedInjectionFacts;
}

/** 重要文件 / 技能重载块的输入来源（框架接续包与宿主扫描产物同一形状）。 */
export interface ImportantContextSource {
  files?: string[];
  fileRanges?: Record<string, string>;
  skills?: string[];
}

/** 重要文件 / 技能重载块（无 tag 为文件块或仅列名块，tag 为技能激活块）。 */
export interface ImportantContextBlock {
  content: string;
  tag?: JsonValue;
}

export interface BuildImportantContextBlocksOptions {
  projectRoot: string;
  discoveredSkills?: ReadonlyArray<{ name?: string; path?: string }>;
  retainedSkills?: ReadonlySet<string>;
}

/**
 * 生成重要文件 / 技能重载块（先文件块、后技能块，文案/预算/截断的单一权威）。
 *
 * 框架 `placeContextSeed` 的 `injectImportantContext` 与宿主（Claw）接续计划
 * 共用本函数，避免在两处各写一份读取与截断规则。`projectRoot` 由调用方给出，
 * 不在共享层另造隐式默认。
 */
export function buildImportantContextBlocks(
  source: ImportantContextSource,
  options: BuildImportantContextBlocksOptions,
): ImportantContextBlock[] {
  const projectRoot = options.projectRoot;
  const fileBlocks = buildFileBlocks(source, projectRoot);
  const skillBlocks = buildSkillBlocks(
    source,
    projectRoot,
    options.discoveredSkills ?? [],
    options.retainedSkills ?? new Set<string>(),
  );
  return [
    ...fileBlocks.map((content): ImportantContextBlock => ({ content })),
    ...skillBlocks,
  ];
}

function cleanValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function buildTrimContextLabel(identity: ContinuityIdentity, sourceSummary: string): string {
  const lines = [
    '## 会话续接元信息',
    '',
    '当前会话是从更早的对话裁剪续接而来。上方已注入裁剪后的完整对话历史。',
    '以下仅为该会话的任务元信息，不需要重新执行这些任务。',
  ];
  const sourceSessionId = cleanValue(identity.sourceSessionId);
  if (sourceSessionId) {
    lines.push('', `来源会话：${sourceSessionId}`);
  }
  if (sourceSummary) {
    lines.push('', sourceSummary);
  }
  return lines.join('\n');
}

function buildSummarySeedMessage(identity: ContinuityIdentity, sourceSummary: string): string {
  const lines = [
    '## 上下文交接摘要',
    '',
    '以下压缩上下文来自更早的一次会话导出，用于让当前运行时继续同一个任务。',
  ];
  const sourceSessionId = cleanValue(identity.sourceSessionId);
  if (sourceSessionId) {
    lines.push('', `来源会话：${sourceSessionId}`);
  }
  if (sourceSummary) {
    lines.push('', sourceSummary);
  }
  return lines.join('\n');
}

/** 归一化种子配置（校验规范包 schema；版本不符直接抛出）。 */
export function normalizeContextSeedConfig(config?: ContextSeedConfig | null): ContextSeedConfig {
  const pkg = (config as { package?: unknown } | null | undefined)?.package;
  return { package: validateContinuityPackage(pkg) };
}

/**
 * 将种子安放到已构造好的上下文尾部，并返回注入事实与推进后的轮次起点。
 */
export function placeContextSeed(
  context: Context,
  config: ContextSeedConfig,
  options: PlaceContextSeedOptions = {},
): ContextSeedPlacementResult {
  const { package: pkg } = normalizeContextSeedConfig(config);
  const content = pkg.content;
  const identity = pkg.identity;
  const sourceName = options.sourceName ?? 'handoff-seed';
  // 种子消息缺 turn 时的兜底编号从 0 起：constructContext 里 Agent._callIndex
  // 此时还是 -1（尚未开始任何 call），而旧 CallStart 路径传的是当前 call 的 0；
  // 两者必须产生同样的种子 turn 与新首轮编号（ADR-0074 把种子从 CallStart 移入
  // 构造步骤后，轮次编号语义保持原样）。
  const fallbackTurn = typeof options.callIndex === 'number' && Number.isFinite(options.callIndex)
    ? Math.max(0, options.callIndex)
    : 0;

  const sourceCallIndex = typeof identity.sourceCallIndex === 'number' && Number.isFinite(identity.sourceCallIndex)
    ? identity.sourceCallIndex
    : undefined;

  let injectionTurn = fallbackTurn;
  let nextCallIndex = fallbackTurn;

  // 身份连续：新代轮次起点须大于源会话最后一个轮次号（避免轮次号冲突）。
  if (sourceCallIndex !== undefined) {
    const floor = sourceCallIndex + 1;
    injectionTurn = Math.max(injectionTurn, floor);
    nextCallIndex = Math.max(nextCallIndex, floor);
  }

  const seedMessages: ContextSeedMessage[] = content.seedMessages;

  // 注入前 enriched 基线：seed 段的 seq 区间由此计算（注入侧 marker）。
  const enrichedBefore = context.getAllEnriched().length;

  if (seedMessages.length > 0) {
    seedMessages.forEach((message, index) => {
      const turn = typeof message?.turn === 'number' && Number.isFinite(message.turn)
        ? Number(message.turn)
        : (fallbackTurn + index);
      injectionTurn = Math.max(injectionTurn, turn + 1);
      context.replayMessage(
        message.role === 'system' && !message.source
          ? { ...message, source: sourceName }
          : message,
        turn,
      );
    });
    if (injectionTurn > nextCallIndex) {
      nextCallIndex = injectionTurn;
    }
  }

  const sourceSummary = cleanValue(content.sourceSummary);
  if (sourceSummary && seedMessages.length === 0) {
    const isTrim = cleanValue(identity.mode).startsWith('trim');
    const label = isTrim
      ? buildTrimContextLabel(identity, sourceSummary)
      : buildSummarySeedMessage(identity, sourceSummary);
    context.addSystemMessage(label, injectionTurn, sourceName);
  }

  if (seedMessages.length === 0 && !sourceSummary) {
    return { placed: false, callIndex: nextCallIndex };
  }

  const facts = recordInjectionFacts(
    context,
    enrichedBefore,
    seedMessages.length > 0 ? seedMessages.length : 1,
    identity.packageId || '',
  );

  const finalTurn = injectImportantContext(context, content, injectionTurn, options, sourceName);

  // appendix 与 seed 同事务注入：配置存在即追加，无需运行时探测；与
  // importantFiles/Skills 一样不计入 seed 段的注入账目（seedCount/seq 区间）。
  const appendixContent = content.appendix ? cleanValue(content.appendix.content) : '';
  if (appendixContent) {
    context.addSystemMessage(appendixContent, finalTurn + 1, sourceName, 'reminder');
  }

  return { placed: true, callIndex: nextCallIndex, facts };
}

function recordInjectionFacts(
  context: Context,
  enrichedBefore: number,
  seedCount: number,
  packageId: string,
): ContextSeedInjectionFacts {
  const enriched = context.getAllEnriched();
  const first = enriched[enrichedBefore];
  const last = enriched[enriched.length - 1];
  return {
    packageId,
    seedCount,
    ...(first && last
      ? { firstMessageSeq: first.sequence, lastMessageSeq: last.sequence }
      : {}),
  };
}

/** 注入重要文件/技能重载块，返回消耗完的 turn（供 appendix 等后续注入衔接）。 */
function injectImportantContext(
  context: Context,
  content: ContinuityContent,
  baseTurn: number,
  options: PlaceContextSeedOptions,
  sourceName: string,
): number {
  const projectRoot = typeof options.projectRoot === 'string'
    ? options.projectRoot
    // eslint-disable-next-line no-restricted-syntax -- 防御性默认值，共享进程下返回 Claw 根目录；Agent 已注册 projectRoot 时不会走到这里
    : process.cwd();

  let injectionTurn = baseTurn + 1;

  const skillFeature = options.getFeature?.('skill') as SkillFeature | undefined;
  const blocks = buildImportantContextBlocks(
    {
      files: content.importantFiles ?? [],
      fileRanges: content.fileRanges ?? {},
      skills: content.importantSkills ?? [],
    },
    {
      projectRoot,
      discoveredSkills: skillFeature?.getSkills() ?? [],
      retainedSkills: new Set(scanFilesAndSkills(content.seedMessages ?? []).skills),
    },
  );
  for (const block of blocks) {
    context.addSystemMessage(block.content, injectionTurn, sourceName, block.tag);
    injectionTurn += 1;
  }

  return injectionTurn;
}

function resolveFilePath(filePath: string, projectRoot: string): string {
  if (existsSync(filePath)) return filePath;
  const resolved = resolve(projectRoot, filePath);
  if (existsSync(resolved)) return resolved;
  return filePath;
}

function buildFileBlocks(source: ImportantContextSource, projectRoot: string): string[] {
  const files = source.files || [];
  if (files.length === 0) return [];

  const ranges = source.fileRanges || {};
  const blocks: string[] = [];
  const nameOnlyList: string[] = [];
  let totalChars = 0;

  for (const filePath of files) {
    const resolved = resolveFilePath(filePath, projectRoot);
    const fileContent = tryReadFile(resolved);
    const range = ranges[filePath];
    const rangeLabel = range ? `（上次阅读行 ${range}）` : '';

    if (fileContent === null) {
      nameOnlyList.push(`${filePath} ${rangeLabel}（文件未找到）`);
      continue;
    }
    const budget = Math.max(0, MAX_TOTAL_FILE_CHARS - totalChars);
    if (fileContent.length <= budget && fileContent.length <= MAX_FILE_CHARS) {
      blocks.push([
        `以下文件在此会话的前一轮中被标记为重要，内容已重新加载（行号为参考值，文件可能已变更）：`,
        '',
        `### ${filePath} ${rangeLabel}`,
        fileContent,
      ].join('\n'));
      totalChars += fileContent.length;
    } else {
      nameOnlyList.push(`${filePath} ${rangeLabel}`);
    }
  }

  if (nameOnlyList.length > 0) {
    const nameBlockLines = [
      '以下文件在此会话的前一轮中被标记为重要，但因超出显示上限或文件未找到仅保留路径（行号为参考值，文件可能已变更）：',
      '',
    ];
    for (const p of nameOnlyList) nameBlockLines.push(`- ${p}`);
    blocks.push(nameBlockLines.join('\n'));
  }

  return blocks;
}

function buildSkillBlocks(
  source: ImportantContextSource,
  projectRoot: string,
  discoveredSkills: ReadonlyArray<{ name?: string; path?: string }>,
  retainedSkills: ReadonlySet<string>,
): ImportantContextBlock[] {
  const skills = [...new Set(source.skills || [])].filter(skill => !retainedSkills.has(skill));
  if (skills.length === 0) return [];

  const blocks: Array<{ content: string; tag?: JsonValue }> = [];
  const nameOnlyList: string[] = [];
  let totalChars = 0;

  for (const skillName of skills) {
    // Use the same discovered definition as slash/invoke_skill (including
    // feature-provided and extra-directory skills), not a guessed directory.
    const discovered = discoveredSkills.find(skill => skill.name === skillName);
    const skillMdPath = discovered?.path ?? join(projectRoot, '.agentdev', 'skills', skillName, 'SKILL.md');
    const skillDir = dirname(skillMdPath);
    const skillContent = tryReadFile(skillMdPath);
    const basePath = normalize(skillDir);

    if (skillContent === null) {
      nameOnlyList.push(`${skillName}（技能定义未找到，目录：${basePath}）`);
      continue;
    }

    const parsed = parseSkillMd(skillContent);
    const header = [
      `**技能名称**：${parsed.name || skillName}`,
      parsed.description ? `**技能描述**：${parsed.description}` : '',
      `**技能的基础目录路径**：\`${basePath}\``,
      '',
      '---',
      '',
      parsed.body,
    ].filter(Boolean).join('\n');

    const budget = Math.max(0, MAX_TOTAL_SKILL_CHARS - totalChars);
    const truncated = header.length > MAX_SKILL_CHARS
      ? header.slice(0, MAX_SKILL_CHARS) + '\n（已截断）'
      : header;
    if (truncated.length <= budget) {
      blocks.push({
        content: [
          '以下技能在此会话的前一轮中被标记为重要：',
          '',
          `### 技能: ${skillName}`,
          truncated,
        ].join('\n'),
        tag: { kind: 'skill-activation', skill: skillName },
      });
      totalChars += truncated.length;
    } else {
      nameOnlyList.push(`${skillName}（目录：${basePath}）`);
    }
  }

  if (nameOnlyList.length > 0) {
    const nameBlockLines = [
      '以下技能在此会话的前一轮中被标记为重要，但因超出显示上限或定义未找到仅保留名称：',
      '',
    ];
    for (const s of nameOnlyList) nameBlockLines.push(`- ${s}`);
    blocks.push({ content: nameBlockLines.join('\n') });
  }

  return blocks;
}

function parseSkillMd(content: string): { name: string; description: string; body: string } {
  const result = { name: '', description: '', body: content };
  const frontmatterMatch = content.match(/^---\s*\n([\s\S]*?)\n---/);
  if (!frontmatterMatch) return result;
  const yaml = frontmatterMatch[1];
  const nameMatch = yaml.match(/^name:\s*["']?(.+?)["']?\s*$/m);
  if (nameMatch) result.name = nameMatch[1].trim();
  const descMatch = yaml.match(/^description:\s*["'](.+?)["']\s*$/m);
  if (descMatch) result.description = descMatch[1].trim();
  result.body = content.slice(frontmatterMatch[0].length).trim();
  return result;
}

function tryReadFile(filePath: string): string | null {
  try {
    if (!existsSync(filePath)) return null;
    const content = readFileSync(filePath, 'utf8');
    return content.length > MAX_FILE_CHARS
      ? content.slice(0, MAX_FILE_CHARS) + '\n（已截断）'
      : content;
  } catch {
    return null;
  }
}
