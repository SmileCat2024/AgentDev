# AgentDev 0.3.0 WO-21 验收报告：ThreadHost 宿主兼容补齐

- 日期：2026-12-28
- 工单：WO-21（PH 装配前置）
- 分支：`0.3.0-thread-owned-persistence`
- 状态：已验收
- 依据：[工单包](../dispatch/agentdev-030-work-order-bundle.md) WO-21；Claw 侧 M6.1 工单：AgentDevClaw-0.3.0 `docs/plans/2026-12-28-claw-thread-owned-m6-1-work-order.md`

## 1. 结论

`ThreadHost` 已补齐 `programming-helper` 装配前置的三类宿主能力：`systemMessage` 支持 `TemplateSource` 模板渲染与 `systemContext` 占位符、facade 补 `llm`/`getContext`/`_callIndex`/`interrupt`、`ThreadHost.interrupt(cause?)` 可打断当前轮并透传 `TurnInterrupted.cause` 与 outcome `interruptedBy`。未改账本/事件契约/TLA+ 模型与旧 `Agent` 路径。

## 2. 实现要点

- **系统提示词模板**：`ThreadHostOptions.systemMessage?: TemplateSource`、`systemContext?: PlaceholderContext`。`ensureBaseContext` 前经 `renderSystemMessage()` 渲染：字符串与 `{ file }` 走 `PlaceholderResolver.resolve`，`TemplateComposer` 设置宿主 `dataSourceRegistry` 后 `render`，裸数据源/条件模板走等价 composer；`systemContext` 按对象引用在渲染时读取。渲染失败抛 `ThreadHostError('context_compile_failed', …, { stage: 'system-prompt' })`，发生在基座块落账前，不写事实。渲染结果沿用 `base:0:<hash>` 块身份（相同内容不重复落块、内容变化新块）。
- **facade 兼容**：`getContext()`、`get llm()`、`get _callIndex()`（初始 `-1`，首个 call 为 `0` 并在该 call 内保持，新 call 递增，结束后保留；新 host 重置为 `-1`）、`interrupt(cause?)`。`ThreadHost` 补 `getLLM()`、`getCallIndex()`、`interrupt(cause?)`。
- **中断**：`runInput` 建立当前轮 `AbortController` 并合并 `options.signal`，结束时清理；`interrupt()` 仅在轮进行中且未中止时返回 `true`。取消终态 `status: 'cancelled'`，中止后不再发起新的模型/工具调用；`TurnInterrupted.cause` 取申报值（缺省 `null`）；cause 非空时 outcome 带 `interruptedBy`。

## 3. 验证证据（Coder 执行；主会话复核了 diff 与关键路径）

| 命令 | 结果 |
|---|---|
| `npx vitest run test/thread-owned/wo21-host-host-compat.test.ts --maxWorkers=1` | 8/8 通过 |
| 定向回归（wo15、wo17–wo20、host-contract） | 7 files / 45 项通过 |
| `THREAD_OWNED_MAX_WORKERS=4 npm run test:thread-owned:controlled` | 37 files / 197 项通过 |
| `npm run typecheck -w @agentdevjs/core` | 通过 |
| `npm run build -w @agentdevjs/core` | 通过 |

定向测试覆盖：composer + `{ file }` + Feature 注册的 `skills` 数据源 + 占位符 + 条件进入 system 块；字符串与 `{ file }` 模板；裸数据源/条件模板；渲染失败无事实（输入保持 pending）；相同内容复用 `base:0`、内容变化新块；facade `_callIndex`、`llm`、`getContext`；带/不带 cause 的中断、空闲 interrupt 返回 false、中断后下一轮正常。

## 4. 已知边界

- 未接入真实 Claw PH 装配（M6.1 范围）；`{ file }` 相对路径沿用 `TemplateLoader` 的既有解析语义。
- 并行多轮同时 `runInput` 不属于支持面；当前按单活动轮控制器实现。
- 真实网络模型与工具未用；取消/中断以确定性脚本 LLM 验证。
- 未跑全仓 `npm test`。
