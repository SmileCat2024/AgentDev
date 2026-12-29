/**
 * Thread-Owned Persistence 0.3.0 Binding 接口（WO-06）。
 *
 * Binding 表示归属于 Thread 的外部工作：它记录 capability、外部 ID、接收者和
 * 结果交付/核对引用，不随 Session 接续重复创建。读取面区分：
 * - 程序已知（`binding.result.received`）：外部结果已进入 Thread 事实账本；
 * - 模型已知（`binding.result.delivered`）：结果已交付给当前权威 head Session。
 *
 * 运行时停止或 generation 变化后，尚未收到结果的 Binding 在读取面派生为
 * `unknown`，只能通过 `binding.reconciled` 显式核对收敛，不自动成功、失败或重做。
 * 读取面始终从已提交事实前缀重建，不写入投影快照缓存。
 */

import { ThreadOwnedValidationError, resolveBindingStatus, scanCommittedPrefix } from './contract.js';
import type { ThreadEventFoldState } from './contract.js';
import type { RuntimeFactMeta } from './runtime.js';
import type { ThreadEventStore } from './store.js';
import type {
  BindingProjection,
  BindingReconcileOutcome,
  BindingsProjection,
  EventEnvelope,
  FrameworkControlProjection,
  SessionId,
  ThreadEventCommitRequest,
  ThreadEventRejection,
  ThreadEventRejectionReason,
  ThreadId,
} from './types.js';

function rejected(reason: ThreadEventRejectionReason, message: string): ThreadEventRejection {
  return { status: 'rejected', reason, message };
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

/** Binding 读取面：从已提交事实前缀重建，待核对列表由 unknown 派生。 */
export function projectBindings(prefix: readonly EventEnvelope[]): BindingsProjection {
  const { state, threadId } = scanState(prefix);
  const bindings: BindingProjection[] = [];
  const pendingReconciliationIds: string[] = [];
  for (const binding of state.bindings.values()) {
    const status = resolveBindingStatus(state, binding);
    if (status === 'unknown') {
      pendingReconciliationIds.push(binding.bindingId);
    }
    bindings.push(
      Object.freeze({
        bindingId: binding.bindingId,
        capability: binding.capability,
        externalId: binding.externalId,
        recipient: binding.recipient,
        status,
        createdSessionId: binding.createdSessionId,
        createdGeneration: binding.createdGeneration,
        programKnowsResult: status === 'received' || status === 'delivered',
        modelKnowsResult: status === 'delivered',
        resultDigest: binding.resultDigest,
        resultEventId: binding.resultEventId,
        deliveredSessionId: binding.deliveredSessionId,
        deliveredGeneration: binding.deliveredGeneration,
        deliveryEventId: binding.deliveryEventId,
        reconcileOutcome: binding.reconcileOutcome,
        reconcileRef: binding.reconcileRef,
        reconcileEventId: binding.reconcileEventId,
      }),
    );
  }
  return Object.freeze({
    threadId,
    through: prefix.length,
    bindings: Object.freeze(bindings),
    pendingReconciliationIds: Object.freeze(pendingReconciliationIds),
  });
}

export interface ThreadBindingsOptions {
  readonly store: ThreadEventStore;
  readonly threadId: ThreadId;
  readonly sessionId: SessionId;
  readonly generation: number;
}

export interface CreateBindingInput {
  readonly bindingId: string;
  readonly capability: string;
  readonly externalId: string;
  readonly recipient: string;
}

export type BindingCreateResult =
  | {
      readonly status: 'created' | 'duplicate';
      readonly fact: EventEnvelope;
      readonly binding: BindingProjection;
      readonly projection: BindingsProjection;
    }
  | ThreadEventRejection;

export interface ReceiveBindingResultInput {
  readonly bindingId: string;
  readonly recipient: string;
  readonly resultDigest: string;
}

export type BindingReceiveResult =
  | {
      readonly status: 'received' | 'duplicate';
      readonly fact: EventEnvelope;
      readonly binding: BindingProjection;
      readonly projection: BindingsProjection;
    }
  | ThreadEventRejection;

export interface DeliverBindingResultInput {
  readonly bindingId: string;
  readonly recipient: string;
  readonly resultDigest: string;
}

export type BindingDeliverResult =
  | {
      readonly status: 'delivered' | 'duplicate';
      readonly fact: EventEnvelope;
      readonly binding: BindingProjection;
      readonly projection: BindingsProjection;
    }
  | ThreadEventRejection;

export type ReconcileBindingInput =
  | {
      readonly bindingId: string;
      readonly reconcileRef: string;
      readonly outcome: 'received';
      readonly resultDigest: string;
    }
  | {
      readonly bindingId: string;
      readonly reconcileRef: string;
      readonly outcome: 'absent';
    };

export type BindingReconcileResult =
  | {
      readonly status: 'reconciled' | 'duplicate';
      readonly fact: EventEnvelope;
      readonly binding: BindingProjection;
      readonly projection: BindingsProjection;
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

function checkRuntimeGeneration(
  projection: FrameworkControlProjection,
  generation: number,
): ThreadEventRejection | null {
  if (projection.deleted) {
    return rejected('thread_deleted', `thread "${projection.threadId}" is deleted`);
  }
  if (projection.archived) {
    return rejected('thread_archived', `thread "${projection.threadId}" is archived`);
  }
  if (projection.runtimeGeneration !== generation) {
    return rejected(
      'stale_generation',
      `runtime generation ${generation} is not the current runtime generation ${projection.runtimeGeneration}`,
    );
  }
  if (projection.runtimeStatus !== 'running') {
    return rejected('runtime_not_running', `thread "${projection.threadId}" runtime is stopped`);
  }
  return null;
}

/**
 * 绑定 (Thread, Session, Runtime generation) 的 Binding 可调用控制器。
 * 创建、交付与核对都要求当前权威 head；外部结果接收只要求运行中与当前 generation，
 * 因此接续冻结期/交接期间程序仍可记录外部结果，但模型交付必须由当前 head 完成。
 */
export class ThreadBindings {
  readonly store: ThreadEventStore;
  readonly threadId: ThreadId;
  readonly sessionId: SessionId;
  readonly generation: number;

  constructor(options: ThreadBindingsOptions) {
    this.store = options.store;
    this.threadId = options.threadId;
    this.sessionId = options.sessionId;
    this.generation = options.generation;
  }

  async bindings(): Promise<BindingsProjection> {
    return projectBindings(await this.store.readCommittedPrefix(this.threadId));
  }

  /** 建立归属于当前 Thread 的外部工作 Binding；同一外部身份不会重复创建。 */
  async createBinding(
    input: CreateBindingInput,
    meta: RuntimeFactMeta,
  ): Promise<BindingCreateResult> {
    const bindingId = input.bindingId;
    const capability = input.capability;
    const externalId = input.externalId;
    const recipient = input.recipient;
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
      kind: 'binding.created',
      payload: {
        bindingId,
        capability,
        externalId,
        recipient,
        sessionId: this.sessionId,
        generation: this.generation,
      },
    } as ThreadEventCommitRequest);
    if (result.status === 'rejected') return result;
    return this.describeCommit(result, prefix, bindingId, 'created');
  }

  /** 记录程序已知的外部结果；接续交接期间也允许接收，模型交付另行验证。 */
  async receiveResult(
    input: ReceiveBindingResultInput,
    meta: RuntimeFactMeta,
  ): Promise<BindingReceiveResult> {
    const bindingId = input.bindingId;
    const recipient = input.recipient;
    const resultDigest = input.resultDigest;
    const loaded = await this.loadRunningGeneration();
    if (!loaded.ok) return loaded.rejection;
    const { prefix } = loaded;
    const result = await this.store.commit({
      threadId: this.threadId,
      expectedPosition: prefix.length + 1,
      expectedGeneration: this.generation,
      idempotencyKey: meta.idempotencyKey,
      eventId: meta.eventId,
      cause: meta.cause,
      kind: 'binding.result.received',
      payload: {
        bindingId,
        recipient,
        resultDigest,
        generation: this.generation,
      },
    } as ThreadEventCommitRequest);
    if (result.status === 'rejected') return result;
    return this.describeCommit(result, prefix, bindingId, 'received');
  }

  /** 交付模型已知的外部结果；要求当前权威 head 且存在匹配的程序已知结果。 */
  async deliverResult(
    input: DeliverBindingResultInput,
    meta: RuntimeFactMeta,
  ): Promise<BindingDeliverResult> {
    const bindingId = input.bindingId;
    const recipient = input.recipient;
    const resultDigest = input.resultDigest;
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
      kind: 'binding.result.delivered',
      payload: {
        bindingId,
        recipient,
        resultDigest,
        sessionId: this.sessionId,
        generation: this.generation,
      },
    } as ThreadEventCommitRequest);
    if (result.status === 'rejected') return result;
    return this.describeCommit(result, prefix, bindingId, 'delivered');
  }

  /** 核对并显式收敛 unknown Binding；不自动重做或把缺证据结果伪装为成功。 */
  async reconcileBinding(
    input: ReconcileBindingInput,
    meta: RuntimeFactMeta,
  ): Promise<BindingReconcileResult> {
    const bindingId = input.bindingId;
    const reconcileRef = input.reconcileRef;
    let outcome: BindingReconcileOutcome;
    let resultDigest: string | null;
    if (input.outcome === 'received') {
      outcome = 'received';
      resultDigest = input.resultDigest;
    } else {
      outcome = 'absent';
      resultDigest = null;
    }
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
      kind: 'binding.reconciled',
      payload: {
        bindingId,
        outcome,
        resultDigest,
        reconcileRef,
        sessionId: this.sessionId,
        generation: this.generation,
      },
    } as ThreadEventCommitRequest);
    if (result.status === 'rejected') return result;
    return this.describeCommit(result, prefix, bindingId, 'reconciled');
  }

  private describeCommit<S extends 'created' | 'received' | 'delivered' | 'reconciled'>(
    result: Exclude<Awaited<ReturnType<ThreadEventStore['commit']>>, ThreadEventRejection>,
    prefix: readonly EventEnvelope[],
    bindingId: string,
    status: S,
  ): {
    readonly status: S | 'duplicate';
    readonly fact: EventEnvelope;
    readonly binding: BindingProjection;
    readonly projection: BindingsProjection;
  } {
    const nextPrefix = result.status === 'committed' ? [...prefix, result.fact] : prefix;
    const projection = projectBindings(nextPrefix);
    const binding = projection.bindings.find((candidate) => candidate.bindingId === bindingId);
    if (!binding) {
      throw new ThreadOwnedValidationError(
        'invalid_event',
        `binding "${bindingId}" is missing from the committed projection`,
      );
    }
    return {
      status: result.status === 'committed' ? status : 'duplicate',
      fact: result.fact,
      binding,
      projection,
    };
  }

  private async loadAuthorized(): Promise<
    | {
        readonly ok: true;
        readonly prefix: readonly EventEnvelope[];
        readonly state: ThreadEventFoldState;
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
    return { ok: true, prefix, state: scan.state };
  }

  private async loadRunningGeneration(): Promise<
    | {
        readonly ok: true;
        readonly prefix: readonly EventEnvelope[];
        readonly state: ThreadEventFoldState;
      }
    | { readonly ok: false; readonly rejection: ThreadEventRejection }
  > {
    const prefix = await this.store.readCommittedPrefix(this.threadId);
    const scan = scanCommittedPrefix(prefix);
    if (!scan.ok) {
      return { ok: false, rejection: rejected(scan.reason, scan.message) };
    }
    const rejection = checkRuntimeGeneration(scan.projection, this.generation);
    if (rejection !== null) {
      return { ok: false, rejection };
    }
    return { ok: true, prefix, state: scan.state };
  }
}
