/**
 * ThreadHost 消息身份契约回归（真实账本 / 真实宿主 / 确定性模型替身）。
 *
 * 覆盖：
 * - 同一轮内多次 syncWorkingContext 重建工作 Context 时，已提交消息的
 *   enriched 身份（id / sequence）保持稳定，不再随消息数漂移；
 * - 输出风格签名按 user sequence 绑定：同一轮签名成功一次即可自然收尾，
 *   下一轮新用户输入重新要求签名；
 * - Session 换头与重启恢复后，新会话 surface 从新的身份序列起步。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CoreLifecycle,
  Decision,
  assembleThreadHost,
  openJsonlThreadStore,
  projectSessionSurface,
  type AgentFeature,
  type CallFinishContext,
  type CallStartContext,
  type DecisionResult,
  type HookDeclarations,
  type LLMClient,
  type StepFinishDecisionContext,
  type StepStartContext,
  type SuccessionArrangementPlan,
  type ThreadEventStore,
  type ThreadHost,
  type Tool,
  type ToolFinishedDecisionContext,
} from '../../src/index.js';
import type { Context } from '../../src/core/context.js';
import { createTool } from '../../src/core/tool.js';
import {
  headAdvanced,
  successionRequested,
  successorReady,
} from './helpers.js';
import {
  RecordingLLM,
  createThread,
  finalStep,
  meta,
  toolCallStep,
} from './wo08-helpers.js';

const roots: string[] = [];

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-host-identity-'));
  roots.push(root);
  return root;
}

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

interface UserIdentity {
  readonly id: string;
  readonly sequence: number;
  readonly content: string;
}

interface IdentitySnapshot {
  readonly lifecycle: string;
  readonly users: readonly UserIdentity[];
  readonly sequences: readonly number[];
}

function userIdentities(context: Context): UserIdentity[] {
  return context
    .getAllEnriched()
    .filter((message) => message.role === 'user')
    .map((message) => ({
      id: String(message.id),
      sequence: message.sequence,
      content: String(message.content),
    }));
}

function lastUserIdentity(context: Context): UserIdentity | null {
  const users = userIdentities(context);
  return users.length > 0 ? users[users.length - 1]! : null;
}

class IdentityProbeFeature implements AgentFeature {
  readonly name = 'identity-probe';
  readonly description = 'ThreadHost working context message identity probe';
  static hooks: HookDeclarations = {
    observeCallStart: { lifecycle: CoreLifecycle.CallStart, kind: 'observe' },
    observeStepStart: { lifecycle: CoreLifecycle.StepStart, kind: 'observe' },
    observeStepFinish: { lifecycle: CoreLifecycle.StepFinish, kind: 'observe' },
    observeToolFinished: { lifecycle: CoreLifecycle.ToolFinished, kind: 'observe' },
    observeCallFinish: { lifecycle: CoreLifecycle.CallFinish, kind: 'observe' },
  };

  readonly snapshots: IdentitySnapshot[] = [];

  private record(lifecycle: string, context: Context): void {
    const enriched = context.getAllEnriched();
    this.snapshots.push({
      lifecycle,
      users: userIdentities(context),
      sequences: enriched.map((message) => message.sequence),
    });
  }

  getTools(): Tool[] {
    return [
      createTool({
        name: 'probe_tool',
        description: 'record tool execution',
        parameters: { type: 'object', properties: { value: { type: 'string' } } },
        execute: async (args) => ({ value: String(args.value ?? '') }),
      }),
    ];
  }

  observeCallStart(ctx: CallStartContext): void {
    this.record('CallStart', ctx.context);
  }

  observeStepStart(ctx: StepStartContext): void {
    this.record('StepStart', ctx.context);
  }

  observeStepFinish(ctx: StepFinishDecisionContext): void {
    this.record('StepFinish', ctx.context);
  }

  observeToolFinished(ctx: ToolFinishedDecisionContext): void {
    this.record('ToolFinished', ctx.context);
  }

  observeCallFinish(ctx: CallFinishContext): void {
    this.record('CallFinish', ctx.context);
  }

  captureState(): unknown {
    return { snapshotCount: this.snapshots.length };
  }

  restoreState(): void {
    // 本回归不依赖业务状态恢复。
  }
}

class OutputStyleSignatureFeature implements AgentFeature {
  readonly name = 'output-style-signature';
  readonly description = 'sign output style once per structural user message identity';
  static hooks: HookDeclarations = {
    observeCallStart: { lifecycle: CoreLifecycle.CallStart, kind: 'observe' },
    guardStepFinish: { lifecycle: CoreLifecycle.StepFinish, kind: 'guard' },
  };

  signedUserSequence: number | null = null;
  signExecutions = 0;
  requirementCount = 0;
  readonly observed: Array<{ readonly lifecycle: string; readonly sequence: number | null }> =
    [];

  private agent: { getContext(): Context } | undefined;

  getTools(): Tool[] {
    return [
      createTool({
        name: 'sign_output_style',
        description: 'sign the output style for the current user message identity',
        parameters: { type: 'object', properties: {} },
        execute: async () => {
          const context = this.agent?.getContext();
          const identity = context ? lastUserIdentity(context) : null;
          if (!identity) throw new Error('sign_output_style requires a user message');
          this.observed.push({ lifecycle: 'sign', sequence: identity.sequence });
          this.signExecutions += 1;
          this.signedUserSequence = identity.sequence;
          return { signed: identity.sequence };
        },
      }),
    ];
  }

  observeCallStart(ctx: CallStartContext): void {
    this.agent = ctx.agent as { getContext(): Context } | undefined;
  }

  guardStepFinish(ctx: StepFinishDecisionContext): DecisionResult {
    if (ctx.toolCallsCount !== 0) return Decision.Continue;
    const identity = lastUserIdentity(ctx.context);
    const sequence = identity?.sequence ?? null;
    this.observed.push({ lifecycle: 'StepFinish', sequence });
    if (sequence !== null && this.signedUserSequence !== sequence) {
      this.requirementCount += 1;
      ctx.context.add({
        role: 'system',
        turn: ctx.callIndex,
        content: `[output-style] sign_output_style is required for user sequence ${sequence}`,
      });
      return Decision.Approve;
    }
    return Decision.Continue;
  }

  captureState(): unknown {
    return {
      signedUserSequence: this.signedUserSequence,
      signExecutions: this.signExecutions,
    };
  }

  restoreState(snapshot: unknown): void {
    const record = snapshot as { signedUserSequence?: unknown; signExecutions?: unknown } | null;
    this.signedUserSequence =
      typeof record?.signedUserSequence === 'number' ? record.signedUserSequence : null;
    this.signExecutions =
      typeof record?.signExecutions === 'number' ? record.signExecutions : 0;
  }
}

async function assembleHost(
  store: ThreadEventStore,
  threadId: string,
  feature: AgentFeature,
  llm: LLMClient,
): Promise<ThreadHost> {
  return assembleThreadHost({
    store,
    threadId,
    sessionId: 's0',
    generation: 1,
    features: [feature],
    llm,
    config: { name: 'host-message-identity' },
  });
}

describe('ThreadHost working context message identity', () => {
  it('keeps enriched user id and sequence stable across repeated in-turn syncWorkingContext rebuilds', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-message-identity';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const feature = new IdentityProbeFeature();
    const llm = new RecordingLLM([
      toolCallStep([
        { id: 'call-a', name: 'probe_tool', arguments: { value: 'a' } },
        { id: 'call-b', name: 'probe_tool', arguments: { value: 'b' } },
      ]),
      toolCallStep([{ id: 'call-c', name: 'probe_tool', arguments: { value: 'c' } }]),
      finalStep('first answer'),
      finalStep('second answer'),
    ]);
    const host = await assembleHost(store, threadId, feature, llm);
    try {
      const first = await host.runCall('first input');
      expect(first.status, JSON.stringify(first.error)).toBe('completed');

      const turn1 = feature.snapshots.filter((snapshot) =>
        snapshot.users.some((user) => user.content === 'first input'),
      );
      expect(turn1.length).toBeGreaterThanOrEqual(5);
      const firstUserIdentities = turn1.map((snapshot) =>
        snapshot.users.find((user) => user.content === 'first input')!,
      );
      expect(
        new Set(firstUserIdentities.map((user) => `${user.id}:${user.sequence}`)).size,
        `identity snapshots: ${JSON.stringify(firstUserIdentities)}`,
      ).toBe(1);
      for (const snapshot of turn1) {
        expect(
          new Set(snapshot.sequences).size,
          `duplicate sequences at ${snapshot.lifecycle}: ${JSON.stringify(snapshot.sequences)}`,
        ).toBe(snapshot.sequences.length);
      }
      const firstIdentity = firstUserIdentities[0]!;

      const second = await host.runCall('second input');
      expect(second.status, JSON.stringify(second.error)).toBe('completed');

      const turn2 = feature.snapshots.filter((snapshot) =>
        snapshot.users.some((user) => user.content === 'second input'),
      );
      expect(turn2.length).toBeGreaterThanOrEqual(2);
      for (const snapshot of turn2) {
        const prior = snapshot.users.find((user) => user.content === 'first input')!;
        expect(`${prior.id}:${prior.sequence}`).toBe(`${firstIdentity.id}:${firstIdentity.sequence}`);
        expect(new Set(snapshot.sequences).size).toBe(snapshot.sequences.length);
      }
      const secondUserIdentities = turn2.map((snapshot) =>
        snapshot.users.find((user) => user.content === 'second input')!,
      );
      expect(
        new Set(secondUserIdentities.map((user) => `${user.id}:${user.sequence}`)).size,
        `second turn identities: ${JSON.stringify(secondUserIdentities)}`,
      ).toBe(1);
      expect(secondUserIdentities[0]!.sequence).toBeGreaterThan(firstIdentity.sequence);
      expect(secondUserIdentities[0]!.id).not.toBe(firstIdentity.id);
    } finally {
      await host.dispose();
    }
  });

  it('signs output style once for the same turn and requires a fresh signature on the next turn', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-output-style-signature';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const feature = new OutputStyleSignatureFeature();
    const llm = new RecordingLLM([
      toolCallStep([{ id: 'sign-1', name: 'sign_output_style', arguments: {} }]),
      finalStep('styled answer'),
      finalStep('unsigned answer'),
      toolCallStep([{ id: 'sign-2', name: 'sign_output_style', arguments: {} }]),
      finalStep('styled answer 2'),
    ]);
    const host = await assembleHost(store, threadId, feature, llm);
    try {
      const first = await host.runCall('first styled input');
      expect(first.status, JSON.stringify(first.error)).toBe('completed');
      expect(feature.signExecutions).toBe(1);
      expect(feature.requirementCount).toBe(0);
      const firstSign = feature.observed.find((entry) => entry.lifecycle === 'sign');
      expect(firstSign?.sequence).not.toBeNull();
      const firstSequence = firstSign!.sequence!;

      const second = await host.runCall('second styled input');
      expect(second.status, JSON.stringify(second.error)).toBe('completed');
      expect(feature.signExecutions).toBe(2);
      expect(feature.requirementCount).toBe(1);
      const signEntries = feature.observed.filter((entry) => entry.lifecycle === 'sign');
      const secondSequence = signEntries[signEntries.length - 1]!.sequence!;
      expect(secondSequence).toBeGreaterThan(firstSequence);

      const turnSequences = new Map<string, Set<number>>();
      for (const entry of feature.observed) {
        if (entry.sequence === null) continue;
        const key = entry.sequence <= firstSequence ? 'first' : 'second';
        const set = turnSequences.get(key) ?? new Set<number>();
        set.add(entry.sequence);
        turnSequences.set(key, set);
      }
      expect([...turnSequences.get('first')!]).toEqual([firstSequence]);
      expect([...turnSequences.get('second')!]).toEqual([secondSequence]);
    } finally {
      await host.dispose();
    }
  });

  it('starts a fresh identity sequence space on session head switch without breaking in-turn stability', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-identity-head-switch';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const feature = new IdentityProbeFeature();
    const llm = new RecordingLLM([
      toolCallStep([{ id: 'call-s0', name: 'probe_tool', arguments: { value: 's0' } }]),
      finalStep('s0 answer'),
      toolCallStep([{ id: 'call-s1', name: 'probe_tool', arguments: { value: 's1' } }]),
      finalStep('s1 answer'),
    ]);
    const host = await assembleHost(store, threadId, feature, llm);
    try {
      const first = await host.runCall('session zero input');
      expect(first.status, JSON.stringify(first.error)).toBe('completed');
      const s0Enriched = host.getContext().getAllEnriched();
      const s0User = s0Enriched.find(
        (message) => message.role === 'user' && message.content === 'session zero input',
      )!;
      expect(s0User).toBeDefined();

      const beforePrefix = await store.readCommittedPrefix(threadId);
      const preview = await host.previewBaseContext({ sessionId: 's1', mode: 'trim' });
      const s0Surface = projectSessionSurface(beforePrefix, { sessionId: 's0' });
      const kept = s0Surface.orderedBlockIds.filter(
        (blockId) => !blockId.startsWith('base:') && !preview.orderedBlockIds.includes(blockId),
      );
      await advanceIdentityHead(store, threadId, {
        fromSessionId: 's0',
        toSessionId: 's1',
        successionId: 'succ-identity',
        plan: { orderedBlockIds: [...preview.orderedBlockIds, ...kept] },
      });
      const transition = await host.transitionSession({ toSessionId: 's1', mode: 'trim' });
      expect(transition.status).toBe('switched');

      const afterSwitch = host.getContext().getAllEnriched();
      expect(afterSwitch.map((message) => message.sequence)).toEqual(
        afterSwitch.map((_, index) => index),
      );
      const switchedUser = afterSwitch.find(
        (message) => message.role === 'user' && message.content === 'session zero input',
      )!;
      expect(switchedUser).toBeDefined();
      expect(new Set(afterSwitch.map((message) => message.id)).size).toBe(afterSwitch.length);

      feature.snapshots.length = 0;
      const second = await host.runCall('session one input');
      expect(second.status, JSON.stringify(second.error)).toBe('completed');
      const s1Turn = feature.snapshots.filter((snapshot) =>
        snapshot.users.some((user) => user.content === 'session one input'),
      );
      expect(s1Turn.length).toBeGreaterThanOrEqual(2);
      const retainedIdentities = s1Turn.map((snapshot) =>
        snapshot.users.find((user) => user.content === 'session zero input')!,
      );
      expect(
        new Set(retainedIdentities.map((user) => `${user.id}:${user.sequence}`)).size,
      ).toBe(1);
      const newIdentities = s1Turn.map((snapshot) =>
        snapshot.users.find((user) => user.content === 'session one input')!,
      );
      expect(
        new Set(newIdentities.map((user) => `${user.id}:${user.sequence}`)).size,
      ).toBe(1);
      expect(newIdentities[0]!.sequence).toBeGreaterThan(retainedIdentities[0]!.sequence);
      for (const snapshot of s1Turn) {
        expect(new Set(snapshot.sequences).size).toBe(snapshot.sequences.length);
      }
    } finally {
      await host.dispose();
    }
  });

  it('re-establishes stable message identities when recovering a host from the ledger', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-identity-recovery';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const firstFeature = new IdentityProbeFeature();
    const firstLLM = new RecordingLLM([finalStep('first answer')]);
    const firstHost = await assembleHost(store, threadId, firstFeature, firstLLM);
    try {
      const first = await firstHost.runCall('first input');
      expect(first.status, JSON.stringify(first.error)).toBe('completed');
    } finally {
      await firstHost.dispose();
    }

    const recoveredFeature = new IdentityProbeFeature();
    const recoveredLLM = new RecordingLLM([
      toolCallStep([{ id: 'call-recovered', name: 'probe_tool', arguments: { value: 'r' } }]),
      finalStep('recovered answer'),
    ]);
    const recoveredHost = await assembleHost(store, threadId, recoveredFeature, recoveredLLM);
    try {
      const recovered = await recoveredHost.runCall('recovered input');
      expect(recovered.status, JSON.stringify(recovered.error)).toBe('completed');
      const recoveredTurn = recoveredFeature.snapshots.filter((snapshot) =>
        snapshot.users.some((user) => user.content === 'recovered input'),
      );
      expect(recoveredTurn.length).toBeGreaterThanOrEqual(2);
      const priorIdentities = recoveredTurn.map((snapshot) =>
        snapshot.users.find((user) => user.content === 'first input')!,
      );
      expect(
        new Set(priorIdentities.map((user) => `${user.id}:${user.sequence}`)).size,
      ).toBe(1);
      const newIdentities = recoveredTurn.map((snapshot) =>
        snapshot.users.find((user) => user.content === 'recovered input')!,
      );
      expect(
        new Set(newIdentities.map((user) => `${user.id}:${user.sequence}`)).size,
      ).toBe(1);
      expect(newIdentities[0]!.sequence).toBeGreaterThan(priorIdentities[0]!.sequence);
      for (const snapshot of recoveredTurn) {
        expect(new Set(snapshot.sequences).size).toBe(snapshot.sequences.length);
      }
    } finally {
      await recoveredHost.dispose();
    }
  });
});

async function advanceIdentityHead(
  store: ThreadEventStore,
  threadId: string,
  input: {
    readonly fromSessionId: string;
    readonly toSessionId: string;
    readonly successionId: string;
    readonly plan: SuccessionArrangementPlan;
  },
): Promise<void> {
  let prefix = await store.readCommittedPrefix(threadId);
  let result = await store.commit(
    successionRequested({
      threadId,
      expectedPosition: prefix.length + 1,
      expectedGeneration: 1,
      ...meta(`identity-req-${input.successionId}`),
      successionId: input.successionId,
      candidateSessionId: input.toSessionId,
    }),
  );
  if (result.status !== 'committed') {
    throw new Error(`succession requested failed: ${JSON.stringify(result)}`);
  }
  prefix = await store.readCommittedPrefix(threadId);
  result = await store.commit(
    successorReady({
      threadId,
      expectedPosition: prefix.length + 1,
      expectedGeneration: 1,
      ...meta(`identity-ready-${input.successionId}`),
      successionId: input.successionId,
      candidateSessionId: input.toSessionId,
      plan: input.plan,
    }),
  );
  if (result.status !== 'committed') {
    throw new Error(`successor ready failed: ${JSON.stringify(result)}`);
  }
  prefix = await store.readCommittedPrefix(threadId);
  result = await store.commit(
    headAdvanced({
      threadId,
      expectedPosition: prefix.length + 1,
      expectedGeneration: 1,
      ...meta(`identity-advance-${input.successionId}`),
      successionId: input.successionId,
      fromSessionId: input.fromSessionId,
      toSessionId: input.toSessionId,
    }),
  );
  if (result.status !== 'committed') {
    throw new Error(`head advance failed: ${JSON.stringify(result)}`);
  }
}
