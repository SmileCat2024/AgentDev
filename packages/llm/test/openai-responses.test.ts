import { describe, it, expect } from 'vitest';
import { compileContextForOpenAIResponses, OpenAIResponsesLLM } from '../src/openai-responses.js';
import { parseRetryAfter } from '@agentdevjs/core';
import type { Message, Tool } from '@agentdevjs/core';

const tools: Tool[] = [
  {
    name: 'weather',
    description: 'Get weather',
    parameters: {
      type: 'object',
      properties: {
        city: { type: 'string' },
      },
      required: ['city'],
    },
    async execute() {
      return {};
    },
  },
];

describe('OpenAI Responses compilation', () => {
  it('should compile a simple conversation', () => {
    const messages: Message[] = [
      { role: 'system', content: '你是一个助手。' },
      { role: 'user', content: '上海天气如何？' },
    ];

    const compiled = compileContextForOpenAIResponses(messages, tools, { modelName: 'gpt-5.5', maxTokens: 512 });

    expect(compiled.model).toBe('gpt-5.5');
    expect(Array.isArray(compiled.input)).toBe(true);
    expect(compiled.input).toHaveLength(2);
    expect(compiled.tools).toHaveLength(1);
    expect(compiled.max_output_tokens).toBe(512);
  });

  it('should compile tool calls and assistant history without replaying local reasoning', () => {
    const messages: Message[] = [
      { role: 'user', content: '查天气' },
      {
        role: 'assistant',
        content: '我先查一下。',
        reasoning: '要调用天气工具。',
        toolCalls: [{ id: 'tool_1', name: 'weather', arguments: { city: 'Shanghai' } }],
      },
      { role: 'tool', content: '{"success":true,"result":"18°C"}', toolCallId: 'tool_1' },
    ];

    const compiled = compileContextForOpenAIResponses(messages, tools, { modelName: 'gpt-5.5' });

    const functionCallOutput = compiled.input.find((item) => item.type === 'function_call_output');
    const functionCall = compiled.input.find((item) => item.type === 'function_call');

    expect(functionCallOutput).toBeDefined();
    expect(functionCallOutput.call_id).toBe('tool_1');
    expect(compiled.input.some((item) => item.type === 'reasoning')).toBe(false);
    expect(functionCall).toBeDefined();
    expect(functionCall.call_id).toBe('tool_1');
    expect('id' in functionCall).toBe(false);
    expect('status' in functionCall).toBe(false);
  });

  it('should not replay synthetic reasoning items on the standard profile', () => {
    const compiled = compileContextForOpenAIResponses(
      [
        { role: 'user', content: 'First turn' },
        {
          role: 'assistant',
          content: 'First answer',
          reasoning: 'Local reasoning summary',
          thinkingBlocks: [
            { signature: 'rs_abc123', thinking: 'Local thinking block' },
            { signature: 'rs_def456', thinking: 'Another thinking block' },
          ],
        },
        { role: 'user', content: 'Second turn' },
      ],
      [],
      { modelName: 'gpt-5.6' },
    );

    expect(compiled.input.some((item) => item.type === 'reasoning')).toBe(false);
    expect(JSON.stringify(compiled.input)).not.toContain('reasoning-0');
    expect(compiled.input[1]).toEqual({
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'First answer', annotations: [] }],
    });
    expect('id' in compiled.input[1]).toBe(false);
  });

  it('should not invent output item ids for assistant text history', () => {
    const messages: Message[] = [
      { role: 'user', content: '你好，你是谁' },
      { role: 'assistant', content: '你好，我是一个 AI 助手。' },
      { role: 'user', content: '你是什么模型' },
    ];

    const compiled = compileContextForOpenAIResponses(messages, tools, { modelName: 'gpt-5.5' });
    const assistantMessage = compiled.input.find((item) => item.type === 'message' && item.role === 'assistant');

    expect(assistantMessage).toBeDefined();
    expect('id' in assistantMessage).toBe(false);
    expect('status' in assistantMessage).toBe(false);
  });

  it('should compile the strict ChatGPT Codex Responses contract', () => {
    const messages: Message[] = [
      { role: 'system', content: 'Primary identity' },
      { role: 'system', content: 'Feature reminder', source: 'handoff-seed' },
      { role: 'user', content: 'Hello' },
    ];

    const compiled = compileContextForOpenAIResponses(messages, tools, {
      modelName: 'gpt-5.6-sol',
      maxTokens: 400_000,
      responsesProfile: 'codex',
      providerOptions: {
        instructions: 'must not override runtime instructions',
        store: true,
        input: [],
        service_tier: 'priority',
      },
    });

    expect(compiled.instructions).toBe('Primary identity');
    expect(compiled.store).toBe(false);
    expect(compiled.max_output_tokens).toBeUndefined();
    expect(compiled.input).toHaveLength(2);
    expect(compiled.input[0].role).toBe('user');
    expect(compiled.input[0].content[0].text).toBe('Feature reminder');
    expect(compiled.input[1].role).toBe('user');
    expect(compiled.tool_choice).toBe('auto');
    expect(compiled.parallel_tool_calls).toBe(true);
    expect(compiled.service_tier).toBe('priority');
  });

  it('preserves Codex service tier only when explicitly selected', () => {
    const fast = compileContextForOpenAIResponses(
      [{ role: 'user', content: 'Hello' }],
      [],
      { modelName: 'gpt-6-luna', responsesProfile: 'codex', providerOptions: { service_tier: 'priority' } },
    );
    expect(fast.service_tier).toBe('priority');

    const standard = compileContextForOpenAIResponses(
      [{ role: 'user', content: 'Hello' }],
      [],
      { modelName: 'gpt-6-luna', responsesProfile: 'codex' },
    );
    expect(standard.service_tier).toBeUndefined();
  });

  it('should provide non-empty Codex instructions when no system message exists', () => {
    const compiled = compileContextForOpenAIResponses(
      [{ role: 'user', content: 'Hello' }],
      [],
      { modelName: 'gpt-5.6-sol', responsesProfile: 'codex' },
    );

    expect(compiled.instructions).toBeTruthy();
    expect(compiled.store).toBe(false);
    expect(compiled.input).toHaveLength(1);
  });

  it('should replay untagged runtime system reminders as Codex user input', () => {
    const compiled = compileContextForOpenAIResponses(
      [
        { role: 'system', content: 'Primary identity' },
        { role: 'user', content: 'Start the task' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'tool_1', name: 'weather', arguments: { city: 'Shanghai' } }],
        },
        { role: 'tool', content: '{"success":true}', toolCallId: 'tool_1' },
        { role: 'system', content: 'Runtime reminder without source metadata' },
      ],
      tools,
      { modelName: 'gpt-5.6-sol', responsesProfile: 'codex' },
    );

    expect(compiled.instructions).toBe('Primary identity');
    expect(compiled.input.at(-1)).toEqual({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'Runtime reminder without source metadata' }],
    });
    expect(compiled.input.some((item) => item.type === 'message' && item.role === 'system')).toBe(false);
  });

  it('should replay Codex assistant history without output-only reasoning fields', () => {
    const compiled = compileContextForOpenAIResponses(
      [
        { role: 'user', content: 'First turn' },
        {
          role: 'assistant',
          content: 'First answer',
          reasoning: 'Local reasoning summary',
          thinkingBlocks: [{ signature: 'reasoning-item-id', thinking: 'Local thinking block' }],
        },
        { role: 'user', content: 'Second turn' },
      ],
      [],
      { modelName: 'gpt-5.6-sol', responsesProfile: 'codex' },
    );

    expect(compiled.input).toHaveLength(3);
    expect(compiled.input.some((item) => item.type === 'reasoning')).toBe(false);
    expect(compiled.input[1]).toEqual({
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'First answer' }],
    });
    expect(JSON.stringify(compiled.input)).not.toContain('status');
    expect(JSON.stringify(compiled.input)).not.toContain('annotations');
  });

  it('should omit a Codex assistant turn that contains only local reasoning summaries', () => {
    const compiled = compileContextForOpenAIResponses(
      [
        { role: 'user', content: 'First turn' },
        { role: 'assistant', content: '', reasoning: 'Local-only summary' },
        { role: 'user', content: 'Second turn' },
      ],
      [],
      { modelName: 'gpt-5.6-sol', responsesProfile: 'codex' },
    );

    expect(compiled.input).toHaveLength(2);
    expect(compiled.input.map((item) => item.role)).toEqual(['user', 'user']);
  });

  it('should preserve the standard Responses request shape by default', () => {
    const compiled = compileContextForOpenAIResponses(
      [{ role: 'system', content: 'Standard system message' }, { role: 'user', content: 'Hello' }],
      [],
      { modelName: 'gpt-5.6' },
    );

    expect(compiled.instructions).toBeUndefined();
    expect(compiled.store).toBeUndefined();
    expect(compiled.input[0].role).toBe('system');
  });
});

describe('parseRetryAfter', () => {
  it('should accept plain SDK header objects case-insensitively', () => {
    expect(parseRetryAfter({ 'retry-after': '2' })).toBe(2000);
    expect(parseRetryAfter({ 'Retry-After': '3' })).toBe(3000);
  });
});

describe('OpenAIResponsesLLM fallback', () => {
  it('removes SDK Content-Length before forwarding a custom-header request', async () => {
    const originalFetch = globalThis.fetch;
    let forwardedHeaders: Headers | null = null;
    globalThis.fetch = async (_input, init) => {
      forwardedHeaders = new Headers(init?.headers);
      return new Response('{}', { status: 200 });
    };

    try {
      const llm = new OpenAIResponsesLLM(
        'test-api-key',
        'gpt-5.6-sol',
        'https://example.com/backend-api/codex',
        undefined,
        undefined,
        undefined,
        undefined,
        [{ key: 'ChatGPT-Account-ID', value: 'acct-test', valueMode: 'static' }],
        false,
        'codex',
      );

      await (llm as any).client.fetch('https://example.com/backend-api/codex/responses', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': '2',
        },
        body: '{}',
      });

      expect(forwardedHeaders?.get('content-length')).toBeNull();
      expect(forwardedHeaders?.get('chatgpt-account-id')).toBe('acct-test');
      expect(forwardedHeaders?.get('content-type')).toBe('application/json');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('sends Codex routing hint as a header derived from the final wire request', async () => {
    const originalFetch = globalThis.fetch;
    const seen: Array<{ headers: Headers; body: Record<string, unknown> }> = [];
    globalThis.fetch = async (_input, init) => {
      seen.push({ headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
      return new Response(
        'data: {"type":"response.created","response":{"id":"resp_test","object":"response","created_at":0,"status":"in_progress","model":"gpt-6-luna","output":[]}}\n\n'
          + 'data: {"type":"response.output_text.delta","delta":"OK"}\n\n'
          + 'data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    };

    try {
      const llm = new OpenAIResponsesLLM(
        'test-api-key',
        'gpt-6-luna',
        'https://example.com/backend-api/codex',
        undefined,
        undefined,
        undefined,
        { service_tier: 'priority' },
        [{ key: 'X-Codex-Routing-Hint', value: 'model=stale;tier=fast', valueMode: 'static' }],
        false,
        'codex',
      );
      await llm.chat([{ role: 'user', content: 'Reply OK' }], []);

      expect(seen).toHaveLength(1);
      expect(seen[0].headers.get('x-codex-routing-hint')).toBe('model=gpt-6-luna;tier=priority');
      expect(seen[0].body).toMatchObject({ model: 'gpt-6-luna', service_tier: 'priority' });
      expect(seen[0].body).not.toHaveProperty('metadata');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('should preserve streamed text when Codex sends a sparse completed snapshot', async () => {
    const llm = new OpenAIResponsesLLM(
      'test-api-key',
      'gpt-5.6-sol',
      'https://example.com/backend-api/codex',
      400_000,
      undefined,
      undefined,
      undefined,
      false,
      'codex',
    );

    (llm as any).client.responses.stream = () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'response.output_text.delta', delta: 'OK' };
        yield {
          type: 'response.completed',
          response: {
            status: 'completed',
            output: [],
            usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
          },
        };
      },
    });

    const result = await llm.chat(
      [{ role: 'system', content: 'Probe' }, { role: 'user', content: 'Reply OK' }],
      [],
    );

    expect(result.content).toBe('OK');
    expect(result.usage?.totalTokens).toBe(3);
  });

  it('should fall back to non-streaming on empty stream', async () => {
    const llm = new OpenAIResponsesLLM('test-api-key', 'gpt-5.5', 'https://example.com/v1');
    let streamCalls = 0;
    let createCalls = 0;

    (llm as any).client.responses.stream = () => {
      streamCalls += 1;
      return {
        [Symbol.asyncIterator]() {
          return {
            next() {
              return Promise.reject(new Error('request ended without sending any events'));
            },
          };
        },
      };
    };

    (llm as any).client.responses.create = async () => {
      createCalls += 1;
      return {
        object: 'response',
        output_text: 'fallback ok',
        output: [
          {
            type: 'message',
            content: [
              {
                type: 'output_text',
                text: 'fallback ok',
              },
            ],
          },
        ],
        status: 'completed',
        usage: {
          input_tokens: 1,
          output_tokens: 2,
          total_tokens: 3,
        },
      };
    };

    const result = await llm.chat([{ role: 'user', content: 'hi' }], []);

    expect(result.content).toBe('fallback ok');
    expect(streamCalls).toBe(1);
    expect(createCalls).toBe(1);
  });
});
