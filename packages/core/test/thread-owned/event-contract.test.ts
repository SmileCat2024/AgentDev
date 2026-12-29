/**
 * WO-01 固定判据：事件归属、顺序、幂等、冲突与篡改隔离。
 */

import { describe, expect, it } from 'vitest';

import {
  ThreadOwnedValidationError,
  commitThreadEvent,
  createInputReceipt,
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
  THREAD_B,
  headAdvanced,
  inputAccepted,
  inputConsumed,
  oracleProjection,
  successionRequested,
  successorReady,
  threadArchived,
  threadCreated,
} from './helpers.js';

function commitOk(prefix: readonly EventEnvelope[], request: ThreadEventCommitRequest) {
  const result = commitThreadEvent(prefix, request);
  expect(result.status).toBe('committed');
  if (result.status !== 'committed') {
    throw new Error(`expected committed, got ${result.status}`);
  }
  return result;
}

function commitSuccession(
  prefix: readonly EventEnvelope[],
  fromSessionId: string,
  toSessionId: string,
  tag: string,
) {
  const base = prefix.length;
  const consecutive = `succ-${tag}`;
  const requested = commitOk(
    prefix,
    successionRequested({
      expectedPosition: base + 1,
      idempotencyKey: `k-req-${tag}`,
      eventId: `e-req-${tag}`,
      cause: 'succession',
      successionId: consecutive,
      candidateSessionId: toSessionId,
    }),
  );
  const ready = commitOk(
    [...prefix, requested.fact],
    successorReady({
      expectedPosition: base + 2,
      idempotencyKey: `k-ready-${tag}`,
      eventId: `e-ready-${tag}`,
      cause: 'succession',
      successionId: consecutive,
      candidateSessionId: toSessionId,
    }),
  );
  const advanced = commitOk(
    [...prefix, requested.fact, ready.fact],
    headAdvanced({
      expectedPosition: base + 3,
      idempotencyKey: `k-advance-${tag}`,
      eventId: `e-advance-${tag}`,
      cause: 'succession',
      successionId: consecutive,
      fromSessionId,
      toSessionId,
    }),
  );
  return {
    prefix: [...prefix, requested.fact, ready.fact, advanced.fact],
    requested,
    ready,
    advanced,
  };
}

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

describe('thread-owned event contract (WO-01)', () => {
  it('commits the minimal thread lifecycle and derives a deterministic projection and receipt', () => {
    const created = commitOk(
      [],
      threadCreated({
        expectedPosition: 1,
        idempotencyKey: 'key-create',
        eventId: 'evt-create',
        initialSessionId: 'session-0',
        generation: 2,
      }),
    );

    expect(created.fact).toMatchObject({
      threadId: THREAD_A,
      position: 1,
      kind: 'thread.created',
      eventId: 'evt-create',
      idempotencyKey: 'key-create',
    });
    expect(created.projection).toEqual({
      threadId: THREAD_A,
      through: 1,
      headSessionId: 'session-0',
      authority: { threadId: THREAD_A, sessionId: 'session-0', generation: 2 },
      pendingInputIds: [],
      archived: false,
      deleted: false,
      headFrozen: false,
      succession: null,
      historicalSessionIds: [],
      runtimeGeneration: 2,
      runtimeStatus: 'running',
    });
    expect(created.projection).toEqual(oracleProjection([created.fact]));
    expect(rebuildFrameworkControlProjection([created.fact])).toEqual(oracleProjection([created.fact]));
    expect(validateCommittedPrefix([created.fact])).toEqual({
      valid: true,
      threadId: THREAD_A,
      projection: oracleProjection([created.fact]),
    });

    const accepted = commitOk(
      [created.fact],
      inputAccepted({
        expectedPosition: 2,
        idempotencyKey: 'key-input',
        eventId: 'evt-input',
        inputId: 'input-1',
      }),
    );
    expect(accepted.projection.pendingInputIds).toEqual(['input-1']);
    expect(accepted.projection).toEqual(oracleProjection([created.fact, accepted.fact]));
    expect(createInputReceipt(accepted.fact)).toEqual({
      inputId: 'input-1',
      threadId: THREAD_A,
      position: 2,
      eventId: 'evt-input',
    });
    expect(() => createInputReceipt(created.fact)).toThrow(ThreadOwnedValidationError);
  });

  it('rejects missing thread identity or missing creation fact', () => {
    expect(
      commitThreadEvent(
        [],
        threadCreated({ threadId: '', expectedPosition: 1, idempotencyKey: 'k', eventId: 'e' }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'missing_thread' });
    expect(
      commitThreadEvent(
        [],
        threadCreated({ threadId: '   ', expectedPosition: 1, idempotencyKey: 'k', eventId: 'e' }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'missing_thread' });
    expect(
      commitThreadEvent(
        [],
        successionRequested({
          expectedPosition: 1,
          idempotencyKey: 'k',
          eventId: 'e',
          successionId: 'succ-1',
          candidateSessionId: 'session-1',
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'missing_thread' });

    expect(validateCommittedPrefix([])).toMatchObject({ valid: false, reason: 'missing_thread' });
    expectValidationError(() => rebuildFrameworkControlProjection([]), 'missing_thread');

    const orphan = {
      threadId: THREAD_A,
      position: 1,
      eventId: 'e-orphan',
      idempotencyKey: 'k-orphan',
      cause: 'input',
      kind: 'input.accepted',
      payload: { inputId: 'input-1', text: 'text:input-1' },
    } as unknown as EventEnvelope;
    expect(validateCommittedPrefix([orphan])).toMatchObject({ valid: false, reason: 'missing_thread' });
    expectValidationError(() => rebuildFrameworkControlProjection([orphan]), 'missing_thread');
    expect(
      commitThreadEvent(
        [orphan],
        successionRequested({
          expectedPosition: 2,
          idempotencyKey: 'k-next',
          eventId: 'e-next',
          successionId: 'succ-1',
          candidateSessionId: 'session-1',
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'missing_thread' });
  });

  it('rejects out-of-order submissions and damaged prefixes without changing the prefix', () => {
    const created = commitOk([], threadCreated());
    const prefix = [created.fact];
    const snapshot = structuredClone(prefix);

    for (const position of [0, 1, 3, 1.5, -1]) {
      const result = commitThreadEvent(
        prefix,
        successionRequested({
          expectedPosition: position,
          idempotencyKey: `k-${position}`,
          eventId: `e-${position}`,
          successionId: `succ-${position}`,
          candidateSessionId: 'session-1',
        }),
      );
      expect(result).toMatchObject({ status: 'rejected', reason: 'out_of_order' });
    }

    const head = commitOk(
      prefix,
      inputAccepted({
        expectedPosition: 2,
        idempotencyKey: 'k-input-2',
        eventId: 'e-input-2',
        inputId: 'input-2',
      }),
    );
    const goodPrefix = [...prefix, head.fact];
    const stale = commitThreadEvent(
      goodPrefix,
      inputAccepted({
        expectedPosition: 2,
        idempotencyKey: 'k-stale',
        eventId: 'e-stale',
        inputId: 'input-stale',
      }),
    );
    expect(stale).toMatchObject({ status: 'rejected', reason: 'out_of_order' });
    expect(prefix).toEqual(snapshot);

    const damaged = structuredClone(goodPrefix) as EventEnvelope[];
    (damaged[1] as { position: number }).position = 3;
    expect(validateCommittedPrefix(damaged)).toMatchObject({ valid: false, reason: 'out_of_order' });
    expectValidationError(() => rebuildFrameworkControlProjection(damaged), 'out_of_order');
    expect(
      commitThreadEvent(
        damaged,
        inputAccepted({
          expectedPosition: 3,
          idempotencyKey: 'k-next',
          eventId: 'e-next',
          inputId: 'input-next',
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'out_of_order' });
    expect(goodPrefix).toEqual([prefix[0], head.fact]);
  });

  it('treats a duplicate idempotency key with identical content as idempotent', () => {
    const created = commitOk(
      [],
      threadCreated({
        expectedPosition: 1,
        idempotencyKey: 'key-create',
        eventId: 'evt-create',
      }),
    );
    const request = inputAccepted({
      expectedPosition: 2,
      idempotencyKey: 'key-input',
      eventId: 'evt-input',
      cause: 'input',
      inputId: 'input-1',
    });
    const first = commitOk([created.fact], request);
    const prefix = [created.fact, first.fact];
    const snapshot = structuredClone(prefix);

    const retry = {
      ...request,
      eventId: 'evt-input-retry',
      expectedPosition: 99,
    } as ThreadEventCommitRequest;
    const replay = commitThreadEvent(prefix, retry);
    expect(replay.status).toBe('duplicate');
    if (replay.status === 'duplicate') {
      expect(replay.fact).toEqual(first.fact);
      expect(replay.projection).toEqual(oracleProjection(prefix));
    }
    expect(replay).not.toBe(first);
    expect(prefix).toEqual(snapshot);

    const head = commitOk(
      prefix,
      inputAccepted({
        expectedPosition: 3,
        idempotencyKey: 'key-input-2',
        eventId: 'evt-input-2',
        inputId: 'input-2',
      }),
    );
    const afterHead = [...prefix, head.fact];
    const archive = commitOk(
      afterHead,
      threadArchived({
        expectedPosition: 4,
        idempotencyKey: 'key-archive',
        eventId: 'evt-archive',
      }),
    );
    const finalPrefix = [...afterHead, archive.fact];
    const replayAfterArchive = commitThreadEvent(finalPrefix, request);
    expect(replayAfterArchive.status).toBe('duplicate');
    if (replayAfterArchive.status === 'duplicate') {
      expect(replayAfterArchive.fact).toEqual(first.fact);
      expect(replayAfterArchive.projection).toEqual(oracleProjection(finalPrefix));
    }
    expect(finalPrefix).toHaveLength(4);
  });

  it('returns a frozen normalized duplicate fact copy without freezing caller input and keeps old-position retry valid', () => {
    const created = commitOk(
      [],
      threadCreated({
        expectedPosition: 1,
        idempotencyKey: 'key-create',
        eventId: 'evt-create',
      }),
    );
    const request = inputAccepted({
      expectedPosition: 2,
      idempotencyKey: 'key-input',
      eventId: 'evt-input',
      cause: 'input',
      inputId: 'input-1',
    });
    const first = commitOk([created.fact], request);
    const prefix = structuredClone([created.fact, first.fact]);
    (prefix[1].payload as Record<string, unknown>).extra = 'drop-me';

    expect(Object.isFrozen(prefix[0])).toBe(false);
    expect(Object.isFrozen(prefix[1])).toBe(false);
    expect(Object.isFrozen(prefix[1].payload)).toBe(false);

    const oldPositionRetry = {
      ...request,
      eventId: 'evt-input-retry',
      expectedPosition: 2,
    } as ThreadEventCommitRequest;
    const duplicate = commitThreadEvent(prefix, oldPositionRetry);
    expect(duplicate.status).toBe('duplicate');
    if (duplicate.status !== 'duplicate') {
      throw new Error('expected duplicate');
    }
    expect(duplicate.fact).not.toBe(prefix[1]);
    expect(duplicate.fact).toEqual({
      threadId: THREAD_A,
      position: 2,
      eventId: 'evt-input',
      idempotencyKey: 'key-input',
      cause: 'input',
      kind: 'input.accepted',
      payload: { inputId: 'input-1', text: 'text:input-1' },
    });
    expect(Object.isFrozen(duplicate.fact)).toBe(true);
    expect(Object.isFrozen(duplicate.fact.payload)).toBe(true);
    expect(Object.isFrozen(prefix[0])).toBe(false);
    expect(Object.isFrozen(prefix[1])).toBe(false);
    expect(Object.isFrozen(prefix[1].payload)).toBe(false);
    expect((prefix[1].payload as Record<string, unknown>).extra).toBe('drop-me');
    expect(duplicate.projection.pendingInputIds).toEqual(['input-1']);

    (prefix[1].payload as Record<string, unknown>).inputId = 'mutated-after-duplicate';
    expect(duplicate.fact.payload).toEqual({ inputId: 'input-1', text: 'text:input-1' });
    expect(duplicate.projection.pendingInputIds).toEqual(['input-1']);
  });

  it('rejects the same idempotency key with different content as a conflict', () => {
    const created = commitOk(
      [],
      threadCreated({
        expectedPosition: 1,
        idempotencyKey: 'key-create',
        eventId: 'evt-create',
      }),
    );
    const first = commitOk(
      [created.fact],
      inputAccepted({
        expectedPosition: 2,
        idempotencyKey: 'key-input',
        eventId: 'evt-input',
        cause: 'input',
        inputId: 'input-1',
      }),
    );
    const prefix = [created.fact, first.fact];
    const snapshot = structuredClone(prefix);

    const attempts: ThreadEventCommitRequest[] = [
      inputAccepted({
        expectedPosition: 3,
        idempotencyKey: 'key-input',
        eventId: 'evt-input-2',
        cause: 'input',
        inputId: 'input-2',
      }),
      inputAccepted({
        expectedPosition: 3,
        idempotencyKey: 'key-input',
        eventId: 'evt-input-3',
        cause: 'different-cause',
        inputId: 'input-1',
      }),
      successionRequested({
        expectedPosition: 3,
        idempotencyKey: 'key-input',
        eventId: 'evt-head',
        cause: 'input',
        successionId: 'succ-conflict',
        candidateSessionId: 'session-1',
      }),
    ];
    for (const attempt of attempts) {
      expect(commitThreadEvent(prefix, attempt)).toMatchObject({
        status: 'rejected',
        reason: 'idempotency_conflict',
      });
    }
    expect(prefix).toEqual(snapshot);
  });

  it('enforces thread ownership and per-thread idempotency scope', () => {
    const created = commitOk([], threadCreated());
    const prefix = [created.fact];

    const crossThread = commitThreadEvent(
      prefix,
      successionRequested({
        threadId: THREAD_B,
        expectedPosition: 2,
        idempotencyKey: 'k-cross',
        eventId: 'e-cross',
        successionId: 'succ-cross',
        candidateSessionId: 'session-1',
      }),
    );
    expect(crossThread).toMatchObject({ status: 'rejected', reason: 'thread_mismatch' });
    expect(prefix).toEqual([created.fact]);

    const mixed = [
      created.fact,
      {
        ...structuredClone(created.fact),
        threadId: THREAD_B,
        position: 2,
        eventId: 'e-mixed',
        idempotencyKey: 'k-mixed',
        kind: 'succession.requested',
        payload: { successionId: 'succ-mixed', candidateSessionId: 'session-1' },
      },
    ] as EventEnvelope[];
    expect(validateCommittedPrefix(mixed)).toMatchObject({
      valid: false,
      reason: 'thread_mismatch',
    });
    expectValidationError(() => rebuildFrameworkControlProjection(mixed), 'thread_mismatch');
    expect(
      commitThreadEvent(
        mixed,
        successionRequested({
          threadId: THREAD_B,
          expectedPosition: 3,
          idempotencyKey: 'k-next',
          eventId: 'e-next',
          successionId: 'succ-next',
          candidateSessionId: 'session-2',
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'thread_mismatch' });

    const createdOnOtherThread = commitOk(
      [],
      threadCreated({
        threadId: THREAD_B,
        expectedPosition: 1,
        idempotencyKey: 'key-create',
        eventId: 'evt-create',
        initialSessionId: 'session-b0',
      }),
    );
    expect(createdOnOtherThread.fact.threadId).toBe(THREAD_B);
  });

  it('enforces input transitions and the archival boundary', () => {
    const created = commitOk([], threadCreated());
    const accepted = commitOk(
      [created.fact],
      inputAccepted({
        expectedPosition: 2,
        idempotencyKey: 'k-in-1',
        eventId: 'e-in-1',
        inputId: 'in-1',
      }),
    );
    let prefix = [created.fact, accepted.fact];

    expect(
      commitThreadEvent(
        prefix,
        inputAccepted({
          expectedPosition: 3,
          idempotencyKey: 'k-in-1b',
          eventId: 'e-in-1b',
          inputId: 'in-1',
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'input_conflict' });
    expect(
      commitThreadEvent(
        prefix,
        inputConsumed({
          expectedPosition: 3,
          idempotencyKey: 'k-c-unknown',
          eventId: 'e-c-unknown',
          inputId: 'in-unknown',
          sessionId: 'session-0',
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'input_not_pending' });

    const consumed = commitOk(
      prefix,
      inputConsumed({
        expectedPosition: 3,
        idempotencyKey: 'k-c-1',
        eventId: 'e-c-1',
        inputId: 'in-1',
        sessionId: 'session-0',
      }),
    );
    prefix = [...prefix, consumed.fact];
    expect(consumed.projection.pendingInputIds).toEqual([]);

    expect(
      commitThreadEvent(
        prefix,
        inputConsumed({
          expectedPosition: 4,
          idempotencyKey: 'k-c-2',
          eventId: 'e-c-2',
          inputId: 'in-1',
          sessionId: 'session-0',
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'input_not_pending' });

    const accepted2 = commitOk(
      prefix,
      inputAccepted({
        expectedPosition: 4,
        idempotencyKey: 'k-in-2',
        eventId: 'e-in-2',
        inputId: 'in-2',
      }),
    );
    prefix = [...prefix, accepted2.fact];

    const archived = commitOk(
      prefix,
      threadArchived({
        expectedPosition: 5,
        idempotencyKey: 'k-archive',
        eventId: 'e-archive',
      }),
    );
    prefix = [...prefix, archived.fact];
    expect(archived.projection).toMatchObject({
      archived: true,
      headSessionId: 'session-0',
      authority: null,
      pendingInputIds: ['in-2'],
    });
    expect(archived.projection).toEqual(oracleProjection(prefix));

    expect(
      commitThreadEvent(
        prefix,
        successionRequested({
          expectedPosition: 6,
          idempotencyKey: 'k-after',
          eventId: 'e-after',
          successionId: 'succ-after',
          candidateSessionId: 'session-1',
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'thread_archived' });
    expect(
      commitThreadEvent(
        prefix,
        threadCreated({
          expectedPosition: 6,
          idempotencyKey: 'k-create-2',
          eventId: 'e-create-2',
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'thread_already_exists' });
  });

  it('derives head from position order and rejects reversed replay', () => {
    const created = commitOk([], threadCreated({ initialSessionId: 's0', generation: 3 }));
    const first = commitSuccession([created.fact], 's0', 's1', 'one');
    const second = commitSuccession(first.prefix, 's1', 's2', 'two');
    const prefix = second.prefix;
    const h2 = second.advanced;
    expect(h2.projection.headSessionId).toBe('s2');
    expect(h2.projection.historicalSessionIds).toEqual(['s0', 's1']);
    expect(h2.projection.authority).toEqual({
      threadId: THREAD_A,
      sessionId: 's2',
      generation: 3,
    });
    expect(h2.projection).toEqual(oracleProjection(prefix));
    expect(rebuildFrameworkControlProjection(prefix)).toEqual(oracleProjection(prefix));

    const s2First = commitSuccession([created.fact], 's0', 's2', 'alt-s2');
    const s1AfterS2 = commitSuccession(s2First.prefix, 's2', 's1', 'alt-s1');
    expect(s1AfterS2.advanced.projection.headSessionId).toBe('s1');
    expect(s1AfterS2.advanced.projection.historicalSessionIds).toEqual(['s0', 's2']);
    expect(s2First.advanced.projection.headSessionId).toBe('s2');

    const swapped = [prefix[0], prefix[2], prefix[1], ...prefix.slice(3)];
    expect(validateCommittedPrefix(swapped)).toMatchObject({
      valid: false,
      reason: 'out_of_order',
    });
    expectValidationError(() => rebuildFrameworkControlProjection(swapped), 'out_of_order');

    const reversed = [...prefix].reverse();
    expect(validateCommittedPrefix(reversed)).toMatchObject({
      valid: false,
      reason: 'missing_thread',
    });
    expectValidationError(() => rebuildFrameworkControlProjection(reversed), 'missing_thread');
  });

  it('validates every required input fact field and position range for InputReceipt', () => {
    const validFact = {
      threadId: THREAD_A,
      position: 2,
      eventId: 'evt-input',
      idempotencyKey: 'key-input',
      cause: 'input',
      kind: 'input.accepted',
      payload: { inputId: 'input-1', text: 'text:input-1' },
    } as unknown as EventEnvelope;
    expect(createInputReceipt(validFact)).toEqual({
      inputId: 'input-1',
      threadId: THREAD_A,
      position: 2,
      eventId: 'evt-input',
    });

    const invalidFacts: unknown[] = [
      { ...validFact, position: Number.NaN },
      { ...validFact, position: Number.POSITIVE_INFINITY },
      { ...validFact, position: 2.5 },
      { ...validFact, position: 1 },
      { ...validFact, position: 0 },
      { ...validFact, position: -2 },
      { ...validFact, position: '2' },
      { ...validFact, threadId: '' },
      { ...validFact, eventId: '   ' },
      { ...validFact, idempotencyKey: undefined },
      { ...validFact, cause: '' },
      { ...validFact, payload: {} },
      { ...validFact, kind: 'thread.created' },
      null,
    ];
    for (const fact of invalidFacts) {
      let thrown: unknown;
      try {
        createInputReceipt(fact as EventEnvelope);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ThreadOwnedValidationError);
      expect((thrown as ThreadOwnedValidationError).reason).toBe('invalid_event');
    }
  });

  it('formats invalid kind and position diagnostics without throwing on BigInt or circular values', () => {
    const created = commitOk([], threadCreated());
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    const baseRequest = successionRequested({
      expectedPosition: 2,
      idempotencyKey: 'k-diag',
      eventId: 'e-diag',
      successionId: 'succ-diag',
      candidateSessionId: 's1',
    });
    const invalidKindRequest = { ...baseRequest, kind: 1n } as unknown as ThreadEventCommitRequest;
    expect(() => commitThreadEvent([created.fact], invalidKindRequest)).not.toThrow();
    expect(commitThreadEvent([created.fact], invalidKindRequest)).toMatchObject({
      status: 'rejected',
      reason: 'invalid_event',
    });
    const circularKindRequest = { ...baseRequest, kind: circular } as unknown as ThreadEventCommitRequest;
    expect(() => commitThreadEvent([created.fact], circularKindRequest)).not.toThrow();
    expect(commitThreadEvent([created.fact], circularKindRequest)).toMatchObject({
      status: 'rejected',
      reason: 'invalid_event',
    });

    const bigintKindPrefix = structuredClone([created.fact]) as Array<Record<string, unknown>>;
    bigintKindPrefix[0].kind = 1n;
    expect(() => validateCommittedPrefix(bigintKindPrefix as unknown as EventEnvelope[])).not.toThrow();
    expect(validateCommittedPrefix(bigintKindPrefix as unknown as EventEnvelope[])).toMatchObject({
      valid: false,
      reason: 'invalid_event',
    });
    const circularKindPrefix = structuredClone([created.fact]) as Array<Record<string, unknown>>;
    circularKindPrefix[0].kind = circular;
    expect(validateCommittedPrefix(circularKindPrefix as unknown as EventEnvelope[])).toMatchObject({
      valid: false,
      reason: 'invalid_event',
    });

    const bigintPositionPrefix = structuredClone([created.fact]) as Array<Record<string, unknown>>;
    bigintPositionPrefix[0].position = 2n;
    expect(() => validateCommittedPrefix(bigintPositionPrefix as unknown as EventEnvelope[])).not.toThrow();
    expect(validateCommittedPrefix(bigintPositionPrefix as unknown as EventEnvelope[])).toMatchObject({
      valid: false,
      reason: 'out_of_order',
    });
    expect(
      commitThreadEvent(bigintPositionPrefix as unknown as EventEnvelope[], baseRequest),
    ).toMatchObject({ status: 'rejected', reason: 'out_of_order' });

    const circularPositionPrefix = structuredClone([created.fact]) as Array<Record<string, unknown>>;
    circularPositionPrefix[0].position = circular;
    expect(() => validateCommittedPrefix(circularPositionPrefix as unknown as EventEnvelope[])).not.toThrow();
    expect(validateCommittedPrefix(circularPositionPrefix as unknown as EventEnvelope[])).toMatchObject({
      valid: false,
      reason: 'out_of_order',
    });
    expect(
      commitThreadEvent(circularPositionPrefix as unknown as EventEnvelope[], baseRequest),
    ).toMatchObject({ status: 'rejected', reason: 'out_of_order' });

    const bigintExpectedPosition = {
      ...baseRequest,
      expectedPosition: 3n,
    } as unknown as ThreadEventCommitRequest;
    expect(() => commitThreadEvent([created.fact], bigintExpectedPosition)).not.toThrow();
    expect(commitThreadEvent([created.fact], bigintExpectedPosition)).toMatchObject({
      status: 'rejected',
      reason: 'out_of_order',
    });
    const circularExpectedPosition = {
      ...baseRequest,
      expectedPosition: circular,
    } as unknown as ThreadEventCommitRequest;
    expect(() => commitThreadEvent([created.fact], circularExpectedPosition)).not.toThrow();
    expect(commitThreadEvent([created.fact], circularExpectedPosition)).toMatchObject({
      status: 'rejected',
      reason: 'out_of_order',
    });
  });

  it('keeps projections read-only and prevents forged projections or mutated payloads from becoming facts', () => {
    const created = commitOk([], threadCreated());
    const prefix = [created.fact];
    const snapshot = structuredClone(prefix);
    const projection = created.projection;

    expect(Object.isFrozen(projection)).toBe(true);
    expect(Object.isFrozen(projection.authority)).toBe(true);
    expect(Object.isFrozen(projection.pendingInputIds)).toBe(true);
    expect(() => {
      (projection as { headSessionId: string }).headSessionId = 'forged';
    }).toThrow(TypeError);
    expect(() => {
      (projection.authority as { sessionId: string }).sessionId = 'forged';
    }).toThrow(TypeError);
    expect(() => {
      (projection.pendingInputIds as string[]).push('forged');
    }).toThrow(TypeError);

    const forged = {
      ...structuredClone(projection),
      headSessionId: 'forged',
      through: 99,
    };
    expect(validateCommittedPrefix(forged as unknown as EventEnvelope[])).toMatchObject({
      valid: false,
      reason: 'invalid_event',
    });
    expectValidationError(
      () => rebuildFrameworkControlProjection(forged as unknown as EventEnvelope[]),
      'invalid_event',
    );
    expect(
      commitThreadEvent(
        forged as unknown as EventEnvelope[],
        successionRequested({
          expectedPosition: 2,
          idempotencyKey: 'k-1',
          eventId: 'e-1',
          successionId: 'succ-forged',
          candidateSessionId: 's1',
        }),
      ),
    ).toMatchObject({ status: 'rejected', reason: 'invalid_event' });

    const request = successionRequested({
      expectedPosition: 2,
      idempotencyKey: 'k-head',
      eventId: 'e-head',
      successionId: 'succ-head',
      candidateSessionId: 's1',
    });
    const withForgedProjection = { ...request, projection: forged } as unknown as ThreadEventCommitRequest;
    const requested = commitOk(prefix, withForgedProjection);
    expect(requested.projection.headSessionId).toBe('session-0');
    expect(requested.projection.headFrozen).toBe(true);
    expect(requested.projection.succession).toEqual({
      successionId: 'succ-head',
      candidateSessionId: 's1',
      phase: 'preparing',
    });
    expect(requested.projection).toEqual(oracleProjection([created.fact, requested.fact]));
    const ready = commitOk(
      [created.fact, requested.fact],
      successorReady({
        expectedPosition: 3,
        idempotencyKey: 'k-ready',
        eventId: 'e-ready',
        successionId: 'succ-head',
        candidateSessionId: 's1',
      }),
    );
    const advanced = commitOk(
      [created.fact, requested.fact, ready.fact],
      headAdvanced({
        expectedPosition: 4,
        idempotencyKey: 'k-advance',
        eventId: 'e-advance',
        successionId: 'succ-head',
        fromSessionId: 'session-0',
        toSessionId: 's1',
      }),
    );
    expect(advanced.projection.headSessionId).toBe('s1');
    expect(advanced.projection).toEqual(
      oracleProjection([created.fact, requested.fact, ready.fact, advanced.fact]),
    );
    expect(prefix).toEqual(snapshot);

    const mutablePayload = { inputId: 'input-1', text: 'text:input-1' };
    const inputRequest = {
      ...inputAccepted({
        expectedPosition: 2,
        idempotencyKey: 'k-in',
        eventId: 'e-in',
        inputId: 'input-1',
      }),
      payload: mutablePayload,
    } as unknown as ThreadEventCommitRequest;
    const accepted = commitOk(prefix, inputRequest);
    mutablePayload.inputId = 'tampered';
    expect(accepted.fact.payload).toEqual({ inputId: 'input-1', text: 'text:input-1' });
    expect(accepted.projection.pendingInputIds).toEqual(['input-1']);
    expect(Object.isFrozen(accepted.fact)).toBe(true);
    expect(Object.isFrozen(accepted.fact.payload)).toBe(true);
  });
});
