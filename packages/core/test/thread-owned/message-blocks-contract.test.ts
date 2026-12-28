/**
 * WO-14 消息块与 Session 编排固定契约：
 * 不可变正文与来源、同代只追加、换代替换编排、显式空序列与默认继承、
 * 来源非法/跨线程/旧写者/冻结/工具结构/就绪方案篡改/决策请求位置。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  openJsonlThreadStore,
  commitThreadEvent,
  projectContextBlocks,
  projectDecisions,
  projectSessionSurface,
  rebuildSessionSurface,
  rebuildSessionSurfaceFor,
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
  THREAD_A,
  THREAD_B,
  blockCommitted,
  blockMessage,
  compositionRevisionCommitted,
  decisionRecorded,
  featureStateCaptured,
  headAdvanced,
  successorReady,
  successionFailed,
  successionRequested,
  threadCreated,
} from './helpers.js';
import {
  assertAppendOnlySessions,
  assertDecisionReconstructible,
  assertOriginAcyclic,
  assertStableIdentity,
  independentBodies,
  independentSessionSurfaceAt,
  independentModel,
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

function commitOk(prefix: readonly EventEnvelope[], request: ThreadEventCommitRequest) {
  const before = JSON.stringify(prefix);
  const result = commitThreadEvent(prefix, request);
  expect(JSON.stringify(prefix)).toBe(before);
  expect(result.status).toBe('committed');
  if (result.status !== 'committed') {
    throw new Error(`expected committed, got ${result.status} (${'reason' in result ? result.reason : ''})`);
  }
  return result;
}

function commitRejected(prefix: readonly EventEnvelope[], request: ThreadEventCommitRequest) {
  const before = JSON.stringify(prefix);
  const result = commitThreadEvent(prefix, request);
  expect(JSON.stringify(prefix)).toBe(before);
  expect(result.status).toBe('rejected');
  return result;
}

let counter = 0;
function meta(tag: string) {
  counter += 1;
  return {
    idempotencyKey: `${tag}-k-${counter}`,
    eventId: `${tag}-e-${counter}`,
    cause: tag,
  };
}

function createThread(sessionId = 's1'): EventEnvelope[] {
  return [
    commitOk(
      [],
      threadCreated({
        expectedPosition: 1,
        ...meta('create'),
        initialSessionId: sessionId,
        generation: 1,
      }),
    ).fact,
  ];
}

function appendBlock(
  prefix: EventEnvelope[],
  options: {
    readonly blockId: string;
    readonly sessionId: string;
    readonly producer?: string;
    readonly kind?: string;
    readonly derivedFrom?: readonly string[];
    readonly message?: BlockMessage;
    readonly content?: unknown;
    readonly role?: BlockMessage['role'];
    readonly extra?: Record<string, unknown>;
  },
): EventEnvelope[] {
  const fact = commitOk(
    prefix,
    blockCommitted({
      expectedPosition: prefix.length + 1,
      ...meta(options.blockId),
      blockId: options.blockId,
      sourceSessionId: options.sessionId,
      producer: options.producer,
      kind: options.kind,
      derivedFrom: options.derivedFrom,
      message: options.message,
      content: options.content,
      role: options.role,
      extra: options.extra,
    }),
  ).fact;
  return [...prefix, fact];
}

function decisionReadyPrefix(prefix: EventEnvelope[], sessionId = 's1'): EventEnvelope[] {
  let next = [
    ...prefix,
    commitOk(
      prefix,
      compositionRevisionCommitted({
        expectedPosition: prefix.length + 1,
        ...meta('composition'),
        revision: 1,
        spec: BASE_SPEC,
        sessionId,
        generation: 1,
      }),
    ).fact,
  ];
  next = [
    ...next,
    commitOk(
      next,
      featureStateCaptured({
        expectedPosition: next.length + 1,
        ...meta('capture'),
        featureId: 'feature-a',
        scope: 'thread-scope',
        version: 1,
        parentVersion: null,
        source: { sessionId, generation: 1 },
        snapshot: { value: 1 },
      }),
    ).fact,
  ];
  return next;
}

function advanceSuccession(
  prefix: EventEnvelope[],
  options: {
    readonly successionId: string;
    readonly fromSessionId: string;
    readonly toSessionId: string;
    readonly plan?: SuccessionArrangementPlan;
    readonly confirm?: boolean;
    readonly digestOverride?: string;
    readonly headPlan?: SuccessionArrangementPlan;
  },
): EventEnvelope[] {
  let next = [
    ...prefix,
    commitOk(
      prefix,
      successionRequested({
        expectedPosition: prefix.length + 1,
        ...meta('req'),
        successionId: options.successionId,
        candidateSessionId: options.toSessionId,
      }),
    ).fact,
  ];
  next = [
    ...next,
    commitOk(
      next,
      successorReady({
        expectedPosition: next.length + 1,
        ...meta('ready'),
        successionId: options.successionId,
        candidateSessionId: options.toSessionId,
        plan: options.plan,
      }),
    ).fact,
  ];
  const digest =
    options.digestOverride
    ?? (options.plan !== undefined ? successionPlanDigest(options.plan) : undefined);
  const advanced = commitOk(
    next,
    headAdvanced({
      expectedPosition: next.length + 1,
      ...meta('advance'),
      successionId: options.successionId,
      fromSessionId: options.fromSessionId,
      toSessionId: options.toSessionId,
      planDigest: options.confirm === false ? undefined : digest,
      plan: options.headPlan,
    }),
  ).fact;
  return [...next, advanced];
}

describe('message blocks and session arrangement (WO-14)', () => {
  it('stores immutable structured message bodies and protects against caller and read-back mutation', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    expect(
      await store.commit(
        threadCreated({
          expectedPosition: 1,
          ...meta('create'),
          initialSessionId: 's1',
          generation: 1,
        }),
      ),
    ).toMatchObject({ status: 'committed' });

    const original: BlockMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'structured content' }] as unknown as string,
      reasoning: 'because',
      thinkingBlocks: [{ signature: 'sig-1', thinking: 'thought' }],
      images: [{ path: '/tmp/img.png', mediaType: 'image/png', source: 'user-upload' }],
      tag: { nested: { ok: true } },
      display: { diff: '+a' },
      usage: { inputTokens: 10, outputTokens: 5 },
      timing: { requestStartedAt: 1, completedAt: 2 },
      execution: { status: 'completed', reason: 'final' },
      toolCalls: [
        {
          id: 'call-1',
          name: 'read_file',
          arguments: { path: '/a', options: { deep: true } },
        },
      ],
    };
    const request = blockCommitted({
      expectedPosition: 2,
      ...meta('assistant-block'),
      blockId: 'b1',
      sourceSessionId: 's1',
      producer: 'model-output',
      kind: 'assistant',
      message: original,
    });
    const pending = store.commit(request);
    // 调用方在首个 await 前修改嵌套正文。
    original.content = 'mutated-after-call' as unknown as string;
    (original.toolCalls![0]!.arguments as { path: string }).path = '/mutated';
    (original.images![0] as { path: string }).path = '/mutated.png';
    expect(await pending).toMatchObject({ status: 'committed' });

    const stored = await store.readCommittedPrefix(THREAD_A);
    const committed = stored[1]!.payload as unknown as { message: BlockMessage };
    expect(committed.message.content).toEqual([
      { type: 'text', text: 'structured content' },
    ]);
    expect(committed.message.toolCalls?.[0]?.arguments).toEqual({
      path: '/a',
      options: { deep: true },
    });
    expect(committed.message.images?.[0]).toMatchObject({ path: '/tmp/img.png' });
    expect(committed.message.thinkingBlocks).toEqual([{ signature: 'sig-1', thinking: 'thought' }]);
    expect(committed.message.tag).toEqual({ nested: { ok: true } });
    expect(committed.message.display).toEqual({ diff: '+a' });

    const first = await store.readContextBlocks(THREAD_A);
    expect(first.blocks).toHaveLength(1);
    const readMessage = first.blocks[0]!.message;
    expect(() => {
      (readMessage as { content: unknown }).content = 'tampered';
    }).toThrow();
    const second = await store.readContextBlocks(THREAD_A);
    expect(second.blocks[0]!.message.content).toEqual([
      { type: 'text', text: 'structured content' },
    ]);

    const reopened = openJsonlThreadStore({ rootDir: root });
    const after = await reopened.readContextBlocks(THREAD_A);
    expect(after.blocks[0]!.message).toEqual(committed.message);
    expect((await reopened.readSessionSurface(THREAD_A)).entries[0]!.message).toEqual(
      committed.message,
    );
  });

  it('builds the fixed [A,B,C] -> [A,D,C] -> [B,C] sequence with reselected old blocks and immutable history', () => {
    let prefix = createThread('s1');
    expect(projectContextBlocks(prefix).surface).toEqual([]);

    prefix = appendBlock(prefix, { blockId: 'A', sessionId: 's1', content: 'body-A' });
    prefix = appendBlock(prefix, { blockId: 'B', sessionId: 's1', content: 'body-B' });
    prefix = appendBlock(prefix, { blockId: 'C', sessionId: 's1', content: 'body-C' });

    // 同一 Session 内只追加：此前所有上下文都是后续上下文的有序前缀。
    expect(prefix.slice(1, 3).map((fact) => (fact.payload as { blockId: string }).blockId)).toEqual([
      'A',
      'B',
    ]);
    expect(
      independentBodies(independentSessionSurfaceAt(prefix, independentModel(prefix), 's1', prefix.length)).map(
        (entry) => entry.blockId,
      ),
    ).toEqual(['A', 'B', 'C']);

    const plan2: SuccessionArrangementPlan = {
      orderedBlockIds: ['A', 'D', 'C'],
      newBlocks: [
        {
          blockId: 'D',
          producer: 'summarizer',
          kind: 'folded',
          derivedFrom: ['B'],
          message: blockMessage({ role: 'user', content: 'body-D' }),
        },
      ],
    };
    // 冻结期间旧 head 不能追加。
    const reqOnly = [
      ...prefix,
      commitOk(
        prefix,
        successionRequested({
          expectedPosition: prefix.length + 1,
          ...meta('req-freeze'),
          successionId: 'succ-2',
          candidateSessionId: 's2',
        }),
      ).fact,
    ];
    expect(
      commitRejected(
        reqOnly,
        blockCommitted({
          expectedPosition: reqOnly.length + 1,
          ...meta('frozen-write'),
          blockId: 'frozen',
          sourceSessionId: 's1',
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'succession_active' });

    prefix = advanceSuccession(prefix, {
      successionId: 'succ-2',
      fromSessionId: 's1',
      toSessionId: 's2',
      plan: plan2,
    });

    expect(projectContextBlocks(prefix).surface.map((b) => b.blockId)).toEqual([
      'A',
      'D',
      'C',
    ]);
    expect(projectSessionSurface(prefix)).toMatchObject({
      sessionId: 's2',
      orderedBlockIds: ['A', 'D', 'C'],
    });
    expect(projectSessionSurface(prefix).entries[1]).toMatchObject({
      blockId: 'D',
      role: 'user',
      sourceSessionId: 's2',
      producer: 'summarizer',
      kind: 'folded',
      derivedFrom: ['B'],
      message: { content: 'body-D' },
    });
    // D 来源 B，但位置由编排决定，不跟随来源。
    expect(projectSessionSurface(prefix).entries[1]!.role).toBe('user');
    expect(projectSessionSurface(prefix, { sessionId: 's1' }).orderedBlockIds).toEqual([
      'A',
      'B',
      'C',
    ]);
    expect(rebuildSessionSurface(prefix, prefix.length).orderedBlockIds).toEqual(['A', 'D', 'C']);
    // 旧 Session 离开 head 后序列保持。
    const atS1After = rebuildSessionSurfaceFor(prefix, 's1', prefix.length);
    expect(atS1After.orderedBlockIds).toEqual(['A', 'B', 'C']);
    expect(projectContextBlocks(prefix).blocks.map((block) => block.blockId)).toEqual([
      'A',
      'B',
      'C',
      'D',
    ]);

    const plan3: SuccessionArrangementPlan = { orderedBlockIds: ['B', 'C'] };
    prefix = advanceSuccession(prefix, {
      successionId: 'succ-3',
      fromSessionId: 's2',
      toSessionId: 's3',
      plan: plan3,
    });
    expect(projectSessionSurface(prefix).orderedBlockIds).toEqual(['B', 'C']);
    // 第二代保持 [A,D,C]，第三代重新选择被上一代省略的 B。
    expect(projectSessionSurface(prefix, { sessionId: 's2' }).orderedBlockIds).toEqual([
      'A',
      'D',
      'C',
    ]);
    expect(projectSessionSurface(prefix, { sessionId: 's3' }).orderedBlockIds).toEqual(['B', 'C']);

    // 第三代继续追加，旧代不变。
    prefix = appendBlock(prefix, { blockId: 'E', sessionId: 's3', content: 'body-E' });
    expect(projectSessionSurface(prefix).orderedBlockIds).toEqual(['B', 'C', 'E']);
    expect(projectSessionSurface(prefix, { sessionId: 's3' }).orderedBlockIds).toEqual([
      'B',
      'C',
      'E',
    ]);
    expect(projectSessionSurface(prefix, { sessionId: 's2' }).orderedBlockIds).toEqual([
      'A',
      'D',
      'C',
    ]);
    expect(projectSessionSurface(prefix, { sessionId: 's1' }).orderedBlockIds).toEqual([
      'A',
      'B',
      'C',
    ]);

    // 旧写者与旧代成员不可写入。
    expect(
      commitRejected(
        prefix,
        blockCommitted({
          expectedPosition: prefix.length + 1,
          ...meta('old-write'),
          blockId: 'old-write',
          sourceSessionId: 's2',
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'session_not_authority' });

    assertStableIdentity(prefix);
    assertOriginAcyclic(prefix);
    assertAppendOnlySessions(prefix);
    assertDecisionReconstructible(prefix, rebuildSurface);
  });

  it('distinguishes default whole-sequence inheritance from an explicit empty sequence', () => {
    let prefix = createThread('s1');
    prefix = appendBlock(prefix, { blockId: 'A', sessionId: 's1' });
    prefix = appendBlock(prefix, { blockId: 'B', sessionId: 's1' });

    // 未指定方案：整序继承，不重排、不复制正文。
    prefix = advanceSuccession(prefix, {
      successionId: 'succ-inherit',
      fromSessionId: 's1',
      toSessionId: 's2',
    });
    expect(projectSessionSurface(prefix).orderedBlockIds).toEqual(['A', 'B']);
    prefix = appendBlock(prefix, { blockId: 'C', sessionId: 's2' });
    expect(projectSessionSurface(prefix).orderedBlockIds).toEqual(['A', 'B', 'C']);
    expect(projectSessionSurface(prefix, { sessionId: 's1' }).orderedBlockIds).toEqual(['A', 'B']);

    // 显式空序列：新代从空开始，旧代保留原编排。
    prefix = advanceSuccession(prefix, {
      successionId: 'succ-empty',
      fromSessionId: 's2',
      toSessionId: 's3',
      plan: { orderedBlockIds: [] },
    });
    expect(projectSessionSurface(prefix).orderedBlockIds).toEqual([]);
    expect(projectSessionSurface(prefix, { sessionId: 's2' }).orderedBlockIds).toEqual([
      'A',
      'B',
      'C',
    ]);
    prefix = appendBlock(prefix, { blockId: 'D', sessionId: 's3' });
    expect(projectSessionSurface(prefix).orderedBlockIds).toEqual(['D']);
    expect(projectSessionSurface(prefix, { sessionId: 's1' }).orderedBlockIds).toEqual(['A', 'B']);

    assertAppendOnlySessions(prefix);
    assertStableIdentity(prefix);
    assertOriginAcyclic(prefix);
  });

  it('validates duplicate block ids, invalid/cross-thread sources and derived-kind source rules', async () => {
    const base = createThread('s1');
    const withA = appendBlock(base, { blockId: 'A', sessionId: 's1' });

    // 重复 blockId。
    expect(
      commitRejected(
        withA,
        blockCommitted({
          expectedPosition: withA.length + 1,
          ...meta('dup'),
          blockId: 'A',
          sourceSessionId: 's1',
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'block_conflict' });

    // 悬空/自引用/未来来源。
    expect(
      commitRejected(
        base,
        blockCommitted({
          expectedPosition: 2,
          ...meta('dangling'),
          blockId: 'B',
          sourceSessionId: 's1',
          derivedFrom: ['A'],
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'block_source_missing' });
    expect(
      commitRejected(
        withA,
        blockCommitted({
          expectedPosition: withA.length + 1,
          ...meta('self'),
          blockId: 'B',
          sourceSessionId: 's1',
          derivedFrom: ['A', 'B'],
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'block_source_missing' });

    // 摘要/替代/折叠必须非空来源；折叠记录不得伪装工具结果。
    expect(
      commitRejected(
        withA,
        blockCommitted({
          expectedPosition: withA.length + 1,
          ...meta('summary-empty'),
          blockId: 'S0',
          sourceSessionId: 's1',
          kind: 'summary',
          derivedFrom: [],
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'invalid_event' });
    expect(
      commitRejected(
        withA,
        blockCommitted({
          expectedPosition: withA.length + 1,
          ...meta('folded-tool'),
          blockId: 'F0',
          sourceSessionId: 's1',
          kind: 'folded',
          derivedFrom: ['A'],
          message: {
            role: 'tool',
            content: 'fake tool result',
            toolCallId: 'call-x',
          },
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'invalid_event' });

    const withSummary = appendBlock(withA, {
      blockId: 'S1',
      sessionId: 's1',
      kind: 'summary',
      producer: 'summarizer',
      derivedFrom: ['A'],
      message: blockMessage({ role: 'system', content: 'summary' }),
    });
    expect(projectContextBlocks(withSummary).blocks[1]).toMatchObject({
      blockId: 'S1',
      sourceSessionId: 's1',
      derivedFrom: ['A'],
      message: { role: 'system', content: 'summary' },
    });

    // 跨 Thread 来源拒绝。
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    storeCommitOk(
      await store.commit(
        threadCreated({
          threadId: THREAD_A,
          expectedPosition: 1,
          ...meta('create-a'),
          initialSessionId: 's1',
          generation: 1,
        }),
      ),
    );
    storeCommitOk(
      await store.commit(
        blockCommitted({
          threadId: THREAD_A,
          expectedPosition: 2,
          ...meta('a1'),
          blockId: 'a1',
          sourceSessionId: 's1',
        }),
      ),
    );
    storeCommitOk(
      await store.commit(
        threadCreated({
          threadId: THREAD_B,
          expectedPosition: 1,
          ...meta('create-b'),
          initialSessionId: 'sb',
          generation: 1,
        }),
      ),
    );
    expect(
      await store.commit(
        blockCommitted({
          threadId: THREAD_B,
          expectedPosition: 2,
          ...meta('cross'),
          blockId: 'b1',
          sourceSessionId: 'sb',
          derivedFrom: ['a1'],
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'block_source_missing' });
    expect(await store.readCommittedPrefix(THREAD_B)).toHaveLength(1);
  });

  it('rejects orphan, mismatched, unclosed tool structures while allowing an active unfinished tail', () => {
    let prefix = createThread('s1');
    // 活动阶段允许 assistant toolCalls 作为未完成尾部。
    prefix = appendBlock(prefix, {
      blockId: 'call-block',
      sessionId: 's1',
      role: 'assistant',
      content: '',
      message: {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'c1', name: 'read', arguments: { path: '/a' } },
          { id: 'c2', name: 'read', arguments: { path: '/b' } },
        ],
      },
    });
    // 孤立/错配结果被拒。
    expect(
      commitRejected(
        prefix,
        blockCommitted({
          expectedPosition: prefix.length + 1,
          ...meta('orphan-result'),
          blockId: 'orphan',
          sourceSessionId: 's1',
          message: { role: 'tool', content: 'x', toolCallId: 'c-unknown' },
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'block_tool_structure_invalid' });
    // 未闭合调用期间不能插入非结果消息。
    expect(
      commitRejected(
        prefix,
        blockCommitted({
          expectedPosition: prefix.length + 1,
          ...meta('user-while-open'),
          blockId: 'user-open',
          sourceSessionId: 's1',
          message: { role: 'user', content: 'hello' },
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'block_tool_structure_invalid' });
    // 逐条闭合结果合法。
    prefix = appendBlock(prefix, {
      blockId: 'result-c2',
      sessionId: 's1',
      message: { role: 'tool', content: 'res2', toolCallId: 'c2' },
    });
    // 重复结果被拒。
    expect(
      commitRejected(
        prefix,
        blockCommitted({
          expectedPosition: prefix.length + 1,
          ...meta('dup-result'),
          blockId: 'dup-result',
          sourceSessionId: 's1',
          message: { role: 'tool', content: 'again', toolCallId: 'c2' },
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'block_tool_structure_invalid' });
    prefix = appendBlock(prefix, {
      blockId: 'result-c1',
      sessionId: 's1',
      message: { role: 'tool', content: 'res1', toolCallId: 'c1' },
    });
    prefix = appendBlock(prefix, {
      blockId: 'after',
      sessionId: 's1',
      message: { role: 'assistant', content: 'done' },
    });

    // 候选编排不得带未闭合调用。
    const open = createThread('s1');
    const openCall = appendBlock(open, {
      blockId: 'open-call',
      sessionId: 's1',
      message: {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'open-1', name: 'read', arguments: {} }],
      },
    });
    expect(
      commitOk(
        openCall,
        successionRequested({
          expectedPosition: openCall.length + 1,
          ...meta('req-open'),
          successionId: 'succ-open',
          candidateSessionId: 's2',
        }),
      ).fact.kind,
    ).toBe('succession.requested');

    // 合法请求进入冻结后 ready 带未闭合调用（例如选择旧开放块）被拒。
    let readyPrefix = [
      ...openCall,
      commitOk(
        openCall,
        successionRequested({
          expectedPosition: openCall.length + 1,
          ...meta('req-open-2'),
          successionId: 'succ-open-2',
          candidateSessionId: 's2',
        }),
      ).fact,
    ];
    expect(
      commitRejected(
        readyPrefix,
        successorReady({
          expectedPosition: readyPrefix.length + 1,
          ...meta('ready-open'),
          successionId: 'succ-open-2',
          candidateSessionId: 's2',
          plan: { orderedBlockIds: ['open-call'] },
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'block_tool_structure_invalid' });
    readyPrefix = [
      ...readyPrefix,
      commitOk(
        readyPrefix,
        successorReady({
          expectedPosition: readyPrefix.length + 1,
          ...meta('ready-closed'),
          successionId: 'succ-open-2',
          candidateSessionId: 's2',
          plan: { orderedBlockIds: [] },
        }),
      ).fact,
    ];
    void readyPrefix;

    // 有开放尾部的 Session 记录决策被拒；闭合后可记录。
    const openDecisionBase = decisionReadyPrefix(openCall);
    expect(
      commitRejected(
        openDecisionBase,
        decisionRecorded({
          expectedPosition: openDecisionBase.length + 1,
          ...meta('dec-open'),
          decisionId: 'd-open',
          sessionId: 's1',
          generation: 1,
          compositionRevision: 1,
          featureStateRefs: [{ featureId: 'feature-a', scope: 'thread-scope', version: 1 }],
          contextPrefix: openDecisionBase.length,
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'block_tool_structure_invalid' });
    // 即使引用更早的开放尾切点也拒绝。
    expect(
      commitRejected(
        openDecisionBase,
        decisionRecorded({
          expectedPosition: openDecisionBase.length + 1,
          ...meta('dec-open-at-prefix'),
          decisionId: 'd-prefix-open',
          sessionId: 's1',
          generation: 1,
          compositionRevision: 1,
          featureStateRefs: [{ featureId: 'feature-a', scope: 'thread-scope', version: 1 }],
          contextPrefix: 2,
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'block_tool_structure_invalid' });

    const closedDecisionBase = decisionReadyPrefix(prefix);
    expect(
      commitOk(
        closedDecisionBase,
        decisionRecorded({
          expectedPosition: closedDecisionBase.length + 1,
          expectedGeneration: 1,
          ...meta('dec-closed'),
          decisionId: 'd-closed',
          sessionId: 's1',
          generation: 1,
          compositionRevision: 1,
          featureStateRefs: [{ featureId: 'feature-a', scope: 'thread-scope', version: 1 }],
          contextPrefix: closedDecisionBase.length,
        }),
      ).fact.kind,
    ).toBe('decision.recorded');
  });

  it('validates decision request cuts, late recording and session ownership', () => {
    let prefix = createThread('s1');
    prefix = appendBlock(prefix, { blockId: 'A', sessionId: 's1', content: 'A' });
    prefix = decisionReadyPrefix(prefix);
    const cutBeforeB = prefix.length;
    const decision1 = commitOk(
      prefix,
      decisionRecorded({
        expectedPosition: prefix.length + 1,
        expectedGeneration: 1,
        ...meta('d1'),
        decisionId: 'd1',
        sessionId: 's1',
        generation: 1,
        compositionRevision: 1,
        featureStateRefs: [{ featureId: 'feature-a', scope: 'thread-scope', version: 1 }],
        contextPrefix: cutBeforeB,
      }),
    ).fact;
    prefix = [...prefix, decision1];

    prefix = appendBlock(prefix, { blockId: 'B', sessionId: 's1', content: 'B' });
    const lateCut = cutBeforeB; // 决策1 请求时的位置
    const newCut = prefix.length;

    // 响应后记录决策可引用更早的请求位置，但不能引用响应时的最新位置替代（此处仍允许显式新位置作为新请求切点）。
    const decision2 = commitOk(
      prefix,
      decisionRecorded({
        expectedPosition: prefix.length + 1,
        expectedGeneration: 1,
        ...meta('d2'),
        decisionId: 'd2',
        sessionId: 's1',
        generation: 1,
        compositionRevision: 1,
        featureStateRefs: [{ featureId: 'feature-a', scope: 'thread-scope', version: 1 }],
        contextPrefix: lateCut,
      }),
    ).fact;
    prefix = [...prefix, decision2];
    expect(projectDecisions(prefix).decisions.map((d) => d.contextPrefix)).toEqual([
      cutBeforeB,
      lateCut,
    ]);
    expect(rebuildSurface(prefix, lateCut).map((b) => b.blockId)).toEqual(['A']);
    expect(rebuildSurface(prefix, newCut).map((b) => b.blockId)).toEqual(['A', 'B']);

    // 越过当前账本位置或不属于请求 Session 的位置拒绝。
    expect(
      commitRejected(
        prefix,
        decisionRecorded({
          expectedPosition: prefix.length + 1,
          expectedGeneration: 1,
          ...meta('d-future'),
          decisionId: 'd-future',
          sessionId: 's1',
          generation: 1,
          compositionRevision: 1,
          featureStateRefs: [{ featureId: 'feature-a', scope: 'thread-scope', version: 1 }],
          contextPrefix: prefix.length + 1,
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'decision_context_prefix_mismatch' });

    // 换到 s2 后，s1 的决策不能在 s2 权威上以 s1 身份写入；s2 也不能引用 s1 尚未成为 s2 的前缀。
    prefix = advanceSuccession(prefix, {
      successionId: 'succ-dec',
      fromSessionId: 's1',
      toSessionId: 's2',
    });
    expect(
      commitRejected(
        prefix,
        decisionRecorded({
          expectedPosition: prefix.length + 1,
          expectedGeneration: 1,
          ...meta('d-old-session'),
          decisionId: 'd-old-session',
          sessionId: 's1',
          generation: 1,
          compositionRevision: 1,
          featureStateRefs: [{ featureId: 'feature-a', scope: 'thread-scope', version: 1 }],
          contextPrefix: newCut,
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'session_not_authority' });
    expect(
      commitRejected(
        prefix,
        decisionRecorded({
          expectedPosition: prefix.length + 1,
          expectedGeneration: 1,
          ...meta('d-wrong-cut'),
          decisionId: 'd-wrong-cut',
          sessionId: 's2',
          generation: 1,
          compositionRevision: 1,
          featureStateRefs: [{ featureId: 'feature-a', scope: 'thread-scope', version: 1 }],
          contextPrefix: newCut,
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'decision_context_prefix_mismatch' });

    assertDecisionReconstructible(prefix, rebuildSurface);
  });

  it('rejects tampered ready plan confirmation and plan source/Tool errors without changing old arrangement', () => {
    let prefix = createThread('s1');
    prefix = appendBlock(prefix, { blockId: 'A', sessionId: 's1' });
    prefix = appendBlock(prefix, { blockId: 'B', sessionId: 's1' });
    const plan: SuccessionArrangementPlan = {
      orderedBlockIds: ['A', 'D', 'B'],
      newBlocks: [
        {
          blockId: 'D',
          producer: 'summarizer',
          kind: 'summary',
          derivedFrom: ['B'],
          message: blockMessage({ role: 'system', content: 'summary' }),
        },
      ],
    };
    let readyPrefix = [
      ...prefix,
      commitOk(
        prefix,
        successionRequested({
          expectedPosition: prefix.length + 1,
          ...meta('req-tamper'),
          successionId: 'succ-tamper',
          candidateSessionId: 's2',
        }),
      ).fact,
    ];
    readyPrefix = [
      ...readyPrefix,
      commitOk(
        readyPrefix,
        successorReady({
          expectedPosition: readyPrefix.length + 1,
          ...meta('ready-tamper'),
          successionId: 'succ-tamper',
          candidateSessionId: 's2',
          plan,
        }),
      ).fact,
    ];

    // 就绪方案存在时，携带的最终方案/摘要必须一致；篡改被拒且不改旧编排。
    expect(
      commitRejected(
        readyPrefix,
        headAdvanced({
          expectedPosition: readyPrefix.length + 1,
          ...meta('advance-wrong-digest'),
          successionId: 'succ-tamper',
          fromSessionId: 's1',
          toSessionId: 's2',
          planDigest: `sha256:${'0'.repeat(64)}`,
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'succession_plan_conflict' });
    expect(
      commitRejected(
        readyPrefix,
        headAdvanced({
          expectedPosition: readyPrefix.length + 1,
          ...meta('advance-wrong-plan'),
          successionId: 'succ-tamper',
          fromSessionId: 's1',
          toSessionId: 's2',
          planDigest: successionPlanDigest(plan),
          plan: {
            orderedBlockIds: ['B', 'D', 'A'],
            newBlocks: plan.newBlocks,
          },
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'succession_plan_conflict' });
    expect(projectSessionSurface(readyPrefix).orderedBlockIds).toEqual(['A', 'B']);
    expect(projectContextBlocks(readyPrefix).blocks.map((b) => b.blockId)).toEqual(['A', 'B']);
    // 未携带额外确认时默认发布就绪方案本身（与就绪一致）。
    const defaultPublish = commitOk(
      readyPrefix,
      headAdvanced({
        expectedPosition: readyPrefix.length + 1,
        ...meta('advance-default-confirm'),
        successionId: 'succ-tamper',
        fromSessionId: 's1',
        toSessionId: 's2',
      }),
    );
    expect(
      projectSessionSurface([...readyPrefix, defaultPublish.fact]).orderedBlockIds,
    ).toEqual(['A', 'D', 'B']);

    // 就绪时校验方案来源：新块不能引用不存在/同方案块，未知旧块/未引用新块拒绝。
    const expectReadyRejected = (
      candidatePlan: SuccessionArrangementPlan,
      reason: string,
    ) => {
      const successionId = `succ-plan-${counter}-${Math.random()}`;
      const p = [
        ...prefix,
        commitOk(
          prefix,
          successionRequested({
            expectedPosition: prefix.length + 1,
            ...meta('req-plan'),
            successionId,
            candidateSessionId: 's2',
          }),
        ).fact,
      ];
      const result = commitRejected(
        p,
        successorReady({
          expectedPosition: p.length + 1,
          ...meta('ready-plan'),
          successionId,
          candidateSessionId: 's2',
          plan: candidatePlan,
        }),
      );
      expect(result).toMatchObject({ status: 'rejected', reason });
    };

    expectReadyRejected(
      {
        orderedBlockIds: ['A'],
        newBlocks: [
          {
            blockId: 'D',
            producer: 'summarizer',
            kind: 'summary',
            derivedFrom: ['missing'],
            message: blockMessage({ role: 'system', content: 'x' }),
          },
        ],
      },
      'block_source_missing',
    );
    expectReadyRejected(
      {
        orderedBlockIds: ['A'],
        newBlocks: [
          {
            blockId: 'D',
            producer: 'summarizer',
            kind: 'summary',
            derivedFrom: ['A'],
            message: blockMessage({ role: 'system', content: 'x' }),
          },
          {
            blockId: 'E',
            producer: 'summarizer',
            kind: 'summary',
            derivedFrom: ['D'],
            message: blockMessage({ role: 'system', content: 'y' }),
          },
        ],
      },
      'block_source_missing',
    );
    expectReadyRejected(
      { orderedBlockIds: ['A', 'Z'] },
      'block_not_found',
    );
    expectReadyRejected(
      { orderedBlockIds: ['A', 'A'] },
      'invalid_event',
    );

    // 显式方案省略新块引用时拒绝。
    let p = [
      ...prefix,
      commitOk(
        prefix,
        successionRequested({
          expectedPosition: prefix.length + 1,
          ...meta('req-unref'),
          successionId: 'succ-unref',
          candidateSessionId: 's2',
        }),
      ).fact,
    ];
    expect(
      commitRejected(
        p,
        successorReady({
          expectedPosition: p.length + 1,
          ...meta('ready-unref'),
          successionId: 'succ-unref',
          candidateSessionId: 's2',
          plan: {
            orderedBlockIds: ['A'],
            newBlocks: [
              {
                blockId: 'D',
                producer: 'summarizer',
                kind: 'summary',
                derivedFrom: ['A'],
                message: blockMessage({ role: 'system', content: 'x' }),
              },
            ],
          },
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'invalid_event' });

    // 失败方案不发布新块；后续事实也不可见。
    prefix = [
      ...readyPrefix,
      commitOk(
        readyPrefix,
        successionFailed({
          expectedPosition: readyPrefix.length + 1,
          ...meta('fail'),
          successionId: 'succ-tamper',
          candidateSessionId: 's2',
        }),
      ).fact,
    ];
    expect(projectSessionSurface(prefix).sessionId).toBe('s1');
    expect(projectSessionSurface(prefix).orderedBlockIds).toEqual(['A', 'B']);
    expect(projectContextBlocks(prefix).blocks.map((b) => b.blockId)).toEqual(['A', 'B']);
  });

  it('removes global block retirement semantics', () => {
    const prefix = createThread('s1');
    const result = commitThreadEvent(prefix, {
      threadId: THREAD_A,
      expectedPosition: 2,
      idempotencyKey: 'k-retire',
      eventId: 'e-retire',
      cause: 'retire',
      kind: 'block.retired',
      payload: { blockId: 'A', status: 'hidden' },
    } as unknown as ThreadEventCommitRequest);
    expect(result).toMatchObject({ status: 'rejected', reason: 'invalid_event' });
  });

  it('reads history by specified session or prefix from a reopened file store', async () => {
    const root = await freshRoot();
    let store = openJsonlThreadStore({ rootDir: root });
    storeCommitOk(
      await store.commit(
        threadCreated({
          expectedPosition: 1,
          ...meta('create-store'),
          initialSessionId: 's1',
          generation: 1,
        }),
      ),
    );
    for (const id of ['A', 'B', 'C']) {
      const prefix = await store.readCommittedPrefix(THREAD_A);
      storeCommitOk(
        await store.commit(
          blockCommitted({
            expectedPosition: prefix.length + 1,
            ...meta(id),
            blockId: id,
            sourceSessionId: 's1',
            content: `body-${id}`,
          }),
        ),
      );
    }
    const prefixAfterGen1 = await store.readCommittedPrefix(THREAD_A);
    expect((await store.readSessionSurface(THREAD_A)).orderedBlockIds).toEqual(['A', 'B', 'C']);

    const plan: SuccessionArrangementPlan = {
      orderedBlockIds: ['A', 'D', 'C'],
      newBlocks: [
        {
          blockId: 'D',
          producer: 'summarizer',
          kind: 'folded',
          derivedFrom: ['B'],
          message: blockMessage({ role: 'user', content: 'body-D' }),
        },
      ],
    };
    const afterRequest = await store.commit(
      successionRequested({
        expectedPosition: prefixAfterGen1.length + 1,
        ...meta('req-store'),
        successionId: 'succ-store',
        candidateSessionId: 's2',
      }),
    );
    storeCommitOk(afterRequest);
    const afterReady = await store.commit(
      successorReady({
        expectedPosition: prefixAfterGen1.length + 2,
        ...meta('ready-store'),
        successionId: 'succ-store',
        candidateSessionId: 's2',
        plan,
      }),
    );
    storeCommitOk(afterReady);
    const afterAdvance = await store.commit(
      headAdvanced({
        expectedPosition: prefixAfterGen1.length + 3,
        ...meta('advance-store'),
        successionId: 'succ-store',
        fromSessionId: 's1',
        toSessionId: 's2',
        planDigest: successionPlanDigest(plan),
      }),
    );
    storeCommitOk(afterAdvance);

    const beforeReopen = {
      blocks: await store.readContextBlocks(THREAD_A),
      surface: await store.readSessionSurface(THREAD_A),
      s1: await store.readSessionSurface(THREAD_A, { sessionId: 's1' }),
      atPrefix: await store.readSessionSurface(THREAD_A, { prefix: prefixAfterGen1.length }),
      decisions: await store.readDecisions(THREAD_A),
    };
    expect(beforeReopen.surface.orderedBlockIds).toEqual(['A', 'D', 'C']);
    expect(beforeReopen.s1.orderedBlockIds).toEqual(['A', 'B', 'C']);
    expect(beforeReopen.atPrefix.orderedBlockIds).toEqual(['A', 'B', 'C']);

    store = openJsonlThreadStore({ rootDir: root });
    expect(await store.readContextBlocks(THREAD_A)).toEqual(beforeReopen.blocks);
    expect(await store.readSessionSurface(THREAD_A)).toEqual(beforeReopen.surface);
    expect(await store.readSessionSurface(THREAD_A, { sessionId: 's1' })).toEqual(beforeReopen.s1);
    expect(
      await store.readSessionSurface(THREAD_A, { prefix: prefixAfterGen1.length }),
    ).toEqual(beforeReopen.atPrefix);
    expect(await store.readDecisions(THREAD_A)).toEqual(beforeReopen.decisions);

    const ledger = await store.readCommittedPrefix(THREAD_A);
    const independent = independentModel(ledger);
    expect(
      independentBodies(
        independentSessionSurfaceAt(ledger, independent, 's1', ledger.length),
      ).map((entry) => [entry.blockId, entry.role, entry.content]),
    ).toEqual([
      ['A', 'user', 'body-A'],
      ['B', 'user', 'body-B'],
      ['C', 'user', 'body-C'],
    ]);
    assertStableIdentity(ledger);
    assertOriginAcyclic(ledger);
    assertAppendOnlySessions(ledger);
    assertDecisionReconstructible(ledger, rebuildSurface);
  });
});

function storeCommitOk(result: Awaited<ReturnType<import('../../src/core/thread-owned/index.js').ThreadEventStore['commit']>>) {
  expect(result.status).toBe('committed');
  if (result.status !== 'committed') throw new Error(`expected committed, got ${result.status}`);
  return result;
}
