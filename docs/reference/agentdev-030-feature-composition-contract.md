# AgentDev 0.3.0 Feature 状态与装配历史契约（WO-05）

- 日期：2026-12-27
- 状态：WO-05 FeatureStateVersion、Feature State View、CompositionRevision 四维身份、热重载候选/验证/提交/回退、决策回指与行为 Hook 关联已实现并带独立判据、性质与真实存储证据；不把任何性质卡片标记为 `verified`，也不提前标全链验收
- 范围：`packages/core/src/core/thread-owned/`、`packages/core/test/thread-owned/`、`packages/core/src/index.ts` 必要导出
- 依据：本仓库 ADR-0002；AgentDevClaw-0.3.0 ADR-0079 D5、D6、D7；[WO-05](../dispatch/agentdev-030-work-order-bundle.md)；INV-008、012、013、014；[验证计划 V4/V6 场景 4、5](../plans/2026-12-27-agentdev-030-verification-and-dispatch-plan.md)；[FeatureReferences 模型](../plans/2026-12-27-agentdev-030-tla-model-matrix.md)
- 行为变化：新增 0.3.0 Feature 状态与装配历史接口面；属于 BC-001、BC-006、BC-007 的局部实现/验证证据；不修改旧 AgentSession、FileSessionStore、WorkThread 运行路径
- 前置契约：[Thread-Owned 事件与存储契约（WO-01/WO-02/WO-03）](agentdev-030-thread-owned-event-contract.md)、[Runtime 恢复与工具三态契约（WO-04）](agentdev-030-runtime-tool-contract.md)

## 1. 接口与所有权边界

WO-05 继续只在 `packages/core/src/core/thread-owned/` 内扩展：事件类型与折叠/投影契约位于 `types.ts`、`contract.ts`，真实可调用控制器与只读投影位于 `feature-composition.ts`；不依赖旧 `AgentSession`、`FileSessionStore`、`WorkThread` 或旧快照 codec，不新增依赖，也不接入旧运行路径。

### 新增事件

| kind | payload | 折叠/判定影响 |
|---|---|---|
| `feature.state.captured` | `{ featureId, scope, version, parentVersion, source: { sessionId, generation }, restoreReason, snapshot }` | 在运行中、未冻结、当前 generation 与 head Session 下登记 Feature 状态版本；`(featureId, scope)` 内版本从 1 连续递增、`parentVersion` 必须为上一版本（首版为 `null`）；`snapshot` 是排序键、深拷贝并冻结的 JSON 值快照；同时把该 scope 的视图置为 `live`，`actor` 记录本次捕获的 Runtime 身份 |
| `feature.state.restored` | `{ featureId, scope, version, source, restoreReason, status, detail, sessionId, generation }` | 显式恢复结果事实；`status = restored` 要求版本存在、来源与版本来源完全一致、父版本链完整，视图回指该版本与来源；`unproven` / `migration_failed` / `stateless` 只记录降级状态，视图版本与来源为 `null`；`stateless` 要求 `version` 与 `source` 为 `null`；`unproven` / `migration_failed` 必须带非空 `detail` |
| `composition.revision.staged` | `{ revision, digest, declaredVersions, implementationIdentity, behaviorIdentity, axSurface, sessionId, generation }` | 暂存热重载候选；必须已有有效 revision、无活动候选、`revision = 有效 revision + 1`，`digest` 必须等于四维内容摘要；候选不是有效装配 |
| `composition.revision.committed` | 同 staged 形状 | 无有效 revision 时只允许引导 revision 1；否则必须匹配当前 staged 候选的 revision 与 digest，提交后清空候选并追加有效 revision |
| `composition.revision.rolled_back` | `{ revision, digest, reason, sessionId, generation }` | 必须有活动候选且 revision/digest 匹配；记录回退原因与候选身份、清空候选，有效 revision 不变 |
| `decision.recorded` | `{ decisionId, sessionId, generation, compositionRevision, featureStateRefs }` | `decisionId` 在 Thread 内唯一；要求当前有效 revision 与 payload 一致；至少一个非空 `featureStateRefs`，每个引用必须指向存在的版本且该 `(featureId, scope)` 的有效视图为 `live`/`restored` 且版本、来源一致 |
| `hook.effect.recorded` | `{ hookName, effect, target: { kind: 'decision' | 'tool-call', id }, compositionRevision, detail, sessionId, generation }` | 只接受行为效果 `allow` / `deny` / `rewrite` / `error` / `retry`；`observe` 与其它值被纯契约拒绝；要求当前有效 revision 一致；`target.kind = decision` 时决策必须已提交，`tool-call` 允许指向尚未 start 的调用尝试（例如 guard deny 阻止 start）；`detail` 为深拷贝 JSON 值 |

新增稳定拒绝原因：`feature_state_not_found`、`feature_state_conflict`、`feature_state_scope_mismatch`、`feature_state_source_missing`、`feature_state_parent_missing`、`feature_state_view_unavailable`、`composition_revision_not_ready`、`composition_revision_conflict`、`composition_revision_mismatch`、`composition_candidate_active`、`composition_candidate_not_staged`、`composition_candidate_mismatch`、`decision_conflict`、`hook_target_not_found`。所有新事件都要求运行中、未冻结、当前 head Session 与当前 generation（`expectedGeneration` fence 与 payload 身份共同校验）；旧代/错误 Session 请求不追加事实。运行停止、归档与旧事件的隔离语义沿用 WO-01 至 WO-04。

### Feature 状态版本、来源与视图语义

- **版本链**：版本号按 `(featureId, scope)` 独立从 1 递增；不同 scope 的状态不会互相冒充，跨 scope 恢复返回 `feature_state_scope_mismatch`。`featureId`、`scope`、`version`、`parentVersion`、`source`、`restoreReason` 与 `snapshot` 均来自已提交事实，Core 不解释 `snapshot` 私有字段。
- **来源与父版本**：`source` 必须是非空 Session 与正 generation；捕获时同时作为 Runtime 身份校验。恢复事件要求的 `source` 必须与目标版本的 `source` 完全一致，否则返回 `feature_state_source_missing`；版本父链必须连续到版本 1，否则拒绝 `feature_state_parent_missing`。捕获版本 2 时若 `parentVersion` 缺失/错误同样拒绝。
- **上下文失效**：`live` / `restored` 视图绑定最近一次捕获/恢复动作的 `actor = { sessionId, generation }`。当 Thread head Session 变化（正常接续）或 Runtime generation 变化（恢复）后，读取面自动把该视图降级为 `unproven`（`reason = 'context_changed'`、版本与来源为 `null`），必须由新上下文中的显式恢复事实才能重新连续；旧代写入仍被 fence 拒绝。
- **状态区分**：`restored` 表示有显式来源/父链/适配器证明的连续视图；`unproven` 表示缺少迁移证据或父版本证据；`migration_failed` 表示适配器显式失败或抛错；`stateless` 表示 Feature 显式声明无业务状态；后三者都不暴露版本/来源，不伪装为连续。`source` 缺失/不匹配属于拒绝，不落事实；有效视图在上下文变化后本就不会继续连续。
- **值隔离**：输入 `snapshot` 与 `detail`、装配参数/返回契约在首个 `await` 前深拷贝（对象键排序），事件提交时再次规范化、深冻结；投影读取时按次克隆值快照，调用方与读取结果都不能修改账本或后续读取。`FeatureStateVersion` 的 `snapshot`、`CompositionRevision` 的 `axSurface` 与 `HookEffectRecordedPayload.detail` 均遵循值快照语义。

### CompositionRevision 四维身份与热重载

- 四维分别保存：`declaredVersions`（包/声明版本，名称+版本，唯一名称）、`implementationIdentity`（实际实现身份）、`behaviorIdentity`（有效行为身份）、`axSurface`（模型可见表面：工具名、description、parameters、returnContract，工具名唯一）。
- `compositionRevisionDigest(spec)` 对四维内容做规范 JSON（对象键排序）SHA-256；修改任意一维都会改变 digest 与新 revision，历史 revision 保持不变。digest 在纯契约层重新计算并校验，调用方不能自洽伪造。
- 热重载流程：`stageCompositionCandidate` 暂存下一 revision 候选（有效 revision 不变）→ `commitCompositionCandidate(validator)` 运行隔离副本上的校验器，通过则提交为有效 revision，失败/抛错则提交 `rolled_back` 并清空候选 → 或显式 `rollbackCompositionCandidate`。候选活动期间不得重复 stage；无候选不得提交/回退；无有效 revision 不得 stage。校验器返回值非法时显式抛出 `ThreadOwnedValidationError`，不落事实。
- 决策读取面把 `decision.recorded` 的 `compositionRevision` 解析回当时的完整 `CompositionRevision`；后续热重载不改变历史决策的解析结果。

### 行为 Hook 关联

- `ThreadFeatureComposition.recordHookEffect` 对 `observe` 直接返回 `{ status: 'not_recorded', reason: 'observe_only' }`，不读不写事实；纯契约层收到 `observe` 也以 `invalid_event` 拒绝，避免把纯观察固化成业务事实。
- 行为效果（允许、拒绝、改写、异常、重试）必须关联具体决策或工具调用尝试，并绑定当前有效 CompositionRevision 与 Runtime 身份；`target.kind = decision` 校验决策存在；`detail` 深拷贝冻结，读取投影按次克隆。`hook.effect.recorded` 不改变控制状态，也不替代决策/工具事实。

### 只读投影与真实可调用接口

`packages/core/src/core/thread-owned/feature-composition.ts` 导出：

- 纯投影：`projectFeatureStates(prefix)`、`projectComposition(prefix)`、`projectDecisions(prefix)`、`projectHookEffects(prefix)`；均从已提交前缀重建，不读取快照缓存。`FeatureStateProjection` 返回按提交顺序的版本与按 `(featureId, scope)` 排序的有效视图；`CompositionProjection` 分开 `effectiveRevision`、`candidateRevision`、`revisions` 与 `rollbacks`；`DecisionProjection` 解析历史 revision 与状态版本来源；`HookEffectProjection` 返回关联目标。
- `compositionRevisionDigest(spec)`：四维身份摘要。
- `ThreadFeatureComposition`：绑定 `(store, threadId, sessionId, generation)` 的真实可调用控制器：
  - `captureFeatureState(input, meta)`：深拷贝快照、自动接续版本/父版本并提交；
  - `restoreFeatureState(input, meta)`：校验 scope、显式来源/父版本证据，调用注入的 `FeatureStateAdapter.restore(request)` 获取 `proven` / `stateless` / `failed` 证据（缺适配器显式降级为 `unproven`），提交恢复事实；适配器收到隔离的 `request.snapshot` 副本；证据形状非法时抛出 `ThreadOwnedValidationError` 且不落事实；
  - `establishComposition(spec, meta)`、`stageCompositionCandidate(spec, meta)`、`commitCompositionCandidate(validator, meta)`、`rollbackCompositionCandidate(reason, meta)`；
  - `recordDecision(input, meta)`：缺省自动引用当前全部连续视图；无连续视图时拒绝；
  - `recordHookEffect(input, meta)`：纯观察返回 `not_recorded`，行为结果提交关联事实；
  - 只读方法：`featureStates()`、`composition()`、`decisions()`、`hookEffects()`。
- `ThreadEventStore` 追加：`readFeatureStates(threadId)`、`readComposition(threadId)`、`readDecisions(threadId)`、`readHookEffects(threadId)`，均从已提交事实重建。

### 公共导出（最小面）

`packages/core/src/index.ts` 新增：

- 值：`ThreadFeatureComposition`、`projectFeatureStates`、`projectComposition`、`projectDecisions`、`projectHookEffects`、`compositionRevisionDigest`；
- 类型：`ThreadFeatureCompositionOptions`、`FeatureStateSource`、`FeatureStateViewStatus`、`FeatureStateRestoreStatus`、`FeatureStateVersionRef`、`FeatureStateCapturedPayload`、`FeatureStateRestoredPayload`、`FeatureStateVersionProjection`、`FeatureStateView`、`FeatureStateProjection`、`FeatureStateAdapter`、`FeatureStateRestoreRequest`、`FeatureStateRestoreEvidence`、`FeatureStateCaptureInput`、`FeatureStateCaptureResult`、`RestoreFeatureStateInput`、`FeatureStateRestoreResult`、`CompositionDeclaredVersion`、`AxSurfaceEntry`、`CompositionRevisionSpec`、`CompositionRevision`、`CompositionRevisionStagedPayload`、`CompositionRevisionCommittedPayload`、`CompositionRevisionRolledBackPayload`、`CompositionProjection`、`CompositionRollbackRecord`、`CompositionValidator`、`CompositionValidatorResult`、`CompositionCommitResult`、`CompositionStageResult`、`CompositionRollbackResult`、`DecisionRecordedPayload`、`DecisionRecordProjection`、`DecisionProjection`、`DecisionRecordResult`、`RecordDecisionInput`、`HookBehaviorEffect`、`HookEffectKind`、`HookEffectTarget`、`HookEffectRecordedPayload`、`HookEffectRecordProjection`、`HookEffectProjection`、`HookEffectResult`、`RecordHookEffectInput`。

未把旧运行路径改成消费该契约，也没有新增依赖或其他包改动。

## 2. 设计边界与未决语义

### WO-05 明确不做

- 不做 WO-06 Binding、branch 隔离或外部工作路由；
- 不改旧 `AgentSession`、`FileSessionStore`、`WorkThread` 或它们的数据格式；
- 不解释 Feature 私有业务字段，不强制 Feature 采用事件溯源；Core 只保存状态版本关系与值快照；
- 不自动恢复 Feature 状态、不自动迁移、不自动重试适配器；没有证明时只显式降级；
- 不实现跨主机租约、密码学认证、断电级同步；`sessionId` / `generation` 仍是调用方声明与 fence；
- 不把纯观察 Hook 变成业务事实，也不实现 Hook 执行引擎或模型请求改写管线；本切片只保存可关联结果事实；
- 不缓存新读取面到投影快照：`FeatureStateProjection`、`CompositionProjection`、`DecisionProjection`、`HookEffectProjection` 与工具三态一样始终从权威事实前缀重建，因此快照格式保持 v4（控制字段校验不变），不存在新字段的陈旧缓存冒充真相。

### 最小选择与未决语义

- **恢复需要显式证明**：即使版本 1 自身来自本 Thread，上下文变化（接续/恢复换代）后视图也会降级为 `context_changed`；`restoreFeatureState` 必须收到适配器 `proven` 证据才恢复连续视图。缺少适配器显式降级为 `unproven`（`missing_migration_evidence`），不是自动接受旧快照。
- **错误 scope / 缺来源优先拒绝**：恢复目标 scope 没有任何捕获版本时（即使同 feature 在其它 scope 有版本）返回 `feature_state_scope_mismatch`；显式传入 `source: null` 或与版本来源不一致返回 `feature_state_source_missing`，不落事实。由于上下文变化后旧视图已降级，拒绝恢复也不会留下“假连续”。
- **缺父版本证据显式降级**：显式传入的 `parentVersion` 与目标版本记录不一致时提交 `unproven`（detail `parent_missing`）并清空视图版本；不把不完整证据当作连续。已提交版本的父链本身在捕获/扫描时严格校验。
- **stateless 与迁移失败的区分**：`stateless` 由适配器显式声明（`version`/`source` 为 `null`，视图 `status = stateless`）；适配器返回 `failed` 或抛错得到 `migration_failed`（`detail` 为原因），两者与 `unproven` 均可区分；API 恢复仍要求该 `(featureId, scope)` 已有捕获版本，用于保证 scope 归属与目标定位，不在无版本 scope 上空降无状态状态。
- **恢复不创建新版本**：恢复引用既有 `FeatureStateVersion`；`FeatureStateVersion.restoreReason` 记录版本创建/恢复语义原因（捕获默认 `captured`），恢复事件另有 `restoreReason` 说明本次恢复原因。版本链只由捕获追加，重启/回放不改变历史版本。
- **决策的 Feature 视图约束**：`recordDecision` 缺省引用当前全部连续（`live`/`restored`）视图；没有连续视图时拒绝 `feature_state_view_unavailable`。显式传入 `featureStateRefs` 时，每个引用必须与当前视图版本/来源一致，旧版本或降级视图引用被拒绝。`stateless` 与降级视图不会被当作连续状态引用。
- **工具调用目标的可选存在性**：`hook.effect.recorded.target.kind = tool-call` 不要求 `tool.call.started` 已提交，因为 guard `deny`/`allow` 可能发生在副作用开始前（尤其 deny 阻止 start）；`decision` 目标必须已提交，避免关联悬空决策。
- **组合资格与历史**：冲突修订候选失败仍以 `composition.revision.rolled_back` 事实记录 revision/digest/reason，但不进入 `revisions`；有效 revision 只由 `composition.revision.committed` 追加。`rejected candidate` 不改变后续可重试的 `revision = effective + 1`。
- **快照格式与失效**：`projection.json` 仍为 `formatVersion: 4`；新事件扩展了折叠状态，但快照只缓存既有控制字段，读取时仍以权威前缀重新折叠并校验快照；新读取面不读快照。`v3` 及更早缓存仍按失效回退。
- **未决语义**：多个 Feature 的跨 scope 依赖、Feature 私有状态迁移策略、hook 结果向模型请求的编译、决策与 `ContextBlock`/工具调用的完整内容关联、以及装配热重载与真实 Feature 实例生命周期的对接留给后续工单/宿主；本切片只提供 Core 关系契约与可调用入口。

## 3. 验证证据与未覆盖边界

### 已运行命令（2026-12-27，WO-05 完成后）

| 命令 | 结果 |
|---|---|
| `npm test -w @agentdevjs/core -- test/thread-owned` | 通过：14 个测试文件、64 项测试（固定 + fast-check），0 失败 |
| `npm run typecheck -w @agentdevjs/core` | 通过：`tsc --noEmit` 退出码 0 |
| `npm run build -w @agentdevjs/core` | 通过：tsup ESM 与 DTS 构建成功，退出码 0 |
| `git diff --check` | 通过：退出码 0（无空白错误；仅本地 LF/CRLF 提示） |
| `npx tsc --noEmit --strict --target ES2022 --module ESNext --moduleResolution bundler --esModuleInterop --skipLibCheck --types vitest/globals,node packages/core/test/thread-owned/*.ts packages/core/test/thread-owned/fixtures/*.ts packages/core/src/core/thread-owned/*.ts` | 通过：退出码 0 |

说明：测试运行器与 fast-check 来自现有依赖；未新增依赖。既有 WO-01 至 WO-04 测试保持通过，覆盖未削减。

### 测试资产与判据

- `packages/core/test/thread-owned/feature-composition-contract.test.ts`（6 项固定）：
  - 捕获版本/父链/来源/视图回指、输入与读取面嵌套值隔离、scope 独立版本与重启重建；
  - 接续与恢复换代后的上下文降级、旧 Session/旧 generation fence、错误 scope/缺来源拒绝、缺父版本/无适配器/迁移失败/无状态显式降级、证明恢复后视图回指原始来源与决策可记录；
  - 四维（声明版本、实现身份、行为身份、AX surface）分别变更摘要与历史决策回指、候选不替换有效 revision；
  - 热重载校验失败/异常/人工回退、候选活动冲突、无候选操作拒绝、校验器隔离副本与非法返回值；
  - 行为 Hook 允许/拒绝/改写/异常/重试的目标关联、纯观察不落事实与直连契约拒绝、缺失决策目标拒绝、detail 隔离；
  - 纯契约边界：缺来源/缺快照/非法嵌套（循环/非 JSON）、父版本缺失/版本冲突、恢复形状、摘要伪造、候选阶段、决策引用、Hook 目标与 observe。
- `packages/core/test/thread-owned/feature-composition-properties.test.ts`（1 条 fast-check，`numRuns: 80`）：
  - 独立参考模型（`feature-oracle.ts`）驱动纯契约；生成捕获、恢复全部分支、装配候选阶段/提交/回退、决策、行为/观察 Hook、Runtime 恢复换代与旧代请求序列；逐步对照控制投影、Feature 状态投影、装配投影、决策投影、Hook 投影、前缀不变性与零起点重建，并实测到达各分支；
  - 值快照/详情在提交后修改原对象与读取副本均不污染账本。
- `packages/core/test/thread-owned/feature-composition-store-properties.test.ts`（1 条 fast-check，`numRuns: 5`，覆盖前置 + 随机尾部）：
  - 真实 `ThreadEventStore` + `ThreadFeatureComposition` + 适配器/校验器；生成捕获、迁移恢复、候选/回退、决策、Hook、Runtime 恢复、旧代请求与重新打开存储；逐步与独立参考投影、纯函数零起点投影、磁盘事实前缀一致；外部存储重开与替换快照控制器可继续。

### 未验证项（不得据此标记性质 verified）

- INV-008、INV-012、INV-013、INV-014 仍保持 `confirmed`：WO-05 已提供 Core 侧实现契约、真实账本/重启/旧代 fence、独立 reference fast-check、固定回归与值隔离证据，可用于 V4 与 V6 场景 4、5 的 Core 侧部分；但未执行 WO-08 长链路复验，WO-06 Binding/branch 与 WO-07 官方包接入尚未完成。
- 本轮未复跑 TLA+/TLC（由派发方负责）；[模型矩阵](../plans/2026-12-27-agentdev-030-tla-model-matrix.md) 的 `FeatureReferences` 结果仍只是 V0 设计证据。实现映射说明：TLA `Stage` / `Finish(valid)` 对应 `composition.revision.staged` 与 `composition.revision.committed` / `rolled_back`；`Capture` 对应 `feature.state.captured`；`Restore(proven)` 对应 `feature.state.restored`（`restored` / `unproven` / `stateless` / `migration_failed`，其中 `unproven` 覆盖无父证据与无迁移证据）；`Decide` 对应 `decision.recorded`；实现额外把 `live` / `restored` 视图与动作 actor 绑定，在 Runtime generation 或 head Session 变化时自动降级，比模型的固定 Runtime 假设更严格。
- fast-check 未固定 seed；成功运行只证明生成域内行为，确定性到达分支不能外推为随机域之外的保证。
- 未覆盖边界：未实现跨主机/网络文件系统原子性、租约/宿主认证、断电级目录同步、真实 Feature 实例迁移执行（只通过适配器接口取证）、Hook 改写对模型请求的编译、多 Feature 间状态依赖、快照对新增折叠字段的独立校验（新读取面从不读快照，快照格式未升级）、以及 `tool-call` Hook 目标与 WO-04 工具调用记录的完整内容关联；`stateless` 恢复要求目标 scope 已有捕获版本；`feature.state.restored` 不创建新状态版本。
