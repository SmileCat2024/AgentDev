/**
 * 文件 Adapter 专项测试支撑：把物理布局访问集中在一个模块内。
 *
 * 逻辑契约测试与逻辑调用方不导入本模块；只有测试文件 Adapter 行为（缓存失效、
 * 账本损坏、存储根格式标记、事件文件计数与不变性）的用例使用这里的语义化操作。
 * 物理布局（events/<position>.json、projection.json、storage-root.json、tmp）
 * 只出现在文件 Adapter 实现和本支撑模块中。
 */

import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  FileThreadStoreAdapter,
  THREAD_STORE_ROOT_FORMAT_GENERATION,
  THREAD_STORE_ROOT_MARKER_FILE,
  fileThreadStoreLayout,
} from '../../src/core/thread-owned/file-store-adapter.js';
import { ThreadEventStore } from '../../src/core/thread-owned/store.js';
import type {
  ThreadEventCommitBarrierContext,
  ThreadEventCommitPhase,
  ThreadId,
  ThreadProjectionSnapshot,
} from '../../src/core/thread-owned/store.js';
import type { LogicalStoreHarness } from './logical-store-contract.js';

export interface RootTreeEntry {
  readonly kind: 'dir' | 'file';
  readonly content?: string;
}

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

export function createFileStoreTestSupport(rootDir: string) {
  const layoutOf = (threadId: string) => fileThreadStoreLayout(rootDir, threadId);

  return {
    rootMarkerName(): string {
      return THREAD_STORE_ROOT_MARKER_FILE;
    },

    rootFormatGeneration(): number {
      return THREAD_STORE_ROOT_FORMAT_GENERATION;
    },

    rootMarkerContent(): string {
      return JSON.stringify({ formatGeneration: THREAD_STORE_ROOT_FORMAT_GENERATION });
    },

    async readSnapshotText(threadId: string): Promise<string | null> {
      try {
        return await readFile(layoutOf(threadId).snapshotFile, 'utf8');
      } catch (error) {
        if (isEnoent(error)) return null;
        throw error;
      }
    },

    async writeSnapshotText(threadId: string, text: string): Promise<void> {
      const layout = layoutOf(threadId);
      await mkdir(layout.threadDir, { recursive: true });
      await writeFile(layout.snapshotFile, text, 'utf8');
    },

    async writeSnapshotJson(threadId: string, value: unknown): Promise<void> {
      await this.writeSnapshotText(threadId, JSON.stringify(value, null, 2));
    },

    async readSnapshotJson<T = unknown>(threadId: string): Promise<T> {
      const text = await this.readSnapshotText(threadId);
      if (text === null) throw new Error(`snapshot for "${threadId}" is missing`);
      return JSON.parse(text) as T;
    },

    async deleteSnapshot(threadId: string): Promise<void> {
      await rm(layoutOf(threadId).snapshotFile, { force: true });
    },

    async listEventFileNames(threadId: string): Promise<string[]> {
      try {
        return (await readdir(layoutOf(threadId).eventsDir)).sort(
          (left, right) => Number.parseInt(left, 10) - Number.parseInt(right, 10),
        );
      } catch (error) {
        if (isEnoent(error)) return [];
        throw error;
      }
    },

    async countEventFiles(threadId: string): Promise<number> {
      return (await this.listEventFileNames(threadId)).length;
    },

    async readEventText(threadId: string, position: number): Promise<string> {
      return await readFile(join(layoutOf(threadId).eventsDir, `${position}.json`), 'utf8');
    },

    async writeEventText(threadId: string, position: number, text: string): Promise<void> {
      const layout = layoutOf(threadId);
      await mkdir(layout.eventsDir, { recursive: true });
      await writeFile(join(layout.eventsDir, `${position}.json`), text, 'utf8');
    },

    async deleteEvent(threadId: string, position: number): Promise<void> {
      await rm(join(layoutOf(threadId).eventsDir, `${position}.json`), { force: true });
    },

    async writeUnexpectedEventEntry(threadId: string, name: string, text: string): Promise<void> {
      const layout = layoutOf(threadId);
      await mkdir(layout.eventsDir, { recursive: true });
      await writeFile(join(layout.eventsDir, name), text, 'utf8');
    },

    async deleteUnexpectedEventEntry(threadId: string, name: string): Promise<void> {
      await rm(join(layoutOf(threadId).eventsDir, name), { force: true });
    },

    /** 读取某 Thread 的全部事件文件原始字节（名称 -> base64），用于不变性断言。 */
    async readEventFilesRaw(threadId: string): Promise<Record<string, string>> {
      const layout = layoutOf(threadId);
      let names: string[];
      try {
        names = (await readdir(layout.eventsDir)).sort();
      } catch (error) {
        if (isEnoent(error)) return {};
        throw error;
      }
      const result: Record<string, string> = {};
      for (const name of names) {
        const bytes = await readFile(join(layout.eventsDir, name));
        result[name] = bytes.toString('base64');
      }
      return result;
    },

    async readRootMarker(): Promise<string | null> {
      try {
        return await readFile(join(rootDir, THREAD_STORE_ROOT_MARKER_FILE), 'utf8');
      } catch (error) {
        if (isEnoent(error)) return null;
        throw error;
      }
    },

    async writeRootMarker(text: string): Promise<void> {
      await writeFile(join(rootDir, THREAD_STORE_ROOT_MARKER_FILE), text, 'utf8');
    },

    async deleteRootMarker(): Promise<void> {
      await rm(join(rootDir, THREAD_STORE_ROOT_MARKER_FILE), { force: true });
    },

    async rootEntries(): Promise<string[]> {
      try {
        return (await readdir(rootDir)).sort();
      } catch (error) {
        if (isEnoent(error)) return [];
        throw error;
      }
    },

    async writeRootEntry(name: string, content: string): Promise<void> {
      await mkdir(rootDir, { recursive: true });
      await writeFile(join(rootDir, name), content, 'utf8');
    },

    async mkdirRootMarkerDirectory(): Promise<void> {
      await mkdir(join(rootDir, THREAD_STORE_ROOT_MARKER_FILE));
    },

    /** 递归记录存储根的事实、快照、标记与其他文件字节，用于断言拒绝路径不修改数据。 */
    async rootTreeSnapshot(): Promise<Record<string, RootTreeEntry>> {
      const result: Record<string, RootTreeEntry> = {};
      const walk = async (dir: string, prefix: string): Promise<void> => {
        let entries;
        try {
          entries = await readdir(dir, { withFileTypes: true });
        } catch (error) {
          if (isEnoent(error)) return;
          throw error;
        }
        for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
          const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
          const full = join(dir, entry.name);
          if (entry.isDirectory()) {
            result[relative] = { kind: 'dir' };
            await walk(full, relative);
          } else if (entry.isFile()) {
            result[relative] = {
              kind: 'file',
              content: (await readFile(full)).toString('base64'),
            };
          } else {
            result[relative] = { kind: 'file' };
          }
        }
      };
      await walk(rootDir, '');
      return result;
    },

    async mkdirRoot(): Promise<void> {
      await mkdir(rootDir, { recursive: true });
    },

    async cleanup(): Promise<void> {
      await rm(rootDir, { recursive: true, force: true });
    },
  };
}

export type FileStoreTestSupport = ReturnType<typeof createFileStoreTestSupport>;

/** 文件 Adapter 的共享逻辑契约测试夹具：同一逻辑断言可驱动真实文件后端。 */
export function createFileStoreContractHarness(): LogicalStoreHarness {
  let rootDir: string | null = null;
  const ensureRoot = async (): Promise<string> => {
    if (rootDir === null) {
      rootDir = await mkdtemp(join(tmpdir(), 'agentdev-thread-contract-file-'));
    }
    return rootDir;
  };
  const adapterFor = (root: string) => new FileThreadStoreAdapter({ rootDir: root });
  return {
    async open(options?: {
      readonly commitBarrier?: (
        phase: ThreadEventCommitPhase,
        context: ThreadEventCommitBarrierContext,
      ) => void | Promise<void>;
    }) {
      const root = await ensureRoot();
      return new ThreadEventStore({
        adapter: adapterFor(root),
        ...(options?.commitBarrier === undefined ? {} : { commitBarrier: options.commitBarrier }),
      });
    },
    async readProjectionSnapshot(threadId: string): Promise<ThreadProjectionSnapshot | null> {
      const root = await ensureRoot();
      const load = await adapterFor(root).readProjectionSnapshot(threadId as ThreadId);
      return load.status === 'valid' ? load.snapshot : null;
    },
    async writeProjectionSnapshot(threadId: string, snapshot: ThreadProjectionSnapshot) {
      const root = await ensureRoot();
      await adapterFor(root).writeProjectionSnapshot(threadId as ThreadId, snapshot);
    },
    async dropProjectionSnapshot(threadId: string) {
      const root = await ensureRoot();
      await rm(fileThreadStoreLayout(root, threadId as ThreadId).snapshotFile, { force: true });
    },
    async close() {
      if (rootDir !== null) {
        const root = rootDir;
        rootDir = null;
        await rm(root, { recursive: true, force: true });
      }
    },
  };
}

/** 便利函数：删除文件存在的路径（测试里替代直接 unlink）。 */
export async function deleteFileIfExists(path: string): Promise<void> {
  await unlink(path).catch((error) => {
    if (!isEnoent(error)) throw error;
  });
}
