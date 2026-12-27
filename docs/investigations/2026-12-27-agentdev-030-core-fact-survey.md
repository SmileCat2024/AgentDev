# AgentDev 0.3.0 Core 事实调查

- 日期：2026-12-27
- 范围：AgentDev 0.3.0 monorepo 的 Core、官方运行包、现有测试与文档入口
- 目的：为 Thread-Owned Persistence 新内核建立事实基线、验证边界和可执行工单的前置上下文
- 结论状态：调查完成；目标契约尚未由实现证明

## 1. 结论摘要

AgentDev 0.3.0 工作树当前保留了 0.2.7 时代的 Agent、Session、Feature、Continuity 和 WorkThread 实现。它已经包含可复用的运行能力、接续锚点和较完整的回归测试，但尚未实现 ADR-0079 所定义的完整 Thread-Owned Persistence 事实模型。

本调查将代码现状与目标架构分开处理：

- **现状**：Core 仍以 `AgentSession`、`FileSessionStore`、`AgentRuntimeSnapshot`、`ContinuityPackage` 和 `WorkThreadStore` 等旧对象为主要公共入口；WorkThread 当前是接续锚点、Inbox 和交接状态实现，不是完整的 Thread 事件账本。
- **目标**：Thread 成为持续工作的逻辑持久化根；Session 是同一 Runtime 内的决策阶段；Runtime generation 独立于 Session succession；框架事实由事件账本和确定性投影承接；Feature 解释私有业务状态；工具执行结果保留未知语义。
- **验证边界**：Claw 0.3.0 已有的 `specs/tla/` 模型不能直接证明 AgentDev Core；它们可作为历史反例和模型写法参考，但必须在 AgentDev 仓库建立独立模型、独立配置和独立执行记录。
- **实施边界**：第一阶段不接 Claw 产品 UI、IM、桌面或用户数据迁移。Core 以确定性替身完成框架级验证，真实平台 smoke test 不作为正确性的必要条件。

## 2. 调查范围和证据

### 2.1 仓库结构

根 `package.json` 将仓库定义为 npm workspace monorepo，工作区为 `packages/*`。当前主要包包括：

- `@agentdevjs/core`
- `@agentdevjs/llm`
- `@agentdevjs/viewer`
- `@agentdevjs/mcp`
- 官方 Feature 包：shell、websearch、visual、memory、image-reader、audio-feedback、tts、qqbot、weixin、wecom、feishu、create-feature、plugin-compat、audit、rokid 等

根脚本已经提供 `build`、workspace `test`、`typecheck`、`lint`、依赖检查和 Feature 打包入口。Core 当前测试运行器是 Vitest，性质测试依赖 fast-check。调查基线 `09f708d` 没有独立的 TLA+ 模型目录或 TLC runner。新增验证资产见[模型矩阵](../plans/2026-12-27-agentdev-030-tla-model-matrix.md)。

### 2.2 Core 当前入口

`packages/core/src/index.ts` 仍导出以下旧世代概念：

- Agent 与 AgentFeature；
- Session store、snapshot codec 和 session events；
- Context、continuity protocol、transformations；
- WorkThread 与 WorkThreadBoard；
- Tool、Hook、Capability、DebugHub 和资源读取等运行能力。

这些导出说明能力表面仍然是重构需要保留的能力清单，但不能直接作为 0.3.0 新内核的对象模型。

### 2.3 当前 WorkThread 实现

`packages/core/src/core/workthread/core.ts` 和 `store.ts` 的职责是：

- 维护 `sessionChain`、`headSessionId`、`headGeneration`；
- 管理 `pendingSuccession`、交接失败、过期和显式中止；
- 管理 Inbox command 的接收、取消、投递、失败和 unresolved；
- 使用 per-thread 进程内锁、revision 和临时文件 rename 完成写入；
- 通过 `expectedRevision` 提供乐观并发检查；
- 以 JSON 文件保存单线程记录，以 `index.json` 保存列表摘要。

实现中的注释明确写出两个限制：

1. WorkThread 当前是锚点层，不承载执行调度看板；
2. per-thread 串行锁只在单宿主进程内成立，多进程共用目录没有定义的并发语义。

这两个限制必须进入新内核的迁移风险清单。特别是，原子 JSON 写和进程内锁不能被误写成“事件账本已经存在”或“跨进程单一 head 已经保证”。

### 2.4 当前性质测试

Core 已有 fast-check 性质测试，主要集中在：

- WorkThread 可达操作序列与独立参考模型的对照；
- 接续期间 head、挡板和 Inbox 的状态边界；
- retired command 的 consumed / undecidable 分区；
- unresolved reissue 幂等和终态冲突；
- 连接、恢复、工具、Feature 状态和 Hook 的局部契约。

现有测试的价值是提供生成器、参考模型和失败分类的工程先例。它们不能替代新内核测试，因为现有模型的状态空间仍围绕旧 WorkThread 记录，而不是 Thread 事件账本、Runtime composition、FeatureStateVersion 和工具 unknown 语义的联合模型。

### 2.5 现有 TLA+ 资产

调查基线中可供参考的 TLA+ 模型位于 AgentDevClaw-0.3.0 的 `specs/tla/`，覆盖接续事务、Runtime binding、Coder job、回执边界和宿主投递等 Claw 或跨层协议。它们不属于 AgentDev 仓库，不能作为 AgentDev Core 的直接验证证据。

AgentDev 独立模型需要覆盖以下领域；各切片的实际抽象范围与剩余缺口见[模型矩阵](../plans/2026-12-27-agentdev-030-tla-model-matrix.md)：

- Thread head 与 Session succession；
- Runtime generation recovery；
- committed event / projection reconstruction；
- tool execution / delivery / unknown；
- Feature state version reference；
- branch isolation and execution authority。

## 3. 目标契约与当前实现的差距

| 目标契约 | 当前代码可观察事实 | 差距 | 首要验证方式 |
|---|---|---|---|
| Thread 是持续工作的唯一逻辑根 | WorkThread 记录保存 head、命令和接续状态 | 尚无统一事件账本承接模型、工具、Feature 和 Binding 事实 | 状态模型 + Thread Store 性质测试 |
| Session 是 Runtime 内的决策阶段 | Session snapshot 与 WorkThread chain 分开存在 | Session、Runtime、Thread 的公共关系仍由旧对象组合表达 | 长链路 succession / recovery |
| Session succession 不改变 Runtime generation | 当前接续 API 只在 WorkThread 层推进 head | 没有 Core 级 Runtime generation 与同 Runtime 提交契约 | TLA + deterministic runtime harness |
| 单一 head / 单一执行权 | 进程内锁和 CAS revision 局部保证 | 多对象和多进程边界未统一 | 并发故障序列 + model checking |
| 事件账本是事实主线 | 当前主要是 JSON 记录与 snapshot | 没有不可变事件 schema、提交序号和重建投影 | event store reference model |
| Projection 是确定性派生物 | `index.json` 是可写摘要 | 尚未能从统一事实前缀重建全部控制状态 | projection differential property |
| Feature 状态由 Feature 解释 | 现有 Feature 使用 snapshot / captureState / restoreState | 没有 Thread-scoped version/reference contract | state version property |
| 工具状态区分 executed / delivered / unknown | 现有结果通常以调用生命周期表达 | 崩溃在副作用和交付之间的未知状态未统一 | crash/restart harness |
| Composition 可解释历史行为 | 当前 inspector/注册表主要是运行态 | 没有 revision、implementation identity、behavior identity、AX surface 四维事实 | composition replay property |
| Binding 跨 Session 保持归属 | 部分 Feature 和宿主各自维护外部关系 | 没有 Core 统一 Binding contract | binding recovery property |
| 分支创建独立 Thread | 旧路径存在 Session / snapshot 分支概念 | 可变 head、Inbox、状态和执行权的隔离尚未成为 Core 契约 | branch isolation model |

## 4. 不应直接迁移的旧假设

以下内容不能作为新 Core 的隐含前提：

- Session 文件是持续工作的唯一存储边界；
- Runtime generation 可以从 Session ID 推导；
- 当前内存 registry 或 UI snapshot 可以作为恢复事实；
- 工具异常等同于外部副作用未发生；
- `DELIVERED` 等单个状态足以证明模型已经收到结果；
- Feature snapshot 的字段可以由 Core 解释；
- 单进程锁足以证明跨宿主单一 head；
- `index.json` 或缓存投影可直接写成真相；
- 旧 WorkThread 的事件列表可以替代新 Core 的三类事实日志；
- 旧 API 能继续工作就代表新世代契约成立。

## 5. 事实所有权基线

| 对象 | AgentDev Core 负责 | Feature 负责 | 宿主平台负责 |
|---|---|---|---|
| Thread | 框架持续工作事实、head、Inbox、事件关系、状态版本引用 | 不持有 Thread | 平台寻址、生命周期入口和产品组织 |
| Session | 决策阶段边界、上下文 surface、关联事实 | 参与内容和状态表达 | 入口和展示 |
| Runtime | 执行协议、generation 关系、恢复所需事实 | 使用注入的运行环境 | 进程、容器、远程执行后端和停止 |
| Feature state | 版本、来源、范围、恢复关系 | 私有字段语义、capture/restore、状态核对 | 面板和产品投影 |
| Binding | 线程归属、接收者和交付/核对事实 | 外部工作业务状态 | 外部系统连接、认证和部署 |
| Composition | revision、装配事实和历史回指 | 声明自身能力与 surface | 选择装配来源和资产 |

## 6. 调查产物和下一步输入

本调查直接约束以下准备材料：

- `docs/reference/agentdev-030-invariant-catalog.md`：性质卡片和证据要求；
- `docs/plans/2026-12-27-agentdev-030-verification-and-dispatch-plan.md`：验证分层、实验矩阵和阶段出口；
- `docs/dispatch/agentdev-030-work-order-bundle.md`：按依赖拆分的 Coder 工单；
- `specs/tla/ThreadOwnedPersistence.tla`：AgentDev 仓库的最小核心状态模型。

调查结论不会把任何目标契约标记为已实现。实现状态只有在代码、性质测试、长链路测试和构建/类型检查共同给出证据后才可更新。
