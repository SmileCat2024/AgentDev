# AgentDev 0.3.0 不变量目录

- 适用范围：AgentDev Core、官方运行包和 Core 直接承诺的宿主适配边界
- 上位依据：AgentDevClaw-0.3.0 `docs/adr/0079-thread-owned-persistence-agentdev-030.md`
- 状态：既有 15 条生命周期、账本、恢复、工具、Feature、装配和 Binding 规则已完成其既定范围；消息块规则按 V8「Session 内只追加、代间自由编排」修订，WO-14 与 WO-15 已完成 Core 持久化、真实宿主请求与恢复闭环。模型与证据见[模型矩阵](../plans/2026-12-27-agentdev-030-tla-model-matrix.md)、[WO-14 验收报告](agentdev-030-wo14-acceptance-report.md)和 [WO-15 验收报告](agentdev-030-wo15-acceptance-report.md)；[WO-11 报告](agentdev-030-wo11-acceptance-report.md)只记录旧全局过滤语义。

本文档把上位 ADR 的架构不变量整理为可执行的性质卡片。它不定义具体表结构，也不把当前实现当成契约。每张卡片都必须在实现后补充测试文件、模型配置、结果和提交引用。

## 1. 状态和证据约定

性质状态：

- `candidate`：已从 ADR 和事实调查提取，边界仍可能需要裁决；
- `confirmed`：规则、输入域、例外和来源已明确；
- `implemented`：代码和测试资产已落地；
- `verified`：适用的模型、性质测试和长链路证据均通过；
- `blocked`：缺少外部决定、实现前置条件或工具链。

验证证据不能互相替代：TLA+ 证明抽象模型范围内的性质；fast-check 验证实现对生成状态序列的行为；长链路测试验证重启、断连、故障和跨模块边界。一次成功样例不能替代三者中适用的证据。

## 2. 身份与生命周期

### INV-001：Thread 身份保持

- **规则**：正常 Session 接续、Runtime 恢复和 Runtime generation 变化不改变 Thread 身份。
- **风险**：输入、外部工作或历史被错误拆成新的持续工作。
- **输入域**：至少两个 Session、一次正常接续、一次 Runtime 崩溃/重启恢复。
- **允许例外**：真正的分支创建新 Thread。
- **反例**：恢复后生成新 Thread ID，旧 Inbox 或 Binding 无法寻址。
- **依据**：ADR-0079 D2、D4、D9。
- **测试层级**：TLA+、实现性质测试、长链路恢复。
- **状态**：verified（实现、性质与 WO-08 长链路证据见[WO-08 验收报告](agentdev-030-wo08-acceptance-report.md)）。

### INV-002：Session 接续不产生 Runtime generation

- **规则**：正常 successor 提交只改变 Session head；Runtime generation 保持不变。
- **风险**：宿主把阶段切换误当进程重启，错误重建资源或丢失外部工作。
- **输入域**：连续两次以上 succession，期间有 Inbox 输入和 Feature 状态更新。
- **允许例外**：崩溃、迁移、执行环境切换或显式重启。
- **反例**：`session.successor.ready` 后出现 `runtime.generation.started`，但没有 Runtime 生命周期事件。
- **依据**：ADR-0079 D3、D4、D8。
- **测试层级**：TLA+、长链路。
- **状态**：verified（实现、性质与 WO-08 长链路证据见[WO-08 验收报告](agentdev-030-wo08-acceptance-report.md)）。

### INV-003：单一权威 head 与执行权

- **规则**：同一 Thread 任一已提交事实前缀最多一个 head，最多一个有效执行权持有者。
- **风险**：两个阶段同时消费输入或重复执行外部副作用。
- **输入域**：并发 succession、重复提交、Runtime 恢复、分支和延迟消息。
- **允许例外**：候选 successor 不计入权威 head；旧 Session 可作为只读历史。
- **反例**：旧 head 和新 head 都被投影为可消费状态。
- **依据**：ADR-0079 不变量 4、D8。
- **测试层级**：TLA+、并发性质测试。
- **状态**：verified（实现、性质与 WO-08 长链路证据见[WO-08 验收报告](agentdev-030-wo08-acceptance-report.md)）。

### INV-004：分支隔离

- **规则**：分支创建新 Thread；新 Thread 不共享可变 head、Inbox、Feature 状态指针或执行权。
- **风险**：两个工作互相消费输入或改变对方状态。
- **输入域**：从同一不可变祖先创建两个分支，并交错提交输入和工具执行。
- **允许例外**：共享不可变 ContextBlock 或状态基线。
- **反例**：分支 B 的输入出现在 Thread A 的 Inbox。
- **依据**：ADR-0079 D9。
- **测试层级**：TLA+、实现性质测试、长链路。
- **状态**：verified（实现、性质与 WO-08 长链路证据见[WO-08 验收报告](agentdev-030-wo08-acceptance-report.md)）。

## 3. 事实、提交和投影

### INV-005：事实单一所有者

- **规则**：影响恢复、审计、防重复执行或行为解释的事实只有一个可写权威所有者；投影、快照、UI、SSE、IPC 和内存 Map 都是读取材料。
- **风险**：恢复时无法裁决两个状态副本的分歧。
- **输入域**：写入、投影刷新、缓存失效、重启和重复读取。
- **允许例外**：物理副本可以存在，但必须携带来源位置并可丢弃重建。
- **反例**：投影被手工修改后恢复流程接受了它而不核对事实账本。
- **依据**：ADR-0079 D6、D7，不变量 9、10。
- **测试层级**：实现性质测试、重建实验。
- **状态**：verified（实现、性质与 WO-08 长链路证据见[WO-08 验收报告](agentdev-030-wo08-acceptance-report.md)）。

### INV-006：提交前状态不可见为事实

- **规则**：未提交的内存状态、候选 successor 或未确认的副作用不得参与恢复、审计或防重复裁决。
- **风险**：崩溃后把半完成操作当作已发生，产生丢失或重复。
- **输入域**：事件追加前崩溃、候选校验失败、投影落后和进程重启。
- **允许例外**：诊断日志可以记录尝试，但不能改变事实状态。
- **反例**：候选 head 未提交却被恢复为当前 head。
- **依据**：ADR-0079 D6、D8，不变量 9。
- **测试层级**：TLA+、故障注入长链路。
- **状态**：verified（实现、性质与 WO-08 长链路证据见[WO-08 验收报告](agentdev-030-wo08-acceptance-report.md)）。

### INV-007：控制投影确定性

- **规则**：同一已提交事实前缀产生相同 Framework Control Projection；快照只能加速，不成为第二真相。
- **风险**：同一历史在不同重启或读取路径得到不同 head、Inbox 或状态版本。
- **输入域**：事件顺序、重复读取、快照命中/失效、从零重建与增量重建。
- **允许例外**：非事实字段如读取时间可以不同。
- **反例**：从同一事件前缀重建出不同 head。
- **依据**：ADR-0079 不变量 16。
- **测试层级**：参考模型差分、重启回放。
- **状态**：verified（实现、性质与 WO-08 长链路证据见[WO-08 验收报告](agentdev-030-wo08-acceptance-report.md)）。

### INV-008：历史行为可回指

- **规则**：每次模型决策都能定位到 Thread、Session、Runtime generation 和生效的 CompositionRevision。
- **风险**：无法解释历史行为，也无法判断恢复后是否继续同一执行语义。
- **输入域**：装配变更前后多个决策、热重载失败、Runtime 恢复。
- **允许例外**：纯诊断日志可以短期存在，但影响行为的事实不能缺失。
- **依据**：ADR-0079 D7、不变量 17。
- **测试层级**：事件关联性质、composition replay。
- **状态**：verified（实现、性质与 WO-08 长链路证据见[WO-08 验收报告](agentdev-030-wo08-acceptance-report.md)）。

## 4. 接续与恢复

### INV-009：接续失败隔离

- **规则**：候选 successor 失败时旧 head、旧 Session 历史和已提交事实不被污染。
- **风险**：线程进入没有可恢复 head 的半状态。
- **输入域**：候选构造失败、状态迁移失败、装配校验失败、提交前崩溃。
- **允许例外**：追加接续失败事实和诊断信息。
- **反例**：失败候选出现在控制投影或被 Inbox 消费。
- **依据**：ADR-0079 D8。
- **测试层级**：TLA+、性质测试、长链路。
- **状态**：verified（实现、性质与 WO-08 长链路证据见[WO-08 验收报告](agentdev-030-wo08-acceptance-report.md)）。

### INV-010：Runtime 恢复以已提交事实为准

- **规则**：Runtime 恢复先定位 Thread 和当前 head，再建立新的 generation；不从旧进程内存或 UI 快照猜测。
- **风险**：重启后复活过期阶段或漏掉已提交输入。
- **输入域**：事件追加边界崩溃、旧快照滞后、重复恢复和新旧 generation 交错。
- **允许例外**：物理快照用于加速，但必须验证覆盖的事件位置。
- **依据**：ADR-0079 D4、D6，不变量 13。
- **测试层级**：TLA+、进程级长链路。
- **状态**：verified（实现、性质与 WO-08 长链路证据见[WO-08 验收报告](agentdev-030-wo08-acceptance-report.md)）。

### INV-011：工具执行 / 交付 / 未知三态

- **规则**：工具或外部副作用至少区分已执行、已交付给模型和未知；未知不得静默判成成功、失败或可安全重做。
- **风险**：崩溃窗口导致副作用重复或结果静默丢失。
- **输入域**：工具启动后崩溃、结果持久化前断连、交付重试和能力方核对。
- **允许例外**：能力方提供幂等键或明确核对结果后，才可收敛未知。
- **依据**：ADR-0079 D10。
- **测试层级**：TLA+、故障注入长链路。
- **状态**：verified（实现、性质与 WO-08 长链路证据见[WO-08 验收报告](agentdev-030-wo08-acceptance-report.md)）。

### INV-012：Feature 状态恢复带来源

- **规则**：Feature 状态恢复必须带 featureId、scope、version、source 和原因；不能证明迁移时不得伪装为连续。
- **风险**：Feature 和模型误判当前业务世界。
- **输入域**：Session 接续、Runtime 恢复、热重载、分支和状态迁移失败。
- **允许例外**：Feature 声明无状态或显式声明丢弃运行态。
- **依据**：ADR-0079 D5、不变量 15。
- **测试层级**：Feature contract property、恢复长链路。
- **状态**：verified（实现、性质与 WO-08 长链路证据见[WO-08 验收报告](agentdev-030-wo08-acceptance-report.md)）。

## 5. 消息块与决策输入

### INV-016：ContextBlock 身份稳定

- **规则**：同一 Thread 内，一个已提交的上下文贡献具有稳定 `blockId`；读取、接续、恢复和分支引用不会因消息数组重建而生成新的身份。
- **风险**：无法解释历史决策实际使用的内容，或把同一内容误判为不同事实。
- **输入域**：输入、模型输出、工具调用/结果、接续、恢复、分支和重复读取。
- **允许例外**：真正派生的新块必须使用新身份并记录 `derivedFrom`。
- **反例**：重启后同一已提交块的身份变化，或两个 Thread 通过可变 block 共享状态。
- **依据**：AgentDevClaw ADR-0079 D11；消息块缺口调查 §5。
- **测试层级**：TLA+ 或参考模型、实现性质测试、长链路恢复。
- **状态**：`verified`（WO-14 不变正文、重复与跨线程拒绝、重开与修改隔离；WO-11 的旧状态语义已替代）。

### INV-017：Session 内只追加，Session 间独立编排

- **规则**：每个 Session 记录初始有序引用后仅追加合法贡献；后续上下文保留此前有序正文为前缀。接续可重排或省略历史块，后代仍可使用被省略块；其他代不改写旧代。Thread 块正文与身份不可变，同代不能替换或删除。
- **输入域**：生成、追加、接续、取舍重排、折叠摘要、恢复与分支。分支是另一个 Thread，不共享可变事实。
- **反例**：同一代用退役或数组改写实现 `[A,B,C] → [A,D,C]`；重开改变 head 顺序；接续失败只剩部分新序列。
- **依据**：[ADR-0002](../adr/0002-thread-owned-persistence-agentdev-030.md)、[编排契约](agentdev-030-session-arrangement.md)。
- **状态**：`verified`（TLA V8；WO-14 生成式参考模型、固定 `[A,B,C]→[A,D,C]→[B,C]`、恢复及真实进程故障；宿主实际请求由 WO-15 验收）。

### INV-018：来源关系守恒且不等于位置

- **规则**：派生块声明本 Thread 更早已提交来源，来源非空无重复；折叠块 D 可来源于 B 并位于 `[A,D,C]` 的第二位。未选入新编排不代表旧块被删除。
- **反例**：悬空、循环、跨 Thread 来源；以来源关系覆盖策略指定的顺序。
- **依据**：[ADR-0002](../adr/0002-thread-owned-persistence-agentdev-030.md)、[编排契约](agentdev-030-session-arrangement.md)。
- **状态**：`verified`（TLA V8；WO-14 悬空、跨线程、重复身份与同方案互引拒绝、派生正文来源测试）。

### INV-019：决策精确回指请求时的编排

- **规则**：请求固定 Session 与账本位置；决策可后写，但必须引用该位置。独立回放必须得到模型调用入口实收的完整有序正文，不是集合或最终回执时的视图。输入并发接纳也不能扩大已固定请求的上下文。
- **反例**：请求期间新增输入或工具结果进入自己的前缀；把 `[A,D,C]` 回放成 `[A,C,D]`；响应后取最新位置；失败编造成功交付。
- **依据**：[ADR-0002](../adr/0002-thread-owned-persistence-agentdev-030.md)、[编排契约](agentdev-030-session-arrangement.md)。
- **状态**：`verified`（WO-14 校验请求切点，WO-15 以真实 ThreadHost 捕获请求与独立回放对比，并覆盖恢复、在途输入、接续与旧代迟到）。

### INV-020：归档后门控、取消归档无旧代执行权、软删终态与失败接续不重复消费

- **规则**：`thread.archived` 收敛运行时为 stopped，之后只允许显式 `thread.unarchived` 或审计软删 `thread.deleted`；取消归档保持 stopped 与原 generation，必须经 `runtime.recovered` 产生新代才恢复 authority，旧 generation 不得复活；`thread.deleted` 是终态，之后拒绝一切事实且不可复活；`succession.failed` 保留旧 head 与完整 Inbox，可用新 `successionId` 重新申请同一候选，输入至多被消费一次。
- **风险**：归档后用本地标记双写或旧 generation 复活造成执行权漂移；软删后仍追加事实造成账本与产品视图分叉；失败接续重试重复消费输入或丢失待处理队列。
- **输入域**：归档/取消归档循环、取消归档后换代、软删及删除重放、接续失败后旧 head 消费与新 attempt 重试、快照命中/失效与重启。
- **反例**：取消归档后旧 generation 直接消费输入；删除后仍有事实追加或 `thread.unarchived` 成功；失败接续后同一 `inputId` 被二次消费或待处理输入丢失。
- **依据**：AgentDevClaw-0.3.0 `docs/plans/2026-12-29-coder-thread-owned-c1.md` §4；ADR-0002、ADR-0079 D6、D8。
- **测试层级**：TLA+（`EventProjection`、`RuntimeRecovery`、`ThreadSuccession`）、实现性质测试（`projection-properties`、`store-properties`）、固定回归与存储重启（`thread-lifecycle-contract`、`store-contract`）。
- **状态**：implemented（详见 [Thread-Owned 事件与存储契约](agentdev-030-thread-owned-event-contract.md)）。

## 6. 装配与观察

### INV-013：Composition revision 可解释

- **规则**：Runtime Composition 必须能区分包/声明版本、实际实现内容、运行时有效行为和模型可见 AX surface。
- **风险**：实现变更、行为变更和工具界面变更被压成一个无法解释的版本字段。
- **输入域**：挂载、移除、启停、热重载、失败回退和工具 schema 变化。
- **允许例外**：未影响有效行为的内部文件变化可以只记录实现身份变化。
- **依据**：ADR-0079 D7。
- **测试层级**：composition replay property。
- **状态**：verified（实现、性质与 WO-08 长链路证据见[WO-08 验收报告](agentdev-030-wo08-acceptance-report.md)）。

### INV-014：影响行为的 Hook 可关联

- **规则**：改变输入、模型请求、工具执行或恢复判断的 Hook 结果必须关联具体决策或工具调用；纯观察 Hook 不扩大核心事实账本。
- **风险**：无法解释工具为何被阻止或输入为何被改写。
- **输入域**：允许、拒绝、改写、异常和重试 Hook。
- **允许例外**：纯诊断结果可以留在短期日志。
- **依据**：ADR-0079 D7 和 plan §4.5。
- **测试层级**：Hook contract tests、composition replay。
- **状态**：verified（实现、性质与 WO-08 长链路证据见[WO-08 验收报告](agentdev-030-wo08-acceptance-report.md)）。

### INV-015：实时通道不是事实来源

- **规则**：SSE、IPC、面板和日志镜像可以丢失中间通知，但断线后必须能通过事实位置、游标或快照重新对账。
- **风险**：UI 看似正常但恢复和审计缺少最终事实。
- **输入域**：断线、重复通知、通知乱序、客户端重连和最终对账。
- **允许例外**：中间进度通知不保证逐条重放。
- **依据**：ADR-0079 D6、不变量 20。
- **测试层级**：transport fault test、reconciliation property。
- **状态**：verified（实现、性质与 WO-08 长链路证据见[WO-08 验收报告](agentdev-030-wo08-acceptance-report.md)）。

## 7. 性质覆盖矩阵

> **阶段状态**：WO-08 完成既有控制与生命周期范围；WO-14/15 按 V8 完成不可变正文、Session 只追加、代间编排及真实宿主请求与恢复闭环。WO-10/11 的全局过滤验收已被替代。真实供应商适配、物理后端和 Claw 产品层不在当前阶段。

下表的模型列只列已经检查的抽象关系，范围见[模型矩阵](../plans/2026-12-27-agentdev-030-tla-model-matrix.md)。实现证据见 [WO-14 验收报告](agentdev-030-wo14-acceptance-report.md)与 [WO-15 验收报告](agentdev-030-wo15-acceptance-report.md)；模型结果不单独证明实现。

> WO-01 最小事件契约、WO-02 可重启事件存储/快照/故障证据与 WO-03 Session succession 原子协议、重开收口、快照格式 v2 及限制见 [Thread-Owned 事件与存储契约](agentdev-030-thread-owned-event-contract.md)。WO-03 已提供 INV-002、003、009 的 Core 侧纯函数、真实账本/快照/重放（含 `successionId` Thread 内一次尝试唯一与重开后不可重用）、独立 fast-check、固定回归、竞争唯一胜者与真实子进程屏障崩溃证据，可用于 V6 场景 1、2 的局部实现证据；但仍不改变下表性质卡片状态，也不提前标记 `verified`：WO-06（Binding/branch）与 WO-08 长链路复验仍待后续工单。

> WO-04 Runtime 恢复、世代 fence 与工具三态的实现契约、快照格式 v4 与限制见 [Runtime 恢复与工具三态契约](agentdev-030-runtime-tool-contract.md)。WO-04 已提供 INV-001、003、010、011 的 Core 侧局部证据：真实可调用的 `recoverThreadRuntime` / `ThreadRuntime` / `executeToolCall` / `reconcileToolCall` / `deliverToolResult` 接口，崩溃/停机恢复生成新 generation 且保持 Thread、当前 Session、Inbox 与接续候选；完整世代隔离覆盖输入、接续、工具、停止与竞争恢复（竞争唯一胜者、迟到旧代请求 `stale_generation` 且不写账本）；工具执行、结果持久化与模型交付证据分离，`unknown` 仅能由能力方核对证据显式收敛，禁止静默重做；真实子进程屏障覆盖副作用前/执行中/生效后存结果前/存结果后交付前/交付后确认前崩溃，外部副作用计数与调用日志位于账本之外并逐项对照，另有独立 reference 与真实 store 两组 fast-check。这些证据可用于 V3 与 V6 场景 3 的 Core 侧部分，但仍不改变上表性质卡片状态，也不提前标记 `verified`：未执行 WO-08 长链路验收，未复跑 TLC（由派发方负责），未覆盖 WO-06 Binding/branch 与宿主认证/租约。

> WO-05 Feature 状态版本、Feature State View、装配四维身份、热重载回退、决策回指与行为 Hook 关联的实现契约与限制见 [Feature 状态与装配历史契约](agentdev-030-feature-composition-contract.md)。WO-05 已提供 INV-008、012、013、014 的 Core 侧局部证据：真实可调用的 `ThreadFeatureComposition` 接口（捕获/迁移恢复、候选 stage→验证提交/回退、决策记录、行为 Hook 记录）与 `ThreadEventStore` 只读投影；恢复事件携带 featureId、scope、version、source、父版本、restore reason，错误 scope / 缺来源拒绝、缺父版本/无适配器/迁移失败/无状态显式降级，接续或 Runtime 恢复换代后上下文变化自动降级为 `unproven` 且旧代写入 `stale_generation`；四维内容分别变更得到不同摘要与 revision，历史决策解析当时的 CompositionRevision 保持不变；行为 Hook 的允许/拒绝/改写/异常/重试关联具体决策或工具调用，纯观察不落事实；值快照/嵌套 detail 深拷贝冻结并按次克隆，另有独立 reference 与真实 store 两组 fast-check、重启与旧代证据。这些证据可用于 V4 与 V6 场景 4、5 的 Core 侧部分，但仍不改变上表性质卡片状态，也不提前标记 `verified`：未执行 WO-08 长链路验收，未复跑 TLC（由派发方负责），未覆盖 WO-06 Binding/branch、WO-07 官方包接入与宿主认证/租约。

> WO-06 Binding、分支隔离与游标断线对账（并覆盖程序/模型已知、外部结果与恢复核对）的实现契约、快照格式与限制见 [Binding、分支隔离与游标对账契约](agentdev-030-binding-branch-contract.md)。WO-06 已提供 INV-001、004、012、015 的 Core 侧局部证据：真实可调用的 `ThreadBindings` / `branchThread` / `ThreadCursorReconciler` 与只读投影，Binding 按 Thread 归属且 `(capability, externalId)` 防止 Session 接续后重复创建外部工作，`binding.result.received`（程序已知，可在接续冻结期记录）与 `binding.result.delivered`（模型已知，要求当前权威 head）分离，接收者/跨 Thread 路由隔离，Runtime 恢复后未收敛 Binding 派生 `unknown` 并只接受显式 `binding.reconciled` 核对证据；分支创建独立 Thread（独立 head、Inbox、Feature 状态指针、Binding、Runtime 与 authority），分支身份/不可变祖先引用/初始 head 在同一 `thread.created` 首事实原子发布，普通线程不得事后绑定谱系，源 Thread 与分支双向隔离；游标对账按最后确认位置重读权威事实，重复/乱序/丢弃通知不推进游标也不重复执行业务。固定回归、独立 reference fast-check、真实 store fast-check 与真实子进程屏障（发布前后终止、重试 duplicate、并发唯一胜者与冲突）覆盖 V5 与 V6 场景 1、6、7 的 Core 侧部分；这些证据仍不改变上表性质卡片状态，也不提前标记 `verified`：未执行 WO-08 长链路验收，未复跑 TLC（由派发方负责），未覆盖 WO-07 官方包接入与真实宿主认证/租约/跨主机游标持久化。

| 性质 | 已检查的有限模型关系 | 实现性质测试的独立判据 | 工单 / V6 场景 |
|---|---|---|---|
| INV-001 | ThreadSuccession、RuntimeRecovery、ThreadOwnedPersistence：身份保持 | 每次切换后用初始 Thread ID 回查输入与外部工作 | WO-03、04、06 / 1、3、6 |
| INV-002 | CommitBoundary、Lifecycle：正常换 head 不换代 | 比较提交前后世代、进程实例和运行资源创建记录 | WO-03 / 1 |
| INV-003 | SingleHead、SingleAuthority、Fence | 同 revision 两写者最多一个胜者，败者和迟到消息不追加消费事实 | WO-02、03、04 / 2、3 |
| INV-004 | Ownership、Isolation：分支可变记录隔离 | 交错执行与各自单独执行的可见历史按线程相等 | WO-06 / 6 |
| INV-005 | EventProjection：缓存删除不改账本 | 破坏缓存后仍与提交回执序列一致，缓存不能授权写入 | WO-01、02 / 9 |
| INV-006 | CommitBoundary、AppendOnly：候选与已提交前缀 | 在事务两侧终止，恢复只出现完整旧前缀或完整新前缀 | WO-01、02、03 / 2、9 |
| INV-007 | PrefixEquivalent：按游标重建 | 零起点、有效快照加尾部、失效快照回退与独立折叠结果相等 | WO-02 / 9 |
| INV-008 | HistoricalDecision：决策当时的版本引用 | 每个决策可沿四元关系定位，重载不改变已记录关系 | WO-05 / 5 |
| INV-009 | SingleHead、Lifecycle：未提交候选不替换 head | 失败和迟到回执后旧 Session 可读，已接纳输入守恒 | WO-03 / 2 |
| INV-010 | RecoveryBoundary、Fence、Lifecycle | 新进程按最后提交位置恢复，旧代请求对账本无影响 | WO-02、04 / 3、9 |
| INV-011 | Evidence、NoSilentRepeat、OutcomeBoundary | 外部计数、结果回执与模型请求记录三方对照 | WO-04 / 3 |
| INV-012 | ViewSource、Ownership：版本引用与视图有效性 | 按来源、scope、版本和原因核对；错误来源不能恢复成连续 | WO-05、06 / 4、6 |
| INV-013 | HistoricalDecision：有效 revision 与历史稳定 | 单独变更声明、实现、行为或 AX，按预期差异检查历史 | WO-05 / 5 |
| INV-014 | 未建模：Hook 结果需观察真实调用链 | 检查允许、拒绝、改写、异常与目标决策或调用的关联，排除纯观察 | WO-05 / 5 |
| INV-015 | 未建模：通知与游标需真实适配器 | 通知丢失、乱序和重复后按事实位置对账，不重复执行业务 | WO-06、07 / 7 |
| INV-016 | MessageBlocks V8：StableIdentity、ReplayExact | 不可变块身份与正文，重开和调用方修改不改变事实 | WO-14 / V8 |
| INV-017 | MessageBlocks V8：Arrangement | 同代只追加、换代整份替换、旧代只读且可指定历史前缀读取 | WO-14 / V8 |
| INV-018 | MessageBlocks V8：OriginAcyclic | 来源仅为本 Thread 更早已提交块，派生与新位置分别表达 | WO-14 / V8 |
| INV-019 | MessageBlocks V8：DecisionReconstructible、RequestCut | 真实模型请求固定位置与完整顺序可由独立判据回放，恢复与在途输入不污染 | WO-14、WO-15 / V8 |
| INV-020 | EventProjection：ArchivedBoundary、DeleteTerminal；RuntimeRecovery：UnarchiveBoundary、DeleteTerminal；ThreadSuccession：NoDoubleConsume、RetrySafe | 归档后只放行取消归档/软删；取消归档后旧代拒绝且有/无新代 authority 对照；删除后拒绝一切；失败重试 consumed 计数与待处理集合守恒 | 2026-12-29 增补 |

> WO-07 官方运行包接入的公共宿主装配、逐包真实接入、加载来源/重连结果与剩余限制见 [官方运行包接入契约与逐包矩阵](agentdev-030-official-package-contract.md)。WO-07 提供 Core `ThreadHost` / `assembleThreadHost` 与全部 workspace 包的 build/严格 typecheck/官方契约测试、共享生命周期 fast-check、受控并发与本地确定性替身证据，可作为 V6 场景 8 的包级实现证据；但未执行 WO-08 全场景长链路复验与 TLC 复跑，不变量卡片状态仍保持 `confirmed`，不提前标记 `verified`。

所有场景由 WO-08 在同一版本上复验。官方包的最小闭环另见 V6 场景 8。
