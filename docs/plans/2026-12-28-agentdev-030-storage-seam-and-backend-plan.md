# AgentDev 0.3.0 逻辑存储与物理后端收敛计划

- 日期：2026-12-28
- 状态：WO-12 已完成逻辑存储 seam（见 [WO-12 验收报告](../reference/agentdev-030-wo12-acceptance-report.md)）；2026-12-28 裁决物理后端改为每 Thread 一个 JSONL 日志，WO-16 已完成（见 [JSONL 物理后端调查](../investigations/2026-12-28-agentdev-030-jsonl-physical-backend.md) 与 [WO-16 验收报告](../reference/agentdev-030-wo16-acceptance-report.md)）；Feature 状态正文外置仍未决定
- 前置调查：[逻辑存储与物理存储边界调查](../investigations/2026-12-28-agentdev-030-logical-physical-storage-gap.md)
- 关联 ADR：[ADR-0002](../adr/0002-thread-owned-persistence-agentdev-030.md)

## 1. 目标

在不改变 Thread-Owned 逻辑事实语义的前提下，把逻辑存储接口与当前本地文件实现分开，使后续能够根据真实数据规模和宿主需求替换物理后端。

本阶段不追求性能最优，也不决定具体后端。先建立一个足够深的逻辑模块接口，让提交、读取、恢复、游标和故障语义集中在接口之后；当前目录文件实现作为一个 Adapter 保持行为不变。

## 2. 设计边界

### 逻辑存储接口负责

- Thread 范围内事实的有序提交；
- 幂等、位置、Thread 归属和提交结果；
- 从已提交事实读取前缀和游标之后的事实；
- 投影恢复所需的事实读取；
- 可观察的提交/恢复失败语义；
- 事实与投影缓存的权威关系。

### 物理 Adapter 负责

- 文件、日志、数据库或其他介质的写入与读取；
- 原子发布、同步屏障、锁或其他并发原语；
- 物理布局、临时文件、压缩和批处理；
- 物理损坏的检测和向逻辑层映射错误。

### 已裁决的物理后端（2026-12-28）

- 当前物理后端采用每 Thread 一个仅追加 `events.jsonl`（每行一条事实）加独立 `projection.json` 缓存；不再保留每事实一个文件。根格式代际升为 5，旧代际拒绝且不迁移。实现方式沿用 DeepSeek Harness `session-persistence-jsonl` 的物化、追加回滚、内核写锁与尾部恢复做法，见 [JSONL 物理后端调查](../investigations/2026-12-28-agentdev-030-jsonl-physical-backend.md)。
- 逻辑契约与 `ThreadStoreAdapter` 五个语义操作不变；SQLite、压缩、格式迁移链、批量 flush 和投影水位加速仍不引入。

### 不在本阶段决定

- 投影缓存的水位加速；
- Feature 状态正文外置；
- 旧物理格式迁移。

## 3. 最小 seam 原则

只抽取当前调用方已经共同需要的行为，不把当前文件布局暴露给公共调用方。优先覆盖：

- `commit`；
- `readCommittedPrefix`；
- `readFactsAfter`；
- `recoverProjection` 所需的事实读取；
- Thread 初始化和存储根格式检查。

`ThreadEventStore` 的公共接口应保持小而深。目录路径、事件文件名、快照文件、硬链接和临时目录不应出现在逻辑调用方的类型或控制流程中。

如果抽象后的接口只是把每个文件操作逐个转发给调用方，说明 seam 过浅；如果能让逻辑层和测试不再知道物理布局，说明 seam 正在产生价值。

## 4. Feature 状态边界

当前逻辑契约继续保持：Feature 解释业务状态，Core 保存版本关系、来源和恢复证据。

当前实现允许 `feature.state.captured` 内嵌状态正文；这只作为当前 Adapter 的编码方式，不上升为长期物理契约。

是否把状态正文外置，必须先完成以下调查：

- 官方 Feature 状态正文的实际大小分布；
- 捕获频率和恢复频率；
- 分支、备份和回收的所有权；
- 状态正文缺失、损坏或版本不匹配时的产品语义；
- 事实提交与状态正文提交是否必须同一原子边界；
- Claw 接入的真实数据根是否已经出现容量或读取问题。

在这些事实确定前，不新增 `stateRef`、`stateDigest` 或类似字段，也不拆分物理存储。

## 5. 实验与验收

### 5.1 行为保持

- 当前文件 Adapter 通过现有 Thread-Owned 全套测试；
- 接口调用方不读取 `events/<position>.json`、`projection.json` 或临时目录；
- 现有六个模型和故障对照的逻辑结果不变；
- 根格式代际拒绝规则仍由物理 Adapter 承担，不扩散到逻辑事实契约。

### 5.2 物理基准

使用确定性生成器构造多个 Thread 规模，至少观察：

- 事实数量增长时单次提交和重启恢复的耗时趋势；
- 文件数量和存储字节数；
- 快照命中与从零重建的差异；
- Feature 状态正文占总存储的比例；
- 并发写入和同步屏障的尾延迟。

基准只用于选型，不把某台机器的绝对耗时写成契约，也不以基准结果自动决定后端。

### 5.3 阶段出口

只有同时满足以下条件，才可以进入 Claw 的 Thread-Owned 隔离 API 探针：

- 逻辑接口与文件 Adapter 已分开；
- Core、官方包和测试调用方只依赖逻辑接口；
- 当前文件 Adapter 的故障语义未回归；
- 物理基准结果和未覆盖边界已记录；
- Feature 状态正文是否外置仍未决定时，文档明确说明当前内嵌方式是临时物理选择；
- Claw 仍只使用新空数据根，不读取旧 Session/WorkThread 数据。

## 6. 后续工单顺序

消息块逻辑闭环优先于物理后端收敛：

1. WO-10：消息块逻辑契约与 Session surface；
2. WO-11：消息块与接续/精简/恢复/分支长链路；
3. WO-12：逻辑 Thread 存储接口与当前文件 Adapter 解耦，并按真实数据规模做物理基准（已完成，见 [WO-12 验收报告](../reference/agentdev-030-wo12-acceptance-report.md)）；
4. WO-13：Claw 隔离 API 探针（已完成，见 AgentDevClaw 的探针报告）。
5. WO-16：按 DSH 对照把物理后端替换为每 Thread 一个 JSONL 日志（已完成，见[工单包](../dispatch/agentdev-030-work-order-bundle.md)与 [WO-16 验收报告](../reference/agentdev-030-wo16-acceptance-report.md)）。

WO-10/WO-11 完成前不派发 WO-13。物理后端已裁决采用 JSONL（2026-12-28），但不得改变已经确认的 Thread 所有权、消息块逻辑契约和生命周期不变量；Feature 状态正文是否外置仍按实际证据另行决定。
