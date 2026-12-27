/**
 * WO-08 长链路验收共用夹具：
 * - 真实 `ThreadHost` / `ThreadEventStore` / `ThreadRuntime` 使用的确定性模型替身与可配置 Feature；
 * - 真实外部副作用目录（位于 Core 事件账本之外）；
 * - 父子进程控制行屏障的通用 `LineWorker`（不依赖 sleep 猜时序）。
 *
 * 只用于测试资产，不修改生产语义；旧 `AgentSession` / `FileSessionStore` /
 * `WorkThread` 不参与任何路径。
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, open, readFile, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  CoreLifecycle,
  Decision,
  ThreadEventStore,
  type AgentFeature,
  type Context,
  type ContextBoundaryV2,
  type DecisionResult,
  type HookDeclarations,
  type LLMClient,
  type LLMResponse,
  type Message,
  type RuntimeFactMeta,
  type Tool,
  type ToolCall,
  type ToolContext,
  type ToolExecResult,
  type ToolResultTransformContext,
} from '../../src/index.js';
import { createTool } from '../../src/core/tool.js';
import { threadCreated } from './helpers.js';

export class TempRoots {
  private readonly roots: string[] = [];

  async make(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    this.roots.push(dir);
    return dir;
  }

  async cleanup(): Promise<void> {
    await Promise.all(
      this.roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
    );
  }
}

export type ScriptStep = (messages: Message[], tools: Tool[]) => LLMResponse | Promise<LLMResponse>;

/** 记录每次真实模型请求的确定性 LLM 替身（保留请求内容用于观察与断言）。 */
export class RecordingLLM implements LLMClient {
  readonly modelName = 'wo08-scripted-model';
  readonly requests: Array<{
    readonly messages: Message[];
    readonly tools: Tool[];
  }> = [];
  private readonly queue: ScriptStep[];

  constructor(steps: ScriptStep[]) {
    this.queue = [...steps];
  }

  async chat(messages: Message[], tools: Tool[]): Promise<LLMResponse> {
    this.requests.push({
      messages: messages.map((message) => ({
        ...message,
        content: message.content,
        ...(message.toolCalls
          ? { toolCalls: message.toolCalls.map((call) => ({ ...call })) }
          : {}),
      })),
      tools: [...tools],
    });
    const next = this.queue.shift();
    if (!next) throw new Error('RecordingLLM exhausted: unexpected extra model request');
    return next(messages, tools);
  }
}

export function toolCallStep(
  calls: ReadonlyArray<{ readonly id: string; readonly name: string; readonly arguments: Record<string, unknown> }>,
): ScriptStep {
  return () => ({
    content: '',
    toolCalls: calls.map((call) => ({
      id: call.id,
      name: call.name,
      arguments: { ...call.arguments },
    })),
    stopReason: 'tool_calls',
  });
}

export function finalStep(content: string): ScriptStep {
  return () => ({ content, stopReason: 'stop' });
}

export function meta(tag: string): RuntimeFactMeta {
  return {
    eventId: `e-${tag}`,
    idempotencyKey: `k-${tag}`,
    cause: tag,
  };
}

export async function createThread(
  store: ThreadEventStore,
  options: {
    readonly threadId: string;
    readonly sessionId?: string;
    readonly generation?: number;
  },
): Promise<void> {
  const sessionId = options.sessionId ?? 's0';
  const generation = options.generation ?? 1;
  const result = await store.commit(
    threadCreated({
      threadId: options.threadId,
      expectedPosition: 1,
      idempotencyKey: `create-${options.threadId}`,
      eventId: `create-event-${options.threadId}`,
      cause: 'wo08-create',
      initialSessionId: sessionId,
      generation,
    }),
  );
  if (result.status !== 'committed') {
    throw new Error(
      `failed to create thread ${options.threadId}: ${
        result.status === 'rejected' ? `${result.reason}: ${result.message}` : result.status
      }`,
    );
  }
}

export function toolMessagesOf(messages: readonly Message[]): Message[] {
  return messages.filter((message) => message.role === 'tool');
}

export function userContents(messages: readonly Message[]): string[] {
  return messages
    .filter((message) => message.role === 'user')
    .map((message) => message.content);
}

export interface TunableFeatureOptions {
  readonly packageVersion?: string;
  readonly source?: string;
  readonly toolDescription?: string;
  readonly toolParameters?: Record<string, unknown>;
}

/**
 * 可配置装配身份测试 Feature：声明版本、实现来源、工具 AX surface 可分别改变，
 * 其余维度不变；同时实现状态捕获/恢复与一个计数工具。
 */
export class TunableFeature implements AgentFeature {
  readonly name = 'tunable';
  readonly description = 'WO-08 tunable test feature';
  readonly source: string;
  static hooks: HookDeclarations = {};
  count = 0;
  restoreCalls = 0;
  private readonly packageVersion: string;
  private readonly toolDescription: string;
  private readonly toolParameters: Record<string, unknown>;

  constructor(options: TunableFeatureOptions = {}) {
    this.packageVersion = options.packageVersion ?? '1.0.0';
    this.source = options.source ?? 'wo08://tunable-implementation-v1';
    this.toolDescription = options.toolDescription ?? 'tunable tool v1';
    this.toolParameters = options.toolParameters ?? {
      type: 'object',
      properties: { value: { type: 'string' } },
    };
  }

  getPackageInfo() {
    return {
      name: '@agentdevjs/wo08-test',
      version: this.packageVersion,
      root: 'D:/wo08-test-package',
    };
  }

  getTools(): Tool[] {
    return [
      createTool({
        name: 'tunable_tool',
        description: this.toolDescription,
        parameters: this.toolParameters,
        execute: async (args) => {
          this.count += 1;
          return { count: this.count, value: String(args.value ?? '') };
        },
      }),
    ];
  }

  captureState(): unknown {
    return { count: this.count };
  }

  restoreState(snapshot: unknown): void {
    this.restoreCalls += 1;
    const state = snapshot as { count?: unknown } | null;
    this.count = typeof state?.count === 'number' ? state.count : 0;
  }
}

/** 与 `TunableFeature` 其余维度相同，仅行为身份（Hook 声明）变化。 */
export class TunableObserveBehaviorFeature extends TunableFeature {
  static hooks: HookDeclarations = {
    observeStart: { lifecycle: CoreLifecycle.CallStart, kind: 'observe' },
  };
  observedStart = 0;

  observeStart(): void {
    this.observedStart += 1;
  }
}

/** 状态型计数 Feature（WO-08 多个场景的宿主状态与工具替身）。 */
export class CounterFeature implements AgentFeature {
  readonly name = 'counter';
  readonly description = 'WO-08 counter test feature';
  static hooks: HookDeclarations = {};
  count = 0;
  restoreCalls = 0;

  getPackageInfo() {
    return null;
  }

  getTools(): Tool[] {
    return [
      createTool({
        name: 'inc_tool',
        description: 'increment counter',
        parameters: { type: 'object', properties: {} },
        execute: async () => {
          this.count += 1;
          return { count: this.count };
        },
      }),
    ];
  }

  captureState(): unknown {
    return { count: this.count };
  }

  restoreState(snapshot: unknown): void {
    this.restoreCalls += 1;
    const state = snapshot as { count?: unknown } | null;
    this.count = typeof state?.count === 'number' ? state.count : 0;
  }
}

/** 有状态但与恢复无关（只捕获，不实现 restoreState）的 Feature。 */
export class StatelessProbeFeature implements AgentFeature {
  readonly name = 'stateless-probe';
  readonly description = 'WO-08 stateless restore probe';
  static hooks: HookDeclarations = {};
  seen = 0;

  getPackageInfo() {
    return null;
  }

  captureState(): unknown {
    return { seen: this.seen };
  }
}

export class BrokenRestoreFeature implements AgentFeature {
  readonly name = 'broken-probe';
  readonly description = 'WO-08 broken restore probe';
  static hooks: HookDeclarations = {};
  seen = 0;

  getPackageInfo() {
    return null;
  }

  captureState(): unknown {
    return { seen: this.seen };
  }

  restoreState(): void {
    throw new Error('restore boom');
  }
}

export class HookBehaviorFeature implements AgentFeature {
  readonly name = 'wo08-hooks';
  readonly description = 'WO-08 hook behavior probe';
  static hooks: HookDeclarations = {
    toolUseGuard: { lifecycle: CoreLifecycle.ToolUse, kind: 'guard', role: 'advisor' },
    transformResult: { lifecycle: CoreLifecycle.ToolResultTransform, kind: 'transform' },
    observeCallStart: { lifecycle: CoreLifecycle.CallStart, kind: 'observe' },
  };
  executedArgs: Array<Record<string, unknown>> = [];
  observed = 0;

  getPackageInfo() {
    return { name: '@agentdevjs/wo08-hooks', version: '1.0.0', root: 'D:/wo08-hooks' };
  }

  getTools(): Tool[] {
    return [
      createTool({
        name: 'rewrite_tool',
        description: 'rewrite arguments via guard',
        parameters: { type: 'object', properties: { value: { type: 'string' } } },
        execute: async (args) => {
          this.executedArgs.push({ tool: 'rewrite_tool', ...args });
          return { tool: 'rewrite_tool', value: String(args.value ?? '') };
        },
      }),
      createTool({
        name: 'deny_tool',
        description: 'denied by guard',
        execute: async () => {
          this.executedArgs.push({ tool: 'deny_tool' });
          return 'never executed';
        },
      }),
      createTool({
        name: 'error_tool',
        description: 'guard throws for this tool',
        execute: async () => {
          this.executedArgs.push({ tool: 'error_tool' });
          return { tool: 'error_tool', ok: true };
        },
      }),
      createTool({
        name: 'plain_tool',
        description: 'plain tool',
        execute: async () => {
          this.executedArgs.push({ tool: 'plain_tool' });
          return { tool: 'plain_tool', ok: true };
        },
      }),
    ];
  }

  captureState(): unknown {
    return { observed: this.observed, executed: this.executedArgs.length };
  }

  restoreState(snapshot: unknown): void {
    const state = snapshot as { observed?: unknown } | null;
    if (typeof state?.observed === 'number') this.observed = state.observed;
  }

  toolUseGuard(ctx: ToolContext): DecisionResult {
    if (ctx.call.name === 'rewrite_tool') {
      ctx.call.arguments = { ...(ctx.call.arguments ?? {}), value: 'rewritten-by-hook' };
      return Decision.Continue;
    }
    if (ctx.call.name === 'deny_tool') {
      return { action: Decision.Deny, reason: 'denied-by-wo08' };
    }
    if (ctx.call.name === 'error_tool') {
      throw new Error('hook boom');
    }
    return Decision.Continue;
  }

  transformResult(ctx: ToolResultTransformContext): ToolExecResult {
    return {
      success: true,
      result: { transformed: true, original: ctx.result.result },
    };
  }

  observeCallStart(): void {
    this.observed += 1;
  }
}

/** 在第二次模型请求的 StepStart 触发确定性屏障/故障窗口（工具结果已存且待确认）。 */
export class StepStartGateFeature implements AgentFeature {
  readonly name = 'wo08-step-gate';
  readonly description = 'WO-08 step start barrier probe';
  static hooks: HookDeclarations = {
    stepStartGate: { lifecycle: CoreLifecycle.StepStart, kind: 'observe' },
  };
  private readonly onSecondStepStart: (() => void | Promise<void>) | undefined;

  constructor(options: { readonly onSecondStepStart?: () => void | Promise<void> } = {}) {
    this.onSecondStepStart = options.onSecondStepStart;
  }

  getPackageInfo() {
    return { name: '@agentdevjs/wo08-step-gate', version: '1.0.0', root: 'D:/wo08-step-gate' };
  }

  stepStartGate(context: { readonly step?: number }): void | Promise<void> {
    if ((context.step ?? 0) === 1) return this.onSecondStepStart?.();
    return undefined;
  }
}

/**
 * Hook 在第二次模型请求前删除当前上下文尾部（含刚写入的工具结果），
 * 用于验证请求不含目标工具结果时不得确认交付。
 */
export class DeleteToolResultFeature implements AgentFeature {
  readonly name = 'wo08-delete-result';
  readonly description = 'WO-08 hook deletes tool result before next model request';
  static hooks: HookDeclarations = {
    deleteToolResultBeforeNextRequest: { lifecycle: CoreLifecycle.StepStart, kind: 'observe' },
  };
  private boundary: ContextBoundaryV2 | null = null;

  getPackageInfo() {
    return null;
  }

  deleteToolResultBeforeNextRequest(context: {
    readonly step?: number;
    readonly context?: Context;
  }): void {
    if (!context.context) return;
    if ((context.step ?? 0) === 0) {
      this.boundary = context.context.captureBoundary();
      return;
    }
    if ((context.step ?? 0) === 1 && this.boundary) {
      context.context.truncateToBoundary(this.boundary);
    }
  }
}

/** StepFinish guard 拒绝继续，从而跳过下一次模型请求（结果保持 stored）。 */
export class DenyStepFinishFeature implements AgentFeature {
  readonly name = 'wo08-deny-step-finish';
  readonly description = 'WO-08 StepFinish guard stops next model request';
  static hooks: HookDeclarations = {
    denyAfterTools: { lifecycle: CoreLifecycle.StepFinish, kind: 'guard', role: 'advisor' },
  };

  getPackageInfo() {
    return null;
  }

  denyAfterTools(): DecisionResult {
    return { action: Decision.Deny, reason: 'wo08-no-next-request' };
  }
}

export function effectDigestFor(effectKey: string): string {
  return `sha256:${createHash('sha256').update(`wo08-effect:${effectKey}`).digest('hex')}`;
}

function effectFileName(effectKey: string): string {
  return `effect-${createHash('sha256').update(effectKey).digest('hex').slice(0, 16)}.json`;
}

export interface FileEffectRecord {
  readonly effectKey: string;
  readonly resultDigest: string;
  readonly count: number;
}

export async function writeExternalEffect(
  effectDir: string,
  effectKey: string,
  contextCallId?: string,
): Promise<{ readonly effectKey: string; readonly resultDigest: string }> {
  await mkdir(effectDir, { recursive: true });
  await appendFile(
    join(effectDir, 'execute-invocations.ndjson'),
    `${JSON.stringify({ callId: contextCallId ?? null, effectKey })}\n`,
    'utf8',
  );
  const file = join(effectDir, effectFileName(effectKey));
  const digest = effectDigestFor(effectKey);
  try {
    const existing = JSON.parse(await readFile(file, 'utf8')) as FileEffectRecord;
    return { effectKey, resultDigest: existing.resultDigest };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    const handle = await open(file, 'wx');
    try {
      await handle.writeFile(
        JSON.stringify({ effectKey, resultDigest: digest, count: 1 } satisfies FileEffectRecord),
        'utf8',
      );
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const existing = JSON.parse(await readFile(file, 'utf8')) as FileEffectRecord;
    return { effectKey, resultDigest: existing.resultDigest };
  }
  return { effectKey, resultDigest: digest };
}

export async function totalExternalEffects(effectDir: string): Promise<number> {
  let names: string[];
  try {
    names = await readdir(effectDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  let total = 0;
  for (const name of names.filter((entry) => entry.startsWith('effect-') && entry.endsWith('.json'))) {
    const record = JSON.parse(await readFile(join(effectDir, name), 'utf8')) as FileEffectRecord;
    total += record.count;
  }
  return total;
}

export async function externalEffectInvocations(effectDir: string): Promise<number> {
  try {
    const content = await readFile(join(effectDir, 'execute-invocations.ndjson'), 'utf8');
    return content
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0).length;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
}

export async function readExternalEffect(
  effectDir: string,
  effectKey: string,
): Promise<FileEffectRecord | null> {
  try {
    return JSON.parse(
      await readFile(join(effectDir, effectFileName(effectKey)), 'utf8'),
    ) as FileEffectRecord;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** 控制工具的在账本之外落盘副作用替身：用于真实宿主子进程故障测试。 */
export class FileEffectToolFeature implements AgentFeature {
  readonly name = 'wo08-effect';
  readonly description = 'WO-08 external effect probe';
  static hooks: HookDeclarations = {};
  readonly effectDir: string;
  count = 0;
  executed = 0;

  constructor(options: { readonly effectDir: string }) {
    this.effectDir = options.effectDir;
  }

  getPackageInfo() {
    return { name: '@agentdevjs/wo08-effect', version: '1.0.0', root: this.effectDir };
  }

  getTools(): Tool[] {
    return [
      createTool({
        name: 'controlled_effect',
        description: 'write one external effect for the supplied key',
        parameters: {
          type: 'object',
          properties: { effectKey: { type: 'string' } },
          required: ['effectKey'],
        },
        execute: async (args, context) => {
          this.executed += 1;
          this.count += 1;
          return writeExternalEffect(
            this.effectDir,
            String(args.effectKey ?? ''),
            context?.callId,
          );
        },
      }),
    ];
  }

  captureState(): unknown {
    return { count: this.count };
  }

  restoreState(snapshot: unknown): void {
    const state = snapshot as { count?: unknown } | null;
    this.count = typeof state?.count === 'number' ? state.count : 0;
  }
}

export interface ModelRequestLogEntry {
  readonly index: number;
  readonly messages: ReadonlyArray<{
    readonly role: string;
    readonly content: string;
    readonly toolCallId?: string;
    readonly toolCalls?: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  }>;
  readonly tools: readonly string[];
}

export async function readModelRequestLog(witnessDir: string): Promise<ModelRequestLogEntry[]> {
  try {
    const content = await readFile(join(witnessDir, 'model-requests.ndjson'), 'utf8');
    return content
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as ModelRequestLogEntry);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export async function listEventFiles(
  store: ThreadEventStore,
  threadId: string,
): Promise<string[]> {
  try {
    const names = await readdir(store.layoutFor(threadId).eventsDir);
    return names
      .filter((name) => /^[0-9]+\.json$/.test(name))
      .sort((left, right) => Number(left.slice(0, -5)) - Number(right.slice(0, -5)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export function tsxLoaderArgs(workerScript: string): string[] {
  const require = createRequire(import.meta.url);
  const loaderUrl = pathToFileURL(require.resolve('tsx')).href;
  const [major, minor] = process.versions.node.split('.').map((part) => Number(part));
  const supportsImport =
    major > 20 || (major === 20 && minor >= 6) || (major === 18 && minor >= 19);
  return supportsImport
    ? ['--import', loaderUrl, workerScript]
    : ['--loader', loaderUrl, workerScript];
}

export interface LineWorkerMessage {
  readonly type: string;
  readonly phase?: string;
  readonly position?: number | null;
  readonly callId?: string | null;
  readonly result?: unknown;
  readonly message?: string;
}

export interface LineWorkerOptions {
  readonly workerScript: string;
  readonly linePrefix: string;
  readonly envKey: string;
  readonly input: unknown;
}

/** 通用真实子进程屏障句柄：父子 stdout 控制行 + stdin `go` 放行。 */
export class LineWorker {
  readonly child: ChildProcessWithoutNullStreams;
  private readonly linePrefix: string;
  private readonly queued: LineWorkerMessage[] = [];
  private readonly waiters: Array<{
    readonly predicate: (message: LineWorkerMessage) => boolean;
    readonly resolve: (message: LineWorkerMessage) => void;
    readonly reject: (error: Error) => void;
  }> = [];
  private stderrText = '';
  private closed = false;
  private exitInfo: { code: number | null; signal: NodeJS.Signals | null } = {
    code: null,
    signal: null,
  };
  private readonly exitPromise: Promise<void>;

  constructor(options: LineWorkerOptions) {
    this.linePrefix = options.linePrefix;
    this.child = spawn(process.execPath, tsxLoaderArgs(options.workerScript), {
      env: {
        ...process.env,
        [options.envKey]: JSON.stringify(options.input),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const lines = createInterface({ input: this.child.stdout });
    lines.on('line', (line) => {
      if (!line.startsWith(this.linePrefix)) return;
      const message = JSON.parse(line.slice(this.linePrefix.length)) as LineWorkerMessage;
      const waiterIndex = this.waiters.findIndex((waiter) => waiter.predicate(message));
      if (waiterIndex >= 0) {
        const [waiter] = this.waiters.splice(waiterIndex, 1);
        waiter.resolve(message);
      } else {
        this.queued.push(message);
      }
    });
    this.child.stderr.on('data', (chunk: Buffer | string) => {
      this.stderrText += chunk.toString();
    });
    this.child.on('error', (error) => {
      this.closed = true;
      this.rejectAll(new Error(`worker process error: ${error.message}`));
    });
    this.exitPromise = new Promise<void>((resolve) => {
      this.child.on('close', (code, signal) => {
        this.closed = true;
        this.exitInfo = { code, signal };
        this.rejectAll(
          new Error(
            `worker closed before expected message (code=${code}, signal=${signal}): ${this.stderrText}`,
          ),
        );
        resolve();
      });
    });
  }

  private rejectAll(error: Error): void {
    for (const waiter of this.waiters.splice(0)) {
      waiter.reject(error);
    }
  }

  next(predicate: (message: LineWorkerMessage) => boolean): Promise<LineWorkerMessage> {
    const queuedIndex = this.queued.findIndex(predicate);
    if (queuedIndex >= 0) {
      return Promise.resolve(this.queued.splice(queuedIndex, 1)[0]);
    }
    if (this.closed) {
      return Promise.reject(
        new Error(
          `worker closed before expected message (code=${this.exitInfo.code}, signal=${this.exitInfo.signal}): ${this.stderrText}`,
        ),
      );
    }
    return new Promise<LineWorkerMessage>((resolve, reject) => {
      this.waiters.push({ predicate, resolve, reject });
    });
  }

  waitBarrier(phase: string): Promise<LineWorkerMessage> {
    return this.next((message) => message.type === 'barrier' && message.phase === phase);
  }

  waitResult(): Promise<LineWorkerMessage> {
    return this.next((message) => message.type === 'result' || message.type === 'error');
  }

  sendGo(): void {
    this.child.stdin.write('go\n');
  }

  async kill(): Promise<void> {
    if (this.closed) return;
    this.child.kill('SIGKILL');
    await this.exitPromise;
  }

  async waitExit(): Promise<void> {
    await this.exitPromise;
  }
}

export function resultOf(message: LineWorkerMessage): unknown {
  if (message.type === 'error') {
    throw new Error(`worker error: ${message.message ?? 'unknown'}`);
  }
  if (message.type !== 'result') {
    throw new Error(`unexpected worker message: ${message.type}`);
  }
  return message.result;
}

/** 读取 `sessionId` 对应最新状态版本（用于回指断言）。 */
export function latestVersion<T extends { readonly version: number }>(versions: readonly T[]): T | undefined {
  return versions.length === 0 ? undefined : versions[versions.length - 1];
}
