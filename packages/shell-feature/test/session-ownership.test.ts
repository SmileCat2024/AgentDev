/**
 * 动态会话归属（ShellFeatureConfig.getSessionId）。
 *
 * 常驻 ThreadHost 换头后：任务登记盖戳跟随当前会话（动态值），不因
 * BackgroundAccess 实例常驻而沿用创建时捕获的旧会话；未提供 getSessionId
 * 时沿用静态 sessionId / 未声明现状。
 */

import { describe, expect, it, afterAll } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackgroundAccess } from '@agentdevjs/core';
import type { Tool } from '@agentdevjs/core';
import { BgRegistry, ShellFeature, findGitBashPath } from '../src/index.js';

const workdir = mkdtempSync(join(tmpdir(), 'agentdev-shell-session-'));

afterAll(() => {
  try {
    rmSync(workdir, { recursive: true, force: true });
  } catch {
    // 后台任务的日志流可能仍占用临时目录（Windows）：清理尽力而为。
  }
});

interface FakeChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: { write: () => void };
  kill: () => boolean;
  pid: number;
}

function makeFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write: () => {} };
  child.kill = () => true;
  child.pid = 4242;
  return child;
}

function initCtx(bashPath: string, defaultTimeoutMs: number): Parameters<ShellFeature['getAsyncTools']>[0] {
  return {
    agentId: `agent-shell-session-${Math.random().toString(36).slice(2, 8)}`,
    config: {},
    logger: console,
    featureConfig: { bashPath, powershellEnabled: false, defaultTimeoutMs },
    getFeature: () => undefined,
    registerTool: () => {},
    dataSourceRegistry: {},
  } as never;
}

function bashTool(tools: Tool[]): Tool {
  const tool = tools.find((candidate) => candidate.name === 'bash');
  expect(tool).toBeTruthy();
  return tool!;
}

/** 前台预算到点即收养（defaultTimeoutMs=300），返回转后台后的任务。 */
async function adoptOnce(tool: Tool, command: string): Promise<void> {
  await tool.execute!({ command } as never, {} as never);
}

async function cleanupFeature(feature: ShellFeature): Promise<void> {
  const registry = feature.getBgRegistry();
  if (registry) {
    for (const snap of registry.list()) {
      if (snap.status === 'running') registry.kill(snap.id);
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 200));
  await feature.onDestroy();
}

describe('ShellFeature 动态会话归属', () => {
  it('getSessionId 换值后登记的任务归属新会话；既有登记归属不变', async () => {
    const bashPath = findGitBashPath(undefined);
    if (!bashPath) return; // 本机无 Bash：与 turn-suspension.test.ts 同一降级策略
    let head = 'sess-old';
    const feature = new ShellFeature({
      workspaceDir: workdir,
      workdir,
      resourceRoot: workdir,
      getSessionId: () => head,
      deliver: async () => {},
    });
    try {
      const tools = await feature.getAsyncTools(initCtx(bashPath, 300));
      const registry = feature.getBgRegistry()!;
      const access = feature.getBackgroundAccess()!;
      const tool = bashTool(tools);

      await adoptOnce(tool, 'sleep 5');
      const first = registry.list().find((snap) => snap.command === 'sleep 5');
      expect(first?.sessionId).toBe('sess-old');

      // 模拟接续换头：feature / access 实例都不重建，只换当前会话。
      head = 'sess-new';
      expect(feature.getBackgroundAccess()).toBe(access);

      await adoptOnce(tool, 'sleep 6');
      const byCommand = new Map(registry.list().map((snap) => [snap.command, snap.sessionId]));
      expect(byCommand.get('sleep 6')).toBe('sess-new');
      expect(byCommand.get('sleep 5')).toBe('sess-old');
    } finally {
      await cleanupFeature(feature);
    }
  }, 15_000);

  it('未传 getSessionId：静态 sessionId 盖到登记任务（行为与现状一致）', async () => {
    const bashPath = findGitBashPath(undefined);
    if (!bashPath) return;
    const feature = new ShellFeature({
      workspaceDir: workdir,
      workdir,
      resourceRoot: workdir,
      sessionId: 'sess-static',
      deliver: async () => {},
    });
    try {
      const tools = await feature.getAsyncTools(initCtx(bashPath, 300));
      const registry = feature.getBgRegistry()!;
      await adoptOnce(bashTool(tools), 'sleep 5');
      expect(registry.list().find((snap) => snap.command === 'sleep 5')?.sessionId).toBe('sess-static');
    } finally {
      await cleanupFeature(feature);
    }
  }, 15_000);

  it('登记时 getSessionId 解析为空或缺省：回落接入实例声明会话（未声明为 null）', () => {
    const declared = new BackgroundAccess({ source: 'shell', sessionId: 'sess-declared', deliver: async () => {} });
    const withDeclared = new BgRegistry({ enableExitGuard: false });
    try {
      withDeclared.register(makeFakeChild() as never, {
        command: 'cmd-declared',
        workdir,
        access: declared,
        intervalMs: 60_000,
        quietAfterMs: 30_000,
      });
      expect(withDeclared.list()[0]!.sessionId).toBe('sess-declared');

      withDeclared.register(makeFakeChild() as never, {
        command: 'cmd-fallback',
        workdir,
        access: declared,
        intervalMs: 60_000,
        quietAfterMs: 30_000,
        getSessionId: () => undefined,
      });
      expect(withDeclared.list()[1]!.sessionId).toBe('sess-declared');

      withDeclared.register(makeFakeChild() as never, {
        command: 'cmd-dynamic',
        workdir,
        access: declared,
        intervalMs: 60_000,
        quietAfterMs: 30_000,
        getSessionId: () => 'sess-dynamic',
      });
      expect(withDeclared.list()[2]!.sessionId).toBe('sess-dynamic');
    } finally {
      withDeclared.dispose();
    }

    const bare = new BackgroundAccess({ source: 'shell', deliver: async () => {} });
    const withBare = new BgRegistry({ enableExitGuard: false });
    try {
      withBare.register(makeFakeChild() as never, {
        command: 'cmd-bare',
        workdir,
        access: bare,
        intervalMs: 60_000,
        quietAfterMs: 30_000,
      });
      expect(withBare.list()[0]!.sessionId).toBeNull();
    } finally {
      withBare.dispose();
    }
  });
});
