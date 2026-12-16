/**
 * HandoffSeedFeature smoke test。
 *
 * 自 Claw `local-features/context-handoff-seed/test/smoke.test.ts` 移植，
 * 用真实 Context 验证 seed 重放、双视图同步与 _callIndex 推进。
 */

import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { HandoffSeedFeature } from '../index.js';
import { Agent } from '../../../core/agent.js';
import { Context, withMessageSource } from '../../../core/context.js';
import type { AgentSessionSnapshot } from '../../../core/session-store.js';
import { subscribeSessionEvents } from '../../../core/session-events.js';
import { TrimTranscriptTransformation } from '../../../core/continuity/transforms/trim-transcript.js';
import { TrimTranscriptWithSummaryTransformation } from '../../../core/continuity/transforms/summary.js';
import { CONTINUITY_PACKAGE_SCHEMA_VERSION } from '../../../core/continuity/package.js';
import type { ContextSeedConfig } from '../../../core/context-seed.js';

function seedConfig(input: {
  packageId?: string;
  sourceSessionId?: string;
  mode?: string;
  sourceCallIndex?: number;
  seedMessages?: any[];
  sourceSummary?: string;
  importantFiles?: string[];
  importantSkills?: string[];
  fileRanges?: Record<string, string>;
  appendix?: string;
  states?: any[];
}): ContextSeedConfig {
  const content: any = { seedMessages: input.seedMessages ?? [] };
  if (input.sourceSummary !== undefined) content.sourceSummary = input.sourceSummary;
  if (input.importantFiles !== undefined) content.importantFiles = input.importantFiles;
  if (input.importantSkills !== undefined) content.importantSkills = input.importantSkills;
  if (input.fileRanges !== undefined) content.fileRanges = input.fileRanges;
  if (input.appendix) content.appendix = { content: input.appendix };
  const identity: any = {};
  if (input.packageId) identity.packageId = input.packageId;
  if (input.sourceSessionId) identity.sourceSessionId = input.sourceSessionId;
  if (input.mode) identity.mode = input.mode;
  if (input.sourceCallIndex !== undefined) identity.sourceCallIndex = input.sourceCallIndex;
  return {
    package: {
      schemaVersion: CONTINUITY_PACKAGE_SCHEMA_VERSION,
      content,
      states: input.states ?? [],
      identity,
    },
  };
}

function createFeature() {
  return new HandoffSeedFeature(seedConfig({
    packageId: 'pkg-1',
    sourceSessionId: 'session-1',
    mode: 'trim-transcript',
    seedMessages: [
      { role: 'system', content: 'Folded tool activity', turn: 1 },
      { role: 'user', content: 'Please continue the task.', turn: 2 },
      { role: 'assistant', content: 'I will continue from the trimmed transcript.', turn: 2 },
    ],
  }));
}

function createContextRecorder(options: { prefill?: number } = {}) {
  const context = new Context();
  for (let i = 0; i < (options.prefill ?? 0); i++) {
    context.addSystemMessage(`prefill-${i}`, 0);
  }
  return { context, get messages() { return context.getAll(); }, get enrichedMessages() { return context.getAllEnriched(); } };
}

describe('HandoffSeedFeature', () => {

  it('should inject seed messages on first call', async () => {
    const feature = createFeature();
    const recorder = createContextRecorder();
    const { context } = recorder;
    const agent = { _callIndex: 0 };

    await feature.injectHandoffSummary({
      input: 'hello',
      isFirstCall: true,
      context,
      agent,
    } as any);

    assert.equal(recorder.messages.length, 3);
  });

  it('should advance _callIndex past seed turns', async () => {
    const feature = createFeature();
    const { context } = createContextRecorder();
    const agent = { _callIndex: 0 };

    await feature.injectHandoffSummary({
      input: 'hello',
      isFirstCall: true,
      context,
      agent,
    } as any);

    // seedMessages have turns 1, 2, 2 -> injectionTurn = max(0, 1+1, 2+1, 2+1) = 3
    assert.equal(agent._callIndex, 3);
  });

  it('框架构造幂等：同一 context 只安放一次种子', async () => {
    const feature = createFeature();
    const agent = new Agent({ maxTurns: 1, name: 'seed-idempotent', systemMessage: '' });
    agent.use(feature);

    await agent.constructContext();
    await agent.constructContext();

    assert.equal(agent.getContext().getAll().length, 3);
  });

  it('should sync enrichedMessages for system/user/assistant seed messages', async () => {
    const feature = createFeature();
    const recorder = createContextRecorder();
    const { context } = recorder;

    await feature.injectHandoffSummary({
      input: 'hello',
      isFirstCall: true,
      context,
      agent: { _callIndex: 0 },
    } as any);

    // All 3 seed messages are system/user/assistant — they must appear in
    // BOTH arrays, not just messages[].
    assert.equal(recorder.messages.length, 3);
    assert.equal(recorder.enrichedMessages.length, 3,
      'enrichedMessages must be in sync with messages after seed injection');
  });

  it('should replay the system summary into both context views', async () => {
    const feature = new HandoffSeedFeature(seedConfig({
      packageId: 'pkg-sys',
      sourceSessionId: 'session-sys',
      mode: 'summary-message',
      seedMessages: [
        { role: 'system', content: 'Compact summary text', turn: 0 },
      ],
    }));
    const recorder = createContextRecorder();
    const { context } = recorder;

    await feature.injectHandoffSummary({
      input: 'continue',
      isFirstCall: true,
      context,
      agent: { _callIndex: 0 },
    } as any);

    assert.equal(recorder.messages.length, 1);
    assert.equal(recorder.messages[0].role, 'system');
    assert.equal(recorder.messages[0].turn, 0);
    assert.equal(recorder.enrichedMessages[0]?.content, 'Compact summary text');
  });

  it('should replay a user message with its image', async () => {
    const feature = new HandoffSeedFeature(seedConfig({
      packageId: 'pkg-user',
      sourceSessionId: 'session-user',
      mode: 'trim-transcript',
      seedMessages: [
        { role: 'user', content: 'Check this screenshot', turn: 1, images: [{ source: 'img.png' }] },
      ],
    }));
    const recorder = createContextRecorder();
    const { context } = recorder;

    await feature.injectHandoffSummary({
      input: 'ok',
      isFirstCall: true,
      context,
      agent: { _callIndex: 0 },
    } as any);

    assert.equal(recorder.messages.length, 1);
    assert.equal(recorder.messages[0].role, 'user');
    assert.deepEqual(recorder.enrichedMessages[0]?.images, [{ source: 'img.png' }]);
  });

  it('should replay an assistant message with its reasoning', async () => {
    const feature = new HandoffSeedFeature(seedConfig({
      packageId: 'pkg-asst',
      sourceSessionId: 'session-asst',
      mode: 'trim-transcript',
      seedMessages: [
        { role: 'assistant', content: 'I will help with that.', turn: 1, reasoning: 'thinking...' },
      ],
    }));
    const recorder = createContextRecorder();
    const { context } = recorder;

    await feature.injectHandoffSummary({
      input: 'thanks',
      isFirstCall: true,
      context,
      agent: { _callIndex: 0 },
    } as any);

    assert.equal(recorder.messages.length, 1);
    assert.equal(recorder.messages[0].role, 'assistant');
    assert.equal(recorder.enrichedMessages[0]?.reasoning, 'thinking...');
  });

  it('should replay tool seed messages with images into both context views', async () => {
    const images = [{ path: 'managed/hash.png', mediaType: 'image/png', source: 'original.png' }];
    const content = '{"success":true,"result":"done"}';
    const feature = new HandoffSeedFeature(seedConfig({
      packageId: 'pkg-tool',
      sourceSessionId: 'session-tool',
      mode: 'trim-transcript',
      seedMessages: [
        { role: 'tool', content, turn: 1, toolCallId: 'tc-1', images },
      ],
    }));
    const recorder = createContextRecorder();
    const { context } = recorder;

    await feature.injectHandoffSummary({
      input: 'ok',
      isFirstCall: true,
      context,
      agent: { _callIndex: 0 },
    } as any);

    assert.equal(recorder.messages.length, 1);
    assert.equal(recorder.enrichedMessages.length, 1);
    assert.deepEqual(recorder.messages[0], {
      role: 'tool', content, turn: 1, toolCallId: 'tc-1', images,
    });
    assert.equal(recorder.enrichedMessages[0].toolCallId, 'tc-1');
    assert.equal(recorder.enrichedMessages[0].content, content);
    assert.deepEqual(recorder.enrichedMessages[0].images, images);
  });

  it('should handle mixed-role seed messages with correct enriched sync', async () => {
    const feature = new HandoffSeedFeature(seedConfig({
      packageId: 'pkg-mixed',
      sourceSessionId: 'session-mixed',
      mode: 'trim-transcript',
      seedMessages: [
        { role: 'system', content: 'Context from previous session', turn: 0 },
        { role: 'user', content: 'Fix the bug in auth.ts', turn: 1 },
        { role: 'assistant', content: 'I found the issue.', turn: 1 },
        { role: 'tool', content: '{"success":true}', turn: 1, toolCallId: 'tc-1' },
        { role: 'user', content: 'Great, please apply the fix.', turn: 2 },
      ],
    }));
    const recorder = createContextRecorder();
    const { context } = recorder;

    await feature.injectHandoffSummary({
      input: 'continue',
      isFirstCall: true,
      context,
      agent: { _callIndex: 0 },
    } as any);

    // 5 messages total
    assert.equal(recorder.messages.length, 5);
    assert.equal(recorder.enrichedMessages.length, 5,
      'all replayed messages, including tool results, should reach enrichedMessages');
  });
});

describe('Trim history replay', () => {
  it.each(['plain trim', 'trim with summary', 'explicit preserve range'] as const)('retains the original tool result and its display data (%s)', async (mode) => {
    const source = new Context();
    source.addUserMessage('Edit sample', 2, undefined, 100, undefined, undefined, {
      commandId: 'cmd-1', threadId: 'thread-1', headGeneration: 1,
      leaseId: 'old-lease', sessionId: 'old-session', runtimeInstanceId: 'old-runtime',
    });
    const call = { id: 'edit-1', name: 'edit', arguments: { filePath: 'sample.txt' } };
    source.addAssistantMessage({ content: '', toolCalls: [call] }, 2, 101);
    const display = { diff: '--- a/sample.txt\n+++ b/sample.txt\n@@ -1 +1 @@\n-before\n+after', stats: { additions: 1 } };
    const images = [{ path: 'sample.png' }];
    const content = '{"success":true,"result":"Edit applied successfully"}';
    source.addSerializedToolMessage(call.id, content, 2, images, display, 102, 'file-tools');

    const input = {
      sourceSnapshot: { runtime: { context: source.toJSON() } } as AgentSessionSnapshot,
      policy: mode === 'explicit preserve range'
        ? { preservedMsgRanges: [[0, 2]] }
        : { keepRecentToolCalls: 1 },
    };
    const transformation = mode === 'plain trim'
      ? new TrimTranscriptTransformation()
      : new TrimTranscriptWithSummaryTransformation();
    const seed = await transformation.transform(input, { llm: { chat: async () => ({ content: 'Summary' }) } });
    assert.equal(seed.content.seedMessages.find(m => m.role === 'user')?.content, 'Edit sample');
    assert.ok(seed.content.seedMessages.every(m => !('inputReceipt' in m)));
    const feature = new HandoffSeedFeature({ package: JSON.parse(JSON.stringify(seed)) });
    const successor = new Context();
    successor.addSystemMessage('Successor preamble', 0);
    const events: string[] = [];
    const unsubscribe = subscribeSessionEvents(event => events.push(event.type));
    try {
      await feature.injectHandoffSummary({
        isFirstCall: true, context: withMessageSource(successor, 'handoff-seed'), agent: { _callIndex: 0 },
      } as any);
    } finally {
      unsubscribe();
    }

    const [assistant, result] = successor.getAll().filter(m => m.role === 'assistant' || m.role === 'tool');
    assert.deepEqual(assistant.toolCalls, [call]);
    assert.equal(result.toolCallId, call.id);
    assert.equal(result.content, content);
    assert.deepEqual(result.display, display);
    assert.deepEqual(result.images, images);
    const projected = successor.getAllEnriched().find(m => m.toolCallId === call.id)!;
    assert.deepEqual(projected.display, display);
    assert.equal(projected.timestamp, 102);
    assert.equal(projected.turn, 2);
    assert.equal(projected.source, 'handoff-seed');
    assert.deepEqual(events, [], 'historical replay must not announce a new tool call');
  });
});

describe('HandoffSeedFeature captureState（注入事实回写，ADR-0024 PR-3）', () => {
  function inject(feature: HandoffSeedFeature, recorder: ReturnType<typeof createContextRecorder>) {
    return feature.injectHandoffSummary({
      input: 'hello',
      isFirstCall: true,
      context: recorder.context,
      agent: { _callIndex: 0 },
    } as any);
  }

  it('未注入时快照为空对象（不携带 injected 标志）', () => {
    const feature = createFeature();
    assert.deepEqual(feature.captureState(), {});
  });

  it('注入后快照回写 packageId / seedCount / seq 区间，区间与实际注入一致', async () => {
    const feature = createFeature(); // pkg-1, 3 条 seed
    const recorder = createContextRecorder({ prefill: 2 });
    await inject(feature, recorder);

    const snapshot = feature.captureState() as Record<string, unknown>;
    assert.equal('injected' in snapshot, false);
    assert.equal(snapshot.packageId, 'pkg-1');
    assert.equal(snapshot.seedCount, 3);
    // seed 落在 enriched[2..4]：first/last 指向实际注入区间（非下标推导）
    assert.equal(snapshot.firstMessageSeq, recorder.enrichedMessages[2].sequence);
    assert.equal(snapshot.lastMessageSeq, recorder.enrichedMessages[4].sequence);
    assert.equal(
      (snapshot.lastMessageSeq as number) - (snapshot.firstMessageSeq as number) + 1,
      3,
      'seq 区间长度应等于 seedCount（交叉校验契约）',
    );
  });

  it('importantFiles 注入不进入 seed 区间账目', async () => {
    const feature = new HandoffSeedFeature(seedConfig({
      packageId: 'pkg-files',
      sourceSessionId: 'session-files',
      mode: 'trim-transcript',
      seedMessages: [
        { role: 'user', content: 'do work', turn: 1 },
        { role: 'assistant', content: 'done', turn: 1 },
      ],
      importantFiles: ['definitely-missing-file-for-test.ts'],
    }));
    const recorder = createContextRecorder();
    await inject(feature, recorder);

    // importantFiles 未命中 → name-only 补充块追加在 seed 段之后
    assert.ok(recorder.enrichedMessages.length > 2, 'important-file block should be injected after seed');
    const snapshot = feature.captureState() as Record<string, unknown>;
    assert.equal(snapshot.seedCount, 2);
    assert.equal(snapshot.firstMessageSeq, recorder.enrichedMessages[0].sequence);
    assert.equal(snapshot.lastMessageSeq, recorder.enrichedMessages[1].sequence);
  });

  it('无 seedMessages 但有 sourceSummary 时，快照记录单条合成注入', async () => {
    const feature = new HandoffSeedFeature(seedConfig({
      packageId: 'pkg-label',
      sourceSessionId: 'session-label',
      mode: 'summary-message',
      sourceSummary: 'previous session overview',
    }));
    const recorder = createContextRecorder({ prefill: 1 });
    await inject(feature, recorder);

    const snapshot = feature.captureState() as Record<string, unknown>;
    assert.equal(snapshot.seedCount, 1);
    assert.equal(snapshot.firstMessageSeq, recorder.enrichedMessages[1].sequence);
    assert.equal(snapshot.lastMessageSeq, recorder.enrichedMessages[1].sequence);
  });

  it('旧快照（仅 injected:true）读取不报错，不再携带 injected 标志', () => {
    const feature = createFeature();
    feature.restoreState({ injected: true });
    assert.deepEqual(feature.captureState(), {});
  });

  it('新快照 restore 后 captureState 全等，恢复会话不重复注入 seed', async () => {
    const llm = { chat: async () => ({ content: 'ok' }) } as any;
    const sourceAgent = new Agent({ llm, maxTurns: 1, name: 'seed-restore-source', systemMessage: '' });
    sourceAgent.use(createFeature());
    await sourceAgent.onCall('hello');
    const sessionSnapshot = await sourceAgent.createSessionSnapshot('seed-restore-session');

    const targetFeature = createFeature();
    const targetAgent = new Agent({ llm, maxTurns: 1, name: 'seed-restore-target', systemMessage: '' });
    targetAgent.use(targetFeature);
    await targetAgent.restoreSessionSnapshot(sessionSnapshot);
    assert.deepEqual(targetFeature.captureState(), sourceAgent.getFeature('handoff-seed')?.captureState());

    await targetAgent.onCall('again');
    const seedUserMessages = targetAgent.getContext().getAll()
      .filter(message => message.role === 'user' && message.content === 'Please continue the task.');
    assert.equal(seedUserMessages.length, 1, 'restore 后不得重复注入 seed');
  });
});

describe('HandoffSeedFeature appendix（seed 事务末尾的宿主附言）', () => {
  function createAppendixFeature(appendix?: { content: string }) {
    return new HandoffSeedFeature(seedConfig({
      packageId: 'pkg-appendix',
      sourceSessionId: 'session-appendix',
      mode: 'trim-transcript',
      seedMessages: [
        { role: 'user', content: 'do work', turn: 1 },
        { role: 'assistant', content: 'done', turn: 1 },
      ],
      importantFiles: ['definitely-missing-file-for-test.ts'],
      ...(appendix ? { appendix: appendix.content } : {}),
    }));
  }

  it('配置 appendix 时在 seed 与重载块之后注入最后一条 system 消息（tag=reminder）', async () => {
    const feature = createAppendixFeature({ content: '[工程素养] calibration' });
    const recorder = createContextRecorder();
    await feature.injectHandoffSummary({
      input: 'hello', isFirstCall: true, context: recorder.context, agent: { _callIndex: 0 },
    } as any);

    const enriched = recorder.enrichedMessages;
    const last = enriched[enriched.length - 1];
    assert.equal(last.role, 'system');
    assert.equal(last.content, '[工程素养] calibration');
    assert.equal(last.tag, 'reminder');
    // 位置承诺：排在 name-only 重载块之后（重载块内容含"仅保留路径"）
    const nameOnlyIndex = enriched.findIndex(m => String(m.content).includes('仅保留路径'));
    assert.ok(nameOnlyIndex >= 0, '重载块应先于 appendix 注入');
    assert.ok(nameOnlyIndex < enriched.length - 1, 'appendix 应是最后一条注入消息');
    assert.ok((last.turn as number) > (enriched[nameOnlyIndex].turn as number), 'appendix turn 应晚于重载块');
  });

  it('无 appendix 或空白内容时消息序列与旧行为一致（不产生额外消息）', async () => {
    for (const feature of [createAppendixFeature(), createAppendixFeature({ content: '   ' })]) {
      const recorder = createContextRecorder();
      await feature.injectHandoffSummary({
        input: 'hello', isFirstCall: true, context: recorder.context, agent: { _callIndex: 0 },
      } as any);
      // 2 条 seed + 1 个 name-only 重载块，无 appendix 消息
      assert.equal(recorder.messages.length, 3);
      assert.ok(!recorder.enrichedMessages.some(m => m.source === 'handoff-seed' && m.tag === 'reminder'));
    }
  });

  it('appendix 不进入 seed 区间账目（seedCount 与 seq 区间语义不变）', async () => {
    const feature = createAppendixFeature({ content: 'calibration' });
    const recorder = createContextRecorder();
    await feature.injectHandoffSummary({
      input: 'hello', isFirstCall: true, context: recorder.context, agent: { _callIndex: 0 },
    } as any);

    const snapshot = feature.captureState() as Record<string, unknown>;
    assert.equal(snapshot.seedCount, 2, 'appendix 不计入 seedCount');
    const enriched = recorder.enrichedMessages;
    assert.equal(snapshot.firstMessageSeq, enriched[0].sequence);
    assert.equal(snapshot.lastMessageSeq, enriched[1].sequence, 'seq 区间仍指向 seed 末条，不含 appendix');
  });
});
