# AgentDev 0.3.0 WO-11 验收报告：消息块长链路

- 日期：2026-12-28
- 工单：WO-11
- 前置提交：`c8b4196`（WO-10 消息块逻辑契约与 Session surface）
- 状态：verified
- 范围：AgentDev Core 内部逻辑闭环

## 1. 验收结论

WO-11 已完成。消息块逻辑在 Session 接续、精简/摘要、Runtime 重启、分支隔离和模型编译失败五条长链路上保持可回指；真实子进程终止测试证明 `block.committed` 在发布前后只呈现完整缺失或完整存在，不留下半条事实。

本报告只证明 AgentDev Core 的逻辑闭环，不证明真实供应商 SDK 适配、物理后端替换或 Claw Thread-Owned 产品接入。

## 2. 长链路证据

| 场景 | 测试 | 关键结果 |
|---|---|---|
| 接续 | `message-blocks-long-chain.test.ts`：接续跨 Session surface | 旧 Session 写入被拒；旧 Session 块与新 Session 块共同出现在新决策的重建 surface；来源 Session 保持不变 |
| 精简/摘要 | 同文件：退役与派生摘要 | 旧块保留在账本但从 surface 隐藏；摘要块拥有新身份并保留完整 `derivedFrom` |
| Runtime 重启 | 同文件：重开 `ThreadEventStore` | 重启前后账本、ContextBlock 投影、Session surface、顺序、状态和来源关系逐字段一致 |
| 分支隔离 | 同文件：分支 block 账本 | 根 Thread 的事实和 surface 不变；分支只包含自身 block；跨 Thread 来源和缺失 block 被拒绝 |
| 编译失败 | 同文件：确定性 provider 替身 | 编译失败前后事件文件字节、账本、ContextBlock、surface 和决策投影均不变 |
| 进程终止 | `message-blocks-long-chain-process.test.ts` | 发布前终止后事件完整缺失；发布后终止后事件完整存在且幂等重放不追加第二份事实 |

每条链路都使用独立参考判据复核 block 身份、来源关系和 surface，不以生产重建函数自身作为唯一断言来源。

## 3. 验证命令

```text
THREAD_OWNED_MAX_WORKERS=4 npm run test:thread-owned:controlled
pnpm --filter @agentdevjs/core typecheck
pnpm --filter @agentdevjs/core build
```

结果：

- 受控 Thread-Owned 回归：27 个测试文件、123 项测试通过；
- Core typecheck：退出码 0；
- Core build：退出码 0；
- `git diff --check`：通过。

## 4. 未覆盖边界

- 未接入真实供应商 SDK；编译失败使用确定性 provider 替身验证事实不变性；
- 未实现块编辑、拖拽、重排和便捷共享 API；
- 未决定 SQLite、JSONL 或其他物理后端，也未做旧数据迁移；
- 分支不复制可变 block surface；跨分支共享不可变祖先的宿主策略留待实际需求；
- 未修改 AgentDevClaw，Claw Thread-Owned 接入另行验证。
