/**
 * 轮次继续权（ADR-0066）core 侧测试
 *
 * 覆盖：
 * - 托管轮：beginExecutionTurn → revokeExecutionTurn 的接手恰好一次、幂等、
 *   接手时中止信号尚未升起
 * - 接手钩子异步拒绝只记日志，不影响后续钩子
 * - finishExecutionTurn 收口恰好一次（结局 / revoked / cause 正确），
 *   收口钩子超预算不阻塞
 * - 段前撤销：未 beginExecutionTurn 直接撤销 → 接手一次；随后收口一次
 * - StepFinish 窗口：守卫内撤销并放行，模型无工具调用 → 段结局 cancelled
 * - 撤销记忆在收口后仍为 true；撤销另一轮的 id 返回 null 且不触发钩子
 * - 无托管：interrupt() 触发接手，调用结束后收口一次；无继续权时返回 false
 */

import { describe, it, expect } from 'vitest';
import { Agent } from '../src/core/agent.js';
import { CoreLifecycle, Decision } from '../src/core/lifecycle.js';
import type {
  CallOutcome,
  HookDeclarations,
  StepFinishDecisionContext,
  TurnInterruptedContext,
  TurnSettledContext,
} from '../src/core/lifecycle.js';
import type { AgentFeature } from '../src/core/feature.js';
import type { LLMClient, LLMResponse, Message, Tool } from '../src/core/types.js';

// ========== 桩 LLM ==========

class ImmediateLLM implements LLMClient {
  async chat(_messages: Message[], _tools: Tool[]): Promise<LLMResponse> {
    return { content: 'done' };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ========== 测试用 Feature ==========

/** 接手 / 收口观察者：记录每次调用的事实位。 */
class TurnObservingFeature implements AgentFeature {
  readonly name = 'turn-observer';
  readonly dependencies: string[] = [];
  static hooks: HookDeclarations = {
    onInterrupted: { lifecycle: CoreLifecycle.TurnInterrupted, kind: 'observe' as const },
    onSettled: { lifecycle: CoreLifecycle.TurnSettled, kind: 'observe' as const },
  };

  interrupted: TurnInterruptedContext[] = [];
  settled: TurnSettledContext[] = [];
  /** 记录接手时的中止信号状态（托管轮无 host 句柄时用 interrupt 路径观察）。 */
  abortStateAtInterrupt: boolean[] = [];

  onInterrupted(ctx: TurnInterruptedContext): void {
    this.interrupted.push(ctx);
    const agent = ctx.agent as unknown as { isRunning(): boolean };
    this.abortStateAtInterrupt.push(!agent.isRunning());
  }

  onSettled(ctx: TurnSettledContext): void {
    this.settled.push(ctx);
  }
}

/** 接手钩子异步拒绝：验证只记日志、不影响后续钩子。 */
class RejectingInterruptFeature implements AgentFeature {
  readonly name = 'rejecting-interrupt';
  readonly dependencies: string[] = [];
  static hooks: HookDeclarations = {
    onInterrupted: { lifecycle: CoreLifecycle.TurnInterrupted, kind: 'observe' as const },
  };

  async onInterrupted(_ctx: TurnInterruptedContext): Promise<void> {
    throw new Error('interrupt hook rejected');
  }
}

/** 收口钩子挂起：验证预算到期后调用方不被阻塞。 */
class HangingSettledFeature implements AgentFeature {
  readonly name = 'hanging-settled';
  readonly dependencies: string[] = [];
  static hooks: HookDeclarations = {
    onSettled: { lifecycle: CoreLifecycle.TurnSettled, kind: 'observe' as const },
  };

  calls = 0;

  async onSettled(_ctx: TurnSettledContext): Promise<void> {
    this.calls += 1;
    await sleep(5_000);
  }
}

/** StepFinish 窗口：守卫内撤销继续权，然后放行（模型无工具调用）。 */
class RevokeOnStepFinishFeature implements AgentFeature {
  readonly name = 'revoke-on-step-finish';
  readonly dependencies: string[] = [];
  static hooks: HookDeclarations = {
    revoke: { lifecycle: CoreLifecycle.StepFinish, kind: 'guard' as const, role: 'advisor' as const },
  };

  constructor(private readonly turnId: string | null) {}

  revoke(ctx: StepFinishDecisionContext): typeof Decision.Continue {
    if (this.turnId) {
      (ctx.agent as unknown as Agent).revokeExecutionTurn(this.turnId, 'user');
    }
    return Decision.Continue;
  }
}

// ========== 托管轮 ==========

describe('托管轮的继续权（beginExecutionTurn / revokeExecutionTurn）', () => {
  it('撤销触发接手恰好一次；再次撤销返回 null 且不再触发；接手时中止信号尚未升起', async () => {
    const agent = new Agent({ llm: new ImmediateLLM(), maxTurns: 1 });
    const observer = new TurnObservingFeature();
    agent.use(observer as never);

    await agent.ensureFeatureTools();

    const turnId = 'turn-managed-1';
    agent.beginExecutionTurn(turnId);
    expect(agent.getExecutionTurnId()).toBe(turnId);
    expect(agent.getExecutionTurnAuthority()?.revoked).toBe(false);

    const first = agent.revokeExecutionTurn(turnId, 'user');
    expect(first).not.toBeNull();
    expect(first!.turnId).toBe(turnId);
    expect(first!.cause).toBe('user');
    // 无执行段在跑：callActive 为 false，不升起任何信号。
    expect(first!.callActive).toBe(false);
    expect(observer.interrupted).toHaveLength(1);
    expect(observer.abortStateAtInterrupt).toEqual([true]);

    const second = agent.revokeExecutionTurn(turnId, 'late-duplicate');
    expect(second).toBeNull();
    expect(observer.interrupted).toHaveLength(1);
    // 原因以首次为准，不被覆盖。
    expect(agent.getExecutionTurnAuthority()?.revocation?.cause).toBe('user');
  });

  it('接手钩子异步拒绝只记日志：后续钩子照常被调用', async () => {
    const agent = new Agent({ llm: new ImmediateLLM(), maxTurns: 1 });
    const rejecting = new RejectingInterruptFeature();
    const observer = new TurnObservingFeature();
    agent.use(rejecting as never);
    agent.use(observer as never);
    await agent.ensureFeatureTools();

    agent.beginExecutionTurn('turn-reject');
    expect(() => agent.revokeExecutionTurn('turn-reject', 'user')).not.toThrow();
    expect(observer.interrupted).toHaveLength(1);

    // 异步拒绝在微任务中抛出并被吞掉：不产生未处理拒绝。
    await sleep(10);
    expect(observer.interrupted).toHaveLength(1);
  });

  it('finishExecutionTurn 收口恰好一次，携带结局 / revoked / cause', async () => {
    const agent = new Agent({ llm: new ImmediateLLM(), maxTurns: 1 });
    const observer = new TurnObservingFeature();
    agent.use(observer as never);
    await agent.ensureFeatureTools();

    const turnId = 'turn-settle-1';
    agent.beginExecutionTurn(turnId);
    agent.revokeExecutionTurn(turnId, 'user');

    const outcome: CallOutcome = {
      status: 'cancelled', reason: 'cancelled', response: '', steps: 1,
      startedAt: Date.now(), finishedAt: Date.now(),
    };
    await agent.finishExecutionTurn(turnId, outcome);

    expect(observer.settled).toHaveLength(1);
    expect(observer.settled[0]!.turnId).toBe(turnId);
    expect(observer.settled[0]!.outcome).toEqual(outcome);
    expect(observer.settled[0]!.revoked).toBe(true);
    expect(observer.settled[0]!.cause).toBe('user');
    // 收口后不再持有继续权。
    expect(agent.getExecutionTurnId()).toBeNull();

    // 重复收口：每轮至多一次。
    await agent.finishExecutionTurn(turnId, outcome);
    expect(observer.settled).toHaveLength(1);
  });

  it('收口钩子挂起超过预算时调用方不被阻塞（配置很小的预算）', async () => {
    const agent = new Agent({ llm: new ImmediateLLM(), maxTurns: 1, turnSettledHookBudgetMs: 30 });
    const hanging = new HangingSettledFeature();
    agent.use(hanging as never);
    await agent.ensureFeatureTools();

    const turnId = 'turn-budget';
    agent.beginExecutionTurn(turnId);
    const startedAt = Date.now();
    await agent.finishExecutionTurn(turnId, {
      status: 'completed', reason: 'completed', response: 'ok', steps: 1,
      startedAt, finishedAt: Date.now(),
    });
    const elapsed = Date.now() - startedAt;

    expect(hanging.calls).toBe(1);
    expect(elapsed).toBeLessThan(4_000);
  }, 10_000);
});

// ========== 段前撤销与撤销记忆 ==========

describe('段前撤销与撤销记忆', () => {
  it('未 beginExecutionTurn 直接撤销 → 接手一次；随后收口一次', async () => {
    const agent = new Agent({ llm: new ImmediateLLM(), maxTurns: 1 });
    const observer = new TurnObservingFeature();
    agent.use(observer as never);
    await agent.ensureFeatureTools();

    const turnId = 'turn-pre-start';
    const revocation = agent.revokeExecutionTurn(turnId, 'user');
    expect(revocation).not.toBeNull();
    expect(observer.interrupted).toHaveLength(1);

    // 段前撤销之后 beginExecutionTurn 保留已撤销的继续权，不被新权覆盖。
    agent.beginExecutionTurn(turnId);
    expect(agent.getExecutionTurnAuthority()?.revoked).toBe(true);

    await agent.finishExecutionTurn(turnId, {
      status: 'cancelled', reason: 'cancelled', response: '', steps: 0,
      startedAt: Date.now(), finishedAt: Date.now(),
    });
    expect(observer.settled).toHaveLength(1);
    expect(observer.settled[0]!.revoked).toBe(true);
  });

  it('isExecutionTurnRevoked 在收口后仍为 true', async () => {
    const agent = new Agent({ llm: new ImmediateLLM(), maxTurns: 1 });
    const turnId = 'turn-memory';
    agent.beginExecutionTurn(turnId);
    agent.revokeExecutionTurn(turnId, 'user');
    await agent.finishExecutionTurn(turnId, {
      status: 'cancelled', reason: 'cancelled', response: '', steps: 0,
      startedAt: Date.now(), finishedAt: Date.now(),
    });

    expect(agent.isExecutionTurnRevoked(turnId)).toBe(true);
    expect(agent.isExecutionTurnRevoked('never-revoked')).toBe(false);
  });

  it('撤销另一轮的 id 返回 null 且不触发任何钩子', async () => {
    const agent = new Agent({ llm: new ImmediateLLM(), maxTurns: 1 });
    const observer = new TurnObservingFeature();
    agent.use(observer as never);
    await agent.ensureFeatureTools();

    agent.beginExecutionTurn('turn-held');
    expect(agent.revokeExecutionTurn('turn-other', 'user')).toBeNull();
    expect(observer.interrupted).toHaveLength(0);
    expect(agent.getExecutionTurnAuthority()?.revoked).toBe(false);
    expect(agent.getExecutionTurnId()).toBe('turn-held');
  });
});

// ========== StepFinish 窗口 ==========

describe('StepFinish 窗口（口径一致）', () => {
  it('守卫内撤销继续权并放行，模型无工具调用 → 段结局 cancelled、interruptedBy 为申报原因', async () => {
    const agent = new Agent({ llm: new ImmediateLLM(), maxTurns: 3, turnSettledHookBudgetMs: 50 });
    const turnId = 'turn-step-finish';
    const observer = new TurnObservingFeature();
    agent.use(new RevokeOnStepFinishFeature(turnId) as never);
    agent.use(observer as never);

    // 托管轮：由测试自己发布整轮起止（模拟宿主）。
    agent.beginExecutionTurn(turnId);
    const outcome = await agent.onCallDetailed('hello');
    await agent.finishExecutionTurn(turnId, outcome);

    expect(outcome.status).toBe('cancelled');
    expect(outcome.reason).toBe('cancelled');
    expect(outcome.interruptedBy).toBe('user');
    expect(observer.interrupted).toHaveLength(1);
    expect(observer.settled).toHaveLength(1);
  });
});

// ========== 无托管 ==========

describe('无托管的继续权', () => {
  it('interrupt() 触发接手，调用结束后收口一次；没有继续权时返回 false', async () => {
    const agent = new Agent({ llm: new ImmediateLLM(), maxTurns: 1 });
    const observer = new TurnObservingFeature();
    agent.use(observer as never);

    // 空闲态：没有继续权。
    expect(agent.interrupt()).toBe(false);
    expect(observer.interrupted).toHaveLength(0);

    let started = false;
    const longTool: Tool = {
      name: 'long',
      description: 'Long running until interrupted',
      timeout: { defaultMs: 60_000, maxMs: 60_000 },
      execute: async (_args, ctx) => {
        started = true;
        while (!ctx?.signal?.aborted) {
          await sleep(5);
        }
        return 'partial before cancel';
      },
    };
    const toolLLM: LLMClient = {
      async chat(messages: Message[]): Promise<LLMResponse> {
        if (!messages.some(m => m.role === 'tool')) {
          return { content: 'running', toolCalls: [{ id: 'tc_1', name: 'long', arguments: {} }] };
        }
        return { content: 'done' };
      },
    };
    const running = new Agent({ llm: toolLLM, maxTurns: 3, tools: [longTool] });
    const runningObserver = new TurnObservingFeature();
    running.use(runningObserver as never);

    await running.ensureFeatureTools();
    const callPromise = running.onCallDetailed('run long tool');
    while (!started) {
      await sleep(2);
    }
    expect(running.interrupt('user')).toBe(true);
    const outcome = await callPromise;

    expect(outcome.status).toBe('cancelled');
    expect(runningObserver.interrupted).toHaveLength(1);
    expect(runningObserver.interrupted[0]!.cause).toBe('user');
    // 自发的轮随调用结束收口：等收口钩子跑完（预算内）。
    for (let i = 0; i < 100 && runningObserver.settled.length === 0; i++) {
      await sleep(5);
    }
    expect(runningObserver.settled).toHaveLength(1);
    expect(runningObserver.settled[0]!.revoked).toBe(true);
  }, 20_000);
});
