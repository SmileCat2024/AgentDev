# AgentDev 0.3.0 行为变化登记册

- 适用范围：AgentDev Core、官方运行包和 Core 公共契约直接影响的宿主适配
- 状态：WO-01 至 WO-09 已实现并完成既定范围验收；WO-10/11 的旧消息块与全局过滤验收已被 V8 替代。WO-14/15 已实现不可变正文、Session 内只追加、代间编排及真实宿主请求闭环，BC-009 标为 `verified`；Claw 产品接入已落地（详见 AgentDevClaw-0.3.0 ADR-0079 与运行手册）。物理后端 seam 保持不变。
- 上位依据：AgentDevClaw-0.3.0 ADR-0079；本仓库 ADR-0002

## 使用规则

登记册记录 Agent 作者、Feature 作者、宿主维护者或运维人员可以观察到的行为变化。每条变化必须关联架构决策、公共契约或不变量，并在实现后补充测试和提交证据。

状态含义：

- `accepted`：变化方向已裁决，尚未实现；
- `implemented`：实现已落地，适用验证未全部完成；
- `verified`：实现、性质测试、故障测试和构建证据齐全；
- `superseded`：被新的架构决策替代。

纯内部重命名或公共行为不变的文件调整，可以不单独登记，但对应工单必须声明“无行为变化”。

## 模型证据索引

[模型矩阵](../plans/2026-12-27-agentdev-030-tla-model-matrix.md)记录 BC-002 的身份与恢复、BC-003 的接续、BC-004 的分支、BC-005 的工具副作用，以及 BC-006/007 的版本引用。它们只构成设计证据。BC-001 和 BC-008 依赖实际导出、包依赖和宿主隔离测试。下列状态仍按实现证据更新。

## 条目

### BC-001：0.3.0 使用新的公共 API 世代

- **影响层**：公共包
- **影响对象**：Agent 作者、Feature 作者、框架宿主
- **旧行为**：调用方依赖旧版 Agent、SessionStore、WorkThread、连续性契约和快照格式。
- **新行为**：0.3.0 以新的公共 API、对象模型、生命周期和存储契约为准，不承诺旧 API、旧 Session 文件或旧 WorkThread 记录可直接使用。
- **原因**：旧对象关系不能继续约束 Thread-Owned Persistence 的事实所有权和生命周期语义。
- **依据**：ADR-0002；AgentDevClaw ADR-0079 D1。
- **验证证据**：WO-01 已落地最小新契约导出与类型检查，WO-02 追加 `ThreadEventStore` / `ThreadOwnedStoreError` 最小导出、可重启存储、快照失效回退与子进程崩溃/并发证据，WO-03 追加接续协议事件/投影/重开收口导出与最小类型面，WO-04 追加 `ThreadRuntime` / `recoverThreadRuntime` / `projectToolOutcomes` / `toolEffectIdempotencyKey` 与运行时/工具契约类型导出，WO-05 追加 `ThreadFeatureComposition` / `projectFeatureStates` / `projectComposition` / `projectDecisions` / `projectHookEffects` / `compositionRevisionDigest` 与 Feature/装配/决策/Hook 契约类型导出，WO-06 追加 `ThreadBindings` / `ThreadCursorReconciler` / `branchThread` / `projectBindings` / `projectThreadBranch` / `threadPrefixDigest` 与 Binding/分支/游标对账契约类型导出，见 [Thread-Owned 事件与存储契约](agentdev-030-thread-owned-event-contract.md)、[Runtime 恢复与工具三态契约](agentdev-030-runtime-tool-contract.md)、[Feature 状态与装配历史契约](agentdev-030-feature-composition-contract.md) 与 [Binding、分支隔离与游标对账契约](agentdev-030-binding-branch-contract.md)；WO-07 追加 `ThreadHost` / `ThreadHostAgentFacade` / `assembleThreadHost` / `describeOfficialFeature` / `validateOfficialFeatureAssembly` / `buildOfficialCompositionSpec` 等新公共宿主装配导出，全部官方 workspace 包经 `scripts/verify-official-packages.mjs` 逐包 build/严格 typecheck/真实装配契约测试（含加载来源 `packageName/packageVersion/packageRoot/source` 核销），`host.ts` / `official.ts` 不导入旧 `AgentSession` / `FileSessionStore` / `WorkThread`，见 [官方运行包接入契约与逐包矩阵](agentdev-030-official-package-contract.md)；完整导出面、官方包契约测试和旧内部字段依赖检查已由 WO-07 提供；WO-08 追加 `ThreadHost.adoptPendingInput` / `ThreadHostPendingInputAdoption` / `ThreadHostAdoptPendingInputResult` 公共导出与工具交付顺序修正，并完成 V6 九场景、19/19 逐包 build/严格 typecheck/官方契约测试与受控并发（见 [WO-08 验收报告](agentdev-030-wo08-acceptance-report.md)）；WO-08 返修将 `tool.result.delivered` 改为下一次包含目标工具结果的实际 `llm.chat` 请求成功取得响应后才确认，失败/进程中止/Hook 删除或跳过/无下一次请求不确认，并补真实进程正反回归；阶段验收已复跑 TLC、受控 Thread-Owned 回归、类型检查和构建；本轮未改 Claw 运行代码。
- **提交**：`bd8f87b`、`bb3a029`、`6a7b994`、`3269bb0`、`b7c3d78`、`71bedac`、`ff79cab`、`f2a45e6`；返修已纳入阶段验收
- **状态**：verified

### BC-002：持续工作的持久化根从 Session 提升为 Thread

- **影响层**：Core
- **影响对象**：宿主平台、恢复工具、Agent 作者
- **旧行为**：持续性关系主要围绕 Session snapshot 和旧 WorkThread 锚点组织。
- **新行为**：Thread 拥有持续工作的身份、head、输入关系、Runtime、Feature 状态版本和 Binding；Session 只表示决策阶段。
- **原因**：输入、后台工作和外部关系需要跨越 Session 继续归属于同一项工作。
- **依据**：ADR-0002 不变量 1、2、3。
- **验证证据**：WO-03 已提供 Thread 归属的 head、历史 head、Inbox 输入守恒、接续失败隔离与重开收口的 Core 事件契约/账本实现证据（`succession-contract`、`succession-properties`、`succession-process`）；WO-04 追加 Runtime 恢复保持同一 Thread 身份、当前 Session、Inbox 与接续候选，竞争恢复唯一胜者与旧代 fence 的 Core 实现证据（`runtime-contract`、`runtime-properties`、`runtime-process`）；WO-06 追加 Binding 按 Thread 归属、Session 接续后 `(capability, externalId)` 不重复创建外部工作、程序已知（`binding.result.received`，可发生在接续冻结期）与模型已知（`binding.result.delivered`，要求当前权威 head）分离、恢复换代后 `unknown` 显式核对及多 Thread/分支隔离证据（`binding-branch-contract`、`binding-branch-properties`、`binding-branch-store-properties`），见 [Thread-Owned 事件与存储契约](agentdev-030-thread-owned-event-contract.md)、[Runtime 恢复与工具三态契约](agentdev-030-runtime-tool-contract.md) 与 [Binding、分支隔离与游标对账契约](agentdev-030-binding-branch-contract.md)；WO-08 V6-1（同 Thread 两次接续、交接期输入可消费、外部结果延后跨代交付且 Binding 不重复）、V6-3（连续恢复保持 Thread/Session/Inbox）、V6-6（分支与根隔离及独立恢复）均已通过，见 [WO-08 验收报告](agentdev-030-wo08-acceptance-report.md)。
- **提交**：`6a7b994`、`3269bb0`、`71bedac`、`f2a45e6`
- **状态**：verified

### BC-003：正常 Session 接续不创建新的 Runtime generation

- **影响层**：Core 生命周期
- **影响对象**：Runtime 宿主、状态观察者、外部工作承接方
- **旧行为**：Session 建立和 Runtime 重建可能被同一条路径混合表达。
- **新行为**：正常接续在同一 Runtime 内切换 Session；只有崩溃、迁移、执行环境切换或显式重启才产生新的 Runtime generation。
- **原因**：阶段切换和运行载体变化是不同事实。
- **依据**：ADR-0002 不变量 2；AgentDevClaw ADR-0079 D3、D4、D8。
- **验证证据**：WO-03 已落地同 Runtime 接续协议（`succession.requested` / `successor prepared` / `ready` / `thread.head.advanced` / `failed`），固定回归证明连续两次接续前后 `authority.generation` 不变、旧 head 只读且只有一个 head，并保证 `successionId` 在 Thread 内一次尝试唯一（失败/提交/重开/收口后新键重用拒绝，同幂等键原请求仍 duplicate）；WO-04 进一步提供 generation 只由 `runtime.recovered` 递增、正常接续与记录延迟工具结果不改变 generation 的 Core 实现与真实子进程证据（含接续中途停机恢复后旧代不能 ready/advance、新代可以）。独立 fast-check、真实账本/快照/重放与子进程屏障崩溃证据见 [Thread-Owned 事件与存储契约](agentdev-030-thread-owned-event-contract.md) 与 [Runtime 恢复与工具三态契约](agentdev-030-runtime-tool-contract.md)。WO-08 V6-1 证明两次正常接续前后 `runtimeGeneration` 恒为 1 且无 `runtime.recovered`，V6-2 竞争推进头也不产生新一代；见 [WO-08 验收报告](agentdev-030-wo08-acceptance-report.md)。
- **提交**：`6a7b994`、`3269bb0`、`71bedac`、`f2a45e6`
- **状态**：verified

### BC-004：分支创建新的 Thread

- **影响层**：Core / 宿主适配
- **影响对象**：导航、输入路由、外部工作归属
- **旧行为**：分支可能被理解为同一 Session 链上的另一视图或快照复制。
- **新行为**：真正分叉的工作创建新的 Thread；新 Thread 拥有自己的 head、Inbox、Runtime、Feature 状态指针和执行权。
- **原因**：不同工作不能共享同一个可变 head 或执行权。
- **依据**：ADR-0002 不变量 10。
- **验证证据**：WO-06 已落地 Core 分支谱系与隔离契约：`branchThread` 通过单条 `thread.created` 首事实原子发布分支身份、`branchOf` 不可变祖先引用、初始 head 与 Runtime generation（`sourcePrefixDigest` 引用不可变祖先事实前缀，不再有事后谱系事件）；新 Thread 拥有独立 head、Inbox、Feature 状态指针、Binding、Runtime 与 authority，不复制源 Thread 可变状态，源 Thread 后续追加事实不改变祖先摘要；既有普通线程拒绝覆盖与 `thread.branched` 事后谱系；`binding-branch-contract` 固定回归与 `binding-branch-store-properties` 真实 store fast-check 覆盖从同一祖先分叉的两条分支交错接纳输入、启动同 `callId` 工具、捕获同 `(featureId, scope)` 状态、建立同 `bindingId`/外部 ID 的 Binding、分别恢复换代以及正确 Binding 接收者路由，且逐操作断言其它 Thread 前缀不变；`binding-branch-process` 真实子进程屏障覆盖发布前/后终止、重试 duplicate、并发创建唯一胜者与同请求去重、同键不同内容冲突；谱系边界（自指/非法摘要/越界/目标已存在）有固定回归；损坏/滞后快照回退与分支谱系重启重放一致。详见 [Binding、分支隔离与游标对账契约](agentdev-030-binding-branch-contract.md) 与 [测试并发与 fsync 争用调查](../investigations/2026-12-27-agentdev-030-test-fsync-concurrency.md)。WO-08 V6-6 已通过根/分支交错输入、同 callId 工具、同 `(featureId, scope)` 状态版本、同外部身份 Binding、独立恢复换代与不可变祖先摘要的完整长链路；ContextBlock 内容复制/裁剪策略仍按契约留待宿主，见 [WO-08 验收报告](agentdev-030-wo08-acceptance-report.md)。
- **提交**：`71bedac`、`f2a45e6`
- **状态**：verified

### BC-005：工具状态区分已执行、已交付和未知

- **影响层**：Core / 官方工具包
- **影响对象**：用户、Agent、恢复策略和外部副作用系统
- **旧行为**：工具结果容易被归并为成功或失败。
- **新行为**：工具和外部副作用显式保留 executed、delivered 和 unknown；unknown 不得静默重做或伪装成确定结果。
- **原因**：崩溃可能发生在副作用和结果交付之间。
- **依据**：ADR-0002 不变量 8。
- **验证证据**：WO-04 已落地 Core 契约与真实可调用接口：`tool.call.started` / `tool.result.stored` / `tool.result.delivered` 证据分离，`unknown` 由崩溃/换代后无结果证据的 started 读取面派生且只能由 `tool.outcome.reconciled` 凭能力方证据显式收敛；`ToolSideEffectAdapter` 提供稳定幂等键与核对证据，外部副作用计数与调用日志位于账本之外。固定判据、独立 reference 与真实 store fast-check、真实子进程屏障覆盖副作用前/执行中/生效后存结果前/存结果后交付前/交付后确认前崩溃及重复恢复不重做，详见 [Runtime 恢复与工具三态契约](agentdev-030-runtime-tool-contract.md) 与 `runtime-contract` / `runtime-properties` / `runtime-process`。WO-07 追加官方工具包真实接入证据：MCPFeature 真实 stdio 工具执行/结果交付与 server 进程退出后的真实重连，ShellFeature `safe_trash_delete/list` 真实文件移动，ImageReaderFeature 真实 PNG 受管快照注入，AuditFeature ToolUse guard 拒绝/放行与 Hook effect `deny`/`allow` 关联，TTS/WebSearch/Visual 错误边界均经 `ThreadHost` 验证，见 [官方运行包接入契约与逐包矩阵](agentdev-030-official-package-contract.md)；WO-08 V6-3 在真实宿主子进程四个故障窗口验证外部计数、持久回执与下一次模型请求（`unknown`/`stored`/`delivered` 分离、不静默重做）；V6-5 固定 Hook 拒绝/异常隔离；WO-08 先修正“结果已存未交付却提前写入模型上下文”，返修进一步将 `tool.result.delivered` 改为**下一次包含目标工具结果的实际 `llm.chat` 请求成功取得响应**后才确认，新增真实进程 `before-next-model-request` 终止、下一请求失败及正向窗口，Hook 删除/跳过/无下一次请求保持 `stored`，旧代交付/再执行 `stale_generation` 且不重做副作用；见 [WO-08 验收报告](agentdev-030-wo08-acceptance-report.md)。
- **提交**：`3269bb0`、`ff79cab`、`f2a45e6`；返修已纳入阶段验收
- **状态**：verified

### BC-006：Feature 业务状态由 Feature 解释，Core 保存版本关系

- **影响层**：Core / Feature
- **影响对象**：Feature 作者、接续和恢复策略作者
- **旧行为**：Feature 状态主要作为 Agent snapshot 中的运行态字段保存。
- **新行为**：Feature 持有业务状态语义；Core 只保存状态身份、范围、版本、来源、快照引用和恢复关系。
- **原因**：Core 不应成为所有业务领域的解释器。
- **依据**：ADR-0002 不变量 7。
- **验证证据**：WO-05 已落地 Feature 状态版本/视图与真实可调用恢复接口：`feature.state.captured` / `feature.state.restored` 携带 `featureId`、`scope`、`version`、`parentVersion`、`source`、`restoreReason` 与深拷贝冻结值快照；不同 scope 独立版本且跨 scope 恢复 `feature_state_scope_mismatch`，缺来源 `feature_state_source_missing`，缺父版本/无迁移证据 `unproven`、适配器失败 `migration_failed`、声明无状态 `stateless` 彼此区分且只暴露 `unproven`/降级视图；接续或 Runtime 恢复换代后上下文视图自动降级，必须以显式证明恢复；`ThreadEventStore.readFeatureStates` 与 `projectFeatureStates` 从权威前缀重建，重启/旧代 fence 与嵌套值隔离已测；固定回归、独立 reference fast-check 与真实 store fast-check 详见 `feature-composition-contract` / `feature-composition-properties` / `feature-composition-store-properties` 与 [Feature 状态与装配历史契约](agentdev-030-feature-composition-contract.md)。WO-08 V6-4 验证多版本来源/父链、错误 scope 与缺来源拒绝、缺父版本/无适配器 `unproven`、迁移失败 `migration_failed` 与无状态 `stateless` 显式降级及恢复回指；V6-6 验证分支同 scope 状态指针独立；见 [WO-08 验收报告](agentdev-030-wo08-acceptance-report.md)。
- **提交**：`b7c3d78`、`71bedac`、`f2a45e6`
- **状态**：verified

### BC-007：Agent 装配具有可回指的历史身份

- **影响层**：Core / Feature assembly
- **影响对象**：Agent 作者、Feature 作者、调试和审计工具
- **旧行为**：装配观察主要依赖当前内存注册表或单一 Feature 版本字段。
- **新行为**：CompositionRevision 区分声明版本、实现身份、有效行为和模型可见 AX surface；历史决策可以回指当时的装配身份。
- **原因**：实现、行为和工具表面可能独立变化。
- **依据**：ADR-0002 不变量 9。
- **验证证据**：WO-05 已落地 `CompositionRevision` 四维身份（`declaredVersions`、`implementationIdentity`、`behaviorIdentity`、`axSurface`）与 `compositionRevisionDigest`；四维逐一变更分别得到不同摘要与 revision，历史 revision 与决策回指保持稳定；真实可调用 `establishComposition` / `stageCompositionCandidate` / `commitCompositionCandidate(validator)` / `rollbackCompositionCandidate` 实现候选、验证、提交与回退，校验失败或抛错只提交 `composition.revision.rolled_back`，候选绝不投影为有效装配；行为 Hook 允许/拒绝/改写/异常/重试关联具体决策或工具调用，纯观察 `observe` 不落事实且直连契约拒绝；`ThreadEventStore.readComposition` / `readDecisions` / `readHookEffects` 与对应投影从权威前缀重建，重启与旧代 fence、嵌套值隔离已测；固定回归、独立 reference fast-check 与真实 store fast-check 详见 `feature-composition-contract` / `feature-composition-properties` / `feature-composition-store-properties` 与 [Feature 状态与装配历史契约](agentdev-030-feature-composition-contract.md)。WO-07 追加官方运行包装配接入证据：`ThreadHost` 从真实 `AgentFeature` 声明与已注册工具构造 `declaredVersions` / `implementationIdentity` / `behaviorIdentity` / `axSurface` 四维身份，摘要一致复用有效 revision，变更走 stage→validate→commit 并保留历史；模型决策记录回指当时 revision，`getDeclaration()` 逐 Feature 核销实际加载来源（`packageName/packageVersion/packageRoot/source`），并修正 audit/audio-feedback/plugin-compat 缺失包信息与 plugin 工具注册、Windows 插件入口导入、visual 配置保留问题，见 [官方运行包接入契约与逐包矩阵](agentdev-030-official-package-contract.md)；WO-08 V6-5 验证声明版本、实现来源、有效行为、AX surface 四维分别变化产生新 revision、历史决策稳定回指当时装配、热重载候选校验失败只回滚且不替换有效 revision，以及行为 Hook 改写/拒绝/异常/变换关联具体调用、纯观察不落事实；V6-8 核对 19 包清单与宿主源码不依赖旧存储；见 [WO-08 验收报告](agentdev-030-wo08-acceptance-report.md)。
- **提交**：`b7c3d78`、`ff79cab`、`f2a45e6`
- **状态**：verified

### BC-008：Core 不负责 Claw 产品层和用户数据迁移

- **影响层**：框架/宿主边界
- **影响对象**：平台集成者、发布和迁移维护者
- **旧行为**：旧框架与产品层实现存在较强的内部耦合。
- **新行为**：AgentDev Core 只提供共同运行语义；Claw UI、IM、桌面、平台路由、数据根和旧数据迁移属于宿主工程。
- **原因**：框架必须能被多个宿主托管，且 0.3.0 不把旧用户数据作为 Core 正确性的隐含前提。
- **依据**：ADR-0002；AgentDevClaw ADR-0079 D12、D14。
- **验证证据**：WO-07 提供宿主替身接入和零旧数据读取证据：`ThreadHost` / `official.ts` 仅消费 Thread-Owned 公共契约，不导入旧 `AgentSession` / `FileSessionStore` / `WorkThread`；`scripts/verify-official-packages.mjs` 清除 `AGENTDEV_*` / `PROTOCLAW_*` / `XIAOMI_TTS_API_KEY` 环境变量后逐包 build/严格 typecheck/契约测试；Viewer 仅回环、外部平台使用确定性 metadata + `facade.onCall` 替身、模型与网络使用本地确定性替身，不依赖 Claw UI、真实账号或真实网络，见 [官方运行包接入契约与逐包矩阵](agentdev-030-official-package-contract.md)；WO-08 V6-8 核对 19 个 workspace 与验证脚本清单一致、逐包构建/严格 typecheck/官方契约测试与加载来源核销；`host.ts`/`official.ts` import 行不引用旧 Session/WorkThread；本轮未修改 Claw 仓库，只定义 Claw 尝试接入步骤与判据（见 [WO-08 验收报告](agentdev-030-wo08-acceptance-report.md) 第 9 节）；完整依赖审计与 Claw 产品层仍属后续宿主工程范围。
- **提交**：`ff79cab`、`f2a45e6`
- **状态**：verified

### BC-009：模型决策输入由消息数组提升为可回指的 Thread ContextBlock surface

- **影响层**：Core / Feature 变换 / 宿主适配
- **影响对象**：接续策略作者、精简/摘要实现者、模型编译层、审计与恢复工具
- **旧行为**：模型上下文主要以 `Message[]`、`ContextSnapshot` 或供应商消息 block 形态传递；这些对象没有 Thread 范围内稳定身份、来源关系和 Session surface 事实。
- **新行为**：Thread 保存不可变块正文与来源；每个 Session 保存一次初始有序引用和同代追加，旧代不被后续改写；接续策略在换代时选择、重排、省略或新建块，新块和编排与 head 原子生效；摘要、折叠和替代用 `derivedFrom` 追溯来源，不把来源关系当成位置；决策可回指请求时实际使用的有序正文。
- **原因**：没有消息块事实，系统只能观察一次模型请求，不能从 Thread 账本还原模型实际看到了什么；把精简实现为 Thread 全局隐藏会强迫下一代继承旧选择，并让同一 Session 发生非追加改写。
- **依据**：AgentDevClaw ADR-0079 D3、D11；AgentDev-0.3.0 消息块缺口调查；INV-016 至 INV-019；[Session 编排契约](agentdev-030-session-arrangement.md)。
- **状态**：verified
- **验证证据**：V8 TLA 模型基线与九条故障对照；WO-14 Core 持久化与编排、WO-15 ThreadHost 实际请求、决策请求原点、恢复与 Hook 边界测试；`message-blocks-oracle.ts` 独立比较每代及每个请求切点的有序正文和来源。WO-15 修复了输入块先落盘、后继显式省略后新代消费丢失输入的边界，新增 `block.appended` 与双向恢复回归；V7 的旧验收对应全局可见性，已被本契约替代。
- **后续入口**：[WO-14 验收报告](agentdev-030-wo14-acceptance-report.md)与 [WO-15 验收报告](agentdev-030-wo15-acceptance-report.md)。物理存储后端、旧根自动迁移、块编辑体验、便捷共享 API 和产品 UI 仍不在本阶段。

### BC-010：ThreadHost 以实例 observer 提供与旧 Agent 对齐的观测面

- **影响层**：Core / 宿主适配
- **影响对象**：宿主平台（Claw）的流式进度、运行状态、turn 事件、用量账本；Feature 的观测型 Hook
- **旧行为**：旧 `Agent` 运行期间经 LLM 适配器 `emitNotification`、`ExecutionStatus`、`session-events`、`DebugHub` 与 `CallOutcome`/`getUsage()` 持续暴露中间状态。
- **新行为**：`ThreadHostOptions.observer` 提供 `onNotification` / `onSessionEvent` / `onExecutionStatus` 三个回调与 `scope`（threadId/sessionId/generation/agentId?）；`runInput` 建立通知作用域，`llm.chat` 包 `withObservedModelRequest`，发 `call.start` / `call.finish` / `tool.start` / `tool.complete` / `execution.finish` 通知；`ExecutionStatus` 实时快照与 `readExecutionStatus()`；`SessionEvent` 形状的 turn/item 事件；`ThreadHostCallOutcome` 补 `model`、`pendingWakeups`、`source`、`sourceRef`；`getUsage()` / `getLastCallOutcome()`；补 `PreCallStart` 准入 guard（拒绝 `rejected / admission_denied`，不消费输入）与 `TurnInterrupted`（AbortSignal 取消）。observer 按实例挂载、回调抛错隔离、dispose 后停止；观察事件不写账本。
- **原因**：Claw 的 UI（流式进度、运行状态条）、turn 事件、ACP 与用量账本都依赖这套观测信号；ThreadHost 原只返回整轮结果，无法承接产品 UI。
- **依据**：[ThreadHost 观测面对标计划](../plans/2026-12-28-agentdev-030-thread-observation-alignment-plan.md)；[缺口调查](../investigations/2026-12-28-agentdev-030-thread-observation-gap.md)；ADR-0079 D12。
- **状态**：verified
- **验证证据**：WO-17（O1，`62d1672`）、WO-18（O2，`6cae0a8`）、WO-19（O3，`83931f1`）、WO-20（O4，`ad2b02c`）；WO-20 用同一确定性场景驱动旧 Agent 与 ThreadHost，场景 1–7 归一化后一致、8–9 新侧通过，已知差异（`llm.requesting` 额外投递、`steps` 口径、模型失败错误码、失败工具 error 文案、`model.providerStopReason` 超集）记录在 [WO-20 验收报告](agentdev-030-wo20-acceptance-report.md)。
- **后续入口**：Claw 已接入 observer（`server/thread-owned/runtime.js` 的 `createRuntimeObserverBridge` 桥接 UI 进度 / usage / turn 事件 / 通知桥；见 Claw 运行手册 §2.4、§2.8）；TurnAuthority 撤销模型未引入。WO-21 起 `TurnInterrupted` 也可由 `ThreadHost.interrupt(cause)` 触发并透传 `cause` 与 outcome `interruptedBy`（见 [WO-21 验收报告](agentdev-030-wo21-acceptance-report.md)）。

### BC-011：ThreadHost 常驻 Session 过渡、受控上下文写入、能力面与后台投递注入

- **影响层**：Core ThreadHost / Feature 上下文 / ShellFeature
- **影响对象**：宿主平台（Claw）接续编排、Feature 作者、工具模板与观测面板、后台任务通知投递
- **旧行为**：同 generation 内换 head 需 dispose/重建 ThreadHost 与 Feature 并 restoreState；Feature 捕获的 Context 可任意晚写；facade `getContext()` 可旁路写入；ThreadHost 无能力目录/invoke/激活/metadata 派发；ShellFeature 后台通知固定走 Viewer HTTP。
- **新行为**：`ThreadHost.transitionSession` 从已提交 head 校验同代后原子切换 Context/runtime/composition/observer scope 与会话级状态，Feature 实例/内存/工具/provider/连接不变且不 restore，旧决策版本仍有效；并发/旧代/非 head 拒绝，切换意外失败恢复旧内存状态、关闭消费且不回滚 head；`onSessionBound({fromSessionId,toSessionId,mode,generation,threadId})` 为显式新 Session 绑定生效点（重复通知幂等）。Feature 仅在单次钩子/激活/元数据回调窗口内可向 Context 只追加，旧引用/异步晚写/结构改写/facade 旁路均抛 `ContextWriteDeniedError`，正常 await 注入保持可用。`previewBaseContext` 在接续计划前以影子 Feature 与隔离 scratch Context 只读收集新基座（system + ContextConstruct），返回稳定 `base:i:<hash>` blockId 与 newBlocks，不写事实/不改业务状态；新基座随计划置顶且不在种子尾重复。ThreadHost 提供真实能力目录、invoke、输入激活与显式 `dispatchTurnMetadata`（call 边界 metadata 只走 CallStart，互斥去重）、工具/模板/Hook/Overview 窄查询。ShellFeature 支持 config.deliver / FeatureInitContext.deliverWakeup（ThreadHostOptions.deliverWakeup），ThreadHost 未注入时明确拒绝，禁止 Viewer 回退。
- **原因**：接续期间保持业务 Feature 连续并同时遵守严格上下文写入与只追加账本；能力目录/元数据/模板数据面与后台投递需由 Core 提供可接入的真实接口。
- **依据**：ADR-0002、ADR-0074、ADR-0079；[ThreadHost 常驻 Session 契约](agentdev-030-host-resident-session-contract.md)。
- **状态**：implemented（定向与回归证据见下；未把整体性质标为 verified）
- **验证证据**：新增 `host-session-transition.test.ts`（真实账本连续多次换头、Feature 同实例/内存/工具/连接不变、决策版本与状态版本连续、基座不重复/种子尾不重复/旧代只读、并发与旧代拒绝、切换失败关闭消费且不回滚 head、预览只读与影子隔离）、`host-context-write-guard.test.ts`（await 注入、同步微任务/延迟晚写/旧引用拒绝、facade 与结构旁路拒绝）、`host-capability-metadata.test.ts`（能力目录/entryPoint/invoke/输入激活/保留 metadata 键剥离/metadata 互斥去重）、`host-narrow-queries.test.ts`（工具/模板/Hook/Inspector/Overview 窄查询）、`shell-feature/test/deliver-injection.test.ts`（config.deliver、ThreadHost deliverWakeup、失败保留未送达且不触 Viewer、旧路径仅无宿主通道时保留）；新增 4 个 core 定向测试文件与 5 个既有 Host/Observation 契约文件合计 9 文件 / 37 项通过；既有 9 个核心 ThreadHost/观测契约文件 57 项通过；shell 全量 13 文件 / 160 项通过；core/shell 类型检查与构建通过（详见 [契约文档](agentdev-030-host-resident-session-contract.md)）。

### BC-012：归档后仅允许取消归档或审计软删，取消归档不复活旧执行权

- **影响层**：Core 事实契约 / 存储版本 / 宿主生命周期适配
- **影响对象**：宿主平台（Claw）归档/取消归档/删除动作、Runtime 启动策略、审计与列表过滤
- **旧行为**：`thread.archived` 是唯一终态，归档后取消归档或软删都没有对应事实；若直接改本地标记会造成双写；取消归档也没有执行权边界。
- **新行为**：新增 `thread.unarchived` 与 `thread.deleted` 事实。`thread.archived` 收敛 `runtimeStatus = 'stopped'` 并只放行取消归档或软删；`thread.unarchived` 仅清归档标记、保持 stopped 与原 generation，必须经 `runtime.recovered` 产生新代才恢复 authority；`thread.deleted` 为可审计软删终态，投影新增 `deleted` 字段，之后拒绝一切追加且不可复活；原删除请求同键重放仍返回 duplicate。失败接续仍可保留旧 head 与完整 Inbox 以新 `successionId` 重新申请，输入只能被 `input.consumed` 移除一次，不重复消费。
- **原因**：归档需支持恢复与审计删除，但旧 generation、旧候选和已消费输入不能在恢复路径被悄悄复活或重复消费；事实账本不能靠物理布局或 catalog 双写伪造生命周期。
- **依据**：AgentDevClaw-0.3.0 `docs/plans/2026-12-29-coder-thread-owned-c1.md` §4；ADR-0002、ADR-0079 D6/D8；INV-003、INV-009、INV-020。
- **验证证据**：`thread-lifecycle-contract.test.ts` 固定回归覆盖归档门控、取消归档无执行权直到新代、旧代 fence、取消归档后软删、删除后拒绝一切与删除同键重放、失败接续重试与消费计数；`projection-properties.test.ts` / `store-properties.test.ts` 生成式序列加入取消归档/删除/新代恢复；`event-contract` / `runtime-contract` / `succession-contract` / `store-contract` 快照 v5、根代际 6 与摘要重算更新；TLA `EventProjection` 增补归档边界/删除终态与故障对照，`RuntimeRecovery` 增补归档/取消归档/软删与新代边界，`ThreadSuccession` 增补 `NoDoubleConsume`/`RetrySafe`；详细命令结果见[Thread-Owned 事件与存储契约](agentdev-030-thread-owned-event-contract.md)。
- **状态**：implemented（Core 契约、存储、模型与定向测试已落地；Claw 路由 / UI（W19-A 一步删除）/ CLI 与 `coder_shell` `unarchive` 已接入，跨仓证据见 AgentDevClaw-0.3.0 行为变化登记册与运行手册 §2.7）

### BC-013：`BackgroundAccess.pendingWakeups()` 按当前工作作用域申报挂起

- **影响层**：Core 后台接入 / ThreadHost 挂起判定 / ShellFeature 作用域挂起
- **影响对象**：配置 `scopedWakeup.getWorkScope` 的 Feature / 宿主（如 Claw Coder 工单）；无 `getWorkScope` 的 Feature（PH 等）
- **旧行为**：`BackgroundAccess.pendingWakeups()` 对所有未释放登记工作申报；登记于其它执行作用域的残留后台工作也会使当前回合被判 `continued/suspended` 并出现在 `CallOutcome.pendingWakeups`。
- **新行为**：登记时经 `getWorkScope()` 捕获 `workScope` 不变；`pendingWakeups()` 在当前 `getWorkScope()` 有定义时只申报同作用域工作（`work.workScope === currentScope`），回合挂起判定与 `outcome.pendingWakeups` 按作用域自洽；未配置 `getWorkScope` 或当前作用域为 `undefined`（普通轮 / 登记期外）时保持现状全集。方法签名、`PendingWakeup` / `WakeupDeliveryEvent` 类型与持久化字段不变。
- **原因**：ADR-0066 决策 4「归属内生效」；上一执行授权的残留后台不得挂起同线程下一工单（W9-3 / W11-1 / W14）。
- **依据**：ADR-0019、ADR-0031、ADR-0066 决策 4；Claw ADR-0063 §40；W14 设计报告（`ledger/reports/ticket-W14-design-wakeup-scope.md`）。
- **状态**：implemented
- **验证证据**：`packages/core/test/background-access.test.ts` 新增「工作作用域（workScope）与 pending 申报」（动态 `getWorkScope` 切换 / 当前无作用域全集 / 无 `getWorkScope` 不过滤 / 真实 Agent 他作用域不 suspended 且切回恢复）；`packages/shell-feature/test/turn-suspension.test.ts` 新增跨作用域挂起用例（修前红、修后绿）；`@agentdevjs/core` typecheck 与 `npm run build` 全量构建通过；详见 W15 实施报告。

### BC-014：`turnKind:'resume'` 续作输入不落消息块，恢复不补空 user 块

- **影响层**：Core ThreadHost / 输入消费与恢复
- **影响对象**：宿主平台（Claw）自动续作链、transcript / 引用数据面、恢复路径
- **旧行为**：所有 `input.accepted` 消费都有对应 `input:<id>` 输入块；空文本续作在恢复时会补出空 user 消息。
- **新行为**（`8c6a436`）：`ThreadHost.runInputScoped` 对 `turnKind:'resume'` 输入只记 `input.consumed`，**不提交 `input:<id>` 消息块**（对齐旧 `Agent` `kind:'resume'` 路径）；`recoverPendingInputs` / 恢复路径对 `accepted.turnKind === 'resume'` 跳过，不补块；`input.consumed` 仍按常规记录消费与权威校验。
- **原因**：可重试 API 错误自动续作（框架内部空文本输入）不应在对话 / transcript 留下空用户消息，也不应在恢复时被重新补块。
- **依据**：[Session 编排契约](agentdev-030-session-arrangement.md)（消费配套正文引用的例外说明）、W28 / FD-005b、Claw D-12（Claw BC-018）
- **验证证据**：`packages/core/test/thread-owned/wo28-host-resume-input.test.ts`（171 行，覆盖 resume 不落块与恢复不补块）；`implemented`，未做全量性质 / 故障验证。
- **状态**：implemented

### BC-015：ThreadHost 步边界注入 pending 输入（默认开启）

- **影响层**：Core ThreadHost / 事件契约 / 输入消费
- **影响对象**：宿主平台（默认开启，可显式关闭）、Feature 作者、`input.consumed` 读取方与投影校验
- **旧行为**：一次 `runInput` 只消费一条输入，其余 pending 留待后续 `runInput`；`outcome` 无注入消费字段。
- **新行为**（`be18e81`；默认值于 2026-12-30 用户裁决改为默认开启）：
  - `ThreadHostOptions.injectPendingInputs`（默认开启，显式传 `false` 关闭；与旧 `react-loop` 的 `consumeQueuedInputs` 同形）开启时，在工具步 / 继续步边界与成功收尾前消费其余 pending 输入并注入当前回合：user → user 消息、reminder → 带 source 的 system 消息、resume → 消费即弃；不产生独立 turn / outcome，使排队输入在下一次模型请求可见（对齐旧 `react-loop` drain 语义）。
  - `ThreadHostRunOptions.injectPendingInputs` 可对单次 `runInput` 覆盖宿主级开关（仅影响这一次）。
  - `ThreadHostOptions.shouldInjectPendingInput` 可选过滤候选（返回 false 保持 pending；缺省接受所有候选）。
  - `input.consumed` payload 新增可选 `consumedByInputId`：非空、不能等于自身、必须指向已接纳输入（投影校验纳入 `payloadSignature`）。
  - `ThreadHostCallOutcome` 新增 `consumedInputIds`（按注入顺序，含 resume）与 `consumedSourceRefs`（按注入顺序，resume 不进）。
  - 显式关闭（`injectPendingInputs: false`）保持旧契约「一次 `runInput` 只消费一条输入」。
- **原因**：旧版忙时追加输入 / 后台 reminder 在下一模型请求即时可见；账本作为队列权威需记录消费归属。
- **依据**：[ThreadHost 常驻 Session 契约](agentdev-030-host-resident-session-contract.md) §6.1、[事件与存储契约](agentdev-030-thread-owned-event-contract.md)「输入身份与消费归属」、W24 / W29 / FD-005a、Claw D-11（Claw BC-017）
- **验证证据**：`packages/core/test/thread-owned/wo29-host-inject-pending.test.ts`（847 行，14 项，覆盖默认开启、显式关闭、显式启用、user / reminder / resume 注入、取消不注入、过滤谓词、`consumedByInputId` / `consumedInputIds` / `consumedSourceRefs`；W37 复核在父提交 `8c6a436` 复跑 6 红 / 2 绿证明测试对缺失实现报错；2026-12-30 默认值改动修前红于 `wo29` 默认开启用例、修后 14/14 绿；既有依赖旧串行前提的用例显式传 `injectPendingInputs: false` 保持原测试目标：`host-execution-loop`（runPendingInputs 逐条）、`wo08-long-chain` V6-7、`wo08-long-chain-process` V6-3 + `fixtures/wo08-host-worker.ts`、`wo15-host-recovery` 两项、`wo19-host-hooks` 拒绝准入；全量 `npx vitest run test/thread-owned` 54 文件 / 275 项通过）；`implemented`，W37 登记 R-1 / R-3 / R-4 / R-5 等组合与边界缺口（见 Claw BC-017 与 W37 报告），未标 verified。
- **状态**：implemented

## 维护记录

| 日期 | 事项 | 证据 |
|---|---|---|
| 2026-12-27 | 建立 0.3.0 AgentDev 行为变化登记册 | ADR-0002、事实调查报告 |
| 2026-12-27 | WO-01 最小事件契约与局部导出证据登记（未标 verified） | [Thread-Owned 事件契约](agentdev-030-thread-owned-event-contract.md) |
| 2026-12-27 | WO-02 可重启事件存储、投影快照独立校验与故障/并发证据登记（未标 verified） | [Thread-Owned 事件与存储契约](agentdev-030-thread-owned-event-contract.md) |
| 2026-12-27 | WO-03 Session succession 原子协议、冻结/输入守恒/重开收口与故障/并发证据登记；BC-003 标 implemented、未标 verified | [Thread-Owned 事件与存储契约](agentdev-030-thread-owned-event-contract.md) |
| 2026-12-27 | WO-04 Runtime 恢复/世代隔离/竞争恢复与工具执行/交付/未知三态、外部计数、真实子进程屏障与 fast-check 证据登记；BC-005 标 implemented、未标 verified | [Runtime 恢复与工具三态契约](agentdev-030-runtime-tool-contract.md) |
| 2026-12-27 | WO-05 Feature 状态版本/视图、迁移恢复降级、装配四维身份与热重载回退、决策历史回指、行为 Hook 关联、值隔离与独立 fast-check/真实 store 证据登记；BC-006/BC-007 标 implemented、未标 verified | [Feature 状态与装配历史契约](agentdev-030-feature-composition-contract.md) |
| 2026-12-27 | WO-06 Binding 归属/程序与模型已知/恢复核对、分支独立 Thread 与不可变祖先前缀、游标断线对账、快照重放与独立/真实 store fast-check 证据登记；BC-004 标 implemented、BC-001/BC-002 补证据，未标 verified | [Binding、分支隔离与游标对账契约](agentdev-030-binding-branch-contract.md) |
| 2026-12-27 | WO-06 修复分支谱系可见窗口：分支身份/祖先引用/初始 head 并入 `thread.created` 首事实原子发布，移除事后谱系事件；补真实子进程发布前/后终止、重试 duplicate、并发唯一胜者与冲突证据；登记默认并发 fsync 争用调查与受控并发入口，不调高超时/不减少覆盖 | [Binding、分支隔离与游标对账契约](agentdev-030-binding-branch-contract.md)、[测试并发与 fsync 争用调查](../investigations/2026-12-27-agentdev-030-test-fsync-concurrency.md) |
| 2026-12-27 | WO-07 落地 `ThreadHost` 公共宿主装配、全部官方 workspace 包逐包真实接入与契约测试、共享生命周期 fast-check、MCP 真实断连重连与受控并发入口；修正 audit/audio/plugin-compat 包信息与 plugin 工具注册/导入、visual 配置保留问题；补逐包加载来源与外部替身/剩余限制矩阵；BC-001、BC-005、BC-007、BC-008 补证据，BC-001/BC-008 标 implemented、未标 verified | [官方运行包接入契约与逐包矩阵](agentdev-030-official-package-contract.md) |
| 2026-12-27 | WO-08 执行 V6 九组长链路、逐包 19/19 复验与受控并发；修复交接输入补齐与工具交付前上下文写入顺序两处缺陷并补回归；BC-001 至 BC-008 逐一补齐实现/性质/长链路证据与提交引用并标 verified；记录限制、未执行项与 Claw 尝试接入步骤/判据 | [WO-08 验收报告](agentdev-030-wo08-acceptance-report.md)、`f2a45e6` |
| 2026-12-27 | WO-08 返修：工具 `delivered` 仅在含目标结果的下一次实际模型请求取得响应后确认；补真实进程 `before-next-model-request`/下一请求失败/正向与 Hook 删除、跳过、无下一次请求、旧代拒绝不重做回归；更新契约与报告；修复本分支 lint 错误；派发方全量复跑 TLC 退出 0、六模型八对照通过 | [WO-08 验收报告](agentdev-030-wo08-acceptance-report.md) |
| 2026-12-28 | WO-10 消息块逻辑契约与 Session surface（`c8b4196`）及 WO-11 五条长链路与真实子进程故障证据；V7 语义后被 V8 取代 | `c8b4196`、旧 V7 报告 |
| 2026-12-28 | V8 改为 Session 内只追加、代间自由编排；WO-14 实现不可变正文、独立编排、原子接续、删除全局退役及根代际 2；BC-009 更新为 `implemented` | `a48944a`、[WO-14 验收报告](agentdev-030-wo14-acceptance-report.md) |
| 2026-12-28 | WO-15 完成宿主真实请求、输入正文与工具结果持久、请求原点回指、Hook 前缀保护和恢复；修复新 Session 显式省略已提交输入块时的丢失窗口，新增 `block.appended` 与反向恢复；BC-009 标 `verified` | `a334a32`、[WO-15 验收报告](agentdev-030-wo15-acceptance-report.md) |
| 2026-12-28 | WO-17–WO-20 观测面对齐：observer 接口与通知通道、会话事件/outcome/usage、PreCallStart/TurnInterrupted Hook 补齐与逐字段对照、旧 Agent 与 ThreadHost 对等性 harness；新增 BC-010 并标 `verified` | `62d1672`、`6cae0a8`、`83931f1`、`ad2b02c`、[WO-20 验收报告](agentdev-030-wo20-acceptance-report.md) |
| 2026-12-28 | WO-21 宿主兼容补齐：ThreadHost 系统提示词模板渲染与 `systemContext`、facade `llm`/`getContext`/`_callIndex`/`interrupt`、`ThreadHost.interrupt(cause)` 与 outcome `interruptedBy`；供 Claw PH (M6.1) 装配 | [WO-21 验收报告](agentdev-030-wo21-acceptance-report.md) |
| 2026-12-29 | ThreadHost 常驻 Session 过渡/受控上下文写入/只读新基座预览/能力面/metadata 互斥/窄查询与 Shell 后台投递注入；新增 BC-011 与契约文档 | [ThreadHost 常驻 Session 契约](agentdev-030-host-resident-session-contract.md) |
| 2026-12-29 | 增补 Thread 归档后门控、`thread.unarchived` / `thread.deleted` 事实、取消归档无执行权直到新代、软删不可复活与失败接续重试不重复消费；投影快照 v5、根代际 6、TLA 模型与测试同步；新增 BC-012 | [Thread-Owned 事件与存储契约](agentdev-030-thread-owned-event-contract.md)、`thread-lifecycle-contract.test.ts` |
| 2026-12-30 | W15（W14 方案 B 框架侧）：`BackgroundAccess.pendingWakeups()` 在当前 `getWorkScope()` 有定义时只申报同作用域工作，`CallOutcome.suspended` 不被其它作用域残留后台触发；补 core / shell-feature 跨作用域用例并重建 dist；新增 BC-013（未标 verified） | `packages/core/test/background-access.test.ts`、`packages/shell-feature/test/turn-suspension.test.ts`、`ledger/reports/ticket-W14-design-wakeup-scope.md` |
| 2026-12-30 | `8c6a436` `turnKind:'resume'` 显式续作语义（不落 input 块、恢复不补空 user 块）；新增 BC-014，同步 `agentdev-030-session-arrangement.md` 消费块例外 | `packages/core/test/thread-owned/wo28-host-resume-input.test.ts`、W28 / FD-005b |
| 2026-12-30 | `be18e81` ThreadHost opt-in 步边界注入 pending 输入（`injectPendingInputs` / `shouldInjectPendingInput`、`consumedByInputId`、`consumedInputIds` / `consumedSourceRefs`）；新增 BC-015，同步事件契约与常驻 Session 契约 §6.1 / §8 / §11 | `packages/core/test/thread-owned/wo29-host-inject-pending.test.ts`、W29 / W37 |
| 2026-12-30 | 用户裁决：`injectPendingInputs` 改为默认开启、允许显式关闭（与旧 react-loop `consumeQueuedInputs` 同形）；更新 BC-015 与常驻 Session 契约 §6.1 / §8 / §10 / §11，wo29 测试默认断言改为默认开启并补显式关闭 / 显式启用覆盖 | `packages/core/test/thread-owned/wo29-host-inject-pending.test.ts`（14 项） |
