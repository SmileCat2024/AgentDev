# AgentDev 0.3.0 WO-17 验收报告：ThreadHost 观测接口与通知通道（O1）

- 日期：2026-12-28
- 工单：WO-17（观测面对标 O1）
- 分支：`0.3.0-thread-owned-persistence`
- 实现提交：`62d1672`
- 状态：已验收（O1 完成；O2 会话事件/outcome/usage 与 O3 Hook 补齐尚未开始）
- 依据：[ThreadHost 观测面对标计划](../plans/2026-12-28-agentdev-030-thread-observation-alignment-plan.md) §3–§4.1、§4.3、§6 O1；[工单包](../dispatch/agentdev-030-work-order-bundle.md) WO-17

## 1. 结论

`ThreadHost` 现在有按实例挂载的观察接口，并已打通 O1 范围的通知与执行状态两条通道：`observer.onNotification` 能收到 LLM 流式通知与 call/tool 通知，`observer.onExecutionStatus` 能收到实时执行状态快照，`readExecutionStatus()` 能读到最新快照。

未改账本、事件契约、消息块与接续语义；`onSessionEvent` 只在类型中声明，由 O2 产生事件。

## 2. 实现范围

- 新增公共类型：`ThreadHostObservationScope`（`threadId`、`sessionId`、`generation`、`agentId?`）、`ThreadHostObserver`（`onNotification` / `onSessionEvent` / `onExecutionStatus`，第二个参数均为 scope）。
- `ThreadHostOptions.observer`；未提供时观察通道为 no-op。
- `runInput` 期间建立 `runWithNotificationScope`（`agentId` 取 `options.agentId`，未提供时为 `${threadId}:${sessionId}`），`llm.chat` 外使用 `withObservedModelRequest`。
- 从旧 `emitNotification` 抽出共用节流函数 `passNotificationThrottle`（`NotificationThrottleState`）；旧路径调用同一函数，行为不变（旧通知测试 47 项通过）。`onNotification` 按旧 DebugHub 口径节流（`state` 类约 100ms；`call.start` / `call.finish` / `llm.complete` 与 `llm.char_count` 的 phase 切换不节流），`ExecutionStatus` 消费未节流原始通知。
- 通知：`call.start`、`call.finish(outcome)`、`tool.start` / `tool.complete`（真实工具执行前后，`callId = toolCall.id`，guard 拒绝/工具缺失/disabled 不发）、`execution.finish`；`tool.progress` 不主动发，Feature 的 `emitNotification` 经作用域到达。
- 执行状态：内部 `ExecutionStatus`，`runtimeInstanceId = ${threadId}:${sessionId}:${generation}`；每次更新调用 `observer.onExecutionStatus`；`readExecutionStatus()` 返回最新快照；错误/拒绝路径也做观察收口（`call.finish` + 执行状态终态）。
- 投递语义：回调同步调用；抛错由 host 捕获并 `logger.warn`，本轮继续；`dispose()` 后不再回调；observer 挂在实例上、无全局状态。
- 导出：`@agentdevjs/core` 的 `thread-owned` 与根导出均包含上述两个类型。

## 3. 验证证据（Coder 执行；主会话复核了 diff、改动范围与测试断言）

| 命令 | 结果 |
|---|---|
| `npx vitest run test/thread-owned/wo17-host-observation.test.ts --maxWorkers=1` | 6/6 通过 |
| `npx vitest run test/__tests__/notification.test.ts test/__tests__/notification-isolation.test.ts --maxWorkers=1` | 47/47 通过 |
| `THREAD_OWNED_MAX_WORKERS=4 npm run test:thread-owned:controlled` | 32 文件 / 165 项通过 |
| `npm run typecheck -w @agentdevjs/core` | 通过 |
| `npm run build -w @agentdevjs/core` | 通过（exit 0） |

新增定向测试覆盖：LLM 通知按序进入 observer（含节流）、执行状态阶段迁移与 `readExecutionStatus()`、`tool.start`/`tool.complete` 带 `callId`、observer 抛错不影响本轮与账本、同进程两个 ThreadHost 的 observer 隔离、dispose 后无回调。

## 4. 已知边界

- `onSessionEvent` 未产生事件；`ThreadHostCallOutcome` 字段、`UsageStats`、`getUsage()` / `getLastCallOutcome()` 属 O2。
- `PreCallStart` / `TurnInterrupted` 与旧 Hook 上下文逐字段对照属 O3。
- `llm.requesting` / `llm.request-settled` 按 `state` 口径节流，`request-settled` 在 100ms 窗口内可能被丢弃（与计划 §3 一致）。
- `runWithNotificationScope` 沿用旧 `emitNotification` 的 DebugHub 推送；DebugHub 未连接时只会产生一次既有 warn，不抛错。
- 同一 `ThreadHost` 上并发 `runInput` 仍不在支持范围（既有 `currentTurnId` 假设，与本次改动无关）。
- 未跑全仓 `npm test`。
