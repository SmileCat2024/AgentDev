/**
 * WO-07 官方运行包契约：@agentdevjs/image-reader-feature。
 *
 * 使用真实 read_image 工具读取临时 PNG，并验证受管快照与错误路径返回。
 */

import { afterEach, describe, expect, it } from 'vitest';
import { access, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ImageReaderFeature } from '@agentdevjs/image-reader-feature';
import {
  createOfficialHarness,
  lastToolMessage,
  parseToolMessage,
  scriptedLlm,
  toolThenFinal,
} from '../../../test/official/helpers.js';

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZQAAAABJRU5ErkJggg==';

const harnesses: Array<{ dispose(): Promise<void> }> = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.dispose();
  }
});

describe('official package: @agentdevjs/image-reader-feature', () => {
  it('reads a real PNG through host tool chain and injects a managed image snapshot', async () => {
    const harness = await createOfficialHarness({
      featureFactories: (root) => [
        new ImageReaderFeature({
          workspaceDir: root,
          storageDir: join(root, 'managed-images'),
        }),
      ],
      llm: scriptedLlm([
        ...toolThenFinal('read_image', { path: 'pixel.png' }, {
          callId: 'img-1',
          final: 'image read done',
          onToolResult: (messages) => {
            const message = lastToolMessage(messages);
            const envelope = parseToolMessage(message);
            expect(envelope.success).toBe(true);
            expect(String(envelope.result)).toContain('已读取图片文件');
            expect(message?.images?.[0]?.mediaType).toBe('image/png');
            expect(message?.images?.[0]?.path).toContain('managed-images');
          },
        }),
      ]),
    });
    harnesses.push(harness);
    await writeFile(join(harness.root, 'pixel.png'), Buffer.from(PNG_BASE64, 'base64'));

    const declaration = harness.host.getDeclaration();
    const imageReader = declaration.features.find(
      (feature) => feature.featureName === 'image-reader',
    );
    expect(imageReader).toMatchObject({
      packageName: '@agentdevjs/image-reader-feature',
      packageVersion: expect.any(String),
      stateful: false,
      tools: ['read_image'],
      templateNames: ['read-image'],
    });

    const outcome = await harness.host.runCall('read image');
    expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
    expect(outcome.response).toBe('image read done');
    const toolMessage = harness.host
      .getMessages()
      .find((message) => message.role === 'tool');
    expect(toolMessage?.images?.[0]?.path).toBeDefined();
    await expect(access(toolMessage!.images![0]!.path!)).resolves.toBeUndefined();
  });

  it('returns explicit tool text when the image file is missing or unsupported', async () => {
    const harness = await createOfficialHarness({
      featureFactories: (root) => [
        new ImageReaderFeature({
          workspaceDir: root,
          storageDir: join(root, 'managed-images'),
        }),
      ],
      llm: scriptedLlm([
        () => ({
          content: '',
          toolCalls: [{ id: 'img-missing', name: 'read_image', arguments: { path: 'missing.png' } }],
          stopReason: 'tool_calls',
        }),
        (messages) => {
          const envelope = parseToolMessage(lastToolMessage(messages));
          expect(String(envelope.result)).toContain('文件不存在');
          return { content: 'missing handled', stopReason: 'stop' };
        },
      ]),
    });
    harnesses.push(harness);
    const outcome = await harness.host.runCall('read missing');
    expect(outcome.status).toBe('completed');
    expect(outcome.response).toBe('missing handled');
  });
});
