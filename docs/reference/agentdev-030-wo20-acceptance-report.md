# AgentDev 0.3.0 WO-20 验收报告：ThreadHost 观测面对等性验证（O4）

- 日期：2026-12-28
- 工单：WO-20（观测面对标 O4）
- 分支：`0.3.0-thread-owned-persistence`
- 实现提交：`ad2b02c`
- 状态：已验收（观测面对标 O1–O4 全部完成）
- 依据：[ThreadHost 观测面对标计划](../plans/2026-12-28-agentdev-030-thread-observation-alignment-plan.md) §7、§6 O4；[工单包](../dispatch/agentdev-030-work-order-bundle.md) WO-20

## 1. 结论

同一确定性场景分别驱动旧 `Agent` 与 `ThreadHost`，采集通知、会话事件、执行状态、outcome 与 usage 后归一化比较：**场景 1–7 归一化后一致**；新侧专用的 observer 抛错隔离（场景 8）与 succession/recovery 的 scope（场景 9）通过。没有发现需要修改生产代码的缺陷。

对照中出现的差异均已在测试中单独断言原始值、并记录在 §3 的差异表里，属于已裁决或可解释的差异，不属于观测面缺口。

## 2. 交付物（只新增测试文件，未改生产代码）

- `packages/core/test/thread-owned/wo20-parity-harness.ts`：`ScriptedLLM`、`ParityFeature`（echo / fail_tool 工具 + `ToolResultTransform` + `TurnInterrupted` 观察 + StepFinish guard）、旧 Agent 侧采集器（`subscribeSessionEvents` + `DebugHub` spy + `ExecutionStatus` 发布 spy）、新 ThreadHost 侧 observer 采集器、归一化函数。
- `packages/core/test/thread-owned/wo20-observation-parity.test.ts`：场景 1–7 的两侧对等性断言，`afterAll` 打印逐通道矩阵。
- `packages/core/test/thread-owned/wo20-thread-host-observation.test.ts`：场景 8（observer 抛错隔离）与场景 9（session succession / runtime recovery 的 scope、前一代 Session 只读）。

## 3. 场景对照矩阵（摘要）

| 场景 | 旧 / 新 | 结论 |
|---|---|---|
| 1 纯文本 | events 与 notices 归一化一致；status 阶段一致 | 一致；差异见下「通用差异」 |
| 2 reasoning/thinking | 两侧 `item.completed(reasoning)`、`llm_thinking` / `llm_content`、`thinkingChars`/`contentChars`/`charCount` 一致 | 一致 |
| 3 单工具多 step | 两侧事件序列相同、`tool.start/complete(callId)` 相同、`steps=2`；新侧账本 `decision.recorded=2`、工具三态各 1 | 一致 |
| 4 工具失败 + Transform | 两侧结果改写相同、`hook.effect.recorded` 1 条（新侧）；失败 item.error 文案不同（见差异） | 一致（归一化后） |
| 5 LLM 失败（retry + 抛错） | `llm.retry` 相同；失败终态字段口径不同（见差异） | 已知差异，逐项断言 |
| 6 用户取消 | 两侧 `turn.cancelled` 与 `TurnInterrupted` 各 1 次、stages/notifications 一致；`response`/`steps` 口径不同 | 一致（归一化后） |
| 7 两轮连续对话 | turn 0→1、`source`/`sourceRef` 透传、usage `totalUsage=10/5/15`、`calls[0,1]`、`lastRequestUsage=7/3/10` 完全一致 | 一致 |
| 8 observer 抛错（新侧） | 三类回调全部抛错时本轮结果、响应、步骤数、决策、工具调用、账本事实种类、用量与无 observer 基线一致 | 通过 |
| 9 scope（新侧） | succession 后新 host scope=`{threadId, s1, generation:1, agentId}`、turn 从 0 重置；旧 s0 host `rejected/session_not_authority` 且无回调；recovery 后 gen2 scope 正确、agentId 省略 | 通过 |

### 通用差异（每场景都有，单列）

- 新 observer 多投递 `llm.requesting`（计划 §4.1 目标；旧 DebugHub 通道不接收请求生命周期）。
- 托管 segment 收尾多一条 `processing(segmentActive:false)` 状态快照。
- 正常完成时旧 `CallOutcome.model` 缺失，新 `ThreadHostCallOutcome.model` 带 `{ providerStopReason }`（计划要求的超集）。
- ThreadHost 不发 `thread.started`（计划 §4.2）。

### 逐场景差异

- **场景 4 失败工具 item.error**：旧 tool-executor 的失败 `ToolExecResult` 未设顶层 `error`，`emitToolResultEvents` 回退为 `tool execution failed`；新侧 `buildErrorExecResult` 带真实错误消息 `tool boom`。
- **场景 5 模型失败**：新侧 `ThreadHostCallOutcome.status='error'`、`reason='model_request_failed'`、`error.code='model_request_failed'`、`TurnFailure.category='model_request_failed'`；旧侧为 `failed/error/runtime_error`，并把合成错误 assistant 消息写入 Context、发 `item.completed`，`response` 为错误文本、`steps` 计失败 attempt。新侧不加合成 assistant 消息、`response=''`、`steps` 只计完成 step。`message`/`reason` 与 retry 通知一致。
- **场景 6 取消**：旧 `onInterrupt` 生成合成文案（`[执行被中断: cancelled]`）且 `steps` 计被跳过 attempt；新侧无合成文案、`steps` 只计完成 step。`TurnInterrupted` 两侧各一次（旧同步 `fire`，新 `await executeVoid`）。
- **`steps` 口径**：旧 Agent 计入失败/被中断的 attempt，ThreadHost 只计完成 step。未在本单修改（属 ThreadHost 既有字段语义，不是观测通道）。

## 4. 验证证据（Coder 执行；主会话复核了 harness、测试断言与差异记录）

| 命令 | 结果 |
|---|---|
| `npx vitest run test/thread-owned/wo20-observation-parity.test.ts test/thread-owned/wo20-thread-host-observation.test.ts --maxWorkers=1` | 2 文件 / 10 项通过 |
| wo17–wo20 定向 5 文件 | 31 项通过 |
| 旧相关 session-events / notification / notification-isolation / usage 4 文件 | 95 项通过 |
| `THREAD_OWNED_MAX_WORKERS=4 npm run test:thread-owned:controlled` | 36 文件 / 190 项通过（首轮有一项无关随机分支未命中，单独及全量重跑通过） |
| `npm run typecheck -w @agentdevjs/core` | 通过 |
| `npm run build -w @agentdevjs/core` | 通过（exit 0） |

## 5. 未覆盖与风险

- 未跑全仓 `npm test`。
- `llm.request-settled` 在 100ms 节流窗口内通常被丢弃；测试只断言 `llm.requesting` 存在，归一化时剔除请求生命周期通知。
- `tool.progress` 未纳入本轮场景（受节流时间影响）。
- `thread.started`、子代理能力不在对齐范围。
- `consumedSourceRefs`、`suspended`、`interruptedBy`、TurnAuthority 撤销模型在 ThreadHost 当前不产生，未覆盖。

## 6. 收口

Core 观测面对标 O1–O4 完成（WO-17 `62d1672`、WO-18 `6cae0a8`、WO-19 `83931f1`、WO-20 `ad2b02c`）。Claw 接入计划的 C5 前置条件（Core 观测面补齐）已解除；Claw 侧仍需按自身计划把 observer 接到 UI/SSE/用量通道。
