/**
 * WO-06 固定契约测试（Binding、分支隔离、游标断线对账与快照重放）。
 *
 * 覆盖真实 store / ThreadBindings / ThreadRuntime / branchThread /
 * ThreadCursorReconciler，不使用 sleep 猜时序；外部结果与业务处理计数留在账本外。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ThreadBindings,
  ThreadCursorReconciler,
  ThreadEventStore,
  openJsonlThreadStore,
  ThreadFeatureComposition,
  ThreadOwnedValidationError,
  ThreadRuntime,
  branchThread,
  commitThreadEvent,
  projectBindings,
  projectThreadBranch,
  rebuildFrameworkControlProjection,
  recoverThreadRuntime,
  threadPrefixDigest,
  validateCommittedPrefix,
} from '../../src/core/thread-owned/index.js';
import type {
  BindingProjection,
  EventEnvelope,
  ThreadEventCommitRequest,
  ThreadEventCommitResult,
} from '../../src/core/thread-owned/index.js';
import {
  THREAD_A,
  THREAD_B,
  bindingCreated,
  bindingResultDelivered,
  bindingResultReceived,
  headAdvanced,
  inputAccepted,
  inputConsumed,
  runtimeRecovered,
  runtimeStopped,
  successorPrepared,
  successorReady,
  successionRequested,
  postHocBranchLineageRequest,
  threadArchived,
  threadCreated,
} from './helpers.js';
import { createFileStoreTestSupport } from './file-store-test-support.js';

const roots: string[] = [];

async function makeStore(): Promise<{ root: string; store: ThreadEventStore }> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-wo06-'));
  roots.push(root);
  return { root, store: openJsonlThreadStore({ rootDir: root }) };
}

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

let counter = 0;

function nextMeta(): { idempotencyKey: string; eventId: string; cause: string } {
  counter += 1;
  return {
    idempotencyKey: `contract-k-${counter}`,
    eventId: `contract-e-${counter}`,
    cause: 'contract-test',
  };
}

function expectCommitted(result: ThreadEventCommitResult): EventEnvelope {
  expect(result.status).toBe('committed');
  if (result.status !== 'committed') {
    throw new Error(`expected committed, got ${result.status}`);
  }
  return result.fact;
}

async function createThread(
  store: ThreadEventStore,
  threadId: string,
  initialSessionId = 'session-0',
  generation = 1,
): Promise<EventEnvelope> {
  return expectCommitted(
    await store.commit(
      threadCreated({
        threadId,
        expectedPosition: 1,
        ...nextMeta(),
        initialSessionId,
        generation,
      }),
    ),
  );
}

async function commitControl(
  store: ThreadEventStore,
  threadId: string,
  build: (options: {
    threadId: string;
    expectedPosition: number;
    expectedGeneration: number;
    idempotencyKey: string;
    eventId: string;
    cause: string;
  }) => ThreadEventCommitRequest,
  expectedGeneration = 1,
): Promise<ThreadEventCommitResult> {
  const prefix = await store.readCommittedPrefix(threadId);
  return store.commit(
    build({
      threadId,
      expectedPosition: prefix.length + 1,
      expectedGeneration,
      ...nextMeta(),
    }),
  );
}

async function acceptInput(
  store: ThreadEventStore,
  threadId: string,
  inputId: string,
): Promise<EventEnvelope> {
  return expectCommitted(
    await commitControl(store, threadId, (options) =>
      inputAccepted({ ...options, inputId }),
    ),
  );
}

async function advanceHead(
  store: ThreadEventStore,
  threadId: string,
  fromSessionId: string,
  toSessionId: string,
  successionId: string,
): Promise<void> {
  expectCommitted(
    await commitControl(store, threadId, (options) =>
      successionRequested({ ...options, successionId, candidateSessionId: toSessionId }),
    ),
  );
  expectCommitted(
    await commitControl(store, threadId, (options) =>
      successorPrepared({ ...options, successionId, candidateSessionId: toSessionId }),
    ),
  );
  expectCommitted(
    await commitControl(store, threadId, (options) =>
      successorReady({ ...options, successionId, candidateSessionId: toSessionId }),
    ),
  );
  expectCommitted(
    await commitControl(store, threadId, (options) =>
      headAdvanced({
        ...options,
        successionId,
        fromSessionId,
        toSessionId,
      }),
    ),
  );
}

function findBinding(bindings: readonly BindingProjection[], bindingId: string): BindingProjection {
  const binding = bindings.find((candidate) => candidate.bindingId === bindingId);
  if (!binding) throw new Error(`missing binding ${bindingId}`);
  return binding;
}

describe('WO-06 Binding 归属、结果路由与接续', () => {
  it('Binding 跨 Session 接续保持 Thread 归属，不重复创建外部工作，程序/模型已知分离', async () => {
    const { store } = await makeStore();
    await createThread(store, THREAD_A);
    const bindings0 = new ThreadBindings({
      store,
      threadId: THREAD_A,
      sessionId: 'session-0',
      generation: 1,
    });

    const created = await bindings0.createBinding(
      {
        bindingId: 'binding-1',
        capability: 'external-job',
        externalId: 'ext-1',
        recipient: 'recipient-a',
      },
      nextMeta(),
    );
    expect(created.status).toBe('created');
    if (created.status === 'created') {
      expect(created.binding.status).toBe('created');
      expect(created.binding.programKnowsResult).toBe(false);
      expect(created.binding.modelKnowsResult).toBe(false);
    }

    const duplicateId = await bindings0.createBinding(
      {
        bindingId: 'binding-1',
        capability: 'other-job',
        externalId: 'ext-2',
        recipient: 'recipient-a',
      },
      nextMeta(),
    );
    expect(duplicateId).toMatchObject({ status: 'rejected', reason: 'binding_conflict' });

    const duplicateExternal = await bindings0.createBinding(
      {
        bindingId: 'binding-2',
        capability: 'external-job',
        externalId: 'ext-1',
        recipient: 'recipient-a',
      },
      nextMeta(),
    );
    expect(duplicateExternal).toMatchObject({
      status: 'rejected',
      reason: 'binding_external_conflict',
    });

    // 接续冻结期间：程序仍可记录外部结果（程序已知），但旧 head 不能交付给模型。
    expectCommitted(
      await commitControl(store, THREAD_A, (options) =>
        successionRequested({
          ...options,
          successionId: 'succ-1',
          candidateSessionId: 'session-1',
        }),
      ),
    );
    const received = await bindings0.receiveResult(
      {
        bindingId: 'binding-1',
        recipient: 'recipient-a',
        resultDigest: 'sha256:result-1',
      },
      nextMeta(),
    );
    expect(received.status).toBe('received');
    if (received.status === 'received') {
      expect(received.binding.status).toBe('received');
      expect(received.binding.programKnowsResult).toBe(true);
      expect(received.binding.modelKnowsResult).toBe(false);
      expect(received.binding.resultDigest).toBe('sha256:result-1');
    }
    const frozenDeliver = await bindings0.deliverResult(
      {
        bindingId: 'binding-1',
        recipient: 'recipient-a',
        resultDigest: 'sha256:result-1',
      },
      nextMeta(),
    );
    expect(frozenDeliver).toMatchObject({ status: 'rejected', reason: 'succession_active' });

    expectCommitted(
      await commitControl(store, THREAD_A, (options) =>
        successorReady({
          ...options,
          successionId: 'succ-1',
          candidateSessionId: 'session-1',
        }),
      ),
    );
    expectCommitted(
      await commitControl(store, THREAD_A, (options) =>
        headAdvanced({
          ...options,
          successionId: 'succ-1',
          fromSessionId: 'session-0',
          toSessionId: 'session-1',
        }),
      ),
    );

    const bindings1 = new ThreadBindings({
      store,
      threadId: THREAD_A,
      sessionId: 'session-1',
      generation: 1,
    });

    // 旧 Session 只读，不能交付给模型。
    const oldSessionDeliver = await bindings0.deliverResult(
      {
        bindingId: 'binding-1',
        recipient: 'recipient-a',
        resultDigest: 'sha256:result-1',
      },
      nextMeta(),
    );
    expect(oldSessionDeliver).toMatchObject({
      status: 'rejected',
      reason: 'session_not_authority',
    });

    const delivered = await bindings1.deliverResult(
      {
        bindingId: 'binding-1',
        recipient: 'recipient-a',
        resultDigest: 'sha256:result-1',
      },
      nextMeta(),
    );
    expect(delivered.status).toBe('delivered');
    if (delivered.status === 'delivered') {
      expect(delivered.binding.status).toBe('delivered');
      expect(delivered.binding.programKnowsResult).toBe(true);
      expect(delivered.binding.modelKnowsResult).toBe(true);
      expect(delivered.binding.deliveredSessionId).toBe('session-1');
      expect(delivered.binding.deliveredGeneration).toBe(1);
      expect(delivered.binding.deliveryEventId).not.toBeNull();
    }

    // 新 Session 继续同一 Thread：同一外部工作不得再次创建。
    const duplicateAcrossSession = await bindings1.createBinding(
      {
        bindingId: 'binding-3',
        capability: 'external-job',
        externalId: 'ext-1',
        recipient: 'recipient-a',
      },
      nextMeta(),
    );
    expect(duplicateAcrossSession).toMatchObject({
      status: 'rejected',
      reason: 'binding_external_conflict',
    });

    const prefix = await store.readCommittedPrefix(THREAD_A);
    const projection = projectBindings(prefix);
    expect(projection.bindings).toHaveLength(1);
    expect(projection.pendingReconciliationIds).toEqual([]);
    expect(projection.bindings[0]).toMatchObject({
      bindingId: 'binding-1',
      externalId: 'ext-1',
      recipient: 'recipient-a',
      status: 'delivered',
      createdSessionId: 'session-0',
      createdGeneration: 1,
    });
    expect(validateCommittedPrefix(prefix).valid).toBe(true);
    expect(rebuildFrameworkControlProjection(prefix).headSessionId).toBe('session-1');
    expect(rebuildFrameworkControlProjection(prefix).runtimeGeneration).toBe(1);
  });

  it('结果路由校验接收者、绑定身份、状态与旧代 fence', async () => {
    const { store } = await makeStore();
    await createThread(store, THREAD_A);
    const bindings = new ThreadBindings({
      store,
      threadId: THREAD_A,
      sessionId: 'session-0',
      generation: 1,
    });
    expect(
      (await bindings.createBinding(
        {
          bindingId: 'binding-1',
          capability: 'external-job',
          externalId: 'ext-1',
          recipient: 'recipient-a',
        },
        nextMeta(),
      )).status,
    ).toBe('created');

    const wrongRecipientReceived = await bindings.receiveResult(
      {
        bindingId: 'binding-1',
        recipient: 'recipient-b',
        resultDigest: 'digest-1',
      },
      nextMeta(),
    );
    expect(wrongRecipientReceived).toMatchObject({
      status: 'rejected',
      reason: 'binding_recipient_mismatch',
    });

    const unknownBinding = await bindings.receiveResult(
      {
        bindingId: 'missing-binding',
        recipient: 'recipient-a',
        resultDigest: 'digest-1',
      },
      nextMeta(),
    );
    expect(unknownBinding).toMatchObject({ status: 'rejected', reason: 'binding_not_found' });

    const deliverBeforeReceived = await bindings.deliverResult(
      {
        bindingId: 'binding-1',
        recipient: 'recipient-a',
        resultDigest: 'digest-1',
      },
      nextMeta(),
    );
    expect(deliverBeforeReceived).toMatchObject({
      status: 'rejected',
      reason: 'binding_state_conflict',
    });

    expect(
      (await bindings.receiveResult(
        {
          bindingId: 'binding-1',
          recipient: 'recipient-a',
          resultDigest: 'digest-1',
        },
        nextMeta(),
      )).status,
    ).toBe('received');

    const wrongRecipientDeliver = await bindings.deliverResult(
      {
        bindingId: 'binding-1',
        recipient: 'recipient-b',
        resultDigest: 'digest-1',
      },
      nextMeta(),
    );
    expect(wrongRecipientDeliver).toMatchObject({
      status: 'rejected',
      reason: 'binding_recipient_mismatch',
    });

    const wrongDigestDeliver = await bindings.deliverResult(
      {
        bindingId: 'binding-1',
        recipient: 'recipient-a',
        resultDigest: 'digest-other',
      },
      nextMeta(),
    );
    expect(wrongDigestDeliver).toMatchObject({
      status: 'rejected',
      reason: 'binding_state_conflict',
    });

    const delivered = await bindings.deliverResult(
      {
        bindingId: 'binding-1',
        recipient: 'recipient-a',
        resultDigest: 'digest-1',
      },
      nextMeta(),
    );
    expect(delivered.status).toBe('delivered');

    const secondReceive = await bindings.receiveResult(
      {
        bindingId: 'binding-1',
        recipient: 'recipient-a',
        resultDigest: 'digest-2',
      },
      nextMeta(),
    );
    expect(secondReceive).toMatchObject({ status: 'rejected', reason: 'binding_state_conflict' });

    const secondDeliver = await bindings.deliverResult(
      {
        bindingId: 'binding-1',
        recipient: 'recipient-a',
        resultDigest: 'digest-1',
      },
      nextMeta(),
    );
    expect(secondDeliver).toMatchObject({ status: 'rejected', reason: 'binding_state_conflict' });

    const staleReceive = new ThreadBindings({
      store,
      threadId: THREAD_A,
      sessionId: 'session-0',
      generation: 0,
    }).receiveResult(
      {
        bindingId: 'binding-1',
        recipient: 'recipient-a',
        resultDigest: 'digest-1',
      },
      nextMeta(),
    );
    expect(await staleReceive).toMatchObject({ status: 'rejected', reason: 'stale_generation' });

    // 拒绝路径不追加事实。
    const prefix = await store.readCommittedPrefix(THREAD_A);
    expect(prefix.map((fact) => fact.kind)).toEqual([
      'thread.created',
      'binding.created',
      'binding.result.received',
      'binding.result.delivered',
    ]);
  });

  it('Runtime 恢复使未收敛 Binding 变为 unknown，只能显式核对，旧代不能写入', async () => {
    const { store } = await makeStore();
    await createThread(store, THREAD_A);
    const gen1 = new ThreadBindings({
      store,
      threadId: THREAD_A,
      sessionId: 'session-0',
      generation: 1,
    });
    for (const bindingId of ['binding-1', 'binding-2']) {
      expect(
        (await gen1.createBinding(
          {
            bindingId,
            capability: 'external-job',
            externalId: `ext-${bindingId}`,
            recipient: 'recipient-a',
          },
          nextMeta(),
        )).status,
      ).toBe('created');
    }

    expectCommitted(
      await commitControl(store, THREAD_A, (options) =>
        runtimeStopped({ ...options, generation: 1, reason: 'crash' }),
      ),
    );
    const stoppedProjection = await store.readBindings(THREAD_A);
    expect(stoppedProjection.pendingReconciliationIds).toEqual(['binding-1', 'binding-2']);
    expect(stoppedProjection.bindings.every((binding) => binding.status === 'unknown')).toBe(true);

    const recovered = await recoverThreadRuntime({
      store,
      threadId: THREAD_A,
      fromGeneration: 1,
      meta: nextMeta(),
    });
    expect(recovered.status).toBe('recovered');

    const gen2 = new ThreadBindings({
      store,
      threadId: THREAD_A,
      sessionId: 'session-0',
      generation: 2,
    });
    const afterRecovery = await gen2.bindings();
    expect(afterRecovery.pendingReconciliationIds).toEqual(['binding-1', 'binding-2']);
    const unknownBinding = findBinding(afterRecovery.bindings, 'binding-1');
    expect(unknownBinding.status).toBe('unknown');
    expect(unknownBinding.programKnowsResult).toBe(false);
    expect(unknownBinding.modelKnowsResult).toBe(false);

    // 换代后不能静默把新结果当作已收敛，也不能由旧代核对。
    const directReceive = await gen2.receiveResult(
      {
        bindingId: 'binding-1',
        recipient: 'recipient-a',
        resultDigest: 'digest-1',
      },
      nextMeta(),
    );
    expect(directReceive).toMatchObject({ status: 'rejected', reason: 'binding_state_conflict' });

    const oldGenReconcile = await gen1.reconcileBinding(
      {
        bindingId: 'binding-1',
        reconcileRef: 'reconcile-old',
        outcome: 'received',
        resultDigest: 'digest-1',
      },
      nextMeta(),
    );
    expect(oldGenReconcile).toMatchObject({ status: 'rejected', reason: 'stale_generation' });

    const reconciledReceived = await gen2.reconcileBinding(
      {
        bindingId: 'binding-1',
        reconcileRef: 'reconcile-ref-1',
        outcome: 'received',
        resultDigest: 'digest-1',
      },
      nextMeta(),
    );
    expect(reconciledReceived.status).toBe('reconciled');
    if (reconciledReceived.status === 'reconciled') {
      expect(reconciledReceived.binding).toMatchObject({
        status: 'received',
        programKnowsResult: true,
        modelKnowsResult: false,
        resultDigest: 'digest-1',
        reconcileOutcome: 'received',
        reconcileRef: 'reconcile-ref-1',
      });
      expect(reconciledReceived.binding.reconcileEventId).toBe(reconciledReceived.fact.eventId);
      expect(reconciledReceived.projection.pendingReconciliationIds).toEqual(['binding-2']);
    }

    const delivered = await gen2.deliverResult(
      {
        bindingId: 'binding-1',
        recipient: 'recipient-a',
        resultDigest: 'digest-1',
      },
      nextMeta(),
    );
    expect(delivered.status).toBe('delivered');
    if (delivered.status === 'delivered') {
      expect(delivered.binding.modelKnowsResult).toBe(true);
      expect(delivered.binding.deliveredGeneration).toBe(2);
      expect(delivered.binding.deliveredSessionId).toBe('session-0');
    }

    const reconciledAbsent = await gen2.reconcileBinding(
      {
        bindingId: 'binding-2',
        reconcileRef: 'reconcile-ref-2',
        outcome: 'absent',
      },
      nextMeta(),
    );
    expect(reconciledAbsent.status).toBe('reconciled');
    if (reconciledAbsent.status === 'reconciled') {
      expect(reconciledAbsent.binding).toMatchObject({
        status: 'absent',
        programKnowsResult: false,
        modelKnowsResult: false,
        resultDigest: null,
        reconcileOutcome: 'absent',
        reconcileRef: 'reconcile-ref-2',
      });
      expect(reconciledAbsent.projection.pendingReconciliationIds).toEqual([]);
    }

    const secondReconcile = await gen2.reconcileBinding(
      {
        bindingId: 'binding-2',
        reconcileRef: 'reconcile-ref-3',
        outcome: 'received',
        resultDigest: 'digest-3',
      },
      nextMeta(),
    );
    expect(secondReconcile).toMatchObject({ status: 'rejected', reason: 'binding_state_conflict' });

    // 未换代的普通新 Binding 不进入待核对，也不能凭空核对。
    expect(
      (await gen2.createBinding(
        {
          bindingId: 'binding-3',
          capability: 'external-job',
          externalId: 'ext-3',
          recipient: 'recipient-a',
        },
        nextMeta(),
      )).status,
    ).toBe('created');
    const reconcileFresh = await gen2.reconcileBinding(
      {
        bindingId: 'binding-3',
        reconcileRef: 'reconcile-ref-4',
        outcome: 'absent',
      },
      nextMeta(),
    );
    expect(reconcileFresh).toMatchObject({ status: 'rejected', reason: 'binding_state_conflict' });
  });

  it('Binding 旧代请求与停止状态不写入账本', () => {
    const created = commitThreadEvent(
      [],
      threadCreated({
        threadId: THREAD_A,
        expectedPosition: 1,
        ...nextMeta(),
        initialSessionId: 'session-0',
        generation: 1,
      }),
    );
    expect(created.status).toBe('committed');
    if (created.status !== 'committed') throw new Error('thread creation failed');
    const bound = commitThreadEvent(
      [created.fact],
      bindingCreated({
        threadId: THREAD_A,
        expectedPosition: 2,
        expectedGeneration: 1,
        ...nextMeta(),
        bindingId: 'binding-1',
        capability: 'external-job',
        externalId: 'ext-1',
        recipient: 'recipient-a',
        sessionId: 'session-0',
        generation: 1,
      }),
    );
    expect(bound.status).toBe('committed');
    if (bound.status !== 'committed') throw new Error('binding creation failed');
    const prefix = [created.fact, bound.fact];

    const staleCreate = commitThreadEvent(
      prefix,
      bindingCreated({
        threadId: THREAD_A,
        expectedPosition: 3,
        expectedGeneration: 1,
        ...nextMeta(),
        bindingId: 'binding-2',
        capability: 'external-job',
        externalId: 'ext-2',
        recipient: 'recipient-a',
        sessionId: 'session-0',
        generation: 2,
      }),
    );
    expect(staleCreate).toMatchObject({ status: 'rejected', reason: 'stale_generation' });
    const staleReceive = commitThreadEvent(
      prefix,
      bindingResultReceived({
        threadId: THREAD_A,
        expectedPosition: 3,
        expectedGeneration: 1,
        ...nextMeta(),
        bindingId: 'binding-1',
        generation: 99,
      }),
    );
    expect(staleReceive).toMatchObject({ status: 'rejected', reason: 'stale_generation' });
    const staleDeliver = commitThreadEvent(
      prefix,
      bindingResultDelivered({
        threadId: THREAD_A,
        expectedPosition: 3,
        expectedGeneration: 1,
        ...nextMeta(),
        bindingId: 'binding-1',
        sessionId: 'session-0',
        generation: 2,
      }),
    );
    expect(staleDeliver).toMatchObject({ status: 'rejected', reason: 'stale_generation' });
    expect(projectBindings(prefix).bindings).toMatchObject([
      { bindingId: 'binding-1', status: 'created' },
    ]);
  });
});

describe('WO-06 分支隔离与不可变祖先', () => {
  it('branchThread 创建独立 Thread：独立 head/Inbox/状态/Runtime/执行权与谱系摘要', async () => {
    const { store } = await makeStore();
    await createThread(store, THREAD_A, 'session-0', 1);
    await acceptInput(store, THREAD_A, 'root-input-1');
    const rootBefore = await store.readCommittedPrefix(THREAD_A);
    const ancestorThrough = rootBefore.length;
    const ancestorDigest = threadPrefixDigest(rootBefore);
    const rootProjectionBefore = await store.readProjection(THREAD_A);

    const branched = await branchThread({
      store,
      sourceThreadId: THREAD_A,
      newThreadId: THREAD_B,
      initialSessionId: 'branch-session-0',
      generation: 3,
      through: ancestorThrough,
      createdMeta: nextMeta(),
    });
    expect(branched.status).toBe('branched');
    if (branched.status !== 'branched') throw new Error('branch failed');

    expect(branched.sourceThrough).toBe(ancestorThrough);
    expect(branched.sourcePrefixDigest).toBe(ancestorDigest);
    expect(branched.lineage).toMatchObject({
      threadId: THREAD_B,
      isBranch: true,
      sourceThreadId: THREAD_A,
      sourceThrough: ancestorThrough,
      sourcePrefixDigest: ancestorDigest,
    });
    expect(branched.projection).toMatchObject({
      threadId: THREAD_B,
      headSessionId: 'branch-session-0',
      pendingInputIds: [],
      archived: false,
      headFrozen: false,
      runtimeGeneration: 3,
      historicalSessionIds: [],
      authority: {
        threadId: THREAD_B,
        sessionId: 'branch-session-0',
        generation: 3,
      },
    });

    // 分支不继承可变 head / Inbox / Feature 状态 / Binding / 工具调用。
    expect((await store.readBindings(THREAD_B)).bindings).toEqual([]);
    expect((await store.readFeatureStates(THREAD_B)).views).toEqual([]);
    expect((await store.readToolOutcomes(THREAD_B)).calls).toEqual([]);

    // 源 Thread 未改变，仍非分支。
    const rootAfter = await store.readProjection(THREAD_A);
    expect(rootAfter).toEqual(rootProjectionBefore);
    expect(projectThreadBranch(await store.readCommittedPrefix(THREAD_A)).isBranch).toBe(false);
    expect((await store.readProjection(THREAD_A)).through).toBe(rootBefore.length);

    // 第二个分支引用同一不可变祖先，但彼此独立。
    const branchSecond = await branchThread({
      store,
      sourceThreadId: THREAD_A,
      newThreadId: 'thread-branch-2',
      initialSessionId: 'branch-2-session-0',
      generation: 1,
      through: ancestorThrough,
      createdMeta: nextMeta(),
    });
    expect(branchSecond.status).toBe('branched');
    if (branchSecond.status === 'branched') {
      expect(branchSecond.sourcePrefixDigest).toBe(ancestorDigest);
      expect(branchSecond.projection.threadId).toBe('thread-branch-2');
    }

    // 源 Thread 后续追加事实不改变分支已引用的昂贵前缀摘要。
    await acceptInput(store, THREAD_A, 'root-input-2');
    const lineageAfter = await store.readBranchLineage(THREAD_B);
    expect(lineageAfter.sourceThrough).toBe(ancestorThrough);
    expect(lineageAfter.sourcePrefixDigest).toBe(ancestorDigest);
    expect(lineageAfter.sourcePrefixDigest).not.toBe(
      threadPrefixDigest(await store.readCommittedPrefix(THREAD_A)),
    );
  });

  it('branchThread 与 thread.branched 的边界拒绝', async () => {
    const { store } = await makeStore();
    await createThread(store, THREAD_A, 'session-0', 1);
    await acceptInput(store, THREAD_A, 'root-input-1');
    const sourcePrefix = await store.readCommittedPrefix(THREAD_A);

    expect(
      await branchThread({
        store,
        sourceThreadId: 'missing-thread',
        newThreadId: THREAD_B,
        initialSessionId: 'branch-session-0',
        createdMeta: nextMeta(),
      }),
    ).toMatchObject({ status: 'rejected', reason: 'missing_thread' });

    expect(
      await branchThread({
        store,
        sourceThreadId: THREAD_A,
        newThreadId: THREAD_A,
        initialSessionId: 'branch-session-0',
        createdMeta: nextMeta(),
      }),
    ).toMatchObject({ status: 'rejected', reason: 'invalid_event' });

    expect(
      await branchThread({
        store,
        sourceThreadId: THREAD_A,
        newThreadId: THREAD_B,
        initialSessionId: 'branch-session-0',
        through: sourcePrefix.length + 1,
        createdMeta: nextMeta(),
      }),
    ).toMatchObject({ status: 'rejected', reason: 'invalid_event' });

    expect(
      await branchThread({
        store,
        sourceThreadId: THREAD_A,
        newThreadId: THREAD_B,
        initialSessionId: 'branch-session-0',
        through: 0,
        createdMeta: nextMeta(),
      }),
    ).toMatchObject({ status: 'rejected', reason: 'invalid_event' });

    // 分支身份、祖先引用与初始 head 只能在同一条 thread.created 首事实原子发布。
    const freshBranch = commitThreadEvent(
      [],
      threadCreated({
        threadId: 'thread-fresh',
        expectedPosition: 1,
        ...nextMeta(),
        initialSessionId: 'fresh-session',
        generation: 2,
        branchOf: {
          sourceThreadId: THREAD_A,
          sourceThrough: sourcePrefix.length,
          sourcePrefixDigest: threadPrefixDigest(sourcePrefix),
        },
      }),
    );
    expect(freshBranch.status).toBe('committed');
    if (freshBranch.status !== 'committed') throw new Error('branch creation failed');
    const freshPrefix = [freshBranch.fact];
    expect(projectThreadBranch(freshPrefix)).toMatchObject({
      isBranch: true,
      sourceThreadId: THREAD_A,
      sourceThrough: sourcePrefix.length,
      sourcePrefixDigest: threadPrefixDigest(sourcePrefix),
    });
    expect(freshBranch.projection).toMatchObject({
      headSessionId: 'fresh-session',
      runtimeGeneration: 2,
      authority: { threadId: 'thread-fresh', sessionId: 'fresh-session', generation: 2 },
    });
    const secondCreate = commitThreadEvent(
      freshPrefix,
      threadCreated({
        threadId: 'thread-fresh',
        expectedPosition: 2,
        ...nextMeta(),
        initialSessionId: 'fresh-session-2',
        generation: 2,
      }),
    );
    expect(secondCreate).toMatchObject({ status: 'rejected', reason: 'thread_already_exists' });

    // 普通线程创建后不得再追加谱系：旧事件 kind 被拒绝，谱系保持 false。
    const lateCreated = commitThreadEvent(
      [],
      threadCreated({
        threadId: 'thread-late',
        expectedPosition: 1,
        ...nextMeta(),
        initialSessionId: 'late-session',
        generation: 1,
      }),
    );
    if (lateCreated.status !== 'committed') throw new Error('late creation failed');
    const lateInput = commitThreadEvent(
      [lateCreated.fact],
      inputAccepted({
        threadId: 'thread-late',
        expectedPosition: 2,
        ...nextMeta(),
        inputId: 'late-input',
      }),
    );
    if (lateInput.status !== 'committed') throw new Error('late input failed');
    const postHocLineage = commitThreadEvent(
      [lateCreated.fact, lateInput.fact],
      postHocBranchLineageRequest({
        threadId: 'thread-late',
        expectedPosition: 3,
        ...nextMeta(),
        sourceThreadId: THREAD_A,
        sourceThrough: 1,
        sourcePrefixDigest: threadPrefixDigest(sourcePrefix.slice(0, 1)),
      }),
    );
    expect(postHocLineage).toMatchObject({ status: 'rejected', reason: 'invalid_event' });
    expect(projectThreadBranch([lateCreated.fact, lateInput.fact])).toMatchObject({
      isBranch: false,
      sourceThreadId: null,
      sourceThrough: null,
      sourcePrefixDigest: null,
    });

    // 首事实自指或非法摘要同样拒绝，不创建任何事实。
    const selfBranch = commitThreadEvent(
      [],
      threadCreated({
        threadId: 'thread-self',
        expectedPosition: 1,
        ...nextMeta(),
        initialSessionId: 'self-session',
        generation: 1,
        branchOf: {
          sourceThreadId: 'thread-self',
          sourceThrough: 1,
          sourcePrefixDigest: threadPrefixDigest(sourcePrefix.slice(0, 1)),
        },
      }),
    );
    expect(selfBranch).toMatchObject({ status: 'rejected', reason: 'invalid_event' });
    const badDigest = commitThreadEvent(
      [],
      threadCreated({
        threadId: 'thread-bad-digest',
        expectedPosition: 1,
        ...nextMeta(),
        initialSessionId: 'bad-session',
        generation: 1,
        branchOf: {
          sourceThreadId: THREAD_A,
          sourceThrough: 1,
          sourcePrefixDigest: 'sha256:not-a-digest',
        },
      }),
    );
    expect(badDigest).toMatchObject({ status: 'rejected', reason: 'invalid_event' });

    // 已存在目标 Thread 时拒绝；相同请求重试返回 duplicate；同键不同内容冲突。
    const targetMeta = nextMeta();
    const existing = await branchThread({
      store,
      sourceThreadId: THREAD_A,
      newThreadId: 'thread-target',
      initialSessionId: 'target-session',
      createdMeta: targetMeta,
    });
    expect(existing.status).toBe('branched');
    if (existing.status !== 'branched') throw new Error('target branch failed');
    expect(await store.readCommittedPrefix('thread-target')).toHaveLength(1);
    const retried = await branchThread({
      store,
      sourceThreadId: THREAD_A,
      newThreadId: 'thread-target',
      initialSessionId: 'target-session',
      createdMeta: targetMeta,
    });
    expect(retried).toMatchObject({ status: 'duplicate', fact: { position: 1 } });
    expect((await store.readCommittedPrefix('thread-target')).length).toBe(1);
    const keyConflict = await branchThread({
      store,
      sourceThreadId: THREAD_A,
      newThreadId: 'thread-target',
      initialSessionId: 'target-session-2',
      createdMeta: targetMeta,
    });
    expect(keyConflict).toMatchObject({ status: 'rejected', reason: 'idempotency_conflict' });
    const duplicateTarget = await branchThread({
      store,
      sourceThreadId: THREAD_A,
      newThreadId: 'thread-target',
      initialSessionId: 'target-session-2',
      createdMeta: nextMeta(),
    });
    expect(duplicateTarget).toMatchObject({ status: 'rejected', reason: 'thread_already_exists' });
    expect((await store.readBranchLineage('thread-target'))).toMatchObject({
      isBranch: true,
      sourceThreadId: THREAD_A,
    });
  });

  it('多 Thread 交错：分支之间的消息、状态、Binding、工具与执行权隔离', async () => {
    const { store } = await makeStore();
    await createThread(store, THREAD_A, 'root-session-0', 1);
    await acceptInput(store, THREAD_A, 'root-input-1');

    const branchA = await branchThread({
      store,
      sourceThreadId: THREAD_A,
      newThreadId: THREAD_B,
      initialSessionId: 'branch-session-0',
      generation: 1,
      createdMeta: nextMeta(),
    });
    expect(branchA.status).toBe('branched');
    if (branchA.status !== 'branched') throw new Error('branch failed');

    const rootBindings = new ThreadBindings({
      store,
      threadId: THREAD_A,
      sessionId: 'root-session-0',
      generation: 1,
    });
    const branchBindings = new ThreadBindings({
      store,
      threadId: THREAD_B,
      sessionId: 'branch-session-0',
      generation: 1,
    });

    // 同 bindingId/capability/externalId 在各自 Thread 独立存在；不跨线程共享。
    expect(
      (await rootBindings.createBinding(
        {
          bindingId: 'shared-id',
          capability: 'external-job',
          externalId: 'shared-external',
          recipient: 'root-recipient',
        },
        nextMeta(),
      )).status,
    ).toBe('created');
    expect(
      (await branchBindings.createBinding(
        {
          bindingId: 'shared-id',
          capability: 'external-job',
          externalId: 'shared-external',
          recipient: 'branch-recipient',
        },
        nextMeta(),
      )).status,
    ).toBe('created');
    expect(
      (await branchBindings.createBinding(
        {
          bindingId: 'pending-binding',
          capability: 'external-job',
          externalId: 'branch-pending-external',
          recipient: 'branch-recipient',
        },
        nextMeta(),
      )).status,
    ).toBe('created');

    // 交错输入：各自 Inbox 与消费独立。
    await acceptInput(store, THREAD_A, 'root-input-2');
    await acceptInput(store, THREAD_B, 'branch-input-1');
    expectCommitted(
      await commitControl(store, THREAD_A, (options) =>
        inputConsumed({ ...options, inputId: 'root-input-1', sessionId: 'root-session-0' }),
      ),
    );
    expectCommitted(
      await commitControl(store, THREAD_B, (options) =>
        inputConsumed({ ...options, inputId: 'branch-input-1', sessionId: 'branch-session-0' }),
      ),
    );
    expect((await store.readProjection(THREAD_A)).pendingInputIds).toEqual(['root-input-2']);
    expect((await store.readProjection(THREAD_B)).pendingInputIds).toEqual([]);

    // 交错工具执行：相同 callId 独立存在。
    const rootRuntime = new ThreadRuntime({
      store,
      threadId: THREAD_A,
      sessionId: 'root-session-0',
      generation: 1,
    });
    const branchRuntime = new ThreadRuntime({
      store,
      threadId: THREAD_B,
      sessionId: 'branch-session-0',
      generation: 1,
    });
    expect(
      (await rootRuntime.startToolCall(
        { callId: 'call-1', toolName: 'tool-a' },
        nextMeta(),
      )).status,
    ).toBe('committed');
    expect(
      (await branchRuntime.startToolCall(
        { callId: 'call-1', toolName: 'tool-b' },
        nextMeta(),
      )).status,
    ).toBe('committed');
    expect(
      (await branchRuntime.recordToolResult('call-1', 'branch-digest', nextMeta())).status,
    ).toBe('committed');
    const rootTools = await store.readToolOutcomes(THREAD_A);
    const branchTools = await store.readToolOutcomes(THREAD_B);
    expect(rootTools.calls).toMatchObject([{ callId: 'call-1', toolName: 'tool-a', status: 'started' }]);
    expect(branchTools.calls).toMatchObject([
      { callId: 'call-1', toolName: 'tool-b', status: 'stored', resultDigest: 'branch-digest' },
    ]);

    // 交错 Feature 状态：同 featureId/scope 各自版本链独立。
    const rootFeature = new ThreadFeatureComposition({
      store,
      threadId: THREAD_A,
      sessionId: 'root-session-0',
      generation: 1,
    });
    const branchFeature = new ThreadFeatureComposition({
      store,
      threadId: THREAD_B,
      sessionId: 'branch-session-0',
      generation: 1,
    });
    expect(
      (await rootFeature.captureFeatureState(
        { featureId: 'feature-a', scope: 'thread', state: { branch: 'root' } },
        nextMeta(),
      )).status,
    ).toBe('captured');
    expect(
      (await branchFeature.captureFeatureState(
        { featureId: 'feature-a', scope: 'thread', state: { branch: 'branch' } },
        nextMeta(),
      )).status,
    ).toBe('captured');
    expect((await store.readFeatureStates(THREAD_A)).versions).toMatchObject([
      { featureId: 'feature-a', scope: 'thread', version: 1, snapshot: { branch: 'root' } },
    ]);
    expect((await store.readFeatureStates(THREAD_B)).versions).toMatchObject([
      { featureId: 'feature-a', scope: 'thread', version: 1, snapshot: { branch: 'branch' } },
    ]);

    // 只有正确 Binding 接收者观察结果：两线程同 bindingId 各自路由。
    expect(
      (await branchBindings.receiveResult(
        { bindingId: 'shared-id', recipient: 'branch-recipient', resultDigest: 'branch-result' },
        nextMeta(),
      )).status,
    ).toBe('received');
    const rootAfterBranchResult = await store.readBindings(THREAD_A);
    const branchAfterBranchResult = await store.readBindings(THREAD_B);
    expect(findBinding(rootAfterBranchResult.bindings, 'shared-id')).toMatchObject({
      recipient: 'root-recipient',
      status: 'created',
      resultDigest: null,
    });
    expect(findBinding(branchAfterBranchResult.bindings, 'shared-id')).toMatchObject({
      recipient: 'branch-recipient',
      status: 'received',
      resultDigest: 'branch-result',
    });
    expect(
      (await rootBindings.receiveResult(
        { bindingId: 'shared-id', recipient: 'branch-recipient', resultDigest: 'wrong' },
        nextMeta(),
      )),
    ).toMatchObject({ status: 'rejected', reason: 'binding_recipient_mismatch' });

    // 分支恢复换代不影响源 Thread 的 generation 与执行权。
    const recovered = await recoverThreadRuntime({
      store,
      threadId: THREAD_B,
      fromGeneration: 1,
      meta: nextMeta(),
    });
    expect(recovered.status).toBe('recovered');
    expect((await store.readProjection(THREAD_A)).runtimeGeneration).toBe(1);
    expect((await store.readProjection(THREAD_B)).runtimeGeneration).toBe(2);
    expect((await rootRuntime.authority()).ok).toBe(true);
    const staleBranch = new ThreadBindings({
      store,
      threadId: THREAD_B,
      sessionId: 'branch-session-0',
      generation: 1,
    });
    expect(
      await staleBranch.receiveResult(
        { bindingId: 'shared-id', recipient: 'branch-recipient', resultDigest: 'late' },
        nextMeta(),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'stale_generation' });
    expect(findBinding((await store.readBindings(THREAD_A)).bindings, 'shared-id').status).toBe(
      'created',
    );
    const branchBindingsAfterRecovery = await store.readBindings(THREAD_B);
    expect(findBinding(branchBindingsAfterRecovery.bindings, 'shared-id').status).toBe('received');
    expect(findBinding(branchBindingsAfterRecovery.bindings, 'pending-binding').status).toBe(
      'unknown',
    );
    expect(branchBindingsAfterRecovery.pendingReconciliationIds).toEqual(['pending-binding']);

    // 归档只影响自己。
    expectCommitted(
      await commitControl(store, THREAD_B, (options) => threadArchived(options), 2),
    );
    expect((await store.readProjection(THREAD_B)).archived).toBe(true);
    expect((await store.readProjection(THREAD_A)).archived).toBe(false);
  });
});

describe('WO-06 游标断线对账', () => {
  it('重复、乱序、丢弃通知按最后确认位置重读，业务处理至多一次', async () => {
    const { store } = await makeStore();
    await createThread(store, THREAD_A, 'session-0', 1);
    const bindings = new ThreadBindings({
      store,
      threadId: THREAD_A,
      sessionId: 'session-0',
      generation: 1,
    });
    await bindings.createBinding(
      {
        bindingId: 'binding-1',
        capability: 'external-job',
        externalId: 'ext-1',
        recipient: 'recipient-a',
      },
      nextMeta(),
    );
    await acceptInput(store, THREAD_A, 'input-1');
    const prefixBeforeDisconnect = await store.readCommittedPrefix(THREAD_A);
    expect(prefixBeforeDisconnect).toHaveLength(3);

    const appliedPositions: number[] = [];
    const handledFacts: string[] = [];
    let externalReceiptApplications = 0;
    const reconciler = new ThreadCursorReconciler({
      store,
      threadId: THREAD_A,
      cursor: 0,
      onNotification: (context) => {
        appliedPositions.push(context.position);
        handledFacts.push(`${context.fact.kind}:${context.fact.eventId}`);
        if (context.fact.kind === 'binding.result.received') {
          externalReceiptApplications += 1;
        }
      },
    });

    expect(await reconciler.applyNotification({ threadId: THREAD_A, position: 1 })).toMatchObject({
      status: 'applied',
      position: 1,
      cursor: 1,
    });
    expect(await reconciler.applyNotification({ threadId: THREAD_A, position: 1 })).toMatchObject({
      status: 'duplicate',
      position: 1,
      cursor: 1,
    });
    expect(appliedPositions).toEqual([1]);

    // 乱序超前通知不推进游标、不执行业务处理。
    expect(await reconciler.applyNotification({ threadId: THREAD_A, position: 3 })).toMatchObject({
      status: 'out_of_order',
      position: 3,
      cursor: 1,
      expectedPosition: 2,
    });
    expect(appliedPositions).toEqual([1]);

    expect(await reconciler.applyNotification({ threadId: THREAD_A, position: 2 })).toMatchObject({
      status: 'applied',
      position: 2,
      cursor: 2,
    });

    // 通知事件 ID 与账本不符时不能推进也不能触发业务。
    const position3 = prefixBeforeDisconnect[2];
    expect(
      await reconciler.applyNotification({
        threadId: THREAD_A,
        position: 3,
        eventId: 'wrong-event-id',
      }),
    ).toMatchObject({ status: 'rejected', reason: 'invalid_event', cursor: 2 });
    expect(appliedPositions).toEqual([1, 2]);

    expect(
      await reconciler.applyNotification({
        threadId: THREAD_A,
        position: 3,
        eventId: position3.eventId,
      }),
    ).toMatchObject({ status: 'applied', position: 3, cursor: 3 });
    expect(appliedPositions).toEqual([1, 2, 3]);

    // 断线：游标停在 3，期间账本继续追加 4..6（含外部结果入账）；重连后按最后确认位置重读。
    await bindings.receiveResult(
      {
        bindingId: 'binding-1',
        recipient: 'recipient-a',
        resultDigest: 'digest-1',
      },
      nextMeta(),
    );
    await acceptInput(store, THREAD_A, 'input-2');
    await acceptInput(store, THREAD_A, 'input-3');
    const fullPrefix = await store.readCommittedPrefix(THREAD_A);
    const through = fullPrefix.length;
    expect(through).toBe(6);
    // 断线期间收到的重复通知不会推进游标。
    expect(
      await reconciler.applyNotification({ threadId: THREAD_A, position: 2 }),
    ).toMatchObject({ status: 'duplicate', cursor: 3 });
    expect(
      await reconciler.applyNotification({ threadId: THREAD_A, position: 6 }),
    ).toMatchObject({ status: 'out_of_order', cursor: 3, expectedPosition: 4 });

    const reconciled = await reconciler.reconcile();
    expect(reconciled).toMatchObject({
      status: 'reconciled',
      fromCursor: 3,
      cursor: 6,
      through: 6,
      appliedPositions: [4, 5, 6],
    });
    expect(reconciler.cursor).toBe(6);
    expect(appliedPositions).toEqual([1, 2, 3, 4, 5, 6]);
    expect(externalReceiptApplications).toBe(1);

    // 重复通知与再次重连不触发第二次业务执行。
    expect(await reconciler.applyNotification({ threadId: THREAD_A, position: 5 })).toMatchObject({
      status: 'duplicate',
      cursor: 6,
    });
    const secondReconcile = await reconciler.reconcile();
    expect(secondReconcile.appliedPositions).toEqual([]);
    expect(secondReconcile.cursor).toBe(6);
    expect(appliedPositions).toEqual([1, 2, 3, 4, 5, 6]);
    expect(externalReceiptApplications).toBe(1);

    // 用已确认位置创建新 reconciler 也只会得到空对账。
    const resumed = new ThreadCursorReconciler({
      store,
      threadId: THREAD_A,
      cursor: 6,
      onNotification: () => {
        appliedPositions.push(999);
      },
    });
    expect((await resumed.reconcile()).appliedPositions).toEqual([]);
    expect(appliedPositions).toEqual([1, 2, 3, 4, 5, 6]);

    // 绑定读取面与账本一致，且通知丢失没有改变事实。
    const bindingProjection = await store.readBindings(THREAD_A);
    expect(findBinding(bindingProjection.bindings, 'binding-1')).toMatchObject({
      status: 'received',
      programKnowsResult: true,
      modelKnowsResult: false,
      resultDigest: 'digest-1',
    });
    expect(handledFacts).toHaveLength(6);
  });

  it('丢弃中间通知、并发重复通知与错误游标边界', async () => {
    const { store } = await makeStore();
    await createThread(store, THREAD_A, 'session-0', 1);
    await acceptInput(store, THREAD_A, 'input-1');
    await acceptInput(store, THREAD_A, 'input-2');
    await acceptInput(store, THREAD_A, 'input-3');
    const through = (await store.readCommittedPrefix(THREAD_A)).length;
    expect(through).toBe(4);

    const positions: number[] = [];
    const reconciler = new ThreadCursorReconciler({
      store,
      threadId: THREAD_A,
      onNotification: (context) => {
        positions.push(context.position);
      },
    });

    // 通知 1 到达后断线，2/3 丢弃，之后收到超前 4。
    expect(await reconciler.applyNotification({ threadId: THREAD_A, position: 1 })).toMatchObject({
      status: 'applied',
    });
    expect(await reconciler.applyNotification({ threadId: THREAD_A, position: 4 })).toMatchObject({
      status: 'out_of_order',
      cursor: 1,
      expectedPosition: 2,
    });
    const reconciled = await reconciler.reconcile();
    expect(reconciled.appliedPositions).toEqual([2, 3, 4]);
    expect(reconciler.cursor).toBe(through);
    expect(positions).toEqual([1, 2, 3, 4]);

    // 并发重复通知由串行队列保证业务处理只发生一次。
    const concurrentPositions: number[] = [];
    const concurrent = new ThreadCursorReconciler({
      store,
      threadId: THREAD_A,
      onNotification: async (context) => {
        await Promise.resolve();
        concurrentPositions.push(context.position);
      },
    });
    const results = await Promise.all([
      concurrent.applyNotification({ threadId: THREAD_A, position: 1 }),
      concurrent.applyNotification({ threadId: THREAD_A, position: 1 }),
      concurrent.applyNotification({ threadId: THREAD_A, position: 2 }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([
      'applied',
      'applied',
      'duplicate',
    ]);
    expect(concurrentPositions).toEqual([1, 2]);
    expect(concurrent.cursor).toBe(2);

    // 错误线程、超前于账本的通知、非法游标都不改变游标。
    expect(
      await concurrent.applyNotification({ threadId: THREAD_B, position: 3 }),
    ).toMatchObject({ status: 'rejected', reason: 'thread_mismatch', cursor: 2 });
    expect(
      await concurrent.applyNotification({ threadId: THREAD_A, position: 5 }),
    ).toMatchObject({ status: 'out_of_order', cursor: 2, expectedPosition: 3 });
    expect(concurrent.cursor).toBe(2);

    // 连续位置但账本尚未提交：不能把通知当作事实，返回 rejected/out_of_order。
    const ahead = new ThreadCursorReconciler({
      store,
      threadId: THREAD_A,
      cursor: through,
    });
    expect(
      await ahead.applyNotification({ threadId: THREAD_A, position: through + 1 }),
    ).toMatchObject({ status: 'rejected', reason: 'out_of_order', cursor: through });
    expect(ahead.cursor).toBe(through);

    expect(
      () =>
        new ThreadCursorReconciler({
          store,
          threadId: THREAD_A,
          cursor: -1,
        }),
    ).toThrow(ThreadOwnedValidationError);
    expect(
      () =>
        new ThreadCursorReconciler({
          store,
          threadId: THREAD_A,
          cursor: 1.5,
        }),
    ).toThrow(ThreadOwnedValidationError);

    await expect(store.readFactsAfter(THREAD_A, 99)).rejects.toBeInstanceOf(
      ThreadOwnedValidationError,
    );
    const slice = await store.readFactsAfter(THREAD_A, 2);
    expect(slice).toMatchObject({ threadId: THREAD_A, cursor: 2, through: 4 });
    expect(slice.facts.map((fact) => fact.position)).toEqual([3, 4]);
  });
});

describe('WO-06 快照重放与重启', () => {
  it('Binding/分支事件在滞后快照尾部重放、失效快照回退与重启后一致', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentdev-wo06-snap-'));
    roots.push(root);
    let failAfterPublishAt: number | null = null;
    const barrierStore = openJsonlThreadStore({
      rootDir: root,
      commitBarrier: (phase, context) => {
        if (phase === 'after-publish' && context.fact.position === failAfterPublishAt) {
          throw new Error('simulated crash after publish before projection');
        }
      },
    });

    await createThread(barrierStore, THREAD_A, 'session-0', 1);
    const bindings = new ThreadBindings({
      store: barrierStore,
      threadId: THREAD_A,
      sessionId: 'session-0',
      generation: 1,
    });
    await bindings.createBinding(
      {
        bindingId: 'binding-1',
        capability: 'external-job',
        externalId: 'ext-1',
        recipient: 'recipient-a',
      },
      nextMeta(),
    );
    await acceptInput(barrierStore, THREAD_A, 'input-1');
    // 让位置 4 发布后投影前“崩溃”：快照停在 3，账本已有 4。
    failAfterPublishAt = 4;
    await expect(
      bindings.receiveResult(
        {
          bindingId: 'binding-1',
          recipient: 'recipient-a',
          resultDigest: 'digest-1',
        },
        nextMeta(),
      ),
    ).rejects.toThrow('simulated crash after publish before projection');
    failAfterPublishAt = null;

    const prefix4 = await barrierStore.readCommittedPrefix(THREAD_A);
    expect(prefix4).toHaveLength(4);
    expect(prefix4[3].kind).toBe('binding.result.received');

    // 重启到全新实例：应命中滞后快照 + 尾部重放，并与零起点重建一致。
    const reopened = openJsonlThreadStore({ rootDir: root });
    const recovery = await reopened.recoverProjection(THREAD_A);
    expect(recovery).toMatchObject({
      source: 'snapshot-tail',
      snapshotStatus: 'hit',
      snapshotThrough: 3,
    });
    expect(recovery.projection).toEqual(rebuildFrameworkControlProjection(prefix4));
    expect(projectBindings(prefix4)).toEqual(await reopened.readBindings(THREAD_A));

    // 继续在重开的存储上追加交付与恢复换代。
    const gen1 = new ThreadBindings({
      store: reopened,
      threadId: THREAD_A,
      sessionId: 'session-0',
      generation: 1,
    });
    expect(
      (await gen1.deliverResult(
        { bindingId: 'binding-1', recipient: 'recipient-a', resultDigest: 'digest-1' },
        nextMeta(),
      )).status,
    ).toBe('delivered');

    // 分支 Thread 的快照/谱系在重启后仍一致。
    const openedBranch = await branchThread({
      store: reopened,
      sourceThreadId: THREAD_A,
      newThreadId: THREAD_B,
      initialSessionId: 'branch-session-0',
      generation: 1,
      createdMeta: nextMeta(),
    });
    expect(openedBranch.status).toBe('branched');
    if (openedBranch.status !== 'branched') throw new Error('branch failed');
    const branchPrefix = await reopened.readCommittedPrefix(THREAD_B);
    expect(await reopened.readBranchLineage(THREAD_B)).toEqual(
      projectThreadBranch(branchPrefix),
    );
    expect((await reopened.readProjection(THREAD_B)).headSessionId).toBe('branch-session-0');

    // 损坏快照：回退零起点重建并修复缓存。
    await createFileStoreTestSupport(root).writeSnapshotText(THREAD_A, '{not-json');
    const afterCorrupt = await reopened.recoverProjection(THREAD_A);
    expect(afterCorrupt).toMatchObject({ source: 'rebuild', snapshotStatus: 'invalid' });
    const latestPrefix = await reopened.readCommittedPrefix(THREAD_A);
    expect(afterCorrupt.projection).toEqual(rebuildFrameworkControlProjection(latestPrefix));
    expect(await reopened.readBindings(THREAD_A)).toEqual(projectBindings(latestPrefix));

    // 重放同一绑定请求按幂等键返回 duplicate，不追加第二份事实。
    const duplicateDelivery = await reopened.commit(
      bindingResultDelivered({
        threadId: THREAD_A,
        expectedPosition: latestPrefix.length + 1,
        idempotencyKey: 'k-replay-delivery',
        eventId: 'e-replay-delivery',
        cause: 'replay',
        bindingId: 'binding-1',
        recipient: 'recipient-a',
        resultDigest: 'digest-1',
        sessionId: 'session-0',
        generation: 1,
      }),
    );
    // 首次用此键提交会因状态冲突被拒绝；已有已提交交付事实在下面按原键重放验证。
    expect(duplicateDelivery).toMatchObject({ status: 'rejected', reason: 'binding_state_conflict' });

    const savedPrefix = await reopened.readCommittedPrefix(THREAD_A);
    const lastDelivered = savedPrefix.find((fact) => fact.kind === 'binding.result.delivered');
    expect(lastDelivered).toBeDefined();
    if (!lastDelivered) throw new Error('missing delivery fact');
    const replayed = await reopened.commit({
      threadId: THREAD_A,
      expectedPosition: savedPrefix.length,
      idempotencyKey: lastDelivered.idempotencyKey,
      eventId: 'replay-event-id',
      cause: lastDelivered.cause,
      kind: 'binding.result.delivered',
      payload: lastDelivered.payload,
    } as ThreadEventCommitRequest);
    expect(replayed.status).toBe('duplicate');
    expect((await reopened.readCommittedPrefix(THREAD_A)).length).toBe(savedPrefix.length);
  });
});
