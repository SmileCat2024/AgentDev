# AgentDev 0.3.0 官方运行包接入契约与逐包矩阵（WO-07）

- 日期：2026-12-27
- 状态：WO-07 已提供公共宿主装配、官方运行包逐包接入与逐包契约/生命周期验证证据；不把任何性质卡片标记为 `verified`，也不提前代替 WO-08 长链路验收
- 范围：`packages/core/src/core/thread-owned/host.ts`、`official.ts`、`packages/core/src/index.ts` 必要导出、`scripts/verify-official-packages.mjs`、`test/official/helpers.ts`、全部官方 workspace 包的 `test/official-host.test.ts` 与 `packages/core/test/official-packages-lifecycle.property.test.ts`
- 依据：本仓库 ADR-0002；AgentDevClaw-0.3.0 ADR-0079；[WO-07 工单](../dispatch/agentdev-030-work-order-bundle.md)；[验证计划 V5 / V6 场景 8](../plans/2026-12-27-agentdev-030-verification-and-dispatch-plan.md)；[不变量目录](agentdev-030-invariant-catalog.md)
- 行为变化：支撑 BC-001、BC-005、BC-007、BC-008 的官方包/宿主接入证据；不修改旧 `AgentSession`、`FileSessionStore`、`WorkThread` 运行路径

## 1. 公共宿主装配入口（Claw 可调用）

WO-07 在 `packages/core/src/core/thread-owned/` 新增 `official.ts` 与 `host.ts`，并通过 `@agentdevjs/core` 公共入口导出：

- 宿主值：`ThreadHost`、`ThreadHostAgentFacade`、`ThreadHostError`、`InMemoryThreadHostToolResultArchive`、`assembleThreadHost`；
- 官方声明/预检：`describeOfficialFeature`、`validateOfficialFeatureAssembly`、`buildOfficialCompositionSpec`；
- 类型：`ThreadHostOptions`、`ThreadHostDeclaration`、`ThreadHostCallOutcome`、`ThreadHostAcceptInputResult`、`ThreadHostInputOptions`、`ThreadHostRunOptions`、`ThreadHostPendingInput`、`ThreadHostFeatureStateCaptureResult`、`ThreadHostRestoreFeatureStateOptions`、`ThreadHostRestoreFeatureStateResult`、`ThreadHostToolResultArchive`、`ThreadHostToolResultEntry`、`OfficialFeatureDeclaration`、`OfficialHookDeclaration`、`OfficialFeatureAssemblyValidation`、`OfficialCompositionInputs`、`ThreadHostErrorCode`、`ThreadHostErrorDetails`。

`assembleThreadHost(options)` 的输入是真实 `ThreadEventStore`、`threadId`、`sessionId`、`generation`、真实 `AgentFeature[]` 与宿主提供的 `LLMClient`；可选 `featureConfigs`、`systemMessage`、`maxSteps`、`runtimeBarrier`、`toolResultArchive`、`toolReconcile`、`modelControl`、`logger`、`idFactory`、`now`、`featureStateScope`。它只消费 Thread-Owned 公共契约，不读取或写入旧 Session / WorkThread 存储：

- 装配前调用 `validateOfficialFeatureAssembly`：校验 `static hooks` 声明、`policy` 唯一性、依赖图（`resolveFeatureOrder`）、manifest/工具重名预检；失败抛 `ThreadHostError('feature_assembly_invalid')`，不写事实。
- 逐 Feature 执行真实生命周期：`getTools` → `getAsyncTools` → `onInitiate` → hooks/context injectors 收集；初始化失败抛 `feature_init_failed`，已初始化 Feature 逆序 `onDestroy`，不写 composition 事实。
- 从真实 Feature 声明与注册工具构造四维 `CompositionRevisionSpec`（`declaredVersions`、`implementationIdentity`、`behaviorIdentity`、`axSurface`）；首次装配 `establishComposition`，摘要一致时复用有效 revision 不追加事实，摘要变化走 `stage → validate → commit` 并保留历史 revision。
- 声明快照 `getDeclaration()` 逐 Feature 给出 `featureName`、`packageName`、`packageVersion`、`packageRoot`、`source`、`description`、`dependencies`、`hooks`、`tools`、`stateful`、`contextInjectors`、`templateNames`、`manifest`；属性测试核对所有 Feature 声明来自 `packages/<pkg>/dist/` 构建产物且携带 `@agentdevjs/*` 包身份。

### Thread 驱动的运行链路

| 环节 | 宿主行为 | Thread 事实 |
|---|---|---|
| 输入接纳/消费 | `acceptInput` / `runCall` / `runInput` / `runNextInput` / `runPendingInputs`；输入正文由宿主内存暂存，账本只保存输入 ID 与消费边界 | `input.accepted` / `input.consumed` |
| 模型请求 | 每 Step 先捕获连续 Feature State View，再调用注入的 `LLMClient`；模型异常返回 `model_request_failed` 且不伪造决策 | 自动 `feature.state.captured`、`decision.recorded`（回指 `sessionId`、`generation`、`compositionRevision`、`featureStateRefs`） |
| 工具 | 真实工具注册表 + 上下文注入器；`ThreadRuntime.executeToolCall` / `deliverToolResult` 分离执行、结果持久化与交付；`delivered` 仅在下一次包含目标工具结果的模型请求取得响应后确认 | `tool.call.started` / `tool.result.stored` / `tool.result.delivered` |
| 影响行为的 Hook | `guard`（ToolUse / StepFinish）与 `transform`（ToolResultTransform）记录 allow/deny/rewrite/error 并关联工具调用或决策；`observe` 仅执行不落事实 | `hook.effect.recorded` |
| 状态恢复 | `captureFeatureStates` / `restoreFeatureStates(reason, { featureIds?, versions?, restoreOrigin? })`；无状态显式 `skipped/not_stateful`，迁移失败显式 `migration_failed`，缺失连续性不伪装为 live | `feature.state.captured` / `feature.state.restored` |
| Runtime 换代 | `stopRuntime` / `recoverRuntime` 仅经 `runtime.stopped` / `runtime.recovered` 改变 generation；旧 host 写入被 fence 拒绝 `stale_generation` | 运行代事实 |
| 平台入站桥接 | `getAgentFacade().onCall(input, undefined, undefined, metadata)` 供 bot Feature 复用既有约定；`metadata` 进入 `CallStart` 上下文，供渠道 system 注入 | 与 `runCall` 同一 Thread 链路 |

宿主错误码：`invalid_options`、`host_disposed`、`thread_not_found`、`thread_not_authorized`、`feature_assembly_invalid`、`feature_init_failed`、`composition_failed`、`decision_state_unavailable`、`input_content_unavailable`、`input_accept_conflict`、`state_capture_failed`、`state_restore_failed`、`tool_execution_failed`、`tool_reconcile_unavailable`、`hook_effect_failed`、`model_request_failed`。

### 对官方包接入问题的修正

逐包真实接入暴露并修正了以下官方包问题（均位于本次 WO-07 范围内）：

- `@agentdevjs/audit-feature`、`@agentdevjs/audio-feedback-feature`、`@agentdevjs/plugin-compat-feature` 缺少 `getPackageInfo()`，导致宿主无法在 CompositionRevision 中核销真实包名/版本与加载来源；已补齐并返回 `@agentdevjs/*` 包信息。
- `@agentdevjs/plugin-compat-feature`：插件 `onInitiate` 动态加载阶段注册的工具此前没有进入宿主工具表（`getAsyncTools` 先于 `onInitiate` 调用，`initContext.registerTool` 未被使用）；已把初始化上下文传入 Feature，插件工具在初始化阶段注册到宿主；同时把插件入口 `import` 改为 `pathToFileURL(...).href`（Windows 绝对路径）并修正 `resolvePath` 的 ESM `require('path')` 用法。
- `@agentdevjs/visual-feature`：构造函数此前丢弃 `monitoring` / `cache` / `errorHandling` / `workspaceDir` 等配置，导致 `monitoring: { enabled: false }` 无法生效并在真实宿主中启动后台 Worker；已保留原始配置并让 Python 默认路径锚定 `workspaceDir`。

## 2. 逐包核销矩阵

全部包的实际加载来源均为 workspace 符号链接指向的 `packages/<dir>/dist/index.js`（`package.json#main`）；构建与严格类型检查由验证入口逐包执行。外部网络平台仅使用确定性替身，其余使用真实包与真实 `ThreadHost` / `ThreadEventStore`。

| 包（版本） | 加载来源与接入形态 | 真实接入/最小调用/故障恢复证据 | 外部替身与剩余限制 |
|---|---|---|---|
| `@agentdevjs/core` (0.1.1) | `packages/core/dist/index.js`；`ThreadHost` 公共装配 + Core 内置 Feature（Example / Todo / OpencodeBasic / Skill / UserInput / OutputGuard） | `packages/core/test/official-host.test.ts`：真实工具循环、声明与状态版本；`packages/core/test/thread-owned/host-contract.test.ts`：装配幂等、非法声明/初始化失败清理、模型/工具/Hook/状态链路、Runtime 恢复与恢复失败、受控并发单胜者；`packages/core/test/official-packages-lifecycle.property.test.ts`：全部官方 Feature 包共享生命周期 fast-check 性质 | 模型使用 `ScriptedLLM`；旧 Agent 运行路径未切换。无状态恢复测试中的 `migration_failed` / `stale_generation` / 并发竞争均显式断言 |
| `@agentdevjs/llm` (0.1.1) | `packages/llm/dist/index.js`；真实 `createAnthropicLLM` 适配器接入 `ThreadHost` | `packages/llm/test/official-host.test.ts`：真实 Anthropic wire 请求（system/tools/messages）、响应经 ThreadHost 完成决策；HTTP 401 映射 `model_request_failed` 且不写决策 | Anthropic HTTP 使用确定性 `fetch` 替身；未连接真实 API，未在本文件覆盖 OpenAI / Responses 路径（既有 LLM 测试覆盖） |
| `@agentdevjs/viewer` (0.1.1) | `packages/viewer/dist/index.js`；真实 `ViewerWorker` HTTP + UDS + 只读调试 MCP，消费 `ThreadHost.getDeclaration()` 派生的 hook inspector | `packages/viewer/test/official-host.test.ts`：回环 HTTP `/api/agents`、MCP `listTools`/`get_agent`/`get_hooks` 读取同一份宿主声明；同端口第二实例启动失败且原实例仍可用 | 测试清除 Claw 注入的 `AGENTDEV_VIEWER_*` / `PROTOCLAW_*` 环境变量，仅回环、不打开浏览器、不接 Claw UI；非回环 Bearer 与 UI 渲染由既有 viewer 测试覆盖 |
| `@agentdevjs/mcp` (0.1.1) | `packages/mcp/dist/index.js`；真实 `MCPFeature` + 真实 stdio 客户端连接确定性本地 MCP server 替身 | `packages/mcp/test/official-host.test.ts`：真实 stdio MCP 工具挂载与调用、工具三态交付；server 进程退出后触发真实 5s 重连并再次通过宿主调用成功（记录 `state: connected`、`toolCount: 0` 待重新发现）；不可启动 server 降级为 0 工具仍可调用模型 | MCP server 是本地确定性 fixture（`echo` / `shutdown`），非真实远端服务；SSE / Streamable HTTP / gateway 发现与真实网络重连未启用 |
| `@agentdevjs/shell-feature` (0.1.1) | `packages/shell-feature/dist/index.js`；真实 `ShellFeature` 同步 trash 工具与 reverse hooks | `packages/shell-feature/test/official-host.test.ts`：`safe_trash_delete` / `safe_trash_list` 在临时工作区真实移动文件、状态/钩子声明、缺失目标显式失败结果与工具错误隔离 | 测试关闭 bash/PowerShell 自动注册；真实 Git Bash 执行由 audit 包测试覆盖；跨平台 PowerShell 行为未在 WO-07 重验 |
| `@agentdevjs/websearch-feature` (0.1.0) | `packages/websearch-feature/dist/index.js`；真实 `WebSearchFeature` + `web_fetch` 工具 | `packages/websearch-feature/test/official-host.test.ts`：回环 HTTP 页面抓取经宿主工具链返回内容；不可达目标返回可读错误字符串 | `crawl4ai: false`，不要求本机 crawl4ai MCP 服务；真实公网未访问 |
| `@agentdevjs/visual-feature` (0.1.0) | `packages/visual-feature/dist/index.js`；真实 `VisualFeature`、两个 capture 工具与 CallStart hook | `packages/visual-feature/test/official-host.test.ts`：声明/工具/模板/hook 装配；`visualEnabled` 与增量注入 Map 状态跨 Runtime recovery 恢复为 `restored` 并回转 Map 形状 | 关闭 `monitoring` 与 Python 探测；未执行真实窗口截图/Python/桌面环境，Python Worker 行为未验证 |
| `@agentdevjs/memory-feature` (0.1.0) | `packages/memory-feature/dist/index.js`；真实 `MemoryFeature` 的 ContextConstruct 注入 | `packages/memory-feature/test/official-host.test.ts`：临时 `CLAUDE.md` 内容注入 system context、无状态恢复显式 `skipped/not_stateful`、文档缺失时继续调用 | 仅临时工作区文档；不使用真实用户目录文档 |
| `@agentdevjs/image-reader-feature` (0.1.0) | `packages/image-reader-feature/dist/index.js`；真实 `read_image` 与受管图片快照 | `packages/image-reader-feature/test/official-host.test.ts`：真实 PNG 经工具链读入、快照 `withImages`/`images` 注入并落盘，缺失文件返回显式错误文本 | 仅 PNG 夹具；jpg/gif/webp/bmp 与超限大小未在 WO-07 重验 |
| `@agentdevjs/audio-feedback-feature` (0.1.0) | `packages/audio-feedback-feature/dist/index.js`；真实 manifest/hook/state Feature | `packages/audio-feedback-feature/test/official-host.test.ts`：`CallFinish` observe、配置 `enabled:false` 下安静调用、状态跨 Runtime recovery 恢复（音量/开关）；`getPackageInfo` 已补齐 | 关闭真实音频播放；不依赖声卡/播放器；真实播放行为由既有包逻辑承载 |
| `@agentdevjs/tts-feature` (0.1.0) | `packages/tts-feature/dist/index.js`；真实 `TTSFeature` StepFinish observe 与状态快照 | `packages/tts-feature/test/official-host.test.ts`：回环 OpenAI 兼容 TTS 替身生成音频响应（`autoPlay:false`）、状态 `totalUtterances` 跨恢复保持、HTTP 400 时调用不失败且播放计数不变 | TTS 平台为回环确定性替身；未做真实音频播放；真实小米 Mimo API 未访问 |
| `@agentdevjs/audit-feature` (0.1.0) | `packages/audit-feature/dist/index.js`；真实 `AuditFeature` ToolUse guard + 真实 `ShellFeature` bash 工具 | `packages/audit-feature/test/official-host.test.ts`：恶意命令拒绝且无文件副作用、安全命令放行并真实写文件、Hook effect `deny`/`allow` 关联工具调用；审计端点 400 时 fail-open 记录警告且命令执行（显式行为） | 审计模型为回环 OpenAI 兼容替身；SQLite 缓存关闭；真实本地模型未访问；fail-open 为当前包既有行为并已由测试固定 |
| `@agentdevjs/plugin-compat-feature` (0.1.0) | `packages/plugin-compat-feature/dist/index.js`；真实 OpenClaw 兼容插件从临时插件目录动态加载 | `packages/plugin-compat-feature/test/official-host.test.ts`：真实插件注册工具进入宿主、`before_tool_call` 改写参数/阻断调用并落 Hook effect、`after_tool_call` 观察、`resolvePath` 可用、诊断包含工具/hook；插件根不存在时 0 工具仍可运行 | 插件为临时确定性 fixture；未验证 `runtime.tools.invoke` 与不支持 API 诊断路径；真实 OpenClaw 插件生态未接入 |
| `@agentdevjs/feishu-bot` (0.1.0) | `packages/feishu-bot/dist/index.js`；真实 `FeishuBot` CallStart 渠道注入 + `facade.onCall` 桥接 | `packages/feishu-bot/test/official-host.test.ts`：metadata 载荷注入飞书 system 消息、无载荷不残留、缺凭据 `startGateway` 显式失败 | 仅确定性 metadata + `facade.onCall` 替身，不启动真实飞书 Gateway、不使用真实账号；网关重连/消息收发未验证 |
| `@agentdevjs/qqbot-feature` (0.1.1) | `packages/qqbot-feature/dist/index.js`；真实 `QQBotFeature` CallStart 渠道注入 + `facade.onCall` 桥接 | `packages/qqbot-feature/test/official-host.test.ts`：按 appId 解析 account 并注入 QQ system 消息、无载荷跳过、缺凭据显式失败 | 不启动真实 QQ Gateway / 网络；仅确定性载荷替身；重连未验证 |
| `@agentdevjs/wecom-bot` (0.1.0) | `packages/wecom-bot/dist/index.js`；真实 `WecomBot` CallStart 渠道注入 + `facade.onCall` 桥接 | `packages/wecom-bot/test/official-host.test.ts`：企业微信 system 消息注入、无载荷跳过、缺凭据显式失败 | 不启动真实企业微信 WS Gateway；仅确定性载荷替身；重连未验证 |
| `@agentdevjs/weixin-bot` (0.1.0) | `packages/weixin-bot/dist/index.js`；真实 `WeixinBot` CallStart 渠道注入 + `facade.onCall` 桥接 | `packages/weixin-bot/test/official-host.test.ts`：微信 system 消息注入、无载荷跳过、`upload_attachment` 声明；`onDestroy` 清理 | 不启动真实 iLink 登录/轮询 Gateway；仅确定性载荷替身；重连未验证 |
| `@agentdevjs/rokid-bot` (0.1.0) | `packages/rokid-feature/dist/index.js`；真实 `RokidBot` CallStart 渠道注入 + `facade.onCall` 桥接 | `packages/rokid-feature/test/official-host.test.ts`：Rokid system 消息注入、设备命令工具声明、无载荷跳过、缺凭据显式失败 | 不连接真实 Rokid WebSocket；仅确定性载荷替身；重连未验证 |
| `@agentdevjs/create-feature` (0.1.0) | `packages/create-feature/dist/index.js`；CLI/脚手架工具，不是运行时 `AgentFeature` | 验证入口执行 build/typecheck 与既有 `packages/create-feature/test/create-feature-scaffold.test.ts`（生成项目 core peer/dev 版本约束） | 不参与 `ThreadHost` 装配（不是 AgentFeature）；无额外 Thread 契约 |

## 3. 可重跑验证入口与命令证据

入口：`node scripts/verify-official-packages.mjs`（根脚本 `npm run verify:official-packages`）。

行为：

1. 清除 AgentDevClaw / Claw 运行时注入的环境变量与真实凭证（`AGENTDEV_DEBUG_TRANSPORT`、`AGENTDEV_UDS_PATH`、`AGENTDEV_DATA_DIR`、`AGENTDEV_VIEWER_ADDR`、`AGENTDEV_VIEWER_HTTP_BIND`、`AGENTDEV_VIEWER_PORT`、`PROTOCLAW_INTERNAL_TOKEN`、`PROTOCLAW_SERVER_ORIGIN`、`PROTOCLAW_HANDOFF_PATH`、`PROTOCLAW_SESSION_TYPE`、`PROTOCLAW_PREBUILT_AGENT_ID`、`PROTOCLAW_PREBUILT_SESSION_ID`、`XIAOMI_TTS_API_KEY`）。
2. 阶段一：按依赖顺序逐包执行 `npm run build -w <name>` 与 `node node_modules/typescript/bin/tsc --noEmit -p packages/<dir>/tsconfig.json`（所有包 `strict: true`）。
3. 阶段二：全部构建就位后逐包运行官方契约测试（`packages/<dir>/test/official-host.test.ts`；`core` 运行 `official-host.test.ts`、`thread-owned/host-contract.test.ts`、`official-packages-lifecycle.property.test.ts`；`create-feature` 运行既有 scaffold 测试），每个 vitest 调用固定 `--maxWorkers=1`。
4. 受控并发：默认执行 `THREAD_OWNED_MAX_WORKERS=4 node scripts/test-thread-owned-controlled.mjs`（可用 `--skip-controlled` 跳过，环境变量可覆盖；不修改超时、不跳过用例）。
5. `--report=<path>` 输出逐包 JSON 报告；`--only=<dir>` 可局部复跑。

命令与结果（2026-12-27，本机 Node v24.19.0 / win32）：

```text
node scripts/verify-official-packages.mjs --report=.agentdev/temp/wo07-verify-report.json
```

最终结果（退出码 0）：

- 逐包 build：**19/19 PASS**（全部 `dist/index.js` 入口存在）。
- 逐包严格类型检查：**19/19 PASS**（`tsc --noEmit -p packages/<dir>/tsconfig.json`，全部 `strict: true`）；WO-07 修正了 `visual-feature/src/tools.ts` 的 `execute` 参数类型与 `websearch-feature/src/tools.ts` 的 `fetch` URL 类型两处既有严格类型错误。
- 逐包契约测试：**19/19 PASS，60/60 用例通过**：`core` 25（`official-host` 2 + `host-contract` 6 + 共享生命周期 property 17）、`llm` 2、`viewer` 1、`mcp` 3、`create-feature` 1、`audio-feedback-feature` 2、`audit-feature` 2、`feishu-bot` 2、`image-reader-feature` 2、`memory-feature` 2、`plugin-compat-feature` 2、`qqbot-feature` 2、`rokid-bot` 2、`shell-feature` 3、`tts-feature` 2、`visual-feature` 2、`websearch-feature` 2、`wecom-bot` 2、`weixin-bot` 1。
- 受控并发：**PASS**（`THREAD_OWNED_MAX_WORKERS=4 node scripts/test-thread-owned-controlled.mjs`，最终验证运行约 38s；不修改超时、不跳过用例）。
- 独立快速复跑：`npm test -w @agentdevjs/core -- test/thread-owned/host-contract.test.ts` 以 `--maxWorkers=1` 通过 6/6；`packages/core/test/official-packages-lifecycle.property.test.ts` 对每个官方 Feature 场景合成 `fc.array` 调用序列（含模型失败/恢复），`numRuns=8`，失败时由 fast-check 自动输出 seed/path/缩减序列。
- 局部复跑：`node scripts/verify-official-packages.mjs --only=visual-feature --only=websearch-feature --skip-controlled` 通过 2/2 build、2/2 typecheck、2/2 测试（补齐严格类型修正后的定向证据）。

## 4. 故障、恢复与并发合同覆盖

- **装配失败**：非法 Hook 声明、重复 Feature、缺失依赖图、初始化 `getAsyncTools` 失败 → 不追加 composition/业务事实，已初始化 Feature 逆序销毁（core host-contract）。
- **模型失败/恢复**：模型抛错 → `model_request_failed`、无 `decision.recorded`、恢复后继续调用；属性测试混合成功/失败序列；LLM 401 单独验证。
- **状态连续性**：Session succession 与 Runtime recovery 后视图降级为 `unproven`，`restoreFeatureStates` 带来源/版本/原因恢复；迁移失败 `migration_failed` 后自动捕获跳过并拒绝记录决策 `decision_state_unavailable`（core host-contract；audio / tts / visual 跨 recovery 恢复）。
- **Runtime 世代 fence**：旧 generation host 调用返回 `stale_generation` 且不追加事实（core host-contract；verified）。
- **工具错误边界**：shell 缺失目标、web_fetch 不可达、image_reader 缺失文件、mcp server 无法启动、tts/audit 模型端点错误、audit guard deny/allow、plugin 不存在的插件根、bot 缺凭据。
- **受控并发**：同一输入两个 host 并发 `runInput` 仅一个完成、一个拒绝，`input.consumed` 与 `decision.recorded` 各 1 条（host-contract）；`test:thread-owned:controlled` 以受限 worker 数复跑全部 thread-owned 测试。
- **MCP 重连**：真实 stdio server 进程退出后触发 manager 重连计时器，轮询确认回到 `connected`，随后宿主工具调用成功；该结果记录在本矩阵中（非真实远端网络）。
- **加载来源**：每个契约测试校验声明 `packageName/packageVersion` 来自 `@agentdevjs/*` 构建产物；共享属性测试额外校验 `packageRoot` 与 `source` 位于 `packages/*/dist`。

## 5. 剩余限制与未覆盖边界

- **外部平台**：飞书、QQ、企业微信、微信、Rokid 只以 `CallStart metadata + facade.onCall` 确定性替身与缺凭据错误验证；不启动真实 Gateway/WebSocket，不访问真实账号/网络，不验证平台重连与消息去重。MCP 重连仅覆盖本地 stdio fixture（真实 5s 重连计时器），未覆盖远端 SSE/HTTP/gateway 发现。
- **模型与网络**：LLM 仅以确定性 fetch 替身验证 Anthropic wire；audit/TTS 使用回环 OpenAI 兼容替身；websearch 使用回环页面；无真实模型/公网依赖；未验证真实 API 流式/重试差异（既有 LLM 测试另测）。
- **平台能力**：Visual 关闭 Python/桌面监控、Audio 关闭真实播放、TTS `autoPlay:false`、Audit 关闭 SQLite 缓存、WebSearch 关闭 crawl4ai、Plugin 仅临时确定性插件；这些真实能力与平台差异保持既有包测试/运行环境责任，不在 WO-07 结果中冒称已验证。
- **Viewer**：只验证回环 HTTP/UDS/MCP 协议读取同一份宿主声明，不打开浏览器、不接 Claw UI，不清除非回环 Bearer 认证路径（既有测试覆盖）。
- **create-feature**：属于脚手架 CLI，不实现 `AgentFeature`，不参与 ThreadHost 装配；本工单只验证 build/typecheck 与 scaffold 测试。
- **WO-08 已完成收口**：V6 全场景长链路、逐包复验、受控并发与行为登记册/不变量证据均已补齐并标 `verified`；派发方本轮已全量复跑 TLC（退出码 0，六模型八对照通过）；返修后工具 `delivered` 改为下一次含目标结果的实际模型请求成功取得响应后确认，详见 [WO-08 验收报告](agentdev-030-wo08-acceptance-report.md)。
- **WO-08 后续修正**：追加 `ThreadHost.adoptPendingInput` / `ThreadHostPendingInputAdoption` / `ThreadHostAdoptPendingInputResult` 以在接续/恢复重新装配后补齐待处理输入正文；工具交付证据改为在**下一次包含目标工具结果的实际 `llm.chat` 请求成功取得响应**后才提交 `tool.result.delivered`（请求失败、进程中止、Hook 删除/跳过结果或无下一次请求保持 `stored`，旧代拒绝且不重做副作用）；V6 九场景与逐包复验见 [WO-08 长链路验收与文档收口报告](agentdev-030-wo08-acceptance-report.md)。
