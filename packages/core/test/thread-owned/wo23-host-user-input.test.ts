/**
 * WO-23：ThreadHost 宿主注入的用户交互通道（UserInputFeature）。
 *
 * 覆盖：
 * - ThreadHostOptions.requestUserInput 经 FeatureInitContext 注入后，
 *   ask_user_choice / getUserInput 工具与公开方法拿到 handler 返回；
 * - request 透传 initialValue 默认逻辑（nextDraftInput）与 timeout 默认值；
 * - 未注入时保持原 DebugHub 路径与原错误文本；
 * - handler 抛错 / 超时映射为工具失败；
 * - onDestroy 清理 handler。
 */

import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DebugHub,
  assembleThreadHost,
  openJsonlThreadStore,
  UserInputFeature,
  type AgentFeature,
  type LLMChatOptions,
  type LLMClient,
  type LLMResponse,
  type Message,
  type ThreadEventStore,
  type Tool,
  type UserInputRequest,
  type UserInputResponse,
} from '../../src/index.js';
import { threadCreated } from './helpers.js';

const roots: string[] = [];

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-wo23-'));
  roots.push(root);
  return root;
}

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

type ScriptStep = (messages: Message[], tools: Tool[]) => LLMResponse | Promise<LLMResponse>;

class ScriptedLLM implements LLMClient {
  readonly modelName = 'wo23-scripted-model';
  private readonly steps: ScriptStep[];

  constructor(steps: ScriptStep[]) {
    this.steps = [...steps];
  }

  async chat(_messages: Message[], _tools: Tool[], _options?: LLMChatOptions): Promise<LLMResponse> {
    const next = this.steps.shift();
    if (!next) throw new Error('ScriptedLLM exhausted: unexpected extra model request');
    return next(_messages, _tools);
  }
}

async function createThread(store: ThreadEventStore, threadId: string): Promise<void> {
  const result = await store.commit(
    threadCreated({
      threadId,
      expectedPosition: 1,
      idempotencyKey: `create-${threadId}`,
      eventId: `create-event-${threadId}`,
      cause: 'wo23-create',
      initialSessionId: 's0',
      generation: 1,
    }),
  );
  if (result.status !== 'committed') {
    throw new Error(`thread create failed: ${result.status}`);
  }
}

interface ToolMessageEnvelope {
  success: boolean;
  result?: unknown;
  error?: string;
}

function lastToolEnvelope(messages: Message[]): ToolMessageEnvelope {
  const toolMessage = messages.filter((message) => message.role === 'tool').at(-1);
  return JSON.parse(toolMessage?.content ?? '{}') as ToolMessageEnvelope;
}

/** 满足 decision.recorded 对连续 Feature 状态视图的契约要求。 */
class StatefulCompanionFeature implements AgentFeature {
  readonly name = 'wo23-state';
  readonly description = 'WO-23 stateful companion test feature';

  getPackageInfo() {
    return null;
  }

  captureState(): unknown {
    return {};
  }

  restoreState(_snapshot: unknown): void {
    // 测试不依赖状态恢复。
  }
}

const ASK_ARGS = {
  prompt: 'Pick one',
  questions: [
    {
      id: 'q1',
      question: 'Which color?',
      options: [
        { id: 'a', label: 'Red' },
        { id: 'b', label: 'Blue' },
      ],
    },
  ],
};

describe('WO-23 ThreadHost host-injected user input channel', () => {
  it('serves ask_user_choice through the injected handler with request and timeout defaults', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo23-choice';
    await createThread(store, threadId);

    const calls: Array<{ request: UserInputRequest; timeout?: number }> = [];
    const feature = new UserInputFeature({ timeout: 2500 });
    const llm = new ScriptedLLM([
      () => ({
        content: '',
        toolCalls: [{ id: 'call-ask', name: 'ask_user_choice', arguments: ASK_ARGS }],
        stopReason: 'tool_calls',
      }),
      (messages) => {
        const envelope = lastToolEnvelope(messages);
        expect(envelope.success).toBe(true);
        expect(JSON.parse(String(envelope.result))).toEqual({
          choices: [{ questionId: 'q1', optionId: 'b' }],
        });
        return { content: 'done', stopReason: 'stop' };
      },
    ]);

    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new StatefulCompanionFeature(), feature],
      llm,
      config: { name: 'wo23-host' },
      requestUserInput: async (request, timeout) => {
        calls.push({ request, timeout });
        return { kind: 'choices', choices: [{ questionId: 'q1', optionId: 'b' }] };
      },
    });

    try {
      const outcome = await host.runCall('ask me');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.response).toBe('done');
      expect(calls).toHaveLength(1);
      expect(calls[0]!.request.prompt).toBe('Pick one');
      expect(calls[0]!.request.questions).toHaveLength(1);
      expect(calls[0]!.request.initialValue).toBe('');
      expect(calls[0]!.timeout).toBe(2500);
    } finally {
      await host.dispose();
    }

    // onDestroy 清理 handler：释放后不再进入注入路径。
    await expect(feature.requestUserInputEvent({ prompt: 'after dispose' })).rejects.toThrow(/onInitiate/i);
    expect(calls).toHaveLength(1);
  });

  it('serves getUserInput with nextDraftInput default initialValue and explicit timeout', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo23-text';
    await createThread(store, threadId);

    const calls: Array<{ request: UserInputRequest; timeout?: number }> = [];
    const feature = new UserInputFeature({ timeout: 2500 });
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new StatefulCompanionFeature(), feature],
      llm: new ScriptedLLM([]),
      config: { name: 'wo23-host' },
      requestUserInput: async (request, timeout) => {
        calls.push({ request, timeout });
        return { kind: 'text', text: 'answer' } satisfies UserInputResponse;
      },
    });

    try {
      const userInput = host.getFeature<UserInputFeature>('user-input');
      expect(userInput).toBe(feature);
      feature.setNextDraftInput('draft-value');
      await expect(feature.getUserInput('enter text', 999)).resolves.toBe('answer');
      expect(calls[0]!.request).toMatchObject({ prompt: 'enter text', initialValue: 'draft-value' });
      expect(calls[0]!.timeout).toBe(999);

      // nextDraftInput 使用后清空。
      await expect(feature.getUserInput('again')).resolves.toBe('answer');
      expect(calls[1]!.request.initialValue).toBe('');
      expect(calls[1]!.timeout).toBe(2500);
    } finally {
      await host.dispose();
    }
  });

  it('rejects with an explicit error and never touches DebugHub when no handler is injected on ThreadHost', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo23-no-handler';
    await createThread(store, threadId);

    const explicitError = 'Interactive input is not available in this ThreadHost';
    const feature = new UserInputFeature();
    const llm = new ScriptedLLM([
      () => ({
        content: '',
        toolCalls: [{ id: 'call-ask', name: 'ask_user_choice', arguments: ASK_ARGS }],
        stopReason: 'tool_calls',
      }),
      (messages) => {
        const envelope = lastToolEnvelope(messages);
        expect(envelope.success).toBe(false);
        expect(envelope.error).toContain(explicitError);
        return { content: 'failed as expected', stopReason: 'stop' };
      },
    ]);

    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new StatefulCompanionFeature(), feature],
      llm,
      config: { name: 'wo23-host' },
    });

    const capabilitiesSpy = vi.spyOn(DebugHub.prototype, 'getCapabilities');
    const requestSpy = vi.spyOn(DebugHub.prototype, 'requestUserInputEvent');
    try {
      const outcome = await host.runCall('ask me');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.response).toBe('failed as expected');

      await expect(feature.requestUserInputEvent({ prompt: 'direct' })).rejects.toThrow(explicitError);
      await expect(feature.getUserInput('direct')).rejects.toThrow(explicitError);
      expect(capabilitiesSpy).not.toHaveBeenCalled();
      expect(requestSpy).not.toHaveBeenCalled();
    } finally {
      capabilitiesSpy.mockRestore();
      requestSpy.mockRestore();
      await host.dispose();
    }
  });

  it('keeps the original DebugHub path for FeatureInitContext without requestUserInput (old Agent path)', async () => {
    const feature = new UserInputFeature();
    await feature.onInitiate({
      agentId: 'legacy-agent',
      config: {} as any,
      logger: {} as any,
      getFeature: () => undefined,
      registerTool: () => {},
    } as any);

    await expect(feature.requestUserInputEvent({ prompt: 'legacy' })).rejects.toThrow(
      'Interactive input is not attached. Call withViewer() before requesting user input.',
    );
  });

  it('maps handler errors to tool failure', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo23-error';
    await createThread(store, threadId);

    const llm = new ScriptedLLM([
      () => ({
        content: '',
        toolCalls: [{ id: 'call-ask', name: 'ask_user_choice', arguments: ASK_ARGS }],
        stopReason: 'tool_calls',
      }),
      (messages) => {
        const envelope = lastToolEnvelope(messages);
        expect(envelope.success).toBe(false);
        expect(envelope.error).toContain('host handler exploded');
        return { content: 'handled', stopReason: 'stop' };
      },
    ]);

    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new StatefulCompanionFeature(), new UserInputFeature()],
      llm,
      config: { name: 'wo23-host' },
      requestUserInput: async () => {
        throw new Error('host handler exploded');
      },
    });

    try {
      const outcome = await host.runCall('ask me');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.response).toBe('handled');
    } finally {
      await host.dispose();
    }
  });

  it('maps handler timeout/cancel rejection to tool failure', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'thread-wo23-timeout';
    await createThread(store, threadId);

    const calls: Array<{ timeout?: number }> = [];
    const llm = new ScriptedLLM([
      () => ({
        content: '',
        toolCalls: [{ id: 'call-ask', name: 'ask_user_choice', arguments: ASK_ARGS }],
        stopReason: 'tool_calls',
      }),
      (messages) => {
        const envelope = lastToolEnvelope(messages);
        expect(envelope.success).toBe(false);
        expect(envelope.error).toContain('user input timed out');
        return { content: 'timed out', stopReason: 'stop' };
      },
    ]);

    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new StatefulCompanionFeature(), new UserInputFeature({ timeout: 20 })],
      llm,
      config: { name: 'wo23-host' },
      requestUserInput: (request, timeout) => {
        calls.push({ timeout });
        return new Promise<UserInputResponse>((_resolve, reject) => {
          setTimeout(() => {
            const error = new Error('user input timed out');
            error.name = 'AbortError';
            reject(error);
          }, timeout ?? 0);
        });
      },
    });

    try {
      const outcome = await host.runCall('ask me');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.response).toBe('timed out');
      expect(calls[0]!.timeout).toBe(20);
    } finally {
      await host.dispose();
    }
  });
});
