/**
 * WO-07 官方运行包契约：@agentdevjs/weixin-bot。
 *
 * 外部微信平台以 CallStart metadata 载荷 + 宿主 onCall 桥接作为确定性替身，
 * 不启动真实 iLink 登录/轮询网关，不使用真实 token。
 */

import { afterEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { WeixinBot } from '@agentdevjs/weixin-bot';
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

describe('official package: @agentdevjs/weixin-bot', () => {
  it('bridges a deterministic Weixin turn through CallStart metadata injection and facade.onCall', async () => {
    const harness = await createOfficialHarness({
      featureFactories: (root) => [
        new WeixinBot({
          botToken: 'test-weixin-token',
          configPath: join(root, 'missing-weixin-config.json'),
          autoShowQrcode: false,
        }),
      ],
      llm: scriptedLlm([
        () => ({ content: 'weixin reply', stopReason: 'stop' }),
        () => ({ content: 'plain reply', stopReason: 'stop' }),
      ]),
    });
    harnesses.push(harness);

    const declaration = harness.host.getDeclaration();
    const weixin = declaration.features.find((feature) => feature.featureName === 'weixin-bot');
    expect(weixin).toMatchObject({
      packageName: '@agentdevjs/weixin-bot',
      packageVersion: expect.any(String),
      stateful: false,
    });
    expect(weixin?.tools).toContain('upload_attachment');
    expect(weixin?.hooks).toEqual([
      expect.objectContaining({ lifecycle: 'CallStart', kind: 'observe' }),
    ]);

    const facade = harness.host.getAgentFacade();
    const response = await facade.onCall('hello from weixin', undefined, undefined, {
      'weixin-bot': {
        senderId: 'wx-user-1',
        contextToken: 'ctx-token-1',
      },
    });
    expect(response).toBe('weixin reply');
    const systemMessages = harness.host.getMessages().filter((message) => message.role === 'system');
    expect(systemMessages).toHaveLength(1);
    expect(systemMessages[0]?.content).toContain('微信');
    expect(systemMessages[0]?.content).toContain('wx-user-1');

    const second = await facade.onCall('plain host input');
    expect(second).toBe('plain reply');
    expect(harness.host.getMessages().filter((message) => message.role === 'system')).toHaveLength(1);
  });
});
