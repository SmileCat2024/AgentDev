# WO-09：Thread-Owned 存储根最小版本边界

## 目标

在 AgentDev Core 的 Thread-Owned 存储根建立最小、可拒绝的格式代际边界，避免未来实现通过目录形状猜测数据格式；不引入事件级 schema 版本、通用迁移框架或其他预埋字段。

## 必读材料

- `docs/adr/0002-thread-owned-persistence-agentdev-030.md`
- `docs/reference/agentdev-030-thread-owned-event-contract.md`
- `docs/investigations/2026-12-28-agentdev-030-storage-version-minimum.md`
- `packages/core/src/core/thread-owned/store.ts`
- 现有 `packages/core/test/thread-owned/store-*` 测试

## 允许修改范围

- `packages/core/src/core/thread-owned/store.ts`
- `packages/core/src/core/thread-owned/types.ts` 或 `index.ts`（只有公共错误/选项确有必要时）
- `packages/core/test/thread-owned/` 中与存储根初始化、版本拒绝相关的测试
- `docs/reference/agentdev-030-thread-owned-event-contract.md`
- `docs/plans/2026-12-27-agentdev-030-verification-and-dispatch-plan.md`
- 必要的包导出与测试脚本

不要修改旧 `AgentSession`、`FileSessionStore`、`WorkThread` 路径，不接入 Claw，不引入新依赖，不改事件 payload，不改现有快照 `formatVersion: 4`。

## 最小契约

- 当前存储根格式代际为 `1`，只表达 Thread-Owned 存储目录/文件格式；不要将它与 Runtime generation、Feature state version、Composition revision 或 package/API 版本合并。
- 新空根首次打开时幂等创建一个根级格式标记；初始化不创建 Thread、不写事件。
- 已有当前代际根正常读写，现有投影和事件结果不变。
- 未知代际、非法标记、无标记但已有 Thread 数据都必须显式拒绝。
- 无标记空根可以初始化。
- 拒绝路径不得删除、迁移、重写事件或快照。
- 并发初始化只能留下一个合法当前标记；冲突需重新读取并按最终标记判定。
- 本工单不实现旧格式迁移；未来出现真实迁移需求时另立工单。

标记文件的名称和内容形状由实现者从现有目录约定中选择，但必须：

- 放在存储根，不进入任何 Thread 目录；
- 使用严格、可校验的最小结构；
- 在公共错误中给出稳定错误码；
- 测试不得读取内部路径来模拟 Claw API 使用，但存储层测试可以检查数据未变化。

## 验收要求

1. 空根初始化并可重开；
2. 两个实例并发初始化，最终只有一个合法标记；
3. 当前代际根提交、重启、投影恢复和 Thread 隔离不回归；
4. 未知代际拒绝且事件/快照内容不变；
5. 非法标记拒绝且内容不变；
6. 无标记空根可初始化；
7. 无标记非空根拒绝；
8. 初始化/标记读取异常不伪造 Thread 事实；
9. 现有 Thread-Owned 测试、Core 类型检查和构建通过；
10. 对至少一条生成的合法事件历史，加入根标记前后投影结果一致。

## 交付报告

报告必须列出：修改文件、标记契约、拒绝错误码、并发初始化处理、运行命令及真实结果、未覆盖边界。不要报告未运行的全仓测试或 Claw 接入为通过。

Coder 不提交、不推送；由主会话验收后统一提交。
