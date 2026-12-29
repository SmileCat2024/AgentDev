# AgentDev 0.3.0 WO-23 验收报告：宿主注入的用户交互通道

- 日期：2026-12-29，状态：已验收

- `FeatureInitContext.requestUserInput?` 与 `ThreadHostOptions.requestUserInput`：FeatureInitContext 可选 handler；ThreadHost 未注入时传入默认拒绝 handler（抛 `Interactive input is not available in this ThreadHost`），确保 ThreadHost 下不回落 DebugHub/Viewer 旧链路。
- `UserInputFeature` 优先使用注入 handler（保留 `initialValue`/timeout 默认逻辑，清空 `nextDraftInput`）；旧 `Agent` 不传该字段仍走原 DebugHub 路径。
- 验证：定向测试 6/6（注入 handler 的 ask_user_choice、未注入明确拒绝且不触碰 DebugHub、handler 抛错/超时映射工具失败）；typecheck/build 通过（主会话复核并实跑 build/typecheck）。
