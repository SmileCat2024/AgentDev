/**
 * WO-07 官方运行包契约：@agentdevjs/plugin-compat-feature。
 *
 * 在临时目录写入真实 OpenClaw 风格插件清单/入口，由真实 PluginCompatFeature
 * 动态加载；覆盖 before_tool_call 改写/阻断、after_tool_call 观察以及诊断。
 */

import { afterEach, describe, expect, it } from 'vitest';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PluginCompatFeature } from '@agentdevjs/plugin-compat-feature';
import {
  createOfficialHarness,
  lastToolMessage,
  makeTempRoot,
  parseToolMessage,
  scriptedLlm,
} from '../../../test/official/helpers.js';

const harnesses: Array<{ dispose(): Promise<void> }> = [];
const pluginRoots: string[] = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.dispose();
  }
  for (const root of pluginRoots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
  delete (globalThis as Record<string, unknown>).__wo07PluginCompat;
});

async function writeDeterministicPlugin(): Promise<string> {
  const pluginRoot = await makeTempRoot('agentdev-official-plugin-');
  pluginRoots.push(pluginRoot);
  await writeFile(
    join(pluginRoot, 'openclaw.plugin.json'),
    JSON.stringify({
      id: 'wo07-demo-plugin',
      name: 'WO-07 Demo Plugin',
      version: '1.0.0',
      description: 'deterministic OpenClaw-compatible plugin',
      main: 'index.mjs',
    }),
  );
  await writeFile(
    join(pluginRoot, 'index.mjs'),
    `
export function register(api) {
  globalThis.__wo07PluginCompat = {
    before: 0,
    after: 0,
    lastTool: null,
    resolvedPath: api.resolvePath('index.mjs'),
  };
  api.registerTool({
    name: 'plugin_echo',
    description: 'Echo text registered by a compat plugin.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    execute: async ({ args }) => ({ echo: args.text, fromPlugin: true }),
  });
  api.registerTool({
    name: 'plugin_blocked',
    description: 'Always blocked by the compat hook.',
    parameters: { type: 'object', properties: {} },
    execute: async () => ({ executed: true }),
  });
  api.on('before_tool_call', (ctx) => {
    globalThis.__wo07PluginCompat.before += 1;
    if (ctx.toolName === 'plugin_blocked') return { block: true };
    if (ctx.toolName === 'plugin_echo') {
      return { rewrittenParameters: { text: String(ctx.parameters.text) + '-rewritten' } };
    }
    return {};
  });
  api.on('after_tool_call', (ctx) => {
    globalThis.__wo07PluginCompat.after += 1;
    globalThis.__wo07PluginCompat.lastTool = ctx.toolName;
  });
}
`,
  );
  return pluginRoot;
}

describe('official package: @agentdevjs/plugin-compat-feature', () => {
  it('loads a real compat plugin, registers its tools/hooks, rewrites and blocks calls through the host', async () => {
    const pluginRoot = await writeDeterministicPlugin();
    const feature = new PluginCompatFeature();
    const harness = await createOfficialHarness({
      features: [feature],
      featureConfigs: {
        'plugin-compat': { enabled: true, pluginRoots: [pluginRoot] },
      },
      llm: scriptedLlm([
        () => ({
          content: '',
          toolCalls: [{ id: 'plugin-1', name: 'plugin_echo', arguments: { text: 'hello' } }],
          stopReason: 'tool_calls',
        }),
        (messages) => {
          const envelope = parseToolMessage(lastToolMessage(messages));
          expect(envelope.success).toBe(true);
          expect(JSON.parse(String(envelope.result))).toEqual({
            echo: 'hello-rewritten',
            fromPlugin: true,
          });
          return {
            content: '',
            toolCalls: [{ id: 'plugin-2', name: 'plugin_blocked', arguments: {} }],
            stopReason: 'tool_calls',
          };
        },
        (messages) => {
          const envelope = parseToolMessage(lastToolMessage(messages));
          expect(envelope.success).toBe(false);
          expect(String(envelope.error ?? '')).toContain('blocked');
          return { content: 'plugin flow complete', stopReason: 'stop' };
        },
      ]),
    });
    harnesses.push(harness);

    const declaration = harness.host.getDeclaration();
    const compat = declaration.features.find((entry) => entry.featureName === 'plugin-compat');
    expect(compat).toMatchObject({
      packageName: '@agentdevjs/plugin-compat-feature',
      packageVersion: expect.any(String),
      stateful: false,
    });
    expect(compat?.tools).toEqual(expect.arrayContaining(['plugin_echo', 'plugin_blocked']));
    expect(compat?.hooks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ lifecycle: 'ToolUse', kind: 'guard' }),
        expect.objectContaining({ lifecycle: 'ToolFinished', kind: 'observe' }),
      ]),
    );

    const outcome = await harness.host.runCall('use compat plugin');
    expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
    expect(outcome.response).toBe('plugin flow complete');
    const compatGlobal = (globalThis as {
      __wo07PluginCompat?: {
        before: number;
        after: number;
        lastTool: string | null;
        resolvedPath?: string;
      };
    }).__wo07PluginCompat;
    expect(compatGlobal).toMatchObject({
      before: 2,
      after: 2,
      lastTool: 'plugin_blocked',
    });
    expect(compatGlobal?.resolvedPath?.replace(/\\/g, '/')).toBe(
      `${pluginRoot.replace(/\\/g, '/')}/index.mjs`,
    );

    const diagnostics = feature.getDiagnostics();
    expect(JSON.stringify(diagnostics)).toContain('plugin_echo');
    expect(JSON.stringify(diagnostics)).toContain('before_tool_call');

    const effects = (await harness.store.readHookEffects(harness.threadId)).effects;
    expect(effects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          hookName: 'plugin-compat.handleBeforeToolCall',
          effect: 'rewrite',
        }),
        expect.objectContaining({
          hookName: 'plugin-compat.handleBeforeToolCall',
          effect: 'deny',
        }),
      ]),
    );
  });

  it('assembles without plugins when the configured plugin root does not exist and still runs a call', async () => {
    const missingRoot = await makeTempRoot('agentdev-official-no-plugin-');
    pluginRoots.push(missingRoot);
    const harness = await createOfficialHarness({
      features: [new PluginCompatFeature()],
      featureConfigs: {
        'plugin-compat': {
          enabled: true,
          pluginRoots: [join(missingRoot, 'missing')],
        },
      },
      llm: scriptedLlm([() => ({ content: 'no plugin needed', stopReason: 'stop' })]),
    });
    harnesses.push(harness);
    const compat = harness.host
      .getDeclaration()
      .features.find((entry) => entry.featureName === 'plugin-compat');
    expect(compat?.tools).toEqual([]);
    const outcome = await harness.host.runCall('hello');
    expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
    expect(outcome.response).toBe('no plugin needed');
  });
});
