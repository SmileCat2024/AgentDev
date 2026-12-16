/**
 * Summary 官方变换测试（ticket 006）。
 *
 * 覆盖：提示词构建、<analysis>/<summary> 剥离、重要文件/技能扫描，
 * 以及 Summary / Trim-Transcript-with-Summary 两个变换实现（用 mock LLM）。
 */

import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import type { AgentSessionSnapshot } from '../src/core/session-store.js';
import {
  buildSummaryPrompt,
  stripCompactAnalysis,
  scanFilesAndSkills,
  buildSummarySeedMessage,
  generateSummaryText,
  SummaryTransformation,
  TrimTranscriptWithSummaryTransformation,
} from '../src/core/continuity/transforms/index.js';
import type { TransformContext } from '../src/core/continuity/index.js';
import { CONTINUITY_PACKAGE_SCHEMA_VERSION } from '../src/core/continuity/package.js';

function makeSnapshot(messages: any[]): AgentSessionSnapshot {
  return {
    version: 1,
    sessionId: 's1',
    savedAt: 0,
    agentType: 'test',
    runtime: {
      initialized: true,
      callIndex: 0,
      context: { messages } as any,
      featureStates: [],
    },
    rollbackHistory: [],
  } as any;
}

function makeLLM(summaryText: string): TransformContext['llm'] {
  return {
    async chat() {
      return { content: summaryText, stopReason: 'end_turn' } as any;
    },
  } as any;
}

describe('buildSummaryPrompt', () => {
  it('returns base prompt by default', () => {
    const prompt = buildSummaryPrompt({});
    assert.ok(prompt.includes('你的任务是为当前对话创建一份详细摘要'));
    assert.ok(!prompt.includes('额外压缩指令'));
  });

  it('requires evidence boundaries for status claims and conclusions', () => {
    const prompt = buildSummaryPrompt({});
    assert.ok(prompt.includes('绑定结论的主语、适用范围和依据'));
    assert.ok(prompt.includes('已完成”“已修复”“已验证”“测试通过'));
    assert.ok(prompt.includes('计划、尝试、推测、已完成和已验证'));
    assert.ok(prompt.includes('主体和作用域'));
  });

  it('appends additional instructions', () => {
    const prompt = buildSummaryPrompt({ additionalInstructions: 'focus on tests' });
    assert.ok(prompt.includes('额外压缩指令\nfocus on tests'));
  });

  it('uses trim-appended variant when requested', () => {
    const prompt = buildSummaryPrompt({ trimAppended: true });
    assert.ok(prompt.includes('工具调用记录中的参数细节和返回内容可能不会继续保留'));
  });
});

describe('stripCompactAnalysis', () => {
  it('strips analysis and summary wrappers', () => {
    const raw = '<analysis>thinking...</analysis>\n<summary>final summary</summary>';
    assert.equal(stripCompactAnalysis(raw), 'final summary');
  });

  it('returns body when no summary wrapper', () => {
    assert.equal(stripCompactAnalysis('plain text'), 'plain text');
  });

  it('returns empty for empty input', () => {
    assert.equal(stripCompactAnalysis(''), '');
  });
});

describe('scanFilesAndSkills', () => {
  it('collects named slash activations from metadata and deduplicates against invoke_skill', () => {
    const result = scanFilesAndSkills([
      { role: 'system', source: 'skill', tag: { kind: 'skill-activation', skill: 'slash' }, content: 'opaque' },
      { role: 'system', source: 'handoff-seed', tag: { kind: 'skill-activation', skill: 'restored' }, content: 'opaque' },
      { role: 'assistant', toolCalls: [{ name: 'invoke_skill', arguments: { skill: 'slash' } }] },
      { role: 'system', source: 'other', content: '[技能激活：fake]', tag: { kind: 'skill-activation', skill: 'fake' } },
      { role: 'user', content: '[技能激活：fake]' },
      { role: 'system', source: 'skill', content: 'legacy without name' },
    ]);
    assert.deepEqual(result.skills, ['slash', 'restored']);
  });
  it('collects important files, skills and ranges from assistant tool calls', () => {
    const messages = [
      { role: 'assistant', toolCalls: [
        { name: 'read', arguments: { filePath: 'a.ts', offset: 10, limit: 20 } },
        { name: 'write', arguments: { filePath: 'b.ts' } },
        { name: 'invoke_skill', arguments: { skill: 'xlsx' } },
        { name: 'grep', arguments: { pattern: 'x' } },
      ] },
      { role: 'user', content: 'hello' },
    ];
    const result = scanFilesAndSkills(messages);
    assert.deepEqual(result.files.sort(), ['a.ts', 'b.ts']);
    assert.deepEqual(result.skills, ['xlsx']);
    assert.deepEqual(result.fileRanges, { 'a.ts': '10-29' });
  });
});

describe('buildSummarySeedMessage', () => {
  it('wraps summary text in a system seed message', () => {
    const msg = buildSummarySeedMessage('summary body');
    assert.equal(msg.role, 'system');
    assert.ok(msg.content.includes('summary body'));
    assert.equal(msg.turn, 0);
  });
});

describe('generateSummaryText message construction', () => {
  function captureLLM(): { llm: TransformContext['llm']; captured: { messages: any[]; tools: any[]; options?: any } } {
    const captured: { messages: any[]; tools: any[]; options?: any } = { messages: [], tools: [] };
    const llm = {
      async chat(messages: any[], tools: any[], options?: any) {
        captured.messages = messages;
        captured.tools = tools;
        captured.options = options;
        return { content: 'summary text', stopReason: 'end_turn' } as any;
      },
    } as any;
    return { llm, captured };
  }

  it('replaces head static system prefix with role preamble + prompt, keeps mid-conversation systems, ends with user anchor', async () => {
    const { llm, captured } = captureLLM();
    const snapshot = makeSnapshot([
      { role: 'system', content: '你是某工作空间的执行 agent，负责自主交付' },
      { role: 'system', content: '# CLAUDE.md\n项目引导文档...' },
      { role: 'user', content: '开始任务', turn: 0 },
      { role: 'system', tag: 'folded-tool-activity', content: '[Folded tool activity] read(a.ts)', turn: 0 },
      { role: 'assistant', content: '完成', turn: 0 },
    ]);
    await generateSummaryText({ llm }, snapshot, buildSummaryPrompt({ trimAppended: true }));
    const { messages, tools } = captured;

    // 唯一的头部 system：身份澄清前缀 + 摘要提示词
    assert.equal(messages[0].role, 'system');
    assert.ok(messages[0].content.includes('不是你与任何人的真实交互'));
    assert.ok(messages[0].content.includes('你的任务是为当前对话创建一份详细摘要'));
    // 头部静态 system（身份设定 / CLAUDE.md）被剥离
    const leaked = messages.filter((m) => m.content?.includes('执行 agent') || m.content?.includes('CLAUDE.md'));
    assert.equal(leaked.length, 0);
    // 对话主体保留，中途动态 system（folded-tool-activity）保留
    assert.ok(messages.some((m) => m.content === '开始任务'));
    assert.ok(messages.some((m) => m.tag === 'folded-tool-activity'));
    // 末尾 user 锚定
    const last = messages[messages.length - 1];
    assert.equal(last.role, 'user');
    assert.ok(last.content.includes('会话记录到此为止'));
    // 空工具集
    assert.deepEqual(tools, []);
  });

  it('keeps handoff-seed and thread notes that sit right after the static head prefix', async () => {
    // 接续会话的真实头部形态：静态前缀（身份 + memory 环境文档）之后紧跟
    // handoff-seed × N 与 thread 接续说明。这些是摘要素材，必须保留；
    // 一旦被当作「连续 system」剥离，请求会以 assistant 开头，
    // Anthropic 编译要求首条非 system 为 user，接续链路整体失败。
    const { llm, captured } = captureLLM();
    const snapshot = makeSnapshot([
      { role: 'system', content: '你是某工作空间的执行 agent' },
      { role: 'system', content: '# AGENT.md 环境文档', source: 'memory' },
      { role: 'system', content: '以下是前一会话的工作摘要', source: 'handoff-seed' },
      { role: 'system', content: '重要文件路径列表', source: 'handoff-seed' },
      { role: 'system', content: '上下文已精简接续', source: 'thread' },
      { role: 'assistant', content: '接续进度核对', turn: 0 },
      { role: 'tool', toolCallId: 'tc1', content: 'file body', turn: 0 },
      { role: 'assistant', content: '继续', turn: 0 },
    ]);
    await generateSummaryText({ llm }, snapshot, buildSummaryPrompt({}));
    const { messages } = captured;

    // 静态前缀仍被替换为唯一 system 前缀
    assert.equal(messages[0].role, 'system');
    assert.ok(!messages.some((m) => m.content?.includes('执行 agent')));
    assert.ok(!messages.some((m) => m.content?.includes('AGENT.md 环境文档')));
    // 头部紧邻接续素材保留
    assert.ok(messages.some((m) => m.content === '以下是前一会话的工作摘要'));
    assert.ok(messages.some((m) => m.content === '重要文件路径列表'));
    assert.ok(messages.some((m) => m.content === '上下文已精简接续'));
    // 这些素材仍在头部位置（第一条 assistant 之前），编译时汇入首个 user turn
    const firstAssistantIndex = messages.findIndex((m) => m.role === 'assistant');
    assert.ok(firstAssistantIndex > 0);
    const seedIndex = messages.findIndex((m) => m.content === '以下是前一会话的工作摘要');
    assert.ok(seedIndex < firstAssistantIndex, '接续种子应在第一条 assistant 之前，才能作为首个 user turn 的提醒发给模型');
  });

  it('forwards the transform cancellation signal to the non-streaming LLM call', async () => {
    const { llm, captured } = captureLLM();
    const signal = new AbortController().signal;
    const snapshot = makeSnapshot([{ role: 'user', content: '继续', turn: 0 }]);
    await generateSummaryText({ llm, signal }, snapshot, buildSummaryPrompt({}));
    assert.equal(captured.options?.noStream, true);
    assert.equal(captured.options?.signal, signal);
  });

  it('injects tool results as tagged system messages with call signatures and truncation', async () => {
    const { llm, captured } = captureLLM();
    const longOutput = 'x'.repeat(3000);
    const snapshot = makeSnapshot([
      { role: 'user', content: '开始', turn: 0 },
      {
        role: 'assistant',
        content: '',
        turn: 0,
        toolCalls: [
          { id: 'tc1', name: 'read', arguments: { filePath: 'src/a.ts' } },
          { id: 'tc2', name: 'bash', arguments: { command: 'npm test' } },
        ],
      },
      { role: 'tool', toolCallId: 'tc1', content: 'file body line 1\nline 2', turn: 0 },
      { role: 'tool', toolCallId: 'tc2', content: longOutput, turn: 0 },
      { role: 'tool', toolCallId: 'tc-unknown', content: 'orphan result', turn: 0 },
    ]);
    await generateSummaryText({ llm }, snapshot, buildSummaryPrompt({ trimAppended: true }));
    const { messages } = captured;

    const toolResults = messages.filter((m) => m.tag === 'tool-result');
    assert.equal(toolResults.length, 3);
    assert.ok(toolResults[0].content.startsWith('[工具返回 read(a.ts)]\nfile body line 1'));
    // 长返回截断到上限并标注原始长度
    assert.ok(toolResults[1].content.includes('[工具返回 bash]'));
    assert.ok(toolResults[1].content.includes('…(返回已截断，原始长度 3000 字符)'));
    assert.ok(toolResults[1].content.length < 1400);
    // 配对失败仍保留内容，标注未匹配
    assert.ok(toolResults[2].content.includes('[工具返回 未匹配调用]'));
    assert.ok(toolResults[2].content.includes('orphan result'));
    // 全部以 system 注入（不冒充用户发言）
    assert.ok(toolResults.every((m) => m.role === 'system'));
  });
});

describe('SummaryTransformation', () => {
  it('produces a summary seed via llm context', async () => {
    const t = new SummaryTransformation();
    const snapshot = makeSnapshot([
      { role: 'user', content: 'build feature' },
      { role: 'assistant', content: 'ok', toolCalls: [{ name: 'read', arguments: { filePath: 'a.ts' } }] },
    ]);
    const seed = await t.transform({ sourceSnapshot: snapshot }, { llm: makeLLM('summary of work') });

    assert.equal(seed.schemaVersion, CONTINUITY_PACKAGE_SCHEMA_VERSION);
    assert.equal(seed.content.seedMessages.length, 1);
    assert.equal(seed.content.seedMessages[0].role, 'system');
    assert.ok(seed.content.seedMessages[0].content.includes('summary of work'));
    assert.equal(seed.content.sourceSummary, 'summary of work');
    assert.deepEqual(seed.content.importantFiles, ['a.ts']);
    assert.equal(seed.identity.mode, 'summarized-nine-section');
    assert.equal((seed.bookkeeping as any).summaryShape, 'claude-nine-section-v2');
    assert.equal((seed.bookkeeping as any).compilerVersion, 'summarized-nine-section-v2');
  });

  it('declares seedBoundary: 全部产物为单一 summary 注入', async () => {
    const t = new SummaryTransformation();
    const snapshot = makeSnapshot([{ role: 'user', content: 'task', turn: 0 }]);
    const seed = await t.transform({ sourceSnapshot: snapshot }, { llm: makeLLM('summary body') });

    const boundary = seed.content.seedBoundary!;
    assert.equal(boundary.seedMessageCount, seed.content.seedMessages.length, 'seedMessageCount 必须等于 seedMessages.length');
    assert.deepEqual(boundary.appendedInjection, [{ kind: 'summary', messageIndex: 0 }]);
    assert.equal(seed.content.seedMessages[boundary.appendedInjection[0].messageIndex].role, 'system');
    assert.ok(
      seed.content.seedMessages[boundary.appendedInjection[0].messageIndex].content.includes('summary body'),
      'messageIndex 必须指向摘要注入消息',
    );
  });
});

describe('TrimTranscriptWithSummaryTransformation', () => {
  it('appends summary seed after trimmed seed messages', async () => {
    const t = new TrimTranscriptWithSummaryTransformation();
    const snapshot = makeSnapshot([
      { role: 'user', content: 'do task', turn: 0 },
      { role: 'assistant', content: '', turn: 0, toolCalls: [{ name: 'read', arguments: '{"filePath":"a.js"}' }] },
      { role: 'tool', toolCallId: 'tc1', content: '{"success":true}', turn: 0 },
      { role: 'user', content: 'next', turn: 1 },
      { role: 'assistant', content: 'done', turn: 1 },
    ]);
    const seed = await t.transform({ sourceSnapshot: snapshot }, { llm: makeLLM('appended summary') });

    // trimmed history + 1 appended summary seed
    assert.ok(seed.content.seedMessages.length >= 2, 'should have trim messages plus appended summary');
    const last = seed.content.seedMessages[seed.content.seedMessages.length - 1];
    assert.equal(last.role, 'system');
    assert.ok(last.content.includes('appended summary'));
    assert.equal(seed.identity.mode, 'trim-transcript-with-summary');
    assert.equal(seed.content.sourceSummary, 'appended summary');
  });

  it('declares seedBoundary: 保留 + 折叠注 + 1 条尾部摘要注入，账目自洽', async () => {
    const t = new TrimTranscriptWithSummaryTransformation();
    const snapshot = makeSnapshot([
      { role: 'user', content: 'do task', turn: 0 },
      { role: 'assistant', content: '', turn: 0, toolCalls: [{ name: 'read', arguments: '{"filePath":"a.js"}' }] },
      { role: 'tool', toolCallId: 'tc1', content: '{"success":true,"result":"file body"}', turn: 0 },
      { role: 'user', content: 'next', turn: 1 },
      { role: 'assistant', content: 'done', turn: 1 },
    ]);
    const seed = await t.transform({ sourceSnapshot: snapshot }, { llm: makeLLM('appended summary') });

    const boundary = seed.content.seedBoundary!;
    const stats = (seed.bookkeeping as any).trimStats;
    // 总数 = 实际 seedMessages 长度 = trim 账目（保留 + 折叠注）+ 1 条摘要注入
    assert.equal(boundary.seedMessageCount, seed.content.seedMessages.length);
    assert.equal(
      boundary.seedMessageCount,
      stats.keptSeedMessageCount + stats.foldedToolNoteCount + 1,
      'seedMessageCount 必须与变换内部账目一致（保留 + 折叠注 + 摘要）',
    );

    assert.equal(boundary.appendedInjection.length, 1);
    const [injection] = boundary.appendedInjection;
    assert.equal(injection.kind, 'summary');
    assert.equal(injection.messageIndex, seed.content.seedMessages.length - 1, '摘要注入指向末位');
    const target = seed.content.seedMessages[injection.messageIndex];
    assert.equal(target.role, 'system');
    assert.ok(target.content.includes('appended summary'));
  });
});
