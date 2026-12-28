/**
 * WO-14 固定回归：对应 V8 编排模型故障对照与既有风险覆盖。
 *
 * 生产实现由契约/性质测试验证拒绝；这里为每条风险保留一个“故意写错的副本”，
 * 证明独立判据确实能抓住忽略编排、用最终日志回放旧决策、重复块、非法来源、
 * 旧写者与非法工具结构等缺陷。
 */

import { describe, expect, it } from 'vitest';

import {
  commitThreadEvent,
  compositionRevisionDigest,
  rebuildSurface,
  successionPlanDigest,
} from '../../src/core/thread-owned/index.js';
import type {
  BlockMessage,
  CompositionRevisionSpec,
  EventEnvelope,
  SuccessionArrangementPlan,
  ThreadEventCommitRequest,
} from '../../src/core/thread-owned/index.js';
import {
  blockCommitted,
  blockMessage,
  compositionRevisionCommitted,
  decisionRecorded,
  featureStateCaptured,
  headAdvanced,
  successorReady,
  successionRequested,
  threadCreated,
} from './helpers.js';
import {
  assertAppendOnlySessions,
  assertDecisionReconstructible,
  assertOriginAcyclic,
  assertStableIdentity,
  faultyAppendRawFact,
  faultyRebuildSurfaceIgnoresArrangement,
  faultyRebuildSurfaceUsesLatestLedger,
  independentToolStructureError,
} from './message-blocks-oracle.js';

const BASE_SPEC: CompositionRevisionSpec = {
  declaredVersions: [{ name: '@agentdevjs/core', version: '0.3.0' }],
  implementationIdentity: 'impl-1',
  behaviorIdentity: 'behavior-1',
  axSurface: [],
};

let counter = 0;
function meta(tag: string) {
  counter += 1;
  return {
    idempotencyKey: `${tag}-k-${counter}`,
    eventId: `${tag}-e-${counter}`,
    cause: tag,
  };
}

function commitOk(prefix: readonly EventEnvelope[], request: ThreadEventCommitRequest) {
  const result = commitThreadEvent(prefix, request);
  expect(result.status).toBe('committed');
  if (result.status !== 'committed') {
    throw new Error(`expected committed, got ${result.status}`);
  }
  return result.fact;
}

function createPrefix(sessionId = 's1'): EventEnvelope[] {
  return [
    commitOk(
      [],
      threadCreated({
        expectedPosition: 1,
        ...meta('create'),
        initialSessionId: sessionId,
        generation: 1,
      }),
    ),
  ];
}

function append(
  prefix: EventEnvelope[],
  blockId: string,
  sessionId: string,
  options: {
    readonly kind?: string;
    readonly derivedFrom?: readonly string[];
    readonly role?: BlockMessage['role'];
    readonly content?: unknown;
    readonly message?: BlockMessage;
  } = {},
): EventEnvelope[] {
  return [
    ...prefix,
    commitOk(
      prefix,
      blockCommitted({
        expectedPosition: prefix.length + 1,
        ...meta(blockId),
        blockId,
        sourceSessionId: sessionId,
        kind: options.kind,
        derivedFrom: options.derivedFrom,
        role: options.role,
        content: options.content,
        message: options.message,
      }),
    ),
  ];
}

function buildFixedArrangementLedger(): EventEnvelope[] {
  let prefix = createPrefix('s1');
  prefix = append(prefix, 'A', 's1', { content: 'A' });
  prefix = append(prefix, 'B', 's1', { content: 'B' });
  prefix = append(prefix, 'C', 's1', { content: 'C' });
  prefix = [
    ...prefix,
    commitOk(
      prefix,
      compositionRevisionCommitted({
        expectedPosition: prefix.length + 1,
        ...meta('comp'),
        revision: 1,
        spec: BASE_SPEC,
        sessionId: 's1',
        generation: 1,
      }),
    ),
  ];
  const plan: SuccessionArrangementPlan = {
    orderedBlockIds: ['A', 'D', 'C'],
    newBlocks: [
      {
        blockId: 'D',
        producer: 'summarizer',
        kind: 'folded',
        derivedFrom: ['B'],
        message: blockMessage({ role: 'user', content: 'D', kind: 'folded' }),
      },
    ],
  };
  prefix = [
    ...prefix,
    commitOk(
      prefix,
      featureStateCaptured({
        expectedPosition: prefix.length + 1,
        ...meta('state-s1'),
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
      successionRequested({
        expectedPosition: prefix.length + 1,
        ...meta('req'),
        successionId: 'succ-2',
        candidateSessionId: 's2',
      }),
    ),
  ];
  prefix = [
    ...prefix,
    commitOk(
      prefix,
      successorReady({
        expectedPosition: prefix.length + 1,
        ...meta('ready'),
        successionId: 'succ-2',
        candidateSessionId: 's2',
        plan,
      }),
    ),
  ];
  prefix = [
    ...prefix,
    commitOk(
      prefix,
      headAdvanced({
        expectedPosition: prefix.length + 1,
        ...meta('advance'),
        successionId: 'succ-2',
        fromSessionId: 's1',
        toSessionId: 's2',
        planDigest: successionPlanDigest(plan),
      }),
    ),
  ];
  prefix = [
    ...prefix,
    commitOk(
      prefix,
      featureStateCaptured({
        expectedPosition: prefix.length + 1,
        ...meta('state-s2'),
        featureId: 'feature-a',
        scope: 'thread-scope',
        version: 2,
        parentVersion: 1,
        source: { sessionId: 's2', generation: 1 },
        snapshot: { value: 2 },
      }),
    ),
  ];
  const cut = prefix.length;
  prefix = [
    ...prefix,
    commitOk(
      prefix,
      decisionRecorded({
        expectedPosition: prefix.length + 1,
        expectedGeneration: 1,
        ...meta('decision-s2'),
        decisionId: 'd-s2',
        sessionId: 's2',
        generation: 1,
        compositionRevision: 1,
        featureStateRefs: [{ featureId: 'feature-a', scope: 'thread-scope', version: 2 }],
        contextPrefix: cut,
      }),
    ),
  ];
  // 决策后继续追加：最终日志的 head surface 已不同，旧决策仍须回放 [A,D,C]。
  prefix = append(prefix, 'E', 's2', { content: 'E' });
  return prefix;
}

describe('message block fixed regressions (WO-14)', () => {
  it('catches a rebuilder that ignores session arrangement and a replayer that uses the latest ledger for old decisions', () => {
    const prefix = buildFixedArrangementLedger();
    const decision = prefix.find((fact) => fact.kind === 'decision.recorded')!;
    const cut = (decision.payload as { contextPrefix: number }).contextPrefix;

    expect(rebuildSurface(prefix, cut).map((block) => block.blockId)).toEqual(['A', 'D', 'C']);
    expect(() => assertDecisionReconstructible(prefix, rebuildSurface)).not.toThrow();
    expect(() =>
      assertDecisionReconstructible(prefix, faultyRebuildSurfaceIgnoresArrangement),
    ).toThrow(/DecisionReconstructible/);
    expect(() =>
      assertDecisionReconstructible(prefix, faultyRebuildSurfaceUsesLatestLedger),
    ).toThrow(/DecisionReconstructible/);
  });

  it('catches a faulty duplicate-commit copy via StableIdentity while production rejects blockId reuse', () => {
    const prefix = append(createPrefix(), 'A', 's1');
    expect(
      commitThreadEvent(
        prefix,
        blockCommitted({
          expectedPosition: prefix.length + 1,
          ...meta('dup'),
          blockId: 'A',
          sourceSessionId: 's1',
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'block_conflict' });
    const faultyLedger = [
      ...prefix,
      faultyAppendRawFact(prefix, 'block.committed', {
        blockId: 'A',
        sourceSessionId: 's1',
        producer: 'producer-a',
        kind: 'original',
        derivedFrom: [],
        message: { role: 'user', content: 'duplicate' },
      }),
    ];
    expect(() => assertStableIdentity(faultyLedger)).toThrow(/StableIdentity/);
  });

  it('catches a faulty dangling-source commit copy via OriginAcyclic while production rejects uncommitted sources', () => {
    const prefix = createPrefix();
    expect(
      commitThreadEvent(
        prefix,
        blockCommitted({
          expectedPosition: 2,
          ...meta('dangling'),
          blockId: 'B',
          sourceSessionId: 's1',
          derivedFrom: ['A'],
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'block_source_missing' });
    const faultyLedger = [
      ...prefix,
      faultyAppendRawFact(prefix, 'block.committed', {
        blockId: 'B',
        sourceSessionId: 's1',
        producer: 'summarizer',
        kind: 'summary',
        derivedFrom: ['A'],
        message: { role: 'system', content: 'summary' },
      }),
    ];
    expect(() => assertOriginAcyclic(faultyLedger)).toThrow(/OriginAcyclic/);
  });

  it('catches an old-generation writer copy via append-only session source checks', () => {
    let prefix = createPrefix('s1');
    prefix = append(prefix, 'A', 's1');
    prefix = [
      ...prefix,
      commitOk(
        prefix,
        successionRequested({
          expectedPosition: prefix.length + 1,
          ...meta('req-old'),
          successionId: 'succ-old',
          candidateSessionId: 's2',
        }),
      ),
    ];
    prefix = [
      ...prefix,
      commitOk(
        prefix,
        successorReady({
          expectedPosition: prefix.length + 1,
          ...meta('ready-old'),
          successionId: 'succ-old',
          candidateSessionId: 's2',
        }),
      ),
    ];
    prefix = [
      ...prefix,
      commitOk(
        prefix,
        headAdvanced({
          expectedPosition: prefix.length + 1,
          ...meta('advance-old'),
          successionId: 'succ-old',
          fromSessionId: 's1',
          toSessionId: 's2',
        }),
      ),
    ];
    expect(
      commitThreadEvent(
        prefix,
        blockCommitted({
          expectedPosition: prefix.length + 1,
          ...meta('old-write'),
          blockId: 'old-write',
          sourceSessionId: 's1',
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'session_not_authority' });

    const faultyLedger = [
      ...prefix,
      faultyAppendRawFact(prefix, 'block.committed', {
        blockId: 'old-write',
        sourceSessionId: 's1',
        producer: 'producer-a',
        kind: 'original',
        derivedFrom: [],
        message: { role: 'user', content: 'stale' },
      }),
    ];
    expect(() => assertAppendOnlySessions(faultyLedger)).toThrow(/AppendOnly/);
  });

  it('catches invalid tool structure independently while production rejects orphan results', () => {
    const prefix = append(createPrefix(), 'call', 's1', {
      message: {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'call-1', name: 'read', arguments: { path: '/a' } }],
      },
    });
    const orphanRequest = blockCommitted({
      expectedPosition: prefix.length + 1,
      ...meta('orphan'),
      blockId: 'orphan',
      sourceSessionId: 's1',
      message: { role: 'tool', content: 'bad', toolCallId: 'call-unknown' },
    });
    expect(commitThreadEvent(prefix, orphanRequest)).toMatchObject({
      status: 'rejected',
      reason: 'block_tool_structure_invalid',
    });

    const faultyMessages: BlockMessage[] = [
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'call-1', name: 'read', arguments: {} }],
      },
      { role: 'tool', content: 'bad', toolCallId: 'call-unknown' },
    ];
    expect(independentToolStructureError(faultyMessages, true)).toMatch(/orphan/);
    expect(
      independentToolStructureError(faultyMessages.slice(0, 1), false),
    ).toMatch(/unclosed/);
    expect(independentToolStructureError(faultyMessages.slice(0, 1), true)).toBeNull();
  });

  it('catches a faulty ready-plan confirmation copy and preserves the old arrangement on rejection', () => {
    let prefix = createPrefix('s1');
    prefix = append(prefix, 'A', 's1');
    const plan: SuccessionArrangementPlan = {
      orderedBlockIds: ['A', 'D'],
      newBlocks: [
        {
          blockId: 'D',
          producer: 'summarizer',
          kind: 'summary',
          derivedFrom: ['A'],
          message: blockMessage({ role: 'system', content: 'summary' }),
        },
      ],
    };
    prefix = [
      ...prefix,
      commitOk(
        prefix,
        successionRequested({
          expectedPosition: prefix.length + 1,
          ...meta('req-plan'),
          successionId: 'succ-plan',
          candidateSessionId: 's2',
        }),
      ),
    ];
    prefix = [
      ...prefix,
      commitOk(
        prefix,
        successorReady({
          expectedPosition: prefix.length + 1,
          ...meta('ready-plan'),
          successionId: 'succ-plan',
          candidateSessionId: 's2',
          plan,
        }),
      ),
    ];
    const wrongAdvance = headAdvanced({
      expectedPosition: prefix.length + 1,
      ...meta('advance-wrong'),
      successionId: 'succ-plan',
      fromSessionId: 's1',
      toSessionId: 's2',
      planDigest: `sha256:${'1'.repeat(64)}`,
    });
    expect(commitThreadEvent(prefix, wrongAdvance)).toMatchObject({
      status: 'rejected',
      reason: 'succession_plan_conflict',
    });
    // 拒绝不改变原编排，也不发布方案新块。
    const rebuilt = rebuildSurface(prefix, prefix.length);
    expect(rebuilt.map((block) => block.blockId)).toEqual(['A']);
    expect(() =>
      assertStableIdentity([
        ...prefix,
        faultyAppendRawFact(prefix, 'block.committed', {
          blockId: 'A',
          sourceSessionId: 's1',
          producer: 'p',
          kind: 'original',
          derivedFrom: [],
          message: { role: 'user', content: 'dup' },
        }),
      ]),
    ).toThrow(/StableIdentity/);
    void compositionRevisionDigest;
  });
});
