/**
 * 轮次循环内核的能力端口
 *
 * 内核定时机，驱动定语义：内核只按控制流顺序调用这些端口，端口实现决定
 * 写消息、跑工具、发错误、排空输入、持久化、轮次控制与钩子执行的具体语义。
 *
 * 契约：
 * - 每个端口都是必需成员，能力缺席由端口的 variant 表达，不用 undefined 隐藏；
 * - 模型差异（持久化、轮次控制、钩子面、继续请求、模型热替换）以判别式
 *   Union 表达，内核按 kind switch 分派；不在 Union 里的分支写不出来。
 */

import type { Decision } from '../lifecycle.js';
import type { CallContinuationRequest } from '../continuation.js';
import type { LLMMeta, LLMResponse } from '../types.js';
import type {
  LoopAssistantCommit,
  LoopBatchResult,
  LoopCheckpointToken,
  LoopDrainResult,
  LoopDrainTrigger,
  LoopErrorEmission,
  LoopInterruptFacts,
  LoopModelRequestInput,
  LoopResult,
  LoopStepFinishFacts,
  LoopStepStartFacts,
  LoopToolBatchInput,
  LoopToolResultCommit,
  LoopUsageRecord,
} from './types.js';

/**
 * 步级持久化模型。
 *
 * - checkpoint：每步开始建快照、步内异常回滚、步完成后可落盘；
 * - none：没有步级持久化，驱动自行安排落点。
 */
export type StepPersistencePort =
  | {
      readonly kind: 'checkpoint';
      create(facts: { readonly step: number }): LoopCheckpointToken;
      rollback(checkpoint: LoopCheckpointToken, facts: { readonly step: number }): Promise<void>;
      saveAfterStep(facts: { readonly step: number }): Promise<void>;
    }
  | { readonly kind: 'none' };

/**
 * 轮次控制模型。
 *
 * - authority：中断是"撤销本轮继续权"的延迟收口——内核标记中断，由循环尾段
 *   统一结算终态并触发中断钩子；
 * - abort：中断由驱动立即收口为终态结果，内核直接返回 interrupt 的结果。
 */
export type TurnControlPort =
  | {
      readonly kind: 'authority';
      revoke(turnId: string, cause?: string | null): unknown;
      isRevoked(): boolean;
    }
  | {
      readonly kind: 'abort';
      interrupt(cause: string | null): Promise<LoopResult>;
    };

/**
 * 钩子面。
 *
 * - forward：正向钩子（StepStart / StepFinished / Interrupt）与反向钩子；
 * - reverse-only：只有反向钩子，没有正向钩子面。
 */
export type HookSurfacePort =
  | {
      readonly kind: 'forward';
      onStepStart(facts: LoopStepStartFacts): Promise<void> | void;
      /** 返回正向钩子的流程控制动作字符串；未声明时返回 undefined。 */
      onStepFinished(facts: LoopStepFinishFacts): Promise<string | undefined>;
      /** 返回可替换最终响应的文本；未声明时返回 undefined。 */
      onInterrupt(facts: LoopInterruptFacts): Promise<string | undefined>;
      runReverseStepStart(facts: LoopStepStartFacts): Promise<void>;
      runReverseStepFinish(facts: LoopStepFinishFacts): Promise<Decision>;
    }
  | {
      readonly kind: 'reverse-only';
      runReverseStepStart(facts: LoopStepStartFacts): Promise<void>;
      runReverseStepFinish(facts: LoopStepFinishFacts): Promise<Decision>;
    };

/** 继续请求模型。 */
export type ContinuationPort =
  | { readonly kind: 'peek'; peek(): CallContinuationRequest | null }
  | { readonly kind: 'none' };

/** 两种模型控制模型共有的读取与请求能力。 */
export interface ModelRequestControl {
  getLLMMeta(): LLMMeta;
  hasModelResolver(): boolean;
  setModel(presetName: string, opts?: { thinkingEffort?: string | null; source?: string }): boolean;
  requestModel(input: LoopModelRequestInput): Promise<LLMResponse>;
}

/**
 * 模型控制模型。
 *
 * - hot-swap：运行中可替换 LLM 引用（swapLLM）与模型元数据（setLLM）；
 * - readonly：LLM 引用装配期固定，没有热替换入口。
 */
export type ModelControlPort =
  | (ModelRequestControl & {
      readonly kind: 'hot-swap';
      swapLLM(llm: unknown): void;
      setLLM(llm: unknown, meta?: LLMMeta): void;
    })
  | (ModelRequestControl & { readonly kind: 'readonly' });

/** 观测与用量 sink。 */
export interface ObservationPort {
  /** 进入某一步（驱动据此推进自己的当前步游标）。 */
  enterStep(step: number): void;
  /** 记录一次物理模型请求的用量。 */
  recordUsage(record: LoopUsageRecord): void;
  /** 结束一次 call 的用量聚合。 */
  endCallUsage(callIndex: number): void;
  /** 推送当前上下文快照到观察通道。 */
  publishContext(): Promise<void> | void;
  /** 合法空响应的观察事件（不落消息）。 */
  recordLegitimateEmpty(facts: {
    readonly step: number;
    readonly callIndex: number;
  }): Promise<void> | void;
}

/** 步预算与待唤醒工作事实。 */
export interface BudgetPort {
  readonly maxSteps: number;
  pendingWakeupCount(): number;
}

/** 上下文回读口（内核不持有 Context，终态响应的回退值经此读取）。 */
export interface TranscriptPort {
  /** 最近一条有正文的 assistant 消息内容。 */
  lastAssistantContent(): string | undefined;
  /** 上下文最后一条消息的正文。 */
  lastMessageContent(): string;
}

/** 内核所需的全部能力端口。 */
export interface LoopPorts {
  readonly commitAssistant: (commit: LoopAssistantCommit) => Promise<void> | void;
  readonly commitToolResults: (commit: LoopToolResultCommit) => Promise<void> | void;
  /**
   * 工具批执行：驱动包装共享批次策略（独占检查 / 并发调度 / 补齐与提交
   * 顺序），每个工具结果经 `commitToolResults` 落地。
   */
  readonly runToolBatch: (input: LoopToolBatchInput) => Promise<LoopBatchResult>;
  readonly emitError: (emission: LoopErrorEmission) => Promise<void> | void;
  readonly drainPendingInputs: (input: {
    readonly trigger: LoopDrainTrigger;
  }) => Promise<LoopDrainResult>;
  readonly stepPersistence: StepPersistencePort;
  readonly turnControl: TurnControlPort;
  readonly hookSurface: HookSurfacePort;
  readonly continuation: ContinuationPort;
  readonly modelControl: ModelControlPort;
  readonly observation: ObservationPort;
  readonly budget: BudgetPort;
  readonly transcript: TranscriptPort;
}
