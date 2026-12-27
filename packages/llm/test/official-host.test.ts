/**
 * WO-07 官方运行包契约：@agentdevjs/llm。
 *
 * 使用真实 LLM 适配器包，外部网络平台仅以确定性 fetch 替身响应
 * Anthropic wire 协议；验证 ThreadHost 的模型请求/决策链路与失败边界。
 */

import { afterEach, describe, expect, it } from 'vitest';
import { ExampleFeature, projectDecisions } from '@agentdevjs/core';
import { createAnthropicLLM } from '@agentdevjs/llm';
import { createOfficialHarness } from '../../../test/official/helpers.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('official package: @agentdevjs/llm', () => {
  it('drives a real Anthropic adapter through ThreadHost with a deterministic wire stand-in', async () => {
    const requests: Array<{ url: string; body: Record<string, unknown>; headers: Headers }> = [];
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      requests.push({ url, body, headers });
      return Response.json({
        content: [{ type: 'text', text: 'anthropic host reply' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 6, output_tokens: 3 },
      });
    };

    const llm = createAnthropicLLM({
      apiKey: 'test-key',
      model: 'claude-host-test',
      baseUrl: 'https://mock.anthropic.local',
      maxRetries: 0,
    });
    const harness = await createOfficialHarness({
      withCompanion: false,
      features: [new ExampleFeature()],
      llm,
      systemMessage: 'thread host system prompt',
    });

    try {
      const outcome = await harness.host.runCall('hello adapter', {
        llmOptions: { noStream: true },
      });
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.response).toBe('anthropic host reply');
      expect(requests).toHaveLength(1);
      const request = requests[0];
      expect(request.url).toContain('/messages');
      expect(request.headers.get('x-api-key')).toBe('test-key');
      expect(request.body).toMatchObject({ model: 'claude-host-test' });
      expect(Array.isArray(request.body.system)).toBe(true);
      expect(JSON.stringify(request.body.system)).toContain('thread host system prompt');
      expect(Array.isArray(request.body.messages)).toBe(true);
      expect(JSON.stringify(request.body.messages)).toContain('hello adapter');
      const tools = request.body.tools as Array<{ name?: string }>;
      expect(tools.map((tool) => tool.name)).toContain('example_tool');

      const decisions = projectDecisions(await harness.store.readCommittedPrefix(harness.threadId));
      expect(decisions.decisions).toHaveLength(1);
      expect(decisions.decisions[0]).toMatchObject({
        sessionId: 's0',
        generation: 1,
        compositionRevision: 1,
      });
    } finally {
      await harness.dispose();
    }
  });

  it('surfaces an adapter HTTP failure as model_request_failed without fabricating a decision', async () => {
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls += 1;
      return Response.json(
        { error: { type: 'authentication_error', message: 'invalid api key' } },
        { status: 401 },
      );
    };
    const llm = createAnthropicLLM({
      apiKey: 'bad-key',
      model: 'claude-host-test',
      baseUrl: 'https://mock.anthropic.local',
      maxRetries: 0,
    });
    const harness = await createOfficialHarness({
      withCompanion: false,
      features: [new ExampleFeature()],
      llm,
    });
    try {
      const outcome = await harness.host.runCall('will fail', {
        llmOptions: { noStream: true },
      });
      expect(outcome.status).toBe('error');
      expect(outcome.reason).toBe('model_request_failed');
      expect(fetchCalls).toBe(1);
      const prefix = await harness.store.readCommittedPrefix(harness.threadId);
      expect(prefix.some((fact) => fact.kind === 'decision.recorded')).toBe(false);
    } finally {
      await harness.dispose();
    }
  });
});
