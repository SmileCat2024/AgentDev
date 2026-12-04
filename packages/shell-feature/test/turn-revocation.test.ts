/**
 * 后台任务归属本轮与随撤销处置（ADR-0066）shell 侧测试
 *
 * 覆盖：
 * - 开启 bindBackgroundTasksToTurn：任务归属启动它的那一轮
 * - 该轮撤销后任务不再投递提醒（已排队的被丢弃）
 * - 轮次收口（TurnSettled with revoked）时归属本轮的 running 任务进入 killed
 * - 关闭配置：同一流程下任务继续运行并照常提醒；收口不终止
 * - 投递请求体携带 ownerTurnIds（与 workIds 对齐）
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TurnSettledContext, WakeupDeliver } from '@agentdevjs/core';
import { BgRegistry, createViewerUserTurnDeliver } from '../src/bg-core.js';
import type { BgRegisterOptions } from '../src/bg-core.js';
import { ShellFeature } from '../src/index.js';
import { setChildTerminatorForTests } from '../src/shell-core.js';

const workdir = mkdtempSync(join(tmpdir(), 'agentdev-shell-revoke-'));

interface FakeChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: { write: ReturnType<typeof vi.fn> };
  kill: ReturnType<typeof vi.fn>;
  pid: number;
}

function makeFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write: vi.fn() };
  child.kill = vi.fn(() => true);
  child.pid = 4321;
  return child;
}

/** 宿主桩：提供登记时的当前轮并把撤销分发给订阅者。 */
function makeHost(currentTurn: () => string | null) {
  const providers = new Map<string, () => unknown[]>();
  const listeners = new Set<(revocation: { turnId: string }) => void>();
  return {
    providers,
    listeners,
    registerPendingWorkProvider(source: string, provider: () => unknown[]) {
      providers.set(source, provider);
      return () => { providers.delete(source); };
    },
    getExecutionTurnId: () => currentTurn(),
    onExecutionTurnRevoked(listener: (revocation: { turnId: string }) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    revoke(turnId: string) {
      for (const listener of [...listeners]) listener({ turnId });
    },
  };
}

function settledCtx(turnId: string, revoked: boolean): TurnSettledContext {
  return {
    turnId,
    runtimeInstanceId: 'runtime-test',
    outcome: {
      status: 'cancelled', reason: 'cancelled', response: '', steps: 1,
      startedAt: Date.now(), finishedAt: Date.now(),
    },
    revoked,
    cause: revoked ? 'user' : null,
    agent: {} as never,
  };
}

/** 收到终止调用的子进程。测试终止实现不向操作系统发起终止。 */
const terminated: unknown[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  terminated.length = 0;
  setChildTerminatorForTests((child) => { terminated.push(child); });
});

afterEach(() => {
  setChildTerminatorForTests(null);
  vi.useRealTimers();
});

describe('bindBackgroundTasksToTurn 开启：归属本轮并随撤销处置', () => {
  it('任务归属启动它的那一轮；撤销后不再投递提醒；收口时进入 killed', async () => {
    let currentTurn: string | null = 'turn-a';
    const host = makeHost(() => currentTurn);
    const feature = new ShellFeature({ workspaceDir: workdir, bindBackgroundTasksToTurn: true });
    await feature.getAsyncTools({
      agentId: 'agent-shell-revoke-on',
      config: {},
      logger: console,
      featureConfig: { powershellEnabled: false },
      getFeature: () => undefined,
      registerTool: () => {},
      dataSourceRegistry: {},
    } as never);
    const registry = feature.getBgRegistry();
    const access = feature.getBackgroundAccess();
    if (!registry || !access) return; // 本机无 Bash：跳过接线断言

    // CallStart 挂接宿主（登记时读取当前轮）。
    feature.registerPendingWorkOnCallStart({ agent: host } as never);

    // 用真实投递器不方便（无服务端）：直接观察 access 的通知队列语义。
    const child = makeFakeChild();
    const task = registry.register(child as never, {
      command: 'npm run dev', workdir, access, intervalMs: 60_000, quietAfterMs: 30_000,
    } satisfies Partial<BgRegisterOptions> as BgRegisterOptions);
    expect(task.work.ownerTurnId).toBe('turn-a');

    // 通知投递器是 createViewerUserTurnDeliver（HTTP）；测试里改为直接观察
    // submitNotice 是否入队，因此以 hasUndelivered 作为"会被投递"的证据。
    access.submitNotice({ workId: task.id, text: 'running' });
    expect(access.hasUndelivered(task.id)).toBe(true);

    host.revoke('turn-a');
    // 已排队的通知被丢弃：不再有未送达事实，也不再申报 pending。
    expect(access.hasUndelivered(task.id)).toBe(false);
    expect(access.pendingWakeups()).toEqual([]);

    // 收口：归属本轮的任务进入 killed。
    await feature.settleOwnedBackgroundTasks(settledCtx('turn-a', true));
    expect(registry.list().find(s => s.id === task.id)?.status).toBe('killed');
    expect(terminated).toEqual([child]);

    await vi.advanceTimersByTimeAsync(0);
    registry.dispose();
    await feature.onDestroy();
  });

  it('归属其他轮的任务不受本轮撤销与收口影响', async () => {
    let currentTurn: string | null = 'turn-a';
    const host = makeHost(() => currentTurn);
    const feature = new ShellFeature({ workspaceDir: workdir, bindBackgroundTasksToTurn: true });
    await feature.getAsyncTools({
      agentId: 'agent-shell-revoke-scoped',
      config: {},
      logger: console,
      featureConfig: { powershellEnabled: false },
      getFeature: () => undefined,
      registerTool: () => {},
      dataSourceRegistry: {},
    } as never);
    const registry = feature.getBgRegistry();
    const access = feature.getBackgroundAccess();
    if (!registry || !access) return;
    feature.registerPendingWorkOnCallStart({ agent: host } as never);

    const childA = makeFakeChild();
    const taskA = registry.register(childA as never, {
      command: 'task-of-a', workdir, access, intervalMs: 60_000, quietAfterMs: 30_000,
    } satisfies Partial<BgRegisterOptions> as BgRegisterOptions);
    currentTurn = 'turn-b';
    const taskB = registry.register(makeFakeChild() as never, {
      command: 'task-of-b', workdir, access, intervalMs: 60_000, quietAfterMs: 30_000,
    } satisfies Partial<BgRegisterOptions> as BgRegisterOptions);

    host.revoke('turn-a');
    await feature.settleOwnedBackgroundTasks(settledCtx('turn-a', true));

    const byId = new Map(registry.list().map(s => [s.id, s.status]));
    expect(byId.get(taskA.id)).toBe('killed');
    expect(byId.get(taskB.id)).toBe('running');
    expect(terminated).toEqual([childA]);

    registry.dispose();
    await feature.onDestroy();
  });
});

describe('bindBackgroundTasksToTurn 关闭：任务归属会话，跨轮存活', () => {
  it('撤销不处置任务，收口不终止；任务继续运行并照常提醒', async () => {
    const host = makeHost(() => 'turn-a');
    const feature = new ShellFeature({ workspaceDir: workdir });
    await feature.getAsyncTools({
      agentId: 'agent-shell-revoke-off',
      config: {},
      logger: console,
      featureConfig: { powershellEnabled: false },
      getFeature: () => undefined,
      registerTool: () => {},
      dataSourceRegistry: {},
    } as never);
    const registry = feature.getBgRegistry();
    const access = feature.getBackgroundAccess();
    if (!registry || !access) return;
    feature.registerPendingWorkOnCallStart({ agent: host } as never);

    const task = registry.register(makeFakeChild() as never, {
      command: 'npm run dev', workdir, access, intervalMs: 60_000, quietAfterMs: 30_000,
    } satisfies Partial<BgRegisterOptions> as BgRegisterOptions);
    // 默认归属会话：不读宿主当前轮。
    expect(task.work.ownerTurnId).toBeNull();

    host.revoke('turn-a');
    // 归属会话的工作不被撤销处置：仍申报 pending。
    expect(access.pendingWakeups().map(w => w.id)).toEqual([task.id]);

    await feature.settleOwnedBackgroundTasks(settledCtx('turn-a', true));
    expect(registry.list().find(s => s.id === task.id)?.status).toBe('running');
    expect(terminated).toEqual([]);

    // 照常提醒：新提交通知入队（会被投递）。
    access.submitNotice({ workId: task.id, text: 'still running' });
    expect(access.hasUndelivered(task.id)).toBe(true);

    registry.dispose();
    await feature.onDestroy();
  });
});

describe('投递请求体携带 ownerTurnIds', () => {
  it('ownerTurnIds 原样进入 user-turn POST body（与 workIds 对齐）', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ success: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const deliver: WakeupDeliver = createViewerUserTurnDeliver('agent-x', 'http://127.0.0.1:1');
      await deliver({
        eventId: 'evt-1',
        text: 'done',
        workIds: ['bg-1', 'bg-2'],
        ownerTurnIds: ['turn-1', null],
      });
      const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
      expect(body.ownerTurnIds).toEqual(['turn-1', null]);
      expect(body.kind).toBe('reminder');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// 测试目录清理（任务表使用临时目录；进程退出时删除）。
process.on('exit', () => {
  try { rmSync(workdir, { recursive: true, force: true }); } catch { /* 忽略 */ }
});
