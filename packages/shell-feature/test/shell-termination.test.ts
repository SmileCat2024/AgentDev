/**
 * shell 工具终止收集与 <shell_metadata> 测试（ticket 024 / ADR-0005；bg 化后契约更新）
 *
 * 覆盖：
 * - bash/powershell 三态语义：
 *   1) 未配置 registry 时，超时降级 kill + drain，结果含部分输出与元数据块；
 *   2) 配置 registry 时，超时转后台且进程继续运行；
 *   3) 用户打断（signal aborted）→ kill + drain，正常完成 → 干净输出。
 * - bash/powershell 的 timeout 契约都为固定预算（无 fromArg，对模型不可见不可调）；
 *   超预算不终止进程，转入共享后台任务表
 * - 元数据字段：terminated / reason / durationMs / exitCode(null when killed) /
 *   outputBytes / truncated / logPath（终止态无条件落盘）
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent, BackgroundAccess, isWithDisplayResult } from '@agentdevjs/core';
import type { LLMClient, LLMResponse, Message, ToolExecutionContext, ToolTerminationReason } from '@agentdevjs/core';
import {
  createShellCommandTool,
  createPowerShellTool,
  findGitBashPath,
  findPowerShellPath,
} from '../src/index.js';

const workdir = mkdtempSync(join(tmpdir(), 'agentdev-shell-024-'));
afterAll(async () => {
  const deadline = Date.now() + 5_000;
  while (true) {
    try {
      rmSync(workdir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
});

/** 构造模拟 executor 注入的 toolContext（ticket 023 合并 signal 契约）。 */
function makeContext(opts: {
  terminateAfterMs?: number;
  reason?: ToolTerminationReason;
  /** 仅在就绪标记文件出现后开始终止计时，避免固定延时与进程启动竞态。 */
  startTerminationOnReadyFile?: string;
} = {}): ToolExecutionContext & { controller: AbortController } {
  const controller = new AbortController();
  let reason: ToolTerminationReason | null = opts.reason ?? null;
  let deadline: number | null = null;
  const triggerTermination = () => {
    reason = opts.reason ?? 'timeout';
    deadline = Date.now() + 1000;
    controller.abort();
  };
  if (opts.terminateAfterMs !== undefined) {
    if (opts.startTerminationOnReadyFile) {
      const poll = setInterval(() => {
        if (!existsSync(opts.startTerminationOnReadyFile!)) return;
        clearInterval(poll);
        setTimeout(triggerTermination, opts.terminateAfterMs).unref();
      }, 10);
      poll.unref();
    } else {
      setTimeout(triggerTermination, opts.terminateAfterMs).unref();
    }
  }
  return {
    controller,
    signal: controller.signal,
    termination: () => reason,
    terminationDeadline: () => deadline,
    callId: 'tc_test_1',
  };
}

/** 等待被测命令写出就绪标记，避免用固定延时猜测子进程启动/首行输出完成。 */
async function waitForReadyFile(path: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for shell readiness file: ${path}`);
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

/** 解析结果尾部的 <shell_metadata> 块。 */
function parseMetadata(output: string): Record<string, unknown> {
  const m = output.match(/<shell_metadata>\s*\n([\s\S]*?)\n\s*<\/shell_metadata>/);
  expect(m, 'output should contain a <shell_metadata> block').toBeTruthy();
  const fields: Record<string, unknown> = {};
  for (const line of m![1]!.split('\n')) {
    const kv = line.match(/^([\w]+):\s*(.*)$/);
    if (kv) fields[kv[1]!] = kv[2];
  }
  return fields;
}

const bashPath = findGitBashPath();
const BASH_SKIP = !bashPath ? 'bash not available' : false;
// powershell 三态测试依赖本机 pwsh 二进制；未安装时跳过（与 bash 的 skip 策略对称）
const PS_SKIP = !findPowerShellPath() ? 'powershell not available' : false;

class ShellIntegrationLLM implements LLMClient {
  public readonly observedToolResults: string[] = [];

  async chat(messages: Message[]): Promise<LLMResponse> {
    const toolMessage = messages.find(message => message.role === 'tool');
    if (!toolMessage) {
      return {
        content: 'Run the shell command.',
        toolCalls: [{
          id: 'shell-integration-call',
          name: 'bash',
          arguments: { command: 'for i in 1 2 3 4 5; do echo "integration-tick-$i"; sleep 0.3; done' },
        }],
      };
    }
    this.observedToolResults.push(toolMessage.content);
    return { content: 'I received the shell result.' };
  }
}

// ===========================================================================
// bash 三态
// ===========================================================================

describe.skipIf(BASH_SKIP)('bash 终止收集与元数据（ticket 024）', () => {
  // 每个进程的第一条托管命令要等托管进程冷启动（PowerShell + Add-Type，本机实测
  // 约 0.3–0.4 秒）：这段耗时落在被测命令 300ms 预算里，首行输出就赶不上预算。
  // 先跑一条 trivial 命令把托管进程拉起来，被测命令只需承担自己的启动开销。
  beforeAll(async () => {
    const warmup = createShellCommandTool('warm-up bash', { workdir, bashPath });
    const output = await warmup.execute({ command: 'echo warm-up' }, makeContext()) as string;
    expect(output).toContain('warm-up');
  }, 30_000);

  it('经 Agent executor：模型收到部分输出、shell_metadata 与 timeout reason', async () => {
    const llm = new ShellIntegrationLLM();
    const bash = createShellCommandTool('test bash', {
      workdir,
      bashPath,
      timeoutMs: 300,
    });
    const agent = new Agent({ llm, maxTurns: 3, name: 'ShellIntegrationAgent', tools: [bash] });

    const outcome = await agent.onCallDetailed('run integration shell command');

    expect(outcome.status).toBe('completed');
    expect(llm.observedToolResults).toHaveLength(1);
    expect(llm.observedToolResults[0]).toContain('integration-tick-1');
    expect(llm.observedToolResults[0]).toContain('<shell_metadata>');
    expect(llm.observedToolResults[0]).toContain('reason: timeout');
    expect(llm.observedToolResults[0]).not.toContain('Interrupted by user');
  }, 15_000);

  it('经 Agent executor：手动 interrupt 也保留部分输出并标记 user', async () => {
    let toolStarted = false;
    const readyName = `.shell-ready-agent-user-${Date.now()}`;
    const readyFile = join(workdir, readyName);
    const llm: LLMClient = {
      async chat(messages: Message[]): Promise<LLMResponse> {
        if (!messages.some(message => message.role === 'tool')) {
          toolStarted = true;
          return {
            content: 'Run the shell command.',
            toolCalls: [{
              id: 'shell-user-interrupt-call',
              name: 'bash',
              arguments: { command: `echo user-before; printf ready > '${readyName}'; sleep 30` },
            }],
          };
        }
        return { content: 'I received the interrupted shell result.' };
      },
    };
    const bash = createShellCommandTool('test bash', {
      workdir,
      bashPath,
      timeoutMs: 60_000,
    });
    const agent = new Agent({ llm, maxTurns: 3, name: 'ShellUserInterruptAgent', tools: [bash] });
    const callPromise = agent.onCallDetailed('run and interrupt shell command');

    while (!toolStarted) await new Promise(resolve => setTimeout(resolve, 2));
    // LLM 返回后 executor 还需 spawn 子进程；等待子进程写出就绪标记再打断。
    await waitForReadyFile(readyFile);
    expect(agent.interrupt()).toBe(true);

    const outcome = await callPromise;
    const toolMessage = agent.getContext().getAll().find(message => message.role === 'tool');
    expect(outcome.status).toBe('cancelled');
    expect(toolMessage?.content).toContain('user-before');
    expect(toolMessage?.content).toContain('<shell_metadata>');
    expect(toolMessage?.content).toContain('reason: user');
    expect(toolMessage?.content).not.toBe('{"success":false,"result":{"error":"Interrupted by user"}}');
  }, 15_000);

  it('经 Agent executor：超时 + registry → 转后台文案，进程存活（新契约主路径）', async () => {
    const { BgRegistry } = await import('../src/bg-core.js');
    const { BackgroundAccess } = await import('@agentdevjs/core');
    const deliveries: WakeupDeliveryEvent[] = [];
    const registry = new BgRegistry({ enableExitGuard: false });
    const access = new BackgroundAccess({
      source: 'shell',
      deliver: async (event) => { deliveries.push(event); },
      aggregationWindowMs: 250,
    });
    const llm = new ShellIntegrationLLM();
    const bash = createShellCommandTool('test bash', {
      workdir,
      bashPath,
      timeoutMs: 300,
      registry,
      access,
    });
    const agent = new Agent({ llm, maxTurns: 3, name: 'ShellBgAdoptAgent', tools: [bash] });

    const outcome = await agent.onCallDetailed('run integration shell command');

    expect(outcome.status).toBe('completed');
    expect(llm.observedToolResults).toHaveLength(1);
    expect(llm.observedToolResults[0]).toContain('已转为后台任务');
    expect(llm.observedToolResults[0]).toContain('完整结果会立即送达');
    const running = registry.list().filter((t) => t.status === 'running');
    expect(running).toHaveLength(1);
    expect(running[0]!.inheritedPace).toBe(true);
    registry.kill(running[0]!.id); // 清理：不等通知管线
    await new Promise((r) => setTimeout(r, 200));
  }, 15_000);

  it('超时：返回已积累的部分输出 + 元数据块（terminated/reason=timeout/exitCode=null/logPath）', async () => {
    const tool = createShellCommandTool('test bash', { workdir });
    const readyName = `.shell-ready-timeout-${Date.now()}`;
    const readyFile = join(workdir, readyName);
    // 慢速滴流输出，永不自行退出；先等首行就绪，再由框架侧 300ms 触发合并 signal
    const ctx = makeContext({ terminateAfterMs: 300, startTerminationOnReadyFile: readyFile });
    const result = await tool.execute(
      { command: `echo "tick 1"; printf ready > '${readyName}'; for i in 2 3 4 5; do echo "tick $i"; sleep 0.3; done` },
      ctx,
    ) as string;

    expect(result).toContain('tick');
    expect(result).toContain('<shell_metadata>');
    const meta = parseMetadata(result);
    expect(meta['terminated']).toBe('true');
    expect(meta['reason']).toBe('timeout');
    expect(meta['exitCode']).toBe('null');
    expect(Number(meta['durationMs'])).toBeGreaterThanOrEqual(250);
    expect(Number(meta['outputBytes'])).toBeGreaterThan(0);
    // 终止态必须落盘完整已积累输出
    expect(meta['truncated']).toBe('false');
    const logPath = String(meta['logPath']);
    expect(logPath).toContain('bash-output-');
    expect(existsSync(logPath)).toBe(true);
    expect(readFileSync(logPath, 'utf-8')).toContain('tick 1');
  }, 15_000);

  it('用户打断：kill 后 resolve，reason=user', async () => {
    const tool = createShellCommandTool('test bash', { workdir });
    const readyName = `.shell-ready-user-${Date.now()}`;
    const readyFile = join(workdir, readyName);
    const ctx = makeContext({ reason: 'user' });
    const execution = tool.execute(
      { command: `echo before-stop; printf ready > '${readyName}'; sleep 30` },
      ctx,
    ) as Promise<string>;
    await waitForReadyFile(readyFile);
    ctx.controller.abort();
    const result = await execution;

    expect(result).toContain('before-stop');
    const meta = parseMetadata(result);
    expect(meta['terminated']).toBe('true');
    expect(meta['reason']).toBe('user');
    expect(meta['exitCode']).toBe('null');
    expect(existsSync(String(meta['logPath']))).toBe(true);
  }, 15_000);

  it('正常完成：干净输出，无元数据块', async () => {
    const tool = createShellCommandTool('test bash', { workdir });
    const ctx = makeContext();
    const result = await tool.execute({ command: `echo hello-normal` }, ctx) as string;

    expect(result).toContain('hello-normal');
    expect(result).not.toContain('<shell_metadata>');
  }, 15_000);

  it('bash timeout 契约：固定预算对模型不可见不可调（无 fromArg）', () => {
    const tool = createShellCommandTool('test bash', { workdir });
    expect(tool.name).toBe('bash');
    expect(tool.timeout).toEqual({
      defaultMs: 20_000,
      maxMs: 20_000,
    });
  });

  it('执行前 signal 已 aborted：立即返回空输出的终止结果', async () => {
    const tool = createShellCommandTool('test bash', { workdir });
    const ctx = makeContext();
    ctx.controller.abort();
    (ctx as { termination?: () => ToolTerminationReason | null }).termination = () => 'user';
    const result = await tool.execute({ command: `echo should-not-run` }, ctx) as string;

    expect(result).not.toContain('should-not-run');
    expect(result).toContain('<shell_metadata>');
    const meta = parseMetadata(result);
    expect(meta['terminated']).toBe('true');
    expect(meta['reason']).toBe('user');
  }, 15_000);
});

// ===========================================================================
// powershell 与 bash 逐项对齐
// ===========================================================================

describe('powershell 与 bash 的前台/后台语义对齐', () => {
  it('工具契约：两者都使用不可调的固定前台预算', () => {
    const ps = createPowerShellTool('test ps', { workdir });
    expect(ps.name).toBe('powershell');
    expect(ps.render).toBeDefined();
    expect(ps.timeout).toEqual({ defaultMs: 20_000, maxMs: 20_000 });
    const bash = createShellCommandTool('test bash', { workdir });
    expect(bash.timeout).toEqual({ defaultMs: 20_000, maxMs: 20_000 });
  });

  it.skipIf(PS_SKIP)('超时：不终止 PowerShell，而是转入共享后台任务表', async () => {
    let finalizedResolve!: () => void;
    const finalized = new Promise<void>((resolve) => { finalizedResolve = resolve; });
    const registry = new (await import('../src/index.js')).BgRegistry({
      enableExitGuard: false,
      observer: (event) => {
        if (event.kind === 'finalized') finalizedResolve();
      },
    });
    const access = new BackgroundAccess({
      source: 'shell',
      deliver: async () => {},
      aggregationWindowMs: 1,
      onWorkRelease: () => registry.trimDone(),
    });
    try {
      const tool = createPowerShellTool('test ps', {
        workdir,
        psPath: findPowerShellPath()!,
        timeoutMs: 200,
        registry,
        access,
      });
      const ctx = makeContext({ terminateAfterMs: 200 });
      const raw = await tool.execute(
        { command: `Start-Sleep -Milliseconds 1000; Write-Output ps-survived` },
        ctx,
      );
      expect(isWithDisplayResult(raw)).toBe(true);
      const result = raw as { text: string; display: { kind: string; taskId: string } };
      expect(result.text).toContain('已转为后台任务');
      expect(result.display.kind).toBe('bg-started');
      const task = registry.get(result.display.taskId);
      expect(task?.status).toBe('running');
      expect(task?.command).toContain('ps-survived');
      registry.kill(result.display.taskId);
      await finalized;
    } finally {
      access.dispose();
      registry.dispose();
    }
  }, 15_000);

  it.skipIf(PS_SKIP)('用户打断：kill 后 resolve（reason=user），与 bash 同构', async () => {
    const tool = createPowerShellTool('test ps', { workdir });
    // 打断时机要落在首行输出到达之后：托管路径下 PowerShell 的首行输出实测约
    // 200–400ms（启动层 + Job 登记 + pwsh 启动），固定 200ms 会赶在输出之前
    // （interrupt 后 outputBytes=0）。对齐同文件 bash 变体的做法，用固定等待并
    // 留出高负载余量。
    const ctx = makeContext({ terminateAfterMs: 1_200, reason: 'user' });
    const result = await tool.execute(
      { command: `"before-stop"; Start-Sleep -Seconds 30` },
      ctx,
    ) as string;

    expect(result).toContain('before-stop');
    const meta = parseMetadata(result);
    expect(meta['terminated']).toBe('true');
    expect(meta['reason']).toBe('user');
  }, 15_000);

  it.skipIf(PS_SKIP)('正常完成：无元数据块，与 bash 同构', async () => {
    const tool = createPowerShellTool('test ps', { workdir });
    const ctx = makeContext();
    const result = await tool.execute({ command: `Write-Output ps-normal` }, ctx) as string;

    expect(result).toContain('ps-normal');
    expect(result).not.toContain('<shell_metadata>');
  }, 15_000);
});

// ===========================================================================
// 前台预算由 executor 注入 signal，工具只消费固定 timeout 契约
// ===========================================================================

describe('args.timeout clamp（ticket 023 executor 职责，工具侧仅声明契约）', () => {
  it('timeout 参数不再被工具消费：execute 不读取 args.timeout', async () => {
    // 工具 execute 的 args 解构只取 command；timeout 完全由 executor clamp 后
    // 经合并 signal 表达。此处验证传非法 timeout 不影响正常执行。
    const tool = createShellCommandTool('test bash', { workdir });
    const ctx = makeContext();
    const result = await tool.execute(
      { command: `echo clamp-ok`, timeout: 'not-a-number' },
      ctx,
    ) as string;
    expect(result).toContain('clamp-ok');
  }, 15_000);
});

// ===========================================================================
// manifest 配置项
// ===========================================================================

describe('manifest 配置（前台预算契约，bg 化后更新）', () => {
  it('getFeatureManifest 声明 defaultTimeoutMs（前台固定预算，默认 20s）且 maxTimeoutMs 已移除', async () => {
    const { ShellFeature } = await import('../src/index.js');
    const feature = new ShellFeature({ workdir });
    const manifest = feature.getFeatureManifest();
    expect(manifest).toBeTruthy();
    const props = manifest!.settings!.properties;
    expect(props['defaultTimeoutMs']).toMatchObject({
      type: 'number',
      default: 20_000,
      min: 1_000,
      max: 600_000,
    });
    expect(props['maxTimeoutMs']).toBeUndefined();
  });
});
