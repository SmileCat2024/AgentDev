/**
 * WO-07 官方运行包契约：@agentdevjs/websearch-feature。
 *
 * 真实 WebSearchFeature 接入 ThreadHost；网页目标使用回环 HTTP 确定性替身，
 * 不访问公网，也不要求本机 crawl4ai MCP 服务在线。
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSearchFeature } from '@agentdevjs/websearch-feature';
import {
  createOfficialHarness,
  lastToolMessage,
  parseToolMessage,
  scriptedLlm,
  toolThenFinal,
} from '../../../test/official/helpers.js';

const servers: Server[] = [];
const harnesses: Array<{ dispose(): Promise<void> }> = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.dispose();
  }
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
});

async function startPageServer(): Promise<number> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<html><body><h1>deterministic web page</h1><p>official-websearch</p></body></html>');
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

describe('official package: @agentdevjs/websearch-feature', () => {
  it('assembles web_fetch and fetches a deterministic loopback page through the host tool chain', async () => {
    const port = await startPageServer();
    const harness = await createOfficialHarness({
      features: [new WebSearchFeature({ crawl4ai: false })],
      llm: scriptedLlm([
        ...toolThenFinal(
          'web_fetch',
          { url: `http://127.0.0.1:${port}/page` },
          {
            callId: 'web-1',
            final: 'fetched page',
            onToolResult: (messages) => {
              const envelope = parseToolMessage(lastToolMessage(messages));
              expect(envelope.success).toBe(true);
              expect(String(envelope.result)).toContain('deterministic web page');
              expect(String(envelope.result)).toContain('official-websearch');
            },
          },
        ),
      ]),
    });
    harnesses.push(harness);

    const declaration = harness.host.getDeclaration();
    const websearch = declaration.features.find((feature) => feature.featureName === 'websearch');
    expect(websearch).toMatchObject({
      packageName: '@agentdevjs/websearch-feature',
      packageVersion: expect.any(String),
      stateful: false,
      tools: ['web_fetch'],
    });
    expect(websearch?.templateNames).toEqual(expect.arrayContaining(['web-fetch', 'crawl4ai']));

    const outcome = await harness.host.runCall('fetch the page');
    expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
    expect(outcome.response).toBe('fetched page');
    const toolOutcomes = await harness.store.readToolOutcomes(harness.threadId);
    expect(toolOutcomes.calls).toEqual([
      expect.objectContaining({ toolName: 'web_fetch', status: 'delivered' }),
    ]);
  });

  it('returns a readable tool error string when the target is unreachable', async () => {
    const harness = await createOfficialHarness({
      features: [new WebSearchFeature({ crawl4ai: false })],
      llm: scriptedLlm([
        () => ({
          content: '',
          toolCalls: [{ id: 'web-fail', name: 'web_fetch', arguments: { url: 'http://127.0.0.1:1/unreachable' } }],
          stopReason: 'tool_calls',
        }),
        (messages) => {
          const envelope = parseToolMessage(lastToolMessage(messages));
          expect(String(envelope.result)).toMatch(/Error:/);
          return { content: 'unreachable handled', stopReason: 'stop' };
        },
      ]),
    });
    harnesses.push(harness);
    const outcome = await harness.host.runCall('fetch unreachable');
    expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
    expect(outcome.response).toBe('unreachable handled');
  });
});
