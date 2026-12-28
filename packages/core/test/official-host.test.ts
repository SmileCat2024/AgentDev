/**
 * WO-07 官方运行包契约：@agentdevjs/core。
 *
 * 通过公开 `@agentdevjs/core` 构建产物装配真实 Core 内置 Feature，验证声明、
 * 装配、最小调用、状态版本与错误边界；不读取旧 Session / WorkThread 存储。
 */

import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ExampleFeature,
  OpencodeBasicFeature,
  SkillFeature,
  ThreadEventStore,
  openJsonlThreadStore,
  ThreadHostError,
  TodoFeature,
  UserInputFeature,
  assembleThreadHost,
} from '@agentdevjs/core';
import {
  ScriptedLLM,
  createOfficialHarness,
  createOfficialThread,
  finalOnly,
  lastToolMessage,
  parseToolMessage,
  scriptedLlm,
} from '../../../test/official/helpers.js';

describe('official package: @agentdevjs/core', () => {
  it('assembles real Core built-in Features through the public host and runs a tool loop', async () => {
    const harness = await createOfficialHarness({
      withCompanion: false,
      featureFactories: (root) => [new OpencodeBasicFeature({ workspaceDir: root })],
      features: [
        new ExampleFeature(),
        new TodoFeature(),
        new SkillFeature({
          scanGlobalDir: false,
          scanAgentdevDir: false,
          scanAgentsDir: false,
          scanClaudeDir: false,
          scanCodexDir: false,
        }),
        new UserInputFeature(),
      ],
      featureConfigs: {
        skill: {
          scanGlobalDir: false,
          scanAgentdevDir: false,
          scanAgentsDir: false,
          scanClaudeDir: false,
          scanCodexDir: false,
        },
      },
      llm: scriptedLlm([
        () => ({
          content: '',
          toolCalls: [{ id: 'c1', name: 'example_tool', arguments: { note: 'from host' } }],
          stopReason: 'tool_calls',
        }),
        (messages) => {
          const parsed = parseToolMessage(lastToolMessage(messages));
          expect(parsed.success).toBe(true);
          return { content: 'core host done', stopReason: 'stop' };
        },
      ]),
    });

    try {
      const declaration = harness.host.getDeclaration();
      expect(declaration.features.map((feature) => feature.featureName)).toEqual(
        expect.arrayContaining([
          'example-feature',
          'todo',
          'opencode-basic',
          'skill',
          'user-input',
        ]),
      );
      for (const feature of declaration.features) {
        expect(feature.packageName).toBe('@agentdevjs/core');
        expect(feature.packageVersion).toEqual(expect.any(String));
      }
      expect(declaration.tools).toEqual(
        expect.arrayContaining([
          'example_tool',
          'task_create',
          'task_list',
          'task_update',
          'task_clear',
          'read',
          'write',
          'edit',
          'invoke_skill',
          'ask_user_choice',
        ]),
      );
      const stateful = new Set(
        declaration.features.filter((feature) => feature.stateful).map((feature) => feature.featureName),
      );
      expect(stateful).toEqual(
        new Set(['example-feature', 'todo', 'opencode-basic']),
      );
      expect(declaration.hooks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ feature: 'example-feature', lifecycle: 'ToolUse', kind: 'guard' }),
          expect.objectContaining({ feature: 'todo', lifecycle: 'StepFinish', kind: 'guard' }),
        ]),
      );

      const outcome = await harness.host.runCall('run example');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.response).toBe('core host done');
      expect(outcome.decisionIds).toHaveLength(2);

      const captured = await harness.host.captureFeatureStates('core-check');
      expect(captured.map((entry) => entry.featureId)).toEqual(
        expect.arrayContaining(['example-feature', 'todo', 'opencode-basic']),
      );
      expect(captured.every((entry) => entry.status === 'live')).toBe(true);
    } finally {
      await harness.dispose();
    }
  });

  it('rejects invalid Core Feature assembly before any ledger write', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentdev-core-official-err-'));
    try {
      const store = openJsonlThreadStore({ rootDir: root });
      await createOfficialThread(store, { threadId: 'thread-core-error' });
      const llm = new ScriptedLLM(finalOnly('never'));
      await expect(
        assembleThreadHost({
          store,
          threadId: 'thread-core-error',
          sessionId: 's0',
          generation: 1,
          features: [new ExampleFeature(), new ExampleFeature()],
          llm,
        }),
      ).rejects.toMatchObject({ code: 'feature_assembly_invalid' });
      await expect(
        assembleThreadHost({
          store,
          threadId: 'thread-core-error',
          sessionId: 's0',
          generation: 1,
          features: [new ExampleFeature(), new ExampleFeature()],
          llm,
        }),
      ).rejects.toBeInstanceOf(ThreadHostError);
      expect(await store.readCommittedPrefix('thread-core-error')).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
