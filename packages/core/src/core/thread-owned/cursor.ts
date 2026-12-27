/**
 * Thread-Owned Persistence 0.3.0 游标与断线对账（WO-06，INV-015）。
 *
 * 实时通知可以丢失、重复或乱序，但不是事实来源：业务处理必须依据已提交事实
 * 位置推进一个单调游标。`ThreadCursorReconciler` 只接受从账本按位置读取的
 * 事实，重复通知不会再次调用业务处理；断线后按最后确认位置重新读取全部缺失
 * 事实并逐位置推进，最终游标与账本 `through` 一致。
 */

import { ThreadOwnedValidationError } from './contract.js';
import type { ThreadEventStore } from './store.js';
import type {
  EventEnvelope,
  ThreadEventRejection,
  ThreadId,
} from './types.js';

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejected(
  reason: ThreadEventRejection['reason'],
  message: string,
): ThreadEventRejection {
  return { status: 'rejected', reason, message };
}

export interface ThreadCursorNotification {
  readonly threadId: ThreadId;
  readonly position: number;
  /** 可选通知侧事件 ID；只用于与账本事实核对，不作为事实来源。 */
  readonly eventId?: string;
}

export interface ThreadCursorHandlerContext {
  readonly threadId: ThreadId;
  readonly position: number;
  readonly fact: EventEnvelope;
  readonly cursorBefore: number;
}

export type ThreadCursorNotificationHandler = (
  context: ThreadCursorHandlerContext,
) => void | Promise<void>;

export interface ThreadCursorReconcilerOptions {
  readonly store: ThreadEventStore;
  readonly threadId: ThreadId;
  /** 最后已确认位置；0 表示从 Thread 创建事实开始。 */
  readonly cursor?: number;
  /** 业务处理回调；同一位置至多调用一次。 */
  readonly onNotification?: ThreadCursorNotificationHandler;
}

export type ThreadCursorApplyResult =
  | {
      readonly status: 'applied';
      readonly position: number;
      readonly cursor: number;
      readonly fact: EventEnvelope;
    }
  | {
      readonly status: 'duplicate';
      readonly position: number;
      readonly cursor: number;
    }
  | {
      readonly status: 'out_of_order';
      readonly position: number;
      readonly cursor: number;
      readonly expectedPosition: number;
    }
  | ThreadEventRejection & { readonly cursor: number };

export interface ThreadCursorReconcileResult {
  readonly status: 'reconciled';
  readonly fromCursor: number;
  readonly cursor: number;
  readonly through: number;
  readonly appliedPositions: readonly number[];
}

export class ThreadCursorReconciler {
  readonly store: ThreadEventStore;
  readonly threadId: ThreadId;
  private cursorValue: number;
  private readonly onNotification: ThreadCursorNotificationHandler | undefined;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: ThreadCursorReconcilerOptions) {
    if (!isNonEmptyString(options.threadId)) {
      throw new ThreadOwnedValidationError(
        'missing_thread',
        'ThreadCursorReconciler requires a non-empty threadId',
      );
    }
    const cursor = options.cursor ?? 0;
    if (typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < 0) {
      throw new ThreadOwnedValidationError(
        'invalid_event',
        'cursor must be a non-negative safe integer',
      );
    }
    this.store = options.store;
    this.threadId = options.threadId;
    this.cursorValue = cursor;
    this.onNotification = options.onNotification;
  }

  get cursor(): number {
    return this.cursorValue;
  }

  /**
   * 接收一条实时通知：只推进连续位置，并从权威事实账本读取对应事实后调用
   * 业务处理。重复/旧通知直接返回 duplicate；超前通知返回 out_of_order 且
   * 不推进游标，调用方应通过 `reconcile()` 按最后确认位置重新读取。
   */
  applyNotification(notification: ThreadCursorNotification): Promise<ThreadCursorApplyResult> {
    return this.enqueue(() => this.applyNotificationInternal(notification));
  }

  /**
   * 按最后确认位置重新读取全部已提交事实并逐位置处理，用于断线重连对账。
   * 已处理过的位置不会再次触发业务处理。
   */
  reconcile(): Promise<ThreadCursorReconcileResult> {
    return this.enqueue(async () => {
      const fromCursor = this.cursorValue;
      const slice = await this.store.readFactsAfter(this.threadId, fromCursor);
      const appliedPositions: number[] = [];
      for (const fact of slice.facts) {
        const cursorBefore = this.cursorValue;
        if (fact.position !== cursorBefore + 1) {
          throw new ThreadOwnedValidationError(
            'out_of_order',
            `ledger slice position ${fact.position} does not follow cursor ${cursorBefore}`,
          );
        }
        await this.invokeHandler(fact, cursorBefore);
        this.cursorValue = fact.position;
        appliedPositions.push(fact.position);
      }
      return {
        status: 'reconciled' as const,
        fromCursor,
        cursor: this.cursorValue,
        through: slice.through,
        appliedPositions: Object.freeze(appliedPositions),
      };
    });
  }

  private async applyNotificationInternal(
    notification: ThreadCursorNotification,
  ): Promise<ThreadCursorApplyResult> {
    const current = this.cursorValue;
    if (!isRecord(notification)) {
      return { ...rejected('invalid_event', 'notification must be an object'), cursor: current };
    }
    if (notification.threadId !== this.threadId) {
      return {
        ...rejected(
          'thread_mismatch',
          `notification thread "${String(notification.threadId)}" does not match "${this.threadId}"`,
        ),
        cursor: current,
      };
    }
    const position = notification.position;
    if (!isPositiveInteger(position)) {
      return {
        ...rejected('invalid_event', 'notification position must be a positive safe integer'),
        cursor: current,
      };
    }
    if (position <= current) {
      return { status: 'duplicate', position, cursor: current };
    }
    if (position !== current + 1) {
      return {
        status: 'out_of_order',
        position,
        cursor: current,
        expectedPosition: current + 1,
      };
    }

    const slice = await this.store.readFactsAfter(this.threadId, current);
    const fact = slice.facts.find((candidate) => candidate.position === position);
    if (!fact) {
      return {
        ...rejected(
          'out_of_order',
          `notification position ${position} is not yet committed (through ${slice.through})`,
        ),
        cursor: current,
      };
    }
    if (
      notification.eventId !== undefined
      && notification.eventId !== fact.eventId
    ) {
      return {
        ...rejected(
          'invalid_event',
          `notification eventId "${String(notification.eventId)}" does not match ledger fact at position ${position}`,
        ),
        cursor: current,
      };
    }

    await this.invokeHandler(fact, current);
    this.cursorValue = position;
    return { status: 'applied', position, cursor: this.cursorValue, fact };
  }

  private async invokeHandler(fact: EventEnvelope, cursorBefore: number): Promise<void> {
    if (!this.onNotification) return;
    await this.onNotification({
      threadId: this.threadId,
      position: fact.position,
      fact,
      cursorBefore,
    });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation, operation);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
