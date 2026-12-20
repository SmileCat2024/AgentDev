import { describe, it, expect, afterEach, vi } from 'vitest';
import { OpenAILLM } from '../src/openai.js';
import { OpenAIResponsesLLM } from '../src/openai-responses.js';
import { createAnthropicLLM } from '../src/anthropic.js';

/**
 * 请求计时（LLMRequestTiming）：
 * - 三个适配器在请求发出 / 首个有效片段 / 完成三个时刻打点
 * - 首片段类型决定速度口径（thinking vs content / tool_calling）
 * - 非流式响应没有首片段时刻
 */

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function expectOrdering(timing: {
  requestStartedAt: number;
  firstTokenAt?: number;
  completedAt: number;
} | undefined): void {
  expect(timing).toBeDefined();
  expect(typeof timing!.requestStartedAt).toBe('number');
  expect(typeof timing!.completedAt).toBe('number');
  expect(timing!.completedAt).toBeGreaterThanOrEqual(timing!.requestStartedAt);
  if (timing!.firstTokenAt !== undefined) {
    expect(timing!.firstTokenAt).toBeGreaterThanOrEqual(timing!.requestStartedAt);
    expect(timing!.firstTokenAt).toBeLessThanOrEqual(timing!.completedAt);
  }
}

// ========== OpenAI Chat Completions ==========

describe('请求计时：OpenAI Chat Completions', () => {
  function makeChunk(fields: Record<string, unknown>) {
    return { id: 'x', object: 'chat.completion.chunk', ...fields };
  }

  function makeLLM() {
    const llm = new OpenAILLM('test-key', 'deepseek-v4-flash', 'https://mock.local/v1');
    return llm;
  }

  it('流式：首个增量是思考内容时首片段类型为 thinking', async () => {
    const llm = makeLLM();
    (llm as any).client.chat.completions.create = async () => ({
      async *[Symbol.asyncIterator]() {
        yield makeChunk({ choices: [{ index: 0, delta: { reasoning_content: '思考' }, finish_reason: null }] });
        yield makeChunk({ choices: [{ index: 0, delta: { content: '正文' }, finish_reason: null }] });
        yield makeChunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
      },
    });

    const result = await llm.chat([{ role: 'user', content: 'hi' }], []);

    expectOrdering(result.timing);
    expect(result.timing!.firstTokenAt).toBeDefined();
    expect(result.timing!.firstTokenKind).toBe('thinking');
  });

  it('流式：首个增量是正文时首片段类型为 content', async () => {
    const llm = makeLLM();
    (llm as any).client.chat.completions.create = async () => ({
      async *[Symbol.asyncIterator]() {
        yield makeChunk({ choices: [{ index: 0, delta: { content: 'Hello' }, finish_reason: null }] });
        yield makeChunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
      },
    });

    const result = await llm.chat([{ role: 'user', content: 'hi' }], []);

    expectOrdering(result.timing);
    expect(result.timing!.firstTokenKind).toBe('content');
  });

  it('流式：首个增量只有工具调用时首片段类型为 tool_calling', async () => {
    const llm = makeLLM();
    (llm as any).client.chat.completions.create = async () => ({
      async *[Symbol.asyncIterator]() {
        yield makeChunk({
          choices: [{
            index: 0,
            delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'ls', arguments: '{}' } }] },
            finish_reason: null,
          }],
        });
        yield makeChunk({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
      },
    });

    const result = await llm.chat([{ role: 'user', content: 'list' }], []);

    expectOrdering(result.timing);
    expect(result.timing!.firstTokenKind).toBe('tool_calling');
  });

  it('过渡 chunk 同包带思考尾巴与正文开头：首片段类型仍按思考记', async () => {
    const llm = makeLLM();
    (llm as any).client.chat.completions.create = async () => ({
      async *[Symbol.asyncIterator]() {
        yield makeChunk({ choices: [{ index: 0, delta: { reasoning_content: '思考', content: '正文' }, finish_reason: null }] });
        yield makeChunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
      },
    });

    const result = await llm.chat([{ role: 'user', content: 'hi' }], []);

    expect(result.content).toBe('正文');
    expect(result.timing!.firstTokenKind).toBe('thinking');
  });

  it('空流以外没有有效增量：不产生首片段时刻', async () => {
    const llm = makeLLM();
    (llm as any).client.chat.completions.create = async () => ({
      async *[Symbol.asyncIterator]() {
        yield makeChunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
      },
    });

    const result = await llm.chat([{ role: 'user', content: 'hi' }], []);

    expectOrdering(result.timing);
    expect(result.timing!.firstTokenAt).toBeUndefined();
    expect(result.timing!.firstTokenKind).toBeUndefined();
  });

  it('流式分段：段内间隔小归同一段，间隔超过阈值开启新段并记录首段边界与字符', async () => {
    const llm = makeLLM();
    let now = 1000;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      (llm as any).client.chat.completions.create = async () => ({
        async *[Symbol.asyncIterator]() {
          now = 1010;
          yield makeChunk({ choices: [{ index: 0, delta: { content: 'abcd' }, finish_reason: null }] });
          now = 1012;
          yield makeChunk({ choices: [{ index: 0, delta: { content: 'ef' }, finish_reason: null }] });
          now = 1600;
          yield makeChunk({ choices: [{ index: 0, delta: { content: 'ghij' }, finish_reason: null }] });
          now = 1900;
          yield makeChunk({ choices: [{ index: 0, delta: { content: 'kl' }, finish_reason: null }] });
          now = 1950;
          yield makeChunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
        },
      });

      const result = await llm.chat([{ role: 'user', content: 'hi' }], []);

      expect(result.timing!.firstTokenAt).toBe(1010);
      expect(result.timing!.streamSegments).toBe(3);
      expect(result.timing!.firstSegmentEndAt).toBe(1012);
      expect(result.timing!.firstSegmentChars).toBe(6);
      expect(result.timing!.streamChars).toBe(12);
    } finally {
      spy.mockRestore();
    }
  });

  it('流式分段：只有一段时不记录首段边界', async () => {
    const llm = makeLLM();
    let now = 1000;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      (llm as any).client.chat.completions.create = async () => ({
        async *[Symbol.asyncIterator]() {
          now = 1010;
          yield makeChunk({ choices: [{ index: 0, delta: { content: 'ab' }, finish_reason: null }] });
          now = 1020;
          yield makeChunk({ choices: [{ index: 0, delta: { content: 'cd' }, finish_reason: null }] });
          now = 1030;
          yield makeChunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
        },
      });

      const result = await llm.chat([{ role: 'user', content: 'hi' }], []);

      expect(result.timing!.streamSegments).toBe(1);
      expect(result.timing!.firstSegmentEndAt).toBeUndefined();
      expect(result.timing!.streamChars).toBe(4);
    } finally {
      spy.mockRestore();
    }
  });
});

// ========== OpenAI Responses ==========

describe('请求计时：OpenAI Responses', () => {
  function makeLLM() {
    return new OpenAIResponsesLLM('test-api-key', 'gpt-5.6-sol', 'https://example.com/v1');
  }

  it('流式：首个增量是正文时首片段类型为 content', async () => {
    const llm = makeLLM();
    (llm as any).client.responses.stream = () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'response.created', response: { status: 'in_progress' } };
        yield { type: 'response.output_text.delta', delta: 'OK' };
        yield {
          type: 'response.completed',
          response: { status: 'completed', output: [], usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } },
        };
      },
    });

    const result = await llm.chat([{ role: 'user', content: 'Reply OK' }], []);

    expectOrdering(result.timing);
    expect(result.timing!.firstTokenAt).toBeDefined();
    expect(result.timing!.firstTokenKind).toBe('content');
  });

  it('流式：首个增量是推理摘要时首片段类型为 thinking', async () => {
    const llm = makeLLM();
    (llm as any).client.responses.stream = () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'response.reasoning_summary_text.delta', delta: '思考' };
        yield { type: 'response.output_text.delta', delta: '正文' };
        yield {
          type: 'response.completed',
          response: { status: 'completed', output: [], usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } },
        };
      },
    });

    const result = await llm.chat([{ role: 'user', content: 'hi' }], []);

    expectOrdering(result.timing);
    expect(result.timing!.firstTokenKind).toBe('thinking');
  });

  it('流式：首个增量是工具参数时首片段类型为 tool_calling', async () => {
    const llm = makeLLM();
    (llm as any).client.responses.stream = () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'response.output_item.added', item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'ls', arguments: '' } };
        yield { type: 'response.function_call_arguments.delta', delta: '{}' };
        yield {
          type: 'response.completed',
          response: {
            status: 'completed',
            output: [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'ls', arguments: '{}' }],
            usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
          },
        };
      },
    });

    const result = await llm.chat([{ role: 'user', content: 'list' }], []);

    expectOrdering(result.timing);
    expect(result.timing!.firstTokenKind).toBe('tool_calling');
  });

  it('流式分段：只按增量事件计字符，间隔超过阈值开启新段', async () => {
    const llm = makeLLM();
    let now = 1000;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      (llm as any).client.responses.stream = () => ({
        async *[Symbol.asyncIterator]() {
          yield { type: 'response.created', response: { status: 'in_progress' } };
          now = 1100;
          yield { type: 'response.output_text.delta', delta: 'abcd' };
          now = 1102;
          yield { type: 'response.output_text.delta', delta: 'ef' };
          now = 1700;
          yield { type: 'response.output_text.delta', delta: 'gh' };
          now = 1800;
          yield {
            type: 'response.completed',
            response: { status: 'completed', output: [], usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 } },
          };
        },
      });

      const result = await llm.chat([{ role: 'user', content: 'hi' }], []);

      expect(result.timing!.streamSegments).toBe(2);
      expect(result.timing!.firstSegmentEndAt).toBe(1102);
      expect(result.timing!.firstSegmentChars).toBe(6);
      expect(result.timing!.streamChars).toBe(8);
    } finally {
      spy.mockRestore();
    }
  });

  it('空流回退非流式：不产生首片段时刻', async () => {
    const llm = makeLLM();
    (llm as any).client.responses.stream = () => ({
      [Symbol.asyncIterator]() {
        return {
          next() {
            return Promise.reject(new Error('request ended without sending any events'));
          },
        };
      },
    });
    (llm as any).client.responses.create = async () => ({
      object: 'response',
      output_text: 'fallback ok',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'fallback ok' }] }],
      status: 'completed',
      usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
    });

    const result = await llm.chat([{ role: 'user', content: 'hi' }], []);

    expectOrdering(result.timing);
    expect(result.timing!.firstTokenAt).toBeUndefined();
    expect(result.timing!.firstTokenKind).toBeUndefined();
  });
});

// ========== Anthropic Messages ==========

describe('请求计时：Anthropic Messages', () => {
  function sseFrame(event: Record<string, unknown>): string {
    return `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`;
  }

  function stubSSE(events: Array<Record<string, unknown>>): void {
    const encoder = new TextEncoder();
    globalThis.fetch = async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const event of events) {
            controller.enqueue(encoder.encode(sseFrame(event)));
          }
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
  }

  function makeLLM() {
    return createAnthropicLLM({
      provider: 'anthropic',
      model: 'claude-test',
      apiKey: 'test',
      baseUrl: 'https://example.com',
    });
  }

  it('流式：首个增量是思考时首片段类型为 thinking', async () => {
    stubSSE([
      { type: 'message_start', message: { usage: { input_tokens: 3, output_tokens: 0 } } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '思考' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '正文' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
      { type: 'message_stop' },
    ]);

    const result = await makeLLM().chat([{ role: 'user', content: 'hi' }], []);

    expectOrdering(result.timing);
    expect(result.timing!.firstTokenAt).toBeDefined();
    expect(result.timing!.firstTokenKind).toBe('thinking');
  });

  it('流式：首个增量是正文时首片段类型为 content', async () => {
    stubSSE([
      { type: 'message_start', message: { usage: { input_tokens: 3, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '正文' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
      { type: 'message_stop' },
    ]);

    const result = await makeLLM().chat([{ role: 'user', content: 'hi' }], []);

    expectOrdering(result.timing);
    expect(result.timing!.firstTokenKind).toBe('content');
  });

  it('流式分段：按事件到达间隔分段并记录首段边界与生成字符（思考 + 正文）', async () => {
    const encoder = new TextEncoder();
    let now = 1000;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const frames: Array<{ at: number; frame: string }> = [
      { at: 1001, frame: sseFrame({ type: 'message_start', message: { usage: { input_tokens: 3, output_tokens: 0 } } }) },
      { at: 1010, frame: sseFrame({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '思考' } }) },
      { at: 1012, frame: sseFrame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '正文' } }) },
      { at: 1600, frame: sseFrame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '结尾' } }) },
      { at: 1700, frame: sseFrame({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } }) },
      { at: 1701, frame: sseFrame({ type: 'message_stop' }) },
    ];
    let index = 0;
    // 用逐个 read() 返回的假 reader 精确控制每个事件的到达时刻（ReadableStream 会预取下一帧，时刻会错位）
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: {
        getReader() {
          return {
            async read() {
              const item = frames[index++];
              if (!item) return { done: true, value: undefined };
              now = item.at;
              return { done: false, value: encoder.encode(item.frame) };
            },
            async cancel() {},
          };
        },
      },
    }) as unknown as Response;
    try {
      const result = await makeLLM().chat([{ role: 'user', content: 'hi' }], []);

      expect(result.timing!.streamSegments).toBe(2);
      expect(result.timing!.firstSegmentEndAt).toBe(1012);
      expect(result.timing!.firstSegmentChars).toBe(4); // '思考' + '正文'
      expect(result.timing!.streamChars).toBe(6); // + '结尾'
    } finally {
      spy.mockRestore();
    }
  });

  it('非流式（noStream）：没有首片段时刻', async () => {
    globalThis.fetch = async () => Response.json({
      content: [{ type: 'text', text: 'OK' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    });

    const result = await makeLLM().chat([{ role: 'user', content: 'hi' }], [], { noStream: true } as any);

    expectOrdering(result.timing);
    expect(result.timing!.firstTokenAt).toBeUndefined();
    expect(result.timing!.firstTokenKind).toBeUndefined();
  });
});
