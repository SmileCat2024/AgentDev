/**
 * WO-24：ThreadHost 用户输入 metadata.images 的落块与恢复。
 *
 * 覆盖：
 * - pending（input.accepted metadata）与 options metadata 两条来源均把合法 images
 *   写入 `input:<inputId>` 用户块，并进入模型请求/transcript；
 * - 仅保留 path / mediaType / source 白名单字段，非法项与非法 metadata 被忽略；
 * - 无图输入块与既有形状完全一致（不写 images 键）；
 * - repairConsumedInputContributions 从 accepted.metadata.images 恢复图片。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  assembleThreadHost,
  compileSessionMessages,
  openJsonlThreadStore,
  projectContextBlocks,
  projectSessionSurface,
  type AgentFeature,
  type BlockImage,
  type LLMResponse,
  type Message,
  type ThreadEventStore,
} from '../../src/index.js';
import { inputAccepted, inputConsumed, threadCreated } from './helpers.js';
import { RecordingLLM, finalStep, meta } from './wo08-helpers.js';

const roots: string[] = [];

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-wo24-'));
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
      cause: 'wo24-create',
      initialSessionId: 's0',
      generation: 1,
    }),
  );
  if (result.status !== 'committed') {
    throw new Error(`thread create failed: ${result.status}`);
  }
}

class StatefulCompanionFeature implements AgentFeature {
  readonly name = 'wo24-state';
  readonly description = 'WO-24 stateful companion test feature';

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
  return { name: 'wo24-host', workspaceDir: root, projectRoot: root };
}

function userMessage(messages: readonly Message[], content: string): Message | undefined {
  return messages.find((message) => message.role === 'user' && message.content === content);
}

const IMAGES: readonly BlockImage[] = [
  { path: 'images/opt.png', mediaType: 'image/png', source: 'image-library' },
];

describe('WO-24 ThreadHost input metadata images', () => {
  it('commits legal images from pending input metadata into the user block and model transcript', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'wo24-pending-images';
    await createThread(store, threadId);

    const llm = new RecordingLLM([finalStep('image seen')]);
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new StatefulCompanionFeature()],
      llm,
      config: hostConfig(root),
    });

    try {
      const accepted = await host.acceptInput('describe this image', {
        inputId: 'img-1',
        metadata: {
          images: [
            {
              path: 'images/a.png',
              mediaType: 'image/png',
              source: 'image-library',
              extra: 'must-not-leak',
              base64: 'must-not-leak',
            },
            { path: '', mediaType: 'image/png' },
            { mediaType: 'image/png' },
            'not-an-object',
            null,
            { path: 'images/b.jpg', mediaType: 123, source: '' },
          ],
        },
      });
      expect(accepted.status).toBe('accepted');

      const outcome = await host.runInput('img-1');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      expect(outcome.response).toBe('image seen');

      const expectedImages = [
        { path: 'images/a.png', mediaType: 'image/png', source: 'image-library' },
        { path: 'images/b.jpg' },
      ];
      expect(userMessage(llm.requests[0]!.messages, 'describe this image')).toEqual({
        role: 'user',
        content: 'describe this image',
        images: expectedImages,
        source: 'thread',
        sourceRef: 'img-1',
      });

      const ledger = await store.readCommittedPrefix(threadId);
      const inputBlock = projectContextBlocks(ledger).blocks.find(
        (block) => block.blockId === 'input:img-1',
      );
      expect(inputBlock?.message).toEqual({
        role: 'user',
        content: 'describe this image',
        images: expectedImages,
        source: 'thread',
        sourceRef: 'img-1',
        timestamp: expect.any(Number),
      });
      const surfaceMessage = projectSessionSurface(ledger, { sessionId: 's0' }).entries.find(
        (entry) => entry.message.role === 'user' && entry.message.content === 'describe this image',
      )?.message;
      expect(surfaceMessage).toEqual(inputBlock?.message);
      expect(userMessage(compileSessionMessages(ledger, 's0', ledger.length), 'describe this image'))
        .toEqual(inputBlock?.message);
      expect(userMessage(host.getMessages(), 'describe this image')).toEqual({
        role: 'user',
        content: 'describe this image',
        images: expectedImages,
        source: 'thread',
        sourceRef: 'img-1',
      });
    } finally {
      await host.dispose();
    }
  });

  it('reads images from run options metadata while keeping no-image input behavior unchanged', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'wo24-options-images';
    await createThread(store, threadId);

    const llm = new RecordingLLM([finalStep('plain answer'), finalStep('image answer')]);
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new StatefulCompanionFeature()],
      llm,
      config: hostConfig(root),
    });

    try {
      const plain = await host.runCall('plain input', { inputId: 'plain-1' });
      expect(plain.status, JSON.stringify(plain.error)).toBe('completed');
      expect(userMessage(llm.requests[0]!.messages, 'plain input')).toEqual({
        role: 'user',
        content: 'plain input',
        source: 'thread',
        sourceRef: 'plain-1',
      });
      const plainLedger = await store.readCommittedPrefix(threadId);
      expect(
        projectContextBlocks(plainLedger).blocks.find((block) => block.blockId === 'input:plain-1')
          ?.message,
      ).toEqual({
        role: 'user',
        content: 'plain input',
        source: 'thread',
        sourceRef: 'plain-1',
        timestamp: expect.any(Number),
      });

      const accepted = await host.acceptInput('look with options', { inputId: 'opt-1' });
      expect(accepted.status).toBe('accepted');
      const optionOutcome = await host.runInput('opt-1', {
        metadata: {
          images: [
            {
              path: 'images/opt.png',
              mediaType: 'image/png',
              source: 'image-library',
              arbitrary: { nested: true },
            },
          ],
        },
      });
      expect(optionOutcome.status, JSON.stringify(optionOutcome.error)).toBe('completed');
      expect(optionOutcome.response).toBe('image answer');
      expect(userMessage(llm.requests[1]!.messages, 'look with options')).toEqual({
        role: 'user',
        content: 'look with options',
        images: IMAGES,
        source: 'thread',
        sourceRef: 'opt-1',
      });

      const ledger = await store.readCommittedPrefix(threadId);
      const userMessages = compileSessionMessages(ledger, 's0', ledger.length).filter(
        (message) => message.role === 'user',
      );
      expect(userMessages).toEqual([
        {
          role: 'user',
          content: 'plain input',
          source: 'thread',
          sourceRef: 'plain-1',
          timestamp: expect.any(Number),
        },
        {
          role: 'user',
          content: 'look with options',
          images: IMAGES,
          source: 'thread',
          sourceRef: 'opt-1',
          timestamp: expect.any(Number),
        },
      ]);
    } finally {
      await host.dispose();
    }
  });

  it('ignores invalid images metadata without altering no-image message shape', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'wo24-invalid-images';
    await createThread(store, threadId);

    const llm = new RecordingLLM([finalStep('no images'), finalStep('still no images')]);
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new StatefulCompanionFeature()],
      llm,
      config: hostConfig(root),
    });

    try {
      const notArray = await host.runCall('not array images', {
        inputId: 'bad-1',
        metadata: { images: { path: 'images/a.png', mediaType: 'image/png' } },
      });
      expect(notArray.status, JSON.stringify(notArray.error)).toBe('completed');
      expect(userMessage(llm.requests[0]!.messages, 'not array images')).toEqual({
        role: 'user',
        content: 'not array images',
        source: 'thread',
        sourceRef: 'bad-1',
      });

      const invalidEntries = await host.runCall('invalid entries', {
        inputId: 'bad-2',
        metadata: {
          images: [
            { path: '', mediaType: 'image/png' },
            { path: 42, mediaType: 'image/png' },
            { mediaType: 'image/png' },
            null,
            'images/a.png',
            [],
          ],
        },
      });
      expect(invalidEntries.status, JSON.stringify(invalidEntries.error)).toBe('completed');
      expect(userMessage(llm.requests[1]!.messages, 'invalid entries')).toEqual({
        role: 'user',
        content: 'invalid entries',
        source: 'thread',
        sourceRef: 'bad-2',
      });

      const ledger = await store.readCommittedPrefix(threadId);
      for (const blockId of ['input:bad-1', 'input:bad-2']) {
        const block = projectContextBlocks(ledger).blocks.find((entry) => entry.blockId === blockId);
        expect(block?.message).toEqual({
          role: 'user',
          content: blockId === 'input:bad-1' ? 'not array images' : 'invalid entries',
          source: 'thread',
          sourceRef: blockId === 'input:bad-1' ? 'bad-1' : 'bad-2',
          timestamp: expect.any(Number),
        });
        expect('images' in (block?.message ?? {})).toBe(false);
      }
    } finally {
      await host.dispose();
    }
  });

  it('repairs a consumed input from accepted.metadata.images without losing images', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const threadId = 'wo24-repair-images';
    await createThread(store, threadId);

    expect(
      (
        await store.commit(
          inputAccepted({
            threadId,
            expectedPosition: 2,
            expectedGeneration: 1,
            ...meta('repair-accept'),
            inputId: 'reverse-1',
            text: 'reverse consumed image body',
            metadata: {
              images: [
                {
                  path: 'images/repair.png',
                  mediaType: 'image/png',
                  source: 'image-library',
                  extra: 'drop-me',
                },
                { path: 'images/repair-2.webp', mediaType: 'image/webp' },
                { mediaType: 'image/png' },
              ],
            },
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
            inputId: 'reverse-1',
            sessionId: 's0',
          }),
        )
      ).status,
    ).toBe('committed');

    const expectedImages: readonly BlockImage[] = [
      { path: 'images/repair.png', mediaType: 'image/png', source: 'image-library' },
      { path: 'images/repair-2.webp', mediaType: 'image/webp' },
    ];
    const llm = new RecordingLLM([finalStep('after repair')]);
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new StatefulCompanionFeature()],
      llm,
      config: hostConfig(root),
    });

    try {
      const afterAssembly = await store.readCommittedPrefix(threadId);
      const repairedBlock = projectContextBlocks(afterAssembly).blocks.find(
        (block) => block.blockId === 'input:reverse-1',
      );
      expect(repairedBlock?.message).toEqual({
        role: 'user',
        content: 'reverse consumed image body',
        images: expectedImages,
        source: 'thread',
        sourceRef: 'reverse-1',
        timestamp: expect.any(Number),
      });
      expect(
        projectSessionSurface(afterAssembly, { sessionId: 's0' }).entries[0]?.message,
      ).toEqual(repairedBlock?.message);

      const next = await host.runCall('next input');
      expect(next.status, JSON.stringify(next.error)).toBe('completed');
      expect(userMessage(llm.requests[0]!.messages, 'reverse consumed image body')).toEqual({
        role: 'user',
        content: 'reverse consumed image body',
        images: expectedImages,
        source: 'thread',
        sourceRef: 'reverse-1',
      });
      expect(userMessage(llm.requests[0]!.messages, 'next input')).toEqual({
        role: 'user',
        content: 'next input',
        source: 'thread',
        sourceRef: expect.any(String),
      });
    } finally {
      await host.dispose();
    }
  });
});
