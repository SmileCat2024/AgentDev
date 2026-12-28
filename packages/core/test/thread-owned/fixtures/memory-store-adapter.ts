/**
 * 第二物理 Adapter 替身（内存）：只实现 `ThreadStoreAdapter` 接口，用于证明
 * 逻辑 Thread Store 与逻辑契约测试不依赖目录文件物理布局。
 *
 * 事实与投影缓存都以 JSON 文本保存并在读取时重新解析，保持与文件 Adapter
 * 相同的“每次读取返回独立值、调用方修改不能污染后续读取”语义；同一份
 * backing 可被多个 Adapter / Store 实例共享以模拟重启。
 */

import {
  ThreadEventStore,
  ThreadOwnedStoreError,
  ThreadOwnedValidationError,
} from '../../../src/core/thread-owned/index.js';
import type {
  EventEnvelope,
  ThreadId,
  ThreadProjectionSnapshot,
  ThreadProjectionSnapshotLoad,
  ThreadStoreAdapter,
} from '../../../src/core/thread-owned/index.js';
import type { LogicalStoreHarness } from '../logical-store-contract.js';

export interface MemoryStoreBacking {
  readonly threads: Map<string, string[]>;
  readonly snapshots: Map<string, string>;
  readonly rootReady: { value: boolean };
}

export function createMemoryStoreBacking(): MemoryStoreBacking {
  return {
    threads: new Map<string, string[]>(),
    snapshots: new Map<string, string>(),
    rootReady: { value: false },
  };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function assertThreadId(threadId: ThreadId): void {
  if (!isNonEmptyString(threadId)) {
    throw new ThreadOwnedValidationError('missing_thread', 'threadId must be a non-empty string');
  }
}

export class MemoryThreadStoreAdapter implements ThreadStoreAdapter {
  readonly backing: MemoryStoreBacking;

  constructor(backing: MemoryStoreBacking = createMemoryStoreBacking()) {
    this.backing = backing;
  }

  async ensureStorageReady(): Promise<void> {
    this.backing.rootReady.value = true;
  }

  async readCommittedFacts(threadId: ThreadId): Promise<readonly EventEnvelope[]> {
    assertThreadId(threadId);
    const entries = this.backing.threads.get(threadId) ?? [];
    const facts: unknown[] = [];
    for (let index = 0; index < entries.length; index++) {
      const text = entries[index];
      if (typeof text !== 'string') {
        throw new ThreadOwnedStoreError(
          'corrupted_ledger',
          `thread "${threadId}" event ledger is not contiguous: expected position ${index + 1}`,
          { threadId, reason: 'out_of_order' },
        );
      }
      try {
        facts.push(JSON.parse(text));
      } catch (error) {
        throw new ThreadOwnedStoreError(
          'corrupted_ledger',
          `thread "${threadId}" stored fact ${index + 1}: invalid JSON (${String(error)})`,
          { threadId, reason: 'invalid_event' },
        );
      }
    }
    return facts as EventEnvelope[];
  }

  async appendCommittedFact(threadId: ThreadId, fact: EventEnvelope): Promise<boolean> {
    assertThreadId(threadId);
    const position = fact?.position;
    if (!isPositiveSafeInteger(position)) {
      throw new ThreadOwnedStoreError(
        'corrupted_ledger',
        'fact position must be a positive safe integer',
        { threadId, reason: 'invalid_event' },
      );
    }
    const entries = [...(this.backing.threads.get(threadId) ?? [])];
    if (entries[position - 1] !== undefined) return false;
    entries[position - 1] = JSON.stringify(fact);
    this.backing.threads.set(threadId, entries);
    return true;
  }

  async readProjectionSnapshot(threadId: ThreadId): Promise<ThreadProjectionSnapshotLoad> {
    assertThreadId(threadId);
    const text = this.backing.snapshots.get(threadId);
    if (text === undefined) return { status: 'missing' };
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { status: 'invalid', reason: 'snapshot JSON is invalid' };
    }
    if (
      typeof parsed !== 'object'
      || parsed === null
      || Array.isArray(parsed)
      || (parsed as { threadId?: unknown }).threadId !== threadId
    ) {
      return { status: 'invalid', reason: 'snapshot shape is invalid' };
    }
    return { status: 'valid', snapshot: parsed as ThreadProjectionSnapshot };
  }

  async writeProjectionSnapshot(
    threadId: ThreadId,
    snapshot: ThreadProjectionSnapshot,
  ): Promise<void> {
    assertThreadId(threadId);
    this.backing.snapshots.set(threadId, JSON.stringify(snapshot));
  }

  deleteProjectionSnapshotForTest(threadId: ThreadId): void {
    this.backing.snapshots.delete(threadId);
  }
}

export function createMemoryStoreContractHarness(): LogicalStoreHarness {
  const backing = createMemoryStoreBacking();
  const adapter = () => new MemoryThreadStoreAdapter(backing);
  return {
    async open(options) {
      return new ThreadEventStore({
        adapter: adapter(),
        ...(options?.commitBarrier === undefined ? {} : { commitBarrier: options.commitBarrier }),
      });
    },
    async readProjectionSnapshot(threadId) {
      const load = await adapter().readProjectionSnapshot(threadId);
      return load.status === 'valid' ? load.snapshot : null;
    },
    async writeProjectionSnapshot(threadId, snapshot) {
      await adapter().writeProjectionSnapshot(threadId, snapshot);
    },
    async dropProjectionSnapshot(threadId) {
      backing.snapshots.delete(threadId);
    },
    async close() {
      backing.threads.clear();
      backing.snapshots.clear();
    },
  };
}
