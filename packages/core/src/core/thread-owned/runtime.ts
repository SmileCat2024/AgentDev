/**
 * Thread-Owned Persistence 0.3.0 Runtime 恢复与工具三态接口（WO-04）。
 *
 * 这一层把 WO-04 的契约落成真实可调用的接口：
 * - `recoverThreadRuntime`：观察旧 generation 后原子提交 `runtime.recovered`，
 *   生成新一代并保留 Thread / 当前 Session / Inbox / 接续候选；竞争恢复只有一个
 *   胜者，旧代或重复恢复请求以 `stale_generation` 拒绝。
 * - `ThreadRuntime`：绑定 (threadId, sessionId, generation) 的运行时代理，所有
 *   写请求都带 `expectedGeneration` fence 与 payload generation，因此旧代不能
 *   消费输入、推进接续、执行/存储/交付工具结果或停止运行时。
 * - 工具三态：`tool.call.started`（执行开始证据）、`tool.result.stored`（外部
 *   结果已持久化证据）、`tool.result.delivered`（已交付给模型证据）分离；
 *   崩溃后结果证据不足的调用由读取面派生为 `unknown`，只能通过能力方核对
 *   (`tool.outcome.reconciled`) 显式收敛，绝不自动成功、失败或静默重做。
 * - `ToolSideEffectAdapter`：外部副作用适配接口，提供稳定幂等键与核对证据；
 *   Core 自己从不读取或猜测外部副作用。
 *
 * 本模块不改写 0.2.x AgentSession / WorkThread 持久化路径。
 */

import {
  ThreadOwnedValidationError,
  projectToolOutcomes,
  scanCommittedPrefix,
} from './contract.js';
import type { ThreadEventStore } from './store.js';
import type {
  EventEnvelope,
  FrameworkControlProjection,
  RuntimeRecoveredPayload,
  SessionId,
  ThreadEventCommitRequest,
  ThreadEventCommitResult,
  ThreadEventRejection,
  ThreadEventRejectionReason,
  ThreadId,
  ToolCallProjection,
  ToolOutcomeProjection,
  ToolReconcileOutcome,
} from './types.js';

export interface RuntimeFactMeta {
  readonly eventId: string;
  readonly idempotencyKey: string;
  readonly cause: string;
}

export type RuntimeAuthorityCheck =
  | {
      readonly ok: true;
      readonly projection: FrameworkControlProjection;
    }
  | {
      readonly ok: false;
      readonly reason: ThreadEventRejectionReason;
      readonly message: string;
      readonly projection: FrameworkControlProjection;
    };

export type RuntimeBarrierPhase =
  | 'after-call-started'
  | 'during-side-effect'
  | 'after-side-effect'
  | 'after-result-stored'
  | 'before-delivery'
  | 'after-delivery';

export interface RuntimeBarrierContext {
  readonly threadId: ThreadId;
  readonly sessionId: SessionId;
  readonly generation: number;
  readonly phase: RuntimeBarrierPhase;
  readonly callId: string | null;
  readonly fact: EventEnvelope | null;
  readonly resultDigest: string | null;
}

/**
 * 确定性观测/故障注入屏障（仅供宿主与故障测试使用，不是业务事实）。
 * 默认无操作；回调抛错会传播，已提交事实不回滚。
 */
export type RuntimeBarrier = (context: RuntimeBarrierContext) => void | Promise<void>;

export interface ToolEffectRequest {
  readonly threadId: ThreadId;
  readonly callId: string;
  readonly sessionId: SessionId;
  readonly generation: number;
  readonly toolName: string;
  readonly input: unknown;
  /** 稳定副作用幂等键：同一 Thread 的同一 callId 始终相同，供能力方保证至多一次。 */
  readonly idempotencyKey: string;
}

export type ToolEffectCheckpoint = (phase: 'during-side-effect') => Promise<void>;

export interface ToolEffectResult {
  readonly resultDigest: string;
}

export type ToolReconcileEvidence =
  | { readonly outcome: 'executed'; readonly resultDigest: string }
  | { readonly outcome: 'absent' };

export interface ToolReconcileRequest {
  readonly threadId: ThreadId;
  readonly callId: string;
  readonly toolName: string;
  readonly sessionId: SessionId;
  /** 发起核对的当前 generation。 */
  readonly generation: number;
  /** 开始该调用的 generation。 */
  readonly startedGeneration: number;
  readonly idempotencyKey: string;
}

/**
 * 外部副作用核对/幂等适配接口。
 *
 * `execute` 必须使用请求中的幂等键避免重复外部副作用；`reconcile` 只返回能力方
 * 证据（`executed` 必须带结果摘要，`absent` 表示已核实未发生），不授权自动重做。
 */
export interface ToolSideEffectAdapter {
  execute(
    request: ToolEffectRequest,
    checkpoint: ToolEffectCheckpoint,
  ): Promise<ToolEffectResult>;
  reconcile(request: ToolReconcileRequest): Promise<ToolReconcileEvidence>;
}

export interface ThreadRuntimeOptions {
  readonly store: ThreadEventStore;
  readonly threadId: ThreadId;
  readonly sessionId: SessionId;
  readonly generation: number;
  readonly runtimeBarrier?: RuntimeBarrier;
}

export type ToolCallRunResult =
  | {
      readonly status: 'executed';
      readonly started: EventEnvelope;
      readonly stored: EventEnvelope;
      readonly resultDigest: string;
      readonly projection: FrameworkControlProjection;
    }
  | {
      readonly status: 'rejected';
      readonly reason: ThreadEventRejectionReason;
      readonly message: string;
    }
  | {
      readonly status: 'partial';
      readonly started: EventEnvelope;
      readonly reason: ThreadEventRejectionReason;
      readonly message: string;
    };

export type ToolReconcileResult =
  | {
      readonly status: 'reconciled';
      readonly fact: EventEnvelope;
      readonly projection: FrameworkControlProjection;
      readonly outcome: ToolReconcileOutcome;
      readonly call: ToolCallProjection;
    }
  | {
      readonly status: 'no_reconcile_needed';
      readonly call: ToolCallProjection;
    }
  | ThreadEventRejection;

export interface RuntimeRecoveryOptions {
  readonly store: ThreadEventStore;
  readonly threadId: ThreadId;
  /** 调用方观察到的旧 generation；必须等于当前已提交 generation。 */
  readonly fromGeneration: number;
  readonly meta: RuntimeFactMeta;
}

export type RuntimeRecoveryResult =
  | {
      readonly status: 'recovered';
      readonly fact: EventEnvelope;
      readonly projection: FrameworkControlProjection;
      readonly fromGeneration: number;
      readonly generation: number;
    }
  | ThreadEventRejection;

/**
 * 外部副作用幂等键：同一 Thread 的同一 callId 永远相同，与 generation 无关，
 * 因此即使旧代/重试再次尝试执行，能力方也能按该键保证至多一次副作用。
 */
export function toolEffectIdempotencyKey(threadId: ThreadId, callId: string): string {
  return `tool-effect:${JSON.stringify([threadId, callId])}`;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function rejected(
  reason: ThreadEventRejectionReason,
  message: string,
): ThreadEventRejection {
  return { status: 'rejected', reason, message };
}

function checkAuthority(
  projection: FrameworkControlProjection,
  sessionId: SessionId,
  generation: number,
): RuntimeAuthorityCheck {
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

/** 绑定一个运行代（Thread + 当前 Session + generation）的真实可调用运行时常驻代理。 */
export class ThreadRuntime {
  readonly store: ThreadEventStore;
  readonly threadId: ThreadId;
  readonly sessionId: SessionId;
  readonly generation: number;
  private readonly runtimeBarrier: RuntimeBarrier | undefined;

  constructor(options: ThreadRuntimeOptions) {
    this.store = options.store;
    this.threadId = options.threadId;
    this.sessionId = options.sessionId;
    this.generation = options.generation;
    this.runtimeBarrier = options.runtimeBarrier;
  }

  async projection(): Promise<FrameworkControlProjection> {
    return this.store.readProjection(this.threadId);
  }

  async toolOutcomes(): Promise<ToolOutcomeProjection> {
    return this.store.readToolOutcomes(this.threadId);
  }

  async authority(): Promise<RuntimeAuthorityCheck> {
    const projection = await this.store.readProjection(this.threadId);
    return checkAuthority(projection, this.sessionId, this.generation);
  }

  async consumeInput(
    inputId: string,
    meta: RuntimeFactMeta,
    options: { readonly consumedByInputId?: string } = {},
  ): Promise<ThreadEventCommitResult> {
    return this.commitControl(
      'input.consumed',
      {
        inputId,
        sessionId: this.sessionId,
        ...(options.consumedByInputId !== undefined
          ? { consumedByInputId: options.consumedByInputId }
          : {}),
      },
      meta,
    );
  }

  async requestSuccession(
    candidateSessionId: SessionId,
    successionId: string,
    meta: RuntimeFactMeta,
  ): Promise<ThreadEventCommitResult> {
    return this.commitControl(
      'succession.requested',
      { successionId, candidateSessionId },
      meta,
    );
  }

  async prepareSuccessor(
    successionId: string,
    candidateSessionId: SessionId,
    meta: RuntimeFactMeta,
  ): Promise<ThreadEventCommitResult> {
    return this.commitControl(
      'session.successor.prepared',
      { successionId, candidateSessionId },
      meta,
    );
  }

  async markSuccessorReady(
    successionId: string,
    candidateSessionId: SessionId,
    meta: RuntimeFactMeta,
  ): Promise<ThreadEventCommitResult> {
    return this.commitControl(
      'session.successor.ready',
      { successionId, candidateSessionId },
      meta,
    );
  }

  async advanceHead(
    successionId: string,
    toSessionId: SessionId,
    meta: RuntimeFactMeta,
  ): Promise<ThreadEventCommitResult> {
    return this.commitControl(
      'thread.head.advanced',
      { successionId, fromSessionId: this.sessionId, toSessionId },
      meta,
    );
  }

  async failSuccession(
    successionId: string,
    candidateSessionId: SessionId,
    reason: string,
    meta: RuntimeFactMeta,
  ): Promise<ThreadEventCommitResult> {
    return this.commitControl(
      'succession.failed',
      { successionId, candidateSessionId, reason },
      meta,
    );
  }

  async startToolCall(
    input: { readonly callId: string; readonly toolName: string },
    meta: RuntimeFactMeta,
  ): Promise<ThreadEventCommitResult> {
    return this.commitControl(
      'tool.call.started',
      {
        callId: input.callId,
        generation: this.generation,
        sessionId: this.sessionId,
        toolName: input.toolName,
      },
      meta,
    );
  }

  async recordToolResult(
    callId: string,
    resultDigest: string,
    meta: RuntimeFactMeta,
  ): Promise<ThreadEventCommitResult> {
    return this.commitControl(
      'tool.result.stored',
      {
        callId,
        generation: this.generation,
        sessionId: this.sessionId,
        resultDigest,
      },
      meta,
    );
  }

  /**
   * 记录模型已收到工具结果。与 `recordToolResult` 分离：已有持久结果不等于
   * 模型已收到；交付必须单独提交并被观察。
   */
  async deliverToolResult(
    callId: string,
    meta: RuntimeFactMeta,
  ): Promise<ThreadEventCommitResult> {
    const prefix = await this.store.readCommittedPrefix(this.threadId);
    const scan = scanCommittedPrefix(prefix);
    if (!scan.ok) {
      return rejected(scan.reason, scan.message);
    }
    const check = checkAuthority(scan.projection, this.sessionId, this.generation);
    if (!check.ok) {
      return rejected(check.reason, check.message);
    }
    const call = scan.state.toolCalls.get(callId);
    if (!call) {
      return rejected(
        'tool_call_not_found',
        `tool call "${callId}" has no committed start fact`,
      );
    }
    if (call.status !== 'stored') {
      return rejected(
        'tool_state_conflict',
        `tool call "${callId}" has no stored result to deliver`,
      );
    }
    await this.invokeBarrier({
      phase: 'before-delivery',
      callId,
      fact: null,
      resultDigest: null,
    });
    const result = await this.commitControl(
      'tool.result.delivered',
      {
        callId,
        generation: this.generation,
        sessionId: this.sessionId,
      },
      meta,
    );
    if (result.status === 'committed') {
      await this.invokeBarrier({
        phase: 'after-delivery',
        callId,
        fact: result.fact,
        resultDigest: null,
      });
    }
    return result;
  }

  /**
   * 真实可调用的受控工具执行接口：
   * 1. 先检查当前执行权与 callId 未被使用（旧代/已存在调用不会触发副作用）；
   * 2. 提交 `tool.call.started`；
   * 3. 调用注入的能力方适配器执行副作用（带稳定幂等键）；
   * 4. 提交 `tool.result.stored`。
   *
   * 如果同一 callId 已经存在（尤其崩溃后 `unknown`），直接拒绝，不静默重做；
   * 调用方必须通过 `reconcileToolCall` 显式收敛后再显式发起新的 callId。
   */
  async executeToolCall(
    input: {
      readonly callId: string;
      readonly toolName: string;
      readonly input?: unknown;
    },
    adapter: ToolSideEffectAdapter,
    meta: RuntimeFactMeta,
  ): Promise<ToolCallRunResult> {
    let started: EventEnvelope | undefined;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const prefix = await this.store.readCommittedPrefix(this.threadId);
      const scan = scanCommittedPrefix(prefix);
      if (!scan.ok) {
        return { status: 'rejected', reason: scan.reason, message: scan.message };
      }
      const check = checkAuthority(scan.projection, this.sessionId, this.generation);
      if (!check.ok) {
        return { status: 'rejected', reason: check.reason, message: check.message };
      }
      if (scan.state.toolCalls.has(input.callId)) {
        return {
          status: 'rejected',
          reason: 'tool_call_conflict',
          message: `tool call "${input.callId}" already exists; reconcile it or start an explicit new callId`,
        };
      }

      const startResult = await this.store.commit({
        threadId: this.threadId,
        expectedPosition: prefix.length + 1,
        expectedGeneration: this.generation,
        idempotencyKey: meta.idempotencyKey,
        eventId: meta.eventId,
        cause: meta.cause,
        kind: 'tool.call.started',
        payload: {
          callId: input.callId,
          generation: this.generation,
          sessionId: this.sessionId,
          toolName: input.toolName,
        },
      } as ThreadEventCommitRequest);
      if (startResult.status === 'committed') {
        started = startResult.fact;
        break;
      }
      if (startResult.status === 'rejected' && startResult.reason === 'out_of_order') continue;
      return {
        status: 'rejected',
        reason: startResult.status === 'duplicate' ? 'tool_call_conflict' : startResult.reason,
        message:
          startResult.status === 'duplicate'
            ? `tool call "${input.callId}" was already started`
            : startResult.message,
      };
    }
    if (!started) {
      return {
        status: 'rejected',
        reason: 'out_of_order',
        message: `tool call "${input.callId}" start did not settle after retries`,
      };
    }
    await this.invokeBarrier({
      phase: 'after-call-started',
      callId: input.callId,
      fact: started,
      resultDigest: null,
    });

    const effectRequest: ToolEffectRequest = {
      threadId: this.threadId,
      callId: input.callId,
      sessionId: this.sessionId,
      generation: this.generation,
      toolName: input.toolName,
      input: input.input,
      idempotencyKey: toolEffectIdempotencyKey(this.threadId, input.callId),
    };
    const effect = await adapter.execute(effectRequest, async (phase) => {
      await this.invokeBarrier({
        phase,
        callId: input.callId,
        fact: null,
        resultDigest: null,
      });
    });
    if (!isNonEmptyString(effect?.resultDigest)) {
      throw new ThreadOwnedValidationError(
        'invalid_event',
        'tool adapter execute must return a non-empty resultDigest',
      );
    }

    await this.invokeBarrier({
      phase: 'after-side-effect',
      callId: input.callId,
      fact: null,
      resultDigest: effect.resultDigest,
    });

    let storedFact: EventEnvelope | undefined;
    let storedProjection: FrameworkControlProjection | undefined;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const prefix = await this.store.readCommittedPrefix(this.threadId);
      const storedResult = await this.store.commit({
        threadId: this.threadId,
        expectedPosition: prefix.length + 1,
        expectedGeneration: this.generation,
        idempotencyKey: `${meta.idempotencyKey}:result`,
        eventId: `${meta.eventId}:result`,
        cause: meta.cause,
        kind: 'tool.result.stored',
        payload: {
          callId: input.callId,
          generation: this.generation,
          sessionId: this.sessionId,
          resultDigest: effect.resultDigest,
        },
      } as ThreadEventCommitRequest);
      if (storedResult.status === 'committed') {
        storedFact = storedResult.fact;
        storedProjection = storedResult.projection;
        break;
      }
      if (storedResult.status === 'rejected' && storedResult.reason === 'out_of_order') continue;
      return {
        status: 'partial',
        started,
        reason: storedResult.status === 'duplicate' ? 'tool_state_conflict' : storedResult.reason,
        message:
          storedResult.status === 'duplicate'
            ? `tool result for "${input.callId}" was already recorded`
            : storedResult.message,
      };
    }
    if (!storedFact || !storedProjection) {
      return {
        status: 'partial',
        started,
        reason: 'out_of_order',
        message: `tool result for "${input.callId}" did not settle after retries`,
      };
    }
    await this.invokeBarrier({
      phase: 'after-result-stored',
      callId: input.callId,
      fact: storedFact,
      resultDigest: effect.resultDigest,
    });
    return {
      status: 'executed',
      started,
      stored: storedFact,
      resultDigest: effect.resultDigest,
      projection: storedProjection,
    };
  }

  /**
   * 显式核对并收敛 `unknown` 工具调用：先查询能力方证据，再提交
   * `tool.outcome.reconciled`。只有当前读取面为 `unknown` 的调用才可核对；
   * 已收敛/仍在进行/不存在的调用不追加事实，也不会再次执行副作用。
   */
  async reconcileToolCall(
    callId: string,
    adapter: ToolSideEffectAdapter,
    meta: RuntimeFactMeta,
  ): Promise<ToolReconcileResult> {
    const prefix = await this.store.readCommittedPrefix(this.threadId);
    const scan = scanCommittedPrefix(prefix);
    if (!scan.ok) {
      return rejected(scan.reason, scan.message);
    }
    const check = checkAuthority(scan.projection, this.sessionId, this.generation);
    if (!check.ok) {
      return rejected(check.reason, check.message);
    }
    const outcome = projectToolOutcomes(prefix);
    const call = outcome.calls.find((candidate) => candidate.callId === callId);
    if (!call) {
      return rejected(
        'tool_call_not_found',
        `tool call "${callId}" has no committed start fact`,
      );
    }
    if (call.status !== 'unknown') {
      return { status: 'no_reconcile_needed', call };
    }

    const evidence = await adapter.reconcile({
      threadId: this.threadId,
      callId,
      toolName: call.toolName,
      sessionId: this.sessionId,
      generation: this.generation,
      startedGeneration: call.generation,
      idempotencyKey: toolEffectIdempotencyKey(this.threadId, callId),
    });
    if (
      typeof evidence !== 'object'
      || evidence === null
      || (evidence.outcome !== 'executed' && evidence.outcome !== 'absent')
    ) {
      throw new ThreadOwnedValidationError(
        'invalid_event',
        `tool adapter reconcile returned an invalid outcome for "${callId}"`,
      );
    }
    if (evidence.outcome === 'executed' && !isNonEmptyString(evidence.resultDigest)) {
      throw new ThreadOwnedValidationError(
        'invalid_event',
        `tool adapter reconcile must return a non-empty resultDigest when executed for "${callId}"`,
      );
    }
    const resultDigest = evidence.outcome === 'executed' ? evidence.resultDigest : null;

    const result = await this.store.commit({
      threadId: this.threadId,
      expectedPosition: prefix.length + 1,
      expectedGeneration: this.generation,
      idempotencyKey: meta.idempotencyKey,
      eventId: meta.eventId,
      cause: meta.cause,
      kind: 'tool.outcome.reconciled',
      payload: {
        callId,
        generation: this.generation,
        sessionId: this.sessionId,
        outcome: evidence.outcome,
        resultDigest,
      },
    } as ThreadEventCommitRequest);
    if (result.status === 'rejected') {
      return result;
    }
    const nextCalls = (
      result.status === 'committed'
        ? projectToolOutcomes([...prefix, result.fact])
        : outcome
    ).calls;
    const resolvedCall = nextCalls.find((candidate) => candidate.callId === callId) ?? call;
    return {
      status: 'reconciled',
      fact: result.fact,
      projection: result.projection,
      outcome: evidence.outcome,
      call: resolvedCall,
    };
  }

  /** 显式停止当前 generation 的运行时；停止后撤销执行权，旧代写入被拒绝。 */
  async stop(reason: string, meta: RuntimeFactMeta): Promise<ThreadEventCommitResult> {
    return this.commitControl(
      'runtime.stopped',
      { generation: this.generation, reason },
      meta,
    );
  }

  private async commitControl(
    kind: ThreadEventCommitRequest['kind'],
    payload: Record<string, unknown>,
    meta: RuntimeFactMeta,
  ): Promise<ThreadEventCommitResult> {
    const prefix = await this.store.readCommittedPrefix(this.threadId);
    return this.store.commit({
      threadId: this.threadId,
      expectedPosition: prefix.length + 1,
      expectedGeneration: this.generation,
      idempotencyKey: meta.idempotencyKey,
      eventId: meta.eventId,
      cause: meta.cause,
      kind,
      payload,
    } as ThreadEventCommitRequest);
  }

  private async invokeBarrier(
    context: Omit<RuntimeBarrierContext, 'threadId' | 'sessionId' | 'generation'>,
  ): Promise<void> {
    if (!this.runtimeBarrier) return;
    await this.runtimeBarrier({
      ...context,
      threadId: this.threadId,
      sessionId: this.sessionId,
      generation: this.generation,
    });
  }
}

/**
 * 真实可调用的运行时恢复接口：以调用方观察到的 `fromGeneration` 为 fence，
 * 提交 `runtime.recovered` 生成下一代，保持 Thread、当前 Session、Inbox 与
 * 接续候选不变。
 *
 * 竞争恢复：两个调用方观察到同一代并同时提交时，只有一个能推进 generation；
 * 失败者重新判定后因 `fromGeneration` 已不是当前代而得到 `stale_generation`，
 * 不会生成第二份恢复事实或跳号。相同幂等键的原请求重试仍返回同一事实。
 */
export async function recoverThreadRuntime(
  options: RuntimeRecoveryOptions,
): Promise<RuntimeRecoveryResult> {
  const { store, threadId, fromGeneration, meta } = options;
  const prefix = await store.readCommittedPrefix(threadId);
  const result = await store.commit({
    threadId,
    expectedPosition: prefix.length + 1,
    expectedGeneration: fromGeneration,
    idempotencyKey: meta.idempotencyKey,
    eventId: meta.eventId,
    cause: meta.cause,
    kind: 'runtime.recovered',
    payload: {
      fromGeneration,
      generation: fromGeneration + 1,
    },
  } as ThreadEventCommitRequest);
  if (result.status === 'committed') {
    return {
      status: 'recovered',
      fact: result.fact,
      projection: result.projection,
      fromGeneration,
      generation: fromGeneration + 1,
    };
  }
  if (result.status === 'duplicate') {
    const payload = result.fact.payload as RuntimeRecoveredPayload;
    return {
      status: 'recovered',
      fact: result.fact,
      projection: result.projection,
      fromGeneration: payload.fromGeneration,
      generation: payload.generation,
    };
  }
  return result;
}
