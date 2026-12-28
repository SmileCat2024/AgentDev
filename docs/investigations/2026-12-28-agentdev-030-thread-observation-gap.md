# AgentDev 0.3.0：ThreadHost 观测面与旧 Agent 的对标缺口

- 日期：2026-12-28
- 状态：已对齐（WO-17–WO-20 已验收，提交 `62d1672`、`6cae0a8`、`83931f1`、`ad2b02c`；对等性矩阵与已知差异见 [WO-20 验收报告](../reference/agentdev-030-wo20-acceptance-report.md)）
- 范围：`packages/core/src/core/thread-owned/`（`ThreadHost`）对照 `packages/core/src/core/`（旧 `Agent`、`notification`、`execution-status`、`session-events`、`debug-hub`）
- 背景：为 Claw 侧接入做调研时，发现 `ThreadHost` 只返回整轮结果，没有流式/回合级观察；进一步对比旧 `Agent` 发现观测面缺口不止流式一项。

## 1. 结论

**旧 `Agent` 的观测能力比 `ThreadHost` 多出一整层，不是只有“流式回调”一个点。**

旧 `Agent` 在运行时通过多条通道向外暴露中间状态：LLM 流式字符计数通知、执行状态快照、会话事件流（`turn.*` / `item.*`）、工具进度通知、回调结果里的 `usage`/`pendingWakeups`/`sourceRef`、DebugHub 注册与 Inspector 快照；`ThreadHost` 目前只有**整轮结束后的返回值**和**账本里事后可读的事实**，以及一部分 Hook。

Claw 的现有 UI（流式进度、运行状态条、turn 事件、用量上报、DebugHub 面板）全部依赖旧通道。**在 Core 补齐线程观测面之前，Claw 不能进入产品级接入（计划的 C5）；C0–C2 的隔离竖切不受影响。**

## 2. 旧 Agent 的观测面（代码证据）

| 观测通道 | 旧 Agent 的实现 | Claw 里的消费 |
|---|---|---|
| **LLM 流式进度通知** | `@agentdevjs/llm` 的 Anthropic / OpenAI / Responses 适配器在流式解析时调 `emitNotification(createLLMCharCount(...))`、`createLLMComplete`、`createLLMRetry`；旧 `Agent.onCall` 用 `runWithNotificationScope(agentId, fn, observe)` 建立通知作用域，`emitNotification` 经 `DebugHub.push-notification` 推给 ViewerWorker | 前端流式进度/阶段显示、重试提示 |
| **执行状态快照** | `execution-status.ts`：`stage`（idle / model_waiting / processing…）、`callActive`、`charCount`、`thinkingChars`、`contentChars`、`toolCallCount`、`streamToolNames`、`segmentActive`、`retryAttempt`、`maxRetries`、`nextRetryDelayMs` 等；`DebugHub` 的 `push-execution-status` | 顶部运行状态条、概览面板 |
| **会话事件流** | `session-events.ts`：`thread.started`、`turn.started`、`item.started` / `item.completed`（`AgentMessageItem` / `ReasoningItem` / `ToolCallItem`，含工具状态）、`turn.completed`（`usage`、`suspended`、`pendingWakeups`、`source`/`sourceRef`、`consumedSourceRefs`）、`turn.cancelled`、`turn.failed`；旧 `Agent` 经 `emitSessionEvent` / `emitAssistantResponseEvents` / `emitToolResultEvents` 发出 | 无头渲染、Claw 的 turn 事件总线与 `mapEnvelopeToTurnEvent` |
| **工具执行通知** | `createToolStart(toolName, callId)`、`createToolComplete(...)`、`createToolProgress(...)` | 工具卡片实时状态、进度 |
| **调用开始/结束通知** | `createCallStart()`、`createCallFinish(outcome)` | 调用状态 |
| **回调结果（CallOutcome）** | `status`、`reason`、`response`、`steps`、`startedAt`、`finishedAt`、`error`、`pendingWakeups`、`source` / `sourceRef`、`consumedSourceRefs` | 回合终态、ACP、用量上报 |
| **Hook 生命周期** | `PreCallStart`（admission guard）、`CallStart`、`ContextConstruct`、`StepStart`、`StepFinish`、`ToolUse`、`ToolFinished`、`ToolResultTransform`、`CallFinish`、`TurnSettled`、`TurnInterrupted`；上下文含 `agent` / `context` / `step` / `callIndex` / `llmResponse` / `toolCallsCount` / `hasActiveSubAgents` / `hasPendingMessages` / `waitCalled` 等 | Feature 的 guard / observe / transform 行为 |
| **DebugHub / ViewerWorker** | `register-agent`、`register-tools`、`update-agent-inspector`、`update-agent-overview`、`update-todo-plan`、日志与诊断快照 | 面板、Inspector、日志 |
| **用量与计时** | `LLMResponse` 的 `usage` / `timing`（含 `streamSegments`、`ttftMs` 等）；`usage.ts` 聚合 | Claw 用量账本与 UI |
| **子代理创建（已废弃）** | `Agent.registerAgentType()` / `Agent.createAgentByType(type)`；`Agent.use()` 对 `subagent` Feature 调 `_setParentAgent(this)`；`SubAgentFeature` 暴露 `spawn_agent` 等工具 | 已废弃（2026-12-28 决定）；不再作为 ThreadHost 的对齐目标 |

## 3. ThreadHost 现状（`packages/core/src/core/thread-owned/host.ts`）

已有：

- **Hook**：`CallStart`、`ContextConstruct`、`StepStart`、`StepFinish`（guard）、`ToolUse`、`ToolFinished`、`ToolResultTransform`、`CallFinish`、`TurnSettled`。缺 `PreCallStart`、`TurnInterrupted`。
- **整轮返回值** `ThreadHostCallOutcome`：`status`、`reason`、`inputId`、`response`、`steps`、`decisionIds`、`toolCallIds`、`facts`、`error`、`startedAt`、`finishedAt`。**没有 `usage` / `timing` / `pendingWakeups` / `source` 等字段**；`usage` 与 `timing` 只被写进 assistant 消息块（`buildAssistantBlockMessage`）。
- **事后可读的事实**：`decision.recorded`、`tool.call.started`、`tool.result.stored`、`tool.result.delivered`、`hook.effect.recorded`、`feature.state.captured` 等，要通过 `readCommittedPrefix` / 投影读取。
- **宿主能力**：`ThreadHostOptions` 没有回调型观察项；`ThreadHostRunOptions` 只有 `signal` / `metadata` / `turnKind` / `maxSteps` / `llmOptions`。

没有：

- `runWithNotificationScope` 的作用域，因此 LLM 适配器里的 `emitNotification`（`createLLMCharCount` 等）**收不到**——流式进度通知全部丢失（`emitNotification` 无活动 scope 时不会路由）。
- 任何 `emitSessionEvent`、执行状态快照、DebugHub 注册/推送。
- 工具进度通知、调用开始/结束通知。
- 子代理（已废弃，不属对齐缺口）：`ThreadHost` 没有 `registerAgentType` / `createAgentByType`；`ThreadHostAgentFacade` 没有对应方法；`SubAgentFeature` 的 `_setParentAgent` 只有旧 `Agent.use()` 会调用；`host.ts` 把 `hasActiveSubAgents` 硬编码为 `false`。

## 4. 影响

- **Claw 现有 UI 无法直接驱动**：前端依赖 `turn.*` 事件、字符计数通知、执行状态、工具进度；ThreadHost 一个都不发。
- **Claw 用量账本断供**：`ThreadHostCallOutcome` 不带 `usage`，只有把 `facts` 里的 assistant 块再解析一遍才拿得到，而且没有 `timing` 的整轮汇总字段。
- **ACP / 无头渲染**：依赖 `SessionEvent`；ThreadHost 不发出。
- **Feature 的既有行为可能失配**：`PreCallStart`（调用准入）与 `TurnInterrupted` 在 ThreadHost 中未分发；`SubAgentFeature` 不可用。
- **DebugHub 面板（Inspector / tools / todo / overview）** 无法从新宿主获得注册信息。

## 5. 对齐口径（建议的修复方向）

Core 的框架义务是提供等价 (不低于) 旧 Agent 的观测面；Claw 只负责把观察结果转成自己前端/ACP/用量账本需要的形状。

1. **Observation 接口挂在 `ThreadHost` / `ThreadHostOptions` 上**（宿主订阅）。至少覆盖：
   - LLM 流式进度：在 ThreadHost 的 `onCall`/`runInput` 期间建立 `runWithNotificationScope`（把旧的 `emitNotification` 路由到观察回调），或在 LLM 适配器契约中加增量回调（更显式，但要改接口）。
   - Session events：`turn.started` / `item.started` / `item.completed` / `turn.completed` / `turn.cancelled` / `turn.failed`（可与旧 `SessionEvent` 对齐，字段语义随线程/会话/代际）。
   - 执行状态快照（沿用 `ExecutionStatus` 的字段）。
   - 工具开始/完成/进度、调用开始/结束。
   - 整轮结果字段补齐：`usage`、`timing`、`pendingWakeups`、`source`/`sourceRef` 等。
2. **Hook 补齐**：`PreCallStart`、`TurnInterrupted` 与旧上下文对齐；`StepFinish` 上下文里的 `hasActiveSubAgents` 在子代理能力废弃后保持 `false` 即可。
3. **子代理创建**：已废弃（2026-12-28 决定），不纳入对齐，也不在 0.3.0 恢复 `registerAgentType` / `createAgentByType` / `SubAgentFeature`。
4. **DebugHub / ViewerWorker** 继续由 Claw 宿主适配；Core 只提供事件与声明（`getDeclaration` 已有，可据此注册）。是否在 Core 内提供 DebugHub 适配层需要单独裁决，不默认。
5. **验证**：对等性用例（同一个假 LLM + 假工具在旧 Agent 与新 ThreadHost 上跑，比较可观察事件序列）；流式（字符计数/阶段）、工具开始/完成、turn 终态、usage、hook 上下文、`PreCallStart`/`TurnInterrupted` 各一组。

## 6. 下一步

- 本调查作为 Core 的**观测面对标**工单输入；在 Core 补齐前，Claw 计划停在 C0–C2（隔离竖切），不进入 C5（产品 UI）。
- 对齐计划见 [ThreadHost 观测面对标计划](../plans/2026-12-28-agentdev-030-thread-observation-alignment-plan.md)。
- 子代理创建能力已废弃（2026-12-28 决定）：0.3.0 不恢复 `registerAgentType` / `createAgentByType` / `SubAgentFeature` 的 ThreadHost 支持，也不在行为变化登记册登记为待实现能力。
