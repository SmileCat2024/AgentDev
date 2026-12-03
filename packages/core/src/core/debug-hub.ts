/**
 * DebugHub - 全局多 Agent 调试中心
 *
 * 职责：
 * - 管理所有 Agent 的注册和注销
 * - 连接到独立的 Viewer Worker UDS 服务器
 * - 路由 Agent 消息到 Worker
 *
 * 设计原则：
 * - 单例模式，全局唯一
 * - 轻量：只做路由，不存储消息
 * - 直观：API 简单明了
 */

import { connect, type Socket } from 'net';
import type { ChildProcess } from 'child_process';
import {
  getDefaultUDSPath,
  type Message,
  type Tool,
  type AgentInfo,
  type DebugHubIPCMessage,
  type Notification,
  type RequestInputMsg,
  type HookInspectorSnapshot,
  type AgentOverviewSnapshot,
  type TodoPlanSnapshot,
  type UserInputRequest,
  type UserInputResponse,
  type UserInputAction,
  type WorkThreadCommandIdentity,
} from './types.js';
import { ClawDebugClient } from './claw-debug-client.js';
import { getClawRuntimeUrl, resolveDebugTransportMode } from './debug-transport.js';
import { getDebugCapabilities, type DebugCapabilities } from './debug-capabilities.js';
import { asMessagePush, planMessagePush } from './message-push-state.js';

// 前向声明 Agent 类型（避免循环依赖）
type Agent = any;

/**
 * Hub 内部存储的 Agent 数据
 */
interface AgentData {
  info: AgentInfo;
  agent: Agent;
}

interface PendingInputRequest {
  agentId: string;
  resolve: (response: UserInputResponse) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
  abortController?: AbortController;
}

export class DebugHub {
  private static instance: DebugHub;
  private readonly transportMode: 'viewer-worker' | 'claw';
  private readonly clawClient?: ClawDebugClient;

  // ========== 状态 ==========
  private agents: Map<string, AgentData> = new Map();
  private nextId: number = 1;
  private readonly processId: string;  // 进程唯一标识

  // 输入请求回调映射：requestId → owned request lifecycle
  private pendingInputRequests = new Map<string, PendingInputRequest>();
  private interruptHandlers = new Map<string, (agentId: string, clearQueue: boolean, cancelledCommands?: WorkThreadCommandIdentity[]) => void | Promise<void>>();
  private globalInterruptHandler?: (agentId: string, clearQueue: boolean, cancelledCommands?: WorkThreadCommandIdentity[]) => void | Promise<void>;
  // 平台停止指令回调（外部 runtime 生命周期通道，ADR-0037）：未注册时收到
  // stop-agent 只记录不动作——停止语义归宿主，框架不代决定退出时机。
  private stopHandlers = new Map<string, (agentId: string) => void | Promise<void>>();
  private globalStopHandler?: (agentId: string) => void | Promise<void>;
  // 队列变更通知回调（queued-input-available 帧）：ViewerWorker 在输入入队
  // 落盘成功后下发的纯加速信号——不携带队列数据，消费仍走 claim/dequeue
  // 完整协议；未注册或信号丢失时，消费方轮询兜底，行为不变。
  private queuedInputAvailableHandlers = new Map<string, (agentId: string) => void | Promise<void>>();
  private globalQueuedInputAvailableHandler?: (agentId: string) => void | Promise<void>;
  // 宿主定向请求回调（host-request 帧，经 ViewerWorker 连接）：payload 透明
  // 传递，返回值经 host-response 帧原路回传。与 stopHandlers 同一注册形态。
  private hostRequestHandlers = new Map<string, (payload: unknown, agentId: string) => unknown>();
  private globalHostRequestHandler?: (payload: unknown, agentId: string) => unknown;
  // 类型化宿主定向请求（ADR-0038）：按 payload.requestType 分发的框架级业务
  // （如 resource.fetch），优先于 per-agent / 全局回调——宿主层全局 handler
  // （feature-comms / capability 分发）注册在前者的场景下，框架业务不能靠
  // per-agent 注册（会遮蔽宿主全局回调），单设一层类型化分发。
  private typedHostRequestHandlers = new Map<string, (payload: unknown, agentId: string) => unknown>();

  // 活跃的输入请求元数据（用于重连恢复）：agentId → requestInfo
  private activeInputRequests = new Map<string, {
    requestId: string;
    prompt: string;
    placeholder?: string;
    initialValue?: string;
    actions?: UserInputAction[];
    mode?: UserInputRequest['mode'];
    questions?: UserInputRequest['questions'];
    timestamp: number;
  }>();

  // ViewerWorker 控制通道客户端连接
  private workerClient?: Socket;
  private udsPath: string;
  private readonly viewerAddress?: { host: string; port: number };
  private readonly internalToken?: string;
  private workerReadBuffer: string = '';
  private workerPort: number | null = null;
  private clientReady: boolean = false;
  private stopped: boolean = false;
  /** Shared connection barrier for every Agent hosted by this process. */
  private connectionPromise?: Promise<void>;
  /** headless 运行时（无 ViewerWorker）下每类消息只告警一次，避免刷屏。 */
  private sendToWorkerWarnedTypes: Set<string> = new Set();

  // 注册锁（防止并发竞争）
  private registrationLock: boolean = false;

  // 重连机制
  private reconnectTimer?: NodeJS.Timeout;
  private executionRefresh?: NodeJS.Timeout;
  private reconnectAttempts: number = 0;
  private readonly RECONNECT_DELAY = 2000;

  // 缓存每个 Agent 的资源注册载荷（根数量 + 模板 entries，用于重连后重新
  // 注册；ADR-0038：路径只在 runtime 侧，不随载荷跨进程）
  private agentResourcePayload: Map<string, { rootCount: number; entries: Record<string, { root: number; rel: string }> }> = new Map();

  // 缓存每个 Agent 的外部输入策略（用于重连后重新注册）
  private agentInputPolicy: Map<string, 'standard' | 'none'> = new Map();

  // Last sent baseline and latest publication can diverge during a disconnect.
  private agentMessagePushState = new Map<string, { messages: Message[]; generation: number; timestamps?: (number | null)[] }>();
  private latestMessagePublications = new Map<string, { messages: Message[]; generation: number; timestamps?: (number | null)[] }>();
  // Claw HTTP 每个 Agent 只保留一个在途请求和一个最新待发送快照，
  // 避免慢 runtime 下按推送次数积累闭包和完整消息数组。
  private agentMessagePushQueues = new Map<string, {
    active: boolean;
    epoch: number;
    pending?: { messages: Message[]; generation: number; forceFull?: boolean; timestamps?: (number | null)[] };
  }>();
  private agentMessageDeltaCounts = new Map<string, number>();
  private agentMessagePushEpochs = new Map<string, number>();
  private static readonly MESSAGE_FULL_RESYNC_INTERVAL = 64;

  // ========== 单例 ==========
  private constructor() {
    this.udsPath = process.env.AGENTDEV_UDS_PATH || getDefaultUDSPath();
    const viewerAddress = process.env.AGENTDEV_VIEWER_ADDR;
    if (viewerAddress) {
      const match = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(viewerAddress);
      const port = match ? Number(match[3]) : NaN;
      if (!match || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`Invalid AGENTDEV_VIEWER_ADDR: ${viewerAddress}`);
      }
      this.viewerAddress = { host: match[1] || match[2], port };
      this.internalToken = process.env.PROTOCLAW_INTERNAL_TOKEN;
      if (!this.internalToken) {
        throw new Error('PROTOCLAW_INTERNAL_TOKEN is required when AGENTDEV_VIEWER_ADDR is set');
      }
    }
    // 使用进程 PID 作为唯一标识，确保多进程环境下 Agent ID 不冲突
    this.processId = String(process.pid);
    this.transportMode = resolveDebugTransportMode();
    if (this.transportMode === 'claw') {
      this.clawClient = new ClawDebugClient({
        processId: this.processId,
        projectRoot: process.cwd(),
      });
    }
  }

  static getInstance(): DebugHub {
    if (!DebugHub.instance) {
      DebugHub.instance = new DebugHub();
    }
    return DebugHub.instance;
  }

  /**
   * 为 Agent 分配进程内稳定且唯一的运行时 ID。
   * 分配不等于注册；同一 ID 可在后续 Viewer attach/re-attach 时复用。
   */
  allocateAgentId(): string {
    return `agent-${this.nextId++}-${this.processId}`;
  }

  // ========== 公开 API ==========

  /**
   * 启动调试服务器
   * @param port HTTP 端口（默认 2026，仅用于显示）
   * @param openBrowser 是否自动打开浏览器（默认 true，已废弃参数）
   */
  async start(port: number = 2026, openBrowser: boolean = true): Promise<void> {
    if (this.clientReady) return;
    if (this.connectionPromise) return this.connectionPromise;

    const pending = this.startInternal(port, openBrowser);
    this.connectionPromise = pending;
    try {
      await pending;
    } finally {
      if (this.connectionPromise === pending) {
        this.connectionPromise = undefined;
      }
    }
  }

  private async startInternal(port: number, openBrowser: boolean): Promise<void> {
    this.stopped = false;
    if (this.transportMode === 'claw') {
      this.workerPort = port;
      try {
        await this.clawClient?.ping();
        if (this.stopped) throw new Error('DebugHub disconnected while connecting');
        this.clientReady = true;
        console.log(`[DebugHub] 已连接到 Claw runtime: ${getClawRuntimeUrl()}`);
      } catch (err) {
        console.warn(`[DebugHub] 无法连接到 Claw runtime: ${(err as Error).message}`);
        console.warn('[DebugHub] 调试功能将被禁用。请先启动 AgentDevClaw runtime。');
        this.clientReady = false;
        throw err;
      }
      return;
    }

    this.workerPort = port;  // 保留用于信息显示
    this.openBrowser = openBrowser;  // 保存浏览器打开设置

    try {
      await this.connectToWorker();
      console.log(`[DebugHub] 调试服务器已连接: http://localhost:${port}`);
    } catch (connectErr) {
      // 托管环境（显式指定 UDS 或 TCP 地址，由宿主注入）：ViewerWorker
      // 生命周期归宿主管，连接失败说明宿主 viewer 未就绪或已失联。此时自动
      // 拉起只会起一个注定端口冲突的 worker——它在退出前还会 unlink 并抢占
      // 宿主的 sock 路径，把宿主与全部 runtime 的 IPC 通道一起拖死。直接把
      // 连接错误上抛，让宿主感知失败。
      if (this.stopped || process.env.AGENTDEV_UDS_PATH || process.env.AGENTDEV_VIEWER_ADDR) {
        throw connectErr;
      }

      // 连接失败，尝试自动启动 ViewerWorker（仅独立使用框架的场景）
      console.log(`[DebugHub] ViewerWorker 未运行，正在自动启动...`);
      try {
        await this.spawnViewerWorker();
        // 等待服务器启动
        await new Promise(resolve => setTimeout(resolve, 1000));
        // 再次尝试连接
        await this.connectToWorker();
        console.log(`[DebugHub] 调试服务器已连接: http://localhost:${port}`);
      } catch (spawnErr) {
        console.warn(`[DebugHub] 无法启动 ViewerWorker: ${(spawnErr as Error).message}`);
        console.warn(`[DebugHub] 调试功能将被禁用。请手动运行 'agentdev-viewer' 启动调试服务器。`);
        this.clientReady = false;
        // A Viewer-backed Agent cannot safely continue without its transport:
        // registration/input messages would otherwise be silently discarded.
        throw spawnErr;
      }
    }
  }

  /**
   * 自动启动 ViewerWorker 进程
   */
  private openBrowser: boolean = true;
  private viewerWorkerProcess?: ChildProcess;

  private async spawnViewerWorker(): Promise<void> {
    const { spawn } = await import('child_process');
    const { existsSync } = await import('fs');
    const { fileURLToPath } = await import('url');
    const { dirname, join } = await import('path');

    // 查找 viewer.js 的路径
    let viewerPath: string;

    // 方式1: 优先使用 require.resolve（最可靠）
    try {
      const agentdevPath = require.resolve('agentdev/package.json');
      viewerPath = join(dirname(agentdevPath), 'dist', 'cli', 'viewer.js');
    } catch {
      // 方式2: 从当前模块解析
      try {
        const currentDir = dirname(fileURLToPath(import.meta.url));
        viewerPath = join(currentDir, '..', 'cli', 'viewer.js');
      } catch {
        // 方式3: 使用 bin 命令
        viewerPath = 'agentdev-viewer';
      }
    }

    // 验证文件存在
    if (viewerPath !== 'agentdev-viewer' && !existsSync(viewerPath)) {
      // 回退到 bin 命令
      viewerPath = 'agentdev-viewer';
    }

    return new Promise((resolve, reject) => {
      try {
        // 设置环境变量
        const env = {
          ...process.env,
          AGENTDEV_PORT: String(this.workerPort || 2026),
          AGENTDEV_OPEN_BROWSER: this.openBrowser ? 'true' : 'false',
          AGENTDEV_UDS_PATH: this.udsPath,
          ...(this.viewerAddress ? { AGENTDEV_VIEWER_ADDR: `${this.viewerAddress.host}:${this.viewerAddress.port}` } : {}),
        };

        console.log(`[DebugHub] 启动 ViewerWorker: ${viewerPath}`);

        // 如果是 bin 命令，直接运行命令；否则用 node 执行
        const isBinCommand = viewerPath === 'agentdev-viewer' || viewerPath === 'agentdev-server';
        const command = isBinCommand ? viewerPath : 'node';
        const args = isBinCommand ? [] : [viewerPath];

        this.viewerWorkerProcess = spawn(command, args, {
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: false,
          shell: isBinCommand, // bin 命令需要 shell 来解析
        });

        this.viewerWorkerProcess.on('error', (err: Error) => {
          console.error('[DebugHub] ViewerWorker 进程错误:', err.message);
          reject(err);
        });

        // 输出 ViewerWorker 的日志
        this.viewerWorkerProcess.stdout?.on('data', (data: Buffer) => {
          const lines = data.toString().trim().split('\n');
          for (const line of lines) {
            console.log(`[ViewerWorker] ${line}`);
          }
        });

        this.viewerWorkerProcess.stderr?.on('data', (data: Buffer) => {
          const lines = data.toString().trim().split('\n');
          for (const line of lines) {
            console.error(`[ViewerWorker] ${line}`);
          }
        });

        // 给进程一点时间启动
        setTimeout(() => {
          if (this.viewerWorkerProcess && !this.viewerWorkerProcess.killed) {
            resolve();
          } else {
            reject(new Error('ViewerWorker 进程启动失败'));
          }
        }, 500);
      } catch (err) {
        reject(err);
      }
    });
  }

  /**
   * 停止调试服务器
   */
  stop(): void {
    if (this.transportMode === 'viewer-worker' && this.workerClient) {
      this.sendToWorker({ type: 'stop' });
    }
    this.disconnect();
  }

  /** Close this client's connection without stopping the shared ViewerWorker. */
  disconnect(): void {
    this.stopped = true;
    this.clientReady = false;
    clearInterval(this.executionRefresh);
    this.executionRefresh = undefined;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    const socket = this.workerClient;
    this.workerClient = undefined;
    // Flush queued frames (e.g. unregister-agent), without waiting for a peer FIN.
    socket?.destroySoon();
  }

  /**
   * 手动重连（可选）
   * 如果已经连接，则不执行任何操作
   */
  async reconnect(): Promise<void> {
    if (this.transportMode === 'claw') {
      await this.start(this.workerPort ?? 2026, false);
      if (!this.clientReady) {
        throw new Error('Claw runtime reconnect failed');
      }
      return;
    }

    if (this.clientReady && this.workerClient) {
      console.log('[DebugHub] 已经连接，无需重连');
      return;
    }

    // 重置重连状态
    this.reconnectAttempts = 0;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }

    try {
      await this.connectToWorker();
      console.log('[DebugHub] ✅ 手动重连成功');
    } catch (error) {
      console.error(`[DebugHub] 手动重连失败: ${(error as Error).message}`);
      throw error;
    }
  }

  /**
   * 注册 Agent
   * @param agent Agent 实例
   * @param name 显示名称（可选，默认使用类名）
   * @param resourceRootCount 资源根数量（rootId = 0..n-1，可选；ADR-0038）
   * @param templateEntries 模板名 → {root 编号, rel 相对路径}（可选）
   * @returns 分配的 agentId
   */
  registerAgent(
    agent: Agent,
    name?: string,
    resourceRootCount?: number,
    templateEntries?: Record<string, { root: number; rel: string }>,
    hookInspector?: HookInspectorSnapshot,
    overview?: AgentOverviewSnapshot,
    projectRoot?: string,
    reservedAgentId?: string,
    inputPolicy?: 'standard' | 'none',
    runtimeIdentity?: { runtimeInstanceId?: string; threadId?: string; headGeneration?: number; sessionId?: string },
  ): string {
    // 等待注册锁
    while (this.registrationLock) {
      // 简单的忙等待（实际场景中竞争很少）
    }
    this.registrationLock = true;

    try {
      const resolvedProjectRoot = projectRoot || process.cwd();
      const id = reservedAgentId || this.allocateAgentId();
      const existing = this.agents.get(id);
      if (existing && existing.agent !== agent) {
        throw new Error(`Agent ID '${id}' is already registered by another Agent instance`);
      }
      const info: AgentInfo = {
        id,
        name: name || agent.constructor.name,
        registeredAt: existing?.info.registeredAt ?? Date.now(),
        projectRoot: resolvedProjectRoot,
      };

      this.agents.set(id, { info, agent });

      // 缓存资源注册载荷（用于重连后重新注册）
      if (resourceRootCount !== undefined || templateEntries) {
        this.agentResourcePayload.set(id, {
          rootCount: resourceRootCount ?? 0,
          entries: templateEntries ?? {},
        });
      }

      // 缓存外部输入策略（用于重连后重新注册）
      if (inputPolicy) {
        this.agentInputPolicy.set(id, inputPolicy);
      }

      // 通知 Worker
      if (this.transportMode === 'claw') {
        void this.clawClient?.registerAgent({
          agentId: id,
          name: info.name,
          projectRoot: resolvedProjectRoot,
          resourceRootCount: resourceRootCount ?? 0,
          templateEntries: templateEntries ?? {},
          hookInspector,
          overview,
          inputPolicy: inputPolicy || undefined,
          ...runtimeIdentity,
        }).catch(error => {
          console.error(`[DebugHub] Claw registerAgent 失败: ${(error as Error).message}`);
        });
      } else {
        this.sendToWorker({
          type: 'register-agent',
          agentId: id,
          name: info.name,
          createdAt: info.registeredAt,
          projectRoot: resolvedProjectRoot,
          resourceRootCount: resourceRootCount ?? 0,
          templateEntries: templateEntries ?? {},
          hookInspector,
          overview,
          inputPolicy: inputPolicy || undefined,
          ...DebugHub.toRegisterIdentity(runtimeIdentity),
          executionStatus: agent.readExecutionStatus?.(),
        });
      }

      console.log(`[DebugHub] Agent 已注册: ${id} (${info.name})`);
      return id;
    } finally {
      this.registrationLock = false;
    }
  }

  /**
   * 注销 Agent
   * @param agentId Agent ID
   */
  unregisterAgent(agentId: string): void {
    this.interruptHandlers.delete(agentId);
    this.cancelInputRequests(agentId, `Agent '${agentId}' was unregistered`);
    this.activeInputRequests.delete(agentId);

    const deleted = this.agents.delete(agentId);
    if (deleted) {
      this.agentResourcePayload.delete(agentId);
      this.agentInputPolicy.delete(agentId);
      this.agentMessagePushState.delete(agentId);
      this.latestMessagePublications.delete(agentId);
      this.agentMessagePushQueues.delete(agentId);
      this.agentMessageDeltaCounts.delete(agentId);
      this.agentMessagePushEpochs.set(agentId, (this.agentMessagePushEpochs.get(agentId) ?? 0) + 1);
      if (this.transportMode === 'claw') {
        void this.clawClient?.unregisterAgent(agentId).catch(error => {
          console.error(`[DebugHub] Claw unregisterAgent 失败: ${(error as Error).message}`);
        });
      } else {
        this.sendToWorker({ type: 'unregister-agent', agentId });
      }
      console.log(`[DebugHub] Agent 已注销: ${agentId}`);
    }
  }

  /**
   * 推送 Agent 消息
   * @param agentId Agent ID
   * @param messages 消息数组
   * @param timestamps 与 messages 等长的时间元表（毫秒；null = 无时间锚）
   */
  pushMessages(agentId: string, messages: Message[], push?: { forceFull?: boolean }, timestamps?: (number | null)[]): void {
    const generation = this.resolveAgentMessageGeneration(agentId);

    if (this.transportMode === 'claw') {
      const epoch = this.agentMessagePushEpochs.get(agentId) ?? 0;
      const queue = this.agentMessagePushQueues.get(agentId) ?? { active: false, epoch };
      queue.pending = { messages, generation, forceFull: push?.forceFull, timestamps };
      this.agentMessagePushQueues.set(agentId, queue);
      if (!queue.active) {
        queue.active = true;
        void this.drainClawMessageQueue(agentId, queue, epoch);
      }
      return;
    }

    const publication = { messages, generation, timestamps };
    if (this.agents.has(agentId)) this.latestMessagePublications.set(agentId, publication);
    const previous = this.agentMessagePushState.get(agentId);
    const deltaCount = this.agentMessageDeltaCounts.get(agentId) ?? 0;
    const forceFull = push?.forceFull === true || deltaCount >= DebugHub.MESSAGE_FULL_RESYNC_INTERVAL;
    const plan = forceFull
      ? { mode: 'full' as const, messages, timestamps: timestamps ?? new Array(messages.length).fill(null) as (number | null)[], generation }
      : planMessagePush(
        previous?.messages,
        messages,
        generation,
        previous?.generation ?? generation,
        timestamps,
        previous?.timestamps ?? null,
      );
    if (!plan) return;

    const sent = this.sendToWorker(asMessagePush(agentId, plan));
    if (sent) {
      this.agentMessagePushState.set(agentId, publication);
      this.agentMessageDeltaCounts.set(agentId, plan.mode === 'full' ? 0 : deltaCount + 1);
    }
  }

  private resendMessagePublication(agentId: string): void {
    if (!this.agents.has(agentId)) return;
    const publication = this.latestMessagePublications.get(agentId);
    if (!publication) return;
    const sent = this.sendToWorker(asMessagePush(agentId, {
      mode: 'full', ...publication,
      timestamps: publication.timestamps ?? new Array(publication.messages.length).fill(null),
    }));
    if (sent) {
      this.agentMessagePushState.set(agentId, publication);
      this.agentMessageDeltaCounts.set(agentId, 0);
    }
  }

  private async drainClawMessageQueue(
    agentId: string,
    queue: { active: boolean; epoch: number; pending?: { messages: Message[]; generation: number; forceFull?: boolean; timestamps?: (number | null)[] } },
    epoch: number,
  ): Promise<void> {
    try {
      while (queue.pending) {
        const item = queue.pending;
        queue.pending = undefined;
        if (epoch !== (this.agentMessagePushEpochs.get(agentId) ?? 0)) return;
        const previous = this.agentMessagePushState.get(agentId);
        const deltaCount = this.agentMessageDeltaCounts.get(agentId) ?? 0;
        const forceFull = item.forceFull === true || deltaCount >= DebugHub.MESSAGE_FULL_RESYNC_INTERVAL;
        const plan = forceFull
          ? { mode: 'full' as const, messages: item.messages, timestamps: item.timestamps ?? new Array(item.messages.length).fill(null) as (number | null)[], generation: item.generation }
          : planMessagePush(
            previous?.messages,
            item.messages,
            item.generation,
            previous?.generation ?? item.generation,
            item.timestamps,
            previous?.timestamps ?? null,
          );
        if (!plan) continue;

        const push = asMessagePush(agentId, plan);
        await this.clawClient?.pushMessages(agentId, push.messages, {
          mode: push.mode,
          baseCount: 'baseCount' in push ? push.baseCount : undefined,
          generation: push.generation,
          timestamps: push.timestamps,
        });
        if (epoch !== (this.agentMessagePushEpochs.get(agentId) ?? 0)) return;
        this.agentMessagePushState.set(agentId, { messages: item.messages, generation: item.generation, timestamps: item.timestamps });
        this.agentMessageDeltaCounts.set(agentId, push.mode === 'full' ? 0 : deltaCount + 1);
      }
    } catch (error) {
      this.agentMessagePushState.delete(agentId);
      this.agentMessageDeltaCounts.delete(agentId);
      console.error(`[DebugHub] Claw pushMessages 失败: ${(error as Error).message}`);
    } finally {
      queue.active = false;
      if (queue.pending) {
        queue.active = true;
        void this.drainClawMessageQueue(agentId, queue, epoch);
      }
    }
  }

  /**
   * 注册 Agent 工具
   * @param agentId Agent ID
   * @param tools 工具数组
   */
  registerAgentTools(agentId: string, tools: Tool[]): void {
    if (this.transportMode === 'claw') {
      void this.clawClient?.registerTools(agentId, tools).catch(error => {
        console.error(`[DebugHub] Claw registerTools 失败: ${(error as Error).message}`);
      });
      return;
    }

    this.sendToWorker({
      type: 'register-tools',
      agentId,
      tools,
    });
  }

  updateAgentInspector(agentId: string, hookInspector: HookInspectorSnapshot): void {
    if (this.transportMode === 'claw') {
      void this.clawClient?.updateInspector(agentId, hookInspector).catch(error => {
        console.error(`[DebugHub] Claw updateInspector 失败: ${(error as Error).message}`);
      });
      return;
    }

    this.sendToWorker({
      type: 'update-agent-inspector',
      agentId,
      hookInspector,
    });
  }

  updateAgentOverview(agentId: string, overview: AgentOverviewSnapshot): void {
    if (this.transportMode === 'claw') {
      void this.clawClient?.updateOverview(agentId, overview).catch(error => {
        console.error(`[DebugHub] Claw updateOverview 失败: ${(error as Error).message}`);
      });
      return;
    }

    this.sendToWorker({
      type: 'update-agent-overview',
      agentId,
      overview,
    });
  }

  updateTodoPlan(agentId: string, plan: TodoPlanSnapshot): void {
    if (this.transportMode === 'claw') {
      void this.clawClient?.updateTodoPlan(agentId, plan).catch(error => {
        console.error(`[DebugHub] Claw updateTodoPlan 失败: ${(error as Error).message}`);
      });
      return;
    }

    this.sendToWorker({
      type: 'update-todo-plan',
      agentId,
      plan,
    } as DebugHubIPCMessage);
  }

  /**
   * 获取所有已注册的 Agent 信息
   */
  getAgentList(): AgentInfo[] {
    return Array.from(this.agents.values()).map(v => v.info);
  }

  isAgentRegistered(agentId: string): boolean {
    return this.agents.has(agentId);
  }

  getTransportMode(): 'viewer-worker' | 'claw' {
    return this.transportMode;
  }

  getCapabilities(): DebugCapabilities {
    return getDebugCapabilities();
  }

  setInterruptHandler(
    agentIdOrHandler: string | ((agentId: string, clearQueue: boolean, cancelledCommands?: WorkThreadCommandIdentity[]) => void | Promise<void>) | undefined,
    handler?: (agentId: string, clearQueue: boolean, cancelledCommands?: WorkThreadCommandIdentity[]) => void | Promise<void>,
  ): () => void {
    if (typeof agentIdOrHandler === 'string') {
      // per-agent 注册
      if (handler) {
        this.interruptHandlers.set(agentIdOrHandler, handler);
        return () => {
          if (this.interruptHandlers.get(agentIdOrHandler) === handler) {
            this.interruptHandlers.delete(agentIdOrHandler);
          }
        };
      } else {
        this.interruptHandlers.delete(agentIdOrHandler);
        return () => {};
      }
    } else {
      // 旧式全局 fallback
      this.globalInterruptHandler = agentIdOrHandler;
      return () => {
        if (this.globalInterruptHandler === agentIdOrHandler) {
          this.globalInterruptHandler = undefined;
        }
      };
    }
  }

  /**
   * 注册平台停止指令回调：ViewerWorker 下发 stop-agent 时触发。返回注销函数。
   * 与 setInterruptHandler 同一注册形态（per-agent 优先，全局 fallback）。
   */
  setStopHandler(
    agentIdOrHandler: string | ((agentId: string) => void | Promise<void>) | undefined,
    handler?: (agentId: string) => void | Promise<void>,
  ): () => void {
    if (typeof agentIdOrHandler === 'string') {
      if (handler) {
        this.stopHandlers.set(agentIdOrHandler, handler);
        return () => {
          if (this.stopHandlers.get(agentIdOrHandler) === handler) {
            this.stopHandlers.delete(agentIdOrHandler);
          }
        };
      }
      this.stopHandlers.delete(agentIdOrHandler);
      return () => {};
    }
    this.globalStopHandler = agentIdOrHandler;
    return () => {
      if (this.globalStopHandler === agentIdOrHandler) {
        this.globalStopHandler = undefined;
      }
    };
  }

  /**
   * 注册队列变更通知回调：ViewerWorker 下发 queued-input-available 帧时
   * 触发（输入入队落盘成功之后）。信号不携带数据，回调应触发一次既有的
   * claim/dequeue 消费尝试。返回注销函数。
   * 与 setStopHandler 同一注册形态（per-agent 优先，全局 fallback）。
   */
  setQueuedInputAvailableHandler(
    agentIdOrHandler: string | ((agentId: string) => void | Promise<void>) | undefined,
    handler?: (agentId: string) => void | Promise<void>,
  ): () => void {
    if (typeof agentIdOrHandler === 'string') {
      if (handler) {
        this.queuedInputAvailableHandlers.set(agentIdOrHandler, handler);
        return () => {
          if (this.queuedInputAvailableHandlers.get(agentIdOrHandler) === handler) {
            this.queuedInputAvailableHandlers.delete(agentIdOrHandler);
          }
        };
      }
      this.queuedInputAvailableHandlers.delete(agentIdOrHandler);
      return () => {};
    }
    this.globalQueuedInputAvailableHandler = agentIdOrHandler;
    return () => {
      if (this.globalQueuedInputAvailableHandler === agentIdOrHandler) {
        this.globalQueuedInputAvailableHandler = undefined;
      }
    };
  }

  /**
   * 注册宿主定向请求回调：ViewerWorker 下发 host-request 帧时触发，
   * 返回值（或抛出的异常）经 host-response 帧回传给发起方。
   * 与 setStopHandler 同一注册形态（per-agent 优先，全局 fallback）。
   */
  setHostRequestHandler(
    agentIdOrHandler: string | ((payload: unknown, agentId: string) => unknown) | undefined,
    handler?: (payload: unknown, agentId: string) => unknown,
  ): () => void {
    if (typeof agentIdOrHandler === 'string') {
      if (handler) {
        this.hostRequestHandlers.set(agentIdOrHandler, handler);
        return () => {
          if (this.hostRequestHandlers.get(agentIdOrHandler) === handler) {
            this.hostRequestHandlers.delete(agentIdOrHandler);
          }
        };
      }
      this.hostRequestHandlers.delete(agentIdOrHandler);
      return () => {};
    }
    this.globalHostRequestHandler = agentIdOrHandler;
    return () => {
      if (this.globalHostRequestHandler === agentIdOrHandler) {
        this.globalHostRequestHandler = undefined;
      }
    };
  }

  /**
   * 注册类型化宿主定向请求回调（ADR-0038）：host-request 帧的 payload 携带
   * 字符串 requestType 时优先分发到对应类型回调，未命中再走 per-agent /
   * 全局回调。同一 requestType 重复注册以后者覆盖前者（与 setStopHandler
   * 的替换语义一致）。返回注销函数。
   */
  setHostRequestTypeHandler(
    requestType: string,
    handler?: (payload: unknown, agentId: string) => unknown,
  ): () => void {
    if (handler) {
      this.typedHostRequestHandlers.set(requestType, handler);
      return () => {
        if (this.typedHostRequestHandlers.get(requestType) === handler) {
          this.typedHostRequestHandlers.delete(requestType);
        }
      };
    }
    this.typedHostRequestHandlers.delete(requestType);
    return () => {};
  }

  /**
   * 根据 Agent 实例获取其 ID
   */
  getAgentId(agent: Agent): string | undefined {
    for (const [id, data] of this.agents) {
      if (data.agent === agent) {
        return id;
      }
    }
    return undefined;
  }

  /**
   * 获取 Worker 端口
   */
  getPort(): number | null {
    return this.workerPort;
  }

  /**
   * 检查是否已连接到 ViewerWorker
   */
  isConnected(): boolean {
    if (this.transportMode === 'claw') {
      return this.clientReady;
    }
    return this.clientReady && !!this.workerClient;
  }

  /**
   * 推送通知
   * @param agentId Agent ID
   * @param notification 通知对象
   */
  publishExecutionStatus(agentId: string): void {
    // Snapshots supersede each other. Do not queue more on a congested socket;
    // the independent refresh publishes the latest state once it can write again.
    if (!this.clientReady || this.transportMode !== 'viewer-worker' || this.workerClient?.writableNeedDrain) return;
    const snapshot = this.agents.get(agentId)?.agent.readExecutionStatus?.();
    if (snapshot) this.sendToWorker({ type: 'push-execution-status', agentId, snapshot });
  }

  pushNotification(agentId: string, notification: Notification): void {
    if (this.transportMode === 'claw') {
      void this.clawClient?.pushNotification(agentId, notification).catch(error => {
        console.error(`[DebugHub] Claw pushNotification 失败: ${(error as Error).message}`);
      });
      return;
    }

    this.sendToWorker({
      type: 'push-notification',
      agentId,
      notification,
    });
  }

  /**
   * 请求用户输入
   * @param agentId Agent ID
   * @param prompt 提示信息
   * @param timeout 超时时间（毫秒），默认 Infinity（无限等待）
   * @returns Promise<string> 用户输入内容
   */
  requestUserInput(agentId: string, prompt: string, timeout: number = Infinity): Promise<string> {
    return this.requestUserInputEvent(agentId, { prompt }, timeout).then((response) => {
      if (response.kind !== 'text') {
        throw new Error(`Expected text user input but received action '${response.actionId ?? 'unknown'}'`);
      }
      return response.text ?? '';
    });
  }

  requestUserInputEvent(
    agentId: string,
    request: UserInputRequest,
    timeout: number = Infinity,
  ): Promise<UserInputResponse> {
    // 输入是每个 Agent 的单一租约，不允许多个 Promise 同时争抢下一次回复。
    if (this.activeInputRequests.has(agentId)) {
      return Promise.reject(new Error(`Agent '${agentId}' already has an active user input lease`));
    }

    if (this.transportMode === 'claw') {
      if (!this.clawClient) {
        return Promise.reject(new Error('Claw client is not available'));
      }
      const localRequestId = `claw-input-${agentId}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const abortController = new AbortController();
      return new Promise((resolve, reject) => {
        this.pendingInputRequests.set(localRequestId, {
          agentId,
          resolve,
          reject,
          abortController,
        });
        this.activeInputRequests.set(agentId, {
          requestId: localRequestId,
          prompt: request.prompt,
          placeholder: request.placeholder,
          initialValue: request.initialValue,
          actions: request.actions,
          mode: request.mode,
          questions: request.questions,
          timestamp: Date.now(),
        });
        this.clawClient!.requestUserInput(agentId, request, timeout, abortController.signal)
          .then(response => this.settleInputRequest(localRequestId, { response }))
          .catch(error => this.settleInputRequest(localRequestId, {
            error: error instanceof Error ? error : new Error(String(error)),
          }));
      });
    }

    const requestId = `input-${agentId}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

    return new Promise((resolve, reject) => {
      const pending: PendingInputRequest = { agentId, resolve, reject };
      if (timeout !== Infinity) {
        pending.timer = setTimeout(() => {
          this.settleInputRequest(requestId, {
            error: new Error(`User input timeout after ${timeout}ms`),
          });
        }, timeout);
      }

      this.pendingInputRequests.set(requestId, pending);

      // 记录活跃请求（用于重连恢复）
      this.activeInputRequests.set(agentId, {
        requestId,
        prompt: request.prompt,
        placeholder: request.placeholder,
        initialValue: request.initialValue,
        actions: request.actions,
        mode: request.mode,
        questions: request.questions,
        timestamp: Date.now(),
      });

      // 发送请求到 ViewerWorker
      this.sendToWorker({
        type: 'request-input',
        agentId,
        requestId,
        prompt: request.prompt,
        placeholder: request.placeholder,
        initialValue: request.initialValue,
        actions: request.actions,
        mode: request.mode,
        questions: request.questions,
        timeout,
      } as RequestInputMsg);
    });
  }

  // ========== 内部方法 ==========

  /**
   * 连接到 UDS 服务器
   */
  private async connectToWorker(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = this.viewerAddress
        ? connect(this.viewerAddress.port, this.viewerAddress.host)
        : connect(this.udsPath);
      this.workerClient = socket;

      socket.on('connect', () => {
        if (this.workerClient !== socket) return;
        this.workerReadBuffer = '';
        if (this.viewerAddress) {
          socket.write(JSON.stringify({ type: 'auth', token: this.internalToken }) + '\n');
        } else {
          this.markWorkerConnected(socket);
          resolve();
        }
      });

      socket.setEncoding('utf8');
      socket.on('data', (data: string) => {
        if (this.workerClient !== socket) return;
        this.workerReadBuffer += data;
        const lines = this.workerReadBuffer.split('\n');
        this.workerReadBuffer = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.type === 'auth-ok' && this.viewerAddress && !this.clientReady) {
              this.markWorkerConnected(socket);
              resolve();
            } else if (msg.type === 'auth-error') {
              socket.destroy(new Error('ViewerWorker TCP authentication failed'));
            } else {
              this.handleWorkerMessage(msg);
            }
          } catch (err) {
            console.error('[DebugHub] Worker 消息解析失败:', err);
          }
        }
      });

      socket.on('error', (err: Error) => {
        if (this.workerClient === socket) this.clientReady = false;
        reject(new Error(`连接 ViewerWorker 失败 (${this.viewerAddress ? `${this.viewerAddress.host}:${this.viewerAddress.port}` : this.udsPath}): ${err.message}\n请先启动 ViewerWorker 服务器`));
      });

      socket.on('close', () => {
        // EOF before TCP authentication (or an explicit disconnect during
        // startup) may close cleanly, without an 'error' event.
        reject(new Error('ViewerWorker connection closed before it was ready'));
        if (this.workerClient !== socket) return;
        this.workerReadBuffer = '';
        this.clientReady = false;
        this.workerClient = undefined;
        console.warn('[DebugHub] 与 ViewerWorker 的连接已断开');
        this.scheduleReconnect();
      });
    });
  }

  private markWorkerConnected(socket: Socket): void {
    this.clientReady = true;
    this.reconnectAttempts = 0;
    console.log(`[DebugHub] 已连接到 ViewerWorker: ${this.viewerAddress ? `${this.viewerAddress.host}:${this.viewerAddress.port}` : this.udsPath}`);

    // 关键：重新注册所有 Agent（用于重连后恢复状态）
    this.reregisterAllAgents();
    clearInterval(this.executionRefresh);
    this.executionRefresh = setInterval(() => {
      if (this.workerClient !== socket || !this.clientReady) {
        return;
      }
      for (const id of this.agents.keys()) this.publishExecutionStatus(id);
    }, 3000);
    this.executionRefresh.unref();
  }

  /**
   * 处理来自 Worker 的消息
   */
  private handleWorkerMessage(msg: any): void {
    switch (msg.type) {
      case 'message-resync': {
        if (this.clientReady && typeof msg.agentId === 'string') this.resendMessagePublication(msg.agentId);
        break;
      }
      // 处理用户输入响应
      case 'input-response': {
        if (this.pendingInputRequests.has(msg.requestId)) {
          this.settleInputRequest(msg.requestId, { response: msg.response ?? {
            kind: 'text',
            text: msg.input,
          } });
        } else {
          console.warn(`[DebugHub] 未知输入响应: ${msg.requestId}`);
        }
        break;
      }

      // 处理中断信号
      case 'interrupt-agent': {
        console.log(`[DebugHub] 收到中断信号: agentId=${msg.agentId}, knownAgents=[${[...this.agents.keys()].join(',')}]`);
        const agentData = this.agents.get(msg.agentId);
        if (agentData?.agent?.getRuntimeInputIdentity?.().hostOwnedInput) break;
        console.log(`[DebugHub] agentData found=${!!agentData}, hasAgent=${!!agentData?.agent}, hasInterrupt=${typeof (agentData?.agent as any)?.interrupt}`);
        let interruptAccepted = false;
        if (agentData?.agent && typeof (agentData.agent as any).interrupt === 'function') {
          interruptAccepted = (agentData.agent as any).interrupt() === true;
          console.log(`[DebugHub] agent.interrupt() returned: ${interruptAccepted}`);
        } else {
          console.warn(`[DebugHub] Agent 不支持中断: ${msg.agentId}`);
        }
        // 中断生效时同步取消该 Agent 挂起的交互输入请求。工具内的输入
        // 等待已被 tool-executor 的 abort 竞争丢弃，若不在此结算 DebugHub
        // 租约，宿主输入循环重开 getUserInputEvent 会被 "already has an
        // active user input lease" 永久拒绝；同时 cancelInputRequests 会
        // 通知 Worker 清除 inputLease，解除对后续 user-turn 的阻塞。
        // 空闲宿主输入槽（interrupt 未被接受）不受影响。
        if (interruptAccepted) {
          this.cancelInputRequests(msg.agentId, `Agent '${msg.agentId}' was interrupted`);
        }
        const specificHandler = this.interruptHandlers.get(msg.agentId);
        const effectiveHandler = specificHandler ?? this.globalInterruptHandler;
        if (effectiveHandler) {
          const cancelledCommands = Array.isArray(msg.cancelledCommands) ? msg.cancelledCommands : undefined;
          const handlerResult = cancelledCommands === undefined
            ? effectiveHandler(msg.agentId, msg.clearQueue === true)
            : effectiveHandler(msg.agentId, msg.clearQueue === true, cancelledCommands);
          Promise.resolve(handlerResult).catch((error) => {
            console.error('[DebugHub] interruptHandler 执行失败:', error);
          });
        }
        break;
      }

      // 平台停止指令（外部 runtime 生命周期通道）：宿主注册回调决定优雅退出
      // 路径（持久化、收尾、断连）；未注册回调时仅记录，不自动退出进程。
      case 'stop-agent': {
        console.log(`[DebugHub] 收到停止指令: agentId=${msg.agentId}`);
        const stopHandler = this.stopHandlers.get(msg.agentId) ?? this.globalStopHandler;
        if (stopHandler) {
          Promise.resolve(stopHandler(msg.agentId)).catch((error) => {
            console.error('[DebugHub] stopHandler 执行失败:', error);
          });
        } else {
          console.warn(`[DebugHub] 无停止回调，忽略停止指令: agentId=${msg.agentId}`);
        }
        break;
      }

      // 队列变更通知（纯加速信号）：ViewerWorker 在输入入队落盘成功后下发。
      // 不携带队列数据——事实仍在 viewer 持久队列状态机，回调只应触发一次
      // 既有的 claim/dequeue 消费尝试。未注册回调时静默忽略（消费方轮询兜底）。
      case 'queued-input-available': {
        const queueNotifyHandler = this.queuedInputAvailableHandlers.get(msg.agentId)
          ?? this.globalQueuedInputAvailableHandler;
        if (queueNotifyHandler) {
          Promise.resolve(queueNotifyHandler(msg.agentId)).catch((error) => {
            console.error('[DebugHub] queuedInputAvailableHandler 执行失败:', error);
          });
        }
        break;
      }

      // 宿主定向请求：payload 透传给注册回调，返回值/异常经 host-response
      // 帧回传。无回调也必须回 error——ViewerWorker 的 HTTP 调用方在等
      // requestId 关联的响应，静默丢弃会让它挂到超时。
      // 分发顺序：类型化（payload.requestType，ADR-0038）→ per-agent → 全局。
      case 'host-request': {
        console.log(`[DebugHub] 收到宿主定向请求: agentId=${msg.agentId}, requestId=${msg.requestId}`);
        const payloadRecord = (msg.payload !== null && typeof msg.payload === 'object') ? msg.payload as Record<string, unknown> : null;
        const requestType = payloadRecord?.requestType;
        const hostRequestHandler = (typeof requestType === 'string' ? this.typedHostRequestHandlers.get(requestType) : undefined)
          ?? this.hostRequestHandlers.get(msg.agentId)
          ?? this.globalHostRequestHandler;
        if (!hostRequestHandler) {
          this.sendToWorker({ type: 'host-response', requestId: msg.requestId, error: 'No host request handler registered' });
          break;
        }
        // 调用必须包进 then 链：同步 throw 与异步 reject 都要收口为
        // host-response error，直接穿透会静默丢响应（调用方挂到超时）。
        Promise.resolve()
          .then(() => hostRequestHandler(msg.payload, msg.agentId))
          .then((result) => {
            this.sendToWorker({ type: 'host-response', requestId: msg.requestId, result });
          })
          .catch((error) => {
            this.sendToWorker({
              type: 'host-response',
              requestId: msg.requestId,
              error: String((error as Error)?.message || error),
            });
          });
        break;
      }
    }
  }

  /**
   * 将 Agent 侧身份对象（键名 sessionId）映射为 RegisterAgentMsg 契约字段
   * （workSessionId）。UDS 发送端此前原样展开身份对象，sessionId 键永远
   * 不被 viewer 读取端认领，WorkThread fencing 因此拒收一切线程指令
   * （ADR-0047 阶段 5 真实宿主联测捕获）。claw HTTP 通道由 claw-debug-client
   * 做同名映射，不走本方法。
   */
  private static toRegisterIdentity(identity?: {
    runtimeInstanceId?: string; threadId?: string; headGeneration?: number; sessionId?: string;
  }): { runtimeInstanceId?: string; threadId?: string; headGeneration?: number; workSessionId?: string } {
    if (!identity) return {};
    const { runtimeInstanceId, threadId, headGeneration, sessionId } = identity;
    return {
      ...(runtimeInstanceId !== undefined ? { runtimeInstanceId } : {}),
      ...(threadId !== undefined ? { threadId } : {}),
      ...(headGeneration !== undefined ? { headGeneration } : {}),
      ...(sessionId !== undefined ? { workSessionId: sessionId } : {}),
    };
  }

  /**
   * 单 Agent 身份重注册（ADR-0047 换头身份采纳通道）。
   *
   * 与 reregisterAllAgents 的重连全量重同步不同：身份采纳只改变
   * register-agent 携带的线程身份字段，工具与消息注册态不变。claw 模式经
   * clawClient（即发即忘，失败仅日志），UDS 模式同步 sendToWorker；返回
   * 是否已发起推送，不承诺 viewer 已落地（fencing 校验是最终守卫）。
   */
  reregisterAgentIdentity(id: string): boolean {
    const data = this.agents.get(id);
    if (!data) return false;
    const identity = (data.agent as any).getRuntimeInputIdentity?.() || {};
    const hookInspector = (data.agent as any).buildHookInspectorSnapshot?.()
      || (data.agent as any).hookInspector;
    const overview = (data.agent as any).buildOverviewSnapshot?.();
    const resourcePayload = this.agentResourcePayload.get(id) || { rootCount: 0, entries: {} };

    if (this.transportMode === 'claw') {
      void this.clawClient?.registerAgent({
        agentId: id,
        name: data.info.name,
        projectRoot: data.info.projectRoot || process.cwd(),
        resourceRootCount: resourcePayload.rootCount,
        templateEntries: resourcePayload.entries,
        hookInspector,
        overview,
        inputPolicy: this.agentInputPolicy.get(id) || undefined,
        ...identity,
      }).catch((error) => {
        console.error(`[DebugHub] Claw identity re-register 失败: ${(error as Error).message}`);
      });
      return Boolean(this.clawClient);
    }

    return this.sendToWorker({
      type: 'register-agent' as const,
      agentId: id,
      name: data.info.name,
      createdAt: data.info.registeredAt,
      projectRoot: data.info.projectRoot || process.cwd(),
      resourceRootCount: resourcePayload.rootCount,
      templateEntries: resourcePayload.entries,
      hookInspector,
      overview,
      activeInputRequest: this.activeInputRequests.get(id),
      inputPolicy: this.agentInputPolicy.get(id) || undefined,
      ...DebugHub.toRegisterIdentity(identity),
      executionStatus: data.agent.readExecutionStatus?.(),
    });
  }

  /**
   * 重新注册所有 Agent（重连后调用）
   * 确保 ViewerWorker 能够恢复所有 Agent 的注册信息
   */
  private reregisterAllAgents(): void {
    // Re-registration is a full-sync boundary. Any delta baseline from the old
    // Viewer connection is no longer trustworthy.
    this.agentMessagePushState.clear();

    if (this.transportMode === 'claw') {
      for (const [id, data] of this.agents) {
        const hookInspector = (data.agent as any).buildHookInspectorSnapshot?.()
          || (data.agent as any).hookInspector;
        const overview = (data.agent as any).buildOverviewSnapshot?.();
        const resourcePayload = this.agentResourcePayload.get(id) || { rootCount: 0, entries: {} };

        void this.clawClient?.registerAgent({
          agentId: id,
          name: data.info.name,
          projectRoot: data.info.projectRoot || process.cwd(),
          resourceRootCount: resourcePayload.rootCount,
          templateEntries: resourcePayload.entries,
          hookInspector,
          overview,
          inputPolicy: this.agentInputPolicy.get(id) || undefined,
          ...((data.agent as any).getRuntimeInputIdentity?.() || {}),
        }).then(async () => {
          const tools = (data.agent as any).tools;
          if (tools && typeof tools.getEntries === 'function') {
            const entries = tools.getEntries();
            const toolList = entries.map((e: any) => e.tool);
            if (toolList.length > 0) {
              await this.clawClient?.registerTools(id, toolList);
            }
          }

          const context = (data.agent as any).getContext?.();
          if (context && typeof context.getAll === 'function') {
            const messages = context.getAll();
            if (messages.length > 0) {
              const timestamps = typeof context.getTimestamps === 'function' ? context.getTimestamps() : undefined;
              await this.clawClient?.pushMessages(id, messages, {
                mode: 'full',
                generation: this.resolveAgentMessageGeneration(id),
                timestamps,
              });
            }
          }
        }).catch(error => {
          console.error(`[DebugHub] Claw re-register 失败: ${(error as Error).message}`);
        });
      }
      return;
    }

    if (this.agents.size === 0) {
      return;
    }

    console.log(`[DebugHub] 重新注册 ${this.agents.size} 个 Agent...`);

    for (const [id, data] of this.agents) {
      // 获取最新的 hookInspector
      const hookInspector = (data.agent as any).buildHookInspectorSnapshot?.()
        || (data.agent as any).hookInspector;
      const overview = (data.agent as any).buildOverviewSnapshot?.();

      // 获取缓存的资源注册载荷
      const resourcePayload = this.agentResourcePayload.get(id) || { rootCount: 0, entries: {} };

      // 获取活跃的输入请求（用于恢复输入框）
      const activeInputRequest = this.activeInputRequests.get(id);
      if (activeInputRequest) {
        console.log(`[DebugHub] 发现活跃输入请求: ${activeInputRequest.requestId}`);
      }

      this.sendToWorker({
        type: 'register-agent' as const,
        agentId: id,
        name: data.info.name,
        createdAt: data.info.registeredAt,
        projectRoot: data.info.projectRoot || process.cwd(),
        resourceRootCount: resourcePayload.rootCount,
        templateEntries: resourcePayload.entries,
        hookInspector,
        overview,
        activeInputRequest, // 携带活跃输入请求
        inputPolicy: this.agentInputPolicy.get(id) || undefined,
        ...DebugHub.toRegisterIdentity((data.agent as any).getRuntimeInputIdentity?.()),
        executionStatus: data.agent.readExecutionStatus?.(),
      });

      // 重新注册工具（如果有）
      const tools = (data.agent as any).tools;
      if (tools && typeof tools.getEntries === 'function') {
        const entries = tools.getEntries();
        const toolList = entries.map((e: any) => e.tool);
        if (toolList.length > 0) {
          this.sendToWorker({
            type: 'register-tools',
            agentId: id,
            tools: toolList,
          });
        }
      }

      // Rebuild the projection even if no new turn runs after reconnect.
      // Replay the last publication (including an empty or display-only view);
      // consult Context only if this Agent has not published yet.
      if (this.latestMessagePublications.has(id)) {
        this.resendMessagePublication(id);
      } else {
        const context = data.agent.getContext?.();
        if (context) this.pushMessages(id, context.getAll(), { forceFull: true }, context.getTimestamps?.());
      }
    }

    console.log(`[DebugHub] ✅ 重新注册完成`);
  }

  /**
   * 安排重连（指数退避）
   *
   * 无重试上限：sendToWorker 在断连窗口内静默丢弃 push（含 push-messages），
   * viewer 侧状态会停留在最后一次成功推送；一旦放弃重连，该进程内再无
   * 恢复触发点，push 链路永久哑掉。指数退避在 30s 封顶，连接尝试本身
   * 极廉价，持续重试是唯一能保证最终一致（重连后 reRegisterAgents 全量
   * 重推）的策略。
   */
  private scheduleReconnect(): void {
    if (this.stopped) {
      return;
    }

    // 清除现有的定时器
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
    }

    this.reconnectAttempts++;

    // 计算延迟时间（指数退避，最大 30 秒）
    const delay = Math.min(
      this.RECONNECT_DELAY * Math.pow(2, this.reconnectAttempts - 1),
      30000
    );

    console.log(`[DebugHub] ${delay}ms 后尝试第 ${this.reconnectAttempts} 次重连...`);

    this.reconnectTimer = setTimeout(async () => {
      try {
        await this.connectToWorker();
        console.log('[DebugHub] ✅ 重连成功，调试功能已恢复');
      } catch (error) {
        console.error(`[DebugHub] 重连失败: ${(error as Error).message}`);
        // 继续尝试重连
        if (!this.stopped) {
          this.scheduleReconnect();
        }
      }
    }, delay);
  }

  private resolveAgentMessageGeneration(agentId: string): number {
    const context = this.agents.get(agentId)?.agent?.getContext?.();
    const generation = context?.getGeneration?.();
    return Number.isInteger(generation) && generation >= 0 ? generation : 0;
  }

  /**
   * 通过已连接的 ViewerWorker socket 发送消息
   */
  private sendViaSocket(msg: DebugHubIPCMessage): void {
    if (this.workerClient && this.clientReady) {
      this.workerClient.write(JSON.stringify(msg) + '\n');
    }
    // 未连接时丢弃消息，不再队列（避免内存泄漏）
  }

  /** Cancel every input request owned by one Agent. Safe to call repeatedly. */
  cancelInputRequests(agentId: string, reason: string = `Agent '${agentId}' input was cancelled`): void {
    for (const [requestId, pending] of this.pendingInputRequests) {
      if (pending.agentId !== agentId) continue;
      pending.abortController?.abort();
      this.settleInputRequest(requestId, { error: this.createAbortError(reason) });
      // Worker 持有同名 inputLease（HTTP 投递面）；结算后必须同步通知
      // 清除，否则前端永远提交不到该 requestId，陈旧租约会阻塞后续
      // user-turn 与新输入租约的重开。按 requestId 匹配，不会误删
      // 紧随其后打开的新租约。
      this.sendToWorker({ type: 'input-request-cancelled', agentId, requestId });
    }
    this.activeInputRequests.delete(agentId);
  }

  private settleInputRequest(
    requestId: string,
    outcome: { response: UserInputResponse } | { error: Error },
  ): void {
    const pending = this.pendingInputRequests.get(requestId);
    if (!pending) return;

    this.pendingInputRequests.delete(requestId);
    if (pending.timer) clearTimeout(pending.timer);
    const active = this.activeInputRequests.get(pending.agentId);
    if (active?.requestId === requestId) {
      this.activeInputRequests.delete(pending.agentId);
    }

    if ('response' in outcome) {
      pending.resolve(outcome.response);
    } else {
      pending.reject(outcome.error);
    }
  }

  private createAbortError(message: string): Error {
    const error = new Error(message);
    error.name = 'AbortError';
    return error;
  }

  /**
   * 发送消息到 Worker
   */
  private sendToWorker(msg: DebugHubIPCMessage): boolean {
    if (!this.workerClient || !this.clientReady) {
      // Do not present this as a delivered message. Stateful registrations and
      // input leases are reconciled by re-registerAllAgents on reconnect;
      // this warning keeps non-replayable debug updates observable instead of
      // silently pretending the transport accepted them. Warn once per message
      // type: headless runtimes (Test Runtime, one-shot agents) never connect.
      if (!this.sendToWorkerWarnedTypes.has(msg.type)) {
        this.sendToWorkerWarnedTypes.add(msg.type);
        console.warn(`[DebugHub] ViewerWorker transport is not ready; deferred state will reconcile on reconnect (message=${msg.type})`);
      }
      return false;
    }
    this.sendViaSocket(msg);
    return true;
  }
}
