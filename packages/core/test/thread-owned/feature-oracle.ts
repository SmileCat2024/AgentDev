/**
 * WO-05 独立参考模型：只从测试自持状态和已提交请求求期望投影与摘要，
 * 不调用生产折叠、提交或投影实现；用于 fast-check 判据与差分对照。
 */

import { createHash } from 'node:crypto';

import type {
  CompositionProjection,
  CompositionRevision,
  CompositionRevisionSpec,
  CompositionRollbackRecord,
  DecisionProjection,
  FeatureStateProjection,
  FeatureStateRestoreStatus,
  FeatureStateSource,
  FeatureStateVersionProjection,
  FeatureStateView,
  FeatureStateViewStatus,
  HookBehaviorEffect,
  HookEffectProjection,
  HookEffectTarget,
  ThreadId,
} from '../../src/core/thread-owned/index.js';

export interface OracleVersion {
  readonly featureId: string;
  readonly scope: string;
  readonly version: number;
  readonly parentVersion: number | null;
  readonly source: FeatureStateSource;
  readonly restoreReason: string;
  readonly snapshot: unknown;
}

export interface OracleView {
  readonly featureId: string;
  readonly scope: string;
  status: FeatureStateViewStatus;
  version: number | null;
  source: FeatureStateSource | null;
  readonly reason: string;
  detail: string | null;
  readonly actor: FeatureStateSource;
}

export interface OracleComposition {
  readonly revision: number;
  readonly spec: CompositionRevisionSpec;
  readonly digest: string;
}

export interface OracleDecision {
  readonly decisionId: string;
  readonly eventId: string;
  readonly sessionId: string;
  readonly generation: number;
  readonly compositionRevision: number;
  readonly featureStateRefs: readonly {
    readonly featureId: string;
    readonly scope: string;
    readonly version: number;
  }[];
  readonly contextPrefix: number;
}

export interface OracleHook {
  readonly eventId: string;
  readonly hookName: string;
  readonly effect: HookBehaviorEffect;
  readonly target: HookEffectTarget;
  readonly compositionRevision: number;
  readonly detail: unknown;
  readonly sessionId: string;
  readonly generation: number;
}

export interface FeatureCompositionOracleState {
  readonly threadId: ThreadId;
  readonly sessionId: string;
  generation: number;
  readonly versions: OracleVersion[];
  readonly views: Map<string, OracleView>;
  readonly compositions: OracleComposition[];
  candidate: OracleComposition | null;
  readonly rollbacks: CompositionRollbackRecord[];
  readonly decisions: OracleDecision[];
  readonly hooks: OracleHook[];
  readonly decisionIds: Set<string>;
}

export function createOracleState(
  threadId: ThreadId,
  sessionId: string,
  generation: number,
): FeatureCompositionOracleState {
  return {
    threadId,
    sessionId,
    generation,
    versions: [],
    views: new Map(),
    compositions: [],
    candidate: null,
    rollbacks: [],
    decisions: [],
    hooks: [],
    decisionIds: new Set(),
  };
}

export function oracleFeatureStateKey(featureId: string, scope: string): string {
  return JSON.stringify([featureId, scope]);
}

export function oracleCloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function canonicalText(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalText(item)).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalText(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** 独立复算四维摘要，不调用生产 compositionRevisionDigest。 */
export function oracleCompositionDigest(spec: CompositionRevisionSpec): string {
  const hash = createHash('sha256');
  hash.update(
    canonicalText([
      spec.declaredVersions.map((item) => [item.name, item.version]),
      spec.implementationIdentity,
      spec.behaviorIdentity,
      spec.axSurface.map((item) => [
        item.name,
        item.description,
        item.parameters,
        item.returnContract,
      ]),
    ]),
  );
  return `sha256:${hash.digest('hex')}`;
}

export function oracleCompositionRevision(composition: OracleComposition): CompositionRevision {
  return {
    revision: composition.revision,
    digest: composition.digest,
    declaredVersions: oracleCloneJson(composition.spec.declaredVersions),
    implementationIdentity: composition.spec.implementationIdentity,
    behaviorIdentity: composition.spec.behaviorIdentity,
    axSurface: oracleCloneJson(composition.spec.axSurface),
  };
}

export function oracleEffectiveView(
  state: FeatureCompositionOracleState,
  view: OracleView,
): FeatureStateView {
  if (
    (view.status === 'live' || view.status === 'restored')
    && (view.actor.generation !== state.generation || view.actor.sessionId !== state.sessionId)
  ) {
    return {
      featureId: view.featureId,
      scope: view.scope,
      status: 'unproven',
      version: null,
      source: null,
      reason: 'context_changed',
      detail: null,
    };
  }
  return {
    featureId: view.featureId,
    scope: view.scope,
    status: view.status,
    version: view.version,
    source: view.source === null ? null : { ...view.source },
    reason: view.reason,
    detail: view.detail,
  };
}

export function oracleFeatureStatesProjection(
  state: FeatureCompositionOracleState,
  through: number,
): FeatureStateProjection {
  const versions: FeatureStateVersionProjection[] = state.versions.map((version) => ({
    featureId: version.featureId,
    scope: version.scope,
    version: version.version,
    parentVersion: version.parentVersion,
    source: { ...version.source },
    restoreReason: version.restoreReason,
    snapshot: oracleCloneJson(version.snapshot),
  }));
  const views = [...state.views.values()]
    .map((view) => oracleEffectiveView(state, view))
    .sort((left, right) => {
      if (left.featureId !== right.featureId) {
        return left.featureId < right.featureId ? -1 : 1;
      }
      if (left.scope === right.scope) return 0;
      return left.scope < right.scope ? -1 : 1;
    });
  return {
    threadId: state.threadId,
    through,
    versions,
    views,
  };
}

export function oracleCompositionProjection(
  state: FeatureCompositionOracleState,
  through: number,
): CompositionProjection {
  const effective =
    state.compositions.length > 0
      ? state.compositions[state.compositions.length - 1]
      : null;
  return {
    threadId: state.threadId,
    through,
    effectiveRevision: effective === null ? null : oracleCompositionRevision(effective),
    candidateRevision:
      state.candidate === null ? null : oracleCompositionRevision(state.candidate),
    revisions: state.compositions.map((composition) => oracleCompositionRevision(composition)),
    rollbacks: state.rollbacks.map((record) => ({ ...record })),
  };
}

export function oracleDecisionsProjection(
  state: FeatureCompositionOracleState,
  through: number,
): DecisionProjection {
  return {
    threadId: state.threadId,
    through,
    decisions: state.decisions.map((decision) => {
      const composition = state.compositions.find(
        (candidate) => candidate.revision === decision.compositionRevision,
      );
      if (!composition) {
        throw new Error(`oracle decision ${decision.decisionId} has no composition revision`);
      }
      return {
        decisionId: decision.decisionId,
        eventId: decision.eventId,
        sessionId: decision.sessionId,
        generation: decision.generation,
        compositionRevision: decision.compositionRevision,
        composition: oracleCompositionRevision(composition),
        featureStateRefs: decision.featureStateRefs.map((ref) => {
          const version = state.versions.find(
            (candidate) =>
              candidate.featureId === ref.featureId
              && candidate.scope === ref.scope
              && candidate.version === ref.version,
          );
          if (!version) {
            throw new Error(`oracle decision ${decision.decisionId} references missing version`);
          }
          return {
            featureId: ref.featureId,
            scope: ref.scope,
            version: ref.version,
            source: { ...version.source },
          };
        }),
        contextPrefix: decision.contextPrefix,
      };
    }),
  };
}

export function oracleHookEffectsProjection(
  state: FeatureCompositionOracleState,
  through: number,
): HookEffectProjection {
  return {
    threadId: state.threadId,
    through,
    effects: state.hooks.map((hook) => ({
      eventId: hook.eventId,
      hookName: hook.hookName,
      effect: hook.effect,
      target: { kind: hook.target.kind, id: hook.target.id },
      compositionRevision: hook.compositionRevision,
      detail: oracleCloneJson(hook.detail),
      sessionId: hook.sessionId,
      generation: hook.generation,
    })),
  };
}

export function oracleRestoreStatusView(
  state: FeatureCompositionOracleState,
  featureId: string,
  scope: string,
  status: FeatureStateRestoreStatus,
  version: number | null,
  source: FeatureStateSource | null,
  reason: string,
  detail: string | null,
): void {
  state.views.set(oracleFeatureStateKey(featureId, scope), {
    featureId,
    scope,
    status,
    version: status === 'restored' ? version : null,
    source: status === 'restored' ? source : null,
    reason,
    detail,
    actor: { sessionId: state.sessionId, generation: state.generation },
  });
}
