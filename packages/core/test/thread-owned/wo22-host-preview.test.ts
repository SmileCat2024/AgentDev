/**
 * WO-22：ThreadHost 接续/分支所需公开接口补齐。
 *
 * 覆盖：
 * - `previewSystemMessage()` 装配后（含 Feature `onInitiate` 注册的数据源与
 *   `systemContext`）返回与首次基座渲染一致的字符串，只读不写事实、不提交块；
 * - 用公共导出的 `stableStringify` / `sha256Prefixed` 计算的 `base:0:<16hex>`
 *   与 `ThreadHost` 实际提交的 system 块 blockId 相同；
 * - 无 `systemMessage` 时返回 `''`；
 * - 渲染失败按 `context_compile_failed` / `system-prompt` 形状抛出。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  assembleThreadHost,
  openJsonlThreadStore,
  PlaceholderResolver,
  projectContextBlocks,
  sha256Prefixed,
  stableStringify,
  TemplateComposer,
  ThreadHostError,
  type AgentFeature,
  type FeatureInitContext,
  type LLMChatOptions,
  type LLMClient,
  type LLMResponse,
  type Message,
  type PlaceholderContext,
  type ThreadEventStore,
  type Tool,
} from '../../src/index.js';
import { threadCreated } from './helpers.js';

const roots: string[] = [];

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-wo22-'));
  roots.push(root);
  return root;
}

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

class ScriptedLLM implements LLMClient {
  readonly modelName = 'wo22-scripted-model';

  async chat(
    _messages: Message[],
    _tools: Tool[],
    _options?: LLMChatOptions,
  ): Promise<LLMResponse> {
    return { content: 'ok', stopReason: 'end_turn' };
  }
}

class Wo22DataSourceFeature implements AgentFeature {
  readonly name = 'wo22-data-source';
  readonly description = 'WO-22 system prompt preview probe feature';

  private readonly skills: Array<{ name: string; description: string }>;

  constructor(options: { skills?: Array<{ name: string; description: string }> } = {}) {
    this.skills = options.skills ?? [];
  }

  async onInitiate(ctx: FeatureInitContext): Promise<void> {
    ctx.dataSourceRegistry.register({
      name: 'skills',
      getData: () => this.skills,
      renderItem: (item: { name: string; description: string }, template: string, context: PlaceholderContext) =>
        PlaceholderResolver.resolve(template, {
          ...context,
          name: item.name,
          description: item.description,
          this: item,
        }),
    });
  }

  getPackageInfo() {
    return null;
  }

  captureState(): unknown {
    return {};
  }

  restoreState(_snapshot: unknown): void {
    // 测试不依赖状态恢复，仅满足模型决策所需的连续 Feature 状态视图契约。
  }
}

async function createThread(
  store: ThreadEventStore,
  threadId: string,
  sessionId = 's0',
  generation = 1,
): Promise<void> {
  const result = await store.commit(
    threadCreated({
      threadId,
      expectedPosition: 1,
      idempotencyKey: `create-${threadId}`,
      eventId: `create-event-${threadId}`,
      cause: 'wo22-create',
      initialSessionId: sessionId,
      generation,
    }),
  );
  if (result.status !== 'committed') {
    throw new Error(`thread create failed: ${result.status}`);
  }
}

function baseSystemBlocks(prefix: Parameters<typeof projectContextBlocks>[0]) {
  return projectContextBlocks(prefix).blocks.filter(
    (block) => block.message.role === 'system' && block.blockId.startsWith('base:0:'),
  );
}

describe('WO-22 ThreadHost previewSystemMessage and public pure exports', () => {
  it('previews the rendered system prompt after assembly without writing facts and matches the first base render', async () => {
    const root = await freshRoot();
    const promptFile = join(root, 'system.md');
    await writeFile(promptFile, 'Working dir: {{SYSTEM_WORKING_DIR}}', 'utf-8');
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-wo22-preview';
    await createThread(store, threadId);

    const systemContext: PlaceholderContext = { SYSTEM_WORKING_DIR: '/before' };
    const composer = new TemplateComposer()
      .add({ file: promptFile })
      .add('\nSkills:\n')
      .add({ skills: '- {{name}} ({{description}})' });

    const feature = new Wo22DataSourceFeature({
      skills: [
        { name: 'alpha', description: 'first skill' },
        { name: 'beta', description: 'second skill' },
      ],
    });
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [feature],
      llm: new ScriptedLLM(),
      systemMessage: composer,
      systemContext,
      config: { name: 'wo22-host' },
    });

    try {
      const factsBefore = await store.readCommittedPrefix(threadId);
      // 装配后（Feature onInitiate 已注册数据源）即可预览；systemContext 按引用读取当前值。
      systemContext.SYSTEM_WORKING_DIR = '/workspace';
      const preview = await host.previewSystemMessage();
      expect(preview).toBe(
        'Working dir: /workspace\nSkills:\n- alpha (first skill)\n- beta (second skill)',
      );

      // 预览只读：不写事实、不提交块。
      const factsAfterPreview = await store.readCommittedPrefix(threadId);
      expect(factsAfterPreview.length).toBe(factsBefore.length);
      expect(factsAfterPreview.some((fact) => fact.kind === 'block.committed')).toBe(false);

      const outcome = await host.runCall('hi');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      const blocks = baseSystemBlocks(await store.readCommittedPrefix(threadId));
      expect(blocks).toHaveLength(1);
      expect(blocks[0]!.message.content).toBe(preview);
      expect(host.getContext().getAll()[0]).toEqual({ role: 'system', content: preview });
    } finally {
      await host.dispose();
    }
  });

  it('computes the same base:0:<16hex> blockId as ThreadHost using exported stableStringify and sha256Prefixed', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-wo22-block-id';
    await createThread(store, threadId);

    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new Wo22DataSourceFeature()],
      llm: new ScriptedLLM(),
      systemMessage: 'Block identity for {{WHO}}',
      systemContext: { WHO: 'WO-22' },
      config: { name: 'wo22-host' },
    });

    try {
      const content = await host.previewSystemMessage();
      expect(content).toBe('Block identity for WO-22');

      // stableStringify 与键顺序无关；sha256Prefixed 带 `sha256:` 前缀。
      expect(stableStringify({ content, role: 'system' })).toBe(
        stableStringify({ role: 'system', content }),
      );
      const digest = sha256Prefixed({ role: 'system', content });
      expect(digest.startsWith('sha256:')).toBe(true);
      const expectedBlockId = `base:0:${digest.slice('sha256:'.length, 'sha256:'.length + 16)}`;

      const outcome = await host.runCall('hi');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      const blocks = baseSystemBlocks(await store.readCommittedPrefix(threadId));
      expect(blocks).toHaveLength(1);
      expect(blocks[0]!.blockId).toBe(expectedBlockId);
      expect(blocks[0]!.message.content).toBe(content);
    } finally {
      await host.dispose();
    }
  });

  it('returns an empty string when no systemMessage is configured', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-wo22-no-system';
    await createThread(store, threadId);

    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new Wo22DataSourceFeature()],
      llm: new ScriptedLLM(),
      config: { name: 'wo22-host' },
    });

    try {
      expect(await host.previewSystemMessage()).toBe('');
      const outcome = await host.runCall('hi');
      expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
      const blocks = projectContextBlocks(await store.readCommittedPrefix(threadId)).blocks;
      expect(blocks.some((block) => block.message.role === 'system')).toBe(false);
    } finally {
      await host.dispose();
    }
  });

  it('throws ThreadHostError context_compile_failed with system-prompt stage when rendering fails', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
    const threadId = 'thread-wo22-render-fail';
    await createThread(store, threadId);

    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [new Wo22DataSourceFeature()],
      llm: new ScriptedLLM(),
      systemMessage: { file: join(root, 'does-not-exist.md') },
      config: { name: 'wo22-host' },
    });

    try {
      const factsBefore = await store.readCommittedPrefix(threadId);
      let caught: unknown;
      try {
        await host.previewSystemMessage();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ThreadHostError);
      const hostError = caught as ThreadHostError;
      expect(hostError.code).toBe('context_compile_failed');
      expect(hostError.details).toMatchObject({
        stage: 'system-prompt',
        reason: 'system_prompt_render_failed',
      });

      // 渲染失败同样不写任何事实。
      const factsAfter = await store.readCommittedPrefix(threadId);
      expect(factsAfter.length).toBe(factsBefore.length);
      expect(factsAfter.some((fact) => fact.kind === 'block.committed')).toBe(false);
    } finally {
      await host.dispose();
    }
  });
});
