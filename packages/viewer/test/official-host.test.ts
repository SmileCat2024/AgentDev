/**
 * WO-07 官方运行包契约：@agentdevjs/viewer。
 *
 * 真实 ViewerWorker HTTP + 只读调试 MCP 在回环地址启动，不打开浏览器、
 * 不接入 Claw UI；数据来自 ThreadHost 的公开装配声明。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ExampleFeature } from '@agentdevjs/core';
import { ViewerWorker } from '@agentdevjs/viewer';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import {
  createOfficialHarness,
  finalOnly,
  scriptedLlm,
} from '../../../test/official/helpers.js';

function getTestUdsPath(tag: string): string {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\agentdev-official-viewer-${tag}-${process.pid}-${Date.now()}`;
  }
  return `/tmp/agentdev-official-viewer-${tag}-${process.pid}-${Date.now()}.sock`;
}

function structuredToolPayload(result: unknown): unknown {
  const record = result as { structuredContent?: unknown; content?: Array<{ type?: string; text?: string }> };
  if (record?.structuredContent !== undefined) return record.structuredContent;
  const text = record?.content?.find((entry) => entry.type === 'text')?.text;
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const VIEWER_ENV_KEYS = ['AGENTDEV_VIEWER_ADDR', 'AGENTDEV_VIEWER_HTTP_BIND', 'PROTOCLAW_INTERNAL_TOKEN'] as const;
const savedViewerEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of VIEWER_ENV_KEYS) {
    savedViewerEnv[key] = process.env[key];
    delete process.env[key];
  }
});

describe('official package: @agentdevjs/viewer', () => {
  let worker: ViewerWorker | undefined;
  let client: Client | undefined;
  let harness: Awaited<ReturnType<typeof createOfficialHarness>> | undefined;

  afterEach(async () => {
    for (const key of VIEWER_ENV_KEYS) {
      if (savedViewerEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedViewerEnv[key];
    }
    try {
      await client?.close();
    } catch {
      // ignore
    }
    client = undefined;
    await worker?.stop();
    worker = undefined;
    await harness?.dispose();
    harness = undefined;
  });

  it('serves host-derived agent declaration through HTTP and the read-only debugger MCP', async () => {
    harness = await createOfficialHarness({
      withCompanion: false,
      features: [new ExampleFeature()],
      llm: scriptedLlm(finalOnly('viewer')),
      config: { name: 'viewer-host' },
    });
    const declaration = harness.host.getDeclaration();
    const hookInspector = {
      lifecycleOrder: Array.from(new Set(declaration.hooks.map((hook) => hook.lifecycle))),
      features: declaration.features.map((feature) => ({
        name: feature.featureName,
        enabled: true,
        status: 'enabled' as const,
        hookCount: feature.hooks.length,
        toolCount: feature.tools.length,
        enabledToolCount: feature.tools.length,
        source: feature.source ?? '',
        description: feature.description ?? '',
        tools: feature.tools.map((name) => ({
          name,
          description: '',
          enabled: true,
          renderCall: undefined,
          renderResult: undefined,
        })),
      })),
      hooks: declaration.hooks.map((hook, index) => ({
        lifecycle: hook.lifecycle,
        kind: hook.kind === 'guard' ? 'decision' as const : hook.kind === 'transform' ? 'transform' as const : 'observe' as const,
        entries: [
          {
            order: index + 1,
            featureName: hook.feature,
            methodName: hook.method,
            lifecycle: hook.lifecycle,
            kind: hook.kind === 'guard' ? 'decision' as const : hook.kind === 'transform' ? 'transform' as const : 'observe' as const,
            source: { file: featureSource(declaration, hook.feature), line: 1, column: 1, display: featureSource(declaration, hook.feature) },
            description: `${hook.feature}.${hook.method}`,
          },
        ],
      })),
    };

    worker = new ViewerWorker(0, false, getTestUdsPath('a'));
    await worker.start();
    const address = (worker as unknown as { server: { address(): { port: number } | string | null } }).server.address();
    if (!address || typeof address === 'string') throw new Error('expected TCP address');
    const port = address.port;

    worker.handleRegisterAgent({
      type: 'register-agent',
      agentId: 'official-host-agent',
      name: 'Official Host Agent',
      createdAt: Date.now(),
      projectRoot: harness.root,
      hookInspector,
    });

    const agentsResponse = await fetch(`http://127.0.0.1:${port}/api/agents`);
    expect(agentsResponse.ok).toBe(true);
    const agentsBody = (await agentsResponse.json()) as {
      agents: Array<{ id: string; connected?: boolean }>;
    };
    expect(agentsBody.agents).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'official-host-agent' })]),
    );

    client = new Client({ name: 'official-viewer-test', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${port}/mcp`),
    );
    await client.connect(transport);
    const listed = await client.listTools();
    expect(listed.tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(['list_agents', 'get_agent', 'get_hooks', 'query_logs']),
    );
    const agentResult = await client.callTool({
      name: 'get_agent',
      arguments: { agentId: 'official-host-agent' },
    });
    expect(structuredToolPayload(agentResult)).toMatchObject({
      resolvedAgentId: 'official-host-agent',
      agent: expect.objectContaining({ id: 'official-host-agent' }),
    });
    const hooksResult = await client.callTool({
      name: 'get_hooks',
      arguments: { agentId: 'official-host-agent' },
    });
    expect(structuredToolPayload(hooksResult)).toMatchObject({
      hooks: expect.objectContaining({
        hooks: expect.arrayContaining([
          expect.objectContaining({ lifecycle: 'CallStart' }),
        ]),
      }),
    });
    await client.close();
    client = undefined;
    void transport;

    // 错误边界：同一端口第二个 ViewerWorker 启动显式失败，原 worker 仍可用。
    const duplicate = new ViewerWorker(port, false, getTestUdsPath('b'));
    await expect(duplicate.start()).rejects.toThrow();
    const stillAlive = await fetch(`http://127.0.0.1:${port}/api/agents`);
    expect(stillAlive.ok).toBe(true);
  });
});

function featureSource(
  declaration: { readonly features: ReadonlyArray<{ readonly featureName: string; readonly source: string | null }> },
  featureName: string,
): string {
  return declaration.features.find((feature) => feature.featureName === featureName)?.source ?? '';
}
