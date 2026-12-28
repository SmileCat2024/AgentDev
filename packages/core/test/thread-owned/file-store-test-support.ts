/**
 * JSONL 物理 Adapter 专项测试支撑：把物理布局访问集中在一个模块内。
 *
 * 逻辑契约测试与逻辑调用方不导入本模块；只有测试文件 Adapter 行为（缓存失效、
 * 账本损坏、存储根格式标记、日志行语义与不变性）的用例使用这里的语义化操作。
 * 物理布局（events.jsonl、projection.json、storage-root.json 与短暂临时文件）
 * 只出现在 JSONL Adapter 实现和本支撑模块中。
 */

import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile, appendFile, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  JsonlThreadStoreAdapter,
  THREAD_STORE_ROOT_FORMAT_GENERATION,
  THREAD_STORE_ROOT_MARKER_FILE,
  acquireThreadWriteLock,
  jsonlThreadStoreLayout,
} from '../../src/core/thread-owned/jsonl-store-adapter.js';
import type { ThreadWriteLockHandle } from '../../src/core/thread-owned/jsonl-store-adapter.js';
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

function splitCommittedLines(text: string): { readonly lines: string[]; readonly tornTail: string } {
  const lastNewline = text.lastIndexOf('\n');
  const committed = lastNewline + 1;
  if (committed === 0) {
    return { lines: [], tornTail: text };
  }
  const lines = text.slice(0, committed - 1).split('\n');
  return { lines, tornTail: text.slice(committed) };
}

export function createFileStoreTestSupport(rootDir: string) {
  const layoutOf = (threadId: string) => jsonlThreadStoreLayout(rootDir, threadId);

  const readLogText = async (threadId: string): Promise<string | null> => {
    try {
      return await readFile(layoutOf(threadId).eventsFile, 'utf8');
    } catch (error) {
      if (isEnoent(error)) return null;
      throw error;
    }
  };

  const writeLogText = async (threadId: string, text: string): Promise<void> => {
    const layout = layoutOf(threadId);
    await mkdir(layout.threadDir, { recursive: true });
    await writeFile(layout.eventsFile, text, 'utf8');
  };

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

    /** 读取事件日志原始文本；日志不存在返回 null。 */
    async readEventLogText(threadId: string): Promise<string | null> {
      return await readLogText(threadId);
    },

    /** 读取事件日志原始字节（base64），用于不变性断言。 */
    async readEventLogBase64(threadId: string): Promise<string | null> {
      try {
        const bytes = await readFile(layoutOf(threadId).eventsFile);
        return bytes.toString('base64');
      } catch (error) {
        if (isEnoent(error)) return null;
        throw error;
      }
    },

    /** 直接写入事件日志原始文本（覆盖），用于构造物化/损坏前置状态。 */
    async writeEventLogText(threadId: string, text: string): Promise<void> {
      await writeLogText(threadId, text);
    },

    /** 追加一段不保证以换行结尾的文本（通常是半行残片）。 */
    async appendEventFragment(threadId: string, fragment: string): Promise<void> {
      const layout = layoutOf(threadId);
      await mkdir(layout.threadDir, { recursive: true });
      await appendFile(layout.eventsFile, fragment, 'utf8');
    },

    /** 追加一条完整行（自动补换行）。 */
    async appendEventLine(threadId: string, lineText: string): Promise<void> {
      await this.appendEventFragment(threadId, `${lineText}\n`);
    },

    /** 把事件日志截断到指定字节长度。 */
    async truncateEventLogLength(threadId: string, length: number): Promise<void> {
      await truncate(layoutOf(threadId).eventsFile, length);
    },

    /** 读取全部完整（以换行结尾）行，不含换行符；末尾无换行残片不计入。 */
    async readEventLines(threadId: string): Promise<string[]> {
      const text = await readLogText(threadId);
      if (text === null) return [];
      return splitCommittedLines(text).lines;
    },

    /** 已提交完整行数（末尾无换行残片忽略）。 */
    async countEventLines(threadId: string): Promise<number> {
      return (await this.readEventLines(threadId)).length;
    },

    /** 已提交事实的 position 序列；按日志行顺序解析。 */
    async readEventPositions(threadId: string): Promise<number[]> {
      const lines = await this.readEventLines(threadId);
      return lines.map((line, index) => {
        const parsed = JSON.parse(line) as { readonly position?: unknown };
        if (typeof parsed.position !== 'number') {
          throw new Error(`event log line ${index + 1} has no numeric position`);
        }
        return parsed.position;
      });
    },

    /** 重写第 N 条完整行（1 起），保留末尾 torn tail。 */
    async rewriteEventLine(threadId: string, lineNumber: number, lineText: string): Promise<void> {
      const text = (await readLogText(threadId)) ?? '';
      const { lines, tornTail } = splitCommittedLines(text);
      if (!Number.isSafeInteger(lineNumber) || lineNumber < 1 || lineNumber > lines.length) {
        throw new Error(`event log has no line ${lineNumber}`);
      }
      lines[lineNumber - 1] = lineText;
      await writeLogText(threadId, `${lines.join('\n')}\n${tornTail}`);
    },

    /** 删除第 N 条完整行（1 起），保留末尾 torn tail。 */
    async deleteEventLine(threadId: string, lineNumber: number): Promise<void> {
      const text = (await readLogText(threadId)) ?? '';
      const { lines, tornTail } = splitCommittedLines(text);
      if (!Number.isSafeInteger(lineNumber) || lineNumber < 1 || lineNumber > lines.length) {
        throw new Error(`event log has no line ${lineNumber}`);
      }
      lines.splice(lineNumber - 1, 1);
      const prefix = lines.length === 0 ? '' : `${lines.join('\n')}\n`;
      await writeLogText(threadId, `${prefix}${tornTail}`);
    },

    /** 在第 N 条完整行位置插入一行（1 起，N=行数+1 表示追加），保留末尾 torn tail。 */
    async insertEventLine(threadId: string, lineNumber: number, lineText: string): Promise<void> {
      const text = (await readLogText(threadId)) ?? '';
      const { lines, tornTail } = splitCommittedLines(text);
      if (
        !Number.isSafeInteger(lineNumber)
        || lineNumber < 1
        || lineNumber > lines.length + 1
      ) {
        throw new Error(`event log cannot insert at line ${lineNumber}`);
      }
      lines.splice(lineNumber - 1, 0, lineText);
      await writeLogText(threadId, `${lines.join('\n')}\n${tornTail}`);
    },

    async deleteEventLog(threadId: string): Promise<void> {
      await rm(layoutOf(threadId).eventsFile, { force: true });
    },

    /** 列出该 Thread 目录中的文件名（用于断言无常驻临时文件/每事实文件）。 */
    async listThreadDirEntries(threadId: string): Promise<string[]> {
      try {
        return (await readdir(layoutOf(threadId).threadDir)).sort();
      } catch (error) {
        if (isEnoent(error)) return [];
        throw error;
      }
    },

    /** 取得该 Thread 的跨进程写锁（仅用于锁竞争/崩溃释放探针）。 */
    async acquireWriteLock(threadId: string): Promise<ThreadWriteLockHandle> {
      return await acquireThreadWriteLock(rootDir, threadId as ThreadId);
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

/** JSONL 文件 Adapter 的共享逻辑契约测试夹具：同一逻辑断言可驱动真实文件后端。 */
export function createFileStoreContractHarness(): LogicalStoreHarness {
  let rootDir: string | null = null;
  const ensureRoot = async (): Promise<string> => {
    if (rootDir === null) {
      rootDir = await mkdtemp(join(tmpdir(), 'agentdev-thread-contract-file-'));
    }
    return rootDir;
  };
  const adapterFor = (root: string) => new JsonlThreadStoreAdapter({ rootDir: root });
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
      await rm(jsonlThreadStoreLayout(root, threadId as ThreadId).snapshotFile, { force: true });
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
