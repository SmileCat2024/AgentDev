/**
 * WO-06 性质测试（真实 store + ThreadBindings + 分支 + 游标对账）：
 *
 * 在真实可重启账本上生成三条对应分支/根的 Thread 交错 Binding、输入、
 * Runtime 恢复、存储重开与断线对账序列；逐步对照独立参考模型、控制投影、
 * Binding 投影、分支谱系投影与磁盘事实前缀，并验证分支互不影响。
 */

import { afterAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ThreadBindings,
  ThreadCursorReconciler,
  ThreadEventStore,
  openJsonlThreadStore,
  branchThread,
  projectBindings,
  projectThreadBranch,
  recoverThreadRuntime,
  threadPrefixDigest,
  validateCommittedPrefix,
} from '../../src/core/thread-owned/index.js';
import type { EventEnvelope } from '../../src/core/thread-owned/index.js';
import {
  THREAD_A,
  inputAccepted,
  oracleProjection,
  threadCreated,
} from './helpers.js';
import { createFileStoreTestSupport } from './file-store-test-support.js';
import {
  oracleBindingsProjection,
  oracleThreadBranchProjection,
  oracleThreadContext,
} from './binding-oracle.js';
import type { BindingsProjection } from '../../src/core/thread-owned/index.js';

const THREAD_B = 'thread-branch-b';
const THREAD_C = 'thread-branch-c';
const TARGETS = [THREAD_A, THREAD_B, THREAD_C] as const;

const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

type StoreStep =
  | {
      readonly type: 'create';
      readonly target: 0 | 1 | 2;
      readonly bindingSeed: number;
      readonly capabilitySeed: number;
      readonly externalSeed: number;
      readonly recipientSeed: number;
    }
  | {
      readonly type: 'receive';
      readonly target: 0 | 1 | 2;
      readonly bindingSeed: number;
      readonly recipientSeed: number;
      readonly digestSeed: number;
    }
  | {
      readonly type: 'deliver';
      readonly target: 0 | 1 | 2;
      readonly bindingSeed: number;
      readonly recipientSeed: number;
      readonly digestSeed: number;
    }
  | {
      readonly type: 'reconcile';
      readonly target: 0 | 1 | 2;
      readonly bindingSeed: number;
      readonly outcome: 'received' | 'absent';
      readonly reconcileSeed: number;
    }
  | { readonly type: 'recover'; readonly target: 0 | 1 | 2 }
  | { readonly type: 'accept'; readonly target: 0 | 1 | 2; readonly inputSeed: number }
  | { readonly type: 'reopen' };

const stepArbitrary: fc.Arbitrary<StoreStep> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      type: fc.constant('create' as const),
      target: fc.constantFrom(0 as const, 1 as const, 2 as const),
      bindingSeed: fc.integer({ min: 1, max: 3 }),
      capabilitySeed: fc.integer({ min: 1, max: 2 }),
      externalSeed: fc.integer({ min: 1, max: 3 }),
      recipientSeed: fc.integer({ min: 1, max: 2 }),
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      type: fc.constant('receive' as const),
      target: fc.constantFrom(0 as const, 1 as const, 2 as const),
      bindingSeed: fc.integer({ min: 1, max: 3 }),
      recipientSeed: fc.integer({ min: 1, max: 2 }),
      digestSeed: fc.integer({ min: 1, max: 3 }),
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      type: fc.constant('deliver' as const),
      target: fc.constantFrom(0 as const, 1 as const, 2 as const),
      bindingSeed: fc.integer({ min: 1, max: 3 }),
      recipientSeed: fc.integer({ min: 1, max: 2 }),
      digestSeed: fc.integer({ min: 1, max: 3 }),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      type: fc.constant('reconcile' as const),
      target: fc.constantFrom(0 as const, 1 as const, 2 as const),
      bindingSeed: fc.integer({ min: 1, max: 3 }),
      outcome: fc.constantFrom('received' as const, 'absent' as const),
      reconcileSeed: fc.integer({ min: 1, max: 3 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant('recover' as const),
      target: fc.constantFrom(0 as const, 1 as const, 2 as const),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      type: fc.constant('accept' as const),
      target: fc.constantFrom(0 as const, 1 as const, 2 as const),
      inputSeed: fc.integer({ min: 1, max: 100_000 }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ type: fc.constant('reopen' as const) }) },
);

const FIXED_STEPS: readonly StoreStep[] = [
  { type: 'accept', target: 0, inputSeed: 1 },
  { type: 'recover', target: 0 },
  { type: 'accept', target: 1, inputSeed: 2 },
  { type: 'accept', target: 2, inputSeed: 3 },
];

function bindingIdSeed(seed: number): string {
  return `binding-${seed}`;
}

function capabilitySeed(seed: number): string {
  return `cap-${seed}`;
}

function externalSeed(seed: number): string {
  return `external-${seed}`;
}

function recipientSeed(seed: number): string {
  return `recipient-${seed}`;
}

function digestSeed(seed: number): string {
  return `digest-${seed}`;
}

function assertThreadProjections(
  prefix: readonly EventEnvelope[],
  expectedBindings: BindingsProjection,
  expectedBranch: ReturnType<typeof oracleThreadBranchProjection>,
): void {
  expect(validateCommittedPrefix(prefix).valid).toBe(true);
  expect(projectBindings(prefix)).toEqual(expectedBindings);
  expect(oracleBindingsProjection(prefix)).toEqual(expectedBindings);
  expect(projectThreadBranch(prefix)).toEqual(expectedBranch);
  expect(oracleThreadBranchProjection(prefix)).toEqual(expectedBranch);
}

describe('WO-06 真实 store 性质判据（分支交错 / 游标 / 快照重放）', () => {
  it('三条 Thread 交错 Binding、恢复、重开、快照与断线对账均与独立参考一致', async () => {
    const reached = {
      branch: 0,
      create: 0,
      receive: 0,
      deliver: 0,
      reconcile: 0,
      recover: 0,
      reopen: 0,
      accept: 0,
      isolation: 0,
      cursor: 0,
      snapshotTail: 0,
      snapshotRebuild: 0,
      sameExternalAcrossThreads: 0,
    };
    let runCounter = 0;

    await fc.assert(
      fc.asyncProperty(
        fc.array(stepArbitrary, { minLength: 4, maxLength: 8 }),
        async (steps) => {
          runCounter += 1;
          const runTag = `run-${runCounter}`;
          const root = await mkdtemp(join(tmpdir(), 'agentdev-wo06-prop-'));
          roots.push(root);
          let store = openJsonlThreadStore({ rootDir: root });
          let metaCounter = 0;
          const nextMeta = () => {
            metaCounter += 1;
            return {
              idempotencyKey: `${runTag}-k-${metaCounter}`,
              eventId: `${runTag}-e-${metaCounter}`,
              cause: 'store-property',
            };
          };

          const createThread = async (threadId: string, sessionId: string) => {
            const result = await store.commit(
              threadCreated({
                threadId,
                expectedPosition: 1,
                idempotencyKey: `${threadId}-create-k`,
                eventId: `${threadId}-create-e`,
                cause: 'create',
                initialSessionId: sessionId,
                generation: 1,
              }),
            );
            expect(result.status).toBe('committed');
          };

          await createThread(THREAD_A, 'root-session');
          // 不可变祖先前缀：随后分叉的两个分支引用同一摘要。
          const rootPrefixBeforeBranch = await store.readCommittedPrefix(THREAD_A);
          const ancestorDigest = threadPrefixDigest(rootPrefixBeforeBranch);
          const branchA = await branchThread({
            store,
            sourceThreadId: THREAD_A,
            newThreadId: THREAD_B,
            initialSessionId: 'branch-b-session',
            generation: 1,
            createdMeta: nextMeta(),
          });
          const branchC = await branchThread({
            store,
            sourceThreadId: THREAD_A,
            newThreadId: THREAD_C,
            initialSessionId: 'branch-c-session',
            generation: 1,
            createdMeta: nextMeta(),
          });
          expect(branchA.status).toBe('branched');
          expect(branchC.status).toBe('branched');
          if (branchA.status !== 'branched' || branchC.status !== 'branched') {
            throw new Error('branch setup failed');
          }
          expect(branchA.sourcePrefixDigest).toBe(ancestorDigest);
          expect(branchC.sourcePrefixDigest).toBe(ancestorDigest);
          reached.branch += 1;

          // 固定重开一次，确保重启后仍从已提交事实恢复。
          store = openJsonlThreadStore({ rootDir: root });
          reached.reopen += 1;

          const bindingTarget = async (target: 0 | 1 | 2) => {
            const threadId = TARGETS[target];
            const prefix = await store.readCommittedPrefix(threadId);
            const context = oracleThreadContext(prefix);
            return new ThreadBindings({
              store,
              threadId,
              sessionId: context.headSessionId,
              generation: context.generation,
            });
          };

          const recordIsolation = async (targetThreadId: string, action: () => Promise<void>) => {
            const others = TARGETS.filter((threadId) => threadId !== targetThreadId);
            const before = await Promise.all(
              others.map(async (threadId) => JSON.stringify(await store.readCommittedPrefix(threadId))),
            );
            await action();
            const after = await Promise.all(
              others.map(async (threadId) => JSON.stringify(await store.readCommittedPrefix(threadId))),
            );
            expect(after).toEqual(before);
            for (const threadId of others) {
              const prefix = await store.readCommittedPrefix(threadId);
              expect(projectBindings(prefix)).toEqual(oracleBindingsProjection(prefix));
            }
            reached.isolation += 1;
          };

          const verifyAll = async () => {
            for (const threadId of TARGETS) {
              const prefix = await store.readCommittedPrefix(threadId);
              const bindings = oracleBindingsProjection(prefix);
              const branch = oracleThreadBranchProjection(prefix);
              assertThreadProjections(prefix, bindings, branch);
            }
          };

          const verifyStoreReads = async () => {
            for (const threadId of TARGETS) {
              const prefix = await store.readCommittedPrefix(threadId);
              expect(await store.readBindings(threadId)).toEqual(oracleBindingsProjection(prefix));
              expect(await store.readBranchLineage(threadId)).toEqual(
                oracleThreadBranchProjection(prefix),
              );
              expect(await store.readProjection(threadId)).toEqual(oracleProjection(prefix));
            }
          };

          for (const step of [...FIXED_STEPS, ...steps]) {
            if (step.type === 'reopen') {
              store = openJsonlThreadStore({ rootDir: root });
              reached.reopen += 1;
              await verifyAll();
              await verifyStoreReads();
              continue;
            }
            const targetThreadId = TARGETS[step.target];
            await recordIsolation(targetThreadId, async () => {
              if (step.type === 'create') {
                const bindings = await bindingTarget(step.target);
                const result = await bindings.createBinding(
                  {
                    bindingId: bindingIdSeed(step.bindingSeed),
                    capability: capabilitySeed(step.capabilitySeed),
                    externalId: externalSeed(step.externalSeed),
                    recipient: recipientSeed(step.recipientSeed),
                  },
                  nextMeta(),
                );
                if (result.status === 'created') reached.create += 1;
                if (result.status === 'created') {
                  const prefix = await store.readCommittedPrefix(targetThreadId);
                  const entries = oracleBindingsProjection(prefix).bindings;
                  if (
                    entries.some(
                      (entry) =>
                        entry.bindingId === bindingIdSeed(step.bindingSeed)
                        && entry.externalId === externalSeed(step.externalSeed),
                    )
                  ) {
                    reached.sameExternalAcrossThreads += 1;
                  }
                }
              } else if (step.type === 'receive') {
                const bindings = await bindingTarget(step.target);
                const result = await bindings.receiveResult(
                  {
                    bindingId: bindingIdSeed(step.bindingSeed),
                    recipient: recipientSeed(step.recipientSeed),
                    resultDigest: digestSeed(step.digestSeed),
                  },
                  nextMeta(),
                );
                if (result.status === 'received' || result.status === 'duplicate') {
                  reached.receive += 1;
                }
              } else if (step.type === 'deliver') {
                const bindings = await bindingTarget(step.target);
                const result = await bindings.deliverResult(
                  {
                    bindingId: bindingIdSeed(step.bindingSeed),
                    recipient: recipientSeed(step.recipientSeed),
                    resultDigest: digestSeed(step.digestSeed),
                  },
                  nextMeta(),
                );
                if (result.status === 'delivered' || result.status === 'duplicate') {
                  reached.deliver += 1;
                }
              } else if (step.type === 'reconcile') {
                const bindings = await bindingTarget(step.target);
                const input =
                  step.outcome === 'received'
                    ? {
                        bindingId: bindingIdSeed(step.bindingSeed),
                        reconcileRef: `ref-${step.reconcileSeed}`,
                        outcome: 'received' as const,
                        resultDigest: digestSeed(step.reconcileSeed),
                      }
                    : {
                        bindingId: bindingIdSeed(step.bindingSeed),
                        reconcileRef: `ref-${step.reconcileSeed}`,
                        outcome: 'absent' as const,
                      };
                const result = await bindings.reconcileBinding(input, nextMeta());
                if (result.status === 'reconciled' || result.status === 'duplicate') {
                  reached.reconcile += 1;
                }
              } else if (step.type === 'recover') {
                const prefix = await store.readCommittedPrefix(targetThreadId);
                const context = oracleThreadContext(prefix);
                const result = await recoverThreadRuntime({
                  store,
                  threadId: targetThreadId,
                  fromGeneration: context.generation,
                  meta: nextMeta(),
                });
                expect(result.status).toBe('recovered');
                reached.recover += 1;
              } else if (step.type === 'accept') {
                const prefix = await store.readCommittedPrefix(targetThreadId);
                const result = await store.commit(
                  inputAccepted({
                    threadId: targetThreadId,
                    expectedPosition: prefix.length + 1,
                    ...nextMeta(),
                    inputId: `input-${step.target}-${step.inputSeed}-${metaCounter}`,
                  }),
                );
                expect(result.status).toBe('committed');
                reached.accept += 1;
              }
            });
            await verifyAll();
          }

          // 固定交错收尾：三条 Thread 各自建立/接收/交付相同外部身份的 Binding。
          for (const target of [0, 1, 2] as const) {
            const threadId = TARGETS[target];
            const recipient = `tail-${target}`;
            await recordIsolation(threadId, async () => {
              const context = oracleThreadContext(await store.readCommittedPrefix(threadId));
              const bindings = new ThreadBindings({
                store,
                threadId,
                sessionId: context.headSessionId,
                generation: context.generation,
              });
              const createResult = await bindings.createBinding(
                {
                  bindingId: 'tail-shared-id',
                  capability: 'tail-cap',
                  externalId: 'tail-shared-external',
                  recipient,
                },
                nextMeta(),
              );
              expect(createResult.status).toBe('created');
              reached.create += 1;
              reached.sameExternalAcrossThreads += 1;
              const receiveResult = await bindings.receiveResult(
                {
                  bindingId: 'tail-shared-id',
                  recipient,
                  resultDigest: `tail-result-${target}`,
                },
                nextMeta(),
              );
              expect(receiveResult.status).toBe('received');
              reached.receive += 1;
              if (target !== 0) {
                const deliverResult = await bindings.deliverResult(
                  {
                    bindingId: 'tail-shared-id',
                    recipient,
                    resultDigest: `tail-result-${target}`,
                  },
                  nextMeta(),
                );
                expect(deliverResult.status).toBe('delivered');
                reached.deliver += 1;
              }
            });
          }
          await verifyAll();
          await verifyStoreReads();
          expect(
            projectBindings(await store.readCommittedPrefix(THREAD_A)).bindings.find(
              (binding) => binding.bindingId === 'tail-shared-id',
            ),
          ).toMatchObject({ recipient: 'tail-0', status: 'received', programKnowsResult: true, modelKnowsResult: false });
          expect(
            projectBindings(await store.readCommittedPrefix(THREAD_B)).bindings.find(
              (binding) => binding.bindingId === 'tail-shared-id',
            ),
          ).toMatchObject({ recipient: 'tail-1', status: 'delivered', modelKnowsResult: true });
          expect(
            projectBindings(await store.readCommittedPrefix(THREAD_C)).bindings.find(
              (binding) => binding.bindingId === 'tail-shared-id',
            ),
          ).toMatchObject({ recipient: 'tail-2', status: 'delivered', modelKnowsResult: true });

          // 分支谱系仍引用相同不可变祖先摘要，尽管根已有大量后续事实。
          const lineageB = await store.readBranchLineage(THREAD_B);
          const lineageC = await store.readBranchLineage(THREAD_C);
          expect(lineageB.sourcePrefixDigest).toBe(ancestorDigest);
          expect(lineageC.sourcePrefixDigest).toBe(ancestorDigest);
          expect(lineageB.sourceThrough).toBe(rootPrefixBeforeBranch.length);
          expect(lineageC.sourceThrough).toBe(rootPrefixBeforeBranch.length);

          // 滞后快照 + 尾部重放：根上的 tail-shared-id 已收到结果但未交付，让交付暂停在投影前。
          const rootPending = (await store.readBindings(THREAD_A)).bindings.find(
            (binding) => binding.bindingId === 'tail-shared-id',
          );
          expect(rootPending).toMatchObject({
            status: 'received',
            recipient: 'tail-0',
            resultDigest: 'tail-result-0',
          });
          if (!rootPending) throw new Error('missing root binding for snapshot tail');
          const rootPrefixBeforeTail = await store.readCommittedPrefix(THREAD_A);
          let failPosition: number | null = rootPrefixBeforeTail.length + 1;
          const barrierStore = openJsonlThreadStore({
            rootDir: root,
            commitBarrier: (phase, context) => {
              if (phase === 'after-publish' && context.fact.position === failPosition) {
                throw new Error('simulated crash after publish before projection');
              }
            },
          });
          const rootContext = oracleThreadContext(rootPrefixBeforeTail);
          const barrierBindings = new ThreadBindings({
            store: barrierStore,
            threadId: THREAD_A,
            sessionId: rootContext.headSessionId,
            generation: rootContext.generation,
          });
          await expect(
            barrierBindings.deliverResult(
              {
                bindingId: rootPending.bindingId,
                recipient: rootPending.recipient,
                resultDigest: rootPending.resultDigest ?? 'tail-root-result',
              },
              nextMeta(),
            ),
          ).rejects.toThrow('simulated crash after publish before projection');
          failPosition = null;

          store = openJsonlThreadStore({ rootDir: root });
          const recovery = await store.recoverProjection(THREAD_A);
          expect(recovery.source).toBe('snapshot-tail');
          expect(recovery.snapshotStatus).toBe('hit');
          const rootPrefixAfterTail = await store.readCommittedPrefix(THREAD_A);
          expect(recovery.projection).toEqual(oracleProjection(rootPrefixAfterTail));
          await verifyAll();
          reached.snapshotTail += 1;

          // 损坏一个分支快照，确认回退重建且不影响其他 Thread。
          await createFileStoreTestSupport(root).writeSnapshotText(THREAD_B, '{"broken":true}');
          const rebuilt = await store.recoverProjection(THREAD_B);
          expect(rebuilt.source).toBe('rebuild');
          expect(rebuilt.snapshotStatus).toBe('invalid');
          expect(rebuilt.projection).toEqual(
            oracleProjection(await store.readCommittedPrefix(THREAD_B)),
          );
          reached.snapshotRebuild += 1;
          await verifyAll();

          // 游标断线对账：B 的账本完整重读，重复/超前通知不重复业务处理。
          const branchPrefix = await store.readCommittedPrefix(THREAD_B);
          const positions: number[] = [];
          const reconciler = new ThreadCursorReconciler({
            store,
            threadId: THREAD_B,
            cursor: 0,
            onNotification: (context) => {
              positions.push(context.position);
            },
          });
          if (branchPrefix.length >= 1) {
            expect(
              await reconciler.applyNotification({ threadId: THREAD_B, position: 1 }),
            ).toMatchObject({ status: 'applied' });
            expect(
              await reconciler.applyNotification({ threadId: THREAD_B, position: 1 }),
            ).toMatchObject({ status: 'duplicate' });
          }
          if (branchPrefix.length >= 3) {
            expect(
              await reconciler.applyNotification({ threadId: THREAD_B, position: 3 }),
            ).toMatchObject({ status: 'out_of_order' });
          }
          const reconciled = await reconciler.reconcile();
          expect(reconciled.cursor).toBe(branchPrefix.length);
          expect(reconciled.through).toBe(branchPrefix.length);
          expect(positions).toEqual(
            Array.from({ length: branchPrefix.length }, (_, index) => index + 1),
          );
          const duplicateAfter = await reconciler.applyNotification({
            threadId: THREAD_B,
            position: 1,
          });
          expect(duplicateAfter).toMatchObject({ status: 'duplicate' });
          expect(positions).toEqual(
            Array.from({ length: branchPrefix.length }, (_, index) => index + 1),
          );
          reached.cursor += 1;

          await rm(root, { recursive: true, force: true });
        },
      ),
      { numRuns: 2 },
    );

    expect(reached.branch).toBeGreaterThan(0);
    expect(reached.create).toBeGreaterThan(0);
    expect(reached.receive).toBeGreaterThan(0);
    expect(reached.deliver).toBeGreaterThan(0);
    expect(reached.recover).toBeGreaterThan(0);
    expect(reached.reopen).toBeGreaterThan(0);
    expect(reached.accept).toBeGreaterThan(0);
    expect(reached.isolation).toBeGreaterThan(0);
    expect(reached.cursor).toBeGreaterThan(0);
    expect(reached.snapshotTail).toBeGreaterThan(0);
    expect(reached.snapshotRebuild).toBeGreaterThan(0);
    expect(reached.sameExternalAcrossThreads).toBeGreaterThan(0);
  }, 60_000);
});
