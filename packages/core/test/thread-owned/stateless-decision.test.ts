/**
 * 纯无状态装配与决策证据契约测试。
 *
 * 覆盖：无 captureState 装配（含空装配）允许零 featureStateRefs 并记录显式无状态证据；
 * 伪造空 refs / 无状态证明无法通过已提交装配声明校验；旧事件（无新字段）仍可读；
 * 已声明状态的装配缺证据或恢复失败仍禁止。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ExampleFeature,
  ThreadEventStore,
  ThreadFeatureComposition,
  ThreadRuntime,
  assembleThreadHost,
  compositionRevisionDigest,
  openJsonlThreadStore,
  projectComposition,
  projectDecisions,
  validateCommittedPrefix,
  type AgentFeature,
  type CompositionRevisionSpec,
  type EventEnvelope,
  type HookDeclarations,
  type LLMClient,
  type LLMResponse,
  type Message,
  type Tool,
} from '../../src/index.js';
import { createTool } from '../../src/core/tool.js';
import {
  compositionRevisionCommitted,
  featureStateCaptured,
  decisionRecorded,
  threadCreated,
} from './helpers.js';

const roots: string[] = [];

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-stateless-decision-'));
  roots.push(root);
  return root;
}

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

class ScriptedLLM implements LLMClient {
  readonly modelName = 'scripted-stateless-model';
  readonly requests: Array<{ readonly messages: Message[]; readonly tools: Tool[] }> = [];
  private readonly replies: string[];

  constructor(replies: string[]) {
    this.replies = [...replies];
  }

  async chat(messages: Message[], tools: Tool[]): Promise<LLMResponse> {
    this.requests.push({
      messages: messages.map((message) => ({ ...message })),
      tools: [...tools],
    });
    const content = this.replies.shift();
    if (content === undefined) throw new Error('ScriptedLLM exhausted');
    return { content, stopReason: 'stop' };
  }
}

class StatelessEchoFeature implements AgentFeature {
  readonly name = 'stateless-echo';
  readonly description = 'stateless echo probe';
  static hooks: HookDeclarations = {};

  getPackageInfo() {
    return { name: '@agentdevjs/stateless-probe', version: '1.0.0', root: 'D:/stateless-probe' };
  }

  getTools(): Tool[] {
    return [
      createTool({
        name: 'stateless_ping',
        description: 'ping without business state',
        execute: async () => 'pong',
      }),
    ];
  }
}

async function createThread(store: ThreadEventStore, threadId: string): Promise<void> {
  const result = await store.commit(
    threadCreated({
      threadId,
      expectedPosition: 1,
      idempotencyKey: `create-${threadId}`,
      eventId: `create-event-${threadId}`,
      cause: 'create',
      initialSessionId: 's0',
      generation: 1,
    }),
  );
  if (result.status !== 'committed') {
    throw new Error(`thread create failed: ${result.status}`);
  }
}

const STATELESS_SPEC: CompositionRevisionSpec = {
  declaredVersions: [{ name: '@agentdevjs/stateless-probe', version: '1.0.0' }],
  implementationIdentity: 'impl-stateless',
  behaviorIdentity: 'behavior-stateless',
  axSurface: [],
  stateDeclaration: { kind: 'stateless', statefulFeatures: [] },
};

const STATEFUL_SPEC: CompositionRevisionSpec = {
  declaredVersions: [{ name: '@agentdevjs/example-feature', version: '1.0.0' }],
  implementationIdentity: 'impl-stateful',
  behaviorIdentity: 'behavior-stateful',
  axSurface: [],
  stateDeclaration: { kind: 'stateful', statefulFeatures: ['example-feature'] },
};

const LEGACY_SPEC: CompositionRevisionSpec = {
  declaredVersions: [{ name: '@agentdevjs/core', version: '0.3.0' }],
  implementationIdentity: 'impl-legacy',
  behaviorIdentity: 'behavior-legacy',
  axSurface: [],
};

function committedCompositionPayload(
  spec: CompositionRevisionSpec,
  revision: number,
): Record<string, unknown> {
  return {
    revision,
    digest: compositionRevisionDigest(spec),
    declaredVersions: spec.declaredVersions,
    implementationIdentity: spec.implementationIdentity,
    behaviorIdentity: spec.behaviorIdentity,
    axSurface: spec.axSurface,
    ...(spec.stateDeclaration === undefined ? {} : { stateDeclaration: spec.stateDeclaration }),
    sessionId: 's0',
    generation: 1,
  };
}

describe('pure stateless execution and decision evidence', () => {
  it('runs a stateless-only assembly and an empty assembly through real model calls and replay', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-stateless';
    await createThread(store, threadId);

    const llm = new ScriptedLLM(['first stateless answer', 'second stateless answer']);
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new StatelessEchoFeature()],
      llm,
      config: { name: 'stateless-host', workspaceDir: root, projectRoot: root },
    });
    try {
      const first = await host.runCall('hello stateless');
      expect(first.status, JSON.stringify(first.error)).toBe('completed');
      expect(first.response).toBe('first stateless answer');
      expect(llm.requests).toHaveLength(1);

      const composition = await store.readComposition(threadId);
      expect(composition.effectiveRevision?.stateDeclaration).toEqual({
        kind: 'stateless',
        statefulFeatures: [],
      });

      const prefix = await store.readCommittedPrefix(threadId);
      const decisionFacts = prefix.filter((fact) => fact.kind === 'decision.recorded');
      expect(decisionFacts).toHaveLength(1);
      expect(decisionFacts[0]!.payload).toMatchObject({
        featureStateRefs: [],
        featureStateEvidence: { kind: 'stateless-assembly' },
      });
      expect(
        prefix.some((fact) => fact.kind === 'feature.state.captured' || fact.kind === 'feature.state.restored'),
      ).toBe(false);

      const decisions = projectDecisions(prefix);
      expect(decisions.decisions).toHaveLength(1);
      expect(decisions.decisions[0]).toMatchObject({
        featureStateRefs: [],
        featureStateEvidence: { kind: 'stateless-assembly' },
      });
    } finally {
      await host.dispose();
    }

    // 重启/重新装配同一无状态装配：幂等复用同一 revision，并可继续执行。
    const reopened = openJsonlThreadStore({ rootDir: root });
    const llm2 = new ScriptedLLM(['second stateless answer']);
    const host2 = await assembleThreadHost({
      store: reopened,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new StatelessEchoFeature()],
      llm: llm2,
      config: { name: 'stateless-host', workspaceDir: root, projectRoot: root },
    });
    try {
      expect(host2.getCompositionRevision()).toBe(1);
      const second = await host2.runCall('again stateless');
      expect(second.status, JSON.stringify(second.error)).toBe('completed');
      expect(second.response).toBe('second stateless answer');

      const prefix = await reopened.readCommittedPrefix(threadId);
      const decisions = prefix.filter((fact) => fact.kind === 'decision.recorded');
      expect(decisions).toHaveLength(2);
      for (const fact of decisions) {
        expect(fact.payload).toMatchObject({
          featureStateRefs: [],
          featureStateEvidence: { kind: 'stateless-assembly' },
        });
      }

      // 重放已提交决策：同幂等键同内容返回 duplicate，不追加第二份事实。
      const last = decisions[decisions.length - 1]!;
      const replayed = await reopened.commit({
        threadId,
        expectedPosition: prefix.length + 1,
        idempotencyKey: last.idempotencyKey,
        eventId: 'replay-event',
        cause: last.cause,
        kind: 'decision.recorded',
        payload: last.payload,
      } as never);
      expect(replayed.status).toBe('duplicate');
      expect(await reopened.readCommittedPrefix(threadId)).toHaveLength(prefix.length);
    } finally {
      await host2.dispose();
    }

    // 空装配（零 Feature）同样是无状态装配。
    const emptyThread = 'thread-empty-assembly';
    await createThread(reopened, emptyThread);
    const emptyLlm = new ScriptedLLM(['empty assembly answer']);
    const emptyHost = await assembleThreadHost({
      store: reopened,
      threadId: emptyThread,
      sessionId: 's0',
      generation: 1,
      features: [],
      llm: emptyLlm,
      config: { name: 'empty-host', workspaceDir: root, projectRoot: root },
    });
    try {
      const outcome = await emptyHost.runCall('hello empty');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.response).toBe('empty assembly answer');
      const prefix = await reopened.readCommittedPrefix(emptyThread);
      const decision = prefix.find((fact) => fact.kind === 'decision.recorded');
      expect(decision?.payload).toMatchObject({
        featureStateRefs: [],
        featureStateEvidence: { kind: 'stateless-assembly' },
      });
      expect(projectComposition(prefix).effectiveRevision?.stateDeclaration).toEqual({
        kind: 'stateless',
        statefulFeatures: [],
      });
    } finally {
      await emptyHost.dispose();
    }
  });

  it('rejects forged empty refs without a stateless assembly declaration', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });

    // 1) 没有显式无状态证据的空 refs：仍被决策载荷结构拒绝（不放宽 contract 空引用检查）。
    const statefulThread = 'thread-forged';
    await createThread(store, statefulThread);
    await store.commit({
      threadId: statefulThread,
      expectedPosition: 2,
      idempotencyKey: 'stateful-composition',
      eventId: 'stateful-composition-event',
      cause: 'composition',
      kind: 'composition.revision.committed',
      payload: committedCompositionPayload(STATEFUL_SPEC, 1),
    } as never);

    const noEvidence = await store.commit({
      threadId: statefulThread,
      expectedPosition: 3,
      idempotencyKey: 'forged-no-evidence',
      eventId: 'forged-no-evidence-event',
      cause: 'decision',
      kind: 'decision.recorded',
      payload: {
        decisionId: 'd-forged-no-evidence',
        sessionId: 's0',
        generation: 1,
        compositionRevision: 1,
        featureStateRefs: [],
        contextPrefix: 2,
      },
    } as never);
    expect(noEvidence.status).toBe('rejected');

    // 2) 伪造显式无状态证据，但有效装配声明为 stateful：拒绝。
    const forgedEvidence = await store.commit({
      threadId: statefulThread,
      expectedPosition: 3,
      idempotencyKey: 'forged-with-evidence',
      eventId: 'forged-with-evidence-event',
      cause: 'decision',
      kind: 'decision.recorded',
      payload: {
        decisionId: 'd-forged-with-evidence',
        sessionId: 's0',
        generation: 1,
        compositionRevision: 1,
        featureStateRefs: [],
        featureStateEvidence: { kind: 'stateless-assembly' },
        contextPrefix: 2,
      },
    } as never);
    expect(forgedEvidence.status).toBe('rejected');

    // 3) 旧装配 revision 缺 stateDeclaration：旧事件可读，但不能作为无状态证明。
    const legacyThread = 'thread-legacy';
    await createThread(store, legacyThread);
    await store.commit({
      threadId: legacyThread,
      expectedPosition: 2,
      idempotencyKey: 'legacy-composition',
      eventId: 'legacy-composition-event',
      cause: 'composition',
      kind: 'composition.revision.committed',
      payload: committedCompositionPayload(LEGACY_SPEC, 1),
    } as never);
    const legacyEmpty = await store.commit({
      threadId: legacyThread,
      expectedPosition: 3,
      idempotencyKey: 'legacy-empty-decision',
      eventId: 'legacy-empty-decision-event',
      cause: 'decision',
      kind: 'decision.recorded',
      payload: {
        decisionId: 'd-legacy-empty',
        sessionId: 's0',
        generation: 1,
        compositionRevision: 1,
        featureStateRefs: [],
        featureStateEvidence: { kind: 'stateless-assembly' },
        contextPrefix: 2,
      },
    } as never);
    expect(legacyEmpty.status).toBe('rejected');

    // 4) 组合控制器在 stateful 装配上显式传空 refs 同样拒绝。
    const hostThread = 'thread-stateful-api';
    await createThread(store, hostThread);
    const host = await assembleThreadHost({
      store,
      threadId: hostThread,
      sessionId: 's0',
      generation: 1,
      features: [new ExampleFeature()],
      llm: new ScriptedLLM(['unused']),
      config: { name: 'stateful-host', workspaceDir: root, projectRoot: root },
    });
    try {
      const rejected = await host.composition.recordDecision(
        { decisionId: 'd-forged-controller', featureStateRefs: [] },
        { eventId: 'e-forged-controller', idempotencyKey: 'k-forged-controller', cause: 'forged' },
      );
      expect(rejected.status).toBe('rejected');
      if (rejected.status === 'rejected') {
        expect(rejected.reason).toBe('feature_state_view_unavailable');
      }
    } finally {
      await host.dispose();
    }
  });

  it('keeps legacy decision events readable and still prohibits a stateful assembly without evidence', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-legacy-readable';
    await createThread(store, threadId);

    const committed = await store.commit(
      compositionRevisionCommitted({
        threadId,
        expectedPosition: 2,
        idempotencyKey: 'legacy-comp',
        eventId: 'legacy-comp-e',
        cause: 'comp',
        revision: 1,
        spec: LEGACY_SPEC,
        sessionId: 's0',
        generation: 1,
      }),
    );
    expect(committed.status).toBe('committed');

    const captured = await store.commit(
      featureStateCaptured({
        threadId,
        expectedPosition: 3,
        idempotencyKey: 'legacy-capture',
        eventId: 'legacy-capture-e',
        cause: 'capture',
        version: 1,
        parentVersion: null,
        source: { sessionId: 's0', generation: 1 },
        snapshot: { count: 1 },
      }),
    );
    expect(captured.status).toBe('committed');

    const decision = await store.commit(
      decisionRecorded({
        threadId,
        expectedPosition: 4,
        idempotencyKey: 'legacy-decision',
        eventId: 'legacy-decision-e',
        cause: 'decision',
        decisionId: 'd-legacy',
        sessionId: 's0',
        generation: 1,
        compositionRevision: 1,
        featureStateRefs: [{ featureId: 'feature-a', scope: 'thread-scope', version: 1 }],
        contextPrefix: 3,
      }),
    );
    expect(decision.status).toBe('committed');

    const reopened = openJsonlThreadStore({ rootDir: root });
    const prefix = await reopened.readCommittedPrefix(threadId);
    expect(validateCommittedPrefix(prefix).valid).toBe(true);
    const decisions = projectDecisions(prefix).decisions;
    expect(decisions).toHaveLength(1);
    expect(decisions[0]!.featureStateRefs).toHaveLength(1);
    expect(decisions[0]!.featureStateEvidence).toBeUndefined();

    // 已声明状态的装配：无连续视图时默认决策仍拒绝（缺证据不伪装）。
    const statefulThread = 'thread-stateful-no-view';
    await createThread(reopened, statefulThread);
    await reopened.commit({
      threadId: statefulThread,
      expectedPosition: 2,
      idempotencyKey: 'stateful-comp',
      eventId: 'stateful-comp-e',
      cause: 'comp',
      kind: 'composition.revision.committed',
      payload: committedCompositionPayload(STATEFUL_SPEC, 1),
    } as never);
    const controller = new ThreadFeatureComposition({
      store: reopened,
      threadId: statefulThread,
      sessionId: 's0',
      generation: 1,
    });
    const rejected = await controller.recordDecision(
      { decisionId: 'd-no-view' },
      { eventId: 'e-no-view', idempotencyKey: 'k-no-view', cause: 'no-view' },
    );
    expect(rejected.status).toBe('rejected');
    if (rejected.status === 'rejected') {
      expect(rejected.reason).toBe('feature_state_view_unavailable');
    }

    // restore 失败仍不能伪装为连续（真实 store/运行时既有覆盖；此处补一个显式失败视图）。
    const runtime = new ThreadRuntime({
      store: reopened,
      threadId: statefulThread,
      sessionId: 's0',
      generation: 1,
    });
    expect(
      (await runtime.stop('crash', { eventId: 'stop-e', idempotencyKey: 'stop-k', cause: 'stop' }))
        .status,
    ).toBe('committed');
    const { recoverThreadRuntime } = await import('../../src/core/thread-owned/index.js');
    const recovered = await recoverThreadRuntime({
      store: reopened,
      threadId: statefulThread,
      fromGeneration: 1,
      meta: { eventId: 'recover-e', idempotencyKey: 'recover-k', cause: 'recover' },
    });
    expect(recovered.status).toBe('recovered');
    // 新代无既有捕获版本：不能记录无状态证据决策。
    const nextController = new ThreadFeatureComposition({
      store: reopened,
      threadId: statefulThread,
      sessionId: 's0',
      generation: 2,
    });
    const afterRecovery = await nextController.recordDecision(
      { decisionId: 'd-after-recovery', featureStateRefs: [] },
      { eventId: 'e-after-recovery', idempotencyKey: 'k-after-recovery', cause: 'after-recovery' },
    );
    expect(afterRecovery.status).toBe('rejected');
  });

  it('allows explicit empty refs only when the effective composition declares stateless', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-stateless-api';
    await createThread(store, threadId);
    const committed = await store.commit({
      threadId,
      expectedPosition: 2,
      idempotencyKey: 'stateless-comp',
      eventId: 'stateless-comp-e',
      cause: 'comp',
      kind: 'composition.revision.committed',
      payload: committedCompositionPayload(STATELESS_SPEC, 1),
    } as never);
    expect(committed.status).toBe('committed');

    const controller = new ThreadFeatureComposition({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
    });
    const recorded = await controller.recordDecision(
      { decisionId: 'd-stateless', featureStateRefs: [] },
      { eventId: 'e-stateless', idempotencyKey: 'k-stateless', cause: 'stateless' },
    );
    expect(recorded.status).toBe('recorded');
    if (recorded.status === 'rejected' || recorded.status === 'duplicate') {
      throw new Error(`unexpected decision result: ${recorded.status}`);
    }
    expect(recorded.decision).toMatchObject({
      featureStateRefs: [],
      featureStateEvidence: { kind: 'stateless-assembly' },
    });
    const prefix: readonly EventEnvelope[] = await store.readCommittedPrefix(threadId);
    const fact = prefix.find((candidate) => candidate.kind === 'decision.recorded');
    expect(fact?.payload).toMatchObject({ featureStateRefs: [], featureStateEvidence: { kind: 'stateless-assembly' } });
  });
});
