/**
 * WO-02 性质测试：fast-check 生成的追加、重复、重启、投影失效与快照命中/失效序列。
 *
 * 判定基准是独立投影判据 `oracleProjection` 与已提交事实前缀，不调用生产折叠
 * 实现作期望值。崩溃窗口用提交屏障抛错模拟；真实进程终止与并发见 store-process。
 */

import { afterAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ThreadEventStore, rebuildFrameworkControlProjection } from '../../src/core/thread-owned/index.js';
import type {
  EventEnvelope,
  ThreadEventCommitRequest,
  ThreadEventStoreLayout,
} from '../../src/core/thread-owned/index.js';
import {
  THREAD_A,
  oracleProjection,
  runValidHistory,
} from './helpers.js';
import type { HistoryScript, RawAction } from './helpers.js';

const nonEmptyText = fc
  .string({ minLength: 1, maxLength: 12 })
  .filter((value) => value.trim().length > 0);

const headActionArb: fc.Arbitrary<RawAction> = fc.record({
  type: fc.constant('head' as const),
  sessionId: nonEmptyText,
});
const acceptActionArb: fc.Arbitrary<RawAction> = fc.record({
  type: fc.constant('accept' as const),
  inputId: nonEmptyText,
});
const consumeActionArb: fc.Arbitrary<RawAction> = fc.record({
  type: fc.constant('consume' as const),
  pick: fc.nat({ max: 50 }),
});
const archiveActionArb: fc.Arbitrary<RawAction> = fc.record({
  type: fc.constant('archive' as const),
});
const anyActionArb: fc.Arbitrary<RawAction> = fc.oneof(
  headActionArb,
  acceptActionArb,
  consumeActionArb,
  archiveActionArb,
);

type SnapshotMutation = 'none' | 'delete' | 'corrupt' | 'forged' | 'stale';

interface PlanStep {
  readonly restart: boolean;
  readonly snapshotMutation: SnapshotMutation;
  readonly crashAfterPublish: boolean;
  readonly retryDuplicate: boolean;
}

const planStepArb: fc.Arbitrary<PlanStep> = fc.record({
  restart: fc.boolean(),
  snapshotMutation: fc.constantFrom<SnapshotMutation>(
    'none',
    'delete',
    'corrupt',
    'forged',
    'stale',
  ),
  crashAfterPublish: fc.boolean(),
  retryDuplicate: fc.boolean(),
});

const scriptArb: fc.Arbitrary<
  HistoryScript & { readonly plans: readonly PlanStep[] }
> = fc.record({
  initialSessionId: nonEmptyText,
  generation: fc.integer({ min: 1, max: 10 }),
  actions: fc.array(anyActionArb, { minLength: 4, maxLength: 10 }),
  plans: fc.array(planStepArb, { minLength: 8, maxLength: 16 }),
});

const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentdev-thread-props-'));
  roots.push(root);
  return root;
}

async function listEventFiles(layout: ThreadEventStoreLayout): Promise<string[]> {
  try {
    return (await readdir(layout.eventsDir)).sort(
      (left, right) => Number.parseInt(left, 10) - Number.parseInt(right, 10),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function applySnapshotMutation(
  layout: ThreadEventStoreLayout,
  mutation: SnapshotMutation,
  snapshotHistory: readonly string[],
  currentPrefixLength: number,
): Promise<boolean> {
  switch (mutation) {
    case 'none':
      return false;
    case 'delete':
      await unlink(layout.snapshotFile).catch(() => {});
      return false;
    case 'corrupt':
      await mkdir(layout.threadDir, { recursive: true });
      await writeFile(layout.snapshotFile, '{"broken":', 'utf8');
      return false;
    case 'forged':
      await mkdir(layout.threadDir, { recursive: true });
      await writeFile(
        layout.snapshotFile,
        JSON.stringify({
          formatVersion: 3,
          threadId: THREAD_A,
          through: 99,
          prefixDigest: `sha256:${'a'.repeat(64)}`,
          state: {
            headSessionId: 'forged-head',
            generation: 1,
            archived: false,
            succession: null,
            usedSuccessionIds: [],
            historicalSessionIds: [],
            pendingInputIds: ['ghost'],
            acceptedInputIds: ['ghost'],
            eventIds: [],
            idempotencyKeys: [],
          },
          digest: `sha256:${'b'.repeat(64)}`,
        }),
        'utf8',
      );
      return false;
    case 'stale':
      if (snapshotHistory.length > 0 && currentPrefixLength > 1) {
        await writeFile(layout.snapshotFile, snapshotHistory[0], 'utf8');
        return true;
      }
      return false;
  }
}

describe('thread-owned event store properties (WO-02)', () => {
  it('keeps committed facts authoritative across append, duplicate, restart, cache invalidation and stale snapshots', async () => {
    const reached = {
      commits: 0,
      duplicates: 0,
      crashRecoveries: 0,
      snapshotTail: 0,
      rebuildMissing: 0,
      rebuildInvalid: 0,
      staleSnapshots: 0,
    };

    await fc.assert(
      fc.asyncProperty(scriptArb, async (script) => {
        const root = await freshRoot();
        const layout = new ThreadEventStore({ rootDir: root }).layoutFor(THREAD_A);
        const run = runValidHistory(script);
        const records = run.records;
        let store = new ThreadEventStore({ rootDir: root });
        // 先走公共读取入口初始化当前代际存储根标记，再模拟提交前缓存损坏/伪造。
        expect(await store.readCommittedPrefix(THREAD_A)).toEqual([]);
        const committedPrefix: EventEnvelope[] = [];
        const cards: Array<{ readonly request: ThreadEventCommitRequest; readonly fact: EventEnvelope }> = [];
        const snapshotHistory: string[] = [];

        for (let index = 0; index < records.length; index++) {
          const record = records[index];
          const plan = script.plans[index % script.plans.length];

          if (plan.restart) {
            store = new ThreadEventStore({ rootDir: root });
          }

          // 提交前破坏/替换缓存：提交路径不得读取快照授权写入。
          await applySnapshotMutation(layout, plan.snapshotMutation, snapshotHistory, committedPrefix.length);

          let committedFact: EventEnvelope;
          if (plan.crashAfterPublish) {
            const crashing = new ThreadEventStore({
              rootDir: root,
              commitBarrier(phase) {
                if (phase === 'after-publish') {
                  throw new Error('injected after-publish stop');
                }
              },
            });
            await expect(crashing.commit(record.request)).rejects.toThrow('injected after-publish stop');
            reached.crashRecoveries += 1;
            const recoveredPrefix = await store.readCommittedPrefix(THREAD_A);
            expect(recoveredPrefix).toHaveLength(committedPrefix.length + 1);
            expect(recoveredPrefix[committedPrefix.length]).toEqual(record.fact);
            const retried = await store.commit(record.request);
            expect(retried.status).toBe('duplicate');
            if (retried.status === 'duplicate') {
              expect(retried.fact).toEqual(record.fact);
              expect(retried.projection).toEqual(oracleProjection(recoveredPrefix));
            }
            reached.duplicates += 1;
            committedFact = record.fact;
          } else {
            const result = await store.commit(record.request);
            expect(result.status).toBe('committed');
            if (result.status !== 'committed') {
              throw new Error(`expected committed, got ${result.status}`);
            }
            expect(result.fact).toEqual(record.fact);
            expectedProjectionNow(result.projection, [...committedPrefix, result.fact]);
            reached.commits += 1;
            committedFact = result.fact;
          }

          committedPrefix.push(committedFact);
          cards.push({ request: record.request, fact: committedFact });
          expect(await listEventFiles(layout)).toHaveLength(committedPrefix.length);
          expect(await store.readCommittedPrefix(THREAD_A)).toEqual(committedPrefix);

          if (plan.retryDuplicate) {
            const card = cards[Math.floor(cards.length / 2)];
            const retryRequest = {
              ...card.request,
              eventId: `${card.request.eventId}-retry-${index}`,
              expectedPosition: 1,
            } as ThreadEventCommitRequest;
            const beforeFiles = await listEventFiles(layout);
            const retried = await store.commit(retryRequest);
            expect(retried.status).toBe('duplicate');
            if (retried.status === 'duplicate') {
              expect(retried.fact).toEqual(card.fact);
              expect(retried.projection).toEqual(oracleProjection(committedPrefix));
            }
            expect(await listEventFiles(layout)).toEqual(beforeFiles);
            reached.duplicates += 1;
          }

          // 提交后再施加一次快照变更，覆盖读取侧快照命中/滞后/失效回退。
          const staleApplied = await applySnapshotMutation(
            layout,
            plan.snapshotMutation,
            snapshotHistory,
            committedPrefix.length,
          );
          if (staleApplied) reached.staleSnapshots += 1;

          const recovered = await store.recoverProjection(THREAD_A);
          const expected = oracleProjection(committedPrefix);
          expect(recovered.projection).toEqual(expected);
          expect(recovered.projection).toEqual(rebuildFrameworkControlProjection(committedPrefix));
          if (recovered.source === 'snapshot-tail') {
            expect(recovered.snapshotStatus).toBe('hit');
            expect(recovered.snapshotThrough).not.toBeNull();
            expect(recovered.snapshotThrough as number).toBeGreaterThanOrEqual(1);
            expect(recovered.snapshotThrough as number).toBeLessThanOrEqual(committedPrefix.length);
            reached.snapshotTail += 1;
          } else {
            expect(recovered.snapshotStatus).not.toBe('hit');
            expect(recovered.snapshotThrough).toBeNull();
            if (recovered.snapshotStatus === 'missing') reached.rebuildMissing += 1;
            else reached.rebuildInvalid += 1;
          }

          if (staleApplied) {
            expect(recovered.source).toBe('snapshot-tail');
            const expectedThrough = (
              JSON.parse(snapshotHistory[0]) as { readonly through: number }
            ).through;
            expect(recovered.snapshotThrough).toBe(expectedThrough);
          } else if (
            !plan.crashAfterPublish
            && plan.snapshotMutation === 'none'
          ) {
            expect(recovered.source).toBe('snapshot-tail');
            expect(recovered.snapshotThrough).toBe(committedPrefix.length);
          } else if (!plan.crashAfterPublish && plan.snapshotMutation === 'delete') {
            expect(recovered.source).toBe('rebuild');
            expect(recovered.snapshotStatus).toBe('missing');
          } else if (
            !plan.crashAfterPublish
            && (plan.snapshotMutation === 'corrupt' || plan.snapshotMutation === 'forged')
          ) {
            expect(recovered.source).toBe('rebuild');
            expect(recovered.snapshotStatus).toBe('invalid');
          }

          const snapshotText = await readFile(layout.snapshotFile, 'utf8').catch(() => null);
          if (snapshotText !== null) snapshotHistory.push(snapshotText);
        }

        expect(await store.readCommittedPrefix(THREAD_A)).toEqual(run.prefix);
        expect(await listEventFiles(layout)).toEqual(
          run.prefix.map((_, index) => `${index + 1}.json`),
        );
        expect(await store.readProjection(THREAD_A)).toEqual(oracleProjection(run.prefix));
        expect(await store.readProjection(THREAD_A)).toEqual(
          rebuildFrameworkControlProjection(run.prefix),
        );
      }),
      { numRuns: 25 },
    );

    expect(reached.commits).toBeGreaterThan(0);
    expect(reached.duplicates).toBeGreaterThan(0);
    expect(reached.crashRecoveries).toBeGreaterThan(0);
    expect(reached.snapshotTail).toBeGreaterThan(0);
    expect(reached.rebuildMissing).toBeGreaterThan(0);
    expect(reached.rebuildInvalid).toBeGreaterThan(0);
    expect(reached.staleSnapshots).toBeGreaterThan(0);
  }, 30_000);
});

function expectedProjectionNow(
  actual: ReturnType<typeof oracleProjection>,
  prefix: readonly EventEnvelope[],
): void {
  expect(actual).toEqual(oracleProjection(prefix));
}
