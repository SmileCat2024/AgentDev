/**
 * 读取缓存固定判据：按已提交版本令牌复用已验证 journal / 派生投影。
 *
 * 覆盖：
 * - 同一版本重复读取命中（不重复读取、解析、折叠事实账本）；
 * - append 后缓存失效，读取反映新事实并重新建立缓存；
 * - 外部文件/其他 Store 追加导致版本变化后失效；
 * - 损坏账本不被陈旧缓存掩盖，始终显式失败，修复后恢复可读；
 * - 大账本等价 benchmark：重复读取不触发全量重读，耗时显著低于首次读取。
 */

import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import {
  JsonlThreadStoreAdapter,
  ThreadEventStore,
  ThreadOwnedStoreError,
  commitThreadEvent,
  openJsonlThreadStore,
} from '../../src/core/thread-owned/index.js';
import type {
  EventEnvelope,
  ThreadId,
  ThreadProjectionRecovery,
} from '../../src/core/thread-owned/index.js';
import {
  THREAD_A,
  featureStateCaptured,
  inputAccepted,
  oracleProjection,
  threadCreated,
} from './helpers.js';
import { createFileStoreTestSupport } from './file-store-test-support.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-thread-read-cache-'));
  roots.push(root);
  return root;
}

function committed(result: Awaited<ReturnType<ThreadEventStore['commit']>>) {
  expect(result.status).toBe('committed');
  if (result.status !== 'committed') {
    throw new Error(`expected committed, got ${result.status}`);
  }
  return result;
}

/** 统计逻辑层真正落到 Adapter 的全量事实读取次数。 */
class CountingJsonlAdapter extends JsonlThreadStoreAdapter {
  readCommittedFactsCalls = 0;

  override async readCommittedFacts(threadId: ThreadId): Promise<readonly EventEnvelope[]> {
    this.readCommittedFactsCalls += 1;
    return await super.readCommittedFacts(threadId);
  }
}

async function seedThreeFacts(store: ThreadEventStore): Promise<void> {
  committed(
    await store.commit(
      threadCreated({
        threadId: THREAD_A,
        expectedPosition: 1,
        idempotencyKey: 'k-cache-create',
        eventId: 'e-cache-create',
        initialSessionId: 's0',
        generation: 1,
      }),
    ),
  );
  committed(
    await store.commit(
      featureStateCaptured({
        threadId: THREAD_A,
        expectedPosition: 2,
        idempotencyKey: 'k-cache-state',
        eventId: 'e-cache-state',
        version: 1,
        parentVersion: null,
        source: { sessionId: 's0', generation: 1 },
        snapshot: { nested: { count: 1 } },
      }),
    ),
  );
  committed(
    await store.commit(
      inputAccepted({
        threadId: THREAD_A,
        expectedPosition: 3,
        idempotencyKey: 'k-cache-input',
        eventId: 'e-cache-input',
        cause: 'input',
        inputId: 'in-cache-1',
      }),
    ),
  );
}

describe('thread-owned store read cache', () => {
  it('reuses validated journal and derived projections on repeated reads of the same committed version', async () => {
    const root = await freshRoot();
    const adapter = new CountingJsonlAdapter({ rootDir: root });
    const store = new ThreadEventStore({ adapter });
    await seedThreeFacts(store);
    adapter.readCommittedFactsCalls = 0;

    const prefixFirst = await store.readCommittedPrefix(THREAD_A);
    expect(prefixFirst).toHaveLength(3);
    expect(adapter.readCommittedFactsCalls).toBe(1);
    const prefixSecond = await store.readCommittedPrefix(THREAD_A);
    expect(prefixSecond).toEqual(prefixFirst);
    expect(adapter.readCommittedFactsCalls).toBe(1);

    const projectionFirst = await store.readProjection(THREAD_A);
    const projectionSecond = await store.readProjection(THREAD_A);
    expect(projectionSecond).toEqual(projectionFirst);
    expect(adapter.readCommittedFactsCalls).toBe(1);

    const featuresFirst = await store.readFeatureStates(THREAD_A);
    expect(adapter.readCommittedFactsCalls).toBe(1);
    const featuresSecond = await store.readFeatureStates(THREAD_A);
    expect(featuresSecond).toEqual(featuresFirst);
    expect(adapter.readCommittedFactsCalls).toBe(1);

    // 值快照语义不因缓存命中改变：修改读回对象不污染后续读取。
    const mutable = featuresSecond.versions[0]!.snapshot as { nested: { count: number } };
    mutable.nested.count = 777;
    const featuresThird = await store.readFeatureStates(THREAD_A);
    expect(
      (featuresThird.versions[0]!.snapshot as { nested: { count: number } }).nested.count,
    ).toBe(1);
    expect(adapter.readCommittedFactsCalls).toBe(1);

    // 冻结派生投影同版本命中时复用同一已校验值，不重新折叠事实。
    const compositionFirst = await store.readComposition(THREAD_A);
    const compositionSecond = await store.readComposition(THREAD_A);
    expect(compositionSecond).toBe(compositionFirst);
    const toolOutcomesFirst = await store.readToolOutcomes(THREAD_A);
    const toolOutcomesSecond = await store.readToolOutcomes(THREAD_A);
    expect(toolOutcomesSecond).toBe(toolOutcomesFirst);
    expect(adapter.readCommittedFactsCalls).toBe(1);
  });

  it('invalidates cached journal and derived projections after append on the same store', async () => {
    const root = await freshRoot();
    const adapter = new CountingJsonlAdapter({ rootDir: root });
    const store = new ThreadEventStore({ adapter });
    await seedThreeFacts(store);
    adapter.readCommittedFactsCalls = 0;

    await store.readProjection(THREAD_A);
    await store.readFeatureStates(THREAD_A);
    expect(adapter.readCommittedFactsCalls).toBe(1);

    committed(
      await store.commit(
        inputAccepted({
          threadId: THREAD_A,
          expectedPosition: 4,
          idempotencyKey: 'k-cache-input-2',
          eventId: 'e-cache-input-2',
          cause: 'input',
          inputId: 'in-cache-2',
        }),
      ),
    );
    // 提交前已命中缓存，追加本身不再全量读；但事实已发布，旧版本缓存必须失效。
    expect(adapter.readCommittedFactsCalls).toBe(1);

    const prefix = await store.readCommittedPrefix(THREAD_A);
    expect(prefix).toHaveLength(4);
    expect(adapter.readCommittedFactsCalls).toBe(2);

    const projection = await store.readProjection(THREAD_A);
    expect(projection.through).toBe(4);
    expect(projection.pendingInputIds).toEqual(['in-cache-1', 'in-cache-2']);
    expect(adapter.readCommittedFactsCalls).toBe(2);

    // 新版本重新建立缓存，随后重复读取再次命中。
    await store.readProjection(THREAD_A);
    await store.readFeatureStates(THREAD_A);
    await store.readCommittedPrefix(THREAD_A);
    expect(adapter.readCommittedFactsCalls).toBe(2);
  });

  it('invalidates when another store or an external file change advances the committed version', async () => {
    const root = await freshRoot();
    const adapter = new CountingJsonlAdapter({ rootDir: root });
    const store = new ThreadEventStore({ adapter });
    await seedThreeFacts(store);
    adapter.readCommittedFactsCalls = 0;
    const cachedPrefix = await store.readCommittedPrefix(THREAD_A);
    expect(cachedPrefix).toHaveLength(3);
    expect(adapter.readCommittedFactsCalls).toBe(1);

    // 另一个 Store 实例（等价外部进程）追加事实并写入快照。
    const other = openJsonlThreadStore({ rootDir: root });
    committed(
      await other.commit(
        inputAccepted({
          threadId: THREAD_A,
          expectedPosition: 4,
          idempotencyKey: 'k-cache-other',
          eventId: 'e-cache-other',
          cause: 'input',
          inputId: 'in-cache-other',
        }),
      ),
    );

    const afterOther = await store.readCommittedPrefix(THREAD_A);
    expect(afterOther).toHaveLength(4);
    expect(adapter.readCommittedFactsCalls).toBe(2);
    const projection = await store.readProjection(THREAD_A);
    expect(projection.through).toBe(4);
    expect(projection.pendingInputIds).toContain('in-cache-other');
    expect(adapter.readCommittedFactsCalls).toBe(2);

    // 直接改写事件日志（不经过任何 Store）也必须被版本令牌捕获。
    const externalRequest = inputAccepted({
      threadId: THREAD_A,
      expectedPosition: 5,
      idempotencyKey: 'k-cache-external',
      eventId: 'e-cache-external',
      cause: 'input',
      inputId: 'in-cache-external',
    });
    const materialized = commitThreadEvent(afterOther, externalRequest);
    expect(materialized.status).toBe('committed');
    if (materialized.status !== 'committed') throw new Error('expected committed fact');
    const support = createFileStoreTestSupport(root);
    await support.appendEventLine(THREAD_A, JSON.stringify(materialized.fact));

    // 再次读取：命中过一次的新版本缓存仍然必须因外部追加而失效。
    const afterExternal = await store.readCommittedPrefix(THREAD_A);
    expect(afterExternal).toHaveLength(5);
    expect(afterExternal[4]!.eventId).toBe('e-cache-external');
    expect(adapter.readCommittedFactsCalls).toBe(3);

    const staleSnapshotRecovery: ThreadProjectionRecovery = await store.recoverProjection(THREAD_A);
    expect(staleSnapshotRecovery.projection.through).toBe(5);
    expect(staleSnapshotRecovery.projection.pendingInputIds).toEqual([
      'in-cache-1',
      'in-cache-other',
      'in-cache-external',
    ]);
    expect(adapter.readCommittedFactsCalls).toBe(3);

    const callsAfterRecovery = adapter.readCommittedFactsCalls;
    await store.readProjection(THREAD_A);
    await store.readFeatureStates(THREAD_A);
    expect(adapter.readCommittedFactsCalls).toBe(callsAfterRecovery);
  });

  it('never lets a stale cache mask a corrupted ledger and recovers after repair', async () => {
    const root = await freshRoot();
    const support = createFileStoreTestSupport(root);
    const adapter = new CountingJsonlAdapter({ rootDir: root });
    const store = new ThreadEventStore({ adapter });
    await seedThreeFacts(store);
    adapter.readCommittedFactsCalls = 0;

    const before = await store.readCommittedPrefix(THREAD_A);
    await store.readProjection(THREAD_A);
    await store.readFeatureStates(THREAD_A);
    expect(adapter.readCommittedFactsCalls).toBe(1);

    const originalLines = await support.readEventLines(THREAD_A);
    await support.rewriteEventLine(THREAD_A, 2, '{"truncated":');

    const expectCorrupted = async (promise: Promise<unknown>): Promise<void> => {
      await expect(promise).rejects.toBeInstanceOf(ThreadOwnedStoreError);
      await expect(promise).rejects.toMatchObject({ code: 'corrupted_ledger' });
    };
    await expectCorrupted(store.readCommittedPrefix(THREAD_A));
    await expectCorrupted(store.readProjection(THREAD_A));
    await expectCorrupted(store.readFeatureStates(THREAD_A));
    // 重复读取仍显式失败：损坏结果没有被登记成缓存。
    await expectCorrupted(store.readCommittedPrefix(THREAD_A));
    await expectCorrupted(store.readProjection(THREAD_A));
    expect(adapter.readCommittedFactsCalls).toBeGreaterThan(1);

    await support.rewriteEventLine(THREAD_A, 2, originalLines[1]!);
    const repaired = await store.readCommittedPrefix(THREAD_A);
    expect(repaired).toEqual(before);
    expect(await store.readProjection(THREAD_A)).toEqual(oracleProjection(repaired));
    expect((await store.readFeatureStates(THREAD_A)).through).toBe(3);
  });

  it('benchmark: a real ~9.5MB / 3368-fact ledger serves repeated reads from the version cache', async () => {
    const root = await freshRoot();
    const support = createFileStoreTestSupport(root);
    const seeder = openJsonlThreadStore({ rootDir: root });
    await seeder.readCommittedPrefix(THREAD_A);

    const factCount = 3368;
    const textPadding = 'x'.repeat(2700);
    const lines: string[] = [];
    let featureVersion = 0;
    for (let position = 1; position <= factCount; position++) {
      const base = {
        threadId: THREAD_A,
        position,
        eventId: `bench-e-${position}`,
        idempotencyKey: `bench-k-${position}`,
        cause: 'benchmark',
      };
      if (position === 1) {
        lines.push(JSON.stringify({
          ...base,
          kind: 'thread.created',
          payload: { initialSessionId: 's0', generation: 1 },
        }));
      } else if (position % 100 === 0) {
        featureVersion += 1;
        lines.push(JSON.stringify({
          ...base,
          kind: 'feature.state.captured',
          payload: {
            featureId: 'feature-bench',
            scope: 'thread-scope',
            version: featureVersion,
            parentVersion: featureVersion === 1 ? null : featureVersion - 1,
            source: { sessionId: 's0', generation: 1 },
            restoreReason: 'benchmark',
            snapshot: { cursor: featureVersion },
          },
        }));
      } else {
        lines.push(JSON.stringify({
          ...base,
          kind: 'input.accepted',
          payload: {
            inputId: `bench-in-${position}`,
            text: `${position}:${textPadding}`,
          },
        }));
      }
    }
    const content = `${lines.join('\n')}\n`;
    const ledgerBytes = Buffer.byteLength(content, 'utf8');
    expect(ledgerBytes).toBeGreaterThan(8 * 1024 * 1024);
    await support.writeEventLogText(THREAD_A, content);

    const repeatedReads = 10;

    // 每个入口使用独立 Store 实例，首次读取均为冷版本（读/解析/折叠全量账本）。
    const projectionAdapter = new CountingJsonlAdapter({ rootDir: root });
    const projectionStore = new ThreadEventStore({ adapter: projectionAdapter });
    const firstProjectionStart = performance.now();
    const firstProjection = await projectionStore.readProjection(THREAD_A);
    const firstProjectionMs = performance.now() - firstProjectionStart;
    expect(firstProjection.through).toBe(factCount);
    expect(projectionAdapter.readCommittedFactsCalls).toBe(1);
    const repeatedProjectionStart = performance.now();
    for (let index = 0; index < repeatedReads; index++) {
      const projected = await projectionStore.readProjection(THREAD_A);
      expect(projected.through).toBe(factCount);
    }
    const repeatedProjectionMs = performance.now() - repeatedProjectionStart;
    expect(projectionAdapter.readCommittedFactsCalls).toBe(1);

    const featureAdapter = new CountingJsonlAdapter({ rootDir: root });
    const featureStore = new ThreadEventStore({ adapter: featureAdapter });
    const firstFeatureStart = performance.now();
    const firstFeatures = await featureStore.readFeatureStates(THREAD_A);
    const firstFeatureMs = performance.now() - firstFeatureStart;
    expect(firstFeatures.versions).toHaveLength(featureVersion);
    expect(featureAdapter.readCommittedFactsCalls).toBe(1);
    const repeatedFeatureStart = performance.now();
    for (let index = 0; index < repeatedReads; index++) {
      const states = await featureStore.readFeatureStates(THREAD_A);
      expect(states.versions).toHaveLength(featureVersion);
    }
    const repeatedFeatureMs = performance.now() - repeatedFeatureStart;
    expect(featureAdapter.readCommittedFactsCalls).toBe(1);

    const prefixAdapter = new CountingJsonlAdapter({ rootDir: root });
    const prefixStore = new ThreadEventStore({ adapter: prefixAdapter });
    const firstPrefixStart = performance.now();
    const prefix = await prefixStore.readCommittedPrefix(THREAD_A);
    const firstPrefixMs = performance.now() - firstPrefixStart;
    expect(prefix).toHaveLength(factCount);
    expect(prefixAdapter.readCommittedFactsCalls).toBe(1);
    const repeatedPrefixStart = performance.now();
    for (let index = 0; index < repeatedReads; index++) {
      const next = await prefixStore.readCommittedPrefix(THREAD_A);
      expect(next).toHaveLength(factCount);
    }
    const repeatedPrefixMs = performance.now() - repeatedPrefixStart;
    expect(prefixAdapter.readCommittedFactsCalls).toBe(1);

    console.log(
      `[read-cache benchmark] ledgerBytes=${ledgerBytes} facts=${factCount} ` +
        `firstProjectionMs=${firstProjectionMs.toFixed(1)} ` +
        `repeatProjectionAvgMs=${(repeatedProjectionMs / repeatedReads).toFixed(1)} ` +
        `firstFeatureMs=${firstFeatureMs.toFixed(1)} ` +
        `repeatFeatureAvgMs=${(repeatedFeatureMs / repeatedReads).toFixed(1)} ` +
        `firstPrefixMs=${firstPrefixMs.toFixed(1)} ` +
        `repeatPrefixAvgMs=${(repeatedPrefixMs / repeatedReads).toFixed(1)}`,
    );

    // 重复读取只做 stat + 已校验 journal/派生投影复用，不再读/解析/折叠全量账本。
    expect(repeatedProjectionMs / repeatedReads).toBeLessThan(firstProjectionMs);
    expect(repeatedFeatureMs / repeatedReads).toBeLessThan(firstFeatureMs);
    expect(repeatedPrefixMs / repeatedReads).toBeLessThan(firstPrefixMs);
  }, 60_000);
});
