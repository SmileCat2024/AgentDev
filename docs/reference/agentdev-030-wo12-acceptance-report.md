# AgentDev 0.3.0 WO-12 验收报告：逻辑存储 seam 与物理基准

- 日期：2026-12-28
- 工单：WO-12
- 分支：`0.3.0-thread-owned-persistence`
- 起点提交：`edcb37d`（工作区改动由派发方验收后提交；本工单未 commit / push）
- 状态：已实施并通过验证；本文“物理后端替换未决定”是当时结论，2026-12-28 已裁决改为每 Thread 一个 JSONL 日志（WO-16，见 [JSONL 物理后端调查](../investigations/2026-12-28-agentdev-030-jsonl-physical-backend.md)）；Feature 状态正文外置仍未决定
- 范围：AgentDev Core 的 Thread-Owned 逻辑存储 seam、当时的目录文件 Adapter 与合成规模物理基准

## 1. 验收结论

WO-12 的两部分目标均已完成：

1. **最小 seam 已落地**：`ThreadEventStore` 成为只依赖 `ThreadStoreAdapter` 语义接口的逻辑存储；当前目录文件实现集中到 `FileThreadStoreAdapter`，成为唯一生产 Adapter。逻辑调用方、官方包与 Thread-Owned 测试不再引用事件文件名、快照文件名、临时目录、硬链接或存储根标记等物理布局。
2. **物理基准只测量、不决策**：确定性基准脚本已入库并可重复运行，输出单次提交趋势、重启恢复、文件数与字节、快照命中与零重建差异、Feature 状态正文占比、并发写入与同步屏障尾延迟六项指标。

结论边界：

- **没有充分证据表明当前文件后端必须替换**。合成数据证明当前实现存在明确的 O(N) 读前缀/提交与线性文件数成本，且快照命中几乎没有加速、快照自身随事实数线性增长；但仓库内没有真实 Claw 数据根或生产 Thread 规模分布，现有测试也不能证明某一个替代后端更合适。
- **当前没有事实依据要求立即外置 Feature 状态正文**。合成测试中 4KB 正文、每 100 条事实捕获一次的配置下，正文约占事件文件字节 17.5%、总存储 12.5%；真实 Feature 状态的大小分布、捕获频率和宿主需求仍未采集。当前内嵌 `feature.state.captured.snapshot` 仍只是当前 Adapter 的物理编码选择，未新增 `stateRef`、`stateDigest`。

## 2. 逻辑 seam 与接口面

### 2.1 逻辑接口：`ThreadEventStore`

实现位于 `packages/core/src/core/thread-owned/store.ts`，构造参数为 `{ adapter: ThreadStoreAdapter; commitBarrier? }`。公共逻辑方法保持原有语义：

- 提交与读取：`commit`、`readCommittedPrefix`、`readFactsAfter`；
- 投影恢复：`recoverProjection`、`readProjection`，以及所有始终从权威事实前缀重建的读取面：
  `readToolOutcomes`、`readFeatureStates`、`readComposition`、`readDecisions`、`readHookEffects`、`readBindings`、`readBranchLineage`、`readContextBlocks`、`readSessionSurface`；
- 重开收口：`settleSuccessionAfterReopen`。

逻辑层负责：提交契约与幂等/顺序判定、已提交前缀语义校验、投影折叠与缓存权威判定（覆盖位置、事实前缀摘要、折叠状态与事实前缀一致才使用快照）、损坏账本映射与所有既有拒绝语义。

### 2.2 物理接口：`ThreadStoreAdapter`

同一模块定义的小而深契约，只有 5 个语义操作，没有逐文件转发：

| 方法 | 语义职责 |
|---|---|
| `ensureStorageReady()` | 存储根格式检查与空根初始化；拒绝规则与错误码由 Adapter 承担 |
| `readCommittedFacts(threadId)` | 按 position 读取全部已提交事实；缺失返回空数组；物理损坏映射为 `ThreadOwnedStoreError('corrupted_ledger')` |
| `appendCommittedFact(threadId, fact)` | 原子追加位置事实；返回是否成为唯一胜者 |
| `readProjectionSnapshot(threadId)` | 读取投影缓存载荷并判定缓存自身编码/摘要/Thread 绑定 |
| `writeProjectionSnapshot(threadId, snapshot)` | 持久化逻辑层构建的投影缓存载荷；失败按缓存尽力而为处理 |

`ThreadProjectionSnapshot` / `ThreadProjectionSnapshotState` 是逻辑层的可序列化载荷视图；Adapter 不向逻辑层暴露文件路径、临时文件、硬链接、存储根标记或快照文件名。Thread 存储由首次 `appendCommittedFact` 惰性初始化，`ensureStorageReady` 覆盖存储根格式检查。

### 2.3 当前唯一文件 Adapter

实现位于 `packages/core/src/core/thread-owned/file-store-adapter.ts`：

- 保留原有物理布局、原子临时写入 + sync + 硬链接发布、投影快照 v4 格式、临时目录清理与损坏映射；
- 保留 `storage-root.json` 格式代际 1 的当前/未知/非法/无标记拒绝规则与全部既有公共错误码；
- 导出 `FileThreadStoreAdapter` 与文件装配入口 `openFileThreadStore({ rootDir, commitBarrier? })`；
- `layoutFor`、逻辑层的 `rootDir`、`ThreadEventStoreLayout` 以及 `THREAD_STORE_ROOT_*` 常量不再从逻辑 barrel 导出；物理布局辅助函数 `fileThreadStoreLayout` 仅位于 Adapter 模块供文件 Adapter 专项测试支撑使用。

### 2.4 测试与守卫边界

- 同一套逻辑契约（6 个场景）同时驱动文件 Adapter 与内存 Adapter 替身（`test/thread-owned/logical-store-contract.ts`、`store-logical-contract.test.ts`、`fixtures/memory-store-adapter.ts`）。
- 文件 Adapter 专项测试支撑集中在 `test/thread-owned/file-store-test-support.ts`，现有测试的缓存失效、账本损坏、根标记与文件计数操作均改为该模块的语义化方法；测试文件本身不再引用物理布局。
- `test/thread-owned/physical-layout-guard.test.ts` 静态扫描逻辑源码、官方包源码和 Thread-Owned 测试，禁止 `layoutFor`、`snapshotFile`、`eventsDir`、`threadDir`、`tmpDir`、`projection.json`、`storage-root.json`、`events/`、`.tmp`、`ThreadEventStoreLayout`、`THREAD_STORE_ROOT_*`、硬链接实现及直接导入 Adapter 模块（Adapter 实现、测试支撑与守卫本身除外）。

## 3. 行为保持证据

- 全部既有 Thread-Owned 测试语义保持不变；快照格式 v4、根格式代际 1、公共错误码与错误原因、提交屏障阶段、原子发布与损坏拒绝路径均未改变。
- 文件 Adapter 通过同一套逻辑契约与全部既有固定/性质/进程故障测试；内存 Adapter 替身只依赖 `ThreadStoreAdapter` 接口通过相同逻辑契约，证明逻辑调用方不依赖物理布局。
- 受控全量回归从 WO-11 基线 **27 文件 / 123 项** 变为 **29 文件 / 137 项**：
  - 新增 `store-logical-contract.test.ts`：12 项（6 个逻辑场景 × 文件/内存两个 Adapter）；
  - 新增 `physical-layout-guard.test.ts`：2 项（逻辑源码与官方包、Thread-Owned 测试两组扫描）；
  - 原有 27 个文件中的 123 项全部保留，没有跳过、删除或放宽断言；仅将构造方式改为 `openFileThreadStore`，将物理故障注入/检查改为测试支撑模块的语义化操作。

## 4. 物理基准

### 4.1 方法与可重复性

基准脚本：`scripts/benchmark-thread-owned-store.ts`（npm 脚本 `npm run bench:thread-owned`）。

- 确定性生成器按固定种子构造合法事实（`thread.created`、`input.accepted`，以及按参数插入的 `feature.state.captured`）；无随机 UUID/时间参与数据生成。
- 为测量单次提交随既有事实数的趋势，脚本直接以合法 JSON 文件构造已提交前缀（跳过逐条逻辑提交的 O(N²) 造数成本），随后通过真实逻辑接口执行恢复、读取与提交；这是**基准造数方法，不是新的存储能力或契约**。
- 结果只描述本机测量，不作为契约，也不自动决定后端。
- 运行结果：

```text
npx tsx scripts/benchmark-thread-owned-store.ts --json-out=.agentdev/temp/wo12-benchmark.json
npm run bench:thread-owned -- --sizes=1000 --concurrency=2 --concurrency-facts=500 --json-out=.agentdev/temp/wo12-benchmark-repeat.json
```

环境：Windows `win32-x64`，Node `v24.19.0`，2026-12-28；全量运行约 11 分 30 秒（包含 100k 事实的造数/清理/统计）。重复运行的文件数与字节一致，耗时随机器负载波动。

### 4.2 规模结果（参数：featureEvery=100，featureBodyBytes=4096）

| 事实数 | 造数 ms | 单次提交 ms（读/发布/缓存） | 零起点重建 ms | 快照命中 ms | 读前缀 ms | 事件文件数 | 总文件数 | 总存储字节 | 事件字节 | 快照字节 | Feature 正文/事件 | Feature 正文/存储 | 字节/事件 |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1,000 | 1,135.44 | 888.00（861.66 / 9.60 / 16.50） | 957.38 | 911.24 | 744.67 | 1,001 | 1,002 | 311,128 | 225,339 | 85,789 | 18.23% | 13.20% | 225.11 |
| 10,000 | 11,045.14 | 8,421.09（8,331.42 / 9.16 / 80.43） | 8,760.32 | 7,557.91 | 8,045.62 | 10,001 | 10,002 | 3,192,955 | 2,301,298 | 891,657 | 17.85% | 12.86% | 230.11 |
| 100,000 | 119,348.01 | 97,941.96（96,840.19 / 10.37 / 1,091.33） | 100,737.01 | 97,805.11 | 96,872.48 | 100,001 | 100,002 | 32,820,172 | 23,511,707 | 9,308,465 | 17.47% | 12.51% | 235.11 |

注：Feature 正文列为合成配置（每 100 条事实 1 条 4KB 正文）；1k/10k/100k 分别产生 10/100/1000 条捕获事实，正文序列化字节为 41,070 / 410,700 / 4,107,000。

### 4.3 并发写入与同步屏障尾延迟（6 写者 × 每 Thread 1,000 事实）

不同 Thread 并发提交（全部 committed）：

- 读取阶段（Store 打开 + 读前缀/解析/契约判定）：p50 / p95 = **1,277.46 / 1,308.17 ms**；
- 发布阶段（写临时文件 + fsync + 硬链接发布）：p50 / p95 = **41.95 / 45.86 ms**；
- 投影缓存阶段（重建摘要/状态 + 写快照）：p50 / p95 = **27.93 / 52.22 ms**；
- 总耗时：p50 / p95 / max = **1,357.21 / 1,363.55 / 1,363.55 ms**。

同一 Thread 同位置竞争（6 写者）：1 committed、5 rejected(out_of_order)；总耗时 p50 / p95 / max = **4,398.18 / 4,432.57 / 4,432.57 ms**；胜者阶段读 2,342.54 ms、发布 24.85 ms、缓存 65.99 ms、总计 2,433.39 ms（败者会再次读取前缀并重新判定）。

### 4.4 观察到的趋势

1. **单次提交随事实数近似线性增长**：读阶段 0.86s → 8.33s → 96.84s，100k 时约 0.97 ms/事实；每次提交都读取、解析并折叠完整已提交前缀。发布阶段基本恒定（约 9–10 ms）；投影缓存阶段随快照规模增长（16.5ms → 80.4ms → 1,091ms，100k 快照 9.3MB）。本机数字主要受 Windows 单文件读写/杀毒扫描成本驱动，但 O(N) 前缀读取是当前实现的结构性成本。
2. **重启恢复同样 O(N)**：零重建与快照命中均随事实数线性增长；快照命中仅比零重建快约 3–5%（1k 911 vs 957 ms，10k 7,558 vs 8,760 ms，100k 97,805 vs 100,737 ms）。原因是当前缓存校验仍读取、解析并折叠权威前缀，快照只提供“跳过从零构造状态”的有限收益，不是水位增量恢复。
3. **文件数与存储线性增长**：总文件数始终为事实数 + 2（标记与快照之外每个位置一个事件文件）；100k 事实约 32.8MB，其中事件 23.5MB、快照 9.3MB（快照约占 28.4% 总存储），快照随事实集合数组线性增长。
4. **Feature 状态正文占比**：在 4KB 正文、每 100 条事实捕获一次的合成配置下，正文约占事件文件字节 17.5%、总存储 12.5%；正文仍在 `feature.state.captured` 事件 payload 中内嵌，且每次捕获都会重复写入完整正文。
5. **并发与同步屏障**：并发写入的发布/同步阶段尾延迟高于单提交（p95 45.86ms vs 约 10ms），但总耗时主要被 O(N) 前缀读取主导；同位置竞争败者会重新读取前缀后拒绝，尾延迟显著放大。

## 5. 后端替换与 Feature 状态正文外置判断

### 5.1 是否有充分证据表明当前文件后端需要替换

**没有。**

- 本仓库没有 Claw 真实数据根、真实 Thread 事实规模分布或长期运行数据；基准是合成规模，未证明真实产品 Thread 会达到 10k–100k 事实量级。
- 当前目录文件后端继续通过全部语义、恢复、分支、消息块、Feature 状态与进程故障测试；替换后端不会自动解决逻辑语义问题，也不存在证据表明某个替代后端（JSONL/SQLite 等）在本项目真实访问模式下必然更优。
- O(N) 提交成本的根因在逻辑接口契约，不在文件后端。`ThreadEventStore.commit` 每次都调用 `adapter.readCommittedFacts(threadId)` 读取全部已提交事实再折叠校验（`store.ts` 的 `commit → loadJournalValidated → adapter.readCommittedFacts`）。`ThreadStoreAdapter.readCommittedFacts` 的契约就是"读取全部"，因此把文件后端换成 SQLite、JSONL 或任何其他介质后，逻辑层仍会全量读取，O(N) 不会消失。若真实数据根出现规模问题，对症方向是扩展 seam 接口让逻辑层能增量校验（例如 Adapter 提供末位置或幂等索引查询），而不是替换存储介质；这是后续基于真实数据根的新决策，本工单不实施。
- 明确记录的风险与后续触发条件：
  - 单次提交与读取会完整读取并折叠前缀，100k 合成规模下提交/恢复约 1.5–1.7 分钟；
  - 每个事实一个文件导致文件数线性增长，备份/归档/清理/迁移会面对大量小文件；
  - 快照命中几乎没有加速，且快照自身随事实数线性增长到接近事件字节的 1/3；
  - 若真实 Claw 数据根出现持续增长的 Thread 规模或低写入延迟要求，应把“是否替换物理后端/引入追加日志或水位缓存”作为基于真实数据根的新决策，而不是由本基准自动决定。

### 5.2 Feature 状态正文是否需要外置

**当前没有充分事实依据要求立即外置。**

已有事实：

- 合成测试中正文占事件字节约 17.5%、总存储约 12.5%（4KB 正文、1% 捕获频率）；这是参数化合成结果，不是生产分布。
- 静态查看当前官方/内置 Feature 的 `captureState()`，返回的是结构化对象（如 todo 任务、LSP activeServerIds、output-guard 计数、subagent/file-history 状态等），但仓库内没有真实运行时的正文大小分布、捕获频率、恢复频率或 Claw 数据根容量数据。
- 当前内嵌正文的物理编码使同一版本正文随 `feature.state.captured` 重复进入事件 payload；逻辑契约只要求 Core 保存版本关系、来源和恢复证据，不要求正文与事实同步内嵌，但也未证明内嵌已构成瓶颈。

未决项（与计划 §4 一致）：

1. 官方 Feature 状态正文的真实大小分布与长尾；
2. 捕获与恢复频率、每次变更的正文增量特征；
3. 状态正文缺失、损坏或版本不匹配时的产品语义；
4. 事实提交与状态正文提交是否必须同一原子边界；
5. 分支、备份、回收与清理对状态正文的所有权；
6. Claw 接入后的真实数据根容量与读取路径是否已经出现容量或延迟问题。

在这些事实确定前，不新增 `stateRef`、`stateDigest` 或类似字段，也不拆分物理存储；当前内嵌方式继续标记为**临时物理选择**。

## 6. 验证命令与退出码

| 命令 | 退出码 | 结果 |
|---|---:|---|
| `THREAD_OWNED_MAX_WORKERS=4 npm run test:thread-owned:controlled` | 0 | 29 个测试文件、137 项测试全部通过（约 51s） |
| `pnpm --filter @agentdevjs/core typecheck` | 0 | 通过 |
| `pnpm --filter @agentdevjs/core build` | 0 | 通过 |
| `npx tsx scripts/benchmark-thread-owned-store.ts --json-out=.agentdev/temp/wo12-benchmark.json` | 0 | 1k/10k/100k 与并发指标输出完成（约 11m30s） |
| `npm run bench:thread-owned -- --sizes=1000 --concurrency=2 --concurrency-facts=500 --json-out=.agentdev/temp/wo12-benchmark-repeat.json` | 0 | 重复运行通过；文件数与字节与全量运行一致 |
| `git diff --check` | 0 | 通过 |

补充：数值验证期间还单独完成了文件/内存两个 Adapter 的共享逻辑契约测试、物理布局守卫测试和受影响单测定位；受控全量命令在无并发基准干扰的独立运行中通过。

## 7. 未覆盖边界与风险

- 未接入真实供应商适配，未修改 AgentDevClaw，未执行 Claw Thread-Owned 接入；WO-13 仍未开始。
- 未引入或决定 SQLite、JSONL、数据库、迁移框架、单写者租约、批量 flush、水位投影加速或旧物理格式迁移。
- 基准为合成事实，造数直接写合法事件文件以避开逐条逻辑提交的 O(N²) 造数成本；耗时受本机文件系统、杀毒/缓存与负载影响，不代表其他机器或其他后端排序；基准未覆盖真实磁盘满、断电、文件系统损坏与跨进程故障（这些由既有正确性/进程测试覆盖）。
- 快照仍是缓存且当前命中收益有限；快照文件随事实集合数组线性增长，100k 合成规模已占约 28% 存储，这是后续若做投影水位缓存或后端替换时需要重新评估的事实。
- Feature 状态正文内嵌仍为临时物理选择，未外置；真实大小分布与宿主需求待采集。
- `ThreadEventStore` 构造器已改为接收 `adapter`，文件装配使用 `openFileThreadStore({ rootDir })`；`layoutFor`/`rootDir`/`ThreadEventStoreLayout` 与 `THREAD_STORE_ROOT_*` 不再从逻辑 barrel 导出（Adapter 模块内仍导出供物理测试支撑）。公共错误码保持不变；下游若直接依赖旧构造或布局 helper 需要跟随调整，本工单未修改 AgentDevClaw。
- 文件 Adapter 专项测试支撑模块与 Adapter 实现仍知晓物理布局，这是 Adapter 职责边界；逻辑调用方、官方包与测试源码已由静态守卫隔离。
- 内存 Adapter 是测试替身，不是生产后端，也不实现文件存储根格式标记；它只用于证明逻辑契约不依赖物理布局。
