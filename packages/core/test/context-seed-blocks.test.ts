/**
 * 重要文件 / 技能重载块：`buildImportantContextBlocks` 单一权威的单元测试。
 *
 * 覆盖文件块正文与行号标签、缺失/超限仅列名、技能 frontmatter 解析与 tag、
 * retainedSkills 过滤，以及「先文件块、后技能块」的顺序。
 */

import { describe, it, afterAll } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildImportantContextBlocks } from '../src/core/context-seed.js';

const root = mkdtempSync(join(tmpdir(), 'agentdev-context-seed-blocks-'));

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('buildImportantContextBlocks', () => {
  it('生成文件块（含行号标签）与技能块（含 tag），先文件后技能', () => {
    writeFileSync(join(root, 'a.ts'), 'export const a = 1;\n');
    mkdirSync(join(root, '.agentdev', 'skills', 'demo'), { recursive: true });
    writeFileSync(
      join(root, '.agentdev', 'skills', 'demo', 'SKILL.md'),
      '---\nname: demo-skill\ndescription: "演示技能"\n---\n技能正文',
    );

    const blocks = buildImportantContextBlocks(
      { files: ['a.ts'], fileRanges: { 'a.ts': '1-3' }, skills: ['demo'] },
      { projectRoot: root },
    );

    assert.equal(blocks.length, 2);
    assert.equal(blocks[0].tag, undefined);
    assert.match(blocks[0].content, /### a\.ts （上次阅读行 1-3）/);
    assert.match(blocks[0].content, /export const a = 1;/);
    assert.equal(blocks[1].tag?.kind, 'skill-activation');
    assert.equal(blocks[1].tag?.skill, 'demo');
    assert.match(blocks[1].content, /\*\*技能名称\*\*：demo-skill/);
    assert.match(blocks[1].content, /技能正文/);
  });

  it('缺失文件/技能进入仅列名合并块；retainedSkills 过滤已保留技能', () => {
    const blocks = buildImportantContextBlocks(
      { files: ['missing.ts'], fileRanges: { 'missing.ts': '2-4' }, skills: ['demo', 'missing-skill'] },
      { projectRoot: root, retainedSkills: new Set(['demo']) },
    );

    assert.equal(blocks.length, 2);
    assert.match(blocks[0].content, /仅保留路径/);
    assert.match(blocks[0].content, /missing\.ts （上次阅读行 2-4）（文件未找到）/);
    assert.match(blocks[1].content, /仅保留名称/);
    assert.match(blocks[1].content, /missing-skill（技能定义未找到/);
    assert.doesNotMatch(blocks.map(b => b.content).join('\n'), /demo-skill/);
  });

  it('超长文件不载正文，仅列名', () => {
    writeFileSync(join(root, 'big.ts'), 'x'.repeat(8001));
    const blocks = buildImportantContextBlocks(
      { files: ['big.ts'] },
      { projectRoot: root },
    );
    assert.equal(blocks.length, 1);
    assert.match(blocks[0].content, /仅保留路径/);
    assert.match(blocks[0].content, /- big\.ts/);
  });
});
