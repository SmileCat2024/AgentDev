# AgentDev 0.3.0 Thread-Owned 事件与存储契约（WO-01 / WO-02 / WO-03 / WO-09）

- 日期：2026-12-27，2026-12-28 增补 WO-09 存储根格式代际，2026-12-29 增补归档/取消归档/软删生命周期
- 状态：WO-01 最小事件契约、WO-02 可重启事件存储/投影恢复、WO-03 Session succession 原子协议与 WO-09 存储根最小格式代际已实现并带独立判据、性质与故障测试；2026-12-29 增补 `thread.unarchived` / `thread.deleted` 事实、归档后门控、取消归档无执行权直到新代与软删终态；WO-04 Runtime 恢复与工具三态见 [Runtime 恢复与工具三态契约](agentdev-030-runtime-tool-contract.md)。不把任何性质卡片标记为 `verified`，也不提前标全链验收
- 范围：`packages/core/src/core/thread-owned/`、`packages/core/test/thread-owned/`、`packages/core/src/index.ts` 最小导出
- WO-09 工单：[WO-09 存储根最小版本边界](../dispatch/agentdev-030-wo09-storage-root-generation.md)；调查：[存储与版本最小收敛](../investigations/2026-12-28-agentdev-030-storage-version-minimum.md)
- 依据：本仓库 ADR-0002；AgentDevClaw-0.3.0 ADR-0079 D8；[WO-01/WO-02/WO-03](../dispatch/agentdev-030-work-order-bundle.md)；INV-001、002、003、005、006、007、009、010；[验证计划 V0/V1/V2/V6 场景 1、2、9](../plans/2026-12-27-agentdev-030-verification-and-dispatch-plan.md)
- 行为变化：新增 0.3.0 新契约导出面与同 Runtime 接续协议，属于 BC-001、BC-002、BC-003 的局部实现/验证证据；不修改旧 AgentSession、FileSessionStore、WorkThread 运行路径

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
| `input.accepted` | `{ inputId }` | 追加待处理输入；同一 inputId 不得重复接纳；接续交接期间仍可接纳 |
| `input.consumed` | `{ inputId, sessionId, consumedByInputId? }` | 仅可在未冻结且 `sessionId` 等于当前 head 时消费待处理输入；旧 Session 或冻结期拒绝。可选 `consumedByInputId` 记录步边界注入时消费该输入的当前回合 primary input（非空、不能等于 `inputId`、必须指向已接纳输入；纳入 payloadSignature / 投影校验） |
| `succession.requested` | `{ successionId, candidateSessionId }` | 冻结旧 head 的新决策，记录候选身份，进入准备阶段；`successionId` 在 Thread 内一次性使用，已用 ID 新键重用（含不同候选）返回 `succession_id_conflict`；不改变 head、generation 或 Inbox |
| `session.successor.prepared` | `{ successionId, candidateSessionId }` | 仅匹配当前候选且处于准备阶段时进入 prepared；仍不改变 head |
| `session.successor.ready` | `{ successionId, candidateSessionId }` | 仅匹配当前候选时进入 ready；仍不改变 head |
| `thread.head.advanced` | `{ successionId, fromSessionId, toSessionId }` | 仅 ready 且身份/来源匹配时原子推进 head：旧 head 记入历史、候选清空、authority 转给新 head |
| `succession.failed` | `{ successionId, candidateSessionId, reason }` | 仅匹配当前候选时放弃候选并解除冻结；旧 head、历史与 Inbox 保持 |
| `thread.archived` | `{}` | 置 `archived = true`、清空未提交候选、收敛 `runtimeStatus = 'stopped'` 并撤权；之后只允许显式 `thread.unarchived` 或 `thread.deleted` |
| `thread.unarchived` | `{}` | 仅已归档且未删除的 Thread 可取消归档：置 `archived = false`，保持 `runtimeStatus = 'stopped'` 与当前 generation；无执行权，必须经 `runtime.recovered` 产生新代才恢复 |
| `thread.deleted` | `{}` | 仅已归档且未删除的 Thread 可审计软删：置 `deleted = true`、`archived = true`、`runtimeStatus = 'stopped'`；终态，之后拒绝一切追加事实且不可取消归档复活 |

`session.head.committed` 已从 0.3.0 事件契约移除：裸 head 事件不得绕过接续协议。任何 head 推进必须经过 `succession.requested` →（可选 `session.successor.prepared`）→ `session.successor.ready` → `thread.head.advanced`，旧 Session 只保留为历史，不能作为候选或消费方复活。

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
5. Thread 创建/归档/删除终态、`expectedPosition` 顺序与 `eventId` 唯一性；已删除 Thread 拒绝一切事实（`thread_deleted`）；已归档 Thread 只允许 `thread.unarchived` 或 `thread.deleted`（其余仍为 `thread_archived`）；
6. 与已提交前缀扫描共用同一套单次状态迁移/输入校验（pending 内部使用有序 `Set`），从已校验状态直接求出投影；不再在 commit 与 scan 各写一份输入校验或二次扫描候选前缀。

稳定拒绝原因：`missing_thread`、`thread_mismatch`、`thread_already_exists`、`out_of_order`、`idempotency_conflict`、`thread_archived`、`thread_not_archived`（未归档时取消归档或软删）、`thread_deleted`（删除终态后任意追加）、`invalid_event`、`input_conflict`、`input_not_pending`，以及接续协议新增：`succession_active`（已有活动候选，或冻结期消费输入）、`succession_id_conflict`（Thread 内已用过的 `successionId` 以新键重用，含不同候选）、`succession_not_active`（无活动候选）、`succession_mismatch`（attempt/候选/来源不匹配，含迟到失败）、`succession_phase_conflict`（准备/就绪阶段不允许的转换）、`succession_not_ready`（未就绪推进 head）、`session_not_authority`（非当前 head 消费输入）、`session_history_conflict`（候选为当前或历史 head）。非法 `kind`、`position` 与 `expectedPosition` 的诊断格式化不会因 BigInt、循环引用或抛错的 `toJSON` 自身抛异常；仍返回上述稳定拒绝原因。

`createInputReceipt(fact)` 完整校验 `threadId`、`eventId`、`idempotencyKey`、`cause`、`kind`、`payload.inputId` 与 `position`：要求 `position` 为正安全整数且 `>= 2`（排除 NaN、Infinity、小数、非数字与创建位置 1），缺失或非法字段统一抛 `ThreadOwnedValidationError('invalid_event')`；回执只证明字段来自该事实，不证明已落盘。

### Framework Control Projection

`FrameworkControlProjection` 字段：

- `threadId`：Thread 身份；
- `through`：已折叠的最后一个已提交位置，等于已提交事实数量；
- `headSessionId`：当前权威 head Session；接续冻结期间保持旧 head，归档后保留历史值；
- `authority`：未归档、未软删且未冻结且运行时 running 时为 `{ threadId, sessionId: headSessionId, generation }`，接续冻结、归档、软删或运行时停止后为 `null`；取消归档后仍为 `null` 直到 `runtime.recovered` 产生新 generation；
- `pendingInputIds`：按接纳顺序排列、尚未消费的输入 ID（内部以有序 `Set` 维护）；接续准备/就绪/提交或失败均不改变它；
- `archived`：当前是否处于归档态（出现 `thread.archived` 且之后没有 `thread.unarchived`）；
- `deleted`：是否出现终态 `thread.deleted`；为 `true` 时 `archived` 也为 `true`，且拒绝一切追加事实；
- `headFrozen`：接续进行中为 `true`，旧 head 的新决策（含消费输入）被冻结；
- `succession`：进行中的候选 `{ successionId, candidateSessionId, phase: 'preparing' | 'prepared' | 'ready' }`，无或已收口为 `null`；
- `historicalSessionIds`：已退位的旧 head 列表（按退位顺序），不得再作为候选或 head。

投影只由已提交事实前缀折叠得到；返回对象、`authority`、`succession`、`pendingInputIds` 与 `historicalSessionIds` 均冻结，不接受外部修改。`duplicate` 返回的 `fact` 同样是复制并冻结的规范化值快照，调用方前缀中的原对象与载荷不会被冻结。`rebuildFrameworkControlProjection(prefix)` 从零起点重建，前缀损坏时抛出 `ThreadOwnedValidationError`（含稳定 `reason`）。接续请求不创建 Runtime generation：`authority.generation` 在连续接续前后保持不变。

### 可重启事件存储与快照恢复（WO-02）

`openJsonlThreadStore({ rootDir })` 以 per-thread 目录保存不可变事实与可选投影快照（逻辑层通过 `ThreadStoreAdapter` 调用物理实现）：

```text
<rootDir>/
  storage-root.json           # 根格式代际标记（WO-09，详见下文；当前代际 6）
  threads/thread-<sha256(threadId)>/
    events.jsonl              # 仅追加 JSONL 日志；每行一条已提交事实，position 升序
    projection.json           # 投影快照缓存，不是事实
```

- **事实层与原子发布**：每行格式为 `JSON.stringify(fact) + "\n"`，无 header 行；`position` 必须从 1 连续递增。日志不存在时首次物化在写锁内写同目录临时文件并 `fsync`，再用 `fs.link` 不覆盖地原子发布到 `events.jsonl`（`EEXIST` 表示并发物化已有胜者）。文件已存在时在写锁内核对尾部 `position`，整行写入并 `fsync`；写入或同步失败时截断回追加前字节长度并 `fsync` 再抛错。跨进程写锁是内核持有的命名对象（Windows 命名管道 / Linux abstract Unix socket，无过期、进程退出自动释放，读者不参与），只覆盖单次 append 临界区。末尾没有换行符的残片视为未提交的 torn tail：读取时忽略，写路径取得锁后先截断再追加。完整行中的非法 JSON、字段非法、缺号、跨线程等按 `corrupted_ledger` 拒绝。
- **请求快照**：`commit(request)` 在任何 `await` 之前同步捕获一次请求值（`threadId`、`expectedPosition`、`idempotencyKey`、`eventId`、`cause`、`kind` 与 payload 浅拷贝，不冻结调用方）。目录布局、契约判定、并发失败后的重判都只使用这一快照；调用方随后修改原对象、替换/修改 payload 或改 `threadId` 不影响本次调用，也不会把 B 线程事实写进 A 账本。
- **提交与判定**：`commit` 先读取并完整校验已提交事实前缀，再调用 WO-01 `commitThreadEvent`；`duplicate` / 拒绝不写入任何事实。投影快照不参与判定。并发同位置竞争由 Adapter 的跨进程写锁串行化：锁内核对日志尾位置，目标位置被占用或不衔接则返回 `false`，逻辑层重新读取前缀并用同一请求快照再次判定（可能得到 `duplicate`、`out_of_order`、冲突或其它拒绝）；唯一胜者写入并 `fsync`。
- **快照格式与有效性**：`projection.json` 保存 `formatVersion: 5`（2026-12-29 追加 `deleted` 与归档/软删状态校验；历史 v4 及更早快照按失效回退）、`threadId`、`through`、`prefixDigest`（前 `through` 个事实规范 JSON 字节的长度前缀 SHA-256）、折叠状态字段（`headSessionId`、`generation`、`runtimeStatus`、`archived`、`deleted`、`succession`（`null` 或 `{ successionId, candidateSessionId, phase }`）、有序 `usedSuccessionIds`、有序 `historicalSessionIds`、有序 `pendingInputIds`、`acceptedInputIds`、`eventIds`、`idempotencyKeys`）与 `digest`（上述字段的规范数组 SHA-256）。读取时先校验结构/类型/唯一性/数量、候选与 head/历史/归档/软删/已用 ID 约束（活动候选的 `successionId` 必须已在 `usedSuccessionIds` 中，`deleted` 必须伴随 `archived`）、`digest`、`through <= 已提交事实数` 与 `prefixDigest`；随后**独立**用权威事实前缀重新折叠，逐字段对照快照状态（含 succession、已用 `successionId` 集合、历史顺序、pending 顺序与各集合内容）。只有全部吻合才执行“快照 + 尾部重放”；否则快照判为失效/缺失，从零重建并尽力修复缓存（`formatVersion` 不为 5 的旧快照同样按失效回退）。因此摘要自洽但状态错写的缓存不会成为第二真相。提交路径从不读取快照，缓存写入失败也不影响已提交结果。工具三态读取面不进入快照缓存，始终从已提交前缀重建（见 [Runtime 恢复与工具三态契约](agentdev-030-runtime-tool-contract.md)）。
- **损坏账本**：已换行完整行中的非法 JSON、存储记录或 payload 多余/缺失字段、缺号/越序、跨线程、重复幂等键/事件 ID、非法输入迁移等都会抛出 `ThreadOwnedStoreError`（`code = 'corrupted_ledger'`，可带稳定 `reason`），不会静默截断、跳过或让快照掩盖损坏。末尾没有换行符的残片按 torn tail 处理而不是损坏。读取不存在的 Thread 的投影与 WO-01 一致抛 `ThreadOwnedValidationError('missing_thread')`；`readCommittedPrefix` 对无事实 Thread 返回空数组。
- **隔离与重启**：Thread 目录名使用 `threadId` 的 SHA-256，日志内事实仍校验 `threadId` 归属；不同 Thread 的同位置、同 `eventId`、同 `idempotencyKey` 互不影响。新实例只从已提交 JSONL 日志恢复，不依赖旧进程内存或旧 JSON index。

**进阶代价与可信边界**（WO-02 / WO-16 明确取舍）：

- **每 Thread 一个 JSONL 日志 + 内核写锁（采用 DeepSeek Harness `session-persistence-jsonl` 做法）**：文件数不再随事实数增长；跨进程同位置唯一胜者由每 Thread 内核写锁串行化，锁无过期、持有进程崩溃由内核立即释放。读者不加锁，可能读到正在追加的半行，按 torn tail 忽略。追加临界区需要读取日志核对尾位置，读取与提交仍是 O(N)。无压缩、无格式迁移链、无批处理/显式 flush 屏障；日志不自动清理。当前仅支持 Windows 与 Linux 的锁实现，其他平台写入显式失败而不退化为残留锁文件。
- **快照独立校验的代价**：每次读取（即使命中快照）都会解析并折叠前缀事实来核对快照状态；WO-02 优先保证“快照不成为第二真相”，不承诺快照带来的读取加速。若未来需要无重放加速，必须先决定受信任检查点或签名机制，不能削弱当前校验。
- **存储可信边界**：事件文件本身没有签名；若攻击者能同时改写事实文件并把整段历史改成另一段语义合法历史，或同时伪造与事实一致的全部校验值，本切片无法区分（属于存储完整性/认证范围，未在 WO-02 决策）。当前校验覆盖缓存篡改、滞后、损坏、自洽但状态错误、跨线程内容，以及事件账本的结构与契约损坏。删除最高位置事实文件且未产生缺号时，账本会表现为一段更短的有效历史；要检测尾删需要另行裁决受信任的账本清单/指针，快照不作为该权威。

### 存储根格式代际与初始化/拒绝边界（WO-09）

`ThreadEventStore` 在存储根放置一个最小格式标记，只表达 Thread-Owned 存储目录/文件布局与事实词表代际，不与快照 `formatVersion: 5`、Runtime generation、Feature state version、Composition revision 或 package/API 版本合并：

```text
<rootDir>/
  storage-root.json           # 根级格式标记，不进入任何 Thread 目录
  threads/thread-<sha256(threadId)>/...
```

- **标记契约**：`storage-root.json` 内容为严格单字段 JSON `{"formatGeneration":6}`；`formatGeneration` 必须是正安全整数，且当前仅接受 `6`（`THREAD_STORE_ROOT_FORMAT_GENERATION`；WO-16 为 JSONL 布局，2026-12-29 增补归档/取消归档/软删事实词表）。多余/缺失字段、非法 JSON、类型错误、零/负数/小数均为非法标记。标记文件名与代际由 `THREAD_STORE_ROOT_MARKER_FILE` / `THREAD_STORE_ROOT_FORMAT_GENERATION` 导出。
- **首次打开与幂等初始化**：`commit`、`readCommittedPrefix`、`recoverProjection` 及其派生的所有读写入口在访问数据前先确保根格式。`rootDir` 不存在、存在但为空，或仅含进行中的标记临时文件（`.storage-root.json.<pid>-<uuid>.tmp`）时视为空根：创建根目录，把标记完整内容写入根目录内唯一临时文件并 `sync`，再用原子硬链接发布到 `storage-root.json`。初始化只创建根标记，不创建 Thread 目录、不写事件事实。已有当前代际标记直接通过，不重复写入。
- **并发初始化**：原子硬链接保证同一根至多一个发布胜者；`EEXIST` 的实例不覆盖标记，而是重新读取最终标记并按代际判定。若检查空目录期间另一实例已发布标记或已开始写数据，同样重新读取最终标记；标记已为当前代际则通过，否则按未知代际/非法标记/无标记非空根拒绝。
- **正常读写不回归**：当前代际根的提交、重启恢复、投影快照/重建与 Thread 隔离行为不变；加入根标记不改变事件账本、快照或投影结果。
- **显式拒绝（稳定错误码）**：`ThreadOwnedStoreError.code` 新增：
  - `unsupported_storage_generation`：标记结构合法但代际不是 `6`（如旧代际 `5` 或 `99`）；
  - `invalid_storage_marker`：标记 JSON 非法、字段多余/缺失、类型或取值范围非法、或标记路径不是普通文件；
  - `unversioned_storage_root`：无标记但存储根已含数据或其它非标记条目（包括已初始化过的 Thread 数据、任意外部文件）；不允许通过删除标记把已有数据静默当作当前格式；
  - `storage_root_io_error`：根目录/标记读取或初始化 IO 失败（如根路径为普通文件、目录不可访问）。
- **拒绝路径副作用边界**：所有拒绝都在读取/写入任何 Thread 事件与快照之前发生；不删除、不迁移、不重写、不补写标记或任何事件/快照，也不伪造 Thread 事实。初始化/标记读取异常同样直接失败，不创建 Thread 或事件。
- **不做迁移**：本轮不实现旧格式迁移。未来出现真实旧根时须另立定向迁移工单；不得把当前拒绝逻辑改成静默猜测或自动“修复”。

### Session succession 原子协议与重开收口（WO-03）

- **候选身份与阶段**：`succession.requested` 记录 `successionId` 与 `candidateSessionId`，投影进入 `preparing` 且 `headFrozen = true`、`authority = null`；旧 head 仍是 `headSessionId`。`session.successor.prepared` 与 `session.successor.ready` 都必须匹配当前 attempt 与候选身份；`ready` 允许直接来自 `preparing` 或经过 `prepared`。
- **一次尝试唯一 ID**：`successionId` 在 Thread 内一次性使用：`succession.requested` 提交时记录到折叠状态与快照的 `usedSuccessionIds`，失败、提交、归档或重开收口后都不移除。因此 `requested(r,s1) → failed(r,s1)` 之后，用新幂等键 `requested(r,s1)` 或 `requested(r,s2)` 都返回 `succession_id_conflict`，迟到 `ready/advance/failed(r,...)` 也不能复活旧尝试；若另有新活动尝试，迟到回执返回 `succession_not_active` 或 `succession_mismatch`。同一尝试的原请求用同一幂等键重放仍走幂等路径返回 `duplicate`（即使尝试已结束或已有新活动尝试），同键不同内容仍返回 `idempotency_conflict`；失败候选只能用新的 `successionId` 重试。
- **提交边界**：唯一改变 head 的事实是 `thread.head.advanced`，且要求活动 attempt 处于 `ready`、`successionId`/`fromSessionId`/`toSessionId` 完全匹配。提交成功后旧 head 进入 `historicalSessionIds`，候选清空，authority 切到新 head，Inbox 保持不变；旧 Session 之后只能只读回查，不能消费输入或复活为候选/head。提交不修改 `generation`。
- **失败与迟到事实**：`succession.failed` 仅能收口匹配当前 attempt 的活动候选，保留旧 head、历史与 Inbox；无活动候选返回 `succession_not_active`，身份不匹配返回 `succession_mismatch`。因此提交前失败不污染旧 head，提交后的迟到失败或前一 attempt 的迟到失败不能影响当前/后次尝试；重复提交走幂等键返回 `duplicate`，不追加第二份历史。
- **冻结与输入守恒**：请求后至提交/失败/归档前，旧 head 的新决策被冻结：`input.consumed` 返回 `succession_active`；`input.accepted` 仍可继续接纳到同一 Thread Inbox，所有接续事实都不改动待处理集合。未收口候选不构成权威 head，快照与重放只把它投影为候选状态。
- **重开收口**：`planSuccessionSettlementAfterReopen(prefix, options)` 纯函数规划收口；`settleSuccessionAfterReopen(prefix, options)` 纯函数执行；`ThreadEventStore.settleSuccessionAfterReopen(threadId, options)` 在真实账本上读取已提交前缀并对活动候选追加匹配身份的 `succession.failed`（默认原因 `reopened`），无遗留候选时返回 `{ status: 'no_pending_succession', projection }`。可通过 `successionId` 固定期望 attempt；与当前活动候选不一致时返回 `succession_mismatch`，不污染后次尝试。提交前崩溃遗留的候选因此回到旧 head 并可继续消费原 Inbox；`thread.head.advanced` 已发布的崩溃重开后无遗留候选。

### 公共导出（最小面）

`packages/core/src/index.ts` 新增导出：

- WO-01 值：`commitThreadEvent`、`validateCommittedPrefix`、`rebuildFrameworkControlProjection`、`createInputReceipt`、`ThreadOwnedValidationError`；
- WO-01 类型：`ThreadId`、`SessionId`、`Thread`、`Session`、`RuntimeGeneration`、`Authority`、`InputReceipt`、`EventEnvelope`、`ThreadEventKind`、`ThreadEventPayloads`、`ThreadEventCommitRequest`、`ThreadEventCommitResult`、`ThreadEventRejection`、`ThreadEventRejectionReason`、`FrameworkControlProjection`、`CommittedPrefixValidation` 与各 payload 类型；
- WO-02 值：`ThreadEventStore`、`ThreadOwnedStoreError`、`JsonlThreadStoreAdapter`、`openJsonlThreadStore`；
- WO-02 类型：`ThreadStoreAdapter`、`ThreadEventStoreOptions`、`JsonlThreadStoreAdapterOptions`、`OpenJsonlThreadStoreOptions`、`ThreadEventCommitPhase`、`ThreadEventCommitBarrierContext`、`ThreadOwnedStoreErrorCode`、`ThreadProjectionRecovery`、`ThreadProjectionRecoverySource`、`ThreadProjectionSnapshotStatus`；
- WO-09 值：`THREAD_STORE_ROOT_MARKER_FILE`、`THREAD_STORE_ROOT_FORMAT_GENERATION`；`ThreadOwnedStoreErrorCode` 增加 `invalid_storage_marker`、`unsupported_storage_generation`、`unversioned_storage_root`、`storage_root_io_error`；
- WO-03 值：`planSuccessionSettlementAfterReopen`、`settleSuccessionAfterReopen`；
- WO-03 类型：`SuccessionPhase`、`SuccessionProjection`、`SuccessionRequestedPayload`、`SessionSuccessorPreparedPayload`、`SessionSuccessorReadyPayload`、`ThreadHeadAdvancedPayload`、`SuccessionFailedPayload`、`SuccessionReopenSettlement`、`SuccessionReopenSettlementOptions`、`SuccessionReopenSettlementPlan`；
- 2026-12-29 生命周期增补类型：`ThreadUnarchivedPayload`、`ThreadDeletedPayload`（`FrameworkControlProjection.deleted` 与拒绝原因 `thread_not_archived` / `thread_deleted` 同步公开）。

WO-02 的 `ThreadEventStore` 方法：`commit(request)`、`readCommittedPrefix(threadId)`、`readFactsAfter(threadId, cursor)`、`readProjection(threadId)`、`recoverProjection(threadId)`（返回投影与 `source: 'snapshot-tail' | 'rebuild'`、`snapshotStatus: 'hit' | 'missing' | 'invalid'`、`snapshotThrough`）；WO-03 追加 `settleSuccessionAfterReopen(threadId, options)`。物理布局只出现在 Adapter 内（当前唯一生产实现为 `JsonlThreadStoreAdapter`，装配入口 `openJsonlThreadStore({ rootDir, commitBarrier? })`），逻辑层不依赖布局。`commitBarrier` 选项是确定性提交阶段观测/故障注入点（`before-publish` / `after-publish` / `after-projection`），默认无操作；回调抛错会传播，但已发布事实不回滚。

未把旧运行路径改成消费该契约，也没有新增依赖或其他包改动。

## 2. 设计边界与未决语义

### WO-01 / WO-02 / WO-03 明确不做

- WO-04 Runtime crash/recover 新 generation 事件、authority fence 与工具三态已由 [Runtime 恢复与工具三态契约](agentdev-030-runtime-tool-contract.md) 单独承接，不在本文范围；
- 不做 WO-05 FeatureStateVersion / CompositionRevision 与 WO-06 Binding / branch；
- 不实现 V0 草案中 `versionRefs`、`bindingRefs`、`decisions`、`externalEffectCounts` 等后续投影字段；
- 不改旧 `AgentSession`、`FileSessionStore`、`WorkThread` 或它们的数据格式，也不把这些旧存储升级成新事实账本；
- WO-02 不做账本压缩、临时文件自动清理、列线程/删除线程 API、跨主机/网络文件系统原子性保证或断电级目录同步；假定本地 POSIX / NTFS 同卷支持原子 `link` 与 `rename`；
- WO-02 的 `commitBarrier` 仅用于确定性观测与故障注入，不作为业务事实或持久化状态；
- WO-03 不实现候选上下文/模型/工具/Feature 状态的构造与校验策略，也不把 SourceView、接续说明或 ContextBlock 关系纳入事件 payload；这些留给后续工单/策略层。
- WO-03 不自动在读取/恢复路径上替调用方收口候选：`recoverProjection` 只投影未收口状态，调用方需显式调用 `settleSuccessionAfterReopen` 或在验证后继续提交；不把未验证候选自动提升为 head。
- WO-03 不新增 Runtime generation 事件，也不验证 Runtime 生命周期；`thread.created.generation` 在接续前后保持不变由投影与测试保证。

### 归档、取消归档、审计软删与失败接续（2026-12-29 增补）

- **归档即收敛**：`thread.archived` 除清空未提交候选、置 `archived = true` 外，还把运行载体收敛为 `runtimeStatus = 'stopped'`；归档后只允许追加 `thread.unarchived` 或 `thread.deleted`，其余事实继续以 `thread_archived` 拒绝。
- **取消归档无执行权**：`thread.unarchived` 只清除归档标记，保持 `runtimeStatus = 'stopped'` 与原 generation，不恢复 authority；旧 generation 不能凭取消归档复活，必须经 `runtime.recovered` 产生新 generation 才能继续消费输入、接续或执行工具。未归档时提交 `thread.unarchived` 返回 `thread_not_archived`。
- **删除不可复活**：`thread.deleted` 是可审计的软删终态事实（事实仍在账本中，物理回收另行离线清理），只在已归档且未删除状态可提交；投影 `deleted = true` 且保留 `archived = true`、head 与 Inbox 供只读追溯。删除后一切追加事实（含 `thread.unarchived`、`runtime.recovered`、新 `thread.deleted`）返回 `thread_deleted`；原删除请求以同幂等键重放仍返回 `duplicate` 而不追加事实。未归档时提交 `thread.deleted` 返回 `thread_not_archived`。
- **失败接续可安全重新申请**：`succession.failed` 只放弃当前匹配候选并解除冻结，保留旧 head、历史与完整待处理输入；已使用的 `successionId` 保持一次性（新键重用返回 `succession_id_conflict`），同一候选身份可以新 `successionId` 重新申请。任一输入只能由 `input.consumed` 从未决集合移除一次，失败重试与旧 head 恢复执行都不会重复消费同一输入。
- **运行面拒绝**：`ThreadRuntime`、`ThreadHost`、`ThreadBindings` 与 `ThreadFeatureComposition` 对 `deleted` 投影优先返回 `thread_deleted`，对 `archived` 返回 `thread_archived`；软删 Thread 不启动 runtime、不接受输入或工具写入。

### WO-01 / WO-02 / WO-03 的最小选择与未决语义

- **归档与未收口候选**：`thread.archived` 保留 head 与待处理输入，清空未提交候选并置 `authority = null`，之后不得追加事实（包括 `succession.failed`）。归档后待处理输入是否应转移、清空或只读展示，留给后续工单/裁决；若改变必须更新本文与实现前先走文档决策。
- **head 事实语义**：`session.head.committed` 已移除；head 只能通过 `succession.requested`/`ready`/`thread.head.advanced` 协议推进。历史 head 通过 `historicalSessionIds` 暴露并禁止复活；候选 Session 可以在新 `successionId` 下重试，但不能等于当前或历史 head；`successionId` 本身在 Thread 内不可重用（含不同候选）。
- **准备阶段**：`session.successor.prepared` 是可选的显式中间状态；`ready` 允许从 `preparing` 或 `prepared` 进入，要求与 TLA `ThreadSuccession` 的 `Begin → Ready → Commit` 状态序列保持一致；`prepared` 仍不等于可提交，只有 `ready` 才允许 `thread.head.advanced`。
- **RuntimeGeneration 事件**：WO-03 只在 `thread.created` 记录初始 generation；恢复换代的事实形状、authority 撤销/重授与 fence 规则在 [WO-04 契约](agentdev-030-runtime-tool-contract.md) 中定义。
- **幂等键作用域**：当前按 Thread 作用域唯一，独立 Thread 复用同一 key/eventId 互不影响；若宿主需要全局幂等键，必须先裁决再改契约。
- **幂等内容**：当前比较 `kind + cause + 规范化 payload`，不包含 `expectedPosition` 与 `eventId`。这保证重试在后续提交或归档后仍被识别为 duplicate；若未来需要把 eventId 纳入幂等身份，必须修订契约。重复提交 `thread.head.advanced` 返回 duplicate，不重复写历史。
- **输入身份与消费归属**：`input.accepted` 的 `inputId` 在 Thread 内一次性使用（pending 或 consumed 后都不得再次接纳），重复接纳返回 `input_conflict`；`input.consumed` 必须声明 `sessionId` 且等于当前 head 且在非冻结期执行，旧 Session 消费返回 `session_not_authority`。`input.consumed` 可选带 `consumedByInputId`：必须是非空字符串、不等于自身 `inputId`、且指向已接纳输入；用于标记步边界注入时「被哪个 primary input 消费」（框架 BC-015，`be18e81`）。
- **失败原因文本与重试**：`succession.failed.reason` 为诊断值，不参与状态判定；失败候选不进入历史，可在新 `successionId` 下重试，旧 `successionId` 已耗尽不可重用。`settleSuccessionAfterReopen` 支持固定 `successionId` 防止旧收口影响后次尝试，收口本身也不释放 ID。

## 3. 验证证据与未覆盖边界

### 已运行命令（2026-12-27，WO-03 完成后）

| 命令 | 结果 |
|---|---|
| `npm test -w @agentdevjs/core -- test/thread-owned` | 通过：8 个测试文件、42 项测试（36 固定 + 6 fast-check 性质测试），0 失败 |
| `npm run typecheck -w @agentdevjs/core` | 通过：`tsc --noEmit` 退出码 0 |
| `npm run build -w @agentdevjs/core` | 通过：tsup ESM 与 DTS 构建成功，退出码 0 |
| `git diff --check` | 通过：退出码 0（无空白错误） |
| `npx tsc --noEmit --strict --target ES2022 --module ESNext --moduleResolution bundler --esModuleInterop --skipLibCheck --types vitest/globals,node packages/core/test/thread-owned/*.ts packages/core/test/thread-owned/fixtures/*.ts packages/core/src/core/thread-owned/*.ts` | 通过：退出码 0 |

说明：仓库现有 `packages/core/tsconfig.test.json` 将 `test/**/*` 纳入但继承 `rootDir: ./src`，直接运行会产生既有 `TS6059` 配置错误，与本工单无关；因此测试文件类型另行用上述直接 tsc 命令核对（不修改既有配置）。测试运行器与 fast-check 来自现有依赖；子进程替身使用既有 `tsx` devDependency 经 Node `--import`/`--loader` 加载，不新增依赖。既有 WO-01/WO-02 测试已适配 succession 事件协议（`session.head.committed` 移除、`input.consumed` 声明 `sessionId`、投影新增字段）与 WO-04 快照 formatVersion 4（追加 `runtimeStatus`，见 [Runtime 恢复与工具三态契约](agentdev-030-runtime-tool-contract.md)），覆盖保持不变。

#### 已运行命令（2026-12-28，WO-09 完成后）

| 命令 | 结果 |
|---|---|
| `npm test -w @agentdevjs/core -- test/thread-owned/store-root-format.test.ts` | 通过：新增 10 项（9 固定 + 1 条 fast-check 生成历史性质），0 失败 |
| `npm run test:thread-owned:controlled` | 通过：22 个测试文件、104 项测试，0 失败 |
| `npm test -w @agentdevjs/core -- test/official-host.test.ts test/official-packages-lifecycle.property.test.ts` | 通过：2 个测试文件、19 项测试，0 失败（确认既有 store 调用方不回归） |
| `npm run typecheck -w @agentdevjs/core` | 通过：`tsc --noEmit` 退出码 0 |
| `npm run build -w @agentdevjs/core` | 通过：tsup ESM 与 DTS 构建成功，退出码 0 |
| `git diff --check` | 通过：退出码 0 |
| `npx tsc --noEmit --strict --target ES2022 --module ESNext --moduleResolution bundler --esModuleInterop --skipLibCheck --types vitest/globals,node packages/core/test/thread-owned/store-root-format.test.ts packages/core/test/thread-owned/store-properties.test.ts packages/core/src/core/thread-owned/store.ts` | 通过：退出码 0 |

说明：Windows 上默认并行 `npm test -w @agentdevjs/core -- test/thread-owned` 会出现既有 5s 超时（多 worker 同时 fsync 造成磁盘争用，含 fast-check 用例）；仓库既有受控并发入口 `npm run test:thread-owned:controlled` 不降低覆盖或超时，全量 104 项通过。为此 `store-properties.test.ts` 在模拟提交前缓存损坏/伪造前先经公共读取入口初始化根标记，其余测试覆盖不变。

#### 已运行命令（2026-12-29，生命周期增补后）

| 命令 | 结果 |
|---|---|
| `THREAD_OWNED_MAX_WORKERS=4 npm run test:thread-owned:controlled` | 通过：45 个测试文件、225 项测试，0 失败（含新增 `thread-lifecycle-contract.test.ts` 4 项；保留工作树常驻 Host 的新测试） |
| `npm run typecheck` | 通过：core / llm / viewer / mcp `tsc --noEmit` 退出码 0 |
| `npm run build` | 通过：全部 workspace 构建退出码 0 |
| `node specs/tla/check.mjs --controls` | 通过：7 个模型 + 20 条故障对照全部 OK，退出码 0；新基线 `ThreadSuccession 26ffb77c3475`、`RuntimeRecovery 310f9597fea6`、`EventProjection feadea9e12a1`，新增对照 `NoDoubleConsume 78935bbb6c24`、`ArchivedBoundary fe65b2238ab8`、`DeleteTerminal 6b90d3f4fef4` |
| `git diff --check` | 通过：退出码 0 |

### 测试资产与判据

- `packages/core/test/thread-owned/helpers.ts`
  - 请求构造器与**独立投影判据** `oracleProjection`：只扫描事实求最后 head、历史 head、进行中候选、接纳/消费差集与归档事实，不调用生产实现；
  - `runValidHistory`：按可达状态顺序提交合法历史（`head` 动作展开为完整接续序列），每一步对比 `oracleProjection`、`rebuildFrameworkControlProjection`、`validateCommittedPrefix` 与提交结果投影，并检查前缀未被修改。
- `packages/core/test/thread-owned/thread-lifecycle-contract.test.ts`（2026-12-29 新增 4 项固定）：归档后仅允许显式取消归档或软删；取消归档保持 stopped 与原 generation、旧代消费与旧代 fence 拒绝、`runtime.recovered` 新代才恢复 authority；归档→取消归档→新代→再归档→软删跨重启与快照命中/重建一致，软删后投影 `deleted = true` 且一切追加与恢复被拒绝（原删除请求同键重放仍 duplicate）；自洽但 `deleted` 无 `archived` 的快照失效回退；失败接续后旧 head 恢复执行权、新 `successionId` 重试同一候选成功、同一输入只消费一次且迟到/重复消费拒绝。
- `packages/core/test/thread-owned/event-contract.test.ts`（WO-01 12 项固定）：覆盖最小生命周期、Receipt 完整字段与位置范围校验（NaN/Infinity/小数/位置 1 等）、缺 Thread/缺创建事实、越序拒绝、重复幂等键不制造第二份事实且旧位置重试有效、duplicate 事实复制冻结而调用方可变前缀不被冻结、同键不同内容冲突、跨线程拒绝与 per-thread key 作用域、输入迁移与归档边界、顺序敏感 head 与逆序回放拒绝、非法 kind/position 的 BigInt 与循环对象诊断不抛错、投影冻结与伪造投影/可变 payload 隔离；其中 head 顺序覆盖改为完整 succession 协议序列。
- `packages/core/test/thread-owned/projection-properties.test.ts`（WO-01 3 条 fast-check）：可达命令序列（`numRuns: 150`，提交投影/重建/独立判据一致、重复重放不追加、冲突不改前缀、分支到达计数）；拒绝性质（`numRuns: 100`）；篡改隔离性质（`numRuns: 120`）。
- `packages/core/test/thread-owned/store-contract.test.ts`（WO-02 9 项固定）：跨实例持久化与重启、duplicate/冲突/越序/归档、跨 Thread 同键同位置隔离与 A 损坏不影响 B、顺序敏感 head 的滞后快照 + 尾部重放、缺失/损坏/摘要篡改/跨线程/越界/缺字段/多字段快照失效回退与修复、伪造快照不能授权写入（含 ghost input 与伪造 through）、损坏账本显式失败（截断 JSON/缺号/越序/重复键/跨线程/多余字段/意外文件/有效快照下损坏前缀与尾部）、首个 `await` 前请求值快照含 payload 且不冻结调用方、await 期间与并发重判仍用同一快照、**摘要自洽但状态错误（head/generation/succession/已用 successionId/历史 head/pending/集合/归档/事件 ID/挂起顺序）的快照必须回退**、非法 rootDir。
- `packages/core/test/thread-owned/store-properties.test.ts`（WO-02 1 条 fast-check，`numRuns: 25`）：由 `runValidHistory` 生成可达合法命令，驱动真实 store 的追加、重复重试、重启新实例、提交前/后缓存删除/损坏/伪造/滞后、屏障抛错模拟的已提交未投影窗口，并逐步与 `oracleProjection`、零起点重建及磁盘事实文件清单差分；实际到达计数器要求提交、duplicate、崩溃恢复、快照命中、快照缺失重建、快照失效重建与滞后快照重放均 > 0。
- `packages/core/test/thread-owned/store-process.test.ts`（WO-02 5 项固定，真实子进程）：`fixtures/commit-worker.ts` 使用父子进程控制行屏障，不使用 sleep 猜时序；覆盖提交前终止（无可见事实，丢弃缓存重试提交一次）、已提交未更新投影终止（滞后快照 + 尾部恢复一致，重放 duplicate，损坏/丢弃缓存重放仍只一份事实）、投影完成未回执终止（快照命中、重放 duplicate、丢弃缓存仍不二次追加）、3 个真实进程同位置竞争（仅一胜者，败者 `out_of_order`）、2 个真实进程相同请求竞争（一 committed 一 duplicate，账本仅一份事实）。
- `packages/core/test/thread-owned/succession-contract.test.ts`（WO-03 7 项固定）：冻结旧 head、交接期间接纳输入、准备/就绪与显式 `prepared`、未就绪提交拒绝、身份/来源不匹配拒绝、提交后旧 Session 只读与新 head 消费、历史 head 不可复活、裸 `session.head.committed` 拒绝、失败隔离与重试、迟到失败/提交后失败/重复提交、重开收口（纯函数与 store、缓存丢弃重建、旧 attempt 收口拒绝）、连续两次接续单 head 与 generation 不变、磁盘快照与零起点重建一致、归档与活动接续边界；**新增** `successionId` 一次性唯一回归（复现 `create → requested(r,s1) → failed(r,s1) → 新键 requested(r,s1) → 迟到 ready(r,s1)` 探针，覆盖不同候选重用、提交后重用、原请求 duplicate 与同键冲突、迟到回执、重开/滞后 v3 快照尾部/收口后不可重用/丢弃快照重建）。
- `packages/core/test/thread-owned/succession-properties.test.ts`（WO-03 2 条 fast-check）：
  - 独立参考状态机（`numRuns: 120`，每条用例含生成的可达覆盖序列 + 12–22 步随机命令）：逐步自算期望状态与拒绝原因，对照生产提交结果、投影、零起点重建、前缀不变；覆盖并统计请求/准备/就绪/提交/失败/接纳/消费、冻结期消费拒绝、旧 Session 消费拒绝、未就绪提交拒绝、历史候选拒绝、迟到失败拒绝、**已用 `successionId` 新键重用拒绝**与连续两次提交均实际到达。
  - 真实账本/快照/重启/重开收口（`numRuns: 8`，每条用例含生成的两次连续成功接续、输入守恒、旧 Session 消费拒绝、未收口候选重开收口、重复提交、已用 ID 重用拒绝与快照失效回退前置，加随机交错尾部）：同时对照独立参考、`oracleProjection`、零起点重建与磁盘事实清单；断言提交、连续接续、duplicate、收口失败、重启、快照命中与失效重建均 > 0。
- `packages/core/test/thread-owned/succession-process.test.ts`（WO-03 3 项固定，真实子进程；`fixtures/succession-worker.ts` 父子控制行屏障，不使用 sleep）：`thread.head.advanced` 发布前终止（旧 head 保持、遗留候选可由重开收口、交接输入守恒、迟到推进被拒绝、重开收口后旧 `successionId` 重用拒绝而新 ID 可重试）、发布后投影前终止（新 head 持久生效、滞后快照尾部恢复、重开收口为 no-op、旧 Session 消费拒绝）、3 个真实进程同位置竞争提交 `thread.head.advanced`（唯一胜者，败者 `out_of_order`，单一 head）。
- `packages/core/test/thread-owned/store-root-format.test.ts`（WO-09 9 项固定 + 1 条 fast-check，生成历史 `numRuns: 8`）：新空根/不存在根初始化并可重开且不创建 Thread 目录或事件、无标记空根初始化、两实例并发初始化只留一个合法标记且无临时文件残留、当前代际提交/重启/投影恢复/Thread 隔离、未知代际（2/99）拒绝且事件/快照/标记字节不变、非法标记（坏 JSON、非对象、缺字段、多余字段、重复字段、错误类型、0/负数/小数）拒绝且内容不变、无标记已有 Thread 数据或外部条目拒绝且不补写标记、根路径为文件或标记路径为目录时不伪造 Thread 事实、生成合法事件历史在移除并重新加入根标记前后投影一致。

### 未验证项（不得据此标记性质 verified）

- INV-002、INV-003、INV-009 仍保持 `confirmed`：WO-03 已提供 Core 事件契约、真实账本、快照/重放、独立 fast-check、固定回归、竞争唯一胜者与真实子进程屏障崩溃的局部实现证据，可用于 V6 场景 1、2 的 Core 侧部分；但未执行 WO-08 的长链路复验，且工具执行、外部结果与 Binding 尚不在本工单范围。
- INV-005、INV-006、INV-007、INV-010 仍保持 `confirmed`：WO-02/03 的本地存储、进程重启、快照命中/滞后/失效回退、子进程崩溃与同位置并发证据可继续使用；WO-04 已追加恢复 generation / authority fence / 工具三态局部实现证据（见 [WO-04 契约](agentdev-030-runtime-tool-contract.md)），仍未覆盖 WO-06 的 Binding、branch，跨主机存储或真实断电。
- 未在本工单复跑 TLA+/TLC；模型矩阵结果仍只是 V0 设计证据。实现状态映射说明：TLA `Begin` 对应 `succession.requested`（`preparing`），`Ready` 对应 `session.successor.ready`（`ready`），`Abort` 对应 `succession.failed`，`Commit` 对应 `thread.head.advanced`；`session.successor.prepared` 是可选中间状态，不引入额外可提交阶段。
- 未做官方运行包接入、旧数据边界审计或真实断电/网络文件系统测试；`formatVersion` 不为 5 的旧快照按失效回退，不作为兼容输入。
- fast-check 未固定 seed；失败时按 fast-check 输出保留 seed、path 与最小命令序列；当前成功运行只证明生成域内行为。成功运行中的确定性到达分支不能外推为随机域之外的保证。
- 未覆盖边界：最高位置事实文件被删除且无缺号时退化为更短有效历史；`tmp/` 孤儿不自动清理；快照独立校验带来前缀重放成本，不保证加速；事件文件无签名，整段存储被一致性重写不在本工单可信边界内；不自动在读取路径收口候选、不实现候选上下文/模型/工具/Feature 状态构造与校验；`sessionId` 与 `successionId` 是调用方声明的身份/持有者约束，不是密码学认证。Runtime generation 事件、authority fence 与工具三态的实现证据与剩余边界见 [WO-04 契约](agentdev-030-runtime-tool-contract.md)，真实宿主认证与租约仍不在本切片范围。
