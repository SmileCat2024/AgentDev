/**
 * WO-07 官方运行包契约：@agentdevjs/rokid-bot。
 *
 * 外部 Rokid Bridge 以 CallStart metadata 载荷 + 宿主 onCall 桥接作为确定性
 * 替身，不连接真实 WebSocket 服务，不使用真实配对凭据。
 */

import { afterEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { RokidBot } from '@agentdevjs/rokid-bot';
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

describe('official package: @agentdevjs/rokid-bot', () => {
  it('bridges a deterministic Rokid turn through CallStart metadata injection and facade.onCall', async () => {
    const harness = await createOfficialHarness({
      featureFactories: (root) => [
        new RokidBot({
          linkCode: 'test-link-code',
          linkSecret: 'test-link-secret',
          configPath: join(root, 'missing-rokid-config.json'),
        }),
      ],
      llm: scriptedLlm([
        () => ({ content: 'rokid reply', stopReason: 'stop' }),
        () => ({ content: 'plain reply', stopReason: 'stop' }),
      ]),
    });
    harnesses.push(harness);

    const declaration = harness.host.getDeclaration();
    const rokid = declaration.features.find((feature) => feature.featureName === 'rokid-bot');
    expect(rokid).toMatchObject({
      packageName: '@agentdevjs/rokid-bot',
      packageVersion: expect.any(String),
      stateful: false,
    });
    expect(rokid?.tools).toEqual(
      expect.arrayContaining(['take_photo', 'take_navigation', 'control_calendar', 'notify_agent_off']),
    );
    expect(rokid?.hooks).toEqual([
      expect.objectContaining({ lifecycle: 'CallStart', kind: 'observe' }),
    ]);

    const facade = harness.host.getAgentFacade();
    const response = await facade.onCall('hello from rokid', undefined, undefined, {
      'rokid-bot': {
        senderId: 'rokid-device-1',
        requestId: 'rokid-req-1',
      },
    });
    expect(response).toBe('rokid reply');
    const systemMessages = harness.host.getMessages().filter((message) => message.role === 'system');
    expect(systemMessages).toHaveLength(1);
    expect(systemMessages[0]?.content).toContain('Rokid');
    expect(systemMessages[0]?.content).toContain('rokid-device-1');

    const second = await facade.onCall('plain host input');
    expect(second).toBe('plain reply');
    expect(harness.host.getMessages().filter((message) => message.role === 'system')).toHaveLength(1);
  });

  it('fails explicitly when gateway credentials are absent', async () => {
    const harness = await createOfficialHarness({
      features: [],
      featureFactories: (root) => [
        new RokidBot({ linkCode: '', linkSecret: '', configPath: join(root, 'missing.json') }),
      ],
      llm: scriptedLlm([]),
    });
    harnesses.push(harness);
    const feature = harness.host.getFeature<RokidBot>('rokid-bot');
    await expect(feature!.startGateway(harness.host.getAgentFacade())).rejects.toThrow(/缺少 linkCode 或 linkSecret/);
  });
});
