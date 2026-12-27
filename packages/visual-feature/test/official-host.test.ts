/**
 * WO-07 官方运行包契约：@agentdevjs/visual-feature。
 *
 * 真实 VisualFeature 接入 ThreadHost；关闭 Python 探测与后台监控，避免依赖
 * 本机 Python/桌面环境。覆盖声明、CallStart 生命周期与映射状态恢复。
 */

import { afterEach, describe, expect, it } from 'vitest';
import { assembleThreadHost } from '@agentdevjs/core';
import { VisualFeature } from '@agentdevjs/visual-feature';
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

describe('official package: @agentdevjs/visual-feature', () => {
  it('assembles capture tools and CallStart hook with monitoring disabled', async () => {
    const harness = await createOfficialHarness({
      featureFactories: (root) => [
        new VisualFeature({
          workspaceDir: root,
          monitoring: { enabled: false },
          checkPythonEnv: false,
          enableWindowInfo: false,
        }),
      ],
      llm: scriptedLlm(finalOnly('visual host done')),
    });
    harnesses.push(harness);

    const declaration = harness.host.getDeclaration();
    const visual = declaration.features.find((feature) => feature.featureName === 'visual');
    expect(visual).toMatchObject({
      packageName: '@agentdevjs/visual-feature',
      packageVersion: expect.any(String),
      stateful: true,
      templateNames: ['capture'],
    });
    expect(visual?.tools).toEqual([
      'capture_and_understand_window',
      'capture_and_understand_window_advanced',
    ]);
    expect(visual?.hooks).toEqual([
      expect.objectContaining({ lifecycle: 'CallStart', kind: 'observe' }),
    ]);
    expect(declaration.tools).toEqual(
      expect.arrayContaining([
        'capture_and_understand_window',
        'capture_and_understand_window_advanced',
      ]),
    );

    const outcome = await harness.host.runCall('hello visual');
    expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
    expect(outcome.response).toBe('visual host done');
  });

  it('restores visual mode and incremental injection state across Runtime recovery', async () => {
    const feature1 = new VisualFeature({
      monitoring: { enabled: false },
      checkPythonEnv: false,
      enableWindowInfo: false,
    });
    const harness = await createOfficialHarness({
      features: [feature1],
      llm: scriptedLlm(finalOnly('visual first')),
    });
    harnesses.push(harness);
    feature1.restoreState({
      visualEnabled: true,
      injectionState: {
        isFirstInjection: false,
        lastInjectedWindows: [[
          'hwnd-1',
          { title: 'Editor', status: 'Normal', processPath: 'C:/editor.exe', isForeground: true },
        ]],
        lastInjectedAnalyses: [['hwnd-1', 'analysis-hash']],
        focusHistory: ['hwnd-1'],
        lastForegroundHwnd: 'hwnd-1',
      },
    });
    const captured = await harness.host.captureFeatureStates('visual-before-recovery');
    expect(captured).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ featureId: 'visual', status: 'live', version: expect.any(Number) }),
      ]),
    );
    await harness.host.dispose();

    const recovered = await stopAndRecoverThread(harness.store, {
      threadId: harness.threadId,
      sessionId: harness.sessionId,
      fromGeneration: 1,
    });
    expect(recovered.status).toBe('recovered');

    const feature2 = new VisualFeature({
      monitoring: { enabled: false },
      checkPythonEnv: false,
      enableWindowInfo: false,
    });
    const host2 = await assembleThreadHost({
      store: harness.store,
      threadId: harness.threadId,
      sessionId: harness.sessionId,
      generation: 2,
      features: [feature2],
      llm: scriptedLlm(finalOnly('visual second')),
      config: { name: 'visual-host', workspaceDir: harness.root, projectRoot: harness.root },
    });
    try {
      const restored = await host2.restoreFeatureStates('runtime-recovery');
      expect(restored).toEqual([
        expect.objectContaining({ featureId: 'visual', status: 'restored' }),
      ]);
      const snapshot = feature2.captureState() as {
        visualEnabled?: boolean;
        injectionState?: {
          lastInjectedWindows?: unknown[];
          lastInjectedAnalyses?: unknown[];
          focusHistory?: string[];
          lastForegroundHwnd?: string | null;
        };
      };
      expect(snapshot.visualEnabled).toBe(true);
      expect(snapshot.injectionState?.lastInjectedWindows).toHaveLength(1);
      expect(snapshot.injectionState?.lastInjectedAnalyses).toHaveLength(1);
      expect(snapshot.injectionState?.focusHistory).toEqual(['hwnd-1']);
      expect(snapshot.injectionState?.lastForegroundHwnd).toBe('hwnd-1');
      const outcome = await host2.runCall('after visual restore');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.response).toBe('visual second');
    } finally {
      await host2.dispose();
    }
  });
});
