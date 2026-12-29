/**
 * WO-01 性质测试：
 * - 同一已提交前缀的 commit/rebuild/独立判据一致；
 * - 重复幂等键不制造第二份事实，同键不同内容冲突；
 * - 缺 Thread、越序和跨线程请求拒绝且不污染前缀；
 * - 篡改前缀在 validate/rebuild/commit 三条读取路径均被隔离。
 */

import { describe, expect, it } from 'vitest';
import fc from 'fast-check';

import {
  ThreadOwnedValidationError,
  commitThreadEvent,
  rebuildFrameworkControlProjection,
  validateCommittedPrefix,
} from '../../src/core/thread-owned/index.js';
import type {
  EventEnvelope,
  ThreadEventCommitRequest,
  ThreadEventRejectionReason,
} from '../../src/core/thread-owned/index.js';
import {
  THREAD_A,
  oracleProjection,
  runValidHistory,
  successionRequested,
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
const unarchiveActionArb: fc.Arbitrary<RawAction> = fc.record({
  type: fc.constant('unarchive' as const),
});
const deleteActionArb: fc.Arbitrary<RawAction> = fc.record({
  type: fc.constant('delete' as const),
});
const recoverActionArb: fc.Arbitrary<RawAction> = fc.record({
  type: fc.constant('recover' as const),
});

const activeActionArb: fc.Arbitrary<RawAction> = fc.oneof(
  headActionArb,
  acceptActionArb,
  consumeActionArb,
);
const anyActionArb: fc.Arbitrary<RawAction> = fc.oneof(
  headActionArb,
  acceptActionArb,
  consumeActionArb,
  archiveActionArb,
  unarchiveActionArb,
  deleteActionArb,
  recoverActionArb,
);

const scriptArb: fc.Arbitrary<
  HistoryScript & { readonly replayPick: number; readonly conflictPick: number }
> = fc.record({
  initialSessionId: nonEmptyText,
  generation: fc.integer({ min: 1, max: 10 }),
  actions: fc.array(anyActionArb, { minLength: 4, maxLength: 12 }),
  replayPick: fc.nat({ max: 100 }),
  conflictPick: fc.nat({ max: 100 }),
});

const rejectionScriptArb = fc.record({
  initialSessionId: nonEmptyText,
  generation: fc.integer({ min: 1, max: 10 }),
  actions: fc.array(activeActionArb, { maxLength: 10 }),
  delta: fc.integer({ min: -6, max: 6 }),
  otherThreadId: nonEmptyText.filter((value) => value !== THREAD_A),
});

const tamperScriptArb = fc.record({
  initialSessionId: nonEmptyText,
  generation: fc.integer({ min: 1, max: 10 }),
  actions: fc.array(activeActionArb, { minLength: 1, maxLength: 8 }),
  indexPick: fc.nat({ max: 100 }),
  operation: fc.constantFrom(
    'position' as const,
    'thread' as const,
    'duplicate-key' as const,
    'duplicate-event' as const,
    'reverse' as const,
  ),
});

function expectValidationError(fn: () => unknown, reason: ThreadEventRejectionReason): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ThreadOwnedValidationError);
    expect((error as ThreadOwnedValidationError).reason).toBe(reason);
    return;
  }
  throw new Error(`expected ThreadOwnedValidationError(${reason})`);
}

describe('thread-owned projection properties (WO-01)', () => {
  it('derives the same projection from commit, zero-based rebuild and an independent oracle', () => {
    const reached = {
      head: 0,
      accept: 0,
      consume: 0,
      archive: 0,
      unarchive: 0,
      delete: 0,
      recover: 0,
    };

    const probe = runValidHistory({
      initialSessionId: 'session-probe',
      generation: 1,
      actions: [
        { type: 'accept', inputId: 'input-probe' },
        { type: 'consume', pick: 0 },
        { type: 'head', sessionId: 'session-next' },
        { type: 'archive' },
        { type: 'unarchive' },
        { type: 'recover' },
        { type: 'accept', inputId: 'input-after' },
        { type: 'consume', pick: 0 },
        { type: 'archive' },
        { type: 'delete' },
      ],
    });
    expect(probe.branches).toEqual({
      head: 1,
      accept: 2,
      consume: 2,
      archive: 2,
      unarchive: 1,
      delete: 1,
      recover: 1,
    });

    fc.assert(
      fc.property(scriptArb, (script) => {
        const run = runValidHistory(script);
        reached.head += run.branches.head;
        reached.accept += run.branches.accept;
        reached.consume += run.branches.consume;
        reached.archive += run.branches.archive;
        reached.unarchive += run.branches.unarchive;
        reached.delete += run.branches.delete;
        reached.recover += run.branches.recover;

        const finalPrefix = run.prefix;
        const expected = oracleProjection(finalPrefix);
        expect(validateCommittedPrefix(finalPrefix)).toEqual({
          valid: true,
          threadId: finalPrefix[0].threadId,
          projection: expected,
        });
        expect(rebuildFrameworkControlProjection(finalPrefix)).toEqual(expected);

        const snapshot = structuredClone(finalPrefix);
        const replayed = run.records[script.replayPick % run.records.length];
        const replayRequest = {
          ...replayed.request,
          eventId: `${replayed.request.eventId}-retry`,
          expectedPosition: 1,
        } as ThreadEventCommitRequest;
        const duplicate = commitThreadEvent(finalPrefix, replayRequest);
        expect(duplicate.status).toBe('duplicate');
        if (duplicate.status === 'duplicate') {
          expect(duplicate.fact).toEqual(replayed.fact);
          expect(duplicate.fact).not.toBe(replayed.fact);
          expect(Object.isFrozen(duplicate.fact)).toBe(true);
          expect(Object.isFrozen(duplicate.fact.payload)).toBe(true);
          expect(duplicate.projection).toEqual(expected);
        }
        expect(finalPrefix).toEqual(snapshot);

        const conflicted = run.records[script.conflictPick % run.records.length];
        const conflictRequest = {
          ...conflicted.request,
          cause: `${conflicted.request.cause}-changed`,
          eventId: `${conflicted.request.eventId}-conflict`,
          expectedPosition: finalPrefix.length + 1,
        } as ThreadEventCommitRequest;
        expect(commitThreadEvent(finalPrefix, conflictRequest)).toMatchObject({
          status: 'rejected',
          reason: 'idempotency_conflict',
        });
        expect(finalPrefix).toEqual(snapshot);
      }),
      { numRuns: 150 },
    );

    expect(reached.head).toBeGreaterThan(0);
    expect(reached.accept).toBeGreaterThan(0);
    expect(reached.consume).toBeGreaterThan(0);
    expect(reached.archive).toBeGreaterThan(0);
    expect(reached.unarchive).toBeGreaterThan(0);
    expect(reached.delete).toBeGreaterThan(0);
    expect(reached.recover).toBeGreaterThan(0);
  });

  it('rejects bad positions, cross-thread requests and missing thread ids without changing the prefix', () => {
    fc.assert(
      fc.property(rejectionScriptArb, (script) => {
        const run = runValidHistory(script);
        const nextPosition = run.prefix.length + 1;
        const wrongPosition =
          script.delta >= 0 ? nextPosition + script.delta + 1 : nextPosition + script.delta;
        const snapshot = structuredClone(run.prefix);

        expect(
          commitThreadEvent(
            run.prefix,
            successionRequested({
              expectedPosition: wrongPosition,
              idempotencyKey: 'k-wrong-order',
              eventId: 'e-wrong-order',
              successionId: 'succ-wrong-order',
              candidateSessionId: 's-wrong',
            }),
          ),
        ).toMatchObject({ status: 'rejected', reason: 'out_of_order' });
        expect(run.prefix).toEqual(snapshot);

        expect(
          commitThreadEvent(
            run.prefix,
            successionRequested({
              threadId: script.otherThreadId,
              expectedPosition: nextPosition,
              idempotencyKey: 'k-cross',
              eventId: 'e-cross',
              successionId: 'succ-cross',
              candidateSessionId: 's-cross',
            }),
          ),
        ).toMatchObject({ status: 'rejected', reason: 'thread_mismatch' });
        expect(run.prefix).toEqual(snapshot);

        expect(
          commitThreadEvent(
            run.prefix,
            successionRequested({
              threadId: '',
              expectedPosition: nextPosition,
              idempotencyKey: 'k-missing',
              eventId: 'e-missing',
              successionId: 'succ-missing',
              candidateSessionId: 's-missing',
            }),
          ),
        ).toMatchObject({ status: 'rejected', reason: 'missing_thread' });
        expect(run.prefix).toEqual(snapshot);
      }),
      { numRuns: 100 },
    );
  });

  it('isolates tampered prefixes across validate, rebuild and commit', () => {
    fc.assert(
      fc.property(tamperScriptArb, (script) => {
        const run = runValidHistory(script);
        const original = run.prefix;
        const snapshot = structuredClone(original);
        const tampered = structuredClone(original) as EventEnvelope[];
        const length = tampered.length;
        const index = script.indexPick % length;

        let operation = script.operation;
        if (length < 2 && operation !== 'position') {
          operation = 'position';
        }

        let reason: ThreadEventRejectionReason;
        switch (operation) {
          case 'position': {
            (tampered[index] as { position: number }).position += 2;
            reason = 'out_of_order';
            break;
          }
          case 'thread': {
            const target = index === 0 ? 1 : index;
            (tampered[target] as { threadId: string }).threadId = 'thread-intruder';
            reason = 'thread_mismatch';
            break;
          }
          case 'duplicate-key': {
            (tampered[length - 1] as { idempotencyKey: string }).idempotencyKey =
              tampered[0].idempotencyKey;
            reason = 'idempotency_conflict';
            break;
          }
          case 'duplicate-event': {
            (tampered[length - 1] as { eventId: string }).eventId = tampered[0].eventId;
            reason = 'invalid_event';
            break;
          }
          case 'reverse': {
            tampered.reverse();
            reason = 'missing_thread';
            break;
          }
        }

        expect(validateCommittedPrefix(tampered)).toMatchObject({ valid: false, reason });
        expectValidationError(() => rebuildFrameworkControlProjection(tampered), reason);
        expect(
          commitThreadEvent(
            tampered,
            successionRequested({
              expectedPosition: tampered.length + 1,
              idempotencyKey: 'k-tamper-commit',
              eventId: 'e-tamper-commit',
              successionId: 'succ-tamper',
              candidateSessionId: 's-tamper',
            }),
          ),
        ).toMatchObject({ status: 'rejected', reason });
        expect(original).toEqual(snapshot);
      }),
      { numRuns: 120 },
    );
  });
});
