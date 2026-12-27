/**
 * WO-07 官方运行包契约：@agentdevjs/audio-feedback-feature。
 *
 * 真实 AudioFeedbackFeature 接入 ThreadHost；关闭音频播放以避免依赖真实
 * 声卡/播放器进程，覆盖声明、CallFinish 生命周期、状态捕获与恢复。
 */

import { afterEach, describe, expect, it } from 'vitest';
import { assembleThreadHost } from '@agentdevjs/core';
import { AudioFeedbackFeature } from '@agentdevjs/audio-feedback-feature';
import {
  createOfficialHarness,
  finalOnly,
  scriptedLlm,
  stopAndRecoverThread,
} from '../../../test/official/helpers.js';

const harnesses: Array<{ dispose(): Promise<void> }> = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.dispose();
  }
});

describe('official package: @agentdevjs/audio-feedback-feature', () => {
  it('assembles manifest/hook declarations and runs a quiet call without requiring audio hardware', async () => {
    const harness = await createOfficialHarness({
      features: [new AudioFeedbackFeature()],
      featureConfigs: {
        'audio-feedback': { enabled: false, volume: 0.2 },
      },
      llm: scriptedLlm(finalOnly('audio host done')),
    });
    harnesses.push(harness);

    const declaration = harness.host.getDeclaration();
    const audio = declaration.features.find((feature) => feature.featureName === 'audio-feedback');
    expect(audio).toMatchObject({
      packageName: '@agentdevjs/audio-feedback-feature',
      packageVersion: expect.any(String),
      stateful: true,
      tools: [],
    });
    expect(audio?.hooks).toEqual([
      expect.objectContaining({ lifecycle: 'CallFinish', kind: 'observe' }),
    ]);
    expect(audio?.manifest?.settings.properties).toMatchObject({
      enabled: expect.objectContaining({ type: 'boolean' }),
      volume: expect.objectContaining({ type: 'number' }),
    });

    const outcome = await harness.host.runCall('quiet call');
    expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
    expect(outcome.response).toBe('audio host done');
    const feature = harness.host.getFeature<AudioFeedbackFeature>('audio-feedback');
    expect(feature?.getPlayCount()).toBe(0);
    expect(feature?.isEnabled()).toBe(false);
  });

  it('captures and restores Feature state across Runtime recovery with provenance', async () => {
    const feature1 = new AudioFeedbackFeature();
    const harness1 = await createOfficialHarness({
      features: [feature1],
      featureConfigs: { 'audio-feedback': { enabled: false, volume: 0.2 } },
      llm: scriptedLlm(finalOnly('first')),
    });
    harnesses.push(harness1);
    feature1.setVolume(0.85);
    feature1.setEnabled(true);
    const captured = await harness1.host.captureFeatureStates('audio-before-recovery');
    expect(captured).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ featureId: 'audio-feedback', status: 'live', version: expect.any(Number) }),
      ]),
    );
    await harness1.host.dispose();

    const recovered = await stopAndRecoverThread(harness1.store, {
      threadId: harness1.threadId,
      sessionId: harness1.sessionId,
      fromGeneration: 1,
    });
    expect(recovered.status).toBe('recovered');

    const feature2 = new AudioFeedbackFeature();
    const host2 = await assembleThreadHost({
      store: harness1.store,
      threadId: harness1.threadId,
      sessionId: harness1.sessionId,
      generation: 2,
      features: [feature2],
      llm: scriptedLlm(finalOnly('second')),
      featureConfigs: { 'audio-feedback': { enabled: false, volume: 0.2 } },
      config: { name: 'audio-host', workspaceDir: harness1.root, projectRoot: harness1.root },
    });
    try {
      const restored = await host2.restoreFeatureStates('runtime-recovery');
      expect(restored).toEqual([
        expect.objectContaining({
          featureId: 'audio-feedback',
          status: 'restored',
          version: expect.any(Number),
        }),
      ]);
      expect(feature2.isEnabled()).toBe(true);
      expect(feature2.captureState()).toMatchObject({ volume: 0.85, enabled: true });
      feature2.setEnabled(false);
      const outcome = await host2.runCall('after restore');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.response).toBe('second');
    } finally {
      await host2.dispose();
    }
  });
});
