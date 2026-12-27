# AgentDev 0.3.0 长链路验收与文档收口报告（WO-08）

- 日期：2026-12-27
- 基线：`ff79cab`（WO-07 完成提交）
- 状态：WO-08 已执行；V6 九组长链路、逐包 build/严格 typecheck/契约测试与受控并发已通过；TLC 复跑与额外全仓回归由派发方负责，本轮未把它们写成通过
- 范围：`packages/core/src/core/thread-owned/` 公共宿主必要修正、`packages/core/test/thread-owned/` 长链路与故障资产、`scripts/verify-wo08-long-chain.mjs` 可重复入口、文档收口
- 依据：本仓库 [ADR-0002](../adr/0002-thread-owned-persistence-agentdev-030.md)；AgentDevClaw-0.3.0 `docs/adr/0079-thread-owned-persistence-agentdev-030.md`；[验证与派发计划](../plans/2026-12-27-agentdev-030-verification-and-dispatch-plan.md) V6；[不变量目录](agentdev-030-invariant-catalog.md)；[行为变化登记册](agentdev-030-behavior-change-register.md)；[WO-08 工单](../dispatch/agentdev-030-work-order-bundle.md)
- 提交：`f2a45e6`（实现、测试与验证入口）；本文档随后单独提交

## 1. 结论摘要

- **V6 九组长链路全部通过**（`9/9`）：
  - 进程内场景（真实 `ThreadHost` / `ThreadEventStore` / 真实临时落盘 / 外部替身）：V6-1、V6-4、V6-5、V6-6、V6-7、V6-8；
  - 真实子进程故障场景（父子控制行屏障、真实进程终止、账本外效果与模型请求见证）：V6-2、V6-3、V6-9。
- **逐包复验通过**：19/19 构建、19/19 严格类型检查、19/19 官方契约测试通过（含加载来源核销与官方包共享生命周期 fast-check）。
- **受控并发通过**：`THREAD_OWNED_MAX_WORKERS=2` 运行全部 `test/thread-owned` 共 21 个测试文件、93 项测试通过；不修改超时、不跳过用例。另记录：4 worker 复跑一次 93/93 通过（24s），首轮 4 worker 曾出现 92/93（`feature-composition-store-properties` 单文件触达既有 60s 上限）——按[测试并发与 fsync 争用调查](../investigations/2026-12-27-agentdev-030-test-fsync-concurrency.md)归类为本机并行 fsync 环境争用，未观测到行为断言失败；WO-08 验收入口默认采用 2 worker 以稳定复现，仍可由环境变量覆盖。
- **行为变化 BC-001 至 BC-008** 均已有实现、性质/故障测试、逐包与 V6 长链路证据，状态更新为 `verified`（逐条见第 6 节）。
- **15 条不变量** 均已补齐实现契约、固定/性质测试与 V6 长链路证据，状态更新为 `verified`（INV-014、INV-015 按契约与长链路判定；模型覆盖列沿用 V0 模型矩阵，见第 5 节）。
- **本轮发现并修复两处真实缺陷**（见第 4 节），均有固定回归。
- **未在本轮执行**：TLC 复跑（由派发方负责；模型矩阵 V0 结果与输入标识未变）、除 WO-08 验收与逐包契约外的额外全仓回归（由派发方负责）。原始限制与未覆盖边界见第 8 节。

## 2. 可重复入口

```bash
# 汇总入口：逐包 build/严格 typecheck/官方契约测试 + 受控并发（含 V6-1..V6-9）+ JSON 汇总
node scripts/verify-wo08-long-chain.mjs --report=.agentdev/temp/wo08-long-chain-report.json
npm run verify:wo08-long-chain

# 只复跑 V6 长链路（受控并发脚本也支持 --report）
THREAD_OWNED_MAX_WORKERS=2 node scripts/test-thread-owned-controlled.mjs --report=.agentdev/temp/wo08-thread-owned-report.json
npm run test:thread-owned:controlled -- --report=.agentdev/temp/wo08-thread-owned-report.json

# 单独复跑进程内 / 真实子进程场景
npm test -w @agentdevjs/core -- test/thread-owned/wo08-long-chain.test.ts --maxWorkers=1
npm test -w @agentdevjs/core -- test/thread-owned/wo08-long-chain-process.test.ts --maxWorkers=1

# 逐包复验（WO-07 入口；WO-08 汇总脚本已串联）
node scripts/verify-official-packages.mjs --report=.agentdev/temp/wo08-official-packages-report.json
```

`verify-wo08-long-chain.mjs` 在任一包构建/类型检查/契约测试失败、任一 V6 场景缺失或未通过、或受控并发失败时以非零退出码结束；汇总 JSON 包含 `scenarios.V6-1..V6-9`、`officialPackages` 逐包摘要、`controlledConcurrency` 与 `summary.ok`。脚本清除 Claw/AgentDevClaw 注入的环境变量与真实凭证，避免静默依赖产品进程、UI、端口或账号。

## 3. 九组长链路逐项证据

所有测试使用真实 `ThreadHost` / `ThreadEventStore`（真实临时目录落盘）、真实子进程屏障（V6-2/3/9）与确定性模型/外部平台替身；模型请求、工具交付与状态回指均分别取证，不把模型结果当作实现验证。

| 场景 | 测试与资产 | 使用的真实部件与替身 | 实际观察结果 |
|---|---|---|---|
| V6-1 连续接续 | `packages/core/test/thread-owned/wo08-long-chain.test.ts`：`V6-1 连续接续保持同一 Runtime 与 Thread，交接输入可消费、外部结果延后交付且 Binding 不重复` | 真实 `ThreadHost`、`ThreadEventStore`、`ThreadRuntime`、`ThreadBindings`；`RecordingLLM` 捕获每次模型请求；每次接续为新 Session 重新装配 Host | 同 Thread 两次接续（s0→s1→s2），`runtimeGeneration` 始终为 1 且无 `runtime.recovered`；交接冻结期旧 head 拒绝决策/交付、`input.accepted` 进入 Inbox、Binding 结果先进入程序已知；新 head 通过 `adoptPendingInput` 补齐正文并按序消费；旧 Session 的模型输入/请求可在旧宿主与 `RecordingLLM` 记录回查，决策与状态版本 `source` 指向对应 Session/generation；每个已接纳 ID 可派生回执并定位消费 Session；同一外部身份重复建 Binding 分别返回 `binding_external_conflict` / `binding_conflict`，账本仅 1 条 `binding.created`；外部结果延后两代后在 s2 显式交付并置 `modelKnowsResult`。 |
| V6-2 候选与竞争 | `wo08-long-chain-process.test.ts`：`V6-2 候选失败隔离、ready 后进程终止收口 Inbox、竞争唯一胜者与迟到回执拒绝` | 真实 store + 真实子进程（`fixtures/commit-worker.ts` after-publish 屏障、`fixtures/succession-worker.ts` before-publish 门控）；真实 `ThreadHost` 消费 Inbox | 候选构造/准备后失败：旧 head 保持、失败候选不可消费、迟到 ready 返回 `succession_not_active`；ready 已发布但进程终止后重开：旧 head 保持、候选 `ready`、旧 head 被冻结，`settleSuccessionAfterReopen` 收口后旧 head 恢复权威并消费保留的 Inbox 输入；3 个真实进程同位置竞争头推进：恰好 1 committed、2 `out_of_order`，单一 head/历史严格递增、磁盘事件文件 1..N 连续；同请求重放 `duplicate`、提交后迟到 `succession.failed` 返回 `succession_not_active`、旧 head 再写入被拒。 |
| V6-3 工具与换代 | `wo08-long-chain-process.test.ts`：`V6-3 宿主工具在四个故障窗口终止后恢复换代：外部计数、工具三态与下一次模型请求分别取证`（含交付被拒回归） | 真实子进程运行真实 `ThreadHost`（`fixtures/wo08-host-worker.ts`）；外部效果文件与调用日志位于账本之外；模型请求逐条落盘供父进程核对 | 在 `after-call-started`、`after-side-effect`、`before-delivery`、`after-delivery` 四个窗口终止：外部效果计数分别为 0/1/1/1、执行日志一致；连续恢复两代后工具读取面为 unknown/unknown/stored/delivered，Inbox 与 Thread/Session 保持；旧代（gen1/gen2）输入、工具、核对、停止与重复恢复全部 `stale_generation` 且不调用适配器；unknown 在能力方核对前拒绝交付/重做，核对 `absent`/`executed` 后分别为 absent/stored；恢复宿主的下一次真实模型请求只含新输入、不含旧工具结果或摘要（已存结果不等于模型已收到）；显式交付后状态变为 delivered，重复交付/同 callId 再执行被拒且外部效果不增加；再次恢复换代保持回执且不增副作用。附加回归验证交付前执行权丢失时模型上下文不会提前出现工具消息。 |
| V6-4 状态来源 | `wo08-long-chain.test.ts`：`V6-4 状态来源回指：错误 scope/缺来源拒绝、缺父版本与迁移失败显式降级、无状态可区分` | 真实 `ThreadHost` + `ThreadFeatureComposition` + 真实 store；`CounterFeature` / `StatelessProbeFeature` / `BrokenRestoreFeature` | 捕获多版本并核对版本链、来源与 `restoreReason`；Session 接续与 Runtime 换代后视图自动降级 `unproven`、不暴露旧版本/来源；错误 scope 返回 `feature_state_scope_mismatch`、缺来源返回 `feature_state_source_missing` 且不落事实；缺父版本/无迁移证据显式 `unproven`（`parent_missing`/`missing_migration_evidence`）；`restoreState` 抛错显式 `migration_failed`，无 `restoreState` 显式 `stateless`，二者均不伪装连续；缺连续视图时记录决策被拒 `decision_state_unavailable` 且不调用模型；显式证明恢复后视图回指原版本与来源，当前上下文决策只引用连续状态。 |
| V6-5 装配与 Hook | `wo08-long-chain.test.ts`：`V6-5 装配四维身份、热重载失败回退与 Hook 行为关联（含纯观察不落事实）` | 真实 `ThreadHost` 多次装配（AX surface、实现来源、Hook 行为、声明版本分别变化）；真实 `ThreadFeatureComposition` 候选/校验/提交/回退；真实 Hook Feature | 四维分别变化得到不同 digest/revision 且非目标维度保持一致；历史决策 `compositionRevision` 与完整四维快照保持稳定，重载后仍解析当时 AX/行为身份；成功热载后模拟校验失败只产生 `composition.revision.rolled_back` 事实，候选不替换有效 revision、有效 revision 仍可记录决策；ToolUse guard 改写参数、拒绝、抛错，ToolResultTransform 改写结果均产生行为 Hook 事实并关联具体工具调用（目标 id 与工具调用记录一致）；纯观察 Hook 实际执行但不产生 `hook.effect.recorded` 事实。 |
| V6-6 分支与外部工作 | `wo08-long-chain.test.ts`：`V6-6 分支拥有独立身份/head/Inbox/状态/执行权，外部结果只路由到正确 Binding 接收者` | 真实 `branchThread` + 两个真实 `ThreadHost`（根/分支）交错运行；真实 `ThreadBindings`；`RecordingLLM` | 分支首事实原子携带身份、不可变祖先摘要与初始 head/generation，源 Thread 后续追加不改祖先引用；根/分支交错接纳与运行工具，产生相同行为 id 的调用在各自账本独立；同一 `(featureId, scope)` 在两条分支各自从版本 1 起独立演进；输入、状态、恢复换代互不影响；同一外部身份可在两分支各自建 Binding，跨 Thread 使用错误 Binding 返回 `binding_not_found`、错误接收者返回 `binding_recipient_mismatch`；程序已知与模型已知分离，交付前模型请求不含结果；根恢复换代使未收到结果的 Binding 进入 `unknown` 并进入 `pendingReconciliationIds`，分支完全不受影响并继续运行；根显式 `binding.reconciled` 收敛后分支仍独立。 |
| V6-7 断线对账 | `wo08-long-chain.test.ts`：`V6-7 断线、重复、乱序与丢弃通知按游标对账，重连不重复执行业务` | 真实 `ThreadHost` 生成真实账本事实；真实 `ThreadCursorReconciler` 与真实 store 重开 | 在线仅应用连续通知 1、2；断线期间宿主继续追加事实但丢弃中间通知；重复通知 `duplicate`、超前通知 `out_of_order`、事件 ID 不符 `invalid_event`、错误线程 `thread_mismatch` 均不推进游标也不执行业务；`reconcile()` 从最后确认位置补齐全部缺失事实，业务处理顺序与账本身份/位置逐项一致；重复通知与再次 `reconcile()` 不二次执行；以持久化的游标数值在新 store/新 reconciler 重连后再次填平缺口，最终 `cursor === through` 且每位置仅处理一次。 |
| V6-8 官方包 | `wo08-long-chain.test.ts`：`V6-8 官方运行包清单与验证入口逐包覆盖，宿主装配不依赖旧 Session/WorkThread`；逐包报告由 `scripts/verify-official-packages.mjs` 产出并汇总进 `verify-wo08-long-chain.mjs` | 从真实磁盘读取 19 个 workspace `package.json`、契约测试与验证脚本清单；逐包真实构建/严格类型检查/契约测试见第 7 节 | 19 个 workspace 目录与验证脚本 `PACKAGE_ORDER` 完全一致；每包声明 `@agentdevjs/*` 名称/版本与 `dist/index.js` 入口，非 CLI 包均有官方契约测试、`create-feature` 有 scaffold 测试；`host.ts` / `official.ts` 的 import 行不引用旧 `AgentSession` / `FileSessionStore` / `WorkThread`；汇总报告逐包核销 build/typecheck/contract tests 与加载来源。 |
| V6-9 账本与投影 | `wo08-long-chain-process.test.ts`：`V6-9 提交前/已提交未投影/投影完成未回执终止，滞后与损坏快照重放及双 head 顺序敏感一致` | 真实 store + 真实子进程（`fixtures/commit-worker.ts` 三个提交阶段屏障）；构造包含两次 head 推进顺序敏感序列的模板存储 | `before-publish` 终止：无可见事实、重放提交恰好一份；`after-publish` 终止：事实已提交但快照滞后，重开 `snapshot-tail` 命中且与零起点重建一致，重放 `duplicate`；`after-projection` 终止：快照命中通过，重放 `duplicate`；三阶段均验证损坏快照回退 `rebuild`、丢弃快照 `missing` 重建，以及增量/快照加尾部/零起点投影完全一致；两不同 head（s0→s1→s2）序列中逆序前缀被拒绝、前后投影 head 与历史不同。 |

## 4. 发现的真实缺陷与修复回归

1. **交接/恢复后的待处理输入无法由新宿主消费**
   - 发现：V6-1 要求交接冻结期 `input.accepted` 继续进入 Inbox，并由新 Session 在接续后按序消费；输入正文按契约只在宿主内存（账本仅保存 ID 与消费边界），而新 Session/Runtime 恢复必须重新装配 `ThreadHost`。此前 `runInput`/`runNextInput` 只能命中本宿主内存缓冲，新宿主会以 `input_not_pending` 拒绝，导致已接纳输入无法交付给新 head。
   - 修复：在 `ThreadHost` 增加显式 `adoptPendingInput({ inputId, text, metadata?, turnKind? })` 与公共类型 `ThreadHostPendingInputAdoption` / `ThreadHostAdoptPendingInputResult`（`@agentdevjs/core` 导出）：从权威前缀重建投影，要求目标 ID 仍在 Inbox，引用既有 `input.accepted` 事实派生回执并补齐宿主内容；不追加第二份接纳事实，非 pending 拒绝、同宿主不同内容返回 `input_conflict`。
   - 回归：V6-1 连续两次接续中在冻结期接纳输入并跨新宿主消费，核对回执、消费 Session、模型请求内容与投影。

2. **工具结果已存但尚未交付时，模型上下文被提前写入工具消息**
   - 发现：V6-3 对“已有结果不可等同模型已收到”的检查暴露：`ThreadHost.executeSingleTool` 在 `tool.result.delivered` 提交前就调用 `deliverToolMessage`（并先做 `rewriteToolCall`）。当交付因执行权丢失（如交付前运行时停止）被拒绝时，账本为 `stored` 但宿主 `Context` 已含工具结果消息，后续模型请求会误以为模型已收到。
   - 修复：调整顺序，先提交 `tool.result.delivered` 证据，成功后再将工具消息写入模型上下文并执行调用改写；交付被拒时不向模型上下文留下未交付结果。
   - 回归：V6-3 末尾固定用例通过 `runtimeBarrier` 在 `before-delivery` 停止运行时，断言返回 `tool_execution_failed`、账本 `stored` 且无 `delivered`、宿主工具消息数为 0。

## 5. 15 条不变量逐项证据

状态说明：模型列引用 V0 [模型矩阵](../plans/2026-12-27-agentdev-030-tla-model-matrix.md) 的有限状态结果（模型/配置未在本轮改动，输入标识与反例见矩阵）；本轮未复跑 TLC，最终由派发方复跑。实现列包含 `packages/core/test/thread-owned/` 固定契约与 fast-check 性质测试；长链路列对应第 3 节 V6 场景。所有条目状态由 `confirmed` 更新为 `verified`。

| 不变量 | 有限模型依据 | 实现契约/固定与性质测试 | V6 长链路证据 | 状态 |
|---|---|---|---|---|
| INV-001 Thread 身份保持 | ThreadSuccession、RuntimeRecovery、ThreadOwnedPersistence | `succession-contract`、`runtime-contract`、`binding-branch-contract` 及对应 properties | V6-1（两次接续/换代保持 Thread/Generation）、V6-3（连续恢复保持 Thread/Session/Inbox）、V6-6（分支独立 + 根恢复） | verified |
| INV-002 接续不产生 Runtime generation | CommitBoundary、Lifecycle | `succession-contract`、`succession-properties`、`runtime-contract` | V6-1（两次接续后 generation 仍 1 且无 `runtime.recovered`）、V6-2（竞争推进换代仍 1） | verified |
| INV-003 单一权威 head 与执行权 | SingleHead、SingleAuthority、Fence | `succession-contract`、`runtime-contract`、`binding-branch-properties`、`runtime-properties` | V6-1（冻结期拒绝）、V6-2（3 进程唯一胜者/迟到与旧 head 拒绝）、V6-3（旧代 fence）、V6-6（分支各自权威） | verified |
| INV-004 分支隔离 | Ownership、Isolation | `binding-branch-contract`、`binding-branch-properties`、`binding-branch-store-properties`、`binding-branch-process` | V6-6（根/分支交错输入/工具/状态/Binding/恢复隔离与不可变祖先） | verified |
| INV-005 事实单一所有者 | EventProjection | `event-contract`、`store-contract`、`store-properties`、`projection-properties` | V6-9（单份事实、滞后/损坏/丢弃快照不能成为真相）、V6-1（Binding 不重复） | verified |
| INV-006 提交前状态不可见为事实 | CommitBoundary、AppendOnly | `store-process`、`store-properties`、`event-contract` | V6-2（ready 发布后终止收口）、V6-9（提交前/已提交未投影/投影完成未回执三阶段终止） | verified |
| INV-007 控制投影确定性 | PrefixEquivalent | `store-properties`、`store-contract`、`event-contract` | V6-9（增量/快照加尾部/零起点与损坏回退一致；双 head 顺序敏感） | verified |
| INV-008 历史行为可回指 | HistoricalDecision | `feature-composition-contract`、`feature-composition-properties`、`feature-composition-store-properties` | V6-5（历史决策固定解析当时 revision）、V6-1/4/6（决策回指 Thread/Session/Generation/状态来源） | verified |
| INV-009 接续失败隔离 | SingleHead、Lifecycle | `succession-contract`、`succession-properties`、`succession-process` | V6-2（构造失败/迟到 ready/迟到 advance/迟到失败与 Inbox 守恒） | verified |
| INV-010 恢复以已提交事实为准 | RecoveryBoundary、Fence、Lifecycle | `runtime-contract`、`runtime-properties`、`runtime-process`、`store-process` | V6-3（连续恢复与旧代请求拒绝）、V6-9（崩溃后从已提交前缀投影） | verified |
| INV-011 工具执行/交付/未知三态 | Evidence、NoSilentRepeat、OutcomeBoundary | `runtime-contract`、`runtime-properties`、`runtime-process` | V6-3（四故障窗口外部计数/持久回执/下一次模型请求、unknown 显式核对、不重做）、V6-5（拒绝/抛错隔离） | verified |
| INV-012 Feature 状态恢复带来源 | ViewSource、Ownership | `feature-composition-contract`、`feature-composition-properties`、`feature-composition-store-properties` | V6-4（scope/source/父版本/迁移失败/无状态区分）、V6-6（分支同 scope 独立状态指针） | verified |
| INV-013 Composition revision 可解释 | HistoricalDecision | `feature-composition-contract`、`feature-composition-properties`、`feature-composition-store-properties` | V6-5（四维分别变化、历史稳定、热重载失败回退） | verified |
| INV-014 影响行为的 Hook 可关联 | 未建模（按契约/长链路判定） | `feature-composition-contract`、`feature-composition-properties`、`host-contract` | V6-5（改写/拒绝/异常/变换关联具体工具调用；纯观察不落事实）、V6-1/4（Hook 与决策关联） | verified |
| INV-015 实时通道不是事实来源 | 未建模（按契约/长链路判定） | `binding-branch-contract`、`binding-branch-properties`、`binding-branch-store-properties` | V6-7（重复/乱序/丢弃通知与重连游标对账、不重复执行业务） | verified |

逐项提交归属（与上表不变量一一对应；`f2a45e6` 为 WO-08 实现、测试与验证入口提交）：

| 不变量 | 提交 |
|---|---|
| INV-001 | `6a7b994`、`3269bb0`、`71bedac`、`f2a45e6` |
| INV-002 | `6a7b994`、`3269bb0`、`f2a45e6` |
| INV-003 | `6a7b994`、`3269bb0`、`71bedac`、`f2a45e6` |
| INV-004 | `71bedac`、`f2a45e6` |
| INV-005 | `bb3a029`、`f2a45e6` |
| INV-006 | `bb3a029`、`6a7b994`、`f2a45e6` |
| INV-007 | `bb3a029`、`f2a45e6` |
| INV-008 | `b7c3d78`、`f2a45e6` |
| INV-009 | `6a7b994`、`f2a45e6` |
| INV-010 | `3269bb0`、`f2a45e6` |
| INV-011 | `3269bb0`、`ff79cab`、`f2a45e6` |
| INV-012 | `b7c3d78`、`71bedac`、`f2a45e6` |
| INV-013 | `b7c3d78`、`f2a45e6` |
| INV-014 | `b7c3d78`、`ff79cab`、`f2a45e6` |
| INV-015 | `71bedac`、`f2a45e6` |

## 6. 行为变化 BC-001 至 BC-008 逐项证据

| 行为变化 | 逐项证据 | 提交 | 状态 |
|---|---|---|---|
| BC-001 0.3.0 使用新的公共 API 世代 | WO-01 至 WO-07 最小导出面 + WO-08 新增 `adoptPendingInput` / 类型导出；19/19 严格 typecheck 与 19/19 官方契约测试；`V6-8` 核对 19 包清单与加载来源；宿主源码不导入旧存储 | `bd8f87b`、`bb3a029`、`6a7b994`、`3269bb0`、`b7c3d78`、`71bedac`、`ff79cab`、`f2a45e6` | verified |
| BC-002 持续工作的持久化根从 Session 提升为 Thread | Thread head/历史/Inbox/Binding/状态版本跨 Session 归属：`succession-*`、`runtime-*`、`binding-branch-*` 与 V6-1/3/6；外部结果跨两代接续后仍归属于同一 Thread 与 Binding | `6a7b994`、`3269bb0`、`71bedac`、`f2a45e6` | verified |
| BC-003 正常接续不创建新的 Runtime generation | `succession-contract/properties/process`、`runtime-contract` 与 V6-1（两次接续 generation 不变且无 `runtime.recovered`）、V6-2（竞争推进绝不换代） | `6a7b994`、`3269bb0`、`f2a45e6` | verified |
| BC-004 分支创建新的 Thread | `branchThread` 首事实原子发布与 `binding-branch-contract/properties/store-properties/process`；V6-6 根/分支独立 head/Inbox/状态/Binding/Runtime/authority 与不可变祖先 | `71bedac`、`f2a45e6` | verified |
| BC-005 工具状态区分已执行、已交付和未知 | `runtime-contract` 接口与 `runtime-contract/properties/process`；V6-3 四故障窗口外部计数/回执/模型请求；V6-5 Hook 拒绝与异常；WO-08 修复交付前模型上下文提前写入缺陷 | `3269bb0`、`ff79cab`、`f2a45e6` | verified |
| BC-006 Feature 业务状态由 Feature 解释，Core 保存版本关系 | `ThreadFeatureComposition` + `feature-composition-*`；V6-4 来源/scope/父版本/降级/无状态区分；V6-6 分支独立状态版本指针 | `b7c3d78`、`71bedac`、`f2a45e6` | verified |
| BC-007 Agent 装配具有可回指的历史身份 | `CompositionRevision` 四维身份、历史决策回指与官方包声明核销（`host-contract`、`official-packages-lifecycle.property`、`feature-composition-*`）；V6-5 四维分别变更/热重载失败回退/Hook 关联；V6-8 加载来源核销 | `b7c3d78`、`ff79cab`、`f2a45e6` | verified |
| BC-008 Core 不负责 Claw 产品层和用户数据迁移 | `ThreadHost`/`official` 不导入旧 Session/WorkThread；验证脚本清除 Claw/凭证环境变量；逐包外部替身零真实账号/网络/UI（WO-07 矩阵）；V6-8 清单与导入检查；本轮未修改 Claw 仓库 | `ff79cab`、`f2a45e6` | verified |

## 7. 逐包复验、构建、类型检查与受控并发

入口与结果（报告：`.agentdev/temp/wo08-long-chain-report.json`）：

- `node scripts/verify-official-packages.mjs --skip-controlled --report=...`：**PASS**，19/19 build、19/19 strict typecheck（各包 `strict: true`）、19/19 官方契约测试；core 契约包含 `official-host.test.ts`、`thread-owned/host-contract.test.ts`、`official-packages-lifecycle.property.test.ts`。
- `node scripts/test-thread-owned-controlled.mjs --report=...`：**PASS**，21 个测试文件、93 项测试；`THREAD_OWNED_MAX_WORKERS=2`（验收入口默认值）。4 worker 复跑 93/93 通过；首轮 4 worker 出现既有 `feature-composition-store-properties.test.ts` 单文件超时，按既有 fsync 争用调查归类为环境并发争用，未改超时/覆盖。
- 根类型检查：`npm run typecheck`（core / llm / viewer / mcp）**PASS**；`git diff --check` **PASS**。
- `npm run lint` 为既有全仓基线问题（`contract.ts` 既有转义、`feature-composition.ts` 既有赋值等），本次未新增 lint 问题；不作为 WO-08 通过替代，单独记录。

逐包矩阵（版本与加载来源核销同 WO-07 矩阵；`dist/index.js` 入口由逐包 build 产出并核验）：

| 包（版本） | 构建 | 严格 typecheck | 官方契约测试 |
|---|---|---|---|
| `@agentdevjs/core` (0.1.1) | PASS | PASS | PASS（`official-host`、`host-contract`、共享生命周期 property） |
| `@agentdevjs/llm` (0.1.1) | PASS | PASS | PASS（真实 Anthropic wire + HTTP 401 错误边界，fetch 替身） |
| `@agentdevjs/viewer` (0.1.1) | PASS | PASS | PASS（回环 HTTP/UDS/MCP 同源状态，不接 Claw UI） |
| `@agentdevjs/mcp` (0.1.1) | PASS | PASS | PASS（本地确定性 stdio server、退出后重连） |
| `@agentdevjs/create-feature` (0.1.0) | PASS | PASS | PASS（scaffold 测试；非 AgentFeature） |
| `@agentdevjs/audio-feedback-feature` (0.1.0) | PASS | PASS | PASS（关闭真实播放） |
| `@agentdevjs/audit-feature` (0.1.0) | PASS | PASS | PASS（guard 拒绝/放行、Hook 关联、fail-open 固定） |
| `@agentdevjs/feishu-bot` (0.1.0) | PASS | PASS | PASS（metadata + `facade.onCall` 替身） |
| `@agentdevjs/image-reader-feature` (0.1.0) | PASS | PASS | PASS（真实 PNG 受管快照） |
| `@agentdevjs/memory-feature` (0.1.0) | PASS | PASS | PASS（临时工作区 `CLAUDE.md` 注入） |
| `@agentdevjs/plugin-compat-feature` (0.1.0) | PASS | PASS | PASS（临时确定性插件加载/改写/阻断） |
| `@agentdevjs/qqbot-feature` (0.1.1) | PASS | PASS | PASS（确定性载荷，不连真实 Gateway） |
| `@agentdevjs/rokid-bot` (0.1.0) | PASS | PASS | PASS（确定性载荷，不连真实 WS） |
| `@agentdevjs/shell-feature` (0.1.1) | PASS | PASS | PASS（临时工作区真实文件移动） |
| `@agentdevjs/tts-feature` (0.1.0) | PASS | PASS | PASS（回环 TTS 替身，`autoPlay:false`） |
| `@agentdevjs/visual-feature` (0.1.0) | PASS | PASS | PASS（关闭监控/Python 探测） |
| `@agentdevjs/websearch-feature` (0.1.0) | PASS | PASS | PASS（回环页面抓取，关闭 crawl4ai） |
| `@agentdevjs/wecom-bot` (0.1.0) | PASS | PASS | PASS（确定性载荷，不连真实 WS） |
| `@agentdevjs/weixin-bot` (0.1.0) | PASS | PASS | PASS（确定性载荷，不登录真实账号） |

## 8. 限制与未覆盖边界

### 8.1 本轮未执行

- **TLC 复跑与模型最终判定**：由派发方负责；本报告只引用 V0 模型矩阵与未改动的模型/配置输入标识，不把本轮未运行的 TLC 写成通过。
- **额外全仓回归**：除 WO-08 验收入口、逐包官方契约测试与受控并发外的其他测试/构建范围由派发方负责。
- **Claw 产品层**：本轮不修改 Claw 仓库，不接 Claw UI/IM/桌面/调度/旧数据迁移。

### 8.2 架构与契约明确的边界（非本轮失败，但不得外推）

- **输入正文与模型上下文不在事实账本**：账本只保存 `inputId`、消费边界、决策引用与结果摘要；输入正文由宿主保存。跨 Session/恢复重新装配宿主后必须调用 `adoptPendingInput` 补齐待处理输入正文；已消费输入正文与历史模型消息不进入账本，旧 Session 的“模型输入回查”依赖宿主/调用方保留的请求记录或外部存储（本报告以 `RecordingLLM` 请求捕获与决策/状态来源引用取证）。新宿主不会从账本重放旧模型消息或旧工具结果，交付事实只证明模型曾收到，不自动重建新上下文。
- **模型决策输入与降级**：缺少连续 Feature 状态视图时宿主拒绝记录决策（`decision_state_unavailable`）；`runCall`/`runInput` 在模型调用或状态捕获前已提交输入消费，失败后重试需显式新输入，不自动回滚消费。
- **Binding 结果不自动注入模型上下文**：程序已知（`binding.result.received`）与模型已知（`binding.result.delivered`）是事实/投影语义；宿主/平台负责把已交付结果放入模型可见表面。Binding 无取消/过期/释放/重绑 API；`absent` 不授权自动重试同一外部身份。
- **租约/认证/跨主机**：`sessionId`/`generation` 是声明与 fence 约束而非密码学认证；无跨主机锁、租约或跨进程游标协调；`ThreadCursorReconciler` 只维护进程内游标，持久化由调用方保存数值。
- **存储可信边界**：事件文件无签名；最高位置事实被删除且无缺号时表现为更短有效历史；`tmp/` 孤儿不自动清理；快照每次读取仍折叠前缀做独立校验，不承诺读取加速；假定本地同卷原子 `link`/`rename`，不承诺断电级目录同步或网络文件系统。
- **官方包外部平台**：飞书/QQ/企微/微信/Rokid 只用确定性 metadata + `facade.onCall` 替身，不验证真实 Gateway/重连/消息去重；MCP 重连仅本地 stdio fixture；LLM 仅确定性 fetch 替身；audit/TTS/websearch 使用回环替身；Visual/Audio 关闭真实平台能力；不依赖真实账号、网络、凭证或 Claw UI。
- **已有全仓 lint 基线**：`npm run lint` 的既有错误（`contract.ts` 等处）不属于 WO-08 改动，未被本轮修复或掩盖。

## 9. Claw 0.3.0 尝试接入步骤与判据

本节只定义框架侧接口边界与可观察判据；Claw 仓库在本轮保持未改动（当前 `AgentDevClaw-0.3.0` `package.json` 的 `file:../AgentDev-0.3.0/packages/*` 依赖提交为 `9d56cb8a`）。

### 9.1 前置条件

1. AgentDev-0.3.0 已包含 `f2a45e6`，且 `node scripts/verify-wo08-long-chain.mjs --report=...` 通过（逐包 build/严格 typecheck/契约测试与 V6 1..9 全通过）。
2. 确认框架包 `dist` 为最新构建产物；Claw 侧通过 `file:` 依赖消费同一工作区，安装/重装后核对 `node_modules/@agentdevjs/*` 的包名、版本与实际加载路径来自 `packages/*/dist`。
3. Claw 准备一个全新的空数据根用于 `ThreadEventStore({ rootDir })`；不得读取、转换或写入旧 Session/WorkThread 数据根（ADR-0079 D14）。
4. 外部模型、平台网关、桌面/视觉能力在 Claw 接入测试中使用确定性替身；不把真实账号、真实网络、真实 UI 作为通过前提。

### 9.2 尝试接入步骤

1. **宿主装配**：在 Claw 的 Thread 运行载体中创建 `ThreadEventStore` 与 `thread.created` 事实（初始 Session、generation 1）；从真实官方包构造 `AgentFeature[]` 调用 `assembleThreadHost`，记录 `getDeclaration()` 的逐 Feature 包身份/加载来源、工具与 Hook 声明、初始 `CompositionRevision`。
2. **输入与模型链路**：入站输入经 `acceptInput`/`runCall`/`runPendingInputs` 进入 Thread；观测每次模型请求与 `decision.recorded`（Thread/Session/generation/CompositionRevision/FeatureStateVersion refs）；工具调用使用真实 Feature 工具与宿主工具结果档案，结果交付证据与模型请求分别核对。
3. **Session 接续**：由 Claw 的接续编排调用 `ThreadRuntime` 的 `requestSuccession → prepareSuccessor → markSuccessorReady → advanceHead`；冻结期输入继续 `acceptInput` 留在 Inbox；新 Session 重新装配 Host 后 `restoreFeatureStates` 并以 `adoptPendingInput` 补齐待处理输入正文再消费；验证 generation 未变、旧 Session 只读。
4. **Runtime 崩溃/重启恢复**：新进程读取已提交投影，以观察到的 `fromGeneration` 调用 `recoverThreadRuntime` 生成新 generation；重新装配 Host（新 generation）、恢复 Feature 状态、补齐待处理输入；旧进程/旧代请求必须被 `stale_generation` 拒绝；`unknown` 工具/外部 Binding 只经能力方核对证据显式收敛，不静默重做。
5. **外部工作与分支**：外部平台工作通过 `ThreadBindings` 建立 Thread 归属 Binding；接续冻结期可 `receiveResult`（程序已知），交付当前 head 时 `deliverResult`（模型已知）；真正分叉用 `branchThread` 创建独立 Thread 并独立装配 Host；恢复后未收敛 Binding 进入 `pendingReconciliationIds` 并由 `reconcileBinding` 显式收敛。
6. **观察面与断线对账**：Claw UI/SSE/面板以投影/快照为读取材料，以持久化的最后确认游标创建 `ThreadCursorReconciler`；断线期间继续追加事实，重连 `reconcile()` 按位置补齐并保证重复通知不触发第二次业务执行；不得让 UI 快照/实时通知成为写入或恢复依据。
7. **记录与回归**：在 Claw 行为登记册补条目与提交引用；在 Claw 仓库运行自身构建/类型检查/接入测试，并保留失败分类（规格含糊/模型错误/测试夹具/实现缺陷/环境阻塞），不得用重试或真实账号掩盖。

### 9.3 判据（Claw 尝试接入通过的最小证据）

- 新数据根中仅由 Thread-Owned 事实账本驱动；代码路径不导入/读取旧 `AgentSession`、`FileSessionStore`、`WorkThread` 或旧快照格式。
- `ThreadHost.getDeclaration()` 逐 Feature 核销 `packageName/packageVersion/packageRoot/source` 来自本批 `packages/*/dist`；`assembleThreadHost` 幂等复装配不重复追加 composition 事实；变更装配走候选校验提交，失败只回滚不替换有效 revision。
- 真实调用链路产出连续 `input.accepted/consumed`、`decision.recorded`、工具三态、Feature 状态版本与行为 Hook 关联事实；历史决策可回指当时 `CompositionRevision` 与状态版本来源。
- 接续不产生新 generation；崩溃恢复产生新 generation 且保持 Thread/当前 Session/Inbox；旧代写入被拒；分支拥有独立身份/head/Inbox/状态/执行权。
- 工具与外部工作证据区分 executed / delivered / unknown；`unknown` 在能力方核对前不自动成功、失败或重做；已有结果不等于模型已收到（下一次模型请求与交付事实分别核对）。
- 断线/重复/乱序/丢弃通知后按游标对账到 `cursor === through`，每位置业务处理至多一次。
- 逐包验证入口、V6 长链路入口与 Claw 自身类型检查/接入测试在同一 AgentDev 提交上通过；失败与未覆盖项有明确分类与入口，不把真实平台/账号/UI 依赖写成已验证。
- Claw 对 `adoptPendingInput` 的使用明确：宿主负责输入正文存储，并在新 Session/Runtime 恢复重新装配后补齐待处理输入；不期待 Core 从账本重建模型历史消息或工具结果正文。

## 10. 维护记录

| 日期 | 事项 | 证据 |
|---|---|---|
| 2026-12-27 | 建立 WO-08 验收报告、V6 九场景测试与真实故障进程资产；修复输入交接缺失与工具交付前上下文写入顺序两处缺陷 | `f2a45e6`、`packages/core/test/thread-owned/wo08-long-chain*.test.ts`、`scripts/verify-wo08-long-chain.mjs` |
| 2026-12-27 | 更新文档地图、验证计划状态、15 条不变量与 BC-001..008 逐项证据与提交引用；记录限制、未执行项与 Claw 尝试接入步骤/判据 | 本文档、[不变量目录](agentdev-030-invariant-catalog.md)、[行为变化登记册](agentdev-030-behavior-change-register.md)、[验证计划](../plans/2026-12-27-agentdev-030-verification-and-dispatch-plan.md)、[文档地图](../README.md) |
