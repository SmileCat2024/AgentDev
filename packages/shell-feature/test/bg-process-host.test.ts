/**
 * Windows 进程托管：真实进程测试
 *
 * 覆盖：
 * - 终止后台任务时，npm run dev 起的服务进程一起退出。Git Bash 启动自带的程序
 *   （sleep、sh、npm 的包装脚本）时，从那一环起的进程不在 bash 的进程树里，
 *   按进程树终止够不到它们。
 * - 托管命令的生命周期：命令能活过 5 秒（指令回执的看门狗必须随回执撤销），
 *   以及托管进程退出时仍在跑的命令要如实报为异常终止，而不是「已完成」。
 *
 * 安全约束：测试只经自己持有的句柄（登记表、ChildProcess）结束进程，不按 PID
 * 或命令行搜索进程。长跑的子进程带自毁时限，清理失败时自行退出。
 */

import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BackgroundAccess, isWithDisplayResult } from '@agentdevjs/core';
import type { Tool, WakeupDeliveryEvent } from '@agentdevjs/core';
import { BG_AGGREGATION_WINDOW_MS, BgRegistry, runForegroundWithBudget } from '../src/bg-core.js';
import { processHostOf, stopJobHolderForTests } from '../src/bg-process-host.js';
import { createBashBgTool, ShellFeature } from '../src/index.js';
import { findGitBashPath } from '../src/tools.js';
import { makeRevocationHost, settledTurn, type RevocationHost } from './helpers/revocation-host.js';

/** 服务进程的自毁时限（秒）：要长过整条用例，包括终止后的等待预算。 */
const DEV_SERVER_LIFE_SECONDS = 60;
/** 终止后等服务进程退出的预算（毫秒）。 */
const EXIT_BUDGET_MS = 8_000;
/** 长跑脚本每拍输出的前缀与收尾标志（与 helpers/bg-longrun.mjs 对齐）。 */
const LONG_TICK = 'LONG_TICK';
const LONG_DONE = 'LONG_DONE';
/**
 * 让托管命令跑过 5 秒缺陷阈值的时间（秒）。命令只比阈值长一点，缺陷 1 存在时
 * 必被截断，修复后仍能正常跑完。
 */
const LONG_RUN_SECONDS = 6.5;

const toPosix = (p: string) => p.replaceAll('\\', '/');

function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM：进程存在，只是无权发信号。
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** PID 仍被占用时核对命令行：复用了这个 PID 的其他进程不算服务进程存活。 */
function isDevServer(pid: number): boolean {
  const r = spawnSync('powershell', [
    '-NoProfile', '-NonInteractive', '-Command',
    `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').CommandLine`,
  ], { encoding: 'utf8' });
  return (r.stdout ?? '').includes('bg-devserver.mjs');
}

async function waitUntil(predicate: () => boolean, budgetMs: number, stepMs: number): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  while (!predicate()) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return true;
}

interface DevServerTask {
  dir: string;
  pidFile: string;
  feature: ShellFeature;
  registry: BgRegistry;
  host: RevocationHost;
  taskId: string;
}

const live: DevServerTask[] = [];
const failedDirs = new Set<string>();

/** 经真实的 bash_bg 工具启动 npm run dev，返回登记的任务与记录服务进程 PID 的文件。 */
async function startDevServerTask(bindToTurn: boolean, turnId: string): Promise<DevServerTask> {
  const dir = mkdtempSync(join(tmpdir(), 'agentdev-shell-host-'));
  const pidFile = join(dir, 'devserver.pid');
  const script = toPosix(fileURLToPath(new URL('./helpers/bg-devserver.mjs', import.meta.url)));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'shell-host-test',
    version: '0.0.0',
    scripts: { dev: `node "${script}" "${toPosix(pidFile)}" ${DEV_SERVER_LIFE_SECONDS}` },
  }));

  const host = makeRevocationHost(() => turnId);
  const feature = new ShellFeature({ workspaceDir: dir, bindBackgroundTasksToTurn: bindToTurn });
  await feature.getAsyncTools({
    agentId: 'agent-shell-host',
    config: {},
    logger: console,
    featureConfig: { powershellEnabled: false },
    getFeature: () => undefined,
    registerTool: () => {},
    dataSourceRegistry: {},
  } as never);
  const registry = feature.getBgRegistry();
  const access = feature.getBackgroundAccess();
  const bashPath = findGitBashPath();
  if (!registry || !access || !bashPath) throw new Error('本机没有可用的 Bash，无法运行真实进程测试');
  feature.registerPendingWorkOnCallStart({ agent: host } as never);

  const tool = createBashBgTool('test bg', { workdir: dir, bashPath, resourceRoot: process.cwd(), registry, access });
  const started = await tool.execute!({ command: 'npm run dev' } as never, {} as never);
  const running = registry.list().filter((snapshot) => snapshot.status === 'running');
  if (running.length !== 1) {
    failedDirs.add(dir);
    throw new Error(`npm run dev 没有留在后台运行。保留临时目录以便诊断：${dir}。工具结果：${JSON.stringify(started)}`);
  }
  const task: DevServerTask = { dir, pidFile, feature, registry, host, taskId: running[0]!.id };
  live.push(task);
  if (!await waitUntil(() => existsSync(pidFile), 15_000, 100)) {
    failedDirs.add(dir);
    throw new Error(`服务进程 15 秒内没有写出 PID 文件。保留临时目录以便诊断：${dir}。任务输出：${registry.tail(registry.get(task.taskId)!, 2_000)}`);
  }
  return task;
}

/** 长跑用例的环境（登记表 + 接入 + 通知捕获 + bash_bg 工具桩）。 */
interface LongRunEnv {
  dir: string;
  pidFile: string;
  script: string;
  registry: BgRegistry;
  access: BackgroundAccess;
  deliveries: WakeupDeliveryEvent[];
  tool: Tool;
}

const longRunEnvs: LongRunEnv[] = [];

/** 每条长跑用例自建登记表与接入：通知捕获不依赖视图宿主，避免跨用例串扰。 */
function makeLongRunEnv(): LongRunEnv | null {
  const bashPath = findGitBashPath();
  if (!bashPath) return null;
  const dir = mkdtempSync(join(tmpdir(), 'agentdev-shell-longrun-'));
  const pidFile = join(dir, 'longrun.pid');
  const script = toPosix(fileURLToPath(new URL('./helpers/bg-longrun.mjs', import.meta.url)));
  const deliveries: WakeupDeliveryEvent[] = [];
  const registry = new BgRegistry({ enableExitGuard: false });
  const access = new BackgroundAccess({
    source: 'shell',
    deliver: async (event) => { deliveries.push(event); },
    aggregationWindowMs: BG_AGGREGATION_WINDOW_MS,
    onWorkRelease: () => registry.trimDone(),
  });
  const tool = createBashBgTool('test bg', {
    workdir: dir,
    bashPath,
    resourceRoot: process.cwd(),
    registry,
    access,
  });
  const env: LongRunEnv = { dir, pidFile, script, registry, access, deliveries, tool };
  longRunEnvs.push(env);
  return env;
}

/** 长跑脚本的命令行（单引号包裹路径，交给 quoteShellCommand 处理）。 */
function longRunCommand(env: LongRunEnv, seconds: number): string {
  return `node '${env.script}' '${env.pidFile}' ${seconds}`;
}

afterEach(async () => {
  for (const env of longRunEnvs.splice(0)) {
    env.registry.dispose();
    env.access.dispose();
    try { rmSync(env.dir, { recursive: true, force: true }); } catch { /* 目录仍被占用 */ }
  }
  for (const t of live.splice(0)) {
    t.registry.dispose();
    await t.feature.onDestroy();
    // 服务进程的工作目录在这里：它还活着时目录删不掉，留给自毁时限处理。
    try { rmSync(t.dir, { recursive: true, force: true }); } catch { /* 目录仍被占用 */ }
  }
  for (const dir of failedDirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 失败目录保留供失败报告读取 */ }
  }
  failedDirs.clear();
});

describe.skipIf(process.platform !== 'win32')('Windows 进程托管（真实进程）', () => {
  it('配置开启时，终止后台任务会结束 npm run dev 的服务进程', async () => {
    const t = await startDevServerTask(true, 'turn-a');
    const devServerPid = Number(readFileSync(t.pidFile, 'utf8'));
    expect(pidExists(devServerPid)).toBe(true);
    expect(isDevServer(devServerPid)).toBe(true);

    t.host.revoke('turn-a');
    await t.feature.settleOwnedBackgroundTasks(settledTurn('turn-a', true));

    expect(t.registry.snapshot(t.registry.get(t.taskId)!).status).toBe('killed');
    const gone = await waitUntil(() => !pidExists(devServerPid), EXIT_BUDGET_MS, 100);
    expect(gone || !isDevServer(devServerPid)).toBe(true);
  }, 30_000);

  it('配置关闭时，撤销和收口不会结束后台任务或服务进程', async () => {
    const t = await startDevServerTask(false, 'turn-a');
    const devServerPid = Number(readFileSync(t.pidFile, 'utf8'));
    expect(pidExists(devServerPid)).toBe(true);
    expect(isDevServer(devServerPid)).toBe(true);

    t.host.revoke('turn-a');
    await t.feature.settleOwnedBackgroundTasks(settledTurn('turn-a', true));

    expect(t.registry.snapshot(t.registry.get(t.taskId)!).status).toBe('running');
    expect(pidExists(devServerPid)).toBe(true);
    expect(isDevServer(devServerPid)).toBe(true);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 托管命令的生命周期：回执定时器与托管进程退出后的如实上报
// ---------------------------------------------------------------------------

/**
 * 本机是否具备托管能力（Windows PowerShell 存在）。
 *
 * 只看环境前提，不看运行时状态：用一条探针命令判断会让用例退化成
 * 「托管已被缺陷弄坏 → 跳过 → 缺陷被掩盖」。
 */
function hostingSupported(): boolean {
  const builtin = join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe',
  );
  if (existsSync(builtin)) return true;
  return (process.env.PATH ?? '').split(';').some((dir) => dir && existsSync(join(dir, 'powershell.exe')));
}

/**
 * 等登记定下来：`pending` 是登记还在进行中。超时返回 null。
 *
 * 用例必须确认命令真的在 Job 里：回退到 tree 时命令不受托管进程牵连，
 * 「跑过 5 秒」会莫名其妙地通过，缺陷反而被掩盖。
 */
async function waitForHost(child: ChildProcess, budgetMs: number): Promise<string | null> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    const host = processHostOf(child);
    if (host !== null && host !== 'pending') return host;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return null;
}

describe.skipIf(process.platform !== 'win32')('托管命令生命周期（真实进程）', () => {
  it('后台任务跑过 5 秒后正常结束', async (ctx) => {
    const env = makeLongRunEnv();
    if (!env) { ctx.skip(); return; }
    // 环境能力判定：托管不可用时明确跳过，不误报通过。
    if (!hostingSupported()) { ctx.skip(); return; }

    const started = await env.tool.execute!(
      { command: longRunCommand(env, LONG_RUN_SECONDS) } as never,
      {} as never,
    );
    // bash_bg 走 withDisplay 双通道（生产路径由 executor 解包），这里显式解包。
    expect(isWithDisplayResult(started)).toBe(true);
    const startedText = (started as { text: string }).text;
    expect(startedText).toContain('后台任务已启动');
    const taskId = env.registry.list()[0]!.id;

    // 本机已证明托管可用，因此命令必须真的在 Job 里。回退到 tree 意味着托管进程
    // 在登记前就被杀了（缺陷 1 的症状）——那正是本条要抓的情形，不能跳过。
    const host = await waitForHost(env.registry.get(taskId)!.child!, 10_000);
    expect(host, '这条命令没有进 Job：托管进程在登记前就被结束，托管链路失效').toBe('job');

    // 轮询登记表直到任务离开 running：缺陷 1 存在时命令活不到 6.5 秒。
    const settled = await waitUntil(
      () => env.registry.snapshot(env.registry.get(taskId)!).status !== 'running',
      20_000,
      100,
    );
    expect(settled, `任务 20 秒内没有结束：${env.registry.tail(env.registry.get(taskId)!, 2_000)}`).toBe(true);

    const snapshot = env.registry.snapshot(env.registry.get(taskId)!);
    const output = env.registry.tail(env.registry.get(taskId)!, 100_000);
    expect(snapshot.status).toBe('done');
    expect(snapshot.exitCode).toBe(0);
    expect(output).toContain(LONG_DONE);
    expect(output).not.toContain('异常终止');
  }, 30_000);

  it('前台命令跑过 5 秒后正常结束', async (ctx) => {
    const env = makeLongRunEnv();
    if (!env) { ctx.skip(); return; }
    if (!hostingSupported()) { ctx.skip(); return; }

    const run = await runForegroundWithBudget(
      {
        command: longRunCommand(env, LONG_RUN_SECONDS),
        workdir: env.dir,
        bashPath: findGitBashPath()!,
        resourceRoot: process.cwd(),
        budgetMs: 20_000,
      },
      () => { throw new Error('预算 20 秒时不应转后台'); },
    );

    expect(run.adoptedTask).toBeNull();
    expect(run.outcome.kind).toBe('completed');
    if (run.outcome.kind !== 'completed') return;
    // 退出码 0 同时说明命令没被提前杀掉，也说明没被判为异常终止。
    expect(run.outcome.code).toBe(0);
    expect(run.outcome.stdout).toContain(LONG_DONE);
  }, 30_000);

  // 托管进程的两条真实退出路径：kill（看门狗 / 外部结束）与 eof（本进程退出后
  // 它读到 stdin EOF 自行退出）。两条路径上命令都必须被报为异常终止。
  it.each(['kill', 'eof'] as const)('托管进程结束时（holder-%s），后台任务被报为异常终止', async (mode, ctx) => {
    const env = makeLongRunEnv();
    if (!env) { ctx.skip(); return; }
    if (!hostingSupported()) { ctx.skip(); return; }

    await env.tool.execute!(
      { command: longRunCommand(env, 60) } as never,
      {} as never,
    );
    const taskId = env.registry.list()[0]!.id;

    // 等到任务有输出（此时启动层已在 Job 里）再结束托管进程。
    const hasOutput = await waitUntil(
      () => env.registry.tail(env.registry.get(taskId)!, 10_000).includes(LONG_TICK),
      15_000,
      100,
    );
    expect(hasOutput, '任务 15 秒内没有产生任何输出').toBe(true);
    const taskChild = env.registry.get(taskId)!.child;
    expect(await waitForHost(taskChild, 10_000), '命令没有进 Job').toBe('job');

    const scriptPid = Number(readFileSync(env.pidFile, 'utf8'));
    expect(pidExists(scriptPid)).toBe(true);

    stopJobHolderForTests(mode);

    const settled = await waitUntil(
      () => env.registry.snapshot(env.registry.get(taskId)!).status !== 'running',
      10_000,
      100,
    );
    expect(settled, '托管进程退出后任务 10 秒内没有离开 running').toBe(true);

    const task = env.registry.get(taskId)!;
    const snapshot = env.registry.snapshot(task);
    expect(snapshot.exitCode).toBeNull();
    expect(env.registry.tail(task, 10_000)).toContain('托管进程已退出，命令被强制结束（未正常跑完）');
    // 命令进程确实已随 Job 结束。
    expect(await waitUntil(() => !pidExists(scriptPid), 10_000, 100)).toBe(true);

    // 终态通知文本：异常终止而非已完成（聚合窗口内投递）。
    const notified = await waitUntil(
      () => env.deliveries.some((event) => event.workIds.includes(taskId)),
      5_000,
      50,
    );
    expect(notified, '任务的终态通知没有投递').toBe(true);
    const notice = env.deliveries.find((event) => event.workIds.includes(taskId))!;
    expect(notice.text).toContain('异常终止');
    expect(notice.text).not.toContain('已完成');
  }, 30_000);

  it.each(['kill', 'eof'] as const)('托管进程结束时（holder-%s），前台命令按失败返回', async (mode, ctx) => {
    const env = makeLongRunEnv();
    if (!env) { ctx.skip(); return; }
    if (!hostingSupported()) { ctx.skip(); return; }

    // 前台路径自己 spawn，托管方式的核对交给后面的 waitForHost。
    const runP = runForegroundWithBudget(
      {
        command: longRunCommand(env, 60),
        workdir: env.dir,
        bashPath: findGitBashPath()!,
        resourceRoot: process.cwd(),
        budgetMs: 30_000,
      },
      () => { throw new Error('预算 30 秒时不应转后台'); },
    );

    // 命令已启动（脚本写出 PID）后再等一拍输出，确保部分输出已产生。
    expect(await waitUntil(() => existsSync(env.pidFile), 15_000, 50), '命令 15 秒内没有启动').toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 1_200));

    stopJobHolderForTests(mode);
    const run = await runP;

    expect(run.adoptedTask).toBeNull();
    expect(run.outcome.kind).toBe('completed');
    if (run.outcome.kind !== 'completed') return;
    expect(run.outcome.code).toBe(-1);
    expect(run.outcome.stderr).toContain('托管进程已退出，命令被强制结束（未正常跑完）');
    expect(run.outcome.stdout).toContain(LONG_TICK);
  }, 30_000);
});
