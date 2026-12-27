/**
 * Thread-Owned Persistence 0.3.0 Session succession 收口辅助（WO-03）。
 *
 * 接续状态机本身在 `contract.ts` 的已提交前缀折叠与 `commitThreadEvent` 中；
 * 本模块只处理“重开进程后如何收口遗留候选”：只从已提交事实前缀推导，不依赖
 * 旧进程内存。遗留候选按失败事实收口，旧 head 恢复为权威，Inbox 输入保持。
 */

import { commitThreadEvent, scanCommittedPrefix } from './contract.js';
import type {
  EventEnvelope,
  FrameworkControlProjection,
  ThreadEventCommitRequest,
  ThreadEventCommitResult,
  ThreadEventRejection,
} from './types.js';

export interface SuccessionReopenSettlementOptions {
  readonly eventId: string;
  readonly idempotencyKey: string;
  readonly cause: string;
  /** 失败事实中的原因文本；缺省 `reopened`。 */
  readonly reason?: string;
  /**
   * 可选：只收口指定 successionId 的候选。若重开后已出现新的接续尝试，
   * 传入旧 attempt 的 ID 会拒绝而不是影响后次尝试。
   */
  readonly successionId?: string;
}

export type SuccessionReopenSettlementPlan =
  | {
      readonly status: 'no_pending_succession';
      readonly projection: FrameworkControlProjection;
    }
  | {
      readonly status: 'settle';
      readonly request: ThreadEventCommitRequest;
    }
  | ThreadEventRejection;

export type SuccessionReopenSettlement =
  | {
      readonly status: 'no_pending_succession';
      readonly projection: FrameworkControlProjection;
    }
  | ThreadEventCommitResult;

function rejected(reason: ThreadEventRejection['reason'], message: string): ThreadEventRejection {
  return { status: 'rejected', reason, message };
}

/**
 * 从已提交前缀规划重开收口：若存在进行中的候选，生成一条匹配该候选身份的
 * `succession.failed` 请求；否则报告无需收口。纯函数，不修改前缀。
 */
export function planSuccessionSettlementAfterReopen(
  committedPrefix: readonly EventEnvelope[],
  options: SuccessionReopenSettlementOptions,
): SuccessionReopenSettlementPlan {
  const scan = scanCommittedPrefix(committedPrefix);
  if (!scan.ok) {
    return rejected(scan.reason, `committed prefix is invalid: ${scan.message}`);
  }
  const active = scan.projection.succession;
  if (active === null) {
    return { status: 'no_pending_succession', projection: scan.projection };
  }
  if (options.successionId !== undefined && options.successionId !== active.successionId) {
    return rejected(
      'succession_mismatch',
      `active succession "${active.successionId}" does not match expected "${options.successionId}"`,
    );
  }
  const request = {
    threadId: scan.threadId,
    expectedPosition: committedPrefix.length + 1,
    idempotencyKey: options.idempotencyKey,
    eventId: options.eventId,
    cause: options.cause,
    kind: 'succession.failed',
    payload: {
      successionId: active.successionId,
      candidateSessionId: active.candidateSessionId,
      reason: options.reason ?? 'reopened',
    },
  } as unknown as ThreadEventCommitRequest;
  return { status: 'settle', request };
}

/**
 * 纯函数重开收口：有遗留候选时追加 `succession.failed` 并返回提交结果；
 * 无遗留候选时返回 no_pending_succession。
 */
export function settleSuccessionAfterReopen(
  committedPrefix: readonly EventEnvelope[],
  options: SuccessionReopenSettlementOptions,
): SuccessionReopenSettlement {
  const plan = planSuccessionSettlementAfterReopen(committedPrefix, options);
  if (plan.status !== 'settle') {
    return plan;
  }
  return commitThreadEvent(committedPrefix, plan.request);
}
