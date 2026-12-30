/**
 * WO-08 V6 长链路验收（真实子进程故障场景）：
 * 覆盖 V6 场景 2（候选失败/竞争/ready 后终止/迟到失败）、场景 3（宿主工具
 * 三态与换代、外部计数/持久回执/下一次模型请求）与场景 9（提交边界崩溃、
 * 滞后/损坏快照、双 head 顺序敏感序列）。
 *
 * 全部使用真实 `ThreadEventStore` 落盘、真实子进程屏障与账本之外的外部见证；
 * 不使用 sleep 猜时序，不把模型结果当实现验证。
 */

import { afterEach, describe, expect, it } from 'vitest';
import { cp, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ThreadEventStore,
  openJsonlThreadStore,
  ThreadRuntime,
  assembleThreadHost,
  projectBindings,
  projectToolOutcomes,
  rebuildFrameworkControlProjection,
  recoverThreadRuntime,
  validateCommittedPrefix,
  type RuntimeFactMeta,
  type ThreadEventCommitRequest,
  type ToolSideEffectAdapter,
} from '../../src/index.js';
import {
  CounterFeature,
  FileEffectToolFeature,
  LineWorker,
  RecordingLLM,
  StepStartGateFeature,
  TempRoots,
  createThread,
  effectDigestFor,
  externalEffectInvocations,
  finalStep,
  readEventPositions,
  meta,
  readExternalEffect,
  readModelRequestLog,
  resultOf,
  totalExternalEffects,
  toolCallStep,
  toolMessagesOf,
  userContents,
} from './wo08-helpers.js';
import {
  headAdvanced,
  inputAccepted,
  inputConsumed,
  oracleProjection,
  successorPrepared,
  successorReady,
  successionRequested,
  threadCreated,
} from './helpers.js';
import { createFileStoreTestSupport } from './file-store-test-support.js';

const roots = new TempRoots();
const workers: LineWorker[] = [];

afterEach(async () => {
  await Promise.all(workers.splice(0).map((worker) => worker.kill().catch(() => {})));
  await roots.cleanup();
});

function spawnWorker(
  options: ConstructorParameters<typeof LineWorker>[0],
): LineWorker {
  const worker = new LineWorker(options);
  workers.push(worker);
  return worker;
}

function commitWorkerScript(): string {
  return fileURLToPath(new URL('./fixtures/commit-worker.ts', import.meta.url));
}

function successionWorkerScript(): string {
  return fileURLToPath(new URL('./fixtures/succession-worker.ts', import.meta.url));
}

function hostWorkerScript(): string {
  return fileURLToPath(new URL('./fixtures/wo08-host-worker.ts', import.meta.url));
}

async function expectCommitted(result: {
  readonly status: string;
  readonly reason?: string;
  readonly message?: string;
}): Promise<void> {
  if (result.status !== 'committed') {
    throw new Error(
      `expected committed, got ${result.status}${result.reason ? ` (${result.reason})` : ''}: ${result.message ?? ''}`,
    );
  }
  expect(result.status).toBe('committed');
}

describe('WO-08 V6 long-chain process scenarios', () => {
  it('V6-2 候选失败隔离、ready 后进程终止收口 Inbox、竞争唯一胜者与迟到回执拒绝', async () => {
    const root = await roots.make('agentdev-wo08-v62-');
    let store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo08-v62';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const feature0 = new CounterFeature();
    const llm0 = new RecordingLLM([finalStep('s0 resumed final')]);
    const host0 = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [feature0],
      llm: llm0,
      idFactory: (prefix) => `v62-${prefix}`,
      config: { name: 'wo08-v62', workspaceDir: root, projectRoot: root },
    });
    try {
      const accepted = await host0.acceptInput('inbox stays through candidate failure', {
        inputId: 'inbox-1',
      });
      expect(accepted.status).toBe('accepted');

      const runtime0 = new ThreadRuntime({ store, threadId, sessionId: 's0', generation: 1 });
      await expectCommitted(
        await runtime0.requestSuccession('s1', 'succ-fail-1', meta('v62-req-fail')),
      );
      await expectCommitted(
        await runtime0.prepareSuccessor('succ-fail-1', 's1', meta('v62-prep-fail')),
      );
      await expectCommitted(
        await runtime0.failSuccession('succ-fail-1', 's1', 'candidate-invalid', meta('v62-fail-1')),
      );

      const afterFail = await store.readProjection(threadId);
      expect(afterFail).toMatchObject({
        headSessionId: 's0',
        historicalSessionIds: [],
        pendingInputIds: ['inbox-1'],
        succession: null,
        headFrozen: false,
        runtimeGeneration: 1,
      });
      expect(afterFail.authority).toEqual({ threadId, sessionId: 's0', generation: 1 });

      const failedCandidate = new ThreadRuntime({ store, threadId, sessionId: 's1', generation: 1 });
      const failedConsume = await failedCandidate.consumeInput('inbox-1', meta('v62-failed-consume'));
      expect(failedConsume).toMatchObject({
        status: 'rejected',
        reason: 'session_not_authority',
      });
      const prefixBeforeLateReady = (await store.readCommittedPrefix(threadId)).length;
      const lateReady = await store.commit(
        successorReady({
          threadId,
          expectedPosition: prefixBeforeLateReady + 1,
          idempotencyKey: 'k-v62-late-ready-failed',
          eventId: 'e-v62-late-ready-failed',
          cause: 'succession',
          successionId: 'succ-fail-1',
          candidateSessionId: 's1',
        }),
      );
      expect(lateReady).toMatchObject({ status: 'rejected', reason: 'succession_not_active' });
      expect((await store.readCommittedPrefix(threadId)).length).toBe(prefixBeforeLateReady);

      // 第二次接续在 ready 发布后进程被终止（真实子进程屏障）。
      await expectCommitted(
        await runtime0.requestSuccession('s1', 'succ-2', meta('v62-req-2')),
      );
      await expectCommitted(
        await runtime0.prepareSuccessor('succ-2', 's1', meta('v62-prep-2')),
      );
      const readyPosition = (await store.readCommittedPrefix(threadId)).length + 1;
      const readyRequest = successorReady({
        threadId,
        expectedPosition: readyPosition,
        idempotencyKey: 'k-v62-ready-2',
        eventId: 'e-v62-ready-2',
        cause: 'succession',
        successionId: 'succ-2',
        candidateSessionId: 's1',
      });
      const crashWorker = spawnWorker({
        workerScript: commitWorkerScript(),
        linePrefix: '@@WO02@@',
        envKey: 'WO02_WORKER_INPUT',
        input: {
          rootDir: root,
          request: readyRequest,
          gates: [],
          crashes: ['after-publish'],
        },
      });
      await crashWorker.waitBarrier('after-publish');
      await crashWorker.kill();

      store = openJsonlThreadStore({ rootDir: root });
      const afterCrashPrefix = await store.readCommittedPrefix(threadId);
      expect(afterCrashPrefix).toHaveLength(readyPosition);
      expect(afterCrashPrefix[readyPosition - 1]!.kind).toBe('session.successor.ready');
      const afterCrash = await store.readProjection(threadId);
      expect(afterCrash).toMatchObject({
        headSessionId: 's0',
        pendingInputIds: ['inbox-1'],
        headFrozen: true,
        succession: {
          successionId: 'succ-2',
          candidateSessionId: 's1',
          phase: 'ready',
        },
        runtimeGeneration: 1,
      });

      const frozenRun = await host0.runNextInput();
      expect(frozenRun.status).toBe('rejected');
      expect(frozenRun.reason).toBe('succession_active');
      const candidateFrozen = new ThreadRuntime({
        store,
        threadId,
        sessionId: 's1',
        generation: 1,
      });
      expect(
        (await candidateFrozen.consumeInput('inbox-1', meta('v62-frozen-consume'))).status,
      ).toBe('rejected');

      const settlement = await store.settleSuccessionAfterReopen(threadId, {
        eventId: 'e-v62-settle',
        idempotencyKey: 'k-v62-settle',
        cause: 'reopen-settlement',
      });
      expect(settlement.status).toBe('committed');
      const afterSettle = await store.readProjection(threadId);
      expect(afterSettle).toMatchObject({
        headSessionId: 's0',
        pendingInputIds: ['inbox-1'],
        headFrozen: false,
        succession: null,
      });
      expect(afterSettle.authority).toEqual({ threadId, sessionId: 's0', generation: 1 });
      const lateAdvance = await store.commit(
        headAdvanced({
          threadId,
          expectedPosition: (await store.readCommittedPrefix(threadId)).length + 1,
          idempotencyKey: 'k-v62-late-adv-2',
          eventId: 'e-v62-late-adv-2',
          cause: 'succession',
          successionId: 'succ-2',
          fromSessionId: 's0',
          toSessionId: 's1',
        }),
      );
      expect(lateAdvance).toMatchObject({ status: 'rejected', reason: 'succession_not_active' });

      const candidateAfterSettle = new ThreadRuntime({
        store,
        threadId,
        sessionId: 's1',
        generation: 1,
      });
      const candidateAfterSettleResult = await candidateAfterSettle.consumeInput(
        'inbox-1',
        meta('v62-candidate-after-settle'),
      );
      expect(candidateAfterSettleResult).toMatchObject({
        status: 'rejected',
        reason: 'session_not_authority',
      });

      // 收口后旧 head 恢复权威，按序消费交接期保留的 Inbox 输入。
      const resumed = await host0.runNextInput();
      expect(resumed.status, JSON.stringify(resumed.error)).toBe('completed');
      expect(resumed.inputId).toBe('inbox-1');
      expect(resumed.response).toBe('s0 resumed final');
      expect(userContents(llm0.requests[0]!.messages)).toContain(
        'inbox stays through candidate failure',
      );
      const resumedDecision = (await store.readDecisions(threadId)).decisions.at(-1)!;
      expect(resumedDecision.sessionId).toBe('s0');
      expect(resumedDecision.generation).toBe(1);

      // 准备一次就绪后的头推进，再让 3 个真实进程在同一提交位置竞争。
      await expectCommitted(
        await runtime0.requestSuccession('s1', 'succ-3', meta('v62-req-3')),
      );
      await expectCommitted(
        await runtime0.prepareSuccessor('succ-3', 's1', meta('v62-prep-3')),
      );
      await expectCommitted(
        await runtime0.markSuccessorReady('succ-3', 's1', meta('v62-ready-3')),
      );
      const readyPrefix = await store.readCommittedPrefix(threadId);
      const competePosition = readyPrefix.length + 1;
      const competeRequests: ThreadEventCommitRequest[] = [0, 1, 2].map((index) =>
        headAdvanced({
          threadId,
          expectedPosition: competePosition,
          idempotencyKey: `k-v62-compete-${index}`,
          eventId: `e-v62-compete-${index}`,
          cause: 'succession',
          successionId: 'succ-3',
          fromSessionId: 's0',
          toSessionId: 's1',
        }),
      );
      const competitors = competeRequests.map((request) =>
        spawnWorker({
          workerScript: successionWorkerScript(),
          linePrefix: '@@WO03@@',
          envKey: 'WO03_WORKER_INPUT',
          input: {
            rootDir: root,
            request,
            gates: ['before-publish'],
            crashes: [],
          },
        }),
      );
      const barriers = await Promise.all(
        competitors.map((worker) => worker.waitBarrier('before-publish')),
      );
      expect(barriers.map((barrier) => barrier.position)).toEqual([
        competePosition,
        competePosition,
        competePosition,
      ]);
      for (const worker of competitors) worker.sendGo();
      const results = (await Promise.all(competitors.map((worker) => worker.waitResult()))).map(
        (message) => resultOf(message) as {
          status: string;
          fact?: unknown;
          reason?: string;
        },
      );
      await Promise.all(competitors.map((worker) => worker.waitExit()));
      const winners = results.filter((result) => result.status === 'committed');
      const losers = results.filter((result) => result.status === 'rejected');
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(2);
      expect(losers.every((result) => result.reason === 'out_of_order')).toBe(true);
      const winnerIndex = results.findIndex((result) => result.status === 'committed');

      const winnerStore = openJsonlThreadStore({ rootDir: root });
      const afterCompetition = await winnerStore.readCommittedPrefix(threadId);
      expect(afterCompetition).toHaveLength(competePosition);
      expect(afterCompetition.slice(0, readyPrefix.length)).toEqual(readyPrefix);
      expect(afterCompetition[competePosition - 1]!.kind).toBe('thread.head.advanced');
      expect(afterCompetition[competePosition - 1]).toEqual(winners[0]!.fact);
      expect(await readEventPositions(root, threadId)).toEqual(
        Array.from({ length: competePosition }, (_, index) => index + 1),
      );
      const afterCompetitionProjection = await winnerStore.readProjection(threadId);
      expect(afterCompetitionProjection).toMatchObject({
        headSessionId: 's1',
        historicalSessionIds: ['s0'],
        runtimeGeneration: 1,
        succession: null,
        headFrozen: false,
      });
      expect(afterCompetitionProjection.authority).toEqual({
        threadId,
        sessionId: 's1',
        generation: 1,
      });

      // 重复提交同一胜者请求 → duplicate，不追加第二份历史。
      const replay = await winnerStore.commit(competeRequests[winnerIndex]!);
      expect(replay.status).toBe('duplicate');
      expect((await winnerStore.readCommittedPrefix(threadId)).length).toBe(competePosition);

      // 提交后迟到失败不影响新 head。
      const runtime1 = new ThreadRuntime({
        store: winnerStore,
        threadId,
        sessionId: 's1',
        generation: 1,
      });
      const lateFailure = await runtime1.failSuccession(
        'succ-3',
        's1',
        'late-after-commit',
        meta('v62-late-failure'),
      );
      expect(lateFailure).toMatchObject({ status: 'rejected', reason: 'succession_not_active' });
      expect((await winnerStore.readCommittedPrefix(threadId)).length).toBe(competePosition);
      expect((await winnerStore.readProjection(threadId)).headSessionId).toBe('s1');

      // 提交后旧 head 不再写入。
      const oldHeadOutcome = await host0.runCall('old head after commit');
      expect(oldHeadOutcome.status).toBe('rejected');
      expect(oldHeadOutcome.reason).toBe('session_not_authority');
      const oldHeadTool = await new ThreadRuntime({
        store: winnerStore,
        threadId,
        sessionId: 's0',
        generation: 1,
      }).startToolCall({ callId: 'old-head-call', toolName: 'inc_tool' }, meta('v62-old-tool'));
      expect(oldHeadTool).toMatchObject({ status: 'rejected', reason: 'session_not_authority' });
      expect((await winnerStore.readCommittedPrefix(threadId)).length).toBe(competePosition);
    } finally {
      await host0.dispose();
    }
  }, 120_000);

  it('V6-3 宿主工具在四个故障窗口终止后恢复换代：外部计数、工具三态与下一次模型请求分别取证', async () => {
    const cases: Array<{
      readonly phase: string;
      readonly expectedEffects: number;
      readonly expectedStatusAfterRecovery: string;
      readonly reconcile: 'absent' | 'executed' | 'none';
      readonly expectedStatusAfterReconcile: string;
    }> = [
      {
        phase: 'after-call-started',
        expectedEffects: 0,
        expectedStatusAfterRecovery: 'unknown',
        reconcile: 'absent',
        expectedStatusAfterReconcile: 'absent',
      },
      {
        phase: 'after-side-effect',
        expectedEffects: 1,
        expectedStatusAfterRecovery: 'unknown',
        reconcile: 'executed',
        expectedStatusAfterReconcile: 'stored',
      },
      {
        phase: 'before-delivery',
        expectedEffects: 1,
        expectedStatusAfterRecovery: 'stored',
        reconcile: 'none',
        expectedStatusAfterReconcile: 'stored',
      },
      {
        phase: 'after-delivery',
        expectedEffects: 1,
        expectedStatusAfterRecovery: 'delivered',
        reconcile: 'none',
        expectedStatusAfterReconcile: 'delivered',
      },
    ];

    for (const testCase of cases) {
      const root = await roots.make(`agentdev-wo08-v63-${testCase.phase}-`);
      const witnessDir = await roots.make(`agentdev-wo08-v63-witness-${testCase.phase}-`);
      const effectDir = join(witnessDir, 'effects');
      const threadId = `thread-wo08-v63-${testCase.phase}`;
      const sessionId = 's0';
      let store = openJsonlThreadStore({ rootDir: root });
      await createThread(store, { threadId, sessionId, generation: 1 });
      const seededPending = await store.commit(
        inputAccepted({
          threadId,
          expectedPosition: 2,
          idempotencyKey: `k-v63-pending-${testCase.phase}`,
          eventId: `e-v63-pending-${testCase.phase}`,
          cause: 'seed-pending',
          inputId: 'pending-recovery',
        }),
      );
      expect(seededPending.status).toBe('committed');

      const worker = spawnWorker({
        workerScript: hostWorkerScript(),
        linePrefix: '@@WO08@@',
        envKey: 'WO08_HOST_WORKER_INPUT',
        input: {
          rootDir: root,
          witnessDir,
          threadId,
          sessionId,
          generation: 1,
          input: 'trigger tool',
          effectKey: 'effect-1',
          toolCallId: 'call-effect',
          crashes: [testCase.phase],
          idPrefix: 'wo08',
        },
      });
      const barrier = await worker.waitBarrier(testCase.phase);
      expect(barrier.phase).toBe(testCase.phase);
      await worker.kill();

      store = openJsonlThreadStore({ rootDir: root });
      const afterCrashPrefix = await store.readCommittedPrefix(threadId);
      const kinds = afterCrashPrefix.map((fact) => fact.kind);
      expect(kinds.filter((kind) => kind === 'tool.call.started')).toHaveLength(1);
      expect(kinds.includes('tool.result.stored')).toBe(
        testCase.phase === 'before-delivery' || testCase.phase === 'after-delivery',
      );
      expect(kinds.includes('tool.result.delivered')).toBe(testCase.phase === 'after-delivery');
      expect(await totalExternalEffects(effectDir)).toBe(testCase.expectedEffects);
      expect(await externalEffectInvocations(effectDir)).toBe(testCase.expectedEffects);

      const workerRequests = await readModelRequestLog(witnessDir);
      const expectedWorkerRequests =
        testCase.phase === 'before-delivery' || testCase.phase === 'after-delivery' ? 2 : 1;
      expect(workerRequests).toHaveLength(expectedWorkerRequests);
      expect(workerRequests[0]!.messages.map((message) => message.role)).toContain('user');
      expect(workerRequests[0]!.messages.map((message) => message.content)).toContain('trigger tool');
      expect(workerRequests[0]!.messages.every((message) => message.role !== 'tool')).toBe(true);
      if (expectedWorkerRequests === 2) {
        const secondRequest = workerRequests[1]!.messages;
        const toolResultMessage = secondRequest.find(
          (message) => message.role === 'tool' && message.toolCallId === 'call-effect',
        );
        expect(toolResultMessage).toBeDefined();
        expect(toolResultMessage?.content).toContain('effect-1');
      }

      // 连续恢复两代：保持 Thread、当前 Session 与 Inbox，生成新一代执行权。
      const recover1 = await recoverThreadRuntime({
        store,
        threadId,
        fromGeneration: 1,
        meta: meta(`v63-${testCase.phase}-recover-1`),
      });
      expect(recover1.status).toBe('recovered');
      const recover2 = await recoverThreadRuntime({
        store,
        threadId,
        fromGeneration: 2,
        meta: meta(`v63-${testCase.phase}-recover-2`),
      });
      expect(recover2.status).toBe('recovered');
      if (recover2.status !== 'recovered') throw new Error(recover2.message);
      expect(recover2.generation).toBe(3);
      const projectionAfterRecovery = await store.readProjection(threadId);
      expect(projectionAfterRecovery).toMatchObject({
        threadId,
        headSessionId: sessionId,
        runtimeGeneration: 3,
        runtimeStatus: 'running',
        pendingInputIds: ['pending-recovery'],
      });
      expect(projectionAfterRecovery.authority).toEqual({
        threadId,
        sessionId,
        generation: 3,
      });

      const initialOutcome = projectToolOutcomes(await store.readCommittedPrefix(threadId));
      expect(initialOutcome.calls).toHaveLength(1);
      const callId = initialOutcome.calls[0]!.callId;
      expect(initialOutcome.calls[0]!.status).toBe(testCase.expectedStatusAfterRecovery);

      // 注入旧代请求：全部被 fence 拒绝且不产生事实或副作用。
      const prefixBeforeStale = await store.readCommittedPrefix(threadId);
      let staleAdapterCalls = 0;
      const staleAdapter: ToolSideEffectAdapter = {
        execute: async () => {
          staleAdapterCalls += 1;
          return { resultDigest: effectDigestFor('effect-1') };
        },
        reconcile: async () => {
          staleAdapterCalls += 1;
          return { outcome: 'absent' };
        },
      };
      for (const staleGeneration of [1, 2]) {
        const staleRuntime = new ThreadRuntime({
          store,
          threadId,
          sessionId,
          generation: staleGeneration,
        });
        const staleConsume = await staleRuntime.consumeInput(
          'pending-recovery',
          meta(`v63-${testCase.phase}-stale-consume-${staleGeneration}`),
        );
        expect(staleConsume).toMatchObject({ status: 'rejected', reason: 'stale_generation' });
        const staleStart = await staleRuntime.startToolCall(
          { callId: `stale-start-${staleGeneration}`, toolName: 'controlled_effect' },
          meta(`v63-${testCase.phase}-stale-start-${staleGeneration}`),
        );
        expect(staleStart).toMatchObject({ status: 'rejected', reason: 'stale_generation' });
        const staleExecute = await staleRuntime.executeToolCall(
          {
            callId: `stale-exec-${staleGeneration}`,
            toolName: 'controlled_effect',
            input: { effectKey: 'effect-1' },
          },
          staleAdapter,
          meta(`v63-${testCase.phase}-stale-exec-${staleGeneration}`),
        );
        expect(staleExecute).toMatchObject({ status: 'rejected', reason: 'stale_generation' });
        const staleReconcile = await staleRuntime.reconcileToolCall(
          callId,
          staleAdapter,
          meta(`v63-${testCase.phase}-stale-reconcile-${staleGeneration}`),
        );
        expect(staleReconcile).toMatchObject({ status: 'rejected', reason: 'stale_generation' });
        const staleStop = await staleRuntime.stop(
          'stale-stop',
          meta(`v63-${testCase.phase}-stale-stop-${staleGeneration}`),
        );
        expect(staleStop).toMatchObject({ status: 'rejected', reason: 'stale_generation' });
        const staleRecover = await recoverThreadRuntime({
          store,
          threadId,
          fromGeneration: staleGeneration,
          meta: meta(`v63-${testCase.phase}-stale-recover-${staleGeneration}`),
        });
        expect(staleRecover).toMatchObject({ status: 'rejected', reason: 'stale_generation' });
      }
      await expect(
        assembleThreadHost({
          store,
          threadId,
          sessionId,
          generation: 1,
          features: [new FileEffectToolFeature({ effectDir })],
          llm: new RecordingLLM([finalStep('never')]),
        }),
      ).rejects.toMatchObject({ code: 'thread_not_authorized' });
      expect(staleAdapterCalls).toBe(0);
      expect((await store.readCommittedPrefix(threadId)).length).toBe(prefixBeforeStale.length);
      expect(await totalExternalEffects(effectDir)).toBe(testCase.expectedEffects);

      const runtime3 = new ThreadRuntime({ store, threadId, sessionId, generation: 3 });

      // 未知状态在能力方核对前不得自动交付或静默重做。
      if (testCase.expectedStatusAfterRecovery === 'unknown') {
        const cannotDeliver = await runtime3.deliverToolResult(
          callId,
          meta(`v63-${testCase.phase}-deliver-before-reconcile`),
        );
        expect(cannotDeliver).toMatchObject({ status: 'rejected', reason: 'tool_state_conflict' });
        let countingExecute = 0;
        const countingAdapter: ToolSideEffectAdapter = {
          execute: async () => {
            countingExecute += 1;
            return { resultDigest: effectDigestFor('effect-1') };
          },
          reconcile: async () => ({ outcome: 'absent' }),
        };
        const cannotRedo = await runtime3.executeToolCall(
          { callId, toolName: 'controlled_effect', input: { effectKey: 'effect-1' } },
          countingAdapter,
          meta(`v63-${testCase.phase}-redo-before-reconcile`),
        );
        expect(cannotRedo).toMatchObject({ status: 'rejected', reason: 'tool_call_conflict' });
        expect(countingExecute).toBe(0);
      }

      const reconcileCalls = { count: 0 };
      const evidenceAdapter: ToolSideEffectAdapter = {
        execute: async () => {
          throw new Error('evidence adapter must not execute side effects');
        },
        reconcile: async () => {
          reconcileCalls.count += 1;
          const record = await readExternalEffect(effectDir, 'effect-1');
          return record
            ? { outcome: 'executed', resultDigest: record.resultDigest }
            : { outcome: 'absent' };
        },
      };
      if (testCase.reconcile === 'none') {
        const noReconcile = await runtime3.reconcileToolCall(
          callId,
          evidenceAdapter,
          meta(`v63-${testCase.phase}-reconcile-noop`),
        );
        expect(noReconcile.status).toBe('no_reconcile_needed');
        expect(reconcileCalls.count).toBe(0);
      } else {
        const reconciled = await runtime3.reconcileToolCall(
          callId,
          evidenceAdapter,
          meta(`v63-${testCase.phase}-reconcile`),
        );
        expect(reconciled.status).toBe('reconciled');
        if (reconciled.status !== 'reconciled') throw new Error('reconcile did not converge');
        expect(reconciled.outcome).toBe(testCase.reconcile);
        expect(reconciled.call.status).toBe(testCase.expectedStatusAfterReconcile);
        if (testCase.reconcile === 'executed') {
          expect(reconciled.call.resultDigest).toBe(effectDigestFor('effect-1'));
        } else {
          expect(reconciled.call.resultDigest).toBeNull();
        }
        expect(reconcileCalls.count).toBe(1);
        const prefixAfterReconcile = await store.readCommittedPrefix(threadId);
        const again = await runtime3.reconcileToolCall(
          callId,
          evidenceAdapter,
          meta(`v63-${testCase.phase}-reconcile-again`),
        );
        expect(again.status).toBe('no_reconcile_needed');
        expect(reconcileCalls.count).toBe(1);
        expect((await store.readCommittedPrefix(threadId)).length).toBe(prefixAfterReconcile.length);
      }

      const afterReconcileOutcome = projectToolOutcomes(await store.readCommittedPrefix(threadId));
      expect(afterReconcileOutcome.calls[0]).toMatchObject({
        callId,
        status: testCase.expectedStatusAfterReconcile,
      });

      // 换代后的下一次真实模型请求：已存结果不等于模型已收到，未交付结果不得出现在请求中。
      const recoveryFeature = new FileEffectToolFeature({ effectDir });
      const recoveryLlm = new RecordingLLM([finalStep('recovered model final')]);
      const recoveryHost = await assembleThreadHost({
        store,
        threadId,
        sessionId,
        generation: 3,
        features: [recoveryFeature],
        llm: recoveryLlm,
        idFactory: (prefix) => `v63-recover-${testCase.phase}-${prefix}`,
        // 本条验证恢复换代后的下一次模型请求与 pending-recovery 保持未消费：显式关闭步边界注入。
        injectPendingInputs: false,
        config: { name: 'wo08-v63', workspaceDir: witnessDir, projectRoot: witnessDir },
      });
      try {
        const restored = await recoveryHost.restoreFeatureStates('runtime-recovery');
        expect(restored[0]).toMatchObject({ featureId: 'wo08-effect', status: 'restored' });
        const recoveredCall = await recoveryHost.runCall('after recovery');
        expect(recoveredCall.status, JSON.stringify(recoveredCall.error)).toBe('completed');
        expect(recoveredCall.response).toBe('recovered model final');
        expect(recoveryLlm.requests).toHaveLength(1);
        const requestMessages = recoveryLlm.requests[0]!.messages;
        const requestToolMessages = toolMessagesOf(requestMessages);
        const requestText = requestMessages.map((message) => message.content).join('\n');
        expect(requestText).toContain('after recovery');
        // Thread-Owned 恢复：已提交的调用块与真实结果块按账本重放；结果尚未提交的
        // 窗口只允许以显式“未知/结果不可用、未重做”占位闭合工具结构。
        expect(requestToolMessages).toHaveLength(1);
        expect(
          requestMessages.some(
            (message) =>
              message.role === 'assistant'
              && Array.isArray(message.toolCalls)
              && message.toolCalls.some((call) => call.name === 'controlled_effect'),
          ),
        ).toBe(true);
        const requestToolEnvelope = JSON.parse(requestToolMessages[0]!.content) as {
          success?: boolean;
          result?: unknown;
          error?: unknown;
        };
        if (testCase.phase === 'before-delivery' || testCase.phase === 'after-delivery') {
          expect(requestToolEnvelope.success).toBe(true);
          expect(JSON.stringify(requestToolEnvelope.result)).toContain('effect-1');
          expect(requestText).toContain(effectDigestFor('effect-1'));
        } else {
          expect(requestToolEnvelope.success).toBe(false);
          expect(requestText).not.toContain(effectDigestFor('effect-1'));
          expect(requestText).not.toContain('host worker done');
        }
        const latestDecision = (await store.readDecisions(threadId)).decisions.at(-1)!;
        expect(latestDecision).toMatchObject({
          sessionId,
          generation: 3,
          compositionRevision: 1,
        });
        expect(latestDecision.featureStateRefs.map((ref) => ref.featureId)).toEqual([
          'wo08-effect',
        ]);
      } finally {
        await recoveryHost.dispose();
      }

      // 显式交付与幂等保护：已有结果与模型已收到分离，同一调用不重做副作用。
      const storedBeforeDeliver = (await store.readCommittedPrefix(threadId)).length;
      const beforeDeliverOutcome = projectToolOutcomes(await store.readCommittedPrefix(threadId));
      if (beforeDeliverOutcome.calls[0]!.status === 'stored') {
        const delivered = await runtime3.deliverToolResult(
          callId,
          meta(`v63-${testCase.phase}-deliver`),
        );
        expect(delivered.status).toBe('committed');
        const deliveredOutcome = projectToolOutcomes(await store.readCommittedPrefix(threadId));
        expect(deliveredOutcome.calls[0]).toMatchObject({
          callId,
          status: 'delivered',
        });
        const repeatDeliver = await runtime3.deliverToolResult(
          callId,
          meta(`v63-${testCase.phase}-deliver-repeat`),
        );
        expect(repeatDeliver).toMatchObject({ status: 'rejected', reason: 'tool_state_conflict' });
      } else {
        expect((await store.readCommittedPrefix(threadId)).length).toBe(storedBeforeDeliver);
        const rejectedDeliver = await runtime3.deliverToolResult(
          callId,
          meta(`v63-${testCase.phase}-deliver-rejected`),
        );
        expect(rejectedDeliver).toMatchObject({ status: 'rejected', reason: 'tool_state_conflict' });
      }
      let postDeliveryExecute = 0;
      const postDeliveryAdapter: ToolSideEffectAdapter = {
        execute: async () => {
          postDeliveryExecute += 1;
          return { resultDigest: effectDigestFor('effect-1') };
        },
        reconcile: async () => ({ outcome: 'absent' }),
      };
      const repeatExecute = await runtime3.executeToolCall(
        { callId, toolName: 'controlled_effect', input: { effectKey: 'effect-1' } },
        postDeliveryAdapter,
        meta(`v63-${testCase.phase}-execute-repeat`),
      );
      expect(repeatExecute).toMatchObject({ status: 'rejected', reason: 'tool_call_conflict' });
      expect(postDeliveryExecute).toBe(0);
      expect(await totalExternalEffects(effectDir)).toBe(testCase.expectedEffects);
      expect(await externalEffectInvocations(effectDir)).toBe(testCase.expectedEffects);

      // 再次恢复换代保持已收敛回执证据，不增副作用。
      const finalStatus = projectToolOutcomes(await store.readCommittedPrefix(threadId)).calls[0]!
        .status;
      const recover3 = await recoverThreadRuntime({
        store,
        threadId,
        fromGeneration: 3,
        meta: meta(`v63-${testCase.phase}-recover-3`),
      });
      expect(recover3.status).toBe('recovered');
      const finalProjection = await store.readProjection(threadId);
      expect(finalProjection).toMatchObject({
        runtimeGeneration: 4,
        headSessionId: sessionId,
        pendingInputIds: ['pending-recovery'],
      });
      expect(
        projectToolOutcomes(await store.readCommittedPrefix(threadId)).calls[0]!.status,
      ).toBe(finalStatus);
      expect(await totalExternalEffects(effectDir)).toBe(testCase.expectedEffects);
      const staleAfterFinal = await new ThreadRuntime({
        store,
        threadId,
        sessionId,
        generation: 3,
      }).deliverToolResult(callId, meta(`v63-${testCase.phase}-stale-deliver-final`));
      expect(staleAfterFinal).toMatchObject({ status: 'rejected', reason: 'stale_generation' });
      expect(await totalExternalEffects(effectDir)).toBe(testCase.expectedEffects);
    }

    // 交付证据被拒回归：模型请求虽成功返回，但交付证据提交被运行时停止拒绝时，
    // 账本不得伪造 delivered；结果保持 stored。
    const rejectRoot = await roots.make('agentdev-wo08-v63-v63-reject-');
    const rejectThread = 'thread-wo08-v63-delivery-rejected';
    const rejectStore = openJsonlThreadStore({ rootDir: rejectRoot });
    await createThread(rejectStore, { threadId: rejectThread, sessionId: 's0', generation: 1 });
    const rejectFeature = new CounterFeature();
    const rejectLlm = new RecordingLLM([
      toolCallStep([{ id: 'v63-reject-inc', name: 'inc_tool', arguments: {} }]),
      finalStep('response received before runtime stopped'),
    ]);
    const rejectHost = await assembleThreadHost({
      store: rejectStore,
      threadId: rejectThread,
      sessionId: 's0',
      generation: 1,
      features: [rejectFeature],
      llm: rejectLlm,
      idFactory: (prefix) => `v63-reject-${prefix}`,
      runtimeBarrier: async (context) => {
        if (context.phase === 'before-delivery') {
          const stopped = await new ThreadRuntime({
            store: rejectStore,
            threadId: rejectThread,
            sessionId: 's0',
            generation: 1,
          }).stop('pre-delivery-stop', meta('v63-reject-stop'));
          expect(stopped.status).toBe('committed');
        }
      },
      config: { name: 'wo08-v63-reject', workspaceDir: rejectRoot, projectRoot: rejectRoot },
    });
    try {
      const rejectOutcome = await rejectHost.runCall('deliver rejection');
      expect(rejectOutcome.status).toBe('error');
      expect(rejectOutcome.reason).toBe('tool_execution_failed');
      expect(rejectLlm.requests).toHaveLength(2);
      expect(
        rejectLlm.requests[1]!.messages.some(
          (message) => message.role === 'tool' && message.toolCallId === 'v63-reject-inc',
        ),
      ).toBe(true);
      expect(toolMessagesOf(rejectHost.getMessages())).toHaveLength(1);
      const rejectPrefix = await rejectStore.readCommittedPrefix(rejectThread);
      expect(rejectPrefix.some((fact) => fact.kind === 'tool.result.stored')).toBe(true);
      expect(rejectPrefix.some((fact) => fact.kind === 'tool.result.delivered')).toBe(false);
      expect(projectToolOutcomes(rejectPrefix).calls[0]?.status).toBe('stored');
    } finally {
      await rejectHost.dispose();
    }

    // 真实进程窗口 A（正向）：正常宿主工具调用取得下一次包含工具结果的模型响应后
    // 才提交 delivered。
    const positiveRoot = await roots.make('agentdev-wo08-v63-positive-');
    const positiveWitness = await roots.make('agentdev-wo08-v63-positive-witness-');
    const positiveEffects = join(positiveWitness, 'effects');
    const positiveThread = 'thread-wo08-v63-positive';
    const positiveStore = openJsonlThreadStore({ rootDir: positiveRoot });
    await createThread(positiveStore, { threadId: positiveThread, sessionId: 's0', generation: 1 });
    const positiveWorker = spawnWorker({
      workerScript: hostWorkerScript(),
      linePrefix: '@@WO08@@',
      envKey: 'WO08_HOST_WORKER_INPUT',
      input: {
        rootDir: positiveRoot,
        witnessDir: positiveWitness,
        threadId: positiveThread,
        sessionId: 's0',
        generation: 1,
        input: 'positive tool request',
        effectKey: 'effect-1',
        toolCallId: 'call-effect',
        crashes: [],
        idPrefix: 'wo08-positive',
      },
    });
    const positiveResult = resultOf(await positiveWorker.waitResult()) as {
      readonly status: string;
      readonly reason: string;
    };
    await positiveWorker.waitExit();
    expect(positiveResult.status).toBe('completed');
    expect(positiveResult.reason).toBe('completed');
    const positiveRequests = await readModelRequestLog(positiveWitness);
    expect(positiveRequests).toHaveLength(2);
    const positiveSecondRequest = positiveRequests[1]!.messages;
    expect(
      positiveSecondRequest.find(
        (message) => message.role === 'tool' && message.toolCallId === 'call-effect',
      )?.content,
    ).toContain('effect-1');
    const positivePrefix = await positiveStore.readCommittedPrefix(positiveThread);
    expect(positivePrefix.filter((fact) => fact.kind === 'tool.result.delivered')).toHaveLength(1);
    expect(projectToolOutcomes(positivePrefix).calls[0]?.status).toBe('delivered');
    expect(await totalExternalEffects(positiveEffects)).toBe(1);

    // 真实进程窗口 B（负向）：在工具结果已存、已写入上下文但尚未进入下一次
    // llm.chat 之前终止进程 → 无下一次请求，不得确认 delivered；旧代拒绝且不重做副作用。
    const beforeReqRoot = await roots.make('agentdev-wo08-v63-before-next-request-');
    const beforeReqWitness = await roots.make('agentdev-wo08-v63-before-next-request-witness-');
    const beforeReqEffects = join(beforeReqWitness, 'effects');
    const beforeReqThread = 'thread-wo08-v63-before-next-request';
    let beforeReqStore = openJsonlThreadStore({ rootDir: beforeReqRoot });
    await createThread(beforeReqStore, { threadId: beforeReqThread, sessionId: 's0', generation: 1 });
    const beforeReqWorker = spawnWorker({
      workerScript: hostWorkerScript(),
      linePrefix: '@@WO08@@',
      envKey: 'WO08_HOST_WORKER_INPUT',
      input: {
        rootDir: beforeReqRoot,
        witnessDir: beforeReqWitness,
        threadId: beforeReqThread,
        sessionId: 's0',
        generation: 1,
        input: 'crash before next model request',
        effectKey: 'effect-1',
        toolCallId: 'call-effect',
        crashes: ['before-next-model-request'],
        gateBeforeNextModelRequest: true,
        idPrefix: 'wo08-before-req',
      },
    });
    await beforeReqWorker.waitBarrier('before-next-model-request');
    await beforeReqWorker.kill();
    beforeReqStore = openJsonlThreadStore({ rootDir: beforeReqRoot });
    const beforeReqRequests = await readModelRequestLog(beforeReqWitness);
    expect(beforeReqRequests).toHaveLength(1);
    const beforeReqPrefix = await beforeReqStore.readCommittedPrefix(beforeReqThread);
    expect(beforeReqPrefix.some((fact) => fact.kind === 'tool.result.stored')).toBe(true);
    expect(beforeReqPrefix.some((fact) => fact.kind === 'tool.result.delivered')).toBe(false);
    expect(projectToolOutcomes(beforeReqPrefix).calls[0]?.status).toBe('stored');
    expect(await totalExternalEffects(beforeReqEffects)).toBe(1);
    const beforeReqCallId = projectToolOutcomes(beforeReqPrefix).calls[0]!.callId;
    const beforeReqRecover = await recoverThreadRuntime({
      store: beforeReqStore,
      threadId: beforeReqThread,
      fromGeneration: 1,
      meta: meta('v63-before-req-recover'),
    });
    expect(beforeReqRecover.status).toBe('recovered');
    const beforeReqPrefixAfterRecover = await beforeReqStore.readCommittedPrefix(beforeReqThread);
    expect(
      beforeReqPrefixAfterRecover.filter((fact) => fact.kind === 'tool.result.delivered'),
    ).toHaveLength(0);
    const staleBeforeReqDeliver = await new ThreadRuntime({
      store: beforeReqStore,
      threadId: beforeReqThread,
      sessionId: 's0',
      generation: 1,
    }).deliverToolResult(beforeReqCallId, meta('v63-before-req-stale-deliver'));
    expect(staleBeforeReqDeliver).toMatchObject({ status: 'rejected', reason: 'stale_generation' });
    let redoCalls = 0;
    const staleBeforeReqExecute = await new ThreadRuntime({
      store: beforeReqStore,
      threadId: beforeReqThread,
      sessionId: 's0',
      generation: 1,
    }).executeToolCall(
      { callId: beforeReqCallId, toolName: 'controlled_effect', input: { effectKey: 'effect-1' } },
      {
        execute: async () => {
          redoCalls += 1;
          return { resultDigest: effectDigestFor('effect-1') };
        },
        reconcile: async () => ({ outcome: 'absent' }),
      },
      meta('v63-before-req-stale-execute'),
    );
    expect(staleBeforeReqExecute).toMatchObject({
      status: 'rejected',
      reason: 'stale_generation',
    });
    expect(redoCalls).toBe(0);
    expect(await totalExternalEffects(beforeReqEffects)).toBe(1);
    expect((await beforeReqStore.readCommittedPrefix(beforeReqThread)).length).toBe(
      beforeReqPrefixAfterRecover.length,
    );
    // 新代恢复宿主按已提交块重放结果；只有下一次模型请求成功取得响应后才确认 delivered，
    // 崩溃当下仍保持 stored，且旧结果不会触发副作用重做。
    const beforeReqLlm = new RecordingLLM([finalStep('after before-request crash')]);
    const beforeReqRecoveryHost = await assembleThreadHost({
      store: beforeReqStore,
      threadId: beforeReqThread,
      sessionId: 's0',
      generation: 2,
      features: [new FileEffectToolFeature({ effectDir: beforeReqEffects }), new StepStartGateFeature()],
      llm: beforeReqLlm,
      idFactory: (prefix) => `v63-before-req-recover-${prefix}`,
      config: { name: 'wo08-v63-before-req', workspaceDir: beforeReqWitness, projectRoot: beforeReqWitness },
    });
    try {
      await beforeReqRecoveryHost.restoreFeatureStates('runtime-recovery');
      const beforeReqRecoveredCall = await beforeReqRecoveryHost.runCall('after recovery');
      expect(beforeReqRecoveredCall.status).toBe('completed');
      expect(
        beforeReqLlm.requests[0]!.messages.some(
          (message) =>
            message.role === 'tool'
            && message.toolCallId === 'call-effect'
            && String(message.content).includes('effect-1'),
        ),
      ).toBe(true);
      const afterRecoverOutcome = projectToolOutcomes(
        await beforeReqStore.readCommittedPrefix(beforeReqThread),
      );
      expect(afterRecoverOutcome.calls.find((call) => call.callId === beforeReqCallId)?.status).toBe(
        'delivered',
      );
      expect(await totalExternalEffects(beforeReqEffects)).toBe(1);
    } finally {
      await beforeReqRecoveryHost.dispose();
    }

    // 真实进程窗口 C（负向）：下一次模型请求失败未取得响应 → 不得确认 delivered。
    const failReqRoot = await roots.make('agentdev-wo08-v63-fail-next-request-');
    const failReqWitness = await roots.make('agentdev-wo08-v63-fail-next-request-witness-');
    const failReqEffects = join(failReqWitness, 'effects');
    const failReqThread = 'thread-wo08-v63-fail-next-request';
    const failReqStore = openJsonlThreadStore({ rootDir: failReqRoot });
    await createThread(failReqStore, { threadId: failReqThread, sessionId: 's0', generation: 1 });
    const failReqWorker = spawnWorker({
      workerScript: hostWorkerScript(),
      linePrefix: '@@WO08@@',
      envKey: 'WO08_HOST_WORKER_INPUT',
      input: {
        rootDir: failReqRoot,
        witnessDir: failReqWitness,
        threadId: failReqThread,
        sessionId: 's0',
        generation: 1,
        input: 'second model request fails',
        effectKey: 'effect-1',
        toolCallId: 'call-effect',
        crashes: [],
        failSecondModelRequest: true,
        idPrefix: 'wo08-fail-req',
      },
    });
    const failReqResult = resultOf(await failReqWorker.waitResult()) as {
      readonly status: string;
      readonly reason: string;
    };
    await failReqWorker.waitExit();
    expect(failReqResult.status).toBe('error');
    expect(failReqResult.reason).toBe('model_request_failed');
    const failReqRequests = await readModelRequestLog(failReqWitness);
    expect(failReqRequests).toHaveLength(2);
    expect(
      failReqRequests[1]!.messages.find(
        (message) => message.role === 'tool' && message.toolCallId === 'call-effect',
      ),
    ).toBeDefined();
    const failReqPrefix = await failReqStore.readCommittedPrefix(failReqThread);
    expect(failReqPrefix.some((fact) => fact.kind === 'tool.result.stored')).toBe(true);
    expect(failReqPrefix.some((fact) => fact.kind === 'tool.result.delivered')).toBe(false);
    expect(projectToolOutcomes(failReqPrefix).calls[0]?.status).toBe('stored');
    expect(await totalExternalEffects(failReqEffects)).toBe(1);
  }, 300_000);

  it('V6-9 提交前/已提交未投影/投影完成未回执终止，滞后与损坏快照重放及双 head 顺序敏感一致', async () => {
    const templateRoot = await roots.make('agentdev-wo08-v69-template-');
    const threadId = 'thread-wo08-v69';
    const seedStore = openJsonlThreadStore({ rootDir: templateRoot });
    const commitSeed = async (request: ThreadEventCommitRequest): Promise<void> => {
      const result = await seedStore.commit(request);
      if (result.status !== 'committed') {
        throw new Error(
          `seed commit failed: ${result.status} ${'reason' in result ? result.reason : ''}`,
        );
      }
    };
    await commitSeed(
      threadCreated({
        threadId,
        expectedPosition: 1,
        idempotencyKey: 'k-v69-create',
        eventId: 'e-v69-create',
        cause: 'create',
        initialSessionId: 's0',
        generation: 1,
      }),
    );
    await commitSeed(
      successionRequested({
        threadId,
        expectedPosition: 2,
        idempotencyKey: 'k-v69-s1-req',
        eventId: 'e-v69-s1-req',
        cause: 'succession',
        successionId: 'succ-v69-1',
        candidateSessionId: 's1',
      }),
    );
    await commitSeed(
      successorPrepared({
        threadId,
        expectedPosition: 3,
        idempotencyKey: 'k-v69-s1-prep',
        eventId: 'e-v69-s1-prep',
        cause: 'succession',
        successionId: 'succ-v69-1',
        candidateSessionId: 's1',
      }),
    );
    await commitSeed(
      successorReady({
        threadId,
        expectedPosition: 4,
        idempotencyKey: 'k-v69-s1-ready',
        eventId: 'e-v69-s1-ready',
        cause: 'succession',
        successionId: 'succ-v69-1',
        candidateSessionId: 's1',
      }),
    );
    await commitSeed(
      headAdvanced({
        threadId,
        expectedPosition: 5,
        idempotencyKey: 'k-v69-s1-adv',
        eventId: 'e-v69-s1-adv',
        cause: 'succession',
        successionId: 'succ-v69-1',
        fromSessionId: 's0',
        toSessionId: 's1',
      }),
    );
    await commitSeed(
      inputAccepted({
        threadId,
        expectedPosition: 6,
        idempotencyKey: 'k-v69-in',
        eventId: 'e-v69-in',
        cause: 'input',
        inputId: 'v69-input',
      }),
    );
    await commitSeed(
      inputConsumed({
        threadId,
        expectedPosition: 7,
        idempotencyKey: 'k-v69-consumed',
        eventId: 'e-v69-consumed',
        cause: 'input',
        inputId: 'v69-input',
        sessionId: 's1',
      }),
    );
    await commitSeed(
      successionRequested({
        threadId,
        expectedPosition: 8,
        idempotencyKey: 'k-v69-s2-req',
        eventId: 'e-v69-s2-req',
        cause: 'succession',
        successionId: 'succ-v69-2',
        candidateSessionId: 's2',
      }),
    );
    await commitSeed(
      successorPrepared({
        threadId,
        expectedPosition: 9,
        idempotencyKey: 'k-v69-s2-prep',
        eventId: 'e-v69-s2-prep',
        cause: 'succession',
        successionId: 'succ-v69-2',
        candidateSessionId: 's2',
      }),
    );
    await commitSeed(
      successorReady({
        threadId,
        expectedPosition: 10,
        idempotencyKey: 'k-v69-s2-ready',
        eventId: 'e-v69-s2-ready',
        cause: 'succession',
        successionId: 'succ-v69-2',
        candidateSessionId: 's2',
      }),
    );

    const prefixBefore = await seedStore.readCommittedPrefix(threadId);
    expect(prefixBefore).toHaveLength(10);
    const snapshotBefore = (await createFileStoreTestSupport(templateRoot).readSnapshotText(threadId)) as string;
    const beforeProjection = await seedStore.readProjection(threadId);
    expect(beforeProjection).toMatchObject({
      headSessionId: 's1',
      historicalSessionIds: ['s0'],
      succession: {
        successionId: 'succ-v69-2',
        candidateSessionId: 's2',
        phase: 'ready',
      },
      runtimeGeneration: 1,
    });

    const advanceRequest = headAdvanced({
      threadId,
      expectedPosition: 11,
      idempotencyKey: 'k-v69-adv-2',
      eventId: 'e-v69-adv-2',
      cause: 'succession',
      successionId: 'succ-v69-2',
      fromSessionId: 's1',
      toSessionId: 's2',
    });

    for (const phase of ['before-publish', 'after-publish', 'after-projection'] as const) {
      const phaseParent = await roots.make(`agentdev-wo08-v69-${phase}-`);
      const phaseRoot = join(phaseParent, 'store');
      await mkdir(phaseRoot, { recursive: true });
      await cp(templateRoot, phaseRoot, { recursive: true });

      const worker = spawnWorker({
        workerScript: commitWorkerScript(),
        linePrefix: '@@WO02@@',
        envKey: 'WO02_WORKER_INPUT',
        input: {
          rootDir: phaseRoot,
          request: advanceRequest,
          gates: [],
          crashes: [phase],
        },
      });
      const barrier = await worker.waitBarrier(phase);
      expect(barrier.position).toBe(11);
      await worker.kill();

      const reopened = openJsonlThreadStore({ rootDir: phaseRoot });
      const support = createFileStoreTestSupport(phaseRoot);
      const prefixAfter = await reopened.readCommittedPrefix(threadId);
      const filesAfter = await readEventPositions(phaseRoot, threadId);

      if (phase === 'before-publish') {
        expect(prefixAfter).toEqual(prefixBefore);
        expect(filesAfter).toEqual(
          Array.from({ length: 10 }, (_, index) => index + 1),
        );
        expect(await support.readSnapshotText(threadId)).toBe(snapshotBefore);
      } else if (phase === 'after-publish') {
        expect(prefixAfter).toHaveLength(11);
        expect(prefixAfter.slice(0, 10)).toEqual(prefixBefore);
        expect(prefixAfter[10]).toMatchObject({
          position: 11,
          kind: 'thread.head.advanced',
          payload: {
            successionId: 'succ-v69-2',
            fromSessionId: 's1',
            toSessionId: 's2',
          },
        });
        expect(filesAfter).toEqual(
          Array.from({ length: 11 }, (_, index) => index + 1),
        );
        expect(await support.readSnapshotText(threadId)).toBe(snapshotBefore);
      } else {
        expect(prefixAfter).toHaveLength(11);
        expect(prefixAfter[10]).toMatchObject({
          position: 11,
          kind: 'thread.head.advanced',
        });
        expect(filesAfter).toEqual(
          Array.from({ length: 11 }, (_, index) => index + 1),
        );
      }

      const zeroBased = rebuildFrameworkControlProjection(prefixAfter);
      const validation = validateCommittedPrefix(prefixAfter);
      expect(validation.valid).toBe(true);
      if (!validation.valid) throw new Error(validation.message);
      expect(validation.projection).toEqual(zeroBased);
      expect(zeroBased).toEqual(oracleProjection(prefixAfter));

      const recovered = await reopened.recoverProjection(threadId);
      expect(recovered.projection).toEqual(zeroBased);
      expect(recovered.snapshotStatus).toBe('hit');
      if (phase === 'before-publish') {
        expect(recovered.snapshotThrough).toBe(10);
        expect(recovered.projection.headSessionId).toBe('s1');
      } else if (phase === 'after-publish') {
        expect(recovered.source).toBe('snapshot-tail');
        expect(recovered.snapshotThrough).toBe(10);
        expect(recovered.projection).toMatchObject({
          headSessionId: 's2',
          historicalSessionIds: ['s0', 's1'],
          succession: null,
          runtimeGeneration: 1,
        });
      } else {
        expect(recovered.source).toBe('snapshot-tail');
        expect(recovered.snapshotThrough).toBe(11);
        expect(recovered.projection).toMatchObject({
          headSessionId: 's2',
          historicalSessionIds: ['s0', 's1'],
        });
      }
      expect(await reopened.readProjection(threadId)).toEqual(zeroBased);

      // 损坏快照 → invalid 回退；删除快照 → missing 重建；两者都与零起点一致。
      await support.writeSnapshotText(threadId, '{"broken":');
      const corrupted = await reopened.recoverProjection(threadId);
      expect(corrupted).toMatchObject({ source: 'rebuild', snapshotStatus: 'invalid' });
      expect(corrupted.projection).toEqual(zeroBased);
      await support.deleteSnapshot(threadId);
      const missing = await reopened.recoverProjection(threadId);
      expect(missing).toMatchObject({ source: 'rebuild', snapshotStatus: 'missing' });
      expect(missing.projection).toEqual(zeroBased);

      // 滞后/丢弃/损坏快照后重放同一命令：提交前恰好补一份；提交后只 duplicate。
      const replay = await reopened.commit(advanceRequest);
      if (phase === 'before-publish') {
        expect(replay.status).toBe('committed');
        if (replay.status !== 'committed') throw new Error('replay did not commit');
        expect(replay.fact.position).toBe(11);
        const finalPrefix = await reopened.readCommittedPrefix(threadId);
        expect(finalPrefix).toHaveLength(11);
        expect(finalPrefix[10]).toEqual(replay.fact);
        expect(await readEventPositions(phaseRoot, threadId)).toEqual(
          Array.from({ length: 11 }, (_, index) => index + 1),
        );
        const replayAgain = await reopened.commit(advanceRequest);
        expect(replayAgain.status).toBe('duplicate');
        expect((await reopened.readCommittedPrefix(threadId)).length).toBe(11);
        expect(await reopened.readProjection(threadId)).toEqual(
          rebuildFrameworkControlProjection(finalPrefix),
        );
        expect(await reopened.readProjection(threadId)).toEqual(oracleProjection(finalPrefix));
      } else {
        expect(replay.status).toBe('duplicate');
        if (replay.status !== 'duplicate') throw new Error('expected duplicate');
        expect(replay.fact).toEqual(prefixAfter[10]);
        expect((await reopened.readCommittedPrefix(threadId)).length).toBe(11);
        expect(await readEventPositions(phaseRoot, threadId)).toEqual(
          Array.from({ length: 11 }, (_, index) => index + 1),
        );
      }

      // 两个不同 head 的顺序敏感序列：逆序不可冒充合法前缀，且前后投影 head 不同。
      const finalPrefix = await reopened.readCommittedPrefix(threadId);
      const finalProjection = await reopened.readProjection(threadId);
      expect(finalProjection).toMatchObject({
        headSessionId: 's2',
        historicalSessionIds: ['s0', 's1'],
      });
      expect(beforeProjection.headSessionId).toBe('s1');
      expect(finalProjection.headSessionId).not.toBe(beforeProjection.headSessionId);
      const reversedValidation = validateCommittedPrefix([...finalPrefix].reverse());
      expect(reversedValidation.valid).toBe(false);
    }
  }, 120_000);
});
