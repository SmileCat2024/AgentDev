/**
 * Thread-Owned Persistence 0.3.0 Core 最小事实契约（WO-01）。
 *
 * 本模块只定义独立于旧 AgentSession / WorkThread 的最小对象模型、
 * 已提交事件包络与 Framework Control Projection 读取面。它不实现持久化
 * 存储（WO-02），也不改写旧运行路径。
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

export interface SessionHeadCommittedPayload {
  readonly sessionId: SessionId;
}

export interface InputAcceptedPayload {
  readonly inputId: string;
}

export interface InputConsumedPayload {
  readonly inputId: string;
}

export type ThreadArchivedPayload = Record<string, never>;

export interface ThreadEventPayloads {
  readonly 'thread.created': ThreadCreatedPayload;
  readonly 'session.head.committed': SessionHeadCommittedPayload;
  readonly 'input.accepted': InputAcceptedPayload;
  readonly 'input.consumed': InputConsumedPayload;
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
export interface FrameworkControlProjection {
  readonly threadId: ThreadId;
  /** 已折叠的最后一个已提交位置；等于已提交事实数量。 */
  readonly through: number;
  /** 当前权威 head Session；归档后保留为历史值。 */
  readonly headSessionId: SessionId;
  /** 当前有效执行权持有者；归档后为 null。 */
  readonly authority: Authority | null;
  /** 尚未消费的已接纳输入 ID，按接纳顺序排列。 */
  readonly pendingInputIds: readonly string[];
  readonly archived: boolean;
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
  | 'input_not_pending';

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
