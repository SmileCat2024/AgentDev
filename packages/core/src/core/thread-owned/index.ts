/**
 * Thread-Owned Persistence 0.3.0 最小事实契约（WO-01 / WO-03 / WO-04 / WO-05 / WO-06）。
 *
 * 仅暴露新内核需要的最小事件边界、Session succession、Runtime 恢复、
 * 工具三态、Feature 状态与装配历史、Binding、分支谱系与游标对账接口、
 * 校验与派生投影；不接入 0.2.x AgentSession / WorkThread 持久化路径。
 */

export {
  ThreadOwnedValidationError,
  commitThreadEvent,
  compositionRevisionDigest,
  createInputReceipt,
  projectToolOutcomes,
  rebuildFrameworkControlProjection,
  successionPlanDigest,
  threadPrefixDigest,
  validateCommittedPrefix,
} from './contract.js';

export {
  compileBlockMessage,
  compileSessionMessages,
  projectContextBlockRole,
  projectContextBlocks,
  projectSessionSurface,
  rebuildSessionSurface,
  rebuildSessionSurfaceFor,
  rebuildSurface,
} from './message-blocks.js';
export type { CompileSessionMessagesOptions } from './message-blocks.js';

export { ThreadBindings, projectBindings } from './bindings.js';
export type {
  BindingCreateResult,
  BindingDeliverResult,
  BindingReceiveResult,
  BindingReconcileResult,
  CreateBindingInput,
  DeliverBindingResultInput,
  ReconcileBindingInput,
  ReceiveBindingResultInput,
  ThreadBindingsOptions,
} from './bindings.js';

export { branchThread, projectThreadBranch } from './branch.js';
export type { BranchThreadOptions, BranchThreadResult } from './branch.js';

export { ThreadCursorReconciler } from './cursor.js';

export {
  ThreadHost,
  ThreadHostAgentFacade,
  ThreadHostError,
  InMemoryThreadHostToolResultArchive,
  THREAD_INPUT_ACTIVATIONS_METADATA_KEY,
  assembleThreadHost,
} from './host.js';
export { ContextWriteDeniedError } from './context-access.js';
export type {
  ThreadHostAcceptInputResult,
  ThreadHostAdoptPendingInputResult,
  ThreadHostPendingInputAdoption,
  ThreadHostBaseContextPreview,
  ThreadHostBaseContextPreviewOptions,
  ThreadHostBaseContribution,
  ThreadHostCallOutcome,
  ThreadHostDeclaration,
  ThreadHostFeatureStateCaptureResult,
  ThreadHostInputOptions,
  ThreadHostObservationScope,
  ThreadHostObserver,
  ThreadHostOptions,
  ThreadHostPendingInput,
  ThreadHostRestoreFeatureStateOptions,
  ThreadHostRestoreFeatureStateResult,
  ThreadHostRunOptions,
  ThreadHostSessionBinding,
  ThreadHostSessionBoundHandler,
  ThreadHostTemplateEntry,
  ThreadHostTemplateSnapshot,
  ThreadHostToolRenderSnapshot,
  ThreadHostToolResultArchive,
  ThreadHostToolResultEntry,
  ThreadHostToolSnapshotEntry,
  ThreadHostTransitionSessionOptions,
  ThreadHostTransitionSessionResult,
} from './host.js';

export {
  buildOfficialCompositionSpec,
  describeOfficialFeature,
  sha256Prefixed,
  stableStringify,
  validateOfficialFeatureAssembly,
} from './official.js';
export type {
  OfficialFeatureAssemblyValidation,
  OfficialFeatureDeclaration,
  OfficialHookDeclaration,
  OfficialCompositionInputs,
  ThreadHostErrorCode,
  ThreadHostErrorDetails,
} from './official.js';
export type {
  ThreadCursorApplyResult,
  ThreadCursorHandlerContext,
  ThreadCursorNotification,
  ThreadCursorNotificationHandler,
  ThreadCursorReconcileResult,
  ThreadCursorReconcilerOptions,
} from './cursor.js';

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

export {
  ThreadEventStore,
  ThreadOwnedStoreError,
} from './store.js';
export type {
  ThreadEventCommitBarrierContext,
  ThreadEventCommitPhase,
  ThreadEventStoreOptions,
  ThreadOwnedStoreErrorCode,
  ThreadProjectionRecovery,
  ThreadProjectionRecoverySource,
  ThreadProjectionSnapshot,
  ThreadProjectionSnapshotLoad,
  ThreadProjectionSnapshotState,
  ThreadProjectionSnapshotStatus,
  ThreadProjectionSnapshotSuccession,
  ThreadSessionSurfaceOptions,
  ThreadStoreAdapter,
} from './store.js';

export {
  JsonlThreadStoreAdapter,
  openJsonlThreadStore,
} from './jsonl-store-adapter.js';
export type {
  JsonlThreadStoreAdapterOptions,
  OpenJsonlThreadStoreOptions,
} from './jsonl-store-adapter.js';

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
  BindingCreatedPayload,
  BindingProjection,
  BindingReconcileOutcome,
  BindingReconciledPayload,
  BindingResultDeliveredPayload,
  BindingResultReceivedPayload,
  BindingsProjection,
  BindingStatus,
  BlockAppendedPayload,
  BlockCommittedPayload,
  BlockImage,
  BlockMessage,
  BlockThinkingBlock,
  BlockToolCall,
  CommittedPrefixValidation,
  ContextBlock,
  ContextBlockKind,
  ContextBlockProjection,
  ContextBlockRole,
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
  NewContextBlockInput,
  RuntimeGeneration,
  RuntimeRecoveredPayload,
  RuntimeStatus,
  RuntimeStoppedPayload,
  Session,
  SessionContextSurface,
  SessionContextSurfaceEntry,
  SessionSuccessorPreparedPayload,
  SessionSuccessorReadyPayload,
  SuccessionArrangementPlan,
  SuccessionFailedPayload,
  SuccessionPhase,
  SuccessionProjection,
  SuccessionRequestedPayload,
  Thread,
  ThreadArchivedPayload,
  ThreadDeletedPayload,
  ThreadUnarchivedPayload,
  ThreadBranchOrigin,
  ThreadBranchProjection,
  ThreadCreatedPayload,
  ThreadEventCommitRequest,
  ThreadEventCommitResult,
  ThreadEventKind,
  ThreadEventPayloads,
  ThreadEventRejection,
  ThreadEventRejectionReason,
  ThreadFactSlice,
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
