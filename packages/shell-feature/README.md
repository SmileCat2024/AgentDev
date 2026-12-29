# @agentdevjs/shell-feature

Shell execution feature for AgentDev framework.

## Installation

```bash
npm install @agentdevjs/shell-feature
```

## Usage

```typescript
import { BasicAgent } from 'agentdev';
import { ShellFeature } from '@agentdevjs/shell-feature';

const agent = new BasicAgent().use(new ShellFeature());
```

## Features

- **Bash Execution**: Execute shell commands via Git Bash
- **Background Bash** (`bash_bg` / `bg_list` / `bg_status` / `bg_watch` / `bg_tune` / `bg_write` / `bg_kill`)
- **Safe Trash**: Delete, list, and restore files safely with trash bin

## Background Bash 架构（ADR-0031）

后台 Bash 的职责分两层：

- **进程与观察（本包 `BgRegistry`）**：进程登记与进程树控制、前台预算与
  超时转后台、双节奏汇报（interval/quiet）、短结果捕获窗、输出环形缓冲与
  增量游标、完整输出落盘、关键词订阅、ready 通知、kill 与聚合策略值。
- **通用后台接入（`@agentdevjs/core` 的 `BackgroundAccess`）**：待唤醒工作
  登记/释放与 pending-work 申报（ADR-0019）、一次性待命意图（CallStart 清
  残留、StepFinish 安全边界消费）、通知排队/同接收者聚合/按接收者分组/
  投递/未送达保留与补取、终态通知送达后释放工作登记（不提前判真完成）。
  每个接入实例持有独立 access（实例唯一注册 key），多来源（shell + coder）
  与多会话互不覆盖、不串 pending/standby。

### 通知事件身份与工作身份

宿主可注入后台通知投递器：装配时传 `new ShellFeature({ deliver })`，ThreadHost 也会经
`FeatureInitContext.deliverWakeup`（`ThreadHostOptions.deliverWakeup`）注入；ThreadHost
未注入时传入明确拒绝的 handler，**永不回退 Viewer HTTP**。仅旧 Agent 无该通道时才使用
`createViewerUserTurnDeliver` 适配器投递到宿主 user-turn 邮箱（HTTP 留在 shell 适配层，
core 不做网络）。body 契约：

- `sourceRef` = 通知**事件**身份（`eventId`，每批次稳定唯一，可作宿主幂等
  键；同任务后续通知不会被判重吞掉）；
- `metadata.shell.taskId` = 批内末个工作 id（旧显示契约保留）；
- `metadata.shell.taskIds` = 批内全部相关任务 id（聚合不丢关联）；
- `sessionId` = 接收者会话（任务登记时经归属 access 盖戳捕获，分组与补取
  不回退"当前会话"）。

### 挂起与待命语义

- 回合自然结束时仍有未释放的工作登记（运行中，或终态但结果尚未成功投递）
  → `CallOutcome.reason = 'suspended'`，`pendingWakeups` 携带快照。
- `bg_tune then="standby"` 与 `bg_watch`（订阅即停）通过归属 access 登记
  **一次性**待命意图；StepFinish guard 消费命中才让出轮次。旧的关键词订阅
  持续产生通知，但不再驱动流程决策——用户插话的新轮次不会被未命中的旧
  watch 误停。无真实可等工作时空待命不生效；bg_tune 仅 standby 对终态/
  不存在的任务返回现状。
- 投递失败的通知滞留在 access（未送达事实），`bg_status` 补取后清账；
  带未送达事实的终态任务不会被 done 保留上限裁掉。
- 终态通知成功投递且无其余滞留事实后才释放工作登记；释放联动任务表裁剪。

### 可选：收尾前处理后台任务

装配时传 `new ShellFeature({ requireBackgroundDisposition: true })`，模型在仍有运行中任务时尝试自然结束，Shell 会在同一轮列出任务号，要求先处理。`bg_tune` 的 `then: "standby"` 和 `bg_watch` 仍可显式让出本轮，留待通知唤醒；不再使用的临时服务用 `bg_kill` 收尾。已就绪不是终态。门禁也覆盖前台命令超时转入同一任务表的情况。

门禁只看当前 Shell 实例、当前工作范围内仍在运行的任务。退出后尚待投递的通知仍由既有挂起机制处理。为防止模型空转，每轮提醒有上限；到上限仍有任务时，保留后台任务和待唤醒事实，按既有规则挂起而非报完成。此选项默认关闭，不改变手动打断及进程清理行为。

### 可选：后台任务归属本轮

装配时传 `new ShellFeature({ bindBackgroundTasksToTurn: true })`，后台任务归属启动它的那一轮。该轮继续权被撤销（用户停止）时，归属本轮的任务不再唤醒 agent：已排队通知丢弃，在途提醒在宿主准入前被拒绝；轮次收口（`TurnSettled`）时向这些任务发送终止信号，进程是否已退出不在收口内确认。归属会话或不声明归属的任务跨轮存活并照常提醒。

此选项默认关闭，行为与现状一致（任务归属会话）。Coder 装配开启，编程小助手不开启。

### 高级用法

直接组合通用接入（如自定义后台能力）：

```typescript
import { BackgroundAccess } from '@agentdevjs/core';
import { BgRegistry, createViewerUserTurnDeliver } from '@agentdevjs/shell-feature';

const registry = new BgRegistry({ enableExitGuard: false });
const access = new BackgroundAccess({
  source: 'shell',
  sessionId, // 可选：宿主多会话拓扑下的归属声明
  deliver: createViewerUserTurnDeliver(agentId),
  aggregationWindowMs: 250,
  onWorkRelease: () => registry.trimDone(),
});
// 登记任务时必须携带 access（登记/申报/待命/通知衔接的事实源）。
registry.register(child, { command, workdir, access, intervalMs, quietAfterMs });
```

工具工厂 `createBashBgTool` / `createBgWatchTool` / `createBgTuneTool` /
`createShellCommandTool`（转后台收养路径）同样要求传入 `access`。
