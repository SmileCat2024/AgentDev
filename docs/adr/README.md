# AgentDev ADR 索引

ADR 记录 AgentDev 框架的架构决策。正文是决策权威；本索引只提供领域定位和状态速查。

## 架构与生命周期

- [0001 Agent Call 启动前准入](0001-pre-call-admission.md) — 独立 call 的准入边界与输入所有权
- [0002 Thread-Owned Persistence](0002-thread-owned-persistence-agentdev-030.md) — Thread 持有持续工作事实、Session/Runtime 分离与 0.3.0 Core 不变量

## 相关跨仓库决策

- [AgentDevClaw ADR-0079](../../../AgentDevClaw-0.3.0/docs/adr/0079-thread-owned-persistence-agentdev-030.md) — AgentDev 0.3.0 与宿主平台之间的上位架构裁决
