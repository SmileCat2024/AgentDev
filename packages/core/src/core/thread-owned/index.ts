/**
 * Thread-Owned Persistence 0.3.0 最小事实契约（WO-01 / WO-03 / WO-04）。
 *
 * 仅暴露新内核需要的最小事件边界、Session succession 与 Runtime 恢复、
 * 工具三态接口、校验与派生投影；不接入旧运行路径。
 */

export {
  ThreadOwnedValidationError,
  commitThreadEvent,
  compositionRevisionDigest,
  createInputReceipt,
  projectToolOutcomes,
  rebuildFrameworkControlProjection,
  validateCommittedPrefix,
} from './contract.js';

export {
  ThreadFeatureComposition,
  projectComposition,
  projectDecisions,
  projectFeatureStates,
  projectHookEffects,
} from './feature-composition.js';
export type {
  CompositionCommitResult,
  CompositionRollbackResult,
  CompositionStageResult,
  CompositionValidator,
  CompositionValidatorResult,
  DecisionRecordResult,
  FeatureStateAdapter,
  FeatureStateCaptureInput,
  FeatureStateCaptureResult,
  FeatureStateRestoreEvidence,
  FeatureStateRestoreRequest,
  FeatureStateRestoreResult,
  HookEffectResult,
  RecordDecisionInput,
  RecordHookEffectInput,
  RestoreFeatureStateInput,
  ThreadFeatureCompositionOptions,
} from './feature-composition.js';

export { ThreadEventStore, ThreadOwnedStoreError } from './store.js';
export type {
  ThreadEventCommitBarrierContext,
  ThreadEventCommitPhase,
  ThreadEventStoreLayout,
  ThreadEventStoreOptions,
  ThreadOwnedStoreErrorCode,
  ThreadProjectionRecovery,
  ThreadProjectionRecoverySource,
  ThreadProjectionSnapshotStatus,
} from './store.js';

export {
  planSuccessionSettlementAfterReopen,
  settleSuccessionAfterReopen,
} from './succession.js';
export type {
  SuccessionReopenSettlement,
  SuccessionReopenSettlementOptions,
  SuccessionReopenSettlementPlan,
} from './succession.js';

export {
  ThreadRuntime,
  recoverThreadRuntime,
  toolEffectIdempotencyKey,
} from './runtime.js';
export type {
  RuntimeAuthorityCheck,
  RuntimeBarrier,
  RuntimeBarrierContext,
  RuntimeBarrierPhase,
  RuntimeFactMeta,
  RuntimeRecoveryOptions,
  RuntimeRecoveryResult,
  ThreadRuntimeOptions,
  ToolCallRunResult,
  ToolEffectCheckpoint,
  ToolEffectRequest,
  ToolEffectResult,
  ToolReconcileEvidence,
  ToolReconcileRequest,
  ToolReconcileResult,
  ToolSideEffectAdapter,
} from './runtime.js';

export type {
  Authority,
  AxSurfaceEntry,
  CommittedPrefixValidation,
  CompositionDeclaredVersion,
  CompositionProjection,
  CompositionRevision,
  CompositionRevisionCommittedPayload,
  CompositionRevisionRolledBackPayload,
  CompositionRevisionSpec,
  CompositionRevisionStagedPayload,
  CompositionRollbackRecord,
  DecisionProjection,
  DecisionRecordProjection,
  DecisionRecordedPayload,
  EventEnvelope,
  FeatureStateCapturedPayload,
  FeatureStateProjection,
  FeatureStateRefProjection,
  FeatureStateRestoreStatus,
  FeatureStateRestoredPayload,
  FeatureStateSource,
  FeatureStateVersionProjection,
  FeatureStateVersionRef,
  FeatureStateView,
  FeatureStateViewStatus,
  FrameworkControlProjection,
  HookBehaviorEffect,
  HookEffectKind,
  HookEffectProjection,
  HookEffectRecordProjection,
  HookEffectRecordedPayload,
  HookEffectTarget,
  InputAcceptedPayload,
  InputConsumedPayload,
  InputReceipt,
  RuntimeGeneration,
  RuntimeRecoveredPayload,
  RuntimeStatus,
  RuntimeStoppedPayload,
  Session,
  SessionSuccessorPreparedPayload,
  SessionSuccessorReadyPayload,
  SuccessionFailedPayload,
  SuccessionPhase,
  SuccessionProjection,
  SuccessionRequestedPayload,
  Thread,
  ThreadArchivedPayload,
  ThreadCreatedPayload,
  ThreadEventCommitRequest,
  ThreadEventCommitResult,
  ThreadEventKind,
  ThreadEventPayloads,
  ThreadEventRejection,
  ThreadEventRejectionReason,
  ThreadHeadAdvancedPayload,
  ThreadId,
  SessionId,
  ToolCallProjection,
  ToolCallStartedPayload,
  ToolCallStatus,
  ToolOutcomeProjection,
  ToolOutcomeReconciledPayload,
  ToolReconcileOutcome,
  ToolResultDeliveredPayload,
  ToolResultStoredPayload,
} from './types.js';
