/**
 * WO-04 固定判据：Runtime generation 恢复、世代隔离、工具执行/交付/未知三态、
 * 外部副作用核对接口与竞争恢复唯一胜者。
 *
 * 全部通过真实可调用接口（recoverThreadRuntime / ThreadRuntime）和真实
 * ThreadEventStore 驱动；独立适配器记录外部副作用调用次数，不使用 sleep。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ThreadEventStore,
  openJsonlThreadStore,
  ThreadOwnedValidationError,
  ThreadRuntime,
  commitThreadEvent,
  projectToolOutcomes,
  rebuildFrameworkControlProjection,
  recoverThreadRuntime,
  toolEffectIdempotencyKey,
} from '../../src/core/thread-owned/index.js';
import type {
  EventEnvelope,
  FrameworkControlProjection,
  ToolEffectCheckpoint,
  ToolEffectRequest,
  ToolEffectResult,
  ToolReconcileEvidence,
  ToolReconcileRequest,
  ToolSideEffectAdapter,
} from '../../src/core/thread-owned/index.js';
import {
  THREAD_A,
  inputAccepted,
  oracleProjection,
  runtimeRecovered,
  threadArchived,
  threadCreated,
} from './helpers.js';
import { createFileStoreTestSupport } from './file-store-test-support.js';

const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-thread-runtime-'));
  roots.push(root);
  return root;
}

function committed(result: { status: string; fact?: EventEnvelope; projection?: FrameworkControlProjection }) {
  expect(result.status).toBe('committed');
  if (result.status !== 'committed') {
    throw new Error(`expected committed, got ${result.status}`);
  }
  return result as {
    status: 'committed';
    fact: EventEnvelope;
    projection: FrameworkControlProjection;
  };
}

function meta(tag: string) {
  return {
    eventId: `e-${tag}`,
    idempotencyKey: `k-${tag}`,
    cause: tag,
  };
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

class WitnessAdapter implements ToolSideEffectAdapter {
  private readonly executeCounts = new Map<string, number>();
  private readonly reconcileCounts = new Map<string, number>();
  private readonly effects = new Map<string, { readonly digest: string; readonly count: number }>();
  private readonly forcedReconcile = new Map<string, ToolReconcileEvidence>();
  private readonly forcedDigest = new Map<string, string>();

  forceReconcile(callId: string, evidence: ToolReconcileEvidence): void {
    this.forcedReconcile.set(callId, evidence);
  }

  forceDigest(callId: string, digest: string): void {
    this.forcedDigest.set(callId, digest);
  }

  executeInvocations(callId: string): number {
    return this.executeCounts.get(callId) ?? 0;
  }

  reconcileInvocations(callId: string): number {
    return this.reconcileCounts.get(callId) ?? 0;
  }

  effectCount(threadId: string, callId: string): number {
    return this.effects.get(toolEffectIdempotencyKey(threadId, callId))?.count ?? 0;
  }

  async execute(
    request: ToolEffectRequest,
    checkpoint: ToolEffectCheckpoint,
  ): Promise<ToolEffectResult> {
    this.executeCounts.set(request.callId, this.executeInvocations(request.callId) + 1);
    await checkpoint('during-side-effect');
    const existing = this.effects.get(request.idempotencyKey);
    if (existing) {
      return { resultDigest: existing.digest };
    }
    const digest = this.forcedDigest.get(request.callId) ?? `digest:${request.callId}`;
    this.effects.set(request.idempotencyKey, { digest, count: 1 });
    return { resultDigest: digest };
  }

  async reconcile(request: ToolReconcileRequest): Promise<ToolReconcileEvidence> {
    this.reconcileCounts.set(request.callId, this.reconcileInvocations(request.callId) + 1);
    const forced = this.forcedReconcile.get(request.callId);
    if (forced) return forced;
    const effect = this.effects.get(request.idempotencyKey);
    return effect
      ? { outcome: 'executed', resultDigest: effect.digest }
      : { outcome: 'absent' };
  }
}

function expectProjectionConsistent(
  projection: FrameworkControlProjection,
  prefix: readonly EventEnvelope[],
): void {
  expect(projection).toEqual(oracleProjection(prefix));
  expect(projection).toEqual(rebuildFrameworkControlProjection(prefix));
}

describe('thread-owned runtime recovery and tool outcome contract (WO-04)', () => {
  it('recovers to a new runtime generation while keeping thread, session, inbox and succession, and fences old generation', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });

    committed(
      await store.commit(
        threadCreated({
          expectedPosition: 1,
          idempotencyKey: 'k-create',
          eventId: 'e-create',
          cause: 'create',
          initialSessionId: 's0',
          generation: 3,
        }),
      ),
    );
    committed(
      await store.commit(
        inputAccepted({
          expectedPosition: 2,
          idempotencyKey: 'k-in-1',
          eventId: 'e-in-1',
          cause: 'input',
          inputId: 'in-1',
        }),
      ),
    );

    const runtimeBefore = new ThreadRuntime({
      store,
      threadId: THREAD_A,
      sessionId: 's0',
      generation: 3,
    });
    const stopped = committed(await runtimeBefore.stop('graceful', meta('stop-1')));
    expect(stopped.projection).toMatchObject({
      runtimeGeneration: 3,
      runtimeStatus: 'stopped',
      authority: null,
      headSessionId: 's0',
      pendingInputIds: ['in-1'],
      succession: null,
    });
    const prefixAfterStop = await store.readCommittedPrefix(THREAD_A);
    expect(prefixAfterStop).toHaveLength(3);
    expectProjectionConsistent(stopped.projection, prefixAfterStop);

    // 停机期间仍可接纳输入（Inbox 归属 Thread），但旧 generation 不能消费或推进接续。
    committed(
      await store.commit(
        inputAccepted({
          expectedPosition: 4,
          idempotencyKey: 'k-in-2',
          eventId: 'e-in-2',
          cause: 'input',
          inputId: 'in-2',
        }),
      ),
    );
    const prefixStopped = await store.readCommittedPrefix(THREAD_A);
    expect(prefixStopped).toHaveLength(4);
    expect(oracleProjection(prefixStopped)).toMatchObject({
      runtimeStatus: 'stopped',
      pendingInputIds: ['in-1', 'in-2'],
      authority: null,
    });

    expect(await runtimeBefore.consumeInput('in-1', meta('consume-stopped'))).toMatchObject({
      status: 'rejected',
      reason: 'runtime_not_running',
    });
    expect(
      await runtimeBefore.requestSuccession('s1', 'succ-stopped', meta('succ-stopped')),
    ).toMatchObject({ status: 'rejected', reason: 'runtime_not_running' });
    expect(await runtimeBefore.stop('again', meta('stop-again'))).toMatchObject({
      status: 'rejected',
      reason: 'runtime_phase_conflict',
    });
    expect(await store.readCommittedPrefix(THREAD_A)).toHaveLength(4);

    const recovered = await recoverThreadRuntime({
      store,
      threadId: THREAD_A,
      fromGeneration: 3,
      meta: meta('recover-1'),
    });
    expect(recovered.status).toBe('recovered');
    if (recovered.status !== 'recovered') return;
    expect(recovered.fact).toMatchObject({
      position: 5,
      kind: 'runtime.recovered',
      payload: { fromGeneration: 3, generation: 4 },
    });
    expect(recovered.projection).toMatchObject({
      runtimeGeneration: 4,
      runtimeStatus: 'running',
      headSessionId: 's0',
      authority: { threadId: THREAD_A, sessionId: 's0', generation: 4 },
      pendingInputIds: ['in-1', 'in-2'],
      succession: null,
    });
    const prefixAfterRecovery = await store.readCommittedPrefix(THREAD_A);
    expect(prefixAfterRecovery).toHaveLength(5);
    expectProjectionConsistent(recovered.projection, prefixAfterRecovery);

    // 旧 generation 的输入/接续/工具/停止请求全部拒绝，且不写入任何事实。
    const adapter = new WitnessAdapter();
    expect(await runtimeBefore.consumeInput('in-1', meta('consume-old-gen'))).toMatchObject({
      status: 'rejected',
      reason: 'stale_generation',
    });
    expect(
      await runtimeBefore.requestSuccession('s1', 'succ-old-gen', meta('succ-old-gen')),
    ).toMatchObject({ status: 'rejected', reason: 'stale_generation' });
    expect(await runtimeBefore.stop('stale', meta('stop-stale'))).toMatchObject({
      status: 'rejected',
      reason: 'stale_generation',
    });
    const staleTool = await runtimeBefore.executeToolCall(
      { callId: 'c-old', toolName: 'echo' },
      adapter,
      meta('tool-old-gen'),
    );
    expect(staleTool).toMatchObject({ status: 'rejected', reason: 'stale_generation' });
    expect(adapter.executeInvocations('c-old')).toBe(0);
    expect(await store.readCommittedPrefix(THREAD_A)).toHaveLength(5);

    // 新 generation 继续消费原 Inbox，并可在接续准备期间保持输入守恒。
    const runtimeAfter = new ThreadRuntime({
      store,
      threadId: THREAD_A,
      sessionId: 's0',
      generation: 4,
    });
    const consumed = committed(await runtimeAfter.consumeInput('in-1', meta('consume-new-gen')));
    expect(consumed.projection.pendingInputIds).toEqual(['in-2']);
    expect(consumed.projection.authority?.generation).toBe(4);
    const requested = committed(
      await runtimeAfter.requestSuccession('s1', 'succ-1', meta('succ-request')),
    );
    expect(requested.projection).toMatchObject({
      headFrozen: true,
      authority: null,
      succession: { successionId: 'succ-1', candidateSessionId: 's1', phase: 'preparing' },
      runtimeGeneration: 4,
    });

    // 接续准备期间运行时停止并恢复到下一代：候选保留、旧代不能 ready/advance，新代可以。
    committed(await runtimeAfter.stop('crash-like', meta('stop-2')));
    const recoveredAgain = await recoverThreadRuntime({
      store,
      threadId: THREAD_A,
      fromGeneration: 4,
      meta: meta('recover-2'),
    });
    expect(recoveredAgain.status).toBe('recovered');
    if (recoveredAgain.status !== 'recovered') return;
    expect(recoveredAgain.projection).toMatchObject({
      runtimeGeneration: 5,
      runtimeStatus: 'running',
      headSessionId: 's0',
      headFrozen: true,
      authority: null,
      succession: { successionId: 'succ-1', candidateSessionId: 's1', phase: 'preparing' },
      pendingInputIds: ['in-2'],
    });
    expect(
      await runtimeAfter.markSuccessorReady('succ-1', 's1', meta('ready-old-gen')),
    ).toMatchObject({ status: 'rejected', reason: 'stale_generation' });
    expect(
      await runtimeAfter.advanceHead('succ-1', 's1', meta('advance-old-gen')),
    ).toMatchObject({ status: 'rejected', reason: 'stale_generation' });

    const runtimeGeneration5 = new ThreadRuntime({
      store,
      threadId: THREAD_A,
      sessionId: 's0',
      generation: 5,
    });
    committed(
      await runtimeGeneration5.markSuccessorReady('succ-1', 's1', meta('ready-new-gen')),
    );
    const advanced = committed(
      await runtimeGeneration5.advanceHead('succ-1', 's1', meta('advance-new-gen')),
    );
    expect(advanced.projection).toMatchObject({
      runtimeGeneration: 5,
      runtimeStatus: 'running',
      headSessionId: 's1',
      historicalSessionIds: ['s0'],
      succession: null,
      pendingInputIds: ['in-2'],
      authority: { threadId: THREAD_A, sessionId: 's1', generation: 5 },
    });
    const finalPrefix = await store.readCommittedPrefix(THREAD_A);
    expectProjectionConsistent(advanced.projection, finalPrefix);
  });

  it('rejects invalid recovery payloads and supports idempotent recovery retries', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    committed(
      await store.commit(
        threadCreated({
          expectedPosition: 1,
          idempotencyKey: 'k-create',
          eventId: 'e-create',
          initialSessionId: 's0',
          generation: 2,
        }),
      ),
    );

    expect(
      await recoverThreadRuntime({
        store,
        threadId: THREAD_A,
        fromGeneration: 1,
        meta: meta('recover-wrong-from'),
      }),
    ).toMatchObject({ status: 'rejected', reason: 'stale_generation' });

    // 纯契约：payload 跳号或非 +1 属于 generation 冲突。
    const badNext = commitThreadEvent(
      await store.readCommittedPrefix(THREAD_A),
      runtimeRecovered({
        expectedPosition: 2,
        expectedGeneration: 2,
        idempotencyKey: 'k-recover-bad-next',
        eventId: 'e-recover-bad-next',
        fromGeneration: 2,
        generation: 4,
      }),
    );
    expect(badNext).toMatchObject({ status: 'rejected', reason: 'runtime_generation_conflict' });
    expect(await store.readCommittedPrefix(THREAD_A)).toHaveLength(1);

    const recoveryMeta = meta('recover-ok');
    const first = await recoverThreadRuntime({
      store,
      threadId: THREAD_A,
      fromGeneration: 2,
      meta: recoveryMeta,
    });
    expect(first.status).toBe('recovered');
    if (first.status !== 'recovered') return;
    expect(first.generation).toBe(3);

    // 相同幂等键的原恢复请求重试仍返回同一事实，不制造下一代。
    const retried = await recoverThreadRuntime({
      store,
      threadId: THREAD_A,
      fromGeneration: 2,
      meta: recoveryMeta,
    });
    expect(retried.status).toBe('recovered');
    if (retried.status === 'recovered') {
      expect(retried.fact).toEqual(first.fact);
      expect(retried.generation).toBe(3);
    }
    expect(await store.readCommittedPrefix(THREAD_A)).toHaveLength(2);

    // 再次显式恢复到下一代是合法的新恢复。
    const second = await recoverThreadRuntime({
      store,
      threadId: THREAD_A,
      fromGeneration: 3,
      meta: meta('recover-3'),
    });
    expect(second.status).toBe('recovered');
    if (second.status === 'recovered') {
      expect(second.generation).toBe(4);
      expect(second.projection.runtimeGeneration).toBe(4);
    }
  });

  it('separates tool execution, stored result and delivery evidence, and never turns unknown into success or redo', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const adapter = new WitnessAdapter();
    committed(
      await store.commit(
        threadCreated({
          expectedPosition: 1,
          idempotencyKey: 'k-create',
          eventId: 'e-create',
          initialSessionId: 's0',
          generation: 1,
        }),
      ),
    );

    let runtime = new ThreadRuntime({
      store,
      threadId: THREAD_A,
      sessionId: 's0',
      generation: 1,
    });

    const executed = await runtime.executeToolCall(
      { callId: 'c1', toolName: 'search', input: { q: 'a' } },
      adapter,
      meta('exec-c1'),
    );
    expect(executed.status).toBe('executed');
    if (executed.status !== 'executed') return;
    expect(executed.started).toMatchObject({
      position: 2,
      kind: 'tool.call.started',
      payload: { callId: 'c1', generation: 1, sessionId: 's0', toolName: 'search' },
    });
    expect(executed.stored).toMatchObject({
      position: 3,
      kind: 'tool.result.stored',
      payload: { callId: 'c1', generation: 1, sessionId: 's0', resultDigest: 'digest:c1' },
    });
    expect(adapter.executeInvocations('c1')).toBe(1);
    expect(adapter.effectCount(THREAD_A, 'c1')).toBe(1);

    let outcomes = await store.readToolOutcomes(THREAD_A);
    expect(outcomes).toEqual(projectToolOutcomes(await store.readCommittedPrefix(THREAD_A)));
    expect(outcomes.calls).toEqual([
      {
        callId: 'c1',
        toolName: 'search',
        sessionId: 's0',
        generation: 1,
        status: 'stored',
        resultDigest: 'digest:c1',
      },
    ]);

    // 结果已持久化 ≠ 模型已收到：交付必须单独提交。
    const delivered = committed(await runtime.deliverToolResult('c1', meta('deliver-c1')));
    expect(delivered.fact).toMatchObject({
      position: 4,
      kind: 'tool.result.delivered',
      payload: { callId: 'c1', generation: 1, sessionId: 's0' },
    });
    outcomes = await store.readToolOutcomes(THREAD_A);
    expect(outcomes.calls[0]?.status).toBe('delivered');

    // 重复交付与对已存在 callId 的再次执行都被拒绝，不产生第二份副作用。
    expect(await runtime.deliverToolResult('c1', meta('deliver-c1-again'))).toMatchObject({
      status: 'rejected',
      reason: 'tool_state_conflict',
    });
    expect(
      await runtime.executeToolCall({ callId: 'c1', toolName: 'search' }, adapter, meta('exec-c1-again')),
    ).toMatchObject({ status: 'rejected', reason: 'tool_call_conflict' });
    expect(adapter.executeInvocations('c1')).toBe(1);
    expect(adapter.effectCount(THREAD_A, 'c1')).toBe(1);
    expect((await store.readCommittedPrefix(THREAD_A)).length).toBe(4);

    // 未存储结果不能直接交付。
    committed(
      await runtime.startToolCall({ callId: 'c2', toolName: 'write' }, meta('start-c2')),
    );
    expect(await runtime.deliverToolResult('c2', meta('deliver-c2-too-early'))).toMatchObject({
      status: 'rejected',
      reason: 'tool_state_conflict',
    });
    committed(
      await runtime.recordToolResult('c2', 'digest:c2', meta('store-c2')),
    );
    committed(await runtime.deliverToolResult('c2', meta('deliver-c2')));
    outcomes = await store.readToolOutcomes(THREAD_A);
    expect(outcomes.calls.map((call) => [call.callId, call.status])).toEqual([
      ['c1', 'delivered'],
      ['c2', 'delivered'],
    ]);

    // 崩溃后 started 调用读取面派生为 unknown；旧代结果写入被拒绝。
    committed(
      await runtime.startToolCall({ callId: 'c3', toolName: 'mutate' }, meta('start-c3')),
    );
    committed(await runtime.stop('crash', meta('stop-c3')));
    const recovered = await recoverThreadRuntime({
      store,
      threadId: THREAD_A,
      fromGeneration: 1,
      meta: meta('recover-c3'),
    });
    expect(recovered.status).toBe('recovered');
    outcomes = await store.readToolOutcomes(THREAD_A);
    expect(outcomes.calls.find((call) => call.callId === 'c3')).toMatchObject({
      status: 'unknown',
      generation: 1,
      resultDigest: null,
    });
    expect(await runtime.recordToolResult('c3', 'late', meta('store-c3-old'))).toMatchObject({
      status: 'rejected',
      reason: 'stale_generation',
    });
    const prefixBeforeReconcile = await store.readCommittedPrefix(THREAD_A);
    expect(prefixBeforeReconcile).toHaveLength(10);

    runtime = new ThreadRuntime({
      store,
      threadId: THREAD_A,
      sessionId: 's0',
      generation: 2,
    });
    // unknown 不能直接转成 stored / delivered；必须先通过能力方证据核对。
    expect(await runtime.recordToolResult('c3', 'digest:c3', meta('store-c3-new'))).toMatchObject({
      status: 'rejected',
      reason: 'tool_state_conflict',
    });
    expect(await runtime.deliverToolResult('c3', meta('deliver-c3-unknown'))).toMatchObject({
      status: 'rejected',
      reason: 'tool_state_conflict',
    });
    expect(await store.readCommittedPrefix(THREAD_A)).toHaveLength(10);

    adapter.forceReconcile('c3', { outcome: 'executed', resultDigest: 'digest:c3' });
    const reconciled = await runtime.reconcileToolCall('c3', adapter, meta('reconcile-c3'));
    expect(reconciled.status).toBe('reconciled');
    if (reconciled.status !== 'reconciled') return;
    expect(reconciled.outcome).toBe('executed');
    expect(reconciled.fact).toMatchObject({
      position: 11,
      kind: 'tool.outcome.reconciled',
      payload: {
        callId: 'c3',
        generation: 2,
        sessionId: 's0',
        outcome: 'executed',
        resultDigest: 'digest:c3',
      },
    });
    expect(reconciled.call).toMatchObject({ callId: 'c3', status: 'stored', resultDigest: 'digest:c3' });

    // 重复核对是 no-op：不追加事实、不再调用能力方核对接口。
    const reconcileCallsBefore = adapter.reconcileInvocations('c3');
    const again = await runtime.reconcileToolCall('c3', adapter, meta('reconcile-c3-again'));
    expect(again).toMatchObject({ status: 'no_reconcile_needed' });
    expect(adapter.reconcileInvocations('c3')).toBe(reconcileCallsBefore);
    expect((await store.readCommittedPrefix(THREAD_A)).length).toBe(11);
    committed(await runtime.deliverToolResult('c3', meta('deliver-c3')));
    outcomes = await store.readToolOutcomes(THREAD_A);
    expect(outcomes.calls.find((call) => call.callId === 'c3')?.status).toBe('delivered');

    // unknown + absent 证据：显式收敛为 absent，不授权自动重做同一 callId。
    committed(await runtime.startToolCall({ callId: 'c4', toolName: 'mutate' }, meta('start-c4')));
    expect((await runtime.reconcileToolCall('c4', adapter, meta('reconcile-c4-started')))).toMatchObject({
      status: 'no_reconcile_needed',
    });
    const recovered2 = await recoverThreadRuntime({
      store,
      threadId: THREAD_A,
      fromGeneration: 2,
      meta: meta('recover-c4'),
    });
    expect(recovered2.status).toBe('recovered');
    runtime = new ThreadRuntime({
      store,
      threadId: THREAD_A,
      sessionId: 's0',
      generation: 3,
    });
    outcomes = await store.readToolOutcomes(THREAD_A);
    expect(outcomes.calls.find((call) => call.callId === 'c4')?.status).toBe('unknown');
    const absent = await runtime.reconcileToolCall('c4', adapter, meta('reconcile-c4'));
    expect(absent.status).toBe('reconciled');
    if (absent.status === 'reconciled') {
      expect(absent.outcome).toBe('absent');
      expect(absent.fact.payload).toMatchObject({ outcome: 'absent', resultDigest: null });
      expect(absent.call).toMatchObject({ status: 'absent', resultDigest: null });
    }
    expect(
      await runtime.executeToolCall({ callId: 'c4', toolName: 'mutate' }, adapter, meta('redo-c4')),
    ).toMatchObject({ status: 'rejected', reason: 'tool_call_conflict' });
    expect(adapter.executeInvocations('c4')).toBe(0);
    expect(adapter.effectCount(THREAD_A, 'c4')).toBe(0);

    // 重复恢复不会重新执行、也不会改变 absent 结论。
    const recovered3 = await recoverThreadRuntime({
      store,
      threadId: THREAD_A,
      fromGeneration: 3,
      meta: meta('recover-c4-again'),
    });
    expect(recovered3.status).toBe('recovered');
    runtime = new ThreadRuntime({
      store,
      threadId: THREAD_A,
      sessionId: 's0',
      generation: 4,
    });
    expect(await runtime.reconcileToolCall('c4', adapter, meta('reconcile-c4-after-recover'))).toMatchObject({
      status: 'no_reconcile_needed',
    });
    outcomes = await store.readToolOutcomes(THREAD_A);
    expect(outcomes.calls.find((call) => call.callId === 'c4')).toMatchObject({
      status: 'absent',
      resultDigest: null,
    });
    expect(adapter.effectCount(THREAD_A, 'c4')).toBe(0);

    // 缺结果证据的未知调用（副作用在执行中但结果未存）经 executed 核对收敛为 stored。
    committed(await runtime.startToolCall({ callId: 'c5', toolName: 'mutate' }, meta('start-c5')));
    const recovered4 = await recoverThreadRuntime({
      store,
      threadId: THREAD_A,
      fromGeneration: 4,
      meta: meta('recover-c5'),
    });
    expect(recovered4.status).toBe('recovered');
    runtime = new ThreadRuntime({
      store,
      threadId: THREAD_A,
      sessionId: 's0',
      generation: 5,
    });
    // 先验证错误证据不落事实。
    adapter.forceReconcile('c5', { outcome: 'executed', resultDigest: '' });
    await expect(
      runtime.reconcileToolCall('c5', adapter, meta('reconcile-c5-invalid')),
    ).rejects.toBeInstanceOf(ThreadOwnedValidationError);
    const prefixAfterInvalid = await store.readCommittedPrefix(THREAD_A);
    expect(projectToolOutcomes(prefixAfterInvalid).calls.find((call) => call.callId === 'c5')?.status).toBe(
      'unknown',
    );
    adapter.forceReconcile('c5', { outcome: 'executed', resultDigest: 'digest:c5' });
    const converged = await runtime.reconcileToolCall('c5', adapter, meta('reconcile-c5'));
    expect(converged.status).toBe('reconciled');
    expect(await runtime.deliverToolResult('c5', meta('deliver-c5'))).toMatchObject({
      status: 'committed',
    });
    const finalPrefix = await store.readCommittedPrefix(THREAD_A);
    expectProjectionConsistent(await store.readProjection(THREAD_A), finalPrefix);
    expect(await store.readToolOutcomes(THREAD_A)).toEqual(projectToolOutcomes(finalPrefix));
  });

  it('resolves competing recovery commits to exactly one winner and one generation', async () => {
    const root = await freshRoot();
    const seed = openJsonlThreadStore({ rootDir: root });
    committed(
      await seed.commit(
        threadCreated({
          expectedPosition: 1,
          idempotencyKey: 'k-create',
          eventId: 'e-create',
          initialSessionId: 's0',
          generation: 1,
        }),
      ),
    );

    const release = deferred();
    const bothArrived = deferred();
    let arrived = 0;
    const gate = async (phase: string): Promise<void> => {
      if (phase !== 'before-publish') return;
      arrived += 1;
      if (arrived === 2) bothArrived.resolve();
      await release.promise;
    };
    const storeA = openJsonlThreadStore({ rootDir: root, commitBarrier: gate });
    const storeB = openJsonlThreadStore({ rootDir: root, commitBarrier: gate });

    const metaA = meta('recover-race-a');
    const metaB = meta('recover-race-b');
    const pA = recoverThreadRuntime({ store: storeA, threadId: THREAD_A, fromGeneration: 1, meta: metaA });
    const pB = recoverThreadRuntime({ store: storeB, threadId: THREAD_A, fromGeneration: 1, meta: metaB });
    await bothArrived.promise;
    release.resolve();
    const [resultA, resultB] = await Promise.all([pA, pB]);

    const recovered = [resultA, resultB].filter((result) => result.status === 'recovered');
    const rejectedResults = [resultA, resultB].filter((result) => result.status === 'rejected');
    expect(recovered).toHaveLength(1);
    expect(rejectedResults).toHaveLength(1);
    expect(rejectedResults[0]).toMatchObject({ status: 'rejected', reason: 'stale_generation' });

    const reopened = openJsonlThreadStore({ rootDir: root });
    const prefix = await reopened.readCommittedPrefix(THREAD_A);
    expect(prefix).toHaveLength(2);
    expect(prefix[1]).toMatchObject({
      position: 2,
      kind: 'runtime.recovered',
      payload: { fromGeneration: 1, generation: 2 },
    });
    expect(await reopened.readProjection(THREAD_A)).toMatchObject({
      runtimeGeneration: 2,
      runtimeStatus: 'running',
      headSessionId: 's0',
      authority: { threadId: THREAD_A, sessionId: 's0', generation: 2 },
    });

    // 迟到恢复（观察到旧代）不能生成第三代。
    expect(
      await recoverThreadRuntime({
        store: reopened,
        threadId: THREAD_A,
        fromGeneration: 1,
        meta: meta('recover-late-old'),
      }),
    ).toMatchObject({ status: 'rejected', reason: 'stale_generation' });
    expect(await reopened.readCommittedPrefix(THREAD_A)).toHaveLength(2);

    // 胜者原请求重试返回同一事实；新代显式恢复才推进到下一代。
    const winnerMeta = resultA.status === 'recovered' ? metaA : metaB;
    const retried = await recoverThreadRuntime({
      store: reopened,
      threadId: THREAD_A,
      fromGeneration: 1,
      meta: winnerMeta,
    });
    expect(retried.status).toBe('recovered');
    if (retried.status === 'recovered') {
      expect(retried.fact).toEqual(prefix[1]);
      expect(retried.generation).toBe(2);
    }
    expect(await reopened.readCommittedPrefix(THREAD_A)).toHaveLength(2);

    const next = await recoverThreadRuntime({
      store: reopened,
      threadId: THREAD_A,
      fromGeneration: 2,
      meta: meta('recover-third'),
    });
    expect(next.status).toBe('recovered');
    if (next.status === 'recovered') {
      expect(next.generation).toBe(3);
    }
    expect(await reopened.readCommittedPrefix(THREAD_A)).toHaveLength(3);
  });

  it('stores runtime status in snapshot v4, rebuilds tool outcomes from facts and rejects stale runtime snapshots', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    committed(
      await store.commit(
        threadCreated({
          expectedPosition: 1,
          idempotencyKey: 'k-create',
          eventId: 'e-create',
          initialSessionId: 's0',
          generation: 2,
        }),
      ),
    );
    const runtime = new ThreadRuntime({ store, threadId: THREAD_A, sessionId: 's0', generation: 2 });
    committed(await runtime.startToolCall({ callId: 'c1', toolName: 't' }, meta('start-c1')));
    committed(await runtime.recordToolResult('c1', 'digest:c1', meta('store-c1')));
    committed(await runtime.stop('down', meta('stop')));

    const support = createFileStoreTestSupport(root);
    const snapshotText = (await support.readSnapshotText(THREAD_A)) as string;
    const snapshot = JSON.parse(snapshotText) as {
      formatVersion: number;
      threadId: string;
      through: number;
      prefixDigest: string;
      digest: string;
      state: {
        headSessionId: string;
        generation: number;
        runtimeStatus: string;
        archived: boolean;
        deleted: boolean;
        succession: {
          successionId: string;
          candidateSessionId: string;
          phase: string;
        } | null;
        usedSuccessionIds: string[];
        historicalSessionIds: string[];
        pendingInputIds: string[];
        acceptedInputIds: string[];
        eventIds: string[];
        idempotencyKeys: string[];
      };
    };
    expect(snapshot.formatVersion).toBe(5);
    expect(snapshot.state.deleted).toBe(false);
    expect(snapshot.state.runtimeStatus).toBe('stopped');
    expect(snapshot.state.generation).toBe(2);
    // 工具状态不进入快照缓存，始终从事实前缀重建。
    expect(JSON.stringify(snapshot.state)).not.toContain('tool');

    const prefix = await store.readCommittedPrefix(THREAD_A);
    const projection = await store.readProjection(THREAD_A);
    expect(projection).toMatchObject({ runtimeStatus: 'stopped', runtimeGeneration: 2, authority: null });
    expectProjectionConsistent(projection, prefix);
    expect(await store.readToolOutcomes(THREAD_A)).toEqual(projectToolOutcomes(prefix));

    // 摘要自洽但 runtimeStatus 与事实不符的快照必须失效回退。
    const forged = JSON.parse(snapshotText) as typeof snapshot;
    forged.state.runtimeStatus = 'running';
    forged.digest = recomputeSnapshotDigest(forged);
    await support.writeSnapshotText(THREAD_A, JSON.stringify(forged, null, 2));
    const recovered = await store.recoverProjection(THREAD_A);
    expect(recovered.source).toBe('rebuild');
    expect(recovered.snapshotStatus).toBe('invalid');
    expect(recovered.projection).toMatchObject({ runtimeStatus: 'stopped', runtimeGeneration: 2 });
    expectProjectionConsistent(recovered.projection, prefix);

    const repaired = await store.recoverProjection(THREAD_A);
    expect(repaired.source).toBe('snapshot-tail');
    expect(repaired.snapshotStatus).toBe('hit');
    expect(repaired.projection).toEqual(recovered.projection);
  });

  it('keeps archived thread boundaries explicit for in-flight tool calls', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const adapter = new WitnessAdapter();
    committed(
      await store.commit(
        threadCreated({
          expectedPosition: 1,
          idempotencyKey: 'k-create',
          eventId: 'e-create',
          initialSessionId: 's0',
          generation: 1,
        }),
      ),
    );
    const runtime = new ThreadRuntime({ store, threadId: THREAD_A, sessionId: 's0', generation: 1 });
    committed(await runtime.startToolCall({ callId: 'c1', toolName: 't' }, meta('start-c1')));
    committed(
      await store.commit(
        threadArchived({
          expectedPosition: 3,
          idempotencyKey: 'k-archive',
          eventId: 'e-archive',
          cause: 'archive',
          expectedGeneration: 1,
        }),
      ),
    );
    const prefix = await store.readCommittedPrefix(THREAD_A);
    expect(projectToolOutcomes(prefix).calls[0]).toMatchObject({
      callId: 'c1',
      status: 'unknown',
    });
    expect(await runtime.reconcileToolCall('c1', adapter, meta('reconcile-archived'))).toMatchObject({
      status: 'rejected',
      reason: 'thread_archived',
    });
    expect(
      await runtime.executeToolCall({ callId: 'c2', toolName: 't' }, adapter, meta('exec-archived')),
    ).toMatchObject({ status: 'rejected', reason: 'thread_archived' });
    expect(adapter.executeInvocations('c2')).toBe(0);
    expect(await store.readCommittedPrefix(THREAD_A)).toHaveLength(prefix.length);
  });
});

function recomputeSnapshotDigest(snapshot: {
  formatVersion: number;
  threadId: string;
  through: number;
  prefixDigest: string;
  state: {
    headSessionId: string;
    generation: number;
    runtimeStatus: string;
    archived: boolean;
    deleted: boolean;
    succession: { successionId: string; candidateSessionId: string; phase: string } | null;
    usedSuccessionIds: string[];
    historicalSessionIds: string[];
    pendingInputIds: string[];
    acceptedInputIds: string[];
    eventIds: string[];
    idempotencyKeys: string[];
  };
}): string {
  const hash = createHash('sha256');
  hash.update(
    JSON.stringify([
      snapshot.formatVersion,
      snapshot.threadId,
      snapshot.through,
      snapshot.prefixDigest,
      snapshot.state.headSessionId,
      snapshot.state.generation,
      snapshot.state.runtimeStatus,
      snapshot.state.archived,
      snapshot.state.deleted,
      snapshot.state.succession === null
        ? null
        : [
            snapshot.state.succession.successionId,
            snapshot.state.succession.candidateSessionId,
            snapshot.state.succession.phase,
          ],
      snapshot.state.usedSuccessionIds,
      snapshot.state.historicalSessionIds,
      snapshot.state.pendingInputIds,
      snapshot.state.acceptedInputIds,
      snapshot.state.eventIds,
      snapshot.state.idempotencyKeys,
    ]),
  );
  return `sha256:${hash.digest('hex')}`;
}
