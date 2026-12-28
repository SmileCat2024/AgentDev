# AgentDev 0.3.0 WO-16 验收报告：JSONL 物理后端替换

- 日期：2026-12-28
- 工单：WO-16
- 分支：`0.3.0-thread-owned-persistence`
- 实现提交：`ab7a1be`（AgentDev-0.3.0）；Claw 探针适配提交 `f8a139ce`（AgentDevClaw-0.3.0）
- 状态：已验收；Claw 产品接入、真实供应商适配仍未开始
- 依据：[ADR-0002](../adr/0002-thread-owned-persistence-agentdev-030.md)、[JSONL 物理后端调查](../investigations/2026-12-28-agentdev-030-jsonl-physical-backend.md)、[工单包](../dispatch/agentdev-030-work-order-bundle.md) WO-16

## 1. 验收结论

Thread 物理存储已从“每条事实一个文件”替换为**每 Thread 一个仅追加 `events.jsonl`**（每行一条已提交事实）加独立 `projection.json` 缓存。逻辑契约、`ThreadStoreAdapter` 五个语义操作、`ThreadEventStore`、事件 envelope、消息块/Session 编排、Feature 状态和 Runtime 语义均未改变；本次证明 WO-12 抽出的 seam 可以直接承载物理后端替换。

实现沿用 DeepSeek Harness `session-persistence-jsonl` 的做法：惰性首次物化、临时文件 `fsync` 后不覆盖原子发布、追加失败回滚到追加前字节长度、内核持有的跨进程写锁、末尾无换行残片按 torn tail 恢复、投影缓存独立于日志。

## 2. 实现契约

- **布局**：`<rootDir>/storage-root.json`（`formatGeneration = 5`）、`<rootDir>/threads/thread-<sha256(threadId)>/events.jsonl`、`projection.json`。无 `events/` 目录、无每事实文件、无 header 行；临时文件只在原子物化与快照替换时短暂存在。
- **首次物化**：惰性创建；写锁内写同目录临时文件并 `fsync`，用硬链接不覆盖地原子发布到 `events.jsonl`（`EEXIST` 返回 `false` 交逻辑层重读）。
- **追加**：写锁内核对日志尾部的最后完整行与位置；目标 position 已占用或不衔接返回 `false`。整行写入（短写循环保护）并 `fsync`；写入或同步失败时截断回追加前字节长度并 `fsync` 再抛出原错误。
- **跨进程写锁**：Windows 使用 Node 内置 `net` 命名管道 `\\.\pipe\agentdev-thread-lock-<哈希>`，Linux 使用 abstract Unix socket `\0agentdev-thread-lock-<哈希>`；锁名由规范化日志路径哈希派生；锁忙时 1→25ms 退避重试，无过期抢占；仅覆盖单次 `appendCommittedFact` 临界区（含首次物化与 torn tail 截断）。读者不加锁。其他平台显式抛 `ThreadOwnedStoreError('storage_root_io_error')`，不退化为崩溃残留的目录锁。
- **读取与损坏**：文件不存在返回 `[]`；末尾没有换行符的残片视为未提交 torn tail 忽略；写路径取得锁后先截断再追加。完整行 JSON 非法、存储记录或 payload 多余/缺失字段、缺号、跨线程等仍按 `corrupted_ledger` 严格拒绝（`invalid_event` / `thread_mismatch` / `out_of_order` 等）。不引入 DSH 的 `turn/end` 恢复容错。
- **根格式**：`formatGeneration` 由 4 升为 5；旧代际 4、未知代际、非法标记、无标记非空根拒绝且不改写；不写迁移。
- **公共 API 更名**：`FileThreadStoreAdapter` / `openFileThreadStore` → `JsonlThreadStoreAdapter` / `openJsonlThreadStore`；`AgentDevClaw-0.3.0` 的隔离探针同步更新（仅导入/工厂名与当前代际常量）。

## 3. 验证证据

工单内命令与退出码（Coder 执行；主会话复核了实现、diff、测试断言变化与基准 JSON）：

| 命令 | 退出码 | 结果 |
|---|---:|---|
| `THREAD_OWNED_MAX_WORKERS=4 npm run test:thread-owned:controlled` | 0 | 31 个测试文件、159 项通过（约 45s） |
| `pnpm --filter @agentdevjs/core typecheck` | 0 | 通过 |
| `pnpm --filter @agentdevjs/core build` | 0 | 通过 |
| `npm run verify:official-packages` | 0 | build/typecheck 19/19、contract tests 19/19、controlled PASS（约 7m55s） |
| `cd ../AgentDevClaw-0.3.0 && npm run probe:thread-owned` | 0 | 13/13 步通过（`formatGeneration: 5`） |
| `git diff --check` | 0 | 通过 |

新增固定测试 `jsonl-store-adapter.test.ts`（6 项）：

1. torn tail 读取忽略，下一次追加先截断残片再追加完整行；
2. 去掉最后换行符的最后一条事实视为未提交，重试追加修复为连续日志；
3. 完整损坏行仍严格拒绝：坏 JSON、附加字段、跨线程、缺号；
4. 首次物化不覆盖已有日志、重复 position 返回 `false` 且日志逐字节不变；并发首次物化唯一胜者；Thread 目录仅日志与快照两个文件；
5. 真实子进程持有写锁期间追加阻塞，`SIGKILL` 后立即接管并提交成功；
6. 根代际 5 初始化；旧代际 4 读写/提交均拒绝且根树逐字节不变。

既有 `store-process.test.ts` 等进程竞争测试加强为同时断言最终 JSONL 每行可解析、position 连续 `[1..N]`、以换行结尾。测试支撑 `file-store-test-support.ts` 改为 JSONL 语义（重写/删除/插入第 N 行、追加残片、截断长度、读行/数行/原始字节），缺号、重复键、跨线程、附加字段、坏 JSON、快照失效断言全部保留；`physical-layout-guard.test.ts` 白名单改为 JSONL Adapter 与测试支撑，并禁止逻辑源码/官方包/测试出现 `events.jsonl`、`eventsFile`、`jsonlThreadStoreLayout` 等符号。

## 4. 物理基准对比（启用项：`featureEvery=100`、`featureBodyBytes=4096`、并发 6，本机 Windows win32-x64 / Node v24.19.0）

| 事实数 | 指标 | WO-12（每事实一文件） | WO-16（JSONL） |
|---:|---|---:|---:|
| 1,000 | 事件文件数 / 总文件数 | 1,001 / 1,002 | 1 / 2 |
| | 单次提交 ms | 888.00 | 54.50 |
| | 读前缀 ms | 744.67 | 17.49 |
| 10,000 | 事件文件数 / 总文件数 | 10,001 / 10,002 | 1 / 2 |
| | 单次提交 ms | 8,421.09 | 290.82 |
| | 读前缀 ms | 8,045.62 | 96.23 |
| 100,000 | 事件文件数 / 总文件数 | 100,001 / 100,002 | 1 / 2 |
| | 单次提交 ms | 97,941.96 | 3,339.00 |
| | 零起点重建 ms | 100,737.01 | 1,917.07 |

并发 6 写者 × 1k 事实：不同 Thread 总耗时 p50/p95 由 1,357/1,364ms 降为 150.17/151.43ms；同位置竞争仍为 1 committed / 5 `rejected:out_of_order`，总耗时由 4,398/4,433ms 降为 148.65/197ms。存储字节略增（100k 事件 23.51MB → 26.67MB）源于基准造数补齐了现行契约要求的 `input.accepted.text` 字段，非编码膨胀。

## 5. 未覆盖与已知边界

- **Linux 锁路径未在本机实机执行**：当前主机为 Windows，只验证了命名管道互斥；Linux abstract socket 分支按同一内核互斥模型实现，需在 Linux/CI 实跑确认。macOS 等其他平台写入显式报错，不降级为残留锁文件。
- **追加失败回滚路径未做故障注入**：截断回追加前长度并 `fsync` 的逻辑已实现并经代码复核，但没有注入写/同步失败的测试；既有崩溃屏障测试覆盖提交前/发布后崩溃。
- **逻辑层仍是 O(N)**：每次提交读取并折叠完整前缀的契约未变；JSONL 只消除了海量小文件的物理成本。追加临界区需读取日志核对尾位置，100k 规模下发布阶段约 262ms（WO-12 约 10ms）。
- **Feature 状态正文仍内嵌在事件行里**：100k 合成配置下占事件字节约 15.8%，与本工单前相同；是否外置仍按实际证据另行决定。
- 无压缩、无格式迁移链、无实时批处理/显式 flush 屏障；不自动清理日志文件；无 header 行（本仓没有无日志读取 header 的消费方）。
- 读者不加锁，可能在写者追加过程中读到无换行的半行；按 torn tail 忽略，下次读取看到完整前缀。
