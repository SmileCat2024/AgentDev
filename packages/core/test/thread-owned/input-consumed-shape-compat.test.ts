/**
 * input.consumed 存储形状兼容（be18e81 可单独回滚）：
 * - 旧账本（2 键：inputId、sessionId）可读、可校验、可投影；
 * - 新账本（3 键：带 consumedByInputId）可读、可投影，写侧保持新形状；
 * - 其它键形状（缺键 / 多余键）仍按 corrupted_ledger 显式拒绝。
 */

import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  openJsonlThreadStore,
  type EventEnvelope,
  type ThreadEventCommitRequest,
} from '../../src/core/thread-owned/index.js';
import { createFileStoreTestSupport } from './file-store-test-support.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-input-consumed-shape-'));
  roots.push(root);
  return root;
}

interface RawFactInput {
  readonly threadId: string;
  readonly position: number;
  readonly kind: string;
  readonly payload: Record<string, unknown>;
}

/** 直接落盘一条 JSONL 事实，模拟由其它版本代码写出的既有账本。 */
function rawFactLine(input: RawFactInput): string {
  return JSON.stringify({
    threadId: input.threadId,
    position: input.position,
    eventId: `e-${input.position}`,
    idempotencyKey: `k-${input.position}`,
    cause: 'test',
    kind: input.kind,
    payload: input.payload,
  });
}

async function writeRawLedger(rootDir: string, threadId: string, facts: readonly RawFactInput[]): Promise<void> {
  const support = createFileStoreTestSupport(rootDir);
  await support.writeRootMarker(support.rootMarkerContent());
  await support.writeEventLogText(threadId, `${facts.map(rawFactLine).join('\n')}\n`);
}

describe('input.consumed stored payload shape compatibility', () => {
  it('旧形状（2 键）账本可读、可校验、可投影', async () => {
    const root = await freshRoot();
    const threadId = 'shape-old';
    await writeRawLedger(root, threadId, [
      {
        threadId,
        position: 1,
        kind: 'thread.created',
        payload: { initialSessionId: 's0', generation: 1 },
      },
      {
        threadId,
        position: 2,
        kind: 'input.accepted',
        payload: { inputId: 'u-old', text: '旧账本输入' },
      },
      {
        threadId,
        position: 3,
        kind: 'input.consumed',
        payload: { inputId: 'u-old', sessionId: 's0' },
      },
    ]);

    const store = openJsonlThreadStore({ rootDir: root });
    const prefix = await store.readCommittedPrefix(threadId);
    expect(prefix).toHaveLength(3);
    expect(prefix[2]!.kind).toBe('input.consumed');
    expect(prefix[2]!.payload).toEqual({ inputId: 'u-old', sessionId: 's0' });

    const projection = await store.readProjection(threadId);
    expect(projection.pendingInputIds).toEqual([]);
    expect(projection.through).toBe(3);

    // 重开实例（强制从磁盘重读）仍可读。
    const reopened = openJsonlThreadStore({ rootDir: root });
    expect(await reopened.readCommittedPrefix(threadId)).toEqual(prefix);
    expect((await reopened.readProjection(threadId)).pendingInputIds).toEqual([]);
  });

  it('新形状（3 键）账本可读、可投影，写侧保留 consumedByInputId', async () => {
    const root = await freshRoot();
    const threadId = 'shape-new';
    await writeRawLedger(root, threadId, [
      {
        threadId,
        position: 1,
        kind: 'thread.created',
        payload: { initialSessionId: 's0', generation: 1 },
      },
      {
        threadId,
        position: 2,
        kind: 'input.accepted',
        payload: { inputId: 'u-main', text: '主输入' },
      },
      {
        threadId,
        position: 3,
        kind: 'input.accepted',
        payload: { inputId: 'u-injected', text: '步边界注入' },
      },
      {
        threadId,
        position: 4,
        kind: 'input.consumed',
        payload: { inputId: 'u-injected', sessionId: 's0', consumedByInputId: 'u-main' },
      },
    ]);

    const store = openJsonlThreadStore({ rootDir: root });
    const prefix = await store.readCommittedPrefix(threadId);
    expect(prefix).toHaveLength(4);
    expect(prefix[3]!.payload).toEqual({
      inputId: 'u-injected',
      sessionId: 's0',
      consumedByInputId: 'u-main',
    });
    expect((await store.readProjection(threadId)).pendingInputIds).toEqual(['u-main']);

    // 写侧继续产出新形状：提交的 input.consumed 落在日志里仍带 consumedByInputId。
    const consumeMain: ThreadEventCommitRequest = {
      threadId,
      expectedPosition: 6,
      idempotencyKey: 'k-consume-main',
      eventId: 'e-consume-main',
      cause: 'consume',
      kind: 'input.consumed',
      payload: {
        inputId: 'u-injected-2',
        sessionId: 's0',
        consumedByInputId: 'u-main',
      },
    } as unknown as ThreadEventCommitRequest;
    const accepted: ThreadEventCommitRequest = {
      threadId,
      expectedPosition: 5,
      idempotencyKey: 'k-accept-injected-2',
      eventId: 'e-accept-injected-2',
      cause: 'input',
      kind: 'input.accepted',
      payload: { inputId: 'u-injected-2', text: '第二条步边界注入' },
    } as unknown as ThreadEventCommitRequest;
    const acceptedResult = await store.commit(accepted);
    expect(acceptedResult.status).toBe('committed');
    const committedResult = await store.commit(consumeMain);
    expect(committedResult.status).toBe('committed');
    if (committedResult.status !== 'committed') throw new Error('unreachable');
    expect(committedResult.fact.payload).toEqual({
      inputId: 'u-injected-2',
      sessionId: 's0',
      consumedByInputId: 'u-main',
    });

    const storedLines = (await createFileStoreTestSupport(root).readEventLines(threadId))
      .map((line) => JSON.parse(line) as EventEnvelope);
    expect(storedLines).toHaveLength(6);
    expect(storedLines[5]!.kind).toBe('input.consumed');
    expect(storedLines[5]!.payload).toEqual({
      inputId: 'u-injected-2',
      sessionId: 's0',
      consumedByInputId: 'u-main',
    });
    const reopened = openJsonlThreadStore({ rootDir: root });
    expect((await reopened.readProjection(threadId)).pendingInputIds).toEqual(['u-main']);
  });

  it('非法键形状（缺键 / 多余键）仍拒绝为 corrupted_ledger', async () => {
    const cases: readonly { readonly name: string; readonly payload: Record<string, unknown> }[] = [
      { name: '缺少 sessionId', payload: { inputId: 'u-bad' } },
      {
        name: '多余字段',
        payload: { inputId: 'u-bad', sessionId: 's0', consumedByInputId: 'u-main', extra: 1 },
      },
    ];
    for (const shapeCase of cases) {
      const root = await freshRoot();
      const threadId = `shape-invalid-${shapeCase.name}`;
      await writeRawLedger(root, threadId, [
        {
          threadId,
          position: 1,
          kind: 'thread.created',
          payload: { initialSessionId: 's0', generation: 1 },
        },
        {
          threadId,
          position: 2,
          kind: 'input.accepted',
          payload: { inputId: 'u-bad', text: '坏形状' },
        },
        {
          threadId,
          position: 3,
          kind: 'input.consumed',
          payload: shapeCase.payload,
        },
      ]);
      const store = openJsonlThreadStore({ rootDir: root });
      await expect(store.readCommittedPrefix(threadId)).rejects.toMatchObject({
        name: 'ThreadOwnedStoreError',
        code: 'corrupted_ledger',
        reason: 'invalid_event',
      });
    }
  });
});
