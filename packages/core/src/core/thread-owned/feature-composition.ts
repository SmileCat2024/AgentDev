/**
 * Thread-Owned Persistence 0.3.0 Feature 状态与装配历史接口（WO-05）。
 *
 * 这一层把 WO-05 的关系契约落成真实可调用接口：
 * - Feature 状态捕获：Core 只保存 featureId / scope / version / parent / source /
 *   restoreReason 与深拷贝值快照，Feature 自己解释私有字段。
 * - Feature 状态迁移恢复：显式携带来源、父版本证据与迁移证明，区分 restored、
 *   unproven、stateless、migration_failed；缺证据不得伪装为连续。
 * - CompositionRevision 四维身份（声明版本、实现身份、有效行为身份、AX surface）
 *   与高载候选 / 验证 / 提交 / 回退：候选失败不替换有效 revision。
 * - 模型决策回指当时的 CompositionRevision 与 Feature 状态版本；
 * - 影响行为的 Hook 结果关联具体决策或工具调用，纯观察 Hook 不落事实。
 *
 * 读取面全部从已提交事实前缀重建，不写入快照缓存；本模块不改写 0.2.x AgentSession /
 * WorkThread 持久化路径。
 */

import {
  ThreadOwnedValidationError,
  cloneJsonValue,
  compositionRevisionDigest,
  featureStateKey,
  resolveFeatureStateView,
  scanCommittedPrefix,
} from './contract.js';
import type { ThreadEventFoldState } from './contract.js';
import type { RuntimeFactMeta } from './runtime.js';
import type { ThreadEventStore } from './store.js';
import type {
  CompositionProjection,
  CompositionRevision,
  CompositionRevisionSpec,
  DecisionProjection,
  DecisionRecordProjection,
  EventEnvelope,
  FeatureStateProjection,
  FeatureStateRestoreStatus,
  FeatureStateRestoredPayload,
  FeatureStateSource,
  FeatureStateVersionProjection,
  FeatureStateVersionRef,
  FeatureStateView,
  FrameworkControlProjection,
  HookEffectKind,
  HookEffectProjection,
  HookEffectRecordProjection,
  HookEffectTarget,
  SessionId,
  ThreadEventCommitRequest,
  ThreadEventRejection,
  ThreadEventRejectionReason,
  ThreadId,
} from './types.js';

function rejected(reason: ThreadEventRejectionReason, message: string): ThreadEventRejection {
  return { status: 'rejected', reason, message };
}

function cloneJsonOrThrow(value: unknown, label: string): unknown {
  const cloned = cloneJsonValue(value);
  if (!cloned.ok) {
    throw new ThreadOwnedValidationError(
      'invalid_event',
      `${label} is not a valid JSON value: ${cloned.message}`,
    );
  }
  return cloned.value;
}

function cloneCompositionRevision(revision: CompositionRevision): CompositionRevision {
  return Object.freeze({
    revision: revision.revision,
    digest: revision.digest,
    declaredVersions: Object.freeze(
      revision.declaredVersions.map((item) => Object.freeze({ name: item.name, version: item.version })),
    ),
    implementationIdentity: revision.implementationIdentity,
    behaviorIdentity: revision.behaviorIdentity,
    axSurface: Object.freeze(
      revision.axSurface.map((item) =>
        Object.freeze({
          name: item.name,
          description: item.description,
          parameters: cloneJsonOrThrow(item.parameters, 'composition axSurface parameters'),
          returnContract: cloneJsonOrThrow(item.returnContract, 'composition axSurface returnContract'),
        }),
      ),
    ),
    ...(revision.stateDeclaration === undefined
      ? {}
      : {
          stateDeclaration: Object.freeze({
            kind: revision.stateDeclaration.kind,
            statefulFeatures: Object.freeze([...revision.stateDeclaration.statefulFeatures]),
          }),
        }),
  });
}

function snapshotCompositionSpec(
  spec: CompositionRevisionSpec,
): { readonly ok: true; readonly spec: CompositionRevisionSpec; readonly digest: string }
  | { readonly ok: false; readonly message: string } {
  const cloned = cloneJsonValue(spec);
  if (!cloned.ok) {
    return { ok: false, message: cloned.message };
  }
  try {
    const snapshot = cloned.value as CompositionRevisionSpec;
    const digest = compositionRevisionDigest(snapshot);
    return { ok: true, spec: snapshot, digest };
  } catch {
    return { ok: false, message: 'composition spec is malformed' };
  }
}

function scanState(prefix: readonly EventEnvelope[]): {
  readonly state: ThreadEventFoldState;
  readonly threadId: ThreadId;
} {
  const scan = scanCommittedPrefix(prefix);
  if (!scan.ok) {
    throw new ThreadOwnedValidationError(scan.reason, scan.message);
  }
  return { state: scan.state, threadId: scan.threadId };
}

function projectFeatureStatesFromState(
  state: ThreadEventFoldState,
  threadId: ThreadId,
  through: number,
): FeatureStateProjection {
  const versions: FeatureStateVersionProjection[] = state.featureStateVersions.map((version) =>
    Object.freeze({
      featureId: version.featureId,
      scope: version.scope,
      version: version.version,
      parentVersion: version.parentVersion,
      source: Object.freeze({
        sessionId: version.source.sessionId,
        generation: version.source.generation,
      }),
      restoreReason: version.restoreReason,
      snapshot: cloneJsonOrThrow(version.snapshot, 'feature state snapshot'),
    }),
  );
  const views: FeatureStateView[] = [...state.featureStateViews.values()]
    .map((view) => resolveFeatureStateView(state, view))
    .sort((left, right) => {
      if (left.featureId !== right.featureId) {
        return left.featureId < right.featureId ? -1 : 1;
      }
      if (left.scope === right.scope) return 0;
      return left.scope < right.scope ? -1 : 1;
    });
  return Object.freeze({
    threadId,
    through,
    versions: Object.freeze(versions),
    views: Object.freeze(views),
  });
}

/** Feature 状态版本与当前视图读取面：从已提交事实前缀重建，值快照按读取克隆。 */
export function projectFeatureStates(prefix: readonly EventEnvelope[]): FeatureStateProjection {
  const { state, threadId } = scanState(prefix);
  return projectFeatureStatesFromState(state, threadId, prefix.length);
}

/** 装配历史与候选读取面：有效 revision 与候选分开，历史保留全部已提交 revision。 */
export function projectComposition(prefix: readonly EventEnvelope[]): CompositionProjection {
  const { state, threadId } = scanState(prefix);
  const effective =
    state.compositionRevisions.length > 0
      ? state.compositionRevisions[state.compositionRevisions.length - 1]
      : null;
  return Object.freeze({
    threadId,
    through: prefix.length,
    effectiveRevision: effective === null ? null : cloneCompositionRevision(effective),
    candidateRevision:
      state.compositionCandidate === null
        ? null
        : cloneCompositionRevision(state.compositionCandidate),
    revisions: Object.freeze(state.compositionRevisions.map(cloneCompositionRevision)),
    rollbacks: Object.freeze(
      state.compositionRollbacks.map((record) =>
        Object.freeze({
          revision: record.revision,
          digest: record.digest,
          reason: record.reason,
        }),
      ),
    ),
  });
}

/** 模型决策读取面：解析决策当时的 CompositionRevision 与 Feature 状态版本来源。 */
export function projectDecisions(prefix: readonly EventEnvelope[]): DecisionProjection {
  const { state, threadId } = scanState(prefix);
  const revisionsByNumber = new Map<number, CompositionRevision>();
  for (const revision of state.compositionRevisions) {
    revisionsByNumber.set(revision.revision, revision);
  }
  const decisions: DecisionRecordProjection[] = state.decisions.map((decision) => {
    const composition = revisionsByNumber.get(decision.compositionRevision);
    if (!composition) {
      throw new ThreadOwnedValidationError(
        'invalid_event',
        `decision "${decision.decisionId}" references missing composition revision ${decision.compositionRevision}`,
      );
    }
    const featureStateRefs = decision.featureStateRefs.map((ref) => {
      const version = state.featureStateVersions.find(
        (candidate) =>
          candidate.featureId === ref.featureId
          && candidate.scope === ref.scope
          && candidate.version === ref.version,
      );
      if (!version) {
        throw new ThreadOwnedValidationError(
          'invalid_event',
          `decision "${decision.decisionId}" references missing feature state version ${ref.featureId}/${ref.scope}@${ref.version}`,
        );
      }
      return Object.freeze({
        featureId: ref.featureId,
        scope: ref.scope,
        version: ref.version,
        source: Object.freeze({
          sessionId: version.source.sessionId,
          generation: version.source.generation,
        }),
      });
    });
    return Object.freeze({
      decisionId: decision.decisionId,
      eventId: decision.eventId,
      sessionId: decision.sessionId,
      generation: decision.generation,
      compositionRevision: decision.compositionRevision,
      composition: cloneCompositionRevision(composition),
      featureStateRefs: Object.freeze(featureStateRefs),
      ...(decision.featureStateEvidence === undefined
        ? {}
        : { featureStateEvidence: Object.freeze({ kind: decision.featureStateEvidence.kind }) }),
      contextPrefix: decision.contextPrefix,
    });
  });
  return Object.freeze({
    threadId,
    through: prefix.length,
    decisions: Object.freeze(decisions),
  });
}

/** 行为 Hook 结果读取面：按目标决策/工具调用关联，detail 按读取克隆。 */
export function projectHookEffects(prefix: readonly EventEnvelope[]): HookEffectProjection {
  const { state, threadId } = scanState(prefix);
  const effects: HookEffectRecordProjection[] = state.hookEffects.map((effect) =>
    Object.freeze({
      eventId: effect.eventId,
      hookName: effect.hookName,
      effect: effect.effect,
      target: Object.freeze({ kind: effect.target.kind, id: effect.target.id }),
      compositionRevision: effect.compositionRevision,
      detail: cloneJsonOrThrow(effect.detail, 'hook effect detail'),
      sessionId: effect.sessionId,
      generation: effect.generation,
    }),
  );
  return Object.freeze({
    threadId,
    through: prefix.length,
    effects: Object.freeze(effects),
  });
}

export interface ThreadFeatureCompositionOptions {
  readonly store: ThreadEventStore;
  readonly threadId: ThreadId;
  readonly sessionId: SessionId;
  readonly generation: number;
}

export interface FeatureStateCaptureInput {
  readonly featureId: string;
  readonly scope: string;
  /** Feature 自己解释的状态值；Core 深拷贝并冻结为值快照。 */
  readonly state: unknown;
  /** 版本恢复语义原因；缺省 `captured`。 */
  readonly restoreReason?: string;
}

export type FeatureStateCaptureResult =
  | {
      readonly status: 'captured' | 'duplicate';
      readonly fact: EventEnvelope;
      readonly version: FeatureStateVersionProjection;
      readonly view: FeatureStateView;
      readonly projection: FeatureStateProjection;
    }
  | ThreadEventRejection;

export interface FeatureStateCaptureBatchEntry {
  readonly featureId: string;
  readonly scope: string;
  readonly restoreReason?: string;
  /** 仅在判定该条目需要捕获/比对内容时调用，跳过条目不会触发 Feature 回调。 */
  readonly captureState: () => unknown;
}

export interface FeatureStateCaptureBatchEntryOutcome {
  readonly featureId: string;
  readonly scope: string;
  readonly status: 'captured' | 'duplicate' | 'unchanged' | 'skipped';
  readonly reason?: string;
  readonly fact?: EventEnvelope;
}

export interface FeatureStateCaptureBatchOptions {
  /** 自动捕获（before-decision）：对不连续视图按既有规则跳过。 */
  readonly automatic?: boolean;
  /** Session 交接连续过渡时允许对 context_changed 视图以新来源重新捕获。 */
  readonly allowSessionTransition?: boolean;
  /** 同来源、同内容且视图 live 时复用已有版本，不新增事实。 */
  readonly dedupeUnchanged?: boolean;
  /** 只为实际提交的事实生成 meta。 */
  readonly nextMeta: () => RuntimeFactMeta;
}

export type FeatureStateCaptureBatchResult =
  | {
      readonly status: 'completed';
      readonly entries: readonly FeatureStateCaptureBatchEntryOutcome[];
      readonly facts: readonly EventEnvelope[];
      readonly projection: FeatureStateProjection;
    }
  | ThreadEventRejection;

export interface FeatureStateRestoreRequest {
  readonly threadId: ThreadId;
  readonly sessionId: SessionId;
  readonly generation: number;
  readonly featureId: string;
  readonly scope: string;
  readonly version: number;
  readonly parentVersion: number | null;
  readonly source: FeatureStateSource;
  readonly restoreReason: string;
  readonly snapshot: unknown;
}

export type FeatureStateRestoreEvidence =
  | { readonly status: 'proven' }
  | { readonly status: 'stateless'; readonly reason: string }
  | { readonly status: 'failed'; readonly reason: string };

/** Feature 迁移恢复证明适配器：Core 不解释业务字段，只消费显式证据。 */
export interface FeatureStateAdapter {
  restore(
    request: FeatureStateRestoreRequest,
  ): FeatureStateRestoreEvidence | Promise<FeatureStateRestoreEvidence>;
}

export interface RestoreFeatureStateInput {
  readonly featureId: string;
  readonly scope: string;
  readonly reason: string;
  /** 目标版本；缺省为该 (featureId, scope) 的最新版本。 */
  readonly version?: number;
  /** 显式父版本证据；与已提交版本不一致时显式降级为 unproven。 */
  readonly parentVersion?: number | null;
  /** 显式来源证据；null/缺失或与版本来源不一致时回退 feature_state_source_missing。 */
  readonly source?: FeatureStateSource | null;
  /** 迁移证明适配器；缺少时显式降级为 unproven，而不是伪装连续。 */
  readonly adapter?: FeatureStateAdapter;
}

export type FeatureStateRestoreResult =
  | {
      readonly status: FeatureStateRestoreStatus;
      readonly fact: EventEnvelope;
      readonly view: FeatureStateView;
      readonly projection: FeatureStateProjection;
    }
  | ThreadEventRejection;

export type CompositionValidatorResult = {
  readonly valid: boolean;
  readonly reason?: string;
};

export type CompositionValidator = (
  revision: CompositionRevision,
) => CompositionValidatorResult | Promise<CompositionValidatorResult>;

export type CompositionCommitResult =
  | {
      readonly status: 'committed' | 'duplicate';
      readonly fact: EventEnvelope;
      readonly projection: CompositionProjection;
    }
  | {
      readonly status: 'rolled_back';
      readonly fact: EventEnvelope;
      readonly reason: string;
      readonly projection: CompositionProjection;
    }
  | ThreadEventRejection;

export type CompositionStageResult =
  | {
      readonly status: 'staged' | 'duplicate';
      readonly fact: EventEnvelope;
      readonly projection: CompositionProjection;
    }
  | ThreadEventRejection;

export type CompositionRollbackResult =
  | {
      readonly status: 'rolled_back';
      readonly fact: EventEnvelope;
      readonly reason: string;
      readonly projection: CompositionProjection;
    }
  | ThreadEventRejection;

export interface RecordDecisionInput {
  readonly decisionId: string;
  /** 可选显式引用的 Feature 状态版本；缺省取当前全部有效视图。 */
  readonly featureStateRefs?: readonly FeatureStateVersionRef[];
  /**
   * 可选显式固定的请求原点（账本前缀长度）。响应后记录时必须传入实际请求时
   * 固定的位置，不能用记录时的最新前缀替代；缺省沿用旧调用方行为。
   */
  readonly contextPrefix?: number;
}

export type DecisionRecordResult =
  | {
      readonly status: 'recorded' | 'duplicate';
      readonly fact: EventEnvelope;
      readonly decision: DecisionRecordProjection;
      readonly projection: DecisionProjection;
    }
  | ThreadEventRejection;

export interface RecordHookEffectInput {
  readonly hookName: string;
  readonly effect: HookEffectKind;
  readonly target: HookEffectTarget;
  readonly detail?: unknown;
}

export type HookEffectResult =
  | {
      readonly status: 'recorded' | 'duplicate';
      readonly fact: EventEnvelope;
      readonly effect: HookEffectRecordProjection;
      readonly projection: HookEffectProjection;
    }
  | {
      readonly status: 'not_recorded';
      readonly reason: 'observe_only';
    }
  | ThreadEventRejection;

function checkAuthority(
  projection: FrameworkControlProjection,
  sessionId: SessionId,
  generation: number,
):
  | { readonly ok: true; readonly projection: FrameworkControlProjection }
  | {
      readonly ok: false;
      readonly reason: ThreadEventRejectionReason;
      readonly message: string;
      readonly projection: FrameworkControlProjection;
    } {
  if (projection.deleted) {
    return {
      ok: false,
      reason: 'thread_deleted',
      message: `thread "${projection.threadId}" is deleted`,
      projection,
    };
  }
  if (projection.archived) {
    return {
      ok: false,
      reason: 'thread_archived',
      message: `thread "${projection.threadId}" is archived`,
      projection,
    };
  }
  if (projection.runtimeGeneration !== generation) {
    return {
      ok: false,
      reason: 'stale_generation',
      message: `runtime generation ${generation} is not the current runtime generation ${projection.runtimeGeneration}`,
      projection,
    };
  }
  if (projection.runtimeStatus !== 'running') {
    return {
      ok: false,
      reason: 'runtime_not_running',
      message: `thread "${projection.threadId}" runtime is stopped`,
      projection,
    };
  }
  if (projection.headFrozen) {
    return {
      ok: false,
      reason: 'succession_active',
      message: `thread "${projection.threadId}" head is frozen by succession`,
      projection,
    };
  }
  if (projection.headSessionId !== sessionId) {
    return {
      ok: false,
      reason: 'session_not_authority',
      message: `session "${sessionId}" is not the authoritative head "${projection.headSessionId}"`,
      projection,
    };
  }
  return { ok: true, projection };
}

function sameSource(left: FeatureStateSource, right: FeatureStateSource): boolean {
  return left.sessionId === right.sessionId && left.generation === right.generation;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** 已规范化 JSON 值的内容等价比较（cloneJsonValue 已对对象键排序）。 */
function sameJsonSnapshot(left: unknown, right: unknown): boolean {
  const normalizedLeft = cloneJsonValue(left);
  const normalizedRight = cloneJsonValue(right);
  if (!normalizedLeft.ok || !normalizedRight.ok) return false;
  return JSON.stringify(normalizedLeft.value) === JSON.stringify(normalizedRight.value);
}

/**
 * 绑定 (Thread, Session, Runtime generation) 的 Feature 状态 / 装配 / 决策 / Hook
 * 可调用控制器。所有写请求都带当前世代与会话 fence，旧代请求不会追加事实。
 */
export class ThreadFeatureComposition {
  readonly store: ThreadEventStore;
  readonly threadId: ThreadId;
  readonly sessionId: SessionId;
  readonly generation: number;

  constructor(options: ThreadFeatureCompositionOptions) {
    this.store = options.store;
    this.threadId = options.threadId;
    this.sessionId = options.sessionId;
    this.generation = options.generation;
  }

  async featureStates(): Promise<FeatureStateProjection> {
    return projectFeatureStates(await this.store.readCommittedPrefix(this.threadId));
  }

  async composition(): Promise<CompositionProjection> {
    return projectComposition(await this.store.readCommittedPrefix(this.threadId));
  }

  async decisions(): Promise<DecisionProjection> {
    return projectDecisions(await this.store.readCommittedPrefix(this.threadId));
  }

  async hookEffects(): Promise<HookEffectProjection> {
    return projectHookEffects(await this.store.readCommittedPrefix(this.threadId));
  }

  /** 捕获 Feature 业务状态：深拷贝值快照，自动接续父版本链。 */
  async captureFeatureState(
    input: FeatureStateCaptureInput,
    meta: RuntimeFactMeta,
  ): Promise<FeatureStateCaptureResult> {
    const snapshot = cloneJsonValue(input.state);
    if (!snapshot.ok) {
      return rejected('invalid_event', `feature state snapshot is invalid: ${snapshot.message}`);
    }
    const featureId = input.featureId;
    const scope = input.scope;
    const restoreReason = input.restoreReason;
    const loaded = await this.loadAuthorized();
    if (!loaded.ok) return loaded.rejection;
    const { prefix, state } = loaded;
    const versions = state.featureStateVersions.filter(
      (version) => version.featureId === featureId && version.scope === scope,
    );
    const last = versions.length > 0 ? versions[versions.length - 1] : null;
    const version = last === null ? 1 : last.version + 1;
    const parentVersion = last === null ? null : last.version;
    const result = await this.store.commit({
      threadId: this.threadId,
      expectedPosition: prefix.length + 1,
      expectedGeneration: this.generation,
      idempotencyKey: meta.idempotencyKey,
      eventId: meta.eventId,
      cause: meta.cause,
      kind: 'feature.state.captured',
      payload: {
        featureId,
        scope,
        version,
        parentVersion,
        source: { sessionId: this.sessionId, generation: this.generation },
        restoreReason: restoreReason ?? 'captured',
        snapshot: snapshot.value,
      },
    } as ThreadEventCommitRequest);
    if (result.status === 'rejected') return result;
    const nextPrefix = result.status === 'committed' ? [...prefix, result.fact] : prefix;
    const projection = projectFeatureStates(nextPrefix);
    const capturedPayload = result.fact.payload as {
      readonly featureId: string;
      readonly scope: string;
      readonly version: number;
    };
    const versionProjection = projection.versions.find(
      (candidate) =>
        candidate.featureId === capturedPayload.featureId
        && candidate.scope === capturedPayload.scope
        && candidate.version === capturedPayload.version,
    );
    const view = projection.views.find(
      (candidate) =>
        candidate.featureId === capturedPayload.featureId
        && candidate.scope === capturedPayload.scope,
    );
    if (!versionProjection || !view) {
      throw new ThreadOwnedValidationError(
        'invalid_event',
        'captured feature state is missing from the committed projection',
      );
    }
    return {
      status: result.status === 'committed' ? 'captured' : 'duplicate',
      fact: result.fact,
      version: versionProjection,
      view,
      projection,
    };
  }

  /**
   * 批量捕获同一批 Feature 状态：一次 loadAuthorized 复用已验证 prefix/state，
   * 自动模式下可按既有视图连续性规则跳过、同来源同内容去重复用旧版本；
   * 状态变化或跨 Session 来源变化时仍追加新版本事实。损坏账本显式失败。
   */
  async captureFeatureStates(
    entries: readonly FeatureStateCaptureBatchEntry[],
    options: FeatureStateCaptureBatchOptions,
  ): Promise<FeatureStateCaptureBatchResult> {
    const loaded = await this.loadAuthorized();
    if (!loaded.ok) return loaded.rejection;
    const { prefix, state } = loaded;
    const automatic = options.automatic === true;
    const dedupeUnchanged = options.dedupeUnchanged === true;
    const allowSessionTransition = options.allowSessionTransition === true;
    const latestByKey = new Map<
      string,
      {
        version: number;
        parentVersion: number | null;
        source: FeatureStateSource;
        snapshot: unknown;
      }
    >();
    for (const version of state.featureStateVersions) {
      latestByKey.set(featureStateKey(version.featureId, version.scope), {
        version: version.version,
        parentVersion: version.parentVersion,
        source: { sessionId: version.source.sessionId, generation: version.source.generation },
        snapshot: version.snapshot,
      });
    }

    type Planned =
      | {
          readonly kind: 'skipped';
          readonly entry: FeatureStateCaptureBatchEntry;
          readonly reason: string;
        }
      | {
          readonly kind: 'pending';
          readonly entry: FeatureStateCaptureBatchEntry;
          readonly key: string;
          readonly view: FeatureStateView | undefined;
        }
      | {
          readonly kind: 'ready';
          readonly entry: FeatureStateCaptureBatchEntry;
          readonly key: string;
          readonly view: FeatureStateView | undefined;
          readonly snapshot: unknown;
        };
    const planned: Planned[] = [];
    for (const entry of entries) {
      const key = featureStateKey(entry.featureId, entry.scope);
      const latest = latestByKey.get(key);
      const viewFold = state.featureStateViews.get(key);
      const view = viewFold === undefined ? undefined : resolveFeatureStateView(state, viewFold);
      if (
        automatic
        && latest !== undefined
        && view !== undefined
        && (view.status === 'unproven'
          || view.status === 'migration_failed'
          || view.status === 'stateless')
      ) {
        const continuousTransition =
          allowSessionTransition && view.status === 'unproven' && view.reason === 'context_changed';
        if (!continuousTransition) {
          planned.push({
            kind: 'skipped',
            entry,
            reason: view.status === 'unproven' ? view.detail ?? view.reason : view.status,
          });
          continue;
        }
      }
      planned.push({ kind: 'pending', entry, key, view });
    }

    // 先完成全部需要捕获条目的状态读取与值校验，再开始提交，避免无效快照造成半批写入。
    const resolved: Planned[] = [];
    for (const item of planned) {
      if (item.kind !== 'pending') {
        resolved.push(item);
        continue;
      }
      const snapshot = cloneJsonValue(item.entry.captureState());
      if (!snapshot.ok) {
        return rejected(
          'invalid_event',
          `feature "${item.entry.featureId}" state snapshot is invalid: ${snapshot.message}`,
        );
      }
      resolved.push({ ...item, kind: 'ready', snapshot: snapshot.value });
    }

    const facts: EventEnvelope[] = [];
    const outcomes: FeatureStateCaptureBatchEntryOutcome[] = [];
    for (const item of resolved) {
      if (item.kind === 'skipped') {
        outcomes.push({
          featureId: item.entry.featureId,
          scope: item.entry.scope,
          status: 'skipped',
          reason: item.reason,
        });
        continue;
      }
      if (item.kind !== 'ready') continue;
      const latest = latestByKey.get(item.key);
      if (
        automatic
        && dedupeUnchanged
        && latest !== undefined
        && item.view?.status === 'live'
        && latest.source.sessionId === this.sessionId
        && latest.source.generation === this.generation
        && sameJsonSnapshot(latest.snapshot, item.snapshot)
      ) {
        outcomes.push({
          featureId: item.entry.featureId,
          scope: item.entry.scope,
          status: 'unchanged',
        });
        continue;
      }
      const version = latest === undefined ? 1 : latest.version + 1;
      const parentVersion = latest === undefined ? null : latest.version;
      const source = { sessionId: this.sessionId, generation: this.generation };
      const meta = options.nextMeta();
      const result = await this.store.commit({
        threadId: this.threadId,
        expectedPosition: prefix.length + 1 + facts.length,
        expectedGeneration: this.generation,
        idempotencyKey: meta.idempotencyKey,
        eventId: meta.eventId,
        cause: meta.cause,
        kind: 'feature.state.captured',
        payload: {
          featureId: item.entry.featureId,
          scope: item.entry.scope,
          version,
          parentVersion,
          source,
          restoreReason: item.entry.restoreReason ?? 'captured',
          snapshot: item.snapshot,
        },
      } as ThreadEventCommitRequest);
      if (result.status === 'rejected') return result;
      if (result.status === 'committed') {
        facts.push(result.fact);
        latestByKey.set(item.key, { version, parentVersion, source, snapshot: item.snapshot });
        outcomes.push({
          featureId: item.entry.featureId,
          scope: item.entry.scope,
          status: 'captured',
          fact: result.fact,
        });
      } else {
        outcomes.push({
          featureId: item.entry.featureId,
          scope: item.entry.scope,
          status: 'duplicate',
          fact: result.fact,
        });
      }
    }
    const projection =
      facts.length === 0
        ? projectFeatureStatesFromState(state, this.threadId, prefix.length)
        : projectFeatureStates([...prefix, ...facts]);
    return { status: 'completed', entries: outcomes, facts, projection };
  }

  /**
   * 迁移恢复 Feature 状态：校验 scope、来源、父版本链与迁移证明。证明不足时
   * 追加显式降级事实（unproven / migration_failed / stateless），不暴露连续视图。
   */
  async restoreFeatureState(
    input: RestoreFeatureStateInput,
    meta: RuntimeFactMeta,
  ): Promise<FeatureStateRestoreResult> {
    const featureId = input.featureId;
    const scope = input.scope;
    const reason = input.reason;
    const requestedVersion = input.version;
    const hasParent = 'parentVersion' in input;
    const expectedParentVersion = input.parentVersion;
    const hasSource = 'source' in input;
    const expectedSource =
      input.source === null || input.source === undefined
        ? null
        : { sessionId: input.source.sessionId, generation: input.source.generation };
    const adapter = input.adapter;
    const loaded = await this.loadAuthorized();
    if (!loaded.ok) return loaded.rejection;
    const { prefix, state } = loaded;
    const versions = state.featureStateVersions.filter(
      (version) => version.featureId === featureId && version.scope === scope,
    );
    if (versions.length === 0) {
      const otherScope = state.featureStateVersions.some(
        (version) => version.featureId === featureId && version.scope !== scope,
      );
      if (otherScope) {
        return rejected(
          'feature_state_scope_mismatch',
          `feature "${featureId}" has no state in scope "${scope}"`,
        );
      }
      return rejected(
        'feature_state_not_found',
        `feature "${featureId}/${scope}" has no captured state versions`,
      );
    }
    const target =
      requestedVersion === undefined
        ? versions[versions.length - 1]
        : versions.find((version) => version.version === requestedVersion);
    if (!target) {
      return rejected(
        'feature_state_not_found',
        `feature "${featureId}/${scope}" has no version ${
          requestedVersion === undefined ? 'latest' : requestedVersion
        }`,
      );
    }
    if (hasSource) {
      if (expectedSource === null || !sameSource(expectedSource, target.source)) {
        return rejected(
          'feature_state_source_missing',
          `restoring feature "${featureId}/${scope}" version ${target.version} requires a matching source`,
        );
      }
    }

    let status: FeatureStateRestoreStatus;
    let detail: string | null = null;
    if (hasParent && expectedParentVersion !== target.parentVersion) {
      status = 'unproven';
      detail = 'parent_missing';
    } else if (adapter === undefined) {
      status = 'unproven';
      detail = 'missing_migration_evidence';
    } else {
      const snapshot = cloneJsonOrThrow(target.snapshot, 'feature state snapshot');
      let evidence: FeatureStateRestoreEvidence;
      try {
        evidence = await adapter.restore({
          threadId: this.threadId,
          sessionId: this.sessionId,
          generation: this.generation,
          featureId,
          scope,
          version: target.version,
          parentVersion: target.parentVersion,
          source: {
            sessionId: target.source.sessionId,
            generation: target.source.generation,
          },
          restoreReason: reason,
          snapshot,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        evidence = { status: 'failed', reason: message.trim().length > 0 ? message : 'adapter_error' };
      }
      if (
        typeof evidence !== 'object'
        || evidence === null
        || (evidence.status !== 'proven'
          && evidence.status !== 'stateless'
          && evidence.status !== 'failed')
      ) {
        throw new ThreadOwnedValidationError(
          'invalid_event',
          `feature restore adapter returned an invalid evidence status for "${featureId}/${scope}"`,
        );
      }
      if (evidence.status === 'proven') {
        status = 'restored';
      } else if (evidence.status === 'stateless') {
        if (!isNonEmptyString(evidence.reason)) {
          throw new ThreadOwnedValidationError(
            'invalid_event',
            'feature restore adapter stateless evidence requires a non-empty reason',
          );
        }
        status = 'stateless';
        detail = evidence.reason;
      } else {
        if (!isNonEmptyString(evidence.reason)) {
          throw new ThreadOwnedValidationError(
            'invalid_event',
            'feature restore adapter failed evidence requires a non-empty reason',
          );
        }
        status = 'migration_failed';
        detail = evidence.reason;
      }
    }

    const stateless = status === 'stateless';
    const result = await this.store.commit({
      threadId: this.threadId,
      expectedPosition: prefix.length + 1,
      expectedGeneration: this.generation,
      idempotencyKey: meta.idempotencyKey,
      eventId: meta.eventId,
      cause: meta.cause,
      kind: 'feature.state.restored',
      payload: {
        featureId,
        scope,
        version: stateless ? null : target.version,
        source: stateless
          ? null
          : { sessionId: target.source.sessionId, generation: target.source.generation },
        restoreReason: reason,
        status,
        detail,
        sessionId: this.sessionId,
        generation: this.generation,
      },
    } as ThreadEventCommitRequest);
    if (result.status === 'rejected') return result;
    const nextPrefix = result.status === 'committed' ? [...prefix, result.fact] : prefix;
    const projection = projectFeatureStates(nextPrefix);
    const view = projection.views.find(
      (candidate) => candidate.featureId === featureId && candidate.scope === scope,
    );
    if (!view) {
      throw new ThreadOwnedValidationError(
        'invalid_event',
        'restored feature state is missing from the committed projection',
      );
    }
    return {
      status: (result.fact.payload as FeatureStateRestoredPayload).status,
      fact: result.fact,
      view,
      projection,
    };
  }

  /** 引导初始有效装配 revision 1。 */
  async establishComposition(
    spec: CompositionRevisionSpec,
    meta: RuntimeFactMeta,
  ): Promise<CompositionCommitResult> {
    const snapshot = snapshotCompositionSpec(spec);
    if (!snapshot.ok) return rejected('invalid_event', snapshot.message);
    const loaded = await this.loadAuthorized();
    if (!loaded.ok) return loaded.rejection;
    const { prefix } = loaded;
    const result = await this.store.commit({
      threadId: this.threadId,
      expectedPosition: prefix.length + 1,
      expectedGeneration: this.generation,
      idempotencyKey: meta.idempotencyKey,
      eventId: meta.eventId,
      cause: meta.cause,
      kind: 'composition.revision.committed',
      payload: {
        revision: 1,
        digest: snapshot.digest,
        declaredVersions: snapshot.spec.declaredVersions,
        implementationIdentity: snapshot.spec.implementationIdentity,
        behaviorIdentity: snapshot.spec.behaviorIdentity,
        axSurface: snapshot.spec.axSurface,
        ...(snapshot.spec.stateDeclaration === undefined
          ? {}
          : { stateDeclaration: snapshot.spec.stateDeclaration }),
        sessionId: this.sessionId,
        generation: this.generation,
      },
    } as ThreadEventCommitRequest);
    if (result.status === 'rejected') return result;
    const nextPrefix = result.status === 'committed' ? [...prefix, result.fact] : prefix;
    return {
      status: result.status === 'committed' ? 'committed' : 'duplicate',
      fact: result.fact,
      projection: projectComposition(nextPrefix),
    };
  }

  /** 热重载阶段：暂存下一 revision 候选，不改变有效装配。 */
  async stageCompositionCandidate(
    spec: CompositionRevisionSpec,
    meta: RuntimeFactMeta,
  ): Promise<CompositionStageResult> {
    const snapshot = snapshotCompositionSpec(spec);
    if (!snapshot.ok) return rejected('invalid_event', snapshot.message);
    const loaded = await this.loadAuthorized();
    if (!loaded.ok) return loaded.rejection;
    const { prefix, state } = loaded;
    const effective =
      state.compositionRevisions.length > 0
        ? state.compositionRevisions[state.compositionRevisions.length - 1]
        : null;
    if (effective === null) {
      return rejected(
        'composition_revision_not_ready',
        'cannot stage a composition candidate before an effective composition revision exists',
      );
    }
    const result = await this.store.commit({
      threadId: this.threadId,
      expectedPosition: prefix.length + 1,
      expectedGeneration: this.generation,
      idempotencyKey: meta.idempotencyKey,
      eventId: meta.eventId,
      cause: meta.cause,
      kind: 'composition.revision.staged',
      payload: {
        revision: effective.revision + 1,
        digest: snapshot.digest,
        declaredVersions: snapshot.spec.declaredVersions,
        implementationIdentity: snapshot.spec.implementationIdentity,
        behaviorIdentity: snapshot.spec.behaviorIdentity,
        axSurface: snapshot.spec.axSurface,
        ...(snapshot.spec.stateDeclaration === undefined
          ? {}
          : { stateDeclaration: snapshot.spec.stateDeclaration }),
        sessionId: this.sessionId,
        generation: this.generation,
      },
    } as ThreadEventCommitRequest);
    if (result.status === 'rejected') return result;
    const nextPrefix = result.status === 'committed' ? [...prefix, result.fact] : prefix;
    return {
      status: result.status === 'committed' ? 'staged' : 'duplicate',
      fact: result.fact,
      projection: projectComposition(nextPrefix),
    };
  }

  /**
   * 验证候选装配：验证通过则提交为有效 revision；失败或抛错则提交回退事实，
   * 候选不会替换有效 revision。
   */
  async commitCompositionCandidate(
    validator: CompositionValidator,
    meta: RuntimeFactMeta,
  ): Promise<CompositionCommitResult> {
    const loaded = await this.loadAuthorized();
    if (!loaded.ok) return loaded.rejection;
    const { prefix, state } = loaded;
    const candidate = state.compositionCandidate;
    if (candidate === null) {
      return rejected(
        'composition_candidate_not_staged',
        'cannot commit a composition candidate when none is staged',
      );
    }
    let validation: CompositionValidatorResult;
    try {
      validation = await validator(cloneCompositionRevision(candidate));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      validation = {
        valid: false,
        reason: message.trim().length > 0 ? message : 'validation_threw',
      };
    }
    if (
      typeof validation !== 'object'
      || validation === null
      || typeof validation.valid !== 'boolean'
    ) {
      throw new ThreadOwnedValidationError(
        'invalid_event',
        'composition validator must return { valid: boolean, reason?: string }',
      );
    }
    if (validation.valid) {
      const result = await this.store.commit({
        threadId: this.threadId,
        expectedPosition: prefix.length + 1,
        expectedGeneration: this.generation,
        idempotencyKey: meta.idempotencyKey,
        eventId: meta.eventId,
        cause: meta.cause,
        kind: 'composition.revision.committed',
        payload: {
          revision: candidate.revision,
          digest: candidate.digest,
          declaredVersions: candidate.declaredVersions,
          implementationIdentity: candidate.implementationIdentity,
          behaviorIdentity: candidate.behaviorIdentity,
          axSurface: candidate.axSurface,
          ...(candidate.stateDeclaration === undefined
            ? {}
            : { stateDeclaration: candidate.stateDeclaration }),
          sessionId: this.sessionId,
          generation: this.generation,
        },
      } as ThreadEventCommitRequest);
      if (result.status === 'rejected') return result;
      const nextPrefix = result.status === 'committed' ? [...prefix, result.fact] : prefix;
      return {
        status: result.status === 'committed' ? 'committed' : 'duplicate',
        fact: result.fact,
        projection: projectComposition(nextPrefix),
      };
    }
    const reason = isNonEmptyString(validation.reason) ? validation.reason : 'validation_failed';
    const result = await this.store.commit({
      threadId: this.threadId,
      expectedPosition: prefix.length + 1,
      expectedGeneration: this.generation,
      idempotencyKey: meta.idempotencyKey,
      eventId: meta.eventId,
      cause: meta.cause,
      kind: 'composition.revision.rolled_back',
      payload: {
        revision: candidate.revision,
        digest: candidate.digest,
        reason,
        sessionId: this.sessionId,
        generation: this.generation,
      },
    } as ThreadEventCommitRequest);
    if (result.status === 'rejected') return result;
    const nextPrefix = result.status === 'committed' ? [...prefix, result.fact] : prefix;
    return {
      status: 'rolled_back',
      fact: result.fact,
      reason,
      projection: projectComposition(nextPrefix),
    };
  }

  /** 显式回退当前候选；有效 revision 保持不变。 */
  async rollbackCompositionCandidate(
    reason: string,
    meta: RuntimeFactMeta,
  ): Promise<CompositionRollbackResult> {
    const loaded = await this.loadAuthorized();
    if (!loaded.ok) return loaded.rejection;
    const { prefix, state } = loaded;
    const candidate = state.compositionCandidate;
    if (candidate === null) {
      return rejected(
        'composition_candidate_not_staged',
        'cannot roll back a composition candidate when none is staged',
      );
    }
    const result = await this.store.commit({
      threadId: this.threadId,
      expectedPosition: prefix.length + 1,
      expectedGeneration: this.generation,
      idempotencyKey: meta.idempotencyKey,
      eventId: meta.eventId,
      cause: meta.cause,
      kind: 'composition.revision.rolled_back',
      payload: {
        revision: candidate.revision,
        digest: candidate.digest,
        reason,
        sessionId: this.sessionId,
        generation: this.generation,
      },
    } as ThreadEventCommitRequest);
    if (result.status === 'rejected') return result;
    const nextPrefix = result.status === 'committed' ? [...prefix, result.fact] : prefix;
    return {
      status: 'rolled_back',
      fact: result.fact,
      reason,
      projection: projectComposition(nextPrefix),
    };
  }

  /**
   * 记录模型决策：绑定当前有效 CompositionRevision 与当前连续 Feature State View。
   * 无有效装配或无连续视图时拒绝，避免决策引用未证明状态。
   */
  async recordDecision(
    input: RecordDecisionInput,
    meta: RuntimeFactMeta,
  ): Promise<DecisionRecordResult> {
    const decisionId = input.decisionId;
    const refsSnapshot =
      input.featureStateRefs === undefined ? undefined : cloneJsonValue(input.featureStateRefs);
    if (refsSnapshot !== undefined && !refsSnapshot.ok) {
      return rejected('invalid_event', `featureStateRefs is invalid: ${refsSnapshot.message}`);
    }
    const explicitRefs =
      refsSnapshot === undefined
        ? undefined
        : (refsSnapshot.value as readonly FeatureStateVersionRef[]);
    const loaded = await this.loadAuthorized();
    if (!loaded.ok) return loaded.rejection;
    const { prefix, state } = loaded;
    const effective =
      state.compositionRevisions.length > 0
        ? state.compositionRevisions[state.compositionRevisions.length - 1]
        : null;
    if (effective === null) {
      return rejected(
        'composition_revision_not_ready',
        'cannot record a decision before an effective composition revision exists',
      );
    }
    const declaresStateless =
      effective.stateDeclaration !== undefined
      && effective.stateDeclaration.kind === 'stateless'
      && effective.stateDeclaration.statefulFeatures.length === 0;
    let refs: readonly FeatureStateVersionRef[];
    if (explicitRefs !== undefined) {
      refs = explicitRefs;
      if (refs.length === 0 && !declaresStateless) {
        return rejected(
          'feature_state_view_unavailable',
          'cannot record a decision without feature state refs unless the effective composition declares a stateless assembly',
        );
      }
    } else {
      refs = [...state.featureStateViews.entries()]
        .map(([key, view]) => ({ key, view: resolveFeatureStateView(state, view) }))
        .filter(
          (
            entry,
          ): entry is { readonly key: string; readonly view: FeatureStateView & { readonly version: number } } =>
            (entry.view.status === 'live' || entry.view.status === 'restored')
            && entry.view.version !== null,
        )
        .map(({ view }) => ({
          featureId: view.featureId,
          scope: view.scope,
          version: view.version,
        }))
        .sort((left, right) => {
          if (left.featureId !== right.featureId) {
            return left.featureId < right.featureId ? -1 : 1;
          }
          if (left.scope === right.scope) return 0;
          return left.scope < right.scope ? -1 : 1;
        });
      if (refs.length === 0 && !declaresStateless) {
        return rejected(
          'feature_state_view_unavailable',
          'cannot record a decision without a continuous feature state view',
        );
      }
    }
    const featureStateEvidence =
      refs.length === 0 ? ({ kind: 'stateless-assembly' } as const) : undefined;
    const result = await this.store.commit({
      threadId: this.threadId,
      expectedPosition: prefix.length + 1,
      expectedGeneration: this.generation,
      idempotencyKey: meta.idempotencyKey,
      eventId: meta.eventId,
      cause: meta.cause,
      kind: 'decision.recorded',
      payload: {
        decisionId,
        sessionId: this.sessionId,
        generation: this.generation,
        compositionRevision: effective.revision,
        featureStateRefs: refs,
        ...(featureStateEvidence === undefined ? {} : { featureStateEvidence }),
        contextPrefix: input.contextPrefix ?? prefix.length,
      },
    } as ThreadEventCommitRequest);
    if (result.status === 'rejected') return result;
    const nextPrefix = result.status === 'committed' ? [...prefix, result.fact] : prefix;
    const projection = projectDecisions(nextPrefix);
    const decision = projection.decisions.find(
      (candidate) => candidate.decisionId === decisionId,
    );
    if (!decision) {
      throw new ThreadOwnedValidationError(
        'invalid_event',
        'recorded decision is missing from the committed projection',
      );
    }
    return {
      status: result.status === 'committed' ? 'recorded' : 'duplicate',
      fact: result.fact,
      decision,
      projection,
    };
  }

  /**
   * 记录影响行为的 Hook 结果。纯观察 Hook 直接返回 not_recorded，不读写事实；
   * 其余结果必须关联已有决策（或工具调用尝试）与当前有效装配 revision。
   */
  async recordHookEffect(
    input: RecordHookEffectInput,
    meta: RuntimeFactMeta,
  ): Promise<HookEffectResult> {
    const hookName = input.hookName;
    const effect = input.effect;
    const target =
      input.target !== null && typeof input.target === 'object'
        ? { kind: input.target.kind, id: input.target.id }
        : input.target;
    if (effect === 'observe') {
      return { status: 'not_recorded', reason: 'observe_only' };
    }
    let detail: unknown = null;
    if (input.detail !== undefined) {
      const detailSnapshot = cloneJsonValue(input.detail);
      if (!detailSnapshot.ok) {
        return rejected('invalid_event', `hook effect detail is invalid: ${detailSnapshot.message}`);
      }
      detail = detailSnapshot.value;
    }
    const loaded = await this.loadAuthorized();
    if (!loaded.ok) return loaded.rejection;
    const { prefix, state } = loaded;
    const effective =
      state.compositionRevisions.length > 0
        ? state.compositionRevisions[state.compositionRevisions.length - 1]
        : null;
    if (effective === null) {
      return rejected(
        'composition_revision_not_ready',
        'cannot record a behavior hook effect before an effective composition revision exists',
      );
    }
    const result = await this.store.commit({
      threadId: this.threadId,
      expectedPosition: prefix.length + 1,
      expectedGeneration: this.generation,
      idempotencyKey: meta.idempotencyKey,
      eventId: meta.eventId,
      cause: meta.cause,
      kind: 'hook.effect.recorded',
      payload: {
        hookName,
        effect,
        target,
        compositionRevision: effective.revision,
        detail,
        sessionId: this.sessionId,
        generation: this.generation,
      },
    } as ThreadEventCommitRequest);
    if (result.status === 'rejected') return result;
    const nextPrefix = result.status === 'committed' ? [...prefix, result.fact] : prefix;
    const projection = projectHookEffects(nextPrefix);
    const effectRecord = projection.effects.find(
      (candidate) => candidate.eventId === result.fact.eventId,
    );
    if (!effectRecord) {
      throw new ThreadOwnedValidationError(
        'invalid_event',
        'recorded hook effect is missing from the committed projection',
      );
    }
    return {
      status: result.status === 'committed' ? 'recorded' : 'duplicate',
      fact: result.fact,
      effect: effectRecord,
      projection,
    };
  }

  private async loadAuthorized(): Promise<
    | {
        readonly ok: true;
        readonly prefix: readonly EventEnvelope[];
        readonly state: ThreadEventFoldState;
        readonly projection: FrameworkControlProjection;
      }
    | { readonly ok: false; readonly rejection: ThreadEventRejection }
  > {
    const prefix = await this.store.readCommittedPrefix(this.threadId);
    const scan = scanCommittedPrefix(prefix);
    if (!scan.ok) {
      return { ok: false, rejection: rejected(scan.reason, scan.message) };
    }
    const check = checkAuthority(scan.projection, this.sessionId, this.generation);
    if (!check.ok) {
      return { ok: false, rejection: rejected(check.reason, check.message) };
    }
    return { ok: true, prefix, state: scan.state, projection: scan.projection };
  }
}
