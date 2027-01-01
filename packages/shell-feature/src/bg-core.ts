/**
 * 后台 Bash 核心 — 任务登记表 + 双节奏汇报引擎
 *
 * 设计契约（bg 心智模型，与 tool-bash-bg.md 保持一致）：
 * - 前台/后台是模型的预期表达，误判由 harness 兜底：
 *   前台超预算 → 不打断进程，转后台（继承前台预算作为初始紧凑节奏）；
 *   后台 2s 内退出 → 结果直接带回（等价前台体验）。
 * - 双节奏（interval=活跃节奏，纯墙钟；quietAfter=静默节奏，输出重置计时）：
 *   任一触发即汇报并互重置计时；exit 为最高优先级事件，与 pending 定时器
 *   同时到达时 exit 赢（丢弃节拍汇报，不发鬼魂消息）。
 * - bg_tune 的 then="standby"：一次性"调完即待命"请求——登记到任务归属的
 *   BackgroundAccess（core 通用后台接入），由 ShellFeature 的 StepFinish
 *   guard 消费（读即消费触发 Decision.Deny）。等待不占工具调用，由通知
 *   推送承载。
 * - 关键词订阅（bg_watch）：不阻塞工具调用；订阅当轮通过 requestStandby
 *   显式让出（一次性），此后订阅持续产生通知但不再干预流程决策——用户
 *   插话的新轮次不会被旧 watch 误停。命中走统一汇报出口（reason='watch'）；
 *   任务终态时随 _clearTimers 清除，终态通知先行（exit 赢语义不变）。
 * - reportNow（宿主面板手动触发器）：立即走与节拍/静默完全相同的汇报出口
 *   （通知增量 + 双节奏互重置），只是把触发源从定时器换成用户点击。
 * - readyPattern：输出首次匹配即发一次性"已就绪"，此后任务按节奏继续汇报。
 * - 完整输出流式落盘：登记时在 workdir/.agentdev/temp/ 创建追加写日志
 *   （bg-output-*，命名与前台截断落盘同约定），ring buffer 退化为预览；
 *   落盘失败只降级标注（logFailed），绝不阻塞管道或终止任务。
 * - 通知衔接走 core 的 BackgroundAccess（ADR-0031）：排队/聚合/按接收者
 *   分组/投递/未送达保留/补取都是通用时序；HTTP 投递在本包的
 *   createViewerUserTurnDeliver 适配器（core 不做网络）。任务归属会话在
 *   登记时经 access 盖戳捕获，通知分组不回退"当前会话"。
 * - 任务生命周期 = 宿主进程生命周期（process exit 时尽力终止全部任务）。
 *
 * 本模块不设内部 sleep/轮询：所有定时器均 setTimeout 链 + unref。
 */

import { spawn, type ChildProcess } from 'child_process';
import { createWriteStream, mkdirSync, type WriteStream } from 'fs';
import * as path from 'path';
import type { BackgroundAccess, BackgroundWorkHandle, WakeupDeliver } from '@agentdevjs/core';
import {
  quoteShellCommand,
  rewriteWindowsNullRedirect,
} from './shellQuoting.js';
import {
  buildOutputLogPath,
  drainToEof,
  makeKillChild,
  processOutputWithPersistence,
} from './shell-core.js';
import { canWriteHostedStdin, hasHostedProcessDrained, spawnHostedProcess, wasTerminatedByHostExit } from './bg-process-host.js';

// ---------------------------------------------------------------------------
// 契约常量
// ---------------------------------------------------------------------------

/** 模型可声明节奏的下限（转后台继承的初始节奏不受此限，见 BgTaskPace 注释）。 */
export const BG_MIN_INTERVAL_MS = 60_000;
export const BG_MIN_QUIET_MS = 30_000;
/** bash_bg 启动后的快速捕获窗：窗口内退出直接带回结果。 */
export const BG_CAPTURE_WINDOW_MS = 2_000;
/** 每任务输出环形缓冲上限（字节，保留尾部）。 */
export const BG_RING_BUFFER_MAX_BYTES = 256 * 1024;
export const BG_MAX_RUNNING = 8;
export const BG_KEEP_DONE = 5;
/**
 * 多任务通知聚合窗口（毫秒）：由装配方传给 BackgroundAccess，窗口内同
 * 接收者的通知合并为一次投递事件（通用衔接在 core，策略值归 shell）。
 */
export const BG_AGGREGATION_WINDOW_MS = 250;
/** 通知文本中携带的尾部输出长度（字符）。 */
export const BG_NOTIFY_TAIL_CHARS = 2_000;
/** bg_status 单次返回的增量输出字符预算：超出按头 60% + 尾 40% 截断，中段只可从完整日志恢复。 */
export const BG_STATUS_MAX_CHARS = 10_000;
/** bg_watch 关键词订阅的长度上限（按 Unicode 码点计，中文友好）。 */
export const BG_WATCH_MAX_CHARS = 20;
/** 前台命令固定预算（毫秒）；宿主可经 manifest 配置覆盖。 */
export const FOREGROUND_BUDGET_DEFAULT_MS = 20_000;
/** 投递 HTTP 超时（createViewerUserTurnDeliver 适配器用）。 */
const DELIVER_TIMEOUT_MS = 5_000;
/**
 * 托管进程退出导致命令被强制结束时的原因行。命令的退出码在此时不可信（Job 关闭
 * 杀掉进程树时启动层带的是 0），前台与后台都按这条原因如实上报失败。
 */
export const HOST_EXIT_TERMINATION_REASON = '托管进程已退出，命令被强制结束（未正常跑完）';

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

export type BgTaskStatus = 'running' | 'done' | 'killed';

/**
 * 宿主集成观察者：任务登记 / 输出（节流）/ 汇报 / 就绪 / 终态 / 调速时同步通知。
 * 仅用于宿主侧状态镜像（如面板实时通道），与通知投递管线（user-turn）无关；
 * 回调抛错只吞不影响引擎。事件在状态已更新后同步发出。
 */
export type BgObserverEvent = {
  kind: 'registered' | 'output' | 'report' | 'ready' | 'finalized' | 'tuned';
  task: BgTask;
};
export type BgObserver = (event: BgObserverEvent) => void;

/** 输出观察节流下限（毫秒）：output 事件每任务至多每 1s 一发。 */
const BG_OBSERVER_OUTPUT_MIN_GAP_MS = 1_000;

export interface BgTaskPace {
  /** 活跃节奏（毫秒）：正常运行时最坏每隔此值汇报一次（纯墙钟，不被输出重置）。 */
  intervalMs: number;
  /** 静默节奏（毫秒）：进程无输出持续此值后按此节奏汇报"无动静"。 */
  quietAfterMs: number;
}

export interface BgInvocation {
  execPath: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export interface BgSpawnOptions {
  workdir: string;
  /** Bash 路径（默认 Bash invocation 使用；其他 Shell 可省略）。 */
  bashPath?: string;
  resourceRoot: string;
  /** 非 Bash 后端提供自己的命令到 argv 映射。 */
  buildInvocation?: (command: string, opts: BgSpawnOptions) => BgInvocation;
  getProcessTracker?: () => ((process: { hasExited(): boolean; stop(): void }) => void) | undefined;
  /** 登记时解析当前会话归属（动态，如常驻 ThreadHost 换头）：优先于接入实例声明的缺省会话。 */
  getSessionId?: () => string | null | undefined;
}

export interface BgTaskSnapshot {
  id: string;
  command: string;
  status: BgTaskStatus;
  /** 建表会话归属（登记时盖戳；null = 装配方未声明）。 */
  sessionId: string | null;
  exitCode: number | null;
  startedAt: number;
  endedAt: number | null;
  durationMs: number;
  quietMs: number;
  pace: BgTaskPace;
  readyPattern: string | null;
  readyFired: boolean;
  nextReportInMs: number | null;
  inheritedPace: boolean;
  outputTailChars: number;
  droppedOutputBytes: number;
  /** 完整输出日志路径（登记时创建；null = 落盘失败）。 */
  logPath: string | null;
  /** 完整日志不可用（创建或写入失败）——任务照常运行，仅失去完整输出恢复能力。 */
  logFailed: boolean;
}

export interface BgTask {
  id: string;
  command: string;
  workdir: string;
  /** 登记归属会话（登记时经 access 盖戳捕获；null = 未声明，单 runtime 现状）。 */
  sessionId: string | null;
  /** 任务归属接入实例（申报 / 待命 / 通知衔接 / 终态释放的事实源）。 */
  access: BackgroundAccess;
  /** 对应的工作登记句柄（终态释放用）。 */
  work: BackgroundWorkHandle;
  /** 由登记方提供的收尾指引；共享任务表不改变既有任务的文案。 */
  backgroundFinishGuidance?: string;
  child: ChildProcess | null;
  startedAt: number;
  status: BgTaskStatus;
  exitCode: number | null;
  endedAt: number | null;
  /** 环形缓冲：尾部 chunks + 绝对字节游标（droppedBytes 起有效）。 */
  chunks: string[];
  totalBytes: number;
  droppedBytes: number;
  lastOutputAt: number;
  /**
   * 最近一次汇报（节拍/静默/就绪）时刻。静默计时的锚点是
   * max(lastOutputAt, lastReportAt)：节拍触发后静默窗口从汇报时刻重新起算，
   * 否则"已静默超 quietAfter 时节拍触发"会让 quiet timer 剩余量为 0，
   * 形成零延迟触发风暴（互重置语义的一半）。
   */
  lastReportAt: number;
  /** 是否已发出过汇报/就绪通知：未发出时首次汇报的间隔锚点表述为"距启动"。 */
  hasReported: boolean;
  /** bg_status 增量读取游标（绝对字节）。 */
  readOffset: number;
  /**
   * 通知增量游标（绝对字节）：节拍/静默/就绪注入自上次通知以来的新输出。
   * 与 readOffset 独立——通知推进自己的游标，不碰 bg_status 的读取语义；
   * 反之 bg_status 的主动查看也不影响后续通知的增量起算。
   */
  notifyOffset: number;
  pace: BgTaskPace;
  inheritedPace: boolean;
  readyPattern: string | null;
  readyFired: boolean;
  intervalTimer: ReturnType<typeof setTimeout> | null;
  quietTimer: ReturnType<typeof setTimeout> | null;
  /**
   * bg_watch 挂起的关键词订阅（null = 无）。只匹配订阅之后的新输出，
   * 命中即消耗（走 _firePace reason='watch'，含增量与时间锚点）。重复
   * 订阅覆盖重置（最新意图为准）。周期/静默汇报不消耗它——其目的是
   * "特定内容出现才通知"，未命中即未达成。
   */
  watchKeyword: string | null;
  /** 订阅时刻的绝对字节游标：此前的输出不参与匹配。 */
  watchSinceBytes: number;
  /** 已扫描到的绝对字节游标：每次只扫新增（起点回退一个关键词长度防跨界漏配）。 */
  watchScanBytes: number;
  pendingOutput: string;
  /** 完整输出日志（追加流）；ring buffer 只是预览，内存外的真相在这里。 */
  logPath: string | null;
  logStream: WriteStream | null;
  logFailed: boolean;
  /** 上次 output 观察事件时刻（节流锚点）。 */
  lastOutputObservedAt: number;
}

export interface BgRegisterOptions extends BgTaskPace {
  command: string;
  workdir: string;
  /**
   * 任务归属接入实例（core BackgroundAccess）：pending-work 申报、待命意图、
   * 通知衔接与终态释放的事实源。登记归属会话经它盖戳捕获，不被其他实例
   * 收养改写（ADR-0031 修复 5）。
   */
  access: BackgroundAccess;
  backgroundFinishGuidance?: string;
  readyPattern?: string | null;
  /** 前台转后台：转后台前已积累的输出（进 ring buffer，静默计时起点相应后移）。 */
  preOutput?: string;
  /** 前台转后台继承：允许低于 BG_MIN_*（模型无法经此路径自定节奏）。 */
  inherited?: boolean;
  /** 登记时解析当前会话归属（动态）；未提供 / 无值时沿用接入实例的缺省会话。 */
  getSessionId?: () => string | null | undefined;
}

export type ForegroundOutcome =
  | { kind: 'completed'; code: number; stdout: string; stderr: string }
  | { kind: 'aborted'; stdout: string; stderr: string }
  /** 用户主动打断：kill + drain 后的部分输出（ADR-0005 终止收集，语义不变）。 */
  | { kind: 'terminated'; stdout: string; stderr: string; reason: string; durationMs: number };

// ---------------------------------------------------------------------------
// 命令构造（与 runShellCommand 等价：quoting / bashrc / stdin redirect）
// ---------------------------------------------------------------------------

export function buildBashInvocation(
  command: string,
  opts: BgSpawnOptions,
): BgInvocation {
  if (!opts.bashPath) throw new Error('Bash path is required for Bash background execution.');
  const resourceRoot = opts.resourceRoot.replace(/\\/g, '/');
  const bashrcPath = resourceRoot + '/.agentdev/bashrc';
  const normalizedCommand = rewriteWindowsNullRedirect(command);
  // 后台永不加 `< /dev/null` 防挂起重定向：stdin 留 pipe 供 bg_write 写入，
  // 等待输入的命令挂起是产品语义（防挂起是前台概念，那里没有写入口）。
  const quotedCommand = quoteShellCommand(normalizedCommand, false);
  const quotedBashrc = `'${bashrcPath.replace(/'/g, `'\\''`)}'`;
  const commandString = `source ${quotedBashrc} 2>/dev/null || true; eval ${quotedCommand}`;
  const isWin = process.platform === 'win32';
  return {
    execPath: opts.bashPath,
    args: ['-c', commandString],
    env: {
      ...process.env,
      ...(isWin ? { MSYSTEM: process.env.MSYSTEM || 'MINGW64' } : {}),
    },
  };
}

/** 后台 spawn：stdin 留 pipe（bg_write 可写），`< /dev/null` 重定向防挂起语义不变。 */
export function spawnBackgroundProcess(
  command: string,
  opts: BgSpawnOptions,
): ChildProcess {
  const inv = (opts.buildInvocation ?? buildBashInvocation)(command, opts);
  const track = opts.getProcessTracker?.();
  const child = process.platform === 'win32' ? spawnHostedProcess(inv, opts.workdir, Boolean(track))
    : spawn(inv.execPath, inv.args, {
      cwd: opts.workdir,
      env: inv.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: true,
    });
  if (track) {
    let exited = false;
    const hasExited = () => {
      if (exited) return true;
      if (process.platform === 'win32') return exited = hasHostedProcessDrained(child);
      if (child.pid === undefined) return true; // spawn failed
      if (child.exitCode === null && child.signalCode === null) return false;
      // Members of the managed process group may outlive the leader.
      try { process.kill(-child.pid, 0); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') exited = true;
      }
      return exited;
    };
    track({ hasExited, stop: () => { if (!hasExited()) makeKillChild(child)(); } });
  }
  return child;
}

// ---------------------------------------------------------------------------
// 登记表
// ---------------------------------------------------------------------------

export interface BgRegistryOptions {
  /** 测试禁用 process exit 兜底。 */
  enableExitGuard?: boolean;
  /** 测试注入时钟。 */
  now?: () => number;
  /** 宿主集成观察者（状态镜像用；见 BgObserver）。 */
  observer?: BgObserver;
}

/**
 * 打开任务完整日志的追加流（register 时调用）。失败返回 null——降级为
 * "无完整日志"，任务照常运行：落盘是增强能力，绝不反过来约束进程执行。
 */
function openTaskLog(workdir: string): { filePath: string; stream: WriteStream } | null {
  try {
    const filePath = buildOutputLogPath(workdir, 'bg-output');
    mkdirSync(path.dirname(filePath), { recursive: true });
    return { filePath, stream: createWriteStream(filePath, { flags: 'a' }) };
  } catch (err) {
    console.warn(`[shell-bg] 完整日志创建失败: ${String(err)}`);
    return null;
  }
}

export class BgRegistry {
  private readonly _tasks = new Map<string, BgTask>();
  private _nextId = 1;
  private readonly _now: () => number;
  private readonly _observers: BgObserver[] = [];
  private readonly _exitGuard: (() => void) | null;

  constructor(opts: BgRegistryOptions) {
    this._now = opts.now ?? Date.now;
    if (typeof opts.observer === 'function') this._observers.push(opts.observer);
    this._exitGuard = opts.enableExitGuard === false
      ? null
      : () => this.killAll();
    if (this._exitGuard) {
      process.on('exit', this._exitGuard);
    }
  }

  /**
   * 追加观察者（进程级共享登记表场景）：同进程多会话 agent 实例复用同一
   * registry，各实例把自己的 observer 接进来，任务事件即可镜像到每个
   * 会话的通道。同一函数引用不重复挂。
   */
  addObserver(fn: BgObserver): void {
    if (!this._observers.includes(fn)) this._observers.push(fn);
  }

  removeObserver(fn: BgObserver): void {
    const index = this._observers.indexOf(fn);
    if (index !== -1) this._observers.splice(index, 1);
  }

  // -- 查询 ---------------------------------------------------------------

  private _emit(kind: BgObserverEvent['kind'], task: BgTask): void {
    for (const observer of this._observers) {
      try {
        observer({ kind, task });
      } catch { /* 宿主镜像失败不影响引擎 */ }
    }
  }

  get(taskId: string): BgTask | undefined {
    return this._tasks.get(taskId);
  }

  list(): BgTaskSnapshot[] {
    return [...this._tasks.values()].map((t) => this.snapshot(t));
  }

  /** 归属指定轮次的运行中任务（ADR-0066 收口终止用）。 */
  runningTasksOwnedByTurn(turnId: string): BgTask[] {
    const tasks: BgTask[] = [];
    for (const task of this._tasks.values()) {
      if (task.status === 'running' && task.work.ownerTurnId === turnId) {
        tasks.push(task);
      }
    }
    return tasks;
  }

  /** 只查当前归属范围内的运行中任务，不把终态待投递通知当成进程。 */
  runningTaskIds(access: BackgroundAccess, workScope: string | undefined): string[] {
    const ids: string[] = [];
    for (const task of this._tasks.values()) {
      if (task.status === 'running' && task.access === access && task.work.workScope === workScope) {
        ids.push(task.id);
      }
    }
    return ids;
  }

  snapshot(task: BgTask): BgTaskSnapshot {
    const now = this._now();
    // 下次汇报剩余 = min(interval 剩余, quiet 剩余)，锚点与引擎一致。
    const nextIn = task.status === 'running'
      ? Math.max(
          0,
          Math.min(
            task.pace.intervalMs - (now - task.lastReportAt),
            task.pace.quietAfterMs - (now - Math.max(task.lastOutputAt, task.lastReportAt)),
          ),
        )
      : null;
    return {
      id: task.id,
      command: task.command,
      status: task.status,
      sessionId: task.sessionId,
      exitCode: task.exitCode,
      startedAt: task.startedAt,
      endedAt: task.endedAt,
      durationMs: (task.endedAt ?? now) - task.startedAt,
      quietMs: now - task.lastOutputAt,
      pace: { ...task.pace },
      readyPattern: task.readyPattern,
      readyFired: task.readyFired,
      nextReportInMs: nextIn,
      inheritedPace: task.inheritedPace,
      outputTailChars: this.tail(task, 1_000).length,
      droppedOutputBytes: task.droppedBytes,
      logPath: task.logPath,
      logFailed: task.logFailed,
    };
  }

  /** 自 readOffset 起的增量输出；游标被环形丢弃越过时前移并标注。 */
  readSince(task: BgTask, offset: number): { text: string; nextOffset: number; clamped: boolean } {
    let start = Math.max(offset, task.droppedBytes);
    const clamped = start > offset;
    const idx = this._offsetToIndex(task, start);
    const text = task.chunks.slice(idx).join('');
    return { text, nextOffset: task.totalBytes, clamped };
  }

  /** 尾部输出（字符）。 */
  tail(task: BgTask, maxChars: number): string {
    const pieces: string[] = [];
    let remaining = maxChars;
    for (let i = task.chunks.length - 1; i >= 0 && remaining > 0; i--) {
      const chunk = task.chunks[i];
      pieces.push(chunk.slice(-remaining));
      remaining -= chunk.length;
    }
    return pieces.reverse().join('');
  }

  /** 通知/状态文本中的完整日志指引行：有路径给路径，落盘失败给不可用提示。 */
  logHint(task: BgTask): string {
    if (task.logFailed || !task.logPath) {
      return '完整输出日志: 不可用（落盘失败，仅缓冲内尾部输出可参考）';
    }
    return `完整输出日志: ${task.logPath}（需要更多上下文时用 read 工具读取）`;
  }

  /** bg_status 视角的完整读取：状态 + 增量 + 滞留通知补发（经 access 补取）。 */
  statusView(task: BgTask): {
    snapshot: BgTaskSnapshot;
    newOutput: string;
    clamped: boolean;
    unsentCatchUp: string[];
  } {
    const read = this.readSince(task, task.readOffset);
    task.readOffset = read.nextOffset;
    const unsentCatchUp = task.access.consumeUndelivered(task.id);
    return {
      snapshot: this.snapshot(task),
      newOutput: read.text,
      clamped: read.clamped,
      unsentCatchUp,
    };
  }

  // -- 注册 / 收养 ----------------------------------------------------------

  /** running 配额检查（转后台收养共享同一配额）。 */
  runningCount(): number {
    let n = 0;
    for (const t of this._tasks.values()) if (t.status === 'running') n++;
    return n;
  }

  register(child: ChildProcess, opts: BgRegisterOptions): BgTask {
    if (this.runningCount() >= BG_MAX_RUNNING) {
      throw new Error(
        `后台任务已达上限（${BG_MAX_RUNNING}）。请用 bg_list 查看，kill 不再需要的任务后再启动。`,
      );
    }
    // inherited 值来自内部（前台预算）；模型声明值必须有限（NaN 会让 setTimeout
    // 按 0 延迟处理，形成汇报风暴）。
    const intervalMs = opts.inherited === true ? opts.intervalMs : mustFinite(opts.intervalMs, 'intervalMs');
    const quietAfterMs = opts.inherited === true ? opts.quietAfterMs : mustFinite(opts.quietAfterMs, 'quietAfterMs');
    const id = `bg-${this._nextId++}`;
    const now = this._now();
    // 登记即向归属 access 申报工作：归属会话在此盖戳捕获（多会话共享表时
    // 不被收养实例改写），终态通知成功投递 / 补取完成后自动释放。
    // getSessionId（动态）优先于接入实例的缺省会话：常驻 ThreadHost 换头后
    // 登记的新任务归属新 head，旧 head 只留在登记时已捕获的既有工作上。
    const sessionId = opts.getSessionId?.();
    const work = opts.access.registerWork({
      id,
      summary: opts.command,
      ...(sessionId ? { sessionId } : {}),
    });
    const task: BgTask = {
      id,
      command: opts.command,
      workdir: opts.workdir,
      sessionId: work.sessionId,
      access: opts.access,
      work,
      backgroundFinishGuidance: opts.backgroundFinishGuidance,
      child,
      startedAt: now,
      status: 'running',
      exitCode: null,
      endedAt: null,
      chunks: [],
      totalBytes: 0,
      droppedBytes: 0,
      lastOutputAt: now,
      lastReportAt: now,
      hasReported: false,
      readOffset: 0,
      notifyOffset: 0,
      pace: {
        // inherited（前台转后台）允许低于下限：20s 紧凑节奏是转后台时刻的
        // 真实紧迫度，且模型无法经此路径自定节奏（前台已无 timeout 字段）。
        intervalMs: opts.inherited === true ? intervalMs : Math.max(intervalMs, BG_MIN_INTERVAL_MS),
        quietAfterMs: opts.inherited === true ? quietAfterMs : Math.max(quietAfterMs, BG_MIN_QUIET_MS),
      },
      inheritedPace: opts.inherited === true,
      readyPattern: opts.readyPattern ?? null,
      readyFired: false,
      intervalTimer: null,
      quietTimer: null,
      watchKeyword: null,
      watchSinceBytes: 0,
      watchScanBytes: 0,
      pendingOutput: '',
      logPath: null,
      logStream: null,
      logFailed: false,
      lastOutputObservedAt: 0,
    };
    const log = openTaskLog(opts.workdir);
    if (log) {
      task.logPath = log.filePath;
      task.logStream = log.stream;
      // 写入失败（磁盘满 / 目录被删等异步错误）：降级停写并标记，任务不受影响。
      log.stream.on('error', (err) => {
        task.logFailed = true;
        console.warn(`[shell-bg] 完整日志写入失败（${task.id}）: ${String(err)}`);
        try { task.logStream?.destroy(); } catch { /* 已关闭 */ }
        task.logStream = null;
      });
    } else {
      task.logFailed = true;
    }
    this._tasks.set(id, task);
    if (opts.preOutput) {
      this._appendOutput(task, opts.preOutput);
      task.lastOutputAt = this._now();
    }
    this._attachCollectors(child, task);
    this._armTimers(task);
    this._emit('registered', task);
    return task;
  }

  private _attachCollectors(child: ChildProcess, task: BgTask): void {
    // stdin 写入目标消失时的 EPIPE/destroyed 异步 error 无人接会崩掉 agent 宿主
    // 进程（模型对刚结束的任务回写确认是现实序列）——挂 no-op 监听兜底。
    child.stdin?.on?.('error', () => { /* 写入目标已消失，忽略 */ });
    const onChunk = (data: Buffer | string) => {
      if (task.status !== 'running') return; // exit 赢：close 后残余数据丢弃
      const text = data.toString();
      this._appendOutput(task, text);
      task.lastOutputAt = this._now();
      this._resetQuietTimer(task);
      this._checkReady(task);
      this._checkWatch(task);
    };
    child.stdout?.on('data', onChunk);
    child.stderr?.on('data', onChunk);
    child.on('error', (err) => {
      if (task.status !== 'running') return;
      this._appendOutput(task, `[进程错误] ${String(err)}\n`);
      this._finalize(task, 'done', null);
    });
    child.on('close', (code) => {
      // 托管进程退出时 Job 被关闭，命令进程树的退出码是 0（不可信）：按异常终止上报。
      // 已终态（主动 kill 等）时不改结果，与上面 error 分支的 exit 赢语义一致。
      if (task.status === 'running' && wasTerminatedByHostExit(child)) {
        this._appendOutput(task, `${HOST_EXIT_TERMINATION_REASON}\n`);
        this._finalize(task, 'done', null, { terminatedReason: HOST_EXIT_TERMINATION_REASON });
        return;
      }
      this._finalize(task, 'done', code);
    });
  }

  private _appendOutput(task: BgTask, text: string): void {
    const bytes = Buffer.byteLength(text, 'utf-8');
    task.chunks.push(text);
    task.totalBytes += bytes;
    // 完整输出落盘（追加流）：失败已降级停写，这里静默跳过即可。
    if (task.logStream && !task.logFailed) task.logStream.write(text);
    // 环形丢弃：超出上限时丢头部 chunk（保留尾部）。
    while (task.totalBytes - task.droppedBytes - Buffer.byteLength(task.chunks[0] ?? '', 'utf-8') >= BG_RING_BUFFER_MAX_BYTES && task.chunks.length > 1) {
      task.droppedBytes += Buffer.byteLength(task.chunks[0], 'utf-8');
      task.chunks.shift();
    }
    // 输出观察（节流）：宿主镜像面拿到 ~1s 粒度的输出到达事实；终态由
    // 'finalized' 无节流兜底，最后一段输出不会因节流丢失。
    if (this._observers.length > 0 && this._now() - task.lastOutputObservedAt >= BG_OBSERVER_OUTPUT_MIN_GAP_MS) {
      task.lastOutputObservedAt = this._now();
      this._emit('output', task);
    }
  }

  private _offsetToIndex(task: BgTask, absOffset: number): number {
    let cursor = task.droppedBytes;
    for (let i = 0; i < task.chunks.length; i++) {
      const size = Buffer.byteLength(task.chunks[i], 'utf-8');
      if (cursor + size > absOffset) return i;
      cursor += size;
    }
    return task.chunks.length;
  }

  // -- 双节奏引擎 -----------------------------------------------------------

  private _armTimers(task: BgTask): void {
    this._clearTimers(task);
    if (task.status !== 'running') return;
    task.intervalTimer = setTimeout(() => this._firePace(task, 'interval'), task.pace.intervalMs);
    task.intervalTimer.unref?.();
    this._resetQuietTimer(task);
  }

  /** 节拍/静默/手动汇报/关键词命中共用出口：exit 赢检查 + 互重置。 */
  private _firePace(task: BgTask, reason: 'interval' | 'quiet' | 'manual' | 'watch', detail?: string): void {
    if (task.status !== 'running') return; // exit 赢
    // 距上次汇报的间隔（先于锚点更新计算）：让模型分清"这条汇报距上一条
    // 过了多久"，形成对任务节奏的时间感知。
    const sinceText = task.hasReported
      ? `距上次汇报 ${fmtDur(this._now() - task.lastReportAt)}`
      : `距启动 ${fmtDur(this._now() - task.lastReportAt)}`;
    task.lastReportAt = this._now();
    task.hasReported = true;
    const quietSec = Math.round((this._now() - task.lastOutputAt) / 1000);
    // 通知增量 = 自上次通知以来的新输出（notifyOffset 独立游标，构造即推进——
    // 投递失败进 unsent 由 bg_status 补发，不因补发丢量或重复）。不推 readOffset：
    // bg_status 的主动查看语义不受通知影响。
    const read = this.readSince(task, task.notifyOffset);
    task.notifyOffset = read.nextOffset;
    const delta = read.text;
    const tail = delta.length > BG_NOTIFY_TAIL_CHARS ? `…${delta.slice(-BG_NOTIFY_TAIL_CHARS)}` : delta;
    // 有代理看不见的内容（增量截断或缓冲丢弃）时才附日志指引，避免常态噪声。
    const hint = delta.length > BG_NOTIFY_TAIL_CHARS || read.clamped ? this.logHint(task) : '';
    const reasonText = reason === 'quiet'
      ? `已 ${quietSec} 秒无新输出`
      : reason === 'watch' ? `关键词命中（"${detail ?? ''}" 出现在新输出中，订阅已消耗）`
      : reason === 'manual' ? '用户请求推送当前状态' : '周期汇报';
    // 静默提醒附带判断指引：静默是唯一需要模型自行判断"正常还是停滞"的事件，
    // 给出两条出路（放宽节奏 / 查看并处置），其余汇报不附。
    const quietNote = reason === 'quiet'
      ? '长时间无输出既可能是正常的持续计算，也可能任务已停滞：若该任务本应持续输出，可用 bg_status 查看现场、确认后 bg_kill 停止；若属正常计算，可用 bg_tune 放宽节奏减少提醒。'
      : '';
    // 节奏自述用可解释语汇（不用"节奏 Ns/Ms"式缩写），模型无需记忆参数映射；
    // 下次汇报上界 = 双节奏刚重置的满值取 min（interval 纯墙钟不被输出推迟）。
    const intervalCfgSec = Math.round(task.pace.intervalMs / 1000);
    const quietCfgSec = Math.round(task.pace.quietAfterMs / 1000);
    const nextWorstSec = Math.round(Math.min(task.pace.intervalMs, task.pace.quietAfterMs) / 1000);
    this._notify(task, [
      `[后台任务 ${task.id} 运行中] ${reasonText} · ${sinceText} · 已运行 ${fmtDur(this._now() - task.startedAt)} · 每 ${intervalCfgSec}s 汇报 / 静默 ${quietCfgSec}s 起提醒`,
      ...(quietNote ? [quietNote] : []),
      tail ? `新增输出:\n${tail}` : '（无新增输出）',
      ...(hint ? [hint] : []),
      `下次自动汇报最坏 ${nextWorstSec}s 内到达，任务结束时完整结果会立即送达${task.backgroundFinishGuidance ? '。' : '；无待处理事项时可直接结束回合。'}`,
      ...(task.backgroundFinishGuidance ? [task.backgroundFinishGuidance] : []),
    ].join('\n'));
    this._armTimers(task); // 任一触发即互重置
    this._emit('report', task);
  }

  /** 输出到达只重置静默计时（活跃节奏是纯墙钟）。锚点取 max(输出, 上次汇报)。 */
  private _resetQuietTimer(task: BgTask): void {
    if (task.status !== 'running') return;
    if (task.quietTimer) clearTimeout(task.quietTimer);
    const anchor = Math.max(task.lastOutputAt, task.lastReportAt);
    const remain = Math.max(0, task.pace.quietAfterMs - (this._now() - anchor));
    task.quietTimer = setTimeout(() => {
      task.quietTimer = null;
      this._firePace(task, 'quiet');
    }, remain);
    task.quietTimer.unref?.();
  }

  private _checkReady(task: BgTask): void {
    if (!task.readyPattern || task.readyFired || task.status !== 'running') return;
    if (this.tail(task, 10_000).includes(task.readyPattern)) {
      task.readyFired = true;
      const sinceText = task.hasReported
        ? `距上次汇报 ${fmtDur(this._now() - task.lastReportAt)}`
        : `距启动 ${fmtDur(this._now() - task.lastReportAt)}`;
      task.lastReportAt = this._now();
      task.hasReported = true;
      // 就绪事件消耗掉此前的输出增量：下条节拍只报就绪之后的新输出。
      task.notifyOffset = task.totalBytes;
      this._notify(task, [
        `[后台任务 ${task.id} 已就绪] 输出匹配就绪标志，任务继续在后台运行。`,
        sinceText,
        `命令: ${task.command}`,
      ].join('\n'));
      this._armTimers(task); // 就绪事件重置双节奏
      this._emit('ready', task);
    }
  }

  /**
   * 关键词订阅扫描（bg_watch）：每次输出到达检查自上次扫描以来的新增
   * （起点回退一个关键词长度，防关键词跨输出块边界漏配）。命中即消耗
   * 订阅并走统一汇报出口（reason='watch'）——与就绪通知同构，但可在
   * 任务运行中途随时订阅、关键词自定义。ring buffer 丢弃越界时从丢弃
   * 边界起扫（被丢弃部分不可见，与 bg_status 的 clamp 语义一致）。
   */
  private _checkWatch(task: BgTask): void {
    const kw = task.watchKeyword;
    if (!kw || task.status !== 'running') return;
    const kwBytes = Buffer.byteLength(kw, 'utf8');
    const start = Math.max(
      task.watchSinceBytes,
      task.watchScanBytes - kwBytes, // 负值也安全：max 兜底
      task.droppedBytes,
    );
    const idx = this._offsetToIndex(task, start);
    const text = task.chunks.slice(idx).join('');
    task.watchScanBytes = task.totalBytes;
    if (text.includes(kw)) {
      task.watchKeyword = null;
      task.watchSinceBytes = 0;
      task.watchScanBytes = 0;
      this._firePace(task, 'watch', kw);
    }
  }

  private _clearTimers(task: BgTask): void {
    if (task.intervalTimer) { clearTimeout(task.intervalTimer); task.intervalTimer = null; }
    if (task.quietTimer) { clearTimeout(task.quietTimer); task.quietTimer = null; }
  }

  // -- 终态 -----------------------------------------------------------------

  /**
   * 收尾任务。`opts.terminatedReason` 用于命令被外力强制结束（如托管进程退出）：
   * 退出码不可信，任务标为 done + exitCode null，通知标签改「已异常终止」并把
   * 原因写进通知正文——否则一次没跑完的命令会被报成「已完成」。
   */
  private _finalize(
    task: BgTask,
    status: BgTaskStatus,
    exitCode: number | null,
    opts: { manualNotice?: boolean; terminatedReason?: string } = {},
  ): void {
    if (task.status !== 'running') return; // 幂等 + exit 赢（kill 预置 killed）
    task.status = status;
    task.exitCode = exitCode;
    task.endedAt = this._now();
    task.child = null;
    task.watchKeyword = null; // 关键词订阅随终态清除（终态通知先行，exit 赢）
    this._clearTimers(task);
    if (task.logStream) {
      try { task.logStream.end(); } catch { /* 尽力而为（进程退出兜底路径） */ }
      task.logStream = null;
    }
    // 终态通知必须先于 trimDone 入队：若裁剪在前，已有 BG_KEEP_DONE 条
    // done（且都带未送达事实受保护）时，本任务可能作为唯一可裁项被裁掉，
    // 随后的 manual 通知失败将无从补取。
    // killed 只来自主动 kill 指令（exit 事件一律走 done）：工具路径的发起方
    // （模型）已从工具结果收到终止回执，再通报是纯冗余。done / 失败是任务
    // 自身的结果，通知保留（退出码 + 尾部输出 + 完整日志入口有信息量）。
    // 用户手动打断（面板路径 kill manual）由发起方差异补发通知。
    if (status !== 'killed') {
      const tail = this.tail(task, BG_NOTIFY_TAIL_CHARS);
      const terminatedReason = opts.terminatedReason;
      // 被强制结束的任务不能按退出码判「已完成」：标签与原因都如实说明。
      const label = terminatedReason ? '已异常终止' : exitCode === 0 ? '已完成' : '已失败';
      // 终态通知（terminal）：入队时替换同工作待发的周期通知（exit 赢）；
      // 成功投递后由 access 自动释放工作登记，投递排队中/失败则登记保留
      // ——不提前判真完成，bg_status 补取完成后才释放。
      this._notify(task, [
        `[后台任务 ${task.id} ${label}]`,
        ...(terminatedReason ? [terminatedReason] : []),
        `命令: ${task.command}`,
        `退出码: ${exitCode === null ? 'null' : exitCode} · 运行时长 ${fmtDur(task.endedAt - task.startedAt)}`,
        this.logHint(task),
        ...(tail ? [`尾部输出:\n${tail}`] : []),
      ].join('\n'));
    } else if (opts.manualNotice === true) {
      // 面板用户打断：发起方是用户而非模型，模型需要知情——补发终态通知
      // （terminal，先于 trim 入队）：成功投递后由 access 释放工作登记，
      // 失败滞留由 bg_status 补取。
      const tail = this.tail(task, BG_NOTIFY_TAIL_CHARS);
      this._notify(task, [
        `[后台任务 ${task.id} 已被用户手动打断]`,
        `命令: ${task.command}`,
        `运行时长 ${fmtDur(task.endedAt - task.startedAt)}`,
        this.logHint(task),
        ...(tail ? [`尾部输出:\n${tail}`] : []),
      ].join('\n'));
    }
    this.trimDone();
    this._emit('finalized', task);
  }

  /**
   * 按保留上限裁剪终态任务（终态时与"工作释放"联动时都会执行）。有未送达
   * 事实的任务跳过——结果还没交到模型手里，裁掉就断了 bg_status 补取路径。
   * 终态通知尚在聚合窗口/投递中时同样跳过：等通知送达释放工作登记后，
   * onWorkRelease 会再次驱动裁剪。
   */
  trimDone(): void {
    const done = [...this._tasks.values()].filter((t) => t.status !== 'running');
    let excess = done.length - BG_KEEP_DONE;
    for (const t of done) {
      if (excess <= 0) break;
      // 有未送达事实的终态任务不淘汰：结果还没交到模型手里，trim 掉
      // 就断了 bg_status 的补取路径（不被 done 保留上限裁掉）。
      if (t.access.hasUndelivered(t.id)) continue;
      this._tasks.delete(t.id);
      excess--;
    }
  }

  // -- 控制 -----------------------------------------------------------------

  /**
   * 立即汇报（宿主面板手动触发器）：与节拍/静默同一出口——推进通知增量
   * 游标、立即投递通知并互重置双节奏计时。终态或不存在的任务返回 false
   * （与引擎 exit 赢语义一致）。
   */
  reportNow(taskId: string): boolean {
    const task = this._tasks.get(taskId);
    if (!task || task.status !== 'running') return false;
    this._firePace(task, 'manual');
    return true;
  }

  /**
   * 终止任务。graceful（工具面）：POSIX 先 SIGTERM 进程组，2s 未退出再 SIGKILL
   * ——dev server 等长任务能优雅退出；Windows taskkill 无 TERM 等价物，保持 /F。
   * 内部清理路径（killAll / dispose / exit guard）不 graceful：进程即将同步退出，
   * 没有机会补刀。
   *
   * manual（宿主面板路径）：发起方是用户而非模型，模型不知道任务被打断——
   * 终止时补发一条"用户手动打断"通知（命令 / 时长 / 尾部输出 / 日志入口，
   * 结构同 done 通知），在 _finalize 内、trimDone 之前入队，让模型不会
   * 继续等待一个已死的任务，且通知滞留时任务不会先被裁掉。
   */
  kill(taskId: string, opts: { graceful?: boolean; manual?: boolean } = {}): boolean {
    const task = this._tasks.get(taskId);
    if (!task || task.status !== 'running') return false;
    const child = task.child;
    this._finalize(task, 'killed', null, { manualNotice: opts.manual === true }); // 先置终态：close 事件不再重复 finalize
    if (!opts.manual) {
      // 工具路径发起方（模型）已从工具结果收到回执：主动取消等待——释放
      // 工作登记，不再申报 pending；既有未送达事实（旧 queued/inflight/
      // unsent）仍保留，任务受保护可经 bg_status 补取。
      task.work.release();
    }
    if (child) {
      try {
        if (opts.graceful && process.platform !== 'win32' && typeof child.pid === 'number') {
          try { process.kill(-child.pid, 'SIGTERM'); } catch { return true; /* 已退出 */ }
          const escalation = setTimeout(() => {
            try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* 已退出 */ }
          }, 2_000);
          escalation.unref?.();
        } else {
          makeKillChild(child)();
        }
      } catch { /* 已退出 */ }
    }
    return true;
  }

  writeStdin(taskId: string, data: string): boolean {
    const task = this._tasks.get(taskId);
    if (!task || task.status !== 'running' || !task.child?.stdin || !canWriteHostedStdin(task.child)) return false;
    try {
      task.child.stdin.write(data);
    } catch {
      return false; // 流已销毁（进程刚好退出）：不是崩溃，报告写入失败即可
    }
    return true;
  }

  /**
   * 调整节奏：立即生效并重置计时起点。统一 clamp 到 BG_MIN_*（转后台任务的
   * 20s 继承节奏低于下限，因此 tune 只能调宽——防止模型借 tune 恢复紧凑节奏）。
   */
  tune(taskId: string, pace: Partial<BgTaskPace>): BgTaskPace | null {
    const task = this._tasks.get(taskId);
    if (!task || task.status !== 'running') return null;
    task.pace = {
      intervalMs: Math.max(BG_MIN_INTERVAL_MS, mustFinite(pace.intervalMs ?? task.pace.intervalMs, 'intervalMs')),
      quietAfterMs: Math.max(BG_MIN_QUIET_MS, mustFinite(pace.quietAfterMs ?? task.pace.quietAfterMs, 'quietAfterMs')),
    };
    this._armTimers(task);
    this._emit('tuned', task);
    return { ...task.pace };
  }

  killAll(): void {
    for (const task of this._tasks.values()) {
      if (task.status === 'running') this.kill(task.id);
    }
  }

  dispose(): void {
    this.killAll();
    if (this._exitGuard) process.removeListener('exit', this._exitGuard);
  }

  // -- 通知出口（衔接 core BackgroundAccess） ----------------------------------

  /**
   * 通知统一出口：提交给任务归属的 BackgroundAccess（排队 / 同接收者聚合 /
   * 按接收者分组 / 注入投递 / 未送达保留与补取都在通用层）。terminal 标记
   * 取任务当前状态；replacesPending 一并声明——Bash 的终态文本携带全量
   * 尾部输出，自含被替换周期通知的信息（替换语义由领域声明，见通用层）。
   * 终态通知成功投递且无其余滞留事实后由 access 释放工作登记。
   */
  private _notify(task: BgTask, text: string): void {
    const terminal = task.status !== 'running';
    task.access.submitNotice({
      workId: task.id,
      text,
      ...(terminal ? { terminal, replacesPending: true } : {}),
    });
  }

  // -- 关键词监控（bg_watch） -------------------------------------------------

  /**
   * 订阅关键词监控（一次性）：只匹配订阅之后的新输出，命中即消耗并走
   * 统一汇报出口（reason='watch'）。重复订阅覆盖重置（最新意图为准）；
   * 已终态任务不安排（scheduled=false），调用方直接渲染终态快照。
   * 关键词按码点计最长 BG_WATCH_MAX_CHARS，空/超长拒绝。
   *
   * 订阅本身不驱动流程决策：订阅当轮的让出由调用方经 access.requestStandby
   * 显式登记（一次性），旧订阅持续产生通知但不会误停后续轮次。
   */
  subscribeKeywordWatch(taskId: string, keyword: string): {
    snapshot: BgTaskSnapshot;
    keyword: string;
    scheduled: boolean;
  } {
    const task = this._tasks.get(taskId);
    if (!task) throw new Error(`未找到后台任务 ${taskId}（用 bg_list 查看现有任务）`);
    if (task.status !== 'running') {
      return { snapshot: this.snapshot(task), keyword: '', scheduled: false };
    }
    const kw = typeof keyword === 'string' ? keyword.trim() : '';
    const len = [...kw].length;
    if (len === 0) throw new Error('keyword 不能为空');
    if (len > BG_WATCH_MAX_CHARS) {
      throw new Error(`keyword 过长（${len} 字符，上限 ${BG_WATCH_MAX_CHARS}）——关键词应短而精确`);
    }
    task.watchKeyword = kw;
    task.watchSinceBytes = task.totalBytes; // 只匹配订阅之后的新输出
    task.watchScanBytes = task.totalBytes;
    return { snapshot: this.snapshot(task), keyword: kw, scheduled: true };
  }
}

// ---------------------------------------------------------------------------
// 投递适配器（HTTP 留在 shell 适配层，core 不做网络）
// ---------------------------------------------------------------------------

/**
 * ViewerWorker user-turn 投递适配器：把 BackgroundAccess 的通知事件 POST 到
 * 宿主 user-turn 邮箱（与 react-loop 相同的端口约定，框架内已先例使用内置
 * fetch）。
 *
 * 事件身份与工作身份分离（修复网关幂等吞通知缺陷）：Claw 线程域以
 * sourceRef 作幂等键（gw-${sourceRef}），若沿用 taskId 会让同任务的后续
 * 周期/终态提醒全部被判重复吞掉。这里：
 * - sourceRef = event.eventId（通知事件身份，稳定唯一，幂等键语义正确）；
 * - metadata.shell.taskId = 批内末个工作 id（保留旧显示契约），
 *   metadata.shell.taskIds = 批内全部相关任务 id（聚合不丢关联）。
 * 会话归属取事件捕获的接收者（创建时固定，不回退当前会话）。
 *
 * 送达判定（HTTP 2xx 中 payload 失败不可当成功）——按真实响应契约核验：
 * - 非 2xx → 失败（ViewerWorker 4xx 携带 {success:false,code,error}）；
 * - 响应体必须可解析为 JSON 对象（损坏 / 截断 / 非 JSON → 失败）；
 * - payload 明确声明失败（ViewerWorker/Claw 网关线程域的 success:false，
 *   或 Claw 本地失败形状 ok:false）→ 失败。
 * 任一失败都由接入层保留未送达事实（bg_status 补取），不伪装成已通知。
 */
export function createViewerUserTurnDeliver(agentId: string, viewerUrl?: string): WakeupDeliver {
  const port = process.env.AGENTDEV_VIEWER_PORT || '2026';
  const base = viewerUrl ?? `http://127.0.0.1:${port}`;
  return async (event) => {
    const res = await fetch(
      `${base}/api/agents/${encodeURIComponent(agentId)}/user-turn`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          // ViewerWorker 非回环 HTTP bind 时全端点要求内部 Bearer；Claw
          // 宿主把同一 token 注入 runtime 环境，后台唤醒与 dequeue 使用同一认证。
          ...(process.env.PROTOCLAW_INTERNAL_TOKEN
            ? { Authorization: `Bearer ${process.env.PROTOCLAW_INTERNAL_TOKEN}` }
            : {}),
        },
        body: JSON.stringify({
          text: event.text,
          kind: 'reminder',
          source: 'shell',
          sourceRef: event.eventId,
          // 接收者会话（事件创建时捕获；未声明时不携带，单 runtime 现状）。
          ...(event.sessionId ? { sessionId: event.sessionId } : {}),
          // 工作归属轮次（ADR-0066）：宿主据此在准入前拒绝归属已撤销轮的提醒。
          ownerTurnIds: event.ownerTurnIds,
          metadata: {
            shell: {
              taskId: event.workIds[event.workIds.length - 1]!,
              taskIds: [...event.workIds],
            },
          },
        }),
        signal: AbortSignal.timeout(DELIVER_TIMEOUT_MS),
      },
    );
    if (!res.ok) {
      throw new Error(`viewer user-turn delivery failed: HTTP ${res.status}`);
    }
    // 2xx 也必须完成 payload 校验：损坏响应与显式拒绝都算投递失败。
    let payload: unknown;
    try {
      payload = await res.json();
    } catch {
      throw new Error(`viewer user-turn delivery failed: unparseable response body (HTTP ${res.status})`);
    }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error(`viewer user-turn delivery failed: unexpected response payload (HTTP ${res.status})`);
    }
    const rejection = payload as { success?: unknown; ok?: unknown; code?: unknown; error?: unknown };
    if (rejection.success === false || rejection.ok === false) {
      // code 是稳定机器分类，error 是人读消息——两者都带便于诊断与断言。
      const detail = [
        typeof rejection.code === 'string' && rejection.code ? rejection.code : null,
        typeof rejection.error === 'string' && rejection.error ? rejection.error : null,
      ].filter(Boolean).join(': ') || 'rejected by host';
      throw new Error(`viewer user-turn delivery rejected: ${detail} (HTTP ${res.status})`);
    }
  };
}

// ---------------------------------------------------------------------------
// 前台运行（固定预算 + 超时转后台）
// ---------------------------------------------------------------------------

export interface ForegroundRunOptions extends BgSpawnOptions {
  command: string;
  /** 前台预算（毫秒）。 */
  budgetMs: number;
  /** 框架 executor 的合并 signal（用户打断与框架超时共用）。 */
  signal?: AbortSignal;
  /**
   * 终止原因查询（executor 注入）：'timeout' 等系统原因 → 转后台继续跑；
   * 'user' 或缺省（无法判定）→ kill + drain（ADR-0005 现状语义，用户打断即停）。
   */
  termination?: () => string | null;
  /**
   * 终止 settle 截止（executor 注入，TOOL_TERMINATION_SETTLE_MS 契约）：
   * kill 后的 drain 预算按它裁剪，保证在宽限期内 resolve（否则 executor 判
   * ToolInterruptError，部分输出丢失）。
   */
  terminationDeadline?: () => number | null;
}

export interface ForegroundRunResult {
  outcome: ForegroundOutcome;
  /** 超时转后台时收养的任务句柄；否则 null。 */
  adoptedTask: BgTask | null;
}

/**
 * 前台语义的运行核心：spawn + 收集，budget/signal 触发时不 kill 而是收养进
 * 登记表（ADR-0005 中断即结果——中断的结果是"已转后台"）。
 *
 * 调用方负责把 adoptedTask 渲染为转后台文案；completed 分支由调用方按现状
 * 截断语义格式化（见 formatForegroundOutput）。
 */
export function runForegroundWithBudget(
  opts: ForegroundRunOptions,
  adopt: (child: ChildProcess, preOutput: { stdout: string; stderr: string }) => BgTask,
): Promise<ForegroundRunResult> {
  const child = spawnBackgroundProcess(opts.command, opts);
  let stdout = '';
  let stderr = '';
  let settled = false;
  let selfTimedOut = false;
  let terminating = false;
  const startedAt = Date.now();

  return new Promise<ForegroundRunResult>((resolve) => {
    const stdoutListener = (d: Buffer | string) => { stdout += d.toString(); };
    const stderrListener = (d: Buffer | string) => { stderr += d.toString(); };
    const detachCollectors = () => {
      // 转后台前先摘闭包收集器，避免与 registry 的收集并存泄漏（长任务全量输出）。
      child.stdout?.removeListener('data', stdoutListener);
      child.stderr?.removeListener('data', stderrListener);
    };

    // 直调（无 executor 计时）场景的自兜底：预算到点自行触发超时路径；
    // 经 executor 调用时 executor 先 abort，此定时器在 finish 中清除。
    let budgetTimer: ReturnType<typeof setTimeout> | null = opts.budgetMs > 0
      ? setTimeout(() => { selfTimedOut = true; onAbort(); }, opts.budgetMs)
      : null;
    budgetTimer?.unref?.();

    const finish = (outcome: ForegroundOutcome, adopted: BgTask | null) => {
      if (settled) return;
      settled = true;
      if (budgetTimer) { clearTimeout(budgetTimer); budgetTimer = null; }
      opts.signal?.removeEventListener('abort', onAbort);
      resolve({ outcome, adoptedTask: adopted });
    };

    const drainBudgetMs = () => {
      // 宽限期（executor TOOL_TERMINATION_SETTLE_MS=1s）内必须 resolve；缺省 800ms
      // 给 settle 留调度余量（drain 用满 1s 会输给 executor 的竞速）。
      const deadline = opts.terminationDeadline?.() ?? null;
      return deadline === null ? 800 : Math.max(0, Math.min(800, deadline - Date.now()));
    };

    const killAndTerminate = (reason: string) => {
      // 收集器保持挂着：drain 期间的残余输出继续进闭包（部分输出语义）。
      // terminating 标记让主 close listener 让路——kill 触发的 close 属于终止
      // 收集路径，若被 completed 分支抢答（taskkill 后退出码非 0）会覆盖
      // terminated 结果。
      terminating = true;
      try { makeKillChild(child)(); } catch { /* 已退出 */ }
      void drainToEof(child, drainBudgetMs()).then(() => {
        finish({
          kind: 'terminated',
          stdout,
          stderr,
          reason,
          durationMs: Date.now() - startedAt,
        }, null);
      });
    };

    const onAbort = () => {
      if (terminating || settled) return; // 终止路径已接管：预算兜底/重复 abort 不抢答
      const reason = selfTimedOut ? 'timeout' : (opts.termination?.() ?? 'user');
      if (reason === 'user') {
        // 用户主动打断即停（ADR-0005 终止收集语义）：kill 进程树 → drain → 部分输出。
        killAndTerminate(reason);
        return;
      }
      // 系统超时兜底：不 kill，收养继续跑。收养失败（如未配置 registry）必须
      // 退回终止语义——listener 内异常逃逸会让 execute 挂死或以残缺输出假成功。
      try {
        const task = adopt(child, { stdout, stderr });
        detachCollectors(); // adopt 成功后再摘闭包收集器（同步窗口无输出事件）
        finish({ kind: 'aborted', stdout, stderr }, task);
      } catch (err) {
        console.error('[shell] 转后台收养失败，退回终止语义:', err);
        killAndTerminate(reason);
      }
    };

    if (opts.signal) {
      if (opts.signal.aborted) { onAbort(); return; }
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout?.on('data', stdoutListener);
    child.stderr?.on('data', stderrListener);
    child.on('error', (err) => {
      if (terminating) return;
      stderr += `\n[进程错误] ${String(err)}`;
      finish({ kind: 'completed', code: -1, stdout, stderr }, null);
    });
    child.on('close', (code) => {
      if (terminating) return; // kill 后的 close 由终止收集路径消费
      // 托管进程退出时 Job 关闭，命令的退出码是 0（不可信）：按失败返回。
      if (wasTerminatedByHostExit(child)) {
        stderr += `\n${HOST_EXIT_TERMINATION_REASON}`;
        finish({ kind: 'completed', code: -1, stdout, stderr }, null);
        return;
      }
      finish({ kind: 'completed', code: code ?? -1, stdout, stderr }, null);
    });
  });
}

/**
 * 前台完成结果的截断格式化——对齐 runCollectedProcess 既有语义：
 * code=0 时 stdout/stderr 独立截断；非 0 时合并（'--- stderr ---' 分隔）后统一截断。
 * ok=false 由调用方以 reject 表达（现状语义）。
 */
export async function formatForegroundOutput(
  code: number,
  stdout: string,
  cleanStderr: string,
  workdir: string,
): Promise<{ ok: boolean; text: string }> {
  if (code === 0) {
    const [t1] = await processOutputWithPersistence(stdout || '', workdir);
    const [t2] = await processOutputWithPersistence(cleanStderr || '', workdir);
    return { ok: true, text: t1 || t2 };
  }
  const combined = [stdout, cleanStderr].filter(Boolean).join('\n\n--- stderr ---\n');
  const [t] = await processOutputWithPersistence(combined, workdir);
  return { ok: false, text: t };
}

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------

export function fmtDur(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rs = s % 60;
  if (m < 60) return `${m}m${rs ? `${rs}s` : ''}`;
  const h = Math.floor(m / 60);
  return `${h}h${m % 60}m`;
}

/** 模型声明值必须是有限数值（NaN 会让 setTimeout 按 0 延迟处理，形成汇报风暴）。 */
function mustFinite(value: number, field: string): number {
  if (!Number.isFinite(value)) {
    throw new Error(`${field} 必须是有限数值（收到 ${String(value)}）`);
  }
  return value;
}

/** bash 家族共用的 stderr 噪音清理（job control / process group 提示）。 */
export function cleanBashStderr(stderr: string): string {
  return stderr
    .split('\n')
    .filter(line => !line.includes('process group') && !line.includes('job control'))
    .join('\n')
    .trim();
}
