/**
 * WO-16 JSONL 物理 Adapter 固定判据：
 * - 末尾无换行残片（torn tail）读取忽略、下一次追加截断修复；
 * - 截断尾部后未提交残片不进入已提交前缀，重试追加恢复连续日志；
 * - 完整损坏行仍按 corrupted_ledger 拒绝；
 * - 首次物化/已有日志不覆盖（并发物化唯一胜者）；
 * - 持有写锁的真实子进程被杀后另一进程立即接管继续追加；
 * - 存储根代际 6 与旧代际 5 拒绝、日志行格式与 position 连续。
 */

import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import {
  JsonlThreadStoreAdapter,
  ThreadEventStore,
  ThreadOwnedStoreError,
  commitThreadEvent,
  openJsonlThreadStore,
} from '../../src/core/thread-owned/index.js';
import type {
  EventEnvelope,
  ThreadEventCommitRequest,
  ThreadEventCommitResult,
} from '../../src/core/thread-owned/index.js';
import {
  THREAD_A,
  THREAD_B,
  inputAccepted,
  threadCreated,
} from './helpers.js';
import { createFileStoreTestSupport } from './file-store-test-support.js';
import { MemoryThreadStoreAdapter } from './fixtures/memory-store-adapter.js';
import { tsxLoaderArgs } from './wo08-helpers.js';

const roots: string[] = [];
const children: ChildProcessWithoutNullStreams[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => {
        child.once('close', () => resolve());
        setTimeout(() => resolve(), 1000);
      });
    }
  }
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-thread-jsonl-'));
  roots.push(root);
  return root;
}

function committed(result: ThreadEventCommitResult) {
  expect(result.status).toBe('committed');
  if (result.status !== 'committed') {
    throw new Error(`expected committed, got ${result.status}`);
  }
  return result;
}

function factFromRequest(request: ThreadEventCommitRequest): EventEnvelope {
  const result = commitThreadEvent([], request);
  if (result.status !== 'committed') {
    throw new Error(`expected committed fact, got ${result.status}`);
  }
  return result.fact;
}

async function seedTwoFacts(store: ThreadEventStore, tag: string): Promise<EventEnvelope[]> {
  const created = committed(
    await store.commit(
      threadCreated({
        threadId: THREAD_A,
        expectedPosition: 1,
        idempotencyKey: `k-create-${tag}`,
        eventId: `e-create-${tag}`,
        initialSessionId: 's0',
        generation: 1,
      }),
    ),
  );
  const accepted = committed(
    await store.commit(
      inputAccepted({
        threadId: THREAD_A,
        expectedPosition: 2,
        idempotencyKey: `k-in-${tag}`,
        eventId: `e-in-${tag}`,
        cause: 'input',
        inputId: `in-${tag}`,
      }),
    ),
  );
  return [created.fact, accepted.fact];
}

async function assertContiguousJsonl(
  support: ReturnType<typeof createFileStoreTestSupport>,
  expectedLength: number,
): Promise<void> {
  const lines = await support.readEventLines(THREAD_A);
  expect(lines).toHaveLength(expectedLength);
  const positions: number[] = [];
  for (const line of lines) {
    const parsed = JSON.parse(line) as { readonly position?: unknown };
    expect(typeof parsed.position).toBe('number');
    positions.push(parsed.position as number);
  }
  expect(positions).toEqual(
    Array.from({ length: expectedLength }, (_, index) => index + 1),
  );
  expect(await support.countEventLines(THREAD_A)).toBe(expectedLength);
  const raw = (await support.readEventLogText(THREAD_A)) as string;
  expect(raw.endsWith('\n')).toBe(true);
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

interface LockHolder {
  readonly child: ChildProcessWithoutNullStreams;
  readonly ready: Promise<void>;
}

function spawnLockHolder(rootDir: string, threadId: string): LockHolder {
  const workerScript = fileURLToPath(
    new URL('./fixtures/lock-holder-worker.ts', import.meta.url),
  );
  const child = spawn(process.execPath, tsxLoaderArgs(workerScript), {
    env: {
      ...process.env,
      WO16_LOCK_HOLDER_INPUT: JSON.stringify({ rootDir, threadId }),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.push(child);
  let stderrText = '';
  child.stderr.on('data', (chunk: Buffer | string) => {
    stderrText += chunk.toString();
  });
  const ready = new Promise<void>((resolve, reject) => {
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      if (!line.startsWith('@@WO16LOCK@@')) return;
      const message = JSON.parse(line.slice('@@WO16LOCK@@'.length)) as { readonly type?: string };
      if (message.type === 'ready') resolve();
    });
    child.once('error', (error) => reject(error));
    child.once('close', (code, signal) => {
      reject(new Error(`lock holder closed before ready (code=${code}, signal=${signal}): ${stderrText}`));
    });
  });
  return { child, ready };
}

describe('thread-owned JSONL physical adapter (WO-16)', () => {
  it('ignores a torn tail on read and truncates it before the next append', async () => {
    const root = await freshRoot();
    const support = createFileStoreTestSupport(root);
    const store = openJsonlThreadStore({ rootDir: root });
    const prefix = await seedTwoFacts(store, 'torn');

    await support.appendEventFragment(
      THREAD_A,
      '{"type":"assistant/chunk","seq":8,"ti',
    );
    const withTornTail = await support.readEventLogText(THREAD_A);
    expect((withTornTail as string).endsWith('"ti')).toBe(true);

    // 读取忽略末尾无换行残片，不把半行当成损坏记录。
    const reopened = openJsonlThreadStore({ rootDir: root });
    expect(await reopened.readCommittedPrefix(THREAD_A)).toEqual(prefix);
    expect(await support.countEventLines(THREAD_A)).toBe(2);

    // 下一次追加在锁内先截断 torn tail，再写入完整新行。
    const third = committed(
      await store.commit(
        inputAccepted({
          threadId: THREAD_A,
          expectedPosition: 3,
          idempotencyKey: 'k-in-torn-3',
          eventId: 'e-in-torn-3',
          cause: 'input',
          inputId: 'in-torn-3',
        }),
      ),
    );
    expect(third.fact.position).toBe(3);
    const repairedText = (await support.readEventLogText(THREAD_A)) as string;
    expect(repairedText).not.toContain('assistant/chunk');
    await assertContiguousJsonl(support, 3);
    expect(await openJsonlThreadStore({ rootDir: root }).readCommittedPrefix(THREAD_A)).toEqual([
      ...prefix,
      third.fact,
    ]);
  });

  it('drops a truncated last line as torn tail and repairs it on retry', async () => {
    const root = await freshRoot();
    const support = createFileStoreTestSupport(root);
    const store = openJsonlThreadStore({ rootDir: root });
    const prefix = await seedTwoFacts(store, 'truncated');
    const rawBefore = (await support.readEventLogText(THREAD_A)) as string;

    // 去掉最后一个换行符：最后一条事实成为无换行残片，读取时视为未提交。
    await support.truncateEventLogLength(
      THREAD_A,
      Buffer.byteLength(rawBefore, 'utf8') - 1,
    );
    expect(await support.countEventLines(THREAD_A)).toBe(1);
    expect(await openJsonlThreadStore({ rootDir: root }).readCommittedPrefix(THREAD_A)).toEqual([
      prefix[0],
    ]);

    const replacement = committed(
      await store.commit(
        inputAccepted({
          threadId: THREAD_A,
          expectedPosition: 2,
          idempotencyKey: 'k-in-retry-2',
          eventId: 'e-in-retry-2',
          cause: 'input',
          inputId: 'in-retry-2',
        }),
      ),
    );
    expect(replacement.fact.position).toBe(2);
    await assertContiguousJsonl(support, 2);
    expect(await openJsonlThreadStore({ rootDir: root }).readCommittedPrefix(THREAD_A)).toEqual([
      prefix[0],
      replacement.fact,
    ]);
  });

  it('still rejects a complete corrupted line as corrupted_ledger', async () => {
    const root = await freshRoot();
    const support = createFileStoreTestSupport(root);
    const store = openJsonlThreadStore({ rootDir: root });
    const prefix = await seedTwoFacts(store, 'corrupt');
    committed(
      await store.commit(
        inputAccepted({
          threadId: THREAD_A,
          expectedPosition: 3,
          idempotencyKey: 'k-in-corrupt-3',
          eventId: 'e-in-corrupt-3',
          cause: 'input',
          inputId: 'in-corrupt-3',
        }),
      ),
    );

    await support.rewriteEventLine(THREAD_A, 2, '{"truncated":');
    await expect(store.readCommittedPrefix(THREAD_A)).rejects.toMatchObject({
      name: 'ThreadOwnedStoreError',
      code: 'corrupted_ledger',
      reason: 'invalid_event',
    });

    // 附加字段、跨线程与缺号同样显式失败。
    await support.rewriteEventLine(
      THREAD_A,
      2,
      JSON.stringify({ ...structuredClone(prefix[1]), extra: 'nope' }),
    );
    await expect(store.readCommittedPrefix(THREAD_A)).rejects.toMatchObject({
      code: 'corrupted_ledger',
      reason: 'invalid_event',
    });

    await support.rewriteEventLine(
      THREAD_A,
      2,
      JSON.stringify({ ...structuredClone(prefix[1]), threadId: THREAD_B }),
    );
    await expect(store.readCommittedPrefix(THREAD_A)).rejects.toMatchObject({
      code: 'corrupted_ledger',
      reason: 'thread_mismatch',
    });

    await support.deleteEventLine(THREAD_A, 2);
    await expect(store.readCommittedPrefix(THREAD_A)).rejects.toMatchObject({
      code: 'corrupted_ledger',
      reason: 'out_of_order',
    });
  });

  it('never overwrites an existing event log on first materialization', async () => {
    const root = await freshRoot();
    const support = createFileStoreTestSupport(root);
    const store = openJsonlThreadStore({ rootDir: root });
    await seedTwoFacts(store, 'existing');
    const before = await support.readEventLogText(THREAD_A);
    const adapter = new JsonlThreadStoreAdapter({ rootDir: root });

    // 同位置重复物化（不同内容）必须返回 false，且已有日志逐字节不变。
    const duplicatePosition = factFromRequest(
      threadCreated({
        threadId: THREAD_A,
        expectedPosition: 1,
        idempotencyKey: 'k-forged-1',
        eventId: 'e-forged-1',
        initialSessionId: 'forged',
        generation: 9,
      }),
    );
    expect(await adapter.appendCommittedFact(THREAD_A, duplicatePosition)).toBe(false);
    expect(await support.readEventLogText(THREAD_A)).toBe(before);

    // 并发首次物化同一 Thread/position：只有一个胜者，日志只有一条完整行。
    const freshThread = 'thread-jsonl-race';
    const requestA = threadCreated({
      threadId: freshThread,
      expectedPosition: 1,
      idempotencyKey: 'k-race-a',
      eventId: 'e-race-a',
      initialSessionId: 's-a',
      generation: 1,
    });
    const requestB = threadCreated({
      threadId: freshThread,
      expectedPosition: 1,
      idempotencyKey: 'k-race-b',
      eventId: 'e-race-b',
      initialSessionId: 's-b',
      generation: 1,
    });
    const [left, right] = await Promise.all([
      new JsonlThreadStoreAdapter({ rootDir: root }).appendCommittedFact(
        freshThread,
        factFromRequest(requestA),
      ),
      new JsonlThreadStoreAdapter({ rootDir: root }).appendCommittedFact(
        freshThread,
        factFromRequest(requestB),
      ),
    ]);
    expect([left, right].filter(Boolean)).toHaveLength(1);
    const raceLines = await support.readEventLines(freshThread);
    expect(raceLines).toHaveLength(1);
    expect(((await support.readEventLogText(freshThread)) as string).endsWith('\n')).toBe(true);
    expect(await openJsonlThreadStore({ rootDir: root }).readCommittedPrefix(freshThread)).toHaveLength(1);

    // Thread 目录里不残留临时文件或每事实文件（语义断言：只剩日志与快照两个文件）。
    expect(await support.listThreadDirEntries(THREAD_A)).toHaveLength(2);
  });

  it('releases the write lock immediately after the holder process is killed', async () => {
    const root = await freshRoot();
    const store = openJsonlThreadStore({ rootDir: root });
    const prefix = await seedTwoFacts(store, 'lock');

    const holder = spawnLockHolder(root, THREAD_A);
    await holder.ready;

    let settled = false;
    const pending = store
      .commit(
        inputAccepted({
          threadId: THREAD_A,
          expectedPosition: 3,
          idempotencyKey: 'k-after-kill',
          eventId: 'e-after-kill',
          cause: 'input',
          inputId: 'in-after-kill',
        }),
      )
      .then((result) => {
        settled = true;
        return result;
      });

    // 锁被持有期间另一个进程（当前测试进程）的追加必须等待。
    await sleep(150);
    expect(settled).toBe(false);

    holder.child.kill('SIGKILL');
    await new Promise<void>((resolve) => {
      holder.child.once('close', () => resolve());
    });

    const result = await pending;
    expect(result.status).toBe('committed');
    if (result.status !== 'committed') {
      throw new Error(`expected committed after lock release, got ${result.status}`);
    }
    expect(result.fact.position).toBe(3);
    const support = createFileStoreTestSupport(root);
    await assertContiguousJsonl(support, 3);
    expect(await openJsonlThreadStore({ rootDir: root }).readCommittedPrefix(THREAD_A)).toEqual([
      ...prefix,
      result.fact,
    ]);
  }, 15_000);

  it('rejects generation 5 roots without rewriting and initializes generation 6', async () => {
    const root = await freshRoot();
    const support = createFileStoreTestSupport(root);
    const store = openJsonlThreadStore({ rootDir: root });
    await seedTwoFacts(store, 'generation');
    expect(await support.readRootMarker()).toBe(
      JSON.stringify({ formatGeneration: 6 }),
    );

    await support.writeRootMarker(JSON.stringify({ formatGeneration: 5 }));
    const before = await support.rootTreeSnapshot();
    const reopened = openJsonlThreadStore({ rootDir: root });
    await expect(reopened.readCommittedPrefix(THREAD_A)).rejects.toBeInstanceOf(
      ThreadOwnedStoreError,
    );
    await expect(reopened.readCommittedPrefix(THREAD_A)).rejects.toMatchObject({
      code: 'unsupported_storage_generation',
    });
    await expect(
      reopened.commit(
        threadCreated({
          threadId: THREAD_B,
          expectedPosition: 1,
          idempotencyKey: 'k-gen4-b',
          eventId: 'e-gen4-b',
          initialSessionId: 's0',
          generation: 1,
        }),
      ),
    ).rejects.toMatchObject({ code: 'unsupported_storage_generation' });
    expect(await support.rootTreeSnapshot()).toEqual(before);
    expect(await support.readRootMarker()).toBe(JSON.stringify({ formatGeneration: 5 }));
  });

  it('committedFactsVersion and projectionSnapshotVersion: opaque tokens that change with file versions, missing before files exist, null for adapters without file semantics', async () => {
    const root = await freshRoot();
    const adapter = new JsonlThreadStoreAdapter({ rootDir: root });
    const store = openJsonlThreadStore({ rootDir: root });

    // 尚无事件/快照文件：固定令牌 'missing'（空事实集的一种版本），不抛错。
    expect(await adapter.committedFactsVersion?.(THREAD_A)).toBe('missing');
    expect(await store.committedFactsVersion(THREAD_A)).toBe('missing');
    expect(await adapter.projectionSnapshotVersion?.(THREAD_A)).toBe('missing');

    committed(
      await store.commit(
        threadCreated({
          threadId: THREAD_A,
          expectedPosition: 1,
          idempotencyKey: 'k-ver-1',
          eventId: 'e-ver-1',
          initialSessionId: 's0',
          generation: 1,
        }),
      ),
    );
    const afterFirst = await store.committedFactsVersion(THREAD_A);
    expect(typeof afterFirst).toBe('string');
    expect(afterFirst).not.toBe('missing');
    // 不透明：不泄露路径、文件名或布局。
    expect(afterFirst).not.toMatch(/[/\\]/);
    expect(afterFirst).not.toContain('events');
    expect(afterFirst).not.toContain(root);
    const snapshotAfterFirst = await adapter.projectionSnapshotVersion?.(THREAD_A);
    expect(typeof snapshotAfterFirst).toBe('string');
    expect(snapshotAfterFirst).not.toBe('missing');
    expect(snapshotAfterFirst).not.toMatch(/[/\\]/);
    expect(snapshotAfterFirst).not.toContain('projection');
    expect(snapshotAfterFirst).not.toContain(root);

    committed(
      await store.commit(
        inputAccepted({
          threadId: THREAD_A,
          expectedPosition: 2,
          idempotencyKey: 'k-ver-2',
          eventId: 'e-ver-2',
          cause: 'input',
          inputId: 'in-ver-2',
        }),
      ),
    );
    // 事件日志只追加 ⇒ 追加后令牌必变（逻辑层据此判定 journal/派生投影是否陈旧）。
    expect(await store.committedFactsVersion(THREAD_A)).not.toBe(afterFirst);
    // 快照随提交重写 ⇒ 快照令牌同样变化（逻辑层据此重新确认恢复结果）。
    expect(await adapter.projectionSnapshotVersion?.(THREAD_A)).not.toBe(snapshotAfterFirst);

    // 无文件语义的适配器：ThreadEventStore 透传为 null，逻辑层不跨请求缓存。
    const memoryStore = new ThreadEventStore({ adapter: new MemoryThreadStoreAdapter() });
    expect(await memoryStore.committedFactsVersion(THREAD_B)).toBeNull();
  });
});
