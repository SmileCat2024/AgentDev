#!/usr/bin/env node
/**
 * WO-12 物理基准：当前目录文件 Thread Store Adapter 的可重复测量脚本。
 *
 * 只测量，不决策后端，也不把单台机器耗时写成契约。脚本使用确定性生成器
 * 直接构造合法事实文件（不经过逐条逻辑提交，避免 O(N^2) 的造数成本），
 * 然后通过真实逻辑接口测量：
 *   1. 单次提交耗时随事实数增长的趋势（及读取/发布/缓存阶段）；
 *   2. 重启恢复耗时（从零重建 vs 快照命中）；
 *   3. 文件数量与存储字节；
 *   4. Feature 状态正文在事件字节中的占比；
 *   5. 并发写入与同步屏障阶段延迟的尾分布；
 *   6. 同位置竞争写入的唯一胜者与尾延迟。
 *
 * 用法：
 *   npx tsx scripts/benchmark-thread-owned-store.ts
 *   npx tsx scripts/benchmark-thread-owned-store.ts --sizes=1000,10000,100000
 *   npx tsx scripts/benchmark-thread-owned-store.ts --json-out=.agentdev/temp/wo12-bench.json
 *
 * 选项：
 *   --sizes=<n,n,...>          事实规模（默认 1000,10000,100000）
 *   --feature-every=<n>        每 n 条事实插入 1 条 feature.state.captured（默认 100；0 禁用）
 *   --feature-body-bytes=<n>   Feature 状态正文大小（默认 4096）
 *   --concurrency=<n>          并发提交数（默认 6）
 *   --concurrency-facts=<n>    并发场景每个 Thread 的事实数（默认 1000）
 *   --json-out=<path>          另存 JSON 结果
 */

import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import {
  openFileThreadStore,
} from '../packages/core/src/core/thread-owned/index.js';
import type {
  EventEnvelope,
  ThreadEventCommitRequest,
  ThreadEventCommitResult,
  ThreadEventStore,
} from '../packages/core/src/core/thread-owned/index.js';
import { fileThreadStoreLayout } from '../packages/core/src/core/thread-owned/file-store-adapter.js';
import type { ThreadEventCommitPhase } from '../packages/core/src/core/thread-owned/index.js';

interface Options {
  readonly sizes: readonly number[];
  readonly featureEvery: number;
  readonly featureBodyBytes: number;
  readonly concurrency: number;
  readonly concurrencyFacts: number;
  readonly jsonOut: string | null;
}

interface PhaseTimings {
  readonly readMs: number | null;
  readonly publishMs: number | null;
  readonly projectionMs: number | null;
  readonly totalMs: number;
}

interface SizeResult {
  readonly facts: number;
  readonly seedMs: number;
  readonly zeroRebuildMs: number;
  readonly snapshotHitMs: number;
  readonly singleCommitMs: number;
  readonly singleCommitPhases: PhaseTimings;
  readonly readPrefixMs: number;
  readonly eventFiles: number;
  readonly totalFiles: number;
  readonly totalBytes: number;
  readonly eventBytes: number;
  readonly snapshotBytes: number;
  readonly featureFactCount: number;
  readonly featureSnapshotBytes: number;
  readonly featureBodyRatioOfEvents: number;
  readonly featureBodyRatioOfStorage: number;
  readonly bytesPerFact: number;
}

interface ConcurrencyResult {
  readonly factsPerThread: number;
  readonly writers: number;
  readonly distinctThreads: {
    readonly statuses: Record<string, number>;
    readonly phases: readonly PhaseTimings[];
    readonly tail: {
      readonly readP50Ms: number;
      readonly readP95Ms: number;
      readonly publishP50Ms: number;
      readonly publishP95Ms: number;
      readonly projectionP50Ms: number;
      readonly projectionP95Ms: number;
      readonly totalP50Ms: number;
      readonly totalP95Ms: number;
      readonly totalMaxMs: number;
    };
  };
  readonly samePositionRace: {
    readonly statuses: Record<string, number>;
    readonly winnerCount: number;
    readonly totalP50Ms: number;
    readonly totalP95Ms: number;
    readonly totalMaxMs: number;
    readonly winnerPhases: PhaseTimings | null;
  };
}

interface BenchmarkReport {
  readonly generatedAt: string;
  readonly node: string;
  readonly platform: string;
  readonly options: {
    readonly sizes: readonly number[];
    readonly featureEvery: number;
    readonly featureBodyBytes: number;
    readonly concurrency: number;
    readonly concurrencyFacts: number;
  };
  readonly sizes: readonly SizeResult[];
  readonly concurrency: ConcurrencyResult;
}

const BLOB_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_';

function deterministicBlob(length: number, seed: number): string {
  let state = seed >>> 0;
  const chars: string[] = [];
  for (let index = 0; index < length; index++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    chars.push(BLOB_ALPHABET[state % BLOB_ALPHABET.length]!);
  }
  return chars.join('');
}

function parseOptions(argv: readonly string[]): Options {
  let sizes = [1000, 10000, 100000];
  let featureEvery = 100;
  let featureBodyBytes = 4096;
  let concurrency = 6;
  let concurrencyFacts = 1000;
  let jsonOut: string | null = null;
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: tsx scripts/benchmark-thread-owned-store.ts ' +
          '[--sizes=1000,10000,100000] [--feature-every=100] [--feature-body-bytes=4096] ' +
          '[--concurrency=6] [--concurrency-facts=1000] [--json-out=<path>]',
      );
      process.exit(0);
    }
    if (arg.startsWith('--sizes=')) {
      const parsed = arg
        .slice('--sizes='.length)
        .split(',')
        .map((value) => Number(value.trim()));
      if (parsed.some((value) => !Number.isSafeInteger(value) || value < 2)) {
        throw new Error(`invalid --sizes value: ${arg}`);
      }
      sizes = parsed;
    } else if (arg.startsWith('--feature-every=')) {
      featureEvery = Number(arg.slice('--feature-every='.length));
    } else if (arg.startsWith('--feature-body-bytes=')) {
      featureBodyBytes = Number(arg.slice('--feature-body-bytes='.length));
    } else if (arg.startsWith('--concurrency=')) {
      concurrency = Number(arg.slice('--concurrency='.length));
    } else if (arg.startsWith('--concurrency-facts=')) {
      concurrencyFacts = Number(arg.slice('--concurrency-facts='.length));
    } else if (arg.startsWith('--json-out=')) {
      jsonOut = arg.slice('--json-out='.length);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!Number.isSafeInteger(featureEvery) || featureEvery < 0) {
    throw new Error('--feature-every must be a non-negative integer');
  }
  if (!Number.isSafeInteger(featureBodyBytes) || featureBodyBytes < 0) {
    throw new Error('--feature-body-bytes must be a non-negative integer');
  }
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new Error('--concurrency must be a positive integer');
  }
  if (!Number.isSafeInteger(concurrencyFacts) || concurrencyFacts < 1) {
    throw new Error('--concurrency-facts must be a positive integer');
  }
  return { sizes, featureEvery, featureBodyBytes, concurrency, concurrencyFacts, jsonOut };
}

function percentile(values: readonly number[], ratio: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1));
  return sorted[index]!;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function buildFact(
  threadId: string,
  position: number,
  featureState: {
    readonly capture: boolean;
    readonly version: number;
    readonly blob: string;
  },
): EventEnvelope {
  const base = {
    threadId,
    position,
    eventId: `bench-e-${position}`,
    idempotencyKey: `bench-k-${position}`,
    cause: 'benchmark',
  };
  if (position === 1) {
    return {
      ...base,
      kind: 'thread.created',
      payload: { initialSessionId: 's0', generation: 1 },
    } as unknown as EventEnvelope;
  }
  if (featureState.capture) {
    return {
      ...base,
      kind: 'feature.state.captured',
      payload: {
        featureId: 'feature-bench',
        scope: 'thread-scope',
        version: featureState.version,
        parentVersion: featureState.version === 1 ? null : featureState.version - 1,
        source: { sessionId: 's0', generation: 1 },
        restoreReason: 'benchmark',
        snapshot: { blob: featureState.blob },
      },
    } as unknown as EventEnvelope;
  }
  return {
    ...base,
    kind: 'input.accepted',
    payload: { inputId: `bench-in-${position}` },
  } as unknown as EventEnvelope;
}

function buildAcceptRequest(threadId: string, position: number, suffix: string): ThreadEventCommitRequest {
  return {
    threadId,
    expectedPosition: position,
    idempotencyKey: `bench-${suffix}-k-${position}`,
    eventId: `bench-${suffix}-e-${position}`,
    cause: 'benchmark',
    kind: 'input.accepted',
    payload: { inputId: `bench-${suffix}-in-${position}` },
  } as unknown as ThreadEventCommitRequest;
}

interface GeneratedFacts {
  readonly facts: readonly EventEnvelope[];
  readonly featureFactCount: number;
  readonly featureSnapshotBytes: number;
  readonly eventBytes: number;
}

function generateFacts(
  threadId: string,
  count: number,
  featureEvery: number,
  featureBodyBytes: number,
): GeneratedFacts {
  const blob = deterministicBlob(featureBodyBytes, 0x9e3779b9);
  const facts: EventEnvelope[] = [];
  let captureCount = 0;
  let featureFactCount = 0;
  let featureSnapshotBytes = 0;
  let eventBytes = 0;
  for (let position = 1; position <= count; position++) {
    const capture = position > 1 && featureEvery > 0 && position % featureEvery === 0;
    if (capture) captureCount += 1;
    const fact = buildFact(threadId, position, {
      capture,
      version: captureCount,
      blob,
    });
    facts.push(fact);
    const serialized = JSON.stringify(fact);
    eventBytes += Buffer.byteLength(serialized, 'utf8');
    if (capture) {
      featureFactCount += 1;
      const payload = fact.payload as { readonly snapshot: unknown };
      featureSnapshotBytes += Buffer.byteLength(JSON.stringify(payload.snapshot), 'utf8');
    }
  }
  return { facts, featureFactCount, featureSnapshotBytes, eventBytes };
}

async function seedFacts(
  rootDir: string,
  threadId: string,
  facts: readonly EventEnvelope[],
): Promise<void> {
  // 先走一次逻辑读触发存储根格式初始化（不创建 Thread 事件）。
  const store = openFileThreadStore({ rootDir });
  await store.readCommittedPrefix(threadId);
  const layout = fileThreadStoreLayout(rootDir, threadId);
  await mkdir(layout.eventsDir, { recursive: true });
  const batchSize = 64;
  for (let start = 0; start < facts.length; start += batchSize) {
    const batch = facts.slice(start, start + batchSize);
    await Promise.all(
      batch.map((fact) =>
        writeFile(join(layout.eventsDir, `${fact.position}.json`), JSON.stringify(fact), 'utf8'),
      ),
    );
  }
}

async function measureTree(dir: string): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  const walk = async (current: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        files += 1;
        bytes += (await stat(full)).size;
      }
    }
  };
  await walk(dir);
  return { files, bytes };
}

async function measureStoreEntry(
  rootDir: string,
  sendRequest: (store: ThreadEventStore) => Promise<ThreadEventCommitResult>,
): Promise<{ result: ThreadEventCommitResult; phases: PhaseTimings }> {
  const marks = {
    start: 0,
    beforePublish: null as number | null,
    afterPublish: null as number | null,
    afterProjection: null as number | null,
  };
  marks.start = performance.now();
  const store = openFileThreadStore({
    rootDir,
    commitBarrier(phase) {
      const now = performance.now();
      if (phase === 'before-publish') marks.beforePublish = now;
      else if (phase === 'after-publish') marks.afterPublish = now;
      else if (phase === 'after-projection') marks.afterProjection = now;
    },
  });
  const result = await sendRequest(store);
  const end = performance.now();
  const phases: PhaseTimings = {
    readMs: marks.beforePublish === null ? null : round(marks.beforePublish - marks.start),
    publishMs:
      marks.beforePublish === null || marks.afterPublish === null
        ? null
        : round(marks.afterPublish - marks.beforePublish),
    projectionMs:
      marks.afterPublish === null || marks.afterProjection === null
        ? null
        : round(marks.afterProjection - marks.afterPublish),
    totalMs: round(end - marks.start),
  };
  return { result, phases };
}

async function benchmarkSize(
  size: number,
  options: Options,
): Promise<SizeResult> {
  const rootDir = await mkdtemp(join(tmpdir(), `agentdev-wo12-bench-${size}-`));
  const threadId = `bench-thread-${size}`;
  try {
    const generated = generateFacts(
      threadId,
      size,
      options.featureEvery,
      options.featureBodyBytes,
    );
    const seedStart = performance.now();
    await seedFacts(rootDir, threadId, generated.facts);
    const seedMs = performance.now() - seedStart;

    // 零起点重建（无快照）。
    const rebuildStore = openFileThreadStore({ rootDir });
    const rebuildStart = performance.now();
    const rebuild = await rebuildStore.recoverProjection(threadId);
    const zeroRebuildMs = performance.now() - rebuildStart;
    if (rebuild.source !== 'rebuild') {
      throw new Error(`expected rebuild, got ${rebuild.source}`);
    }

    // 快照命中（重开 Store）。
    const hitStore = openFileThreadStore({ rootDir });
    const hitStart = performance.now();
    const hit = await hitStore.recoverProjection(threadId);
    const snapshotHitMs = performance.now() - hitStart;
    if (hit.source !== 'snapshot-tail' || hit.snapshotStatus !== 'hit') {
      throw new Error(`expected snapshot hit, got ${hit.source}/${hit.snapshotStatus}`);
    }

    // 重启读取全部已提交前缀。
    const readStore = openFileThreadStore({ rootDir });
    const readStart = performance.now();
    const prefix = await readStore.readCommittedPrefix(threadId);
    const readPrefixMs = performance.now() - readStart;
    if (prefix.length !== size) throw new Error(`expected ${size} facts, got ${prefix.length}`);

    // 单次提交（position = size + 1），记录阶段耗时。
    const commitRequest = buildAcceptRequest(threadId, size + 1, 'single');
    const commitStart = performance.now();
    const singleCommit = await measureStoreEntry(rootDir, (store) => store.commit(commitRequest));
    const singleCommitMs = round(performance.now() - commitStart);
    if (singleCommit.result.status !== 'committed') {
      throw new Error(`expected committed, got ${singleCommit.result.status}`);
    }

    // 存储占用统计（包含快照与提交后的新事件）。
    const threadLayout = fileThreadStoreLayout(rootDir, threadId);
    const tree = await measureTree(threadLayout.threadDir);
    const snapshotFileSize = await stat(threadLayout.snapshotFile)
      .then((info) => info.size)
      .catch(() => 0);
    const eventNames = (await readdir(threadLayout.eventsDir)).sort(
      (left, right) => Number.parseInt(left, 10) - Number.parseInt(right, 10),
    );
    let eventFileBytes = 0;
    for (const name of eventNames) {
      eventFileBytes += (await stat(join(threadLayout.eventsDir, name))).size;
    }

    const featureBodyRatioOfEvents =
      eventFileBytes === 0 ? 0 : generated.featureSnapshotBytes / eventFileBytes;
    const featureBodyRatioOfStorage =
      tree.bytes === 0 ? 0 : generated.featureSnapshotBytes / tree.bytes;

    return {
      facts: size,
      // 注意：singleCommit 测量包含了 measureStoreEntry 内部的 openFileThreadStore 创建耗时
      // 之外的 commit 调用时间；seed/恢复/提交阶段均以同一先进时钟记录。
      seedMs: round(seedMs),
      zeroRebuildMs: round(zeroRebuildMs),
      snapshotHitMs: round(snapshotHitMs),
      singleCommitMs,
      singleCommitPhases: singleCommit.phases,
      readPrefixMs: round(readPrefixMs),
      eventFiles: size + 1,
      totalFiles: tree.files,
      totalBytes: tree.bytes,
      eventBytes: eventFileBytes,
      snapshotBytes: snapshotFileSize,
      featureFactCount: generated.featureFactCount,
      featureSnapshotBytes: generated.featureSnapshotBytes,
      featureBodyRatioOfEvents: Math.round(featureBodyRatioOfEvents * 10000) / 10000,
      featureBodyRatioOfStorage: Math.round(featureBodyRatioOfStorage * 10000) / 10000,
      bytesPerFact: size === 0 ? 0 : Math.round((eventFileBytes / (size + 1)) * 100) / 100,
    };
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}

async function benchmarkConcurrency(options: Options): Promise<ConcurrencyResult> {
  const rootDir = await mkdtemp(join(tmpdir(), 'agentdev-wo12-bench-concurrency-'));
  try {
    const factsPerThread = options.concurrencyFacts;
    const writers = options.concurrency;
    const threadIds = Array.from({ length: writers }, (_, index) => `bench-conc-${index}`);
    const generated = generateFacts('placeholder', factsPerThread, options.featureEvery, options.featureBodyBytes);
    for (const threadId of threadIds) {
      const facts = generated.facts.map((fact) => ({ ...fact, threadId }) as EventEnvelope);
      await seedFacts(rootDir, threadId, facts);
    }

    // 不同 Thread 并发提交：测量读取/发布/缓存阶段尾延迟。
    const distinctPhases: PhaseTimings[] = [];
    const distinctStatuses: Record<string, number> = {};
    const distinctRequests = threadIds.map((threadId) =>
      buildAcceptRequest(threadId, factsPerThread + 1, 'conc'),
    );
    const distinctResults = await Promise.all(
      threadIds.map((threadId, index) => {
        void threadId;
        const request = distinctRequests[index]!;
        return measureStoreEntry(rootDir, (store) => store.commit(request));
      }),
    );
    for (let index = 0; index < distinctResults.length; index++) {
      const entry = distinctResults[index]!;
      distinctPhases.push(entry.phases);
      const key = entry.result.status;
      distinctStatuses[key] = (distinctStatuses[key] ?? 0) + 1;
      if (entry.result.status !== 'committed') {
        throw new Error(`distinct concurrent commit ${index} status=${entry.result.status}`);
      }
    }
    const readValues = distinctPhases.map((item) => item.readMs ?? 0);
    const publishValues = distinctPhases.map((item) => item.publishMs ?? 0);
    const projectionValues = distinctPhases.map((item) => item.projectionMs ?? 0);
    const totalValues = distinctPhases.map((item) => item.totalMs);

    // 同一 Thread 同位置竞争：一个胜者，其余 out_of_order。
    const raceThreadId = 'bench-race';
    const raceFacts = generated.facts.map(
      (fact) => ({ ...fact, threadId: raceThreadId }) as EventEnvelope,
    );
    await seedFacts(rootDir, raceThreadId, raceFacts);
    const racers = options.concurrency;
    const raceResults = await Promise.all(
      Array.from({ length: racers }, async (_, index) => {
        const request = buildAcceptRequest(raceThreadId, factsPerThread + 1, `race-${index}`);
        return await measureStoreEntry(rootDir, (store) => store.commit(request));
      }),
    );
    const raceStatuses: Record<string, number> = {};
    let winnerCount = 0;
    let winnerPhases: PhaseTimings | null = null;
    const raceTotals: number[] = [];
    for (const entry of raceResults) {
      raceTotals.push(entry.phases.totalMs);
      const status = entry.result.status === 'committed'
        ? 'committed'
        : `${entry.result.status}:${'reason' in entry.result ? entry.result.reason : 'unknown'}`;
      raceStatuses[status] = (raceStatuses[status] ?? 0) + 1;
      if (entry.result.status === 'committed') {
        winnerCount += 1;
        winnerPhases = entry.phases;
      }
    }

    return {
      factsPerThread,
      writers,
      distinctThreads: {
        statuses: distinctStatuses,
        phases: distinctPhases,
        tail: {
          readP50Ms: round(percentile(readValues, 0.5)),
          readP95Ms: round(percentile(readValues, 0.95)),
          publishP50Ms: round(percentile(publishValues, 0.5)),
          publishP95Ms: round(percentile(publishValues, 0.95)),
          projectionP50Ms: round(percentile(projectionValues, 0.5)),
          projectionP95Ms: round(percentile(projectionValues, 0.95)),
          totalP50Ms: round(percentile(totalValues, 0.5)),
          totalP95Ms: round(percentile(totalValues, 0.95)),
          totalMaxMs: round(Math.max(...totalValues)),
        },
      },
      samePositionRace: {
        statuses: raceStatuses,
        winnerCount,
        totalP50Ms: round(percentile(raceTotals, 0.5)),
        totalP95Ms: round(percentile(raceTotals, 0.95)),
        totalMaxMs: round(Math.max(...raceTotals)),
        winnerPhases,
      },
    };
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}

function renderMarkdown(report: BenchmarkReport): string {
  const lines: string[] = [];
  lines.push('# Thread-Owned 文件 Adapter 物理基准（WO-12）');
  lines.push('');
  lines.push(`- 生成时间：${report.generatedAt}`);
  lines.push(`- Node：${report.node}；平台：${report.platform}`);
  lines.push(
    `- 参数：sizes=${report.options.sizes.join(',')}；featureEvery=${report.options.featureEvery}；` +
      `featureBodyBytes=${report.options.featureBodyBytes}；concurrency=${report.options.concurrency}；` +
      `concurrencyFacts=${report.options.concurrencyFacts}`,
  );
  lines.push('');
  lines.push(
    '| 事实数 | 造数 ms | 提交 ms（读/发布/缓存） | 重建 ms | 快照命中 ms | 读前缀 ms | 总计文件数 | 存储字节 | 事件字节 | 快照字节 | Feature 正文/事件 | Feature 正文/存储 | 字节/事件 |',
  );
  lines.push('|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const item of report.sizes) {
    const phases = item.singleCommitPhases;
    lines.push(
      `| ${item.facts} | ${item.seedMs} | ${item.singleCommitMs}（${phases.readMs}/${phases.publishMs}/${phases.projectionMs}） | ` +
        `${item.zeroRebuildMs} | ${item.snapshotHitMs} | ${item.readPrefixMs} | ${item.totalFiles} | ${item.totalBytes} | ` +
        `${item.eventBytes} | ${item.snapshotBytes} | ${(item.featureBodyRatioOfEvents * 100).toFixed(2)}% | ` +
        `${(item.featureBodyRatioOfStorage * 100).toFixed(2)}% | ${item.bytesPerFact} |`,
    );
  }
  const concurrency = report.concurrency;
  lines.push('');
  lines.push('## 并发写入与同步屏障尾延迟');
  lines.push('');
  lines.push(
    `- 场景：${concurrency.writers} 个不同 Thread 各 ${concurrency.factsPerThread} 条事实并发提交；` +
      `同位置竞争 ${concurrency.writers} 写者。`,
  );
  lines.push(
    `- 不同 Thread 并发阶段：读取 p50/p95=${concurrency.distinctThreads.tail.readP50Ms}/${concurrency.distinctThreads.tail.readP95Ms} ms；` +
      `发布（写入临时文件+sync+硬链接发布） p50/p95=${concurrency.distinctThreads.tail.publishP50Ms}/${concurrency.distinctThreads.tail.publishP95Ms} ms；` +
      `投影缓存 p50/p95=${concurrency.distinctThreads.tail.projectionP50Ms}/${concurrency.distinctThreads.tail.projectionP95Ms} ms；` +
      `总耗时 p50/p95/max=${concurrency.distinctThreads.tail.totalP50Ms}/${concurrency.distinctThreads.tail.totalP95Ms}/${concurrency.distinctThreads.tail.totalMaxMs} ms。`,
  );
  lines.push(
    `- 同位置竞争：状态=${JSON.stringify(concurrency.samePositionRace.statuses)}；` +
      `胜者数=${concurrency.samePositionRace.winnerCount}；` +
      `总耗时 p50/p95/max=${concurrency.samePositionRace.totalP50Ms}/${concurrency.samePositionRace.totalP95Ms}/${concurrency.samePositionRace.totalMaxMs} ms。`,
  );
  return lines.join('\n');
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  const sizeResults: SizeResult[] = [];
  for (const size of options.sizes) {
    console.log(`[bench] size=${size} ...`);
    const result = await benchmarkSize(size, options);
    sizeResults.push(result);
    console.log(
      `[bench] size=${size} done: commit=${result.singleCommitMs}ms rebuild=${result.zeroRebuildMs}ms ` +
        `hit=${result.snapshotHitMs}ms files=${result.totalFiles} bytes=${result.totalBytes}`,
    );
  }
  console.log(
    `[bench] concurrency: writers=${options.concurrency} factsPerThread=${options.concurrencyFacts} ...`,
  );
  const concurrency = await benchmarkConcurrency(options);
  const report: BenchmarkReport = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    options: {
      sizes: options.sizes,
      featureEvery: options.featureEvery,
      featureBodyBytes: options.featureBodyBytes,
      concurrency: options.concurrency,
      concurrencyFacts: options.concurrencyFacts,
    },
    sizes: sizeResults,
    concurrency,
  };
  console.log('');
  console.log(renderMarkdown(report));
  console.log('');
  console.log('JSON:');
  console.log(JSON.stringify(report, null, 2));
  if (options.jsonOut !== null) {
    const { dirname } = await import('node:path');
    const { mkdir: mkdirAsync } = await import('node:fs/promises');
    await mkdirAsync(dirname(options.jsonOut), { recursive: true });
    await writeFile(options.jsonOut, JSON.stringify(report, null, 2), 'utf8');
    console.log(`[bench] JSON written to ${options.jsonOut}`);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack || error.message : String(error);
  console.error(`[bench] FAILED: ${message}`);
  process.exitCode = 1;
});
