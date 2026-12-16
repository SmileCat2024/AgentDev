/**
 * Context Seed 安放（ADR-0074 D2/D3）。
 *
 * 种子是连续性边界交给新代的载荷，属于框架对构造包的消费，因此安放逻辑
 * 归框架构造步骤持有，不由 feature 在 CallStart 里注入。本模块从原
 * HandoffSeedFeature 抽出：seedMessages 重放、sourceSummary 标签、
 * importantFiles / importantSkills 重载块、appendix、注入事实与轮次号起点推进。
 */

import { existsSync, readFileSync } from 'fs';
import { join, resolve, normalize, dirname } from 'path';
import type { Context } from './context.js';
import type { JsonValue } from './types.js';
import type { ReplayableMessage } from './message.js';
import { scanFilesAndSkills } from './continuity/transforms/summary.js';
import type { SkillFeature } from '../features/skill/index.js';

const MAX_FILE_CHARS = 8000;
const MAX_TOTAL_FILE_CHARS = 30000;
const MAX_SKILL_CHARS = 5000;
const MAX_TOTAL_SKILL_CHARS = 15000;

export type ContextSeedMessage = ReplayableMessage;

export interface ContextSeedPayload {
  packageId?: string;
  sourceSessionId?: string;
  sourceSummary?: string;
  mode?: string;
  seedMessages?: ContextSeedMessage[];
  importantFiles?: string[];
  importantSkills?: string[];
  fileRanges?: Record<string, string>;
  featureContinuity?: unknown;
}

/**
 * seed 注入事务末尾追加的宿主消息（如接续校准提醒）。
 *
 * 注入与 seed 同事务确定性发生，不依赖任何运行时探测；无 seed 内容的
 * runtime 不走注入路径，appendix 自然不触发。内容归属（如 [工程素养]
 * 前缀）由正文自表达。
 */
export interface ContextSeedAppendix {
  /** 注入正文（完整文本，含任何体系前缀，由宿主组装）。 */
  content: string;
}

export interface ContextSeedConfig {
  handoff: ContextSeedPayload;
  /** seed 与重要文件/技能重载注入完成后，末尾追加一条 system 消息（tag='reminder'）。 */
  appendix?: ContextSeedAppendix;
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

function cleanValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function buildTrimContextLabel(handoff: ContextSeedPayload): string {
  const lines = [
    '## 会话续接元信息',
    '',
    '当前会话是从更早的对话裁剪续接而来。上方已注入裁剪后的完整对话历史。',
    '以下仅为该会话的任务元信息，不需要重新执行这些任务。',
  ];
  const sourceSessionId = cleanValue(handoff.sourceSessionId);
  if (sourceSessionId) {
    lines.push('', `来源会话：${sourceSessionId}`);
  }
  const sourceSummary = cleanValue(handoff.sourceSummary);
  if (sourceSummary) {
    lines.push('', sourceSummary);
  }
  return lines.join('\n');
}

function buildSummarySeedMessage(handoff: ContextSeedPayload): string {
  const lines = [
    '## 上下文交接摘要',
    '',
    '以下压缩上下文来自更早的一次会话导出，用于让当前运行时继续同一个任务。',
  ];
  const sourceSessionId = cleanValue(handoff.sourceSessionId);
  if (sourceSessionId) {
    lines.push('', `来源会话：${sourceSessionId}`);
  }
  const sourceSummary = cleanValue(handoff.sourceSummary);
  if (sourceSummary) {
    lines.push('', sourceSummary);
  }
  return lines.join('\n');
}

/** 归一化种子配置（剥离非法字段、修剪空白）。 */
export function normalizeContextSeedConfig(config?: ContextSeedConfig | null): ContextSeedConfig {
  const rawSeedMessages = Array.isArray(config?.handoff?.seedMessages)
    ? config.handoff.seedMessages
    : [];
  const handoff: ContextSeedPayload = {
    packageId: cleanValue(config?.handoff?.packageId),
    sourceSessionId: cleanValue(config?.handoff?.sourceSessionId),
    sourceSummary: cleanValue(config?.handoff?.sourceSummary),
    mode: cleanValue(config?.handoff?.mode),
    seedMessages: rawSeedMessages,
    importantFiles: Array.isArray(config?.handoff?.importantFiles)
      ? config.handoff.importantFiles.filter(f => typeof f === 'string')
      : [],
    importantSkills: Array.isArray(config?.handoff?.importantSkills)
      ? config.handoff.importantSkills.filter(s => typeof s === 'string')
      : [],
    fileRanges: typeof config?.handoff?.fileRanges === 'object' && config.handoff.fileRanges !== null
      ? config.handoff.fileRanges
      : {},
    featureContinuity: config?.handoff?.featureContinuity,
  };
  const appendixContent = cleanValue(config?.appendix?.content);
  return {
    handoff,
    ...(appendixContent ? { appendix: { content: appendixContent } } : {}),
  };
}

/**
 * 将种子安放到已构造好的上下文尾部，并返回注入事实与推进后的轮次起点。
 */
export function placeContextSeed(
  context: Context,
  config: ContextSeedConfig,
  options: PlaceContextSeedOptions = {},
): ContextSeedPlacementResult {
  const normalized = normalizeContextSeedConfig(config);
  const handoff = normalized.handoff;
  const sourceName = options.sourceName ?? 'handoff-seed';
  const fallbackTurn = typeof options.callIndex === 'number' ? options.callIndex : 0;
  let nextCallIndex = fallbackTurn;

  const seedMessages: ContextSeedMessage[] = Array.isArray(handoff.seedMessages) ? handoff.seedMessages : [];
  let injectionTurn = fallbackTurn;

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

  if (handoff.sourceSummary && seedMessages.length === 0) {
    const isTrim = cleanValue(handoff.mode).startsWith('trim');
    const label = isTrim
      ? buildTrimContextLabel(handoff)
      : buildSummarySeedMessage(handoff);
    context.addSystemMessage(label, injectionTurn, sourceName);
  }

  if (seedMessages.length === 0 && !handoff.sourceSummary) {
    return { placed: false, callIndex: nextCallIndex };
  }

  const facts = recordInjectionFacts(
    context,
    enrichedBefore,
    seedMessages.length > 0 ? seedMessages.length : 1,
    handoff.packageId || '',
  );

  const finalTurn = injectImportantContext(context, handoff, injectionTurn, options, sourceName);

  // appendix 与 seed 同事务注入：配置存在即追加，无需运行时探测；与
  // importantFiles/Skills 一样不计入 seed 段的注入账目（seedCount/seq 区间）。
  if (normalized.appendix) {
    context.addSystemMessage(normalized.appendix.content, finalTurn + 1, sourceName, 'reminder');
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
  handoff: ContextSeedPayload,
  baseTurn: number,
  options: PlaceContextSeedOptions,
  sourceName: string,
): number {
  const projectRoot = typeof options.projectRoot === 'string'
    ? options.projectRoot
    // eslint-disable-next-line no-restricted-syntax -- 防御性默认值，共享进程下返回 Claw 根目录；Agent 已注册 projectRoot 时不会走到这里
    : process.cwd();

  let injectionTurn = baseTurn + 1;

  const fileBlocks = buildFileBlocks(handoff, projectRoot);
  for (const block of fileBlocks) {
    context.addSystemMessage(block, injectionTurn, sourceName);
    injectionTurn += 1;
  }

  const skillFeature = options.getFeature?.('skill') as SkillFeature | undefined;
  const retainedSkills = new Set(scanFilesAndSkills(handoff.seedMessages ?? []).skills);
  const skillBlocks = buildSkillBlocks(handoff, projectRoot, skillFeature?.getSkills() ?? [], retainedSkills);
  for (const block of skillBlocks) {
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

function buildFileBlocks(handoff: ContextSeedPayload, projectRoot: string): string[] {
  const files = handoff.importantFiles || [];
  if (files.length === 0) return [];

  const ranges = handoff.fileRanges || {};
  const blocks: string[] = [];
  const nameOnlyList: string[] = [];
  let totalChars = 0;

  for (const filePath of files) {
    const resolved = resolveFilePath(filePath, projectRoot);
    const content = tryReadFile(resolved);
    const range = ranges[filePath];
    const rangeLabel = range ? `（上次阅读行 ${range}）` : '';

    if (content === null) {
      nameOnlyList.push(`${filePath} ${rangeLabel}（文件未找到）`);
      continue;
    }
    const budget = Math.max(0, MAX_TOTAL_FILE_CHARS - totalChars);
    if (content.length <= budget && content.length <= MAX_FILE_CHARS) {
      blocks.push([
        `以下文件在此会话的前一轮中被标记为重要，内容已重新加载（行号为参考值，文件可能已变更）：`,
        '',
        `### ${filePath} ${rangeLabel}`,
        content,
      ].join('\n'));
      totalChars += content.length;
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
  handoff: ContextSeedPayload,
  projectRoot: string,
  discoveredSkills: ReturnType<SkillFeature['getSkills']>,
  retainedSkills: Set<string>,
): Array<{ content: string; tag?: JsonValue }> {
  const skills = [...new Set(handoff.importantSkills || [])].filter(skill => !retainedSkills.has(skill));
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
    const content = tryReadFile(skillMdPath);
    const basePath = normalize(skillDir);

    if (content === null) {
      nameOnlyList.push(`${skillName}（技能定义未找到，目录：${basePath}）`);
      continue;
    }

    const parsed = parseSkillMd(content);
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
