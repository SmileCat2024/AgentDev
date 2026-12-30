/**
 * AgentDev - 轻量级 Agent 框架
 *
 * 所有导出都在这里，一目了然
 */

// 核心
export { Agent, CallAdmissionDeniedError } from './core/agent.js';
export type { CallAdmissionCallbacks } from './core/agent.js';
export { resolveAgentDevDataDir, AGENTDEV_DATA_DIR_ENV } from './core/data-dir.js';
export { Context, withMessageSource } from './core/context.js';
export type {
  ContextSnapshot,
  ContextBoundaryV2,
  ToolExecResult,
  ContextTombstoneSummary,
  ContextTombstoneEntry,
} from './core/context.js';
export { createTool, ToolRegistry } from './core/tool.js';
export { DebugHub } from './core/debug-hub.js';
export { createLogger, emitLog, installConsoleBridge, runWithLogScope } from './core/logging.js';
export type { Logger, LoggerBindings } from './core/logging.js';
export { createLLMRetry, emitNotification, createLLMCharCount, createLLMComplete, createToolProgress } from './core/notification.js';

// LLM 重试与错误分类契约（ReAct 循环与 @agentdevjs/llm 共同消费）
export {
  ClassifiedAPIError,
  AuthRequiredError,
  AUTH_REQUIRED_CATEGORY,
  classifyAPIError,
  classifyAndWrapError,
  extractConnectionErrorDetails,
  getUserFriendlyMessage,
} from './core/api-errors.js';
export type { APIErrorType, ConnectionErrorDetails } from './core/api-errors.js';
export {
  DEFAULT_MAX_RETRIES,
  DEFAULT_MODEL_MAX_RETRIES,
  DEFAULT_MODEL_TIMEOUT_MS,
  DEFAULT_MODEL_FIRST_TOKEN_TIMEOUT_MS,
  TRANSFORM_MODEL_TIMEOUT_MS,
  parseRetryAfter,
  getRetryDelay,
  shouldRetry,
  extractErrorCode,
  sleep,
  withIdleDeadline,
  throwIfAborted,
  resolveModelCallPolicy,
} from './core/retry.js';
export type { IdleDeadlineHandle } from './core/retry.js';
export type { LLMRetryData, ToolProgressData } from './core/notification.js';
export { subscribeSessionEvents, emitSessionEvent } from './core/session-events.js';
export type { SessionEvent, SessionItem, SessionEventListener, TurnUsage, TurnFailure } from './core/session-events.js';
export { FileSessionStore, getDefaultSessionStore } from './core/session-store.js';
export type {
  AgentRuntimeSnapshot,
  RuntimeStateWithoutContext,
  CallRollbackSnapshot,
  CallRollbackSnapshotV2,
  IncrementalCallRollbackSnapshot,
  LegacyCallRollbackSnapshot,
} from './core/session-store.js';
// 会话快照格式 2.2 编解码（落盘形状与内存形状互转）+ 旧回退条目转换规则
// （加载期与迁移脚本共用）。版本常量的唯一盖戳点在编码器
// encodeSessionSnapshotDetailed——凡经它写出的文件必然是 2.2 形状。
export {
  SESSION_SNAPSHOT_FORMAT_VERSION,
  encodeSessionSnapshot,
  encodeSessionSnapshotDetailed,
  decodeSessionSnapshot,
  convertLegacyRollbackEntry,
} from './core/session-format.js';
export type { EncodeContextStats, RollbackConversionAnchor } from './core/session-format.js';

// 通知版实时运行时状态快照（notification API 的 runtime 字段类型）
export type { AgentRuntimeStateSnapshot, RuntimeStage, ExecutionStatusSnapshot, PushExecutionStatusMsg, RegisterAgentMsg } from './core/types.js';

// 用量统计（AgentRuntimeSnapshot.usageStats / Agent.getUsage() 的公共类型面）
export type { UsageInfo, UsageStatsSnapshot, CallUsageSummary, UsageTimingAggregate } from './core/usage.js';
export { readRequestTiming, type RequestTimingReading, type RequestTimingSpeed } from './core/usage.js';
export type { UsageStats } from './core/usage.js'; // type-only，不扩大运行时面

// Feature 系统
export * from './features/index.js';

// 预置 Agent 类
export * from './agents/index.js';

// 上下文构造（ADR-0074 D2/D3）
export { importContextContinuityStates } from './core/context-construction.js';
export type {
  ContextConstructOptions,
  ContextContinuityImport,
  ContextConstructContinuityInfo,
  ImportContextContinuityStatesOptions,
} from './core/context-construction.js';
export { normalizeContextSeedConfig, placeContextSeed, buildImportantContextBlocks } from './core/context-seed.js';
export type {
  ContextSeedMessage,
  ContextSeedAppendix,
  ContextSeedConfig,
  ContextSeedInjectionFacts,
  PlaceContextSeedOptions,
  ContextSeedPlacementResult,
  ImportantContextSource,
  ImportantContextBlock,
  BuildImportantContextBlocksOptions,
} from './core/context-seed.js';

// 生命周期类型
export { CoreLifecycle, Decision, normalizeDecision } from './core/lifecycle.js';
export type { ToolContext, ToolResult, HookResult, AgentInitiateContext, DecisionResult, ContextConstructContext } from './core/lifecycle.js';

// Hook 注册表（inspector 快照契约消费方，如 @agentdevjs/viewer）
export { HooksRegistry } from './core/hooks-registry.js';

// 注意：所有工具现在通过 Feature 系统提供
// - 文件操作工具：OpencodeBasicFeature
// - 系统工具（web_fetch, calculator）：SystemToolsFeature
// - Shell 工具：ShellFeature（独立包 @agentdevjs/shell-feature）
// - Skill 工具：SkillFeature

// 消息
export { system, user, assistant, toolResult, createMessage } from './core/message.js';

// 工具图片注入
export { withImages, isWithImagesResult, persistImageSnapshot } from './core/tool-result-images.js';
export type { WithImagesResult, ImageSnapshot, ImageSnapshotInput } from './core/tool-result-images.js';

// 工具 display 分离（文本给 LLM，富数据给前端渲染）
export { withDisplay, isWithDisplayResult } from './core/tool-result-display.js';
export type { WithDisplayResult } from './core/tool-result-display.js';

// 工具调用改写声明（ADR-0023：工具声明实际生效的调用，框架改写 assistant 历史）
export { withRewrite, isWithRewriteResult } from './core/tool-call-rewrite.js';
export type { WithRewriteResult } from './core/tool-call-rewrite.js';

// LLM
// 注：LLM 实现（AnthropicLLM / OpenAILLM / OpenAIResponsesLLM / createLLM / compile*）
// 已拆分到 @agentdevjs/llm 包；此处仅保留 LLM 契约类型（见下方 core/types.js 导出）。

// 配置
export { loadConfig, loadConfigSync, listConfigs } from './core/config.js';
// Feature 配置队列解析（merge 与 provenance 的唯一权威实现，纯函数）
export { resolveFeatureConfig } from './core/feature-config.js';
export type {
  FeatureConfig,
  ConfigProvenanceEntry,
  ConfigWarning,
  ResolvedFeatureConfig,
} from './core/feature-config.js';
export { getDebugCapabilities } from './core/debug-capabilities.js';
export { getClawRuntimeUrl, resolveDebugTransportMode } from './core/debug-transport.js';
export type { CustomHeaderEntry } from './core/config.js';

// Viewer
// 注：ViewerWorker / viewer-html / 调试 MCP server 已拆分到 @agentdevjs/viewer 包。
export { getDefaultUDSPath } from './core/types.js';

// 渲染（Render）契约：@agentdevjs/viewer 与 @agentdevjs/mcp 共同消费
export {
  RENDER_TEMPLATES,
  SYSTEM_RENDER_MAP,
  TOOL_DISPLAY_NAMES,
  interpolateTemplate,
  applyTemplate,
  loadRenderTemplate,
  getToolRenderConfig,
  getToolRenderTemplate,
  getToolDisplayName,
} from './core/render.js';
export type { RenderTemplate } from './core/render.js';

// 模板系统
export * from './template/index.js';

// Skills 系统
export * from './skills/index.js';

// MCP
// 注：MCP 集成实现（连接管理 / 工具挂载 / MCPFeature）已拆分到 @agentdevjs/mcp 包；
// 此处仅保留 MCP 契约类型（AgentConfig.mcp 等框架契约依赖，见下方导出）。

// 类型
export type {
  Message,
  JsonValue,
  MessageRole,
  MessageUsage,
  LLMRequestTiming,
  Tool,
  ToolCall,
  ToolExecutionContext,
  ToolResultValue,
  ToolTerminationReason,
  LLMResponse,
  LLMClient,
  LLMMeta,
  ResolvedModelPreset,
  ModelPresetResolver,
  AgentConfig,
  ContextMiddleware,
  ToolRenderConfig,
  InlineRenderTemplate,
  ToolMetadata,
  AgentInfo,
  AgentSession,
  DebugHubIPCMessage,
  MessagePushMode,
  PushMessagesMsg,
  ImageInput,
  UserTurnInput,
  UserTurnSubmissionResult,
  InputReceiptIdentity,
  WorkThreadCommandIdentity,
  TurnKind,
  CallTurnOptions,
  EnrichedMessage,
  MessageTag,
  ParsedContent,
  // LLM 契约类型（@agentdevjs/llm 消费）
  LLMChatOptions,
  LLMPhase,
  ThinkingBlock,
  // 调试 / 通知快照类型（@agentdevjs/viewer 与下游 UI 消费）
  DebugLogEntry,
  AgentLogsResponse,
  AgentOverviewSnapshot,
  HookInspectorSnapshot,
  TodoPlanSnapshot,
  TodoTaskSnapshot,
  Notification,
  InputLease,
  QueuedInput,
  RequestInputMsg,
  InputRequestCancelledMsg,
  UserInputResponse,
  UserInputAction,
} from './core/types.js';
export type { DebugCapabilities } from './core/debug-capabilities.js';
export type { AgentSessionSnapshot, SessionStore, NamedCheckpoint } from './core/session-store.js';
export type { FeatureCheckpoint } from './core/checkpoint.js';

// MCP 契约类型（@agentdevjs/mcp 实现层消费并 re-export）
export type {
  MCPTransportType,
  MCPServerConfig,
  MCPSstdioConfig,
  MCPHTTPConfig,
  MCPSSEConfig,
  MCPConfig,
  MCPToolMappingConfig,
} from './core/mcp-contract.js';

// Session Continuity 契约层（ticket 005；006/007 官方实现与 WorkThread 消费）
export type {
  SessionTransformation,
  TransformInput,
  TransformContext,
  SeedBoundary,
  SeedInjectionDeclaration,
  SessionSeedMessage,
  SessionContinuityEntry,
} from './core/continuity/index.js';

// 接续包单一 schema（ADR-0074 D7）：规范包、校验、序列化与旧版单独入口
export {
  CONTINUITY_PACKAGE_SCHEMA_VERSION,
  LEGACY_CONTINUITY_SCHEMA_VERSION,
  ContinuityPackageValidationError,
  ContinuityPackageVersionError,
  validateContinuityPackage,
  parseContinuityPackage,
  serializeContinuityPackage,
} from './core/continuity/package.js';
export type {
  ContinuityAppendix,
  ContinuityContent,
  ContinuityIdentity,
  ContinuityPackage,
} from './core/continuity/package.js';
export { parseLegacyContinuityPackage } from './core/continuity/legacy.js';

// Continuity 协议层（ADR-0074 D7）：描述符校验与按 protocol 注册的适配器
export {
  validateContinuityDescriptor,
} from './core/continuity/participant.js';
export {
  ContinuityProtocolRegistry,
  defaultContinuityProtocolRegistry,
  registerContinuityProtocolAdapter,
  unregisterContinuityProtocolAdapter,
  getContinuityProtocolAdapter,
  exportContinuityStates,
} from './core/continuity/protocol.js';
export type {
  ContinuityImportAdapterOptions,
  ContinuityProtocolAdapter,
  ExportContinuityStatesOptions,
} from './core/continuity/protocol.js';

// Session Continuity 官方变换实现（ticket 006）
export {
  DEFAULT_EXPORT_POLICY,
  HANDOFF_COMPILER_VERSION,
  normalizeExportPolicy,
  buildTrimmedSeedMessages,
  TrimTranscriptTransformation,
  buildSummaryPrompt,
  stripCompactAnalysis,
  scanFilesAndSkills,
  normalizeSummaryPolicy,
  buildSummarySeedMessage,
  generateSummaryText,
  SummaryTransformation,
  TrimTranscriptWithSummaryTransformation,
} from './core/continuity/transforms/index.js';
export type {
  TrimExportPolicy,
  TrimStats,
  TrimmedSeedResult,
  TrimTranscriptTransformationOptions,
  SummaryPromptOptions,
  ScanFilesAndSkillsResult,
  SummaryExportPolicy,
  SummaryTransformationOptions,
  TrimTranscriptWithSummaryOptions,
} from './core/continuity/transforms/index.js';

// Continuity Participant 中性化协议层（ticket 006）
export {
  CONTINUITY_FIELD_KEY,
  GENERIC_CONTINUITY_PROTOCOL,
  OPENCODE_BASIC_CONTINUITY_PROTOCOL,
  readContinuityDescriptor,
  stripContinuityField,
  declareContinuity,
} from './core/continuity/participant.js';
export type { AgentdevContinuityDescriptor } from './core/continuity/participant.js';

// WorkThread 锚点层 + 可选看板（ticket 007）
export { WorkThread, WorkThreadNotFoundError } from './core/workthread/index.js';
export { WorkThreadBoard } from './core/workthread/index.js';
export { WorkThreadStore, WorkThreadRevisionConflictError } from './core/workthread/index.js';
export { WorkThreadRuntimeBridge } from './core/workthread/index.js';
export {
  WorkThreadCommandStatus,
  WorkThreadCommandKind,
  MAX_RETAINED_TERMINAL_COMMANDS,
  MAX_RETAINED_RESOLVED_UNRESOLVED,
  WORKTHREAD_SUCCESSION_REASONS,
  createCommandRecord,
  appendCommand,
  pendingCommands,
  findCommand,
  pruneCommands,
  pruneResolvedUnresolved,
  openUnresolvedCommands,
  classifyRetiredCommands,
  createUnresolvedRecord,
  generateCommandId,
  generateUnresolvedId,
  generateWorkThreadId,
} from './core/workthread/index.js';
export type {
  WorkThreadStartOptions,
  WorkThreadOptions,
  WorkThreadRecord,
  WorkThreadChainEntry,
  WorkThreadPendingSuccession,
  WorkThreadStatus,
  WorkThreadCommand,
  WorkThreadUnresolvedCommand,
  SuccessionEvidence,
  SuccessionEvidenceIntegrity,
  WorkThreadSuccessionReasonValue,
  WorkThreadBoardStatus,
  WorkThreadBoardMode,
  WorkThreadBoardState,
  WorkThreadBoardSummary,
  WorkThreadBridge,
  WorkThreadDeliveryOutcome,
} from './core/workthread/index.js';

// Thread-Owned Persistence 0.3.0 最小事实契约（WO-01）、可重启事件存储（WO-02）、接续协议（WO-03）、运行时恢复/工具三态（WO-04）、Feature 状态/装配历史（WO-05）与 Binding/分支/游标对账（WO-06；不接旧运行路径）
export {
  JsonlThreadStoreAdapter,
  ThreadOwnedValidationError,
  ThreadEventStore,
  ThreadOwnedStoreError,
  openJsonlThreadStore,
  ThreadRuntime,
  ThreadFeatureComposition,
  ThreadBindings,
  ThreadCursorReconciler,
  ThreadHost,
  ThreadHostAgentFacade,
  ThreadHostError,
  InMemoryThreadHostToolResultArchive,
  THREAD_INPUT_ACTIVATIONS_METADATA_KEY,
  ContextWriteDeniedError,
  assembleThreadHost,
  buildOfficialCompositionSpec,
  describeOfficialFeature,
  sha256Prefixed,
  stableStringify,
  validateOfficialFeatureAssembly,
  branchThread,
  commitThreadEvent,
  compositionRevisionDigest,
  createInputReceipt,
  planSuccessionSettlementAfterReopen,
  compileBlockMessage,
  compileSessionMessages,
  projectBindings,
  projectComposition,
  projectContextBlockRole,
  projectContextBlocks,
  projectDecisions,
  projectFeatureStates,
  projectHookEffects,
  projectSessionSurface,
  projectThreadBranch,
  projectToolOutcomes,
  rebuildFrameworkControlProjection,
  rebuildSessionSurface,
  rebuildSessionSurfaceFor,
  rebuildSurface,
  recoverThreadRuntime,
  settleSuccessionAfterReopen,
  successionPlanDigest,
  threadPrefixDigest,
  toolEffectIdempotencyKey,
  validateCommittedPrefix,
} from './core/thread-owned/index.js';
export * from './core/thread-owned-public-constants.js';
export type {
  Authority,
  AxSurfaceEntry,
  BindingCreateResult,
  BindingCreatedPayload,
  BindingDeliverResult,
  BindingProjection,
  BindingReceiveResult,
  BindingReconcileOutcome,
  BindingReconcileResult,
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
  BranchThreadOptions,
  BranchThreadResult,
  CommittedPrefixValidation,
  ContextBlock,
  ContextBlockKind,
  ContextBlockProjection,
  ContextBlockRole,
  CreateBindingInput,
  DeliverBindingResultInput,
  ReconcileBindingInput,
  ReceiveBindingResultInput,
  ThreadBindingsOptions,
  ThreadCursorApplyResult,
  ThreadCursorHandlerContext,
  ThreadCursorNotification,
  ThreadCursorNotificationHandler,
  ThreadCursorReconcileResult,
  ThreadCursorReconcilerOptions,
  OfficialCompositionInputs,
  OfficialFeatureAssemblyValidation,
  OfficialFeatureDeclaration,
  OfficialHookDeclaration,
  ThreadHostAcceptInputResult,
  ThreadHostAdoptPendingInputResult,
  ThreadHostPendingInputAdoption,
  ThreadHostBaseContextPreview,
  ThreadHostBaseContextPreviewOptions,
  ThreadHostBaseContribution,
  ThreadHostCallOutcome,
  ThreadHostDeclaration,
  ThreadHostErrorCode,
  ThreadHostErrorDetails,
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
  CompositionCommitResult,
  CompositionDeclaredVersion,
  CompositionProjection,
  CompositionRevision,
  CompositionRevisionCommittedPayload,
  CompositionRevisionRolledBackPayload,
  CompositionRevisionSpec,
  CompositionRevisionStagedPayload,
  CompositionRollbackRecord,
  CompositionRollbackResult,
  CompositionStageResult,
  CompositionValidator,
  CompositionValidatorResult,
  DecisionProjection,
  DecisionRecordProjection,
  DecisionRecordResult,
  DecisionRecordedPayload,
  EventEnvelope,
  FeatureStateAdapter,
  FeatureStateCaptureInput,
  FeatureStateCaptureResult,
  FeatureStateCapturedPayload,
  FeatureStateProjection,
  FeatureStateRefProjection,
  FeatureStateRestoreEvidence,
  FeatureStateRestoreRequest,
  FeatureStateRestoreResult,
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
  HookEffectResult,
  HookEffectTarget,
  InputAcceptedPayload,
  InputConsumedPayload,
  InputReceipt,
  NewContextBlockInput,
  RecordDecisionInput,
  RecordHookEffectInput,
  RestoreFeatureStateInput,
  RuntimeAuthorityCheck,
  RuntimeBarrier,
  RuntimeBarrierContext,
  RuntimeBarrierPhase,
  RuntimeFactMeta,
  RuntimeGeneration,
  RuntimeRecoveredPayload,
  RuntimeRecoveryOptions,
  RuntimeRecoveryResult,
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
  SuccessionReopenSettlement,
  SuccessionReopenSettlementOptions,
  SuccessionReopenSettlementPlan,
  SuccessionRequestedPayload,
  Thread,
  ThreadArchivedPayload,
  ThreadDeletedPayload,
  ThreadUnarchivedPayload,
  ThreadBranchOrigin,
  ThreadBranchProjection,
  ThreadCreatedPayload,
  ThreadEventCommitBarrierContext,
  ThreadEventCommitPhase,
  ThreadEventCommitRequest,
  ThreadEventCommitResult,
  ThreadEventKind,
  ThreadEventPayloads,
  ThreadEventRejection,
  ThreadEventRejectionReason,
  ThreadEventStoreOptions,
  ThreadFactSlice,
  JsonlThreadStoreAdapterOptions,
  OpenJsonlThreadStoreOptions,
  ThreadProjectionSnapshot,
  ThreadProjectionSnapshotLoad,
  ThreadProjectionSnapshotState,
  ThreadProjectionSnapshotSuccession,
  ThreadSessionSurfaceOptions,
  ThreadStoreAdapter,
  ThreadFeatureCompositionOptions,
  ThreadHeadAdvancedPayload,
  ThreadId,
  ThreadOwnedStoreErrorCode,
  ThreadProjectionRecovery,
  ThreadProjectionRecoverySource,
  ThreadProjectionSnapshotStatus,
  ThreadRuntimeOptions,
  ToolCallProjection,
  ToolCallRunResult,
  ToolCallStartedPayload,
  ToolCallStatus,
  ToolEffectCheckpoint,
  ToolEffectRequest,
  ToolEffectResult,
  ToolOutcomeProjection,
  ToolOutcomeReconciledPayload,
  ToolReconcileEvidence,
  ToolReconcileOutcome,
  ToolReconcileRequest,
  ToolReconcileResult,
  ToolResultDeliveredPayload,
  ToolResultStoredPayload,
  ToolSideEffectAdapter,
  SessionId,
} from './core/thread-owned/index.js';

// 状态机统一内核（ADR-0021：纯函数转换求值器，新状态机一律用内核定义）
export { defineStateMachine, reduce } from './core/state-kernel/index.js';
export type {
  StateMachineDef,
  TransitionDef,
  KernelEvent,
  KernelCtx,
  KernelLifecycleEvent,
  Guard,
  GuardRejection,
  StateDef,
  ReduceResult,
} from './core/state-kernel/index.js';

// Continuation request 类型
export type {
  CallContinuationRequest,
  CheckpointContinuationRequest,
  RollbackContinuationRequest,
} from './core/continuation.js';

// Feature 类型
export type {
  AgentFeature,
  FeatureInitContext,
  FeatureContext,
  ContextInjector,
  ToolContextValue,
  FeatureStateSnapshot,
  FeatureModelControl,
  RestoreOrigin,
  RestoreContext,
  PackageInfo,
} from './core/feature.js';

// 重新导出核心功能模块
export { getPackageInfoFromSource } from './core/feature.js';
export type { FeatureManifestDefinition, FeatureManifestSettingProperty } from './core/feature.js';

// Capability 能力注册表（统一控制面）
export { CapabilityRegistry } from './core/capability.js';
export type {
  CapabilityDefinition,
  CapabilityContext,
  CapabilityInvokeResult,
  CapabilitySnapshot,
  CapabilityEntryPoint,
} from './core/capability.js';
export { preflightAssembly } from './core/feature-preflight.js';
export type {
  PreflightCheck,
  PreflightIssue,
  PreflightAssembly,
  PreflightResult,
} from './core/feature-preflight.js';
export {
  readHookDeclarations,
  validateHookDeclarations,
  validatePolicyUniqueness,
} from './core/hook-declarations.js';
export type {
  HookKind,
  GuardRole,
  HookDeclaration,
  HookDeclarations,
  HookDeclarationIssue,
  HookDeclarationIssueCode,
  PreCallStartHook,
  AgentInitiateHook,
  AgentDestroyHook,
  ContextConstructHook,
  CallStartHook,
  CallFinishHook,
  StepStartHook,
  StepFinishHook,
  ToolUseHook,
  ToolFinishedHook,
  ToolResultTransformHook,
  TurnInterruptedHook,
  TurnSettledHook,
} from './core/hook-declarations.js';
export type {
  PreCallStartContext,
  CallStartContext,
  CallFinishContext,
  StepStartContext,
  StepFinishedContext,
  StepFinishDecisionContext,
  ToolFinishedDecisionContext,
  ToolResultTransformContext,
  TurnInterruptedContext,
  TurnSettledContext,
} from './core/lifecycle.js';
export { TurnAuthority, TURN_SETTLED_HOOK_BUDGET_DEFAULT_MS } from './core/turn-authority.js';
export type { TurnAuthorityView, TurnRevocation } from './core/turn-authority.js';
export type {
  CallFinishReason,
  ExecutionStatus,
  ExecutionReason,
  ExecutionError,
  ModelRequestOutcome,
  PendingWakeup,
  CallOutcome,
} from './core/lifecycle.js';

// 通用后台接入（ADR-0031）：待唤醒工作登记 / 一次性待命 / 唤醒通知衔接
export { BackgroundAccess } from './core/background-access.js';
export type {
  WakeupDeliver,
  WakeupDeliveryEvent,
  PendingWorkHost,
  BackgroundWorkSpec,
  BackgroundWorkHandle,
  BackgroundNoticeSpec,
  BackgroundAccessOptions,
} from './core/background-access.js';
export type { MessageExecutionMeta } from './core/types.js';

export type { ModelConfig, AgentConfigFile, ThinkingEffort } from './core/config.js';
export { OPENAI_THINKING_EFFORTS, ANTHROPIC_THINKING_EFFORTS } from './core/config.js';

// 模板系统类型
export type {
  TemplateSource,
  PlaceholderContext,
  TemplateResult,
  TemplateLoaderOptions,
  CacheStats,
} from './template/types.js';

// Agent 类型
export type {
  BasicAgentConfig,
  SystemContext,
} from './agents/index.js';
