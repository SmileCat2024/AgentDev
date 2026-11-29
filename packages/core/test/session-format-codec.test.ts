/**
 * 会话快照格式 2.2 编解码测试。
 *
 * 覆盖面（工单要求）：
 * - encode → decode 与原快照深度相等：有对应/无对应的 enrichedMessages 条目、
 *   只有单侧存在的字段（set 与 unset）、reasoning 与 thinkingBlocks 相等/不等、
 *   thinkingBlocks 无 reasoning 的哨兵、legacy 回退条目、命名检查点、空会话
 * - 版本 1 / 2 / 2.1 文件 decode 原样通过（行为不变）
 * - createSessionSnapshot 写出 2.2
 * - save → load roundtrip 深度相等
 * - convertLegacyRollbackEntry 与迁移脚本共用的转换规则
 * - encode 纯度：不改动输入、两次编码结果相同
 */
import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  SESSION_SNAPSHOT_FORMAT_VERSION,
  convertLegacyRollbackEntry,
  decodeSessionSnapshot,
  encodeSessionSnapshot,
  encodeSessionSnapshotDetailed,
} from '../src/core/session-format.js';
import { FileSessionStore } from '../src/core/session-store.js';
import { Context } from '../src/core/context.js';
import { Agent } from '../src/core/agent.js';
import type { LLMClient, LLMResponse, Message, Tool } from '../src/core/types.js';

class NoopLLM implements LLMClient {
  async chat(_messages: Message[], _tools: Tool[]): Promise<LLMResponse> {
    return { content: '' };
  }
}

/** 深度相等判定统一走 JSON 规范化（undefined 值键 ≈ 缺失，与落盘语义一致）。 */
function jsonCanon(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

function expectRoundtrip(snapshot: Record<string, unknown>): void {
  const encoded = encodeSessionSnapshot(snapshot as never);
  const decoded = decodeSessionSnapshot(jsonCanon(encoded));
  // 编码器统一盖 version = 2.2（R2），与输入快照的原 version 不同属预期，剥除后比较
  const { version: _decodedVersion, ...decodedRest } = jsonCanon(decoded) as Record<string, unknown>;
  const { version: _inputVersion, ...snapshotRest } = jsonCanon(snapshot) as Record<string, unknown>;
  expect(decodedRest).toEqual(snapshotRest);
}

function userMessage(content: string): Record<string, unknown> {
  return { role: 'user', content };
}

function enrichedOf(message: Record<string, unknown>, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...message,
    id: 'msg_1',
    timestamp: 1700000000000,
    turn: 0,
    sequence: 0,
    tags: [],
    parsed: { taskIds: [], toolCalls: [], mentions: [] },
    ...overrides,
  };
}

describe('session-format codec', () => {
  it('aligned enriched entries are stored as index + diff and decode back exactly', () => {
    const message = userMessage('hello');
    const snapshot = {
      version: 2,
      sessionId: 's',
      savedAt: 1,
      agentType: 'TestAgent',
      runtime: {
        initialized: true,
        callIndex: 0,
        context: {
          version: 2,
          messages: [message, { role: 'system', content: 'injected' }, userMessage('second')],
          enrichedMessages: [
            enrichedOf(message, { sequence: 0, timestamp: 111 }),
            enrichedOf({ role: 'system', content: 'injected' }, { sequence: 1, timestamp: 222 }),
            enrichedOf(userMessage('second'), { sequence: 2, timestamp: 333 }),
          ],
          sequence: 3,
          generation: 0,
          tombstones: [],
        },
        featureStates: [],
      },
      rollbackHistory: [],
    };

    const encoded = encodeSessionSnapshot(snapshot as never);
    const context = (encoded as never as { runtime: { context: Record<string, unknown> } }).runtime.context;
    expect(context.enrichedMessages).toBeUndefined();
    const delta = context.enrichedMessagesDelta as { refs: unknown[]; fulls: unknown[]; present: boolean };
    expect(delta.present).toBe(true);
    expect(delta.refs).toHaveLength(3);
    expect(delta.fulls).toHaveLength(0);
    // 中间夹着的 system 消息被跳过：对应下标是 0 / 1 / 2
    expect(delta.refs.map((r) => (r as unknown[])[1])).toEqual([0, 1, 2]);
    expectRoundtrip(snapshot);
  });

  it('unmatched enriched entries are stored verbatim', () => {
    const orphan = enrichedOf(userMessage('only in second copy'), { sequence: 5 });
    const snapshot = {
      version: 2,
      sessionId: 's',
      savedAt: 1,
      agentType: 'TestAgent',
      runtime: {
        initialized: true,
        callIndex: 0,
        context: {
          version: 2,
          messages: [userMessage('a')],
          enrichedMessages: [enrichedOf(userMessage('a')), orphan],
          sequence: 2,
          generation: 0,
          tombstones: [],
        },
        featureStates: [],
      },
      rollbackHistory: [],
    };
    const encoded = encodeSessionSnapshot(snapshot as never);
    const delta = (encoded as never as { runtime: { context: { enrichedMessagesDelta: { fulls: unknown[]; refs: unknown[] } } } })
      .runtime.context.enrichedMessagesDelta;
    expect(delta.refs).toHaveLength(1);
    expect(delta.fulls).toHaveLength(1);
    expectRoundtrip(snapshot);
  });

  it('fields present only on one side survive via set/unset', () => {
    // enriched 多出 metadata（set）；messages 带 enriched 没有的 usage（unset）
    const message = { role: 'assistant', content: 'reply', usage: { inputTokens: 10, outputTokens: 2 } };
    const entry = { role: 'assistant', content: 'reply', agentId: 'sub-agent', tag: { kind: 'note' } };
    const snapshot = {
      version: 2,
      sessionId: 's',
      savedAt: 1,
      agentType: 'TestAgent',
      runtime: {
        initialized: true,
        callIndex: 0,
        context: {
          version: 2,
          messages: [message],
          enrichedMessages: [{ ...entry, id: 'm1', timestamp: 1, turn: 0, sequence: 0, tags: [], parsed: {} }],
          sequence: 1,
          generation: 0,
          tombstones: [],
        },
        featureStates: [],
      },
      rollbackHistory: [],
    };
    const encoded = encodeSessionSnapshot(snapshot as never);
    const delta = (encoded as never as { runtime: { context: { enrichedMessagesDelta: { refs: Array<[number, number, Record<string, unknown> | null, string[] | null]> } } } })
      .runtime.context.enrichedMessagesDelta;
    expect(delta.refs).toHaveLength(1);
    const [, , set, unset] = delta.refs[0];
    expect(set?.agentId).toBe('sub-agent');
    expect(set?.tag).toEqual({ kind: 'note' });
    expect(unset).toEqual(['usage']);
    expectRoundtrip(snapshot);
  });

  it('reasoning equal to thinkingBlocks concat is dropped and rebuilt; unequal keeps both', () => {
    const blocksEqual = [{ signature: 'sig-a', thinking: 'thought one' }, { signature: 'sig-b', thinking: 'thought two' }];
    const blocksUnequal = [{ signature: 'sig-x', thinking: 'kept thinking' }];
    const messageEqual = { role: 'assistant', content: 'a', reasoning: 'thought onethought two', thinkingBlocks: blocksEqual };
    const messageUnequal = { role: 'assistant', content: 'b', reasoning: 'different summary', thinkingBlocks: blocksUnequal };
    const messageSentinel = { role: 'assistant', content: 'c', thinkingBlocks: blocksUnequal };
    const snapshot = {
      version: 2,
      sessionId: 's',
      savedAt: 1,
      agentType: 'TestAgent',
      runtime: {
        initialized: true,
        callIndex: 0,
        context: {
          version: 2,
          messages: [messageEqual, messageUnequal, messageSentinel],
          enrichedMessages: [
            enrichedOf(messageEqual, { sequence: 0 }),
            enrichedOf(messageUnequal, { sequence: 1 }),
            enrichedOf(messageSentinel, { sequence: 2 }),
          ],
          sequence: 3,
          generation: 0,
          tombstones: [],
        },
        featureStates: [],
      },
      rollbackHistory: [],
    };
    const encoded = encodeSessionSnapshot(snapshot as never);
    const messages = (encoded as never as { runtime: { context: { messages: Array<Record<string, unknown>> } } }).runtime.context.messages;
    // 相等 → 只留 thinkingBlocks；不等 → 两份都在；原本没有 → 哨兵 null
    expect(messages[0].reasoning).toBeUndefined();
    expect(messages[1].reasoning).toBe('different summary');
    expect(messages[2].reasoning).toBeNull();
    expectRoundtrip(snapshot);

    // 落盘字节数角度：相等场景的 reasoning 不在文件里（messages 与 enriched 各去重一次）
    const { droppedReasoningMessages } = encodeSessionSnapshotDetailed(snapshot as never).stats;
    expect(droppedReasoningMessages).toBe(2);
  });

  it('legacy rollback entries and named checkpoints get the same context encoding', () => {
    const message = userMessage('legacy');
    const legacyContext = {
      version: 2,
      messages: [message],
      enrichedMessages: [enrichedOf(message, { sequence: 0 })],
      sequence: 1,
      generation: 0,
      tombstones: [],
    };
    const snapshot = {
      version: 2,
      sessionId: 's',
      savedAt: 1,
      agentType: 'TestAgent',
      runtime: { initialized: true, callIndex: 0, context: legacyContext, featureStates: [] },
      rollbackHistory: [
        {
          kind: 'legacy-full-snapshot',
          callIndex: 0,
          draftInput: 'first',
          runtime: { initialized: true, callIndex: 0, context: legacyContext, featureStates: [] },
        },
      ],
      namedCheckpoints: [
        { id: 'cp-1', createdAt: 5, sourceCallIndex: 0, runtime: { initialized: true, callIndex: 0, context: legacyContext, featureStates: [] } },
      ],
    };
    const encoded = encodeSessionSnapshot(snapshot as never);
    const encodedObj = encoded as never as {
      runtime: { context: Record<string, unknown> };
      rollbackHistory: Array<{ runtime: { context: Record<string, unknown> } }>;
      namedCheckpoints: Array<{ runtime: { context: Record<string, unknown> } }>;
    };
    expect(encodedObj.runtime.context.enrichedMessagesDelta).toBeDefined();
    expect(encodedObj.rollbackHistory[0].runtime.context.enrichedMessagesDelta).toBeDefined();
    expect(encodedObj.namedCheckpoints[0].runtime.context.enrichedMessagesDelta).toBeDefined();
    expectRoundtrip(snapshot);
  });

  it('empty session and context without enrichedMessages encode cleanly', () => {
    const emptySnapshot = {
      version: 2,
      sessionId: 's',
      savedAt: 1,
      agentType: 'TestAgent',
      runtime: { initialized: false, callIndex: 0, context: { version: 2, messages: [], enrichedMessages: [], sequence: 0, generation: 0, tombstones: [] }, featureStates: [] },
      rollbackHistory: [],
    };
    expectRoundtrip(emptySnapshot);

    // 没有 enrichedMessages 键的旧形状 context：不产生 delta 数据，但思考文本
    // 编码仍生效，解码端按 present=false 不补键。
    const legacyShape = {
      version: 2,
      sessionId: 's2',
      savedAt: 1,
      agentType: 'TestAgent',
      runtime: {
        initialized: true,
        callIndex: 0,
        context: { version: 2, messages: [{ role: 'assistant', content: 'x', reasoning: 't', thinkingBlocks: [{ signature: 's', thinking: 't' }] }], sequence: 1, generation: 0 },
        featureStates: [],
      },
      rollbackHistory: [],
    };
    const encoded = encodeSessionSnapshot(legacyShape as never);
    const context = (encoded as never as { runtime: { context: Record<string, unknown> } }).runtime.context;
    expect((context.enrichedMessagesDelta as { present: boolean }).present).toBe(false);
    expect(context.enrichedMessages).toBeUndefined();
    const decoded = decodeSessionSnapshot(jsonCanon(encoded));
    expect(decoded.runtime?.context?.enrichedMessages).toBeUndefined();
    // 编码器统一盖 version 2.2（R2），剥除后与原形状深度相等
    const { version: _decodedVersion, ...decodedRest } = jsonCanon(decoded) as Record<string, unknown>;
    const { version: _legacyVersion, ...legacyRest } = jsonCanon(legacyShape) as Record<string, unknown>;
    expect(decodedRest).toEqual(legacyRest);
  });

  it('tombstone message copies keep thinking encoding and decode back', () => {
    const removedMessage = { role: 'assistant', content: 'cut', reasoning: 'tt', thinkingBlocks: [{ signature: 's', thinking: 'tt' }] };
    const removedEnriched = { ...removedMessage, id: 'm', timestamp: 1, turn: 0, sequence: 9, tags: [], parsed: {} };
    const snapshot = {
      version: 2,
      sessionId: 's',
      savedAt: 1,
      agentType: 'TestAgent',
      runtime: {
        initialized: true,
        callIndex: 0,
        context: {
          version: 2,
          messages: [],
          enrichedMessages: [],
          sequence: 0,
          generation: 1,
          tombstones: [{
            id: 1,
            boundary: { messagesLength: 0, enrichedMessagesLength: 0, sequence: 0, generation: 0 },
            truncatedAt: '2026-01-01T00:00:00.000Z',
            removedMessageCount: 1,
            removedMessages: [removedMessage],
            removedEnrichedMessages: [removedEnriched],
          }],
        },
        featureStates: [],
      },
      rollbackHistory: [],
    };
    expectRoundtrip(snapshot);
  });

  it('decode leaves version 1 / 2 / 2.1 payloads untouched', () => {
    const legacyFile = {
      version: 1,
      sessionId: 'old',
      savedAt: 1,
      agentType: 'TestAgent',
      runtime: {
        initialized: true,
        callIndex: 0,
        context: { version: 2, messages: [{ role: 'user', content: 'hi' }], sequence: 1 },
        featureStates: [],
      },
      rollbackHistory: [{ callIndex: 0, draftInput: '', runtime: { initialized: true, callIndex: 0, context: { version: 2, messages: [] }, featureStates: [] } }],
    };
    expect(decodeSessionSnapshot(legacyFile)).toEqual(legacyFile);
    expect(decodeSessionSnapshot({ ...legacyFile, version: 2 })).toEqual({ ...legacyFile, version: 2 });
    expect(decodeSessionSnapshot({ ...legacyFile, version: 2.1 })).toEqual({ ...legacyFile, version: 2.1 });
  });

  it('encode is pure: input untouched and repeated encodes identical', () => {
    const snapshot = {
      version: 2,
      sessionId: 's',
      savedAt: 1,
      agentType: 'TestAgent',
      runtime: {
        initialized: true,
        callIndex: 0,
        context: {
          version: 2,
          messages: [{ role: 'assistant', content: 'r', reasoning: 'z', thinkingBlocks: [{ signature: 's', thinking: 'z' }] }],
          enrichedMessages: [enrichedOf({ role: 'assistant', content: 'r', reasoning: 'z', thinkingBlocks: [{ signature: 's', thinking: 'z' }] })],
          sequence: 1,
          generation: 0,
          tombstones: [],
        },
        featureStates: [],
      },
      rollbackHistory: [],
    };
    const before = JSON.parse(JSON.stringify(snapshot));
    const first = JSON.stringify(encodeSessionSnapshot(snapshot as never));
    const second = JSON.stringify(encodeSessionSnapshot(snapshot as never));
    expect(first).toBe(second);
    expect(snapshot).toEqual(before);
  });
});

describe('convertLegacyRollbackEntry', () => {
  it('passes kind-tagged entries through', () => {
    const boundary = { kind: 'context-boundary', callIndex: 1, draftInput: '', contextBoundary: {}, runtimeState: {} };
    expect(convertLegacyRollbackEntry(boundary as never, { messagesLength: 0, generation: 0 })).toBe(boundary);
  });

  it('converts prefix-length v1 entries to context-boundary', () => {
    const entry = {
      callIndex: 0,
      draftInput: 'do it',
      runtime: {
        initialized: true,
        callIndex: 0,
        context: { version: 2, messages: [{ role: 'user', content: 'a' }], sequence: 1, generation: 0 },
        featureStates: [{ featureName: 'f', snapshot: {} }],
        usageStats: { totalUsage: {} },
      },
    };
    const converted = convertLegacyRollbackEntry(entry as never, { messagesLength: 3, generation: 2 });
    expect(converted.kind).toBe('context-boundary');
    const asBoundary = converted as Extract<typeof converted, { kind: 'context-boundary' }>;
    expect(asBoundary.contextBoundary).toEqual({ messagesLength: 1, enrichedMessagesLength: 1, sequence: 1, generation: 2 });
    expect(asBoundary.runtimeState).toEqual({
      initialized: true,
      callIndex: 0,
      featureStates: [{ featureName: 'f', snapshot: {} }],
      usageStats: { totalUsage: {} },
    });
  });

  it('keeps non-prefix v1 entries as legacy-full-snapshot with reason', () => {
    const entry = {
      callIndex: 4,
      draftInput: '',
      runtime: {
        initialized: true,
        callIndex: 4,
        context: { version: 2, messages: [{ role: 'user', content: 'x' }, { role: 'user', content: 'y' }], sequence: 2 },
        featureStates: [],
      },
    };
    const kept = convertLegacyRollbackEntry(entry as never, { messagesLength: 1, generation: 1 });
    expect(kept.kind).toBe('legacy-full-snapshot');
    expect((kept as { legacyReason?: string }).legacyReason).toBe('v1 checkpoint not a prefix of current context');
  });

  it('marks v1 entries without runtime as legacy', () => {
    const kept = convertLegacyRollbackEntry({ callIndex: 2, draftInput: '' } as never, { messagesLength: 5, generation: 0 });
    expect(kept.kind).toBe('legacy-full-snapshot');
    expect((kept as { legacyReason?: string }).legacyReason).toBe('v1 entry missing runtime');
  });
});

describe('session snapshot version 2.2', () => {
  function makeAgent(): Agent {
    return new Agent({ llm: new NoopLLM(), name: 'CodecTestAgent', systemMessage: 'codec test' });
  }

  it('createSessionSnapshot writes version 2.2', async () => {
    const agent = makeAgent();
    agent.withContext(new Context());
    agent.getContext().addUserMessage('hello', 0);
    const snapshot = await agent.createSessionSnapshot('v22-session');
    expect(snapshot.version).toBe(SESSION_SNAPSHOT_FORMAT_VERSION);
    expect(snapshot.version).toBe(2.2);
  });

  it('save → load roundtrip keeps the snapshot deep-equal', async () => {
    const sessionDir = await mkdtemp(join(tmpdir(), 'agentdev-session-format-'));
    try {
      const store = new FileSessionStore(sessionDir);
      const agent = makeAgent();
      agent.withContext(new Context());
      const ctx = agent.getContext();
      ctx.addUserMessage('question with thinking', 0);
      ctx.addAssistantMessage({
        content: 'answer',
        reasoning: 'chain-of-thought',
        thinkingBlocks: [{ signature: 'sig', thinking: 'chain-of-thought' }],
        toolCalls: [{ id: 'call-1', name: 'shell', arguments: { cmd: 'ls' } }],
      }, 0, 1700000000000);
      ctx.addToolMessage({ id: 'call-1', name: 'shell', arguments: { cmd: 'ls' } }, { success: true, result: 'file.txt' }, 0);
      await agent.saveSession('roundtrip-22', store);

      const restored = await store.load('roundtrip-22');
      const original = await agent.createSessionSnapshot('roundtrip-22');
      // savedAt 是保存时刻的时间戳（每次 createSessionSnapshot 现取），其余必须深度相等
      const { savedAt: _rSavedAt, ...restoredRest } = jsonCanon(restored) as Record<string, unknown>;
      const { savedAt: _oSavedAt, ...originalRest } = jsonCanon(original) as Record<string, unknown>;
      expect(restoredRest).toEqual(originalRest);

      // 文件里确实是 2.2 形状：无 enrichedMessages 键，有差量键
      const raw = JSON.parse(await readFile(join(sessionDir, 'roundtrip-22.json'), 'utf8'));
      expect(raw.version).toBe(2.2);
      expect(raw.runtime.context.enrichedMessages).toBeUndefined();
      expect(raw.runtime.context.enrichedMessagesDelta).toBeDefined();
    } finally {
      await rm(sessionDir, { recursive: true, force: true });
    }
  });

  it('old version files still load unchanged through FileSessionStore', async () => {
    const sessionDir = await mkdtemp(join(tmpdir(), 'agentdev-session-format-old-'));
    try {
      const v21File = {
        version: 2.1,
        sessionId: 'legacy-21',
        savedAt: 1,
        agentType: 'TestAgent',
        runtime: {
          initialized: true,
          callIndex: 0,
          context: { version: 2, messages: [{ role: 'user', content: 'hi' }], enrichedMessages: [], sequence: 1, generation: 0, tombstones: [] },
          featureStates: [],
        },
        rollbackHistory: [],
      };
      await writeFile(join(sessionDir, 'legacy-21.json'), JSON.stringify(v21File), 'utf-8');
      const store = new FileSessionStore(sessionDir);
      const loaded = await store.load('legacy-21');
      expect(jsonCanon(loaded)).toEqual(jsonCanon(v21File));
    } finally {
      await rm(sessionDir, { recursive: true, force: true });
    }
  });

  it('encoder always stamps version 2.2 regardless of the input snapshot version', () => {
    const v21Snapshot = {
      version: 2.1,
      sessionId: 'stamped-21',
      savedAt: 1,
      agentType: 'TestAgent',
      runtime: {
        initialized: true,
        callIndex: 1,
        context: {
          version: 2,
          messages: [{ role: 'user', content: 'hello' }],
          enrichedMessages: [{ role: 'user', content: 'hello', id: 'm1', timestamp: 1, sequence: 0 }],
          sequence: 1,
          generation: 0,
          tombstones: [],
        },
        featureStates: [],
      },
      rollbackHistory: [],
    };
    const encoded = encodeSessionSnapshot(v21Snapshot as never);
    expect(encoded.version).toBe(SESSION_SNAPSHOT_FORMAT_VERSION);
    expect(encoded.version).toBe(2.2);
    expect(encoded.runtime.context.enrichedMessages).toBeUndefined();
    expect((encoded.runtime.context as Record<string, unknown>).enrichedMessagesDelta).toBeDefined();
  });

  it('encodes kind-less v1 rollback entries and decodes them back deep-equal', () => {
    // v1 来源快照：rollbackHistory 条目无 kind、runtime.context 带全量双份消息
    const v1Snapshot = {
      version: 1,
      sessionId: 'kindless-v1',
      savedAt: 1,
      agentType: 'TestAgent',
      runtime: {
        initialized: true,
        callIndex: 1,
        context: {
          version: 2,
          messages: [{ role: 'user', content: 'kept' }],
          enrichedMessages: [{ role: 'user', content: 'kept', id: 'm1', timestamp: 7, sequence: 0 }],
          sequence: 1,
          generation: 2,
          tombstones: [],
        },
        featureStates: [],
      },
      rollbackHistory: [
        { callIndex: 0, draftInput: '', runtime: { initialized: true, callIndex: 0, context: { version: 2, messages: [], enrichedMessages: [], sequence: 0 }, featureStates: [] } },
      ],
    };
    const encoded = encodeSessionSnapshot(v1Snapshot as never);
    // 无 kind 条目的嵌入 context 同样被编码（不再只认 legacy-full-snapshot）
    const entry = encoded.rollbackHistory[0] as { runtime?: { context?: Record<string, unknown> } };
    expect(entry.runtime).toBeDefined();
    expect(entry.runtime!.context!.enrichedMessages).toBeUndefined();
    expect(entry.runtime!.context!.enrichedMessagesDelta).toBeDefined();
    // 解码后与原 JSON 形态深度相等（version 除外）
    const decoded = decodeSessionSnapshot(jsonCanon(encoded));
    const { version: _v, ...originalRest } = jsonCanon(v1Snapshot) as Record<string, unknown>;
    const { version: _v2, ...decodedRest } = jsonCanon(decoded) as Record<string, unknown>;
    expect(decodedRest).toEqual(originalRest);
  });

  it('decodeSessionSnapshot returns files without the delta key untouched (kind-agnostic)', () => {
    const oldFile = {
      version: 2,
      sessionId: 'old-2',
      savedAt: 1,
      agentType: 'TestAgent',
      runtime: { initialized: true, callIndex: 0, context: { version: 2, messages: [{ role: 'user', content: 'x' }], enrichedMessages: [{ role: 'user', content: 'x', id: 'a' }], sequence: 1 } },
      rollbackHistory: [
        { kind: 'legacy-full-snapshot', callIndex: 0, draftInput: '', legacyReason: 'kept', runtime: { initialized: true, callIndex: 0, context: { version: 2, messages: [{ role: 'user', content: 'y' }], enrichedMessages: [], sequence: 1 }, featureStates: [] } },
        { callIndex: 1, draftInput: '', runtime: { initialized: true, callIndex: 1, context: { version: 2, messages: [], enrichedMessages: [], sequence: 0 }, featureStates: [] } },
      ],
      namedCheckpoints: [
        { id: 'cp1', callIndex: 1, runtime: { initialized: true, callIndex: 1, context: { version: 2, messages: [], enrichedMessages: [], sequence: 0 }, featureStates: [] } },
      ],
    };
    const decoded = decodeSessionSnapshot(jsonCanon(oldFile));
    // 无差量键 → 原样返回（含无 kind 条目与 namedCheckpoints），行为与旧加载路径一致
    expect(jsonCanon(decoded)).toEqual(jsonCanon(oldFile));
  });
});
