/**
 * Thread-Owned Persistence 0.3.0 最小事实契约（WO-01）。
 *
 * 仅暴露新内核需要的最小事件边界、校验与派生投影；不接入旧运行路径。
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
  SessionHeadCommittedPayload,
  Thread,
  ThreadArchivedPayload,
  ThreadCreatedPayload,
  ThreadEventCommitRequest,
  ThreadEventCommitResult,
  ThreadEventKind,
  ThreadEventPayloads,
  ThreadEventRejection,
  ThreadEventRejectionReason,
  ThreadId,
  SessionId,
} from './types.js';
