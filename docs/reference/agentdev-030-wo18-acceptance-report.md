# AgentDev 0.3.0 WO-18 验收报告：ThreadHost 会话事件、outcome 与 usage（O2）

- 日期：2026-12-28
- 工单：WO-18（观测面对标 O2）
- 分支：`0.3.0-thread-owned-persistence`
- 实现提交：`6cae0a8`
- 状态：已验收（O2 完成；O3 Hook 补齐与 O4 对等性验证尚未开始）
- 依据：[ThreadHost 观测面对标计划](../plans/2026-12-28-agentdev-030-thread-observation-alignment-plan.md) §4.2、§4.4、§6 O2；[工单包](../dispatch/agentdev-030-work-order-bundle.md) WO-18

## 1. 结论

`ThreadHost` 已在 O1 的观察接口上补齐会话事件流、整轮结果对齐字段与用量统计：

- `observer.onSessionEvent` 发出 `turn.started`、`item.started/completed`、`turn.completed/cancelled/failed`，形状复用旧 `SessionEvent`，按 host 实例投递，不经过全局订阅；
- `ThreadHostCallOutcome` 增加了 `model`、`pendingWakeups`、`source`、`sourceRef`、`consumedSourceRefs`、`interruptedBy` 字段（后两者只声明、尚不产生）；
- 复用 `UsageStats` 记录每次模型响应，提供 `getUsage()`、`getLastCallOutcome()`；`turn.completed.usage` 带本 call 的用量汇总。

## 2. 实现范围

- `session-events.ts`：新增 `SessionEventSink` 与内部 `dispatchSessionEvent`；`emitAssistantResponseEvents` / `emitToolResultEvents` / `emitTurnCompleted` / `emitTurnFailed` / `emitTurnCancelled` 增加可选 `sink` 参数；缺省仍走全局 `emitSessionEvent`，旧路径行为不变。
- 事件发射（host 侧，全部经实例 `sessionEventSink`）：
  - `turn.started`：`call.start` 通知之后、进入 `executeCall` 之前；`turn` 为 host 0-based `callIndex`；带 metadata 中非空的 `source` / `sourceRef`；
  - `item.*`：assistant 块提交后调用 `emitAssistantResponseEvents`（reasoning / agent_message / tool_call started）；工具结果落定后（guard 拒绝、工具缺失或 disabled、正常执行并转换后三条路径）调用 `emitToolResultEvents`；
  - `turn.completed`：正常完成时带 `TurnUsage`（本 call `UsageStats.getCallUsage(callIndex).totalUsage` 映射）及 outcome 透传字段；`suspended` 仅在 `reason === 'suspended'` 时带（ThreadHost 当前无该状态，不伪造）；
  - `turn.cancelled`：取消终态；`turn.failed`：`error` / `limit_reached` / `rejected` / 兜底异常，使用结构化 `TurnFailure`。
  - 不发 `thread.started`。
- outcome：`model`（最近一次成功响应 `stopReason` → `{ providerStopReason }`）、`pendingWakeups`（非空才带）、`source` / `sourceRef`（来自 input/options metadata，有才带）；`consumedSourceRefs`、`interruptedBy` 声明保留、暂不产生。
- 用量：每次 `llm.chat` 返回带 `usage` 的响应后按旧 react-loop 口径调用 `usageStats.record(callIndex, step, usage, modelAtRequest, timing)`；`runInput` 返回后调用 `endCall(callIndex)` 并记录 `lastCallOutcome`；新增 `getUsage()`、`getLastCallOutcome()`。
- 测试：`wo17-host-observation.test.ts` 中 O1 时的“sessionEvents 为空”断言更新为 O2 的实际事件序列与 scope 断言；新增 `wo18-host-session-events.test.ts`（9 项）。

## 3. 验证证据（Coder 执行；主会话复核了 diff、改动范围与测试断言）

| 命令 | 结果 |
|---|---|
| `npx vitest run test/thread-owned/wo18-host-session-events.test.ts --maxWorkers=1` | 9/9 通过 |
| 旧 session-events / notification / usage 相关 6 个测试文件 | 116/116 通过 |
| `THREAD_OWNED_MAX_WORKERS=4 npm run test:thread-owned:controlled` | 33 文件 / 174 项通过 |
| `npm run typecheck -w @agentdevjs/core` | 通过 |
| `npm run build -w @agentdevjs/core` | 通过（exit 0） |

定向测试覆盖：完整成功流程的事件顺序与 usage、`getUsage().toSnapshot()`、`getLastCallOutcome()`；模型抛错的 `TurnFailure` 且无 `turn.completed`；`AbortSignal` 取消的 `turn.cancelled`；`pendingWakeups` / `source` / `sourceRef` / `providerStopReason` 透传；同 Session 内 turn 递增与新 Session 从 0 开始；ThreadHost 事件不进入旧全局订阅；多 host 隔离；dispose 后无回调；observer 抛错隔离。

## 4. 已知边界

- `consumedSourceRefs`、`interruptedBy` 字段声明但未产生（ThreadHost 没有 busy 队列注入与外部打断原因语义）。
- `suspended` 未产生（ThreadHost 当前没有 suspended 终态）。
- `runInput` 在未捕获异常路径直接抛出时，wrapper 不设置 `lastCallOutcome`（观察收口仍已执行）。
- `PreCallStart` / `TurnInterrupted` 与旧 Hook 上下文逐字段对照仍属 O3。
- 未跑全仓 `npm test`。
