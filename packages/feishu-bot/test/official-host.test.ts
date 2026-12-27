/**
 * WO-07 官方运行包契约：@agentdevjs/feishu-bot。
 *
 * 外部飞书平台以 CallStart metadata 载荷 + 宿主 onCall 桥接作为确定性替身，
 * 不连接真实飞书、不需要真实凭据。缺凭据的网关启动作为显式错误边界测试。
 */

import { afterEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { FeishuBot } from '@agentdevjs/feishu-bot';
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

describe('official package: @agentdevjs/feishu-bot', () => {
  it('bridges a deterministic Feishu turn through CallStart metadata injection and facade.onCall', async () => {
    const harness = await createOfficialHarness({
      featureFactories: (root) => [
        new FeishuBot({
          appId: 'test-app-id',
          appSecret: 'test-secret',
          configPath: join(root, 'missing-feishu-config.json'),
        }),
      ],
      llm: scriptedLlm([
        () => ({ content: 'feishu reply', stopReason: 'stop' }),
        () => ({ content: 'plain reply', stopReason: 'stop' }),
      ]),
    });
    harnesses.push(harness);

    const declaration = harness.host.getDeclaration();
    const feishu = declaration.features.find((feature) => feature.featureName === 'feishu-bot');
    expect(feishu).toMatchObject({
      packageName: '@agentdevjs/feishu-bot',
      packageVersion: expect.any(String),
      stateful: false,
    });
    expect(feishu?.tools).toContain('upload_attachment');
    expect(feishu?.hooks).toEqual([
      expect.objectContaining({ lifecycle: 'CallStart', kind: 'observe' }),
    ]);

    const facade = harness.host.getAgentFacade();
    const response = await facade.onCall('hello from feishu', undefined, undefined, {
      'feishu-bot': {
        senderId: 'ou_user',
        chatId: 'oc_chat_test',
        messageId: 'om_1',
        receiveIdType: 'open_id',
        isGroup: false,
      },
    });
    expect(response).toBe('feishu reply');
    const systemMessages = harness.host.getMessages().filter((message) => message.role === 'system');
    expect(systemMessages).toHaveLength(1);
    expect(systemMessages[0]?.content).toContain('飞书');
    expect(systemMessages[0]?.content).toContain('oc_chat_test');

    const second = await facade.onCall('plain host input');
    expect(second).toBe('plain reply');
    expect(harness.host.getMessages().filter((message) => message.role === 'system')).toHaveLength(1);
  });

  it('fails explicitly when gateway credentials are absent', async () => {
    const harness = await createOfficialHarness({
      features: [],
      featureFactories: (root) => [
        new FeishuBot({ appId: '', appSecret: '', configPath: join(root, 'missing.json') }),
      ],
      llm: scriptedLlm([]),
    });
    harnesses.push(harness);
    const feature = harness.host.getFeature<FeishuBot>('feishu-bot');
    await expect(feature!.startGateway(harness.host.getAgentFacade())).rejects.toThrow(/缺少 appId 或 appSecret/);
  });
});
