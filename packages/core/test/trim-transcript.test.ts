/**
 * Trim-Transcript 策略引擎的 golden 对照测试。
 *
 * 逐条自 Claw `test/trim-compact-fixes.test.js` 移植，断言与 Claw 完全一致。
 * 用于验收框架 trim 引擎（src/core/continuity/transforms/trim-transcript.ts）
 * 与 Claw 现行实现（server/context-continuity/handoff-package.js）逐字节等价。
 */

import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import {
  buildTrimmedSeedMessages,
  normalizeExportPolicy,
  DEFAULT_EXPORT_POLICY,
  TrimTranscriptTransformation,
} from '../src/core/continuity/transforms/index.js';

describe('slash skill preservation', () => {
  const slash = (skill: string, turn?: number) => ({
    role: 'system', source: 'skill', tag: { kind: 'skill-activation', skill },
    content: `DOC-${skill}`, ...(turn !== undefined ? { turn } : {}),
  });

  it('shares the recent-turn budget between slash activations and tool invocations', () => {
    const messages = [
      slash('old', 0),
      { role: 'assistant', turn: 1, content: '', toolCalls: [{ id: 's', name: 'invoke_skill', arguments: { skill: 'tool' } }] },
      { role: 'tool', turn: 1, toolCallId: 's', content: 'TOOL-DOC' },
      slash('recent'),
      { role: 'user', turn: 2, content: 'continue' },
      { role: 'system', turn: 2, source: 'other', content: '[技能激活：fake]' },
    ];
    const policy = normalizeExportPolicy({ keepRecentSkillInvokes: 2 });
    const { seedMessages } = buildTrimmedSeedMessages(messages, policy);
    assert.ok(seedMessages.some(m => m.content === 'DOC-recent'));
    assert.ok(seedMessages.some(m => m.content === 'TOOL-DOC'));
    assert.ok(!seedMessages.some(m => m.content === 'DOC-old'));
    assert.ok(!seedMessages.some(m => m.content === '[技能激活：fake]'));
    const repeated = buildTrimmedSeedMessages(seedMessages, policy).seedMessages;
    assert.ok(repeated.some(m => m.content === 'DOC-recent' && (m.tag as any)?.skill === 'recent'));
  });

  it('keeps legacy source=skill messages without parsing content, but honors a disabled budget', () => {
    const messages = [{ role: 'system', source: 'skill', content: 'opaque legacy doc' }, { role: 'user', turn: 4, content: 'go' }];
    assert.ok(buildTrimmedSeedMessages(messages, normalizeExportPolicy({ keepRecentSkillInvokes: 1 })).seedMessages.some(m => m.content === 'opaque legacy doc'));
    assert.ok(!buildTrimmedSeedMessages(messages, normalizeExportPolicy({ keepRecentSkillInvokes: null })).seedMessages.some(m => m.content === 'opaque legacy doc'));
    const first = buildTrimmedSeedMessages(messages, normalizeExportPolicy({ keepRecentSkillInvokes: 1 })).seedMessages;
    // Runtime hook ownership changes source on replay; the retained tag must
    // still identify a legacy document even though its name remains unknown.
    const replayed = first.map(m => m.role === 'system' ? { ...m, source: 'handoff-seed' } : m);
    assert.ok(buildTrimmedSeedMessages(replayed, normalizeExportPolicy({ keepRecentSkillInvokes: 1 })).seedMessages.some(m => m.content === 'opaque legacy doc'));
  });

  it('preserves multiple slash skills in the same recent round even inside the preserve zone', () => {
    const messages = [slash('a', 1), slash('b', 1), slash('old', 0)];
    const { seedMessages } = buildTrimmedSeedMessages(messages, normalizeExportPolicy({ keepRecentSkillInvokes: Infinity, preservedTurns: [1] }));
    assert.deepEqual(seedMessages.map(m => m.content), ['DOC-a', 'DOC-b', 'DOC-old']);
  });
});

describe('trim-compact fixes (golden, ported from Claw)', () => {

  describe('Fix 3: foldedToolNoteRole default is system (not assistant)', () => {
    it('defaults to system in DEFAULT_EXPORT_POLICY', () => {
      assert.equal(DEFAULT_EXPORT_POLICY.foldedToolNoteRole, 'system');
    });

    it('normalizeExportPolicy returns system when not specified', () => {
      const policy = normalizeExportPolicy({});
      assert.equal(policy.foldedToolNoteRole, 'system');
    });

    it('respects explicit assistant override', () => {
      const policy = normalizeExportPolicy({ foldedToolNoteRole: 'assistant' });
      assert.equal(policy.foldedToolNoteRole, 'assistant');
    });
  });

  describe('Fix: fullPreserveFromTurn=0 preserves all (by design)', () => {
    it('preserves all messages when fullPreserveFromTurn=0', () => {
      const messages = [
        { role: 'user', content: 'hello', turn: 0 },
        { role: 'assistant', content: 'hi', turn: 0, toolCalls: [{ name: 'read', arguments: '{}' }] },
        { role: 'tool', toolCallId: 'tc1', content: '{"success":true}', turn: 0 },
        { role: 'user', content: 'second', turn: 1 },
        { role: 'assistant', content: 'reply', turn: 1 },
      ];
      const policy = normalizeExportPolicy({ fullPreserveFromTurn: 0 });
      const { seedMessages, stats } = buildTrimmedSeedMessages(messages, policy);

      assert.equal(stats.keptSeedMessageCount, 5, 'all 5 messages should be in preserve zone');
      assert.equal(stats.foldedToolCallCount, 0, 'no folding should occur');
    });
  });

  describe('trim with fullPreserveFromTurn > 0 folds earlier turns', () => {
    it('folds tool activity in turns before preserve boundary', () => {
      const messages = [
        { role: 'user', content: 'first', turn: 0 },
        { role: 'assistant', content: 'doing stuff', turn: 0, toolCalls: [{ name: 'read', arguments: '{"filePath":"a.js"}' }] },
        { role: 'tool', toolCallId: 'tc1', content: '{"success":true,"result":"file content"}', turn: 0 },
        { role: 'user', content: 'second', turn: 1 },
        { role: 'assistant', content: 'reply to second', turn: 1 },
        { role: 'user', content: 'third', turn: 2 },
        { role: 'assistant', content: 'reply to third', turn: 2 },
      ];
      const policy = normalizeExportPolicy({ fullPreserveFromTurn: 2 });
      const { seedMessages, stats } = buildTrimmedSeedMessages(messages, policy);

      const preservedUserMessages = seedMessages.filter(m => m.role === 'user');
      assert.ok(preservedUserMessages.some(m => m.content === 'third'), 'turn 2 user message preserved');

      const foldNotes = seedMessages.filter(m => m.content.includes('[Folded tool activity]'));
      assert.ok(foldNotes.length > 0, 'should have a fold note for tool activity in fold zone');
      assert.ok(stats.foldedToolCallCount > 0, 'tool calls should be folded');

      assert.equal(foldNotes[0].role, 'system', 'fold note role should be system');

      const toolMessages = seedMessages.filter(m => m.role === 'tool');
      assert.equal(toolMessages.length, 0, 'no raw tool messages should survive in fold zone');
    });
  });

  describe('preservedTurns: non-contiguous turn preservation', () => {
    it('preserves ONLY specified turns, folds the rest', () => {
      const messages = [
        { role: 'user', content: 'first', turn: 0 },
        { role: 'assistant', content: 'doing stuff', turn: 0, toolCalls: [{ name: 'read', arguments: '{"filePath":"a.js"}' }] },
        { role: 'tool', toolCallId: 'tc1', content: '{"success":true,"result":"file content"}', turn: 0 },
        { role: 'user', content: 'second', turn: 1 },
        { role: 'assistant', content: 'reply', turn: 1, toolCalls: [{ name: 'edit', arguments: '{"filePath":"b.js"}' }] },
        { role: 'tool', toolCallId: 'tc2', content: '{"success":true}', turn: 1 },
        { role: 'user', content: 'third', turn: 2 },
        { role: 'assistant', content: 'reply2', turn: 2 },
      ];
      const policy = normalizeExportPolicy({ preservedTurns: [0] });
      const { seedMessages, stats } = buildTrimmedSeedMessages(messages, policy);

      const turn0Assistant = seedMessages.find(m => m.role === 'assistant' && m.turn === 0);
      assert.ok(turn0Assistant, 'turn 0 assistant should be preserved');
      assert.ok(turn0Assistant.toolCalls, 'turn 0 assistant should keep toolCalls (preserve zone)');

      const turn0Tool = seedMessages.find(m => m.role === 'tool' && m.turn === 0);
      assert.ok(turn0Tool, 'turn 0 tool message should be preserved');

      assert.ok(stats.foldedToolCallCount > 0, 'tool calls from turns 1+ should be folded');

      const turn1Tool = seedMessages.find(m => m.role === 'tool' && m.turn === 1);
      assert.ok(!turn1Tool, 'turn 1 tool message should NOT be preserved (it is in fold zone)');

      const foldNotes = seedMessages.filter(m => m.content.includes('[Folded tool activity]'));
      assert.ok(foldNotes.length > 0, 'should have fold notes for folded turns');
    });

    it('preserves tool-result images only for explicitly preserved turns', () => {
      const managedImage = {
        path: 'C:/managed-images/hash.png',
        mediaType: 'image/png',
        source: 'C:/workspace/original.png',
      };
      const messages = [
        { role: 'user', content: 'read old image', turn: 0 },
        { role: 'assistant', content: '', turn: 0, toolCalls: [{ id: 'tc_old', name: 'read_image', arguments: '{}' }] },
        { role: 'tool', toolCallId: 'tc_old', content: '{"success":true}', turn: 0, images: [managedImage] },
        { role: 'user', content: 'read current image', turn: 1 },
        { role: 'assistant', content: '', turn: 1, toolCalls: [{ id: 'tc_keep', name: 'read_image', arguments: '{}' }] },
        { role: 'tool', toolCallId: 'tc_keep', content: '{"success":true}', turn: 1, images: [managedImage] },
      ];
      const policy = normalizeExportPolicy({ preservedTurns: [1] });
      const { seedMessages } = buildTrimmedSeedMessages(messages, policy);

      assert.ok(!seedMessages.some(m => m.role === 'tool' && m.toolCallId === 'tc_old'),
        'folded turn must not retain the old tool image');
      const preserved = seedMessages.find(m => m.role === 'tool' && m.toolCallId === 'tc_keep');
      assert.ok(preserved, 'explicitly preserved tool result should survive trim');
      assert.deepEqual((preserved as any).images, [managedImage]);
    });

    it('preservedTurns takes precedence over fullPreserveFromTurn', () => {
      const messages = [
        { role: 'user', content: 'msg0', turn: 0 },
        { role: 'assistant', content: 'reply0', turn: 0, toolCalls: [{ name: 'read', arguments: '{}' }] },
        { role: 'tool', toolCallId: 'tc1', content: '{}', turn: 0 },
        { role: 'user', content: 'msg1', turn: 1 },
        { role: 'assistant', content: 'reply1', turn: 1 },
        { role: 'user', content: 'msg2', turn: 2 },
        { role: 'assistant', content: 'reply2', turn: 2, toolCalls: [{ name: 'edit', arguments: '{}' }] },
        { role: 'tool', toolCallId: 'tc2', content: '{}', turn: 2 },
      ];
      const policy = normalizeExportPolicy({ fullPreserveFromTurn: 0, preservedTurns: [2] });
      const { seedMessages, stats } = buildTrimmedSeedMessages(messages, policy);

      const turn2Tool = seedMessages.find(m => m.role === 'tool' && m.turn === 2);
      assert.ok(turn2Tool, 'turn 2 tool should be preserved (in preservedTurnSet)');

      const turn0Tool = seedMessages.find(m => m.role === 'tool' && m.turn === 0);
      assert.ok(!turn0Tool, 'turn 0 tool should NOT be preserved (preservedTurns overrides fullPreserveFromTurn)');
      assert.ok(stats.foldedToolCallCount > 0, 'turn 0 tool calls should be folded');
    });
  });

  describe('Fix: consecutive tool-only assistant turns merge into one fold', () => {
    it('produces a single fold note for consecutive tool-only assistant messages', () => {
      const messages = [
        { role: 'user', content: 'fix the bug', turn: 0 },
        { role: 'assistant', content: 'Let me investigate.', turn: 0, toolCalls: [{ name: 'grep', arguments: '{}' }] },
        { role: 'tool', toolCallId: 'tc1', content: '{"result":"match found"}', turn: 0 },
        { role: 'assistant', content: '', turn: 0, toolCalls: [{ name: 'grep', arguments: '{}' }] },
        { role: 'tool', toolCallId: 'tc2', content: '{"result":"another match"}', turn: 0 },
        { role: 'assistant', content: '', turn: 0, toolCalls: [{ name: 'bash', arguments: '{}' }] },
        { role: 'tool', toolCallId: 'tc3', content: '{"result":"done"}', turn: 0 },
        { role: 'assistant', content: '', turn: 0, toolCalls: [{ name: 'read', arguments: '{"filePath":"a.js"}' }] },
        { role: 'tool', toolCallId: 'tc4', content: '{"result":"file content"}', turn: 0 },
        { role: 'assistant', content: 'Found the issue.', turn: 0 },
        { role: 'user', content: 'great', turn: 1 },
        { role: 'assistant', content: 'done', turn: 1 },
      ];
      const policy = normalizeExportPolicy({ preservedTurns: [1] });
      const { seedMessages, stats } = buildTrimmedSeedMessages(messages, policy);

      const foldNotes = seedMessages.filter(m => m.content.includes('[Folded tool activity]'));
      assert.equal(foldNotes.length, 1, 'consecutive tool-only turns should produce exactly ONE fold note');
      assert.ok(foldNotes[0].content.includes('grep'), 'fold should contain grep');
      assert.ok(foldNotes[0].content.includes('bash'), 'fold should contain bash');
      assert.ok(foldNotes[0].content.includes('read'), 'fold should contain read');
      assert.equal(stats.foldedToolNoteCount, 1, 'only one foldedToolNoteCount');
      assert.equal(stats.foldedToolCallCount, 4, 'all 4 tool calls folded');
    });

    it('groups all tool calls in a call across assistant prose and closes before the next user input', () => {
      const messages = [
        { role: 'user', content: 'do task', turn: 0 },
        { role: 'assistant', content: 'Step 1.', turn: 0, toolCalls: [{ name: 'grep', arguments: '{}' }] },
        { role: 'tool', toolCallId: 'tc1', content: '{}', turn: 0 },
        { role: 'assistant', content: 'Step 2.', turn: 0, toolCalls: [{ name: 'bash', arguments: '{}' }] },
        { role: 'tool', toolCallId: 'tc2', content: '{}', turn: 0 },
        { role: 'assistant', content: 'Finished this request.', turn: 0 },
        { role: 'user', content: 'next request', turn: 1 },
        { role: 'assistant', content: 'done', turn: 1 },
      ];
      const policy = normalizeExportPolicy({ preservedTurns: [1] });
      const { seedMessages, stats } = buildTrimmedSeedMessages(messages, policy);

      const foldNotes = seedMessages.filter(m => m.content.includes('[Folded tool activity]'));
      assert.equal(foldNotes.length, 1, 'one user-input call produces one folded activity note');
      assert.equal(stats.foldedToolNoteCount, 1, 'the transform reports the actual number of emitted notes');
      assert.match(foldNotes[0].content, /Tool calls since user input above, through here:/);
      assert.match(foldNotes[0].content, /assistant tool calls: grep; bash/);
      assert.deepEqual(seedMessages.filter(m => m.role === 'assistant' && m.turn === 0).map(m => m.content),
        ['Step 1.', 'Step 2.', 'Finished this request.']);
      assert.equal(seedMessages.indexOf(foldNotes[0]),
        seedMessages.findIndex(m => m.role === 'user' && m.content === 'next request') - 1);
    });
  });

  function assertReplayedToolCallsArePaired(seedMessages: any[]) {
    const callIds = new Set();
    const outputIds = new Set();
    for (const message of seedMessages) {
      for (const call of Array.isArray(message?.toolCalls) ? message.toolCalls : []) {
        if (call?.id) callIds.add(call.id);
      }
      if (message?.role === 'tool' && message.toolCallId) {
        outputIds.add(message.toolCallId);
      }
    }
    assert.deepEqual([...callIds].sort(), [...outputIds].sort(),
      'every replayed tool call must have exactly one replayed tool output');
  }

  describe('Continuity protected tools', () => {
    it('preserves protected tool calls and their tool results outside the normal preserve window', () => {
      const messages = [
        { role: 'user', content: 'plan this', turn: 0 },
        {
          role: 'assistant',
          content: '',
          turn: 0,
          toolCalls: [
            { id: 'tc_todo', name: 'task_update', arguments: '{"id":"1","status":"in_progress"}' },
            { id: 'tc_read', name: 'read', arguments: '{"filePath":"a.js"}' },
          ],
        },
        { role: 'tool', toolCallId: 'tc_todo', content: '{"ok":true}', turn: 0 },
        { role: 'tool', toolCallId: 'tc_read', content: '{"result":"file"}', turn: 0 },
        { role: 'user', content: 'continue', turn: 1 },
        { role: 'assistant', content: 'done', turn: 1 },
      ];
      const policy = normalizeExportPolicy({
        preservedTurns: [1],
        preserveToolNames: ['task_update'],
      });
      const { seedMessages, stats } = buildTrimmedSeedMessages(messages, policy);

      const protectedAssistant = seedMessages.find(m => m.role === 'assistant' && m.toolCalls?.some(tc => tc.name === 'task_update'));
      assert.ok(protectedAssistant, 'assistant message containing task_update should survive trim');
      assert.deepEqual((protectedAssistant as any).toolCalls.map((tc: any) => tc.id), ['tc_todo'],
        'mixed assistant batches must replay only calls whose outputs are preserved');
      assert.ok(seedMessages.some(m => m.role === 'tool' && m.toolCallId === 'tc_todo'), 'task_update tool result should survive trim');
      assert.ok(!seedMessages.some(m => m.role === 'tool' && m.toolCallId === 'tc_read'), 'unprotected read result should still be foldable/droppable');
      assert.ok(seedMessages.some(m => m.tag === 'folded-tool-activity' && m.content.includes('read')),
        'unprotected calls should be represented only by the fold note');
      assertReplayedToolCallsArePaired(seedMessages);
      assert.equal(stats.keptProtectedToolCallCount, 1);
      assert.equal(stats.keptProtectedToolMessageCount, 1);
    });

    it('replays only protected calls from a mixed parallel batch', () => {
      const messages = [
        { role: 'user', content: 'inspect and plan', turn: 0 },
        {
          role: 'assistant',
          content: 'I will set up the task and inspect the file.',
          turn: 0,
          toolCalls: [
            { id: 'tc_create', name: 'task_create', arguments: { subject: 'Inspect file' } },
            { id: 'tc_read', name: 'read', arguments: { filePath: 'app.js' } },
            { id: 'tc_grep', name: 'grep', arguments: { pattern: 'TODO' } },
          ],
        },
        { role: 'tool', toolCallId: 'tc_create', content: '{"success":true}', turn: 0 },
        { role: 'tool', toolCallId: 'tc_read', content: '{"type":"file","content":"..."}', turn: 0 },
        { role: 'tool', toolCallId: 'tc_grep', content: '{"matches":[]}', turn: 0 },
      ];
      const policy = normalizeExportPolicy({ preserveToolNames: ['task_create'] });
      const { seedMessages } = buildTrimmedSeedMessages(messages, policy);

      const replayedAssistant = seedMessages.find(message => message.role === 'assistant' && message.toolCalls?.length);
      assert.deepEqual((replayedAssistant as any).toolCalls.map((call: any) => call.id), ['tc_create']);
      assertReplayedToolCallsArePaired(seedMessages);
      assert.ok(seedMessages.some(message => message.tag === 'folded-tool-activity'
        && message.content.includes('read') && message.content.includes('grep')),
      'non-protected calls must remain only in the folded activity summary');
    });
  });

  describe('skill protection is message-level (not turn-level)', () => {
    it('protects only invoke_skill call and its result, NOT other tools in the same turn', () => {
      const messages = [
        { role: 'user', content: 'do research', turn: 0 },
        { role: 'assistant', content: '', turn: 0, toolCalls: [{ id: 'tc_skill', name: 'invoke_skill', arguments: '{"skill":"test"}' }] },
        { role: 'tool', toolCallId: 'tc_skill', content: '{"success":true,"result":"skill content"}', turn: 0 },
        { role: 'assistant', content: '', turn: 0, toolCalls: [{ id: 'tc_read', name: 'read', arguments: '{"filePath":"a.js"}' }] },
        { role: 'tool', toolCallId: 'tc_read', content: '{"success":true,"result":"file content"}', turn: 0 },
        { role: 'assistant', content: '', turn: 0, toolCalls: [{ id: 'tc_bash', name: 'bash', arguments: '{}' }] },
        { role: 'tool', toolCallId: 'tc_bash', content: '{"success":true,"result":"done"}', turn: 0 },
        { role: 'assistant', content: 'Finished research.', turn: 0 },
        { role: 'user', content: 'thanks', turn: 1 },
        { role: 'assistant', content: 'you are welcome', turn: 1 },
      ];

      const policy = normalizeExportPolicy({ preservedTurns: [], keepRecentSkillInvokes: 5 });
      const { seedMessages, stats } = buildTrimmedSeedMessages(messages, policy);

      const skillAssistant = seedMessages.find(m =>
        m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.some(tc => tc.name === 'invoke_skill'));
      assert.ok(skillAssistant, 'invoke_skill assistant message should be preserved');

      const skillTool = seedMessages.find(m => m.role === 'tool' && m.toolCallId === 'tc_skill');
      assert.ok(skillTool, 'invoke_skill tool result should be preserved');
      assert.deepEqual((skillAssistant as any).toolCalls.map((tc: any) => tc.id), ['tc_skill'],
        'a mixed skill batch must not replay calls whose outputs were folded');
      assertReplayedToolCallsArePaired(seedMessages);

      const readTool = seedMessages.find(m => m.role === 'tool' && m.toolCallId === 'tc_read');
      assert.ok(!readTool, 'read tool result should NOT be preserved (not a skill call)');
      const bashTool = seedMessages.find(m => m.role === 'tool' && m.toolCallId === 'tc_bash');
      assert.ok(!bashTool, 'bash tool result should NOT be preserved (not a skill call)');

      const foldNotes = seedMessages.filter(m => m.content.includes('[Folded tool activity]'));
      assert.ok(foldNotes.length > 0, 'non-skill tool calls should be folded');
      assert.ok(stats.foldedToolCallCount > 0, 'folded tool call count should be > 0');
    });

    it('protects skill calls even when preservedTurns is null (default behavior)', () => {
      const messages = [
        { role: 'user', content: 'do research', turn: 0 },
        { role: 'assistant', content: '', turn: 0, toolCalls: [{ id: 'tc_skill', name: 'invoke_skill', arguments: '{"skill":"test"}' }] },
        { role: 'tool', toolCallId: 'tc_skill', content: '{"success":true,"result":"skill content"}', turn: 0 },
        { role: 'user', content: 'thanks', turn: 1 },
        { role: 'assistant', content: 'welcome', turn: 1 },
      ];

      const policy = normalizeExportPolicy({ keepRecentSkillInvokes: 5 });
      const { seedMessages } = buildTrimmedSeedMessages(messages, policy);

      const skillTool = seedMessages.find(m => m.role === 'tool' && m.toolCallId === 'tc_skill');
      assert.ok(skillTool, 'skill tool result should be preserved when preservedTurns is null');
    });

    it('does NOT protect skill calls when keepRecentSkillInvokes is disabled', () => {
      const messages = [
        { role: 'user', content: 'do research', turn: 0 },
        { role: 'assistant', content: '', turn: 0, toolCalls: [{ id: 'tc_skill', name: 'invoke_skill', arguments: '{"skill":"test"}' }] },
        { role: 'tool', toolCallId: 'tc_skill', content: '{"success":true,"result":"skill content"}', turn: 0 },
        { role: 'user', content: 'thanks', turn: 1 },
        { role: 'assistant', content: 'welcome', turn: 1 },
      ];

      const policy = normalizeExportPolicy({ keepRecentSkillInvokes: null });
      const { seedMessages } = buildTrimmedSeedMessages(messages, policy);

      const skillTool = seedMessages.find(m => m.role === 'tool' && m.toolCallId === 'tc_skill');
      assert.ok(!skillTool, 'skill tool result should NOT be preserved when keepRecentSkillInvokes is null');
    });
  });

  describe('keepRecentToolCalls protects the last N tool call pairs', () => {
    it('protects the last N tool calls (any tool) and folds older ones', () => {
      const messages = [
        { role: 'user', content: 'task', turn: 0 },
        { role: 'assistant', content: '', turn: 0, toolCalls: [{ id: 'tc_old', name: 'read', arguments: '{"filePath":"old.js"}' }] },
        { role: 'tool', toolCallId: 'tc_old', content: 'old file content', turn: 0 },
        { role: 'assistant', content: '', turn: 0, toolCalls: [{ id: 'tc_mid', name: 'read', arguments: '{"filePath":"mid.js"}' }] },
        { role: 'tool', toolCallId: 'tc_mid', content: 'mid file content', turn: 0 },
        { role: 'assistant', content: '', turn: 1, toolCalls: [{ id: 'tc_new', name: 'edit', arguments: '{"filePath":"new.js"}' }] },
        { role: 'tool', toolCallId: 'tc_new', content: 'edited ok', turn: 1 },
        { role: 'assistant', content: 'done', turn: 1 },
      ];

      const policy = normalizeExportPolicy({ keepRecentToolCalls: 2 });
      const { seedMessages, stats } = buildTrimmedSeedMessages(messages, policy);

      assert.ok(seedMessages.find(m => m.role === 'tool' && m.toolCallId === 'tc_mid'), '2nd-most-recent tool result should be protected');
      assert.ok(seedMessages.find(m => m.role === 'tool' && m.toolCallId === 'tc_new'), 'most recent tool result should be protected');
      assert.ok(!seedMessages.find(m => m.role === 'tool' && m.toolCallId === 'tc_old'), 'older tool result should be folded');
      assert.ok(stats.keptProtectedToolCallCount >= 2, 'protected calls should be counted');
      assert.ok(seedMessages.some(m => m.content.includes('[Folded tool activity]') && m.content.includes('read(old.js)')),
        'unprotected call should only appear in the folded note');
      assertReplayedToolCallsArePaired(seedMessages);
    });

    it('counts per call, not per message: a mixed batch replays only the protected calls', () => {
      const messages = [
        { role: 'user', content: 'batch', turn: 0 },
        { role: 'assistant', content: '', turn: 0, toolCalls: [
          { id: 'tc_a', name: 'read', arguments: '{"filePath":"a.js"}' },
          { id: 'tc_b', name: 'read', arguments: '{"filePath":"b.js"}' },
          { id: 'tc_c', name: 'read', arguments: '{"filePath":"c.js"}' },
        ] },
        { role: 'tool', toolCallId: 'tc_a', content: 'a content', turn: 0 },
        { role: 'tool', toolCallId: 'tc_b', content: 'b content', turn: 0 },
        { role: 'tool', toolCallId: 'tc_c', content: 'c content', turn: 0 },
        { role: 'assistant', content: 'batch done', turn: 0 },
      ];

      const policy = normalizeExportPolicy({ keepRecentToolCalls: 1 });
      const { seedMessages } = buildTrimmedSeedMessages(messages, policy);

      const replayedCalls = seedMessages
        .filter(m => m.role === 'assistant' && Array.isArray(m.toolCalls))
        .flatMap(m => m.toolCalls.map((tc: any) => tc.id));
      assert.deepEqual(replayedCalls, ['tc_c'], 'only the most recent call should be replayed');
      assert.ok(seedMessages.find(m => m.role === 'tool' && m.toolCallId === 'tc_c'), 'protected result kept');
      assert.ok(!seedMessages.find(m => m.role === 'tool' && m.toolCallId === 'tc_a'), 'unprotected result folded');
      assert.ok(!seedMessages.find(m => m.role === 'tool' && m.toolCallId === 'tc_b'), 'unprotected result folded');
      assert.ok(seedMessages.some(m => m.content.includes('[Folded tool activity]') && m.content.includes('read(a.js)') && m.content.includes('read(b.js)')),
        'unprotected calls from the mixed batch should appear in the fold note');
      assertReplayedToolCallsArePaired(seedMessages);
    });

    it('does NOT protect tool calls when keepRecentToolCalls is disabled', () => {
      const messages = [
        { role: 'user', content: 'task', turn: 0 },
        { role: 'assistant', content: '', turn: 0, toolCalls: [{ id: 'tc_x', name: 'read', arguments: '{"filePath":"x.js"}' }] },
        { role: 'tool', toolCallId: 'tc_x', content: 'x content', turn: 0 },
        { role: 'assistant', content: 'done', turn: 0 },
      ];

      const policy = normalizeExportPolicy({ keepRecentToolCalls: null });
      const { seedMessages } = buildTrimmedSeedMessages(messages, policy);

      assert.ok(!seedMessages.find(m => m.role === 'tool' && m.toolCallId === 'tc_x'),
        'tool result should NOT be preserved when keepRecentToolCalls is null');
      assert.ok(seedMessages.some(m => m.content.includes('[Folded tool activity]')), 'call should be folded');
    });
  });

  describe('Fix 1: seed feature turn collision verification (logic)', () => {
    it('computes correct _callIndex = maxTurn + 1 for non-colliding user turn', () => {
      const seedMessages = [
        { role: 'user', content: 'msg0', turn: 0 },
        { role: 'assistant', content: 'reply0', turn: 0 },
        { role: 'user', content: 'msg1', turn: 1 },
        { role: 'assistant', content: 'reply1', turn: 1 },
        { role: 'user', content: 'msg2', turn: 2 },
        { role: 'assistant', content: 'reply2', turn: 2 },
      ];

      let fallbackTurn = 0;
      let injectionTurn = fallbackTurn;
      for (const message of seedMessages) {
        const turn = typeof message.turn === 'number' ? message.turn : fallbackTurn;
        injectionTurn = Math.max(injectionTurn, turn + 1);
      }

      const oldCallIndex = injectionTurn - 1;
      assert.equal(oldCallIndex, 2, 'old logic sets _callIndex to 2 (collides with seed turn 2)');

      const newCallIndex = injectionTurn;
      assert.equal(newCallIndex, 3, 'new logic sets _callIndex to 3 (no collision)');
    });

    it('handles seed messages without explicit turns', () => {
      const seedMessages = [
        { role: 'user', content: 'msg0' },
        { role: 'assistant', content: 'reply0' },
        { role: 'user', content: 'msg1' },
      ];

      let fallbackTurn = 0;
      let injectionTurn = fallbackTurn;
      seedMessages.forEach((message, index) => {
        const turn = typeof message.turn === 'number' ? message.turn : (fallbackTurn + index);
        injectionTurn = Math.max(injectionTurn, turn + 1);
      });

      assert.equal(injectionTurn, 3);
      assert.equal(injectionTurn - 1, 2, 'old logic would collide');
    });
  });

  // ===== tag-based system message preservation =====

  describe('keepSystemTags default', () => {
    it('includes folded-tool-activity in DEFAULT_EXPORT_POLICY', () => {
      assert.ok(DEFAULT_EXPORT_POLICY.keepSystemTags.includes('folded-tool-activity'));
    });

    it('normalizeExportPolicy keeps default keepSystemTags when not specified', () => {
      const policy = normalizeExportPolicy({});
      assert.ok(policy.keepSystemTags.includes('folded-tool-activity'));
    });

    it('normalizeExportPolicy respects explicit keepSystemTags override', () => {
      const policy = normalizeExportPolicy({ keepSystemTags: ['custom-tag'] });
      assert.deepEqual(policy.keepSystemTags, ['custom-tag']);
    });
  });

  describe('folded tool activity notes carry tag', () => {
    it('fold note has tag folded-tool-activity', () => {
      const messages = [
        { role: 'user', content: 'first', turn: 0 },
        { role: 'assistant', content: '', turn: 0, toolCalls: [{ name: 'read', arguments: '{"filePath":"a.js"}' }] },
        { role: 'tool', toolCallId: 'tc1', content: '{"success":true}', turn: 0 },
        { role: 'user', content: 'second', turn: 1 },
        { role: 'assistant', content: 'done', turn: 1 },
      ];
      const policy = normalizeExportPolicy({ preservedTurns: [1] });
      const { seedMessages } = buildTrimmedSeedMessages(messages, policy);

      const foldNotes = seedMessages.filter(m => m.tag === 'folded-tool-activity');
      assert.ok(foldNotes.length > 0, 'should have at least one fold note with tag');

      const allFoldNotes = seedMessages.filter(m => m.content.includes('[Folded tool activity]'));
      assert.equal(foldNotes.length, allFoldNotes.length, 'all fold notes should carry the tag');
    });
  });

  describe('repeated trim preserves tagged system messages', () => {
    it('second trim does not drop fold notes from first trim', () => {
      const afterFirstTrim = [
        { role: 'user', content: 'original question', turn: 0 },
        { role: 'system', content: '[Folded tool activity]\nassistant tool calls: read(a.js)', turn: 0, tag: 'folded-tool-activity' },
        { role: 'user', content: 'follow up', turn: 1 },
        { role: 'assistant', content: 'answer', turn: 1 },
      ];

      const policy = normalizeExportPolicy({ preservedTurns: [1] });
      const { seedMessages } = buildTrimmedSeedMessages(afterFirstTrim, policy);

      const survivingFoldNotes = seedMessages.filter(m =>
        m.tag === 'folded-tool-activity' && m.content.includes('[Folded tool activity]'));
      assert.ok(survivingFoldNotes.length > 0,
        'fold note with tag folded-tool-activity must survive second trim');
    });

    it('merges an inherited note with new calls in the same call instead of appending a second note', () => {
      // Successor session: the previous generation folded read(server.log) ×2 into
      // a note for turn 0, and the same call later ran a new bash command.
      const source = [
        { role: 'user', content: 'old request', turn: 0 },
        { role: 'assistant', content: 'I checked the log.', turn: 0 },
        { role: 'system', content: '[Folded tool activity]\nassistant tool calls: read(server.log) ×2', turn: 0, tag: 'folded-tool-activity' },
        { role: 'assistant', content: 'Now rerun the check.', turn: 0, toolCalls: [{ name: 'bash', arguments: '{}' }] },
        { role: 'tool', toolCallId: 'tc1', content: '{}', turn: 0 },
        { role: 'user', content: 'current request', turn: 1 },
        { role: 'assistant', content: 'verified', turn: 1 },
      ];
      const { seedMessages } = buildTrimmedSeedMessages(source, normalizeExportPolicy({}));

      const notes = seedMessages.filter(m => m.tag === 'folded-tool-activity');
      assert.equal(notes.length, 1, 'inherited and new activity in one call must yield a single note');
      assert.match(notes[0].content, /read\(server\.log\) ×2/, 'inherited counts survive the merge');
      assert.match(notes[0].content, /bash/, 'new activity is merged into the same note');
      assert.equal(seedMessages.indexOf(notes[0]),
        seedMessages.findIndex(m => m.role === 'user' && m.content === 'current request') - 1,
        'the merged note is emitted at the call boundary');
    });

    it('applies source/tag rules to preserve matching injected system messages and drops non-matches', () => {
      const messages = [
        { role: 'system', content: 'keep reference reminder', turn: 0, source: 'session-reference', tag: { kind: 'session-reference' } },
        { role: 'system', content: 'other feature', turn: 0, source: 'time-awareness', tag: { kind: 'session-reference' } },
        { role: 'system', content: 'legacy tag only', turn: 0, tag: 'folded-tool-activity' },
      ];
      const { seedMessages } = buildTrimmedSeedMessages(messages, normalizeExportPolicy({
        messageRules: [{ role: 'system', source: 'session-reference', tag: { kind: 'session-reference' }, action: 'keep' }],
      }));

      assert.deepEqual(seedMessages.map(message => message.content), ['keep reference reminder', 'legacy tag only']);
      assert.equal(seedMessages[0].source, 'session-reference');
      assert.deepEqual(seedMessages[0].tag, { kind: 'session-reference' });
    });

    it('untagged system messages are still dropped by default', () => {
      const messages = [
        { role: 'user', content: 'first', turn: 0 },
        { role: 'system', content: 'some runtime reminder without tag', turn: 0 },
        { role: 'assistant', content: 'reply', turn: 0 },
        { role: 'user', content: 'second', turn: 1 },
        { role: 'assistant', content: 'reply2', turn: 1 },
      ];

      const policy = normalizeExportPolicy({ preservedTurns: [1] });
      const { seedMessages } = buildTrimmedSeedMessages(messages, policy);

      const survivingUntaggedSystem = seedMessages.filter(m =>
        m.role === 'system' && !m.tag);
      assert.equal(survivingUntaggedSystem.length, 0,
        'untagged system messages should be dropped');
    });

    it('includeSystemMessages=true overrides keepSystemTags and keeps all system messages', () => {
      const messages = [
        { role: 'user', content: 'first', turn: 0 },
        { role: 'system', content: 'untagged reminder', turn: 0 },
        { role: 'system', content: 'tagged note', turn: 0, tag: 'folded-tool-activity' },
        { role: 'user', content: 'second', turn: 1 },
        { role: 'assistant', content: 'reply', turn: 1 },
      ];

      const policy = normalizeExportPolicy({ preservedTurns: [1], includeSystemMessages: true });
      const { seedMessages } = buildTrimmedSeedMessages(messages, policy);

      const systemMessages = seedMessages.filter(m => m.role === 'system');
      assert.ok(systemMessages.length >= 2, 'both system messages should survive');
    });
  });

  describe('preserve zone passes tag through unchanged', () => {
    it('preserved system messages keep their tag', () => {
      const messages = [
        { role: 'user', content: 'first', turn: 0 },
        { role: 'system', content: 'tagged note', turn: 0, tag: 'folded-tool-activity' },
        { role: 'user', content: 'second', turn: 1 },
        { role: 'assistant', content: 'reply', turn: 1 },
      ];

      const policy = normalizeExportPolicy({ preservedTurns: [0, 1] });
      const { seedMessages } = buildTrimmedSeedMessages(messages, policy);

      const taggedSystem = seedMessages.find(m =>
        m.role === 'system' && m.tag === 'folded-tool-activity');
      assert.ok(taggedSystem, 'preserved system message should retain its tag');
    });
  });

  describe('preservedMsgRanges: message-index-based preservation', () => {
    it('preserves tool messages at specified indices, folds the rest', () => {
      const messages = [
        { role: 'user', content: 'first', turn: 0 },
        { role: 'assistant', content: 'a0', turn: 0, toolCalls: [{ name: 'read', arguments: '{"filePath":"a.js"}' }] },
        { role: 'tool', toolCallId: 'tc1', content: '{"success":true}', turn: 0 },
        { role: 'user', content: 'second', turn: 1 },
        { role: 'assistant', content: 'a1', turn: 1, toolCalls: [{ name: 'read', arguments: '{"filePath":"b.js"}' }] },
        { role: 'tool', toolCallId: 'tc2', content: '{"success":true}', turn: 1 },
        { role: 'user', content: 'third', turn: 2 },
        { role: 'assistant', content: 'a2', turn: 2, toolCalls: [{ name: 'read', arguments: '{"filePath":"c.js"}' }] },
        { role: 'tool', toolCallId: 'tc3', content: '{"success":true}', turn: 2 },
      ];
      const policy = normalizeExportPolicy({ preservedMsgRanges: [[6, 8]] });
      const { seedMessages } = buildTrimmedSeedMessages(messages, policy);

      const tc3 = seedMessages.find(m => m.role === 'tool' && m.toolCallId === 'tc3');
      assert.ok(tc3, 'tool result in preserved range should be kept as-is');

      const tc1 = seedMessages.find(m => m.role === 'tool' && m.toolCallId === 'tc1');
      const tc2 = seedMessages.find(m => m.role === 'tool' && m.toolCallId === 'tc2');
      assert.ok(!tc1, 'tool result outside preserved range should be folded/dropped');
      assert.ok(!tc2, 'tool result outside preserved range should be folded/dropped');
    });

    it('takes precedence over preservedTurns when both are set', () => {
      const messages = [
        { role: 'user', content: 'initial', turn: 1 },
        { role: 'assistant', content: 'working', turn: 1, toolCalls: [{ name: 'read', arguments: '{"filePath":"a.js"}' }] },
        { role: 'tool', toolCallId: 'tc1', content: '{"success":true}', turn: 1 },
        { role: 'user', content: 'queued input', turn: 1 },
        { role: 'assistant', content: 'reply', turn: 1, toolCalls: [{ name: 'read', arguments: '{"filePath":"b.js"}' }] },
        { role: 'tool', toolCallId: 'tc2', content: '{"success":true}', turn: 1 },
      ];
      const policy = normalizeExportPolicy({
        preservedTurns: [1],
        preservedMsgRanges: [[3, 5]],
      });
      const { seedMessages } = buildTrimmedSeedMessages(messages, policy);

      const tc1 = seedMessages.find(m => m.role === 'tool' && m.toolCallId === 'tc1');
      assert.ok(!tc1, 'tc1 outside preservedMsgRange should be folded even though turn matches preservedTurns');

      const tc2 = seedMessages.find(m => m.role === 'tool' && m.toolCallId === 'tc2');
      assert.ok(tc2, 'tc2 inside preservedMsgRange should be preserved');
    });

    it('correctly handles same-turn multiple user messages (the bug scenario)', () => {
      const messages = [
        { role: 'user', content: 'hello', turn: 0 },
        { role: 'assistant', content: 'hi', turn: 0 },
        { role: 'user', content: 'do task', turn: 1 },
        { role: 'assistant', content: 'working', turn: 1, toolCalls: [{ name: 'read', arguments: '{"filePath":"a.js"}' }] },
        { role: 'tool', toolCallId: 'tc1', content: '{"success":true}', turn: 1 },
        { role: 'user', content: 'also check b.js', turn: 1 },
        { role: 'assistant', content: 'ok', turn: 1, toolCalls: [{ name: 'read', arguments: '{"filePath":"b.js"}' }] },
        { role: 'tool', toolCallId: 'tc2', content: '{"success":true}', turn: 1 },
        { role: 'assistant', content: 'done', turn: 1 },
      ];
      const policy = normalizeExportPolicy({
        preservedMsgRanges: [[5, 8]],
      });
      const { seedMessages } = buildTrimmedSeedMessages(messages, policy);

      const doTaskUser = seedMessages.find(m => m.role === 'user' && m.content === 'do task');
      assert.ok(!doTaskUser || !doTaskUser.toolCalls,
        'first user message in turn 1 should not be in preserve zone');

      const queuedUser = seedMessages.find(m => m.role === 'user' && m.content === 'also check b.js');
      assert.ok(queuedUser, 'queued user message should be preserved');

      const tc2Tool = seedMessages.find(m => m.role === 'tool' && m.toolCallId === 'tc2');
      assert.ok(tc2Tool, 'tool result for preserved range should be kept');

      const tc1Tool = seedMessages.find(m => m.role === 'tool' && m.toolCallId === 'tc1');
      assert.ok(!tc1Tool, 'tool result outside preserved range should be folded/dropped');
    });
  });
});

describe('TrimTranscriptTransformation seedBoundary（ADR-0024 PR-3）', () => {
  it('declares seedBoundary: 全部产物为保留素材 + 折叠注，无追加注入', async () => {
    const t = new TrimTranscriptTransformation();
    const snapshot = {
      runtime: {
        context: {
          messages: [
            { role: 'user', content: 'do task', turn: 0 },
            { role: 'assistant', content: '', turn: 0, toolCalls: [{ name: 'read', arguments: '{"filePath":"a.js"}' }] },
            { role: 'tool', toolCallId: 'tc1', content: '{"success":true,"result":"body"}', turn: 0 },
            { role: 'user', content: 'next', turn: 1 },
            { role: 'assistant', content: 'done', turn: 1 },
          ],
        },
      },
    } as any;

    const seed = await t.transform({ sourceSnapshot: snapshot }, { llm: null as never });
    const boundary = seed.content.seedBoundary!;
    const stats = (seed.bookkeeping as any).stats;

    assert.equal(boundary.seedMessageCount, seed.content.seedMessages.length);
    assert.equal(
      boundary.seedMessageCount,
      stats.keptSeedMessageCount + stats.foldedToolNoteCount,
      'seedMessageCount 必须与变换内部账目一致（保留 + 折叠注）',
    );
    assert.deepEqual(boundary.appendedInjection, [], 'trim 变换不追加注入项');
  });
});
