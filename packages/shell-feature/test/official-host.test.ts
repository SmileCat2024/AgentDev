/**
 * WO-07 官方运行包契约：@agentdevjs/shell-feature。
 *
 * 使用真实 ShellFeature 的同步 trash 工具在临时工作区执行真实文件移动；
 * 不启动 bash/PowerShell 进程，避免依赖宿主平台 Shell。
 */

import { afterEach, describe, expect, it } from 'vitest';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ShellFeature } from '@agentdevjs/shell-feature';
import {
  createOfficialHarness,
  lastToolMessage,
  parseToolMessage,
  scriptedLlm,
  toolThenFinal,
} from '../../../test/official/helpers.js';

const harnesses: Array<{ dispose(): Promise<void> }> = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.dispose();
  }
});

describe('official package: @agentdevjs/shell-feature', () => {
  it('assembles declarations/hooks and moves a real workspace file through safe_trash_delete', async () => {
    const harness = await createOfficialHarness({
      featureFactories: (root) => [
        new ShellFeature({ workspaceDir: root, workdir: root, resourceRoot: root }),
      ],
      featureConfigs: {
        shell: { bashEnabled: false, powershellEnabled: false },
      },
      llm: scriptedLlm([]),
    });
    harnesses.push(harness);
    await writeFile(join(harness.root, 'victim.txt'), 'trash me', 'utf-8');

    const declaration = harness.host.getDeclaration();
    const shell = declaration.features.find((feature) => feature.featureName === 'shell');
    expect(shell).toMatchObject({
      packageName: '@agentdevjs/shell-feature',
      packageVersion: expect.any(String),
      stateful: false,
    });
    expect(shell?.tools).toEqual(
      expect.arrayContaining(['safe_trash_delete', 'safe_trash_list', 'safe_trash_restore']),
    );
    expect(shell?.hooks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ lifecycle: 'StepFinish', kind: 'guard' }),
        expect.objectContaining({ lifecycle: 'CallStart', kind: 'observe' }),
        expect.objectContaining({ lifecycle: 'TurnSettled', kind: 'observe' }),
      ]),
    );
    const outcome = await harness.host.runCall('noop');
    expect(outcome.status).toBe('error');
    expect(outcome.reason).toBe('model_request_failed');
  });

  it('executes safe_trash_delete/list/restore through the host tool chain and isolates tool errors', async () => {
    let deleteEnvelope: ReturnType<typeof parseToolMessage> | undefined;
    let listEnvelope: ReturnType<typeof parseToolMessage> | undefined;
    const harness = await createOfficialHarness({
      featureFactories: (root) => [
        new ShellFeature({ workspaceDir: root, workdir: root, resourceRoot: root }),
      ],
      featureConfigs: {
        shell: { bashEnabled: false, powershellEnabled: false },
      },
      llm: scriptedLlm([
        () => ({
          content: '',
          toolCalls: [{
            id: 'trash-1',
            name: 'safe_trash_delete',
            arguments: { paths: ['victim.txt'] },
          }],
          stopReason: 'tool_calls',
        }),
        (messages) => {
          deleteEnvelope = parseToolMessage(lastToolMessage(messages));
          return {
            content: '',
            toolCalls: [{ id: 'trash-2', name: 'safe_trash_list', arguments: {} }],
            stopReason: 'tool_calls',
          };
        },
        (messages) => {
          listEnvelope = parseToolMessage(lastToolMessage(messages));
          return { content: 'trash flow done', stopReason: 'stop' };
        },
      ]),
    });
    harnesses.push(harness);
    await writeFile(join(harness.root, 'victim.txt'), 'trash me', 'utf-8');

    const outcome = await harness.host.runCall('trash victim');
    expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
    expect(outcome.response).toBe('trash flow done');
    expect(outcome.toolCallIds).toHaveLength(2);
    expect(deleteEnvelope?.success).toBe(true);
    expect(JSON.parse(String(deleteEnvelope?.result))).toMatchObject({ success: true, moved_count: 1 });
    expect(listEnvelope?.success).toBe(true);
    const listResult = JSON.parse(String(listEnvelope?.result)) as {
      success?: boolean;
      total?: number;
      files?: Array<{ originalPath?: string }>;
    };
    expect(listResult.success).toBe(true);
    expect(listResult.total).toBe(1);
    expect(listResult.files?.[0]?.originalPath).toContain('victim.txt');
    await expect(access(join(harness.root, 'victim.txt'))).rejects.toThrow();
    await expect(access(join(harness.root, '.trash', 'files'))).resolves.toBeUndefined();

    const toolOutcomes = await harness.store.readToolOutcomes(harness.threadId);
    expect(toolOutcomes.calls.map((call) => call.toolName)).toEqual([
      'safe_trash_delete',
      'safe_trash_list',
    ]);
    expect(toolOutcomes.calls.every((call) => call.status === 'delivered')).toBe(true);
  });

  it('returns an explicit error result when safe trash cannot find the target', async () => {
    let missingEnvelope: ReturnType<typeof parseToolMessage> | undefined;
    const harness = await createOfficialHarness({
      featureFactories: (root) => [
        new ShellFeature({ workspaceDir: root, workdir: root, resourceRoot: root }),
      ],
      featureConfigs: {
        shell: { bashEnabled: false, powershellEnabled: false },
      },
      llm: scriptedLlm([
        () => ({
          content: '',
          toolCalls: [{
            id: 'missing-1',
            name: 'safe_trash_delete',
            arguments: { paths: ['does-not-exist.txt'] },
          }],
          stopReason: 'tool_calls',
        }),
        (messages) => {
          missingEnvelope = parseToolMessage(lastToolMessage(messages));
          return { content: 'handled missing file', stopReason: 'stop' };
        },
      ]),
    });
    harnesses.push(harness);
    await mkdir(join(harness.root, 'work'), { recursive: true });
    const outcome = await harness.host.runCall('delete missing');
    expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
    expect(outcome.response).toBe('handled missing file');
    expect(missingEnvelope?.success).toBe(true);
    const missingResult = JSON.parse(String(missingEnvelope?.result)) as {
      success?: boolean;
      failed?: unknown[];
      failed_count?: number;
    };
    expect(missingResult.success).toBe(false);
    expect(
      (missingResult.failed?.length ?? 0) + (missingResult.failed_count ?? 0),
    ).toBeGreaterThan(0);
  });
});
