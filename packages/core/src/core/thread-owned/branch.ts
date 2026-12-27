/**
 * Thread-Owned Persistence 0.3.0 分支谱系接口（WO-06）。
 *
 * 真正分叉的工作创建新的 Thread：分支身份、不可变祖先引用、初始 head 与
 * Runtime generation 全部写在同一条 `thread.created` 首事实中并由存储层原子
 * 发布，不存在“创建普通线程后再补谱系”的可观察窗口。分支不复制或共享可变
 * head、Inbox、Feature 状态指针、Runtime 或执行权；祖先继续追加事实不会改变
 * 分支已引用的前缀。
 */

import {
  ThreadOwnedValidationError,
  scanCommittedPrefix,
  threadPrefixDigest,
} from './contract.js';
import type { RuntimeFactMeta } from './runtime.js';
import type { ThreadEventStore } from './store.js';
import type {
  EventEnvelope,
  FrameworkControlProjection,
  SessionId,
  ThreadBranchProjection,
  ThreadCreatedPayload,
  ThreadEventCommitRequest,
  ThreadEventRejection,
  ThreadId,
} from './types.js';

function rejected(reason: ThreadEventRejection['reason'], message: string): ThreadEventRejection {
  return { status: 'rejected', reason, message };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/** 分支谱系读取面：从已提交事实前缀重建，只暴露首事实中的不可变祖先引用。 */
export function projectThreadBranch(prefix: readonly EventEnvelope[]): ThreadBranchProjection {
  const scan = scanCommittedPrefix(prefix);
  if (!scan.ok) {
    throw new ThreadOwnedValidationError(scan.reason, scan.message);
  }
  const lineage = scan.state.branchLineage;
  return Object.freeze({
    threadId: scan.threadId,
    through: prefix.length,
    isBranch: lineage !== null,
    sourceThreadId: lineage === null ? null : lineage.sourceThreadId,
    sourceThrough: lineage === null ? null : lineage.sourceThrough,
    sourcePrefixDigest: lineage === null ? null : lineage.sourcePrefixDigest,
  });
}

export interface BranchThreadOptions {
  readonly store: ThreadEventStore;
  readonly sourceThreadId: ThreadId;
  readonly newThreadId: ThreadId;
  readonly initialSessionId: SessionId;
  /** 新分支自己的 Runtime generation；缺省 1，不继承祖先运行代。 */
  readonly generation?: number;
  /** 祖先不可变事实前缀的位置；缺省源 Thread 当前最后已提交位置。 */
  readonly through?: number;
  readonly createdMeta: RuntimeFactMeta;
}

export type BranchThreadResult =
  | {
      readonly status: 'branched' | 'duplicate';
      readonly fact: EventEnvelope;
      readonly projection: FrameworkControlProjection;
      readonly lineage: ThreadBranchProjection;
      readonly sourceThrough: number;
      readonly sourcePrefixDigest: string;
    }
  | ThreadEventRejection;

/**
 * 从源 Thread 的不可变已提交前缀创建新分支 Thread。
 *
 * 仅提交一条 `thread.created` 事实（携带 `branchOf` 祖先引用），因此：
 * - 发布前终止：目标 Thread 无任何可见事实；
 * - 发布后终止：目标 Thread 已有完整且唯一的首事实（身份、祖先引用、初始 head）；
 * - 相同请求重试：按幂等键返回同一条首事实（`duplicate`）；
 * - 并发创建或既有目标：由原子首位置发布与契约判定唯一胜者/冲突。
 *
 * 新 Thread 拥有独立 head、Inbox、状态指针、Runtime 与 authority；祖先引用只
 * 记录 `sourcePrefixDigest`，不能借此写入或改变祖先，也不复制任何可变状态。
 */
export async function branchThread(options: BranchThreadOptions): Promise<BranchThreadResult> {
  const store = options.store;
  const sourceThreadId = options.sourceThreadId;
  const newThreadId = options.newThreadId;
  const initialSessionId = options.initialSessionId;
  const generation = options.generation ?? 1;
  const requestedThrough = options.through;
  const createdMeta: RuntimeFactMeta = {
    eventId: options.createdMeta.eventId,
    idempotencyKey: options.createdMeta.idempotencyKey,
    cause: options.createdMeta.cause,
  };

  if (!isNonEmptyString(sourceThreadId) || !isNonEmptyString(newThreadId)) {
    return rejected('invalid_event', 'branch requires non-empty sourceThreadId and newThreadId');
  }
  if (sourceThreadId === newThreadId) {
    return rejected('invalid_event', 'branch must create a distinct thread');
  }
  if (!isNonEmptyString(initialSessionId)) {
    return rejected('invalid_event', 'branch initialSessionId must be a non-empty string');
  }
  if (!isPositiveInteger(generation)) {
    return rejected('invalid_event', 'branch generation must be a positive safe integer');
  }

  const sourcePrefix = await store.readCommittedPrefix(sourceThreadId);
  if (sourcePrefix.length === 0) {
    return rejected(
      'missing_thread',
      `source thread "${sourceThreadId}" has no committed thread.created fact`,
    );
  }
  const sourceThrough = requestedThrough ?? sourcePrefix.length;
  if (!isPositiveInteger(sourceThrough) || sourceThrough > sourcePrefix.length) {
    return rejected(
      'invalid_event',
      `branch source position ${String(requestedThrough)} must be within 1..${sourcePrefix.length}`,
    );
  }
  const sourcePrefixDigest = threadPrefixDigest(sourcePrefix.slice(0, sourceThrough));

  const result = await store.commit({
    threadId: newThreadId,
    expectedPosition: 1,
    idempotencyKey: createdMeta.idempotencyKey,
    eventId: createdMeta.eventId,
    cause: createdMeta.cause,
    kind: 'thread.created',
    payload: {
      initialSessionId,
      generation,
      branchOf: {
        sourceThreadId,
        sourceThrough,
        sourcePrefixDigest,
      },
    },
  } as ThreadEventCommitRequest);
  if (result.status === 'rejected') {
    return result;
  }

  const prefix = await store.readCommittedPrefix(newThreadId);
  const scan = scanCommittedPrefix(prefix);
  if (!scan.ok) {
    throw new ThreadOwnedValidationError(scan.reason, scan.message);
  }
  const lineage = projectThreadBranch(prefix);
  const createdPayload = result.fact.payload as ThreadCreatedPayload;
  if (createdPayload.branchOf === undefined) {
    throw new ThreadOwnedValidationError(
      'invalid_event',
      `branch thread "${newThreadId}" creation fact is missing branch lineage`,
    );
  }
  return {
    status: result.status === 'committed' ? 'branched' : 'duplicate',
    fact: result.fact,
    projection: scan.projection,
    lineage,
    sourceThrough: createdPayload.branchOf.sourceThrough,
    sourcePrefixDigest: createdPayload.branchOf.sourcePrefixDigest,
  };
}
