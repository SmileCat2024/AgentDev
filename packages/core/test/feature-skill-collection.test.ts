/**
 * Feature 自带 skills 的运行时收集与注入回归。
 *
 * 旧 Agent 与新 ThreadHost 必须同源收集：按 Feature 顺序读取
 * `dirname(feature.source)/skills`，初始化前注入 SkillFeature。
 * 覆盖：
 * - 真实 Feature 包的自带技能被发现并可经 invoke_skill / capability 调用；
 * - 工作区同名用户技能优先，多个 Feature 同名技能先发现者优先且不重复注册；
 * - 无 skills 目录的 Feature / 未挂载 SkillFeature 时正常初始化；
 * - 重复初始化不产生重复技能或 capability。
 */
import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BasicAgent } from '../src/agents/index.js';
import { SkillFeature } from '../src/features/skill/index.js';
import { invokeSkillTool } from '../src/features/skill/tools.js';
import {
  assembleThreadHost,
  openJsonlThreadStore,
  type AgentFeature,
  type LLMClient,
} from '../src/index.js';
import { RecordingLLM, createThread, finalStep, toolCallStep } from './thread-owned/wo08-helpers.js';

const roots: string[] = [];

async function freshRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

interface SkillFixture {
  readonly dirName: string;
  readonly name: string;
  readonly description: string;
  readonly body: string;
}

function createFeaturePackage(root: string, packageName: string): { pkgRoot: string; source: string } {
  const pkgRoot = join(root, packageName);
  mkdirSync(join(pkgRoot, 'dist'), { recursive: true });
  writeFileSync(
    join(pkgRoot, 'package.json'),
    JSON.stringify({ name: packageName, version: '0.0.0' }),
    'utf-8',
  );
  const source = join(pkgRoot, 'dist', 'index.js').replace(/\\/g, '/');
  writeFileSync(source, '// feature module fixture\n', 'utf-8');
  return { pkgRoot, source };
}

function writeFeatureSkill(pkgRoot: string, skill: SkillFixture): void {
  const dir = join(pkgRoot, 'dist', 'skills', skill.dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n${skill.body}\n`,
    'utf-8',
  );
}

function writeWorkspaceSkill(workspace: string, skill: SkillFixture): void {
  const dir = join(workspace, '.agentdev', 'skills', skill.dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n${skill.body}\n`,
    'utf-8',
  );
}

class BundledSkillFeature implements AgentFeature {
  readonly name: string;
  readonly description = 'bundled skill fixture feature';
  readonly source: string;

  constructor(name: string, source: string) {
    this.name = name;
    this.source = source;
  }

  captureState(): Record<string, never> {
    return {};
  }

  restoreState(): void {
    // 本回归不依赖业务状态恢复。
  }
}

const mockLlm: LLMClient = {
  modelName: 'mock',
  chat: async () => ({ content: 'ok', stopReason: 'stop' }),
};

async function withIsolatedDataDir<T>(dataDir: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.AGENTDEV_DATA_DIR;
  process.env.AGENTDEV_DATA_DIR = dataDir;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.AGENTDEV_DATA_DIR;
    else process.env.AGENTDEV_DATA_DIR = previous;
  }
}

describe('Feature 自带 skills 运行时收集', () => {
  it('旧 Agent：发现 Feature 自带技能，工作区同名优先，invoke 可用且重复初始化不重复', async () => {
    const root = await freshRoot('feature-skills-agent-');
    await withIsolatedDataDir(join(root, 'data'), async () => {
      const workspace = join(root, 'ws');
      writeWorkspaceSkill(workspace, {
        dirName: 'shared',
        name: 'shared-skill',
        description: 'workspace version',
        body: 'WORKSPACE_BODY',
      });

      const pkg = createFeaturePackage(root, 'rich-ui-pkg');
      writeFeatureSkill(pkg.pkgRoot, {
        dirName: 'shared',
        name: 'shared-skill',
        description: 'feature version',
        body: 'FEATURE_BODY',
      });
      writeFeatureSkill(pkg.pkgRoot, {
        dirName: 'bundled',
        name: 'bundled-only',
        description: 'bundled skill',
        body: 'BUNDLED_BODY',
      });

      const skillFeature = new SkillFeature({ scanGlobalDir: false });
      const agent = new BasicAgent({
        llm: mockLlm,
        name: 'skills-agent',
        workspaceDir: workspace,
        projectRoot: workspace,
      });
      agent.use(skillFeature);
      agent.use(new BundledSkillFeature('rich-ui', pkg.source));
      await agent.ensureFeatureTools();

      const skills = skillFeature.getSkills();
      const byName = new Map(skills.map((skill) => [skill.name, skill]));
      expect(byName.get('shared-skill')?.description).toBe('workspace version');
      expect(byName.get('bundled-only')?.description).toBe('bundled skill');
      expect(skills.filter((skill) => skill.name === 'shared-skill')).toHaveLength(1);

      const invoked = await invokeSkillTool.execute!(
        { skill: 'bundled-only' },
        { _context: { skills } } as never,
      );
      expect(String(invoked)).toContain('BUNDLED_BODY');

      const caps = await agent.getCapabilitySnapshot();
      expect(caps.map((cap) => cap.ref).sort()).toEqual(['skill.bundled-only', 'skill.shared-skill']);

      // 重复初始化：不重复收集、不重复注册 capability。
      await agent.ensureFeatureTools();
      expect(skillFeature.getSkills().map((skill) => skill.name).sort()).toEqual([
        'bundled-only',
        'shared-skill',
      ]);
      const capsAgain = await agent.getCapabilitySnapshot();
      expect(capsAgain.filter((cap) => cap.ref === 'skill.shared-skill')).toHaveLength(1);
    });
  });

  it('ThreadHost：初始化前注入 Feature 自带技能，capability 与 invoke_skill 均可调用', async () => {
    const root = await freshRoot('feature-skills-host-');
    await withIsolatedDataDir(join(root, 'data'), async () => {
      const workspace = join(root, 'ws');
      mkdirSync(workspace, { recursive: true });
      const pkg = createFeaturePackage(root, 'rich-ui-pkg');
      writeFeatureSkill(pkg.pkgRoot, {
        dirName: 'bundled',
        name: 'bundled-only',
        description: 'bundled skill',
        body: 'BUNDLED_BODY',
      });

      const skillFeature = new SkillFeature({ scanGlobalDir: false, scanAgentdevDir: false });
      const feature = new BundledSkillFeature('rich-ui', pkg.source);
      const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
      const threadId = 'thread-skill-host';
      await createThread(store, { threadId, sessionId: 's0', generation: 1 });
      const llm = new RecordingLLM([
        toolCallStep([{ id: 'tc-skill', name: 'invoke_skill', arguments: { skill: 'bundled-only' } }]),
        finalStep('done'),
      ]);
      const host = await assembleThreadHost({
        store,
        threadId,
        sessionId: 's0',
        generation: 1,
        features: [skillFeature, feature],
        llm,
        config: { name: 'host-skills', workspaceDir: workspace, projectRoot: workspace },
      });
      try {
        expect(skillFeature.getSkills().map((skill) => skill.name)).toEqual(['bundled-only']);

        const caps = await host.getCapabilitySnapshot();
        expect(caps.some((cap) => cap.ref === 'skill.bundled-only')).toBe(true);
        const invokedCap = await host.invokeCapability('skill.bundled-only', {}, 'slash');
        expect(invokedCap.ok).toBe(true);

        const outcome = await host.runCall('load bundled skill');
        expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
        expect(llm.requests).toHaveLength(2);
        const toolMessage = llm.requests[1].messages.find((message) => message.role === 'tool');
        expect(String(toolMessage?.content)).toContain('BUNDLED_BODY');
        expect(String(toolMessage?.content)).not.toContain('不存在');
      } finally {
        await host.dispose();
      }
    });
  });

  it('无 skill 的 Feature 与未挂载 SkillFeature 时初始化正常', async () => {
    const root = await freshRoot('feature-skills-none-');
    await withIsolatedDataDir(join(root, 'data'), async () => {
      const workspace = join(root, 'ws');
      mkdirSync(workspace, { recursive: true });
      const plainPkg = createFeaturePackage(root, 'plain-pkg');
      const skillPkg = createFeaturePackage(root, 'skill-pkg');
      writeFeatureSkill(skillPkg.pkgRoot, {
        dirName: 'bundled',
        name: 'bundled-only',
        description: 'bundled skill',
        body: 'BUNDLED_BODY',
      });
      const store = openJsonlThreadStore({ rootDir: join(root, 'store') });

      const plainThread = 'thread-no-skills';
      await createThread(store, { threadId: plainThread, sessionId: 's0', generation: 1 });
      const skillFeature = new SkillFeature({ scanGlobalDir: false, scanAgentdevDir: false });
      const plainHost = await assembleThreadHost({
        store,
        threadId: plainThread,
        sessionId: 's0',
        generation: 1,
        features: [skillFeature, new BundledSkillFeature('plain-feature', plainPkg.source)],
        llm: new RecordingLLM([finalStep('ok')]),
        config: { name: 'host-no-skill', workspaceDir: workspace, projectRoot: workspace },
      });
      try {
        expect(skillFeature.getSkills()).toEqual([]);
        expect(await plainHost.getCapabilitySnapshot()).toEqual([]);
      } finally {
        await plainHost.dispose();
      }

      const noSkillFeatureThread = 'thread-without-skill-feature';
      await createThread(store, { threadId: noSkillFeatureThread, sessionId: 's0', generation: 1 });
      const plainAgentHost = await assembleThreadHost({
        store,
        threadId: noSkillFeatureThread,
        sessionId: 's0',
        generation: 1,
        features: [new BundledSkillFeature('skill-holder', skillPkg.source)],
        llm: new RecordingLLM([finalStep('ok')]),
        config: { name: 'host-no-skill-feature', workspaceDir: workspace, projectRoot: workspace },
      });
      try {
        expect(plainAgentHost.getFeature('skill')).toBeUndefined();
      } finally {
        await plainAgentHost.dispose();
      }
    });
  });

  it('来源冲突与优先级：Feature 同名技能先发现者保留，重复初始化不重复注册', async () => {
    const root = await freshRoot('feature-skills-conflict-');
    await withIsolatedDataDir(join(root, 'data'), async () => {
      const workspace = join(root, 'ws');
      mkdirSync(workspace, { recursive: true });
      const firstPkg = createFeaturePackage(root, 'first-pkg');
      writeFeatureSkill(firstPkg.pkgRoot, {
        dirName: 'conflict',
        name: 'conflict-skill',
        description: 'first feature wins',
        body: 'FIRST_BODY',
      });
      const secondPkg = createFeaturePackage(root, 'second-pkg');
      writeFeatureSkill(secondPkg.pkgRoot, {
        dirName: 'conflict',
        name: 'conflict-skill',
        description: 'second feature loses',
        body: 'SECOND_BODY',
      });

      const skillFeature = new SkillFeature({ scanGlobalDir: false, scanAgentdevDir: false });
      const agent = new BasicAgent({
        llm: mockLlm,
        name: 'skills-conflict-agent',
        workspaceDir: workspace,
        projectRoot: workspace,
      });
      agent.use(skillFeature);
      agent.use(new BundledSkillFeature('first-feature', firstPkg.source));
      agent.use(new BundledSkillFeature('second-feature', secondPkg.source));
      await agent.ensureFeatureTools();

      expect(skillFeature.getSkills()).toHaveLength(1);
      expect(skillFeature.getSkills()[0]).toMatchObject({
        name: 'conflict-skill',
        description: 'first feature wins',
      });
      const agentCaps = await agent.getCapabilitySnapshot();
      expect(agentCaps.filter((cap) => cap.ref === 'skill.conflict-skill')).toHaveLength(1);

      // 同一来源目录被两个 Feature 扫描（历史重复注册回归）也只保留一份。
      const store = openJsonlThreadStore({ rootDir: join(root, 'store') });
      const threadId = 'thread-skill-conflict';
      await createThread(store, { threadId, sessionId: 's0', generation: 1 });
      const hostSkillFeature = new SkillFeature({ scanGlobalDir: false, scanAgentdevDir: false });
      const host = await assembleThreadHost({
        store,
        threadId,
        sessionId: 's0',
        generation: 1,
        features: [
          hostSkillFeature,
          new BundledSkillFeature('first-feature', firstPkg.source),
          new BundledSkillFeature('second-feature', secondPkg.source),
          new BundledSkillFeature('third-feature', firstPkg.source),
        ],
        llm: new RecordingLLM([finalStep('ok')]),
        config: { name: 'host-skills-conflict', workspaceDir: workspace, projectRoot: workspace },
      });
      try {
        expect(hostSkillFeature.getSkills()).toHaveLength(1);
        expect(hostSkillFeature.getSkills()[0]).toMatchObject({
          name: 'conflict-skill',
          description: 'first feature wins',
        });
        const hostCaps = await host.getCapabilitySnapshot();
        expect(hostCaps.filter((cap) => cap.ref === 'skill.conflict-skill')).toHaveLength(1);
      } finally {
        await host.dispose();
      }
    });
  });
});
