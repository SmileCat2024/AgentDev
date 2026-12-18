/**
 * 接续包单一 schema（ADR-0074 D7/D8）。
 *
 * 接续包只装连续性边界拥有的三样：
 * - content：跨过去的对话内容（种子，已在边界上变换完）；
 * - states：跨过去的状态（自声明 feature 的状态快照，条目带 importMode）；
 * - identity：身份连续（源会话 id、接续形态、轮次编号）。
 *
 * 宿主簿记与审计信息（policy / stats / 路径等）放独立的 `bookkeeping` 段，
 * 消费方不依赖，校验不强制其内部字段。
 *
 * 版本契约：`schemaVersion` 必填；任何与当前版本不一致（含未知版本）的包
 * 直接拒绝报错，不做迁移、不静默降级。解析端不存在字段名回退链。
 */

import type { ReplayableMessage } from '../message.js';

/** 接续包当前 schema 版本。 */
export const CONTINUITY_PACKAGE_SCHEMA_VERSION = 2;

/** 旧 v1 handoff 契约的版本号（仅用于单一传统入口识别）。 */
export const LEGACY_CONTINUITY_SCHEMA_VERSION = 1;

export class ContinuityPackageValidationError extends Error {
  readonly code = 'invalid_continuity_package';

  constructor(message: string) {
    super(message);
    this.name = 'ContinuityPackageValidationError';
  }
}

export class ContinuityPackageVersionError extends Error {
  readonly code = 'unsupported_continuity_schema_version';
  readonly schemaVersion: unknown;
  readonly expectedSchemaVersion: number;

  constructor(schemaVersion: unknown, expectedSchemaVersion: number, context = 'continuity package') {
    super(`Unsupported ${context} schemaVersion: ${String(schemaVersion)} (expected ${expectedSchemaVersion})`);
    this.name = 'ContinuityPackageVersionError';
    this.schemaVersion = schemaVersion;
    this.expectedSchemaVersion = expectedSchemaVersion;
  }
}

/**
 * 特征连续性条目 — 待跨 session 转移的单个 Feature 状态。
 *
 * `protocol` 为连续性协议标识（由申明的 Feature 自指），`state` 为特征自解释
 * 的可序列化状态，`importMode` 表示导入时合并还是整体替换。
 */
export interface SessionContinuityEntry {
  /** 目标 Feature 名。 */
  featureName: string;
  /** 连续性协议标识（Feature 自声明，框架不预定义取值）。 */
  protocol: string;
  /** 可序列化的 Feature 连续性状态。 */
  state: unknown;
  /** 接续形态（变换策略标识，如 trim-transcript / summarized-nine-section）。 */
  mode?: string;
  /**
   * 导入模式。
   * - 'replace'（默认）：用 seed 状态整体替换目标 Feature 当前状态。
   * - 'merge'：与新 runtime 状态合并导入。
   */
  importMode?: 'merge' | 'replace';
}

/**
 * 种子注入项声明 — 变换在保留素材之外追加注入的单条种子消息定位。
 *
 * `kind` 由变换自声明（官方取值如 `'summary'`、`'trim-notice'`），
 * 消费方按 kind 选择投影规则；`messageIndex` 是该注入项在
 * `content.seedMessages` 数组中的下标（0 基）。
 */
export interface SeedInjectionDeclaration {
  /** 注入类型（变换自声明，官方取值如 'summary' / 'trim-notice'）。 */
  kind: string;
  /** 该注入项在 seedMessages 数组中的下标。 */
  messageIndex: number;
}

/**
 * 种子边界声明（ADR-0024 PR-3 marker 落盘）。
 *
 * 变换产物对自身 seed 构成的账目：总条数 + 变换追加的注入项位置。
 * 供接续协议的消费方（如线程流读取）按持久 marker 切分 seed 段，
 * 不依赖消息内容启发式或数组位置推导。
 */
export interface SeedBoundary {
  /** seedMessages 总条数（与 seedMessages.length 一致）。 */
  seedMessageCount: number;
  /** 变换在保留素材之外追加的注入项（如尾部摘要、trim 注解），按数组顺序。 */
  appendedInjection: SeedInjectionDeclaration[];
}

/** 种子消息共享框架的历史重放契约；变换负责选择或改写消息，而非定义消息载荷。 */
export interface SessionSeedMessage extends ReplayableMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
}

/** 接续附录（宿主消息，如最近用户输入提醒），随种子同事务注入。 */
export interface ContinuityAppendix {
  /** 附录种类（宿主自声明，如 'recent-user-input'）。 */
  kind?: string;
  /** 注入正文（完整文本）。 */
  content: string;
}

/** 跨过去的对话内容：已在边界上变换完的种子与重载素材。 */
export interface ContinuityContent {
  /** 下一个 Session 的种子消息（消息回放式变换的产物）。 */
  seedMessages: SessionSeedMessage[];
  /**
   * 种子边界声明（可选）。
   *
   * 官方变换产物必须声明，且数字与实际 seed 构成一致；自定义变换一视同仁。
   * 无 seedBoundary 的产物不是错误，消费方按缺失处理，不得回退为消息内容
   * 启发式切分。
   */
  seedBoundary?: SeedBoundary;
  /** 边界上变换产出的摘要正文（trim 头部压成摘要 / summary 全部压成摘要）。 */
  sourceSummary?: string;
  /** 被标记为重要的文件路径（供下一个 session 重新加载）。 */
  importantFiles?: string[];
  /** 被标记为重要的技能名。 */
  importantSkills?: string[];
  /** 各重要文件上次读取的行号/范围（键为文件路径）。 */
  fileRanges?: Record<string, string>;
  /** 随种子同事务注入的宿主附录。 */
  appendix?: ContinuityAppendix;
}

/** 身份连续：源会话 id、接续形态与轮次编号信息。 */
export interface ContinuityIdentity {
  /** 接续包自身标识（用于注入事实 marker）。 */
  packageId?: string;
  /** 源会话 id。 */
  sourceSessionId?: string;
  /** 接续形态（变换策略标识，如 trim-transcript / summarized-nine-section）。 */
  mode?: string;
  /**
   * 源会话最后一个轮次号；新代轮次起点须大于它，避免轮次号冲突。
   * 新生产者必须写入（框架官方变换与 Claw 接续包写入端均应提供）；
   * 字段保持可选仅用于兼容历史包读取，不做静默重推导。
   */
  sourceCallIndex?: number;
}

/**
 * 规范接续包（ADR-0074 D7）。
 *
 * 单一 schema，框架产、框架消费；trim 与 summary 的产物同构，差别只在
 * content 中的内容（哪些对话原文过边界）。
 */
export interface ContinuityPackage {
  /** schema 版本号；必填，不等于当前版本直接拒绝。 */
  schemaVersion: number;
  /** 跨过去的对话内容。 */
  content: ContinuityContent;
  /** 跨过去的状态（自声明 feature 的状态快照，条目带 importMode）。 */
  states: SessionContinuityEntry[];
  /** 身份连续。 */
  identity: ContinuityIdentity;
  /** 可选宿主簿记与审计段（消费方不依赖，校验不强制内部字段）。 */
  bookkeeping?: Record<string, unknown>;
}

const TOP_LEVEL_KEYS = new Set(['schemaVersion', 'content', 'states', 'identity', 'bookkeeping']);
const CONTENT_KEYS = new Set([
  'seedMessages',
  'seedBoundary',
  'sourceSummary',
  'importantFiles',
  'importantSkills',
  'fileRanges',
  'appendix',
]);
const SEED_MESSAGE_ROLES = new Set(['system', 'user', 'assistant', 'tool']);
const STATE_ENTRY_KEYS = new Set(['featureName', 'protocol', 'state', 'mode', 'importMode']);
const IDENTITY_KEYS = new Set(['packageId', 'sourceSessionId', 'mode', 'sourceCallIndex']);
const SEED_BOUNDARY_KEYS = new Set(['seedMessageCount', 'appendedInjection']);
const INJECTION_KEYS = new Set(['kind', 'messageIndex']);
const APPENDIX_KEYS = new Set(['kind', 'content']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function fail(message: string): never {
  throw new ContinuityPackageValidationError(message);
}

function assertNoUnknownKeys(record: Record<string, unknown>, allowed: Set<string>, path: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      fail(`${path} has unknown field "${key}"`);
    }
  }
}

function normalizeStringList(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) fail(`${path} must be an array of strings`);
  return value.map((item, index) => {
    if (typeof item !== 'string') fail(`${path}[${index}] must be a string`);
    return item;
  });
}

function normalizeFileRanges(value: unknown, path: string): Record<string, string> {
  if (!isRecord(value)) fail(`${path} must be an object of string values`);
  const ranges: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string') fail(`${path}.${key} must be a string`);
    ranges[key] = item;
  }
  return ranges;
}

function normalizeSeedMessage(raw: unknown, index: number): SessionSeedMessage {
  const path = `content.seedMessages[${index}]`;
  if (!isRecord(raw)) fail(`${path} must be an object`);
  const role = typeof raw.role === 'string' ? raw.role.trim() : '';
  if (!SEED_MESSAGE_ROLES.has(role)) {
    fail(`${path}.role must be one of system/user/assistant/tool`);
  }
  if (raw.turn !== undefined && raw.turn !== null && (typeof raw.turn !== 'number' || !Number.isFinite(raw.turn))) {
    fail(`${path}.turn must be a finite number or null`);
  }
  return { ...raw, role } as unknown as SessionSeedMessage;
}

function normalizeSeedBoundary(raw: unknown, seedMessages: SessionSeedMessage[]): SeedBoundary {
  if (!isRecord(raw)) fail('content.seedBoundary must be an object');
  assertNoUnknownKeys(raw, SEED_BOUNDARY_KEYS, 'content.seedBoundary');
  const seedMessageCount = raw.seedMessageCount;
  if (typeof seedMessageCount !== 'number' || !Number.isInteger(seedMessageCount) || seedMessageCount < 0) {
    fail('content.seedBoundary.seedMessageCount must be a non-negative integer');
  }
  if (seedMessageCount !== seedMessages.length) {
    fail(
      `content.seedBoundary.seedMessageCount (${seedMessageCount}) must equal content.seedMessages.length (${seedMessages.length})`,
    );
  }
  if (!Array.isArray(raw.appendedInjection)) {
    fail('content.seedBoundary.appendedInjection must be an array');
  }
  const appendedInjection = raw.appendedInjection.map((item, index) => {
    const path = `content.seedBoundary.appendedInjection[${index}]`;
    if (!isRecord(item)) fail(`${path} must be an object`);
    assertNoUnknownKeys(item, INJECTION_KEYS, path);
    const kind = typeof item.kind === 'string' ? item.kind.trim() : '';
    if (!kind) fail(`${path}.kind must be a non-empty string`);
    const messageIndex = item.messageIndex;
    if (typeof messageIndex !== 'number' || !Number.isInteger(messageIndex) || messageIndex < 0) {
      fail(`${path}.messageIndex must be a non-negative integer`);
    }
    if (messageIndex >= seedMessages.length) {
      fail(`${path}.messageIndex (${messageIndex}) is out of seedMessages bounds`);
    }
    return { kind, messageIndex };
  });
  return { seedMessageCount, appendedInjection };
}

function normalizeAppendix(raw: unknown): ContinuityAppendix {
  if (!isRecord(raw)) fail('content.appendix must be an object');
  assertNoUnknownKeys(raw, APPENDIX_KEYS, 'content.appendix');
  if (typeof raw.content !== 'string') fail('content.appendix.content must be a string');
  const appendix: ContinuityAppendix = { content: raw.content };
  if (raw.kind !== undefined) {
    if (typeof raw.kind !== 'string') fail('content.appendix.kind must be a string');
    appendix.kind = raw.kind;
  }
  return appendix;
}

function normalizeContent(raw: unknown): ContinuityContent {
  if (!isRecord(raw)) fail('content must be an object');
  assertNoUnknownKeys(raw, CONTENT_KEYS, 'content');
  if (!Array.isArray(raw.seedMessages)) fail('content.seedMessages must be an array');
  const seedMessages = raw.seedMessages.map(normalizeSeedMessage);
  const content: ContinuityContent = { seedMessages };
  if (raw.seedBoundary !== undefined) {
    content.seedBoundary = normalizeSeedBoundary(raw.seedBoundary, seedMessages);
  }
  if (raw.sourceSummary !== undefined) {
    if (typeof raw.sourceSummary !== 'string') fail('content.sourceSummary must be a string');
    content.sourceSummary = raw.sourceSummary;
  }
  if (raw.importantFiles !== undefined) {
    content.importantFiles = normalizeStringList(raw.importantFiles, 'content.importantFiles');
  }
  if (raw.importantSkills !== undefined) {
    content.importantSkills = normalizeStringList(raw.importantSkills, 'content.importantSkills');
  }
  if (raw.fileRanges !== undefined) {
    content.fileRanges = normalizeFileRanges(raw.fileRanges, 'content.fileRanges');
  }
  if (raw.appendix !== undefined) {
    content.appendix = normalizeAppendix(raw.appendix);
  }
  return content;
}

function normalizeStates(raw: unknown): SessionContinuityEntry[] {
  if (!Array.isArray(raw)) fail('states must be an array');
  return raw.map((item, index) => {
    const path = `states[${index}]`;
    if (!isRecord(item)) fail(`${path} must be an object`);
    assertNoUnknownKeys(item, STATE_ENTRY_KEYS, path);
    const featureName = typeof item.featureName === 'string' ? item.featureName.trim() : '';
    if (!featureName) fail(`${path}.featureName must be a non-empty string`);
    const protocol = typeof item.protocol === 'string' ? item.protocol.trim() : '';
    if (!protocol) fail(`${path}.protocol must be a non-empty string`);
    if (item.state === undefined) fail(`${path}.state is required`);
    if (item.mode !== undefined && typeof item.mode !== 'string') {
      fail(`${path}.mode must be a string`);
    }
    if (item.importMode !== undefined && item.importMode !== 'replace' && item.importMode !== 'merge') {
      fail(`${path}.importMode must be "replace" or "merge"`);
    }
    const entry: SessionContinuityEntry = { featureName, protocol, state: item.state };
    if (item.mode !== undefined) entry.mode = item.mode;
    if (item.importMode !== undefined) entry.importMode = item.importMode;
    return entry;
  });
}

function normalizeIdentity(raw: unknown): ContinuityIdentity {
  if (!isRecord(raw)) fail('identity must be an object');
  assertNoUnknownKeys(raw, IDENTITY_KEYS, 'identity');
  const identity: ContinuityIdentity = {};
  if (raw.packageId !== undefined) {
    if (typeof raw.packageId !== 'string') fail('identity.packageId must be a string');
    identity.packageId = raw.packageId;
  }
  if (raw.sourceSessionId !== undefined) {
    if (typeof raw.sourceSessionId !== 'string') fail('identity.sourceSessionId must be a string');
    identity.sourceSessionId = raw.sourceSessionId;
  }
  if (raw.mode !== undefined) {
    if (typeof raw.mode !== 'string') fail('identity.mode must be a string');
    identity.mode = raw.mode;
  }
  if (raw.sourceCallIndex !== undefined) {
    if (typeof raw.sourceCallIndex !== 'number' || !Number.isFinite(raw.sourceCallIndex)) {
      fail('identity.sourceCallIndex must be a finite number');
    }
    identity.sourceCallIndex = raw.sourceCallIndex;
  }
  return identity;
}

/**
 * 校验接续包并返回规范副本。
 *
 * - `schemaVersion` 必填且必须等于 `CONTINUITY_PACKAGE_SCHEMA_VERSION`；
 *   不一致直接抛 `ContinuityPackageVersionError`，不做迁移。
 * - 未知顶层 / content 字段直接拒绝（宿主扩展放 `bookkeeping`）。
 * - `bookkeeping` 可选，内部字段不做校验。
 */
export function validateContinuityPackage(raw: unknown): ContinuityPackage {
  if (!isRecord(raw)) fail('continuity package must be an object');
  const schemaVersion = raw.schemaVersion;
  if (typeof schemaVersion !== 'number' || !Number.isFinite(schemaVersion)) {
    fail('schemaVersion is required and must be a number');
  }
  if (schemaVersion !== CONTINUITY_PACKAGE_SCHEMA_VERSION) {
    throw new ContinuityPackageVersionError(schemaVersion, CONTINUITY_PACKAGE_SCHEMA_VERSION);
  }
  assertNoUnknownKeys(raw, TOP_LEVEL_KEYS, 'continuity package');
  const content = normalizeContent(raw.content);
  const states = normalizeStates(raw.states);
  const identity = normalizeIdentity(raw.identity);
  const pkg: ContinuityPackage = {
    schemaVersion: CONTINUITY_PACKAGE_SCHEMA_VERSION,
    content,
    states,
    identity,
  };
  if (raw.bookkeeping !== undefined) {
    if (!isRecord(raw.bookkeeping)) fail('bookkeeping must be an object when present');
    pkg.bookkeeping = raw.bookkeeping;
  }
  return pkg;
}

/** 解析接续包（JSON 字符串或对象），只接受当前 schema 版本。 */
export function parseContinuityPackage(raw: unknown): ContinuityPackage {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch (error) {
      throw new ContinuityPackageValidationError(
        `Invalid continuity package JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return validateContinuityPackage(value);
}

/** 序列化接续包（先校验，再输出稳定 JSON 文本）。 */
export function serializeContinuityPackage(
  pkg: ContinuityPackage,
  options: { space?: number } = {},
): string {
  const normalized = validateContinuityPackage(pkg);
  return JSON.stringify(normalized, null, options.space ?? 2);
}
