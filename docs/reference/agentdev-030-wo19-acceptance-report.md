# AgentDev 0.3.0 WO-19 验收报告：ThreadHost Hook 补齐（O3）

- 日期：2026-12-28
- 工单：WO-19（观测面对标 O3）
- 分支：`0.3.0-thread-owned-persistence`
- 实现提交：`83931f1`
- 状态：已验收（O3 完成；O4 对等性验证尚未开始）
- 依据：[ThreadHost 观测面对齐计划](../plans/2026-12-28-agentdev-030-thread-observation-alignment-plan.md) §4.5、§6 O3；[工单包](../dispatch/agentdev-030-work-order-bundle.md) WO-19

## 1. 结论

`ThreadHost` 补齐了 `PreCallStart` 与 `TurnInterrupted` 两个 Hook，并对现有 Hook 上下文与旧 Agent 做了逐字段对照（只有 `StepFinish.waitCalled` 补齐；其余保持或注明不适用）。

## 2. 实现范围

- `PreCallStart`：在 `runInputScoped` 顶部、`repairOpenToolTail` / 基础上下文 / `CallStart` / `consumeInput` 之前调用 `hooksRegistry.executeDecision(CoreLifecycle.PreCallStart, …)`（与旧 Agent 相同，走 hooks-registry 的 policy→advisor 顺序与异常传播；不经 `dispatchGuardHooks`，因为准入时尚无 decision/tool-call 目标，且拒绝不能写任何账本事实）。上下文：`input`、`options`（`kind` 等 `CallTurnOptions` 形状）、`metadata`（合并后的 input/options）、`agent`（facade）。
  - Deny 时返回 `ThreadHostCallOutcome`（`status: 'rejected'`、`reason: 'admission_denied'`，message 取 guard 的 reason 或默认文案），**不消费输入**（`input.consumed` 不提交，输入保持 pending）、不写账本事实、不发 `call.start` / `turn.started`、不递增计数器。
- `TurnInterrupted`：`executeCall` 的 `options.signal?.aborted` 取消路径上通过 `dispatchObserveHooks` 派发一次（`RunObservationState.turnInterrupted` 每轮标记防重复）；上下文：`turnId`、`runtimeInstanceId = ${threadId}:${sessionId}:${generation}`、`cause: null`、`revokedAt: now`、`callActive: true`、`agent`。位于 `CallFinish` / `TurnSettled` 之前。未 abort 不派发。TurnAuthority 撤销模型不在本单范围。
- `StepFinish`：工具分支的 `waitCalled` 由恒 false 改为 `toolCalls.some(c => c.name === 'wait')`。
- Hook 上下文对照结果：`CallStart`、`ContextConstruct`、`StepStart`、`ToolUse`、`ToolFinished`、`ToolResultTransform`、`CallFinish`、`TurnSettled` 的字段与旧一致；`hasActiveSubAgents` / `hasPendingMessages` 依赖已废弃的 subagent，保持 false（不适用）；`TurnSettled.revoked` / `cause` 恒 false/null（TurnAuthority 撤销模型缺失，未对齐、不伪造）。

## 3. 验证证据（Coder 执行；主会话复核了 diff、派发点与测试断言）

| 命令 | 结果 |
|---|---|
| `wo19-host-hooks.test.ts --maxWorkers=1` | 6/6 通过 |
| wo17 / wo18 / wo19 / host-contract / pre-call-admission / turn-authority / hook-declarations 共 7 文件 | 64/64 通过 |
| hooks-static-only / hooks-inheritance / hooks-disable / hook-constraint 共 4 文件 | 26/26 通过 |
| `THREAD_OWNED_MAX_WORKERS=4 npm run test:thread-owned:controlled` | 34 文件 / 180 项通过 |
| `npm run typecheck -w @agentdevjs/core` | 通过 |
| `npm run build -w @agentdevjs/core` | 通过 |

定向测试覆盖：PreCallStart Deny（`rejected / admission_denied`、输入保持 pending、无 call.start/turn.started），Deny 后按 inputId 运行另一条输入成功；PreCallStart Allow 后原有 Hook 正常触发；AbortSignal 取消派发一次 `TurnInterrupted` 且未取消不派发。

## 4. 已知边界

- TurnAuthority 撤销模型未引入：`TurnInterrupted` 只由 `AbortSignal` 取消路径触发（`cause: null`），`TurnSettled.revoked/cause` 恒 false/null。
- `options.signal` 在 `llm.chat` 内部被拒绝时由既有 `model_request_failed` 路径处理，不归类为 cancelled（既有行为，本次未改）。
- 未跑全仓 `npm test`。

## 5. 后续

O4（WO-20）：对等性 harness（同一确定性场景分别驱动旧 Agent 与 ThreadHost，归一化比较可观察事件序列），并补行为变化登记册与缺口调查状态。
