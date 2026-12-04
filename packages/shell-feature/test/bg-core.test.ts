/**
 * 后台任务核心测试（bg-core）
 *
 * 覆盖：
 * - 双节奏引擎：interval 纯墙钟、quiet 被输出重置、任一触发即互重置
 * - 事件优先级：exit 赢（close 与节拍同时到达时丢弃节拍）、killed 幂等
 * - clamp：模型声明 clamp 到下限；inherited（前台转后台）允许低于下限
 * - readyPattern：一次性就绪通知 + 双节奏重置
 * - 通知管线：250ms 聚合合并、投递失败滞留 + bg_status 补发
 * - ring buffer：256KB 尾部保留 + 游标 clamp
 * - 前台语义（真实子进程）：超时转后台不打断；用户打断 kill + terminated
 * - bash_bg 快速捕获窗：2s 内完成直返
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackgroundAccess } from '@agentdevjs/core';
import type { WakeupDeliver, WakeupDeliveryEvent } from '@agentdevjs/core';
import {
  BgRegistry,
  BG_MIN_INTERVAL_MS,
  BG_MIN_QUIET_MS,
  BG_NOTIFY_TAIL_CHARS,
  BG_RING_BUFFER_MAX_BYTES,
  BG_STATUS_MAX_CHARS,
  buildBashInvocation,
  runForegroundWithBudget,
  type BgRegisterOptions,
} from '../src/bg-core.js';
import { createBashBgTool, createBgKillTool, createBgStatusTool, createBgTuneTool, createBgWatchTool, createBgWriteTool, createShellCommandTool } from '../src/index.js';
import { findGitBashPath } from '../src/tools.js';
import { setChildTerminatorForTests } from '../src/shell-core.js';
import { isWithDisplayResult } from '@agentdevjs/core';

/**
 * 直调 execute 的文本断言助手：bg_status / bash_bg 启动 / bash 转后台走
 * withDisplay 双通道（生产路径由 tool-executor 解包，LLM 文本不变），
 * 这里显式解包并顺带锁定 display 形态。
 */
function expectWithText(r: unknown): { text: string; display: unknown } {
  expect(isWithDisplayResult(r)).toBe(true);
  const w = r as { text: string; display: unknown };
  return { text: w.text, display: w.display };
}

const workdir = mkdtempSync(join(tmpdir(), 'agentdev-shell-bg-'));

// ---------------------------------------------------------------------------
// 假 ChildProcess 工厂（节奏引擎纯逻辑测试）
// ---------------------------------------------------------------------------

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
  child.pid = 4242;
  return child;
}

interface Harness {
  registry: BgRegistry;
  /** 任务归属接入实例（登记 / 待命 / 通知补取的测试操作面）。 */
  access: BackgroundAccess;
  /** 已投递的通知事件（core 通用层捕获）。 */
  deliveries: WakeupDeliveryEvent[];
  spawn: (opts?: Partial<BgRegisterOptions>) => { child: FakeChild; id: string };
}

function makeHarness(deliver?: WakeupDeliver): Harness {
  const deliveries: WakeupDeliveryEvent[] = [];
  const defaultDeliver: WakeupDeliver = async (event) => {
    deliveries.push(event);
  };
  const registry = new BgRegistry({
    enableExitGuard: false,
  });
  // 与 ShellFeature.ensureAccess 同款接线：工作释放联动终态裁剪。
  const access = new BackgroundAccess({
    source: 'shell',
    deliver: deliver ?? defaultDeliver,
    aggregationWindowMs: 250,
    onWorkRelease: () => registry.trimDone(),
  });
  let seq = 0;
  const spawn = (opts: Partial<BgRegisterOptions> = {}) => {
    const child = makeFakeChild();
    seq++;
    const task = registry.register(child, {
      command: `cmd-${seq}`,
      workdir,
      access,
      intervalMs: 60_000,
      quietAfterMs: 30_000,
      ...opts,
    });
    return { child, id: task.id };
  };
  return { registry, access, deliveries, spawn };
}

async function flushAggregation() {
  // 聚合窗口 250ms：推过窗口并让 async deliver 完成。
  await vi.advanceTimersByTimeAsync(251);
}

// ---------------------------------------------------------------------------

beforeEach(() => {
  vi.useFakeTimers();
  setChildTerminatorForTests(() => {});
});

afterEach(() => {
  setChildTerminatorForTests(null);
  vi.useRealTimers();
});

describe('后台任务输出尾部', () => {
  it('跨多个 chunk 提取尾部且不遍历无关的历史输出', () => {
    const h = makeHarness();
    const { id } = h.spawn();
    const task = h.registry.get(id)!;
    task.chunks = ['old', 'middle', 'latest'];
    expect(h.registry.tail(task, 8)).toBe('lelatest');
    expect(h.registry.tail(task, 2)).toBe('st');
    expect(h.registry.tail(task, 0)).toBe('');
    h.registry.dispose();
  });
});

describe('后台任务观察者生命周期', () => {
  it('会话退出后摘除观察者，后续任务输出不再广播给旧会话', () => {
    const h = makeHarness();
    const first = vi.fn();
    const second = vi.fn();
    h.registry.addObserver(first);
    h.registry.addObserver(second);
    const { child } = h.spawn();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    h.registry.removeObserver(first);
    child.stdout.emit('data', 'progress');
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);
    h.registry.killAll();
    h.registry.dispose();
  });
});

describe('双节奏引擎', () => {
  it('风暴回归：interval 与 quiet 同刻双到期时只发一条，不产生零延迟循环', async () => {
    const h = makeHarness();
    h.spawn({ intervalMs: 60_000, quietAfterMs: 30_000 });
    // 无输出推进 90s：t=30k/60k quiet；t=90k 时 interval（30k 重设后 +60k）
    // 与 quiet（60k 重设后 +30k）同刻到期——旧实现在此进入 remain=0 零延迟风暴。
    await vi.advanceTimersByTimeAsync(90_000);
    await flushAggregation();
    expect(h.deliveries.length).toBe(3); // 旧 bug：风暴产生 100+ 条
    expect(h.deliveries.every((d) => d.text.includes('无新输出'))).toBe(true);
  });

  it('interval 到期触发周期汇报并互重置计时', async () => {
    const h = makeHarness();
    const { child, id } = h.spawn({ intervalMs: 60_000, quietAfterMs: 120_000 });

    // t=20_000 有输出（携带增量供汇报）；quiet 窗口 140_000，不与 interval 竞争。
    await vi.advanceTimersByTimeAsync(20_000);
    child.stdout.emit('data', 'tick\n');
    await vi.advanceTimersByTimeAsync(40_000); // t=60_000：interval 到期
    await flushAggregation();
    expect(h.deliveries.length).toBe(1);
    expect(h.deliveries[0].text).toContain(`${id} 运行中`);
    expect(h.deliveries[0].text).toContain('周期汇报');
    expect(h.deliveries[0].text).toContain('tick');

    // 互重置：节拍触发后 interval 从 60_000 重新计 60s → 120_000 到期。
    await vi.advanceTimersByTimeAsync(59_748); // t=119_999：未到期
    expect(h.deliveries.length).toBe(1);
    await vi.advanceTimersByTimeAsync(1); // t=120_000
    await flushAggregation();
    expect(h.deliveries.length).toBe(2);
  });

  it('通知增量不重复：第二条节拍只报第一条之后的新输出', async () => {
    const h = makeHarness();
    const { child } = h.spawn({ intervalMs: 60_000, quietAfterMs: 120_000 });

    await vi.advanceTimersByTimeAsync(20_000);
    child.stdout.emit('data', 'first\n');
    await vi.advanceTimersByTimeAsync(40_000); // t=60_000：第一条节拍
    await flushAggregation();
    expect(h.deliveries.length).toBe(1);
    expect(h.deliveries[0].text).toContain('first');

    await vi.advanceTimersByTimeAsync(20_000); // t=80_000：新输出
    child.stdout.emit('data', 'second\n');
    await vi.advanceTimersByTimeAsync(40_000); // t=120_000：第二条节拍
    await flushAggregation();
    expect(h.deliveries.length).toBe(2);
    // 旧 bug：notifyOffset 不推进，第二条把 first 重复报一遍
    expect(h.deliveries[1].text).toContain('second');
    expect(h.deliveries[1].text).not.toContain('first');
  });

  it('输出只重置静默计时，不动 interval 墙钟', async () => {
    const h = makeHarness();
    const { child } = h.spawn({ intervalMs: 60_000, quietAfterMs: 60_000 });

    // t=20_000 输出：quiet 从 80_000 起算；interval 墙钟 60_000 不受影响。
    await vi.advanceTimersByTimeAsync(20_000);
    child.stdout.emit('data', 'out-1\n');
    await vi.advanceTimersByTimeAsync(40_000); // t=60_000：interval 照期触发
    await flushAggregation();
    expect(h.deliveries.length).toBe(1);
    expect(h.deliveries[0].text).toContain('周期汇报');
    expect(h.deliveries[0].text).toContain('out-1');
  });

  it('静默到期触发"无新输出"汇报', async () => {
    const h = makeHarness();
    h.spawn({ intervalMs: 300_000, quietAfterMs: 30_000 });

    await vi.advanceTimersByTimeAsync(30_000);
    await flushAggregation();
    expect(h.deliveries.length).toBe(1);
    expect(h.deliveries[0].text).toContain('无新输出');
  });

  it('readyPattern 匹配发一次性就绪并重置节奏', async () => {
    const h = makeHarness();
    const { child } = h.spawn({ intervalMs: 300_000, quietAfterMs: 300_000, readyPattern: 'listening on' });

    child.stdout.emit('data', 'server listening on :5173\n');
    await flushAggregation();
    expect(h.deliveries.length).toBe(1);
    expect(h.deliveries[0].text).toContain('已就绪');

    // 再次匹配不再发。
    child.stderr.emit('data', 'still listening on\n');
    await vi.advanceTimersByTimeAsync(301_000);
    await flushAggregation();
    const readyCount = h.deliveries.filter((d) => d.text.includes('已就绪')).length;
    expect(readyCount).toBe(1);
  });

  it('reportNow：手动触发同款汇报（增量 + 双节奏互重置）', async () => {
    const h = makeHarness();
    const { child, id } = h.spawn({ intervalMs: 300_000, quietAfterMs: 30_000 });

    await vi.advanceTimersByTimeAsync(10_000);
    child.stdout.emit('data', 'manual-delta\n');
    expect(h.registry.reportNow(id)).toBe(true);
    await flushAggregation();
    expect(h.deliveries.length).toBe(1);
    expect(h.deliveries[0].text).toContain(`${id} 运行中`);
    expect(h.deliveries[0].text).toContain('用户请求推送当前状态');
    expect(h.deliveries[0].text).toContain('manual-delta');

    // 双节奏互重置：t=10s 手动触发后，原 t=40s 的 quiet（锚点 t=10s 输出 +30s）
    // 保持不变，但 interval 墙钟从 t=10s 重新起算——t=40s 只触发 quiet 一条。
    await vi.advanceTimersByTimeAsync(29_749); // t=40s（扣除聚合窗口已走的 251ms）
    await flushAggregation();
    expect(h.deliveries.length).toBe(2);
    expect(h.deliveries[1].text).toContain('无新输出');
  });

  it('reportNow：不存在的任务与终态任务返回 false 且不投递', async () => {
    const h = makeHarness();
    const { child, id } = h.spawn();
    expect(h.registry.reportNow('bg-404')).toBe(false);
    child.emit('close', 0);
    expect(h.registry.reportNow(id)).toBe(false);
    await flushAggregation();
    const texts = h.deliveries.map((d) => d.text).join('\n');
    expect(texts).toContain('已完成'); // 终态通知照常，无手动汇报混入
    expect(texts).not.toContain('用户请求推送当前状态');
  });
});

describe('事件优先级：exit 赢', () => {
  it('close 在节拍触发同时到达时只发完成通知', async () => {
    const h = makeHarness();
    const { child, id } = h.spawn({ intervalMs: 60_000, quietAfterMs: 60_000 });

    // t=15_000 输出推迟 quiet（75_000），让 close 与 interval(60_000) 赛点重合。
    await vi.advanceTimersByTimeAsync(15_000);
    child.stdout.emit('data', 'final\n');
    await vi.advanceTimersByTimeAsync(44_999); // t=59_999
    child.emit('close', 0); // 终态先到：节拍回调晚 1ms 到达时 status 已非 running
    await vi.advanceTimersByTimeAsync(2); // t=60_001：interval 已被 clear
    await flushAggregation();
    expect(h.deliveries.length).toBe(1);
    expect(h.deliveries[0].text).toContain(`${id} 已完成`);
    expect(h.deliveries[0].text).toContain('退出码: 0');
  });

  it('kill 预置 killed 终态且不通报（工具结果即回执），后续 close 不再产生通知', async () => {
    const h = makeHarness();
    const { child, id } = h.spawn({});
    expect(h.registry.kill(id)).toBe(true);
    child.emit('close', 1);
    await flushAggregation();
    // killed 只来自主动 kill 指令：发起方已从工具结果收到回执，
    // 再投递"[已终止]"是纯冗余；close 事件被 killed 终态挡住也不重复通报
    expect(h.deliveries.length).toBe(0);
  });

  it('kill manual（面板用户打断）补发打断通知：发起方是用户，模型需要知情', async () => {
    const h = makeHarness();
    const { child, id } = h.spawn({});
    child.stdout.emit('data', 'partial output\n');
    await flushAggregation();
    h.deliveries.length = 0; // 排除先前的增量通知，只断言打断通知
    expect(h.registry.kill(id, { manual: true })).toBe(true);
    child.emit('close', 1); // close 被 killed 终态挡住：不产生第二条
    await flushAggregation();
    expect(h.deliveries.length).toBe(1);
    expect(h.deliveries[0].text).toContain(`${id} 已被用户手动打断`);
    expect(h.deliveries[0].text).toContain('partial output');
  });
});

describe('clamp 与继承', () => {
  it('模型声明低于下限时被 clamp', () => {
    const h = makeHarness();
    const { id } = h.spawn({ intervalMs: 1_000, quietAfterMs: 500 });
    const s = h.registry.snapshot(h.registry.get(id)!);
    expect(s.pace.intervalMs).toBe(BG_MIN_INTERVAL_MS);
    expect(s.pace.quietAfterMs).toBe(BG_MIN_QUIET_MS);
    expect(s.inheritedPace).toBe(false);
  });

  it('inherited（前台转后台）允许低于下限', () => {
    const h = makeHarness();
    const { id } = h.spawn({ intervalMs: 20_000, quietAfterMs: 20_000, inherited: true });
    const s = h.registry.snapshot(h.registry.get(id)!);
    expect(s.pace.intervalMs).toBe(20_000);
    expect(s.inheritedPace).toBe(true);
  });

  it('tune 只能调宽（clamp 下限兜住继承的紧凑节奏）', () => {
    const h = makeHarness();
    const { id } = h.spawn({ intervalMs: 20_000, quietAfterMs: 20_000, inherited: true });
    const pace = h.registry.tune(id, { intervalMs: 1_000 });
    expect(pace!.intervalMs).toBe(BG_MIN_INTERVAL_MS);
  });
});

describe('通知管线', () => {
  it('250ms 窗口内多任务通知合并为一条投递', async () => {
    const h = makeHarness();
    const a = h.spawn({});
    const b = h.spawn({});

    // 两任务先后终态（同窗口）：合并为一条 user-turn。
    a.child.emit('close', 0);
    b.child.emit('close', 1);
    await flushAggregation();
    expect(h.deliveries.length).toBe(1);
    expect(h.deliveries[0].text).toContain(a.id);
    expect(h.deliveries[0].text).toContain(b.id);
    expect(h.deliveries[0].text).toContain('---');
  });

  it('投递失败滞留，bg_status 补发后清空', async () => {
    let fail = true;
    const h = makeHarness(async () => {
      if (fail) throw new Error('viewer down');
    });
    const { child, id } = h.spawn({ intervalMs: 60_000, quietAfterMs: 30_000 });

    await vi.advanceTimersByTimeAsync(60_000);
    await flushAggregation();
    expect(h.deliveries.length).toBe(0);
    expect(h.access.hasUndelivered(id)).toBe(true);

    fail = false;
    const task = h.registry.get(id)!;
    const view = h.registry.statusView(task);
    expect(view.unsentCatchUp.length).toBeGreaterThan(0);
    expect(h.access.hasUndelivered(id)).toBe(false);
    expect(h.registry.statusView(task).unsentCatchUp.length).toBe(0);
    child.emit('close', 0);
  });

  it('exit 通知带尾部输出，事件身份与工作身份分离', async () => {
    const h = makeHarness();
    const { child, id } = h.spawn({});
    child.stdout.emit('data', 'build step 1 done\n');
    child.emit('close', 0);
    await flushAggregation();
    expect(h.deliveries[0].text).toContain('build step 1 done');
    // 事件身份（幂等键）不再复用 taskId：同任务后续通知不会被网关判重吞掉。
    expect(h.deliveries[0].eventId).toBeTruthy();
    expect(h.deliveries[0].workIds).toEqual([id]);
  });

  it('节拍汇报不推进增量游标（通知摘要与 bg_status 游标解耦）', async () => {
    const h = makeHarness();
    const { child } = h.spawn({ intervalMs: 60_000, quietAfterMs: 120_000 });

    // 输出超通知摘要上限（2000 字符）：节拍通知只带尾部，但游标不前进。
    await vi.advanceTimersByTimeAsync(20_000);
    child.stdout.emit('data', `${'x'.repeat(3_000)}\n`);
    await vi.advanceTimersByTimeAsync(40_000); // t=60_000：interval 触发
    await flushAggregation();
    expect(h.deliveries.length).toBe(1);
    expect(h.deliveries[0].text).toContain('…'); // 截断标记（尾部摘要）

    const task = h.registry.get('bg-1')!;
    const v = h.registry.statusView(task);
    expect(v.newOutput.length).toBe(3_001); // bg_status 仍能看到全部新输出
  });

  it('writeStdin 写入与失败路径', () => {
    const h = makeHarness();
    const { child, id } = h.spawn({});
    expect(h.registry.writeStdin(id, 'y\n')).toBe(true);
    expect((child.stdin.write as ReturnType<typeof vi.fn>).mock.calls.at(-1)).toEqual(['y\n']);
    child.emit('close', 0);
    expect(h.registry.writeStdin(id, 'y\n')).toBe(false); // 已终态
    expect(h.registry.writeStdin('bg-999', 'y\n')).toBe(false); // 不存在
  });

  it('tune 的 quiet 分支同样 clamp 且重置计时', async () => {
    const h = makeHarness();
    const { id } = h.spawn({ intervalMs: 300_000, quietAfterMs: 300_000, inherited: true });
    const pace = h.registry.tune(id, { quietAfterMs: 1_000 });
    expect(pace!.quietAfterMs).toBe(BG_MIN_QUIET_MS);
    expect(pace!.intervalMs).toBe(300_000); // 未指定项保持
  });

  it('dispose：清理全部任务且不产生终止通报', () => {
    const h = makeHarness();
    h.spawn({});
    h.spawn({});
    // killAll 是进程退出兜底：kill 回执语义（不通报，工具路径直接释放
    // 工作登记）——无未送达事实残留。
    h.registry.dispose();
    const list = h.registry.list();
    expect(list.every((t) => t.status !== 'running')).toBe(true);
    for (const s of list) {
      expect(h.access.hasUndelivered(s.id)).toBe(false);
    }
  });

  it('配额满时 register 抛错（调用方需 kill 刚 spawn 的进程）', () => {
    const h = makeHarness();
    for (let i = 0; i < 8; i++) h.spawn();
    const child = makeFakeChild();
    expect(() => h.registry.register(child, {
      command: 'overflow', workdir, access: h.access, intervalMs: 60_000, quietAfterMs: 30_000,
    })).toThrow(/上限/);
  });
});

describe('ring buffer 与增量游标', () => {
  it('超限时保尾部、游标被 clamp', () => {
    const h = makeHarness();
    const { child, id } = h.spawn({});
    const task = h.registry.get(id)!;

    const chunk = 'x'.repeat(64 * 1024);
    child.stdout.emit('data', chunk);
    child.stdout.emit('data', chunk);
    child.stdout.emit('data', chunk);
    child.stdout.emit('data', chunk);
    child.stdout.emit('data', chunk); // 320KB > 256KB

    expect(task.totalBytes).toBe(5 * 64 * 1024);
    expect(task.droppedBytes).toBeGreaterThan(0);
    // 从 0 读：起点被 clamp 到 droppedBytes。
    const read = h.registry.readSince(task, 0);
    expect(read.clamped).toBe(true);
    expect(Buffer.byteLength(read.text, 'utf-8')).toBeLessThanOrEqual(BG_RING_BUFFER_MAX_BYTES);
  });

  it('bg_status 增量语义：只取上次查看以来的新输出', () => {
    const h = makeHarness();
    const { child } = h.spawn({});
    const task = h.registry.get('bg-1')!;

    child.stdout.emit('data', 'first\n');
    const v1 = h.registry.statusView(task);
    expect(v1.newOutput).toBe('first\n');

    child.stdout.emit('data', 'second\n');
    const v2 = h.registry.statusView(task);
    expect(v2.newOutput).toBe('second\n');
  });
});

describe('配额与保留', () => {
  it('running 上限 8，done 保留 5', async () => {
    const h = makeHarness();
    const children: FakeChild[] = [];
    for (let i = 0; i < 8; i++) {
      children.push(h.spawn().child);
    }
    expect(() => h.spawn()).toThrow(/上限/);

    // 全部完成 → done 淘汰到 5。
    for (const c of children) c.emit('close', 0);
    await flushAggregation();
    expect(h.registry.list().length).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// 完整输出落盘
// ---------------------------------------------------------------------------

describe('完整输出落盘', () => {
  /** 轮询读取日志文件直到谓词满足（WriteStream 异步 flush；仅 real timers 下用）。 */
  async function readLogWhen(filePath: string, predicate: (s: string) => boolean, timeoutMs = 3_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      let text = '';
      try { text = readFileSync(filePath, 'utf-8'); } catch { /* 尚未创建/未 flush */ }
      if (predicate(text)) return text;
      if (Date.now() > deadline) throw new Error(`log not settled: ${filePath}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  it('登记即建日志：preOutput 与流式输出都进文件，快照暴露路径', async () => {
    vi.useRealTimers();
    const h = makeHarness();
    const { child, id } = h.spawn({ preOutput: 'pre-output\n' });
    const s0 = h.registry.snapshot(h.registry.get(id)!);
    expect(s0.logFailed).toBe(false);
    expect(s0.logPath).toMatch(/bg-output-/);
    child.stdout.emit('data', 'stream-a\n');
    child.stderr.emit('data', 'stream-b\n');
    child.emit('close', 0);
    const text = await readLogWhen(s0.logPath!, (t) => t.includes('stream-b'));
    expect(text).toContain('pre-output');
    expect(text).toContain('stream-a');
    expect(text).toContain('stream-b');
  }, 5_000);

  it('ring buffer 丢弃头部后，完整日志仍保留全部输出', async () => {
    vi.useRealTimers();
    const h = makeHarness();
    const { child, id } = h.spawn({});
    const first = 'FIRST-MARKER\n';
    const chunk = 'x'.repeat(64 * 1024);
    child.stdout.emit('data', first);
    for (let i = 0; i < 5; i++) child.stdout.emit('data', chunk);
    const s = h.registry.snapshot(h.registry.get(id)!);
    expect(s.droppedOutputBytes).toBeGreaterThan(0);
    // bg_status 视角：clamped + 超预算 → 截断提示与日志指引都在
    const tool = createBgStatusTool(h.registry);
    const r1 = expectWithText(await tool.execute!({ taskId: id } as never, {} as never));
    expect(r1.text).toContain('省略中段');
    expect(r1.text).toContain('超出内存缓冲');
    expect(r1.text).toContain(s.logPath!);
    expect((r1.display as Record<string, unknown>).kind).toBe('bg-status');
    child.emit('close', 0);
    const total = first.length + 5 * chunk.length;
    const text = await readLogWhen(s.logPath!, (t) => t.length >= total);
    expect(text.startsWith(first)).toBe(true);
    expect(text.length).toBe(total);
  }, 5_000);

  it('日志创建失败：任务降级运行，完成通知标注不可用', async () => {
    // workdir 指向普通文件 → .agentdev/temp 无法创建（ENOTDIR）
    const badDir = join(workdir, 'not-a-dir');
    writeFileSync(badDir, 'x');
    const h = makeHarness();
    const { child, id } = h.spawn({ workdir: badDir });
    const s = h.registry.snapshot(h.registry.get(id)!);
    expect(s.logFailed).toBe(true);
    expect(s.logPath).toBeNull();
    child.stdout.emit('data', 'still-running\n');
    child.emit('close', 1);
    await flushAggregation();
    expect(h.deliveries.length).toBe(1);
    expect(h.deliveries[0].text).toContain('已失败');
    expect(h.deliveries[0].text).toContain('不可用');
    expect(h.deliveries[0].text).toContain('still-running');
  });

  it('bg_status 增量超预算：头尾截断 + 日志路径；readOffset 全量推进不重复', async () => {
    const h = makeHarness();
    const { child, id } = h.spawn({});
    child.stdout.emit('data', 'HEAD' + 'y'.repeat(BG_STATUS_MAX_CHARS + 2_000) + 'TAIL');
    const tool = createBgStatusTool(h.registry);
    const r1 = expectWithText(await tool.execute!({ taskId: id } as never, {} as never));
    expect(r1.text).toContain('HEAD');
    expect(r1.text).toContain('TAIL');
    expect(r1.text).toContain('省略中段');
    expect(r1.text).toContain(h.registry.get(id)!.logPath!);
    const r2 = expectWithText(await tool.execute!({ taskId: id } as never, {} as never));
    expect(r2.text).toContain('无新增输出');
    expect(r2.text).not.toContain('省略中段');
  });

  it('完成通知始终带完整日志路径', async () => {
    const h = makeHarness();
    const { child, id } = h.spawn({});
    child.emit('close', 0);
    await flushAggregation();
    expect(h.deliveries.length).toBe(1);
    expect(h.deliveries[0].text).toContain(`完整输出日志: ${h.registry.get(id)!.logPath}`);
  });

  it('周期汇报增量被截断时附带日志路径，未截断时不带', async () => {
    const h = makeHarness();
    const { child } = h.spawn({ intervalMs: 60_000, quietAfterMs: 300_000 });
    await vi.advanceTimersByTimeAsync(20_000);
    child.stdout.emit('data', 'z'.repeat(BG_NOTIFY_TAIL_CHARS + 100));
    await vi.advanceTimersByTimeAsync(40_000); // t=60k：interval 到期
    await flushAggregation();
    expect(h.deliveries.length).toBe(1);
    expect(h.deliveries[0].text).toContain('周期汇报');
    expect(h.deliveries[0].text).toContain('…');
    expect(h.deliveries[0].text).toContain('完整输出日志');

    // 小增量（未截断）：不附路径行，避免常态噪声
    child.stdout.emit('data', 'small\n');
    await vi.advanceTimersByTimeAsync(60_000);
    await flushAggregation();
    expect(h.deliveries.length).toBe(2);
    expect(h.deliveries[1].text).toContain('small');
    expect(h.deliveries[1].text).not.toContain('完整输出日志');
  });
});

describe('bg_kill / bg_tune / bg_write 工具面', () => {
  it('kill 目标已结束时返回终态和尾部输出', async () => {
    const h = makeHarness();
    const { child, id } = h.spawn();
    child.stdout.emit('data', 'final output\n');
    child.emit('close', 7);
    const tool = createBgKillTool(h.registry);

    const result = await tool.execute!({ taskId: id } as never, {} as never) as string;
    expect(result).toContain('已结束');
    expect(result).toContain('退出码 7');
    expect(result).toContain('final output');
  });

  it('bg_tune 调整节奏返回自解释回执，clamp 到下限，缺调整项报错', async () => {
    const h = makeHarness();
    const { id } = h.spawn({});
    const tool = createBgTuneTool(h.registry);

    const out = await tool.execute!({ taskId: id, intervalSec: 300, quietAfterSec: 30 } as never, {} as never) as string;
    expect(out).toContain('每 300s 一条运行汇报');
    expect(out).toContain('静默 30s 起提醒');

    const out2 = await tool.execute!({ taskId: id, intervalSec: 5 } as never, {} as never) as string;
    expect(out2).toContain('每 60s 一条运行汇报'); // 低于下限按 60

    const out3 = await tool.execute!({ taskId: id } as never, {} as never) as string;
    expect(out3).toContain('未指定调整项');
  });

  it('bg_write 写入运行中任务的 stdin，终态任务返回失败原因', async () => {
    const h = makeHarness();
    const { child, id } = h.spawn({});
    const tool = createBgWriteTool(h.registry);

    const out = await tool.execute!({ taskId: id, text: 'y\n' } as never, {} as never) as string;
    expect(out).toContain('已写入');
    expect((child.stdin.write as ReturnType<typeof vi.fn>).mock.calls.at(-1)).toEqual(['y\n']);

    child.emit('close', 0);
    const out2 = await tool.execute!({ taskId: id, text: 'y\n' } as never, {} as never) as string;
    expect(out2).toContain('写入失败');
  });
});

describe('汇报间隔锚点', () => {
  it('首条"距启动"，之后"距上次汇报"', async () => {
    const h = makeHarness();
    h.spawn({ intervalMs: 60_000, quietAfterMs: 120_000 });

    await vi.advanceTimersByTimeAsync(60_000); // 首条节拍（未有汇报，锚点=启动）
    await flushAggregation();
    expect(h.deliveries.length).toBe(1);
    expect(h.deliveries[0].text).toContain('距启动 1m');
    expect(h.deliveries[0].text).not.toContain('距上次汇报');

    await vi.advanceTimersByTimeAsync(60_000); // 第二条节拍（锚点=上一条汇报）
    await flushAggregation();
    expect(h.deliveries.length).toBe(2);
    expect(h.deliveries[1].text).toContain('距上次汇报 1m');
    expect(h.deliveries[1].text).not.toContain('距启动'); // 锚点不再回退到启动
  });
});

describe('bg_tune then=standby 待命请求', () => {
  it('requestStandby 登记一次性请求，consumeStandbyRequest 读即消费（需真实可等工作）', () => {
    const h = makeHarness();
    expect(h.access.consumeStandbyRequest()).toBe(false); // 初始无请求
    h.access.requestStandby();
    expect(h.access.consumeStandbyRequest()).toBe(false); // 无登记工作：空待命不生效
    h.spawn({}); // 登记真实工作
    h.access.requestStandby();
    expect(h.access.consumeStandbyRequest()).toBe(true); // 读即消费
    expect(h.access.consumeStandbyRequest()).toBe(false); // 一次性
  });

  it('then=standby 且带节奏参数：调整 + 待命回执', async () => {
    const h = makeHarness();
    const { id } = h.spawn({});
    const tool = createBgTuneTool(h.registry, h.access);

    const out = await tool.execute!({ taskId: id, intervalSec: 300, then: 'standby' } as never, {} as never) as string;
    expect(out).toContain('每 300s 一条运行汇报');
    expect(out).toContain('已进入待命');
    expect(out).toContain('本回合到此结束');
    expect(out).toContain('完整结果立即送达');
    expect(h.access.consumeStandbyRequest()).toBe(true);
  });

  it('仅 then=standby（无节奏参数）：节奏不动，作为显式待命收尾', async () => {
    const h = makeHarness();
    const { id } = h.spawn({ intervalMs: 120_000, quietAfterMs: 60_000 });
    const tool = createBgTuneTool(h.registry, h.access);

    const out = await tool.execute!({ taskId: id, then: 'standby' } as never, {} as never) as string;
    expect(out).toContain('节奏未调整');
    expect(out).toContain('已进入待命');
    expect(h.access.consumeStandbyRequest()).toBe(true);
    const task = h.registry.get(id)!;
    expect(h.registry.snapshot(task).pace.intervalMs).toBe(120_000); // 节奏未被改动
  });

  it('then=standby 之外的取值忽略（不待命）', async () => {
    const h = makeHarness();
    const { id } = h.spawn({});
    const tool = createBgTuneTool(h.registry, h.access);

    const out = await tool.execute!({ taskId: id, intervalSec: 300, then: 'continue' } as never, {} as never) as string;
    expect(out).toContain('每 300s 一条运行汇报');
    expect(out).not.toContain('已进入待命');
    expect(h.access.consumeStandbyRequest()).toBe(false);
  });
});

describe('bg_watch 关键词监控', () => {
  it('订阅后新输出命中：立即通知（含增量与锚点），一次性消耗', async () => {
    const h = makeHarness();
    const { child, id } = h.spawn({ intervalMs: 300_000, quietAfterMs: 300_000 });

    const r = h.registry.subscribeKeywordWatch(id, 'ERROR');
    expect(r.scheduled).toBe(true);

    child.stdout.emit('data', 'build step 1 ok\n');
    child.stdout.emit('data', 'FATAL ERROR: link failed\n');
    await flushAggregation();
    expect(h.deliveries.length).toBe(1);
    expect(h.deliveries[0].text).toContain('关键词命中');
    expect(h.deliveries[0].text).toContain('"ERROR"');
    expect(h.deliveries[0].text).toContain('订阅已消耗');
    expect(h.deliveries[0].text).toContain('距启动'); // 首条锚点
    expect(h.deliveries[0].text).toContain('link failed'); // 增量携带命中上下文
    expect(h.deliveries[0].text).toContain('下次自动汇报'); // 节奏预告照常

    // 一次性：再次出现同一关键词不再通知
    child.stdout.emit('data', 'another ERROR here\n');
    await flushAggregation();
    expect(h.deliveries.length).toBe(1);
  });

  it('只匹配订阅之后的新输出：订阅前的出现不触发', async () => {
    const h = makeHarness();
    const { child, id } = h.spawn({ intervalMs: 300_000, quietAfterMs: 300_000 });

    child.stdout.emit('data', 'old ERROR in old output\n');
    const r = h.registry.subscribeKeywordWatch(id, 'ERROR');
    expect(r.scheduled).toBe(true);

    child.stdout.emit('data', 'no match here\n');
    await flushAggregation();
    expect(h.deliveries.length).toBe(0); // 订阅前的 ERROR 不算

    child.stdout.emit('data', 'fresh ERROR appears\n');
    await flushAggregation();
    expect(h.deliveries.length).toBe(1);
    expect(h.deliveries[0].text).toContain('关键词命中');
    // 注：匹配范围 = 订阅后新输出（上面的 0 条已证明旧 ERROR 不触发）；
    // 通知增量走通知游标（含订阅前的未通知输出），给模型完整上下文。
    expect(h.deliveries[0].text).toContain('old ERROR');
    expect(h.deliveries[0].text).toContain('fresh ERROR');
  });

  it('关键词跨输出块边界仍命中（扫描起点回退一个关键词长度）', async () => {
    const h = makeHarness();
    const { child, id } = h.spawn({ intervalMs: 300_000, quietAfterMs: 300_000 });

    h.registry.subscribeKeywordWatch(id, 'failed');
    child.stdout.emit('data', 'build fai'); // 第一块，不含完整关键词
    await flushAggregation();
    expect(h.deliveries.length).toBe(0);
    child.stdout.emit('data', 'led again\n'); // 第二块，与前块拼接后命中
    await flushAggregation();
    expect(h.deliveries.length).toBe(1);
    expect(h.deliveries[0].text).toContain('关键词命中');
  });

  it('空/超长关键词拒绝；终态任务返回终态（终态优先于参数校验）', async () => {
    const h = makeHarness();
    const { child, id } = h.spawn({});
    expect(() => h.registry.subscribeKeywordWatch(id, '')).toThrow(/不能为空/);
    expect(() => h.registry.subscribeKeywordWatch(id, '   ')).toThrow(/不能为空/);
    expect(() => h.registry.subscribeKeywordWatch(id, 'x'.repeat(21))).toThrow(/过长/);
    expect(() => h.registry.subscribeKeywordWatch('bg-404', 'ok')).toThrow(/未找到/);

    h.registry.subscribeKeywordWatch(id, 'ok');
    child.emit('close', 0);
    const r = h.registry.subscribeKeywordWatch(id, ''); // 终态优先：不抛参数错
    expect(r.scheduled).toBe(false);
    expect(r.snapshot.status).toBe('done');
  });

  it('重复订阅覆盖：旧关键词不触发，新关键词触发', async () => {
    const h = makeHarness();
    const { child, id } = h.spawn({ intervalMs: 300_000, quietAfterMs: 300_000 });

    h.registry.subscribeKeywordWatch(id, 'OLD');
    const r = h.registry.subscribeKeywordWatch(id, 'NEW'); // 覆盖
    expect(r.keyword).toBe('NEW');

    child.stdout.emit('data', 'OLD appears\n');
    await flushAggregation();
    expect(h.deliveries.length).toBe(0); // 旧关键词已失效

    child.stdout.emit('data', 'NEW appears\n');
    await flushAggregation();
    expect(h.deliveries.length).toBe(1);
    expect(h.deliveries[0].text).toContain('"NEW"');
  });

  it('周期汇报不消耗关键词订阅（目的不同：未命中即未达成）', async () => {
    const h = makeHarness();
    const { child, id } = h.spawn({ intervalMs: BG_MIN_INTERVAL_MS, quietAfterMs: 300_000 });

    h.registry.subscribeKeywordWatch(id, 'FAIL');
    await vi.advanceTimersByTimeAsync(BG_MIN_INTERVAL_MS); // t=60s：周期汇报
    await flushAggregation();
    expect(h.deliveries.length).toBe(1);
    expect(h.deliveries[0].text).toContain('周期汇报');

    child.stdout.emit('data', 'test FAIL\n'); // 命中
    await flushAggregation();
    expect(h.deliveries.length).toBe(2);
    expect(h.deliveries[1].text).toContain('关键词命中');
  });

  it('工具面：订阅即登记一次性待命（旧订阅不驱动后续轮次），running/终态回执正确', async () => {
    const h = makeHarness();
    const { child, id } = h.spawn({ intervalMs: 300_000, quietAfterMs: 300_000 });
    const tool = createBgWatchTool(h.registry, h.access);

    const out = await tool.execute!({ taskId: id, keyword: 'FAIL' } as never, {} as never) as string;
    expect(out).toContain('已订阅关键词监控');
    expect(out).toContain('"FAIL"');
    expect(out).toContain('一次性订阅');
    expect(out).toContain('本回合到此结束');
    expect(out).toContain('照常送达');
    // 订阅当轮显式登记待命（读即消费）；消费后旧订阅仍挂（持续通知），但
    // 不再驱动流程决策——后续轮次不被未命中的旧 watch 误停。
    expect(h.access.consumeStandbyRequest()).toBe(true);
    expect(h.registry.get(id)!.watchKeyword).toBe('FAIL');

    child.emit('close', 0);
    const out2 = await tool.execute!({ taskId: id, keyword: 'FAIL' } as never, {} as never) as string;
    expect(out2).toContain('已结束');
    expect(out2).toContain('已完成');
    // 终态回执不登记待命。
    expect(h.access.consumeStandbyRequest()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 真实子进程（交互语义）
// ---------------------------------------------------------------------------

describe('前台语义（真实子进程）', () => {
  beforeEach(() => {
    setChildTerminatorForTests(null);
  });
  it('超时转后台：进程不被打断，收养进 registry', async () => {
    vi.useRealTimers();
    const h = makeHarness();
    const controller = new AbortController();
    const runP = runForegroundWithBudget(
      {
        command: 'sleep 5; echo late',
        workdir,
        bashPath: findGitBashPath()!,
        resourceRoot: process.cwd(),
        budgetMs: 500,
        signal: controller.signal,
        termination: () => 'timeout',
      },
      (child, pre) => h.registry.register(child, {
        command: 'sleep 5; echo late',
        workdir,
        access: h.access,
        intervalMs: 500,
        quietAfterMs: 500,
        inherited: true,
        preOutput: pre.stdout,
      }),
    );
    await new Promise((r) => setTimeout(r, 600));
    controller.abort();
    const run = await runP;

    expect(run.adoptedTask).not.toBeNull();
    expect(run.outcome.kind).toBe('aborted');
    const s = h.registry.snapshot(run.adoptedTask!);
    expect(s.status).toBe('running');
    expect(s.pace.intervalMs).toBe(500);
    expect(s.inheritedPace).toBe(true);

    // 清理：kill 收养任务。
    h.registry.kill(run.adoptedTask!.id);
    await new Promise((r) => setTimeout(r, 200));
  }, 10_000);

  it('用户打断：kill + terminated（ADR-0005 语义不变）', async () => {
    vi.useRealTimers();
    const controller = new AbortController();
    const runP = runForegroundWithBudget(
      {
        command: 'sleep 5',
        workdir,
        bashPath: findGitBashPath()!,
        resourceRoot: process.cwd(),
        budgetMs: 30_000,
        signal: controller.signal,
        termination: () => 'user',
      },
      () => {
        throw new Error('user interrupt should not adopt');
      },
    );
    await new Promise((r) => setTimeout(r, 300));
    controller.abort();
    const run = await runP;

    expect(run.adoptedTask).toBeNull();
    expect(run.outcome.kind).toBe('terminated');
  }, 10_000);
});

describe('工具集成（真实子进程）', () => {
  beforeEach(() => {
    setChildTerminatorForTests(null);
  });
  it('bash_bg 捕获窗内完成 → 直返结果与退出码', async () => {
    vi.useRealTimers();
    const h = makeHarness();
    const tool = createBashBgTool('test bg', {
      workdir,
      bashPath: findGitBashPath()!,
      resourceRoot: process.cwd(),
      registry: h.registry,
      access: h.access,
    });
    const out = await tool.execute!({ command: 'echo fast-done' } as never, {} as never) as string;
    expect(out).toContain('fast-done');
    expect(out).toContain('退出码 0');
    expect(h.registry.list().length).toBe(0);
  }, 10_000);

  it('bash_bg 默认使用 90/60 秒节奏且无需传入节奏参数', async () => {
    vi.useRealTimers();
    const h = makeHarness();
    const tool = createBashBgTool('test bg', {
      workdir,
      bashPath: findGitBashPath()!,
      resourceRoot: process.cwd(),
      registry: h.registry,
      access: h.access,
    });
    const r = expectWithText(await tool.execute!({ command: 'sleep 5' } as never, {} as never));
    const task = h.registry.get('bg-1')!;
    expect(r.text).toContain('90s');
    expect(r.text).toContain('60s');
    expect((r.display as Record<string, unknown>).kind).toBe('bg-started');
    expect(task.pace).toEqual({ intervalMs: 90_000, quietAfterMs: 60_000 });
    h.registry.kill(task.id);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }, 10_000);

  it('bash_bg 捕获窗内失败时错误显式包含退出码', async () => {
    vi.useRealTimers();
    const h = makeHarness();
    const tool = createBashBgTool('test bg', {
      workdir,
      bashPath: findGitBashPath()!,
      resourceRoot: process.cwd(),
      registry: h.registry,
      access: h.access,
    });
    await expect(tool.execute!({ command: 'exit 7' } as never, {} as never))
      .rejects.toThrow('退出码 7');
    expect(h.registry.list().length).toBe(0);
  }, 10_000);

  it('bash 前台超预算 → 工具返回转后台文案且进程存活', async () => {
    vi.useRealTimers();
    const h = makeHarness();
    const tool = createShellCommandTool('test bash', {
      workdir,
      bashPath: findGitBashPath()!,
      resourceRoot: process.cwd(),
      timeoutMs: 400,
      registry: h.registry,
      access: h.access,
    });
    const controller = new AbortController();
    // 直调 execute 没有 executor 计时：模拟 executor 400ms 后超时 abort。
    setTimeout(() => controller.abort(), 400).unref?.();
    const r = expectWithText(await tool.execute!(
      { command: 'sleep 3; echo survived' } as never,
      { signal: controller.signal, timeoutMs: 400, termination: () => 'timeout' } as never,
    ));

    expect(r.text).toContain('已转为后台任务');
    // 命令回显含 'survived' 字样是预期的；断言的是命令输出未随返回（独立行出现）。
    expect(r.text).not.toMatch(/^survived$/m);
    expect((r.display as Record<string, unknown>).kind).toBe('bg-started');
    const list = h.registry.list();
    expect(list.length).toBe(1);
    expect(list[0].status).toBe('running');
    expect(list[0].inheritedPace).toBe(true);

    h.registry.kill(list[0].id);
    await new Promise((r) => setTimeout(r, 200));
  }, 10_000);
});

afterEach(() => {
  // 真实子进程用例后兜底清理（防止孤儿进程影响后续用例）。
});

describe('命令构造', () => {
  it('后台命令永不加 stdin 防挂起重定向（bg_write 需要可写的 stdin）', () => {
    // 旧行为：shouldAddStdinRedirect 对无重定向命令恒 true，等待输入的
    // 命令（cat / read / node stdin）全部立即 EOF 退出，stdin 写入失效。
    const inv = buildBashInvocation('cat', {
      resourceRoot: 'D:/test',
      bashPath: 'bash',
    });
    const cmdline = inv.args.join(' ');
    // bashrc 加载的 2>/dev/null（stderr 抑制）合法存在；只禁 stdin 重定向形态。
    expect(cmdline).not.toMatch(/<\s*\/dev\/null/);
    expect(cmdline).toContain('cat');
  });
});

process.on('exit', () => {
  try { rmSync(workdir, { recursive: true, force: true }); } catch { /* best effort */ }
});
