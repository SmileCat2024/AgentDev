import type { TurnSettledContext } from '@agentdevjs/core';

export interface RevocationHost {
  /** 已注册的 pending-work 申报器（按来源）。 */
  providers: Map<string, () => unknown[]>;
  /** 订阅了继续权撤销的监听器。 */
  listeners: Set<(revocation: { turnId: string }) => void>;
  registerPendingWorkProvider(source: string, provider: () => unknown[]): () => void;
  getExecutionTurnId: () => string | null;
  onExecutionTurnRevoked(listener: (revocation: { turnId: string }) => void): () => void;
  /** 向全部订阅者分发一次撤销。 */
  revoke(turnId: string): void;
}

/** 宿主桩：提供登记时的当前轮，并把撤销分发给订阅者。 */
export function makeRevocationHost(currentTurn: () => string | null): RevocationHost {
  const providers = new Map<string, () => unknown[]>();
  const listeners = new Set<(revocation: { turnId: string }) => void>();
  return {
    providers,
    listeners,
    registerPendingWorkProvider(source: string, provider: () => unknown[]) {
      providers.set(source, provider);
      return () => { providers.delete(source); };
    },
    getExecutionTurnId: () => currentTurn(),
    onExecutionTurnRevoked(listener: (revocation: { turnId: string }) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    revoke(turnId: string) {
      for (const listener of [...listeners]) listener({ turnId });
    },
  };
}

/** 整轮收口的上下文：revoked 为 true 表示本轮的继续权已被撤销。 */
export function settledTurn(turnId: string, revoked: boolean): TurnSettledContext {
  return {
    turnId,
    runtimeInstanceId: 'runtime-test',
    outcome: {
      status: 'cancelled', reason: 'cancelled', response: '', steps: 1,
      startedAt: Date.now(), finishedAt: Date.now(),
    },
    revoked,
    cause: revoked ? 'user' : null,
    agent: {} as never,
  };
}
