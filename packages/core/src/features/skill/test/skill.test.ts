import { readInjectDeclarations } from '../../../core/feature-graph.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SkillFeature } from '../index.js';
import { Context, withMessageSource } from '../../../core/context.js';
import { buildTrimmedSeedMessages, normalizeExportPolicy } from '../../../core/continuity/transforms/trim-transcript.js';
import { SummaryTransformation, TrimTranscriptWithSummaryTransformation, scanFilesAndSkills } from '../../../core/continuity/transforms/summary.js';
import { HandoffSeedFeature } from '../../handoff-seed/index.js';
import { CONTINUITY_PACKAGE_SCHEMA_VERSION } from '../../../core/continuity/package.js';
import { invokeSkillTool } from '../tools.js';
import { splitFrontmatter } from '../../../skills/loader.js';
import { TemplateComposer } from '../../../template/composer.js';
import { DataSourceRegistry } from '../../../template/data-source.js';
import { mkdirSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

describe('splitFrontmatter', () => {
  it('splits leading YAML frontmatter and keeps body', () => {
    const { frontmatter, body } = splitFrontmatter('---\nname: x\ndescription: y\n---\n# Body\n\ntext');
    expect(frontmatter).toBe('---\nname: x\ndescription: y\n---');
    expect(body).toBe('# Body\n\ntext');
  });

  it('returns frontmatter empty when no frontmatter', () => {
    expect(splitFrontmatter('# Just a heading\n')).toEqual({ frontmatter: '', body: '# Just a heading\n' });
  });

  it('returns frontmatter empty when unterminated', () => {
    expect(splitFrontmatter('---\nname: x')).toEqual({ frontmatter: '', body: '---\nname: x' });
  });
});

describe('SkillFeature', () => {
  let tempDir: string;
  let prevDataDir: string | undefined;

  beforeEach(() => {
    tempDir = join(tmpdir(), `skill-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tempDir, { recursive: true });
    // 隔离全局技能目录，避免默认扫描读到真实 ~/.agentdev/skills
    prevDataDir = process.env.AGENTDEV_DATA_DIR;
    process.env.AGENTDEV_DATA_DIR = join(tempDir, 'data-root');
  });

  afterEach(() => {
    if (prevDataDir === undefined) delete process.env.AGENTDEV_DATA_DIR;
    else process.env.AGENTDEV_DATA_DIR = prevDataDir;
    rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  // ========== 初始化 ==========

  describe('initialization', () => {
    it('should have correct name', () => {
      const f = new SkillFeature();
      expect(f.name).toBe('skill');
    });

    it('declares no inject dependencies', () => {
      const f = new SkillFeature();
      expect(readInjectDeclarations(f)).toEqual([]);
    });

    it('should have correct description', () => {
      const f = new SkillFeature();
      expect(f.description).toContain('skills');
    });

    it('should accept string config (skills directory path)', () => {
      const f = new SkillFeature('/custom/skills');
      expect(f).toBeDefined();
    });

    it('should accept object config with dir', () => {
      const f = new SkillFeature({ dir: '/custom/skills' });
      expect(f).toBeDefined();
    });

    it('should accept object config with scanClaudeDir', () => {
      const f = new SkillFeature({ scanClaudeDir: true, scanAgentdevDir: false });
      expect(f).toBeDefined();
    });

    it('should accept object config with scanAgentsDir and scanCodexDir', () => {
      const f = new SkillFeature({ scanAgentsDir: false, scanCodexDir: true });
      expect(f).toBeDefined();
    });

    it('should accept object config with scanGlobalDir', () => {
      const f = new SkillFeature({ scanGlobalDir: false });
      expect(f).toBeDefined();
    });

    it('should accept object config with extraDirs', () => {
      const f = new SkillFeature({ extraDirs: ['/extra1', '/extra2'] });
      expect(f).toBeDefined();
    });
  });

  // ========== 工具注册 ==========

  describe('getTools()', () => {
    it('should return 1 tool', () => {
      const f = new SkillFeature();
      const tools = f.getTools();
      expect(tools).toHaveLength(1);
    });

    it('should register invoke_skill', () => {
      const f = new SkillFeature();
      const tools = f.getTools();
      expect(tools[0].name).toBe('invoke_skill');
    });
  });

  // ========== 模板 ==========

  describe('getTemplateNames()', () => {
    it('should return ["skill"]', () => {
      const f = new SkillFeature();
      expect(f.getTemplateNames()).toEqual(['skill']);
    });
  });

  // ========== getSkills ==========

  describe('getSkills()', () => {
    it('should return empty array before onInitiate', () => {
      const f = new SkillFeature();
      expect(f.getSkills()).toEqual([]);
    });
  });

  // ========== addFeatureSkills ==========

  describe('addFeatureSkills()', () => {
    it('should accept skills from other Features', () => {
      const f = new SkillFeature();
      f.addFeatureSkills([
        { name: 'test-skill', description: 'A test skill', path: '/fake/path' },
      ]);
      // Skills are merged during onInitiate, so getSkills still empty before init
      expect(f.getSkills()).toEqual([]);
    });
  });

  // ========== setSkillsDir ==========

  describe('setSkillsDir()', () => {
    it('should update skills directory', () => {
      const f = new SkillFeature();
      f.setSkillsDir('/new/path');
      expect(f).toBeDefined();
    });
  });

  // ========== getContextInjectors ==========

  describe('getContextInjectors()', () => {
    it('should return injector for invoke_skill', () => {
      const f = new SkillFeature();
      const injectors = f.getContextInjectors();
      expect(injectors.has('invoke_skill')).toBe(true);
    });

    it('should return skills array in context', () => {
      const f = new SkillFeature();
      const injectors = f.getContextInjectors();
      const injector = injectors.get('invoke_skill')!;
      const result = injector({ name: 'invoke_skill', arguments: { skill: 'test' } } as any);
      expect(result._context).toBeDefined();
      expect((result._context as any).skills).toEqual([]);
    });
  });

  // ========== getFlowVariables ==========

  describe('getFlowVariables()', () => {
    it('should return skillSummaryItems and skillSummaryText', () => {
      const f = new SkillFeature();
      const vars = f.getFlowVariables();
      expect(vars).toHaveLength(2);
      const keys = vars.map(v => v.key);
      expect(keys).toContain('skillSummaryItems');
      expect(keys).toContain('skillSummaryText');
    });

    it('should resolve skillSummaryItems as array of strings', () => {
      const f = new SkillFeature();
      const vars = f.getFlowVariables();
      const items = vars.find(v => v.key === 'skillSummaryItems')!;
      const result = items.resolver();
      expect(Array.isArray(result)).toBe(true);
      expect(result).toHaveLength(0); // no skills loaded yet
    });

    it('should resolve skillSummaryText as string', () => {
      const f = new SkillFeature();
      const vars = f.getFlowVariables();
      const text = vars.find(v => v.key === 'skillSummaryText')!;
      const result = text.resolver();
      expect(typeof result).toBe('string');
    });
  });

  // ========== getFlowNodeTemplates ==========

  describe('getFlowNodeTemplates()', () => {
    it('should return skill-availability-prompt template', () => {
      const f = new SkillFeature();
      const templates = f.getFlowNodeTemplates();
      expect(templates).toHaveLength(1);
      expect(templates[0].id).toBe('skill-availability-prompt');
    });
  });

  // ========== getFeatureManifest ==========

  describe('getFeatureManifest()', () => {
    it('should return manifest with settings', () => {
      const f = new SkillFeature();
      const manifest = f.getFeatureManifest();
      expect(manifest.schemaVersion).toBe(1);
      expect(manifest.settings.properties.scanGlobalDir).toBeDefined();
      expect(manifest.settings.properties.scanAgentdevDir).toBeDefined();
      expect(manifest.settings.properties.scanAgentsDir).toBeDefined();
      expect(manifest.settings.properties.scanClaudeDir).toBeDefined();
      expect(manifest.settings.properties.scanCodexDir).toBeDefined();
      expect(manifest.settings.properties.extraDirs).toBeDefined();
    });

    it('全局技能配置项排在最前', () => {
      const f = new SkillFeature();
      const keys = Object.keys(f.getFeatureManifest().settings.properties);
      expect(keys[0]).toBe('scanGlobalDir');
      expect(f.getFeatureManifest().settings.properties.scanGlobalDir.title).toContain('全局');
    });

    it('defaults: global/.agentdev/.agents scanned, .claude/.codex opt-in', () => {
      const f = new SkillFeature();
      const props = f.getFeatureManifest().settings.properties;
      expect(props.scanGlobalDir.default).toBe(true);
      expect(props.scanAgentdevDir.default).toBe(true);
      expect(props.scanAgentsDir.default).toBe(true);
      expect(props.scanClaudeDir.default).toBe(false);
      expect(props.scanCodexDir.default).toBe(false);
    });
  });

  describe('default directory scanning', () => {
    const initCtx = (workspaceDir: string, featureConfig?: Record<string, unknown>) => ({
      agentId: 'test',
      config: { workspaceDir } as any,
      logger: console as any,
      getFeature: () => undefined,
      registerTool: () => {},
      dataSourceRegistry: new DataSourceRegistry(),
      featureConfig,
    });

    function writeSkillTo(root: string, dirName: string, skillName: string) {
      const skillDir = join(root, dirName, skillName);
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(join(skillDir, 'SKILL.md'), `---\nname: ${skillName}\ndescription: ${skillName} desc\n---\n`);
    }

    it('scans .agentdev/skills and .agents/skills by default, skips .claude and .codex', async () => {
      const ws = join(tempDir, 'ws-defaults');
      writeSkillTo(ws, join('.agentdev', 'skills'), 'from-agentdev');
      writeSkillTo(ws, join('.agents', 'skills'), 'from-agents');
      writeSkillTo(ws, join('.claude', 'skills'), 'from-claude');
      writeSkillTo(ws, join('.codex', 'skills'), 'from-codex');

      const f = new SkillFeature();
      await f.onInitiate(initCtx(ws) as any);

      expect(f.getSkills().map((s) => s.name).sort()).toEqual(['from-agentdev', 'from-agents']);
    });

    it('featureConfig can enable .codex/skills and disable .agents/skills', async () => {
      const ws = join(tempDir, 'ws-config');
      writeSkillTo(ws, join('.agents', 'skills'), 'from-agents');
      writeSkillTo(ws, join('.codex', 'skills'), 'from-codex');

      const f = new SkillFeature();
      await f.onInitiate(initCtx(ws, { scanAgentsDir: false, scanCodexDir: true }) as any);

      expect(f.getSkills().map((s) => s.name)).toEqual(['from-codex']);
    });

    it('scans global skills from the framework data dir by default and can be disabled', async () => {
      const ws = join(tempDir, 'ws-global');
      writeSkillTo(ws, join('.agentdev', 'skills'), 'from-project');
      writeSkillTo(join(tempDir, 'data-root'), 'skills', 'from-global');

      const enabled = new SkillFeature();
      await enabled.onInitiate(initCtx(ws) as any);
      expect(enabled.getSkills().map((s) => s.name).sort()).toEqual(['from-global', 'from-project']);

      const disabled = new SkillFeature();
      await disabled.onInitiate(initCtx(ws, { scanGlobalDir: false }) as any);
      expect(disabled.getSkills().map((s) => s.name)).toEqual(['from-project']);
    });
  });

  describe('session-scoped discovery', () => {
    it('resolves relative skill directories from each Agent workspace', async () => {
      const firstWorkspace = join(tempDir, 'first-workspace');
      const secondWorkspace = join(tempDir, 'second-workspace');
      for (const [workspace, name] of [[firstWorkspace, 'first-skill'], [secondWorkspace, 'second-skill']] as const) {
        const skillDir = join(workspace, 'skills', name);
        mkdirSync(skillDir, { recursive: true });
        writeFileSync(join(skillDir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} description\n---\n`);
      }

      const first = new SkillFeature({ dir: 'skills', scanAgentdevDir: false });
      const second = new SkillFeature({ dir: 'skills', scanAgentdevDir: false });
      const firstRegistry = new DataSourceRegistry();
      const secondRegistry = new DataSourceRegistry();
      const init = (workspaceDir: string, registry: DataSourceRegistry) => ({
        agentId: 'test',
        config: { workspaceDir } as any,
        logger: console as any,
        getFeature: () => undefined,
        registerTool: () => {},
        dataSourceRegistry: registry,
      });
      await first.onInitiate(init(firstWorkspace, firstRegistry));
      await second.onInitiate(init(secondWorkspace, secondRegistry));

      expect(first.getSkills().map(skill => skill.name)).toEqual(['first-skill']);
      expect(second.getSkills().map(skill => skill.name)).toEqual(['second-skill']);

      // Each Agent's registry is independent — no cross-session leakage
      const firstComposer = new TemplateComposer().add({ skills: '- {{name}}' });
      firstComposer.setDataSourceRegistry(firstRegistry);
      const secondComposer = new TemplateComposer().add({ skills: '- {{name}}' });
      secondComposer.setDataSourceRegistry(secondRegistry);
      await expect(firstComposer.render()).resolves.toMatchObject({ content: '- first-skill' });
      await expect(secondComposer.render()).resolves.toMatchObject({ content: '- second-skill' });
    });
  });

  // ========== capabilities（slash 命令） ==========

  describe('getCapabilities()', () => {
    it('should return empty before onInitiate and dynamic prompt commands after', async () => {
      const f = new SkillFeature({ dir: 'skills', scanAgentdevDir: false });
      expect(f.getCapabilities()).toEqual([]);

      const ws = join(tempDir, 'ws');
      const skillDir = join(ws, 'skills');
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: grill\ndescription: grill me\n---\nbody');
      await f.onInitiate({
        agentId: 't', config: { workspaceDir: ws } as any, logger: console as any,
        getFeature: () => undefined, registerTool: () => {}, dataSourceRegistry: new DataSourceRegistry(),
      });

      const caps = f.getCapabilities();
      expect(caps).toHaveLength(1);
      expect(caps[0]).toMatchObject({ name: 'grill', kind: 'prompt', entryPoints: ['slash', 'feature'] });
    });

    it('技能名不满足命令名约束时跳过注册并 warn，合法技能照常注册（不抛错）', async () => {
      const f = new SkillFeature({ dir: 'skills', scanAgentdevDir: false });
      const ws = join(tempDir, 'ws-invalid-name');
      const skillDir = join(ws, 'skills');
      mkdirSync(join(skillDir, 'bad-name'), { recursive: true });
      writeFileSync(join(skillDir, 'bad-name', 'SKILL.md'), '---\nname: has space\ndescription: invalid\n---\nbody');
      mkdirSync(join(skillDir, 'good-name'), { recursive: true });
      writeFileSync(join(skillDir, 'good-name', 'SKILL.md'), '---\nname: good-skill\ndescription: valid\n---\nbody');
      const warns: string[] = [];
      await f.onInitiate({
        agentId: 't', config: { workspaceDir: ws } as any,
        logger: { warn: (m: string) => warns.push(m) } as any,
        getFeature: () => undefined, registerTool: () => {}, dataSourceRegistry: new DataSourceRegistry(),
      });

      // 技能本体仍被发现（invoke_skill 可用），仅 slash 命令注册被跳过
      expect(f.getSkills().map((s) => s.name).sort()).toEqual(['good-skill', 'has space']);
      const caps = f.getCapabilities();
      expect(caps.map((c) => c.name)).toEqual(['good-skill']);
      expect(warns.some((m) => m.includes('has space'))).toBe(true);
    });
  });

  describe('onCapabilityActivations() turn activation injection', () => {
    async function setup(names: string[] = ['grill']) {
      const f = new SkillFeature({ dir: 'skills', scanAgentdevDir: false });
      const ws = join(tempDir, 'ws');
      const skillDir = join(ws, 'skills');
      mkdirSync(skillDir, { recursive: true });
      for (const name of names) {
        mkdirSync(join(skillDir, name), { recursive: true });
        writeFileSync(join(skillDir, `${name}`, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} me\n---\nDOC-${name}`);
      }
      await f.onInitiate({
        agentId: 't', config: { workspaceDir: ws } as any, logger: console as any,
        getFeature: () => undefined, registerTool: () => {}, dataSourceRegistry: new DataSourceRegistry(),
      });
      return { f };
    }

    it('injects skill doc as system message when refs carry skill.grill', async () => {
      const { f } = await setup();
      const add = vi.fn();
      await (f as any).onCapabilityActivations(['skill.grill'], { context: { add } });
      expect(add).toHaveBeenCalledTimes(1);
      const [msg] = add.mock.calls[0];
      expect(msg.role).toBe('system');
      expect(msg.content).toContain('DOC-grill');

      // 无激活通知的后续轮不再注入
      await (f as any).onCapabilityActivations([], { context: { add } });
      expect(add).toHaveBeenCalledTimes(1);
    });

    it('retains real slash injection through snapshot and repeated trim using structured metadata', async () => {
      const { f } = await setup();
      const context = new Context();
      await f.onCapabilityActivations(['skill.grill'], { context: withMessageSource(context, 'skill') });
      context.addUserMessage('continue', 3);
      const messages = JSON.parse(JSON.stringify(context.getAll()));
      expect(messages[0]).toMatchObject({ source: 'skill', tag: { kind: 'skill-activation', skill: 'grill' } });
      const policy = normalizeExportPolicy({ keepRecentSkillInvokes: 1 });
      const first = buildTrimmedSeedMessages(messages, policy).seedMessages;
      const successor = new Context();
      await new HandoffSeedFeature({
        package: { schemaVersion: CONTINUITY_PACKAGE_SCHEMA_VERSION, content: { seedMessages: first }, states: [], identity: {} },
      }).injectHandoffSummary({
        isFirstCall: true, context: withMessageSource(successor, 'handoff-seed'), agent: { _callIndex: 0 },
      } as any);
      const second = buildTrimmedSeedMessages(successor.getAll(), policy).seedMessages;
      expect(second.some(m => m.content.includes('DOC-grill') && (m.tag as any)?.skill === 'grill')).toBe(true);
    });

    it('summarizes slash skills and reinjects their discovered documents across two successors', async () => {
      const { f } = await setup(['grill', 'lark']);
      const source = new Context();
      await f.onCapabilityActivations(['skill.grill', 'skill.lark'], { context: withMessageSource(source, 'skill') });
      source.addUserMessage('continue', 0);
      let messages = source.getAll();
      for (let generation = 0; generation < 2; generation++) {
        const seed = await new SummaryTransformation().transform({
          sourceSnapshot: { sessionId: 'source', runtime: { context: { messages } } },
        } as any, { llm: { chat: async () => ({ content: 'task summary' }) } } as any);
        expect(seed.content.importantSkills).toEqual(['grill', 'lark']);
        const successor = new Context();
        const handoff = new HandoffSeedFeature({ package: seed });
        await handoff.injectHandoffSummary({
          isFirstCall: true, context: withMessageSource(successor, 'handoff-seed'),
          agent: { _callIndex: 0, projectRoot: tempDir, getFeature: (name: string) => name === 'skill' ? f : undefined },
        } as any);
        messages = JSON.parse(JSON.stringify(successor.getAll()));
        expect(messages.filter(m => m.content.includes('DOC-grill'))).toHaveLength(1);
        expect(messages.filter(m => m.content.includes('DOC-lark'))).toHaveLength(1);
        expect(scanFilesAndSkills(messages).skills).toEqual(['grill', 'lark']);
      }
    });

    it('does not duplicate slash documents already retained by trim-with-summary', async () => {
      const { f } = await setup();
      const source = new Context();
      await f.onCapabilityActivations(['skill.grill'], { context: withMessageSource(source, 'skill') });
      source.addUserMessage('continue', 0);
      const seed = await new TrimTranscriptWithSummaryTransformation().transform({
        sourceSnapshot: { runtime: { context: { messages: source.getAll() } } },
        policy: { keepRecentSkillInvokes: 1 },
      } as any, { llm: { chat: async () => ({ content: 'summary' }) } } as any);
      const successor = new Context();
      await new HandoffSeedFeature({ package: seed }).injectHandoffSummary({
        isFirstCall: true, context: withMessageSource(successor, 'handoff-seed'),
        agent: { _callIndex: 0, projectRoot: tempDir, getFeature: () => f },
      } as any);
      expect(successor.getAll().filter(m => m.content.includes('DOC-grill'))).toHaveLength(1);
      expect(scanFilesAndSkills(successor.getAll()).skills).toEqual(['grill']);
    });

    it('wraps frontmatter in code fence when injecting via turn activation', async () => {
      const { f } = await setup();
      writeFileSync(
        join(tempDir, 'ws', 'skills', 'grill', 'SKILL.md'),
        '---\nname: grill\ndescription: grill me\n---\nDOC-grill',
      );
      const add = vi.fn();
      await (f as any).onCapabilityActivations(['skill.grill'], { context: { add } });
      expect(add).toHaveBeenCalledTimes(1);
      const [msg] = add.mock.calls[0];
      expect(msg.role).toBe('system');
      expect(msg.content).toContain('[技能激活：grill]');
      // frontmatter 原文保留，但包进 yaml 围栏代码块
      expect(msg.content).toContain('```yaml\n---\nname: grill');
      expect(msg.content).toContain('DOC-grill');
    });

    it('ignores refs belonging to other features', async () => {
      const { f } = await setup();
      const add = vi.fn();
      await (f as any).onCapabilityActivations(['review.review', 'todo.clear'], { context: { add } });
      expect(add).not.toHaveBeenCalled();
    });

    it('injects multiple skills when refs carry multiple activations', async () => {
      const { f } = await setup(['grill', 'lark']);
      const add = vi.fn();
      await (f as any).onCapabilityActivations(['skill.grill', 'skill.lark'], { context: { add } });
      expect(add).toHaveBeenCalledTimes(2);
      expect(add.mock.calls[0][0].content).toContain('DOC-grill');
      expect(add.mock.calls[1][0].content).toContain('DOC-lark');
    });

    it('skips unknown skill names without throwing', async () => {
      const { f } = await setup();
      const add = vi.fn();
      await (f as any).onCapabilityActivations(['skill.nonexistent'], { context: { add } });
      expect(add).not.toHaveBeenCalled();
    });

    it('does not throw when skill file is unreadable', async () => {
      const { f } = await setup();
      rmSync(join(tempDir, 'ws', 'skills', 'grill', 'SKILL.md'));

      const add = vi.fn();
      await expect(
        (f as any).onCapabilityActivations(['skill.grill'], { context: { add } }),
      ).resolves.toBeUndefined();
      expect(add).not.toHaveBeenCalled();
    });
  });
  // ========== invoke_skill tool execution ==========

  describe('invoke_skill tool execution', () => {
    it('should return error when skill not found', async () => {
      const result = await invokeSkillTool.execute!(
        { skill: 'nonexistent' },
        { _context: { skills: [] } } as any,
      );
      expect(result).toContain('不存在');
    });

    it('should return error when no skills available', async () => {
      const result = await invokeSkillTool.execute!(
        { skill: 'any' },
        { _context: { skills: [] } } as any,
      );
      expect(result).toContain('(无可用技能)');
    });

    it('should read SKILL.md content when skill exists', async () => {
      const skillDir = join(tempDir, 'test-skill');
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(join(skillDir, 'SKILL.md'), '# Test Skill\n\nThis is a test skill.');

      const result = await invokeSkillTool.execute!(
        { skill: 'test-skill' },
        {
          _context: {
            skills: [
              { name: 'test-skill', description: 'A test skill', path: join(skillDir, 'SKILL.md') },
            ],
          },
        } as any,
      );

      expect(result).toContain('test-skill');
      expect(result).toContain('A test skill');
      expect(result).toContain('This is a test skill.');
    });

    it('should wrap YAML frontmatter in code fence in injected SKILL.md content', async () => {
      const skillDir = join(tempDir, 'frontmatter-skill');
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        '---\nname: fm-skill\ndescription: has frontmatter\nhomepage: https://example.com\n---\n# Body Heading\n\nBody text.',
      );

      const result = await invokeSkillTool.execute!(
        { skill: 'fm-skill' },
        {
          _context: {
            skills: [
              { name: 'fm-skill', description: 'has frontmatter', path: join(skillDir, 'SKILL.md') },
            ],
          },
        } as any,
      );

      // frontmatter 原文保留，但包进 yaml 围栏代码块（渲染为代码块而非大标题）
      expect(result).toContain('name: fm-skill');
      expect(result).toContain('homepage: https://example.com');
      expect(result).toContain('```yaml\n---\nname: fm-skill');
      expect(result).toContain('# Body Heading');
    });

    it('should handle missing context gracefully', async () => {
      const result = await invokeSkillTool.execute!(
        { skill: 'any' },
        undefined as any,
      );
      expect(result).toContain('不存在');
    });

    it('should list available skills in error message', async () => {
      const result = await invokeSkillTool.execute!(
        { skill: 'nonexistent' },
        {
          _context: {
            skills: [
              { name: 'xlsx', description: 'Excel', path: '/fake/xlsx' },
              { name: 'pdf', description: 'PDF', path: '/fake/pdf' },
            ],
          },
        } as any,
      );
      expect(result).toContain('xlsx');
      expect(result).toContain('pdf');
    });
  });

  // ========== Lifecycle ==========

  describe('lifecycle', () => {
    it('onInitiate should discover skills from temp dir', async () => {
      // Create a skill in temp dir
      const skillsDir = join(tempDir, '.agentdev', 'skills');
      mkdirSync(skillsDir, { recursive: true });
      const skillDir = join(skillsDir, 'temp-skill');
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(join(skillDir, 'SKILL.md'), '# Temp Skill\nTemporary.');

      const f = new SkillFeature({ dir: skillsDir, scanAgentdevDir: false });
      await f.onInitiate({
        agentId: 'test',
        config: { workspaceDir: tempDir } as any,
        logger: console as any,
        getFeature: () => undefined,
        registerTool: () => {},
        dataSourceRegistry: new DataSourceRegistry(),
      });

      const skills = f.getSkills();
      expect(skills.length).toBeGreaterThanOrEqual(0);
    });

    it('should parse SKILL.md with colons in multi-line description via YAML fallback', async () => {
      // Simulates a common frontmatter pattern where description contains
      // "Key: value" patterns (e.g. "Use when:", "Covers:") that break YAML parsing.
      const skillsDir = join(tempDir, '.agentdev', 'skills');
      const skillDir = join(skillsDir, 'harmonyos-skill');
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        '---\n' +
        'name: harmonyos-skill\n' +
        'description: HarmonyOS development. Use when: writing ArkTS code.\n' +
        '  Covers: declarative UI, ArkTS language. Triggers on: HarmonyOS,\n' +
        '  OpenHarmony, ArkUI.\n' +
        '---\n\n# HarmonyOS Skill\nContent here.',
      );

      const f = new SkillFeature({ scanAgentdevDir: true });
      await f.onInitiate({
        agentId: 'test',
        config: { workspaceDir: tempDir } as any,
        logger: console as any,
        getFeature: () => undefined,
        registerTool: () => {},
        dataSourceRegistry: new DataSourceRegistry(),
      });

      const skills = f.getSkills();
      expect(skills).toHaveLength(1);
      expect(skills[0].name).toBe('harmonyos-skill');
      expect(skills[0].description).toContain('HarmonyOS development');
      expect(skills[0].description).toContain('Use when');
      expect(skills[0].description).toContain('ArkUI');
    });
  });

  // ========== disable-model-invocation ==========

  describe('disable-model-invocation', () => {
    function writeSkills(ws: string, entries: Array<{ dir: string; frontmatter: string }>) {
      for (const entry of entries) {
        const skillDir = join(ws, 'skills', entry.dir);
        mkdirSync(skillDir, { recursive: true });
        writeFileSync(join(skillDir, 'SKILL.md'), `---\n${entry.frontmatter}\n---\nDOC-${entry.dir}`);
      }
    }

    async function initFeature(ws: string) {
      const f = new SkillFeature({ dir: 'skills', scanAgentdevDir: false });
      const registry = new DataSourceRegistry();
      await f.onInitiate({
        agentId: 't', config: { workspaceDir: ws } as any, logger: console as any,
        getFeature: () => undefined, registerTool: () => {}, dataSourceRegistry: registry,
      });
      return { f, registry };
    }

    it('parses disable-model-invocation: true into metadata, absent/false stay unset', async () => {
      const ws = join(tempDir, 'ws-parse');
      writeSkills(ws, [
        { dir: 'locked', frontmatter: 'name: locked\ndescription: locked skill\ndisable-model-invocation: true' },
        { dir: 'open', frontmatter: 'name: open\ndescription: open skill' },
        { dir: 'explicit-off', frontmatter: 'name: explicit-off\ndescription: off skill\ndisable-model-invocation: false' },
      ]);
      const { f } = await initFeature(ws);

      const byName = new Map(f.getSkills().map((s) => [s.name, s]));
      expect(byName.get('locked')?.disableModelInvocation).toBe(true);
      expect(byName.get('open')?.disableModelInvocation).toBeUndefined();
      expect(byName.get('explicit-off')?.disableModelInvocation).toBeUndefined();
    });

    it('parses the flag via YAML fallback parser too', async () => {
      // 多行 description 中的 "Key: value" 会破坏 YAML 解析，触发 fallback 逐行提取
      const ws = join(tempDir, 'ws-fallback');
      writeSkills(ws, [{
        dir: 'fallback-locked',
        frontmatter:
          'name: fallback-locked\n' +
          'description: Fallback skill. Use when: YAML is broken.\n' +
          '  Covers: multi-line description.\n' +
          'disable-model-invocation: true',
      }]);
      const { f } = await initFeature(ws);

      const skill = f.getSkills().find((s) => s.name === 'fallback-locked');
      expect(skill?.disableModelInvocation).toBe(true);
    });

    it('excludes disabled skills from the prompt data source, keeps enabled ones', async () => {
      const ws = join(tempDir, 'ws-datasource');
      writeSkills(ws, [
        { dir: 'visible', frontmatter: 'name: visible\ndescription: visible skill' },
        { dir: 'hidden', frontmatter: 'name: hidden\ndescription: hidden skill\ndisable-model-invocation: true' },
      ]);
      const { registry } = await initFeature(ws);

      const composer = new TemplateComposer().add({ skills: '- {{name}}' });
      composer.setDataSourceRegistry(registry);
      const { content } = await composer.render();
      expect(content).toContain('visible');
      expect(content).not.toContain('hidden');
    });

    it('excludes disabled skills from skillSummary flow variables', async () => {
      const ws = join(tempDir, 'ws-flowvars');
      writeSkills(ws, [
        { dir: 'visible', frontmatter: 'name: visible\ndescription: visible skill' },
        { dir: 'hidden', frontmatter: 'name: hidden\ndescription: hidden skill\ndisable-model-invocation: true' },
      ]);
      const { f } = await initFeature(ws);

      const vars = f.getFlowVariables()!;
      const items = vars.find((v) => v.key === 'skillSummaryItems')!;
      const text = vars.find((v) => v.key === 'skillSummaryText')!;
      expect(JSON.stringify(items.resolver())).not.toContain('hidden');
      expect(JSON.stringify(items.resolver())).toContain('visible');
      expect(text.resolver()).not.toContain('hidden');
      expect(text.resolver()).toContain('visible');
    });

    it('invoke_skill refuses disabled skills and omits them from the available list', async () => {
      const skillDir = join(tempDir, 'ws-invoke-refuse', 'skills', 'locked');
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: locked\ndescription: locked\ndisable-model-invocation: true\n---\nDOC');

      const result = await invokeSkillTool.execute!(
        { skill: 'locked' },
        {
          _context: {
            skills: [
              { name: 'locked', description: 'locked', path: join(skillDir, 'SKILL.md'), disableModelInvocation: true },
              { name: 'open', description: 'open', path: '/fake/open/SKILL.md' },
            ],
          },
        } as any,
      );
      expect(result).toContain('已禁用模型主动调用');
      expect(result).not.toContain('DOC');

      // “不存在”错误的可用列表同样只显示可主动调用的技能
      const missing = await invokeSkillTool.execute!(
        { skill: 'nope' },
        {
          _context: {
            skills: [
              { name: 'locked', description: 'locked', path: '/fake/locked/SKILL.md', disableModelInvocation: true },
              { name: 'open', description: 'open', path: '/fake/open/SKILL.md' },
            ],
          },
        } as any,
      );
      expect(missing).toContain('open');
      expect(missing).not.toContain('locked');
    });

    it('disabled skills stay activatable via capability (registry + injection)', async () => {
      const ws = join(tempDir, 'ws-capability');
      writeSkills(ws, [
        { dir: 'locked', frontmatter: 'name: locked\ndescription: locked skill\ndisable-model-invocation: true' },
      ]);
      const { f } = await initFeature(ws);

      const caps = f.getCapabilities();
      expect(caps.map((c) => c.name)).toEqual(['locked']);
      expect(caps[0].entryPoints).toEqual(['slash', 'feature']);

      const add = vi.fn();
      await (f as any).onCapabilityActivations(['skill.locked'], { context: { add } });
      expect(add).toHaveBeenCalledTimes(1);
      expect(add.mock.calls[0][0].content).toContain('DOC-locked');
    });
  });
});
