/**
 * WO-10 三条固定回归：对应 TLA MessageBlocks 模型的故障对照
 * ff111d7f077d（重建器忽略 retire）、1be2b073056a（允许重复提交）、
 * 21f566855c55（派生来源未提交）。
 *
 * 每条回归用故意写错的副本制造反例，证明判据能够抓住该缺陷；生产实现
 * 同时由 message-blocks-contract / properties 测试验证拒绝。
 */

import { describe, expect, it } from 'vitest';

import {
  commitThreadEvent,
  rebuildSurface,
} from '../../src/core/thread-owned/index.js';
import type {
  CompositionRevisionSpec,
  EventEnvelope,
  ThreadEventCommitRequest,
} from '../../src/core/thread-owned/index.js';
import {
  blockCommitted,
  blockRetired,
  compositionRevisionCommitted,
  decisionRecorded,
  featureStateCaptured,
  threadCreated,
} from './helpers.js';
import {
  assertDecisionReconstructible,
  assertOriginAcyclic,
  assertStableIdentity,
  faultyAppendRawFact,
  faultyRebuildSurfaceIgnoresRetire,
} from './message-blocks-oracle.js';

const BASE_SPEC: CompositionRevisionSpec = {
  declaredVersions: [{ name: '@agentdevjs/core', version: '0.3.0' }],
  implementationIdentity: 'impl-1',
  behaviorIdentity: 'behavior-1',
  axSurface: [],
};

function commitOk(prefix: readonly EventEnvelope[], request: ThreadEventCommitRequest) {
  const result = commitThreadEvent(prefix, request);
  expect(result.status).toBe('committed');
  if (result.status !== 'committed') {
    throw new Error(`expected committed, got ${result.status}`);
  }
  return result.fact;
}

function createPrefix(): EventEnvelope[] {
  return [
    commitOk(
      [],
      threadCreated({
        expectedPosition: 1,
        idempotencyKey: 'k-create',
        eventId: 'e-create',
        cause: 'create',
        initialSessionId: 's1',
        generation: 1,
      }),
    ),
  ];
}

describe('message block fixed regressions (WO-10)', () => {
  it('ff111d7f077d: catches a rebuilder that ignores retire facts', () => {
    let prefix: EventEnvelope[] = createPrefix();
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
      ),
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
      ),
    ];
    prefix = [
      ...prefix,
      commitOk(
        prefix,
        compositionRevisionCommitted({
          expectedPosition: prefix.length + 1,
          idempotencyKey: 'k-comp',
          eventId: 'e-comp',
          cause: 'composition',
          revision: 1,
          spec: BASE_SPEC,
          sessionId: 's1',
          generation: 1,
        }),
      ),
    ];
    prefix = [
      ...prefix,
      commitOk(
        prefix,
        featureStateCaptured({
          expectedPosition: prefix.length + 1,
          idempotencyKey: 'k-state',
          eventId: 'e-state',
          cause: 'capture',
          featureId: 'feature-a',
          scope: 'thread-scope',
          version: 1,
          parentVersion: null,
          source: { sessionId: 's1', generation: 1 },
          snapshot: { value: 1 },
        }),
      ),
    ];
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
      ),
    ];
    const contextPrefix = prefix.length;
    prefix = [
      ...prefix,
      commitOk(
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
          contextPrefix,
        }),
      ),
    ];

    expect(rebuildSurface(prefix, contextPrefix).map((block) => block.blockId)).toEqual(['b2']);
    expect(() => assertDecisionReconstructible(prefix, rebuildSurface)).not.toThrow();
    expect(() => assertDecisionReconstructible(prefix, faultyRebuildSurfaceIgnoresRetire)).toThrow(
      /DecisionReconstructible/,
    );

    // 与 TLA 对照一致的轨迹：提交 b1 → 退役 b1 → 决策；正确期望集合为空，
    // 忽略 retire 的重建器会错误地返回 b1，同样被同一判据抓住。
    const retiredOnly = createPrefix();
    const b1 = commitOk(
      retiredOnly,
      blockCommitted({
        expectedPosition: 2,
        idempotencyKey: 'k-b1-only',
        eventId: 'e-b1-only',
        cause: 'commit-block',
        blockId: 'b1',
        sourceSessionId: 's1',
      }),
    );
    const withRetire = [
      ...retiredOnly,
      b1,
      commitOk(
        [...retiredOnly, b1],
        blockRetired({
          expectedPosition: 3,
          idempotencyKey: 'k-retire-only',
          eventId: 'e-retire-only',
          cause: 'retire',
          blockId: 'b1',
          status: 'hidden',
        }),
      ),
    ];
    const rawDecisionLedger = [
      ...withRetire,
      {
        ...withRetire[0]!,
        position: 4,
        eventId: 'faulty-decision',
        idempotencyKey: 'faulty-decision-key',
        cause: 'faulty-copy',
        kind: 'decision.recorded',
        payload: { decisionId: 'd-empty', contextPrefix: 3 },
      },
    ] as unknown as EventEnvelope[];
    expect(() => assertDecisionReconstructible(rawDecisionLedger, rebuildSurface)).toThrow(
      /DecisionReconstructible/,
    );
    expect(() =>
      assertDecisionReconstructible(rawDecisionLedger, faultyRebuildSurfaceIgnoresRetire),
    ).toThrow(/DecisionReconstructible/);
  });

  it('1be2b073056a: catches a faulty duplicate-commit copy via StableIdentity', () => {
    const base = createPrefix();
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
    );
    const prefix = [...base, b1];
    // 生产契约拒绝同一 blockId 的再次提交。
    expect(
      commitThreadEvent(
        prefix,
        blockCommitted({
          expectedPosition: 3,
          idempotencyKey: 'k-b1-again',
          eventId: 'e-b1-again',
          cause: 'commit-block-again',
          blockId: 'b1',
          sourceSessionId: 's1',
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'block_conflict' });
    // 故意写错副本跳过重复检查，判据必须检出。
    const faultyLedger = [
      ...prefix,
      faultyAppendRawFact(prefix, 'block.committed', {
        blockId: 'b1',
        sourceSessionId: 's1',
        producer: 'producer-a',
        kind: 'original',
        derivedFrom: [],
      }),
    ];
    expect(() => assertStableIdentity(faultyLedger)).toThrow(/StableIdentity/);
  });

  it('21f566855c55: catches a faulty dangling-source commit copy via OriginAcyclic', () => {
    const prefix = createPrefix();
    // 生产契约拒绝尚未提交的来源。
    expect(
      commitThreadEvent(
        prefix,
        blockCommitted({
          expectedPosition: 2,
          idempotencyKey: 'k-b3',
          eventId: 'e-b3',
          cause: 'derive-block',
          blockId: 'b3',
          sourceSessionId: 's1',
          derivedFrom: ['b1'],
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'block_source_missing' });
    // 故意写错副本跳过来源检查，判据必须检出。
    const faultyLedger = [
      ...prefix,
      faultyAppendRawFact(prefix, 'block.committed', {
        blockId: 'b3',
        sourceSessionId: 's1',
        producer: 'summarizer',
        kind: 'summary',
        derivedFrom: ['b1'],
      }),
    ];
    expect(() => assertOriginAcyclic(faultyLedger)).toThrow(/OriginAcyclic/);
  });
});
