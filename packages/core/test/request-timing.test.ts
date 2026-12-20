/**
 * 请求计时测试（LLMRequestTiming → UsageStats 聚合 / 消息持久化 / react-loop 重试盖戳）
 *
 * 覆盖口径约定（见 usage.ts readRequestTiming）：
 * - 单段（整段到达）或旧数据没有分段信息：整体吞吐下限 outputTokens ÷ requestMs
 * - 多段：丢弃含歧义的第一段，后续段的 token 按字符占比从 outputTokens 估算，
 *   用时取「第一段结束 → 完成」
 * - 首片段是正文 / 工具时，隐藏推理 token 在分段估算前先从分子扣除
 * - 非流式（无首片段时刻）不算首字延迟 / 解码时长 / 速度
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { UsageStats, readRequestTiming } from '../src/core/usage.js';
import type { UsageInfo } from '../src/core/usage.js';
import type { LLMRequestTiming } from '../src/core/types.js';
import { Context } from '../src/core/context.js';
import { Agent } from '../src/core/agent.js';
import type { LLMClient, LLMResponse, Message, Tool } from '../src/core/types.js';

function makeUsage(input: number, output: number, reasoning?: number): UsageInfo {
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: input + output,
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
  };
}

function makeTiming(overrides: Partial<LLMRequestTiming> = {}): LLMRequestTiming {
  return {
    requestStartedAt: 1000,
    firstTokenAt: 1300,
    firstTokenKind: 'thinking',
    completedAt: 2800,
    ...overrides,
  };
}

describe('readRequestTiming()', () => {
  it('无分段信息（旧数据 / 单段）：整体吞吐下限 = outputTokens ÷ 请求总耗时', () => {
    const reading = readRequestTiming(
      makeTiming({ firstTokenKind: 'thinking' }),
      makeUsage(50, 100, 40),
    );
    expect(reading.requestMs).toBe(1800);
    expect(reading.ttftMs).toBe(300);
    expect(reading.decodeMs).toBe(1500);
    expect(reading.streamSegments).toBeNull();
    expect(reading.speed!.mode).toBe('overall');
    expect(reading.speed!.tokens).toBe(100);
    expect(reading.speed!.ms).toBe(1800);
    expect(reading.speed!.tokPerSec).toBeCloseTo(100 / 1.8, 5);
  });

  it('整段到达（streamSegments = 1，窗口 1ms）：不回退到窗口相除，走整体吞吐下限', () => {
    // 远程中转的实测形态：等 1.4 秒后 322 个 token 一次性到达。
    // 322 token / 1ms = 322000 tok/s 量的是刷出粒度，不是生成速度。
    const reading = readRequestTiming(
      { requestStartedAt: 0, firstTokenAt: 1482, firstTokenKind: 'thinking', completedAt: 1483, streamSegments: 1, streamChars: 167 },
      makeUsage(1000, 322),
    );
    expect(reading.decodeMs).toBe(1);
    expect(reading.speed!.mode).toBe('overall');
    expect(reading.speed!.tokPerSec).toBeCloseTo(322 / 1.483, 3);
  });

  it('多段：丢弃第一段，后续段的 token 按字符占比估算，用时从第一段结束算到完成', () => {
    const reading = readRequestTiming(
      makeTiming({
        firstTokenKind: 'thinking',
        streamSegments: 2,
        firstSegmentEndAt: 1305,
        firstSegmentChars: 60,
        streamChars: 200,
      }),
      makeUsage(50, 100, 40),
    );
    // 后续字符 140/200 → 70 token；用时 2800 - 1305 = 1495ms
    expect(reading.streamSegments).toBe(2);
    expect(reading.speed!.mode).toBe('segments');
    expect(reading.speed!.tokens).toBeCloseTo(70, 5);
    expect(reading.speed!.ms).toBe(1495);
    expect(reading.speed!.tokPerSec).toBeCloseTo(70 / 1.495, 5);
  });

  it('多段且首片段为正文：隐藏推理 token 先从分子扣除再按字符占比估算', () => {
    const reading = readRequestTiming(
      makeTiming({
        firstTokenKind: 'content',
        streamSegments: 3,
        firstSegmentEndAt: 1305,
        firstSegmentChars: 60,
        streamChars: 200,
      }),
      makeUsage(50, 100, 40),
    );
    // 可见 token = 100 - 40 = 60；后续 140/200 → 42 token
    expect(reading.speed!.tokens).toBeCloseTo(42, 5);
    expect(reading.speed!.tokPerSec).toBeCloseTo(42 / 1.495, 5);
  });

  it('多段但缺少分段字符数据：退化为整体吞吐下限', () => {
    const reading = readRequestTiming(
      makeTiming({ streamSegments: 2 }),
      makeUsage(50, 100),
    );
    expect(reading.speed!.mode).toBe('overall');
  });

  it('多段但第一段结束后没有剩余时长（第一段占满）：退化为整体吞吐下限', () => {
    const reading = readRequestTiming(
      makeTiming({
        streamSegments: 2,
        firstSegmentEndAt: 2800,
        firstSegmentChars: 200,
        streamChars: 200,
      }),
      makeUsage(50, 100),
    );
    expect(reading.speed!.mode).toBe('overall');
  });

  it('无首片段时刻（非流式）：首字 / 解码 / 速度均为 null，只给请求总时长', () => {
    const reading = readRequestTiming(
      { requestStartedAt: 1000, completedAt: 2500 },
      makeUsage(50, 100, 40),
    );
    expect(reading).toEqual({ requestMs: 1500, ttftMs: null, decodeMs: null, streamSegments: null, speed: null });
  });

  it('没有输出 token：不给速度', () => {
    const reading = readRequestTiming(makeTiming(), makeUsage(50, 0));
    expect(reading.speed).toBeNull();
  });
});

describe('UsageStats 计时聚合', () => {
  let stats: UsageStats;

  afterEach(() => {
    stats?.reset();
  });

  it('record 携带计时时在 call 级与 session 级同口径累计', () => {
    stats = new UsageStats();
    stats.record(0, 0, makeUsage(50, 100, 40), undefined, makeTiming());
    stats.record(0, 1, makeUsage(60, 50), undefined, {
      requestStartedAt: 4000,
      firstTokenAt: 4100,
      firstTokenKind: 'content',
      completedAt: 5100,
    });

    const expected = {
      requests: 2,
      requestMs: 1800 + 1100,
      ttftMs: 300 + 100,
      ttftRequests: 2,
      outputTokens: 150,
    };
    expect(stats.getCallUsage(0)!.timing).toEqual(expected);
    expect(stats.toSnapshot().timing).toEqual(expected);
  });

  it('整段到达的请求也计入请求时长与输出 token（会话吞吐按整体口径聚合）', () => {
    stats = new UsageStats();
    stats.record(0, 0, makeUsage(50, 500), undefined, makeTiming()); // 1.5s 窗口，500 token
    stats.record(0, 1, makeUsage(1000, 322), undefined, {
      requestStartedAt: 10_000,
      firstTokenAt: 11_482,
      firstTokenKind: 'thinking',
      completedAt: 11_483,
      streamSegments: 1,
    }); // 整段到达：322 token / 1ms

    const timing = stats.toSnapshot().timing!;
    expect(timing.requests).toBe(2);
    expect(timing.requestMs).toBe(1800 + 1483);
    expect(timing.ttftRequests).toBe(2);
    expect(timing.ttftMs).toBe(300 + 1482);
    expect(timing.outputTokens).toBe(500 + 322);
  });

  it('非流式请求计入请求数 / 请求时长 / 输出 token，但不计入首字', () => {
    stats = new UsageStats();
    stats.record(0, 0, makeUsage(10, 5), undefined, { requestStartedAt: 0, completedAt: 700 });

    expect(stats.getCallUsage(0)!.timing).toEqual({
      requests: 1,
      requestMs: 700,
      ttftMs: 0,
      ttftRequests: 0,
      outputTokens: 5,
    });
  });

  it('不携带计时的 record 不产生计时聚合', () => {
    stats = new UsageStats();
    stats.record(0, 0, makeUsage(10, 5));

    expect(stats.getCallUsage(0)!.timing).toBeUndefined();
    expect(stats.toSnapshot().timing).toBeUndefined();
    expect(stats.getLastRequestTiming()).toBeNull();
  });

  it('lastRequestTiming 记录最近一次请求的计时（副本）', () => {
    stats = new UsageStats();
    const timing = makeTiming();
    stats.record(0, 0, makeUsage(10, 5), undefined, timing);
    timing.firstTokenAt = 9999;

    expect(stats.getLastRequestTiming()!.firstTokenAt).toBe(1300);
    expect(stats.toSnapshot().lastRequestTiming!.firstTokenAt).toBe(1300);
  });

  it('快照往返保留计时聚合与最近一次计时；旧快照缺计时字段可安全恢复', () => {
    stats = new UsageStats();
    stats.record(0, 0, makeUsage(50, 100, 40), undefined, makeTiming());
    stats.endCall(0);

    const restored = new UsageStats();
    restored.fromSnapshot(stats.toSnapshot());
    expect(restored.getCallUsage(0)!.timing).toEqual(stats.getCallUsage(0)!.timing);
    expect(restored.toSnapshot().timing).toEqual(stats.toSnapshot().timing);
    expect(restored.getLastRequestTiming()).toEqual(stats.getLastRequestTiming());

    const legacy = new UsageStats();
    legacy.fromSnapshot({
      totalUsage: makeUsage(1, 1),
      calls: [{ callIndex: 0, totalUsage: makeUsage(1, 1), stepCount: 1, cacheHitRequests: 0, startTime: 1 }],
      totalRequests: 1,
      totalCacheHitRequests: 0,
    });
    expect(legacy.toSnapshot().timing).toBeUndefined();
    expect(legacy.getLastRequestTiming()).toBeNull();
  });

  it('reset 清空计时聚合与最近一次计时', () => {
    stats = new UsageStats();
    stats.record(0, 0, makeUsage(10, 5), undefined, makeTiming());
    stats.reset();

    expect(stats.toSnapshot().timing).toBeUndefined();
    expect(stats.getLastRequestTiming()).toBeNull();
  });
});

describe('消息计时持久化（Context）', () => {
  it('addAssistantMessage 原样盖戳 timing（含分段字段），并随 Context 快照往返', () => {
    const ctx = new Context();
    const timing = makeTiming({
      emptyRetries: 1,
      streamSegments: 2,
      firstSegmentEndAt: 1310,
      firstSegmentChars: 20,
      streamChars: 80,
    });
    ctx.addAssistantMessage({ content: 'ok', timing, usage: makeUsage(10, 20, 5) }, 0);

    expect(ctx.getAll()[0].timing).toEqual(timing);
    expect(ctx.getAllEnriched()[0].timing).toEqual(timing);
    // 消息级用量带 reasoningTokens（前端速度口径需要，不流思考文本时从分子扣除）
    expect(ctx.getAll()[0].usage).toEqual({ inputTokens: 10, outputTokens: 20, reasoningTokens: 5 });

    const json = ctx.serialize();
    const restored = Context.deserialize(json);
    expect(restored.getAll()[0].timing).toEqual(timing);
  });
});

// ========== react-loop 接线 ==========

class ScriptedLLM implements LLMClient {
  readonly modelName = 'model-test';
  chatCount = 0;

  constructor(private script: Array<Partial<LLMResponse>>) {}

  async chat(_messages: Message[], _tools: Tool[]): Promise<LLMResponse> {
    const item = this.script[Math.min(this.chatCount, this.script.length - 1)];
    this.chatCount++;
    return { content: 'ok', stopReason: 'end_turn', ...item } as LLMResponse;
  }
}

class TestAgent extends Agent {}

describe('react-loop 计时接线', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('成功响应：计时写入用量聚合并盖到 assistant 消息上', async () => {
    const timing: LLMRequestTiming = {
      requestStartedAt: 1000,
      firstTokenAt: 1200,
      firstTokenKind: 'content',
      completedAt: 2200,
    };
    const llm = new ScriptedLLM([{ content: 'done', usage: makeUsage(10, 20), timing }]);
    const agent = new TestAgent({ llm, maxTurns: 3, name: 'TimingAgent' });
    agent.setLLM(llm, { modelName: 'model-test' });

    await agent.onCall('hi');

    const snap = agent.getUsage().toSnapshot();
    expect(snap.timing).toEqual({
      requests: 1,
      requestMs: 1200,
      ttftMs: 200,
      ttftRequests: 1,
      outputTokens: 20,
    });
    expect(snap.lastRequestTiming).toEqual(timing);

    const assistant = agent.getContext().getAll().find((m) => m.role === 'assistant');
    expect(assistant!.timing).toEqual(timing);
  });

  it('空响应重试：每次请求各自计计时，消息取成功那次并盖戳重试次数', async () => {
    vi.useFakeTimers();
    const emptyTiming: LLMRequestTiming = {
      requestStartedAt: 1000,
      completedAt: 1500,
    };
    const okTiming: LLMRequestTiming = {
      requestStartedAt: 6000,
      firstTokenAt: 6200,
      firstTokenKind: 'content',
      completedAt: 7200,
    };
    const llm = new ScriptedLLM([
      { content: '', stopReason: 'error', usage: makeUsage(5, 0), timing: emptyTiming },
      { content: 'done', stopReason: 'end_turn', usage: makeUsage(10, 20), timing: okTiming },
    ]);
    const agent = new TestAgent({ llm, maxTurns: 3, name: 'RetryTimingAgent' });
    agent.setLLM(llm, { modelName: 'model-test' });

    const run = agent.onCall('hi');
    await vi.advanceTimersByTimeAsync(10_000);
    await run;

    expect(llm.chatCount).toBe(2);
    // 两次请求各自计入聚合：空响应那次无首片段时刻
    const snap = agent.getUsage().toSnapshot();
    expect(snap.timing).toEqual({
      requests: 2,
      requestMs: 500 + 1200,
      ttftMs: 200,
      ttftRequests: 1,
      outputTokens: 20,
    });
    // 消息取成功那次请求，并标注 step 内空响应重试次数
    const assistant = agent.getContext().getAll().find((m) => m.role === 'assistant');
    expect(assistant!.timing).toEqual({ ...okTiming, emptyRetries: 1 });
  });
});
