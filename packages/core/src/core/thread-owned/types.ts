/**
 * Thread-Owned Persistence 0.3.0 Core 最小事实契约（WO-01 / WO-03 / WO-04）。
 *
 * 本模块只定义独立于旧 AgentSession / WorkThread 的最小对象模型、
 * 已提交事件包络、Session succession、Runtime generation 恢复与工具
 * 三态事件，以及 Framework Control Projection / Tool Outcome Projection
 * 读取面。持久化存储由 WO-02 承接，不改写旧运行路径。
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

export interface ThreadCreatedPayload {
  readonly initialSessionId: SessionId;
  readonly generation: number;
}

export interface InputAcceptedPayload {
  readonly inputId: string;
}

/** 消费必须声明执行消费的 Session；提交时校验它等于当前权威 head 且阶段未冻结。 */
export interface InputConsumedPayload {
  readonly inputId: string;
  readonly sessionId: SessionId;
}

export type ThreadArchivedPayload = Record<string, never>;

export interface SuccessionRequestedPayload {
  /** Thread 内一次尝试唯一；结束后不可用新键重用。 */
  readonly successionId: string;
  readonly candidateSessionId: SessionId;
}

export interface SessionSuccessorPreparedPayload {
  readonly successionId: string;
  readonly candidateSessionId: SessionId;
}

export interface SessionSuccessorReadyPayload {
  readonly successionId: string;
  readonly candidateSessionId: SessionId;
}

export interface ThreadHeadAdvancedPayload {
  readonly successionId: string;
  readonly fromSessionId: SessionId;
  readonly toSessionId: SessionId;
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
  readonly 'thread.archived': ThreadArchivedPayload;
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

export type ThreadEventRejectionReason =
  | 'missing_thread'
  | 'thread_mismatch'
  | 'thread_already_exists'
  | 'out_of_order'
  | 'idempotency_conflict'
  | 'thread_archived'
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
  | 'tool_state_conflict';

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
