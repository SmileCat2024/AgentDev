# AgentDev 0.3.0 thread-owned 测试并发与 fsync 争用调查

- 日期：2026-12-27
- 范围：`packages/core/test/thread-owned/` 的 Vitest 并发运行环境
- 关联：[WO-06 契约](../reference/agentdev-030-binding-branch-contract.md)、[验证计划](../plans/2026-12-27-agentdev-030-verification-and-dispatch-plan.md)
- 结论：默认并发下出现的失败是测试进程并行 fsync 造成的环境超时，不是行为断言失败；不通过调高 `testTimeout` 或减少测试覆盖规避，改为提供受控并发运行入口。

## 1. 观察到的现象

本机环境：Windows 11、Node 24、24 个逻辑 CPU。Vitest 配置为 `pool: 'forks'`，未限制 `maxWorkers`，因此每个测试文件一个 worker，默认并发数接近 CPU 数。

- 既有 14 个 WO-01 至 WO-05 测试文件在默认并发下通过（64 项）。
- 加入 WO-06 分支/Binding/游标/子进程测试文件后，默认并发运行观察到：
  - `feature-composition-contract.test.ts` 中既有固定用例在默认 5s 超时处失败；
  - `feature-composition-store-properties.test.ts` 既有 fast-check 用例在原有 60s 超时处失败；
  - `succession-properties.test.ts` 中既有 fast-check 用例触及默认 5s 超时。
- 同一批代码在 `--maxWorkers=8`（以及受控入口脚本）下全部通过（当前 18 个测试文件、78 项测试）；未观测到任何投影/状态/契约断言失败。
- 单独运行上述超时文件均正常通过，且既有 64 项默认并发通过，说明目录内行为实现没有回归。

## 2. 原因分析

`ThreadEventStore` 的提交路径为可靠的真实存储取证服务：

1. 读取并校验已提交事实前缀；
2. 将事实写入 `tmp/` 临时文件并 `fsync`（`handle.sync()`）；
3. 用原子硬链接发布到 `events/<position>.json`；
4. 更新投影快照 `projection.json`（临时文件写入 + rename）。

多个测试文件同时运行意味着数十个 fork 同时对独立临时目录执行大量 `open/write/fsync/link/rename`。在 Windows 文件系统上并行 `fsync` 的尾延迟会被放大，测试的墙钟时间随并发度急剧增加：相同测试在单独运行时约 1s，在 18 个文件同时启动时可能超过 5s。Vitest 每个文件的默认未显式指定 `testTimeout` 的用例只有 5s；既有 `feature-composition-store-properties.test.ts` 在 `numRuns: 5` 下原本接近 35s，争用下也会超过其既有 60s 上限。

因此问题域是**测试并发调度与磁盘 fsync 争用**，而不是 Core 事件顺序、幂等、世代 fence、投影或分支/Binding 行为。我们保持在测试用例中继续使用真实 `ThreadEventStore`，不把存储替身化、不减少 fast-check 覆盖，也不修改任何既有超时。

## 3. 受控并发入口

仓库提供可复现的受控并发脚本：

- 脚本：`scripts/test-thread-owned-controlled.mjs`
- npm 入口：`npm run test:thread-owned:controlled`
- 默认 worker 上限：`8`，可通过环境变量 `THREAD_OWNED_MAX_WORKERS` 覆盖（正整数）。
- 可选参数：脚本后的参数作为 Vitest 目标（相对 `packages/core`）传入 `vitest run <target> --maxWorkers=<N>`，便于复跑单文件或子目录；脚本直接调用仓库已安装的 `node_modules/vitest/vitest.mjs`，不经过 shell。
- 脚本只增加 `--maxWorkers=<N>`；**不设置 `--testTimeout`、不修改测试代码、不排除任何测试文件或用例**。

复现命令（PowerShell / Git Bash 均可，环境变量写法按 shell 调整）：

```bash
npm run test:thread-owned:controlled
# 等价于：cd packages/core && npx vitest run test/thread-owned --maxWorkers=8

THREAD_OWNED_MAX_WORKERS=4 npm run test:thread-owned:controlled -- test/thread-owned/binding-branch-process.test.ts
```

默认并发的对照命令保持不变：

```bash
npm test -w @agentdevjs/core -- test/thread-owned
```

## 4. 结果与边界

- 受控并发运行入口运行全部 `test/thread-owned` 测试文件（当前 18 个文件、78 项，含 WO-06 子进程屏障测试）通过；所有用例保持原有超时与覆盖。
- 默认并发下的环境超时仍可复现，属于本机并行 fsync 争用；未在 CI 或更高吞吐磁盘上重新测量，也未修改 Vitest 全局配置或既有测试文件超时。
- 若未来需要默认并发也稳定，应在独立工单中评估共享测试根/减少快照写入/可配置存储 fsync 策略等方案；本切片不改变真实存储的持久化语义来换取测试速度。
