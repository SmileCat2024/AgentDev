/**
 * WO-28 / D-12：ThreadHost `turnKind:'resume'` 输入语义。
 *
 * 覆盖：
 * - resume 输入只记 `input.consumed`，不提交 `input:<id>` 消息块（旧 Agent 对
 *   kind:'resume' 不追加消息，模型重试请求保持原对话上下文，不含空 user 消息）；
 * - 后续模型请求与正常输入轮不出现空 user / 合成消息；
 * - 恢复路径 `repairConsumedInputContributions` 跳过 resume 已消费输入，不补空块；
 * - 对照：普通 user 输入仍照常落块。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  assembleThreadHost,
  openJsonlThreadStore,
  type AgentFeature,
  type Message,
  type ThreadEventStore,
} from '../../src/index.js';
import { threadCreated } from './helpers.js';
import { RecordingLLM, finalStep } from './wo08-helpers.js';

const roots: string[] = [];

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-wo28-'));
  roots.push(root);
  return root;
}

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function createThread(store: ThreadEventStore, threadId: string): Promise<void> {
  const result = await store.commit(
    threadCreated({
      threadId,
      expectedPosition: 1,
      idempotencyKey: `create-${threadId}`,
      eventId: `create-event-${threadId}`,
      cause: 'wo28-create',
      initialSessionId: 's0',
      generation: 1,
    }),
  );
  if (result.status !== 'committed') {
    throw new Error(`thread create failed: ${result.status}`);
  }
}

class StatefulCompanionFeature implements AgentFeature {
  readonly name = 'wo28-state';
  readonly description = 'WO-28 stateful companion test feature';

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

function hostConfig(root: string) {
  return { name: 'wo28-host', workspaceDir: root, projectRoot: root };
}

function messageShape(messages: readonly Message[]): Array<[string, string]> {
  return messages.map((message) => [message.role, message.content]);
}

describe('WO-28 ThreadHost turnKind:resume input', () => {
  it('resume 输入只记 input.consumed、不落消息块，模型请求与恢复后都不出现空 user 消息', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'wo28-resume-input';
    await createThread(store, threadId);

    const llm = new RecordingLLM([
      finalStep('first reply'),
      finalStep('resumed reply'),
      finalStep('next reply'),
    ]);
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new StatefulCompanionFeature()],
      llm,
      config: hostConfig(root),
    });

    const accepted = await host.acceptInput('hello', { inputId: 'u1' });
    expect(accepted.status).toBe('accepted');
    const first = await host.runInput('u1');
    expect(first.status, JSON.stringify(first.error)).toBe('completed');
    expect(first.response).toBe('first reply');

    const resumeAccepted = await host.acceptInput('', {
      inputId: 'r1',
      turnKind: 'resume',
      metadata: {
        rootInputId: 'u1',
        resumedFromInputId: 'u1',
        retryAttempt: 1,
        source: 'api-retry',
      },
    });
    expect(resumeAccepted.status).toBe('accepted');
    const resumed = await host.runInput('r1');
    expect(resumed.status, JSON.stringify(resumed.error)).toBe('completed');
    expect(resumed.response).toBe('resumed reply');

    // 续作请求携带原对话上下文（user + assistant），不追加空 user 或合成提示。
    expect(messageShape(llm.requests[1]!.messages)).toEqual([
      ['user', 'hello'],
      ['assistant', 'first reply'],
    ]);

    // 账本：resume 有 input.consumed，没有 input:r1 消息块。
    let prefix = await store.readCommittedPrefix(threadId);
    expect(
      prefix.some(
        (fact) => fact.kind === 'input.consumed'
          && (fact.payload as { inputId?: string }).inputId === 'r1',
      ),
    ).toBe(true);
    expect(
      prefix.some(
        (fact) => fact.kind === 'block.committed'
          && (fact.payload as { blockId?: string }).blockId === 'input:r1',
      ),
    ).toBe(false);

    // 下一轮普通输入仍照常落块（特判只对 resume），且 triggers repair 路径：
    // 恢复不得为已消费的 resume 输入补出空 user 块。
    const next = await host.acceptInput('next question', { inputId: 'u2' });
    expect(next.status).toBe('accepted');
    const after = await host.runInput('u2');
    expect(after.status, JSON.stringify(after.error)).toBe('completed');
    expect(messageShape(llm.requests[2]!.messages)).toEqual([
      ['user', 'hello'],
      ['assistant', 'first reply'],
      ['assistant', 'resumed reply'],
      ['user', 'next question'],
    ]);
    prefix = await store.readCommittedPrefix(threadId);
    expect(
      prefix.some(
        (fact) => fact.kind === 'block.committed'
          && (fact.payload as { blockId?: string }).blockId === 'input:u2',
      ),
    ).toBe(true);
    expect(
      prefix.some(
        (fact) => fact.kind === 'block.committed'
          && (fact.payload as { blockId?: string }).blockId === 'input:r1',
      ),
    ).toBe(false);
  });
});
