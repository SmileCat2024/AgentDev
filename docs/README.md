# AgentDev 0.3.0 文档地图

本目录记录 AgentDev 框架本身的架构裁决、事实调查、公共契约、验证证据和实施计划。AgentDevClaw 的产品层、迁移策略和 UI 行为不在本仓库定义；如需跨仓库接入，只记录接口边界和可观察契约。

## 阅读顺序

1. `adr/`：为什么这样设计，以及已经锁定的架构边界。
2. `investigations/`：调查事实、实验结果、反例和未决语义。
3. `reference/`：稳定术语、不变量目录、公共契约和验证矩阵。
4. `plans/`：实施阶段、依赖顺序和 Coder 工单包；不得反向改变 ADR。
5. `dispatch/`：已经消除主要歧义、可直接派发的执行工单。
6. [状态模型与执行入口](../specs/tla/README.md)：复跑 TLC 与故障对照。范围、结果和不能推导的结论见[模型矩阵](plans/2026-12-27-agentdev-030-tla-model-matrix.md)。

## 文档纪律

- **事实、目标、推断、开放问题分开写。** 当前代码能证明什么，不能由目标设计反推。
- **ADR 锁定决策；调查报告记录证据；reference 固化可复用契约；plan 组织实施；dispatch 描述执行。** 不在多个文件复制同一份权威内容。
- **任何可观察行为变化必须有稳定 ID。** 变化登记至少包含旧行为、新行为、原因、契约依据、验证证据和状态。
- **模型必须注明范围和假设。** TLC 通过只证明模型范围内的性质；失败必须保留最小反例、配置和分类。
- **工单必须指向事实和不变量。** 不能只写“重构某模块”；必须说明事实所有权、禁止状态、测试资产和退出证据。
- **未实施的设计不能写成现状。** `Proposed`、`accepted`、`implemented`、`verified` 的状态必须与代码和命令结果一致。
- **本仓库的测试工具以现有 Vitest + fast-check 为准。** 不另引入第二套性质测试库；TLA+ 使用独立工具链，若机器缺失必须记录为未执行。

## 当前基线

- 上位架构裁决：AgentDevClaw-0.3.0 的 `docs/adr/0079-thread-owned-persistence-agentdev-030.md`。
- 实施蓝图：AgentDevClaw-0.3.0 的 `docs/plans/2026-12-26-thread-owned-persistence-rearchitecture.md`。
- [框架 ADR 索引](adr/README.md)、[旧 Core 事实调查](investigations/2026-12-27-agentdev-030-core-fact-survey.md)、[测试并发与 fsync 争用调查](investigations/2026-12-27-agentdev-030-test-fsync-concurrency.md)与[全仓工作区测试失败诊断与隔离入口](investigations/2026-12-27-agentdev-030-full-workspaces-isolation.md)。
- [行为变化登记册](reference/agentdev-030-behavior-change-register.md)、[不变量目录](reference/agentdev-030-invariant-catalog.md)、[Thread-Owned 事件与存储契约（WO-01/WO-02/WO-03）](reference/agentdev-030-thread-owned-event-contract.md)、[Runtime 恢复与工具三态契约（WO-04）](reference/agentdev-030-runtime-tool-contract.md)、[Feature 状态与装配历史契约（WO-05）](reference/agentdev-030-feature-composition-contract.md)、[Binding、分支隔离与游标对账契约（WO-06）](reference/agentdev-030-binding-branch-contract.md)与 [官方运行包接入契约与逐包矩阵（WO-07）](reference/agentdev-030-official-package-contract.md)。
- [验证与派发计划](plans/2026-12-27-agentdev-030-verification-and-dispatch-plan.md)、[消息块缺口调查](investigations/2026-12-28-agentdev-030-message-block-gap.md)、[逻辑存储与物理后端计划](plans/2026-12-28-agentdev-030-storage-seam-and-backend-plan.md)、[JSONL 物理后端调查](investigations/2026-12-28-agentdev-030-jsonl-physical-backend.md)与[工单包](dispatch/agentdev-030-work-order-bundle.md)。
- [Session 编排契约](reference/agentdev-030-session-arrangement.md)、[V8 工单与验收](dispatch/agentdev-030-session-arrangement.md)、[WO-14 验收报告](reference/agentdev-030-wo14-acceptance-report.md)与 [WO-15 验收报告](reference/agentdev-030-wo15-acceptance-report.md)。
- [WO-16 验收报告](reference/agentdev-030-wo16-acceptance-report.md)：每 Thread 一个 JSONL 物理后端（WO-12 seam 承载的第一次真实后端替换）。
- [ThreadHost 观测面对标缺口调查](investigations/2026-12-28-agentdev-030-thread-observation-gap.md)与[观测面对标计划](plans/2026-12-28-agentdev-030-thread-observation-alignment-plan.md)：对照旧 Agent 的流式通知、会话事件、执行状态、Hook 与查询口；WO-17–WO-20 已验收（[WO-17](reference/agentdev-030-wo17-acceptance-report.md)、[WO-18](reference/agentdev-030-wo18-acceptance-report.md)、[WO-19](reference/agentdev-030-wo19-acceptance-report.md)、[WO-20 对等性验证](reference/agentdev-030-wo20-acceptance-report.md)）；子代理能力已废弃，不再对齐。
- [WO-08 长链路验收与文档收口报告](reference/agentdev-030-wo08-acceptance-report.md)：V6 九场景证据、逐包复验、15 条不变量与 BC-001 至 BC-008 逐项证据、修复与回归、限制及 Claw 尝试接入步骤/判据。
