# AgentDev 0.3.0 ThreadHost 常驻 Session、受控注入、能力面与后台投递契约

- 日期：2026-12-29
- 范围：`packages/core/src/core/thread-owned/`、`packages/shell-feature/`、对应测试与包 README
- 依据：`ThreadHost` 常驻化（同 generation 内 Session 过渡不重建 Feature）与受控上下文写入、能力目录/invoke/激活/metadata、子 Session 新基座只读预览、Shell 后台投递注入的既有 ADR-0002 / ADR-0074 / ADR-0079 约束
- 状态：实现与定向/回归验证结果见本文第 11 节；不改旧 `Agent` / `AgentSession` / `WorkThread` 路径，不引入兼容垫片

## 1. 常驻 Session 过渡：`ThreadHost.transitionSession`

```ts
export interface ThreadHostTransitionSessionOptions {
  readonly toSessionId: SessionId;
  /** 本次接续形态（trim / summary 等），随绑定生效点回传宿主。 */
  readonly mode?: string;
}

export interface ThreadHostSessionBinding {
  readonly threadId: ThreadId;
  readonly generation: number;
  readonly fromSessionId: SessionId;
  readonly toSessionId: SessionId;
  readonly mode: string | null;
}

export interface ThreadHostTransitionSessionResult {
  readonly status: 'switched' | 'unchanged';
  readonly changed: boolean;
  readonly binding: ThreadHostSessionBinding;
  readonly contextConstructed: boolean;
}

async transitionSession(options: ThreadHostTransitionSessionOptions): Promise<ThreadHostTransitionSessionResult>
```

### 1.1 前置校验（只读已提交事实）

按顺序读取 `store.readProjection(threadId)` 并校验：

1. thread 可读（损坏/缺失映射为 `session_transition_rejected` 的 `reason`）；
2. `archived === false`，否则 `reason: 'thread_archived'`；
3. `runtimeGeneration === host.generation`，否则 `reason: 'stale_generation'`（拒绝旧代）；
4. `runtimeStatus === 'running'`，否则 `reason: 'runtime_not_running'`；
5. `headFrozen === false`（无活动接续候选），否则 `reason: 'succession_active'`；
6. `headSessionId === toSessionId`，否则 `reason: 'session_not_authority'`；
7. 当 `fromSessionId !== toSessionId` 时当前 Session 必须已在 `historicalSessionIds` 中，否则同样 `session_not_authority`。

校验失败抛 `ThreadHostError('session_transition_rejected', …, { reason, fromSessionId, toSessionId, generation })`：不改动任何宿主内存状态，不写事实，不关闭后续消费。

### 1.2 并发拒绝

- 任何 `runCall` / `runInput` 执行期间（`executingDepth > 0`）或另一个 `transitionSession` 进行中，`transitionSession` 立即抛 `ThreadHostError('host_busy', …, { operation: 'session-transition' })`，不改状态；
- `previewBaseContext` 与 `invokeCapability` 在过渡进行中同样以 `host_busy` 拒绝；`previewBaseContext` 在调用执行中亦拒绝；
- `transitionSession` 成功后再用同一 `toSessionId` 重复调用返回 `{ status: 'unchanged', changed: false }`，不切换上下文、不重复通知（幂等）；若前一次成功通知回调抛错未确认，重复调用会重试通知同一绑定。

### 1.3 切换生效的宿主状态（原子，失败恢复）

校验通过后先捕获旧内存快照，再一次性应用新绑定并调用 `syncWorkingContext()` 加载新 Session 的已提交 surface：

- `host.sessionId`（`ThreadHost` 的字段改为当前会话 getter）切换为 `toSessionId`；
- `host.runtime` 与 `host.composition` 用新 `sessionId` 重建绑定（保持同 `store/threadId/generation/runtimeBarrier`），`host.runtime.sessionId` / `host.composition.sessionId` 同步切新；
- 新建工作 `Context` 与对外只读 `contextView`（旧 Context 引用不再被宿主继续写入，旧视图仍只读）；
- `runtimeInstanceId` / ExecutionStatus 跟踪器 / `callCounter` / `turnCounter` / `usageStats` / `lastCallOutcome` / `pendingToolDeliveries` / `facade` 输入缓存等**会话级**状态重置（新 Session 的 `_callIndex` 从 `-1` 重新开始，第一轮为 `0`）；
- `contextConstructed = false`、`committedSurfaceMessages = []`、`pendingContributions = []`，新 Session 基座在首次 `runInput` 时按 `ensureBaseContext` 构造一次；
- observer scope 动态读取当前 `sessionId`，后续通知/会话事件/执行状态均带新 `sessionId`；
- `getObservationScope()` 返回当前 scope。

**Feature 生命周期不变**：不调用 `onDestroy`、不重新 `onInitiate`、不调用 `restoreState`、不重建 Feature 实例、工具注册表、context injectors、LLM/provider、`registerPendingWorkProvider` 回调、外部连接与业务内存对象全部保持原对象。`host.getLLM()`、Feature 字段、工具闭包引用与持久连接继续有效。

**模型决策版本继续有效**：`compositionRevision` 保持同一有效 revision；Feature 状态版本按 `thread:<threadId>` scope 继续增量捕获。正常接续时旧 `live` 视图因 head 改变会按 `context_changed` 派生为 `unproven`；宿主在成功过渡后记录“画面实例内存连续”内部标志，允许下一次 `before-decision` 自动 `captureState` 在新 Session 下写新版本（`source.sessionId = 新 Session`，`parentVersion` 接续前一版本），不调用 `restoreState` 也不伪造旧来源。旧决策记录仍可解析到旧版本来源；新决策引用新版本，同一 `compositionRevision`。

**失败关闭消费不回滚 head**：切换应用后若 `syncWorkingContext` 等出现意外失败，宿主恢复旧内存快照（旧 `sessionId/runtime/composition/Context/只读视图/会话级计数/Feature 连续性标志`），把已提交 head 留在账本（不回滚），并设置 `consumptionClosed`；随后 `acceptInput` / `adoptPendingInput` / `runCall` / `runNextInput` / `runInput` 均抛 `ThreadHostError('consumption_closed', …, { reason })`。显式再次调用 `transitionSession` 成功是唯一修复入口（成功会清除关闭标志）。

### 1.4 宿主绑定生效点

```ts
export interface ThreadHostOptions {
  readonly onSessionBound?: (binding: ThreadHostSessionBinding) => void | Promise<void>;
  // ...
}
```

- 只在**切换成功之后**调用：此时新 `Context`、runtime/composition 绑定、observer scope 与已提交 surface 均已生效；
- `binding` 携带 `threadId`、`fromSessionId`、`toSessionId`、`generation` 与归一化 `mode`（缺省 `null`）；
- 对同一 `(from,to,generation,mode)` 只通知一次（成功后才记录已通知键）；重复 `transitionSession` 或回调失败后的重试均保持幂等；
- 不新增通用 Feature 生命周期 hook，也不为每个账本事件派发 Feature 回调；宿主经该显式回调/`transitionSession` 返回值/`getSessionBinding()` 观察绑定生效点；
- `host.getSessionBinding()` 返回最近一次成功绑定。

## 2. 受控 Context 写入权与只读 facade

新增 `ContextWriteDeniedError`（`code = 'context_write_denied'`，从 `@agentdevjs/core` 导出）与 `thread-owned/context-access.ts` 守卫。

- **仅本次钩子/回调有效**：`ContextConstruct`、`CallStart`、`StepStart`、`StepFinish`、`ToolUse`、`ToolFinished`、`CallResultTransform`（无 Context）、`CallFinish`、`TurnSettled`、`TurnInterrupted`、`onCapabilityActivations`、`onTurnMetadata` 和 `invokeCapability` 的 prompt 激活注入，均创建独立的一次性写窗口；传给 Feature 的 `ctx.context` 是该窗口的受控视图（叠加 `withMessageSource`）。
- **正常 await 注入**：钩子/回调返回 Promise 时窗口保持到 Promise 落定，`await` 之后追加消息仍有效；同步返回时窗口在调用栈内立即撤销（同 tick 的未等待微任务晚写也会被拒绝）。
- **旧引用/异步晚写拒绝**：窗口撤销后，之前捕获的 `ctx.context` 追加消息抛 `ContextWriteDeniedError`；不会改工作 Context、不会进入 pendingContributions/Ledger/下一轮模型请求。
- **facade/宿主旁路不可写**：`host.getContext()` 与 `host.getAgentFacade().getContext()` 返回同一个只读视图（`===` 保持既有 WO-21 契约）：读方法可用，追加与结构改写方法抛 `ContextWriteDeniedError`；即使在钩子窗口内也不能经 facade 写。只读视图的 `getLast`/`slice`/`filter`/`getAllEnriched` 返回克隆，内部可变字段（`messages` 等）不可访问，直接属性写入/删除不可用。
- **只追加**：`clear` / `apply` / `restore` / `truncateToBoundary` / `rewriteToolCall` / `restoreTombstone` 在 Feature 视图上始终拒绝；只有宿主内部使用原始 `Context` 做工作副本重建。
- 工作 Context 仍是可重建副本；模型请求仍从已提交前缀编译，Hook 对已提交前缀的修改仍被拒绝。

## 3. 新 Session 基座只读收集：`ThreadHost.previewBaseContext`

```ts
export interface ThreadHostBaseContextPreviewOptions {
  readonly sessionId?: SessionId;       // 目标候选 Session（缺省当前）
  readonly sourceSessionId?: SessionId; // 接续来源（缺省当前）
  readonly mode?: string;
}

export interface ThreadHostBaseContribution {
  readonly blockId: string;             // 与 ensureBaseContext 同源：base:<index>:<hash16>
  readonly producer: string;
  readonly kind: ContextBlockKind;
  readonly message: BlockMessage;
  readonly exists: boolean;             // 该 blockId 是否已在本 Thread 已提交块库
  readonly newBlock?: NewContextBlockInput;
}

export interface ThreadHostBaseContextPreview {
  readonly threadId: ThreadId;
  readonly fromSessionId: SessionId;
  readonly sessionId: SessionId;
  readonly mode: string | null;
  readonly systemMessage: string;
  readonly contributions: readonly ThreadHostBaseContribution[];
  readonly orderedBlockIds: readonly string[];
  readonly newBlocks: readonly NewContextBlockInput[];
}

async previewBaseContext(options?): Promise<ThreadHostBaseContextPreview>
```

语义与保证：

- 渲染系统提示词（复用 `previewSystemMessage`，含 Feature 数据源与 `systemContext`）并在**隔离 scratch Context** 上执行 `ContextConstruct` 钩子；不写任何账本事实（`block.committed` / `feature.state.captured` 等），不改宿主工作 Context / `pendingContributions` / `contextConstructed`，不触发 `captureState`/`restoreState`；
- 钩子对 Feature 的方法以影子副本执行（普通对象/数组/Map/Set/Date 深复制隔离），不改真实 Feature 的业务字段；预演 facade 的 `getContext()` 读 scratch 只读视图、`getFeature()` 返回影子副本、`_callIndex = -1`（与接续后首个基座构造相同）、`registerPendingWorkProvider` no-op；
- `blockId` 与 `ensureBaseContext` 完全一致：pending 消息按 `[system?, ...hook 追加]` 编号，`base:<i>:<sha256 前 16 位>`；已有块返回 `exists: true` 且不进入 `newBlocks`；
- 宿主把 `orderedBlockIds` 放在接续计划 `session.successor.ready / thread.head.advanced` 新 Session 编排首位，并把 `newBlocks` 放入计划 `newBlocks`；`thread.head.advanced` 原子发布后调用 `transitionSession`；
- 首次 `runInput` 的 `ensureBaseContext` 正常执行一次 `ContextConstruct`（真实 Feature，业务状态此时才可能更新），因基座块已在新 Session surface 中，`commitBlockMessage` 命中同一稳定 blockId 不重复落块/不追加引用；不会把基座重复追加到种子尾部；旧 Session surface 保持只读不变；
- 若接续计划未包含预演基座块，`ensureBaseContext` 仍按既有只追加语义补齐（不静默丢弃，也不改写旧代）。

## 4. 能力目录、invoke、激活与 metadata 派发

### 4.1 能力面（与旧 Agent 对齐）

- 初始化顺序：`getTools` → `getAsyncTools` → `onInitiate` → `getCapabilities()` 注册到 `ThreadHost` 内部 `CapabilityRegistry` → 收集 hooks/context injectors；注册错误包成 `feature_init_failed`（`stage: 'capabilities'`）；
- `async getCapabilitySnapshot(filter?: { entryPoint?: CapabilityEntryPoint }): Promise<CapabilitySnapshot[]>`：真实声明目录，返回 `CapabilitySnapshot[]`；
- `async invokeCapability(ref, args, entryPoint, opts?: { timeoutMs? }): Promise<CapabilityInvokeResult>`：与旧 Agent 同签名/同错误码（`not_found` / `entry_point_denied` / `execute_failed` / `timeout`）；`entryPoint === 'feature'` 且 `kind === 'prompt'` 时成功后立即在当前工作 Context 派发 `onCapabilityActivations([ref])`（`slash` 入口不重复派发）；
- `async dispatchTurnActivations(refs: readonly string[]): Promise<void>`：按 registry 归属去重分组派发给 `feature.onCapabilityActivations(refs, { context })`，未知 ref 记 warn，单个 Feature 失败回滚其本次贡献并继续，成功追加进入 pendingContributions；
- 输入携带激活：`ThreadHostInputOptions.activations` / `ThreadHostRunOptions.activations` 与 `metadata[THREAD_INPUT_ACTIVATIONS_METADATA_KEY]`（键常量值 `'capabilityActivations'`）在接纳时合并去重并写入 `input.accepted.metadata` 保留键持久化；执行该输入时还原为激活列表并从传给 Feature/CallStart/PreCallStart 的 metadata 中剥离；激活在 `CallStart` 反向钩子与用户消息落位之前派发（旧 Agent 同序）。

### 4.2 metadata 派发去重（参旧 Agent）

- **call 边界**：输入的 `metadata`（去除保留激活键后）只经 `PreCallStartContext.metadata` / `CallStartContext.metadata` 暴露，`runInput` 不自动调用 `onTurnMetadata`；一条消息只走其一，避免实现双入口的 Feature（如 session-reference / topic-management / file-reference）重复注入；
- **显式/步边界入口**：`async dispatchTurnMetadata(metadata: Record<string, unknown>): Promise<void>` 按 `metadata` 键 = Feature 名派发给 `feature.onTurnMetadata(value, { context, agent: facade })`，无归属/未实现处理器的 key 记 warn 不静默丢；受控上下文窗口同钩子；成功追加进入 pendingContributions；保留激活键跳过；
- 单 Feature 失败回滚它产生的贡献并继续其余派发。

## 5. 工具模板与观测窄查询

均只读、不写事实、不暴露 `execute`/可变内部对象（返回冻结的窄结构）：

- `getToolSnapshot(): readonly ThreadHostToolSnapshotEntry[]` — 工具名、摘要、`parameters`、经 `getToolRenderConfig` 规范化的 `render`（`call`/`result` 模板名或 `__inline__`，内联模板原样带 `inlineCall`/`inlineResult`）、`executionMode`、`parallelizable`、`rewritable`、`timeout`、`source`、`state`、`enabled`；覆盖被覆盖条目（`superseded`）；
- `getTemplateSnapshot(): ThreadHostTemplateSnapshot` — `{ resourceRoots: string[], entries: Record<templateName, { root, rel }> }`，与旧 `Agent.withViewer`/ViewerWorker 注册同口径：按 Feature 包根 `realpath` 去重，候选 `dist/templates/<name>.render.js` / `dist/features/<feature>/templates/<name>.render.js`，缺失模板不伪造；
- `getHookSnapshot(): readonly HookLifecycleSnapshot[]` — `HooksRegistry.getSnapshot()` 的已注册 Hook 生命周期/顺序/来源/启用态；
- `getHookInspectorSnapshot(): HookInspectorSnapshot` — 与旧 `Agent` 面板同形的 `lifecycleOrder` / `features`（含 tools、hook/tool 计数）/ `hooks` / `standaloneTools?`；
- `getOverviewSnapshot(): AgentOverviewSnapshot` — 当前工作 Context 消息/toolCall/turn 计量、`usageStats.toSnapshot()`、`readExecutionStatus()` 与模型元数据；
- `getObservationScope(): ThreadHostObservationScope` — 当前 observer scope（Session 切换后跟随新绑定）。

## 6. ShellFeature 宿主注入后台投递

- `ShellFeatureConfig.deliver?: WakeupDeliver`：宿主直接注入后台通知投递器；提供后不构造/不使用 Viewer HTTP 投递器，投递失败由 `BackgroundAccess` 保留未送达事实（`bg_status` 补取）；
- `FeatureInitContext.deliverWakeup?: WakeupDeliver`：ThreadHost 装配时向每个 Feature 传入；`ThreadHostOptions.deliverWakeup?: WakeupDeliver` 为宿主注入值；未注入时传入**明确拒绝**的 handler（`Background wakeup delivery is not available in this ThreadHost`），Feature 不得回退 Viewer/DebugHub；
- `ShellFeature` 解析优先级：`config.deliver` → `ctx.deliverWakeup` →（仅旧 Agent 无该字段时）`createViewerUserTurnDeliver(agentId)`；`scopedWakeup` 对带 `workScope` 事件优先不变；ThreadHost 路径（`deliverWakeup` 属性存在，包括默认拒绝 handler）禁止回退 Viewer；
- `BackgroundAccess.pendingWakeups()` 作用域规则（BC-013）：登记时经 `scopedWakeup.getWorkScope()` 捕获 `workScope`；当前 `getWorkScope()` 有定义时只申报同作用域工作（`CallOutcome.suspended` 与 `pendingWakeups` 不被其它执行作用域的残留后台触发），未配置 `getWorkScope` 或当前作用域为 `undefined` 时保持全集；
- 不存在 Viewer 成功/失败后的静默降级：宿主未注入时后台通知保留未送达并显式报错留痕。

## 6.1 步边界注入（`injectPendingInputs`）与 `turnKind:'resume'` 语义

### 6.1.1 步边界注入（框架 BC-015，`be18e81`）

- **开关**：`ThreadHostOptions.injectPendingInputs?: boolean`（默认开启，显式传 `false` 关闭并保持「一次 `runInput` 只消费一条输入」的旧契约；与旧 `react-loop` 的 `consumeQueuedInputs` 同形）；`ThreadHostRunOptions.injectPendingInputs?: boolean` 可对单次 `runInput` 覆盖宿主级开关。Claw 生产装配依赖默认开启（D-11）。
- **注入时机**：启用后，一次 `runInput` 在工具步 / 继续步边界与成功收尾前消费其余 pending 输入并注入当前回合，使其在下一次模型请求可见（对齐旧 `react-loop` drain 语义）；取消 / 中断不注入；注入项经 `PreCallStart` 逐项准入（比旧版严格，W24 / W37-R4 有意差异）。不产生独立 turn / outcome。
- **输入形态**：user → user 消息；reminder → 带 `source` 的 system 消息；resume → 消费即弃（不落消息、不进 `consumedSourceRefs`）。
- **过滤谓词**：`ThreadHostOptions.shouldInjectPendingInput?: (input: { inputId, text, turnKind, metadata? }) => boolean`；返回 `false` 的 pending 输入本轮不注入、保持 pending；缺省接受所有候选（Claw 用于按执行作用域拒绝跨作用域唤醒串入当前工单轮）。
- **账本与结果**：注入输入先 `input.consumed` 再 `block.committed(input:<id>)`；`input.consumed` 可选 `consumedByInputId`（非空、不能等于自身、必须指向已接纳输入；见事件契约）。`ThreadHostCallOutcome` 新增 `consumedInputIds`（按注入顺序，含 resume）与 `consumedSourceRefs`（按注入顺序，resume 不进）。
- **已知边界（W37 复核，尚未修复）**：错误完成 / 截断 / 空响应耗尽路径不 drain（最小可行版边界，非旧版全量语义，W37-R3）；已 `input.consumed` 但块提交被拒（接续冻结窗口）时 `stopped` 返回值未被消费方读取（W37-R5）；Claw 侧 R-1 / R-2 见 Claw 行为变化登记册 BC-017。

### 6.1.2 `turnKind:'resume'` 语义（框架 BC-014，`8c6a436`）

- `ThreadHost.runInputScoped` 对 `turnKind:'resume'` 的输入只记 `input.consumed`，**不提交 `input:<id>` 消息块**（对齐旧 `Agent` `kind:'resume'` 路径）。
- `recoverPendingInputs` / 恢复路径对已接纳的 `turnKind:'resume'` 输入跳过，不补空 user 块。
- 续作输入仍受常规权威与冻结校验（`session_not_authority` / `succession_active` 等）；`input.consumed` 正常记录消费。
- Claw 侧 D-12 自动续作以 `inputId: resume:<rootInputId>:<n>` 提交此类输入并透传链式 metadata（见 Claw 运行手册 §2.8、Claw BC-018）。

## 7. 新增错误码（`ThreadHostErrorCode`）

- `host_busy`：并发执行/并发过渡/过渡中预览或调用能力；
- `consumption_closed`：过渡失败关闭后的消费拒绝；
- `session_transition_rejected`：已提交事实/状态前置校验拒绝（`details.reason` 为稳定 ledger 拒绝原因）；
- `session_transition_failed`：校验通过后切换意外失败（恢复旧内存状态、关闭消费、不回滚 head）。

## 8. 公共导出变化（`@agentdevjs/core`）

- 值：`THREAD_INPUT_ACTIVATIONS_METADATA_KEY`、`ContextWriteDeniedError`；
- 类型：`ThreadHostSessionBinding`、`ThreadHostSessionBoundHandler`、`ThreadHostTransitionSessionOptions`、`ThreadHostTransitionSessionResult`、`ThreadHostBaseContextPreviewOptions`、`ThreadHostBaseContextPreview`、`ThreadHostBaseContribution`、`ThreadHostToolRenderSnapshot`、`ThreadHostToolSnapshotEntry`、`ThreadHostTemplateEntry`、`ThreadHostTemplateSnapshot`；
- `ThreadHostInputOptions` / `ThreadHostRunOptions` 新增 `activations?: readonly string[]`；`ThreadHostRunOptions` 另新增 `injectPendingInputs?: boolean`（单次覆盖）；`ThreadHostOptions` 新增 `deliverWakeup?`、`onSessionBound?`、`injectPendingInputs?`（默认开启，可显式关闭）、`shouldInjectPendingInput?`；`ThreadHostCallOutcome` 新增 `consumedInputIds?` / `consumedSourceRefs?`；`InputConsumedPayload` 新增可选 `consumedByInputId?`；`FeatureInitContext` 新增 `deliverWakeup?`。

## 9. 不做 / 边界

- 不为每个账本事件新增通用 Feature hook；Session 绑定生效点仅是显式 `onSessionBound` / `transitionSession` 返回 / `getSessionBinding()`；
- 不伪造 Feature 外部运行态恢复：接续不 dispose/init/restore，运行时资源与连接保持原实例；真正重启仍走既有 `assemble` + `restoreFeatureStates`；
- 不改变 `input.accepted` 事件 payload 形状：激活列表复用允许的 `metadata` 保留键；
- `ContextConstruct` 预览以影子副本隔离常见可写字段；若 Feature 在钩子内修改模块级/闭包全局状态或共享类实例内部字段，不属于框架可隔离范围，ContextConstruct 钩子仍应保持“只贡献内容、不做业务副作用”的既有约定；
- 预览不自动代宿主构造接续计划；宿主须把 `orderedBlockIds`/`newBlocks` 写入 `session.successor.ready` 才能保证新基座位于新 Session 首位而不落到种子尾；
- 旧 `Agent` 不启用受控 Context 守卫（其既有行为保持不变）；只读 facade 视图、结构改写拒绝只作用于 ThreadHost。

## 10. 接口报告摘要（给派发方/Claw 适配）

1. 常驻切换：`await host.transitionSession({ toSessionId, mode? })` → `{ status: 'switched'|'unchanged', changed, binding: { threadId, generation, fromSessionId, toSessionId, mode }, contextConstructed }`；宿主绑定生效点：`ThreadHostOptions.onSessionBound(binding)`（成功切换后、含 from/to/mode、重复幂等）与 `host.getSessionBinding()`。
2. 接续前基座收集：`const preview = await host.previewBaseContext({ sessionId: candidateSessionId, mode })`；把 `preview.orderedBlockIds` 置顶、`preview.newBlocks` 放入接续计划 `newBlocks`；head advanced 后调用 `transitionSession`。
3. 输入激活：把激活 refs 放入 `acceptInput/runCall` 的 `activations`，或写入 `metadata.capabilityActivations`；Core 持久化并在该轮 `CallStart` 前派发并剥离保留键；call 边界 metadata 仅走 `CallStartContext.metadata`（不自动 `onTurnMetadata`），需要运行中派发时调 `host.dispatchTurnMetadata(metadata)`。
4. 能力面：`await host.getCapabilitySnapshot({ entryPoint: 'slash' })`、`await host.invokeCapability(ref, args, 'slash'|'feature')`、`await host.dispatchTurnActivations(refs)`。
5. 工具模板/观测：`host.getToolSnapshot()`、`host.getTemplateSnapshot()`、`host.getHookSnapshot()`、`host.getHookInspectorSnapshot()`、`host.getOverviewSnapshot()`、`host.getObservationScope()`。
6. Shell 后台投递：旧路径仍可用 `ShellFeature({ deliver })` 或由 ThreadHost 通过 `ThreadHostOptions.deliverWakeup`（→ `FeatureInitContext.deliverWakeup`）注入；ThreadHost 未注入时提供明确拒绝 handler，Shell 永不回退 Viewer HTTP。
7. 步边界注入与 resume：宿主 `ThreadHostOptions.injectPendingInputs`（默认开启，`false` 显式关闭；Claw 依赖默认开启）与 `shouldInjectPendingInput`；`ThreadHostRunOptions.injectPendingInputs` 单次覆盖；`turnKind:'resume'` 输入只消费不落消息块（见 §6.1）。

## 11. 验证证据

- 新增测试：`packages/core/test/thread-owned/host-session-transition.test.ts`（5 项）、`host-context-write-guard.test.ts`（1 项）、`host-capability-metadata.test.ts`（2 项）、`host-narrow-queries.test.ts`（1 项），`packages/shell-feature/test/deliver-injection.test.ts`（4 项）。
- 新增 4 个 core 定向测试 + 5 个既有 Host/Observation 契约文件：`npx vitest run … --maxWorkers=1` 通过 9 文件 / 37 项。
- 既有核心 ThreadHost/观测契约回归（`host-contract`、`wo15`、`wo17`、`wo18`、`wo19`、`wo21`、`wo22`、`wo23`、`wo24`）：9 文件 / 57 项通过。
- `packages/shell-feature` 全量测试：13 文件 / 160 项通过（含新增交付注入 4 项；旧 Agent/Viewer 路径回归保持）。
- `npm run typecheck -w @agentdevjs/core`：退出码 0。
- `npm run build -w @agentdevjs/core`、`npm run build -w @agentdevjs/shell-feature`：构建成功（含 DTS）。
- `npx tsc --noEmit -p packages/shell-feature/tsconfig.json`：退出码 0。
- `npx eslint` 变更源文件无 error/warning；`git diff --check` 通过。
- BC-014（`8c6a436`）：新增 `packages/core/test/thread-owned/wo28-host-resume-input.test.ts`（`turnKind:'resume'` 不落 input 块、恢复不补空 user 块）。
- BC-015（`be18e81`）：新增 `packages/core/test/thread-owned/wo29-host-inject-pending.test.ts`（现 14 项，覆盖默认开启、显式关闭、显式启用、user / reminder / resume 注入、取消不注入、过滤谓词、`consumedByInputId` / `consumedInputIds` / `consumedSourceRefs`）；W37 复核在父提交 `8c6a436` 复跑该测试得到 6 红 / 2 绿（证明测试有效性），`npx vitest run test/thread-owned` 52 文件 / 265 项通过；2026-12-30 默认值改为默认开启，修前默认开启用例 1 红、修后 14/14 绿。
- 未执行：全量 `core` 所有工作区测试、TLA/TLC 复跑、真实浏览器/Claw 宿主联调（本工单只改本仓 core/shell-feature 与契约/测试）。
