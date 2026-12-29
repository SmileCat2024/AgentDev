# AgentDev 0.3.0：有限状态模型与反例矩阵

2026-12-27 · [ADR-0002](../adr/0002-thread-owned-persistence-agentdev-030.md) · [性质目录](../reference/agentdev-030-invariant-catalog.md) · [实现验收计划](2026-12-27-agentdev-030-verification-and-dispatch-plan.md)

**消息块模型按 Session 内只追加、代间编排的 V8 重写，并加入同一代追加引用既有遗漏块的动作；基线 4,165 个不同状态，九条性质对照均检出。** 旧全局过滤模型及其测试只作历史证据，不再证明 INV-017～019。其余生命周期切片沿用原结论；真实宿主和供应商适配不在模型范围。

## 1. 复现与判定

在 AgentDev 根目录设置 `TLA2TOOLS_JAR` 后执行 `node specs/tla/check.mjs --controls`。运行器和单模型复跑方式见[执行说明](../../specs/tla/README.md)。实测环境：Windows 11、Node 24.19.0、Temurin 11.0.31、TLC 2.19（5a47802）。每个 `.tla` 使用同名 `.cfg`，广度优先，`-workers 1 -fp 1`。输入标识同时覆盖模型和配置。

| 模型 | 输入标识 | 生成状态 | 不同状态 | 搜索深度 | 剩余队列 | 退出码 |
|---|---|---:|---:|---:|---:|---:|
| ThreadSuccession | `26ffb77c3475` | 313 | 130 | 11 | 0 | 0 |
| RuntimeRecovery | `310f9597fea6` | 120 | 66 | 9 | 0 | 0 |
| ToolOutcome | `a8084d8c5f1f` | 145 | 64 | 9 | 0 | 0 |
| EventProjection | `feadea9e12a1` | 3290 | 952 | 7 | 0 | 0 |
| FeatureReferences | `4e1ba0b56d9b` | 266 | 114 | 7 | 0 | 0 |
| ThreadOwnedPersistence | `ee84c61e1dfd` | 7517 | 1830 | 16 | 0 | 0 |
| MessageBlocks（V8 编排与引用追加） | `4682bba61e4e` | 9554 | 4165 | 9 | 0 | 0 |

各行独立检查，不同模型的状态不可相加作为业务覆盖率。原模型要求自然退出、明确无错误且队列为空。解析失败、环境缺失、人工中止、队列未空和非预期反例均阻断验收。模型只检查安全性质；允许终态、等待或重建自环，不承诺最终能交付、恢复或完成核对。

## 2. 哪些行为进入了搜索

| 切片与配置域 | 检查依据 | 留给实现验证的边界 |
|---|---|---|
| [ThreadSuccession](../../specs/tla/ThreadSuccession.tla)：3 个 Session、2 个输入；接纳、准备、就绪、撤销、重试提交、消费 | `SingleHead` 区分权威 head 与可发起新决策者，准备时冻结新决策；`CommitBoundary` 比较前后状态，只从 ready 切到候选并留存旧 head；`NoInputLoss` 要求已接纳集合恰好分成待处理与已消费；`NoDoubleConsume` 用独立消费序列限制每个输入至多消费一次；`RetrySafe` 检查失败撤销保留旧 head、历史与 Inbox | 单候选；不模拟并发写事务、消息顺序、内容或幂等冲突；Runtime 固定，变化交错见联合模型 |
| [RuntimeRecovery](../../specs/tla/RuntimeRecovery.tla)：最多 3 代、1 条在途请求；崩溃或显式停止、归档、取消归档、软删后重启 | `RecoveryBoundary` 比较相邻状态，重启换代但不换 Thread/head；`SingleAuthority` 在停机/归档/取消归档/软删后撤权；`Fence` 要求收件时严格匹配当前运行代；`UnarchiveBoundary` 要求取消归档保持原 generation/stopped 且不恢复 authority；`DeleteTerminal` 要求软删后状态不再变化 | 不实现租约、跨进程锁或真实存储；最后一代不再发起停止；取消归档后的重获执行权只由政府边界与重启换代表达 |
| [ToolOutcome](../../specs/tla/ToolOutcome.tla)：2 次调用；启动、外部生效、结果持久化、崩溃、核对、交付 | `effects` 是外部观察计数，不是恢复可读的业务字段。启动后、结果提交前崩溃时，即使副作用实际为 0 或 1，都保留 unknown。`Evidence` 与 `OutcomeBoundary` 要求交付前已有结果；`NoSilentRepeat` 限制每次调用至多一次副作用 | 核对假定能力方能给可靠证据；无证据可等待。`absent` 指已核实未发生，不授权自动重做。已存结果保留，确认交付另算；未模拟交付回执丢失 |
| [EventProjection](../../specs/tla/EventProjection.tla)：最多 5 条事件，首条创建、两种后继、输入、消费、归档、取消归档、软删；提交与推进游标分开 | `AppendOnly` 检查旧前缀不变；`PrefixEquivalent` 按游标核对增量、丢弃与正序回放；`ArchivedBoundary` 限制归档后只允许取消归档或软删；`DeleteTerminal` 禁止软删后继续追加。独立判据从最后 head/生命周期变更位置、输入与消费计数差及删除事实直接求值，不调用增量函数 | 只生成合法前缀；重复命令、损坏快照、输入身份、文件事务和通知丢失另测。五条不是产品限制 |
| [FeatureReferences](../../specs/tla/FeatureReferences.tla)：1 个有状态 Feature、2 个版本、2 个装配 revision、最多 2 次决策 | `ViewSource` 检查来源和父版本，未证明恢复时不暴露连续视图；`HistoricalDecision` 检查旧记录不变，新决策指向当时生效的 revision 与视图 | 固定来源 Session 和 Runtime；版本引用不代表迁移正确。无视图时不作决策是模型选域，不规定产品降级方式；未模拟四维装配内容及 Hook |
| [ThreadOwnedPersistence](../../specs/tla/ThreadOwnedPersistence.tla)：根与一条分支，每条至多 1 次成功接续、1 个输入、1 次恢复 | `Ownership` 按线程区分版本、收件和执行权；`Isolation` 比较非目标线程全记录；`Lifecycle` 交错提交、失败、崩溃、重启与消费，限制换代、换 head 的时点和输入消失 | 选择从已提交 head 恢复、丢弃未提交候选的路径。分支起点抽象为新身份，不验证内容继承。联合模型不包含完整工具、投影、装配或 Binding 状态机 |
| [MessageBlocks](../../specs/tla/MessageBlocks.tla)：1 个 Thread、3 代、3 个固定正文符号；每代可追加新块或引用被省略的旧块、提交新块和编排，至多 1 次请求 | `ReplayExact` 比较可丢弃 live 与纯日志回放；`NoDuplicateSessionBlocks` 限制同代引用不重复；`Arrangement` 检查旧前缀、同代只追加、换代整份替换；`DecisionReconstructible` 按请求前固定的位置回放完整顺序，与请求入口实收的测试观察比较；`RequestCut` 检查在途输入不扩大已发前缀。`StableIdentity` 和 `OriginAcyclic` 检查内容身份及来源 | 无块正文内容语义；策略仍抽象成固定有限候选；工具结构、输入消费边界、物理事务和真实宿主错误由实现/进程测试覆盖 |

## 3. 故障对照

[运行器](../../specs/tla/check.mjs)只修改临时副本中的动作，沿用原配置和断言。下表为单工作线程广度优先搜索找到的短反例，省略初态。退出 12 对应状态不变量，13 对应动作性质；只有出现指定性质和反例轨迹才算检出。

| 故障输入标识 | 注入缺陷 | 触发序列与错误结果 | 命中性质 / 退出码 |
|---|---|---|---|
| `507eb6375155` | 提交清空 Inbox | 接纳 i1 → 准备 s1 → 就绪 → 提交；i1 未消费却消失 | NoInputLoss / 12 |
| `293361adf103` | 允许跳过就绪 | 准备 s1 → 提交；直接替换旧 head | CommitBoundary / 13 |
| `78935bbb6c24` | 允许重复消费已消费输入 | 接纳 i1 → 消费 i1 → 再消费 i1；独立序列出现两次 i1 | NoDoubleConsume / 12 |
| `6e4723383f5b` | 只检查运行状态 | 第 1 代发送 → 崩溃 → 第 2 代重启 → 接收；旧代请求被接受 | Fence / 13 |
| `d5a06e952ffa` | 未核对即再次执行 | 启动 c1 → 生效 → 崩溃 → 再生效；计数变 2 | NoSilentRepeat / 12 |
| `83cb8fd7ddf2` | 逆序回放 | 创建 → 提交 s1 → 重建；游标 2 却回到 s0 | PrefixEquivalent / 12 |
| `fe65b2238ab8` | 归档后仍允许普通事件 | 创建 → 归档 → 提交 s1；归档边界被突破 | ArchivedBoundary / 12 |
| `6b90d3f4fef4` | 软删后仍允许取消归档 | 创建 → 归档 → 软删 → 取消归档；终态被复活 | DeleteTerminal / 12 |
| `01d1974c8584` | 无证据仍恢复视图 | 未证明恢复 → 仍暴露版本 1 | ViewSource / 12 |
| `556bbe5591de` | 固定写入旧 revision | 准备 → 发布版本 2 → 决策；记录版本 1 | HistoricalDecision / 13 |
| `6537d6cae71d` | 新块复用已有身份 | 首次新块即可在已提交库重名 | StableIdentity / 12 |
| `5a10685067bc` | 新块来源不存在 | 折叠块的来源 X 不在库中 | OriginAcyclic / 12 |
| `40532f8aec9c` | 重排回放 | 应回放为 `[A,D,C]`，却读成 `[A,C,D]` | ReplayExact / 12 |
| `8b9792e6cf8b` | 提交新 head，沿用旧编排 | 换代后 live 仍是旧编排 | Arrangement / 13 |
| `aba72666cff3` | 用最终日志回放旧决策 | 请求后追加或换代，已知请求被污染 | DecisionReconstructible / 12 |
| `947dd6ed5b4e` | 把请求后的输入算进其前缀 | 请求在途接纳输入，回执位置被偏移 | RequestCut / 13 |
| `9495672007bc` | 追加块内容错误 | 追加旧块 B 却错误写入新块 E | ReplayExact / 12 |
| `7d68a2b06035` | 同一 Session 重复引用 | 已有块被再次追加到当前编排 | NoDuplicateSessionBlocks / 12 |
| `69c1d49883cb` | 取消候选却暴露半成品 | 准备中变更 live，未提交内容提前可见 | ReplayExact / 12 |

## 4. 失败分类与复验条件

- **未完成**：旧联合模型和旧恢复模型的代际可无限递增，旧投影日志也可无限追加。`-depth` 只约束模拟，不截断广度优先搜索；中止前的状态数不计入本表。
- **性质错误**：旧接续模型在 `Begin` 后即错误要求候选已就绪；现在按前后状态检查提交。旧工具模型在 `Start → Complete → CrashAfterExecution` 后错误要求执行事实与未知互斥。结果未知描述证据不足，不能推出已执行，也不能推出未执行。
- **模型错误**：旧事件配置含不支持的记录表达式，模块还存在序列操作符冲突与递归声明缺失。解析失败没有业务含义。逆序回放在单一 head 写值下未被识别，现由顺序敏感的对照覆盖。
- **性质错误**：消息块模型最初的决策回指判据只要求"重建非空且块在前缀内提交"，重建器忽略退役事实时仍能满足，对照跑完整个状态空间未检出。判据改为独立写出决策时可见集合并要求相等后，同一条对照在第四个状态被检出。
- **重验**：模型、配置、故障位置或上位语义改变，重跑对应原模型和对照；更新输入标识和反例。出现新反例时保存配置、工具版本、指纹参数、seed、最短轨迹和分类，再决定改设计、模型或实现。不能仅移除断言。
