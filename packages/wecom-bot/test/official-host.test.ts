/**
 * WO-07 官方运行包契约：@agentdevjs/wecom-bot。
 *
 * 外部企业微信平台以 CallStart metadata 载荷 + 宿主 onCall 桥接作为确定性
 * 替身，不连接真实企业微信网关，不使用真实凭据。
 */

import { afterEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { WecomBot } from '@agentdevjs/wecom-bot';
import {
  createOfficialHarness,
  scriptedLlm,
} from '../../../test/official/helpers.js';

const harnesses: Array<{ dispose(): Promise<void> }> = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.dispose();
  }
});

describe('official package: @agentdevjs/wecom-bot', () => {
  it('bridges a deterministic WeCom turn through CallStart metadata injection and facade.onCall', async () => {
    const harness = await createOfficialHarness({
      featureFactories: (root) => [
        new WecomBot({
          botId: 'test-wecom-bot',
          secret: 'test-wecom-secret',
          configPath: join(root, 'missing-wecom-config.json'),
        }),
      ],
      llm: scriptedLlm([
        () => ({ content: 'wecom reply', stopReason: 'stop' }),
        () => ({ content: 'plain reply', stopReason: 'stop' }),
      ]),
    });
    harnesses.push(harness);

    const declaration = harness.host.getDeclaration();
    const wecom = declaration.features.find((feature) => feature.featureName === 'wecom-bot');
    expect(wecom).toMatchObject({
      packageName: '@agentdevjs/wecom-bot',
      packageVersion: expect.any(String),
      stateful: false,
    });
    expect(wecom?.tools).toContain('upload_attachment');
    expect(wecom?.hooks).toEqual([
      expect.objectContaining({ lifecycle: 'CallStart', kind: 'observe' }),
    ]);

    const facade = harness.host.getAgentFacade();
    const response = await facade.onCall('hello from wecom', undefined, undefined, {
      'wecom-bot': {
        senderId: 'wecom-chat-1',
        isGroup: false,
        fromUserId: 'wecom-user-1',
      },
    });
    expect(response).toBe('wecom reply');
    const systemMessages = harness.host.getMessages().filter((message) => message.role === 'system');
    expect(systemMessages).toHaveLength(1);
    expect(systemMessages[0]?.content).toContain('企业微信');
    expect(systemMessages[0]?.content).toContain('wecom-user-1');

    const second = await facade.onCall('plain host input');
    expect(second).toBe('plain reply');
    expect(harness.host.getMessages().filter((message) => message.role === 'system')).toHaveLength(1);
  });

  it('fails explicitly when gateway credentials are absent', async () => {
    const harness = await createOfficialHarness({
      features: [],
      featureFactories: (root) => [
        new WecomBot({ botId: '', secret: '', configPath: join(root, 'missing.json') }),
      ],
      llm: scriptedLlm([]),
    });
    harnesses.push(harness);
    const feature = harness.host.getFeature<WecomBot>('wecom-bot');
    await expect(feature!.startGateway(harness.host.getAgentFacade())).rejects.toThrow(/缺少 botId 或 secret/);
  });
});
