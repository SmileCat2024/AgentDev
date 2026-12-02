import { randomUUID } from 'node:crypto';
import type { CallOutcome } from './lifecycle.js';
import type { ExecutionStatusSnapshot, Notification, RuntimeStage } from './types.js';

/** Live execution state, independent of the notification transport and saved context. */
export class ExecutionStatus {
  readonly fallbackInstanceId = randomUUID();
  private state: ExecutionStatusSnapshot = {
    runtimeInstanceId: this.fallbackInstanceId, turnId: null, stateRevision: 1,
    stage: 'idle', callActive: false, charCount: 0, thinkingChars: 0, contentChars: 0,
    toolCallCount: 0, activeToolCount: 0, activeToolNames: [], activeToolCallIds: [],
    toolProgress: [], updatedAt: Date.now(),
  };
  private managed = false;
  private segment?: object;
  private readonly tools = new Map<string, { name: string; progress?: Notification }>();

  constructor(private readonly publish: () => void, private readonly publishFinish: (turnId: string, outcome: CallOutcome) => void) {}

  read(instanceId: string = this.fallbackInstanceId): ExecutionStatusSnapshot {
    return structuredClone({ ...this.state, runtimeInstanceId: instanceId });
  }

  beginTurn(id: string) {
    this.managed = true;
    this.start(id);
  }

  finishTurn(id: string, outcome: CallOutcome) {
    if (this.managed && this.state.turnId === id && this.state.callActive) this.finish(outcome);
  }

  beginSegment() {
    if (!this.managed) this.start(randomUUID());
    const segment = this.segment = {};
    return {
      observe: (event: Notification) => {
        if (this.segment === segment) this.observe(event);
      },
      finish: (outcome: CallOutcome) => {
        if (this.segment !== segment) return;
        this.segment = undefined;
        if (this.managed) {
          this.tools.clear();
          this.update('processing', { segmentActive: false, streamToolNames: undefined });
        } else this.finish(outcome);
      },
    };
  }

  private start(turnId: string) {
    this.tools.clear();
    this.update('processing', {
      turnId, callActive: true, callStartedAt: Date.now(), segmentActive: false,
      charCount: 0, thinkingChars: 0, contentChars: 0, toolCallCount: 0,
      lastOutcome: null, lastErrorType: null, lastErrorMessage: null,
      streamToolNames: undefined, retryAttempt: undefined, maxRetries: undefined, nextRetryDelayMs: undefined,
    });
  }

  private finish(outcome: CallOutcome) {
    this.segment = undefined;
    this.managed = false;
    this.tools.clear();
    this.update(outcome.status === 'completed' ? 'completed' : outcome.status === 'failed' ? 'failed' : 'cancelled', {
      callActive: false, segmentActive: false, lastOutcome: outcome,
      lastErrorType: outcome.error?.category ?? null, lastErrorMessage: outcome.error?.message ?? null,
    });
    if (this.state.turnId) this.publishFinish(this.state.turnId, outcome);
  }

  private observe(event: Notification) {
    const data = event.data as Record<string, unknown> | undefined;
    const id = typeof data?.callId === 'string' ? data.callId : '';
    switch (event.type) {
      case 'llm.requesting':
        this.update('model_waiting', { segmentActive: true, charCount: 0, thinkingChars: 0,
          contentChars: 0, toolCallCount: 0, streamToolNames: undefined, retryAttempt: undefined,
          maxRetries: undefined, nextRetryDelayMs: undefined, lastErrorType: null });
        return;
      case 'llm.request-settled':
      case 'llm.complete':
        this.update('processing', { streamToolNames: undefined });
        return;
      case 'llm.char_count': {
        if (!data) return;
        const phase = data.phase === 'thinking' ? 'llm_thinking' : data.phase === 'content' ? 'llm_content'
          : data.phase === 'tool_calling' ? 'llm_tool_call_building' : 'model_waiting';
        const chars = typeof data.charCount === 'number' ? data.charCount : 0;
        this.update(phase, {
          charCount: chars,
          thinkingChars: typeof data.thinkingChars === 'number' ? data.thinkingChars : phase === 'llm_thinking' ? chars : this.state.thinkingChars,
          contentChars: typeof data.contentChars === 'number' ? data.contentChars : phase === 'llm_content' ? chars : this.state.contentChars,
          toolCallCount: typeof data.toolCallCount === 'number' ? data.toolCallCount : this.state.toolCallCount,
          streamToolNames: Array.isArray(data.streamToolNames) ? data.streamToolNames.filter((x): x is string => typeof x === 'string') : undefined,
        });
        return;
      }
      case 'llm.retry':
        this.update(data?.phase === 'requesting' ? 'retry_requesting' : 'retry_waiting', {
          retryAttempt: typeof data?.attempt === 'number' ? data.attempt : undefined,
          maxRetries: typeof data?.maxRetries === 'number' ? data.maxRetries : undefined,
          nextRetryDelayMs: typeof data?.delayMs === 'number' ? data.delayMs : undefined,
          lastErrorType: typeof data?.errorType === 'string' ? data.errorType : null,
        });
        return;
      case 'tool.start':
        if (!id || this.tools.has(id)) return;
        this.tools.set(id, { name: String(data?.toolName ?? '') });
        break;
      case 'tool.complete':
        if (!this.tools.delete(id)) return;
        break;
      case 'tool.progress': {
        const tool = this.tools.get(id);
        if (!tool) return;
        tool.progress = event;
        break;
      }
      default: return;
    }
    this.update(this.tools.size ? 'tool_executing' : 'processing');
  }

  private update(stage: RuntimeStage, patch: Partial<ExecutionStatusSnapshot> = {}) {
    const now = Date.now();
    this.state = {
      ...this.state, ...patch, stage,
      activeToolCount: this.tools.size, activeToolCallIds: [...this.tools.keys()],
      activeToolNames: [...this.tools.values()].map(tool => tool.name),
      toolProgress: [...this.tools.values()].flatMap(tool => tool.progress ? [tool.progress] : []),
      stateRevision: this.state.stateRevision + 1,
      updatedAt: now, stageStartedAt: stage !== this.state.stage ? now : this.state.stageStartedAt,
    };
    this.publish();
  }
}
