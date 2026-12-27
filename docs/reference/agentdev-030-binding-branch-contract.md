# AgentDev 0.3.0 Binding、分支隔离与游标对账契约（WO-06）

- 日期：2026-12-27
- 状态：WO-06 Binding 归属/结果交付/恢复核对、分支首事实原子创建独立 Thread（身份/祖先引用/初始 head 同一事实发布）、游标断线对账已实现并带独立判据、性质、真实存储与子进程屏障证据；不把任何性质卡片标记为 `verified`，也不提前标全链验收
- 范围：`packages/core/src/core/thread-owned/`、`packages/core/test/thread-owned/`、`packages/core/src/index.ts` 必要导出
- 依据：本仓库 ADR-0002；AgentDevClaw-0.3.0 ADR-0079 D2、D4、D9、不变量 1、5、20；[WO-06](../dispatch/agentdev-030-work-order-bundle.md)；INV-001、004、012、015；[验证计划 V5/V6 场景 1、6、7](../plans/2026-12-27-agentdev-030-verification-and-dispatch-plan.md)；[ThreadOwnedPersistence 模型](../plans/2026-12-27-agentdev-030-tla-model-matrix.md)
- 行为变化：新增 0.3.0 Binding、分支谱系与游标对账接口面；属于 BC-001、BC-002、BC-004 的局部实现/验证证据，并支撑 BC-003 场景 1 的 Binding 不重复创建部分；不修改旧 AgentSession、FileSessionStore、WorkThread 运行路径
- 前置契约：[Thread-Owned 事件与存储契约（WO-01/WO-02/WO-03）](agentdev-030-thread-owned-event-contract.md)、[Runtime 恢复与工具三态契约（WO-04）](agentdev-030-runtime-tool-contract.md)、[Feature 状态与装配历史契约（WO-05）](agentdev-030-feature-composition-contract.md)

## 1. 接口与所有权边界

WO-06 继续只在 `packages/core/src/core/thread-owned/` 内扩展：事件类型、折叠/校验与纯投影位于 `types.ts`、`contract.ts`，真实可调用控制器与读取面位于 `bindings.ts`、`branch.ts`、`cursor.ts`；复用 WO-02 的 `ThreadEventStore` 与 WO-04 的 `RuntimeFactMeta` / generation fence，不依赖旧 `AgentSession`、`FileSessionStore`、`WorkThread` 或旧快照 codec，不新增依赖，也不接入旧运行路径。

### 新增事件

| kind | payload | 折叠/判定影响 |
|---|---|---|
| `thread.created`（分支扩展） | `{ initialSessionId, generation, branchOf?: { sourceThreadId, sourceThrough, sourcePrefixDigest } }` | 分支身份（Thread 归属 `threadId`）、不可变祖先引用与初始 head/generation 必须在同一条首事实内原子发布；`branchOf` 仅允许出现在创建事实，`sourceThreadId` 必须异于自身、`sourcePrefixDigest` 必须是 `sha256:<64 hex>`（否则 `invalid_event`）。普通创建不带 `branchOf`，之后不存在可追加谱系的事件 kind，旧 `thread.branched` 请求按未知 kind 返回 `invalid_event`，不会给既有普通线程绑定谱系 |
| `binding.created` | `{ bindingId, capability, externalId, recipient, sessionId, generation }` | 在当前权威 head 下把外部工作绑定到 Thread；`bindingId` 在 Thread 内唯一（`binding_conflict`），`(capability, externalId)` 在 Thread 内映射的外部工作唯一（`binding_external_conflict`），因此 Session 接续或重开不能为同一外部工作重复建 Binding |
| `binding.result.received` | `{ bindingId, recipient, resultDigest, generation }` | **程序已知**：外部结果进入 Thread 事实账本。只要求运行中、未归档且 generation 等于当前运行代，允许接续冻结/交接期记录；校验 Binding 存在、接收者匹配（`binding_recipient_mismatch`）且有效状态为 `created`（否则 `binding_state_conflict`）；不表示模型已收到 |
| `binding.result.delivered` | `{ bindingId, recipient, resultDigest, sessionId, generation }` | **模型已知**：结果交付给当前权威 head Session。要求运行中、未冻结、当前 generation 且 `sessionId` 等于 head；接收者必须匹配；Binding 基础状态必须为 `received` 且 `resultDigest` 与已入账结果一致，否则 `binding_state_conflict` |
| `binding.reconciled` | `{ bindingId, outcome: 'received' \| 'absent', resultDigest, reconcileRef, sessionId, generation }` | 恢复/断连后的显式核对收敛；要求当前权威 head 与当前 generation；只允许收敛读取面派生为 `unknown` 的 Binding（否则 `binding_state_conflict`）；`received` 必须带非空 `resultDigest` 并转回程序已知，`absent` 必须 `resultDigest: null` 且记录“无外部结果”；保存 `reconcileRef` 与核对事件引用，不自动重做外部工作 |

新增稳定拒绝原因：`binding_conflict`、`binding_external_conflict`、`binding_not_found`、`binding_state_conflict`、`binding_recipient_mismatch`。分支谱系不新增单独拒绝此前缀：首事实内 malformed / 自指 / 非法摘要返回 `invalid_event`；对既有 Thread 再提交创建事实返回 `thread_already_exists`；旧 `thread.branched` kind 直接按未知事件从纯契约拒绝 `invalid_event`。所有 Binding 事件都要求运行中与当前 generation；`binding.created`、`binding.result.delivered`、`binding.reconciled` 还要求未冻结且当前 head，`binding.result.received` 只要求运行中与当前 generation，因此程序接收可以早于模型交付、也可以发生在接续交接期间。旧代或错误 Session 请求不追加事实。

### Binding 归属、程序/模型已知与恢复核对

- **Thread 归属高于 Session**：Binding 保存创建时的 `createdSessionId` / `createdGeneration` 作为来源，但归属是 Thread。接续只改变 head Session，不重写 Binding；新 head 可以继续接收（程序已知）或交付（模型已知），旧 Session 交付返回 `session_not_authority`。
- **不重复创建外部工作**：`bindingId` 与 `(capability, externalId)` 两个身份都用于防止重复外部工作。不同 Thread（包括分支与源 Thread）各自拥有独立的 Binding 表与外部身份表，同一 `bindingId`/外部 ID 可在不同 Thread 独立建立，但不会跨 Thread 共享或路由。
- **程序已知 / 模型已知分离**：读取面用 `status`、`programKnowsResult` 与 `modelKnowsResult` 显式区分：`received` 为结果已入账（程序已知、模型未知），`delivered` 为已交付 head（两者均为真），`created` 为未收到结果，`absent` 为核对确认无结果。`binding.result.received` 在冻结期可提交，而 `binding.result.delivered` 必须由当前 head 完成；因此“已持久结果”不会被误当成“模型已收到”。
- **接收者路由**：接收与交付都必须提供与 Binding 一致的 `recipient`；不匹配返回 `binding_recipient_mismatch`。跨 Thread 使用错误 Binding ID 返回 `binding_not_found`（账本按 Thread 隔离，不会读到另一 Thread 的 Binding）。
- **Runtime 恢复触发核对**：运行时停止或 generation 变化后，基础状态仍为 `created` 的 Binding 在读取面派生为 `unknown`，并进入 `pendingReconciliationIds`；其它已收敛状态（`received`/`delivered`/`absent`）保持既有证据。`unknown` 不能由新的 `binding.result.received` 静默收敛（返回 `binding_state_conflict`），只能通过权威 head 的 `binding.reconciled` 显式收敛；旧代核对返回 `stale_generation`，不追加事实。
- **核对引用**：`binding.reconciled` 保存 `reconcileRef`、`reconcileOutcome` 与 `reconcileEventId`；`received` 收敛时 `resultEventId` 指向核对事实，`absent` 时 `resultDigest` 与 `resultEventId` 为 `null`。外部副作用与核对适配器本身不在 Core 中执行，Core 只消费并保存能力方证据。

### 分支隔离与不可变祖先

- `branchThread({ store, sourceThreadId, newThreadId, initialSessionId, generation?, through?, createdMeta })` 读取源 Thread 的已提交前缀，取 `1..through`（缺省最新已提交位置）的规范摘要 `sourcePrefixDigest = threadPrefixDigest(prefix)`，随后只在目标 Thread 的 position 1 提交**一条** `thread.created` 事实，payload 同时携带 `initialSessionId`、`generation` 与 `branchOf: { sourceThreadId, sourceThrough, sourcePrefixDigest }`。
- **原子可见窗口**：分支身份、祖先引用、初始 head 与 Runtime generation 由同一条不可变事实原子发布。发布前终止时目标 Thread 无任何可见事实；发布后终止时目标 Thread 已具备完整首事实，投影/谱系可从权威前缀恢复；相同请求重试按幂等键返回 `duplicate`（同一 position 1 事实），不会生成第二份事实；并发创建同一目标准位置由不可变事实文件的原子发布裁决唯一胜者，败者得到 `thread_already_exists`（相同请求得到 `duplicate`）。
- **不得事后绑定谱系**：普通 `thread.created` 不带 `branchOf`，之后不存在可追加谱系的事件；旧 `thread.branched` 事件 kind 已从事件契约移除并按未知事件返回 `invalid_event`，既有普通线程的 `projectThreadBranch.isBranch` 永远为 `false`。
- 新分支 Thread 拥有自己的 head Session、Inbox、Runtime generation、authority、Feature 状态指针、Binding 表与工具调用记录；它不复制源 Thread 的可变 head、Inbox、状态、Runtime 或执行权，也不因创建分支而改变源 Thread 的任何事实或投影。
- 祖先只以不可变引用共享：`sourcePrefixDigest` 绑定某个已提交前缀；源 Thread 之后继续追加事实不会改变该引用，分支也不能借引用写入或回滚祖先。`projectThreadBranch(prefix)` 只暴露 `isBranch`、`sourceThreadId`、`sourceThrough` 与 `sourcePrefixDigest`。
- 边界拒绝：源 Thread 不存在返回 `missing_thread`；`newThreadId === sourceThreadId`、`through` 越界或非法 generation 返回 `invalid_event`；目标 Thread 已有事实返回 `thread_already_exists`（相同幂等键不同内容返回 `idempotency_conflict`）；首事实自指或非法摘要返回 `invalid_event`。
- 例如分支 A/B 从同一祖先创建后，可各自接纳不同输入、执行相同 `callId` 的工具、捕获相同 `(featureId, scope)` 的 Feature 版本 1、建立相同 `bindingId`/外部 ID 的 Binding 并分别恢复换代；各自的账本、投影与执行权互不影响，只有匹配的 Binding 接收者能看到对应结果。

### 游标与断线对账

- `ThreadEventStore.readFactsAfter(threadId, cursor)` 按最后确认位置返回其后事实切片 `ThreadFactSlice { threadId, cursor, through, facts }`；`cursor` 必须是 `0..through` 的安全整数，越界或非法抛出 `ThreadOwnedValidationError('invalid_event')`。
- `ThreadCursorReconciler({ store, threadId, cursor?, onNotification? })` 维护单调 `cursor`（最后确认位置）并把通知处理串行化：
  - `applyNotification({ threadId, position, eventId? })` 只接受 `position === cursor + 1` 且事实已在权威账本中的通知；它按位置从账本读取事实（通知自身不是事实来源，`eventId` 不符返回 `invalid_event`），处理成功后推进游标；
  - `position <= cursor` 返回 `duplicate`，不调用业务处理；`position > cursor + 1` 或账本尚无该位置返回 `out_of_order`（连续但账本未提交时为 `rejected/out_of_order`），不推进游标；
  - `reconcile()` 按最后确认位置读取全部缺失事实并逐位置调用业务处理，处理成功才逐位置推进；断线期间丢失的中间通知由此补齐；
  - 同一位置的通知重复（含并发重复提交）与再次 `reconcile()` 都不会再次调用业务处理。
- 错误线程通知返回 `thread_mismatch` 且不改游标；业务处理抛错时不推进游标；`cursor` 非法或越界在构造/读取时显式失败。

### 只读投影与真实可调用接口

`packages/core/src/core/thread-owned/` 新增导出：

- 纯投影：`projectBindings(prefix)`（从已提交事实前缀重建 `BindingsProjection`，含 `status`、`programKnowsResult`、`modelKnowsResult`、结果/交付/核对引用与 `pendingReconciliationIds`）、`projectThreadBranch(prefix)`；均不读取快照缓存。
- 纯函数：`threadPrefixDigest(prefix)`（对象键排序规范 JSON 的 SHA-256，供分支祖先引用与验证）。
- `ThreadBindings`：绑定 `(store, threadId, sessionId, generation)` 的真实可调用控制器：
  - `createBinding(input, meta)`、`receiveResult(input, meta)`、`deliverResult(input, meta)`、`reconcileBinding(input, meta)`；
  - 只读 `bindings()`；每个写操作返回对应事实、Binding 投影与最新 `BindingsProjection`，拒绝返回稳定原因；`receiveResult` 允许冻结期但要求当前 generation，其余写操作要求当前权威 head。
- `branchThread(options)`：以单条 `thread.created` 首事实原子创建独立分支 Thread，返回 `{ status: 'branched' | 'duplicate', fact, projection, lineage, sourceThrough, sourcePrefixDigest }` 或稳定拒绝。
- `ThreadCursorReconciler`：真实游标对账器（见上）。
- `ThreadEventStore` 追加：`readBindings(threadId)`、`readBranchLineage(threadId)`、`readFactsAfter(threadId, cursor)`，均从已提交事实重建/读取。

### 公共导出（最小面）

`packages/core/src/index.ts` 新增：

- 值：`ThreadBindings`、`ThreadCursorReconciler`、`branchThread`、`projectBindings`、`projectThreadBranch`、`threadPrefixDigest`；
- 类型：`BindingStatus`、`BindingReconcileOutcome`、`BindingProjection`、`BindingsProjection`、`ThreadBranchOrigin`、`ThreadBranchProjection`、`ThreadFactSlice`、`BindingCreatedPayload`、`BindingResultReceivedPayload`、`BindingResultDeliveredPayload`、`BindingReconciledPayload`、`ThreadBindingsOptions`、`CreateBindingInput`、`ReceiveBindingResultInput`、`DeliverBindingResultInput`、`ReconcileBindingInput`、`BindingCreateResult`、`BindingReceiveResult`、`BindingDeliverResult`、`BindingReconcileResult`、`BranchThreadOptions`、`BranchThreadResult`、`ThreadCursorNotification`、`ThreadCursorNotificationHandler`、`ThreadCursorHandlerContext`、`ThreadCursorReconcilerOptions`、`ThreadCursorApplyResult`、`ThreadCursorReconcileResult`。

未把旧运行路径改成消费该契约，也没有新增依赖或其他包改动。

## 2. 设计边界与未决语义

### WO-06 明确不做

- 不改旧 `AgentSession`、`FileSessionStore`、`WorkThread` 或它们的数据格式；
- 不实现真实外部平台客户端、网络重试、平台账号/租约、跨主机认证；`capability`、`externalId`、`recipient` 与 `reconcileRef` 是调用方声明的身份/引用，不是密码学认证；
- 不自动执行外部结果核对或重做外部工作：`unknown` 只接受显式 `binding.reconciled` 证据，`absent` 不授权 Core 自动重试；
- 不实现完整游标持久化/分布式消费组/跨主机租约：`ThreadCursorReconciler` 只维护进程内单调游标并按账本重读；调用方可按需持久化 `cursor` 数值后在新实例恢复；
- 不缓存新读取面到投影快照：`BindingsProjection` 与 `ThreadBranchProjection` 始终从权威前缀重建；`projection.json` 仍为 `formatVersion: 4`（控制字段校验不变），新事件不改变控制折叠字段，快照读取仍独立校验前缀状态；
- 不实现分支内容继承（ContextBlock/摘要复制）：分支只引用不可变祖先前缀摘要；真正的上下文共享/裁剪策略留给后续工单或宿主；
- 不实现 WO-07 官方包接入与 WO-08 长链路验收。

### 最小选择与未决语义

- **Binding 建立即外部工作建立**：`binding.created` 表示该外部工作已归属当前 Thread；同一 `(capability, externalId)` 在 Thread 内唯一。若外部工作经核对为 `absent` 后需要重试，当前契约不自动释放外部身份，宿主需先明确是否建立新外部工作/新 Thread；目前没有删除或释放 API。
- **接收允许冻结期，交付不允许**：结果接收是 Thread 级外部事实，与模型决策阶段无关，因此 `binding.result.received` 允许在接续冻结期写入；模型交付必须由当前 head 决定，故 `binding.result.delivered` 在冻结期返回 `succession_active`，旧 head 返回 `session_not_authority`。
- **恢复换代只对未收到结果的 Binding 派生 unknown**：已 `received`/`delivered`/`absent` 的 Binding 保有原证据，不会因换代丢失；`created` 状态一旦跨越运行时停止或 generation 变化即视为结果证据不足。读取面在停止状态也会派生 `unknown`，但核对只能由运行中的当前 generation/head 执行。
- **`unknown` 不能由新 receive 直接覆盖**：换代后新的外部结果必须通过 `binding.reconciled(outcome='received')` 显式收敛并带 `reconcileRef`；这样可以区分“崩溃后的核对证据”和正常接收，不静默抹掉 unknown 窗口。若过早 reconcile `created` Binding 返回 `binding_state_conflict`。
- **分支只由首事实定义**：分支身份、祖先引用、初始 head 与 Runtime generation 全部在 position 1 的 `thread.created` 内原子发布；不存在可追加谱系的事件，因此不会出现“创建普通线程后再补谱系”的中间可见窗口。`branchThread` 仍先读取源 Thread 已提交前缀计算 `sourcePrefixDigest`，但跨 Thread 的祖先存在性/摘要匹配由 `branchThread` 控制器负责；纯契约层只校验 `branchOf` 形状与自指拒绝。
- **通知位置不是事实来源**：通知只触发按位置读取权威事实；通知内容若带 `eventId` 必须匹配账本，但即使匹配也会以账本 payload 为准。中间进度通知可以丢弃，最终以 `cursor === through` 与账本对齐。业务处理失败不回滚已写事实，但游标不前进，重试会再次处理该位置。
- **快照格式**：新事件只扩展折叠状态中的 Binding/谱系字段；快照状态校验仍只缓存控制字段并用权威前缀独立折叠对照，因此旧快照可安全失效回退，新投影不读快照。`formatVersion` 保持 4。
- **未决语义**：Binding 的取消/过期/重绑策略、外部结果内容与模型上下文块/工具结果的关联、分支创建时的上下文片段选择、跨进程/多消费者游标协调与持久化格式，留给后续工单或宿主；本切片只提供 Core 关系契约、真实可调用入口与断线对账原语。

## 3. 验证证据与未覆盖边界

### 已运行命令（2026-12-27，WO-06 完成后）

| 命令 | 结果 |
|---|---|
| `npm run test:thread-owned:controlled`（`maxWorkers=8`，不调高超时/不减少覆盖） | 通过：18 个测试文件、78 项测试（固定 + fast-check + 子进程），0 失败 |
| `npm test -w @agentdevjs/core -- test/thread-owned/binding-branch-process.test.ts` | 通过：2 项真实子进程测试（发布前/后终止、重试、并发与冲突、事后谱系拒绝） |
| `npm test -w @agentdevjs/core -- test/thread-owned/binding-branch-contract.test.ts test/thread-owned/binding-branch-properties.test.ts test/thread-owned/binding-branch-store-properties.test.ts` | 通过：12 项 WO-06 定向固定/性质测试 |
| `npm test -w @agentdevjs/core -- test/thread-owned`（默认并发） | 本机 Windows 下 18 个真实存储测试文件并行 fsync 时，既有 WO-03/WO-05 固定/性质测试会触达默认 5s 或已有 60s 超时；仅运行既有 14 个文件（64 项）默认并发通过。未修改既有测试超时或覆盖，改用受控并发入口全量通过；该超时归因于并行磁盘争用，未观测到行为断言失败。调查与复现命令见 [测试并发与 fsync 争用调查](../investigations/2026-12-27-agentdev-030-test-fsync-concurrency.md)。 |
| `npm run typecheck -w @agentdevjs/core` | 通过：`tsc --noEmit` 退出码 0 |
| `npm run build -w @agentdevjs/core` | 通过：tsup ESM 与 DTS 构建成功，退出码 0 |
| `git diff --check` | 通过：退出码 0（无空白错误；仅本地 LF/CRLF 提示） |
| `npx tsc --noEmit --strict --target ES2022 --module ESNext --moduleResolution bundler --esModuleInterop --skipLibCheck --types vitest/globals,node packages/core/test/thread-owned/*.ts packages/core/test/thread-owned/fixtures/*.ts packages/core/src/core/thread-owned/*.ts` | 通过：退出码 0 |

说明：测试运行器与 fast-check 来自现有依赖；未新增依赖。`npm run test:thread-owned:controlled` 是受控并发入口（默认 `maxWorkers=8`，可通过 `THREAD_OWNED_MAX_WORKERS` 覆盖），仅限制 worker 并发，不修改 `testTimeout` 或测试覆盖。既有 WO-01 至 WO-05 测试保持通过，覆盖未削减。

### 测试资产与判据

- `packages/core/test/thread-owned/binding-branch-contract.test.ts`（10 项固定）：
  - 跨 Session 接续的 Binding 归属与外部工作不重复创建（`bindingId`/外部身份冲突）、接续冻结期程序接收与旧 head 交付拒绝、新 head 模型交付、程序/模型已知与交付/核对引用；
  - 接收者/未知 Binding/错误状态/错误摘要/重复结果/旧代 fence 拒绝，确认拒绝不追加事实；
  - 停机/恢复换代后 `unknown` 与 `pendingReconciliationIds` 派生、直接接收被拒、旧代核对拒绝、显式 `received`/`absent` 核对收敛、核对引用与后续模型交付、普通新 Binding 不能凭空核对；
  - `branchThread` / 首事实独立 Thread（独立 head/Inbox/状态/Runtime/authority、`branchOf` 与初始 head 原子首事实、源 Thread 不变、后续追加不改祖先引用）、重复请求 `duplicate`、同键不同内容 `idempotency_conflict`、既有目标 `thread_already_exists`、普通线程拒绝旧 `thread.branched` 事后谱系、首事实自指/非法摘要拒绝；
  - 多 Thread 交错：同 `bindingId`/外部 ID、同输入 ID、同工具 `callId`、同 Feature `(featureId, scope)` 在根与分支独立，结果路由只进目标 Binding/接收者，分支恢复换代与归档不影响源 Thread；
  - 游标对账：重复通知不重复业务、乱序/超前不推进、事件 ID 不符不推进、断线后 `reconcile()` 补齐、再次重连/重复通知不二次执行、并发重复通知串行去重、错误线程/连续但未提交/非法游标边界；
  - 快照重放：提交屏障制造“已发布未投影”的滞后快照，重开后 `snapshot-tail` 命中与零起点重建一致，重启后分支谱系/绑定读取一致，损坏快照回退 `rebuild` 并修复，幂等重放不追加第二份事实。
- `packages/core/test/thread-owned/binding-oracle.ts`：独立参考模型，只扫描已提交事实推导 Binding 创建/接收/交付/核对、有效 `unknown` 状态、待核对列表、分支谱系（只读首事实 `branchOf`）与控制上下文，不调用生产折叠/投影实现。
- `packages/core/test/thread-owned/binding-branch-process.test.ts`（2 项固定，真实子进程；`fixtures/branch-worker.ts` 父子控制行屏障，不使用 sleep）：
  - 发布前终止：目标 Thread 无可见事实，重试以单条 `thread.created` 首事实原子创建（身份、`branchOf`、初始 head/generation 同时可见），再次重试 `duplicate` 且仅一条事实；
  - 发布后终止（投影/回执前）：重开存储后首事实完整、谱系/投影可恢复，重试仍 `duplicate`；
  - 并发创建：同目标不同请求经 `before-publish` 门同步放行后唯一胜者、败者 `thread_already_exists`；同请求并发一 `branched` 一 `duplicate`，目标仅一条首事实；
  - 既有普通线程：覆盖被拒 `thread_already_exists`，旧 `thread.branched` 事后谱系提交返回 `invalid_event`，谱系保持 `false`，源 Thread 不变。
- `packages/core/test/thread-owned/binding-branch-properties.test.ts`（1 条 fast-check，`numRuns: 40`，固定覆盖前置 + 随机尾部）：
  - 独立参考模型驱动纯契约：生成 Binding 建立（含 ID/外部身份冲突）、程序结果接收（含错误接收者/缺失/旧代）、模型交付（含错误接收者/摘要/旧 Session/旧代）、换代核对（`received`/`absent`/缺失/旧代/非 unknown）、Runtime 恢复/停止、连续接续与随机交错；逐步对照控制投影、Binding 投影、分支谱系投影、零起点重建与前缀不变性，并统计实际到达分支；
  - 固定前置确保到达 ID 冲突、外部身份冲突、错误接收者/摘要、旧 Session 交付、stale、停机、恢复核对、absent 等分支；随机尾部覆盖交错状态。
- `packages/core/test/thread-owned/binding-branch-store-properties.test.ts`（1 条 fast-check，`numRuns: 2`，固定分支/尾部 + 随机交错尾部）：
  - 真实 `ThreadEventStore` + `ThreadBindings` + `readBranchLineage` + `recoverThreadRuntime` + 重新打开存储 + `ThreadCursorReconciler`；每次操作断言其它 Thread 前缀不变（隔离）、所有 Thread 的控制/Binding/谱系投影与独立参考一致、磁盘前缀有效；
  - 验证同一外部身份在根与两个分支各自独立建立/接收/交付；分支谱系摘要与祖先位置在根继续追加后保持；提交屏障制造滞后快照并验证 `snapshot-tail` 重放；损坏分支快照回退重建；断线游标对账补齐且重复通知不二次处理。

### 未验证项（不得据此标记性质 verified）

- INV-001、INV-004、INV-012、INV-015 仍保持 `confirmed`：WO-06 已提供 Core 侧实现契约、真实账本/派生投影、分支隔离与不可变祖先、Binding 外围核对/交付证据、独立 reference/真实 store fast-check 与固定回归，可用于 V5 与 V6 场景 1、6、7 的 Core 侧部分；但未执行 WO-08 长链路复验，WO-07 官方包接入尚未完成。
- 本轮未复跑 TLA+/TLC（由派发方负责）；[模型矩阵](../plans/2026-12-27-agentdev-030-tla-model-matrix.md) 的 `ThreadOwnedPersistence` 结果仍只是 V0 设计证据。实现映射说明：TLA `Fork` 对应 `branchThread`（新 Thread + 不可变祖先引用），`Ownership` / `Isolation` 由每 Thread 独立账本、独立 head/Inbox/状态/执行权与 `recordIsolation` 断言映射；模型未对 Binding 与游标对账单独建模，本切片以固定回归、独立参考与真实 store 测试提供证据。
- fast-check 未固定 seed；成功运行只证明生成域内行为，确定性到达分支不能外推为随机域之外的保证。
- 未覆盖边界：未实现跨主机/网络文件系统原子性、租约/宿主认证、断电级目录同步；分支首事实由单次原子发布解决内部可见窗口，但纯契约层不会跨 Thread 校验 `branchOf.sourceThreadId` 存在或摘要匹配（由 `branchThread` 控制器读源账本计算校验；手工构造首事实时需宿主保证）；Binding 无取消/释放/过期/重绑 API；`unknown` 只能由显式 `binding.reconciled` 收敛，外部网络通知的真实重试与平台幂等由宿主适配层负责；游标只在进程内维护，未定义持久化格式、多消费者租约或跨进程原子推进；`ThreadCursorReconciler` 通知处理异常不回滚已提交事实但游标不前进，重试可能重复调用业务处理，宿主需自行保证业务处理去重或幂等；分支不复制/筛选上下文内容，只记录祖先摘要。
