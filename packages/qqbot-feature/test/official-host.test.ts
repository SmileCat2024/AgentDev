/**
 * WO-07 官方运行包契约：@agentdevjs/qqbot-feature。
 *
 * 外部 QQ 平台以 CallStart metadata 载荷 + 宿主 onCall 桥接作为确定性替身，
 * 不连接真实 QQ 网关，不使用真实凭据。
 */

import { afterEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { QQBotFeature } from '@agentdevjs/qqbot-feature';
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

describe('official package: @agentdevjs/qqbot-feature', () => {
  it('bridges a deterministic QQ turn through CallStart metadata injection and facade.onCall', async () => {
    const harness = await createOfficialHarness({
      featureFactories: (root) => [
        new QQBotFeature({
          appId: 'test-qq-app',
          clientSecret: 'test-qq-secret',
          configPath: join(root, 'missing-qq-config.json'),
        }),
      ],
      llm: scriptedLlm([
        () => ({ content: 'qq reply', stopReason: 'stop' }),
        () => ({ content: 'plain reply', stopReason: 'stop' }),
      ]),
    });
    harnesses.push(harness);

    const declaration = harness.host.getDeclaration();
    const qqbot = declaration.features.find((feature) => feature.featureName === 'qqbot');
    expect(qqbot).toMatchObject({
      packageName: '@agentdevjs/qqbot-feature',
      packageVersion: expect.any(String),
      stateful: false,
    });
    expect(qqbot?.tools).toContain('upload_attachment');
    expect(qqbot?.hooks).toEqual([
      expect.objectContaining({ lifecycle: 'CallStart', kind: 'observe' }),
    ]);

    const facade = harness.host.getAgentFacade();
    const response = await facade.onCall('hello from qq', undefined, undefined, {
      qqbot: {
        appId: 'test-qq-app',
        senderId: 'qq-user-openid',
        senderName: 'QQ Tester',
        chatType: 'c2c',
        eventType: 'C2C_MESSAGE_CREATE',
        messageId: 'qq-msg-1',
        attachments: [],
      },
    });
    expect(response).toBe('qq reply');
    const systemMessages = harness.host.getMessages().filter((message) => message.role === 'system');
    expect(systemMessages).toHaveLength(1);
    expect(systemMessages[0]?.content).toContain('QQ');
    expect(systemMessages[0]?.content).toContain('qq-user-openid');
    expect(systemMessages[0]?.content).toContain('QQ Tester');

    const second = await facade.onCall('plain host input');
    expect(second).toBe('plain reply');
    expect(harness.host.getMessages().filter((message) => message.role === 'system')).toHaveLength(1);
  });

  it('fails explicitly when gateway credentials are absent', async () => {
    const harness = await createOfficialHarness({
      features: [],
      featureFactories: (root) => [
        new QQBotFeature({ appId: '', clientSecret: '', configPath: join(root, 'missing.json') }),
      ],
      llm: scriptedLlm([]),
    });
    harnesses.push(harness);
    const feature = harness.host.getFeature<QQBotFeature>('qqbot');
    await expect(feature!.startGateway(harness.host.getAgentFacade())).rejects.toThrow(/凭据未配置/);
  });
});
