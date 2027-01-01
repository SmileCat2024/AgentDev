/**
 * AgentDev 0.3.0 官方运行包宿主接入（WO-07）。
 *
 * 这一层把已经存在的 `AgentFeature` 声明整理成可核销的运行时描述，并把
 * 装配内容归纳为 Core 的 `CompositionRevisionSpec` 四维身份：
 * - 声明：包名/版本、Feature 名、依赖、Hook 静态声明、工具、模板、状态能力；
 * - 装配：静态预检（依赖图 / policy 唯一性 / manifest / 工具重名提示）、
 *   宏装配身份摘要；
 * - 状态：是否同时实现 captureState / restoreState（可恢复状态契约）；
 * - 错误边界：结构化错误码，不吞掉装配与初始化失败。
 *
 * 本模块不依赖 0.2.x `AgentSession`、`FileSessionStore` 或 `WorkThread` 持久化路径。
 */

import { createHash } from 'node:crypto';

import {
  hasRestorableState,
  type AgentFeature,
  type FeatureManifestDefinition,
  type PackageInfo,
} from '../feature.js';
import { readInjectDeclarations, resolveFeatureOrder } from '../feature-graph.js';
import { preflightAssembly, type PreflightIssue } from '../feature-preflight.js';
import {
  issuesToError,
  readHookDeclarations,
  validateHookDeclarations,
  validatePolicyUniqueness,
  type GuardRole,
  type HookKind,
} from '../hook-declarations.js';
import type { Tool } from '../types.js';
import { compositionRevisionDigest } from './contract.js';
import type {
  AxSurfaceEntry,
  CompositionDeclaredVersion,
  CompositionRevisionSpec,
} from './types.js';

export type ThreadHostErrorCode =
  | 'invalid_options'
  | 'host_disposed'
  | 'thread_not_found'
  | 'thread_not_authorized'
  | 'feature_assembly_invalid'
  | 'feature_init_failed'
  | 'composition_failed'
  | 'decision_state_unavailable'
  | 'input_content_unavailable'
  | 'input_accept_conflict'
  | 'state_capture_failed'
  | 'state_restore_failed'
  | 'tool_execution_failed'
  | 'tool_reconcile_unavailable'
  | 'hook_effect_failed'
  | 'context_compile_failed'
  | 'context_commit_failed'
  | 'model_request_failed'
  | 'host_busy'
  | 'consumption_closed'
  | 'session_transition_rejected'
  | 'session_transition_failed';

export interface ThreadHostErrorDetails {
  readonly feature?: string;
  readonly stage?: string;
  readonly reason?: string;
  readonly issues?: readonly string[];
  readonly [key: string]: unknown;
}

export class ThreadHostError extends Error {
  readonly code: ThreadHostErrorCode;
  readonly details: ThreadHostErrorDetails;

  constructor(
    code: ThreadHostErrorCode,
    message: string,
    details: ThreadHostErrorDetails = {},
  ) {
    super(message);
    this.name = 'ThreadHostError';
    this.code = code;
    this.details = details;
  }
}

export interface OfficialHookDeclaration {
  readonly feature: string;
  readonly method: string;
  readonly lifecycle: string;
  readonly kind: HookKind;
  readonly role?: GuardRole;
}

/** 单个官方 Feature 的运行时声明快照（可逐项核销，不依赖 `Agent` 运行实例）。 */
export interface OfficialFeatureDeclaration {
  readonly featureName: string;
  readonly packageName: string | null;
  readonly packageVersion: string | null;
  readonly packageRoot: string | null;
  readonly source: string | null;
  readonly description: string | null;
  readonly dependencies: readonly string[];
  readonly hooks: readonly OfficialHookDeclaration[];
  readonly tools: readonly string[];
  readonly stateful: boolean;
  readonly contextInjectors: readonly string[];
  readonly templateNames: readonly string[];
  readonly manifest: FeatureManifestDefinition | null;
}

export interface OfficialFeatureAssemblyValidation {
  readonly order: readonly AgentFeature[];
  readonly warnings: readonly PreflightIssue[];
}

export function stableStringify(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',')}}`;
}

export function sha256Prefixed(value: unknown): string {
  const digest = createHash('sha256').update(stableStringify(value)).digest('hex');
  return `sha256:${digest}`;
}

function safePackageInfo(feature: AgentFeature): PackageInfo | null {
  try {
    return feature.getPackageInfo?.() ?? null;
  } catch {
    return null;
  }
}

function safeTools(feature: AgentFeature): readonly Tool[] {
  try {
    return feature.getTools?.() ?? [];
  } catch {
    return [];
  }
}

export function describeOfficialFeature(
  feature: AgentFeature,
  tools?: readonly Tool[],
): OfficialFeatureDeclaration {
  const packageInfo = safePackageInfo(feature);
  const declarations = readHookDeclarations(feature);
  const hooks: OfficialHookDeclaration[] = Object.entries(declarations).map(
    ([method, declaration]) => ({
      feature: feature.name,
      method,
      lifecycle: declaration.lifecycle,
      kind: declaration.kind,
      ...(declaration.kind === 'guard' && declaration.role ? { role: declaration.role } : {}),
    }),
  );
  let templateNames: string[];
  try {
    templateNames = feature.getTemplateNames?.() ?? [];
  } catch {
    templateNames = [];
  }
  let manifest: FeatureManifestDefinition | null;
  try {
    manifest = feature.getFeatureManifest?.() ?? null;
  } catch {
    manifest = null;
  }
  let contextInjectors: string[] = [];
  try {
    const injectors = feature.getContextInjectors?.();
    if (injectors) {
      contextInjectors = Array.from(injectors.keys()).map((pattern) =>
        typeof pattern === 'string' ? pattern : pattern.toString(),
      );
    }
  } catch {
    contextInjectors = [];
  }
  const registeredTools = (tools ?? safeTools(feature)).map((tool) => tool.name);
  return Object.freeze({
    featureName: feature.name,
    packageName: packageInfo?.name ?? null,
    packageVersion: packageInfo?.version ?? null,
    packageRoot: packageInfo?.root ?? null,
    source: feature.source ?? null,
    description: feature.description ?? null,
    dependencies: Object.freeze(readInjectDeclarations(feature)),
    hooks: Object.freeze(hooks),
    tools: Object.freeze(registeredTools),
    stateful: hasRestorableState(feature),
    contextInjectors: Object.freeze(contextInjectors),
    templateNames: Object.freeze(templateNames),
    manifest,
  });
}

/**
 * 校验一组官方 Feature 的静态声明与装配约束。
 * 任何 error 级问题都抛出 `feature_assembly_invalid`（含具体问题列表）。
 */
export function validateOfficialFeatureAssembly(
  features: readonly AgentFeature[],
): OfficialFeatureAssemblyValidation {
  const list = [...features];
  const issues: string[] = [];

  for (const feature of list) {
    const hookIssues = validateHookDeclarations(feature);
    if (hookIssues.length > 0) {
      issues.push(...hookIssues.map((issue) => `[${issue.code}] ${issue.message}`));
    }
  }

  const policyIssues = validatePolicyUniqueness(list);
  if (policyIssues.length > 0) {
    issues.push(...policyIssues.map((issue) => `[${issue.code}] ${issue.message}`));
  }

  let preflightWarnings: readonly PreflightIssue[] = [];
  try {
    const preflight = preflightAssembly(list);
    preflightWarnings = preflight.issues.filter((issue) => issue.severity === 'warning');
    for (const issue of preflight.issues) {
      if (issue.severity === 'error') {
        issues.push(`[${issue.check}] ${issue.message}`);
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    issues.push(`[preflight] ${message}`);
  }

  if (issues.length > 0) {
    const uniqueIssues = Array.from(new Set(issues));
    throw new ThreadHostError(
      'feature_assembly_invalid',
      `official feature assembly validation failed (${uniqueIssues.length} issue(s))`,
      { issues: uniqueIssues },
    );
  }

  const order = resolveFeatureOrder(list);
  if (order.errors.length > 0) {
    throw new ThreadHostError(
      'feature_assembly_invalid',
      'official feature dependency graph is invalid',
      { issues: order.errors.map((error) => error.message) },
    );
  }
  return Object.freeze({
    order: Object.freeze([...order.order]),
    warnings: Object.freeze([...preflightWarnings]),
  });
}

function toolReturnContract(tool: Tool): unknown {
  return {
    kind: 'agentdev.tool-result',
    success: 'boolean',
    result: 'string|json',
    ...(tool.rewritable ? { rewritable: true } : {}),
  };
}

export interface OfficialCompositionInputs {
  readonly features: readonly AgentFeature[];
  readonly declarations: readonly OfficialFeatureDeclaration[];
  readonly tools: readonly Tool[];
}

/** 由真实 Feature 声明与已注册工具构造四维装配身份。 */
export function buildOfficialCompositionSpec(
  inputs: OfficialCompositionInputs,
): { readonly spec: CompositionRevisionSpec; readonly digest: string } {
  const declaredVersionMap = new Map<string, string>();
  for (const declaration of inputs.declarations) {
    const name = declaration.packageName ?? declaration.featureName;
    const version = declaration.packageVersion ?? '0.0.0';
    const existing = declaredVersionMap.get(name);
    if (existing === undefined) {
      declaredVersionMap.set(name, version);
    } else if (existing !== version) {
      // 同一包声明出不同版本时保留两个唯一条目，让摘要如实反映差异。
      declaredVersionMap.set(`${name}@${declaration.featureName}`, version);
    }
  }
  const declaredVersions: CompositionDeclaredVersion[] = Array.from(
    declaredVersionMap.entries(),
  )
    .map(([name, version]) => ({ name, version }))
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));

  const implementationIdentity = sha256Prefixed({
    kind: 'agentdev.feature-implementation',
    features: inputs.declarations.map((declaration) => ({
      featureName: declaration.featureName,
      packageName: declaration.packageName,
      packageVersion: declaration.packageVersion,
      packageRoot: declaration.packageRoot,
      source: declaration.source,
      templateNames: declaration.templateNames,
    })),
  });

  const behaviorIdentity = sha256Prefixed({
    kind: 'agentdev.feature-behavior',
    features: inputs.declarations.map((declaration) => ({
      featureName: declaration.featureName,
      hooks: declaration.hooks.map((hook) => ({
        method: hook.method,
        lifecycle: hook.lifecycle,
        kind: hook.kind,
        role: hook.role ?? null,
      })),
      stateful: declaration.stateful,
      contextInjectors: declaration.contextInjectors,
    })),
    tools: inputs.tools.map((tool) => ({
      name: tool.name,
      executionMode: tool.executionMode ?? 'normal',
      parallelizable: tool.parallelizable === true,
      rewritable: tool.rewritable === true,
      timeout: tool.timeout ?? null,
    })),
  });

  const axSurface: AxSurfaceEntry[] = inputs.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters ?? {},
    returnContract: toolReturnContract(tool),
  }));

  const spec: CompositionRevisionSpec = {
    declaredVersions,
    implementationIdentity,
    behaviorIdentity,
    axSurface,
  };
  return Object.freeze({ spec, digest: compositionRevisionDigest(spec) });
}

/** 供宿主把 Hook 声明问题转成统一 Error（复用现有文案）。 */
export function describeHookIssues(feature: AgentFeature): string | null {
  const issues = validateHookDeclarations(feature);
  if (issues.length === 0) return null;
  return issuesToError(issues).message;
}
