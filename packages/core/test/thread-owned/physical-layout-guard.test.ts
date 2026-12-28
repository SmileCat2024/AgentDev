/**
 * WO-12 / WO-16 守卫：逻辑调用方、官方包与测试不得引用 Thread Store 的文件物理布局。
 *
 * 允许知道物理布局的只有 JSONL Adapter 实现（jsonl-store-adapter.ts）与文件
 * Adapter 专项测试支撑（file-store-test-support.ts）；其余源码与测试必须只通过
 * 逻辑接口或 Adapter 语义操作工作。
 */

import { describe, expect, it } from 'vitest';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..', '..', '..');
const packagesRoot = join(repoRoot, 'packages');

const ALLOWED_PHYSICAL_FILES = new Set([
  'packages/core/src/core/thread-owned/jsonl-store-adapter.ts',
  'packages/core/test/thread-owned/file-store-test-support.ts',
  'packages/core/test/thread-owned/physical-layout-guard.test.ts',
]);

const THREAD_OWNED_SPECIFIC_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: 'layoutFor', pattern: /\blayoutFor\b/ },
  { label: 'snapshotFile', pattern: /\bsnapshotFile\b/ },
  { label: 'eventsFile', pattern: /\beventsFile\b/ },
  { label: 'eventsDir', pattern: /\beventsDir\b/ },
  { label: 'events.jsonl', pattern: /events\.jsonl/ },
  { label: 'threadDir', pattern: /\bthreadDir\b/ },
  { label: 'jsonlThreadStoreLayout', pattern: /\bjsonlThreadStoreLayout\b/ },
  { label: 'projection.json', pattern: /projection\.json/ },
  { label: 'storage-root.json', pattern: /storage-root\.json/ },
  { label: 'ThreadEventStoreLayout', pattern: /\bThreadEventStoreLayout\b/ },
  { label: 'THREAD_STORE_ROOT_*', pattern: /\bTHREAD_STORE_ROOT_[A-Z_]+\b/ },
];

const OFFICIAL_FORBIDDEN_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  ...THREAD_OWNED_SPECIFIC_PATTERNS,
  { label: 'thread-owned import', pattern: /thread-owned/ },
];

const FORBIDDEN_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  ...THREAD_OWNED_SPECIFIC_PATTERNS,
  { label: 'tmpDir', pattern: /\btmpDir\b/ },
  { label: 'events/<position>.json', pattern: /events\// },
  { label: '.tmp suffix', pattern: /\.tmp\b/ },
  { label: '硬链接实现', pattern: /\bhardlink\b|\blink\s*\(/ },
];

async function listFilesUnder(dir: string, suffixes: readonly string[]): Promise<string[]> {
  const result: string[] = [];
  const walk = async (current: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (suffixes.some((suffix) => entry.name.endsWith(suffix))) {
        result.push(full);
      }
    }
  };
  await walk(dir);
  return result;
}

async function scan(
  paths: readonly string[],
  patterns: readonly { readonly label: string; readonly pattern: RegExp }[] = FORBIDDEN_PATTERNS,
): Promise<Map<string, string[]>> {
  const violations = new Map<string, string[]>();
  for (const path of paths) {
    const relativePath = relative(repoRoot, path).replace(/\\/g, '/');
    if (ALLOWED_PHYSICAL_FILES.has(relativePath)) continue;
    const content = await readFile(path, 'utf8');
    const hits: string[] = [];
    for (const { label, pattern } of patterns) {
      if (pattern.test(content)) hits.push(label);
    }
    if (
      /(?:import|export)[^;\n]*from\s+['"][^'"]*(?:jsonl|file)-store-adapter(?:\.js)?['"]/.test(content)
      && !relativePath.endsWith('/index.ts')
    ) {
      hits.push('direct jsonl-store-adapter import');
    }
    if (hits.length > 0) violations.set(relativePath, hits);
  }
  return violations;
}

describe('thread store physical layout guard (WO-12 / WO-16)', () => {
  it('keeps logical callers and official packages free of physical layout references', async () => {
    const files = await listFilesUnder(
      join(packagesRoot, 'core', 'src', 'core', 'thread-owned'),
      ['.ts', '.tsx'],
    );
    files.push(join(packagesRoot, 'core', 'src', 'index.ts'));
    const logics = files.filter((file) => {
      const relativePath = relative(repoRoot, file).replace(/\\/g, '/');
      return !ALLOWED_PHYSICAL_FILES.has(relativePath);
    });
    expect(logics.length).toBeGreaterThan(0);
    const normalized = logics.map((file) => relative(repoRoot, file).replace(/\\/g, '/'));
    expect(normalized.some((file) => file.endsWith('thread-owned/store.ts'))).toBe(true);
    expect(normalized.some((file) => file.endsWith('thread-owned/runtime.ts'))).toBe(true);
    const violations = await scan(logics);
    expect([...violations.entries()]).toEqual([]);

    // 官方（非 core）包的 src 同样不得引用 Thread-Owned 物理布局。
    const packageDirs = await readdir(packagesRoot, { withFileTypes: true });
    const officialSrc: string[] = [];
    for (const entry of packageDirs) {
      if (!entry.isDirectory() || entry.name === 'core') continue;
      const srcDir = join(packagesRoot, entry.name, 'src');
      officialSrc.push(...(await listFilesUnder(srcDir, ['.ts', '.tsx'])));
    }
    expect(await scan(officialSrc, OFFICIAL_FORBIDDEN_PATTERNS)).toEqual(new Map());
  });

  it('keeps thread-owned tests free of physical layout references', async () => {
    const testDir = join(packagesRoot, 'core', 'test', 'thread-owned');
    const files = await listFilesUnder(testDir, ['.ts', '.tsx']);
    expect(files.length).toBeGreaterThan(20);
    const violations = await scan(files);
    expect([...violations.entries()]).toEqual([]);
  });
});
