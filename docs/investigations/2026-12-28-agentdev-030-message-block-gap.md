# AgentDev 0.3.0 消息块 Thread 化缺口调查

- 日期：2026-12-28
- 状态：历史调查已完成；缺口已由 WO-10/WO-11 收口，真实供应商适配与 Claw 接入仍待后续阶段
- 范围：Thread / Session 上下文事实、消息块身份、来源关系、上下文 surface、接续与恢复
- 依据：AgentDevClaw-0.3.0 `docs/plans/2026-12-26-thread-owned-persistence-rearchitecture.md` §3.2、§3.3、§5.3、P3、验收标准 3/4/7；AgentDev-0.3.0 当前 Core `Message`、`Context`、`ContextSnapshot`、`session-format` 与 Thread-Owned 实现

## 1. 结论

AgentDev 0.3.0 已完成 Feature 状态版本与恢复契约，但没有完成上下文消息块 Thread 化。这是独立的架构缺口，不能由 Feature 状态验收覆盖，也不能由现有 `Message[]` 回放或 Session snapshot 编解码替代。

当前实现能保存和重放一组消息对象；它没有形成以下逻辑对象：

- Thread 范围内稳定的 `block_id`；
- 消息块的生产者、来源 Session 和首次进入决策的事实；
- 消息块之间的 `derived_from` 关系；
- Session 当前采用的消息块顺序和可见性；
- 原始块、摘要块、折叠工具块、替代块之间的状态关系；
- 接续、精简、恢复后可解释的上下文 surface。

这份调查确定了消息块逻辑与 Feature 状态之间的边界，并形成了 WO-10/WO-11 的实现范围。当前 Core 已具备 ContextBlock 身份、来源关系、Session surface 和长链路恢复证据；真实供应商适配、物理后端和 Claw 产品层接入仍不属于本阶段。

## 2. 代码事实

### 2.1 当前已有能力

Core 当前有：

- `Message` / `EnrichedMessage` 及其 role、content、toolCalls、reasoning、tags 等字段；
- `Context` 的消息数组、富元数据数组、追加、应用、截断和 rollback tombstone；
- `ContextSnapshot` 的整体快照编解码；
- Session snapshot format 2.2 的消息压缩与 thinking block 兼容处理；
- Thread-Owned 账本中的输入、决策、工具和 Feature 状态事实。

这些能力支持“当前上下文数组如何保存和重新装载”，但不提供消息块的独立身份和关系模型。

### 2.2 当前缺失能力

在 AgentDev-0.3.0 Thread-Owned 代码中未发现独立的 message-block 模块、消息块事件种类或 Session context surface 投影。当前 Thread event payload 也没有：

- `blockId`；
- `sourceSessionId` / producer；
- `contentRef` 或可解释的内容来源；
- `firstEnteredDecision`；
- `derivedFrom`；
- `visibility` / block status；
- Session 对消息块的有序采用关系。

当前 `feature.state.captured` 是 Feature 状态版本事实，不能充当消息块事实。`decision.recorded.featureStateRefs` 只回指 Feature 状态版本，不能回指模型实际使用的消息块序列。

## 3. 逻辑缺口的影响

### 3.1 无法证明模型输入可还原

Thread-Owned 验收报告把“模型请求被 `RecordingLLM` 捕获”作为证据，但这只是运行时观测。没有稳定消息块身份和 Session surface，系统无法从 Thread 事实回答：

- 某次决策实际采用了哪些块；
- 这些块来自哪个 Session 或生产者；
- 一段上下文是原始内容、摘要、工具折叠还是替代块；
- 接续后新 Session 采用的 surface 与旧 Session 的关系是什么。

### 3.2 接续和精简无法形成可回指关系

当前接续可以改变 Session head，并由宿主重新装载上下文，但没有一等关系表达：

```text
summary-block derived_from [block-101, block-102]
folded-tool-block derived_from [tool-call-9, tool-result-9]
new-session-surface uses [block-201, block-202]
```

因此“旧消息仍可回查”和“新 Session 使用了哪些内容”目前只能依赖宿主保留的数组或临时请求记录，不能依赖 Thread 权威事实。

### 3.3 上游格式兼容不等于 Thread 契约完成

Anthropic thinking block、tool result content block、Session snapshot 2.2 等现有机制解决的是模型供应商格式和旧 Session 文件的编码问题。它们没有解决 Thread 范围内的稳定身份、来源关系和 Session surface。这些格式可以继续作为编译/兼容层，但不能直接当作消息块逻辑模型。

## 4. 与 Feature 状态的边界

Feature 状态线已经完成，职责如下：

- Feature 解释业务状态；
- Core 保存 Feature 状态版本、scope、source、parent 和恢复关系；
- Feature State View 说明业务状态是否可证明连续。

消息块线的职责不同：

- Core/Thread 记录进入决策环境的上下文贡献；
- Session 记录本阶段采用的 block 顺序和可见性；
- 接续/精简逻辑产生替代、折叠和来源关系；
- LLM 编译层把逻辑块编译成供应商消息格式。

不能用“Feature 状态已回指版本”替代“决策输入已回指消息块”。两条线可以共享同一 Thread 账本和投影机制，但对象、所有权和验收性质不同。

## 5. 本阶段的收敛范围

本阶段只追求逻辑闭环，不设计完整的消息块编辑体验，也不提前扩张公共 API。

### 纳入范围

- Thread 事实中可寻址的 ContextBlock 身份和最小关系；
- Session surface 的构造、持久化和重建；
- 上下文接续操作能够生成并消费新的 surface；
- Runtime 恢复、分支和精简路径能够保持身份与来源关系；
- 逻辑 surface 到现有模型消息编译器的最小适配；
- 缺失、乱序、跨 Thread 和循环来源的明确失败/降级语义。

### 明确排除

- 在 Session 中提供块编辑、拖拽、重排或人工整理工具；
- 为消息块设计面向产品开发者的便捷共享 API；
- UI 展示、编辑器交互、可视化来源图和跨组件复用方案；
- 一次性设计所有供应商的原生 block 字段；
- 重新设计 Feature 状态或引入预防性的状态引用字段；
- 选择 SQLite、JSONL 或其他物理后端。

验收只要求 AgentDev Core 内部逻辑可运行、可恢复、可接续和可测试。更高层的编辑体验、共享 API 和产品投影在逻辑闭环稳定后单独立项。

## 6. 最小消息块契约候选

下面是进入实现前需要确认的最小逻辑对象，不预设物理格式：

```text
ContextBlock
- blockId
- threadId
- sourceSessionId
- producer
- kind
- contentRef 或受控内容载荷
- createdAt / committed position
- firstEnteredDecision（可空）
- status
- derivedFrom[]

SessionContextSurface
- sessionId
- ordered blockId
- visibility / role projection
```

候选 block 状态至少需要区分：

- `retained`
- `hidden`
- `replaced`
- `folded`
- `expired`
- `unavailable`

这些词只能表达框架关系，不能暗示替代块完整保留原始语义。`derivedFrom` 是来源关系，不是内容等价证明。

本契约仍需在实现前裁决：

- block 内容是否直接进入 Thread 事实，还是由引用指向宿主内容库；
- `firstEnteredDecision` 是一个位置、决策 ID 还是独立事实引用；
- block 是否允许跨 Thread 共享不可变内容；
- 消息块缺失时是拒绝决策、标记 unavailable 还是使用降级 surface；
- 精简/摘要是否由 Core 记录关系，还是由上层变换提供已验证结果。

## 7. 验证要求

消息块阶段至少需要：

1. 同一 block 在多个读取和接续阶段保持稳定身份；
2. Session surface 顺序可重建，不能由 UI 或内存数组单独决定；
3. 新增、隐藏、替代、折叠和失效关系可从事实重建；
4. `derivedFrom` 关系不因 Runtime 恢复或 Session 接续丢失；
5. 摘要块和折叠工具块不伪装为原始块；
6. 决策记录可同时回指 Feature state refs、Composition revision 和实际消息块 surface；
7. 旧 Session 只读，新 Session 的 surface 明确可见；
8. 消息块缺失、乱序、跨 Thread 引用和循环来源被显式拒绝或降级；
9. 模型供应商 block 编译失败不能篡改 Thread 事实；
10. 接续、恢复、精简、分支和断线重建后，逻辑 surface 与独立参考模型一致。

## 8. 修正后的路线

```text
消息块事实与 Session surface 调查/裁决
→ 最小逻辑契约与独立投影
→ Thread 账本实现与性质测试
→ 接续/精简/恢复/分支长链路
→ LLM 编译层与供应商 block 兼容测试
→ 重新评估物理后端和内容引用策略
→ Claw 隔离接入
```

物理存储后端 seam 仍然是后续工程议题，但不应遮蔽消息块逻辑缺口。Feature 状态不需要重做；只需在消息块实现中明确 Feature 状态版本和消息 surface 是两个可独立回指的关系。
