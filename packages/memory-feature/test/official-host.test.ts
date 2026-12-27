/**
 * WO-07 官方运行包契约：@agentdevjs/memory-feature。
 *
 * 真实 MemoryFeature 在 ContextConstruct 钩子注入临时工作区文档；声明无状态，
 * 缺文件时降级而非中断调用。
 */

import { afterEach, describe, expect, it } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MemoryFeature } from '@agentdevjs/memory-feature';
import {
  createOfficialHarness,
  finalOnly,
  scriptedLlm,
} from '../../../test/official/helpers.js';

const harnesses: Array<{ dispose(): Promise<void> }> = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.dispose();
  }
});

describe('official package: @agentdevjs/memory-feature', () => {
  it('injects workspace documents through ContextConstruct and reports stateless restore', async () => {
    const harness = await createOfficialHarness({
      featureFactories: (root) => [new MemoryFeature({ workspaceDir: root })],
      llm: scriptedLlm(finalOnly('memory done')),
      systemMessage: 'HOST SYSTEM PROMPT',
    });
    harnesses.push(harness);
    await writeFile(join(harness.root, 'CLAUDE.md'), '# Project Memory\nremember-me', 'utf-8');

    const declaration = harness.host.getDeclaration();
    const memory = declaration.features.find((feature) => feature.featureName === 'memory');
    expect(memory).toMatchObject({
      packageName: '@agentdevjs/memory-feature',
      packageVersion: expect.any(String),
      stateful: false,
      tools: [],
    });
    expect(memory?.hooks).toEqual([
      expect.objectContaining({ lifecycle: 'ContextConstruct', kind: 'observe' }),
    ]);

    const outcome = await harness.host.runCall('hello memory');
    expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
    expect(outcome.response).toBe('memory done');
    const messages = harness.host.getMessages();
    const systemContents = messages
      .filter((message) => message.role === 'system')
      .map((message) => message.content);
    expect(systemContents[0]).toBe('HOST SYSTEM PROMPT');
    expect(systemContents.some((content) => content.includes('remember-me'))).toBe(true);
    expect(systemContents.some((content) => content.includes('# Project Memory'))).toBe(true);

    const restore = await harness.host.restoreFeatureStates('memory-stateless', {
      featureIds: ['memory'],
    });
    expect(restore).toEqual([
      expect.objectContaining({
        featureId: 'memory',
        status: 'skipped',
        reason: 'not_stateful',
      }),
    ]);
  });

  it('continues when configured documents are absent', async () => {
    const harness = await createOfficialHarness({
      featureFactories: (root) => [
        new MemoryFeature({ workspaceDir: root, documents: ['MISSING.md'] }),
      ],
      llm: scriptedLlm(finalOnly('no docs ok')),
    });
    harnesses.push(harness);
    const outcome = await harness.host.runCall('hello without docs');
    expect(outcome.status).toBe('completed');
    expect(outcome.response).toBe('no docs ok');
    expect(harness.host.getMessages().some((message) => message.role === 'system')).toBe(false);
  });
});
