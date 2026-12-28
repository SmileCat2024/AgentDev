# ADR-0002：Thread-Owned Persistence 作为 AgentDev 0.3.0 内核契约

- 日期：2026-12-27
- 状态：Proposed；Session 规则已裁决，WO-14 与 WO-15 已完成 Core 持久化及真实宿主请求闭环，见 [WO-14 验收报告](../reference/agentdev-030-wo14-acceptance-report.md)、[WO-15 验收报告](../reference/agentdev-030-wo15-acceptance-report.md)。物理后端已按 2026-12-28 裁决采用 JSONL，WO-16 已完成（见 [WO-16 验收报告](../reference/agentdev-030-wo16-acceptance-report.md)）。Claw 接入未开始；WO-11 是旧全局过滤语义的历史验收。
- 范围：AgentDev Core、官方运行包和 Core 公共契约
- 上位文档：[AgentDevClaw-0.3.0 ADR-0079](../../../AgentDevClaw-0.3.0/docs/adr/0079-thread-owned-persistence-agentdev-030.md)

## 决策摘要

AgentDev 0.3.0 是新的公共 API 世代。它以 Thread-Owned Persistence 作为持续工作的内核模型：

- Thread 是持续工作的逻辑持久化根；
- Session 是同一 Runtime 内的模型决策阶段；
- Runtime generation 是运行载体的生命周期事实；
- Feature 是自身业务状态的语义所有者；消息块是 Core/Thread 的独立上下文事实，具有稳定身份、来源关系和 Session surface；
- 事件账本是框架事实主线，控制投影和快照是可重建读取面；逻辑账本不绑定某一种物理后端；
- 工具副作用必须区分已执行、已交付和未知；
- 正常 Session 接续不创建新的 Runtime generation；
- 真正分支创建新的 Thread；
- AgentDev 不负责 Claw 产品 UI、用户数据迁移或平台路由。

## 事实与实施边界

当前仓库中的 `AgentSession`、`FileSessionStore`、旧 snapshot codec 和 `WorkThread` 仍是旧世代实现。它们是能力和反例来源，不是新内核事实模型的证明。新实现不得把旧 Session 文件、WorkThread JSON 或内存 registry 静默升级为新的唯一真相。

实施阶段、验证矩阵和 Coder 工单见：

- [`docs/investigations/2026-12-27-agentdev-030-core-fact-survey.md`](../investigations/2026-12-27-agentdev-030-core-fact-survey.md)
- [`docs/reference/agentdev-030-invariant-catalog.md`](../reference/agentdev-030-invariant-catalog.md)
- [`docs/plans/2026-12-27-agentdev-030-verification-and-dispatch-plan.md`](../plans/2026-12-27-agentdev-030-verification-and-dispatch-plan.md)
- [`docs/dispatch/agentdev-030-work-order-bundle.md`](../dispatch/agentdev-030-work-order-bundle.md)

本 ADR 只锁定逻辑对象所有权、生命周期和不变量，不规定具体模块拆分。逻辑存储通过 `ThreadStoreAdapter` 与物理介质分开，必须保留替换物理后端的空间。当前物理后端为每 Thread 一个仅追加 JSONL 事件日志（布局见下节与 [JSONL 物理后端调查](../investigations/2026-12-28-agentdev-030-jsonl-physical-backend.md)）；`projection.json` 是独立缓存。Feature 状态的业务语义属于 Feature，当前是否把状态正文内嵌事件或外置存储属于未决物理选择。若实现证明这些性质需要改变，必须修订 ADR，不得只修改代码或计划。

## Session 内只追加，Session 之间自由编排（2026-12-28，已裁决）

Thread 保存不可变块（含正文与来源）。Session 由初始有序引用和本代追加组成。同一 Session 的任意已提交上下文都必须是其后续上下文的有序前缀；不允许用 Thread 全局退役、宿主数组改写或投影过滤实现精简。丢弃、重排、折叠只发生在接续时。`[A,B,C] → [A,D,C]` 中 D 派生自 B，第三代仍可重新选 B，原 Session 保持 `[A,B,C]`。来源不决定位置。

策略读历史、提出新块和有序引用。Core 校验同 Thread 归属、来源、内容、工具结构、候选资格与执行权；候选、新块和新 head 在同一提交边界生效。失败不改变原编排。Feature 可自愿提供业务建议；没有贡献者，接续同样完整。恢复不重排，也不隐式换 Session。

决策引用实际构造请求时固定的账本前缀，按当时 Session 重建正文和顺序。请求期间的新事实不能倒灌。每代只存一次初始引用，不按决策复制全文。公共行为、兼容边界和验收见 [Session 编排契约](../reference/agentdev-030-session-arrangement.md)。

## 物理后端：每 Thread 一个 JSONL 日志（2026-12-28，已裁决）

Thread 物理存储采用每 Thread 一个仅追加 `events.jsonl`，每行一条已提交事实（按 `position` 升序）；`projection.json` 是独立缓存文件；根标记 `storage-root.json` 的 `formatGeneration` 表示当前存储格式代际（本代际为 5），旧代际拒绝且不迁移。首次物化用临时文件 `fsync` 后原子发布不覆盖；追加整行并 `fsync`，失败回滚到追加前长度；跨进程写入由每 Thread 内核锁串行化（当前实现：Windows 命名管道、Linux abstract socket，无过期、进程退出自动释放），读者不参与锁；末尾没有换行的残片按崩溃尾部处理（读取忽略，下一次追加前截断）；完整行损坏仍按 `corrupted_ledger` 拒绝。该实现沿用 DeepSeek Harness `session-persistence-jsonl` 的持久化做法，取舍与差异见 [JSONL 物理后端调查](../investigations/2026-12-28-agentdev-030-jsonl-physical-backend.md)。逻辑契约与 `ThreadStoreAdapter` 五个操作不因此改变。

## 必须保持的不变量

1. Thread 身份在正常接续、Runtime 恢复和 Runtime generation 变化后保持不变。
2. Session 接续不改变 Runtime generation；Runtime 恢复不改变当前 Session 身份。
3. 同一 Thread 只有一个权威 head 和一个有效执行权持有者。
4. 接续候选提交前不污染旧 head；提交后旧 Session 保留为只读历史。
5. 事件只表达已提交事实；投影、快照、UI、SSE、IPC 和日志镜像不能成为并行真相。
6. 控制投影必须可从同一事实前缀确定性重建。
7. Feature 私有业务状态由 Feature 解释，Core 只保存状态版本、来源、范围和恢复关系。
8. ContextBlock 在 Thread 范围内具有稳定身份、来源关系和生命周期；Session surface 的顺序与可见性可从已提交事实重建。
9. 决策记录能够同时回指实际使用的消息块 surface、Feature 状态版本和 CompositionRevision。
10. 工具或外部副作用必须区分已执行、已交付和未知；未知不能静默重做。
11. 每次模型决策能够回指 Thread、Session、Runtime generation 和 CompositionRevision。
12. 分支创建新的 Thread，不共享可变 head、Inbox、状态指针或执行权。

## 验证责任

这些不变量必须由状态模型、实现性质测试和长链路故障测试共同验证。TLA+ 只证明模型假设下的有限状态性质；fast-check 只证明生成的实现状态序列；进程级故障测试验证重启、断连、重复请求和副作用未知窗口。没有适用证据的条目不得标记为 verified。

## 行为变化

相对于旧框架的可观察变化统一登记在 AgentDev 0.3.0 行为变化登记册中。任何变化必须关联本 ADR、性质卡片、测试证据和提交；“这是重构”不构成省略理由。
