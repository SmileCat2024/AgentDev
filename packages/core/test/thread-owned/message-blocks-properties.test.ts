/**
 * WO-14 编排性质测试（fast-check）：
 * - 生成可达的多代追加、选择、重排、省略、折叠、新块、失败、决策与无效写入；
 * - 每步与独立参考模型逐项比较每个 Session/前缀的 ID、角色、正文与来源；
 * - 真实文件 Store 版本覆盖重开、二次读取与幂等重试，不复用生产投影作判据。
 */

import { afterAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  commitThreadEvent,
  compositionRevisionDigest,
  openJsonlThreadStore,
  projectContextBlocks,
  projectSessionSurface,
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
  independentHeadAt,
  independentModel,
  independentSessionBlockIds,
  independentSessionSurfaceAt,
} from './message-blocks-oracle.js';

type Op =
  | {
      readonly type: 'append';
      readonly role: 'user' | 'assistant' | 'system';
      readonly contentSeed: number;
      readonly structured: boolean;
      readonly derive: boolean;
    }
  | {
      readonly type: 'succession';
      readonly mode: 'inherit' | 'empty' | 'reorder';
      readonly pickSeed: number;
      readonly count: number;
      readonly addNew: boolean;
      readonly derivedPick: number;
      readonly newKind: 'summary' | 'folded' | 'replacement';
      readonly newRole: 'user' | 'system' | 'assistant';
    }
  | {
      readonly type: 'failSuccession';
      readonly mode: 'inherit' | 'empty' | 'reorder';
      readonly pickSeed: number;
      readonly count: number;
      readonly addNew: boolean;
      readonly derivedPick: number;
      readonly newKind: 'summary' | 'folded' | 'replacement';
      readonly newRole: 'user' | 'system' | 'assistant';
    }
  | { readonly type: 'decision'; readonly cutPick: number }
  | { readonly type: 'duplicate'; readonly pick: number }
  | { readonly type: 'oldSessionWrite'; readonly pick: number };

const appendArb: fc.Arbitrary<Op> = fc.record({
  type: fc.constant('append' as const),
  role: fc.constantFrom('user' as const, 'assistant' as const, 'system' as const),
  contentSeed: fc.integer({ min: 0, max: 9999 }),
  structured: fc.boolean(),
  derive: fc.boolean(),
});

const successionBase = {
  pickSeed: fc.integer({ min: 0, max: 1_000_000 }),
  count: fc.integer({ min: 0, max: 4 }),
  addNew: fc.boolean(),
  derivedPick: fc.integer({ min: 0, max: 100 }),
  newKind: fc.constantFrom('summary' as const, 'folded' as const, 'replacement' as const),
  newRole: fc.constantFrom('user' as const, 'system' as const, 'assistant' as const),
};

const successionArb: fc.Arbitrary<Op> = fc.record({
  type: fc.constant('succession' as const),
  mode: fc.constantFrom('inherit' as const, 'empty' as const, 'reorder' as const),
  ...successionBase,
});

const failSuccessionArb: fc.Arbitrary<Op> = fc.record({
  type: fc.constant('failSuccession' as const),
  mode: fc.constantFrom('inherit' as const, 'empty' as const, 'reorder' as const),
  ...successionBase,
});

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 4, arbitrary: appendArb },
  { weight: 3, arbitrary: successionArb },
  { weight: 1, arbitrary: failSuccessionArb },
  { weight: 2, arbitrary: fc.record({ type: fc.constant('decision' as const), cutPick: fc.nat({ max: 1000 }) }) },
  { weight: 1, arbitrary: fc.record({ type: fc.constant('duplicate' as const), pick: fc.nat({ max: 100 }) }) },
  {
    weight: 1,
    arbitrary: fc.record({ type: fc.constant('oldSessionWrite' as const), pick: fc.nat({ max: 100 }) }),
  },
);

const BASE_SPEC: CompositionRevisionSpec = {
  declaredVersions: [{ name: '@agentdevjs/core', version: '0.3.0' }],
  implementationIdentity: 'impl-prop',
  behaviorIdentity: 'behavior-prop',
  axSurface: [],
};

interface RunnerState {
  readonly prefix: EventEnvelope[];
  readonly sessions: string[];
  generation: number;
  featureVersion: number;
  blockCounter: number;
  decisionCounter: number;
  metaCounter: number;
  readonly reached: {
    append: number;
    inherit: number;
    empty: number;
    reorder: number;
    omitted: number;
    newBlock: number;
    folded: number;
    fail: number;
    decision: number;
    duplicateRejected: number;
    oldWriterRejected: number;
    cutEarlier: number;
    reopen: number;
  };
}

function nextMeta(state: RunnerState, tag: string) {
  state.metaCounter += 1;
  return {
    idempotencyKey: `${tag}-k-${state.metaCounter}`,
    eventId: `${tag}-e-${state.metaCounter}`,
    cause: tag,
  };
}

function requestFor(
  state: RunnerState,
  kind: ThreadEventCommitRequest['kind'],
  requestTag: string,
  payload: Record<string, unknown>,
  options: { readonly expectedGeneration?: number } = {},
): ThreadEventCommitRequest {
  return {
    threadId: THREAD_A,
    expectedPosition: state.prefix.length + 1,
    ...(options.expectedGeneration === undefined
      ? {}
      : { expectedGeneration: options.expectedGeneration }),
    ...nextMeta(state, requestTag),
    kind,
    payload,
  } as unknown as ThreadEventCommitRequest;
}

function applyCommitted(state: RunnerState, request: ThreadEventCommitRequest, tag: string): EventEnvelope {
  const before = JSON.stringify(state.prefix);
  const result = commitThreadEvent(state.prefix, request);
  expect(JSON.stringify(state.prefix)).toBe(before);
  expect(result.status, `${tag} should commit`).toBe('committed');
  if (result.status !== 'committed') {
    throw new Error(`expected committed for ${tag}, got ${result.status}`);
  }
  state.prefix.push(result.fact);
  return result.fact;
}

function expectRejected(
  state: RunnerState,
  request: ThreadEventCommitRequest,
  reason: string,
): void {
  const before = JSON.stringify(state.prefix);
  const result = commitThreadEvent(state.prefix, request);
  expect(JSON.stringify(state.prefix)).toBe(before);
  expect(result).toMatchObject({ status: 'rejected', reason });
}

function currentModel(state: RunnerState) {
  return independentModel(state.prefix);
}

function currentHead(state: RunnerState): string {
  const head = independentHeadAt(currentModel(state), state.prefix.length);
  if (head === null) throw new Error('no head');
  return head;
}

function currentSequence(state: RunnerState): string[] {
  const model = currentModel(state);
  const head = currentHead(state);
  return [...(independentSessionBlockIds(model, head, state.prefix.length) ?? [])];
}

function chooseIds(state: RunnerState, pickSeed: number, count: number): string[] {
  const all = [...currentModel(state).blocks.keys()].sort();
  if (all.length === 0 || count === 0) return [];
  const chosen: string[] = [];
  const wanted = Math.min(count, all.length);
  for (let offset = 0; offset < wanted; offset++) {
    const index = (pickSeed + offset * 7) % all.length;
    const id = all[index]!;
    if (!chosen.includes(id)) chosen.push(id);
  }
  // 用种子决定一次旋转/逆序，覆盖重排。
  if (pickSeed % 2 === 1) chosen.reverse();
  else if (chosen.length > 1) chosen.push(chosen.shift()!);
  return chosen;
}

function buildPlan(
  state: RunnerState,
  op: Extract<Op, { readonly type: 'succession' | 'failSuccession' }>,
): {
  readonly plan?: SuccessionArrangementPlan;
  readonly addedBlockId: string | null;
  readonly omitted: number;
  readonly reordered: boolean;
} {
  if (op.mode === 'inherit') {
    return { plan: undefined, addedBlockId: null, omitted: 0, reordered: false };
  }
  const model = currentModel(state);
  const allIds = [...model.blocks.keys()].sort();
  const derivedSource = allIds.length > 0 ? allIds[op.derivedPick % allIds.length]! : null;
  state.blockCounter += 1;
  const newBlockId = op.addNew && derivedSource !== null ? `plan-b-${state.blockCounter}` : null;
  const newBlocks = newBlockId === null
    ? []
    : [
        {
          blockId: newBlockId,
          producer: 'prop-summarizer',
          kind: op.newKind,
          derivedFrom: [derivedSource!],
          message: blockMessage({
            role: op.newRole,
            content: `plan-${newBlockId}`,
            kind: op.newKind,
            blockId: newBlockId,
          }) as BlockMessage,
        },
      ];
  if (op.mode === 'empty') {
    const selected = newBlockId === null ? [] : [newBlockId];
    const parent = currentSequence(state);
    return {
      plan: {
        orderedBlockIds: selected,
        ...(newBlocks.length > 0 ? { newBlocks } : {}),
      },
      addedBlockId: newBlockId,
      omitted: parent.length,
      reordered: false,
    };
  }
  const selected = chooseIds(state, op.pickSeed, op.count);
  if (newBlockId !== null) {
    const position = op.pickSeed % (selected.length + 1);
    selected.splice(position, 0, newBlockId);
  }
  const parent = currentSequence(state);
  const omitted = parent.filter((id) => !selected.includes(id)).length;
  const reordered =
    selected.filter((id) => parent.includes(id)).join('|') !==
    parent.filter((id) => selected.includes(id)).join('|');
  return {
    plan: {
      orderedBlockIds: selected,
      ...(newBlocks.length > 0 ? { newBlocks } : {}),
    },
    addedBlockId: newBlockId,
    omitted,
    reordered,
  };
}

function assertAgreement(state: RunnerState, reason: string): void {
  const ledger = state.prefix;
  const model = independentModel(ledger);
  const blocks = projectContextBlocks(ledger);
  expect(blocks.blocks.map((b) => b.blockId), reason).toEqual([...model.blocks.keys()]);
  for (const [sessionId] of model.arrangements) {
    const arrangement = model.arrangements.get(sessionId)!;
    for (let p = arrangement.initialPosition; p <= ledger.length; p++) {
      const expected = independentSessionSurfaceAt(ledger, model, sessionId, p);
      const actual = rebuildSessionSurfaceFor(ledger, sessionId, p);
      expect(actual.sessionId, `${reason} ${sessionId}@${p}`).toBe(sessionId);
      expect(actual.orderedBlockIds, `${reason} ${sessionId}@${p}`).toEqual(
        expected.map((b) => b.blockId),
      );
      expect(
        actual.entries.map((entry) => ({
          blockId: entry.blockId,
          role: entry.role,
          kind: entry.kind,
          sourceSessionId: entry.sourceSessionId,
          producer: entry.producer,
          derivedFrom: [...entry.derivedFrom],
          message: entry.message,
        })),
        `${reason} ${sessionId}@${p}`,
      ).toEqual(
        expected.map((block) => ({
          blockId: block.blockId,
          role: block.message.role,
          kind: block.kind,
          sourceSessionId: block.sourceSessionId,
          producer: block.producer,
          derivedFrom: [...block.derivedFrom],
          message: block.message,
        })),
      );
      const rebuilt = rebuildSurface(ledger, p);
      const headAtP = independentHeadAt(model, p);
      if (headAtP !== null) {
        const expectedHead = independentSessionSurfaceAt(ledger, model, headAtP, p);
        expect(rebuilt.map((b) => b.blockId), `${reason} head@${p}`).toEqual(
          expectedHead.map((b) => b.blockId),
        );
        expect(rebuilt.map((b) => b.message), `${reason} head-bodies@${p}`).toEqual(
          expectedHead.map((b) => b.message),
        );
      }
    }
  }
  const head = currentHead(state);
  const headSurface = projectSessionSurface(ledger);
  expect(headSurface.sessionId, reason).toBe(head);
  expect(headSurface.orderedBlockIds, reason).toEqual(
    (independentSessionBlockIds(model, head, ledger.length) ?? []).slice(),
  );
  assertStableIdentity(ledger);
  assertOriginAcyclic(ledger);
  assertAppendOnlySessions(ledger);
  assertDecisionReconstructible(ledger, rebuildSurface);
}

function ensureDecisionReady(state: RunnerState): { readonly version: number; readonly sessionId: string } {
  const head = currentHead(state);
  // 确保当前有效装配 revision 1 存在。
  if (!state.prefix.some((fact) => fact.kind === 'composition.revision.committed')) {
    applyCommitted(
      state,
      requestFor(state, 'composition.revision.committed', 'composition', {
        revision: 1,
        digest: compositionRevisionDigest(BASE_SPEC),
        declaredVersions: BASE_SPEC.declaredVersions,
        implementationIdentity: BASE_SPEC.implementationIdentity,
        behaviorIdentity: BASE_SPEC.behaviorIdentity,
        axSurface: BASE_SPEC.axSurface,
        sessionId: head,
        generation: state.generation,
      }),
      'composition',
    );
  }
  // 每次决策前捕获当前 head 会话的新 Feature 状态版本，保证视图连续。
  state.featureVersion += 1;
  const version = state.featureVersion;
  applyCommitted(
    state,
    requestFor(state, 'feature.state.captured', 'capture', {
      featureId: 'feature-a',
      scope: 'thread-scope',
      version,
      parentVersion: version === 1 ? null : version - 1,
      source: { sessionId: head, generation: state.generation },
      restoreReason: 'captured',
      snapshot: { version },
    }),
    'capture',
  );
  return { version, sessionId: head };
}

function executeOp(state: RunnerState, op: Op): void {
  switch (op.type) {
    case 'append': {
      state.blockCounter += 1;
      const blockId = `b-${state.blockCounter}`;
      const model = currentModel(state);
      const allIds = [...model.blocks.keys()].sort();
      const head = currentHead(state);
      const derive = op.derive && allIds.length > 0;
      const derivedFrom = derive ? [allIds[state.blockCounter % allIds.length]!] : [];
      const kind = derive ? 'summary' : 'original';
      const content = op.structured
        ? { structured: true, seed: op.contentSeed, nested: [op.contentSeed] }
        : `content-${op.contentSeed}`;
      applyCommitted(
        state,
        blockCommitted({
          expectedPosition: state.prefix.length + 1,
          ...nextMeta(state, 'append'),
          blockId,
          sourceSessionId: head,
          producer: derive ? 'prop-summarizer' : 'prop-user',
          kind,
          derivedFrom,
          message: blockMessage({
            role: op.role === 'system' && derive ? 'system' : op.role,
            content,
            kind,
            blockId,
          }) as BlockMessage,
        }),
        `append ${blockId}`,
      );
      state.reached.append += 1;
      break;
    }
    case 'succession': {
      const head = currentHead(state);
      state.sessions.push(`s${state.sessions.length + 1}`);
      const toSession = state.sessions[state.sessions.length - 1]!;
      const successionId = `succ-${state.metaCounter}-${state.generation}-${state.blockCounter}`;
      const built = buildPlan(state, op);
      applyCommitted(
        state,
        requestFor(state, 'succession.requested', 'req', {
          successionId,
          candidateSessionId: toSession,
        }),
        'request',
      );
      applyCommitted(
        state,
        successorReady({
          expectedPosition: state.prefix.length + 1,
          ...nextMeta(state, 'ready'),
          successionId,
          candidateSessionId: toSession,
          plan: built.plan,
        }),
        'ready',
      );
      applyCommitted(
        state,
        headAdvanced({
          expectedPosition: state.prefix.length + 1,
          ...nextMeta(state, 'advance'),
          successionId,
          fromSessionId: head,
          toSessionId: toSession,
          planDigest: built.plan === undefined ? undefined : successionPlanDigest(built.plan),
        }),
        'advance',
      );
      if (op.mode === 'inherit') state.reached.inherit += 1;
      if (op.mode === 'empty' && built.addedBlockId === null) state.reached.empty += 1;
      if (op.mode === 'reorder') state.reached.reorder += 1;
      if (built.omitted > 0) state.reached.omitted += 1;
      if (built.addedBlockId !== null) state.reached.newBlock += 1;
      if (op.mode !== 'inherit' && op.addNew && op.newKind === 'folded' && built.addedBlockId !== null) {
        state.reached.folded += 1;
      }
      break;
    }
    case 'failSuccession': {
      const head = currentHead(state);
      state.sessions.push(`s${state.sessions.length + 1}`);
      const candidate = state.sessions[state.sessions.length - 1]!;
      const successionId = `succ-fail-${state.metaCounter}-${state.blockCounter}`;
      const beforeBlocks = [...currentModel(state).blocks.keys()];
      const built = buildPlan(state, op);
      applyCommitted(
        state,
        requestFor(state, 'succession.requested', 'req-fail', {
          successionId,
          candidateSessionId: candidate,
        }),
        'request-fail',
      );
      applyCommitted(
        state,
        successorReady({
          expectedPosition: state.prefix.length + 1,
          ...nextMeta(state, 'ready-fail'),
          successionId,
          candidateSessionId: candidate,
          plan: built.plan,
        }),
        'ready-fail',
      );
      applyCommitted(
        state,
        successionFailed({
          expectedPosition: state.prefix.length + 1,
          ...nextMeta(state, 'failed'),
          successionId,
          candidateSessionId: candidate,
          reason: 'policy-cancelled',
        }),
        'failed',
      );
      expect(currentHead(state)).toBe(head);
      expect([...currentModel(state).blocks.keys()]).toEqual(beforeBlocks);
      state.reached.fail += 1;
      break;
    }
    case 'decision': {
      const ready = ensureDecisionReady(state);
      const model = currentModel(state);
      const head = currentHead(state);
      const arrangement = model.arrangements.get(head)!;
      const span = state.prefix.length - arrangement.initialPosition + 1;
      const offset = op.cutPick % span;
      const cut = arrangement.initialPosition + offset;
      if (cut < state.prefix.length) state.reached.cutEarlier += 1;
      state.decisionCounter += 1;
      const decisionId = `d-${state.decisionCounter}`;
      applyCommitted(
        state,
        decisionRecorded({
          expectedPosition: state.prefix.length + 1,
          ...nextMeta(state, 'decision'),
          decisionId,
          sessionId: head,
          generation: state.generation,
          compositionRevision: 1,
          featureStateRefs: [
            { featureId: 'feature-a', scope: 'thread-scope', version: ready.version },
          ],
          contextPrefix: cut,
        }),
        'decision',
      );
      state.reached.decision += 1;
      break;
    }
    case 'duplicate': {
      const model = currentModel(state);
      const ids = [...model.blocks.keys()].sort();
      if (ids.length === 0) break;
      const blockId = ids[op.pick % ids.length]!;
      expectRejected(
        state,
        blockCommitted({
          expectedPosition: state.prefix.length + 1,
          ...nextMeta(state, 'dup'),
          blockId,
          sourceSessionId: currentHead(state),
        }),
        'block_conflict',
      );
      state.reached.duplicateRejected += 1;
      break;
    }
    case 'oldSessionWrite': {
      const model = currentModel(state);
      const historical = state.sessions.filter(
        (sessionId) => sessionId !== currentHead(state),
      );
      if (historical.length === 0) break;
      const source = historical[op.pick % historical.length]!;
      state.blockCounter += 1;
      expectRejected(
        state,
        blockCommitted({
          expectedPosition: state.prefix.length + 1,
          ...nextMeta(state, 'old-write'),
          blockId: `old-${state.blockCounter}`,
          sourceSessionId: source,
        }),
        'session_not_authority',
      );
      state.reached.oldWriterRejected += 1;
      break;
    }
  }
  assertAgreement(state, `after ${op.type}`);
}

describe('message blocks and session arrangement properties (WO-14)', () => {
  it('matches the independent reference sequence across generated generations, cuts and failures', () => {
    const reached = {
      append: 0,
      inherit: 0,
      empty: 0,
      reorder: 0,
      omitted: 0,
      newBlock: 0,
      folded: 0,
      fail: 0,
      decision: 0,
      duplicateRejected: 0,
      oldWriterRejected: 0,
      cutEarlier: 0,
    };
    fc.assert(
      fc.property(fc.array(opArb, { minLength: 8, maxLength: 22 }), (ops) => {
        const state: RunnerState = {
          prefix: [],
          sessions: [],
          generation: 1,
          featureVersion: 0,
          blockCounter: 0,
          decisionCounter: 0,
          metaCounter: 0,
          reached: {
            append: 0,
            inherit: 0,
            empty: 0,
            reorder: 0,
            omitted: 0,
            newBlock: 0,
            folded: 0,
            fail: 0,
            decision: 0,
            duplicateRejected: 0,
            oldWriterRejected: 0,
            cutEarlier: 0,
            reopen: 0,
          },
        };
        applyCommitted(
          state,
          threadCreated({
            expectedPosition: 1,
            ...nextMeta(state, 'create'),
            initialSessionId: 's1',
            generation: 1,
          }),
          'create',
        );
        state.sessions.push('s1');
        for (const op of ops) {
          executeOp(state, op);
        }
        for (const key of Object.keys(reached) as (keyof typeof reached)[]) {
          reached[key] += state.reached[key];
        }
      }),
      { numRuns: 35 },
    );
    expect(reached.append).toBeGreaterThan(0);
    expect(reached.inherit).toBeGreaterThan(0);
    expect(reached.empty).toBeGreaterThan(0);
    expect(reached.reorder).toBeGreaterThan(0);
    expect(reached.omitted).toBeGreaterThan(0);
    expect(reached.newBlock).toBeGreaterThan(0);
    expect(reached.folded).toBeGreaterThan(0);
    expect(reached.fail).toBeGreaterThan(0);
    expect(reached.decision).toBeGreaterThan(0);
    expect(reached.duplicateRejected).toBeGreaterThan(0);
    expect(reached.oldWriterRejected).toBeGreaterThan(0);
    expect(reached.cutEarlier).toBeGreaterThan(0);
  }, 60_000);

  it('persists and reopens generated arrangements with independent body/source comparison', async () => {
    const roots: string[] = [];
    try {
      const root = await mkdtemp(join(tmpdir(), 'agentdev-message-blocks-prop-'));
      roots.push(root);
      let reopenedCount = 0;
      await fc.assert(
        fc.asyncProperty(
          fc.array(opArb, { minLength: 5, maxLength: 10 }),
          async (ops) => {
            const runRoot = await mkdtemp(join(tmpdir(), 'agentdev-message-blocks-prop-run-'));
            roots.push(runRoot);
            let store = openJsonlThreadStore({ rootDir: runRoot });
            const prefix: EventEnvelope[] = [];
            let metaCounter = 0;
            let blockCounter = 0;
            let decisionCounter = 0;
            let featureVersion = 0;
            const sessions: string[] = [];
            const next = (tag: string) => {
              metaCounter += 1;
              return {
                idempotencyKey: `${tag}-k-${metaCounter}`,
                eventId: `${tag}-e-${metaCounter}`,
                cause: tag,
              };
            };
            const commitOk = async (request: ThreadEventCommitRequest, label: string) => {
              const result = await store.commit(request);
              expect(result.status, `${label} should commit`).toBe('committed');
              if (result.status !== 'committed') throw new Error(`expected committed ${label}`);
              prefix.push(result.fact);
              return result.fact;
            };
            await commitOk(
              threadCreated({
                expectedPosition: 1,
                ...next('create'),
                initialSessionId: 's1',
                generation: 1,
              }),
              'create',
            );
            sessions.push('s1');

            for (const op of ops.slice(0, 7)) {
              const model = independentModel(prefix);
              const head = independentHeadAt(model, prefix.length)!;
              if (op.type === 'append' || op.type === 'duplicate' || op.type === 'oldSessionWrite') {
                if (op.type === 'append') {
                  blockCounter += 1;
                  const blockId = `b-${blockCounter}`;
                  const allIds = [...model.blocks.keys()].sort();
                  const derive = op.derive && allIds.length > 0;
                  await commitOk(
                    blockCommitted({
                      expectedPosition: prefix.length + 1,
                      ...next('append'),
                      blockId,
                      sourceSessionId: head,
                      kind: derive ? 'summary' : 'original',
                      derivedFrom: derive ? [allIds[blockCounter % allIds.length]!] : [],
                      message: blockMessage({
                        role: op.role,
                        content: op.structured
                          ? { structured: true, seed: op.contentSeed }
                          : `content-${op.contentSeed}`,
                        kind: derive ? 'summary' : 'original',
                        blockId,
                      }) as BlockMessage,
                    }),
                    'append',
                  );
                } else if (op.type === 'duplicate') {
                  const ids = [...model.blocks.keys()].sort();
                  if (ids.length > 0) {
                    const result = await store.commit(
                      blockCommitted({
                        expectedPosition: prefix.length + 1,
                        ...next('dup'),
                        blockId: ids[op.pick % ids.length]!,
                        sourceSessionId: head,
                      }),
                    );
                    expect(result).toMatchObject({ status: 'rejected', reason: 'block_conflict' });
                  }
                } else {
                  const historical = sessions.filter((s) => s !== head);
                  if (historical.length > 0) {
                    blockCounter += 1;
                    const result = await store.commit(
                      blockCommitted({
                        expectedPosition: prefix.length + 1,
                        ...next('old'),
                        blockId: `old-${blockCounter}`,
                        sourceSessionId: historical[op.pick % historical.length]!,
                      }),
                    );
                    expect(result).toMatchObject({ status: 'rejected', reason: 'session_not_authority' });
                  }
                }
              } else if (op.type === 'succession' || op.type === 'failSuccession') {
                const stateShim: RunnerState = {
                  prefix: [...prefix],
                  sessions: [...sessions],
                  generation: 1,
                  featureVersion,
                  blockCounter,
                  decisionCounter,
                  metaCounter,
                  reached: {
                    append: 0,
                    inherit: 0,
                    empty: 0,
                    reorder: 0,
                    omitted: 0,
                    newBlock: 0,
                    folded: 0,
                    fail: 0,
                    decision: 0,
                    duplicateRejected: 0,
                    oldWriterRejected: 0,
                    cutEarlier: 0,
                    reopen: 0,
                  },
                };
                const built = buildPlan(stateShim, op);
                blockCounter = stateShim.blockCounter;
                sessions.push(`s${sessions.length + 1}`);
                const toSession = sessions[sessions.length - 1]!;
                const successionId = `succ-${metaCounter}-${blockCounter}-${sessions.length}`;
                await commitOk(
                  successionRequested({
                    expectedPosition: prefix.length + 1,
                    ...next('req'),
                    successionId,
                    candidateSessionId: toSession,
                  }),
                  'request',
                );
                await commitOk(
                  successorReady({
                    expectedPosition: prefix.length + 1,
                    ...next('ready'),
                    successionId,
                    candidateSessionId: toSession,
                    plan: built.plan,
                  }),
                  'ready',
                );
                if (op.type === 'failSuccession') {
                  await commitOk(
                    successionFailed({
                      expectedPosition: prefix.length + 1,
                      ...next('fail'),
                      successionId,
                      candidateSessionId: toSession,
                      reason: 'prop-fail',
                    }),
                    'fail',
                  );
                  sessions.pop();
                } else {
                  await commitOk(
                    headAdvanced({
                      expectedPosition: prefix.length + 1,
                      ...next('advance'),
                      successionId,
                      fromSessionId: head,
                      toSessionId: toSession,
                      planDigest: built.plan === undefined ? undefined : successionPlanDigest(built.plan),
                    }),
                    'advance',
                  );
                }
              } else if (op.type === 'decision') {
                if (!prefix.some((fact) => fact.kind === 'composition.revision.committed')) {
                  await commitOk(
                    compositionRevisionCommitted({
                      expectedPosition: prefix.length + 1,
                      ...next('comp'),
                      revision: 1,
                      spec: BASE_SPEC,
                      sessionId: head,
                      generation: 1,
                    }),
                    'composition',
                  );
                }
                featureVersion += 1;
                const version = featureVersion;
                await commitOk(
                  featureStateCaptured({
                    expectedPosition: prefix.length + 1,
                    ...next('capture'),
                    featureId: 'feature-a',
                    scope: 'thread-scope',
                    version,
                    parentVersion: version === 1 ? null : version - 1,
                    source: { sessionId: head, generation: 1 },
                    snapshot: { version },
                  }),
                  'capture',
                );
                const arrangement = independentModel(prefix).arrangements.get(head)!;
                const span = prefix.length - arrangement.initialPosition + 1;
                const cut = arrangement.initialPosition + (op.cutPick % span);
                decisionCounter += 1;
                await commitOk(
                  decisionRecorded({
                    expectedPosition: prefix.length + 1,
                    ...next('decision'),
                    decisionId: `d-${decisionCounter}`,
                    sessionId: head,
                    generation: 1,
                    compositionRevision: 1,
                    featureStateRefs: [
                      { featureId: 'feature-a', scope: 'thread-scope', version },
                    ],
                    contextPrefix: cut,
                  }),
                  'decision',
                );
              }

              // 真实重开与逐字段独立比较。
              store = openJsonlThreadStore({ rootDir: runRoot });
              reopenedCount += 1;
              const diskPrefix = await store.readCommittedPrefix(THREAD_A);
              expect(diskPrefix).toEqual(prefix);
              const diskBlocks = await store.readContextBlocks(THREAD_A);
              const diskModel = independentModel(diskPrefix);
              expect(diskBlocks.blocks.map((b) => b.blockId)).toEqual([...diskModel.blocks.keys()]);
              for (const block of diskBlocks.blocks) {
                const expected = diskModel.blocks.get(block.blockId)!;
                expect(block.message).toEqual(expected.message);
                expect(block.sourceSessionId).toBe(expected.sourceSessionId);
                expect(block.derivedFrom).toEqual([...expected.derivedFrom]);
              }
              for (const sessionId of diskModel.arrangements.keys()) {
                const expected = independentSessionSurfaceAt(
                  diskPrefix,
                  diskModel,
                  sessionId,
                  diskPrefix.length,
                );
                const actual = await store.readSessionSurface(THREAD_A, { sessionId });
                expect(actual.orderedBlockIds).toEqual(expected.map((b) => b.blockId));
                expect(actual.entries.map((entry) => entry.message)).toEqual(
                  expected.map((b) => b.message),
                );
              }
              assertStableIdentity(diskPrefix);
              assertOriginAcyclic(diskPrefix);
              assertAppendOnlySessions(diskPrefix);
              assertDecisionReconstructible(diskPrefix, rebuildSurface);
            }
            await rm(runRoot, { recursive: true, force: true });
          },
        ),
        { numRuns: 5 },
      );
      expect(reopenedCount).toBeGreaterThan(0);
    } finally {
      await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
    }
  }, 120_000);
});
