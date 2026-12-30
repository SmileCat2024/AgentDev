/**
 * 生命周期类型定义
 * 定义 Agent 生命周期钩子相关的类型
 */

import type { ToolCall, Tool, LLMResponse, CallTurnOptions, TurnKind } from './types.js';
import { type Context, type ToolExecResult } from './context.js';
import type { Agent } from './agent.js';
import type { AgentFeature } from './feature.js';

// ========== 概念定义 ==========
/**
 * Call（调用）: 用户一次完整的输入-输出交互
 * - 用户输入 → Agent 处理（可能包含多个 ReAct 步骤） → 返回最终输出
 * - 一个 Call 可能包含多个 Step
 *
 * Step（步骤）: ReAct 循环中的单次迭代
 * - 一次 LLM 调用 + 工具执行（如果有）
 * - Step 是 Call 内部的执行单元
 *
 * Turn（轮）: 从无工具调用开始，到下一次无工具调用结束的完整对话周期
 * - 可能包含多个 Step
 * - 用于反向钩子决策点
 */

// ========== 核心生命周期枚举 ==========
/**
 * 核心生命周期枚举
 *
 * 三级结构：Agent 级 > Call 级 > Step 级 > Tool 级
 * 每个生命周期都有配套的正向钩子（通知）和反向钩子（决策/处理）
 */
export enum CoreLifecycle {
  // ========== Agent 级 ==========
  /** Agent 初始化 */
  AgentInitiate = 'AgentInitiate',

  /** Agent 销毁 */
  AgentDestroy = 'AgentDestroy',

  // ========== Context 级 ==========
  /**
   * 上下文构造基座阶段（ADR-0074 D2/D3）：每个 context 构造时执行一次。
   * 新会话与接续同构；恢复会话与回退不执行。
   */
  ContextConstruct = 'ContextConstruct',

  // ========== Call 级 ==========
  /** Call 启动前准入检查 */
  PreCallStart = 'PreCallStart',

  /** Call 开始 */
  CallStart = 'CallStart',

  /** Call 结束 */
  CallFinish = 'CallFinish',

  // ========== 整轮级（ADR-0066）==========
  /** 整轮接手：本轮继续权被撤销、执行端接手那一刻；每轮至多一次 */
  TurnInterrupted = 'TurnInterrupted',

  /** 整轮收口：整轮完全退卷后；每轮至多一次 */
  TurnSettled = 'TurnSettled',

  // ========== Step 级 ==========
  /** Step 开始 */
  StepStart = 'StepStart',

  /** Step 结束 */
  StepFinish = 'StepFinish',

  // ========== Tool 级 ==========
  /** 工具使用前 */
  ToolUse = 'ToolUse',

  /** 工具使用后 */
  ToolFinished = 'ToolFinished',

  /** 工具结果变换（结果写入 context 前，可修改结果） */
  ToolResultTransform = 'ToolResultTransform',
}

// ========== 决策状态定义 ==========
/**
 * 决策状态（反向钩子返回值）
 *
 * 用于控制执行流程的三个状态
 */
export enum Decision {
  /** 批准：确认执行，跳过后续决策 */
  Approve = 'approve',

  /** 拒绝：阻止执行，跳过后续决策 */
  Deny = 'deny',

  /** 继续：交给下一个决策节点，使用默认行为 */
  Continue = 'continue',
}

/**
 * 决策结果类型
 */
export type DecisionResult =
  | Decision
  | {
      /** 决策动作 */
      action: Decision;

      /** 拒绝原因（用于日志/调试） */
      reason?: string;

      /** 附加元数据 */
      metadata?: Record<string, any>;
    };

/**
 * 将 DecisionResult 转换为标准 Decision
 */
export function normalizeDecision(result: DecisionResult): Decision {
  if (typeof result === 'string') {
    return result;
  }
  return result.action;
}

// ========== Agent 级别 ==========

/**
 * Agent 初始化上下文
 */
export interface AgentInitiateContext {
  /** 消息上下文 */
  context: Context;
}

/**
 * Agent 销毁上下文
 */
export interface AgentDestroyContext {
  /** 消息上下文 */
  context: Context;
}

// ========== Context 级别 ==========

/**
 * 构造期基座阶段上下文（ADR-0074 D2）。
 *
 * Feature 只写「基座阶段贡献什么」，不判断是否首次、不做防重；框架保证
 * 同一 context 只执行一次。
 */
export interface ContextConstructContext {
  /** 正在构造的上下文 */
  context: Context;
  /** Agent 实例（访问配置、已装配 feature 等） */
  agent?: any;
  /** 接续构造时的连续性元信息；新会话无此字段 */
  continuity?: {
    kind: 'continuity-import' | 'branch-import';
    sourceSessionId?: string;
    mode?: string;
  };
}

// ========== Call 级别 ==========

/**
 * Call 启动前准入上下文。框架只传递输入身份，不解释业务含义。
 */
export interface PreCallStartContext {
  /** 即将提交的输入，保持原始内容；拒绝时框架不消费该输入。 */
  input: string;
  /** 输入身份；缺省按 user 处理。 */
  options?: CallTurnOptions;
  /** 随输入传递的自由元数据。 */
  metadata?: Record<string, unknown>;
  /** Agent 实例。 */
  agent: Agent;
}

/**
 * Call 开始上下文
 */
export interface CallStartContext {
  /** 用户输入 */
  input: string;
  /** 消息上下文 */
  context: Context;
  /**
   * @deprecated ADR-0074 D5：一次性注入已迁入 ContextConstruct 基座阶段。
   * 保留一个版本过渡（值仍为 nextCallIndex === 0），新 Feature 不得依赖。
   */
  isFirstCall?: boolean;
  /** Agent 实例（用于访问 setUserInput/getUserInput 等 API） */
  agent?: any;
  /**
   * 随本条用户输入流动的自由元数据（user-turn 的 metadata 原样透传）。
   * 框架只透传不解释；key 由使用方命名空间化（约定为消费方 feature 名），
   * 值的校验与容错由消费方负责。
   *
   * 这是 call 边界的消费入口。busy 时排队的消息由 react-loop 在 call 内
   * 注入，metadata 经 dispatchTurnMetadata 派发 feature.onTurnMetadata——
   * 两个入口互斥，消费方不会重复收到同一条消息的 metadata。
   */
  metadata?: Record<string, unknown>;
  /**
   * 本条输入的身份，即 onCall 的 options.kind：'user' 用户输入、'reminder'
   * 机器通报唤醒、'resume' 空消息续跑。
   *
   * 判断"这一轮是不是用户在说话"只看这个字段，不要从 metadata 的某个命名
   * 空间反推：那是按触发源逐个枚举的黑名单，每多一种机器触发源（网络错误
   * 重试段、非 shell 的唤醒）就漏一种。
   *
   * 可选只为兼容手工构造本上下文的旧宿主与测试；onCall 路径总是携带
   * （未声明 kind 的输入为 'user'）。字段缺席按用户输入理解。
   */
  turnKind?: TurnKind;
}

/**
 * 执行单元的终态。它只表达执行是否完成、失败、取消或移交给后续单元；
 * 不复用模型厂商的 stop reason，也不推断宿主任务的业务状态。
 */
export type ExecutionStatus = 'completed' | 'failed' | 'cancelled' | 'continued';

/**
 * 执行终止的框架级原因。
 *
 * `reason` 描述生命周期语义，错误来源由 `error.category` 表达，避免一个字段
 * 同时承担供应商协议、框架控制流和宿主业务状态三种含义。
 *
 * `suspended`（ADR-0019）：回合结束时仍有待唤醒的后台工作（pendingWakeups
 * 非空）。它是一种中间停止——移交给后续唤醒单元，不是失败；status 轴上映射
 * 为 `continued`。
 */
export type ExecutionReason =
  | 'completed'
  | 'cancelled'
  | 'limit_reached'
  | 'continued'
  | 'suspended'
  | 'error';

/** 可序列化的错误事实。category 是稳定的机器分类，message 只供展示。 */
export interface ExecutionError {
  category: string;
  message: string;
  code?: string;
  statusCode?: number;
  retryable?: boolean;
}

/** 单次模型请求的来源信息；不决定 Call 的终态。 */
export interface ModelRequestOutcome {
  providerStopReason?: string | null;
}

/**
 * 回合结束时刻仍待唤醒的一项后台工作（ADR-0019）。
 *
 * 它是运行时事实快照：不进对话上下文、不进 checkpoint 语义，随 CallOutcome
 * 自然透传。框架不解释 `source` 语义——与 user-turn metadata 同一纪律，
 * key 由申报方命名空间化。
 */
export interface PendingWakeup {
  /** 申报方命名空间（如 'shell'） */
  source: string;
  /** 申报方内部的工作标识 */
  id: string;
  /** 人可读的一行摘要（如命令行） */
  summary: string;
  /** 工作登记时捕获的不透明宿主作用域（如声明）。 */
  workScope?: string;
}

/**
 * 一次 Agent Call（而非宿主任务）的结构化终态。
 * 该对象可安全持久化、跨进程传输和用于 JSONL/CLI 消费。
 */
export interface CallOutcome {
  status: ExecutionStatus;
  reason: ExecutionReason;
  response: string;
  steps: number;
  startedAt: number;
  finishedAt: number;
  error?: ExecutionError;
  model?: ModelRequestOutcome;
  /**
   * 回合结束时刻的待唤醒后台工作快照。reason 为 suspended 时必然非空；
   * 其余 reason 下也可能携带（如 cancelled 时仍有任务在跑）。
   */
  pendingWakeups?: PendingWakeup[];
  /**
   * 本回合触发输入的来源身份（随 CallTurnOptions 流入；ADR-0031 步骤一）。
   * 供观察器把本回合的执行结果关联回触发它的那次提交；缺省表示输入身份
   * 未知（如直接调用 onCall 未携带）。
   */
  source?: string;
  /** 触发输入的来源侧事件/请求标识（如 WorkThread 指令的 commandId） */
  sourceRef?: string;
  /**
   * 本回合内经 step 边界注入（busy 排队消费）的输入 sourceRef 列表，按注入
   * 顺序排列。这些输入不产生独立 turn，其执行随本回合的终态落定；观察器
   * 据此把"排队追加的指令"关联到消费它的那个回合。缺省表示本回合没有
   * 消费带身份的排队输入。
   */
  consumedSourceRefs?: string[];
  /**
   * 本回合内经 step 边界注入消费的输入 inputId 列表，按注入顺序排列。
   * 宿主机按这些身份结算等待该输入的调用方/工单；缺省表示本回合没有额外
   * 消费的 pending 输入。
   */
  consumedInputIds?: string[];
  /**
   * 本次 call 因外部 interrupt() 终止时，打断方申报的原因标识（宿主自有
   * 词汇，如 'context_rotation'）。框架只运输不解释；缺省表示打断未申报
   * 原因（用户手动打断 / 宿主 quiesce）。仅 status === 'cancelled' 时出现。
   */
  interruptedBy?: string;
}

/** @deprecated 使用 CallOutcome.reason。保留旧 hook/API 的类型兼容。 */
export type CallFinishReason = ExecutionReason;

/**
 * Call 结束上下文
 */
export interface CallFinishContext {
  /** 用户输入 */
  input: string;
  /** 消息上下文 */
  context: Context;
  /** 最终响应 */
  response: string;
  /** 执行的步骤数 */
  steps: number;
  /** 是否成功完成 */
  completed: boolean;
  /** 结束原因 */
  finishReason: CallFinishReason;
  /** 完整的结构化终态 */
  outcome: CallOutcome;
}

// ========== 整轮级别（ADR-0066）==========

/** 整轮接手上下文（ADR-0066）：只保证同步部分先于中止信号完成；返回的 promise 不被等待。 */
export interface TurnInterruptedContext {
  turnId: string;
  runtimeInstanceId: string;
  /** 首次撤销申报的原因；未申报为 null。框架不解释。 */
  cause: string | null;
  revokedAt: number;
  /** 撤销时是否有执行段正在运行。 */
  callActive: boolean;
  agent: Agent;
}

/** 整轮收口上下文（ADR-0066）：在预算内被等待；每轮至多一次。 */
export interface TurnSettledContext {
  turnId: string;
  runtimeInstanceId: string;
  outcome: CallOutcome;
  /** 本轮继续权是否被撤销过。 */
  revoked: boolean;
  /** 撤销原因；未撤销或未申报为 null。 */
  cause: string | null;
  agent: Agent;
}

// ========== Step 级别 ==========

/**
 * Step 开始上下文
 *
 * Step 是 ReAct 循环中的单次迭代
 */
export interface StepStartContext {
  /** 当前步骤序号（从 0 开始） */
  step: number;
  /** 当前调用序号（用户交互次数，从 0 开始） */
  callIndex: number;
  /** 消息上下文 */
  context: Context;
  /** 原始用户输入 */
  input: string;
  /** Agent 实例（用于访问当前会话中的 Feature、工具和输入状态） */
  agent?: any;
}

/**
 * Step 结束上下文
 */
export interface StepFinishedContext extends StepStartContext {
  /** LLM 响应 */
  llmResponse: LLMResponse;
  /** 执行的工具调用数量 */
  toolCallsCount: number;
}

// ========== Tool 级别 ==========

/**
 * 工具上下文 - onToolUse 钩子的参数
 *
 * 提供工具调用时的完整上下文信息
 */
export interface ToolContext {
  /** 工具调用 */
  call: ToolCall;
  /** 工具定义 */
  tool: Tool;
  /** 当前步骤序号 */
  step: number;
  /** 用户输入 */
  input: string;
  /** 消息上下文（可读写） */
  context: Context;
  /** 获取其他 Feature */
  getFeature<T extends AgentFeature>(name: string): T | undefined;
}

/**
 * 工具结果 - onToolFinished 钩子的参数
 *
 * 提供工具执行后的完整结果信息
 */
export interface ToolResult {
  /** 是否成功 */
  success: boolean;
  /** 经过 ToolResultTransform 后、实际写入模型上下文的最终结果。 */
  delivered?: ToolExecResult;
  /** 返回数据 */
  data: unknown;
  /** 错误信息（如果失败） */
  error?: string;
  /** 执行耗时(ms) */
  duration: number;
  /** 工具调用 */
  call: ToolCall;
  /** 工具定义 */
  tool: Tool;
  /** 当前步骤序号 */
  step: number;
  /** 用户输入 */
  input: string;
  /** 消息上下文 */
  context: Context;
  /** 获取其他 Feature */
  getFeature<T extends AgentFeature>(name: string): T | undefined;
}

/**
 * 钩子返回值类型（扩展版）
 *
 * 统一的生命周期钩子控制流指令
 *
 * - { action: 'block' }: 阻止工具执行（工具级）
 * - { action: 'allow' }: 允许工具执行（工具级）
 * - undefined: 默认行为
 */
export type HookResult =
  | { action: 'block'; reason?: string }
  | { action: 'allow' }
  | undefined;

// ========== SubAgent 级别 ==========

/**
 * 子代理状态
 */
export type SubAgentStatus = 'idle' | 'busy' | 'completed' | 'failed' | 'terminated';

/**
 * 子代理创建上下文
 */
export interface SubAgentSpawnContext {
  /** 子代理 ID */
  agentId: string;
  /** 子代理类型 */
  type: string;
  /** 初始指令 */
  instruction: string;
  /** 子代理实例 */
  agent: Agent;
}

/**
 * 子代理状态更新上下文
 */
export interface SubAgentUpdateContext {
  /** 子代理 ID */
  agentId: string;
  /** 子代理类型 */
  type: string;
  /** 旧状态 */
  oldStatus: SubAgentStatus;
  /** 新状态 */
  newStatus: SubAgentStatus;
  /** 执行结果（完成时） */
  result?: string;
  /** 错误信息（失败时） */
  error?: string;
}

/**
 * 子代理销毁上下文
 */
export interface SubAgentDestroyContext {
  /** 子代理 ID */
  agentId: string;
  /** 子代理类型 */
  type: string;
  /** 销毁原因 */
  reason: 'manual' | 'parent_dispose' | 'error';
}

/**
 * Agent 中断上下文
 */
export interface AgentInterruptContext {
  /** 中断原因 */
  reason: 'limit_reached' | 'error' | 'cancelled';
  /** 当前步骤序号 */
  step: number;
  /** 当前消息上下文 */
  context: Context;
}

/**
 * 子代理中断上下文
 */
export interface SubAgentInterruptContext {
  /** 子代理 ID */
  agentId: string;
  /** 子代理类型 */
  type: string;
  /** 中断原因 */
  reason: 'limit_reached' | 'error' | 'cancelled';
  /** 中断时的结果 */
  result: string;
}

// ========== 决策上下文类型（反向钩子专用）==========

/**
 * Step 结束决策上下文（反向钩子）
 *
 * 用于在 Step 结束后进行流程控制决策
 */
export interface StepFinishDecisionContext extends StepFinishedContext {
  /** 是否有活跃的子代理（busy 状态） */
  hasActiveSubAgents?: boolean;

  /** 是否有待处理的子代理消息 */
  hasPendingMessages?: boolean;

  /** 是否调用了 wait 工具 */
  waitCalled?: boolean;

  /** 是否有待唤醒的后台工作（pendingWakeups 非空，ADR-0019） */
  hasPendingWakeups?: boolean;
}

/**
 * 工具完成决策上下文（反向钩子）
 *
 * 用于在工具执行完成后进行流程控制决策
 */
export interface ToolFinishedDecisionContext extends ToolResult {
  /** 刚才执行的工具名称 */
  toolName: string;
}

/**
 * 工具结果变换上下文（反向钩子）
 *
 * 在工具执行完成、结果写入 context 之前，允许 Feature 对结果进行变换。
 * 典型用途：输出截断（OutputGuard）、脱敏、格式清理等。
 *
 * 钩子返回 undefined 表示不修改；返回 ToolExecResult 表示用新结果替换。
 * 多个钩子按注册顺序链式执行，前一个钩子的输出作为后一个钩子的输入。
 */
export interface ToolResultTransformContext {
  /** 工具名称 */
  toolName: string;
  /** 工具调用 */
  call: ToolCall;
  /** 当前结果（可能已被前一个变换钩子修改） */
  result: ToolExecResult;
  /** 当前步骤序号 */
  step: number;
}
