# AgentDev 0.3.0 WO-22 验收报告：ThreadHost preview 与 hash 公共导出

- 日期：2026-12-29
- 状态：已验收
- 依据：工单包 WO-22；Claw 审计修复 Batch A 前置

## 1. 交付

- `ThreadHost.previewSystemMessage(): Promise<string>`：复用 `renderSystemMessage` 的只读预览（不写事实/块），无 systemMessage 返回 `''`，渲染失败按 `context_compile_failed` / `system-prompt` 抛错。
- `@agentdevjs/core` 公共入口导出 `stableStringify` 与 `sha256Prefixed`（与原 `official.ts` 实现一致），供 Claw 计算与 `ThreadHost` `base:<i>:<16hex>` 一致的 base system 块身份。

## 2. 验证

- Coder 报告：定向测试 4 项通过；`THREAD_OWNED_MAX_WORKERS=4 npm run test:thread-owned:controlled` 38 文件 / 202 项通过；typecheck、build 通过。主会话复核了 diff 与导出面。
