/**
 * WO-10 消息块性质测试：
 * - 随机合法事件序列下，每条决策的 rebuildSurface 结果等于独立期望集合；
 * - 同一 blockId 至多一条 commit（重复提交被拒绝且不制造第二份事实）；
 * - 派生来源始终指向更早提交的同 Thread block；
 * - 退役状态与 surface 顺序可由前缀重建。
 */

import { describe, expect, it } from 'vitest';
import fc from 'fast-check';

import {
  commitThreadEvent,
  compositionRevisionDigest,
  projectContextBlocks,
  rebuildSurface,
} from '../../src/core/thread-owned/index.js';
import type {
  CompositionRevisionSpec,
  ContextBlockRetireStatus,
  EventEnvelope,
  ThreadEventCommitRequest,
} from '../../src/core/thread-owned/index.js';
import {
  THREAD_A,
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
  independentSurface,
} from './message-blocks-oracle.js';

type Step =
  | { readonly type: 'commit'; readonly blockSeed: number; readonly sourceSeed: number }
  | { readonly type: 'duplicate'; readonly blockSeed: number }
  | {
      readonly type: 'retire';
      readonly blockSeed: number;
      readonly status: ContextBlockRetireStatus;
    }
  | { readonly type: 'decide' };

const RETIRE_STATUSES: readonly ContextBlockRetireStatus[] = [
  'hidden',
  'replaced',
  'folded',
  'expired',
  'unavailable',
];

const stepArbitrary: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      type: fc.constant('commit' as const),
      blockSeed: fc.integer({ min: 0, max: 7 }),
      sourceSeed: fc.integer({ min: 0, max: 255 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      type: fc.constant('duplicate' as const),
      blockSeed: fc.integer({ min: 0, max: 7 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      type: fc.constant('retire' as const),
      blockSeed: fc.integer({ min: 0, max: 7 }),
      status: fc.constantFrom(...RETIRE_STATUSES),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ type: fc.constant('decide' as const) }),
  },
);

/** 固定覆盖前缀：确保每种分支在随机序列中都被触达。 */
const COVERAGE_STEPS: readonly Step[] = [
  { type: 'commit', blockSeed: 0, sourceSeed: 0 },
  { type: 'commit', blockSeed: 1, sourceSeed: 1 },
  { type: 'duplicate', blockSeed: 0 },
  { type: 'retire', blockSeed: 0, status: 'hidden' },
  { type: 'decide' },
  { type: 'retire', blockSeed: 1, status: 'folded' },
  { type: 'retire', blockSeed: 1, status: 'replaced' },
  { type: 'retire', blockSeed: 7, status: 'expired' },
  { type: 'decide' },
];

const BASE_SPEC: CompositionRevisionSpec = {
  declaredVersions: [{ name: '@agentdevjs/core', version: '0.3.0' }],
  implementationIdentity: 'impl-1',
  behaviorIdentity: 'behavior-1',
  axSurface: [],
};

function committedBlockIds(prefix: readonly EventEnvelope[]): string[] {
  const ids: string[] = [];
  for (const fact of prefix) {
    if (fact.kind === 'block.committed') {
      ids.push(fact.payload.blockId);
    }
  }
  return ids;
}

describe('message blocks properties (WO-10)', () => {
  it('rebuilds every decision surface from the ledger prefix and keeps block commits unique', () => {
    const reached = {
      commit: 0,
      derived: 0,
      duplicateRejected: 0,
      retire: 0,
      retireRejected: 0,
      decision: 0,
      decisionEmptyRejected: 0,
    };

    fc.assert(
      fc.property(
        fc.array(stepArbitrary, { minLength: 6, maxLength: 20 }),
        (steps) => {
          let prefix: readonly EventEnvelope[] = [];
          let metaCounter = 0;
          const nextMeta = () => {
            metaCounter += 1;
            return {
              idempotencyKey: `k-${metaCounter}`,
              eventId: `e-${metaCounter}`,
              cause: `prop-${metaCounter}`,
            };
          };
          const commitRaw = (request: ThreadEventCommitRequest) => {
            const before = JSON.stringify(prefix);
            const result = commitThreadEvent(prefix, request);
            expect(JSON.stringify(prefix)).toBe(before);
            return result;
          };
          const commitOk = (request: ThreadEventCommitRequest): EventEnvelope => {
            const result = commitRaw(request);
            expect(result.status).toBe('committed');
            if (result.status !== 'committed') {
              throw new Error(`expected committed, got ${result.status}`);
            }
            prefix = [...prefix, result.fact];
            return result.fact;
          };

          commitOk(
            threadCreated({
              expectedPosition: 1,
              ...nextMeta(),
              initialSessionId: 's1',
              generation: 1,
            }),
          );
          commitOk(
            compositionRevisionCommitted({
              expectedPosition: 2,
              ...nextMeta(),
              revision: 1,
              spec: BASE_SPEC,
              sessionId: 's1',
              generation: 1,
            }),
          );
          commitOk(
            featureStateCaptured({
              expectedPosition: 3,
              ...nextMeta(),
              featureId: 'feature-a',
              scope: 'thread-scope',
              version: 1,
              parentVersion: null,
              source: { sessionId: 's1', generation: 1 },
              snapshot: { value: 1 },
            }),
          );
          expect(compositionRevisionDigest(BASE_SPEC)).toMatch(/^sha256:/);

          let decisionCounter = 0;

          for (const step of [...COVERAGE_STEPS, ...steps]) {
            switch (step.type) {
              case 'commit': {
                const blockId = `b${step.blockSeed}`;
                const alreadyCommitted = committedBlockIds(prefix);
                if (alreadyCommitted.includes(blockId)) {
                  const result = commitRaw(
                    blockCommitted({
                      expectedPosition: prefix.length + 1,
                      ...nextMeta(),
                      blockId,
                      sourceSessionId: 's1',
                    }),
                  );
                  expect(result).toMatchObject({ status: 'rejected', reason: 'block_conflict' });
                  reached.duplicateRejected += 1;
                  break;
                }
                const derivedFrom = alreadyCommitted.filter(
                  (_id, index) => ((step.sourceSeed >> (index % 8)) & 1) === 1,
                );
                const fact = commitOk(
                  blockCommitted({
                    expectedPosition: prefix.length + 1,
                    ...nextMeta(),
                    blockId,
                    sourceSessionId: 's1',
                    producer: derivedFrom.length > 0 ? 'summarizer' : 'user-input',
                    kind: derivedFrom.length > 0 ? 'summary' : 'user',
                    derivedFrom,
                  }),
                );
                expect(fact.payload).toMatchObject({ blockId, derivedFrom });
                reached.commit += 1;
                if (derivedFrom.length > 0) reached.derived += 1;
                break;
              }
              case 'duplicate': {
                const blockId = `b${step.blockSeed}`;
                const alreadyCommitted = committedBlockIds(prefix);
                if (!alreadyCommitted.includes(blockId)) break;
                const result = commitRaw(
                  blockCommitted({
                    expectedPosition: prefix.length + 1,
                    ...nextMeta(),
                    blockId,
                    sourceSessionId: 's1',
                  }),
                );
                expect(result).toMatchObject({ status: 'rejected', reason: 'block_conflict' });
                reached.duplicateRejected += 1;
                break;
              }
              case 'retire': {
                const blockId = `b${step.blockSeed}`;
                const projection = projectContextBlocks(prefix);
                const target = projection.blocks.find((block) => block.blockId === blockId);
                const result = commitRaw(
                  blockRetired({
                    expectedPosition: prefix.length + 1,
                    ...nextMeta(),
                    blockId,
                    status: step.status,
                  }),
                );
                if (!target) {
                  expect(result).toMatchObject({ status: 'rejected', reason: 'block_not_found' });
                  reached.retireRejected += 1;
                } else if (target.status !== 'retained') {
                  expect(result).toMatchObject({
                    status: 'rejected',
                    reason: 'block_state_conflict',
                  });
                  reached.retireRejected += 1;
                } else {
                  expect(result.status).toBe('committed');
                  if (result.status !== 'committed') throw new Error('retire failed');
                  prefix = [...prefix, result.fact];
                  reached.retire += 1;
                }
                break;
              }
              case 'decide': {
                const blocksCommitted = committedBlockIds(prefix).length;
                const expected = independentSurface(prefix, prefix.length);
                const decisionId = `d-${decisionCounter}`;
                decisionCounter += 1;
                if (blocksCommitted === 0) break;
                const result = commitRaw(
                  decisionRecorded({
                    expectedPosition: prefix.length + 1,
                    expectedGeneration: 1,
                    ...nextMeta(),
                    decisionId,
                    sessionId: 's1',
                    generation: 1,
                    compositionRevision: 1,
                    featureStateRefs: [
                      { featureId: 'feature-a', scope: 'thread-scope', version: 1 },
                    ],
                    contextPrefix: prefix.length,
                  }),
                );
                if (expected.length === 0) {
                  expect(result).toMatchObject({
                    status: 'rejected',
                    reason: 'decision_context_surface_empty',
                  });
                  reached.decisionEmptyRejected += 1;
                } else {
                  expect(result.status).toBe('committed');
                  if (result.status !== 'committed') throw new Error('decision failed');
                  expect(result.fact.payload).toMatchObject({ contextPrefix: prefix.length });
                  prefix = [...prefix, result.fact];
                  reached.decision += 1;
                }
                break;
              }
            }

            assertStableIdentity(prefix);
            assertOriginAcyclic(prefix);
            assertDecisionReconstructible(prefix, rebuildSurface);
            const blockProjection = projectContextBlocks(prefix);
            expect(blockProjection.surface.map((block) => block.blockId)).toEqual(
              rebuildSurface(prefix, prefix.length).map((block) => block.blockId),
            );
            const commitCounts = new Map<string, number>();
            for (const fact of prefix) {
              if (fact.kind !== 'block.committed') continue;
              commitCounts.set(
                fact.payload.blockId,
                (commitCounts.get(fact.payload.blockId) ?? 0) + 1,
              );
            }
            for (const count of commitCounts.values()) {
              expect(count).toBeLessThanOrEqual(1);
            }
          }
        },
      ),
      { numRuns: 80 },
    );

    expect(reached.commit).toBeGreaterThan(0);
    expect(reached.derived).toBeGreaterThan(0);
    expect(reached.duplicateRejected).toBeGreaterThan(0);
    expect(reached.retire).toBeGreaterThan(0);
    expect(reached.retireRejected).toBeGreaterThan(0);
    expect(reached.decision).toBeGreaterThan(0);
    expect(reached.decisionEmptyRejected).toBeGreaterThan(0);
  }, 30_000);
});
