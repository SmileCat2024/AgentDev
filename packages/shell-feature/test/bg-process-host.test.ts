/**
 * Windows 进程托管：真实进程测试
 *
 * 覆盖：
 * - 终止后台任务时，npm run dev 起的服务进程一起退出。Git Bash 启动自带的程序
 *   （sleep、sh、npm 的包装脚本）时，从那一环起的进程不在 bash 的进程树里，
 *   按进程树终止够不到它们。
 *
 * 安全约束：测试只经自己持有的句柄（登记表、ChildProcess）结束进程，不按 PID
 * 或命令行搜索进程。长跑的子进程带自毁时限，清理失败时自行退出。
 */

import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BgRegistry } from '../src/bg-core.js';
import { createBashBgTool, ShellFeature } from '../src/index.js';
import { findGitBashPath } from '../src/tools.js';
import { makeRevocationHost, settledTurn, type RevocationHost } from './helpers/revocation-host.js';

/** 服务进程的自毁时限（秒）：要长过整条用例，包括终止后的等待预算。 */
const DEV_SERVER_LIFE_SECONDS = 60;
/** 终止后等服务进程退出的预算（毫秒）。 */
const EXIT_BUDGET_MS = 8_000;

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

afterEach(async () => {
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
