/**
 * Session Continuity 契约层（ticket 005 / ADR-0074 D7）。
 *
 * 会话接续被定义为对 Session 施加一次变换（Transformation），产出接续包
 * （ContinuityPackage，旧名 SuccessorSeed）——下一代的单一产物。变换是框架对
 * 外部宿主开放的扩展点：trim、summary 等只是官方参考实现，宿主可整体替换为
 * 任意自定义变换。
 *
 * 两级结构（ADR-0002 Q1=C）：
 * - 窄契约：`SessionTransformation`（`transform(sourceSnapshot, policy) →
 *   ContinuityPackage`），本模块核心。
 * - 宽边界编排（successor 创建/接力收口）：作为框架可替换默认实现，不属本模块。
 *
 * 边界约定：
 * - 变换的读写统一以 session-store 的快照类型为契约级消费面（Q2=C），
 *   不引入会话列表/分支/归档管理等宿主职责。
 * - 摘要类变换的 LLM 基座经 `TransformContext.llm` 由宿主在进程内注入
 *   （Q3=A），不起完整 agent 的重基座，也不预设工具调用能力。
 * - 接续包 schema 定义与校验在 `./package.ts`；版本不符直接拒绝，不做迁移。
 */

import type { AgentSessionSnapshot } from '../session-store.js';
import type { LLMClient } from '../types.js';
import type { ContinuityPackage } from './package.js';

export type {
  ContinuityAppendix,
  ContinuityContent,
  ContinuityIdentity,
  ContinuityPackage,
  SeedBoundary,
  SeedInjectionDeclaration,
  SessionContinuityEntry,
  SessionSeedMessage,
} from './package.js';

/**
 * 变换产物 — 下一个 Session 的接续包（历史名 SuccessorSeed，保持契约别名）。
 *
 * 规范结构见 `ContinuityPackage`：content / states / identity / bookkeeping。
 */
export type SuccessorSeed = ContinuityPackage;

/**
 * 变换输入 — 源会话快照 + 变换自定义策略面。
 *
 * `sourceSnapshot` 复用 session-store 的既有快照契约（Q2 契约级消费面），
 * 不引入宿主私有形态。`policy` 是变换自解释的扩展策略面，具体键值由各转换
 * 自定义，零语义在框架层。
 */
export interface TransformInput {
  /** 源会话快照（session-store 契约类型）。 */
  sourceSnapshot: AgentSessionSnapshot;
  /** 变换自定义策略面（每个变换自行解释，框架不预定义语义）。 */
  policy?: Record<string, unknown>;
}

/**
 * 变换上下文 — 宿主在调起变换时注入的进程内能力。
 *
 * 当前唯一注入项是 LLM 调用基座（`llm`），面向摘要类变换。复用框架既有的
 * 中性 `LLMClient` 抽象，不新增平行的 LLM 接口；摘要类变换以空工具集调用
 * 即可，无需工具调用等重能力（Q3=A）。
 *
 * 该面为开放面：后续记事本变换若确需其他能力（如磁盘读写、时钟），在此扩展，
 * 不在 `SessionTransformation` 签名上增加负担。
 */
export interface TransformContext {
  /** 宿主注入的进程内 LLM 调用能力（摘要类变换的执行基座）。 */
  llm: LLMClient;
  /** 可选的宿主取消信号；摘要变换应将其传递给 LLM 调用。 */
  signal?: AbortSignal;
}

/**
 * 会话接续变换（Transformation 窄契约）。
 *
 * 对源会话快照施加一次变换，产出下一个 Session 的接续包。
 *
 * 注册/发现定案（ticket 005 收敛项）：不建 manifest / 注册表。官方实现以
 * 静态 import 引用，宿主显式装配时传入具体变换实例；宿主也可替换为任意
 * 自定义变换（接续是协议，策略只是插件）。
 */
export interface SessionTransformation {
  /** 变换唯一标识，如 'agentdev.trim-transcript'、'agentdev.summary'。 */
  id: string;
  /** 执行变换，返回下一个 Session 的接续包。 */
  transform(input: TransformInput, ctx: TransformContext): Promise<SuccessorSeed>;
}
