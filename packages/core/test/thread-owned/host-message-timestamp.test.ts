/**
 * ThreadHost 消息块发生时刻持久化回归（FD-008b / G-02 根因）。
 *
 * 覆盖：
 * - 块提交时把发生时刻写入不可变块消息正文 message.timestamp（旧版 enriched
 *   timestamp 在 Thread-Owned 账本里的落点）：user / assistant / tool 块都带；
 * - 时间来自宿主注入时钟（now），同一账号本内按提交时刻固定、重启读回不变，
 *   不是读时现造；
 * - 发往模型的请求消息保持旧版 wire Message 形状，不携带展示用 timestamp
 *   （与旧版「消息本身不携带时间，enriched 侧是权威」一致）。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  assembleThreadHost,
  compileSessionMessages,
  createTool,
  openJsonlThreadStore,
  projectContextBlocks,
  type AgentFeature,
  type ThreadEventStore,
} from '../../src/index.js';
import { createThread, finalStep, RecordingLLM, toolCallStep } from './wo08-helpers.js';

const roots: string[] = [];
const FIXED_NOW = 1767062400000;

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-host-timestamp-'));
  roots.push(root);
  return root;
}

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

class TimestampCompanionFeature implements AgentFeature {
  readonly name = 'wo-ts-state';
  readonly description = 'message timestamp host probe feature';
  static hooks = {};

  getPackageInfo() {
    return null;
  }

  captureState(): unknown {
    return {};
  }

  restoreState(): void {
    // 无业务状态，仅用于提供连续 Feature State View。
  }

  getTools() {
    return [
      createTool({
        name: 'ts_tool',
        description: 'timestamp probe tool',
        parameters: { type: 'object', properties: {} },
        execute: async () => ({ ok: true }),
      }),
    ];
  }
}

function hostConfig(root: string) {
  return { name: 'wo-ts-host', workspaceDir: root, projectRoot: root };
}

describe('ThreadHost block message timestamp', () => {
  it('persists occurrence timestamp on committed blocks and strips it from model requests', async () => {
    const root = await freshRoot();
    const store: ThreadEventStore = openJsonlThreadStore({ rootDir: root });
    const threadId = 'wo-ts-thread';
    await createThread(store, { threadId });

    const llm = new RecordingLLM([
      toolCallStep([{ id: 'call-ts', name: 'ts_tool', arguments: {} }]),
      finalStep('timestamp done'),
    ]);
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new TimestampCompanionFeature()],
      llm,
      config: hostConfig(root),
      now: () => FIXED_NOW,
    });
    try {
      const outcome = await host.runCall('hello');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.response).toBe('timestamp done');

      const ledger = await store.readCommittedPrefix(threadId);
      const blocks = projectContextBlocks(ledger).blocks;
      const roles = blocks.map((block) => block.message.role);
      expect(roles).toContain('user');
      expect(roles).toContain('assistant');
      expect(roles).toContain('tool');
      for (const block of blocks) {
        expect(block.message.timestamp, `block ${block.blockId}`).toBe(FIXED_NOW);
      }

      // 模型请求 wire 形状不含展示用时间锚（旧版 wire Message 口径）。
      expect(llm.requests.length).toBe(2);
      for (const request of llm.requests) {
        for (const message of request.messages) {
          expect(Object.prototype.hasOwnProperty.call(message, 'timestamp')).toBe(false);
        }
      }

      // 账本编译读取面保留块正文的时间锚；新宿主读回同一账本值不变（持久化事实）。
      const compiled = compileSessionMessages(ledger, 's0', ledger.length);
      expect(compiled.length).toBe(blocks.length);
      for (const message of compiled) {
        expect(message.timestamp).toBe(FIXED_NOW);
      }
      const reopened = openJsonlThreadStore({ rootDir: root });
      const reopenedBlocks = projectContextBlocks(await reopened.readCommittedPrefix(threadId)).blocks;
      expect(reopenedBlocks.length).toBe(blocks.length);
      for (const block of reopenedBlocks) {
        expect(block.message.timestamp).toBe(FIXED_NOW);
      }
    } finally {
      await host.dispose();
    }
  });
});
