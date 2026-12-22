import { describe, it, expect } from 'vitest';
import { compileContextForAnthropic } from '../src/anthropic.js';
import { compileChatMessages } from '../src/openai.js';
import { compileContextForOpenAIResponses } from '../src/openai-responses.js';
import { resolveExplicitImageUrl, resolveImageUrl } from '../src/image-resolver.js';
import type { ImageInput, Message } from '@agentdevjs/core';

const URL_IMAGE: ImageInput = {
  url: 'https://claw.example.com/advclaw/model-api/v1/media/' + 'a'.repeat(64),
  mediaType: 'image/png',
  source: 'user.png',
};

const BASE64_IMAGE: ImageInput = {
  base64: 'iVBORw0KGgo=',
  mediaType: 'image/png',
  source: 'inline.png',
};

const TOOL_CALL = {
  id: 'call_img',
  name: 'read_image',
  arguments: {},
};

function conversation(images: ImageInput[]): Message[] {
  return [
    { role: 'user', content: 'see this', images },
    { role: 'assistant', content: 'reading it', toolCalls: [TOOL_CALL] },
    {
      role: 'tool',
      content: JSON.stringify({ success: true, result: 'ok' }),
      toolCallId: 'call_img',
      images,
    },
  ];
}

describe('resolveExplicitImageUrl', () => {
  it('accepts only explicit http(s) urls', () => {
    expect(resolveExplicitImageUrl(URL_IMAGE)).toBe(URL_IMAGE.url);
    expect(resolveExplicitImageUrl({ url: 'http://host/media/x' })).toBe('http://host/media/x');
    expect(resolveExplicitImageUrl({ url: 'file:///tmp/a.png' })).toBeNull();
    expect(resolveExplicitImageUrl({ url: 'data:image/png;base64,AAAA' })).toBeNull();
    expect(resolveExplicitImageUrl({ url: 'javascript:alert(1)' })).toBeNull();
    expect(resolveExplicitImageUrl({ url: '/relative/path.png' })).toBeNull();
    expect(resolveExplicitImageUrl({ source: 'https://host/a.png' })).toBeNull();
  });

  it('prefers an explicit url over inline data for URL fields', () => {
    expect(resolveImageUrl({ ...BASE64_IMAGE, url: URL_IMAGE.url })).toBe(URL_IMAGE.url);
    expect(resolveImageUrl(BASE64_IMAGE)).toBe('data:image/png;base64,iVBORw0KGgo=');
  });
});

describe('Anthropic compilation of explicit image urls', () => {
  it('emits url source blocks for user images', () => {
    const compiled = compileContextForAnthropic(
      [{ role: 'user', content: 'see this', images: [URL_IMAGE] }],
      [],
      true,
    );
    const content = compiled.messages[0].content as any[];
    expect(content).toContainEqual({ type: 'image', source: { type: 'url', url: URL_IMAGE.url } });
  });

  it('emits url source blocks inside tool_result content', () => {
    const compiled = compileContextForAnthropic(conversation([URL_IMAGE]), [], true);
    const blocks = compiled.messages.flatMap((m: any) => Array.isArray(m.content) ? m.content : []);
    const toolResult = blocks.find((block: any) => block.type === 'tool_result');
    expect(toolResult.content).toContainEqual({ type: 'image', source: { type: 'url', url: URL_IMAGE.url } });
  });

  it('keeps base64 and non-vision behavior unchanged', () => {
    const vision = compileContextForAnthropic(conversation([BASE64_IMAGE]), [], true);
    const blocks = vision.messages.flatMap((m: any) => Array.isArray(m.content) ? m.content : []);
    const toolResult = blocks.find((block: any) => block.type === 'tool_result');
    expect(toolResult.content).toContainEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: BASE64_IMAGE.base64 },
    });
    const noVision = compileContextForAnthropic(
      [{ role: 'user', content: 'see this', images: [URL_IMAGE] }],
      [],
      false,
    );
    expect(JSON.stringify(noVision.messages)).toContain('【Image】user.png');
    expect(JSON.stringify(noVision.messages)).not.toContain(URL_IMAGE.url);
  });
});

describe('OpenAI Chat compilation of explicit image urls', () => {
  it('uses the url for user and tool images', () => {
    const compiled = compileChatMessages(conversation([URL_IMAGE]), true);
    const userParts = compiled[0].content as any[];
    expect(userParts).toContainEqual({ type: 'image_url', image_url: { url: URL_IMAGE.url } });
    const toolImageMessage = compiled.find((m: any) => m.role === 'user' && Array.isArray(m.content)
      && String(m.content[0]?.text || '').includes('Tool image result'));
    expect(toolImageMessage.content).toContainEqual({ type: 'image_url', image_url: { url: URL_IMAGE.url } });
  });

  it('keeps base64 data uris and non-vision placeholders', () => {
    const vision = compileChatMessages([{ role: 'user', content: 'x', images: [BASE64_IMAGE] }], true);
    expect(vision[0].content).toContainEqual({
      type: 'image_url',
      image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' },
    });
    const noVision = compileChatMessages([{ role: 'user', content: 'x', images: [URL_IMAGE] }], false);
    expect(JSON.stringify(noVision)).toContain('【Image】user.png');
    expect(JSON.stringify(noVision)).not.toContain(URL_IMAGE.url);
  });

  it('does not treat the descriptive source as an image url', () => {
    const vision = compileChatMessages([{ role: 'user', content: 'x', images: [{ source: 'https://not-an-image-url.example/x.png' }] }], true);
    const parts = vision[0].content as any[];
    expect(parts.some((part) => part.type === 'image_url')).toBe(false);
  });
});

describe('OpenAI Responses compilation of explicit image urls', () => {
  it('uses input_image urls for user and tool images', () => {
    const compiled = compileContextForOpenAIResponses(conversation([URL_IMAGE]), [], { visionEnabled: true });
    const items = compiled.input as any[];
    expect(items[0].content).toContainEqual({ type: 'input_image', image_url: URL_IMAGE.url, detail: 'auto' });
    const toolImageMessage = items.find((item: any) => item.type === 'message'
      && Array.isArray(item.content)
      && String(item.content[0]?.text || '').includes('Tool image result'));
    expect(toolImageMessage.content).toContainEqual({ type: 'input_image', image_url: URL_IMAGE.url, detail: 'auto' });
  });

  it('keeps base64 data uris and non-vision placeholders', () => {
    const vision = compileContextForOpenAIResponses(
      [{ role: 'user', content: 'x', images: [BASE64_IMAGE] }],
      [],
      { visionEnabled: true },
    );
    expect((vision.input as any[])[0].content).toContainEqual({
      type: 'input_image',
      image_url: 'data:image/png;base64,iVBORw0KGgo=',
      detail: 'auto',
    });
    const noVision = compileContextForOpenAIResponses(
      [{ role: 'user', content: 'x', images: [URL_IMAGE] }],
      [],
      { visionEnabled: false },
    );
    expect(JSON.stringify(noVision.input)).toContain('【Image】user.png');
    expect(JSON.stringify(noVision.input)).not.toContain(URL_IMAGE.url);
  });

  it('does not treat the descriptive source as an image url', () => {
    const vision = compileContextForOpenAIResponses(
      [{ role: 'user', content: 'x', images: [{ source: 'https://not-an-image-url.example/x.png' }] }],
      [],
      { visionEnabled: true },
    );
    const parts = (vision.input as any[])[0].content;
    expect(parts.some((part) => part.type === 'input_image')).toBe(false);
  });
});
