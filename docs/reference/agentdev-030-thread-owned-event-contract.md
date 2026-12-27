# AgentDev 0.3.0 Thread-Owned 事件契约（WO-01）

- 日期：2026-12-27
- 状态：WO-01 最小事件契约已实现并带独立判据与性质测试；不把任何性质卡片标记为 `verified`
- 范围：`packages/core/src/core/thread-owned/`、`packages/core/test/thread-owned/`、`packages/core/src/index.ts` 最小导出
- 依据：本仓库 ADR-0002；[WO-01](../dispatch/agentdev-030-work-order-bundle.md)；INV-001、003、005、006、007；[验证计划 V0](../plans/2026-12-27-agentdev-030-verification-and-dispatch-plan.md) 测试对象草案
- 行为变化：仅新增 0.3.0 新契约导出面，属于 BC-001 的局部导出/类型证据；不修改旧 AgentSession、FileSessionStore、WorkThread 运行路径

## 1. 接口与所有权边界

所有类型与纯函数位于 `packages/core/src/core/thread-owned/`，不依赖旧 `AgentSession`、`FileSessionStore`、`WorkThread` 或任何持久化存储。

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

### 公共导出（最小面）

`packages/core/src/index.ts` 新增导出：

- 值：`commitThreadEvent`、`validateCommittedPrefix`、`rebuildFrameworkControlProjection`、`createInputReceipt`、`ThreadOwnedValidationError`；
- 类型：`ThreadId`、`SessionId`、`Thread`、`Session`、`RuntimeGeneration`、`Authority`、`InputReceipt`、`EventEnvelope`、`ThreadEventKind`、`ThreadEventPayloads`、`ThreadEventCommitRequest`、`ThreadEventCommitResult`、`ThreadEventRejection`、`ThreadEventRejectionReason`、`FrameworkControlProjection`、`CommittedPrefixValidation` 与各 payload 类型。

未把旧运行路径改成消费该契约，也没有新增依赖或其他包改动。

## 2. 设计边界与未决语义

### WO-01 明确不做

- 不做 WO-02 存储、append-only journal、重启恢复、快照边界或缓存失效；
- 不做 WO-03 successor candidate / ready / abort 协议；`session.head.committed` 只是投影级 head 事实，不检查候选就绪、历史 Session 唯一性、执行权冻结或交接窗口；
- 不做 WO-04 Runtime crash/recover 新 generation 事件、authority fence 或工具三态；
- 不做 WO-05 FeatureStateVersion / CompositionRevision 与 WO-06 Binding / branch；
- 不实现 V0 草案中 `versionRefs`、`bindingRefs`、`decisions`、`externalEffectCounts` 等后续投影字段；
- 不改旧 `AgentSession`、`FileSessionStore`、`WorkThread` 或它们的数据格式。

### WO-01 的最小选择与未决语义

- **归档撤权**：`thread.archived` 在投影中保留 head 与待处理输入，但把 `authority` 置为 `null` 并阻止追加。归档后待处理输入是否应转移、清空或只读展示，留给后续工单/裁决；若改变必须更新本文与实现前先走文档决策。
- **head 事实语义**：WO-01 只要求 `session.head.committed` 按位置覆盖 head，不禁止重复选择旧 Session；是否需要单一历史 head、候选冻结等由 WO-03 决定。
- **RuntimeGeneration 事件**：当前只在 `thread.created` 记录初始 generation；恢复换代的事实形状、authority 撤销/重授与 fence 规则留待 WO-04。
- **幂等键作用域**：当前按 Thread 作用域唯一，独立 Thread 复用同一 key/eventId 互不影响；若宿主需要全局幂等键，必须先裁决再改契约。
- **幂等内容**：当前比较 `kind + cause + 规范化 payload`，不包含 `expectedPosition` 与 `eventId`。这保证重试在后续提交或归档后仍被识别为 duplicate；若未来需要把 eventId 纳入幂等身份，必须修订契约。
- **输入身份**：`input.accepted` 的 `inputId` 在 Thread 内一次性使用（pending 或 consumed 后都不得再次接纳），重复接纳返回 `input_conflict`，与幂等键重放分开。

## 3. 验证证据与未覆盖边界

### 已运行命令（2026-12-27）

| 命令 | 结果 |
|---|---|
| `npm test -w @agentdevjs/core -- test/thread-owned` | 通过：2 个测试文件、15 项测试（12 固定 + 3 性质），0 失败 |
| `npm run typecheck -w @agentdevjs/core` | 通过：`tsc --noEmit` 退出码 0 |
| `npm run build -w @agentdevjs/core` | 通过：tsup ESM 与 DTS 构建成功，退出码 0 |
| `git diff --check` | 通过：退出码 0（仅 LF→CRLF 换行提示，无空白错误） |
| `npx tsc --noEmit --strict --target ES2022 --module ESNext --moduleResolution bundler --esModuleInterop --skipLibCheck --types vitest/globals,node packages/core/test/thread-owned/*.ts packages/core/src/core/thread-owned/*.ts` | 通过：退出码 0 |

说明：仓库现有 `packages/core/tsconfig.test.json` 将 `test/**/*` 纳入但继承 `rootDir: ./src`，直接运行会产生既有 `TS6059` 配置错误，与 WO-01 无关；因此测试文件类型另行用上述直接 tsc 命令核对（不修改既有配置）。

### 测试资产与判据

- `packages/core/test/thread-owned/helpers.ts`
  - 请求构造器与**独立投影判据** `oracleProjection`：只扫描事实求最后 head、接纳/消费差集与归档事实，不调用生产实现；
  - `runValidHistory`：按可达状态顺序提交合法历史，每一步对比 `oracleProjection`、`rebuildFrameworkControlProjection`、`validateCommittedPrefix` 与提交结果投影，并检查前缀未被修改。
- `packages/core/test/thread-owned/event-contract.test.ts`：固定判据覆盖最小生命周期、Receipt 完整字段与位置范围校验（NaN/Infinity/小数/位置 1 等）、缺 Thread/缺创建事实、越序拒绝、重复幂等键不制造第二份事实且旧位置重试有效、duplicate 事实复制冻结而调用方可变前缀不被冻结、同键不同内容冲突、跨线程拒绝与 per-thread key 作用域、输入迁移与归档边界、顺序敏感 head 与逆序回放拒绝、非法 kind/position 的 BigInt 与循环对象诊断不抛错、投影冻结与伪造投影/可变 payload 隔离。
- `packages/core/test/thread-owned/projection-properties.test.ts`：3 条 fast-check 性质：
  1. 可达命令序列（`numRuns: 150`）：提交投影、零起点重建与独立判据一致；重复重放返回 duplicate 且不追加事实；同键不同内容冲突且前缀不变；分支计数器要求 head/accept/consume/archive 均实际到达；
  2. 拒绝性质（`numRuns: 100`）：任意错误 `expectedPosition`、跨 Thread 请求、空 threadId 均拒绝且不修改前缀；
  3. 篡改隔离性质（`numRuns: 120`）：位置、跨线程、重复幂等键、重复 eventId、逆序前缀在 `validateCommittedPrefix`、`rebuildFrameworkControlProjection`、`commitThreadEvent` 三条路径一致拒绝且不修改原前缀。

### 未验证项（不得据此标记性质 verified）

- INV-005、INV-006、INV-007 仍保持 `confirmed`：WO-01 仅提供纯函数事件边界与投影判定；没有 WO-02 存储/重启/快照命中失效/崩溃屏障证据，也没有 WO-03/04/06 的 successor、recovery、branch 或长链路故障证据。
- 未在本工单复跑 TLA+/TLC；模型矩阵结果仍只是 V0 设计证据。
- 未做官方运行包接入、旧数据边界审计或进程级故障测试。
- fast-check 未固定 seed；失败时按 fast-check 输出保留 seed、path 与最小命令序列；当前成功运行只证明生成域内行为。
