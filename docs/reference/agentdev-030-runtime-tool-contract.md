# AgentDev 0.3.0 Runtime 恢复与工具三态契约（WO-04）

- 日期：2026-12-27
- 状态：WO-04 Runtime generation 恢复、世代 fence、工具执行/交付/未知三态与外部副作用核对接口已实现并带独立判据、性质与真实子进程故障测试；不把任何性质卡片标记为 `verified`，也不提前标全链验收
- 范围：`packages/core/src/core/thread-owned/`、`packages/core/test/thread-owned/`、`packages/core/src/index.ts` 必要导出
- 依据：本仓库 ADR-0002；AgentDevClaw-0.3.0 ADR-0079 D4、D10、不变量 1、2、4、13、14；[WO-04](../dispatch/agentdev-030-work-order-bundle.md)；INV-001、003、010、011；[验证计划 V3/V6 场景 3](../plans/2026-12-27-agentdev-030-verification-and-dispatch-plan.md)
- 行为变化：新增 0.3.0 Runtime 恢复与工具三态接口面；属于 BC-001、BC-002、BC-003、BC-005 的局部实现/验证证据；不修改旧 AgentSession、FileSessionStore、WorkThread 运行路径
- 前置契约：[Thread-Owned 事件与存储契约（WO-01/WO-02/WO-03）](agentdev-030-thread-owned-event-contract.md)

## 1. 接口与所有权边界

WO-04 继续只在 `packages/core/src/core/thread-owned/` 内扩展，不依赖旧 `AgentSession`、`FileSessionStore`、`WorkThread` 或任何持久化存储实现；只使用 Node 内置模块，不新增依赖，也没有接入旧运行路径。

### Runtime 生命周期事件

| kind | payload | 投影/迁移影响 |
|---|---|---|
| `runtime.stopped` | `{ generation, reason }` | 要求 `generation` 等于当前已提交 generation 且运行时为 `running`；置 `runtimeStatus = 'stopped'`、`authority = null`，保留 Thread、head Session、Inbox、历史 head 与接续候选；之后旧 generation 的输入消费/接续/工具写入被拒绝，直到恢复出新 generation |
| `runtime.recovered` | `{ fromGeneration, generation }` | 要求 `fromGeneration === 当前 generation` 且 `generation === fromGeneration + 1`；置 `runtimeStatus = 'running'` 并推进 generation；保持 Thread、当前 head Session、Inbox、接续候选与历史 head 不变。允许从 `running`（崩溃隐式换代）或 `stopped`（显式停机后重启）进入；不创建新 Session，也不改变接续状态 |

`runtime.recovered` 是唯一能递增 generation 的事实；正常 `succession.*` / `thread.head.advanced` 不改变 generation。`thread.created` 继续记录初始 generation。崩溃本身不伪造提交事实：进程崩溃后已提交前缀仍可能是消亡的 generation，调用方必须以观察到的 `fromGeneration` 调用恢复接口推进到新一代；旧代或重复恢复请求不会追加事实。

### 工具三态事件

| kind | payload | 迁移与证据含义 |
|---|---|---|
| `tool.call.started` | `{ callId, generation, sessionId, toolName }` | 在运行中、未冻结、当前 generation 与当前 head Session 下登记调用开始证据（`started`）；`callId` 在 Thread 内唯一 |
| `tool.result.stored` | `{ callId, generation, sessionId, resultDigest }` | 外部结果已持久化的独立证据；要求调用原始状态为 `started` 且属于当前 generation（跨代未知调用必须先核对）；结果摘要非空 |
| `tool.result.delivered` | `{ callId, generation, sessionId }` | 模型已收到结果的独立证据；要求调用已 `stored`；`stored` 不等于 `delivered`；宿主必须在**实际发给模型的下一次请求包含该目标工具结果且成功取得响应**后才可提交，模型请求失败、进程中止、Hook 删除/跳过结果或无下一次请求时不得确认交付；交付后仍可再次验证 |
| `tool.outcome.reconciled` | `{ callId, generation, sessionId, outcome, resultDigest }` | 显式收敛 `unknown`：`outcome = 'executed'` 必须带结果摘要并转为 `stored`；`outcome = 'absent'` 必须 `resultDigest = null` 并转为 `absent`。只允许读取面为 `unknown` 且当前运行代持有执行权的调用 |

`unknown` 不作为事实伪造或覆盖：读取面在调用原始状态为 `started` 且运行时已 `stopped`、generation 已变化或线程已归档时派生为 `unknown`。`unknown` 不会自动变成 `stored`、`absent`、失败或可重做；只有能力方核对证据触发的 `tool.outcome.reconciled` 才能收敛。`absent`（已核实未发生）不授权自动重做同一 `callId`；重做必须是显式新 `callId` 的新调用。

### Framework Control Projection 与 Tool Outcome Projection

`FrameworkControlProjection` 追加两个字段：

- `runtimeGeneration`：当前 Runtime generation；
- `runtimeStatus`：`'running' | 'stopped'`。

`authority` 在归档、接续冻结或 `runtimeStatus === 'stopped'` 时为 `null`；`runtime.recovered` 恢复执行权时仍受接续冻结约束（冻结期保持 `authority = null`）。`headFrozen` 仍只表示是否处于接续中。

`ToolOutcomeProjection` 与 `ToolCallProjection` 是独立只读读取面：`projectToolOutcomes(prefix)` 与 `ThreadEventStore.readToolOutcomes(threadId)` 始终从已提交事实前缀重建，**不进入快照缓存**，因此不存在陈旧工具缓存冒充真相的问题。调用状态为 `started | unknown | stored | delivered | absent`，字段为 `callId`、`toolName`、`sessionId`、开始 generation、`status` 与 `resultDigest`，顺序与调用登记顺序一致。

### 提交边界、世代 fence 与拒绝原因

- `ThreadEventCommitRequest` 新增可选 `expectedGeneration`（世代 fence）。提供时必须为正安全整数且等于当前已提交 generation，否则在幂等查找之后、顺序/归档/迁移判定之前返回 `stale_generation`。相同幂等键的原请求重试仍先按 duplicate 返回，不会被 fence 误判为新写入。
- `ThreadRuntime` 构造时绑定 `(threadId, sessionId, generation)`，其所有控制、工具与停止请求都携带 `expectedGeneration` 以及（运行时/工具事件）payload generation 与 session；因此旧代不能消费输入、推进接续、执行/存储/交付工具结果、核对或停止运行时。
- 幂等键查找优先于 fence 与顺序判定，保持 WO-01/WO-02 既有重试语义；同键不同内容仍为 `idempotency_conflict`。
- 新增稳定拒绝原因：`stale_generation`、`runtime_not_running`、`runtime_phase_conflict`、`runtime_generation_conflict`、`tool_call_conflict`、`tool_call_not_found`、`tool_state_conflict`。
- 既有事件的跨代/停机隔离：`input.consumed` 与 `succession.requested` / `session.successor.prepared` / `session.successor.ready` / `thread.head.advanced` / `succession.failed` 在运行时停止时返回 `runtime_not_running`；`input.accepted` 与 `thread.archived` 在停止期间仍可提交（输入保留在 Thread Inbox，归档保留边界）。旧代对输入/接续的请求通过请求 fence 返回 `stale_generation`。
- 竞争恢复：`recoverThreadRuntime` 只提交一次 `runtime.recovered`。多个调用方观察到同一 `fromGeneration` 并竞争同一位置时，原子发布只有一个胜者；失败者重新判定时因 `fromGeneration` 已不是当前 generation 得到 `stale_generation`，不会跳号或生成第二份恢复事实。相同幂等键的原恢复请求重试返回同一事实；只有调用方显式以新 generation 发起恢复才生成下一代。

### 真实可调用接口

`packages/core/src/core/thread-owned/runtime.ts` 提供：

- `recoverThreadRuntime({ store, threadId, fromGeneration, meta })`：读取已提交前缀并以 `fromGeneration` 为 fence 提交 `runtime.recovered`；返回 `{ status: 'recovered', fact, projection, fromGeneration, generation }` 或稳定拒绝。
- `ThreadRuntime`：绑定 `(store, threadId, sessionId, generation, runtimeBarrier?)` 的运行代理：
  - 读取：`projection()`、`toolOutcomes()`、`authority()`；
  - 输入/接续：`consumeInput`、`requestSuccession`、`prepareSuccessor`、`markSuccessorReady`、`advanceHead`、`failSuccession`；
  - 工具：`startToolCall`、`recordToolResult`、`deliverToolResult`、`executeToolCall`、`reconcileToolCall`；
  - 运行时：`stop`。
- `executeToolCall({ callId, toolName, input }, adapter, meta)`：先检查执行权（旧代/停止/冻结/非当前 head 不会调用适配器）与 `callId` 未使用；提交开始事实后调用注入的能力方适配器，再提交结果事实。已存在 `callId`（尤其崩溃后的 `unknown`）直接返回 `tool_call_conflict`，绝不静默重做或重新执行副作用。
- `reconcileToolCall(callId, adapter, meta)`：读取当前读取面；非 `unknown` 时返回 `no_reconcile_needed` 且不调用能力方；`unknown` 时向适配器索取证据并提交显式收敛事实。已收敛后重复核对不再追加事实、不再查询能力方。
- `ToolSideEffectAdapter`：
  - `execute(request, checkpoint)`：`request` 含 `threadId`、`callId`、`sessionId`、`generation`、`toolName`、`input` 与稳定副作用幂等键 `toolEffectIdempotencyKey(threadId, callId)`；执行方必须按该键保证至多一次外部副作用；`checkpoint('during-side-effect')` 供确定性故障注入；
  - `reconcile(request)`：只返回能力方证据 `{ outcome: 'executed', resultDigest }` 或 `{ outcome: 'absent' }`；Core 不读取、不猜测外部副作用，缺少结果摘要的 executed 证据会显式抛出 `ThreadOwnedValidationError`。
- `RuntimeBarrier`（`after-call-started` / `during-side-effect` / `after-side-effect` / `after-result-stored` / `before-delivery` / `after-delivery`）：仅供确定性观测/故障注入，不是业务事实；`deliverToolResult` 在屏障前完成执行权与 `stored` 前置检查，避免对无效调用误触发故障点。

### 快照格式 v4

`projection.json` 的 `formatVersion` 升为 `4`，折叠状态追加 `runtimeStatus`，摘要数组同步包含该字段；读取时独立用权威前缀折叠并逐字段比对，自洽但 `runtimeStatus` 错写的缓存按失效回退重建。`formatVersion` 不为 4 的旧缓存一律失效回退，不作为兼容输入。工具三态不在快照中缓存。

### 公共导出（最小面）

`packages/core/src/index.ts` 在 WO-01/02/03 导出面之外新增：

- 值：`ThreadRuntime`、`recoverThreadRuntime`、`projectToolOutcomes`、`toolEffectIdempotencyKey`；
- 类型：`RuntimeStatus`、`RuntimeStoppedPayload`、`RuntimeRecoveredPayload`、`RuntimeRecoveryOptions`、`RuntimeRecoveryResult`、`RuntimeFactMeta`、`RuntimeAuthorityCheck`、`RuntimeBarrier`、`RuntimeBarrierPhase`、`RuntimeBarrierContext`、`ThreadRuntimeOptions`、`ToolCallStatus`、`ToolCallStartedPayload`、`ToolResultStoredPayload`、`ToolResultDeliveredPayload`、`ToolOutcomeReconciledPayload`、`ToolReconcileOutcome`、`ToolCallProjection`、`ToolOutcomeProjection`、`ToolEffectRequest`、`ToolEffectCheckpoint`、`ToolEffectResult`、`ToolReconcileRequest`、`ToolReconcileEvidence`、`ToolSideEffectAdapter`、`ToolCallRunResult`、`ToolReconcileResult`。

未把旧运行路径改成消费该契约，也没有新增依赖或其他包改动。

## 2. 设计边界与未决语义

### WO-04 明确不做

- 不做 WO-05 FeatureStateVersion / CompositionRevision / Hook 关联；
- 不做 WO-06 Binding、branch 隔离或外部工作路由；工具结果跨接续写入当前 head 的规则仅保证“当前 head 负责写入”，Binding 归属与接收者核对留给 WO-06；
- 不改旧 `AgentSession`、`FileSessionStore`、`WorkThread` 或它们的数据格式；
- 不实现租约、跨主机锁、真实宿主认证、跨进程跨主机存储原子性或断电级目录同步；`sessionId` / `generation` 是调用方声明与 fence 约束，不是密码学认证；
- 不实现工具调用的输入/参数持久化（`tool.call.started` 只保存 `toolName` 与身份；`input` 仅传给适配器而不入账本）、结果正文持久化（只保存 `resultDigest`）或模型请求正文记录；
- 不实现工具自动重试、自动重做、自动核对、自动交付；`reconcileToolCall` / `deliverToolResult` 都必须由调用方显式调用；
- 不把 `runtime.stopped` 当作崩溃的必要事实：崩溃进程不会提交它，恢复接口允许从 `running` 进入新一代；`runtime.stopped` 用于显式停机撤权；
- 不实现旧代请求在纯契约入口之外的宿主拦截；fence 由真实可调用运行时代理与 payload generation 共同承担，见下方边界。

### 最小选择与未决语义

- **fence 的作用边界**：`commitThreadEvent` 是纯事实契约，现有 `input.consumed`、`succession.*` 事实 payload 不携带 generation（保持 WO-01/03 事实形状兼容），它们的跨代请求隔离依赖 `ThreadEventCommitRequest.expectedGeneration`。`ThreadRuntime` 的所有调用都会填充该字段；直接调用纯契约并省略 `expectedGeneration` 等价于“不提世代主张的底层调用”，不由 fence 保护。新事件（`runtime.*` 与 `tool.*`）的 generation 写入 payload，因此在账本重放与快照校验中也会被独立检查。
- **崩溃未提交 stop 的可观察状态**：进程崩溃但尚未恢复前，已提交前缀仍显示原 generation 处于 `running`，尚未跨越字段的工具调用仍是 `started`；调用 `recoverThreadRuntime` 推进 generation 后，无结果证据的 `started` 调用才由读取面派生为 `unknown`，随后才能核对。这是“恢复先建立新代，再收敛未知”的显式协议，不把崩溃前内存状态当成事实。
- **工具调用跨 Session 接续**：`tool.result.stored` / `delivered` / `outcome.reconciled` 只要求 payload session 等于当前权威 head 且未冻结，不要求等于调用开始时的 session；因此交接后新 head 可以记录延迟返回的外部结果（为 WO-06 留出空间）。调用开始时的 session 仍记录在 `tool.call.started` 中供回查。
- **交付证据的正向条件**：`tool.result.delivered` 不是“结果已写入上下文”的同义词。宿主应在**实际模型请求（包含目标工具结果）成功取得响应**之后才提交；已存结果在确认前保持 `stored`，不得由模型请求失败、进程中止、Hook 删除/跳过工具消息或没有下一次请求（如 StepFinish guard 拒绝、`maxSteps` 用尽）伪造为 `delivered`。旧代/失权提交被 fence 拒绝且不重做副作用。宿主实现与真实进程窗口回归见 [WO-08 验收报告](agentdev-030-wo08-acceptance-report.md)。
- **`unknown` 与归档**：线程归档时仍 `started` 的调用在读取面派生为 `unknown`；归档后不再接受追加事实（包括核对、交付），其最终处置留给宿主/后续裁决。本文不新增归档后收敛通道。
- **并发与重复调用**：`executeToolCall` 允许多个不同 `callId` 共用运行时；同 `callId` 的并发执行由开始事实原子发布与调用前置检查裁决，只有一个能进入副作用；能力方幂等键仍提供第二道保护。`reconcileToolCall` 并发收敛同一 `unknown` 调用时，提交以已提交前缀重新判定，后到者得到 `tool_state_conflict` 或同键 `duplicate`，不会产生第二份收敛事实。
- **适配器可信边界**：Core 信任适配器返回的证据形状与摘要语义；适配器自身的幂等、外部系统原子性和结果摘要真实性属于宿主/能力方责任。证据字段非法时 Core 显式拒绝而不落事实。
- **错误证据与未变更前缀**：`reconcileToolCall` 查询能力方后若证据形状非法会抛出 `ThreadOwnedValidationError`，不提交事实、不改变 `unknown` 状态；调用方可修复适配器后显式重试核对。
- **快照 v4 不兼容旧缓存**：v3 及更早缓存一律失效并从事实前缀重建；没有迁移/兼容读取逻辑。
- **未决语义**：工具调用 `absent` 之后是否应禁止由宿主用同 `callId` 自动重试已在契约层禁止（`tool_call_conflict`），但“显式新 `callId` 重做”的外部业务幂等与审计归属不在 Core 定义；跨接续结果交付给哪个 Session 的模型可见表面由后续 WO-06/宿主的 Binding 与模型请求组装决定。

## 3. 验证证据与未覆盖边界

### 已运行命令（2026-12-27，WO-04 完成后）

| 命令 | 结果 |
|---|---|
| `npm test -w @agentdevjs/core -- test/thread-owned` | 通过：11 个测试文件、56 项测试（固定 + fast-check），0 失败 |
| `npm run typecheck -w @agentdevjs/core` | 通过：`tsc --noEmit` 退出码 0 |
| `npm run build -w @agentdevjs/core` | 通过：tsup ESM 与 DTS 构建成功，退出码 0 |
| `git diff --check` | 通过：退出码 0（无空白错误；仅本地 LF/CRLF 提示） |
| `npx tsc --noEmit --strict --target ES2022 --module ESNext --moduleResolution bundler --esModuleInterop --skipLibCheck --types vitest/globals,node packages/core/test/thread-owned/*.ts packages/core/test/thread-owned/fixtures/*.ts packages/core/src/core/thread-owned/*.ts` | 通过：退出码 0 |

说明：仓库现有 `packages/core/tsconfig.test.json` 将 `test/**/*` 纳入但继承 `rootDir: ./src`，直接运行会产生既有 `TS6059` 配置错误，与本工单无关；因此测试文件类型另行用上述直接 tsc 命令核对（不修改既有配置）。测试运行器与 fast-check 来自现有依赖；子进程替身使用既有 `tsx` devDependency 经 Node `--import`/`--loader` 加载，不新增依赖。既有 WO-01/02/03 测试已适配投影新增 `runtimeGeneration` / `runtimeStatus` 与快照 `formatVersion: 4`（含测试内摘要重算辅助），覆盖保持不变。

### 测试资产与判据

- `packages/core/test/thread-owned/runtime-contract.test.ts`（6 项固定）：
  - 停机撤权、Inbox 守恒、恢复换代保持 Thread/当前 Session/接续候选，旧代对输入/接续/工具/停止请求全部 `stale_generation` 且不调用适配器；
  - 恢复 payload 校验、错误 `fromGeneration`、跳号、原幂等键重试与显式连续恢复；
  - 工具 `started`/`stored`/`delivered` 证据分离、重复交付/重复执行拒绝、跨代 `unknown` 不能直接存储或交付、`executed`/`absent` 核对收敛、重复核对 no-op 且不再调用能力方、非法证据不落事实、重复恢复不重做；
  - 真实 store 并发（屏障同步）竞争恢复只有一个胜者，迟到旧代恢复不能生成第三代，胜者原请求重试为同一事实；
  - 快照 v4 保存 `runtimeStatus`，自洽但状态错误的快照失效回退；工具三态不进入快照且始终与权威前缀一致；
  - 归档后 `started` 调用派生 `unknown` 且明确拒绝后续核对/执行。
- `packages/core/test/thread-owned/runtime-properties.test.ts`（2 条 fast-check）：
  - 独立参考状态机（`numRuns: 100`，覆盖序列 + 随机 10–20 步）：逐步自算期望状态与拒绝原因，对照生产 `commitThreadEvent`、投影、零起点重建、`validateCommittedPrefix`、工具三态读取面；覆盖世代 fence、`runtime_not_running` / `runtime_phase_conflict` / `runtime_generation_conflict`、输入与接续跨代隔离、工具 started/stored/delivered/absent/unknown、核对收敛及 `tool_*` 冲突原因，并统计实际到达分支；
  - 真实 store + `ThreadRuntime` + 外部副作用见证（`numRuns: 5`，覆盖序列 + 随机操作）：通过 `runtimeBarrier` 抛错模拟启动后/执行中/生效后/存结果后/交付前后崩溃窗口，验证参考状态、外部计数（每 `callId` 副作用 ≤ 1、适配器执行调用 ≤ 1、`stored/delivered` 必有副作用、`absent` 必无副作用）、重复恢复不增副作用、旧代请求拒绝、重启与快照丢弃重建、`executeToolCall` 对已存在调用不再调用适配器；统计提交、核对、崩溃窗口、重启与重建分支的实际到达次数。
- `packages/core/test/thread-owned/runtime-process.test.ts`（6 项固定，真实子进程；`fixtures/runtime-worker.ts` 父进程控制行屏障，不使用 sleep；`fixtures/file-effect-adapter.ts` 把外部副作用计数与调用日志放在独立目录）：
  - 副作用前（`after-call-started`）与执行中（`during-side-effect`）终止：外部计数 0，重开恢复后派生 `unknown`，旧代输入/接续/工具拒绝，能力方核对 `absent` 后显式收敛；重复恢复/核对不再调用能力方，同 `callId` 不重做，只有显式新 `callId` 才产生新副作用；
  - 生效后存结果前（`after-side-effect`）终止：外部计数 1、调用日志 1，恢复后 `unknown`，核对 `executed` 转为 `stored`；再次恢复仍 `stored`、不自动交付，显式交付后为 `delivered`；重复交付/执行不重做，外部计数保持 1；
  - 存结果后交付前（`before-delivery`）终止：`stored` 已持久化、交付未发生，恢复后为 `stored`（非 `unknown`）且核对 no-op、不再调用能力方；显式交付后 `delivered`；
  - 交付后确认前（`after-delivery`）终止：`delivered` 已持久化，恢复后仍 `delivered`，核对 no-op，再交付/再执行被拒绝，外部计数保持 1；
  - 恢复提交前终止无可见恢复事实、重试只生成一代；恢复发布后投影前终止持久生效，`snapshot-tail` 恢复一致，原幂等键重试同一事实、迟到旧代恢复拒绝；
  - 3 个真实进程在 `before-publish` 门控下竞争恢复：恰好 1 个恢复成功、2 个 `stale_generation`，账本仅有 1 条 `runtime.recovered`、generation 只推进一代，迟到请求与胜者重试均不会生成第三代。

### 未验证项（不得据此标记性质 verified）

- INV-001、INV-003、INV-010、INV-011 仍保持 `confirmed`：WO-04 已提供 Core 侧实现契约、真实账本/快照 v4/重放、独立 reference fast-check、固定回归、真实子进程屏障故障、外部副作用计数与竞争恢复唯一胜者的局部证据，可用于 V3 与 V6 场景 3 的 Core 侧部分；但未执行 WO-08 的长链路复验，且 WO-05 的 Composition/Feature 状态、WO-06 的 Binding/branch 与 WO-07 官方包接入尚未完成。
- 本轮未复跑 TLA+/TLC（由派发方负责）；[模型矩阵](../plans/2026-12-27-agentdev-030-tla-model-matrix.md) 的 `RuntimeRecovery` / `ToolOutcome` 结果仍只是 V0 设计证据。实现状态映射说明：TLA `Stop` 对应 `runtime.stopped`，`Restart` 对应 `runtime.recovered`（实现额外允许从 `running` 隐式崩溃恢复）；TLA `Start` / `Persist` / `Deliver` 对应 `tool.call.started` / `tool.result.stored` / `tool.result.delivered`；TLA `Crash` 在实现中由“恢复推进 generation”与读取面派生 `unknown` 表达；TLA `Reconcile` 对应 `tool.outcome.reconciled`；TLA `Effect` 的外部计数只由适配器/外部见证持有，不进入 Core 状态。
- fast-check 未固定 seed；失败时按 fast-check 输出保留 seed、path 与最小命令序列；成功运行只证明生成域内行为，确定性到达分支不能外推为随机域之外的保证。第二组性质的崩溃窗口通过 `runtimeBarrier` 抛错模拟；真实进程终止由 `runtime-process` 覆盖。
- 未做官方运行包接入、旧数据边界审计、真实断电、网络文件系统、跨主机恢复、租约/宿主认证或 Claw UI；工具适配器真实外部平台调用不在本工单正确性前提内。
- 未覆盖边界：纯契约底层调用可省略 `expectedGeneration`（无世代主张）；崩溃进程未提交 stop 时账本在恢复前仍显示旧代 `running`；工具输入/结果正文不入账本；归档后 `unknown` 无收敛通道；最高位置事实文件被删除且无缺号时仍退化为更短有效历史；`tmp/` 孤儿不自动清理；快照独立校验仍需重放前缀；事件文件无签名。
