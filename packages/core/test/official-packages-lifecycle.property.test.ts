/**
 * WO-07 官方运行包共享生命周期性质测试。
 *
 * 对每个官方 Feature 包使用真实构造器与真实 ThreadHost 装配，由 fast-check
 * 生成调用序列（含模型失败与恢复），核对 Thread 事实位置、决策回指、状态
 * 视图与 CompositionRevision 的生命周期不变量；外部平台只使用确定性配置/
 * 空载荷，不触达真实账号或网络。
 */

import { afterEach, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ExampleFeature,
  OutputGuardFeature,
  ThreadEventStore,
  openJsonlThreadStore,
  assembleThreadHost,
  projectDecisions,
  projectFeatureStates,
  projectToolOutcomes,
  type AgentFeature,
} from '@agentdevjs/core';
import { MCPFeature } from '@agentdevjs/mcp';
import { ShellFeature } from '@agentdevjs/shell-feature';
import { WebSearchFeature } from '@agentdevjs/websearch-feature';
import { VisualFeature } from '@agentdevjs/visual-feature';
import { MemoryFeature } from '@agentdevjs/memory-feature';
import { ImageReaderFeature } from '@agentdevjs/image-reader-feature';
import { AudioFeedbackFeature } from '@agentdevjs/audio-feedback-feature';
import { TTSFeature } from '@agentdevjs/tts-feature';
import { AuditFeature } from '@agentdevjs/audit-feature';
import { PluginCompatFeature } from '@agentdevjs/plugin-compat-feature';
import { FeishuBot } from '@agentdevjs/feishu-bot';
import { QQBotFeature } from '@agentdevjs/qqbot-feature';
import { WecomBot } from '@agentdevjs/wecom-bot';
import { WeixinBot } from '@agentdevjs/weixin-bot';
import { RokidBot } from '@agentdevjs/rokid-bot';

import {
  ScriptedLLM,
  createOfficialHarness,
  createOfficialThread,
} from '../../../test/official/helpers.js';

interface LifecycleScenario {
  readonly name: string;
  readonly make: (root: string) => {
    readonly features: AgentFeature[];
    readonly featureConfigs?: Record<string, unknown>;
  };
}

const scenarios: LifecycleScenario[] = [
  {
    name: '@agentdevjs/core',
    make: () => ({ features: [new ExampleFeature()] }),
  },
  {
    name: '@agentdevjs/mcp',
    make: () => ({
      features: [new MCPFeature({ servers: {} })],
      featureConfigs: { mcp: { scanAgentdevDir: false, enableGateway: false } },
    }),
  },
  {
    name: '@agentdevjs/shell-feature',
    make: (root) => ({
      features: [new ShellFeature({ workspaceDir: root, workdir: root, resourceRoot: root })],
      featureConfigs: { shell: { bashEnabled: false, powershellEnabled: false } },
    }),
  },
  {
    name: '@agentdevjs/websearch-feature',
    make: () => ({ features: [new WebSearchFeature({ crawl4ai: false })] }),
  },
  {
    name: '@agentdevjs/visual-feature',
    make: (root) => ({
      features: [
        new VisualFeature({
          workspaceDir: root,
          monitoring: { enabled: false },
          checkPythonEnv: false,
          enableWindowInfo: false,
        }),
      ],
    }),
  },
  {
    name: '@agentdevjs/memory-feature',
    make: (root) => ({ features: [new MemoryFeature({ workspaceDir: root })] }),
  },
  {
    name: '@agentdevjs/image-reader-feature',
    make: (root) => ({
      features: [
        new ImageReaderFeature({ workspaceDir: root, storageDir: join(root, 'managed-images') }),
      ],
    }),
  },
  {
    name: '@agentdevjs/audio-feedback-feature',
    make: () => ({
      features: [new AudioFeedbackFeature()],
      featureConfigs: { 'audio-feedback': { enabled: false, volume: 0 } },
    }),
  },
  {
    name: '@agentdevjs/tts-feature',
    make: (root) => ({
      features: [
        new TTSFeature({
          api: { apiKey: 'deterministic-key', baseURL: 'http://127.0.0.1:1/v1' },
          output: { autoPlay: false },
          triggers: { autoEnabled: false, minLength: 1, maxLength: 1000, onlyOnNonToolCalls: true },
          workspaceDir: root,
        }),
      ],
    }),
  },
  {
    name: '@agentdevjs/audit-feature',
    make: (root) => ({
      features: [
        new AuditFeature({ enabled: false, enableCache: false, workspaceDir: root }),
      ],
    }),
  },
  {
    name: '@agentdevjs/plugin-compat-feature',
    make: () => ({
      features: [new PluginCompatFeature()],
      featureConfigs: { 'plugin-compat': { enabled: false } },
    }),
  },
  {
    name: '@agentdevjs/feishu-bot',
    make: (root) => ({
      features: [
        new FeishuBot({
          appId: 'test-app-id',
          appSecret: 'test-secret',
          configPath: join(root, 'missing-feishu.json'),
        }),
      ],
    }),
  },
  {
    name: '@agentdevjs/qqbot-feature',
    make: (root) => ({
      features: [
        new QQBotFeature({
          appId: 'test-qq-app',
          clientSecret: 'test-qq-secret',
          configPath: join(root, 'missing-qq.json'),
        }),
      ],
    }),
  },
  {
    name: '@agentdevjs/wecom-bot',
    make: (root) => ({
      features: [
        new WecomBot({
          botId: 'test-wecom-bot',
          secret: 'test-wecom-secret',
          configPath: join(root, 'missing-wecom.json'),
        }),
      ],
    }),
  },
  {
    name: '@agentdevjs/weixin-bot',
    make: (root) => ({
      features: [
        new WeixinBot({
          botToken: 'test-weixin-token',
          configPath: join(root, 'missing-weixin.json'),
          autoShowQrcode: false,
        }),
      ],
    }),
  },
  {
    name: '@agentdevjs/rokid-bot',
    make: (root) => ({
      features: [
        new RokidBot({
          linkCode: 'test-link-code',
          linkSecret: 'test-link-secret',
          configPath: join(root, 'missing-rokid.json'),
        }),
      ],
    }),
  },
];

const harnesses: Array<{ dispose(): Promise<void> }> = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.dispose();
  }
});

describe('WO-07 official package lifecycle properties', () => {
  for (const scenario of scenarios) {
    it(`${scenario.name}: keeps ledger, decision and state lifecycle invariants across generated calls`, async () => {
      const callArb = fc.record({
        text: fc.string({ minLength: 1, maxLength: 24 }),
        failModel: fc.boolean(),
      });

      await fc.assert(
        fc.asyncProperty(
          fc.array(callArb, { minLength: 1, maxLength: 2 }),
          async (calls) => {
            const root = await mkdtemp(join(tmpdir(), 'agentdev-wo07-prop-'));
            const store = openJsonlThreadStore({ rootDir: root });
            const threadId = 'thread-wo07-prop';
            await createOfficialThread(store, { threadId, sessionId: 's0', generation: 1 });

            const steps = calls.map((call) =>
              call.failModel
                ? (() => {
                    throw new Error('deterministic model failure');
                  })
                : (() => ({ content: `reply:${call.text}`, stopReason: 'stop' as const })),
            );
            const llm = new ScriptedLLM(steps);
            const built = scenario.make(root);
            const host = await assembleThreadHost({
              store,
              threadId,
              sessionId: 's0',
              generation: 1,
              features: [new OutputGuardFeature({ workdir: root }), ...built.features],
              ...(built.featureConfigs ? { featureConfigs: built.featureConfigs } : {}),
              llm,
              config: {
                name: `wo07-property-${scenario.name}`,
                workspaceDir: root,
                projectRoot: root,
              },
            });

            try {
              const declaration = host.getDeclaration();
              for (const declared of declaration.features) {
                expect(declared.packageName).toMatch(/^@agentdevjs\//);
                expect(declared.packageVersion).toBeTruthy();
                expect(declared.packageRoot?.replace(/\\/g, '/')).toContain('/packages/');
                expect(declared.source?.replace(/\\/g, '/')).toContain('/dist/');
              }
              let successes = 0;
              for (const call of calls) {
                const outcome = await host.runCall(call.text);
                if (call.failModel) {
                  expect(outcome.status).toBe('error');
                  expect(outcome.reason).toBe('model_request_failed');
                  expect(outcome.decisionIds).toHaveLength(0);
                } else {
                  successes += 1;
                  expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
                  expect(outcome.response).toBe(`reply:${call.text}`);
                  expect(outcome.decisionIds).toHaveLength(1);
                }
              }

              const prefix = await store.readCommittedPrefix(threadId);
              expect(prefix.map((fact) => fact.position)).toEqual(
                Array.from({ length: prefix.length }, (_, index) => index + 1),
              );
              expect(prefix.filter((fact) => fact.kind === 'input.accepted')).toHaveLength(calls.length);
              expect(prefix.filter((fact) => fact.kind === 'input.consumed')).toHaveLength(calls.length);
              expect(prefix.filter((fact) => fact.kind === 'decision.recorded')).toHaveLength(successes);

              const decisions = projectDecisions(prefix);
              expect(decisions.decisions).toHaveLength(successes);
              for (const decision of decisions.decisions) {
                expect(decision.compositionRevision).toBe(1);
                expect(decision.featureStateRefs.map((ref) => ref.featureId)).toContain('output-guard');
              }

              expect(projectToolOutcomes(prefix).calls).toEqual([]);
              const featureStates = projectFeatureStates(prefix);
              expect(featureStates.views.length).toBeGreaterThan(0);
              expect(featureStates.views.every((view) => view.status === 'live')).toBe(true);
              for (const featureId of new Set(featureStates.versions.map((version) => version.featureId))) {
                const versions = featureStates.versions
                  .filter((version) => version.featureId === featureId)
                  .map((version) => version.version);
                expect(versions).toEqual([...versions].sort((a, b) => a - b));
              }

              const composition = await store.readComposition(threadId);
              expect(composition.effectiveRevision).toMatchObject({
                revision: 1,
                digest: declaration.compositionDigest,
              });
              expect(composition.revisions.map((revision) => revision.revision)).toEqual([1]);

              await host.dispose();
              await host.dispose();
            } finally {
              await host.dispose();
              await rm(root, { recursive: true, force: true });
            }
          },
        ),
        { numRuns: 8 },
      );
    }, 120_000);
  }

  it('generates inputs and state captures for the core host with shrinking-safe seeds', async () => {
    const harness = await createOfficialHarness({
      withCompanion: false,
      features: [new ExampleFeature()],
      llm: new ScriptedLLM([
        () => ({ content: 'one', stopReason: 'stop' }),
        () => ({ content: 'two', stopReason: 'stop' }),
      ]),
    });
    harnesses.push(harness);
    const first = await harness.host.runCall('call one');
    const second = await harness.host.runCall('call two');
    expect(first.status, JSON.stringify(first.error)).toBe('completed');
    expect(second.status, JSON.stringify(second.error)).toBe('completed');
    const captured = await harness.host.captureFeatureStates('property-wrap-up');
    expect(captured.map((entry) => entry.featureId)).toEqual(['example-feature']);
    expect(captured[0]?.status).toBe('live');
  });
});
