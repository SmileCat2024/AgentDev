/**
 * Thread-Owned Persistence 0.3.0 最小事实契约（WO-01 / WO-03）。
 *
 * 仅暴露新内核需要的最小事件边界、Session succession 收口、校验与派生
 * 投影；不接入旧运行路径。
 */

export {
  ThreadOwnedValidationError,
  commitThreadEvent,
  createInputReceipt,
  rebuildFrameworkControlProjection,
  validateCommittedPrefix,
} from './contract.js';

export { ThreadEventStore, ThreadOwnedStoreError } from './store.js';
export type {
  ThreadEventCommitBarrierContext,
  ThreadEventCommitPhase,
  ThreadEventStoreLayout,
  ThreadEventStoreOptions,
  ThreadOwnedStoreErrorCode,
  ThreadProjectionRecovery,
  ThreadProjectionRecoverySource,
  ThreadProjectionSnapshotStatus,
} from './store.js';

export {
  planSuccessionSettlementAfterReopen,
  settleSuccessionAfterReopen,
} from './succession.js';
export type {
  SuccessionReopenSettlement,
  SuccessionReopenSettlementOptions,
  SuccessionReopenSettlementPlan,
} from './succession.js';

export type {
  Authority,
  CommittedPrefixValidation,
  EventEnvelope,
  FrameworkControlProjection,
  InputAcceptedPayload,
  InputConsumedPayload,
  InputReceipt,
  RuntimeGeneration,
  Session,
  SessionSuccessorPreparedPayload,
  SessionSuccessorReadyPayload,
  SuccessionFailedPayload,
  SuccessionPhase,
  SuccessionProjection,
  SuccessionRequestedPayload,
  Thread,
  ThreadArchivedPayload,
  ThreadCreatedPayload,
  ThreadEventCommitRequest,
  ThreadEventCommitResult,
  ThreadEventKind,
  ThreadEventPayloads,
  ThreadEventRejection,
  ThreadEventRejectionReason,
  ThreadHeadAdvancedPayload,
  ThreadId,
  SessionId,
} from './types.js';
