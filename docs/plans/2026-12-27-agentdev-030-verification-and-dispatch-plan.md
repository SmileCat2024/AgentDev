# AgentDev 0.3.0 验证与派发计划

- 日期：2026-12-27
- 适用范围：AgentDev Core、官方运行包和 AgentDev 仓库内的验证资产
- 上位决策：AgentDevClaw-0.3.0 `docs/adr/0079-thread-owned-persistence-agentdev-030.md`
- 事实基线：`docs/investigations/2026-12-27-agentdev-030-core-fact-survey.md`
- 计划状态：WO-01 至 WO-12 已实现并完成 AgentDev Core 既定范围；Feature 状态、装配历史、Binding、工具三态、消息块逻辑闭环及逻辑存储 seam 与当前文件 Adapter 物理基准已完成（见 [WO-12 验收报告](../reference/agentdev-030-wo12-acceptance-report.md)）。物理后端替换与 Feature 状态正文外置仍未决定；真实供应商适配、物理后端选择和 Claw Thread-Owned 接入仍是后续阶段。

## 1. 文档分工

- ADR-0079：架构决策、事实所有权、生命周期语义和不可悄然改变的不变量。
- Core 事实调查：当前代码、测试、包边界和已有模型能证明什么，以及不能证明什么。
- 不变量目录：将架构规则写成性质卡片，定义输入域、例外、反例和证据层级。
- 本计划：实施顺序、验证矩阵、阶段出口和派发依赖。
- Coder 工单包：一张工单一个执行单元，包含具体范围、前置事实、测试资产和退出证据。
- 行为变化登记册：跨仓库长期审计可观察行为变化；实现和验证阶段只补证据，不在此复制实现计划。

## 2. 验证原则

1. 先验证状态模型，再验证真实实现；不以接口存在替代性质成立。
2. 生成可达操作序列和故障交错，不用大量无效输入制造测试数量。
3. 保留 fast-check 的 seed、path、缩减操作序列和失败分类。
4. TLA+、实现性质测试和长链路测试使用确定性替身；真实模型和网络只做补充 smoke test。
5. 每个阶段必须验证失败、重试、崩溃、断连、重复请求和恢复，不只验证成功路径。
6. 目标契约与当前旧实现必须分开记录；当测试发现规格含糊时，停止扩展实现并登记开放问题。

## 3. 阶段和依赖

### V0：契约与模型基线

**模型基线已通过。** [运行器](../../specs/tla/README.md)执行有限模型与故障副本；配置、结果、反例和假设以[模型矩阵](2026-12-27-agentdev-030-tla-model-matrix.md)为准。[性质覆盖表](../reference/agentdev-030-invariant-catalog.md)将每条规则关联到后续工单和 V6 场景。V1 开始前先验证本机依赖：`npm ls --depth=0`、`npm run typecheck -w @agentdevjs/core`、`npm run build`。调查时缺少 Node 类型、tsup 等依赖，这三项未通过；不计入 V0 的模型结论。

#### 测试对象与转换草案

以下结构用于独立参考模型，不约束生产 API 名称、物理存储或可见字段。`position` 在同一 Thread 内比较，`generation` 表示运行代，不与 Session 序号混用。

```text
Owner      = {threadId, sessionId, generation}
Command    = {threadId, expectedPosition, key, input | succession | recovery | tool | feature}
Fact       = {threadId, position, eventId, cause, kind, payload}
Control    = {threadId, through, head, authority?, pendingIds, versionRefs, bindingRefs}
Decision   = {owner: Owner, compositionRevision, stateRefs, callRefs}
Observation = {committedPrefix, control, decisions, externalEffectCounts, receipts}
```

操作从可达状态产生：接纳输入增加待处理 ID；消费必须引用已接纳 ID；准备与校验不推进 head，提交才切换；崩溃抛弃内存，恢复从已提交前缀建立新代；工具的执行、结果持久化和交付分别取证。候选失败可以留下失败事实，但不能生效。幂等重放不得追加第二份效果；同键不同内容、旧位置和跨线程请求单列拒绝或冲突测试，返回码由公共契约明确，不由模型决定。

#### 实现测试入口与重放要求

- Core 测试拟置于 `packages/core/test/thread-owned/`，符合现有 `vitest.config.ts`。依赖就绪且工单落地后运行 `npm test -w @agentdevjs/core -- test/thread-owned`；没有发现测试不能算通过。
- 用 fast-check 的状态机命令驱动独立参考对象与真实实现。每一步按同一事实位置比较 Observation；按输入、候选和调用身份缩减，保留必要的创建、提交和故障前置步骤。合法序列与损坏输入分开生成。
- 强制固定用例覆盖模型矩阵中的每条反例，并单列两写者竞争、崩溃前后、重复恢复和快照失效。统计实际到达的分支；未到达的必测分支不能凭随机轮数放行。失败保存 seed、path、最短命令序列、调度顺序、注入点和预期/实际差异。
- 进程测试使用独立临时存储和父进程控制的提交屏障，在指定位置终止子进程，再由全新实例打开同一存储。外部效果计数器和模型请求记录留在子进程之外。不得用延时猜测提交时刻；清理子进程、假时钟、临时目录和监听器。

### V1：Thread 事实账本与单一 head

范围：

- Thread、Session、RuntimeGeneration、Authority、Input、EventEnvelope 的最小类型；
- 追加顺序、幂等键、Thread 归属和提交边界；
- 从事件前缀构造 Framework Control Projection；
- 单一 head 与单一执行权；
- 进程重启后从事实重建。

出口：INV-001、003、005、006、007、010 的 TLA+、性质测试和重启测试通过。

### V2：Session succession

范围：

- successor candidate、ready、commit、abort；
- 同一 Runtime generation 内的 head 原子推进；
- Inbox 在接续窗口内的承接；
- 候选失败隔离；
- 旧 Session 只读历史。

出口：INV-002、003、009 的三层证据通过，并能证明正常接续没有 Runtime generation 变化。

### V3：Runtime recovery 与工具三态

范围：

- Runtime crash/recover generation；
- tool accepted / execution started / execution completed / result delivered / unknown；
- 外部副作用核对接口；
- 未知状态不可静默重做。

出口：INV-010、011 的故障序列通过；每个未知状态有显式收敛或人工处置路径。

### V4：Feature state 与 Composition

范围：

- FeatureStateVersion、scope、source、parentVersion、restore reason；
- Feature State View 的版本回指；
- CompositionRevision 和四维装配身份；
- Hook 行为结果与决策/工具调用的关联；
- 热重载失败回退。

出口：INV-008、012、013、014 的回放、恢复和回指测试通过。

### V5：Binding、分支和官方包接入

范围：

- Binding 的 Thread 归属、接收者、交付和 reconciliation；
- branch 的独立 head、Inbox、状态指针、Runtime 和 authority；
- Core 官方运行包适配层；
- 每个官方包的类型、装配、状态和故障契约测试。

出口：INV-004、012、015 以及所有官方包的 build/typecheck/contract smoke 通过。

### V6：长链路验收（已完成既定范围，不覆盖消息块 Thread 化）

以下场景已由 WO-08 在同一版本上执行并在返修后复验，逐项操作序列、故障前后提交位置、权威事实、读取结果、外部观察、限制与未覆盖项见[WO-08 验收报告](../reference/agentdev-030-wo08-acceptance-report.md)；派发方本轮已全量复跑 TLC（退出码 0，六模型八对照通过），额外全仓回归由派发方负责，本节不以进程成功退出代替断言。

| 场景 | 操作与故障注入 | 必须观察到的结果 |
|---|---|---|
| 1 连续接续 | 同一 Thread 多轮决策并运行工具，连续两次接续，交接时追加输入，延后返回外部结果 | 同一 Runtime 继续，旧 Session 的模型输入及来源可回查；每个已接纳 ID 都能定位，Binding 没有重复创建 |
| 2 候选与竞争 | 相同提交位置发起竞争，分别注入构造失败、ready 后终止、提交后迟到失败和重复提交 | 旧 head 保持到提交；成功者唯一，失败候选不可消费，提交后旧 head 不再写入；恢复时核对 Inbox |
| 3 工具与换代 | 在启动后生效前、生效后存结果前、存结果后交付前、交付后确认前终止进程；连续恢复并注入旧代请求 | 旧代不能写入。无结果证据时保留 unknown，能力方未确认时不得重做；已有结果不可等同模型已收到。对照外部计数、持久回执和下一次模型请求 |
| 4 状态来源 | 捕获两个版本，接续、恢复并分别传入错误 scope、缺父版本和失败迁移 | 当前视图可回指版本及来源；缺证据不得伪装为连续，区分无状态与迁移失败 |
| 5 装配与 Hook | 变更声明、实现、行为或工具表面；成功热载后再模拟校验失败；让 Hook 改写、拒绝、抛错或只观察 | 候选不替换有效 revision，历史决策指向当时装配，影响行为的结果与对应调用关联，纯观察不制造业务事实 |
| 6 分支与外部工作 | 从同一祖先分叉，两条分支交错接纳、启动工具、恢复和变更状态版本；迟到结果送达 | 分支有独立身份、head、Inbox、状态和执行权；只有正确 Binding 接收者观察到结果，区分程序已知和模型已知 |
| 7 断线对账 | 断线期间继续追加事实，重连时重复、乱序或丢弃中间通知 | 依据最后确认的位置重新读取，最终与账本一致；重复通知不触发第二次业务执行 |
| 8 官方包 | 按 workspace 清单逐包记录版本、类型检查、构建、装配、最小调用与失败恢复；外部平台用替身 | 包级证据可逐项核对，无旧存储读取、真实凭证或 Claw UI 隐含依赖；缺脚本不作通过 |
| 9 账本与投影 | 提交前、已提交未更新投影、投影完成未回执时分别终止，随后丢弃缓存、使用滞后或损坏快照并重放同一命令 | 提交前无可见效果，提交后仅一份事实；相同位置的增量、快照加尾部与零起点投影一致；覆盖两个不同 head 的顺序敏感序列 |

出口：长链路全部通过；未通过项必须有分类和修复/决策入口，不能用重试掩盖。

### V7：消息块 Thread 化与 Session context surface

状态：AgentDev Core 逻辑阶段已完成；Claw 接入与真实供应商适配尚未开始。

范围：

- Thread 范围内稳定的 ContextBlock 身份、生产者、来源 Session、生命周期状态和 `derivedFrom` 关系；
- Session 对 ContextBlock 的有序采用关系、可见性和角色投影；
- 输入、模型输出、工具调用/结果、摘要和折叠块的逻辑事实边界；
- 接续、精简、恢复和分支中的 block 保留、替代、折叠、失效和缺失语义；
- 决策记录同时回指实际消息 surface、Feature state refs 和 CompositionRevision；
- 逻辑消息块到现有模型消息编译器的最小适配；只覆盖当前接续闭环需要的供应商形态，不把供应商 block 结构泄漏为 Core 事实模型；不设计块编辑体验或便捷共享 API。

出口：消息块身份和 Session surface 可从已提交事实确定性重建；来源关系、顺序和可见性在接续/恢复/分支后保持；缺失、乱序、跨 Thread 引用和循环来源有明确拒绝或降级语义；模型请求失败不篡改消息块事实；独立性质测试、故障测试和长链路测试通过。

V7 的 AgentDev Core 逻辑阶段已完成。它证明了消息块账本、Session surface、接续/精简/恢复/分支和编译失败不篡改事实；不等于真实供应商适配或 Claw Thread-Owned 实际接入完成。物理存储 seam 可按实际数据规模单独安排，不得用它替代 Core 逻辑契约。WO-12 已完成逻辑存储 seam 与当前文件 Adapter 物理基准（见 [WO-12 验收报告](../reference/agentdev-030-wo12-acceptance-report.md)），物理后端替换与 Feature 状态正文外置仍未决定。

## 4. 失败分类

每个失败必须归类为：

- **规格含糊**：性质边界未决定，停止实现并建立决策项；
- **模型错误**：模型越过真实前置条件或遗漏合法转换；
- **生成器越界**：操作序列不属于声明域；
- **测试夹具错误**：替身改变了真实提交、持久化或崩溃语义；
- **实现缺陷**：已确认契约被真实实现违反；
- **环境阻塞**：Java、TLC、依赖、端口或平台能力缺失，保留命令和现场证据。

## 5. 阶段验收证据

每个阶段至少保存：

- 变更的 ADR / 不变量 ID；
- 影响的包和文件；
- TLA+ 模型、配置和 TLC 版本；
- 性质测试命令、seed、path、运行次数和结果；
- 长链路测试命令和故障注入点；
- 构建、类型检查和官方包接入结果；
- 未覆盖边界和下一阶段前置条件；
- 行为变化登记册的验证证据更新。

## 6. 禁止的验收替代

- 不能用一次成功的 Agent Loop 代替 Thread / Runtime / Session 生命周期验证；
- 不能用 UI 显示或 DebugHub 快照代替事实账本；
- 不能用 `index.json`、内存 Map 或缓存状态证明单一权威；
- 不能用工具抛错证明外部副作用未发生；
- 不能用旧测试全过证明新 Core 契约成立；
- 不能用“所有包能编译”证明官方包语义接入完成；
- 不能把没有运行的 TLA+ 或长链路测试写成通过。
