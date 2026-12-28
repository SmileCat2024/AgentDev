# AgentDev 0.3.0 WO-14 验收报告：不可变正文与 Session 编排

- 日期：2026-12-28
- 分支：`0.3.0-thread-owned-persistence`
- 实现提交：`a48944a`
- 状态：已验收；宿主实际模型请求与恢复闭环待 WO-15
- 依据：[ADR-0002](../adr/0002-thread-owned-persistence-agentdev-030.md)、[Session 编排契约](agentdev-030-session-arrangement.md)、[WO-14/15](../dispatch/agentdev-030-session-arrangement.md)

## 1. 验收结论

WO-14 已将上下文消息从“全局可见块”改为“Thread 内的不可变正文库 + Session 独立有序编排”。同一 Session 内只追加；接续时可以重新选择、重排、省略历史块，并可在任意位置引入新块。新块、初始编排和 head 在同一 `thread.head.advanced` 事件中原子发布。旧的 `block.retired` 全局隐藏语义已删除。

实现符合“只跑通逻辑闭环”的范围：未改 ThreadHost 实际请求、旧 AgentSession/BasicAgent、Claw、网络供应商或物理后端。正文已进入块契约，但宿主从账本恢复并构造实际请求是 WO-15。

## 2. 可观察契约与实现

- `ThreadEventStore` 通过现有逻辑 seam 读写；文件 Adapter 无新增后端。
- `block.committed` 保存角色、结构化内容及可选工具调用、结果关联、reasoning、thinking、图片引用、usage/timing 等回放字段；未知 JSON 字段保留，不转换内容类型。提交和读取均深隔离，嵌套对象不可反向改写历史。
- 每块归属唯一并保留来源 Session、生产者、类型、`derivedFrom`。派生块只引用本 Thread 更早的已提交块，拒绝空来源（summary/replacement/folded）、悬空、重复、同方案互引、跨 Thread 和派生的 tool 结果伪装。
- 每代一次初始有序引用加本代追加；旧代离开 head 后无后续写入。读取可按当时 head、前缀、指定历史 Session 取回原始顺序和完整正文。
- 就绪方案先校验；提交必须匹配已确认方案摘要，不能修改为新方案。无方案默认继承父代完整顺序；显式空序列与省略字段不同。所有新块须进入最终有序序列，工具调用/结果必须闭合，活动阶段允许多次已配对工具后的未完成尾部。
- `decision.recorded.contextPrefix` 校验已提交位置、当时 head 与该 Session 的编排，支持响应后引用实际请求切点，拒绝未来位置、他代位置及用响应时位置替代。
- 存储根代际升级为 2，旧代际 1 在读取或写入事实前拒绝且不改写；没有自动迁移或删除旧数据。
- 独立参考判据 `message-blocks-oracle.ts` 不调用生产重建器；它从事实序列重放每代与每请求切点，比较完整有序正文、角色和来源。

## 3. 验证证据

| 检查 | 实际结果 |
|---|---|
| `THREAD_OWNED_MAX_WORKERS=4 npm run test:thread-owned:controlled` | 29 个文件、145 项通过（退出码 0） |
| `npm run typecheck` | core/llm/viewer/mcp 全部通过（退出码 0） |
| `npm run typecheck -w @agentdevjs/core` | 通过（退出码 0） |
| `npm run build -w @agentdevjs/core` | 通过（退出码 0） |
| `npx vitest run test/export-surface-smoke.test.ts test/official-host.test.ts test/official-packages-lifecycle.property.test.ts --maxWorkers=1` | 20 个文件、58 项通过（退出码 0） |
| `git diff --check` | 通过 |

WO-14 测试覆盖固定 `[A,B,C] → [A,D,C] → [B,C]`、D 来源 B、第三代重新选 B、省略与后置引入、默认继承和显式空序列、按指定代/前缀回读、嵌套调用数据隔离、来源与工具结构拒绝、冻结与旧写者、就绪方案篡改、并发 head 发布唯一胜者、发布前后真实进程终止、失败方案无泄漏、重开逐字段一致与幂等重试。

V8 TLA 模型与八条故障对照的证据见[模型矩阵](../plans/2026-12-27-agentdev-030-tla-model-matrix.md)。它与本轮实现证据分别成立，不互相替代。

## 4. 语义切换与兼容边界

旧 WO-10/11 的全局退役语义、相关公共类型与测试断言已替换；旧验收只保留为历史证据，不用于宣称当前全局过滤行为。新逻辑私有存储只认代际 2；现有用户目录或旧 AgentDev 数据没有迁移到新根。下游调用方需按新失败原因及删除的退役类型调整，WO-15 负责 ThreadHost 与新契约对接。

当前没有证据表明要替换物理文件后端；本工单未做规模基准或状态正文外置。

## 5. 未验证边界

- ThreadHost 仍从内存 Context 发模型请求；输入正文、消费/工具返回、接续/恢复后 reconstruct 到真实请求的闭环尚未实现。
- 不验证供应商 wire format、工具执行副作用策略、Hook 改写语义或 Claw 产品层。
- 无旧根迁移，无块编辑器、共享 API、Feature 接续贡献协议。
- ContextPrefix 的“确为实际调用切点”只能由宿主传对；Core 验证其合法性，实际请求与回放比对由 WO-15 捕获替身验收。
