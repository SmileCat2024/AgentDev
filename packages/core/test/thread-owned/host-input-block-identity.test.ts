/**
 * ThreadHost 输入块身份戳契约回归（真实账本 / 真实宿主 / 确定性模型替身）。
 *
 * 覆盖：
 * - runCall / runInput 提交的 user 输入块（input:<inputId>）盖 source:"thread"
 *   与 sourceRef:inputId，与 WorkThread bridge 投递契约同一形状，供前端按命令
 *   ID 收敛乐观回显；账本块、Session surface 与模型请求编译结果一致携带该戳；
 * - reminder（role:"system"）块不盖用户身份戳，source 仍来自 metadata；
 * - repairConsumedInputContributions 补提交路径同样经 commitInputContribution
 *   盖戳，单一契约。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  assembleThreadHost,
  openJsonlThreadStore,
  projectContextBlocks,
  projectSessionSurface,
  type AgentFeature,
} from '../../src/index.js';
import { inputAccepted, inputConsumed } from './helpers.js';
import { RecordingLLM, createThread, finalStep, meta } from './wo08-helpers.js';

const roots: string[] = [];

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-input-block-identity-'));
  roots.push(root);
  return root;
}

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

class StatefulCompanionFeature implements AgentFeature {
  readonly name = 'input-block-identity-state';
  readonly description = 'stateful companion test feature for decision.recorded';

  getPackageInfo() {
    return null;
  }

  captureState(): unknown {
    return {};
  }

  restoreState(_snapshot: unknown): void {
    // 本回归不依赖业务状态恢复。
  }
}

describe('ThreadHost input block identity stamp', () => {
  it('stamps user input blocks with source:"thread" and sourceRef:inputId across runCall and runInput', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'host-input-identity-user';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const llm = new RecordingLLM([finalStep('first answer'), finalStep('second answer')]);
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new StatefulCompanionFeature()],
      llm,
      config: { name: 'host-input-identity' },
    });

    try {
      const first = await host.runCall('hello via runCall', { inputId: 'cmd-1' });
      expect(first.status, JSON.stringify(first.error)).toBe('completed');

      const accepted = await host.acceptInput('hello via runInput', { inputId: 'cmd-2' });
      expect(accepted.status).toBe('accepted');
      const second = await host.runInput('cmd-2');
      expect(second.status, JSON.stringify(second.error)).toBe('completed');

      const ledger = await store.readCommittedPrefix(threadId);
      const blocks = projectContextBlocks(ledger).blocks;
      for (const [inputId, content] of [
        ['cmd-1', 'hello via runCall'],
        ['cmd-2', 'hello via runInput'],
      ] as const) {
        const block = blocks.find((entry) => entry.blockId === `input:${inputId}`);
        expect(block?.message).toEqual({
          role: 'user',
          content,
          source: 'thread',
          sourceRef: inputId,
          timestamp: expect.any(Number),
        });
      }

      const surfaceUsers = projectSessionSurface(ledger, { sessionId: 's0' })
        .entries.filter((entry) => entry.message.role === 'user')
        .map((entry) => ({
          content: entry.message.content,
          source: entry.message.source,
          sourceRef: entry.message.sourceRef,
        }));
      expect(surfaceUsers).toEqual([
        { content: 'hello via runCall', source: 'thread', sourceRef: 'cmd-1' },
        { content: 'hello via runInput', source: 'thread', sourceRef: 'cmd-2' },
      ]);

      const requestUsers = llm.requests[1]!.messages.filter((message) => message.role === 'user');
      expect(requestUsers).toEqual([
        expect.objectContaining({ content: 'hello via runCall', source: 'thread', sourceRef: 'cmd-1' }),
        expect.objectContaining({ content: 'hello via runInput', source: 'thread', sourceRef: 'cmd-2' }),
      ]);
    } finally {
      await host.dispose();
    }
  });

  it('keeps reminder system blocks free of the user identity stamp', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'host-input-identity-reminder';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    const llm = new RecordingLLM([finalStep('reminder handled')]);
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new StatefulCompanionFeature()],
      llm,
      config: { name: 'host-input-identity' },
    });

    try {
      const accepted = await host.acceptInput('background task finished', {
        inputId: 'rem-1',
        turnKind: 'reminder',
        metadata: { source: 'shell' },
      });
      expect(accepted.status).toBe('accepted');
      const outcome = await host.runInput('rem-1');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');

      const ledger = await store.readCommittedPrefix(threadId);
      const block = projectContextBlocks(ledger).blocks.find(
        (entry) => entry.blockId === 'input:rem-1',
      );
      expect(block?.message).toEqual({
        role: 'system',
        source: 'shell',
        content: 'background task finished',
        timestamp: expect.any(Number),
      });
      expect('sourceRef' in (block?.message ?? {})).toBe(false);
      expect(block?.message.source).not.toBe('thread');
    } finally {
      await host.dispose();
    }
  });

  it('stamps repaired consumed input blocks through the same commit contract', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'host-input-identity-repair';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });

    expect(
      (
        await store.commit(
          inputAccepted({
            threadId,
            expectedPosition: 2,
            expectedGeneration: 1,
            ...meta('repair-accept'),
            inputId: 'repair-1',
            text: 'reverse consumed body',
          }),
        )
      ).status,
    ).toBe('committed');
    expect(
      (
        await store.commit(
          inputConsumed({
            threadId,
            expectedPosition: 3,
            expectedGeneration: 1,
            ...meta('repair-consume'),
            inputId: 'repair-1',
            sessionId: 's0',
          }),
        )
      ).status,
    ).toBe('committed');

    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new StatefulCompanionFeature()],
      llm: new RecordingLLM([finalStep('unused')]),
      config: { name: 'host-input-identity' },
    });

    try {
      const ledger = await store.readCommittedPrefix(threadId);
      const block = projectContextBlocks(ledger).blocks.find(
        (entry) => entry.blockId === 'input:repair-1',
      );
      expect(block?.message).toEqual({
        role: 'user',
        content: 'reverse consumed body',
        source: 'thread',
        sourceRef: 'repair-1',
        timestamp: expect.any(Number),
      });
    } finally {
      await host.dispose();
    }
  });
});
