import { describe, it, expect, afterEach, vi } from 'vitest';
import { Agent } from '../src/core/agent.js';
import { subscribeSessionEvents } from '../src/core/session-events.js';
import type { SessionEvent } from '../src/core/session-events.js';
import type { LLMClient, LLMResponse, Message, Tool } from '../src/core/types.js';
import type { HookResult, StepFinishedContext } from '../src/core/lifecycle.js';

class ImmediateLLM implements LLMClient {
  async chat(_messages: Message[], _tools: Tool[]): Promise<LLMResponse> {
    return { content: 'done' };
  }
}

/** 正向 onStepFinished 钩子直接 end 的 Agent：构造 hook 触发的完成路径。 */
class HookEndAgent extends Agent {
  protected async onStepFinished(_ctx: StepFinishedContext): Promise<HookResult | undefined> {
    return { action: 'end' } as unknown as HookResult;
  }
}

class HookContinueAgent extends Agent {
  protected async onStepFinished(_ctx: StepFinishedContext): Promise<HookResult | undefined> {
    return { action: 'continue' } as unknown as HookResult;
  }
}

class FailingLLM implements LLMClient {
  async chat(_messages: Message[], _tools: Tool[]): Promise<LLMResponse> {
    throw new Error('model exploded');
  }
}

/** 每次都发起工具调用的 LLM：配合 maxTurns=1 构造 limit_reached 终态。 */
class AlwaysToolCallLLM implements LLMClient {
  async chat(_messages: Message[], _tools: Tool[]): Promise<LLMResponse> {
    return {
      content: '',
      toolCalls: [{ id: 't1', name: 'definitely_not_registered_tool', arguments: {} }],
    };
  }
}

/** 订阅会话事件流并在用例结束后退订（模块级单例，防止跨用例泄漏）。 */
function collectEvents(): { events: SessionEvent[]; unsubscribe: () => void } {
  const events: SessionEvent[] = [];
  const unsubscribe = subscribeSessionEvents((event) => events.push(event));
  return { events, unsubscribe };
}

describe('turn event source identity (ADR-0031 step 1)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('turn.started / turn.completed carry source and sourceRef from call options', async () => {
    const { events, unsubscribe } = collectEvents();
    try {
      const agent = new Agent({ llm: new ImmediateLLM(), maxTurns: 1 });
      await agent.onCall('执行任务', undefined, undefined, undefined, {
        source: 'thread',
        sourceRef: 'cmd-abc-1',
      });

      const started = events.find((e) => e.type === 'turn.started');
      expect(started).toBeDefined();
      if (started?.type === 'turn.started') {
        expect(started.turn).toBe(0);
        expect(started.source).toBe('thread');
        expect(started.sourceRef).toBe('cmd-abc-1');
      }

      const completed = events.find((e) => e.type === 'turn.completed');
      expect(completed).toBeDefined();
      if (completed?.type === 'turn.completed') {
        expect(completed.source).toBe('thread');
        expect(completed.sourceRef).toBe('cmd-abc-1');
        // 无 busy 排队消费时不带 consumedSourceRefs（事件形状向后兼容）
        expect(completed.consumedSourceRefs).toBeUndefined();
      }
    } finally {
      unsubscribe();
    }
  });

  it('omits identity fields when call options carry none (backward-compatible shape)', async () => {
    const { events, unsubscribe } = collectEvents();
    try {
      const agent = new Agent({ llm: new ImmediateLLM(), maxTurns: 1 });
      await agent.onCall('hello');

      const started = events.find((e) => e.type === 'turn.started');
      if (started?.type === 'turn.started') {
        expect('source' in started).toBe(false);
        expect('sourceRef' in started).toBe(false);
      }
      const completed = events.find((e) => e.type === 'turn.completed');
      if (completed?.type === 'turn.completed') {
        expect('source' in completed).toBe(false);
        expect('sourceRef' in completed).toBe(false);
        expect('consumedSourceRefs' in completed).toBe(false);
      }
    } finally {
      unsubscribe();
    }
  });

  it('turn.failed carries sourceRef for a dispatched turn that errored', async () => {
    const { events, unsubscribe } = collectEvents();
    try {
      const agent = new Agent({ llm: new FailingLLM(), maxTurns: 1 });
      await agent.onCall('会失败的输入', undefined, undefined, undefined, {
        source: 'thread',
        sourceRef: 'cmd-fail-1',
      });

      const failed = events.find((e) => e.type === 'turn.failed');
      expect(failed).toBeDefined();
      if (failed?.type === 'turn.failed') {
        expect(failed.source).toBe('thread');
        expect(failed.sourceRef).toBe('cmd-fail-1');
      }
    } finally {
      unsubscribe();
    }
  });

  it('limit_reached reports an unfinished turn with reason and consumed identity (never a completion)', async () => {
    // 预算耗尽：step 边界已注入的排队输入身份随 turn.failed 携带（已消费
    // 身份不丢），事件带 reason；消费端不得把该终态当作任何指令的完成。
    const mailbox = [
      { text: '排队任务', source: 'thread', sourceRef: 'cmd-queued-limit' },
    ];
    vi.stubGlobal('fetch', async (url: unknown) => {
      if (String(url).includes('/dequeue-input')) {
        return {
          ok: true,
          json: async () => ({ input: mailbox.shift() ?? null, remaining: mailbox.length }),
        };
      }
      throw new Error(`unexpected fetch: ${String(url)}`);
    });

    const { events, unsubscribe } = collectEvents();
    try {
      const agent = new Agent({ llm: new AlwaysToolCallLLM(), maxTurns: 1 });
      await agent.onCall('开始构建', undefined, undefined, undefined, {
        source: 'thread',
        sourceRef: 'cmd-limit-1',
      });

      const failed = events.find((e) => e.type === 'turn.failed');
      expect(failed).toBeDefined();
      if (failed?.type === 'turn.failed') {
        expect(failed.error?.reason).toBe('limit_reached');
        expect(failed.sourceRef).toBe('cmd-limit-1');
        expect(failed.consumedSourceRefs).toEqual(['cmd-queued-limit']);
      }
      // 预算耗尽不产生 turn.completed
      expect(events.some((e) => e.type === 'turn.completed')).toBe(false);
    } finally {
      unsubscribe();
    }
  });
});

describe('busy queued input consumption identity (react-loop drain)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('injects input before the next model request when a step hook continues the call', async () => {
    const mailbox: Array<{ text: string; source?: string }> = [];
    const modelInputs: Message[][] = [];
    const llm: LLMClient = {
      async chat(messages: Message[]): Promise<LLMResponse> {
        modelInputs.push(messages);
        if (modelInputs.length === 1) {
          mailbox.push({ text: '请先检查这个改动', source: 'chat-composer' });
        }
        return { content: `reply-${modelInputs.length}` };
      },
    };
    vi.stubGlobal('fetch', async (url: unknown) => {
      if (String(url).includes('/dequeue-input')) {
        return {
          ok: true,
          json: async () => ({ input: mailbox.shift() ?? null, remaining: mailbox.length }),
        };
      }
      throw new Error(`unexpected fetch: ${String(url)}`);
    });

    const agent = new HookContinueAgent({ llm, maxTurns: 3 });
    await agent.onCall('继续原任务');

    expect(modelInputs.length).toBeGreaterThanOrEqual(2);
    expect(modelInputs[1].some((message) => message.role === 'user' && message.content === '请先检查这个改动'))
      .toBe(true);
  });

  it('thread runtime consumes a lease-less reminder via the claim-204 dequeue fallback instead of dropping it', async () => {
    // 回归（后台唤醒丢失）：线程身份会话 claim 到 204（队首是 reminder 而非
    // durable command）时走 dequeue 回退；回退结果本就没有 inputLease——
    // durable-lease 校验只属于 claim 协议，不得应用到回退响应上。修复前这里
    // 把已 dequeue 的 reminder 当服务端异常吞成 null：输入被从队列取走却在
    // 模型面前消失，后台完成通知无法唤醒会话。
    const mailbox: Array<{ text: string; kind?: string; source?: string; sourceRef?: string }> = [];
    const modelInputs: Message[][] = [];
    const llm: LLMClient = {
      async chat(messages: Message[]): Promise<LLMResponse> {
        modelInputs.push(messages);
        if (modelInputs.length === 1) {
          mailbox.push({ text: '[后台任务 bg-1 已完成]', kind: 'reminder', source: 'shell', sourceRef: 'shell-evt-regression-1' });
        }
        return { content: `reply-${modelInputs.length}` };
      },
    };
    const runtimeIdentity = { threadId: 'wt-reminder', headGeneration: 1 };
    vi.stubGlobal('fetch', async (url: unknown) => {
      const target = String(url);
      if (target.includes('/command-input/claim')) {
        // 队首是 reminder（非 durable command）：claim 语义下无可领项 → 204。
        return { ok: true, status: 204, json: async () => { throw new Error('204 has no body'); } };
      }
      if (target.includes('/dequeue-input')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ input: mailbox.shift() ?? null, remaining: mailbox.length }),
        };
      }
      throw new Error(`unexpected fetch: ${target}`);
    });

    const agent = new HookContinueAgent({ llm, maxTurns: 3, runtimeInputIdentity: runtimeIdentity });
    await agent.onCall('等待后台通知');

    // reminder 必须作为带 source 的 system 消息进入下一次模型请求
    expect(modelInputs.length).toBeGreaterThanOrEqual(2);
    expect(modelInputs[1].some((message) => message.role === 'system' && message.content === '[后台任务 bg-1 已完成]'))
      .toBe(true);
    expect(mailbox).toHaveLength(0);
  });

  it('busy thread claim persists receipt before ack and exposes the receipt on the next model request', async () => {
    const receipt = {
      commandId: 'cmd-busy-durable', threadId: 'wt-busy', headGeneration: 3,
      leaseId: 'lease-busy', sessionId: 'session-busy', runtimeInstanceId: 'runtime-busy',
    };
    const order: string[] = [];
    const store = {
      snapshots: [] as any[],
      async save(_sessionId: string, snapshot: any) { this.snapshots.push(structuredClone(snapshot)); return '/tmp/busy.json'; },
      async load() { throw new Error('unused'); },
      async list() { return []; },
      async delete() {},
    };
    let chatCalls = 0;
    let receiptReachedModel = false;
    const llm: LLMClient = {
      async chat(messages: Message[]): Promise<LLMResponse> {
        chatCalls++;
        receiptReachedModel ||= messages.some((message: any) => message.inputReceipt?.commandId === receipt.commandId);
        order.push(`llm-${chatCalls}`);
        return { content: `reply-${chatCalls}` };
      },
    };
    const runtimeIdentity = { threadId: receipt.threadId, headGeneration: receipt.headGeneration };
    const mailbox = [{ text: 'durable busy command', source: 'thread', sourceRef: receipt.commandId, inputLease: receipt }];
    vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
      if (String(url).includes('/command-input/claim')) {
        order.push('claim');
        return { ok: true, status: 200, json: async () => ({ input: mailbox[0] || null }) };
      }
      if (String(url).includes('/command-input/ack')) {
        expect(JSON.parse(String(init?.body)).receipt).toEqual(receipt);
        const staged = store.snapshots.at(-1);
        expect(staged?.stagedInputReceipts?.some((entry: any) => entry.receipt.commandId === receipt.commandId)).toBe(true);
        expect(staged?.runtime.context?.messages.some((message: any) => message.inputReceipt?.commandId === receipt.commandId)).not.toBe(true);
        order.push('ack');
        mailbox.shift();
        return { ok: true, status: 200, json: async () => ({ acknowledged: true }) };
      }
      throw new Error(`unexpected fetch: ${String(url)}`);
    });

    const agent = new HookContinueAgent({ llm, maxTurns: 2, runtimeInputIdentity: runtimeIdentity });
    agent.enableStepAutoSave('session-busy', store as any);
    await agent.onCallDetailed('start work');

    expect(order.indexOf('ack')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('ack')).toBeLessThan(order.indexOf('llm-2'));
    expect(receiptReachedModel).toBe(true);
    expect(agent.getContext().getAll().filter((message: any) => message.inputReceipt?.commandId === receipt.commandId)).toHaveLength(1);
  });

  it('drains multiple durable commands in FIFO order with one claim outstanding at a time', async () => {
    const receipts = [
      { commandId: 'cmd-busy-durable-1', threadId: 'wt-busy', headGeneration: 4, leaseId: 'lease-1', sessionId: 'session-busy', runtimeInstanceId: 'runtime-busy' },
      { commandId: 'cmd-busy-durable-2', threadId: 'wt-busy', headGeneration: 4, leaseId: 'lease-2', sessionId: 'session-busy', runtimeInstanceId: 'runtime-busy' },
    ];
    const mailbox = receipts.map((inputLease, index) => ({
      text: `durable busy command ${index + 1}`,
      source: 'thread',
      sourceRef: inputLease.commandId,
      inputLease,
    }));
    const order: string[] = [];
    const store = {
      snapshots: [] as any[],
      async save(_sessionId: string, snapshot: any) { this.snapshots.push(structuredClone(snapshot)); return '/tmp/busy-multi.json'; },
      async load() { throw new Error('unused'); },
      async list() { return []; },
      async delete() {},
    };
    const llm: LLMClient = {
      async chat(messages: Message[]): Promise<LLMResponse> {
        order.push(`llm-${messages.filter((message: any) => message.inputReceipt).map((message: any) => message.inputReceipt.commandId).join(',')}`);
        return { content: 'done' };
      },
    };
    const runtimeIdentity = { threadId: 'wt-busy', headGeneration: 4 };
    vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
      if (String(url).includes('/command-input/claim')) {
        const next = mailbox[0];
        if (next) order.push(`claim-${next.inputLease.commandId}`);
        return { ok: true, status: 200, json: async () => ({ input: next || null }) };
      }
      if (String(url).includes('/command-input/ack')) {
        const receipt = JSON.parse(String(init?.body)).receipt;
        order.push(`ack-${receipt.commandId}`);
        const staged = store.snapshots.at(-1);
        expect(staged?.stagedInputReceipts?.some((entry: any) => entry.receipt.commandId === receipt.commandId)).toBe(true);
        expect(staged?.runtime.context?.messages.some((message: any) => message.inputReceipt?.commandId === receipt.commandId)).not.toBe(true);
        expect(mailbox[0]?.inputLease.commandId).toBe(receipt.commandId);
        mailbox.shift();
        return { ok: true, status: 200, json: async () => ({ acknowledged: true }) };
      }
      throw new Error(`unexpected fetch: ${String(url)}`);
    });

    const agent = new HookContinueAgent({ llm, maxTurns: 2, runtimeInputIdentity: runtimeIdentity });
    agent.enableStepAutoSave('session-busy', store as any);
    await agent.onCallDetailed('start work');

    expect(order.filter((event) => event.startsWith('claim-') || event.startsWith('ack-'))).toEqual([
      'claim-cmd-busy-durable-1',
      'ack-cmd-busy-durable-1',
      'claim-cmd-busy-durable-2',
      'ack-cmd-busy-durable-2',
    ]);
    expect(order.indexOf('ack-cmd-busy-durable-1')).toBeLessThan(order.indexOf('claim-cmd-busy-durable-2'));
    expect(agent.getContext().getAll().filter((message: any) => message.inputReceipt).map((message: any) => message.inputReceipt.commandId)).toEqual([
      'cmd-busy-durable-1',
      'cmd-busy-durable-2',
    ]);
  });

  it('stops the durable drain after an acknowledgement failure and leaves later commands unclaimed', async () => {
    const receipts = [
      { commandId: 'cmd-busy-fail-1', threadId: 'wt-busy', headGeneration: 5, leaseId: 'lease-fail-1', sessionId: 'session-busy', runtimeInstanceId: 'runtime-busy' },
      { commandId: 'cmd-busy-fail-2', threadId: 'wt-busy', headGeneration: 5, leaseId: 'lease-fail-2', sessionId: 'session-busy', runtimeInstanceId: 'runtime-busy' },
    ];
    const mailbox = receipts.map((inputLease, index) => ({
      text: `durable failing command ${index + 1}`,
      source: 'thread',
      sourceRef: inputLease.commandId,
      inputLease,
    }));
    const claimed: string[] = [];
    const store = {
      snapshots: [] as any[],
      async save(_sessionId: string, snapshot: any) { this.snapshots.push(structuredClone(snapshot)); return '/tmp/busy-fail.json'; },
      async load() { throw new Error('unused'); },
      async list() { return []; },
      async delete() {},
    };
    vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
      if (String(url).includes('/command-input/claim')) {
        const next = mailbox[0];
        if (next) claimed.push(next.inputLease.commandId);
        return { ok: true, status: 200, json: async () => ({ input: next || null }) };
      }
      if (String(url).includes('/command-input/ack')) {
        expect(JSON.parse(String(init?.body)).receipt.commandId).toBe(receipts[0].commandId);
        return { ok: false, status: 503, json: async () => ({ acknowledged: false }) };
      }
      throw new Error(`unexpected fetch: ${String(url)}`);
    });

    const agent = new HookContinueAgent({ llm: new ImmediateLLM(), maxTurns: 2, runtimeInputIdentity: { threadId: 'wt-busy', headGeneration: 5 } });
    agent.enableStepAutoSave('session-busy', store as any);
    await expect(agent.onCallDetailed('start work')).rejects.toThrow('Durable input acknowledgement failed: 503');

    expect(claimed).toEqual(['cmd-busy-fail-1']);
    expect(agent.getContext().getAll().filter((message: any) => message.inputReceipt?.commandId === receipts[0].commandId)).toHaveLength(0);
    expect(store.snapshots.at(-1)?.stagedInputReceipts?.map((entry: any) => entry.receipt.commandId)).toEqual([receipts[0].commandId]);
    expect(agent.getContext().getAll().some((message: any) => message.inputReceipt?.commandId === receipts[1].commandId)).toBe(false);
  });

  it('turn.completed carries consumedSourceRefs for busy-injected inputs in injection order', async () => {
    // busy 路径：call 进行/收尾边界 drain 邮箱，排队项身份聚合为
    // consumedSourceRefs 挂到本回合终态（排队项不产生独立 turn）。
    const mailbox = [
      { text: '排队任务 A', source: 'thread', sourceRef: 'cmd-queued-a' },
      { text: '[后台任务 bg-9 已完成]', kind: 'reminder' as const, source: 'shell', sourceRef: 'cmd-queued-reminder' },
      { text: '排队任务 B（无身份）', source: 'thread' },
      { text: '排队任务 C', source: 'thread', sourceRef: 'cmd-queued-c' },
    ];
    vi.stubGlobal('fetch', async (url: unknown) => {
      if (String(url).includes('/dequeue-input')) {
        return {
          ok: true,
          json: async () => ({ input: mailbox.shift() ?? null, remaining: mailbox.length }),
        };
      }
      throw new Error(`unexpected fetch: ${String(url)}`);
    });

    const { events, unsubscribe } = collectEvents();
    try {
      const agent = new Agent({ llm: new ImmediateLLM(), maxTurns: 3 });
      await agent.onCall('开始构建');

      const messages = agent.getContext().getAll();
      expect(messages.some(m => m.role === 'user' && m.content === '排队任务 A')).toBe(true);
      expect(messages.some(m => m.role === 'user' && m.content === '排队任务 C')).toBe(true);

      const completed = events.find((e) => e.type === 'turn.completed');
      expect(completed).toBeDefined();
      if (completed?.type === 'turn.completed') {
        // 只有携带身份且被注入的项进列表；无身份项不进；按注入顺序
        expect(completed.consumedSourceRefs).toEqual([
          'cmd-queued-a',
          'cmd-queued-reminder',
          'cmd-queued-c',
        ]);
      }
    } finally {
      unsubscribe();
    }
  });

  it('discarded resume items do not enter consumedSourceRefs', async () => {
    const mailbox = [
      { text: '', kind: 'resume' as const, source: 'thread', sourceRef: 'cmd-resume-x' },
      { text: '真实排队消息', source: 'thread', sourceRef: 'cmd-queued-real' },
    ];
    vi.stubGlobal('fetch', async (url: unknown) => {
      if (String(url).includes('/dequeue-input')) {
        return {
          ok: true,
          json: async () => ({ input: mailbox.shift() ?? null, remaining: mailbox.length }),
        };
      }
      throw new Error(`unexpected fetch: ${String(url)}`);
    });

    const { events, unsubscribe } = collectEvents();
    try {
      const agent = new Agent({ llm: new ImmediateLLM(), maxTurns: 3 });
      await agent.onCall('开始构建');

      const completed = events.find((e) => e.type === 'turn.completed');
      expect(completed).toBeDefined();
      if (completed?.type === 'turn.completed') {
        // resume 项 busy 消费即弃（不注入），身份不进消费列表
        expect(completed.consumedSourceRefs).toEqual(['cmd-queued-real']);
      }
    } finally {
      unsubscribe();
    }
  });

  it('busy-injected input without sourceRef still continues the loop (no-ref messages are processed)', async () => {
    // 回归锚：injected 判定与 sourceRef 列表必须分离——不带身份的排队消息
    // 注入后同样要 continue 循环交给模型处理，不能因列表为空被跳过。
    let chatCalls = 0;
    const countingLLM: LLMClient = {
      async chat(): Promise<LLMResponse> {
        chatCalls += 1;
        return { content: `reply-${chatCalls}` };
      },
    };
    const mailbox = [
      { text: '无身份排队消息', source: 'thread' },
    ];
    vi.stubGlobal('fetch', async (url: unknown) => {
      if (String(url).includes('/dequeue-input')) {
        return {
          ok: true,
          json: async () => ({ input: mailbox.shift() ?? null, remaining: mailbox.length }),
        };
      }
      throw new Error(`unexpected fetch: ${String(url)}`);
    });

    const { events, unsubscribe } = collectEvents();
    try {
      const agent = new Agent({ llm: countingLLM, maxTurns: 3 });
      await agent.onCall('开始构建');

      // 消息已注入 context
      const messages = agent.getContext().getAll();
      expect(messages.some(m => m.role === 'user' && m.content === '无身份排队消息')).toBe(true);
      // 注入后续跑了循环：模型在注入后再次被调用（首轮 + 注入后至少一次）
      expect(chatCalls).toBeGreaterThanOrEqual(2);

      const completed = events.find((e) => e.type === 'turn.completed');
      expect(completed).toBeDefined();
      if (completed?.type === 'turn.completed') {
        // 无身份项不进消费身份列表
        expect(completed.consumedSourceRefs).toBeUndefined();
      }
    } finally {
      unsubscribe();
    }
  });

  it('hook-end followed by busy injection and budget exhaustion reports limit_reached, never a false completion', async () => {
    // 回归锚：正向钩子 end 置位 completed 后，若 step 边界 drain 注入了新
    // 排队输入并续跑，预算随即耗尽——终态必须是 limit_reached 的 turn.failed
    // （新输入已消费但未被模型处理），不得带着 completed=true 误报完成。
    const mailbox = [
      { text: '排队任务', source: 'thread', sourceRef: 'cmd-queued-hook' },
    ];
    vi.stubGlobal('fetch', async (url: unknown) => {
      if (String(url).includes('/dequeue-input')) {
        return {
          ok: true,
          json: async () => ({ input: mailbox.shift() ?? null, remaining: mailbox.length }),
        };
      }
      throw new Error(`unexpected fetch: ${String(url)}`);
    });

    const { events, unsubscribe } = collectEvents();
    try {
      const agent = new HookEndAgent({ llm: new ImmediateLLM(), maxTurns: 1 });
      await agent.onCall('开始构建', undefined, undefined, undefined, {
        source: 'thread',
        sourceRef: 'cmd-hook-1',
      });

      const failed = events.find((e) => e.type === 'turn.failed');
      expect(failed).toBeDefined();
      if (failed?.type === 'turn.failed') {
        expect(failed.error?.reason).toBe('limit_reached');
        expect(failed.sourceRef).toBe('cmd-hook-1');
        expect(failed.consumedSourceRefs).toEqual(['cmd-queued-hook']);
      }
      expect(events.some((e) => e.type === 'turn.completed')).toBe(false);
    } finally {
      unsubscribe();
    }
  });

  it('exposes identity on the structured CallOutcome for host observers', async () => {
    const mailbox = [
      { text: '排队任务', source: 'thread', sourceRef: 'cmd-queued-o' },
    ];
    vi.stubGlobal('fetch', async (url: unknown) => {
      if (String(url).includes('/dequeue-input')) {
        return {
          ok: true,
          json: async () => ({ input: mailbox.shift() ?? null, remaining: mailbox.length }),
        };
      }
      throw new Error(`unexpected fetch: ${String(url)}`);
    });

    try {
      const agent = new Agent({ llm: new ImmediateLLM(), maxTurns: 3 });
      await agent.onCall('开始构建', undefined, undefined, undefined, {
        source: 'thread',
        sourceRef: 'cmd-trigger-1',
      });

      const outcome = agent.getLastCallOutcome();
      expect(outcome).not.toBeNull();
      expect(outcome?.source).toBe('thread');
      expect(outcome?.sourceRef).toBe('cmd-trigger-1');
      expect(outcome?.consumedSourceRefs).toEqual(['cmd-queued-o']);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
