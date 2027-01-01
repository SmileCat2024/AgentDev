import { describe, it, expect } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { OpencodeBasicFeature } from '../index.js';
import { resolveWorkspacePath } from '../tools.js';
import { cloneJsonValue } from '../../../core/thread-owned/contract.js';
import { Decision } from '../../../core/lifecycle.js';

type DedupSnapshotEntry = Record<string, unknown>;

interface ReadDedupSnapshot {
  readFiles: string[];
  readDedupState: Record<string, DedupSnapshotEntry>;
}

function capture(feature: OpencodeBasicFeature): ReadDedupSnapshot {
  return feature.captureState() as ReadDedupSnapshot;
}

function toolOf(feature: OpencodeBasicFeature, name: string) {
  const tool = feature.getTools().find(candidate => candidate.name === name);
  if (!tool) throw new Error(`tool not found: ${name}`);
  return tool;
}

describe('OpencodeBasic read dedup snapshot contract', () => {
  it('real read with default offset/limit omits undefined fields and survives restore/recapture', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'agentdev-opencode-'));
    const targetFile = join(workspaceDir, 'default-read.txt');

    try {
      await writeFile(targetFile, 'line1\nline2\nline3', 'utf8');
      const feature = new OpencodeBasicFeature({ workspaceDir });
      await toolOf(feature, 'read').execute({ filePath: targetFile });

      const snapshot = capture(feature);
      const entry = snapshot.readDedupState[targetFile];
      expect(entry).toBeDefined();
      expect(entry.mtimeMs).toBeTypeOf('number');
      // 默认 read 解析出的 offset 是有效值，应保留
      expect(entry.offset).toBe(1);
      // 未传入 limit 不得输出 undefined 键
      expect('limit' in entry).toBe(false);
      expect(Object.values(entry).every(value => value !== undefined)).toBe(true);
      // ThreadHost Feature 状态快照按 JSON 值契约校验
      expect(cloneJsonValue(snapshot).ok).toBe(true);

      const restored = new OpencodeBasicFeature({ workspaceDir });
      restored.restoreState(snapshot);
      expect(capture(restored)).toEqual(snapshot);
    } finally {
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it('real read preserves explicit offset/limit values through restore/recapture', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'agentdev-opencode-'));
    const targetFile = join(workspaceDir, 'paged-read.txt');

    try {
      await writeFile(targetFile, 'line1\nline2\nline3\nline4', 'utf8');
      const feature = new OpencodeBasicFeature({ workspaceDir });
      await toolOf(feature, 'read').execute({ filePath: targetFile, offset: 2, limit: 2 });

      const snapshot = capture(feature);
      const entry = snapshot.readDedupState[targetFile];
      expect(entry).toBeDefined();
      expect(entry.offset).toBe(2);
      expect(entry.limit).toBe(2);
      expect(cloneJsonValue(snapshot).ok).toBe(true);

      const restored = new OpencodeBasicFeature({ workspaceDir });
      restored.restoreState(snapshot);
      expect(capture(restored)).toEqual(snapshot);
    } finally {
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it('write entry without offset/limit omits both undefined fields', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'agentdev-opencode-'));
    const targetFile = join(workspaceDir, 'written.txt');

    try {
      const feature = new OpencodeBasicFeature({ workspaceDir });
      await toolOf(feature, 'write').execute({ filePath: targetFile, content: 'hello' });

      const snapshot = capture(feature);
      const entry = snapshot.readDedupState[targetFile];
      expect(entry).toBeDefined();
      expect(Object.keys(entry)).toEqual(['mtimeMs']);
      expect(entry.mtimeMs).toBeTypeOf('number');
      expect(cloneJsonValue(snapshot).ok).toBe(true);

      const restored = new OpencodeBasicFeature({ workspaceDir });
      restored.restoreState(snapshot);
      expect(capture(restored)).toEqual(snapshot);
    } finally {
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it('keeps read dedup state isolated between feature instances', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'agentdev-opencode-'));
    const targetFile = join(workspaceDir, 'isolated.txt');

    try {
      await writeFile(targetFile, 'original\n', 'utf8');
      const featureA = new OpencodeBasicFeature({ workspaceDir });
      const featureB = new OpencodeBasicFeature({ workspaceDir });

      await toolOf(featureA, 'read').execute({ filePath: targetFile });

      expect(capture(featureA).readDedupState[targetFile]).toBeDefined();
      expect(capture(featureB).readDedupState).toEqual({});

      // B 未读过该文件，写入应被去重守卫拒绝，证明没有共享 A 的状态
      await expect(
        toolOf(featureB, 'write').execute({ filePath: targetFile, content: 'from-b\n' }),
      ).rejects.toThrow(/File has not been read yet/);

      await toolOf(featureA, 'write').execute({ filePath: targetFile, content: 'from-a\n' });
      expect(await readFile(targetFile, 'utf8')).toBe('from-a\n');
    } finally {
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it('restore on one instance does not clear another instance state', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'agentdev-opencode-'));
    const targetFile = join(workspaceDir, 'restore-isolated.txt');

    try {
      await writeFile(targetFile, 'original\n', 'utf8');
      const featureA = new OpencodeBasicFeature({ workspaceDir });
      const featureB = new OpencodeBasicFeature({ workspaceDir });

      await toolOf(featureA, 'read').execute({ filePath: targetFile });
      featureB.restoreState({ readFiles: [], readDedupState: {} });
      featureB.restoreState({
        readFiles: ['/w/other.ts'],
        readDedupState: { '/w/other.ts': { mtimeMs: 123 } },
      });

      const snapshotA = capture(featureA);
      expect(snapshotA.readDedupState[targetFile]).toBeDefined();
      expect(snapshotA.readFiles).toEqual([]);

      await toolOf(featureA, 'write').execute({ filePath: targetFile, content: 'still-a\n' });
      expect(await readFile(targetFile, 'utf8')).toBe('still-a\n');
    } finally {
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it('restored dedup state authorizes write on the restoring instance and stays isolated', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'agentdev-opencode-'));
    const targetFile = join(workspaceDir, 'roundtrip-write.txt');

    try {
      await writeFile(targetFile, 'original\n', 'utf8');
      const source = new OpencodeBasicFeature({ workspaceDir });
      await toolOf(source, 'read').execute({ filePath: targetFile });
      const snapshot = capture(source);

      const restored = new OpencodeBasicFeature({ workspaceDir });
      restored.restoreState(snapshot);
      expect(capture(restored)).toEqual(snapshot);

      await toolOf(restored, 'write').execute({ filePath: targetFile, content: 'rewritten\n' });
      expect(await readFile(targetFile, 'utf8')).toBe('rewritten\n');

      const afterWrite = capture(restored);
      const entry = afterWrite.readDedupState[targetFile];
      expect(entry).toBeDefined();
      expect(Object.keys(entry)).toEqual(['mtimeMs']);

      // 恢复端的写入不得回写源实例的状态
      expect(capture(source)).toEqual(snapshot);
    } finally {
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it('keeps readFiles and readDedupState as independent semantics', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'agentdev-opencode-'));
    const targetFile = join(workspaceDir, 'separate-semantics.txt');
    const normalizedTarget = resolveWorkspacePath(targetFile, workspaceDir);

    try {
      await writeFile(targetFile, 'content\n', 'utf8');
      const feature = new OpencodeBasicFeature({ workspaceDir });

      // 工具 read 只写 dedup 状态，不触碰 hook 维护的 readFiles
      await toolOf(feature, 'read').execute({ filePath: targetFile });
      let snapshot = capture(feature);
      expect(snapshot.readDedupState[targetFile]).toBeDefined();
      expect(snapshot.readFiles).toEqual([]);

      // 反向钩子 read 只记录 readFiles，不合成 dedup 条目
      const decision = await feature.validateWriteOperation({
        call: { id: 'read_hook', name: 'read', arguments: { filePath: targetFile } },
      } as any);
      expect(decision).toBe(Decision.Continue);
      snapshot = capture(feature);
      expect(snapshot.readFiles).toEqual([normalizedTarget]);
      expect(snapshot.readDedupState[targetFile]).toBeDefined();

      // 只恢复 readFiles：dedup 独立清空，且 write 工具仍按 dedup 判定未读
      feature.restoreState({ readFiles: [normalizedTarget] });
      snapshot = capture(feature);
      expect(snapshot.readFiles).toEqual([normalizedTarget]);
      expect(snapshot.readDedupState).toEqual({});
      await expect(
        toolOf(feature, 'write').execute({ filePath: targetFile, content: 'blocked\n' }),
      ).rejects.toThrow(/File has not been read yet/);

      // 只恢复 dedup：readFiles 独立清空
      feature.restoreState({ readDedupState: { '/w/restored.ts': { mtimeMs: 42 } } });
      snapshot = capture(feature);
      expect(snapshot.readFiles).toEqual([]);
      expect(snapshot.readDedupState).toEqual({ '/w/restored.ts': { mtimeMs: 42 } });
    } finally {
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });
});
