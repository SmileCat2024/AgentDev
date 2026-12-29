/**
 * ThreadHost 工具模板 / 观测窄查询：工具快照、模板资源、Hook/HookInspector 与 Overview。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CoreLifecycle,
  assembleThreadHost,
  openJsonlThreadStore,
  type AgentFeature,
  type HookDeclarations,
  type LLMClient,
  type LLMResponse,
  type Message,
  type PackageInfo,
  type Tool,
} from '../../src/index.js';
import { createTool } from '../../src/core/tool.js';
import { createThread } from './wo08-helpers.js';

const roots: string[] = [];

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-host-queries-'));
  roots.push(root);
  return root;
}

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const finalLlm: LLMClient = {
  modelName: 'query-model',
  chat: async (): Promise<LLMResponse> => ({
    content: 'ok',
    stopReason: 'stop',
    usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
  }),
};

class QueryProbeFeature implements AgentFeature {
  readonly name = 'query-probe';
  readonly description = 'query probe feature';
  readonly source: string;
  readonly packageRoot: string;
  static hooks: HookDeclarations = {
    observeStart: { lifecycle: CoreLifecycle.CallStart, kind: 'observe' },
  };

  constructor(packageRoot: string) {
    this.packageRoot = packageRoot;
    this.source = `${packageRoot}/dist/index.js`;
  }

  observeStart(): void {
    // no-op
  }

  getPackageInfo(): PackageInfo {
    return { name: '@agentdevjs/query-probe', version: '1.2.3', root: this.packageRoot };
  }

  getTemplateNames(): string[] {
    return ['probe-tool', 'missing-template'];
  }

  getTools(): Tool[] {
    return [
      createTool({
        name: 'probe_tool',
        description: 'probe tool for narrow queries',
        parameters: { type: 'object', properties: { value: { type: 'string' } } },
        render: { call: 'probe-tool', result: { call: () => '', result: () => '' } },
        executionMode: 'normal',
        parallelizable: true,
        rewritable: true,
        timeout: { defaultMs: 1000, maxMs: 5000 },
        execute: async () => ({ ok: true }),
      }),
    ];
  }

  captureState(): unknown {
    return {};
  }

  restoreState(): void {
    // no-op
  }
}

describe('ThreadHost narrow queries', () => {
  it('returns serializable tool, template, hook and overview snapshots', async () => {
    const root = await freshRoot();
    const packageRoot = join(root, 'query-probe-pkg');
    await mkdir(join(packageRoot, 'dist', 'templates'), { recursive: true });
    await writeFile(join(packageRoot, 'dist', 'templates', 'probe-tool.render.js'), 'export default {};\n');
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-queries';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });
    const feature = new QueryProbeFeature(packageRoot);
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [feature],
      llm: finalLlm,
      config: { name: 'queries-host' },
    });
    try {
      const outcome = await host.runCall('hello');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');

      const tools = host.getToolSnapshot();
      const probeTool = tools.find((tool) => tool.name === 'probe_tool');
      expect(probeTool).toMatchObject({
        name: 'probe_tool',
        description: 'probe tool for narrow queries',
        executionMode: 'normal',
        parallelizable: true,
        rewritable: true,
        source: 'query-probe',
        state: 'enabled',
        enabled: true,
        render: {
          call: 'probe-tool',
          result: '__inline__',
        },
      });
      expect(probeTool?.parameters).toEqual({ type: 'object', properties: { value: { type: 'string' } } });
      expect(probeTool?.timeout).toEqual({ defaultMs: 1000, maxMs: 5000 });
      expect('execute' in (probeTool as unknown as Record<string, unknown>)).toBe(false);

      const templates = host.getTemplateSnapshot();
      expect(templates.resourceRoots.length).toBe(1);
      expect(templates.entries['probe-tool']).toEqual({
        root: 0,
        rel: 'dist/templates/probe-tool.render.js',
      });
      expect(templates.entries['missing-template']).toBeUndefined();

      const hooks = host.getHookSnapshot();
      const callStart = hooks.find((group) => group.lifecycle === CoreLifecycle.CallStart);
      expect(callStart?.entries.some((entry) => entry.featureName === 'query-probe' && entry.methodName === 'observeStart')).toBe(true);

      const inspector = host.getHookInspectorSnapshot();
      expect(inspector.lifecycleOrder).toContain(CoreLifecycle.CallStart);
      const inspectorFeature = inspector.features.find((item) => item.name === 'query-probe');
      expect(inspectorFeature).toMatchObject({
        name: 'query-probe',
        hookCount: 1,
        toolCount: 1,
        enabledToolCount: 1,
        tools: [expect.objectContaining({ name: 'probe_tool', state: 'enabled' })],
      });

      expect(host.getObservationScope()).toEqual({
        threadId,
        sessionId: 's0',
        generation: 1,
      });
      const overview = host.getOverviewSnapshot();
      expect(overview.context.messageCount).toBeGreaterThan(0);
      expect(overview.context.toolCallCount).toBe(0);
      expect(overview.usageStats.totalRequests).toBe(1);
      expect(overview.modelName).toBe('query-model');
      expect((overview.runtime as { runtimeInstanceId?: string } | undefined)?.runtimeInstanceId)
        .toBe(`${threadId}:s0:1`);
      expect(overview.updatedAt).toEqual(expect.any(Number));
      const messages: Message[] = host.getMessages();
      expect(messages.length).toBeGreaterThan(0);
    } finally {
      await host.dispose();
    }
  });
});
