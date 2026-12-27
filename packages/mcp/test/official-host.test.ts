/**
 * WO-07 官方运行包契约：@agentdevjs/mcp。
 *
 * MCPFeature 通过真实 stdio 客户端连接确定性本地 MCP server 替身，经
 * ThreadHost 装配、调用真实 MCP 工具并验证故障降级边界。
 */

import { afterEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { MCPFeature } from '@agentdevjs/mcp';
import {
  createOfficialHarness,
  lastToolMessage,
  parseToolMessage,
  scriptedLlm,
  toolThenFinal,
} from '../../../test/official/helpers.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, 'fixtures', 'deterministic-echo-server.mjs');

const harnesses: Array<{ dispose(): Promise<void> }> = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.dispose();
  }
});

describe('official package: @agentdevjs/mcp', () => {
  it('mounts a real stdio MCP tool into ThreadHost and calls it through the model/tool chain', async () => {
    const harness = await createOfficialHarness({
      features: [
        new MCPFeature({
          servers: {
            echo: {
              transport: 'stdio',
              command: process.execPath,
              args: [fixture],
            },
          },
        }),
      ],
      featureConfigs: {
        mcp: { scanAgentdevDir: false, enableGateway: false },
      },
      llm: scriptedLlm([
        ...toolThenFinal('mcp_echo_echo', { text: 'hello mcp' }, {
          callId: 'mcp-call',
          final: 'mcp done',
          onToolResult: (messages) => {
            const parsed = parseToolMessage(lastToolMessage(messages));
            expect(parsed.success).toBe(true);
            const payload = JSON.parse(String(parsed.result)) as {
              content?: string;
              server?: string;
              structuredContent?: { echo?: string };
            };
            expect(payload.content).toBe('echo:hello mcp');
            expect(payload.server).toBe('echo');
            expect(payload.structuredContent).toEqual({ echo: 'hello mcp' });
          },
        }),
      ]),
    });
    harnesses.push(harness);

    const declaration = harness.host.getDeclaration();
    const mcp = declaration.features.find((feature) => feature.featureName === 'mcp');
    expect(mcp).toMatchObject({
      packageName: '@agentdevjs/mcp',
      packageVersion: expect.any(String),
      stateful: false,
    });
    expect(mcp?.tools).toEqual(
      expect.arrayContaining(['mcp_echo_echo', 'mcp_echo_shutdown']),
    );
    expect(declaration.tools).toEqual(
      expect.arrayContaining(['mcp_echo_echo', 'mcp_echo_shutdown']),
    );

    const outcome = await harness.host.runCall('use mcp tool');
    expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
    expect(outcome.response).toBe('mcp done');
    const states = await harness.store.readToolOutcomes(harness.threadId);
    expect(states.calls).toEqual([
      expect.objectContaining({ toolName: 'mcp_echo_echo', status: 'delivered' }),
    ]);
  });

  it('reconnects a dropped real stdio MCP server and the host tool still executes after reconnect', async () => {
    const harness = await createOfficialHarness({
      features: [
        new MCPFeature({
          servers: {
            echo: {
              transport: 'stdio',
              command: process.execPath,
              args: [fixture],
            },
          },
        }),
      ],
      featureConfigs: {
        mcp: { scanAgentdevDir: false, enableGateway: false },
      },
      llm: scriptedLlm([
        ...toolThenFinal('mcp_echo_echo', { text: 'after reconnect' }, {
          callId: 'mcp-reconnect-call',
          final: 'reconnected tool done',
          onToolResult: (messages) => {
            const parsed = parseToolMessage(lastToolMessage(messages));
            expect(parsed.success).toBe(true);
            const payload = JSON.parse(String(parsed.result)) as { content?: string };
            expect(payload.content).toBe('echo:after reconnect');
          },
        }),
      ]),
    });
    harnesses.push(harness);
    const mcp = harness.host.getFeature<MCPFeature>('mcp');
    const manager = mcp?.getConnectionManager();
    expect(manager?.isConnected('echo')).toBe(true);

    const shutdown = await manager!.callTool('shutdown', 'echo', {});
    expect(shutdown.isError).not.toBe(true);

    const waitFor = async (predicate: () => boolean, timeoutMs: number): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return true;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return predicate();
    };
    expect(await waitFor(() => !manager!.isConnected('echo'), 4000)).toBe(true);
    expect(await waitFor(() => manager!.isConnected('echo'), 15000)).toBe(true);
    expect(manager!.getConnectionInfo('echo')).toMatchObject({ state: 'connected', toolCount: 0 });

    const outcome = await harness.host.runCall('call tool after reconnect');
    expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
    expect(outcome.response).toBe('reconnected tool done');
  }, 25000);

  it('degrades to zero tools when an external MCP server cannot start instead of corrupting the host', async () => {
    const harness = await createOfficialHarness({
      features: [
        new MCPFeature({
          servers: {
            broken: {
              transport: 'stdio',
              command: 'definitely-not-a-real-mcp-binary-agentdev',
              args: [],
            },
          },
        }),
      ],
      featureConfigs: {
        mcp: { scanAgentdevDir: false, enableGateway: false },
      },
      llm: scriptedLlm([
        () => ({ content: 'no mcp tools', stopReason: 'stop' }),
      ]),
    });
    harnesses.push(harness);
    const declaration = harness.host.getDeclaration();
    const mcp = declaration.features.find((feature) => feature.featureName === 'mcp');
    expect(mcp?.tools).toEqual([]);
    expect(harness.host.getCompositionRevision()).toBe(1);
    const outcome = await harness.host.runCall('still works');
    expect(outcome.status).toBe('completed');
    expect(outcome.response).toBe('no mcp tools');
  });
});
