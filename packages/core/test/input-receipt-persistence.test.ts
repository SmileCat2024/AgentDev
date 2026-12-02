/** Durable input receipt ordering and backwards-compatibility tests. */
import { describe, it, expect } from 'vitest';
import { Agent } from '../src/core/agent.js';
import type { AgentSessionSnapshot, SessionStore } from '../src/core/session-store.js';
import type { LLMClient, LLMResponse, Message, Tool } from '../src/core/types.js';

const receipt = {
  commandId: 'cmd-durable-1',
  threadId: 'wt-1',
  headGeneration: 2,
  leaseId: 'lease-1',
  sessionId: 'session-1',
  runtimeInstanceId: 'runtime-1',
};

class SnapshotStore implements SessionStore {
  snapshots: AgentSessionSnapshot[] = [];
  fail = false;
  async save(_sessionId: string, snapshot: AgentSessionSnapshot) {
    if (this.fail) throw new Error('disk unavailable');
    this.snapshots.push(structuredClone(snapshot));
    return '/tmp/session.json';
  }
  async load(): Promise<AgentSessionSnapshot> { throw new Error('unused'); }
  async list(): Promise<string[]> { return []; }
  async delete(): Promise<void> {}
}

class InspectingLLM implements LLMClient {
  snapshotAtCall: AgentSessionSnapshot | undefined;
  messagesAtCall?: Message[];
  order: string[];
  constructor(order: string[], private store: SnapshotStore) { this.order = order; }
  async chat(messages: Message[], _tools: Tool[]): Promise<LLMResponse> {
    this.order.push('llm');
    this.snapshotAtCall = this.store.snapshots.at(-1);
    this.messagesAtCall = structuredClone(messages);
    return { content: 'done' };
  }
}

describe('durable input receipt', () => {
  it('persists staged input before acknowledgement and publishes it only after approval', async () => {
    const order: string[] = [];
    const store = new SnapshotStore();
    const llm = new InspectingLLM(order, store);
    const agent = new Agent({ llm, maxTurns: 1 });
    agent.enableStepAutoSave('session-1', store);

    const outcome = await agent.onCallDetailed('do work', [], [], undefined, {
      inputReceipt: receipt,
      acknowledgeInputReceipt: async (identity) => {
        order.push('ack');
        expect(identity).toEqual(receipt);
        const messages = store.snapshots.at(-1)?.runtime.context?.messages || [];
        expect(messages.some((message) => message.inputReceipt?.commandId === receipt.commandId)).toBe(false);
        expect(store.snapshots.at(-1)?.stagedInputReceipts).toEqual([{ receipt, text: 'do work', images: [], activations: [] }]);
      },
    });

    expect(outcome.status).toBe('completed');
    expect(order).toEqual(['ack', 'llm']);
    expect(llm.messagesAtCall?.filter(message => message.role === 'user').map(message => message.content)).toEqual(['do work']);
    expect(llm.snapshotAtCall?.runtime.context?.messages.some((message) => message.inputReceipt?.commandId === receipt.commandId)).toBe(true);
    expect(llm.snapshotAtCall?.stagedInputReceipts).toBeUndefined();
  });

  it('does not acknowledge or call the model if the receipt snapshot cannot be saved', async () => {
    const store = new SnapshotStore();
    store.fail = true;
    let acked = false;
    let modelCalls = 0;
    const llm: LLMClient = { async chat() { modelCalls++; return { content: 'unexpected' }; } };
    const agent = new Agent({ llm, maxTurns: 1 });
    agent.enableStepAutoSave('session-1', store);

    await expect(agent.onCallDetailed('do work', [], [], undefined, {
      inputReceipt: receipt,
      acknowledgeInputReceipt: async () => { acked = true; },
    })).rejects.toThrow('disk unavailable');
    expect(acked).toBe(false);
    expect(modelCalls).toBe(0);
  });

  it('keeps ordinary calls on the existing path without requiring receipt configuration', async () => {
    let modelCalls = 0;
    const llm: LLMClient = { async chat() { modelCalls++; return { content: 'done' }; } };
    const agent = new Agent({ llm, maxTurns: 1 });
    await agent.onCallDetailed('ordinary input');
    expect(modelCalls).toBe(1);
    expect(agent.getContext().getAll()[0]?.inputReceipt).toBeUndefined();
  });

  it('does not publish or run a confirmed command twice under a fresh leaseId', async () => {
    const store = new SnapshotStore();
    const order: string[] = [];
    const agent = new Agent({ llm: new InspectingLLM(order, store), maxTurns: 1 });
    agent.enableStepAutoSave('session-1', store);
    const first = await agent.onCallDetailed('do work', undefined, undefined, undefined, {
      inputReceipt: receipt,
      acknowledgeInputReceipt: async () => { order.push('ack'); },
    });
    expect(first.status).toBe('completed');

    const restored = new Agent({ llm: new InspectingLLM(order, store), maxTurns: 1 });
    await restored.restoreSessionSnapshot(store.snapshots.at(-1)!);
    restored.enableStepAutoSave('session-1', store);
    await expect(restored.onCallDetailed('do work', undefined, undefined, undefined, {
      inputReceipt: { ...receipt, leaseId: 'lease-reclaimed' },
      acknowledgeInputReceipt: async () => { order.push('duplicate-ack'); },
    })).rejects.toThrow('already been published');
    expect(order.filter(event => event === 'llm')).toHaveLength(1);
    expect(restored.getContext().getAll().filter(message => message.inputReceipt?.commandId === receipt.commandId)).toHaveLength(1);
  });
});

describe('plain-turn pre-execution persistence', () => {
  it('persists the user message before the first model call of the turn', async () => {
    // 复现锚：新会话首轮、首个 step（模型调用 + 工具执行）尚未完成时，
    // 磁盘快照必须已含本轮用户输入——否则只读磁盘的消费方（会话引用、
    // 崩溃恢复）在长首 step 窗口内读到空记录。观察点放在模型调用时刻：
    // 那时 step 保存尚未触发，快照只能来自 callUserInput 的预保存边界。
    const store = new SnapshotStore();
    let snapshotAtCall: AgentSessionSnapshot | undefined;
    const llm: LLMClient = {
      async chat() {
        snapshotAtCall = store.snapshots.at(-1);
        return { content: 'done' };
      },
    };
    const agent = new Agent({ llm, maxTurns: 1 });
    agent.enableStepAutoSave('session-1', store);

    await agent.onCallDetailed('plain turn input');

    const messages = snapshotAtCall?.runtime.context?.messages || [];
    expect(messages.some((message) => message.role === 'user' && message.content === 'plain turn input')).toBe(true);
  });

  it('does not block the turn when the pre-execution save fails', async () => {
    // 与 durable receipt 边界不同：普通输入的预保存失败不阻断本轮执行，
    // step 保存与 call-finish 保存仍然兜底。
    const store = new SnapshotStore();
    store.fail = true;
    let modelCalls = 0;
    const llm: LLMClient = { async chat() { modelCalls++; return { content: 'done' }; } };
    const agent = new Agent({ llm, maxTurns: 1 });
    agent.enableStepAutoSave('session-1', store);

    await agent.onCallDetailed('plain turn input');
    expect(modelCalls).toBe(1);
  });

  it('skips the pre-execution save when no session store is enabled', async () => {
    // 无 stepAutoSave 的调用方（无会话存储的 plain agent）行为不变。
    let modelCalls = 0;
    const llm: LLMClient = { async chat() { modelCalls++; return { content: 'done' }; } };
    const agent = new Agent({ llm, maxTurns: 1 });

    await agent.onCallDetailed('plain turn input');
    expect(modelCalls).toBe(1);
  });
});
