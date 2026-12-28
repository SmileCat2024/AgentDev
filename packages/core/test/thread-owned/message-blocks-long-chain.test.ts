/**
 * WO-11 消息块五条长链路：接续、精简/摘要、Runtime 恢复、分支隔离与供应商编译失败。
 *
 * 全部使用真实 `ThreadEventStore` 与临时落盘，不使用内存事件数组替身；
 * 每条链路都以 WO-10 独立参考判据（`message-blocks-oracle`）复核已提交事实。
 */

import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ThreadEventStore,
  branchThread,
  rebuildSessionSurface,
  rebuildSurface,
} from '../../src/core/thread-owned/index.js';
import type {
  CompositionRevisionSpec,
  EventEnvelope,
  SessionContextSurface,
  ThreadEventCommitRequest,
  ThreadEventCommitResult,
} from '../../src/core/thread-owned/index.js';
import {
  THREAD_A,
  THREAD_B,
  blockCommitted,
  blockRetired,
  compositionRevisionCommitted,
  decisionRecorded,
  featureStateCaptured,
  headAdvanced,
  successorReady,
  successionRequested,
  threadCreated,
} from './helpers.js';
import {
  assertDecisionReconstructible,
  assertOriginAcyclic,
  assertStableIdentity,
  independentSurface,
} from './message-blocks-oracle.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

let metaCounter = 0;

function nextMeta(tag: string): {
  readonly idempotencyKey: string;
  readonly eventId: string;
  readonly cause: string;
} {
  metaCounter += 1;
  return {
    idempotencyKey: `${tag}-k-${metaCounter}`,
    eventId: `${tag}-e-${metaCounter}`,
    cause: tag,
  };
}

const BASE_SPEC: CompositionRevisionSpec = {
  declaredVersions: [{ name: '@agentdevjs/core', version: '0.3.0' }],
  implementationIdentity: 'impl-1',
  behaviorIdentity: 'behavior-1',
  axSurface: [],
};

function expectCommitted(result: ThreadEventCommitResult): EventEnvelope {
  expect(result.status).toBe('committed');
  if (result.status !== 'committed') {
    throw new Error(
      `expected committed, got ${result.status} (${'reason' in result ? result.reason : ''})`,
    );
  }
  return result.fact;
}

async function freshStore(): Promise<{ readonly root: string; readonly store: ThreadEventStore }> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-message-blocks-long-chain-'));
  roots.push(root);
  return { root, store: new ThreadEventStore({ rootDir: root }) };
}

async function commitOk(
  store: ThreadEventStore,
  request: ThreadEventCommitRequest,
): Promise<EventEnvelope> {
  return expectCommitted(await store.commit(request));
}

async function seedDecisionReadyThread(
  store: ThreadEventStore,
  threadId: string,
  sessionId: string,
): Promise<void> {
  await commitOk(
    store,
    threadCreated({
      threadId,
      expectedPosition: 1,
      ...nextMeta('create'),
      initialSessionId: sessionId,
      generation: 1,
    }),
  );
  await commitOk(
    store,
    compositionRevisionCommitted({
      threadId,
      expectedPosition: 2,
      ...nextMeta('composition'),
      revision: 1,
      spec: BASE_SPEC,
      sessionId,
      generation: 1,
    }),
  );
  await commitOk(
    store,
    featureStateCaptured({
      threadId,
      expectedPosition: 3,
      ...nextMeta('capture'),
      featureId: 'feature-a',
      scope: 'thread-scope',
      version: 1,
      parentVersion: null,
      source: { sessionId, generation: 1 },
      snapshot: { value: 1 },
    }),
  );
}

function entryFields(surface: SessionContextSurface) {
  return surface.entries.map((entry) => ({
    blockId: entry.blockId,
    role: entry.role,
    kind: entry.kind,
    sourceSessionId: entry.sourceSessionId,
    producer: entry.producer,
    derivedFrom: [...entry.derivedFrom],
    status: entry.status,
  }));
}

describe('message block long chains (WO-11)', () => {
  it('接续：跨 Session 块进入同一决策 surface，旧 Session 提交 block 被拒', async () => {
    const { store } = await freshStore();
    await commitOk(
      store,
      threadCreated({
        threadId: THREAD_A,
        expectedPosition: 1,
        ...nextMeta('create'),
        initialSessionId: 's1',
        generation: 1,
      }),
    );
    await commitOk(
      store,
      blockCommitted({
        threadId: THREAD_A,
        expectedPosition: 2,
        ...nextMeta('s1-block'),
        blockId: 's1-b1',
        sourceSessionId: 's1',
        producer: 'user-input',
        kind: 'user',
      }),
    );
    await commitOk(
      store,
      compositionRevisionCommitted({
        threadId: THREAD_A,
        expectedPosition: 3,
        ...nextMeta('composition'),
        revision: 1,
        spec: BASE_SPEC,
        sessionId: 's1',
        generation: 1,
      }),
    );
    await commitOk(
      store,
      successionRequested({
        threadId: THREAD_A,
        expectedPosition: 4,
        ...nextMeta('succession-request'),
        successionId: 'succ-1',
        candidateSessionId: 's2',
      }),
    );
    await commitOk(
      store,
      successorReady({
        threadId: THREAD_A,
        expectedPosition: 5,
        ...nextMeta('succession-ready'),
        successionId: 'succ-1',
        candidateSessionId: 's2',
      }),
    );
    await commitOk(
      store,
      headAdvanced({
        threadId: THREAD_A,
        expectedPosition: 6,
        ...nextMeta('succession-advance'),
        successionId: 'succ-1',
        fromSessionId: 's1',
        toSessionId: 's2',
      }),
    );

    const beforeOldWrite = await store.readCommittedPrefix(THREAD_A);
    expect(beforeOldWrite).toHaveLength(6);
    const oldWrite = await store.commit(
      blockCommitted({
        threadId: THREAD_A,
        expectedPosition: 7,
        ...nextMeta('old-session-write'),
        blockId: 's1-b-old',
        sourceSessionId: 's1',
        producer: 'user-input',
        kind: 'user',
      }),
    );
    expect(oldWrite).toMatchObject({ status: 'rejected', reason: 'session_not_authority' });
    expect(await store.readCommittedPrefix(THREAD_A)).toHaveLength(6);

    await commitOk(
      store,
      featureStateCaptured({
        threadId: THREAD_A,
        expectedPosition: 7,
        ...nextMeta('capture'),
        featureId: 'feature-a',
        scope: 'thread-scope',
        version: 1,
        parentVersion: null,
        source: { sessionId: 's2', generation: 1 },
        snapshot: { value: 1 },
      }),
    );

    await commitOk(
      store,
      blockCommitted({
        threadId: THREAD_A,
        expectedPosition: 8,
        ...nextMeta('s2-block'),
        blockId: 's2-b2',
        sourceSessionId: 's2',
        producer: 'model-output',
        kind: 'assistant',
      }),
    );
    const contextPrefix = (await store.readCommittedPrefix(THREAD_A)).length;
    expect(contextPrefix).toBe(8);
    await commitOk(
      store,
      decisionRecorded({
        threadId: THREAD_A,
        expectedPosition: 9,
        expectedGeneration: 1,
        ...nextMeta('decision'),
        decisionId: 'd-1',
        sessionId: 's2',
        generation: 1,
        compositionRevision: 1,
        featureStateRefs: [{ featureId: 'feature-a', scope: 'thread-scope', version: 1 }],
        contextPrefix,
      }),
    );

    const ledger = await store.readCommittedPrefix(THREAD_A);
    expect(ledger[8]).toMatchObject({
      kind: 'decision.recorded',
      payload: { decisionId: 'd-1', contextPrefix },
    });

    const surface = rebuildSessionSurface(ledger, contextPrefix);
    expect(surface).toMatchObject({
      threadId: THREAD_A,
      sessionId: 's2',
      prefix: contextPrefix,
      orderedBlockIds: ['s1-b1', 's2-b2'],
    });
    expect(surface.entries.map((entry) => [entry.blockId, entry.sourceSessionId, entry.role])).toEqual(
      [
        ['s1-b1', 's1', 'user'],
        ['s2-b2', 's2', 'assistant'],
      ],
    );
    const independent = independentSurface(ledger, contextPrefix);
    expect(independent.map((block) => block.blockId)).toEqual(['s1-b1', 's2-b2']);
    expect(independent[0]).toMatchObject({
      sourceSessionId: 's1',
      producer: 'user-input',
      kind: 'user',
      derivedFrom: [],
    });
    expect(entryFields(surface)).toEqual(
      independent.map((block) => ({
        blockId: block.blockId,
        role: block.kind === 'assistant' ? 'assistant' : 'user',
        kind: block.kind,
        sourceSessionId: block.sourceSessionId,
        producer: block.producer,
        derivedFrom: [...block.derivedFrom],
        status: 'retained',
      })),
    );

    const storedSurface = await store.readSessionSurface(THREAD_A);
    expect(storedSurface.sessionId).toBe('s2');
    expect(storedSurface.orderedBlockIds).toEqual(['s1-b1', 's2-b2']);

    assertStableIdentity(ledger);
    assertOriginAcyclic(ledger);
    assertDecisionReconstructible(ledger, rebuildSurface);
  });

  it('精简/摘要：retire 隐藏旧块，派生摘要保留完整 derivedFrom 且旧块仍在账本', async () => {
    const { store } = await freshStore();
    await seedDecisionReadyThread(store, THREAD_A, 's1');

    await commitOk(
      store,
      blockCommitted({
        threadId: THREAD_A,
        expectedPosition: 4,
        ...nextMeta('b1'),
        blockId: 'b1',
        sourceSessionId: 's1',
        producer: 'user-input',
        kind: 'user',
      }),
    );
    await commitOk(
      store,
      blockCommitted({
        threadId: THREAD_A,
        expectedPosition: 5,
        ...nextMeta('b2'),
        blockId: 'b2',
        sourceSessionId: 's1',
        producer: 'model-output',
        kind: 'assistant',
      }),
    );
    await commitOk(
      store,
      blockRetired({
        threadId: THREAD_A,
        expectedPosition: 6,
        ...nextMeta('retire-b1'),
        blockId: 'b1',
        status: 'folded',
      }),
    );
    await commitOk(
      store,
      blockCommitted({
        threadId: THREAD_A,
        expectedPosition: 7,
        ...nextMeta('b3'),
        blockId: 'b3',
        sourceSessionId: 's1',
        producer: 'summarizer',
        kind: 'summary',
        derivedFrom: ['b1', 'b2'],
      }),
    );
    const contextPrefix = (await store.readCommittedPrefix(THREAD_A)).length;
    expect(contextPrefix).toBe(7);
    await commitOk(
      store,
      decisionRecorded({
        threadId: THREAD_A,
        expectedPosition: 8,
        expectedGeneration: 1,
        ...nextMeta('decision'),
        decisionId: 'd-1',
        sessionId: 's1',
        generation: 1,
        compositionRevision: 1,
        featureStateRefs: [{ featureId: 'feature-a', scope: 'thread-scope', version: 1 }],
        contextPrefix,
      }),
    );

    const ledger = await store.readCommittedPrefix(THREAD_A);
    const blocks = await store.readContextBlocks(THREAD_A);
    expect(blocks.blocks.map((block) => [block.blockId, block.status])).toEqual([
      ['b1', 'folded'],
      ['b2', 'retained'],
      ['b3', 'retained'],
    ]);
    expect(blocks.blocks.find((block) => block.blockId === 'b1')).toMatchObject({
      blockId: 'b1',
      sourceSessionId: 's1',
      derivedFrom: [],
    });
    expect(blocks.blocks[2]).toMatchObject({
      blockId: 'b3',
      sourceSessionId: 's1',
      producer: 'summarizer',
      kind: 'summary',
      derivedFrom: ['b1', 'b2'],
    });
    expect(blocks.surface.map((block) => block.blockId)).toEqual(['b2', 'b3']);
    expect(
      ledger
        .filter((fact) => fact.kind === 'block.committed')
        .map((fact) => fact.payload.blockId),
    ).toEqual(['b1', 'b2', 'b3']);

    const surface = rebuildSessionSurface(ledger, contextPrefix);
    expect(surface.orderedBlockIds).toEqual(['b2', 'b3']);
    expect(surface.entries.map((entry) => [entry.blockId, entry.role])).toEqual([
      ['b2', 'assistant'],
      ['b3', 'system'],
    ]);
    expect(surface.entries[1]?.derivedFrom).toEqual(['b1', 'b2']);

    const independent = independentSurface(ledger, contextPrefix);
    expect(independent.map((block) => block.blockId)).toEqual(['b2', 'b3']);
    expect(independent[1]).toMatchObject({ derivedFrom: ['b1', 'b2'] });
    expect(entryFields(surface)).toEqual(
      independent.map((block) => ({
        blockId: block.blockId,
        role: block.kind === 'summary' ? 'system' : block.kind === 'assistant' ? 'assistant' : 'user',
        kind: block.kind,
        sourceSessionId: block.sourceSessionId,
        producer: block.producer,
        derivedFrom: [...block.derivedFrom],
        status: 'retained',
      })),
    );

    assertStableIdentity(ledger);
    assertOriginAcyclic(ledger);
    assertDecisionReconstructible(ledger, rebuildSurface);
  });

  it('Runtime 恢复：重开 store 后 surface 逐字段相等，blockId 集合不变', async () => {
    const { root, store: initialStore } = await freshStore();
    let store = initialStore;
    await seedDecisionReadyThread(store, THREAD_A, 's1');
    await commitOk(
      store,
      blockCommitted({
        threadId: THREAD_A,
        expectedPosition: 4,
        ...nextMeta('b1'),
        blockId: 'b1',
        sourceSessionId: 's1',
        producer: 'user-input',
        kind: 'user',
      }),
    );
    await commitOk(
      store,
      blockCommitted({
        threadId: THREAD_A,
        expectedPosition: 5,
        ...nextMeta('b2'),
        blockId: 'b2',
        sourceSessionId: 's1',
        producer: 'model-output',
        kind: 'assistant',
      }),
    );
    await commitOk(
      store,
      blockRetired({
        threadId: THREAD_A,
        expectedPosition: 6,
        ...nextMeta('retire-b1'),
        blockId: 'b1',
        status: 'replaced',
      }),
    );
    await commitOk(
      store,
      blockCommitted({
        threadId: THREAD_A,
        expectedPosition: 7,
        ...nextMeta('b3'),
        blockId: 'b3',
        sourceSessionId: 's1',
        producer: 'summarizer',
        kind: 'summary',
        derivedFrom: ['b1', 'b2'],
      }),
    );
    await commitOk(
      store,
      decisionRecorded({
        threadId: THREAD_A,
        expectedPosition: 8,
        expectedGeneration: 1,
        ...nextMeta('decision'),
        decisionId: 'd-1',
        sessionId: 's1',
        generation: 1,
        compositionRevision: 1,
        featureStateRefs: [{ featureId: 'feature-a', scope: 'thread-scope', version: 1 }],
        contextPrefix: 7,
      }),
    );

    const prefixBefore = await store.readCommittedPrefix(THREAD_A);
    const blocksBefore = await store.readContextBlocks(THREAD_A);
    const surfaceBefore = await store.readSessionSurface(THREAD_A);
    const rebuiltBefore = rebuildSessionSurface(prefixBefore, prefixBefore.length);
    const blockIdsBefore = new Set(blocksBefore.blocks.map((block) => block.blockId));

    // 关闭旧实例，用同一磁盘根创建全新 store 实例模拟 Runtime 重启。
    store = new ThreadEventStore({ rootDir: root });
    const prefixAfter = await store.readCommittedPrefix(THREAD_A);
    const blocksAfter = await store.readContextBlocks(THREAD_A);
    const surfaceAfter = await store.readSessionSurface(THREAD_A);
    const rebuiltAfter = rebuildSessionSurface(prefixAfter, prefixAfter.length);

    expect(prefixAfter).toEqual(prefixBefore);
    expect(blocksAfter).toEqual(blocksBefore);
    expect(surfaceAfter).toEqual(surfaceBefore);
    expect(rebuiltAfter).toEqual(rebuiltBefore);
    expect(rebuiltAfter.threadId).toBe(rebuiltBefore.threadId);
    expect(rebuiltAfter.sessionId).toBe(rebuiltBefore.sessionId);
    expect(rebuiltAfter.prefix).toBe(rebuiltBefore.prefix);
    expect(rebuiltAfter.orderedBlockIds).toEqual(rebuiltBefore.orderedBlockIds);
    expect(rebuiltAfter.entries).toHaveLength(rebuiltBefore.entries.length);
    for (let index = 0; index < rebuiltBefore.entries.length; index++) {
      const before = rebuiltBefore.entries[index]!;
      const after = rebuiltAfter.entries[index]!;
      expect({
        blockId: after.blockId,
        role: after.role,
        kind: after.kind,
        sourceSessionId: after.sourceSessionId,
        producer: after.producer,
        derivedFrom: [...after.derivedFrom],
        status: after.status,
      }).toEqual({
        blockId: before.blockId,
        role: before.role,
        kind: before.kind,
        sourceSessionId: before.sourceSessionId,
        producer: before.producer,
        derivedFrom: [...before.derivedFrom],
        status: before.status,
      });
    }
    expect(new Set(rebuiltAfter.orderedBlockIds)).toEqual(
      new Set(rebuiltBefore.orderedBlockIds),
    );
    expect(new Set(blocksAfter.blocks.map((block) => block.blockId))).toEqual(blockIdsBefore);
    expect(rebuiltAfter.orderedBlockIds).toEqual(['b2', 'b3']);
    expect(rebuiltAfter.entries[1]).toMatchObject({
      blockId: 'b3',
      derivedFrom: ['b1', 'b2'],
      status: 'retained',
    });

    const independentAfter = independentSurface(prefixAfter, prefixAfter.length);
    expect(independentAfter.map((block) => block.blockId)).toEqual(['b2', 'b3']);
    expect(entryFields(rebuiltAfter)).toEqual(
      independentAfter.map((block) => ({
        blockId: block.blockId,
        role: block.kind === 'summary' ? 'system' : block.kind === 'assistant' ? 'assistant' : 'user',
        kind: block.kind,
        sourceSessionId: block.sourceSessionId,
        producer: block.producer,
        derivedFrom: [...block.derivedFrom],
        status: 'retained',
      })),
    );

    assertStableIdentity(prefixAfter);
    assertOriginAcyclic(prefixAfter);
    assertDecisionReconstructible(prefixAfter, rebuildSurface);
  });

  it('分支隔离：分支 contextBlockIds 独立，根 surface 不变，跨 Thread 派生被拒', async () => {
    const { store } = await freshStore();
    await commitOk(
      store,
      threadCreated({
        threadId: THREAD_A,
        expectedPosition: 1,
        ...nextMeta('root-create'),
        initialSessionId: 's1',
        generation: 1,
      }),
    );
    await commitOk(
      store,
      blockCommitted({
        threadId: THREAD_A,
        expectedPosition: 2,
        ...nextMeta('root-b1'),
        blockId: 'root-b1',
        sourceSessionId: 's1',
        producer: 'user-input',
        kind: 'user',
      }),
    );
    await commitOk(
      store,
      blockCommitted({
        threadId: THREAD_A,
        expectedPosition: 3,
        ...nextMeta('root-b2'),
        blockId: 'root-b2',
        sourceSessionId: 's1',
        producer: 'model-output',
        kind: 'assistant',
      }),
    );

    const rootPrefixBefore = await store.readCommittedPrefix(THREAD_A);
    const rootBlocksBefore = await store.readContextBlocks(THREAD_A);
    const rootSurfaceBefore = rebuildSessionSurface(rootPrefixBefore, rootPrefixBefore.length);
    expect(rootSurfaceBefore.orderedBlockIds).toEqual(['root-b1', 'root-b2']);

    const branchResult = await branchThread({
      store,
      sourceThreadId: THREAD_A,
      newThreadId: THREAD_B,
      initialSessionId: 'branch-s1',
      generation: 1,
      createdMeta: {
        eventId: 'branch-e-create',
        idempotencyKey: 'branch-k-create',
        cause: 'branch',
      },
    });
    expect(branchResult.status).toBe('branched');
    if (branchResult.status !== 'branched') {
      throw new Error(`expected branched, got ${branchResult.status}`);
    }
    expect(branchResult.lineage).toMatchObject({
      threadId: THREAD_B,
      isBranch: true,
      sourceThreadId: THREAD_A,
      sourceThrough: rootPrefixBefore.length,
    });

    await commitOk(
      store,
      blockCommitted({
        threadId: THREAD_B,
        expectedPosition: 2,
        ...nextMeta('branch-b1'),
        blockId: 'branch-b1',
        sourceSessionId: 'branch-s1',
        producer: 'user-input',
        kind: 'user',
      }),
    );

    const branchPrefixBeforeReject = await store.readCommittedPrefix(THREAD_B);
    expect(branchPrefixBeforeReject).toHaveLength(2);
    const crossThreadDerive = await store.commit(
      blockCommitted({
        threadId: THREAD_B,
        expectedPosition: 3,
        ...nextMeta('branch-cross-derive'),
        blockId: 'branch-cross',
        sourceSessionId: 'branch-s1',
        derivedFrom: ['root-b1'],
      }),
    );
    expect(crossThreadDerive).toMatchObject({
      status: 'rejected',
      reason: 'block_source_missing',
    });
    expect(await store.readCommittedPrefix(THREAD_B)).toEqual(branchPrefixBeforeReject);

    const retireRootBlock = await store.commit(
      blockRetired({
        threadId: THREAD_B,
        expectedPosition: 3,
        ...nextMeta('branch-retire-missing'),
        blockId: 'root-b1',
        status: 'hidden',
      }),
    );
    expect(retireRootBlock).toMatchObject({ status: 'rejected', reason: 'block_not_found' });

    await commitOk(
      store,
      blockCommitted({
        threadId: THREAD_B,
        expectedPosition: 3,
        ...nextMeta('branch-b2'),
        blockId: 'branch-b2',
        sourceSessionId: 'branch-s1',
        producer: 'summarizer',
        kind: 'summary',
        derivedFrom: ['branch-b1'],
      }),
    );

    const branchPrefix = await store.readCommittedPrefix(THREAD_B);
    const branchBlocks = await store.readContextBlocks(THREAD_B);
    expect(branchBlocks.blocks.map((block) => block.blockId)).toEqual(['branch-b1', 'branch-b2']);
    expect(branchBlocks.surface.map((block) => block.blockId)).toEqual(['branch-b1', 'branch-b2']);
    expect(branchBlocks.blocks.some((block) => block.blockId === 'root-b1')).toBe(false);
    expect(branchBlocks.blocks[1]).toMatchObject({ derivedFrom: ['branch-b1'] });
    expect(branchBlocks.surface.map((block) => block.blockId)).not.toContain('root-b1');

    const rootPrefixAfter = await store.readCommittedPrefix(THREAD_A);
    expect(rootPrefixAfter).toEqual(rootPrefixBefore);
    expect(await store.readContextBlocks(THREAD_A)).toEqual(rootBlocksBefore);
    expect(rebuildSessionSurface(rootPrefixAfter, rootPrefixAfter.length)).toEqual(rootSurfaceBefore);
    expect(independentSurface(rootPrefixAfter, rootPrefixAfter.length).map((block) => block.blockId)).toEqual(
      ['root-b1', 'root-b2'],
    );
    expect(independentSurface(branchPrefix, branchPrefix.length).map((block) => block.blockId)).toEqual(
      ['branch-b1', 'branch-b2'],
    );
    expect(entryFields(rebuildSessionSurface(branchPrefix, branchPrefix.length))).toEqual(
      independentSurface(branchPrefix, branchPrefix.length).map((block) => ({
        blockId: block.blockId,
        role: block.kind === 'summary' ? 'system' : block.kind === 'assistant' ? 'assistant' : 'user',
        kind: block.kind,
        sourceSessionId: block.sourceSessionId,
        producer: block.producer,
        derivedFrom: [...block.derivedFrom],
        status: 'retained',
      })),
    );

    assertStableIdentity(rootPrefixAfter);
    assertOriginAcyclic(rootPrefixAfter);
    assertDecisionReconstructible(rootPrefixAfter, rebuildSurface);
    assertStableIdentity(branchPrefix);
    assertOriginAcyclic(branchPrefix);
    assertDecisionReconstructible(branchPrefix, rebuildSurface);
  });

  it('编译失败：假 provider 编译函数抛错前后账本逐字节相同且读取面一致', async () => {
    const { store } = await freshStore();
    await seedDecisionReadyThread(store, THREAD_A, 's1');
    await commitOk(
      store,
      blockCommitted({
        threadId: THREAD_A,
        expectedPosition: 4,
        ...nextMeta('b1'),
        blockId: 'b1',
        sourceSessionId: 's1',
        producer: 'user-input',
        kind: 'user',
      }),
    );
    await commitOk(
      store,
      blockCommitted({
        threadId: THREAD_A,
        expectedPosition: 5,
        ...nextMeta('b2'),
        blockId: 'b2',
        sourceSessionId: 's1',
        producer: 'model-output',
        kind: 'assistant',
      }),
    );
    await commitOk(
      store,
      blockRetired({
        threadId: THREAD_A,
        expectedPosition: 6,
        ...nextMeta('retire-b1'),
        blockId: 'b1',
        status: 'folded',
      }),
    );
    await commitOk(
      store,
      blockCommitted({
        threadId: THREAD_A,
        expectedPosition: 7,
        ...nextMeta('b3'),
        blockId: 'b3',
        sourceSessionId: 's1',
        producer: 'summarizer',
        kind: 'summary',
        derivedFrom: ['b1', 'b2'],
      }),
    );
    await commitOk(
      store,
      decisionRecorded({
        threadId: THREAD_A,
        expectedPosition: 8,
        expectedGeneration: 1,
        ...nextMeta('decision'),
        decisionId: 'd-1',
        sessionId: 's1',
        generation: 1,
        compositionRevision: 1,
        featureStateRefs: [{ featureId: 'feature-a', scope: 'thread-scope', version: 1 }],
        contextPrefix: 7,
      }),
    );

    const eventBytes = async (): Promise<readonly { readonly name: string; readonly hex: string }[]> => {
      const eventsDir = store.layoutFor(THREAD_A).eventsDir;
      const names = (await readdir(eventsDir)).sort(
        (left, right) => Number.parseInt(left, 10) - Number.parseInt(right, 10),
      );
      const entries: { name: string; hex: string }[] = [];
      for (const name of names) {
        const bytes = await readFile(join(eventsDir, name));
        entries.push({ name, hex: bytes.toString('hex') });
      }
      return entries;
    };

    const bytesBefore = await eventBytes();
    const prefixBefore = await store.readCommittedPrefix(THREAD_A);
    const blocksBefore = await store.readContextBlocks(THREAD_A);
    const surfaceBefore = await store.readSessionSurface(THREAD_A);
    const decisionsBefore = await store.readDecisions(THREAD_A);

    // 假供应商编译层：只消费逻辑 surface/role 投影，遇到目标 block 抛错。
    const compileForProvider = (
      surface: SessionContextSurface,
    ): readonly { readonly role: string; readonly blockId: string }[] =>
      surface.entries.map((entry) => {
        if (entry.blockId === 'b2') {
          throw new Error(`provider compile failed on block ${entry.blockId}`);
        }
        return { role: entry.role, blockId: entry.blockId };
      });

    const attempt = () => compileForProvider(rebuildSessionSurface(prefixBefore, prefixBefore.length));
    expect(attempt).toThrow(/provider compile failed on block b2/);
    expect(attempt).toThrow(/provider compile failed on block b2/);

    const bytesAfter = await eventBytes();
    expect(bytesAfter).toEqual(bytesBefore);
    expect(await store.readCommittedPrefix(THREAD_A)).toEqual(prefixBefore);
    expect(await store.readContextBlocks(THREAD_A)).toEqual(blocksBefore);
    expect(await store.readSessionSurface(THREAD_A)).toEqual(surfaceBefore);
    expect(await store.readDecisions(THREAD_A)).toEqual(decisionsBefore);
    expect(blocksBefore.surface.map((block) => block.blockId)).toEqual(['b2', 'b3']);
    expect(blocksBefore.blocks.map((block) => [block.blockId, block.status])).toEqual([
      ['b1', 'folded'],
      ['b2', 'retained'],
      ['b3', 'retained'],
    ]);

    assertStableIdentity(prefixBefore);
    assertOriginAcyclic(prefixBefore);
    assertDecisionReconstructible(prefixBefore, rebuildSurface);
  });
});
