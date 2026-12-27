# AgentDev 0.3.0 全仓工作区测试失败诊断与隔离入口

- 日期：2026-12-27
- 触发：派发方执行 `npm test --workspaces --if-present -- --maxWorkers=2 --reporter=dot` 失败，原始日志为 `.agentdev/temp/final-workspaces.log`
- 范围：仅修相关测试夹具、运行层与隔离入口；不改旧业务语义，不删减或跳过任何测试覆盖
- 关联：[WO-08 验收报告](../reference/agentdev-030-wo08-acceptance-report.md)、[测试并发与 fsync 争用调查](2026-12-27-agentdev-030-test-fsync-concurrency.md)

## 1. 原始失败定位

该命令实际执行了 6 个带 `test` 脚本的 workspace（其余 workspace 由 `--if-present` 跳过）：
`@agentdevjs/core`、`@agentdevjs/create-feature`、`@agentdevjs/llm`、`@agentdevjs/mcp`、
`@agentdevjs/shell-feature`、`@agentdevjs/viewer`。

| 工作区 | 原始失败 | 根因 | 处理 |
|---|---|---|---|
| `@agentdevjs/core` | `test/session-restore.test.ts` 3 项（并发快照、失败保存恢复、tmp+rename 一致性） | 夹具把旧快照版本硬编码为 `version: 3`，而 `encodeSessionSnapshot` 统一盖戳 `SESSION_SNAPSHOT_FORMAT_VERSION = 2.2`，加载后 `version` 为 2.2 | 夹具改为引用 `SESSION_SNAPSHOT_FORMAT_VERSION`，断言仍比较完整往返形状 |
| `@agentdevjs/core` | `test/skills-loader.test.ts` 同名去重 1 项 | Windows 非管理员/未开开发者模式时 `symlinkSync` 创建目录符号链接报 `EPERM` | Windows 下测试目录链接改用 `junction`，POSIX 仍为目录符号链接；仍验证链接入口与实体去重 |
| `@agentdevjs/core` | `test/workthread/workthread-differential.test.ts` 1 项超时 | 200 序列 × 50 步差分实际约 5.1s，超过 Vitest 默认 5s | 仅该用例显式 30s 超时，不减少序列、步数或断言 |
| `@agentdevjs/core` | `test/workthread/workthread-lifecycle-properties.test.ts` 1 项超时 | fast-check 12 次运行实际约 6.2s，超过默认 5s | 仅该用例显式 30s 超时，不减少运行次数或性质 |
| `@agentdevjs/shell-feature` | `test/shell-termination.test.ts` 用户打断 1 项 | 夹具用固定 250ms 延时猜测 Git Bash 子进程启动和首行输出完成，宿主高负载时 `echo before-stop` 尚未进入管道 | 增加就绪标记文件屏障，确认子进程已写出首行后再 abort；不改 shell 业务语义 |
| `@agentdevjs/shell-feature` | 隔离复跑时 `test/shell-termination.test.ts` 超时 1 项 | 300ms 超时预算从 `execute` 开始计时，宿主高负载时首个 `tick` 输出尚未到达 | 同一就绪屏障延伸到超时夹具：等首行就绪后再开始 300ms 终止计时，保留部分输出与元数据断言 |
| `@agentdevjs/viewer` | `test/debugger-mcp.test.ts`、`test/viewer-worker-host-request.test.ts`、`test/viewer-worker-tcp-transport.test.ts` 鉴权/状态码失败 | 宿主进程注入 `AGENTDEV_VIEWER_HTTP_BIND=0.0.0.0` 与 `PROTOCLAW_INTERNAL_TOKEN`，测试构造的 ViewerWorker 因而开启全端点 Bearer，未带 token 的请求返回 401 | 隔离运行入口剥离宿主/平台环境并将回环地址加入 `NO_PROXY`，不修改 Viewer 鉴权逻辑 |
| `@agentdevjs/viewer` | `test/utf8-stream-decoding.test.ts` HTTP 分片 1 项返回 400 | 夹具 `new PassThrough()` 没有 `headers`，`handlePostUserTurn` 读取 `req.headers['x-idempotency-key']` 抛 TypeError 被捕获为 400 | 夹具请求对象补 `headers: {}`，保留分片 UTF-8 解码断言 |

## 2. 可复现隔离全仓入口

```bash
npm run test:workspaces:isolated
# 等价直接调用（默认 maxWorkers=2、reporter=dot、日志 .agentdev/temp/isolated-workspaces.log）
node scripts/test-workspaces-isolated.mjs --log=.agentdev/temp/isolated-workspaces.log
```

`scripts/test-workspaces-isolated.mjs` 只做环境隔离与参数转发：

- 剥离 `AGENTDEV_*`、`PROTOCLAW_*`、`CLAW_*`、`ADVCLAW_*`、`QQBOT_*`、`WECOM_*`、`WEIXIN_*`、`FEISHU_*`、`LARK_*`、`DINGTALK_*`、`XIAOMI_*`、`FISH_AUDIO_*`、`AZURE_TTS_*`、`TENCENT_*`、`OPENAI_*`、`ANTHROPIC_*` 前缀环境变量；
- 剥离 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` 及大小写变体和 npm 代理变量；将 `127.0.0.1,localhost,::1` 写入 `NO_PROXY`；
- 只打印被剥离的变量名，不打印任何值；
- 子进程只运行仓库内 `npm test --workspaces --if-present -- --maxWorkers=<n> --reporter=<reporter>`，不访问正式 Claw/Viewer 服务；
- 退出码与日志落盘，支持 `--maxWorkers=`、`--reporter=`、`--log=`、`--no-log`。

## 3. 复验结果

复验命令与日志：

```bash
node scripts/test-workspaces-isolated.mjs --log=.agentdev/temp/isolated-workspaces-rerun.log
```

隔离复跑（`node scripts/test-workspaces-isolated.mjs --log=.agentdev/temp/isolated-workspaces-rerun2.log`）退出码 0，日志中实际执行了 6 个带 `test` 脚本的 workspace：

| 工作区 | 测试文件 | 测试 | 结果 |
|---|---:|---:|---|
| `@agentdevjs/core` | 146 | 1882 | 全部通过 |
| `@agentdevjs/create-feature` | 1 | 1 | 全部通过 |
| `@agentdevjs/llm` | 15 | 134 | 全部通过 |
| `@agentdevjs/mcp` | 8 | 54 | 全部通过 |
| `@agentdevjs/shell-feature` | 12 | 156 | 全部通过 |
| `@agentdevjs/viewer` | 27 | 194 | 全部通过 |

复跑过程：首次隔离复跑日志为 `.agentdev/temp/isolated-workspaces-rerun.log`，core 146/146、create-feature 1/1、llm 15/15、mcp 8/8、viewer 27/27 均通过，shell-feature 出现 1 项超时夹具在负载下首个 `tick` 未及时输出（155/156）；把就绪屏障延伸到该超时夹具后，`shell-termination.test.ts` 连续两次 14/14 通过，最终隔离复跑退出码 0。原始失败日志保留为 `.agentdev/temp/final-workspaces.log`。

## 4. 剩余失败与边界

- **隔离复跑剩余失败**：无。最终 `.agentdev/temp/isolated-workspaces-rerun2.log` 退出码 0，6 个 workspace 全部通过。
- **不影响本次结论的既有基线**：`npm run lint` 对旧业务文件的既有错误/告警仍存在（不属于本次测试夹具与隔离范围，未修旧业务语义）；`verify-wo08-long-chain.mjs` 的逐包 build/typecheck/契约测试与受控并发另行通过（见 WO-08 验收报告）。
- **必须使用隔离入口的环境**：在 Claw 宿主进程中直接运行 `npm test --workspaces` 会重新注入 `AGENTDEV_VIEWER_HTTP_BIND=0.0.0.0` 等环境并触发 Viewer 非回环 Bearer；派发方最终复验请使用 `npm run test:workspaces:isolated` 或 `node scripts/test-workspaces-isolated.mjs`。
- **未覆盖边界**：仅运行仓库内测试与本地回环替身，不访问正式 Claw/Viewer 服务、不使用真实外部平台凭证；未测试真实 Claw UI/IM/桌面环境。其它无 `test` 脚本的 workspace 仍由 `--if-present` 跳过，未新增测试。

## 5. 维护记录

| 日期 | 事项 | 证据 |
|---|---|---|
| 2026-12-27 | 诊断派发方全仓失败；修 Session 快照夹具版本、Windows 目录链接、WorkThread 用例超时、shell 就绪屏障与 UTF-8 请求夹具；补隔离全仓运行入口 | 本调查、`.agentdev/temp/final-workspaces.log`、`.agentdev/temp/isolated-workspaces-rerun.log` |
