/**
 * WO-07 官方运行包契约：@agentdevjs/tts-feature。
 *
 * 真实 TTSFeature 的 StepFinish observe 钩子接入 ThreadHost；TTS 模型 API
 * 使用回环 HTTP 的 OpenAI 兼容确定性替身，且关闭自动播放以避免声卡依赖。
 */

import { afterEach, describe, expect, it } from 'vitest';
import { assembleThreadHost } from '@agentdevjs/core';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { TTSFeature } from '@agentdevjs/tts-feature';
import {
  createOfficialHarness,
  finalOnly,
  scriptedLlm,
  stopAndRecoverThread,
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

async function startTtsServer(options: { fail?: boolean } = {}): Promise<{ port: number; requestCount: () => number }> {
  let count = 0;
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || !request.url?.endsWith('/chat/completions')) {
      response.writeHead(404).end();
      return;
    }
    count += 1;
    for await (const _chunk of request) {
      // drain body
    }
    if (options.fail) {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'deterministic tts outage' } }));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        id: 'chatcmpl-tts',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: 'mimo-v2-tts',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: '',
              audio: { data: Buffer.from('deterministic-audio').toString('base64') },
            },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as AddressInfo).port, requestCount: () => count };
}

function ttsFeature(root: string, baseURL: string): TTSFeature {
  return new TTSFeature({
    api: {
      apiKey: 'deterministic-key',
      baseURL,
      model: 'mimo-v2-tts',
      voice: 'default_zh',
      format: 'mp3',
    },
    output: { autoPlay: false },
    triggers: { autoEnabled: true, minLength: 1, maxLength: 1000, onlyOnNonToolCalls: true },
    workspaceDir: root,
  });
}

describe('official package: @agentdevjs/tts-feature', () => {
  it('speaks on StepFinish through a deterministic TTS endpoint and captures/restores state', async () => {
    const { port, requestCount } = await startTtsServer();
    const feature1 = ttsFeature('', `http://127.0.0.1:${port}/v1`);
    const harness = await createOfficialHarness({
      features: [feature1],
      llm: scriptedLlm(finalOnly('official tts response text')),
    });
    harnesses.push(harness);

    const declaration = harness.host.getDeclaration();
    const tts = declaration.features.find((entry) => entry.featureName === 'tts');
    expect(tts).toMatchObject({
      packageName: '@agentdevjs/tts-feature',
      packageVersion: expect.any(String),
      stateful: true,
      tools: [],
    });
    expect(tts?.hooks).toEqual([
      expect.objectContaining({ lifecycle: 'StepFinish', kind: 'observe' }),
    ]);

    const outcome = await harness.host.runCall('speak please');
    expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
    expect(outcome.response).toBe('official tts response text');
    expect(requestCount()).toBe(1);
    expect(feature1.captureState()).toMatchObject({
      enabled: true,
      totalUtterances: 1,
      lastUtteranceId: expect.any(String),
    });
    const captured = await harness.host.captureFeatureStates('tts-after-call');
    expect(captured).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ featureId: 'tts', status: 'live', version: expect.any(Number) }),
      ]),
    );

    await harness.host.dispose();
    const recovered = await stopAndRecoverThread(harness.store, {
      threadId: harness.threadId,
      sessionId: harness.sessionId,
      fromGeneration: 1,
    });
    expect(recovered.status).toBe('recovered');

    const feature2 = ttsFeature(harness.root, `http://127.0.0.1:${port}/v1`);
    const host2 = await assembleThreadHost({
      store: harness.store,
      threadId: harness.threadId,
      sessionId: harness.sessionId,
      generation: 2,
      features: [feature2],
      llm: scriptedLlm(finalOnly('never')),
      config: { name: 'tts-host', workspaceDir: harness.root, projectRoot: harness.root },
    });
    try {
      const restored = await host2.restoreFeatureStates('runtime-recovery');
      expect(restored).toEqual([
        expect.objectContaining({ featureId: 'tts', status: 'restored' }),
      ]);
      expect(feature2.captureState()).toMatchObject({ totalUtterances: 1 });
    } finally {
      await host2.dispose();
    }
  });

  it('does not fail the call when the TTS provider returns an HTTP error', async () => {
    const { port, requestCount } = await startTtsServer({ fail: true });
    const feature = ttsFeature('', `http://127.0.0.1:${port}/v1`);
    const harness = await createOfficialHarness({
      features: [feature],
      llm: scriptedLlm(finalOnly('tts failure tolerated')),
    });
    harnesses.push(harness);
    const outcome = await harness.host.runCall('speak failure');
    expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
    expect(outcome.response).toBe('tts failure tolerated');
    expect(requestCount()).toBe(1);
    expect(feature.captureState()).toMatchObject({ totalUtterances: 0 });
  });
});
