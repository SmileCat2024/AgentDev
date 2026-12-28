# AgentDev 0.3.0：ThreadHost 观测面对标计划

- 日期：2026-12-28
- 状态：已完成（WO-17 / O1、WO-18 / O2、WO-19 / O3、WO-20 / O4 全部验收：`62d1672`、`6cae0a8`、`83931f1`、`ad2b02c`；对等性矩阵与已知差异见 [WO-20 验收报告](../reference/agentdev-030-wo20-acceptance-report.md)）
- 依据：[ThreadHost 观测面对标缺口调查](../investigations/2026-12-28-agentdev-030-thread-observation-gap.md)；AgentDevClaw-0.3.0 ADR-0079 与 Claw 接入计划
- 范围：AgentDev Core `packages/core/src/core/thread-owned/`（`ThreadHost`、`host.ts`）以及 `notification.ts` / `execution-status.ts` / `session-events.ts` / `usage.ts` 的复用；不改持久化与接续语义，不改 Claw 产品代码
- 目标：ThreadHost 的观测能力与旧 Agent 对等，使 Claw 的流式进度、运行状态条、turn 事件、用量账本能够直接建立在 ThreadHost 上

## 0. 结论

观测面是框架义务，不是宿主各写各的。当前 `ThreadHost` 只在整轮结束时返回 `ThreadHostCallOutcome`，过程中不向外发出任何信号；旧 Agent 则通过五类通道持续暴露中间状态：

1. **通知**（`Notification`）：LLM 流式字符计数/阶段/重试、工具开始/完成/进度、Call 开始/结束、执行终态；
2. **会话事件**（`SessionEvent`）：`turn.started`、`item.started/completed`、`turn.completed/cancelled/failed`（含 `usage`、`pendingWakeups`）；
3. **执行状态**（`ExecutionStatusSnapshot`）：`stage`、`charCount`、`activeToolNames`、`retryAttempt` 等实时快照；
4. **整轮结果与用量**：`CallOutcome`（含 `model`、`pendingWakeups`、`source`、`sourceRef`、`consumedSourceRefs`、`interruptedBy`）、`getUsage()`（`UsageStats`）、`getLastCallOutcome()`；
5. **Hook 生命周期**：`PreCallStart`（准入 guard）、`TurnInterrupted`（与既有 `CallStart` / `StepFinish` / `CallFinish` 等一起）。

本计划的做法是：给 `ThreadHostOptions` 加一个按实例的 `observer`（通知 / 会话事件 / 执行状态三个回调），把旧通道接到这个观察面上；补齐 `ThreadHostCallOutcome`、`UsageStats` 与查询口；补齐两个缺失的 Hook；再用“同一脚本场景在旧 Agent 与 ThreadHost 上产出相同可观察事件序列”作为验收。

## 1. 原则

1. **观察不是事实。** 观察事件不写 Thread 账本、不参与恢复、不参与防重复；丢了不影响本轮结果，恢复仍以账本为准。与 `hook.effect.recorded` 这类有事实后果的 Hook 结果区分开。
2. **复用旧公共类型。** `Notification`、`SessionEvent`、`ExecutionStatusSnapshot`、`TurnUsage`、`CallOutcome` 已是公共导出；`@agentdevjs/llm` 和官方包已经在 `emitNotification(createLLMCharCount/...)` 上产出数据。复用这些形状，Claw 的消费代码（turn 事件映射、UI 状态、用量上报）可以原样搬过来。
3. **实例隔离。** observer 挂在 `ThreadHost` 实例上，同进程多个 host 互不串；不沿用全局 `subscribeSessionEvents`。
4. **回调故障隔离。** observer 回调抛错只记日志、不改变本轮结果与已提交事实；`dispose()` 后不再回调；不重试、不重放。
5. **不改持久化与既有不变量。** 不新增账本事件种类，不改 TLA+ 模型；观察通道是宿主读取面，不是事实层。

## 2. 缺口与目标能力

| 观测面 | 旧 Agent（来源） | ThreadHost 现状 | 目标 |
|---|---|---|---|
| LLM 流式通知 | `@agentdevjs/llm` 适配器 `emitNotification(createLLMCharCount / createLLMComplete / createLLMRetry)`；旧 `Agent.onCall` 用 `runWithNotificationScope` 建作用域，`react-loop` 用 `withObservedModelRequest` 包 `llm.chat` | 无作用域，`emitNotification` 静默丢弃 | `runInput` 建立通知作用域；`llm.chat` 外包 `withObservedModelRequest`；`onNotification` 收到 `llm.requesting`、`llm.request-settled`、`llm.char_count`、`llm.complete`、`llm.retry` |
| 执行状态 | `ExecutionStatus` 类 + `readExecutionStatus()`；每次更新经 `DebugHub.pushExecutionStatus` | 无；只在 `finishCall` 把状态字符串写进 `CallOutcome` | 内部实例化 `ExecutionStatus`；`onExecutionStatus` 收到快照；提供 `readExecutionStatus()` |
| 会话事件 | `session-events.ts`：`turn.started`、`item.started/completed`（`AgentMessageItem` / `ReasoningItem` / `ToolCallItem`）、`turn.completed`（`usage`、`suspended`、`pendingWakeups`、`source`、`sourceRef`、`consumedSourceRefs`）、`turn.cancelled`、`turn.failed` | 无 | `onSessionEvent` 产生同形事件；`turn` 号按 Session 内 0-based 计数 |
| 工具通知 | 旧 tool-executor `createToolStart / createToolComplete`；`tool.progress` 由 Feature（如 `shell-feature`）经 `emitNotification` 发 | 无 | 工具执行前后发 `tool.start` / `tool.complete`（带 `callId`）；`tool.progress` 经作用域收到 |
| Call 通知 | `createCallStart` / `createCallFinish(outcome)` / `execution.finish`（`ExecutionStatus.finishTurn` 发） | 无 | 发同样通知 |
| 整轮结果字段 | `CallOutcome`：`status`、`reason`、`response`、`steps`、`startedAt`、`finishedAt`、`error`、`model`、`pendingWakeups`、`source`、`sourceRef`、`consumedSourceRefs`、`interruptedBy` | `ThreadHostCallOutcome` 只有 `status`、`reason`、`inputId`、`response`、`steps`、`decisionIds`、`toolCallIds`、`facts`、`error`、`startedAt`、`finishedAt` | 补齐 `model`、`pendingWakeups`、`source`、`sourceRef`、`consumedSourceRefs`、`interruptedBy`（与 `CallOutcome` 对齐；`ThreadHostCallOutcome` 自己的 `inputId/decisionIds/toolCallIds/facts` 保留） |
| 用量 | `getUsage(): UsageStats`（`toSnapshot()` 有 `totalUsage`、`calls`、`lastRequestUsage`、`lastRequestTiming`、`timing`）；`turn.completed.usage` 为 `TurnUsage` | 只在 assistant 块消息里留了 `usage` / `timing`，没有聚合，也没有查询口 | 用现有 `UsageStats` 记录每次 LLM 响应；提供 `getUsage()`；`turn.completed.usage` 给本回合汇总 |
| Hook | `PreCallStart`（admission guard）；`TurnInterrupted`（轮次继续权被撤时）；`CallStart` 等其余已有 | 缺 `PreCallStart`、`TurnInterrupted`；`StepFinish` 的 `hasActiveSubAgents` 恒 false（子代理能力已废弃，保持） | 补两个 Hook，语义见 §5 |
| 查询口 | `readExecutionStatus()`、`getLastCallOutcome()`、`getUsage()` | 无 | 补齐同名查询口 |
| 子代理创建 | `registerAgentType` / `createAgentByType` / `SubAgentFeature` | 不支持 | **不再对齐**：子代理能力已废弃（2026-12-28 决定），不列入 0.3.0 范围 |

## 3. 接口形态

```ts
export interface ThreadHostObservationScope {
  readonly threadId: ThreadId;
  readonly sessionId: SessionId;
  readonly generation: number;
  readonly agentId?: string;
}

export interface ThreadHostObserver {
  onNotification?(notification: Notification, scope: ThreadHostObservationScope): void;
  onSessionEvent?(event: SessionEvent, scope: ThreadHostObservationScope): void;
  onExecutionStatus?(snapshot: ExecutionStatusSnapshot, scope: ThreadHostObservationScope): void;
}
```

- 挂载点：`ThreadHostOptions.observer?: ThreadHostObserver`。未提供时全部通道为 no-op。
- `scope` 取事件发生时的 Thread / Session / generation；接续或恢复换代之后，后续事件带新值。`agentId` 取 `ThreadHostOptions.agentId`（未提供时省略）。
- 查询口（与旧 Agent 同名）：
  - `readExecutionStatus(): ExecutionStatusSnapshot`
  - `getLastCallOutcome(): ThreadHostCallOutcome | null`
  - `getUsage(): UsageStats`
- 实现细节留给实现工单：回调是否以“当前 host 的 scope 闭合”也可以；显式传 scope 是为了宿主多线程 / 日志聚合时不丢身份。

### 投递语义

| 约定 | 说明 |
|---|---|
| 同步调用 | 在产生事件的那个同步点上调用 `observer`，不排队、不延后到下一轮 |
| 同通道有序 | 同一回调内按产生顺序调用；不同通道之间不承诺相对顺序 |
| 抛错隔离 | 回调抛错被 host 捕获并 `logger.warn`，本轮继续，不出错不改变结果 |
| 不重放 | 没有重连重放；进程重启后需要从账本 + 投影重新读（观察面只服务实时状态） |
| dispose 后停止 | `dispose()` 返回后不再回调；dispose 过程中的已有事件按调用顺序先送达 |
| 节流 | `onNotification` 按旧 DebugHub 口径：`state` 类通知约 100ms 节流；`call.start` / `call.finish` / `llm.complete` 与 `llm.char_count` 的 phase 切换不节流。`ExecutionStatus` 内部消费未节流原始序列（与旧 `beginSegment().observe` 一致） |

## 4. 各通道行为对齐（实施要点）

### 4.1 通知与作用域

- `runInput` 入口用 `runWithNotificationScope(agentId 或 threadId, () => …, observe)` 包住整段执行。`observe` 回调里：
  1. 送 `ExecutionStatus` 的 segment observer（旧 `beginSegment().observe` 同样的喂法）；
  2. 按 §3 节流口径送 `observer.onNotification`。
- 每次 `this.llm.chat(...)` 外包 `withObservedModelRequest`（与旧 `react-loop.ts` 相同），产生 `llm.requesting` / `llm.request-settled`，执行状态据此进入 `model_waiting`。
- `call.start`：进入 `executeCall` 前发；`call.finish(outcome)`：得到终态后、返回前发；`execution.finish`：由 `ExecutionStatus.finishTurn` 发（或由 host 在 finish 时发同形通知）。
- 工具：真正的工具执行前后发 `createToolStart(toolName, callId)` / `createToolComplete(toolName, success, duration, callId)`；`toolCall.id` 就是 `callId`，与旧 tool-executor 一致。`tool.progress` 不需要 host 主动发——Feature（如 `shell-feature`）调用 `emitNotification(createToolProgress(...))`，经由作用域到达。
- `emitNotification` 仍会调用 `DebugHub.getInstance().pushNotification(scope.agentId, …)`；ThreadHost 不注册 DebugHub，未连接时是无操作，需在实现里确认不抛错。

### 4.2 会话事件

- 事件形状与旧 `SessionEvent` 一致；改由 host 的 `onSessionEvent` 发出，不依赖全局 `emitSessionEvent`（避免多 host 串台）。旧 helper（`emitAssistantResponseEvents`、`emitToolResultEvents`、`emitTurnCompleted` 等）目前写死全局注册表；实现时可以给它们加 sink 参数（默认仍走全局，供旧路径使用），或把同样的构造逻辑挪到 host 内由 host 调 `observer.onSessionEvent`。
- `turn` 号：以当前 Session 为界，0-based，每次 `runInput` 的模型调用回合递增；新 host / 新 Session 从 0 重新计数（与旧 `_callIndex` 在接力/分支后重新计数一致）。
- 发射时机：
  - `turn.started`：进入本回合后、第一次模型调用前（带 `source` / `sourceRef`，来自 input 的 `metadata` 或 options，映射规则同 §5 的 `source`）。
  - `item.started` / `item.completed`：assistant 响应到达时（`agent_message`、`reasoning`、`tool_call` 的 `in_progress` / `completed` / `failed`），工具结果落定时补 `tool_call` 的 `completed`/`failed` 条目；对齐旧 `emitAssistantResponseEvents` / `emitToolResultEvents`。
  - `turn.completed`：回合正常完成或挂起（`suspended`）时发；`usage` 取本回合 `UsageStats` 的 `getCallUsage(turn)` 的 `totalUsage` 映射成 `TurnUsage`（`inputTokens` / `outputTokens` / `totalTokens`），`pendingWakeups` / `source` / `sourceRef` / `consumedSourceRefs` 同 `CallOutcome`。
  - `turn.cancelled` / `turn.failed`：分别对应取消与错误终态，带 `TurnFailure`（`message` / `reason` / `category` 等）。
  - **不发 `thread.started`**：旧 `SessionEvent` 的 `thread.started` 里的 thread 指会话本身（codex exec 兼容命名），在 Thread-Owned 语义下会和 Thread 冲突；新 host 不发，需要它的无头包装（如 `scripts/headless-session-renderer.js`）可以自行发或按新命名适配。
- 观察事件不写账本。`item.*` 的内容来自本回合已提交的块与响应；同一回合内即使响应失败，已发出的 `item.*` 不回撤。

### 4.3 执行状态

- 复用 `ExecutionStatus`：`beginTurn(turnId)` / `finishTurn(turnId, outcome)`、`beginSegment()` 的 observe 喂原始通知、必要时补 `tool.progress` 处理（工具通知已经由作用域流经过它）。
- `runtimeInstanceId` 用 `${threadId}:${sessionId}:${generation}`（host 在 `TurnSettled` 已使用同一格式）。
- 每次状态更新调用 `observer.onExecutionStatus(snapshot, scope)`；`readExecutionStatus()` 返回最新快照。
- 快照里的 `lastOutcome` 按 `CallOutcome` 形状填（与 §4.4 的新 outcome 字段同源）。

### 4.4 `ThreadHostCallOutcome` 与 `UsageStats`

- 补齐 `model?: ModelRequestOutcome`、`pendingWakeups?: PendingWakeup[]`、`source?: string`、`sourceRef?: string`、`consumedSourceRefs?: string[]`、`interruptedBy?: string`；`error` 保持现有 `{ code, message }` 形状（如与 `CallOutcome.error` 对齐需要补充字段，由实现时对照）。
- `getUsage()` 复用现有 `UsageStats`：每次 `llm.chat` 拿到 `LLMResponse` 后按旧 `react-loop` 的口径 `record(...)`（含 `callIndex`、`usage`、`timing`、模型名）；`getUsage().toSnapshot()` 的结构与旧 Agent 一致，Claw 的用量上报可按原样读取（它现在读 `getUsage().toSnapshot().calls`、`totalUsage`、`lastRequestUsage`）。
- `getLastCallOutcome()` 返回最近一次完成的 `ThreadHostCallOutcome`（或 `null`）。

### 4.5 Hook 补齐

**PreCallStart（准入 guard）**

- 旧语义：`executeCall` 开头、任何上下文修改之前跑 `PreCallStart` guard；`Decision.Deny` 抛 `CallAdmissionDeniedError`，旧 Claw 的 `CallArbiter` 会把该输入重新挂起（`deferOnDenied`）。
- Thread 语义下输入已经以 `input.accepted` 入账，账本没有“撤回”事实。建议：
  - 在 `runInput(inputId, options)` 中、首次 `CallStart` hook 与 `consumeInput` 之前调用 `PreCallStart` guard；`Deny` 时返回 `ThreadHostCallOutcome`（`status: 'rejected'`，`reason: 'admission_denied'`），**不消费输入**，输入保持 `pending`（对应旧“deferred”）。
  - 因为 `runNextInput` 只取 `pendingInputIds[0]`，被拒输入会挡住后面的 pending 输入；调用方应按 `inputId` 选择可准入的输入（`runInput(inputId)` 已有），或者由 Claw 在入账前先用宿主策略判断是否接纳（对 `reminder` 类输入尤其如此）。
  - 不新增 `input.rejected` 之类的账本事实；不改变 `input.consumed` 的语义。

**TurnInterrupted**

- 旧语义：轮次继续权被撤销（`Agent.interrupt` / 宿主中断）时派发，通知观察者本轮已被打断（`TurnInterruptedContext`：`turnId`、`runtimeInstanceId`、`cause`、`revokedAt`、`callActive`）。
- ThreadHost 目前以 `runInput` options 的 `AbortSignal` 表达取消，没有轮次继续权模型。建议：在 `runInput` 检测到 `signal` abort 并转入取消路径时派发 `TurnInterrupted`（`cause: null`、`revokedAt: now`、`callActive` 按当前是否仍在执行填）；TurnAuthority 撤销这一整套语义属于控制面，不在本计划内。

**其余 Hook 上下文**

- 实现时逐项对照旧 `CallStartContext` / `StepStartContext` / `StepFinishDecisionContext` / `ToolUseContext` / `ToolFinishedContext` / `CallFinishContext` / `TurnSettledContext` 的字段，确认 ThreadHost 的现有上下文（如 `StepFinish` 的 `hasActiveSubAgents` 保持 false、`hasPendingMessages` / `waitCalled`）与旧的一致；缺字段补上，或显式记录差异。
- `StepFinish` 的 `hasActiveSubAgents` 固定 false（子代理已废弃），无需再实现子代理功能。

## 5. 需要明确的边界

- **来源字段**：`source` / `sourceRef` / `consumedSourceRefs` 在 ThreadHost 中没有对应输入（旧 `CallTurnOptions` 才有）。建议：由 `input.accepted` 的 `metadata` 里约定的键（或 `ThreadHostRunOptions.metadata`）提供，host 只透传不解释；没有就是省略。
- **`model` 字段**：旧 `CallOutcome.model` 带 `providerStopReason` 等模型请求结果（Claw 用它把 content_filter / refusal 判成失败，见 `scripts/turn-event-mapping.js`）。ThreadHost 需从 LLM 响应保留 `stopReason` 等信息并构造同形字段；具体哪些子字段由实现时对照 `ModelRequestOutcome`。
- **节流归属**：`onNotification` 走旧 DebugHub 口径节流（§3）；`ExecutionStatus` 走未节流流。Claw 若还要自己的合并策略可在 observer 侧再加。
- **DebugHub / ViewerWorker**：不进入 Core 实现。Core 只通过 observer 给事件与声明（`getDeclaration()` 已有）；把事件推到 ViewerWorker、更新 Inspector / Overview / todo 由 Claw 宿主负责。
- **子代理**：已废弃，不做。

## 6. 分阶段实施

### O1：观察接口与通知通道

- `ThreadHostOptions.observer` + `ThreadHostObserver` 类型；`scope`。
- `runInput` 的 `runWithNotificationScope` + 节流（按旧口径）；`withObservedModelRequest` 包 `llm.chat`。
- `call.start` / `call.finish` 通知；工具执行的 `tool.start` / `tool.complete`。
- `ExecutionStatus` 实例、`onExecutionStatus`、`readExecutionStatus()`。
- 测试：`llm.char_count` / `llm.complete` / `llm.retry` 从假 LLM 进入观察者；执行状态阶段迁移；回调抛错不影响本轮；多 host 隔离；dispose 后无回调。

### O2：会话事件、outcome 与 usage

- `onSessionEvent`（turn/item/completed/cancelled/failed），sink 化旧 helper 或 host 内构造。
- `ThreadHostCallOutcome` 补字段、`model` 构造、`TurnUsage`。
- `UsageStats` 记录、`getUsage()`、`getLastCallOutcome()`；`turn.completed.usage`。
- 测试：成功/失败/取消/挂起四终态事件；usage 与 `getUsage().toSnapshot()` 一致；`turn` 号在 session 切换后重置；`source` / `sourceRef` 透传。

### O3：Hook 补齐

- `PreCallStart` guard（按 §4.5 的语义）、`TurnInterrupted`（signal abort）。
- 与旧 Hook 上下文逐字段对照的清单与补齐。
- 测试：`PreCallStart` 拒绝时输入不被消费、后续用 `runInput(inputId)` 可绕过被拒输入；`TurnInterrupted` 在 abort 时派发；其余 hook 字段回归。

### O4：对等性验证

- 对等性 harness（见 §7），覆盖所有场景。
- 回归：现有 thread-owned 测试与 TLA+ 模型不变仍通过。
- 文档：行为变化登记册补一条（ThreadHost 观测面导出）；更新 [缺口调查](../investigations/2026-12-28-agentdev-030-thread-observation-gap.md) 的状态；Claw 接入计划的 C5 前置条件解除。

## 7. 对等性验证设计

**方法**：同一份“场景脚本”（确定性 `LLMClient` + 确定性工具 + 两个实现）分别驱动旧 `Agent`（或 `BasicAgent`）与 `ThreadHost`，收集所有可观察通道：旧一侧通过 `subscribeSessionEvents` + `DebugHub` 测试替身（或 `runWithNotificationScope` 的观察入口）+ `readExecutionStatus()`；新一侧通过 `observer`。把事件序列归一化（去掉时间戳、随机 id、时长、耗时统计等）后比较类型与关键字段。

**归一化规则**：保留事件 `type` 与语义字段（`phase`、`charCount > 0`、`toolName`、`success`、`turn` 号、终态 `status`/`reason`、`item.type`、`usage` 的 token 数等），剥掉 `timestamp`、`id`、`duration`、`elapsedMs` 等与实现相关的字段。

**场景**：

1. 纯文本一问一答（无工具）：通知序列、执行状态阶段（processing → model_waiting → llm_content → completed）、`item.*` 与 `turn.completed`。
2. 带 reasoning / thinking 的响应：`reasoning` item 与 `thinkingChars` / `contentChars` 字段。
3. 单工具调用多 step：`tool.start/complete`、`tool_call` item 的 in_progress → completed、两次 step 的多次 `decision.recorded` 与 `step` 计数。
4. 工具失败 / 工具结果转换（`ToolResultTransform`）：失败 item、Hook effect 与通知。
5. LLM 失败（可重试错误）：`llm.retry` 通知、`turn.failed` 的 `TurnFailure` 字段。
6. 用户取消（abort）：`turn.cancelled`、`TurnInterrupted`、执行状态 cancelled。
7. 两轮连续对话：turn 号递增、usage 累计（`getUsage().toSnapshot()`）。
8. 观察者故障：observer 抛错时本轮结果与账本不受影响（新一侧专用）。
9. 接续/换代后 scope 更新：新 scope 的 `sessionId` / `generation` 出现在后续事件上（新一侧专用）。

**验收判据**：场景 1–7 归一化事件序列在两边一致（允许记录在实现中认定的差异并在矩阵中说明）；场景 8–9 通过；现有测试与 TLA+ 模型回归通过。

## 8. 不做的事

- 不把观察事件写进账本，不参与恢复、防重复或审计事实。
- 不实现 DebugHub / ViewerWorker 推送、不注册 Inspector / overview / todo（Claw 宿主侧）。
- 不恢复子代理创建能力（已废弃）。
- 不改 `ThreadEventStore`、接续、消息块、Session 编排语义；不改 TLA+ 模型。
- 不引入新依赖，不改变 `Notification` / `SessionEvent` 的既有公共字段；只在新 host 侧产生它们并加 observer。

## 9. 关联文档

- [缺口调查：ThreadHost 观测面对标](../investigations/2026-12-28-agentdev-030-thread-observation-gap.md)
- [Thread-Owned Persistence 实施蓝图](../../../AgentDevClaw-0.3.0/docs/plans/2026-12-26-thread-owned-persistence-rearchitecture.md)
- [Claw 侧 Thread-Owned 接入改造计划](../../../AgentDevClaw-0.3.0/docs/plans/2026-12-28-claw-thread-owned-integration-plan.md)
- [WO-07 官方运行包接入契约](../reference/agentdev-030-official-package-contract.md)
- [WO-15 验收报告](../reference/agentdev-030-wo15-acceptance-report.md)（ThreadHost 真实请求与恢复闭环）
