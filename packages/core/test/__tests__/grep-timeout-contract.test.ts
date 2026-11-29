/**
 * grep 工具超时契约
 *
 * 覆盖：
 * - createGrepTool 声明 timeout：默认值与硬上限同为 30 秒，模型无法放宽
 * - 搜索中超时（经真实 Agent + 执行器链路）：rg 被终止，模型收到明确的超时错误
 * - 探测 ripgrep 期间超时：不再启动搜索进程，避免 rg 无人终止
 * - 用户中断：仍报 Search was aborted，不被超时文案覆盖
 *
 * rg 子进程用假实现替代（child_process.spawn 只拦截 rg，其余命令照常转发）：
 * 搜索进程吐出一行匹配后永不自行结束，终止只可能来自工具的 kill，
 * 断言因此与机器性能、目录规模无关。
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'child_process';
import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from 'node:child_process';
import { Agent } from '../../src/core/agent.js';
import type { LLMClient, LLMResponse, Message, Tool } from '../../src/core/types.js';
import type { ToolExecResult } from '../../src/core/context.js';
import { createGrepTool } from '../../src/features/opencode-basic/tools.js';

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

// ========== 假 rg 子进程 ==========

interface FakeRgChild extends EventEmitter {
  stdout: PassThrough;
  stderr: PassThrough;
  kill: ReturnType<typeof vi.fn<() => boolean>>;
}

function createFakeRgChild(): FakeRgChild {
  const child = new EventEmitter() as FakeRgChild;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn(() => {
    // 对齐真实子进程：kill 之后异步派发 close，不与 kill 的调用栈重入
    setImmediate(() => child.emit('close', null));
    return true;
  });
  return child;
}

/** 当前用例中 spawn 出的假 rg，以及 --version 探测的应答延迟（0 = 立即应答） */
const rig = {
  probe: null as FakeRgChild | null,
  search: null as FakeRgChild | null,
  probeCloseDelayMs: 0,
};

function installFakeRgSpawn(): Promise<void> {
  return vi.importActual<typeof import('child_process')>('child_process').then((actual) => {
    const fakeSpawn = (command: string, args?: readonly string[], options?: SpawnOptionsWithoutStdio) => {
      if (command !== 'rg') {
        return actual.spawn(command, args ?? [], options);
      }
      const child = createFakeRgChild();
      if (args?.includes('--version')) {
        rig.probe = child;
        const respond = () => {
          child.stdout.write('ripgrep 14.1.0');
          child.emit('close', 0);
        };
        if (rig.probeCloseDelayMs > 0) {
          setTimeout(respond, rig.probeCloseDelayMs);
        } else {
          setImmediate(respond);
        }
      } else {
        rig.search = child;
        setImmediate(() => child.stdout.write('dir/a.txt|3|hello needle\n'));
      }
      return child as unknown as ChildProcessWithoutNullStreams;
    };
    vi.mocked(spawn).mockImplementation(fakeSpawn as unknown as typeof spawn);
  });
}

beforeEach(async () => {
  rig.probe = null;
  rig.search = null;
  rig.probeCloseDelayMs = 0;
  await installFakeRgSpawn();
});

// ========== 执行器链路测试装置 ==========

/** 第一轮发起一次 grep 调用，第二轮结束。 */
class GrepCallLLM implements LLMClient {
  async chat(messages: Message[]): Promise<LLMResponse> {
    if (!messages.some(m => m.role === 'tool')) {
      return {
        content: 'Calling grep.',
        toolCalls: [{ id: 'tc_1', name: 'grep', arguments: { pattern: 'needle' } }],
      };
    }
    return { content: 'Done.' };
  }
}

/**
 * 用缩短的超时装配 grep。
 * 生产契约固定 30 秒，测试不改生产值，只在工具对象上覆盖 timeout 声明。
 */
function makeAgentWithGrep(timeoutMs: number): Agent {
  const tool: Tool = { ...createGrepTool('.'), timeout: { defaultMs: timeoutMs, maxMs: timeoutMs } };
  return new Agent({ llm: new GrepCallLLM(), maxTurns: 5, name: 'GrepTimeoutTestAgent', tools: [tool] });
}

function lastToolResult(agent: Agent): ToolExecResult {
  const toolMessages = agent.getContext().getAll().filter(m => m.role === 'tool');
  return JSON.parse(toolMessages[toolMessages.length - 1].content) as ToolExecResult;
}

function errorOf(result: ToolExecResult): string | undefined {
  return (result.result as { error?: string } | undefined)?.error;
}

// ========== 测试用例 ==========

describe('grep 超时契约', () => {
  it('createGrepTool 声明 30 秒超时，默认值与硬上限同值', () => {
    expect(createGrepTool('.').timeout).toEqual({ defaultMs: 30_000, maxMs: 30_000 });
  });

  it('搜索中超时：rg 被终止，模型收到可识别的超时错误', async () => {
    const agent = makeAgentWithGrep(120);
    await agent.onCall('search');

    expect(rig.search).not.toBeNull();
    expect(rig.search!.kill).toHaveBeenCalledTimes(1);

    const result = lastToolResult(agent);
    expect(result.success).toBe(false);
    expect(errorOf(result)).toMatch(/timed out after 120ms/);
  });

  it('探测 ripgrep 期间超时：不再启动搜索进程', async () => {
    // 探测 60ms 后才应答，早于此的 10ms 超时必然落在探测阶段
    rig.probeCloseDelayMs = 60;
    const agent = makeAgentWithGrep(10);
    await agent.onCall('search');

    expect(rig.probe).not.toBeNull();
    expect(rig.search).toBeNull();

    const result = lastToolResult(agent);
    expect(result.success).toBe(false);
    expect(errorOf(result)).toMatch(/timed out after 10ms/);
  });

  it('用户中断：仍报 Search was aborted', async () => {
    const controller = new AbortController();
    const execution = createGrepTool('.').execute(
      { pattern: 'needle' },
      { signal: controller.signal, termination: () => 'user' },
    );
    await vi.waitFor(() => expect(rig.search).not.toBeNull());

    controller.abort();

    await expect(execution).rejects.toThrow('Search was aborted');
    expect(rig.search!.kill).toHaveBeenCalledTimes(1);
  });
});
