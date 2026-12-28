/**
 * WO-10 消息块逻辑契约固定判据：身份、derivedFrom、状态派生、Session surface、
 * 接续后旧 Session 只读、跨 Thread 拒绝与重启后身份稳定。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ThreadEventStore,
  openFileThreadStore,
  commitThreadEvent,
  projectContextBlocks,
  projectDecisions,
  projectSessionSurface,
  rebuildSessionSurface,
  rebuildSurface,
} from '../../src/core/thread-owned/index.js';
import type {
  CompositionRevisionSpec,
  EventEnvelope,
  ThreadEventCommitRequest,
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
} from './message-blocks-oracle.js';

const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-message-blocks-'));
  roots.push(root);
  return root;
}

const BASE_SPEC: CompositionRevisionSpec = {
  declaredVersions: [{ name: '@agentdevjs/core', version: '0.3.0' }],
  implementationIdentity: 'impl-1',
  behaviorIdentity: 'behavior-1',
  axSurface: [],
};

function commitOk(
  prefix: readonly EventEnvelope[],
  request: ThreadEventCommitRequest,
) {
  const before = JSON.stringify(prefix);
  const result = commitThreadEvent(prefix, request);
  expect(JSON.stringify(prefix)).toBe(before);
  expect(result.status).toBe('committed');
  if (result.status !== 'committed') {
    throw new Error(`expected committed, got ${result.status} (${'reason' in result ? result.reason : ''})`);
  }
  return result;
}

function createBasePrefix(): EventEnvelope {
  return commitOk(
    [],
    threadCreated({
      expectedPosition: 1,
      idempotencyKey: 'k-create',
      eventId: 'e-create',
      cause: 'create',
      initialSessionId: 's1',
      generation: 1,
    }),
  ).fact;
}

function decisionReadyPrefix(prefix: readonly EventEnvelope[]): EventEnvelope[] {
  const committedComposition = commitOk(
    prefix,
    compositionRevisionCommitted({
      expectedPosition: prefix.length + 1,
      idempotencyKey: 'k-comp-1',
      eventId: 'e-comp-1',
      cause: 'composition',
      revision: 1,
      spec: BASE_SPEC,
      sessionId: 's1',
      generation: 1,
    }),
  ).fact;
  const withComposition = [...prefix, committedComposition];
  const captured = commitOk(
    withComposition,
    featureStateCaptured({
      expectedPosition: withComposition.length + 1,
      idempotencyKey: 'k-state-1',
      eventId: 'e-state-1',
      cause: 'capture',
      featureId: 'feature-a',
      scope: 'thread-scope',
      version: 1,
      parentVersion: null,
      source: { sessionId: 's1', generation: 1 },
      snapshot: { value: 1 },
    }),
  ).fact;
  return [...withComposition, captured];
}

describe('message block contract (WO-10)', () => {
  it('commits original and derived blocks, derives retire status, and rebuilds surface in commit order', () => {
    let prefix: readonly EventEnvelope[] = [createBasePrefix()];

    const b1 = commitOk(
      prefix,
      blockCommitted({
        expectedPosition: prefix.length + 1,
        idempotencyKey: 'k-b1',
        eventId: 'e-b1',
        cause: 'commit-block',
        blockId: 'b1',
        sourceSessionId: 's1',
        producer: 'user-input',
        kind: 'user',
        derivedFrom: [],
      }),
    ).fact;
    prefix = [...prefix, b1];
    const b2 = commitOk(
      prefix,
      blockCommitted({
        expectedPosition: prefix.length + 1,
        idempotencyKey: 'k-b2',
        eventId: 'e-b2',
        cause: 'commit-block',
        blockId: 'b2',
        sourceSessionId: 's1',
        producer: 'model-output',
        kind: 'assistant',
        derivedFrom: [],
      }),
    ).fact;
    prefix = [...prefix, b2];
    const b3 = commitOk(
      prefix,
      blockCommitted({
        expectedPosition: prefix.length + 1,
        idempotencyKey: 'k-b3',
        eventId: 'e-b3',
        cause: 'derive-block',
        blockId: 'b3',
        sourceSessionId: 's1',
        producer: 'summarizer',
        kind: 'summary',
        derivedFrom: ['b1', 'b2'],
      }),
    ).fact;
    prefix = [...prefix, b3];

    expect(rebuildSurface(prefix, prefix.length).map((block) => block.blockId)).toEqual([
      'b1',
      'b2',
      'b3',
    ]);
    const projection = projectContextBlocks(prefix);
    expect(projection.blocks.map((block) => [block.blockId, block.status])).toEqual([
      ['b1', 'retained'],
      ['b2', 'retained'],
      ['b3', 'retained'],
    ]);
    expect(projection.blocks[2]).toMatchObject({
      threadId: THREAD_A,
      sourceSessionId: 's1',
      producer: 'summarizer',
      kind: 'summary',
      derivedFrom: ['b1', 'b2'],
    });
    const surface = projectSessionSurface(prefix);
    expect(surface).toMatchObject({
      threadId: THREAD_A,
      sessionId: 's1',
      prefix: prefix.length,
      orderedBlockIds: ['b1', 'b2', 'b3'],
    });
    expect(surface.entries.map((entry) => [entry.blockId, entry.role])).toEqual([
      ['b1', 'user'],
      ['b2', 'assistant'],
      ['b3', 'system'],
    ]);

    // 状态由 retire 事件推导：block.committed payload 不含 status。
    expect(b1.payload).not.toHaveProperty('status');
    prefix = [
      ...prefix,
      commitOk(
        prefix,
        blockRetired({
          expectedPosition: prefix.length + 1,
          idempotencyKey: 'k-retire-b1',
          eventId: 'e-retire-b1',
          cause: 'retire',
          blockId: 'b1',
          status: 'hidden',
        }),
      ).fact,
    ];
    expect(projectContextBlocks(prefix).blocks.map((block) => [block.blockId, block.status])).toEqual(
      [
        ['b1', 'hidden'],
        ['b2', 'retained'],
        ['b3', 'retained'],
      ],
    );
    expect(rebuildSurface(prefix, prefix.length).map((block) => block.blockId)).toEqual([
      'b2',
      'b3',
    ]);
    expect(projectSessionSurface(prefix).orderedBlockIds).toEqual(['b2', 'b3']);
    assertStableIdentity(prefix);
    assertOriginAcyclic(prefix);
  });

  it('rejects duplicate blockId commits and keeps stable identity', () => {
    const base = [createBasePrefix()];
    const b1 = commitOk(
      base,
      blockCommitted({
        expectedPosition: 2,
        idempotencyKey: 'k-b1',
        eventId: 'e-b1',
        cause: 'commit-block',
        blockId: 'b1',
        sourceSessionId: 's1',
      }),
    ).fact;
    const prefix = [...base, b1];
    const before = JSON.stringify(prefix);

    const duplicate = commitThreadEvent(
      prefix,
      blockCommitted({
        expectedPosition: prefix.length + 1,
        idempotencyKey: 'k-b1-again',
        eventId: 'e-b1-again',
        cause: 'commit-block-again',
        blockId: 'b1',
        sourceSessionId: 's1',
      }),
    );
    expect(duplicate).toMatchObject({ status: 'rejected', reason: 'block_conflict' });
    expect(JSON.stringify(prefix)).toBe(before);
    expect(prefix.filter((fact) => fact.kind === 'block.committed')).toHaveLength(1);
    assertStableIdentity(prefix);
  });

  it('rejects dangling, self-referential and cyclic derivedFrom sources', () => {
    const base = [createBasePrefix()];

    const dangling = commitThreadEvent(
      base,
      blockCommitted({
        expectedPosition: 2,
        idempotencyKey: 'k-b3-dangling',
        eventId: 'e-b3-dangling',
        cause: 'derive-block',
        blockId: 'b3',
        sourceSessionId: 's1',
        derivedFrom: ['b1'],
      }),
    );
    expect(dangling).toMatchObject({ status: 'rejected', reason: 'block_source_missing' });

    const b1 = commitOk(
      base,
      blockCommitted({
        expectedPosition: 2,
        idempotencyKey: 'k-b1',
        eventId: 'e-b1',
        cause: 'commit-block',
        blockId: 'b1',
        sourceSessionId: 's1',
      }),
    ).fact;
    const prefix = [...base, b1];

    // 自引用 / 未来引用：当前 blockId 尚未提交，不能作为更早来源。
    const self = commitThreadEvent(
      prefix,
      blockCommitted({
        expectedPosition: prefix.length + 1,
        idempotencyKey: 'k-b2-self',
        eventId: 'e-b2-self',
        cause: 'derive-block',
        blockId: 'b2',
        sourceSessionId: 's1',
        derivedFrom: ['b1', 'b2'],
      }),
    );
    expect(self).toMatchObject({ status: 'rejected', reason: 'block_source_missing' });

    const b2 = commitOk(
      prefix,
      blockCommitted({
        expectedPosition: prefix.length + 1,
        idempotencyKey: 'k-b2',
        eventId: 'e-b2',
        cause: 'derive-block',
        blockId: 'b2',
        sourceSessionId: 's1',
        derivedFrom: ['b1'],
      }),
    ).fact;
    const withB2 = [...prefix, b2];
    assertOriginAcyclic(withB2);
    expect(rebuildSurface(withB2, withB2.length).map((block) => block.blockId)).toEqual([
      'b1',
      'b2',
    ]);
    // 已提交块身份不可改写：同一 blockId 再次提交仍被拒绝。
    expect(
      commitThreadEvent(
        withB2,
        blockCommitted({
          expectedPosition: withB2.length + 1,
          idempotencyKey: 'k-b1-rewrite',
          eventId: 'e-b1-rewrite',
          cause: 'rewrite',
          blockId: 'b1',
          sourceSessionId: 's1',
          derivedFrom: ['b2'],
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'block_conflict' });
  });

  it('rejects cross-thread block sources through isolated thread ledgers', async () => {
    const root = await freshRoot();
    const store = openFileThreadStore({ rootDir: root });

    const createA = await store.commit(
      threadCreated({
        threadId: THREAD_A,
        expectedPosition: 1,
        idempotencyKey: 'k-create-a',
        eventId: 'e-create-a',
        cause: 'create',
        initialSessionId: 's1',
        generation: 1,
      }),
    );
    expect(createA.status).toBe('committed');

    const a1 = await store.commit(
      blockCommitted({
        threadId: THREAD_A,
        expectedPosition: 2,
        idempotencyKey: 'k-a1',
        eventId: 'e-a1',
        cause: 'commit-block',
        blockId: 'a1',
        sourceSessionId: 's1',
      }),
    );
    expect(a1.status).toBe('committed');

    const createB = await store.commit(
      threadCreated({
        threadId: THREAD_B,
        expectedPosition: 1,
        idempotencyKey: 'k-create-b',
        eventId: 'e-create-b',
        cause: 'create',
        initialSessionId: 's-b',
        generation: 1,
      }),
    );
    expect(createB.status).toBe('committed');

    const crossThread = await store.commit(
      blockCommitted({
        threadId: THREAD_B,
        expectedPosition: 2,
        idempotencyKey: 'k-b-cross',
        eventId: 'e-b-cross',
        cause: 'derive-block',
        blockId: 'b-cross',
        sourceSessionId: 's-b',
        derivedFrom: ['a1'],
      }),
    );
    expect(crossThread).toMatchObject({ status: 'rejected', reason: 'block_source_missing' });
    expect(await store.readCommittedPrefix(THREAD_B)).toHaveLength(1);
    expect(await store.readCommittedPrefix(THREAD_A)).toHaveLength(2);
  });

  it('makes the old session read-only after succession while keeping earlier blocks readable', () => {
    let prefix: readonly EventEnvelope[] = [createBasePrefix()];
    prefix = [
      ...prefix,
      commitOk(
        prefix,
        blockCommitted({
          expectedPosition: prefix.length + 1,
          idempotencyKey: 'k-b1',
          eventId: 'e-b1',
          cause: 'commit-block',
          blockId: 'b1',
          sourceSessionId: 's1',
        }),
      ).fact,
    ];

    const base = prefix.length;
    prefix = [
      ...prefix,
      commitOk(
        prefix,
        successionRequested({
          expectedPosition: base + 1,
          idempotencyKey: 'k-req',
          eventId: 'e-req',
          cause: 'succession',
          successionId: 'succ-1',
          candidateSessionId: 's2',
        }),
      ).fact,
    ];
    prefix = [
      ...prefix,
      commitOk(
        prefix,
        successorReady({
          expectedPosition: base + 2,
          idempotencyKey: 'k-ready',
          eventId: 'e-ready',
          cause: 'succession',
          successionId: 'succ-1',
          candidateSessionId: 's2',
        }),
      ).fact,
    ];
    prefix = [
      ...prefix,
      commitOk(
        prefix,
        headAdvanced({
          expectedPosition: base + 3,
          idempotencyKey: 'k-advance',
          eventId: 'e-advance',
          cause: 'succession',
          successionId: 'succ-1',
          fromSessionId: 's1',
          toSessionId: 's2',
        }),
      ).fact,
    ];

    const oldWrite = commitThreadEvent(
      prefix,
      blockCommitted({
        expectedPosition: prefix.length + 1,
        idempotencyKey: 'k-b2-old',
        eventId: 'e-b2-old',
        cause: 'old-session-write',
        blockId: 'b2-old',
        sourceSessionId: 's1',
      }),
    );
    expect(oldWrite).toMatchObject({ status: 'rejected', reason: 'session_not_authority' });

    const newWrite = commitOk(
      prefix,
      blockCommitted({
        expectedPosition: prefix.length + 1,
        idempotencyKey: 'k-b2',
        eventId: 'e-b2',
        cause: 'new-session-write',
        blockId: 'b2',
        sourceSessionId: 's2',
      }),
    ).fact;
    const next = [...prefix, newWrite];
    expect(rebuildSurface(next, next.length)).toMatchObject([
      { blockId: 'b1', sourceSessionId: 's1' },
      { blockId: 'b2', sourceSessionId: 's2' },
    ]);
    expect(projectSessionSurface(next)).toMatchObject({
      sessionId: 's2',
      orderedBlockIds: ['b1', 'b2'],
    });
  });

  it('rebuildSurface reads only the requested prefix and ignores later commits and retires', () => {
    let prefix: readonly EventEnvelope[] = [createBasePrefix()];
    prefix = [
      ...prefix,
      commitOk(
        prefix,
        blockCommitted({
          expectedPosition: prefix.length + 1,
          idempotencyKey: 'k-b1',
          eventId: 'e-b1',
          cause: 'commit-block',
          blockId: 'b1',
          sourceSessionId: 's1',
        }),
      ).fact,
    ];
    const afterB1 = prefix.length; // 2
    prefix = [
      ...prefix,
      commitOk(
        prefix,
        blockRetired({
          expectedPosition: prefix.length + 1,
          idempotencyKey: 'k-retire-b1',
          eventId: 'e-retire-b1',
          cause: 'retire',
          blockId: 'b1',
          status: 'replaced',
        }),
      ).fact,
    ];
    prefix = [
      ...prefix,
      commitOk(
        prefix,
        blockCommitted({
          expectedPosition: prefix.length + 1,
          idempotencyKey: 'k-b2',
          eventId: 'e-b2',
          cause: 'commit-block',
          blockId: 'b2',
          sourceSessionId: 's1',
        }),
      ).fact,
    ];
    const beforeDecision = prefix.length; // 4
    expect(rebuildSurface(prefix, 0)).toEqual([]);
    expect(rebuildSurface(prefix, afterB1).map((block) => block.blockId)).toEqual(['b1']);
    expect(rebuildSurface(prefix, beforeDecision).map((block) => block.blockId)).toEqual(['b2']);
    expect(rebuildSessionSurface(prefix, afterB1).orderedBlockIds).toEqual(['b1']);
    expect(() => rebuildSurface(prefix, prefix.length + 1)).toThrow(/prefix/);
    expect(() => rebuildSurface(prefix, -1)).toThrow(/prefix/);
  });

  it('records decision contextPrefix, rejects mismatched prefixes and empty block surfaces', () => {
    let prefix: readonly EventEnvelope[] = [createBasePrefix()];
    prefix = [
      ...prefix,
      commitOk(
        prefix,
        blockCommitted({
          expectedPosition: prefix.length + 1,
          idempotencyKey: 'k-b1',
          eventId: 'e-b1',
          cause: 'commit-block',
          blockId: 'b1',
          sourceSessionId: 's1',
        }),
      ).fact,
    ];
    prefix = decisionReadyPrefix(prefix);
    const ledgerLengthAtDecision = prefix.length;

    const wrongPrefix = commitThreadEvent(
      prefix,
      decisionRecorded({
        expectedPosition: prefix.length + 1,
        expectedGeneration: 1,
        idempotencyKey: 'k-dec-wrong-prefix',
        eventId: 'e-dec-wrong-prefix',
        cause: 'decision',
        decisionId: 'd-wrong-prefix',
        sessionId: 's1',
        generation: 1,
        compositionRevision: 1,
        featureStateRefs: [{ featureId: 'feature-a', scope: 'thread-scope', version: 1 }],
        contextPrefix: ledgerLengthAtDecision - 1,
      }),
    );
    expect(wrongPrefix).toMatchObject({
      status: 'rejected',
      reason: 'decision_context_prefix_mismatch',
    });

    const decision = commitOk(
      prefix,
      decisionRecorded({
        expectedPosition: prefix.length + 1,
        expectedGeneration: 1,
        idempotencyKey: 'k-dec',
        eventId: 'e-dec',
        cause: 'decision',
        decisionId: 'd-1',
        sessionId: 's1',
        generation: 1,
        compositionRevision: 1,
        featureStateRefs: [{ featureId: 'feature-a', scope: 'thread-scope', version: 1 }],
        contextPrefix: ledgerLengthAtDecision,
      }),
    ).fact;
    expect(decision.payload).toMatchObject({ contextPrefix: ledgerLengthAtDecision });
    prefix = [...prefix, decision];
    expect(projectDecisions(prefix).decisions[0]).toMatchObject({
      decisionId: 'd-1',
      contextPrefix: ledgerLengthAtDecision,
    });
    expect(rebuildSurface(prefix, ledgerLengthAtDecision).map((block) => block.blockId)).toEqual([
      'b1',
    ]);
    assertDecisionReconstructible(prefix, rebuildSurface);

    prefix = [
      ...prefix,
      commitOk(
        prefix,
        blockRetired({
          expectedPosition: prefix.length + 1,
          idempotencyKey: 'k-retire-b1',
          eventId: 'e-retire-b1',
          cause: 'retire',
          blockId: 'b1',
          status: 'hidden',
        }),
      ).fact,
    ];
    const emptySurface = commitThreadEvent(
      prefix,
      decisionRecorded({
        expectedPosition: prefix.length + 1,
        expectedGeneration: 1,
        idempotencyKey: 'k-dec-empty',
        eventId: 'e-dec-empty',
        cause: 'decision',
        decisionId: 'd-empty',
        sessionId: 's1',
        generation: 1,
        compositionRevision: 1,
        featureStateRefs: [{ featureId: 'feature-a', scope: 'thread-scope', version: 1 }],
        contextPrefix: prefix.length,
      }),
    );
    expect(emptySurface).toMatchObject({
      status: 'rejected',
      reason: 'decision_context_surface_empty',
    });
  });

  it('preserves block identity, derivedFrom and surface across store restart', async () => {
    const root = await freshRoot();
    let store = openFileThreadStore({ rootDir: root });

    expect(
      await store.commit(
        threadCreated({
          expectedPosition: 1,
          idempotencyKey: 'k-create',
          eventId: 'e-create',
          cause: 'create',
          initialSessionId: 's1',
          generation: 1,
        }),
      ),
    ).toMatchObject({ status: 'committed' });
    expect(
      await store.commit(
        blockCommitted({
          expectedPosition: 2,
          idempotencyKey: 'k-b1',
          eventId: 'e-b1',
          cause: 'commit-block',
          blockId: 'b1',
          sourceSessionId: 's1',
        }),
      ),
    ).toMatchObject({ status: 'committed' });
    expect(
      await store.commit(
        blockCommitted({
          expectedPosition: 3,
          idempotencyKey: 'k-b2',
          eventId: 'e-b2',
          cause: 'derive-block',
          blockId: 'b2',
          sourceSessionId: 's1',
          producer: 'summarizer',
          kind: 'summary',
          derivedFrom: ['b1'],
        }),
      ),
    ).toMatchObject({ status: 'committed' });
    expect(
      await store.commit(
        blockRetired({
          expectedPosition: 4,
          idempotencyKey: 'k-retire-b1',
          eventId: 'e-retire-b1',
          cause: 'retire',
          blockId: 'b1',
          status: 'folded',
        }),
      ),
    ).toMatchObject({ status: 'committed' });

    const prefixBefore = await store.readCommittedPrefix(THREAD_A);
    const blocksBefore = await store.readContextBlocks(THREAD_A);
    const surfaceBefore = await store.readSessionSurface(THREAD_A);

    store = openFileThreadStore({ rootDir: root });
    const prefixAfter = await store.readCommittedPrefix(THREAD_A);
    expect(prefixAfter).toEqual(prefixBefore);
    expect(await store.readContextBlocks(THREAD_A)).toEqual(blocksBefore);
    expect(await store.readSessionSurface(THREAD_A)).toEqual(surfaceBefore);
    expect(blocksBefore.blocks).toMatchObject([
      { blockId: 'b1', status: 'folded', derivedFrom: [] },
      { blockId: 'b2', status: 'retained', derivedFrom: ['b1'] },
    ]);
    expect(surfaceBefore.orderedBlockIds).toEqual(['b2']);
    expect(rebuildSurface(prefixAfter, prefixAfter.length)).toEqual(blocksBefore.surface);
  });
});
