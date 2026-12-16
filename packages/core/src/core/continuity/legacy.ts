/**
 * 旧版 v1 接续包（handoff JSON v1 / SuccessorSeed v1）的单一传统入口。
 *
 * ADR-0074 D7：规范解析端不再做「多字段名回退」分支，纯文本兜底退役。
 * 存量 v1 包只在 `parseLegacyContinuityPackage` 这一个显式入口兼容读取，
 * 归一化为当前 schema（v2）的 `ContinuityPackage`；消费端不得散落旧形态分支。
 *
 * 只接受对象形态的 v1 JSON：纯文本输入直接拒绝（不再兜底为 sourceSummary）。
 */

import {
  CONTINUITY_PACKAGE_SCHEMA_VERSION,
  LEGACY_CONTINUITY_SCHEMA_VERSION,
  ContinuityPackageValidationError,
  ContinuityPackageVersionError,
  validateContinuityPackage,
  type ContinuityAppendix,
  type ContinuityContent,
  type ContinuityIdentity,
  type ContinuityPackage,
  type SessionContinuityEntry,
  type SessionSeedMessage,
} from './package.js';

const SEED_MESSAGE_ROLES = new Set(['system', 'user', 'assistant', 'tool']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function pickStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list = value.filter((item): item is string => typeof item === 'string');
  return list.length > 0 ? list : undefined;
}

function pickFileRanges(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const ranges: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') ranges[key] = item;
  }
  return Object.keys(ranges).length > 0 ? ranges : undefined;
}

function normalizeLegacySeedMessages(raw: unknown): SessionSeedMessage[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((message): message is Record<string, unknown> => {
      if (!isRecord(message)) return false;
      const role = typeof message.role === 'string' ? message.role.trim() : '';
      if (!SEED_MESSAGE_ROLES.has(role)) return false;
      const hasContent = message.content != null && message.content !== '';
      const hasToolCalls = Array.isArray(message.toolCalls) && message.toolCalls.length > 0;
      const hasToolCallId = typeof message.toolCallId === 'string' && message.toolCallId !== '';
      return hasContent || hasToolCalls || hasToolCallId;
    })
    .map((message) => ({
      ...message,
      role: typeof message.role === 'string' ? message.role.trim() : message.role,
      turn: typeof message.turn === 'number' && Number.isFinite(message.turn)
        ? message.turn
        : null,
    })) as SessionSeedMessage[];
}

function normalizeLegacyStates(featureContinuity: unknown): {
  states: SessionContinuityEntry[];
  mode?: string;
} {
  let entriesRaw: unknown[] = [];
  let mode: string | undefined;
  if (Array.isArray(featureContinuity)) {
    entriesRaw = featureContinuity;
  } else if (isRecord(featureContinuity)) {
    entriesRaw = Array.isArray(featureContinuity.states) ? featureContinuity.states : [];
    const continuityMode = cleanText(featureContinuity.mode);
    if (continuityMode) mode = continuityMode;
  }
  const states: SessionContinuityEntry[] = [];
  for (const entry of entriesRaw) {
    if (!isRecord(entry)) continue;
    const featureName = cleanText(entry.featureName);
    const protocol = cleanText(entry.protocol);
    if (!featureName || !protocol || entry.state === undefined) continue;
    const stateEntry: SessionContinuityEntry = { featureName, protocol, state: entry.state };
    if (typeof entry.mode === 'string') {
      stateEntry.mode = entry.mode;
    }
    if (entry.importMode === 'merge' || entry.importMode === 'replace') {
      stateEntry.importMode = entry.importMode;
    }
    states.push(stateEntry);
  }
  return { states, ...(mode ? { mode } : {}) };
}

/**
 * 显式传统入口：解析 v1 handoff / SuccessorSeed 包并归一化为规范接续包。
 *
 * 旧形态差异集中在此映射；新代码应使用 `parseContinuityPackage`。
 */
export function parseLegacyContinuityPackage(raw: unknown): ContinuityPackage {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch (error) {
      throw new ContinuityPackageValidationError(
        `Invalid legacy continuity package JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (!isRecord(value)) {
    throw new ContinuityPackageValidationError('Legacy continuity package must be a JSON object');
  }
  const version = value.schemaVersion;
  if (version !== LEGACY_CONTINUITY_SCHEMA_VERSION) {
    throw new ContinuityPackageVersionError(
      version,
      LEGACY_CONTINUITY_SCHEMA_VERSION,
      'legacy continuity package',
    );
  }

  const meta = isRecord(value.meta) ? value.meta : null;
  const appendedSummary = isRecord(value.appendedSummary) ? value.appendedSummary : null;
  const compactOutput = isRecord(value.compactOutput) ? value.compactOutput : null;
  const { states, mode: continuityMode } = normalizeLegacyStates(value.featureContinuity);

  // 摘要正文：旧形态按契约字段显式映射（trim-with-summary 的 appendedSummary /
  // summarized-nine-section 的 sourceSummary / 旧 SuccessorSeed 的 meta.summaryText）。
  let summaryText: string;
  if (appendedSummary && typeof appendedSummary.summaryText === 'string') {
    summaryText = cleanText(appendedSummary.summaryText);
  } else if (compactOutput) {
    summaryText = cleanText(value.sourceSummary);
  } else if (meta && typeof meta.summaryText === 'string') {
    summaryText = cleanText(meta.summaryText);
  } else {
    summaryText = cleanText(value.sourceSummary);
  }

  const assetSource = appendedSummary ?? compactOutput;
  const importantFiles = pickStringList(assetSource?.importantFiles) ?? pickStringList(value.importantFiles);
  const importantSkills = pickStringList(assetSource?.importantSkills) ?? pickStringList(value.importantSkills);
  const fileRanges = pickFileRanges(assetSource?.fileRanges) ?? pickFileRanges(value.fileRanges);

  let appendix: ContinuityAppendix | undefined;
  if (isRecord(value.appendix)) {
    const content = cleanText(value.appendix.content);
    if (content) {
      const kind = cleanText(value.appendix.kind);
      appendix = { ...(kind ? { kind } : {}), content };
    }
  }

  const seedMessages = normalizeLegacySeedMessages(value.seedMessages);
  const content: ContinuityContent = { seedMessages };
  if (isRecord(value.seedBoundary)) {
    content.seedBoundary = value.seedBoundary as unknown as ContinuityContent['seedBoundary'];
  }
  if (summaryText) content.sourceSummary = summaryText;
  if (importantFiles) content.importantFiles = importantFiles;
  if (importantSkills) content.importantSkills = importantSkills;
  if (fileRanges) content.fileRanges = fileRanges;
  if (appendix) content.appendix = appendix;

  const identity: ContinuityIdentity = {};
  const packageId = cleanText(value.packageId) || cleanText(value.handoffId);
  if (packageId) identity.packageId = packageId;
  const sourceSessionId = cleanText(value.sourceSessionId)
    || cleanText(meta?.sourceSessionId);
  if (sourceSessionId) identity.sourceSessionId = sourceSessionId;
  const mode = cleanText(value.mode) || continuityMode || cleanText(meta?.mode);
  if (mode) identity.mode = mode;
  const sourceCallIndex = typeof value.sourceCallIndex === 'number' && Number.isFinite(value.sourceCallIndex)
    ? value.sourceCallIndex
    : (typeof meta?.sourceCallIndex === 'number' && Number.isFinite(meta.sourceCallIndex)
      ? meta.sourceCallIndex
      : undefined);
  if (sourceCallIndex !== undefined) identity.sourceCallIndex = sourceCallIndex;

  const consumedKeys = new Set([
    'schemaVersion',
    'packageId',
    'handoffId',
    'sourceSessionId',
    'mode',
    'sourceCallIndex',
    'seedMessages',
    'seedBoundary',
    'sourceSummary',
    'appendedSummary',
    'compactOutput',
    'importantFiles',
    'importantSkills',
    'fileRanges',
    'appendix',
    'featureContinuity',
  ]);
  const bookkeeping: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (!consumedKeys.has(key)) bookkeeping[key] = item;
  }
  // appendedSummary / compactOutput 作为资产来源被整体消费，其中不属于包内容
  // 的宿主簿记字段（sessionTitle）要显式带出，否则随容器一起丢失。
  const embeddedSessionTitle = cleanText(compactOutput?.sessionTitle)
    || cleanText(appendedSummary?.sessionTitle);
  if (embeddedSessionTitle && typeof bookkeeping.sessionTitle !== 'string') {
    bookkeeping.sessionTitle = embeddedSessionTitle;
  }

  return validateContinuityPackage({
    schemaVersion: CONTINUITY_PACKAGE_SCHEMA_VERSION,
    content,
    states,
    identity,
    ...(Object.keys(bookkeeping).length > 0 ? { bookkeeping } : {}),
  });
}
