import { describe, it, expect, afterEach } from 'vitest';
import { gunzipSync } from 'node:zlib';
import { createAnthropicLLM } from '../src/anthropic.js';
import { createOpenAILLM } from '../src/openai.js';
import { createOpenAIResponsesLLM } from '../src/openai-responses.js';
import { compressRequestBody } from '../src/request-compression.js';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const LARGE_TEXT = 'hello world '.repeat(10000); // ~120 KB > threshold

function decodeBody(init: RequestInit | undefined): { compressed: boolean; text: string } {
  const headers = new Headers(init?.headers);
  const compressed = headers.get('content-encoding') === 'gzip';
  const raw = init?.body instanceof Uint8Array ? Buffer.from(init.body) : Buffer.from(String(init?.body));
  return { compressed, text: (compressed ? gunzipSync(raw) : raw).toString('utf8') };
}

describe('request body compression', () => {
  it('compresses only when gzip is configured', async () => {
    const body = JSON.stringify({ message: 'hello' });
    expect(await compressRequestBody(body, undefined)).toBeNull();
    const compressed = await compressRequestBody(body, 'gzip');
    expect(compressed).not.toBeNull();
    expect(gunzipSync(Buffer.from(compressed!)).toString('utf8')).toBe(body);
  });

  it('gzip-compresses Anthropic request bodies when enabled and leaves requests unchanged without the option', async () => {
    const seen: Array<{ compressed: boolean; body: Record<string, unknown> }> = [];
    globalThis.fetch = async (_url, init) => {
      const { compressed, text } = decodeBody(init);
      seen.push({ compressed, body: JSON.parse(text) });
      return Response.json({
        content: [{ type: 'text', text: 'OK' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    };
    const compressedLlm = createAnthropicLLM({
      provider: 'anthropic',
      model: 'claude-test',
      apiKey: 'test',
      baseUrl: 'https://example.com',
      requestCompression: 'gzip',
    });
    const plainLlm = createAnthropicLLM({
      provider: 'anthropic',
      model: 'claude-test',
      apiKey: 'test',
      baseUrl: 'https://example.com',
    });
    await compressedLlm.chat([{ role: 'user', content: LARGE_TEXT }], [], { noStream: true });
    await compressedLlm.chat([{ role: 'user', content: 'hi' }], [], { noStream: true });
    await plainLlm.chat([{ role: 'user', content: LARGE_TEXT }], [], { noStream: true });
    expect(seen).toHaveLength(3);
    expect(seen[0].compressed).toBe(true);
    expect(seen[0].body.messages).toEqual([{ role: 'user', content: LARGE_TEXT }]);
    expect(seen[1].compressed).toBe(true);
    expect(seen[1].body.messages).toEqual([{ role: 'user', content: 'hi' }]);
    expect(seen[2].compressed).toBe(false);
    expect(seen[2].body.messages).toEqual([{ role: 'user', content: LARGE_TEXT }]);
  });

  it('gzip-compresses OpenAI chat request bodies when enabled', async () => {
    const seen: Array<{ compressed: boolean; contentType: string | null; contentLength: string | null; body: Record<string, unknown> }> = [];
    globalThis.fetch = async (_input, init) => {
      const headers = new Headers(init?.headers);
      const { compressed, text } = decodeBody(init);
      seen.push({
        compressed,
        contentType: headers.get('content-type'),
        contentLength: headers.get('content-length'),
        body: JSON.parse(text),
      });
      const frames = [
        { id: 'x', object: 'chat.completion.chunk', created: 1, model: 'gpt-test', choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: null }] },
        { id: 'x', object: 'chat.completion.chunk', created: 1, model: 'gpt-test', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ].map((frame) => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + 'data: [DONE]\n\n';
      return new Response(frames, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    const llm = createOpenAILLM({
      apiKey: 'test',
      model: 'gpt-test',
      baseUrl: 'https://example.com/v1',
      requestCompression: 'gzip',
    });
    const result = await llm.chat([{ role: 'user', content: LARGE_TEXT }], []);
    expect(result.content).toBe('OK');
    expect(seen).toHaveLength(1);
    expect(seen[0].compressed).toBe(true);
    expect(seen[0].contentType).toBe('application/json');
    expect(seen[0].contentLength).toBeNull();
    expect(seen[0].body.messages).toEqual([{ role: 'user', content: LARGE_TEXT }]);
  });

  it('gzip-compresses OpenAI Responses request bodies when enabled', async () => {
    const seen: Array<{ compressed: boolean; body: Record<string, unknown> }> = [];
    globalThis.fetch = async (_input, init) => {
      const { compressed, text } = decodeBody(init);
      seen.push({ compressed, body: JSON.parse(text) });
      const sse = 'data: {"type":"response.created","response":{"id":"resp_test","object":"response","created_at":0,"status":"in_progress","model":"gpt-test","output":[]}}\n\n'
        + 'data: {"type":"response.output_text.delta","delta":"OK"}\n\n'
        + 'data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n';
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    const llm = createOpenAIResponsesLLM({
      provider: 'openai',
      apiKey: 'test',
      model: 'gpt-test',
      baseUrl: 'https://example.com/v1',
      apiSurface: 'responses',
      requestCompression: 'gzip',
    });
    await llm.chat([{ role: 'user', content: LARGE_TEXT }], []);
    expect(seen).toHaveLength(1);
    expect(seen[0].compressed).toBe(true);
    expect(JSON.stringify(seen[0].body)).toContain(LARGE_TEXT);
  });
});
