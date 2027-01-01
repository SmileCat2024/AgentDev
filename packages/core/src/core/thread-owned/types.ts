/**
 * Thread-Owned Persistence 0.3.0 Core 最小事实契约（WO-01 / WO-03 / WO-04）。
 *
 * 本模块只定义独立于 0.2.x AgentSession / WorkThread 持久化路径的最小对象模型、
 * 已提交事件包络、Session succession、Runtime generation 恢复与工具
 * 三态事件，以及 Framework Control Projection / Tool Outcome Projection
 * 读取面。持久化存储由 WO-02 承接，不接入 0.2.x 运行路径。
 */

export type ThreadId = string;
export type SessionId = string;

/** Thread 是持续工作的逻辑持久化根；控制状态由已提交前缀投影得出。 */
export interface Thread {
  readonly threadId: ThreadId;
}

/** Session 是同一 Runtime 内的模型决策阶段。 */
export interface Session {
  readonly threadId: ThreadId;
  readonly sessionId: SessionId;
}

/** Runtime generation 是运行载体生命周期事实，独立于 Session 阶段。 */
export interface RuntimeGeneration {
  readonly threadId: ThreadId;
  readonly generation: number;
}

/** 同一 Thread 任一已提交前缀至多一个有效执行权持有者。 */
export interface Authority {
  readonly threadId: ThreadId;
  readonly sessionId: SessionId;
  readonly generation: number;
}

/**
 * 输入接纳回执；由 input.accepted 事实完整校验后派生。
 *
 * 回执只证明字段来自该事实，不自行证明事实已持久化。
 */
export interface InputReceipt {
  readonly inputId: string;
  readonly threadId: ThreadId;
  /** 接纳事实在 Thread 内的位置（>= 2；1 保留给 thread.created）。 */
  readonly position: number;
  readonly eventId: string;
}

/** 分支首事实中的不可变祖先引用；与初始 head/generation 同一事实原子发布。 */
export interface ThreadBranchOrigin {
  readonly sourceThreadId: ThreadId;
  readonly sourceThrough: number;
  readonly sourcePrefixDigest: string;
}

export interface ThreadCreatedPayload {
  readonly initialSessionId: SessionId;
  readonly generation: number;
  /** 仅分支创建事实携带；普通 Thread 不带该字段，之后不得追加谱系。 */
  readonly branchOf?: ThreadBranchOrigin;
}

/**
 * 输入接纳事实：接纳时即固定正文与可选元数据，重启/接续后可直接从账本恢复，
 * 不再依赖宿主内存补齐正文。
 */
export interface InputAcceptedPayload {
  readonly inputId: string;
  readonly text: string;
  readonly metadata?: Record<string, unknown>;
  readonly turnKind?: 'user' | 'reminder' | 'resume';
}

/** 消费必须声明执行消费的 Session；提交时校验它等于当前权威 head 且阶段未冻结。 */
export interface InputConsumedPayload {
  readonly inputId: string;
  readonly sessionId: SessionId;
  /**
   * 仅 step 边界注入时填写：在哪个回合的输入（primary inputId）里被消费。
   * 主输入消费不带该字段（与旧事实完全兼容）。
   */
  readonly consumedByInputId?: string;
}

export type ThreadArchivedPayload = Record<string, never>;
export type ThreadUnarchivedPayload = Record<string, never>;
export type ThreadDeletedPayload = Record<string, never>;

export interface SuccessionRequestedPayload {
  /** Thread 内一次尝试唯一；结束后不可用新键重用。 */
  readonly successionId: string;
  readonly candidateSessionId: SessionId;
}

export interface SessionSuccessorPreparedPayload {
  readonly successionId: string;
  readonly candidateSessionId: SessionId;
}

/** 消息块正文中的工具调用：保留参数结构化值，不做字符串化。 */
export interface BlockToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: unknown;
}

export interface BlockThinkingBlock {
  readonly signature: string;
  readonly thinking: string;
}

/** 多模态引用：保留现有 Message 契约的 url/path/base64 等字段及其它附加字段。 */
export interface BlockImage {
  readonly url?: string;
  readonly path?: string;
  readonly base64?: string;
  readonly mediaType?: string;
  readonly source?: string;
  readonly [key: string]: unknown;
}

/**
 * 不可变消息块正文：覆盖现有 Message 契约的回放信息。
 *
 * `content` 保留原 JSON 结构（字符串或结构化内容），不做强转；
 * 其余字段按 JSON 值完整保存，不静默丢弃字段。
 */
export interface BlockMessage {
  readonly role: ContextBlockRole;
  readonly content: unknown;
  readonly toolCallId?: string;
  readonly toolCalls?: readonly BlockToolCall[];
  readonly reasoning?: string;
  readonly thinkingBlocks?: readonly BlockThinkingBlock[];
  readonly images?: readonly BlockImage[];
  readonly [key: string]: unknown;
}

/** 接续方案中引入的新块；来源 Session 固定为候选 Session。 */
export interface NewContextBlockInput {
  readonly blockId: string;
  readonly producer: string;
  readonly kind: ContextBlockKind;
  readonly derivedFrom: readonly string[];
  readonly message: BlockMessage;
}

/**
 * 接续编排方案。
 *
 * - `orderedBlockIds` 缺省表示整序继承当前 head 的完整有序序列；
 * - 显式 `[]` 表示空序列，与缺省语义不同；
 * - `newBlocks` 为本次接续原子引入的新块（来源 Session 为候选 Session）。
 */
export interface SuccessionArrangementPlan {
  readonly orderedBlockIds?: readonly string[];
  readonly newBlocks?: readonly NewContextBlockInput[];
}

export interface SessionSuccessorReadyPayload {
  readonly successionId: string;
  readonly candidateSessionId: SessionId;
  /** 可选：就绪确认的接续编排方案；缺省为整序继承。 */
  readonly plan?: SuccessionArrangementPlan;
}

export interface ThreadHeadAdvancedPayload {
  readonly successionId: string;
  readonly fromSessionId: SessionId;
  readonly toSessionId: SessionId;
  /** 可选：确认就绪方案摘要；缺省发布就绪已确认方案，提供时必须与就绪一致。 */
  readonly planDigest?: string;
  /** 可选：直接给出最终发布的方案；提供时必须与就绪方案一致。 */
  readonly plan?: SuccessionArrangementPlan;
}

export interface SuccessionFailedPayload {
  readonly successionId: string;
  readonly candidateSessionId: SessionId;
  readonly reason: string;
}

/** 运行载体生命周期阶段：只有崩溃/迁移/显式停止后恢复才产生新 generation。 */
export type RuntimeStatus = 'running' | 'stopped';

export interface RuntimeStoppedPayload {
  /** 被停止的当前 generation；必须等于已提交 generation。 */
  readonly generation: number;
  readonly reason: string;
}

export interface RuntimeRecoveredPayload {
  /** 调用方观察到的旧 generation；必须等于已提交 generation。 */
  readonly fromGeneration: number;
  /** 新 generation；必须等于 fromGeneration + 1。 */
  readonly generation: number;
}

/** 工具调用状态：unknown 由崩溃/换代后无结果证据的 started 派生，必须显式核对收敛。 */
export type ToolCallStatus = 'started' | 'unknown' | 'stored' | 'delivered' | 'absent';

export type ToolReconcileOutcome = 'executed' | 'absent';

export interface ToolCallStartedPayload {
  readonly callId: string;
  readonly generation: number;
  readonly sessionId: SessionId;
  readonly toolName: string;
}

export interface ToolResultStoredPayload {
  readonly callId: string;
  readonly generation: number;
  readonly sessionId: SessionId;
  readonly resultDigest: string;
}

export interface ToolResultDeliveredPayload {
  readonly callId: string;
  readonly generation: number;
  readonly sessionId: SessionId;
}

export interface ToolOutcomeReconciledPayload {
  readonly callId: string;
  readonly generation: number;
  readonly sessionId: SessionId;
  readonly outcome: ToolReconcileOutcome;
  /** outcome 为 executed 时必须是实际结果摘要；absent 时为 null。 */
  readonly resultDigest: string | null;
}

/** Binding 外部工作状态：unknown 由运行时换代后缺结果证据派生，必须显式核对。 */
export type BindingStatus = 'created' | 'unknown' | 'received' | 'delivered' | 'absent';

export type BindingReconcileOutcome = 'received' | 'absent';

/** Binding 建立事实：外部工作归属于当前 Thread，不随 Session 接续重复创建。 */
export interface BindingCreatedPayload {
  readonly bindingId: string;
  readonly capability: string;
  readonly externalId: string;
  readonly recipient: string;
  readonly sessionId: SessionId;
  readonly generation: number;
}

/** 程序已知：外部结果已进入 Thread 事实账本，不代表模型已收到。 */
export interface BindingResultReceivedPayload {
  readonly bindingId: string;
  readonly recipient: string;
  readonly resultDigest: string;
  readonly generation: number;
}

/** 模型已知：外部结果已交付给当前权威 head Session。 */
export interface BindingResultDeliveredPayload {
  readonly bindingId: string;
  readonly recipient: string;
  readonly resultDigest: string;
  readonly sessionId: SessionId;
  readonly generation: number;
}

/** 恢复/断连后的显式核对收敛事实；只能收敛读取面派生为 unknown 的 Binding。 */
export interface BindingReconciledPayload {
  readonly bindingId: string;
  readonly outcome: BindingReconcileOutcome;
  readonly resultDigest: string | null;
  readonly reconcileRef: string;
  readonly sessionId: SessionId;
  readonly generation: number;
}

/** Feature 状态版本来源：捕获/恢复时的 Session 与 Runtime generation。 */
export interface FeatureStateSource {
  readonly sessionId: SessionId;
  readonly generation: number;
}

/** Feature State View 状态：只有 live/restored 暴露有效版本，其余状态不伪装为连续。 */
export type FeatureStateViewStatus =
  | 'live'
  | 'restored'
  | 'unproven'
  | 'stateless'
  | 'migration_failed';

export type FeatureStateRestoreStatus = Exclude<FeatureStateViewStatus, 'live'>;

/** 决策对 Feature 状态版本的回指（版本链由 Feature 自己解释，Core 只存关系）。 */
export interface FeatureStateVersionRef {
  readonly featureId: string;
  readonly scope: string;
  readonly version: number;
}

/**
 * Feature 状态捕获事实：Core 只保存身份、范围、版本、父版本、来源与值快照，
 * 不解释 Feature 私有字段。`snapshot` 在提交时深拷贝并冻结。
 */
export interface FeatureStateCapturedPayload {
  readonly featureId: string;
  readonly scope: string;
  readonly version: number;
  readonly parentVersion: number | null;
  /** 捕获该版本的 Runtime 身份，同时承担世代/会话 fence。 */
  readonly source: FeatureStateSource;
  /** 版本创建/恢复语义原因。 */
  readonly restoreReason: string;
  readonly snapshot: unknown;
}

/**
 * Feature 状态恢复事实：携带来源与原因，按显式证据区分 restored / unproven /
 * stateless / migration_failed。后三者不把版本暴露为连续视图。
 */
export interface FeatureStateRestoredPayload {
  readonly featureId: string;
  readonly scope: string;
  /** 尝试恢复的版本；stateless 时为 null。 */
  readonly version: number | null;
  /** 被恢复版本的来源；缺少或与版本不符时不得恢复为连续，stateless 时为 null。 */
  readonly source: FeatureStateSource | null;
  readonly restoreReason: string;
  readonly status: FeatureStateRestoreStatus;
  /** 降级/失败/无状态说明；restored 时为 null。 */
  readonly detail: string | null;
  /** 执行恢复动作的 Runtime 身份（世代/会话 fence）。 */
  readonly sessionId: SessionId;
  readonly generation: number;
}

export interface CompositionDeclaredVersion {
  readonly name: string;
  readonly version: string;
}

/** 模型可见 AX surface 条目：工具名、描述、参数 schema 与返回契约。 */
export interface AxSurfaceEntry {
  readonly name: string;
  readonly description: string;
  readonly parameters: unknown;
  readonly returnContract: unknown;
}

/**
 * 装配的显式状态声明：stateful 列出同时实现 captureState 与 restoreState 的 Feature 名，
 * stateless 表示装配中没有任何有状态 Feature。旧事件缺失该字段仍可读，
 * 但缺失不构成无状态证明。
 */
export interface CompositionStateDeclaration {
  readonly kind: 'stateful' | 'stateless';
  readonly statefulFeatures: readonly string[];
}

/** 装配身份四维：声明/包版本、实现身份、有效行为身份、AX surface。 */
export interface CompositionRevisionSpec {
  readonly declaredVersions: readonly CompositionDeclaredVersion[];
  readonly implementationIdentity: string;
  readonly behaviorIdentity: string;
  readonly axSurface: readonly AxSurfaceEntry[];
  readonly stateDeclaration?: CompositionStateDeclaration;
}

export interface CompositionRevision extends CompositionRevisionSpec {
  readonly revision: number;
  readonly digest: string;
}

/** 热重载候选装配；提交前不是有效装配。 */
export interface CompositionRevisionStagedPayload extends CompositionRevision {
  readonly sessionId: SessionId;
  readonly generation: number;
}

/** 有效装配 revision 提交事实；首次提交是 revision 1 引导，之后只能提交匹配候选。 */
export interface CompositionRevisionCommittedPayload extends CompositionRevision {
  readonly sessionId: SessionId;
  readonly generation: number;
}

/** 候选校验失败或显式回退：清空候选，有效 revision 不变。 */
export interface CompositionRevisionRolledBackPayload {
  readonly revision: number;
  readonly digest: string;
  readonly reason: string;
  readonly sessionId: SessionId;
  readonly generation: number;
}

/** 消息块逻辑类型：只表达框架关系，不泄漏供应商消息格式。 */
export type ContextBlockKind = string;

export type ContextBlockRole = 'system' | 'user' | 'assistant' | 'tool';

/**
 * Thread 范围内稳定的不可变上下文贡献。
 *
 * 一个 blockId 绑定一份不可变消息正文；来源 Session、生产者、类型与直接来源
 * 一次固定。`derivedFrom` 只允许引用同 Thread 内更早提交的 block。
 * 全局退役编辑语义已移除：Session 之间通过编排选择、省略或替换块。
 */
export interface ContextBlock {
  readonly blockId: string;
  readonly threadId: ThreadId;
  readonly sourceSessionId: SessionId;
  readonly producer: string;
  readonly kind: ContextBlockKind;
  readonly derivedFrom: readonly string[];
  readonly message: BlockMessage;
}

/** 提交新的消息块并追加到当前 Session 的有序引用尾部。 */
export interface BlockCommittedPayload {
  readonly blockId: string;
  readonly sourceSessionId: SessionId;
  readonly producer: string;
  readonly kind: ContextBlockKind;
  readonly derivedFrom: readonly string[];
  readonly message: BlockMessage;
}

/**
 * 当前 head Session 追加引用一个本 Thread 已提交的不可变块。
 * 不创建新块、不改变来源 Session，也不改写前一代 Session 的有序引用。
 */
export interface BlockAppendedPayload {
  readonly blockId: string;
  readonly sessionId: SessionId;
}

/** 全部已提交块与当前 head Session 有序 surface 的读取面。 */
export interface ContextBlockProjection {
  readonly threadId: ThreadId;
  readonly through: number;
  readonly blocks: readonly ContextBlock[];
  readonly surface: readonly ContextBlock[];
}

/** Session surface 条目：顺序、逻辑 role 与不可变消息正文。 */
export interface SessionContextSurfaceEntry {
  readonly blockId: string;
  readonly role: ContextBlockRole;
  readonly kind: ContextBlockKind;
  readonly sourceSessionId: SessionId;
  readonly producer: string;
  readonly derivedFrom: readonly string[];
  readonly message: BlockMessage;
}

/** 某个前缀处指定或 head Session 的有序 surface；不独立持久化。 */
export interface SessionContextSurface {
  readonly threadId: ThreadId;
  readonly sessionId: SessionId;
  readonly prefix: number;
  readonly orderedBlockIds: readonly string[];
  readonly entries: readonly SessionContextSurfaceEntry[];
}

/** 无 featureStateRefs 决策的显式无状态证明；必须由有效装配声明验证。 */
export interface DecisionStatelessEvidence {
  readonly kind: 'stateless-assembly';
}

/** 模型决策事实：回指 Thread（事件归属）、Session、Runtime generation、有效 revision 与账本前缀。 */
export interface DecisionRecordedPayload {
  readonly decisionId: string;
  readonly sessionId: SessionId;
  readonly generation: number;
  readonly compositionRevision: number;
  readonly featureStateRefs: readonly FeatureStateVersionRef[];
  /** 空 refs 时的显式无状态装配证据；非空 refs 的旧/普通决策省略该字段。 */
  readonly featureStateEvidence?: DecisionStatelessEvidence;
  /** 提交决策时的账本长度；消息块可见集合由该前缀重建，不记录 block ID 列表。 */
  readonly contextPrefix: number;
}

/** 影响行为的 Hook 结果类别；纯观察 Hook 不进入核心事实账本。 */
export type HookBehaviorEffect = 'allow' | 'deny' | 'rewrite' | 'error' | 'retry';
export type HookEffectKind = HookBehaviorEffect | 'observe';

export interface HookEffectTarget {
  readonly kind: 'decision' | 'tool-call';
  readonly id: string;
}

/** 影响行为的 Hook 结果事实：必须关联具体决策或工具调用。 */
export interface HookEffectRecordedPayload {
  readonly hookName: string;
  readonly effect: HookBehaviorEffect;
  readonly target: HookEffectTarget;
  readonly compositionRevision: number;
  readonly detail: unknown;
  readonly sessionId: SessionId;
  readonly generation: number;
}

export interface ThreadEventPayloads {
  readonly 'thread.created': ThreadCreatedPayload;
  readonly 'input.accepted': InputAcceptedPayload;
  readonly 'input.consumed': InputConsumedPayload;
  readonly 'succession.requested': SuccessionRequestedPayload;
  readonly 'session.successor.prepared': SessionSuccessorPreparedPayload;
  readonly 'session.successor.ready': SessionSuccessorReadyPayload;
  readonly 'thread.head.advanced': ThreadHeadAdvancedPayload;
  readonly 'succession.failed': SuccessionFailedPayload;
  readonly 'runtime.stopped': RuntimeStoppedPayload;
  readonly 'runtime.recovered': RuntimeRecoveredPayload;
  readonly 'tool.call.started': ToolCallStartedPayload;
  readonly 'tool.result.stored': ToolResultStoredPayload;
  readonly 'tool.result.delivered': ToolResultDeliveredPayload;
  readonly 'tool.outcome.reconciled': ToolOutcomeReconciledPayload;
  readonly 'binding.created': BindingCreatedPayload;
  readonly 'binding.result.received': BindingResultReceivedPayload;
  readonly 'binding.result.delivered': BindingResultDeliveredPayload;
  readonly 'binding.reconciled': BindingReconciledPayload;
  readonly 'feature.state.captured': FeatureStateCapturedPayload;
  readonly 'feature.state.restored': FeatureStateRestoredPayload;
  readonly 'composition.revision.staged': CompositionRevisionStagedPayload;
  readonly 'composition.revision.committed': CompositionRevisionCommittedPayload;
  readonly 'composition.revision.rolled_back': CompositionRevisionRolledBackPayload;
  readonly 'decision.recorded': DecisionRecordedPayload;
  readonly 'hook.effect.recorded': HookEffectRecordedPayload;
  readonly 'block.committed': BlockCommittedPayload;
  readonly 'block.appended': BlockAppendedPayload;
  readonly 'thread.archived': ThreadArchivedPayload;
  readonly 'thread.unarchived': ThreadUnarchivedPayload;
  readonly 'thread.deleted': ThreadDeletedPayload;
}

export type ThreadEventKind = keyof ThreadEventPayloads;

/**
 * 已提交事实包络。
 *
 * - `threadId` 决定 Thread 归属；
 * - `position` 在同一 Thread 内从 1 起连续递增；
 * - `idempotencyKey` 在同一 Thread 内唯一，重复键不得制造第二份事实；
 * - `eventId` 在同一 Thread 内唯一；重复键回放返回首次已提交事实。
 */
export type EventEnvelope = {
  readonly threadId: ThreadId;
  readonly position: number;
  readonly eventId: string;
  readonly idempotencyKey: string;
  readonly cause: string;
} & {
  [K in ThreadEventKind]: {
    readonly kind: K;
    readonly payload: ThreadEventPayloads[K];
  };
}[ThreadEventKind];

/**
 * 提交请求。`expectedPosition` 是调用方看到的下一提交位置（1 起），
 * 不参与幂等内容比较；`eventId` 同样不属于幂等内容。
 */
export type ThreadEventCommitRequest = {
  readonly threadId: ThreadId;
  readonly expectedPosition: number;
  readonly idempotencyKey: string;
  readonly eventId: string;
  readonly cause: string;
  /**
   * 可选世代 fence：调用方声称的当前 Runtime generation。
   * 提供时必须等于已提交 generation，否则以 `stale_generation` 拒绝，
   * 旧代请求不追加任何事实。`ThreadRuntime` 的所有调用都会填充该字段。
   */
  readonly expectedGeneration?: number;
} & {
  [K in ThreadEventKind]: {
    readonly kind: K;
    readonly payload: ThreadEventPayloads[K];
  };
}[ThreadEventKind];

/**
 * Framework Control Projection：同一已提交事实前缀的确定性读取面。
 *
 * 该对象是只读派生值，不是第二份事实；写入只能通过已提交事件前缀。
 */
export type SuccessionPhase = 'preparing' | 'prepared' | 'ready';

/** 进行中的接续候选（未提交，不构成权威 head）。 */
export interface SuccessionProjection {
  readonly successionId: string;
  readonly candidateSessionId: SessionId;
  readonly phase: SuccessionPhase;
}

export interface FrameworkControlProjection {
  readonly threadId: ThreadId;
  /** 已折叠的最后一个已提交位置；等于已提交事实数量。 */
  readonly through: number;
  /** 当前权威 head Session；接续进行中保持旧 head，归档后保留为历史值。 */
  readonly headSessionId: SessionId;
  /** 当前有效执行权持有者；接续冻结、运行时停止或归档后为 null。 */
  readonly authority: Authority | null;
  /** 尚未消费的已接纳输入 ID，按接纳顺序排列。 */
  readonly pendingInputIds: readonly string[];
  readonly archived: boolean;
  /** 审计软删终态；删除后拒绝一切追加事实且不可取消归档复活。 */
  readonly deleted: boolean;
  /** 接续进行中冻结旧 head 的新决策（包括消费输入）；提交或失败后解除。 */
  readonly headFrozen: boolean;
  /** 当前进行中的接续候选；无或已收口时为 null。 */
  readonly succession: SuccessionProjection | null;
  /** 已退位的旧 head Session，按退位顺序排列；不得再被复活为 head 或候选。 */
  readonly historicalSessionIds: readonly SessionId[];
  /** 当前 Runtime generation；只在 runtime.recovered 后递增，正常接续不改变。 */
  readonly runtimeGeneration: number;
  /** 运行载体阶段；stopped 时撤销执行权，旧代请求被拒绝，直到恢复出新一代。 */
  readonly runtimeStatus: RuntimeStatus;
}

/** 单次工具调用在读取面上的状态；unknown 必须由能力方核对后显式收敛。 */
export interface ToolCallProjection {
  readonly callId: string;
  readonly toolName: string;
  readonly sessionId: SessionId;
  /** 开始该调用的 Runtime generation。 */
  readonly generation: number;
  readonly status: ToolCallStatus;
  readonly resultDigest: string | null;
}

/** 工具三态读取面：完全由已提交事实前缀重建，不缓存为第二真相。 */
export interface ToolOutcomeProjection {
  readonly threadId: ThreadId;
  readonly through: number;
  readonly runtimeGeneration: number;
  readonly runtimeStatus: RuntimeStatus;
  readonly calls: readonly ToolCallProjection[];
}

/** Binding 读取面：区分程序已知（结果已入账）与模型已知（已交付 head）。 */
export interface BindingProjection {
  readonly bindingId: string;
  readonly capability: string;
  readonly externalId: string;
  readonly recipient: string;
  readonly status: BindingStatus;
  readonly createdSessionId: SessionId;
  readonly createdGeneration: number;
  readonly programKnowsResult: boolean;
  readonly modelKnowsResult: boolean;
  readonly resultDigest: string | null;
  readonly resultEventId: string | null;
  readonly deliveredSessionId: SessionId | null;
  readonly deliveredGeneration: number | null;
  readonly deliveryEventId: string | null;
  readonly reconcileOutcome: BindingReconcileOutcome | null;
  readonly reconcileRef: string | null;
  readonly reconcileEventId: string | null;
}

/** Thread 内全部 Binding 读取面；pendingReconciliationIds 由已提交前缀派生。 */
export interface BindingsProjection {
  readonly threadId: ThreadId;
  readonly through: number;
  readonly bindings: readonly BindingProjection[];
  readonly pendingReconciliationIds: readonly string[];
}

/** 分支谱系读取面：只引用不可变祖先前缀，不共享可变 head / Inbox / 状态 / 执行权。 */
export interface ThreadBranchProjection {
  readonly threadId: ThreadId;
  readonly through: number;
  readonly isBranch: boolean;
  readonly sourceThreadId: ThreadId | null;
  readonly sourceThrough: number | null;
  readonly sourcePrefixDigest: string | null;
}

/** 已提交事实的游标切片：按最后确认位置重新读取，用于断线对账。 */
export interface ThreadFactSlice {
  readonly threadId: ThreadId;
  readonly cursor: number;
  readonly through: number;
  readonly facts: readonly EventEnvelope[];
}

/** FeatureStateVersion 读取面：值快照按读取克隆，不暴露可变引用。 */
export interface FeatureStateVersionProjection {
  readonly featureId: string;
  readonly scope: string;
  readonly version: number;
  readonly parentVersion: number | null;
  readonly source: FeatureStateSource;
  readonly restoreReason: string;
  readonly snapshot: unknown;
}

/** 当前 Feature State View：只有 live/restored 提供版本与来源回指。 */
export interface FeatureStateView {
  readonly featureId: string;
  readonly scope: string;
  readonly status: FeatureStateViewStatus;
  readonly version: number | null;
  readonly source: FeatureStateSource | null;
  readonly reason: string;
  readonly detail: string | null;
}

export interface FeatureStateProjection {
  readonly threadId: ThreadId;
  readonly through: number;
  readonly versions: readonly FeatureStateVersionProjection[];
  readonly views: readonly FeatureStateView[];
}

export interface CompositionRollbackRecord {
  readonly revision: number;
  readonly digest: string;
  readonly reason: string;
}

/** 装配读取面：有效 revision 与候选分开，历史通过 revisions 保留。 */
export interface CompositionProjection {
  readonly threadId: ThreadId;
  readonly through: number;
  readonly effectiveRevision: CompositionRevision | null;
  readonly candidateRevision: CompositionRevision | null;
  readonly revisions: readonly CompositionRevision[];
  readonly rollbacks: readonly CompositionRollbackRecord[];
}

export interface FeatureStateRefProjection extends FeatureStateVersionRef {
  readonly source: FeatureStateSource;
}

/** 决策读取面：解析并回指当时生效的 CompositionRevision 与状态版本来源。 */
export interface DecisionRecordProjection {
  readonly decisionId: string;
  readonly eventId: string;
  readonly sessionId: SessionId;
  readonly generation: number;
  readonly compositionRevision: number;
  readonly composition: CompositionRevision;
  readonly featureStateRefs: readonly FeatureStateRefProjection[];
  /** 显式无状态装配证据；普通连续状态决策省略该字段。 */
  readonly featureStateEvidence?: DecisionStatelessEvidence;
  /** 决策时账本前缀长度；可用 rebuildSurface/ledger 前缀重建当时可见 block。 */
  readonly contextPrefix: number;
}

export interface DecisionProjection {
  readonly threadId: ThreadId;
  readonly through: number;
  readonly decisions: readonly DecisionRecordProjection[];
}

export interface HookEffectRecordProjection {
  readonly eventId: string;
  readonly hookName: string;
  readonly effect: HookBehaviorEffect;
  readonly target: HookEffectTarget;
  readonly compositionRevision: number;
  readonly detail: unknown;
  readonly sessionId: SessionId;
  readonly generation: number;
}

export interface HookEffectProjection {
  readonly threadId: ThreadId;
  readonly through: number;
  readonly effects: readonly HookEffectRecordProjection[];
}

export type ThreadEventRejectionReason =
  | 'missing_thread'
  | 'thread_mismatch'
  | 'thread_already_exists'
  | 'out_of_order'
  | 'idempotency_conflict'
  | 'thread_archived'
  | 'thread_not_archived'
  | 'thread_deleted'
  | 'invalid_event'
  | 'input_conflict'
  | 'input_not_pending'
  | 'succession_active'
  | 'succession_not_active'
  | 'succession_mismatch'
  | 'succession_phase_conflict'
  | 'succession_not_ready'
  | 'succession_id_conflict'
  | 'session_not_authority'
  | 'session_history_conflict'
  | 'stale_generation'
  | 'runtime_not_running'
  | 'runtime_phase_conflict'
  | 'runtime_generation_conflict'
  | 'tool_call_conflict'
  | 'tool_call_not_found'
  | 'tool_state_conflict'
  | 'binding_conflict'
  | 'binding_external_conflict'
  | 'binding_not_found'
  | 'binding_state_conflict'
  | 'binding_recipient_mismatch'
  | 'feature_state_not_found'
  | 'feature_state_conflict'
  | 'feature_state_scope_mismatch'
  | 'feature_state_source_missing'
  | 'feature_state_parent_missing'
  | 'feature_state_view_unavailable'
  | 'composition_revision_not_ready'
  | 'composition_revision_conflict'
  | 'composition_revision_mismatch'
  | 'composition_candidate_active'
  | 'composition_candidate_not_staged'
  | 'composition_candidate_mismatch'
  | 'decision_conflict'
  | 'decision_context_prefix_mismatch'
  | 'hook_target_not_found'
  | 'block_conflict'
  | 'block_not_found'
  | 'block_source_missing'
  | 'block_tool_structure_invalid'
  | 'succession_plan_conflict';

export interface ThreadEventRejection {
  readonly status: 'rejected';
  readonly reason: ThreadEventRejectionReason;
  readonly message: string;
}

export type ThreadEventCommitResult =
  | {
      readonly status: 'committed';
      readonly fact: EventEnvelope;
      readonly projection: FrameworkControlProjection;
    }
  | {
      readonly status: 'duplicate';
      readonly fact: EventEnvelope;
      readonly projection: FrameworkControlProjection;
    }
  | ThreadEventRejection;

export type CommittedPrefixValidation =
  | {
      readonly valid: true;
      readonly threadId: ThreadId;
      readonly projection: FrameworkControlProjection;
    }
  | {
      readonly valid: false;
      readonly reason: ThreadEventRejectionReason;
      readonly message: string;
    };
