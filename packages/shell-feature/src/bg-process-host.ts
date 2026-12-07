/**
 * Windows 进程托管：把后台命令的进程树放进 Job Object
 *
 * 问题：Git Bash 启动自带的程序（sleep、sh、npm 的包装脚本）时，Windows 层面换一个
 * 新进程，原来的启动者随即退出。从那一环起，进程不在 bash 的进程树里，
 * `taskkill /T` 够不到。
 *
 * 做法：命令不直接启动，而是经一个启动层（node）启动。启动层读到 stdin 上的一个
 * 放行字节后才启动命令。宿主在这之前把启动层登记进 Job Object：Job 的成员资格在
 * 进程创建时继承，命令及其全部后代从创建起就在 Job 里。终止任务就是结束整个 Job。
 *
 * 约束（均为本机实测）：
 * - 登记必须早于启动层创建任何子进程。Git\bin\bash.exe 只是启动器，它会再创建
 *   真正执行命令的 bash，登记晚了那个 bash 就在 Job 外面。
 * - 启动层对 stdin 只做一次同步读。用流式接口读过之后，继承同一管道的 bash 不再
 *   执行命令。
 * - Node 提供给子进程的第 4 根管道在 Git Bash 下不可用，放行信号因此走 stdin。
 *
 * Job 的句柄在一个托管进程（Windows PowerShell）里，每个运行时进程一个。句柄带
 * KILL_ON_JOB_CLOSE：托管进程退出时，它登记的进程全部结束。托管进程的 stdin 接
 * 本进程，本进程退出后它读到 EOF 随即退出，后台任务因此不会比本进程活得久。
 *
 * 登记 PID 的安全性：登记的是本进程刚启动的子进程。本进程处理它的 exit 事件之前
 * 一直握着它的进程句柄，Windows 这期间不会把它的 PID 分给别的进程。登记的回执
 * 到达后再查一次 exit：启动层已退出就只解散 Job，不终止 Job 里的任何进程。
 *
 * 托管不可用（PowerShell 缺失、启动失败、登记失败）时退回按进程树终止，快照上
 * 标为 tree。设置 AGENTDEV_SHELL_BG_PROCESS_HOST=off 可以直接关掉托管。
 */

import { spawn, type ChildProcess } from 'child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { LAUNCHER_SOURCE } from './bg-launcher-source.js';

/**
 * 任务进程的托管方式。
 * - job：登记在 Job Object 里，终止时结束整个 Job
 * - tree：按进程树终止（托管不可用，脱离进程树的进程够不到）
 * - pending：登记进行中
 */
export type ProcessHost = 'pending' | 'job' | 'tree';

interface HostedChild {
  kind: ProcessHost | 'terminating';
  jobId: string | null;
  terminateRequested: boolean;
  termination?: Promise<boolean>;
  verifyExit: boolean;
  drained: boolean;
  released: boolean;
}

/** 关掉托管的开关值。 */
const DISABLE_ENV = 'AGENTDEV_SHELL_BG_PROCESS_HOST';
const RELEASE_BYTE = Buffer.from('r');
/** 托管进程就绪的等待上限。含 Add-Type 编译，本机实测约 0.4 秒。 */
const HOLDER_START_TIMEOUT_MS = 20_000;
const COMMAND_TIMEOUT_MS = 5_000;
/** 终止指令在托管进程里等 Job 清空的时间上限。客户端超时必须长于它。 */
const KILL_WAIT_MS = 2_000;

const hosted = new WeakMap<ChildProcess, HostedChild>();

/**
 * 托管进程退出时被强制结束的命令。
 *
 * 与 hosted 分开存放：托管层自己的 close 监听会 `hosted.delete(child)`，而命令
 * 的 close 事件可能晚于它被处理——标记必须在那之后仍查得到。用 WeakSet 而不是
 * 字段，还顺带让被标记的进程在不再被引用时自然回收。
 */
const terminatedByHostExit = new WeakSet<ChildProcess>();

export function processHostOf(child: ChildProcess | null | undefined): ProcessHost | null {
  const state = child ? hosted.get(child) : undefined;
  if (!state) return null;
  return state.kind === 'terminating' ? 'job' : state.kind;
}

/**
 * 命令由哪个托管进程登记进 Job。用于在命令的 close 早于托管进程 exit 回调被
 * 处理时补判死因（见 wasTerminatedByHostExit）。
 */
const hostedBy = new WeakMap<ChildProcess, ChildProcess>();

/**
 * 这条命令是否因托管进程退出而被强制结束（未正常跑完）。
 *
 * 退出码在这里不可信：Job 随句柄关闭而终止进程树时，启动层的 close 带的是 0。
 * 消费方命中本标记时必须按失败上报，而不是看退出码。
 *
 * 三层判定，按可靠性递减：
 * 1. 托管进程 stdout/stderr 的 `end` 与 `exit` 上打下的标记（`terminatedByHostExit`）。
 *    EOF 最早，是常态命中来源。
 * 2. 补判定：登记该命令的托管进程已退出（`killed` / `exitCode` / `signalCode`
 *    非空）。托管进程就是杀死命令的那一方，事实等价。
 * 3. 都不命中时返回 false。
 *
 * 补判定的覆盖面取决于 `killed` 何时置位：`kill()` 会同步置位，所以 `kill` 路径
 * 即使 EOF 与 `exit` 都还没来得及处理也能命中；**自行退出（stdin EOF）时
 * `killed` 保持 false、`exitCode` 要等 `exit` 回调被处理才有值**，这条补判定覆盖
 * 不了——这正是必须靠第 1 层 EOF 标记兜住的情形。
 */
export function wasTerminatedByHostExit(child: ChildProcess | null | undefined): boolean {
  if (!child) return false;
  if (terminatedByHostExit.has(child)) return true;
  const hostProc = hostedBy.get(child);
  if (hostProc && (hostProc.killed || hostProc.exitCode !== null || hostProc.signalCode !== null)) {
    terminatedByHostExit.add(child);
    return true;
  }
  return false;
}

/**
 * 已登记进 Job 且尚未关闭的托管命令。托管进程退出时按它逐个打标记。
 *
 * 只在命令的 close 事件里移除：那时 Job 要么已经随托管进程消失，要么已经解散。
 */
const jobMembers = new Set<ChildProcess>();

/**
 * 托管进程退出：它持有的 Job 句柄随之关闭，带 KILL_ON_JOB_CLOSE 的 Job 会终止
 * 其中所有进程。这些命令的死因是托管进程，而不是它们自己的退出码。
 *
 * 由 stdout/stderr 的 `end` 和 `exit` 共同驱动，因为没有一个在所有情况下都足够早：
 * - stdio 的 `end`（EOF）在托管进程句柄表被拆除时发出，与 Job 句柄关闭同一时刻，
 *   实测 16/16 早于命令的 `close`（早 3–19ms），是最早且稳定的信号。
 * - `exit` 要等托管进程全部线程结束，实测 16 次里 9 次晚于命令的 `close`——那时
 *   命令的退出码已是 0，看起来像正常完成。
 * - 命令自己的 `close`/`exit` 永远在成员死亡之后，不能用来判定死因。
 */
function markJobMembersTerminated(): void {
  for (const child of jobMembers) terminatedByHostExit.add(child);
}

/**
 * 经启动层启动命令并把启动层登记进 Job。返回的 ChildProcess 的 stdio 直通命令，
 * close 事件在命令及其后代不再占着管道时触发，退出码是命令的退出码。
 */
export function spawnHostedProcess(
  inv: { execPath: string; args: string[]; env: NodeJS.ProcessEnv },
  cwd: string,
  verifyExit = false,
): ChildProcess {
  const { NODE_OPTIONS, ...env } = inv.env;
  const child = spawn(
    process.execPath,
    ['--input-type=commonjs', '-e', LAUNCHER_SOURCE, inv.execPath, ...inv.args],
    {
      cwd,
      env: NODE_OPTIONS === undefined
        ? env
        : { ...env, NODE_OPTIONS: '', AGENTDEV_BG_LAUNCH_NODE_OPTIONS: NODE_OPTIONS },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  // 放行前启动层被终止时，写 stdin 会报 EPIPE，没有人接会崩掉本进程。
  child.stdin?.on('error', () => { /* 启动层已退出 */ });
  const state: HostedChild = { kind: 'pending', jobId: null, terminateRequested: false, verifyExit, drained: false, released: false };
  if (verifyExit) {
    // Even if the shell closes its pipes, descendants can still be alive.
    // For a tracked execution keep containment until the Job is empty.
    child.once('close', () => { void terminateHosted(child); });
  }
  hosted.set(child, state);
  child.once('close', () => {
    const terminated = wasTerminatedByHostExit(child);
    if (!verifyExit) hosted.delete(child);
    jobMembers.delete(child);
    if (verifyExit) return;
    // 因托管进程退出而结束的命令不必再发 dissolve：Job 已随句柄关闭而消失，
    // 现在的写法会为此白起一个新的托管进程。
    if (terminated) return;
    // 没有终止请求的结束：解散 Job 而不终止其中的进程，命令留下的后台进程照旧存活。
    // 终止请求在途时由终止指令关闭句柄，这里不能再动它。
    if (state.kind === 'job' && state.jobId !== null) {
      // The holder can exit between the child closing and this cleanup command.
      // This is best-effort resource cleanup and must never become an unhandled rejection.
      void holder.dissolve(state.jobId).catch(() => undefined);
    }
  });
  void host(child, state);
  return child;
}

async function host(child: ChildProcess, state: HostedChild): Promise<void> {
  let jobId: string | null = null;
  let inJob = false;
  try {
    if (process.env[DISABLE_ENV] === 'off') throw new Error(`${DISABLE_ENV}=off`);
    jobId = await holder.create();
    // create 与 assign 串行在同一条连接上，中间不会换托管进程；记下创建 Job 的
    // 那一个。命令的 close 可能早于托管进程的 exit 回调被处理，那时只能靠这条
    // 关联判定死因。
    const owner = holderProc;
    await holder.assign(jobId, child.pid);
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error('启动层在登记期间已退出');
    }
    state.kind = 'job';
    state.jobId = jobId;
    jobMembers.add(child);
    if (owner) hostedBy.set(child, owner);
    inJob = true;
  } catch (err) {
    state.kind = 'tree';
    if (state.verifyExit) {
      // No release byte was sent: the launcher cannot have started the command.
      state.drained = true;
      child.kill();
      return;
    }
    if (err instanceof Error) console.warn(`[shell-bg] 后台命令未纳入进程托管，终止时按进程树处理：${err.message}`);
  } finally {
    // 没有成为托管任务的 Job 一律解散：空 Job 不留句柄；启动层在登记期间退出的
    // Job 里可能是复用了这个 PID 的别的进程，只能解散，不能终止。
    if (jobId !== null && !inJob) await holder.dissolve(jobId).catch(() => undefined);
  }
  if (state.terminateRequested) {
    if (inJob) void terminateHosted(child);
    return;
  }
  child.stdin?.write(RELEASE_BYTE);
  state.released = true;
}

/**
 * 终止经托管启动的进程树。返回 null 表示调用方要自己按进程树终止：这个子进程
 * 没有走托管，或者托管不可用。返回的 Promise 在终止指令完成时落定，值为 Job 内
 * 的进程是否已全部退出。
 */
export function terminateHosted(child: ChildProcess): Promise<boolean> | null {
  const state = hosted.get(child);
  if (!state || state.kind === 'tree') return null;
  state.terminateRequested = true;
  // 还在等放行的启动层没有子进程，调用方现在按进程树终止就是完整的；登记完成后
  // host() 再结束一次 Job。
  if (state.kind === 'pending') return null;
  if (state.termination) return state.termination;
  state.kind = 'terminating';
  state.termination = holder.kill(state.jobId!).then(confirmed => {
    state.drained = confirmed;
    return confirmed;
  });
  return state.termination;
}

/** Only an empty Job (or a launcher that was never released) proves exit. */
export function hasHostedProcessDrained(child: ChildProcess): boolean {
  return hosted.get(child)?.drained === true;
}

export function canWriteHostedStdin(child: ChildProcess): boolean {
  const state = hosted.get(child);
  // Do not let a caller's input become the launcher's release byte.
  return !state || (state.released && !state.terminateRequested);
}

let holderProc: ChildProcess | null = null;

/**
 * 测试用：结束托管进程，用来验证它退出时登记过的进程随之终止。
 *
 * 两种结束方式对应运行时的两条真实退出路径：
 * - `kill`：主动结束托管进程（看门狗超时、外部结束）。`kill()` 同步把 `killed`
 *   置为 true。
 * - `eof`：关掉托管进程的 stdin。它脚本里的 `ReadLine()` 读到 `$null` 后结束
 *   循环、自行退出——这是本进程退出后托管进程的退出路径。`killed` 保持 false。
 */
export function stopJobHolderForTests(mode: 'kill' | 'eof' = 'kill'): void {
  if (mode === 'eof') {
    holderProc?.stdin?.end();
    return;
  }
  holderProc?.kill();
}

type HolderCommand = (line: string, timeoutMs?: number) => Promise<string>;

class JobHolder {
  private connection: Promise<HolderCommand> | null = null;
  private last: Promise<unknown> = Promise.resolve();

  /** 串行执行，一次只放一条指令在途，回执按顺序对应。 */
  private run<T>(op: (command: HolderCommand) => Promise<T>): Promise<T> {
    const result = this.last.then(async () => {
      this.connection ??= startHolder(() => { this.connection = null; });
      return op(await this.connection);
    });
    this.last = result.catch(() => undefined);
    return result;
  }

  create(): Promise<string> {
    return this.run(async (command) => {
      // Random IDs prevent delayed commands from an old holder addressing a
      // different Job after the holder restarts and its in-memory table resets.
      const id = randomUUID();
      const reply = await command(`create ${id}`);
      if (reply !== `ok ${id}`) throw new Error(`托管进程无法新建 Job：${reply}`);
      return id;
    });
  }

  async assign(jobId: string, pid: number | undefined): Promise<void> {
    if (pid === undefined) throw new Error('启动层没有 PID');
    await this.run(async (command) => expectOk(await command(`assign ${jobId} ${pid}`), '把进程登记进 Job'));
  }

  kill(jobId: string): Promise<boolean> {
    return this.run(async (command) => {
      const reply = await command(`kill ${jobId}`, COMMAND_TIMEOUT_MS + KILL_WAIT_MS);
      return reply === 'ok 0';
    }).catch(() => false);
  }

  async dissolve(jobId: string): Promise<void> {
    await this.run(async (command) => expectOk(await command(`dissolve ${jobId}`), '解散 Job'));
  }
}

const holder = new JobHolder();

function expectOk(reply: string, what: string): void {
  if (reply !== 'ok' && !reply.startsWith('ok ')) throw new Error(`托管进程${what}失败：${reply}`);
}

function unrefStream(stream: NodeJS.ReadableStream | NodeJS.WritableStream | null | undefined): void {
  const handle = (stream as (typeof stream & { _handle?: { unref?: () => void } }) | null | undefined)?._handle;
  handle?.unref?.();
}

function startHolder(onClosed: () => void): Promise<HolderCommand> {
  return new Promise<HolderCommand>((resolve, reject) => {
    const proc = spawn(
      powerShellPath(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', holderScriptCommand()],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );
    holderProc = proc;
    // 托管进程不单独撑住事件循环：本进程没有别的事要做时照常退出，它读到 EOF 随后退出。
    proc.unref();
    unrefStream(proc.stdin);
    unrefStream(proc.stdout);
    unrefStream(proc.stderr);

    interface Waiter {
      resolve: (line: string) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
    const waiters: Waiter[] = [];
    let buffer = '';
    let stderrTail = '';
    let ready = false;
    let alive = true;
    let request: HolderCommand;

    const startTimer = setTimeout(() => {
      proc.kill();
      failStart(new Error(`托管进程 ${HOLDER_START_TIMEOUT_MS} 毫秒内没有就绪。${stderrTail}`));
    }, HOLDER_START_TIMEOUT_MS);
    startTimer.unref?.();

    function failStart(err: Error): void {
      if (ready) return;
      ready = true;
      clearTimeout(startTimer);
      reject(err);
    }

    const exited = (err: Error) => {
      if (!alive) return;
      alive = false;
      onClosed();
      failStart(err);
      for (const waiter of waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(err);
      }
    };

    proc.stdin?.on('error', () => { /* 托管进程已退出 */ });
    proc.on('error', exited);
    // 托管进程退出 = 它的 Job 句柄关闭 = 登记过的命令被杀。标记打在三处，互为补充：
    // - stdout/stderr 的 `end`（EOF）最早且稳定：托管进程的句柄表被拆除时发出，与
    //   Job 句柄关闭是同一时刻，必然早于成员死亡（实测 16/16 早 3–19ms）。
    // - `exit` 可作后备，但它要等托管进程全部线程结束才发出，可能晚于因它而死的
    //   命令进程的 `close` 被处理（实测 16 次里 9 次如此）——那时的退出码是 0，
    //   看起来像正常完成。
    // - `close` 更晚（还要等 stdio 排空），不足以承担这个判定。
    proc.stdout?.on('end', markJobMembersTerminated);
    proc.stderr?.on('end', markJobMembersTerminated);
    proc.on('exit', markJobMembersTerminated);
    // Wait for stdio to drain before reading stderr: PowerShell reports script
    // errors as CLIXML and can write the useful payload after the `exit` event.
    proc.on('close', (code, signal) => exited(new Error(
      `托管进程已退出（退出码 ${code}，信号 ${signal ?? 'none'}）。${stderrTail}`,
    )));

    proc.stdout?.setEncoding('utf8');
    proc.stdout?.on('data', (chunk: string) => {
      buffer += chunk;
      for (let newline = buffer.indexOf('\n'); newline !== -1; newline = buffer.indexOf('\n')) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line === '') continue;
        if (!ready) {
          if (line === 'ready') {
            ready = true;
            clearTimeout(startTimer);
            resolve(request);
          }
          continue;
        }
        // 回执到了：先撤掉这条指令的看门狗。留着它会在 timeoutMs 后杀掉托管进程，
        // 连带结束它登记的全部命令（模块级单例，同进程的命令互相牵连）。
        const waiter = waiters.shift();
        if (waiter) {
          clearTimeout(waiter.timer);
          waiter.resolve(line);
        }
      }
    });
    proc.stderr?.setEncoding('utf8');
    proc.stderr?.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-4_000);
    });

    request = (line, timeoutMs = COMMAND_TIMEOUT_MS) => {
      if (!alive) return Promise.reject(new Error('托管进程已退出'));
      return new Promise<string>((res, rej) => {
        const waiter: Waiter = {
          resolve: res,
          reject: rej,
          // 没有回执说明托管进程卡住了：结束它，它登记的 Job 随之全部终止。
          timer: setTimeout(() => proc.kill(), timeoutMs),
        };
        waiter.timer.unref?.();
        waiters.push(waiter);
        proc.stdin?.write(line + '\n');
      });
    };
  });
}

/** 用系统自带的 Windows PowerShell。findPowerShellPath 服务于 PowerShell 工具，可能指向用户配置的路径。 */
function powerShellPath(): string {
  const builtin = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return existsSync(builtin) ? builtin : 'powershell.exe';
}

let encodedScript: string | null = null;
function holderScriptCommand(): string {
  encodedScript ??= Buffer.from(HOLDER_SCRIPT, 'utf16le').toString('base64');
  return encodedScript;
}

// 指令与回执（stdin 逐行进，stdout 逐行出）：
//   create <jobId>        -> ok <jobId>
//   assign <jobId> <pid>  -> ok | err <原因>
//   kill <jobId>          -> ok <等待后仍在 Job 里的进程数> | err <原因>
//   dissolve <jobId>      -> ok | err <原因>
// PowerShell 的 `$变量` 不带花括号，这段脚本放在模板字符串里。
const HOLDER_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class BgJobApi {
  [StructLayout(LayoutKind.Sequential)]
  public struct IO_COUNTERS { public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount; }
  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass, SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION {
    public long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime;
    public uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses;
  }
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int size);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool TerminateJobObject(IntPtr job, uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool QueryInformationJobObject(IntPtr job, int infoClass, out JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info, int size, out int returned);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, int processId);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr handle);

  const int ExtendedLimitInformation = 9;
  const int BasicAccountingInformation = 1;
  const uint KillOnJobClose = 0x2000;
  // PROCESS_SET_QUOTA | PROCESS_TERMINATE
  const uint AccessToAssign = 0x0100 | 0x0001;

  public static IntPtr Create() {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    info.BasicLimitInformation.LimitFlags = KillOnJobClose;
    if (!SetLimits(job, ref info)) { CloseHandle(job); throw new Win32Exception(Marshal.GetLastWin32Error()); }
    return job;
  }
  public static void Assign(IntPtr job, int processId) {
    IntPtr process = OpenProcess(AccessToAssign, false, processId);
    if (process == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
    try { if (!AssignProcessToJobObject(job, process)) throw new Win32Exception(Marshal.GetLastWin32Error()); }
    finally { CloseHandle(process); }
  }
  // 终止 Job 内全部进程，等到 Job 清空或超时，返回仍在 Job 里的进程数。
  public static uint TerminateAndWait(IntPtr job, int timeoutMs) {
    if (!TerminateJobObject(job, 1)) throw new Win32Exception(Marshal.GetLastWin32Error());
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info;
    int returned;
    int size = Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
    for (int waited = 0; ; waited += 10) {
      if (!QueryInformationJobObject(job, BasicAccountingInformation, out info, size, out returned)) throw new Win32Exception(Marshal.GetLastWin32Error());
      if (info.ActiveProcesses == 0 || waited >= timeoutMs) return info.ActiveProcesses;
      System.Threading.Thread.Sleep(10);
    }
  }
  // 去掉 KILL_ON_JOB_CLOSE：之后关闭句柄不会终止 Job 里的进程。
  public static void Dissolve(IntPtr job) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    if (!SetLimits(job, ref info)) throw new Win32Exception(Marshal.GetLastWin32Error());
  }
  static bool SetLimits(IntPtr job, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info) {
    return SetInformationJobObject(job, ExtendedLimitInformation, ref info, Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)));
  }
}
'@
$jobs = @{}
$nextId = 1
function Reply([string]$text) { [Console]::Out.WriteLine($text); [Console]::Out.Flush() }
Reply 'ready'
while (($line = [Console]::In.ReadLine()) -ne $null) {
  $parts = $line.Trim() -split ' '
  try {
    switch ($parts[0]) {
      'create'   { $id = $parts[1]; $jobs[$id] = [BgJobApi]::Create(); Reply ('ok ' + $id) }
      'assign'   { $id = $parts[1]; if (-not $jobs.ContainsKey($id)) { throw 'Job not found' }; [BgJobApi]::Assign($jobs[$id], [int]$parts[2]); Reply 'ok' }
      'kill'     { $id = $parts[1]; if (-not $jobs.ContainsKey($id)) { throw 'Job not found' }; $job = $jobs[$id]; $active = [BgJobApi]::TerminateAndWait($job, ${KILL_WAIT_MS}); $jobs.Remove($id) > $null; [void][BgJobApi]::CloseHandle($job); Reply ('ok ' + $active) }
      'dissolve' { $id = $parts[1]; if (-not $jobs.ContainsKey($id)) { Reply 'ok'; break }; $job = $jobs[$id]; [BgJobApi]::Dissolve($job); $jobs.Remove($id) > $null; [void][BgJobApi]::CloseHandle($job); Reply 'ok' }
      default    { Reply ('err unknown command: ' + $parts[0]) }
    }
  } catch {
    Reply ('err ' + $_.Exception.Message)
  }
}
`;
