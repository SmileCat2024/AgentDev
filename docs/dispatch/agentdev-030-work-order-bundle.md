# AgentDev 0.3.0 Coder 工单包

- 适用仓库：`D:\code\AgentDev-0.3.0`
- 上位契约：AgentDevClaw-0.3.0 `docs/adr/0079-thread-owned-persistence-agentdev-030.md`
- 工单状态：WO-01 至 WO-15 已完成 AgentDev Core 既定范围，WO-13 已完成 Claw 隔离 API 探针；Feature 状态、装配历史、工具三态、Binding、消息块逻辑闭环、Session 编排、逻辑存储 seam 与当时文件 Adapter 基准、以及公共契约在 Claw 宿主的隔离可调用性已有实现与验证证据（WO-13 报告：AgentDevClaw-0.3.0 `docs/reference/claw-wo13-thread-owned-api-probe-report.md`）。WO-16（JSONL 物理后端）已完成并验收（提交 `ab7a1be`）。真实供应商适配和 Claw Thread-Owned 产品接入仍未完成。
- 规则：每个工单完成后先做阶段验收，再开放依赖它的下一工单；WO-10/WO-11 已完成消息块 Core 逻辑契约与长链路，WO-12 已完成逻辑存储 seam 与物理基准，WO-13 已完成 Claw 隔离 API 探针（仅证明公共契约可从 Claw 宿主调用，不等于产品接入），WO-14/WO-15 已完成不可变消息正文、Session 编排与宿主请求闭环；WO-16 按 [JSONL 物理后端调查](../investigations/2026-12-28-agentdev-030-jsonl-physical-backend.md) 替换物理 Adapter。在真实供应商适配和 Claw Thread-Owned 产品接入完成前，不进入 Claw Thread-Owned 实际运行链路。
- 后续路线：[消息块缺口调查](../investigations/2026-12-28-agentdev-030-message-block-gap.md) → 消息块契约与验证计划；[逻辑存储与物理后端收敛计划](../plans/2026-12-28-agentdev-030-storage-seam-and-backend-plan.md) 已完成 WO-12，物理后端按 2026-12-28 裁决改为 JSONL（WO-16）；Feature 状态正文外置仍按实际证据决定

## 共用验收入口

从[性质覆盖表](../reference/agentdev-030-invariant-catalog.md)按工单找到对应的实现判据和 V6 场景。测试路径、生成与缩减、进程屏障及环境前置见[验证计划](../plans/2026-12-27-agentdev-030-verification-and-dispatch-plan.md)。WO-01 开始前先恢复并验证依赖；未通过的基线单独记录。模型结果只能作为测试输入，不能填写为实现验证通过。

| 工单 | 复跑模型或对照 | 必须新增的实现证据 |
|---|---|---|
| WO-01、WO-02 | EventProjection，特别是逆序回放 | 实际提交前缀、快照与零起点重建的差分 |
| WO-03 | ThreadSuccession、ThreadOwnedPersistence | 未就绪提交和丢输入的固定回归，以及竞争写入的唯一胜者 |
| WO-04 | RuntimeRecovery、ToolOutcome | 旧代消息不得写入；外部计数与模型可见性分别取证 |
| WO-05 | FeatureReferences | 错误来源、旧 revision、失败回退和 Hook 关联 |
| WO-06 | ThreadOwnedPersistence | 分支不改根、结果路由与断连后 Binding 对账 |
| WO-07 | 官方包适用切片；通知层不以模型替代 | 包清单逐包核销，记录实际加载来源和重连结果 |
| WO-08 | `node specs/tla/check.mjs --controls` | 同一版本上复验 V6 全场景、行为登记与包级报告 |
| WO-09 | 存储根格式契约测试 | 根代际初始化、未知代际拒绝和无标记数据根拒绝 |
| WO-10 | 消息块参考模型与契约测试 | block 身份、来源关系和 Session surface 可重建；不做编辑体验 |
| WO-11 | 消息块长链路与接续测试 | 接续、精简、恢复、分支和编译失败保持 surface 可回指 |
| WO-12 | 逻辑存储 seam 与物理基准 | 已完成；证据见 [WO-12 验收报告](../reference/agentdev-030-wo12-acceptance-report.md)（基准未证明必须改变物理后端） |
| WO-16 | 不适用（物理 Adapter） | 已完成；证据见 [WO-16 验收报告](../reference/agentdev-030-wo16-acceptance-report.md)（JSONL Adapter、并发锁释放、撕裂尾、根代际 5、基准对比） |

## WO-10：消息块逻辑契约与 Session surface

**状态**：已完成并验收，提交 `c8b4196`。

**目标**：在不泄漏供应商消息格式、也不重做已完成 Feature 状态契约的前提下，建立 Thread 范围内 ContextBlock 身份、来源关系和 Session surface 的最小逻辑接口。

**前置材料**：消息块缺口调查、ADR-0002 D11、INV-016 至 INV-019、现有 `Message` / `Context` / Thread event contract。

**范围**：

- ContextBlock 与 SessionContextSurface 的最小类型和生命周期；
- block 身份、Thread/Session/producer 归属、状态和 `derivedFrom`；
- surface 顺序、可见性和 role projection；
- 缺失、跨 Thread、乱序和来源循环的拒绝语义；
- 决策记录对 surface 的引用；
- 逻辑契约与现有 Message/Context 编译适配的 seam。

**不在范围内**：

- Feature 状态版本重做；
- SQLite/JSONL/数据库替换；
- 供应商特有 block 直接进入 Core 类型；
- 旧 Session 数据迁移；
- Session 块编辑、重排、拖拽等开发体验；
- 面向 Feature 作者的便捷共享消息块 API；
- Claw 产品层接入。

**必须验证**：

- 同一事实前缀可重建相同 block registry 和 Session surface；
- 摘要、折叠、替代生成新 block 并保留 `derivedFrom`；
- 跨 Thread 引用、循环来源、乱序 surface 和未知 block 明确拒绝；
- 重启、接续、分支不改变已提交 block 身份；
- LLM 编译失败不改变 Thread block 事实；
- 现有 Feature 状态测试继续通过且不新增 Feature 版本字段。

**退出证据**：INV-016 至 INV-019 的契约测试、性质测试、故障测试和未覆盖边界；更新 BC-009，但不得把消息块状态标为 verified，除非实现和长链路证据齐全。

## WO-11：消息块与接续/精简/恢复/分支长链路

**状态**：已完成并验收，测试与文档已纳入 WO-11 阶段提交。

**目标**：只验证消息块逻辑在 Session 接续、精简/摘要、Runtime 恢复、分支和模型编译失败时保持可回指；不扩展到块编辑体验或便捷共享 API。

**必须验证**：

- 同一 Thread 连续接续后旧 surface 只读、新 surface 明确；
- 摘要和工具折叠的来源关系完整；
- Runtime 重启后 surface、顺序和可见性可重建；
- 分支只共享不可变祖先 block，不共享可变 surface；
- 供应商编译失败保留逻辑 block 事实；
- 旧/缺失/跨 Thread block 引用按契约拒绝或降级。

**退出证据**：V7 全部场景、独立参考模型、进程级故障测试和行为变化登记 BC-009。

## WO-12：逻辑存储 seam 与物理后端基准

**状态**：已完成并验收；逻辑存储 seam 与当前文件 Adapter 已解耦，物理基准与未覆盖边界见[WO-12 验收报告](../reference/agentdev-030-wo12-acceptance-report.md)。物理后端替换与 Feature 状态正文外置仍未决定。

**目标**：将逻辑 Thread Store 与当前文件 Adapter 解耦，并基于真实数据规模决定是否需要后端替换或 Feature 状态正文外置。

**约束**：不提前新增 `stateRef`、`stateDigest` 或通用迁移框架；不改变已确认的消息块、Feature 状态和生命周期语义。

## WO-16：JSONL 物理后端替换（照 DeepSeek Harness 做法）

**状态**：已完成并验收，提交 `ab7a1be`；证据与边界见 [WO-16 验收报告](../reference/agentdev-030-wo16-acceptance-report.md)。

**目标**：把 Thread 物理存储从“每条事实一个文件”替换为每 Thread 一个仅追加 `events.jsonl` 日志；持久化做法沿用 DeepSeek Harness `session-persistence-jsonl`（见[JSONL 物理后端调查](../investigations/2026-12-28-agentdev-030-jsonl-physical-backend.md)）。逻辑事实契约、`ThreadStoreAdapter` 五个语义操作、消息块/Session 编排、Feature 状态与 Runtime 语义不变。

**前置材料**：`docs/investigations/2026-12-28-agentdev-030-jsonl-physical-backend.md`、ADR-0002、`docs/plans/2026-12-28-agentdev-030-storage-seam-and-backend-plan.md`、WO-12 验收报告。

**范围**：

- 物理布局：`<rootDir>/storage-root.json`（`formatGeneration = 5`）、`<rootDir>/threads/thread-<sha256(threadId)>/events.jsonl`（每行一条 `JSON.stringify(fact) + "\n"`，`position` 升序，无 header 行）、`projection.json`（独立快照缓存）。不再存在 `events/<position>.json` 或每事实文件；临时文件只在原子物化/快照替换时短暂存在。
- 用 `JsonlThreadStoreAdapter` / `openJsonlThreadStore` 替换 `FileThreadStoreAdapter` / `openFileThreadStore`，同步更新仓库内调用方、测试夹具与 AgentDevClaw 隔离探针 `scripts/probes/thread-owned-claw-probe.mjs`。
- 首次物化：惰性创建；临时文件写入并 `fsync`，不覆盖地原子发布（沿用已验收的硬链接/原子发布思路），清理临时文件并同步目录；并发物化竞争失败方返回 `false` 走逻辑层重读。
- 常规追加：写锁内以追加模式打开，记录追加前字节长度，写完整行并 `fsync`；写/同步失败时截断回追加前长度并 `fsync` 后抛错。追加前在锁内核对日志尾：目标 position 已占用或不衔接则返回 `false`。
- 跨进程写锁：每 Thread 一个内核持有的独占锁，无过期，持有进程退出或崩溃后立即释放，读者不参与。Windows 用 Node 内置 `net` 的命名管道（`\\.\pipe\agentdev-thread-lock-<哈希>`），Linux 用 abstract Unix socket（`\0agentdev-thread-lock-<哈希>`）；锁名由规范化日志路径哈希派生。锁只覆盖单次 append 临界区（含首次物化与尾部修复），因为 Adapter 无 `close()` 且同进程存在多个 store 实例。锁忙时短暂退避重试，不设过期抢占；其他平台不得退化为崩溃后残留的目录锁，需显式处理或报告阻塞。
- 读取：文件不存在返回空数组；末尾没有换行符的残片视为未提交的 torn tail 并忽略；写路径取得锁后先截断 torn tail 再追加。完整行 JSON 非法、字段非法、position 不连续、跨 Thread 等仍按现有严格契约报 `corrupted_ledger`。不引入 DSH 的 `turn/end` 恢复容错。
- 根标记 `formatGeneration` 升为 5；旧代际 4、未知代际、非法标记、无标记非空根仍拒绝且不改写；不写迁移。
- 测试支撑：`file-store-test-support.ts` 改为 JSONL 语义（重写/删除第 N 行、追加半行残片、截断尾部、数行数、读原始字节、根标记与快照操作）；既有测试文件中直接依赖文件名的断言改成语义断言，不得删除或弱化缺号/重复键/跨线程/附加字段/坏 JSON/快照失效等断言。守卫白名单与禁用模式同步更新（只允许新 Adapter 与新测试支撑知道 `events.jsonl`）。
- 基准脚本 `scripts/benchmark-thread-owned-store.ts` 的造数改为直接写合法 JSONL 行，复跑并记录文件数与耗时对比。

**明确不做**：不引入 zstd、格式迁移链、实时批处理/显式 flush 屏障、SQLite、header 行；不改逻辑层、事件 envelope、消息块、Feature 状态正文内嵌方式、Runtime generation、Claw 产品接入；不新增 `stateRef`/`stateDigest`。

**必须验证**：

- 既有受控 Thread-Owned 全量回归通过（含多进程并发测试）；Core typecheck、build；官方包测试按既有入口通过；Claw 探针通过。
- 同一 Thread 多写者（进程/worker）并发提交：只有一个位置胜者，最终日志行完整合法、position 连续无交错；持有锁的进程被杀后另一进程可立即取得锁并继续追加。
- 撕裂尾：无换行残片读取时忽略、下一次追加前截断修复；完整损坏行仍报 `corrupted_ledger`。
- 首次物化不覆盖已有日志；追加失败回滚不留下半行。
- 根代际 5 的初始化与拒绝规则；旧代际 4 根拒绝且不改写。
- 基准对比：同规模事实下文件数由 N+2 降到常数（每 Thread 日志 + 快照）；记录新耗时，明确逻辑层全量读前缀仍是 O(N)。

**退出证据**：新增/修改测试文件与逐项通过结果、并发与崩溃锁释放测试证据、根代际测试、基准前后对比、Claw 探针结果、未覆盖边界（含锁实现的平台边界）。

## WO-17：ThreadHost 观测接口与通知通道（O1）

**状态**：已完成并验收，提交 `62d1672`；证据见 [WO-17 验收报告](../reference/agentdev-030-wo17-acceptance-report.md)。计划：[ThreadHost 观测面对标计划](../plans/2026-12-28-agentdev-030-thread-observation-alignment-plan.md) §3、§4.1、§4.3、§6 O1。

**目标**：给 `ThreadHostOptions` 加 `observer`（`onNotification` / `onSessionEvent` / `onExecutionStatus` + `scope`），实现 O1 的通知与执行状态通道。

**前置材料**：计划 §3–§4、[观测面对标缺口调查](../investigations/2026-12-28-agentdev-030-thread-observation-gap.md)、旧 `notification.ts` / `execution-status.ts` / `agent.ts` / `react-loop.ts`。

**范围**：`ThreadHostObserver` / `ThreadHostObservationScope` 类型与 `ThreadHostOptions.observer`；`runInput` 的 `runWithNotificationScope` + 旧口径节流；`withObservedModelRequest` 包 `llm.chat`；`call.start` / `call.finish` / `tool.start` / `tool.complete` 通知；`ExecutionStatus` 实例、`onExecutionStatus`、`readExecutionStatus()`。只做 O1，不做 session events、outcome 字段、usage、Hook 补齐与查询口其它两项。

**必须验证**：假 LLM 发出的 `llm.char_count` / `llm.complete` / `llm.retry` 进入 observer；执行状态阶段迁移快照；observer 抛错不影响本轮；多 host 隔离；dispose 后不再回调；受控 thread-owned 回归、Core typecheck/build。

**退出证据**：测试与通过结果、公开导出与类型变化、未覆盖边界。

## WO-18：ThreadHost 会话事件、outcome 与 usage（O2）

**状态**：已完成并验收，提交 `6cae0a8`；证据见 [WO-18 验收报告](../reference/agentdev-030-wo18-acceptance-report.md)。计划 §4.2、§4.4、§6 O2。

**目标**：`onSessionEvent` 发出与旧 `SessionEvent` 同形的 turn/item 事件；补齐 `ThreadHostCallOutcome` 的对齐字段（`model`、`pendingWakeups`、`source`、`sourceRef`、`consumedSourceRefs`、`interruptedBy`）；记录 `UsageStats` 并提供 `getUsage()` / `getLastCallOutcome()`。

**必须验证**：成功、失败、取消、挂起四终态；`turn.completed.usage` 与 `getUsage().toSnapshot()` 一致；`turn` 号在 Session 切换后重置；`source` / `sourceRef` 透传；不发 `thread.started`。

**退出证据**：测试与通过结果、字段对照表。

## WO-19：ThreadHost Hook 补齐（O3）

**状态**：已完成并验收，提交 `83931f1`；证据见 [WO-19 验收报告](../reference/agentdev-030-wo19-acceptance-report.md)。计划 §4.5、§6 O3。

**目标**：补 `PreCallStart`（准入 guard，拒绝时返回 `rejected / admission_denied` 且不消费输入）与 `TurnInterrupted`（`signal` abort 时派发）；逐字段核对现有 Hook 上下文与旧 Agent 的差异。

**必须验证**：`PreCallStart` 拒绝时输入保持 pending、可用 `runInput(inputId)` 选择其它输入；`TurnInterrupted` 在 abort 时派发；其余 Hook 字段回归。

**退出证据**：测试与通过结果、字段对照差异清单。

## WO-20：ThreadHost 观测面对等性验证（O4）

**状态**：已完成并验收，提交 `ad2b02c`；证据见 [WO-20 验收报告](../reference/agentdev-030-wo20-acceptance-report.md)。计划 §7。

**目标**：对等性 harness：同一确定性场景脚本分别驱动旧 Agent 与 ThreadHost，归一化后比较可观察事件序列与关键字段；覆盖计划 §7 的九个场景；补行为变化登记册与缺口调查状态。

**退出证据**：逐场景对照结果与差异说明、回归结果、文档更新。

## WO-21：ThreadHost 宿主兼容补齐（PH 装配前置）

**状态**：已完成并验收；证据见 [WO-21 验收报告](../reference/agentdev-030-wo21-acceptance-report.md)。来源：Claw 侧 M6（`programming-helper` 完整接入）调查发现的三处宿主能力缺口；旧 Agent 有对应行为，属于框架补义务，不改变 Thread 语义。

**目标**：让 `ThreadHost` 具备旧 `Agent` 已被产品 Feature 依赖的宿主能力：系统提示词模板解析（含占位符与 Feature 注册的数据源）、面向 Feature 的 facade 兼容方法、以及运行中打断当前轮。

**范围**：

1. `ThreadHostOptions.systemMessage` 接受 `TemplateSource`（`string`、`{ file }`、数据源/条件模板、`TemplateComposer`），新增 `ThreadHostOptions.systemContext?: PlaceholderContext`；`ensureBaseContext` 在提交基座 system 块之前按当前 `dataSourceRegistry`（Feature `onInitiate` 已注册的数据源，如 `skills`）和 `systemContext` 渲染，与旧 `TemplateResolver.resolve()` 同语义（`TemplateComposer.render` / `TemplateLoader` + `PlaceholderResolver.resolve`）。渲染失败按 `context_compile_failed` 报错，不写任何事实。`systemContext` 按对象引用在渲染时读取当前值（不深拷贝；调用方可在模型切换时更新占位符）。渲染结果沿用现有 `base:0:<hash>` 块身份：内容相同不重复落块，内容变化成为新块。
2. `ThreadHostAgentFacade` 补：`getContext()`（返回宿主当前 `Context`，同旧 `Agent.getContext()`）、`get llm()`（返回宿主当前 `LLMClient`，同旧 `Agent.llm`，供 `context-guard` 的 `llm.chat` 观察包装）、`get _callIndex()`（旧语义：初始 `-1`，首个 call 从 `0` 开始并在该 call 内保持，每个新 call 递增，结束后保留最近值；跨 Session 新 host 重新从 `-1` 开始）、`interrupt(cause?: string): boolean`（见下）。
3. `ThreadHost.interrupt(cause?: string): boolean` 与 `ThreadHost.getLLM()`：创建/持有的当前轮 `AbortController` 与 `options.signal` 合并使用；`interrupt()` 在轮进行中时中止当前轮并返回 `true`，空闲时无操作返回 `false`。取消终态与 `AbortSignal` 取消一致（`status: 'cancelled'`），中止后不再发起新的模型/工具调用；`TurnInterrupted` 的 `cause` 取传入 cause（缺省 `null`）；outcome 在 cause 非空时带 `interruptedBy: cause`（WO-18 已声明的字段开始产生）。`run()/runInput()` 结束时清理控制器，后续新轮不受上次中断影响。
4. 不改账本、事件契约、TLA+ 模型、旧 `Agent` 运行路径；不改 Claw 仓库；不提交代码。

**必须验证**：

- 模板：`TemplateComposer` 含 `{ file }` + 数据源（测试 Feature 在 `onInitiate` 用 `ctx.dataSourceRegistry.register`）+ 占位符能渲染进 system 块；`{ file }` 与字符串模板；渲染失败无事实；再装配相同内容不重复块、内容变化新块。
- facade：`_callIndex` 跨两轮取值（0 → 1，新 host 从 0 重新开始）；`llm` 与 options 传入同一实例；`getContext()` 返回当前上下文。
- 中断：脚本 LLM 等待期间调用 `interrupt('context_guard')` → `cancelled`、`TurnInterrupted` 恰好一次且 `cause='context_guard'`、outcome `interruptedBy='context_guard'`、后续无模型/工具调用；无 cause 的中断 `TurnInterrupted.cause=null` 且无 `interruptedBy`；空闲 `interrupt()` 返回 false 不写事实；中断后再跑下一轮正常。
- 回归：wo17–wo20 观测对等测试、既有 host/ledger 契约测试不退化。

**退出证据**：新增定向测试及结果、`THREAD_OWNED_MAX_WORKERS=4 npm run test:thread-owned:controlled`、`npm run typecheck -w @agentdevjs/core`、`npm run build -w @agentdevjs/core` 的实际结果与未验证项。

## WO-22：ThreadHost 接续/分支所需公开接口补齐

**状态**：已完成并验收；实现提交见 git log `feat(core): expose previewSystemMessage and hash helpers (WO-22)`。来源：Claw 0.3.0 审计（system prompt 接续后错序/重复、分支内容基线、Feature 状态恢复）。

**目标**：为 Claw 侧在不绕过 Core 契约的前提下修复接续系统提示词顺序与分支初始化，补齐少量只读/纯函数公开导出；不改事件契约、不动旧 Agent 路径。

**范围**：

1. 公开 `ThreadHost.previewSystemMessage(): Promise<string>`（复用现有私有 `renderSystemMessage`）：按当前 `dataSourceRegistry` 与 `systemContext` 渲染系统提示词并返回，不写任何事实、不提交块；无 `systemMessage` 时返回 `''`；渲染失败抛 `ThreadHostError('context_compile_failed', …, { stage: 'system-prompt' })`。用于接续/分支装配方在生成 `SuccessionArrangementPlan` 或预置 base 块前得到当次渲染结果。
2. 从 `@agentdevjs/core` 公共入口导出纯函数 `stableStringify(value)` 与 `sha256Prefixed(value)`（当前在 `official.ts` 内导出但未进公共 barrel）：保证与 `ThreadHost` 内部 `base:<i>:<sha256 前 16 位>` 块身份算法一致；只需加 barrel 导出与类型声明，不改实现。
3. 不改旧 `Agent`、不新增事件类型、不改账本/恢复/Feature 状态语义；不改 Claw 仓库；不提交。

**必须验证**：`previewSystemMessage()` 在装配后（含 Feature `onInitiate` 注册的数据源与 `systemContext`）返回与首次基座渲染一致的字符串；对相同 `{role:'system', content}` 用导出的 `stableStringify`/`sha256Prefixed` 计算出的 `base:0:<16hex>` 与 `ThreadHost` 实际提交的 system 块 blockId 相同；无 systemMessage 返回空串；渲染失败错误形状；既有 thread-owned 受控测试、typecheck、build 不退化。

**退出证据**：定向测试结果、受控回归、typecheck、build 实际结果与改动文件。

## WO-23：ThreadHost 宿主注入的用户交互通道（UserInputFeature）

**状态**：已完成并验收；实现见后续提交（WO-23 host requestUserInput + ThreadHost 默认拒绝 handler）。来源：M8 产品交互补齐。

**目标**：让 `UserInputFeature` 在不连接 ViewerWorker/DebugHub 的 ThreadHost 宿主中也能向宿主请求用户输入；兼容旧路径（DebugHub）不变。

**范围**：

1. `FeatureInitContext` 新增可选 `requestUserInput?: (request: UserInputRequest, timeout?: number) => Promise<UserInputResponse>`；旧 `Agent` 的 FeatureInitContext 可不提供（缺省 undefined，行为不变）。
2. `ThreadHostOptions` 新增可选 `requestUserInput`（同签名）；`ThreadHost.initSingleFeature` 把该函数（不存在时 undefined）传入 FeatureInitContext；不写事实、不影响账本。`ThreadHostCalendar` 等无需改动。
3. `UserInputFeature`：`onInitiate` 保存 `ctx.requestUserInput`；`requestUserInputEvent` 若已注入 handler 则直接调用 handler(request 含 initialValue 默认逻辑, timeout ?? defaultTimeout)，不检查 DebugHub 注册/能力；未注入时保持现有 DebugHub 路径与原错误文本。onDestroy 清理同前。
4. 不改事件契约/账本、不改旧 Agent 的 withViewer 行为；不改 Claw 仓库；不提交。

**必须验证**：定向测试（ThreadHost 注入 handler 后 `ask_user_choice`/`getUserInput` 等工具能拿到返回的 text/choices；未注入时仍报原 DebugHub 未连接错误/旧路径行为不变；handler 抛错映射为工具失败；超时/取消）；旧 user-input 测试、thread-owned 受控回归、typecheck、build。

**退出证据**：测试结果、改动文件、未验证项。

## WO-01：建立 Core 事实模型和事件边界

**目标**：在不改旧运行路径的前提下，建立 0.3.0 新内核的最小类型和模块边界。

**前置材料**：

- `docs/investigations/2026-12-27-agentdev-030-core-fact-survey.md`
- `docs/reference/agentdev-030-invariant-catalog.md` INV-001、003、005、006、007
- [模型矩阵](../plans/2026-12-27-agentdev-030-tla-model-matrix.md)：先读 EventProjection 的已提交前缀和 ThreadSuccession 的输入守恒，再读联合模型的所有权边界。
- [验证计划](../plans/2026-12-27-agentdev-030-verification-and-dispatch-plan.md) V0 的测试对象草案；类型草案不是已发布 API。

**范围**：

- Thread、Session、RuntimeGeneration、Authority、EventEnvelope、InputReceipt 的类型；
- 事件事实与 Framework Control Projection 的接口；
- 明确提交边界、事件顺序、幂等键和 Thread 归属；
- 不让旧 SessionStore 或旧 WorkThread 直接承担新事实账本职责；
- 包导出只暴露新契约需要的最小面。

**必须验证**：

- 类型检查；
- 缺 Thread 和越序提交拒绝；重复幂等键不得制造第二份事实，同键不同内容单列冲突测试；
- 从相同事件前缀重建相同投影；
- 旧内存状态和投影不能绕过事件写入成为事实。

**退出证据**：代码路径、性质测试、命令结果和未覆盖边界。

## WO-02：实现 Thread event store 与控制投影

**目标**：把 WO-01 的接口落成可重启、可回放的事实存储。

**前置**：WO-01 阶段验收通过。

**范围**：

- append-only event journal 或等价不可变事实层；
- per-thread 提交序列和幂等；
- projection replay、snapshot 边界和从零重建；
- 进程重启后只从已提交事实恢复；
- 不把旧 JSON index 直接升级成权威真相。

**必须验证**：

- fast-check 生成追加、重复、重启、投影失效和快照命中/失效序列；
- 崩溃发生在写入前、写入后和投影前的结果分类；
- 同一事实前缀的投影差分一致。

**退出证据**：INV-005、006、007、010 的性质测试和故障测试报告。

## WO-03：实现 Session succession 原子协议

**目标**：同一 Thread、同一 Runtime generation 内完成候选 Session 的构造、校验、提交或失败收口。

**前置**：WO-02 阶段验收通过。

**范围**：

- succession requested / candidate ready / head advanced / failed；
- 提交前旧 head 唯一有效；
- 提交成功后旧 Session 只读、新 Session 承接 Inbox；
- 接续不创建 Runtime generation；
- 候选失败不污染旧 head；
- 交接期间输入保留在 Thread Inbox。

**必须验证**：

- TLA+ 模型与实现状态序列对照；
- 重复提交、延迟失败、提交前崩溃和新输入交错；
- 多次连续接续仍只有一个 head。

**退出证据**：INV-002、003、009 通过，行为变化 BC-002/BC-003 的验证证据可回指。

## WO-04：实现 Runtime recovery 与工具三态

**目标**：把 Runtime generation 恢复和工具 unknown 语义落成 Core 契约。

**前置**：WO-03 阶段验收通过。

**范围**：

- crash/recover 生成新的 Runtime generation，保持 Thread 和当前 Session；
- tool execution、delivery、unknown 的状态和提交事件；
- 外部副作用核对/幂等适配接口；
- unknown 不自动变成成功、失败或安全重做。

**必须验证**：

- 受控工具在副作用前、执行中、结果提交前、交付前崩溃；
- 重启恢复后的核对和显式收敛；
- 同一工具调用的重复恢复不会静默制造第二次副作用。

**退出证据**：INV-010、011 通过，BC-005 有测试和结果。

## WO-05：实现 FeatureStateVersion 与 CompositionRevision

**目标**：建立 Feature 业务状态和 Agent 装配历史的 Core 关系契约。

**前置**：WO-04 阶段验收通过。

**范围**：

- FeatureStateVersion 的 featureId、scope、version、source、parent、restore reason；
- Feature State View 的版本回指；
- CompositionRevision 的包版本、实现身份、有效行为身份、AX surface；
- 影响行为的 Hook 结果与决策/工具调用关联；
- 热重载候选、验证、提交和回退。

**必须验证**：

- 不同 scope 的状态不会互相冒充；
- 无状态迁移证据时显式降级；
- 热重载失败不会把候选装配投影为有效装配；
- 历史模型决策可恢复其 CompositionRevision。

**退出证据**：INV-008、012、013、014 通过，BC-006/BC-007 可更新验证证据。

## WO-06：实现 Binding 与 branch isolation

**目标**：让外部工作跨 Session 接续保持 Thread 归属，让真正分叉的工作完全隔离。

**前置**：WO-05 阶段验收通过。

**范围**：

- Binding 的 Thread 归属、capability、外部 ID、接收者、交付和核对引用；
- Session 接续不重复创建外部工作；
- Runtime 恢复触发核对；
- branch 创建独立 Thread、head、Inbox、状态指针、Runtime 和 authority；
- 共享内容仅限不可变祖先。

**必须验证**：

- 多 Thread 交错输入和工具执行；
- 外部结果在接续前后分别验证“程序已知”和“模型已知”；
- 分支之间的消息、状态和执行权隔离。

**退出证据**：INV-001、004、012 通过，BC-004 有长链路证据。

## WO-07：接入官方运行包

**目标**：逐包完成 Core 新契约接入，不依赖旧 Session / WorkThread 内部字段。

**前置**：WO-06 阶段验收通过；Core 新公共契约稳定。

**范围**：

- Core、LLM、Viewer、MCP；
- shell、websearch、visual、memory、image/audio、bot 和其他官方 Feature 包；
- 每个包的声明、装配、状态恢复和错误边界；
- 需要外部平台的能力使用确定性宿主替身。

**必须验证**：

- 每包 build/typecheck；
- 最小装配 contract test；
- 关键状态和生命周期 property test；
- 不把真实账号、真实网络或 Claw UI 作为必要依赖。

**退出证据**：全部官方 workspace 可构建、可装配、契约测试通过，剩余外部能力限制有明确记录。

## WO-08：长链路验收与文档收口

**目标**：用偏端到端的故障场景验收完整 AgentDev，不接 Claw 产品层。

**前置**：WO-07 阶段验收通过。

**范围**：

- 多 Session、succession、Runtime crash/recovery、工具 unknown、Feature restore、Composition rollback、Binding、branch、断线对账；
- 事件账本、投影和 Feature State View 的回指；
- 所有行为变化登记册条目补齐实现状态、验证证据和提交引用；
- 记录未覆盖边界和后续 Claw 接入前置条件。

**退出证据**：

- 长链路测试报告；
- build、typecheck、workspace contract test 报告；
- TLA+ 模型最终结果；
- 行为变化登记册 BC-001 至 BC-008 的证据状态；
- 阶段验收结论，明确哪些是 verified、哪些仍 blocked。

## 派发纪律

- WO-01 至 WO-06 必须串行；它们共享 Core 事实模型和持久化边界。
- WO-07 可以按包拆成多个子工单，但每包都必须使用同一 Core 契约，不得各自发明 Session/Thread 语义。
- WO-08 只在所有官方包契约完成后派发。
- Coder 不负责决定未记录的业务语义；遇到规格含糊必须留在工单结果中，由主代理更新调查、性质卡片或 ADR 后再继续。
- 不以“测试数量增加”“接口已导出”或“单次 smoke 成功”作为工单完成标准。
