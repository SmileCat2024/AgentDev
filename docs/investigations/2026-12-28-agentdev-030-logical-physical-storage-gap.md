# AgentDev 0.3.0 逻辑存储与物理存储边界调查

- 日期：2026-12-28
- 状态：已确认重大架构缺口；文档与路线待修订
- 范围：Thread-Owned Persistence 的事实模型、物理存储、投影缓存、Feature 状态和 Claw 接入前置条件
- 依据：AgentDev-0.3.0 当前实现与测试、ADR-0002、WO-08 验收报告、WO-09 存储根版本提交，以及引用线程中对 DSH 持久化实现的源码/文档调查记录

## 1. 结论

上一阶段把“Thread 是有序事实账本”与“每条事实一个 JSON 文件”混在了同一个存储概念中。这是重大文档和路线疏漏。

需要明确分成两个维度：

1. **逻辑存储**：Thread 拥有一条按位置提交、不可改写、可重放的事实序列；控制投影、工具投影、Feature 状态投影和 Binding 投影从事实或其受控引用派生。
2. **物理存储**：当前 `ThreadEventStore` 直接使用本地目录、`events/<position>.json`、`projection.json`、临时文件、原子硬链接和逐条同步写入。这是当前验证后端，不是 Thread-Owned Persistence 的长期物理架构契约。

当前正确的判断是：

> 逻辑事实模型已经形成；物理后端仍未解耦，也未证明“一事件一个文件”适合长期运行。

因此，WO-09 的存储根代际标记只解决了“当前目录格式可识别”这一小块问题，不能作为进入 Claw 实际运行链路的充分条件。

## 2. 当前实现事实

### 2.1 逻辑层

当前 Core 以 Thread 为持续工作根，事实包含：

- Thread / Session / Runtime lifecycle；
- 输入接纳与消费；
- Session succession；
- 工具执行、结果存储、交付和 unknown；
- Feature 状态捕获与恢复关系；
- Composition revision；
- Binding 和分支；
- 决策与 Hook 关联。

这些事实在逻辑上共享 Thread 内的位置序列、幂等语义和恢复边界。这个统一事实源是当前架构的有效部分，应继续保留。

### 2.2 物理层

当前 `ThreadEventStore` 的事实布局为：

```text
<rootDir>/
  storage-root.json
  threads/thread-<sha256(threadId)>/
    events/<position>.json
    projection.json
    tmp/
```

当前实现的物理行为包括：

- 每条事实独立文件；
- 每条提交独立写入、同步并通过硬链接发布；
- 每次提交重新加载和校验已提交前缀；
- 读取投影时仍需要用权威事实前缀核对快照；
- 快照是缓存，不是事实；
- 存储根通过 `storage-root.json` 标记当前物理格式代际 1；
- 没有物理后端接口，逻辑提交和文件布局集中在同一个 `ThreadEventStore` 中。

这些实现对正确性实验有价值，但不能直接上升为长期物理设计。

### 2.3 Feature 状态

当前 `feature.state.captured` 事件 payload 直接包含完整 `snapshot`。因此当前物理上：

- Core 事实和 Feature 状态正文共用同一条 Thread 事件账本；
- Feature 状态大时会随每个版本重复写入完整正文；
- Core 小事件和 Feature 大状态无法独立压缩、缓存、归档或替换后端；
- Core 不能只读取控制面而不触及状态正文；
- 这不违反“Feature 拥有业务语义”，但形成了物理耦合。

必须区分：

> Core 保存 Feature 状态的版本关系和恢复证据，是逻辑契约；Core 事件 payload 直接内嵌 Feature 状态正文，是当前物理编码选择。

后者不是逻辑模型的必然要求。

## 3. 外部实现调查结论

引用线程中的 DSH 调查提供了一个有用的对照：其逻辑持久化接口与 JSONL/SQLite 物理后端分开，物理日志采用每个 Session 一个追加文件而不是每条事实一个文件，并具有版本化文件、相邻迁移、flush 屏障和投影水位缓存等工程机制。

这份对照支持两个结论：

- AgentDev 不需要照搬 DSH 的 Session 语义、单写者租约或全部缓存机制；Thread-Owned 的所有权模型仍然是 AgentDev 自己的架构；
- “逻辑账本与物理后端解耦”是独立的工程边界，不能以“当前正确性测试通过”代替。

当前调查未对 DSH 的所有投影缓存和压缩实现做完整性能复测，因此不把其具体性能策略写成 AgentDev 的决定。

## 4. 重大遗漏

### 4.1 缺少物理后端 seam

当前公共宿主和 Core 类型直接接收 `ThreadEventStore`，各模块通过具体类耦合到文件系统实现。后续替换为一个 Thread 一个 JSONL、SQLite 或其他可靠后端时，可能需要同时改动：

- 事实提交；
- 快照恢复；
- 游标读取；
- 分支创建；
- Runtime 恢复；
- Feature / Binding 投影；
- 进程故障夹具。

这会把物理实现变化扩散到逻辑层，增加迁移和验证成本。

### 4.2 没有证明当前物理布局适合长期运行

已验证的是正确性和故障边界，不是长期运行成本。当前设计的潜在成本包括：

- 文件数量随事实数线性增长；
- 每条事实独立同步写入；
- 提交和读取反复扫描事实文件；
- 备份、归档、清理和迁移需要处理大量小文件；
- Feature 状态正文重复嵌入事实。

目前没有基准数据，因此不能断言当前方案一定不可用；但也不能继续把它写成已收敛的生产存储方案。

### 4.3 Feature 状态物理归属未决

当前逻辑归属已经明确：Feature 解释状态，Core 保存版本关系和恢复证据。

当前物理归属尚未收敛：完整状态正文仍在 Core 事件 payload 中。未来可能拆成：

```text
Core facts:
  featureId / scope / version / parentVersion / source / stateRef / digest

Feature state storage:
  stateRef -> Feature-owned state body
```

但现在不能直接添加 `stateRef`、`stateDigest` 等字段作为预设方案。必须先调查：

- 真实 Feature 状态的规模和写入频率；
- 状态正文是否需要与事实同一提交边界；
- 状态缺失时允许的恢复语义；
- 备份、分支和回收的所有权；
- 是否存在真实宿主需求证明内嵌正文已经成为瓶颈。

## 5. 修正后的架构边界

### 已确认

- Thread 是逻辑事实根；
- Core 事件账本是事实主线；
- 投影和快照不是事实；
- Feature 拥有状态语义；
- Runtime generation、Feature state version、Composition revision 和 storage format generation 语义分离；
- 物理后端可以替换，不应成为逻辑契约；
- 当前目录文件后端只属于当前实现，不属于逻辑模型。

### 尚未决定

- 物理后端采用一个 Thread 一个 JSONL、SQLite，还是继续使用目录文件后端；
- 是否引入批量追加和显式 flush 屏障；
- 是否引入单写者租约；
- 投影缓存是否需要水位增量恢复；
- Feature 状态正文何时、以何种引用方式从 Core 事实中拆出；
- 旧物理格式何时需要迁移。

### 禁止的推断

- 不能因为当前测试通过，就说当前物理布局已经适合长期运行；
- 不能因为 Core 保存 Feature 状态版本关系，就说 Feature 状态已经物理独立；
- 不能因为有 `storage-root.json`，就说存储后端已经可替换；
- 不能提前引入一套通用迁移框架替代上述未决裁决。

## 6. 修正后的实施顺序

```text
调查逻辑/物理边界
→ 定义最小后端 seam
→ 用当前文件后端实现 seam，保持行为不变
→ 测量小中规模 Thread 的提交/恢复特征
→ 决定是否替换物理后端
→ 单独裁决 Feature 状态正文是否外置
→ 版本/迁移只在真实格式变化出现时引入
→ 再进行 Claw 隔离接入
```

下一阶段只应做后端边界和实验，不应同时重写物理介质、外置 Feature 状态、引入迁移框架或修改 Claw。
