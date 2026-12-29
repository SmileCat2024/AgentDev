import { describe, it, expect } from 'vitest';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createReadTool, createWriteTool } from '../tools.js';
import { OpencodeBasicFeature } from '../index.js';
import { cloneJsonValue } from '../../../core/thread-owned/contract.js';

type DedupSnapshotEntry = Record<string, unknown>;

interface ReadDedupSnapshot {
  readFiles: string[];
  readDedupState: Record<string, DedupSnapshotEntry>;
}

function resetReadDedupState(): void {
  new OpencodeBasicFeature().restoreState({ readFiles: [], readDedupState: {} });
}

function capture(feature: OpencodeBasicFeature): ReadDedupSnapshot {
  return feature.captureState() as ReadDedupSnapshot;
}

describe('OpencodeBasic read dedup snapshot contract', () => {
  it('real read with default offset/limit omits undefined fields and survives restore/recapture', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'agentdev-opencode-'));
    const targetFile = join(workspaceDir, 'default-read.txt');
    resetReadDedupState();

    try {
      await writeFile(targetFile, 'line1\nline2\nline3', 'utf8');
      const readTool = createReadTool(workspaceDir);
      await readTool.execute({ filePath: targetFile });

      const feature = new OpencodeBasicFeature({ workspaceDir });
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
      resetReadDedupState();
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it('real read preserves explicit offset/limit values through restore/recapture', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'agentdev-opencode-'));
    const targetFile = join(workspaceDir, 'paged-read.txt');
    resetReadDedupState();

    try {
      await writeFile(targetFile, 'line1\nline2\nline3\nline4', 'utf8');
      const readTool = createReadTool(workspaceDir);
      await readTool.execute({ filePath: targetFile, offset: 2, limit: 2 });

      const feature = new OpencodeBasicFeature({ workspaceDir });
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
      resetReadDedupState();
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it('write entry without offset/limit omits both undefined fields', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'agentdev-opencode-'));
    const targetFile = join(workspaceDir, 'written.txt');
    resetReadDedupState();

    try {
      const writeTool = createWriteTool(workspaceDir);
      await writeTool.execute({ filePath: targetFile, content: 'hello' });

      const feature = new OpencodeBasicFeature({ workspaceDir });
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
      resetReadDedupState();
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });
});
