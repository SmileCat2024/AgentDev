/**
 * UsageStats - 用量统计系统
 *
 * 职责：
 * - 记录 LLM 调用的 token 用量
 * - 聚合 session/call/step 三级统计
 * - 提供快照序列化和恢复
 * - 格式化用量报告
 *
 * 设计原则：
 * - 框架内置，不是 Feature
 * - 自动收集，不需要手动干预
 * - 快照包含 session 级数据，用于会话恢复
 */

import type { LLMRequestTiming } from './types.js';

/**
 * 统一用量格式（兼容 Anthropic 和 OpenAI）
 */
export interface UsageInfo {
  /** 输入 token 数 */
  inputTokens: number;
  /** 输出 token 数 */
  outputTokens: number;
  /** 总 token 数 */
  totalTokens: number;

  // ========== Anthropic 特有（可选）==========
  /** 创建缓存消耗的 token 数 */
  cacheCreationTokens?: number;
  /** 从缓存读取的 token 数 */
  cacheReadTokens?: number;

  // ========== OpenAI 特有（可选）==========
  /** 推理 token 数（prompt_tokens_details 或 completion_tokens_details） */
  reasoningTokens?: number;
  /** 音频 token 数 */
  audioTokens?: number;
}

/**
 * 单步用量记录
 */
interface StepUsageRecord {
  callIndex: number;
  step: number;
  usage: UsageInfo;
  timestamp: number;
}

/**
 * 单次 LLM 调用的模型归因（轮换 / mid-turn 热切换场景下每次请求可能不同）
 */
export interface ModelUsageKey {
  /** 模型名（getLLMMeta().modelName） */
  modelName?: string;
  /** preset 名（getLLMMeta().presetName） */
  presetName?: string;
}

/**
 * Call 内按模型分段的用量汇总。
 *
 * 一次 call 内发生模型切换时，用量归因以每次 LLM 请求发出时刻的模型为准；
 * totalUsage 仍是整 call 聚合，分段是它的模型维度拆分。
 */
export interface ModelUsageSegment {
  modelName: string;
  presetName: string;
  usage: UsageInfo;
  /** 该模型承担的 LLM 请求数 */
  requests: number;
  /** 该模型命中缓存的请求数 */
  cacheHitRequests: number;
}

/**
 * 单次请求的速度读数。
 *
 * 两种来源：
 * - 'segments'：流被上游分成多段到达（段内片段紧挨、段间有明显间隔）。第一段的
 *   token 在到达前就已生成完、生成时刻不可观测，整段丢弃；用后续段的 token
 *   （按字符占比从 outputTokens 估算）除以「第一段结束 → 完成」的时长。
 * - 'overall'：只有一段（整段到达）或旧数据没有分段信息时，用整体吞吐
 *   outputTokens ÷ requestMs 作为下限——总耗时含等待与排队，实际生成速度不会更低。
 *   展示端给数字加 `>` 前缀。
 */
export interface RequestTimingSpeed {
  mode: 'segments' | 'overall';
  /** tok/s；segments 为按字符占比的估算值，overall 为下限 */
  tokPerSec: number;
  /** 参与计算的 token 数（segments 为估算值） */
  tokens: number;
  /** 参与计算的毫秒数 */
  ms: number;
}

/**
 * 单次请求计时的推导读数。首字延迟 / 解码时长 / 速度的全部口径在此收口，
 * 消费方（UI、账本）不要各自再算一遍。
 */
export interface RequestTimingReading {
  /** 请求发出 → 完成（整个请求墙钟） */
  requestMs: number;
  /** 请求发出 → 首个有效片段；无首片段时刻（非流式）为 null */
  ttftMs: number | null;
  /** 首个有效片段 → 完成的原始窗口；无首片段时刻为 null */
  decodeMs: number | null;
  /** 流式分段数（timing 未记录分段信息时为 null） */
  streamSegments: number | null;
  /** 速度读数；无首片段时刻或没有可用输出 token 时为 null */
  speed: RequestTimingSpeed | null;
}

/**
 * 从一次请求的计时与用量推导读数。
 * @param timing 适配器记录的计时（含分段字段）
 * @param usage 同一次请求的用量（速度口径需要 outputTokens / reasoningTokens）
 */
export function readRequestTiming(timing: LLMRequestTiming, usage?: UsageInfo): RequestTimingReading {
  const requestMs = Math.max(0, timing.completedAt - timing.requestStartedAt);
  const streamSegments = typeof timing.streamSegments === 'number' && Number.isFinite(timing.streamSegments)
    ? timing.streamSegments
    : null;
  if (typeof timing.firstTokenAt !== 'number') {
    return { requestMs, ttftMs: null, decodeMs: null, streamSegments, speed: null };
  }
  const ttftMs = Math.max(0, timing.firstTokenAt - timing.requestStartedAt);
  const decodeMs = Math.max(0, timing.completedAt - timing.firstTokenAt);
  const outputTokens = usage?.outputTokens ?? 0;
  if (outputTokens <= 0) {
    return { requestMs, ttftMs, decodeMs, streamSegments, speed: null };
  }

  // 多段：丢弃含歧义的第一段，按字符占比估算后续段的生成 token。
  // 首片段是思考文本时思考 token 随流可见（字符已计入），分子不扣推理；
  // 否则思考 token 未流出（字符里没有），从分子扣除 reasoningTokens。
  if (
    streamSegments !== null && streamSegments >= 2
    && typeof timing.firstSegmentEndAt === 'number' && Number.isFinite(timing.firstSegmentEndAt)
    && typeof timing.firstSegmentChars === 'number' && Number.isFinite(timing.firstSegmentChars)
    && typeof timing.streamChars === 'number' && Number.isFinite(timing.streamChars) && timing.streamChars > 0
  ) {
    const restChars = timing.streamChars - timing.firstSegmentChars;
    const restMs = Math.max(0, timing.completedAt - timing.firstSegmentEndAt);
    const hiddenReasoning = timing.firstTokenKind === 'thinking' ? 0 : (usage?.reasoningTokens ?? 0);
    const visibleTokens = Math.max(0, outputTokens - hiddenReasoning);
    const restTokens = restChars > 0 ? visibleTokens * (restChars / timing.streamChars) : 0;
    if (restMs > 0 && restTokens > 0) {
      return {
        requestMs, ttftMs, decodeMs, streamSegments,
        speed: { mode: 'segments', tokPerSec: restTokens / (restMs / 1000), tokens: restTokens, ms: restMs },
      };
    }
  }

  // 只有一段（整段到达）或缺少分段信息：整体吞吐下限（含推理 token 与全部耗时）
  if (requestMs <= 0) {
    return { requestMs, ttftMs, decodeMs, streamSegments, speed: null };
  }
  return {
    requestMs, ttftMs, decodeMs, streamSegments,
    speed: { mode: 'overall', tokPerSec: outputTokens / (requestMs / 1000), tokens: outputTokens, ms: requestMs },
  };
}

/**
 * 计时聚合（call 级与 session 级共用一个形状）。
 *
 * 平均首字 = ttftMs / ttftRequests；
 * 会话吞吐 = outputTokens / requestMs（按总量相除，整体口径的下限）。
 */
export interface UsageTimingAggregate {
  /** 携带计时的请求数 */
  requests: number;
  /** 请求墙钟累计（发出 → 完成） */
  requestMs: number;
  /** 首字延迟累计（只计有首片段时刻的请求） */
  ttftMs: number;
  /** 有首片段时刻的请求数 */
  ttftRequests: number;
  /** 带计时请求的输出 token 累计（含推理 token） */
  outputTokens: number;
}

function accumulateTiming(
  aggregate: UsageTimingAggregate | undefined,
  reading: RequestTimingReading,
  outputTokens: number,
): UsageTimingAggregate {
  const base = aggregate ?? { requests: 0, requestMs: 0, ttftMs: 0, ttftRequests: 0, outputTokens: 0 };
  return {
    requests: base.requests + 1,
    requestMs: base.requestMs + reading.requestMs,
    ttftMs: base.ttftMs + (reading.ttftMs ?? 0),
    ttftRequests: base.ttftRequests + (reading.ttftMs !== null ? 1 : 0),
    outputTokens: base.outputTokens + Math.max(0, outputTokens),
  };
}

/**
 * 单次 Call 用量汇总
 */
export interface CallUsageSummary {
  callIndex: number;
  totalUsage: UsageInfo;
  stepCount: number;
  cacheHitRequests: number;
  startTime: number;
  endTime?: number;
  /** 按模型分段的用量（record 未携带模型归因时为空） */
  modelSegments?: ModelUsageSegment[];
  /** 该 call 内各请求的计时聚合（record 未携带计时时为空） */
  timing?: UsageTimingAggregate;
}

/**
 * Session 用量快照（用于序列化）
 */
export interface UsageStatsSnapshot {
  /** Session 级累计用量 */
  totalUsage: UsageInfo;
  /** 各 Call 的用量汇总 */
  calls: CallUsageSummary[];
  /** 总请求数（LLM 调用次数） */
  totalRequests: number;
  /** 命中缓存的请求数（request-level） */
  totalCacheHitRequests: number;
  /** 最后一次请求的用量（用于显示当前上下文占用） */
  lastRequestUsage?: UsageInfo;
  /** Session 级计时聚合（无计时数据时为空） */
  timing?: UsageTimingAggregate;
  /** 最后一次请求的计时（用于显示当前上下文的首字 / 速度） */
  lastRequestTiming?: LLMRequestTiming;
}

/**
 * 用量统计类
 */
export class UsageStats {
  /** Session 级累计用量 */
  private totalUsage: UsageInfo = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  };

  /** 当前活跃 Call 的用量记录 */
  private currentCallUsage: Map<number, CallUsageSummary> = new Map();

  /** 总 LLM 调用次数 */
  private totalRequests: number = 0;

  /** 命中缓存的总请求数 */
  private totalCacheHitRequests: number = 0;

  /** 当前 Call 的 Step 记录（临时，用于聚合） */
  private currentStepRecords: StepUsageRecord[] = [];

  /** 最后一次 LLM 调用的用量（用于显示当前上下文占用） */
  private lastRequestUsage: UsageInfo | null = null;

  /** Session 级计时聚合 */
  private timing: UsageTimingAggregate | undefined;

  /** 最后一次 LLM 调用的计时（用于显示当前上下文的首字 / 速度） */
  private lastRequestTiming: LLMRequestTiming | null = null;

  /**
   * 记录一次 LLM 调用的用量
   * @param callIndex Call 序号
   * @param step Step 序号
   * @param usage 用量数据
   * @param model 该次请求的模型归因；缺省时不产生分段
   * @param timing 该次请求的计时；缺省时不计入计时聚合
   */
  record(callIndex: number, step: number, usage: UsageInfo, model?: ModelUsageKey, timing?: LLMRequestTiming): void {
    // 累加到总计
    this.totalUsage.inputTokens += usage.inputTokens;
    this.totalUsage.outputTokens += usage.outputTokens;
    this.totalUsage.totalTokens += usage.totalTokens;

    // 累加可选字段
    if (usage.cacheCreationTokens) {
      this.totalUsage.cacheCreationTokens = (this.totalUsage.cacheCreationTokens || 0) + usage.cacheCreationTokens;
    }
    if (usage.cacheReadTokens) {
      this.totalUsage.cacheReadTokens = (this.totalUsage.cacheReadTokens || 0) + usage.cacheReadTokens;
    }
    if (usage.reasoningTokens) {
      this.totalUsage.reasoningTokens = (this.totalUsage.reasoningTokens || 0) + usage.reasoningTokens;
    }
    if (usage.audioTokens) {
      this.totalUsage.audioTokens = (this.totalUsage.audioTokens || 0) + usage.audioTokens;
    }

    // 记录 Step
    this.currentStepRecords.push({
      callIndex,
      step,
      usage,
      timestamp: Date.now(),
    });

    this.totalRequests++;

    // 更新当前 Call 的汇总
    let callSummary = this.currentCallUsage.get(callIndex);
    if (!callSummary) {
      callSummary = {
        callIndex,
        totalUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        stepCount: 0,
        cacheHitRequests: 0,
        startTime: Date.now(),
      };
      this.currentCallUsage.set(callIndex, callSummary);
    }

    callSummary.totalUsage.inputTokens += usage.inputTokens;
    callSummary.totalUsage.outputTokens += usage.outputTokens;
    callSummary.totalUsage.totalTokens += usage.totalTokens;
    callSummary.stepCount++;

    // 累加可选字段到 Call 级
    if (usage.cacheCreationTokens) {
      callSummary.totalUsage.cacheCreationTokens = (callSummary.totalUsage.cacheCreationTokens || 0) + usage.cacheCreationTokens;
    }
    if (usage.cacheReadTokens) {
      callSummary.totalUsage.cacheReadTokens = (callSummary.totalUsage.cacheReadTokens || 0) + usage.cacheReadTokens;
      callSummary.cacheHitRequests++;
      this.totalCacheHitRequests++;
    }
    if (usage.reasoningTokens) {
      callSummary.totalUsage.reasoningTokens = (callSummary.totalUsage.reasoningTokens || 0) + usage.reasoningTokens;
    }
    if (usage.audioTokens) {
      callSummary.totalUsage.audioTokens = (callSummary.totalUsage.audioTokens || 0) + usage.audioTokens;
    }

    // 按模型分段累计（轮换 / 热切换场景的归因真相；未携带归因则不记）
    if (model) {
      if (!callSummary.modelSegments) callSummary.modelSegments = [];
      const segModelName = model.modelName || '';
      const segPresetName = model.presetName || '';
      let segment = callSummary.modelSegments.find(
        (s) => s.modelName === segModelName && s.presetName === segPresetName,
      );
      if (!segment) {
        segment = {
          modelName: segModelName,
          presetName: segPresetName,
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          requests: 0,
          cacheHitRequests: 0,
        };
        callSummary.modelSegments.push(segment);
      }
      segment.usage.inputTokens += usage.inputTokens;
      segment.usage.outputTokens += usage.outputTokens;
      segment.usage.totalTokens += usage.totalTokens;
      if (usage.cacheCreationTokens) {
        segment.usage.cacheCreationTokens = (segment.usage.cacheCreationTokens || 0) + usage.cacheCreationTokens;
      }
      if (usage.cacheReadTokens) {
        segment.usage.cacheReadTokens = (segment.usage.cacheReadTokens || 0) + usage.cacheReadTokens;
      }
      if (usage.reasoningTokens) {
        segment.usage.reasoningTokens = (segment.usage.reasoningTokens || 0) + usage.reasoningTokens;
      }
      if (usage.audioTokens) {
        segment.usage.audioTokens = (segment.usage.audioTokens || 0) + usage.audioTokens;
      }
      segment.requests++;
      if (usage.cacheReadTokens) {
        segment.cacheHitRequests++;
      }
    }

    // 更新最后一次请求的用量（用于UI显示当前上下文占用）
    this.lastRequestUsage = { ...usage };

    // 计时：按同一口径推导后分别累计到 call 级与 session 级
    if (timing) {
      const reading = readRequestTiming(timing, usage);
      const outputTokens = usage.outputTokens ?? 0;
      this.timing = accumulateTiming(this.timing, reading, outputTokens);
      callSummary.timing = accumulateTiming(callSummary.timing, reading, outputTokens);
      this.lastRequestTiming = { ...timing };
    }
  }

  /**
   * 标记 Call 结束
   * @param callIndex Call 序号
   */
  endCall(callIndex: number): void {
    const callSummary = this.currentCallUsage.get(callIndex);
    if (callSummary) {
      callSummary.endTime = Date.now();
    }
  }

  /**
   * 获取 Session 级累计用量
   */
  getTotalUsage(): UsageInfo {
    return { ...this.totalUsage };
  }

  /** Call 汇总的深拷贝（totalUsage / modelSegments / timing 均独立副本） */
  private cloneCallSummary(summary: CallUsageSummary): CallUsageSummary {
    return {
      ...summary,
      totalUsage: { ...summary.totalUsage },
      ...(summary.modelSegments ? {
        modelSegments: summary.modelSegments.map((s) => ({ ...s, usage: { ...s.usage } })),
      } : {}),
      ...(summary.timing ? { timing: { ...summary.timing } } : {}),
    };
  }

  /**
   * 获取最后一次请求的计时（用于显示当前上下文的首字 / 速度）
   */
  getLastRequestTiming(): LLMRequestTiming | null {
    return this.lastRequestTiming ? { ...this.lastRequestTiming } : null;
  }

  /**
   * 获取指定 Call 的用量汇总
   * @param callIndex Call 序号
   */
  getCallUsage(callIndex: number): CallUsageSummary | undefined {
    const summary = this.currentCallUsage.get(callIndex);
    return summary ? this.cloneCallSummary(summary) : undefined;
  }

  /**
   * 获取所有 Call 的用量汇总
   */
  getAllCallUsage(): CallUsageSummary[] {
    return Array.from(this.currentCallUsage.values()).map((s) => this.cloneCallSummary(s));
  }

  /**
   * 获取总请求次数
   */
  getTotalRequests(): number {
    return this.totalRequests;
  }

  getTotalCacheHitRequests(): number {
    return this.totalCacheHitRequests;
  }

  /**
   * 获取最后一次请求的用量（用于显示当前上下文占用）
   */
  getLastRequestUsage(): UsageInfo | null {
    return this.lastRequestUsage ? { ...this.lastRequestUsage } : null;
  }

  /**
   * 获取格式化的用量报告
   */
  getReport(): string {
    const u = this.totalUsage;
    const parts = [
      `Total: ${u.totalTokens.toLocaleString()} tokens`,
      `  Input: ${u.inputTokens.toLocaleString()}`,
      `  Output: ${u.outputTokens.toLocaleString()}`,
    ];

    if (u.cacheCreationTokens || u.cacheReadTokens) {
      parts.push(
        `  Cache Read: ${u.cacheReadTokens?.toLocaleString() || 0}`,
        `  Cache Creation: ${u.cacheCreationTokens?.toLocaleString() || 0}`
      );
    }

    if (u.reasoningTokens) {
      parts.push(`  Reasoning: ${u.reasoningTokens.toLocaleString()}`);
    }

    parts.push(`Requests: ${this.totalRequests.toLocaleString()}`);

    return parts.join('\n');
  }

  /**
   * 创建快照（用于序列化）
   */
  toSnapshot(): UsageStatsSnapshot {
    return {
      totalUsage: { ...this.totalUsage },
      calls: this.getAllCallUsage(),
      totalRequests: this.totalRequests,
      totalCacheHitRequests: this.totalCacheHitRequests,
      lastRequestUsage: this.lastRequestUsage ? { ...this.lastRequestUsage } : undefined,
      ...(this.timing ? { timing: { ...this.timing } } : {}),
      ...(this.lastRequestTiming ? { lastRequestTiming: { ...this.lastRequestTiming } } : {}),
    };
  }

  /**
   * 从快照恢复
   */
  fromSnapshot(snapshot: UsageStatsSnapshot): void {
    this.totalUsage = { ...snapshot.totalUsage };
    this.totalRequests = snapshot.totalRequests;
    this.totalCacheHitRequests = snapshot.totalCacheHitRequests ?? 0;
    this.currentCallUsage.clear();
    for (const call of snapshot.calls) {
      this.currentCallUsage.set(call.callIndex, this.cloneCallSummary(call));
    }
    // 恢复最后一次请求的用量与计时
    this.lastRequestUsage = snapshot.lastRequestUsage ? { ...snapshot.lastRequestUsage } : null;
    // 旧快照的聚合可能没有 outputTokens（旧口径），缺省归零
    this.timing = snapshot.timing ? {
      requests: snapshot.timing.requests ?? 0,
      requestMs: snapshot.timing.requestMs ?? 0,
      ttftMs: snapshot.timing.ttftMs ?? 0,
      ttftRequests: snapshot.timing.ttftRequests ?? 0,
      outputTokens: typeof snapshot.timing.outputTokens === 'number' && Number.isFinite(snapshot.timing.outputTokens)
        ? snapshot.timing.outputTokens
        : 0,
    } : undefined;
    this.lastRequestTiming = snapshot.lastRequestTiming ? { ...snapshot.lastRequestTiming } : null;
    // Step 记录不恢复，因为它是临时的中间数据
    this.currentStepRecords = [];
  }

  /**
   * 重置统计（谨慎使用）
   */
  reset(): void {
    this.totalUsage = {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    };
    this.currentCallUsage.clear();
    this.currentStepRecords = [];
    this.totalRequests = 0;
    this.totalCacheHitRequests = 0;
    this.lastRequestUsage = null;
    this.timing = undefined;
    this.lastRequestTiming = null;
  }
}
