# AgentDev Core 0.3.0 状态模型

[模型矩阵](../../docs/plans/2026-12-27-agentdev-030-tla-model-matrix.md)记录各模型的假设、检查结果和反例。[性质目录](../../docs/reference/agentdev-030-invariant-catalog.md)区分模型覆盖与真实实现的验收要求。

## 复跑

使用 Node.js、PATH 中的 Java 和本机 `tla2tools.jar`。`TLA2TOOLS_JAR` 指向 jar 文件（Windows 用 `C:/...` 形式），它不是仓库配置，每个会话需自行设置。无需安装 npm 依赖。

jar 由 TLA+ VS Code 插件安装，位于 `%USERPROFILE%\.local\share\tlaplus\<版本>\tla2tools.jar`。该路径不存在时，在 `%USERPROFILE%\.local\share` 下按 `tla2tools*.jar` 查找。

```sh
export TLA2TOOLS_JAR="C:/Users/<user>/.local/share/tlaplus/<version>/tla2tools.jar"
node specs/tla/check.mjs
node specs/tla/check.mjs --controls
node specs/tla/check.mjs --controls EventProjection RuntimeRecovery
```

默认运行 `ThreadSuccession`、`RuntimeRecovery`、`ToolOutcome`、`EventProjection`、`FeatureReferences`、联合模型 `ThreadOwnedPersistence` 和消息块模型 `MessageBlocks`。每个模型及同名配置单独复制到临时目录，用一个 Java 进程做广度优先检查。`--controls` 在原模型之外再逐个运行故意修改的副本。源文件不变。任一原模型未正常完成、队列未清空、故障未命中指定性质或运行环境错误，整批都不能通过。

## 如何读结果

- 原模型要求 TLC 退出 0、明确无错误、搜索结束。`depth` 是状态图搜索结果，不是指定的步数。有限域由模型、配置和动作前置条件共同限定。`-depth` 只用于模拟；`-deadlock` 会关闭死锁检查，入口不传这两项。
- 对照必须非零退出并产生目标性质的反例轨迹；对照行的 `OK` 表示错误被检测到。解析失败不能冒充反例。保留模型、配置、TLC 版本、输入标识、失败轨迹和分类。标识为 LF 规范化的 `.tla`、零字节和 `.cfg` 拼接后 SHA-256 的前 12 位。
- 修改模型时同步检查同名配置、故障注入位置、矩阵和性质索引。状态队列和临时轨迹不入库。模型只验证抽象安全性质；不能用队列归零证明业务最终一定完成，也不能代替真实存储、进程和工具的测试。
