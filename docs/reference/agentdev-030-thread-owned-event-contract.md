# AgentDev 0.3.0 Thread-Owned 事件与存储契约（WO-01 / WO-02）

- 日期：2026-12-27
- 状态：WO-01 最小事件契约与 WO-02 可重启事件存储/投影恢复已实现并带独立判据、性质与故障测试；不把任何性质卡片标记为 `verified`
- 范围：`packages/core/src/core/thread-owned/`、`packages/core/test/thread-owned/`、`packages/core/src/index.ts` 最小导出
- 依据：本仓库 ADR-0002；[WO-01/WO-02](../dispatch/agentdev-030-work-order-bundle.md)；INV-001、003、005、006、007、010；[验证计划 V0/V1/V6 场景 9](../plans/2026-12-27-agentdev-030-verification-and-dispatch-plan.md)
- 行为变化：仅新增 0.3.0 新契约导出面，属于 BC-001 的局部导出/类型证据；不修改旧 AgentSession、FileSessionStore、WorkThread 运行路径

## 1. 接口与所有权边界

WO-01 的类型与纯函数位于 `packages/core/src/core/thread-owned/`，不依赖旧 `AgentSession`、`FileSessionStore`、`WorkThread` 或任何持久化存储；WO-02 追加的 `ThreadEventStore` 只使用 Node 内置模块（`fs/promises`、`crypto`、`path`），不新增依赖，也不接入旧运行路径。

### 身份与对象类型

- `ThreadId` / `SessionId`：非空字符串标识，保留原值不静默 trim。
- `Thread`：`{ threadId }`，持续工作的逻辑持久化根；控制状态由已提交前缀投影得出。
- `Session`：`{ threadId, sessionId }`，同一 Runtime 内的模型决策阶段。
- `RuntimeGeneration`：`{ threadId, generation }`，运行载体的生命周期事实，与 Session 序号分离。
- `Authority`：`{ threadId, sessionId, generation }`，任一已提交前缀至多一个有效执行权持有者。
- `InputReceipt`：`{ inputId, threadId, position, eventId }`，由 `input.accepted` 事实完整校验后派生；`position` 必须是 `>= 2` 的正安全整数（1 保留给 `thread.created`），只派生字段，不自行证明已持久化。

### EventEnvelope

`EventEnvelope` 是已提交事实包络，字段与约束：

| 字段 | 约束 |
|---|---|
| `threadId` | 非空字符串；同一前缀所有事实必须归属同一 Thread |
| `position` | 同一 Thread 内从 1 起连续递增，不允许跳号、重复、倒序 |
| `eventId` | 非空字符串；同一 Thread 内唯一 |
| `idempotencyKey` | 非空字符串；同一 Thread 内唯一；跨 Thread 相互独立 |
| `cause` | 非空字符串，记录触发原因引用 |
| `kind` | 下表五种最小事实类型 |
| `payload` | 对应 kind 的值快照；提交时复制并冻结，不接受调用方后续修改 |

最小事件 kind：

| kind | payload | 投影影响 |
|---|---|---|
| `thread.created` | `{ initialSessionId, generation }` | 必须位于 position 1；建立 Thread 初始 head、generation 与 authority |
| `session.head.committed` | `{ sessionId }` | 替换权威 head 与 authority.sessionId；WO-01 不施加接续候选协议 |
| `input.accepted` | `{ inputId }` | 追加待处理输入；同一 inputId 不得重复接纳 |
| `input.consumed` | `{ inputId }` | 仅可消费当前待处理输入，从待处理集合移除 |
| `thread.archived` | `{}` | 置 `archived = true` 并撤权；之后不得追加事实 |

### 提交边界与判定顺序

`commitThreadEvent(committedPrefix, request)` 是纯函数，只读取已提交事实前缀，不修改 `committedPrefix`，也不接受外部投影或内存状态作为写入依据。`request.expectedPosition` 是调用方看到的下一提交位置（1 起），也是除 `threadId` 外决定提交位置的唯一输入。

判定顺序固定如下：

1. 已提交前缀完整性（`validateCommittedPrefix` 同源扫描）；
2. Thread 归属与非空身份：空前缀只能提交 `thread.created`，否则 `missing_thread`；前缀 Thread 与请求不一致返回 `thread_mismatch`；
3. 请求结构：`eventId`、`idempotencyKey`、`cause`、kind 与 payload 形状；
4. 幂等键查找（先于越序与归档判定，确保重试可被识别）：
   - 同键、同 `kind`、同 `cause`、同规范化 payload → `duplicate`，返回复制并冻结的规范化事实与当前前缀投影，不追加第二份事实；复制不冻结也不复用于调用方传入的前缀对象；
   - 同键不同内容 → `idempotency_conflict`；
   - `expectedPosition` 与 `eventId` 不属于幂等内容，因此重试可使用新的两者，旧位置/过期位置重试仍按 `duplicate` 处理；
5. Thread 创建/归档、`expectedPosition` 顺序与 `eventId` 唯一性；
6. 与已提交前缀扫描共用同一套单次状态迁移/输入校验（pending 内部使用有序 `Set`），从已校验状态直接求出投影；不再在 commit 与 scan 各写一份输入校验或二次扫描候选前缀。

稳定拒绝原因：`missing_thread`、`thread_mismatch`、`thread_already_exists`、`out_of_order`、`idempotency_conflict`、`thread_archived`、`invalid_event`、`input_conflict`、`input_not_pending`。非法 `kind`、`position` 与 `expectedPosition` 的诊断格式化不会因 BigInt、循环引用或抛错的 `toJSON` 自身抛异常；仍返回上述稳定拒绝原因。

`createInputReceipt(fact)` 完整校验 `threadId`、`eventId`、`idempotencyKey`、`cause`、`kind`、`payload.inputId` 与 `position`：要求 `position` 为正安全整数且 `>= 2`（排除 NaN、Infinity、小数、非数字与创建位置 1），缺失或非法字段统一抛 `ThreadOwnedValidationError('invalid_event')`；回执只证明字段来自该事实，不证明已落盘。

### Framework Control Projection

`FrameworkControlProjection` 字段：

- `threadId`：Thread 身份；
- `through`：已折叠的最后一个已提交位置，等于已提交事实数量；
- `headSessionId`：最后一个 head 相关事实决定的权威 Session；
- `authority`：未归档时为 `{ threadId, sessionId: headSessionId, generation }`，归档后为 `null`；
- `pendingInputIds`：按接纳顺序排列、尚未消费的输入 ID（内部以有序 `Set` 维护）；
- `archived`：是否出现 `thread.archived`。

投影只由已提交事实前缀折叠得到；返回对象、`authority` 与 `pendingInputIds` 均冻结，不接受外部修改。`duplicate` 返回的 `fact` 同样是复制并冻结的规范化值快照，调用方前缀中的原对象与载荷不会被冻结。`rebuildFrameworkControlProjection(prefix)` 从零起点重建，前缀损坏时抛出 `ThreadOwnedValidationError`（含稳定 `reason`）。

### 可重启事件存储与快照恢复（WO-02）

`ThreadEventStore({ rootDir })` 以 per-thread 目录保存不可变事实与可选投影快照：

```text
<rootDir>/threads/thread-<sha256(threadId)>/
  events/<position>.json      # 已提交事实，按 position 命名的不可变文件
  tmp/                        # 临时发布文件；崩溃遗留物不被读取
  projection.json             # 投影快照缓存，不是事实
```

- **事实层与原子发布**：每条事实先把规范化 JSON 写入 `tmp/` 下唯一临时文件并 `sync`，再用 `fs.link` 原子发布到 `events/<position>.json`。链接成功是唯一提交点；链接 `EEXIST` 表示同一位置已有胜者。不会出现半行、半提交文件或需要恢复的过期锁。`events/` 中只接受匹配 `^[1-9][0-9]*\.json$` 的普通文件，位置必须从 1 连续递增。
- **请求快照**：`commit(request)` 在任何 `await` 之前同步捕获一次请求值（`threadId`、`expectedPosition`、`idempotencyKey`、`eventId`、`cause`、`kind` 与 payload 浅拷贝，不冻结调用方）。目录布局、契约判定、并发失败后的重判都只使用这一快照；调用方随后修改原对象、替换/修改 payload 或改 `threadId` 不影响本次调用，也不会把 B 线程事实写进 A 账本。
- **提交与判定**：`commit` 先读取并完整校验已提交事实前缀，再调用 WO-01 `commitThreadEvent`；`duplicate` / 拒绝不写入任何事实文件。投影快照不参与判定。并发同位置竞争由原子链接裁决：唯一胜者发布事实；失败者重新读取前缀，并用同一请求快照再次判定（可能得到 `duplicate`、`out_of_order`、冲突或其它拒绝）。
- **快照格式与有效性**：`projection.json` 保存 `formatVersion: 1`、`threadId`、`through`、`prefixDigest`（前 `through` 个事实文件原始字节的长度前缀 SHA-256）、折叠状态字段（`headSessionId`、`generation`、`archived`、有序 `pendingInputIds`、`acceptedInputIds`、`eventIds`、`idempotencyKeys`）与 `digest`（上述字段的规范数组 SHA-256）。读取时先校验结构/类型/唯一性/数量、`digest`、`through <= 已提交事实数` 与 `prefixDigest`；随后**独立**用权威事实前缀重新折叠，逐字段对照快照状态（含 pending 顺序与各集合内容）。只有全部吻合才执行“快照 + 尾部重放”；否则快照判为失效/缺失，从零重建并尽力修复缓存。因此摘要自洽但状态错写的缓存不会成为第二真相。提交路径从不读取快照，缓存写入失败也不影响已提交结果。
- **损坏账本**：非法 JSON、意外/缺失/非连续事件文件名、存储记录或 payload 多余/缺失字段、越序、跨线程、重复幂等键/事件 ID、非法输入迁移等都会抛出 `ThreadOwnedStoreError`（`code = 'corrupted_ledger'`，可带稳定 `reason`），不会静默截断、跳过或让快照掩盖损坏。读取不存在的 Thread 的投影与 WO-01 一致抛 `ThreadOwnedValidationError('missing_thread')`；`readCommittedPrefix` 对无事实 Thread 返回空数组。
- **隔离与重启**：Thread 目录名使用 `threadId` 的 SHA-256，目录内事实仍校验 `threadId` 归属；不同 Thread 的同位置、同 `eventId`、同 `idempotencyKey` 互不影响。新实例只从已提交事实文件恢复，不依赖旧进程内存或旧 JSON index。

**进阶代价与可信边界**（WO-02 明确取舍）：

- **等价不可变事实层替代单一 NDJSON journal + 锁**：跨进程同位置唯一胜者由文件系统原子 `link` 保证，无需进程锁/过期锁处理；代价是每条事件一个文件、读取需列目录、无压缩与清理。临时文件区在崩溃后可能遗留孤儿，当前不自动清扫；只 `sync` 临时文件，不承诺断电级目录同步。
- **快照独立校验的代价**：每次读取（即使命中快照）都会解析并折叠前缀事实来核对快照状态；WO-02 优先保证“快照不成为第二真相”，不承诺快照带来的读取加速。若未来需要无重放加速，必须先决定受信任检查点或签名机制，不能削弱当前校验。
- **存储可信边界**：事件文件本身没有签名；若攻击者能同时改写事实文件并把整段历史改成另一段语义合法历史，或同时伪造与事实一致的全部校验值，本切片无法区分（属于存储完整性/认证范围，未在 WO-02 决策）。当前校验覆盖缓存篡改、滞后、损坏、自洽但状态错误、跨线程内容，以及事件账本的结构与契约损坏。删除最高位置事实文件且未产生缺号时，账本会表现为一段更短的有效历史；要检测尾删需要另行裁决受信任的账本清单/指针，快照不作为该权威。

### 公共导出（最小面）

`packages/core/src/index.ts` 新增导出：

- WO-01 值：`commitThreadEvent`、`validateCommittedPrefix`、`rebuildFrameworkControlProjection`、`createInputReceipt`、`ThreadOwnedValidationError`；
- WO-01 类型：`ThreadId`、`SessionId`、`Thread`、`Session`、`RuntimeGeneration`、`Authority`、`InputReceipt`、`EventEnvelope`、`ThreadEventKind`、`ThreadEventPayloads`、`ThreadEventCommitRequest`、`ThreadEventCommitResult`、`ThreadEventRejection`、`ThreadEventRejectionReason`、`FrameworkControlProjection`、`CommittedPrefixValidation` 与各 payload 类型；
- WO-02 值：`ThreadEventStore`、`ThreadOwnedStoreError`；
- WO-02 类型：`ThreadEventStoreOptions`、`ThreadEventStoreLayout`、`ThreadEventCommitPhase`、`ThreadEventCommitBarrierContext`、`ThreadOwnedStoreErrorCode`、`ThreadProjectionRecovery`、`ThreadProjectionRecoverySource`、`ThreadProjectionSnapshotStatus`。

WO-02 的 `ThreadEventStore` 方法：`commit(request)`、`readCommittedPrefix(threadId)`、`readProjection(threadId)`、`recoverProjection(threadId)`（返回投影与 `source: 'snapshot-tail' | 'rebuild'`、`snapshotStatus: 'hit' | 'missing' | 'invalid'`、`snapshotThrough`）、`layoutFor(threadId)`。`commitBarrier` 选项是确定性提交阶段观测/故障注入点（`before-publish` / `after-publish` / `after-projection`），默认无操作；回调抛错会传播，但已发布事实不回滚。

未把旧运行路径改成消费该契约，也没有新增依赖或其他包改动。

## 2. 设计边界与未决语义

### WO-01 / WO-02 明确不做

- 不做 WO-03 successor candidate / ready / abort 协议；`session.head.committed` 只是投影级 head 事实，不检查候选就绪、历史 Session 唯一性、执行权冻结或交接窗口；
- 不做 WO-04 Runtime crash/recover 新 generation 事件、authority fence 或工具三态；
- 不做 WO-05 FeatureStateVersion / CompositionRevision 与 WO-06 Binding / branch；
- 不实现 V0 草案中 `versionRefs`、`bindingRefs`、`decisions`、`externalEffectCounts` 等后续投影字段；
- 不改旧 `AgentSession`、`FileSessionStore`、`WorkThread` 或它们的数据格式，也不把这些旧存储升级成新事实账本；
- WO-02 不做账本压缩、临时文件自动清理、列线程/删除线程 API、跨主机/网络文件系统原子性保证或断电级目录同步；假定本地 POSIX / NTFS 同卷支持原子 `link` 与 `rename`；
- WO-02 的 `commitBarrier` 仅用于确定性观测与故障注入，不作为业务事实或持久化状态。

### WO-01 的最小选择与未决语义

- **归档撤权**：`thread.archived` 在投影中保留 head 与待处理输入，但把 `authority` 置为 `null` 并阻止追加。归档后待处理输入是否应转移、清空或只读展示，留给后续工单/裁决；若改变必须更新本文与实现前先走文档决策。
- **head 事实语义**：WO-01 只要求 `session.head.committed` 按位置覆盖 head，不禁止重复选择旧 Session；是否需要单一历史 head、候选冻结等由 WO-03 决定。
- **RuntimeGeneration 事件**：当前只在 `thread.created` 记录初始 generation；恢复换代的事实形状、authority 撤销/重授与 fence 规则留待 WO-04。
- **幂等键作用域**：当前按 Thread 作用域唯一，独立 Thread 复用同一 key/eventId 互不影响；若宿主需要全局幂等键，必须先裁决再改契约。
- **幂等内容**：当前比较 `kind + cause + 规范化 payload`，不包含 `expectedPosition` 与 `eventId`。这保证重试在后续提交或归档后仍被识别为 duplicate；若未来需要把 eventId 纳入幂等身份，必须修订契约。
- **输入身份**：`input.accepted` 的 `inputId` 在 Thread 内一次性使用（pending 或 consumed 后都不得再次接纳），重复接纳返回 `input_conflict`，与幂等键重放分开。

## 3. 验证证据与未覆盖边界

### 已运行命令（2026-12-27，WO-02 完成后）

| 命令 | 结果 |
|---|---|
| `npm test -w @agentdevjs/core -- test/thread-owned` | 通过：5 个测试文件、30 项测试（26 固定 + 4 性质），0 失败 |
| `npm run typecheck -w @agentdevjs/core` | 通过：`tsc --noEmit` 退出码 0 |
| `npm run build -w @agentdevjs/core` | 通过：tsup ESM 与 DTS 构建成功，退出码 0 |
| `git diff --check` | 通过：退出码 0（无空白错误） |
| `npx tsc --noEmit --strict --target ES2022 --module ESNext --moduleResolution bundler --esModuleInterop --skipLibCheck --types vitest/globals,node packages/core/test/thread-owned/*.ts packages/core/test/thread-owned/fixtures/*.ts packages/core/src/core/thread-owned/*.ts` | 通过：退出码 0 |

说明：仓库现有 `packages/core/tsconfig.test.json` 将 `test/**/*` 纳入但继承 `rootDir: ./src`，直接运行会产生既有 `TS6059` 配置错误，与 WO-01/02 无关；因此测试文件类型另行用上述直接 tsc 命令核对（不修改既有配置）。测试运行器与 fast-check 来自现有依赖；子进程替身使用既有 `tsx` devDependency 经 Node `--import`/`--loader` 加载，不新增依赖。

### 测试资产与判据

- `packages/core/test/thread-owned/helpers.ts`
  - 请求构造器与**独立投影判据** `oracleProjection`：只扫描事实求最后 head、接纳/消费差集与归档事实，不调用生产实现；
  - `runValidHistory`：按可达状态顺序提交合法历史，每一步对比 `oracleProjection`、`rebuildFrameworkControlProjection`、`validateCommittedPrefix` 与提交结果投影，并检查前缀未被修改。
- `packages/core/test/thread-owned/event-contract.test.ts`（WO-01 12 项固定）：覆盖最小生命周期、Receipt 完整字段与位置范围校验（NaN/Infinity/小数/位置 1 等）、缺 Thread/缺创建事实、越序拒绝、重复幂等键不制造第二份事实且旧位置重试有效、duplicate 事实复制冻结而调用方可变前缀不被冻结、同键不同内容冲突、跨线程拒绝与 per-thread key 作用域、输入迁移与归档边界、顺序敏感 head 与逆序回放拒绝、非法 kind/position 的 BigInt 与循环对象诊断不抛错、投影冻结与伪造投影/可变 payload 隔离。
- `packages/core/test/thread-owned/projection-properties.test.ts`（WO-01 3 条 fast-check）：可达命令序列（`numRuns: 150`，提交投影/重建/独立判据一致、重复重放不追加、冲突不改前缀、分支到达计数）；拒绝性质（`numRuns: 100`）；篡改隔离性质（`numRuns: 120`）。
- `packages/core/test/thread-owned/store-contract.test.ts`（WO-02 9 项固定）：跨实例持久化与重启、duplicate/冲突/越序/归档、跨 Thread 同键同位置隔离与 A 损坏不影响 B、顺序敏感 head 的滞后快照 + 尾部重放、缺失/损坏/摘要篡改/跨线程/越界/缺字段/多字段快照失效回退与修复、伪造快照不能授权写入（含 ghost input 与伪造 through）、损坏账本显式失败（截断 JSON/缺号/越序/重复键/跨线程/多余字段/意外文件/有效快照下损坏前缀与尾部）、首个 `await` 前请求值快照含 payload 且不冻结调用方、await 期间与并发重判仍用同一快照、**摘要自洽但状态错误（head/generation/pending/集合/归档/事件 ID/挂起顺序）的快照必须回退**、非法 rootDir。
- `packages/core/test/thread-owned/store-properties.test.ts`（WO-02 1 条 fast-check，`numRuns: 25`）：由 `runValidHistory` 生成可达合法命令，驱动真实 store 的追加、重复重试、重启新实例、提交前/后缓存删除/损坏/伪造/滞后、屏障抛错模拟的已提交未投影窗口，并逐步与 `oracleProjection`、零起点重建及磁盘事实文件清单差分；实际到达计数器要求提交、duplicate、崩溃恢复、快照命中、快照缺失重建、快照失效重建与滞后快照重放均 > 0。
- `packages/core/test/thread-owned/store-process.test.ts`（WO-02 5 项固定，真实子进程）：`fixtures/commit-worker.ts` 使用父子进程控制行屏障，不使用 sleep 猜时序；覆盖提交前终止（无可见事实，丢弃缓存重试提交一次）、已提交未更新投影终止（滞后快照 + 尾部恢复一致，重放 duplicate，损坏/丢弃缓存重放仍只一份事实）、投影完成未回执终止（快照命中、重放 duplicate、丢弃缓存仍不二次追加）、3 个真实进程同位置竞争（仅一胜者，败者 `out_of_order`）、2 个真实进程相同请求竞争（一 committed 一 duplicate，账本仅一份事实）。

### 未验证项（不得据此标记性质 verified）

- INV-005、INV-006、INV-007、INV-010 仍保持 `confirmed`：WO-02 已提供本地存储、进程重启、快照命中/滞后/失效回退、子进程三阶段崩溃与同位置并发证据，可用于 V6 场景 9 的局部实现证据；但未执行 WO-08 的长链路复验，也未覆盖 WO-03/04/06 的 successor、recovery generation/authority fence、工具三态、Binding、branch 或跨主机存储。
- 未在本工单复跑 TLA+/TLC；模型矩阵结果仍只是 V0 设计证据。
- 未做官方运行包接入、旧数据边界审计或真实断电/网络文件系统测试。
- fast-check 未固定 seed；失败时按 fast-check 输出保留 seed、path 与最小命令序列；当前成功运行只证明生成域内行为。
- 未覆盖边界：最高位置事实文件被删除且无缺号时退化为更短有效历史；`tmp/` 孤儿不自动清理；快照独立校验带来前缀重放成本，不保证加速；事件文件无签名，整段存储被一致性重写不在本工单可信边界内。
