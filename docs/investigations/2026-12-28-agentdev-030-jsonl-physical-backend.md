# AgentDev 0.3.0 JSONL 物理后端：DeepSeek Harness 对照与落地决策

- 日期：2026-12-28
- 状态：已裁决，WO-16 已实施并验收（提交 `ab7a1be`，见 [WO-16 验收报告](../reference/agentdev-030-wo16-acceptance-report.md)）
- 前置：[逻辑存储与物理后端收敛计划](../plans/2026-12-28-agentdev-030-storage-seam-and-backend-plan.md)（WO-12 已完成 seam）
- 关联 ADR：[ADR-0002](../adr/0002-thread-owned-persistence-agentdev-030.md)

## 1. 结论

Thread 物理存储改为**每个 Thread 一个仅追加 JSONL 日志文件**，不再保留“每条事实一个文件”。物理布局：

```text
<rootDir>/
  storage-root.json                        formatGeneration = 5
  threads/thread-<sha256(threadId)>/
    events.jsonl                            每行一条已提交事实（position 升序）
    projection.json                         投影快照缓存（独立文件）
```

逻辑契约、`ThreadStoreAdapter` 五个语义操作、事件 envelope、消息块/Session 编排、Feature 状态与 Runtime 语义都不变。改动只在物理 Adapter、测试支撑、基准造数与文档。

实现方式直接沿用 DeepSeek Harness `session-persistence-jsonl` 的持久化做法（见下节来源）；不照搬它超出本仓 seam 需要的部分（压缩、格式迁移链、实时批处理与 flush 屏障、header 缓存行）。

## 2. DeepSeek Harness 的实际做法（源码核实）

来源：`D:\GithubDownload\deepseek-harness\packages\session\session-persistence\README.zh.md`、`session-persistence-jsonl\README.zh.md`、`session-persistence-jsonl\src\storage.ts` / `lease.ts` / `format.ts` / `index.ts` / `win32.ts`、`tests\jsonl.spec.ts`、`tests\lease.two-process.e2e.ts`。

| 维度 | DSH 的做法 |
|---|---|
| 物理形态 | 每会话一个仅追加文件（`session.vN.jsonl` 或 `.jsonl.zstd`）；一个会话目录，多代文件并存，旧文件不改写 |
| 行格式 | 首行 header（会话元数据+版本），之后每事件一行 JSON；未压缩模式是纯文本按行可读 |
| 惰性物化 | `create` 不落盘；首次 `append`/`flush` 才创建。首次发布写临时文件并 fsync，再用不覆盖的原子发布（POSIX `link()`；Windows `MoveFileExW` write-through），并发创建同名不会互相覆盖 |
| 追加入口 | 打开追加句柄，写入整批行并 `fsync`；写或同步失败时回滚到追加前字节长度并再 `fsync`，然后抛错，避免留下半批导致重复 `seq` |
| 写所有权 | 进程内每会话一个写句柄；跨进程用内核锁：POSIX 在 `session.lock` 上非阻塞 `flock`，Windows 用由锁路径派生的命名内核信号量（无锁文件）。锁无过期；持有进程退出/崩溃后由内核立即释放；读者不参与锁 |
| 崩溃尾部 | 扫描器把末尾**没有换行符**的残片视为未提交的崩溃尾部，读方永远看不到它；写路径在第一次新追加前把它截断并 `fsync`。已提交前缀中的非法记录按损坏拒绝 |
| 格式代际 | 文件名带版本（`v0/v1/...`）；迁移发布新代际文件、旧文件保留；只读打开不升级；未知/损坏显式拒绝 |
| 投影缓存 | 独立于日志的投影缓存包，按水位增量恢复；不塞进事件日志 |
| 批处理与 flush | 实时事件在写句柄内按固定窗口（200ms）合批、single-flight 排空；显式 `flush` 是持久性屏障 |

DSH 相关测试还验证了两件事：杀进程后锁立即被内核释放、另一进程可立即接管；半写残片（`...{"type":"assistant/chunk","seq":8,"ti`）被扫描器识别为可恢复尾部而不是已提交记录。

## 3. 本仓适配裁决

本仓 `ThreadEventStore` 与 DSH 的 `SessionHandle` 不完全同形：本仓的 Adapter 是**无状态、按方法调用**的五个语义操作（`ensureStorageReady` / `readCommittedFacts` / `appendCommittedFact` / `readProjectionSnapshot` / `writeProjectionSnapshot`），没有长生命周期写句柄，逻辑层每次提交自己读前缀、算下一条事实、再调 `appendCommittedFact`。因此按下面的方式落到执行层：

### 3.1 布局与行格式

- `events.jsonl` 每行一条 `JSON.stringify(fact) + "\n"`，严格按 `position` 升序，行内 JSON 字符串的换行由 `JSON.stringify` 转义，一行必然是一个完整记录。
- **不增加 header 行**：本仓没有 DSH 的 `list()` / `stat()` 读取 header 的需求；每条事实自带 `threadId`、`position`、`eventId`、`idempotencyKey`、`kind`、`payload`，首个 `thread.created` 就是第 1 行。少一层格式就少一层迁移面。
- `projection.json` 仍是独立缓存文件，逻辑层的快照校验规则不变（Adapter 只判定自身编码/摘要/Thread 绑定）。
- 临时文件只在原子物化与快照替换时短暂存在，不再有每事实一个文件或 `events/` 目录。
- 根标记 `storage-root.json` 的 `formatGeneration` 从 4 升为 **5**；旧代际根拒绝，不迁移（当前无生产数据）。

### 3.2 首次物化与追加（照 DSH）

- 日志文件不存在时，首次 `appendCommittedFact` 在**写锁内**把“首行+当前批（本仓一次一条）”写到同目录临时文件、`fsync`，再用不覆盖的原子发布落到 `events.jsonl`（沿用当前 Adapter 已验证的硬链接发布；若目标已存在则说明并发物化竞争，重新读取判定）；发布后清理临时文件，并同步目录（POSIX）。
- 文件已存在时，在写锁内以追加模式打开，记录追加前字节长度，写入完整行并 `fsync`；写入或同步失败时截断回追加前长度并 `fsync` 后再抛错（照 DSH `appendLines`/`rollbackAppend`）。
- 追加前再次核对日志尾部：若目标 `position` 已被占用或与当前末尾不衔接，返回 `false`，让逻辑层按既有流程重读前缀重新判定（保留现有“位置竞争由 Adapter 裁决”的契约）。

### 3.3 跨进程写锁

- DSH 用内核对象（`flock` / 命名信号量）做写所有权：互斥、无过期、持有者崩溃由内核自动释放、读者不参与。
- 本仓不引入原生 addon，用 Node 内置 `net` 的内核对象实现同等语义：**Windows 用命名管道**（`\\.\pipe\agentdev-thread-lock-<哈希>`，`listen` 独占，同名第二个 `listen` 得到 `EADDRINUSE`，进程退出/崩溃自动释放；已在本机实测）；**Linux 用 abstract Unix socket**（`\0agentdev-thread-lock-<哈希>`，同样由内核持有，无残留文件）。锁名由规范化后的日志路径哈希派生，避免不同数据根或 Thread 互相干扰。
- Adapter 没有 `close()`，且有多个 store 实例指向同一数据根的用法，所以锁**只覆盖单次 append 临界区**（含首次物化与尾部修复），不跨调用持有；读者不加锁。锁忙时短暂退避重试等待持有者释放，不设过期抢占（与 DSH 一致：不允许过期导致的并发写撕裂）。
- 平台边界：Windows 与 Linux 必须落地；其余平台不能退化为“崩溃后会残留锁文件”的目录锁，必须显式处理或明确报错。

### 3.4 撕裂尾部与损坏判定

- 读路径：文件末尾没有换行符的残片视为未提交的 torn tail，直接忽略（不报错）；只有存在完整换行符的行才算已提交记录。完整行中 JSON 解析失败、字段非法、`position` 不连续、跨 Thread 等继续按现有严格契约报 `corrupted_ledger`（不引入 DSH 面向中断轮次的 `turn/end` 恢复容错）。
- 写路径：取得锁后若发现 torn tail，先截断到最后一条完整行末尾并 `fsync`，再追加新行。
- 这与现有测试的一处语义不同：原先“最后一条事实文件被截断”被当作 `corrupted_ledger`；改为 JSONL 后，**末尾无换行的残片是崩溃痕迹**，按上述规则恢复。既有用例中“完整行被写坏/缺号/重复键/跨线程/附加字段”的损坏断言保持不变。

### 3.5 不照搬的部分

- **压缩**（zstd 帧）：可读的纯 JSONL 更符合“物理层可读、可备份”的目标，本阶段不做。
- **格式迁移链**：目前无生产数据根（Claw 探针只使用新建空根）；代际 5 拒绝旧代际即可，不建立迁移包。
- **实时批处理与显式 flush 屏障**：本仓逻辑层每条事实的提交都是 `await commit()`，没有独立的内存写缓冲；增加批量/屏障会改变逻辑契约，不在本工单。
- **`.lock` 文件**：DSH POSIX 保留 `session.lock` 文件配合 `flock`；本仓用命名管道/abstract socket，不产生锁文件。
- **header 行**：见 3.1，本仓没有无日志读取 header 的消费方。

## 4. 对现有代码与测试的影响面

- `ThreadStoreAdapter` 接口与 `ThreadEventStore` 逻辑层保持不变（证明 WO-12 的 seam 真正成立）。
- 替换 `FileThreadStoreAdapter` 及 `openFileThreadStore` 为 JSONL Adapter/工厂；同步更新仓库内调用方与 AgentDevClaw 隔离探针。
- 物理布局守卫（`physical-layout-guard.test.ts`）白名单改为新 Adapter 与新测试支撑，禁止逻辑源码/官方包/测试出现 `events.jsonl` 等物理符号。
- `file-store-test-support.ts` 改为 JSONL 语义支撑（重写/删除第 N 行、追加半行残片、截断尾部、数行数、读原始字节、根标记与快照操作）。测试文件中少量直接断言文件名的位置改成语义断言。
- 基准脚本的造数改为直接写合法 JSONL 行（不能再用逐事实文件造数），复跑并记录文件数/耗时对比。
- WO-12 的验收报告保留为历史，报告顶部注明后续决策；本计划与 ADR 更新为当前物理后端。

## 5. 验收要点

- 多进程并发提交同一 Thread：只有一个位置胜者、最终日志每行完整合法、position 连续无交错；持有锁的进程被杀后另一进程可立即接管（对应 DSH 的两进程锁测试）。
- 半行尾：读取忽略、下一次追加截断修复；完整损坏行仍报 `corrupted_ledger`。
- 首次物化不覆盖已有日志；失败回滚不留下半行。
- 根代际 5 的初始化/拒绝规则保持；旧代际 4 拒绝且不改写。
- 全套受控 Thread-Owned 回归、Core typecheck/build、官方包验证与 Claw 隔离探针通过。
- 基准对比：同规模事实下文件数从 N+2 变为常数；记录新耗时（逻辑层全量读前缀仍是 O(N)，本工单不改变）。
