/**
 * WorkThread 锚点层测试（ticket 007）。
 *
 * 自 Claw `test/thread-control.test.js` 随迁并按职责拆分：
 * - WorkThreadStore：持久化、revision 自增、乐观并发、串行锁、无变更跳写、读时归一
 * - WorkThreadInbox：幂等入队、稳定排序、终态裁剪
 * - WorkThread：start 显式创建、head 推进事务、交接挡板、指令幂等、投递门槛、
 *   hold 开关、closeThread 收口（挂接看板的运行时事件路径测试见 board.test.ts）
 *
 * bridge 注入接口（submitTurn / resolveRuntimeViewerId / enabled）保持可 stub。
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { WorkThreadStore, WorkThreadNotFoundError, WorkThreadRevisionConflictError } from '../../src/core/workthread/store.js';
import { WorkThread, WorkThreadNotFoundError as CoreThreadNotFound, DEFAULT_SUCCESSION_INSTRUCTION, HANDOFF_STALE_MS } from '../../src/core/workthread/core.js';
import { WorkThreadRuntimeBridge } from '../../src/core/workthread/bridge.js';
import {
  appendCommand,
  createCommandRecord,
  pendingCommands,
  pruneCommands,
  WorkThreadCommandStatus,
} from '../../src/core/workthread/inbox.js';

async function makeTempRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'agentdev-workthread-'));
}

/** 锚点层套件：构造 WorkThread（无看板）。 */
function makeThread(
  root: string,
  bridge: WorkThreadRuntimeBridge = new WorkThreadRuntimeBridge(),
  options: { continuationPolicy?: { composeSuccessionInstruction: (ctx: { threadId: string; fromSessionId: string; reason: string }) => string } } = {},
) {
  const store = new WorkThreadStore({ rootDir: root });
  return { store, bridge, thread: new WorkThread({ store, bridge, ...options }) };
}

describe('WorkThreadStore', () => {
  let root: string;
  beforeAll(async () => {
    root = await makeTempRoot();
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('create / get / list roundtrip with index summary', async () => {
    const store = new WorkThreadStore({ rootDir: root });
    const record: any = {
      threadId: 'wt-test-alpha',
      agentId: 'programming-helper',
      workspaceId: 'programming-helper',
      title: 'demo',
      status: 'open',
      rootSessionId: 'sess-1',
      headSessionId: 'sess-1',
      sessionChain: [
        { sessionId: 'sess-1', role: 'head', startedAt: 1, endedAt: null, endKind: null, successorSessionId: null },
      ],
      commands: [],
      pendingSuccession: null,
      hold: false,
      lifecycleEvents: [],
      lastLifecycleEvent: null,
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    await store.create(record);

    const loaded = await store.get('wt-test-alpha');
    expect(loaded?.headSessionId).toBe('sess-1');

    const list = (await store.list()) as Array<{ threadId: string; sessionIds: string[]; headSessionId: string; chainEdges: unknown[] }>;
    const entry = list.find((t) => t.threadId === 'wt-test-alpha');
    expect(entry).toBeTruthy();
    expect(entry!.sessionIds).toEqual(['sess-1']);
    expect(entry!.headSessionId).toBe('sess-1');
    // root 棒无接力边
    expect(entry!.chainEdges).toEqual([]);
  });

  it('remove deletes record file and index entry; absent thread is idempotent success', async () => {
    const store = new WorkThreadStore({ rootDir: root });
    const makeRecord = (threadId: string, sessionId: string): any => ({
      threadId,
      agentId: 'programming-helper',
      workspaceId: 'programming-helper',
      title: '',
      status: 'open',
      rootSessionId: sessionId,
      headSessionId: sessionId,
      sessionChain: [
        { sessionId, role: 'head', startedAt: 1, endedAt: null, endKind: null, successorSessionId: null },
      ],
      commands: [],
      pendingSuccession: null,
      hold: false,
      lifecycleEvents: [],
      lastLifecycleEvent: null,
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    await store.create(makeRecord('wt-remove-me', 'sess-rm'));
    await store.create(makeRecord('wt-keep', 'sess-keep'));

    const removed = await store.remove('wt-remove-me');
    expect(removed).toEqual({ removed: true, alreadyAbsent: false });
    expect(await store.get('wt-remove-me')).toBeNull();
    const list = (await store.list()) as Array<{ threadId: string }>;
    expect(list.some((t) => t.threadId === 'wt-remove-me')).toBe(false);
    // 并发创建的其它线程 index 条目不受删除影响（同 _indexLock 串行链）
    expect(list.some((t) => t.threadId === 'wt-keep')).toBe(true);

    // 幂等：不存在视为已删除（宿主级联删除的重试收敛终态）
    const again = await store.remove('wt-remove-me');
    expect(again).toEqual({ removed: false, alreadyAbsent: true });

    // 非法 id：明确失败而不是静默成功
    await expect(store.remove('')).rejects.toBeInstanceOf(WorkThreadNotFoundError);
  });

  it('index summary exposes relay edges for non-root legs', async () => {
    const store = new WorkThreadStore({ rootDir: root });
    const record: any = {
      threadId: 'wt-relay',
      agentId: 'coder',
      workspaceId: 'coder',
      title: '',
      status: 'open',
      rootSessionId: 's1',
      headSessionId: 's3',
      sessionChain: [
        { sessionId: 's1', role: 'predecessor', startedAt: 1, endedAt: 2, endKind: 'trim', successorSessionId: 's2' },
        { sessionId: 's2', role: 'predecessor', startedAt: 2, endedAt: 3, endKind: 'summary', successorSessionId: 's3' },
        { sessionId: 's3', role: 'head', startedAt: 3, endedAt: null, endKind: null, successorSessionId: null },
      ],
      commands: [],
      pendingSuccession: null,
      hold: false,
      lifecycleEvents: [],
      lastLifecycleEvent: null,
      revision: 3,
      createdAt: 1,
      updatedAt: 3,
    };
    await store.create(record);

    const list = (await store.list()) as Array<{ threadId: string; chainEdges: unknown[] }>;
    const entry = list.find((t) => t.threadId === 'wt-relay');
    expect(entry).toBeTruthy();
    // 非 root 棒各带来源与方式
    expect(entry!.chainEdges).toEqual([
      { sessionId: 's2', fromSessionId: 's1', relayKind: 'trim' },
      { sessionId: 's3', fromSessionId: 's2', relayKind: 'summary' },
    ]);
  });

  it('update bumps revision and persists mutation', async () => {
    const store = new WorkThreadStore({ rootDir: root });
    const record: any = {
      threadId: 'wt-rev', agentId: 'a', workspaceId: 'a', title: '', status: 'open',
      rootSessionId: 's1', headSessionId: 's1',
      sessionChain: [{ sessionId: 's1', role: 'head', startedAt: 1, endedAt: null, endKind: null, successorSessionId: null }],
      commands: [], pendingSuccession: null, hold: false, lifecycleEvents: [], lastLifecycleEvent: null,
      revision: 1, createdAt: 1, updatedAt: 1,
    };
    await store.create(record);

    const { record: updated, changed } = await store.update('wt-rev', (draft) => {
      draft.title = 'renamed';
      return draft;
    });
    expect(changed).toBe(true);
    expect(updated.revision).toBe(2);

    const reloaded = await store.get('wt-rev');
    expect(reloaded?.title).toBe('renamed');
    expect(reloaded?.revision).toBe(2);
  });

  it('no-op mutation is skipped (changed: false, revision unchanged)', async () => {
    const store = new WorkThreadStore({ rootDir: root });
    const before = await store.get('wt-rev');
    const { record, changed } = await store.update('wt-rev', (draft) => draft);
    expect(changed).toBe(false);
    expect(record.revision).toBe(before!.revision);
  });

  it('expectedRevision mismatch raises conflict', async () => {
    const store = new WorkThreadStore({ rootDir: root });
    await expect(
      () => store.update('wt-rev', (draft) => draft, { expectedRevision: 999 }),
    ).rejects.toThrow(WorkThreadRevisionConflictError);
  });

  it('missing thread raises WorkThreadNotFoundError', async () => {
    const store = new WorkThreadStore({ rootDir: root });
    await expect(() => store.update('wt-missing', (d) => d)).rejects.toThrow(WorkThreadNotFoundError);
  });

  it('concurrent updates serialize without lost writes', async () => {
    const store = new WorkThreadStore({ rootDir: root });
    const record: any = {
      threadId: 'wt-conc', agentId: 'a', workspaceId: 'a', title: '', status: 'open',
      rootSessionId: 's1', headSessionId: 's1',
      sessionChain: [{ sessionId: 's1', role: 'head', startedAt: 1, endedAt: null, endKind: null, successorSessionId: null }],
      commands: [], pendingSuccession: null, hold: false, lifecycleEvents: [], lastLifecycleEvent: null,
      revision: 1, createdAt: 1, updatedAt: 1,
    };
    await store.create(record);

    await Promise.all([
      store.update('wt-conc', (d) => { d.title = 'first'; return d; }),
      store.update('wt-conc', (d) => { (d as any).workspaceId = 'autonomous'; return d; }),
    ]);

    const final = await store.get('wt-conc');
    expect(final!.revision).toBe(3);
    expect(final!.title).toBe('first');
    expect(final!.workspaceId).toBe('autonomous');
  });

  it('legacy thread statuses are normalized on read and on create', async () => {
    const store = new WorkThreadStore({ rootDir: root });
    const base: any = {
      agentId: 'a', workspaceId: 'a', title: '', rootSessionId: 's1', headSessionId: 's1',
      sessionChain: [{ sessionId: 's1', role: 'head', startedAt: 1, endedAt: null, endKind: null, successorSessionId: null }],
      commands: [], pendingSuccession: null, hold: false, lifecycleEvents: [], lastLifecycleEvent: null,
      revision: 1, createdAt: 1, updatedAt: 1,
    };

    // 盘上旧值（旧状态空间）读时归一到新锚点域
    const cases: Array<[string, string, string]> = [
      ['wt-legacy-active', 'active', 'open'],
      ['wt-legacy-completed', 'completed', 'closed'],
      ['wt-legacy-cancelled', 'cancelled', 'closed'],
      ['wt-legacy-blocked', 'blocked', 'open'],
    ];
    for (const [threadId, written, expected] of cases) {
      await mkdir(join(root, 'threads'), { recursive: true });
      await writeJson(join(root, 'threads', `${threadId}.json`), { ...base, threadId, status: written });
      expect((await store.get(threadId))?.status).toBe(expected);
    }

    // create 入口同样归一
    await store.create({ ...base, threadId: 'wt-create-legacy', status: 'active' });
    expect((await store.get('wt-create-legacy'))?.status).toBe('open');
    const indexEntry = (await store.list()) as Array<{ threadId: string; status: string }>;
    expect(indexEntry.find((t) => t.threadId === 'wt-create-legacy')?.status).toBe('open');
  });
});

describe('WorkThreadInbox helpers', () => {
  it('pendingCommands sorts by createdAt then commandId', () => {
    const record = {
      commands: [
        { commandId: 'b', createdAt: 2, status: 'pending' },
        { commandId: 'a', createdAt: 1, status: 'pending' },
        { commandId: 'c', createdAt: 1, status: 'delivered' },
      ],
    };
    const pending = pendingCommands(record as any);
    expect(pending.map((c) => c.commandId)).toEqual(['a', 'b']);
  });

  it('pruneCommands drops oldest terminal commands beyond retention', () => {
    const commands: any[] = [];
    for (let i = 0; i < 12; i++) {
      // deliveredAt 显式归属旧棒窗口（< head 起点 100）：已归属的终态
      // 指令可裁。缺 deliveredAt 的形态已改语义（阶段 5 审查 P2-9：
      // 无法归属 → 等待接续分类转 unresolved，保守豁免不裁），由
      // workthread-succession-commit 的豁免用例锁定。
      commands.push({ commandId: `cmd-${i}`, status: WorkThreadCommandStatus.DELIVERED, createdAt: i, updatedAt: i, deliveredAt: i + 1 });
    }
    commands.push({ commandId: 'keep-me', status: WorkThreadCommandStatus.PENDING, createdAt: 99, updatedAt: 99 });

    const record = {
      commands,
      headSessionId: 's-head',
      sessionChain: [{ sessionId: 's-head', startedAt: 100, endedAt: null }],
    };
    const changed = pruneCommands(record as any, 5);
    expect(changed).toBe(true);
    expect(record.commands.length).toBe(6); // 5 terminal + 1 pending
    expect(record.commands.some((c) => c.commandId === 'keep-me')).toBe(true);
    expect(!record.commands.some((c) => c.commandId === 'cmd-0')).toBe(true); // 最旧被裁
  });

  it('appendCommand without idempotencyKey always appends', () => {
    const record: any = { commands: [] };
    const c1 = createCommandRecord({ threadId: 't', text: 'a' });
    const c2 = createCommandRecord({ threadId: 't', text: 'b' });
    expect(appendCommand(record, c1).duplicate).toBe(false);
    expect(appendCommand(record, c2).duplicate).toBe(false);
    expect(record.commands.length).toBe(2);
  });

  it('appendCommand is idempotent by idempotencyKey', () => {
    const record: any = { commands: [] };
    const c1 = createCommandRecord({ threadId: 't', text: 'x', idempotencyKey: 'k1' });
    const c2 = createCommandRecord({ threadId: 't', text: 'x', idempotencyKey: 'k1' });
    const first = appendCommand(record, c1);
    const second = appendCommand(record, c2);
    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(first.command.commandId).toBe(second.command.commandId);
  });
});

describe('WorkThread (anchor layer)', () => {
  let root: string;
  beforeAll(async () => {
    root = await makeTempRoot();
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('start seeds root/head and chain (explicit opt-in)', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'programming-helper', sessionId: 'sess-a' }, title: '修复登录' });
    expect(wt.threadId).toMatch(/^wt-/);
    expect(wt.headSessionId).toBe('sess-a');
    expect(wt.rootSessionId).toBe('sess-a');
    expect(wt.sessionChain.length).toBe(1);
    expect(wt.sessionChain[0].role).toBe('head');
    expect(wt.status).toBe('open');
  });

  it('start rejects invalid identifiers', async () => {
    const { thread } = makeThread(root);
    await expect(thread.start({ sessionRef: { agentId: '', sessionId: 's' } } as any)).rejects.toThrow();
    await expect(thread.start({ sessionRef: { agentId: 'a', sessionId: 'bad id with spaces' } } as any)).rejects.toThrow();
  });

  it('advanceHead closes old chain entry and moves head atomically', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 's1' } });
    await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 's1', reason: 'manual', seedContinuation: false });

    const advanced = await thread.advanceHead({
      threadId: wt.threadId,
      toSessionId: 's2',
      fromSessionId: 's1',
      expectedRevision: (await thread.getThread(wt.threadId))!.revision,
      endKind: 'context_rotation',
    });

    expect(advanced.headSessionId).toBe('s2');
    expect(advanced.sessionChain.length).toBe(2);
    const oldHead = advanced.sessionChain[0];
    expect(oldHead.role).toBe('predecessor');
    expect(oldHead.endKind).toBe('context_rotation');
    expect(oldHead.successorSessionId).toBe('s2');
    expect(advanced.sessionChain[1].role).toBe('head');
  });

  it('advanceHead guards: stale revision / wrong from / duplicate target / non-active', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 's1' } });

    await expect(
      () => thread.advanceHead({ threadId: wt.threadId, toSessionId: 's2', fromSessionId: 's1', expectedRevision: 999 }),
    ).rejects.toThrow(WorkThreadRevisionConflictError);
    await expect(
      () => thread.advanceHead({ threadId: wt.threadId, toSessionId: 's2', fromSessionId: 's1' }),
    ).rejects.toMatchObject({ code: 'handoff_not_started' });

    await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 's1', reason: 'manual', seedContinuation: false });
    await expect(
      () => thread.advanceHead({ threadId: wt.threadId, toSessionId: 's2', fromSessionId: 'wrong' }),
    ).rejects.toMatchObject({ code: 'head_mismatch' });

    await thread.advanceHead({ threadId: wt.threadId, toSessionId: 's2', fromSessionId: 's1' });
    await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 's2', reason: 'manual', seedContinuation: false });
    await expect(
      () => thread.advanceHead({ threadId: wt.threadId, toSessionId: 's2', fromSessionId: 's2' }),
    ).rejects.toMatchObject({ code: 'already_head' });
    await expect(
      () => thread.advanceHead({ threadId: wt.threadId, toSessionId: 's1', fromSessionId: 's2' }),
    ).rejects.toMatchObject({ code: 'duplicate_session' });

    await thread.closeThread(wt.threadId);
    await expect(
      () => thread.advanceHead({ threadId: wt.threadId, toSessionId: 's3', fromSessionId: 's2' }),
    ).rejects.toMatchObject({ code: 'thread_closed' });
  });

  it('advanceHead requires fromSessionId (head CAS is mandatory, K23)', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 's1' } });
    // 缺 fromSessionId 不再是「跳过 head 校验」，而是显式 400：
    // 幽灵任务防串台不允许合法绕过。
    await expect(
      () => thread.advanceHead({ threadId: wt.threadId, toSessionId: 's2' } as any),
    ).rejects.toMatchObject({ code: 'invalid_request', status: 400 });
  });

  it('closed thread cannot change hold and preserves the terminal snapshot', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 'closed-hold' } });
    const closed = await thread.closeThread(wt.threadId, { reason: 'user' });

    await expect(() => thread.setHold(wt.threadId, true))
      .rejects.toMatchObject({ code: 'thread_closed', status: 409 });
    const after = await thread.getThread(wt.threadId);
    expect(after).toMatchObject({ status: 'closed', hold: false, revision: closed.revision });
  });

  it('closeThread closes and cancels pending commands', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 's1' } });
    await thread.appendCommand({ threadId: wt.threadId, text: 'x', idempotencyKey: 'k1' });

    const closed = await thread.closeThread(wt.threadId, { reason: 'user' });
    expect(closed.status).toBe('closed');
    expect(closed.commands[0].status).toBe(WorkThreadCommandStatus.CANCELLED);
  });

  it('closeThread is terminal: idempotent close', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 'cl-s1' } });
    const first = await thread.closeThread(wt.threadId, { reason: 'user' });
    expect(first.status).toBe('closed');
    expect(first.closeReason).toBe('user');
    const second = await thread.closeThread(wt.threadId, { reason: 'again' });
    expect(second.status).toBe('closed');
    expect(second.closeReason).toBe('user', '重复 close 幂等，不改写首个 closeReason');
  });

  it('closed thread rejects setHold without changing the terminal record', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 'cl-hold' } });
    const closed = await thread.closeThread(wt.threadId, { reason: 'user' });
    const revision = closed.revision;

    await expect(() => thread.setHold(wt.threadId, true))
      .rejects.toMatchObject({ code: 'thread_closed', status: 409 });

    const after = await thread.getThread(wt.threadId);
    expect(after).toMatchObject({ status: 'closed', hold: false, revision });
  });

  it('cancelCommand also closes a delivered command until Viewer ack confirms consumption', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 's1' } });
    const { command } = await thread.appendCommand({ threadId: wt.threadId, text: 'x' });

    await thread.cancelCommand(wt.threadId, command.commandId);
    await thread.cancelCommand(wt.threadId, command.commandId); // 二次取消幂等

    const record = await thread.getThread(wt.threadId);
    expect(record!.commands[0].status).toBe(WorkThreadCommandStatus.CANCELLED);

    const delivered = await thread.appendCommand({ threadId: wt.threadId, text: 'delivered' });
    const bridge = (thread as any)._bridge;
    (bridge as any)._enabled = true;
    (bridge as any)._resolveRuntimeViewerId = () => 'viewer';
    (bridge as any)._submitTurn = async () => ({ success: true });
    await thread.deliverPendingCommands(wt.threadId);
    expect((await thread.getThread(wt.threadId))!.commands.find((c) => c.commandId === delivered.command.commandId)?.status)
      .toBe(WorkThreadCommandStatus.DELIVERED);
    await thread.cancelCommand(wt.threadId, delivered.command.commandId);
    expect((await thread.getThread(wt.threadId))!.commands.find((c) => c.commandId === delivered.command.commandId)?.status)
      .toBe(WorkThreadCommandStatus.CANCELLED);
  });

  it('cancelCommand never rewrites a FAILED terminal fact', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 's1' } });
    const { command } = await thread.appendCommand({ threadId: wt.threadId, text: 'will fail' });
    const bridge = (thread as any)._bridge;
    (bridge as any)._enabled = true;
    (bridge as any)._resolveRuntimeViewerId = () => 'viewer';
    // 非重试拒绝 → FAILED 终态（bridge 契约：抛 UserTurnDeliveryError 形错误）
    (bridge as any)._submitTurn = async () => {
      const error: any = new Error('viewer rejected');
      error.name = 'UserTurnDeliveryError';
      error.code = 'input_mode_conflict';
      error.retryable = false;
      throw error;
    };
    await thread.deliverPendingCommands(wt.threadId);
    expect((await thread.getThread(wt.threadId))!.commands[0].status).toBe(WorkThreadCommandStatus.FAILED);

    await thread.cancelCommand(wt.threadId, command.commandId);
    const after = (await thread.getThread(wt.threadId))!.commands[0];
    expect(after.status).toBe(WorkThreadCommandStatus.FAILED, 'interrupt 取消只收口 pending/delivered，不改写失败终态');
    expect(after.lastReason).toBe('input_mode_conflict');
  });

  it('appendCommand is idempotent by idempotencyKey', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 's1' } });

    const first = await thread.appendCommand({ threadId: wt.threadId, text: '请继续', idempotencyKey: 'ui-1' });
    const second = await thread.appendCommand({ threadId: wt.threadId, text: '请继续', idempotencyKey: 'ui-1' });

    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(first.command.commandId).toBe(second.command.commandId);

    const record = await thread.getThread(wt.threadId);
    expect(record!.commands.length).toBe(1);
  });

  it('appendCommand rejects empty text and unknown thread', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 's1' } });
    await expect(() => thread.appendCommand({ threadId: wt.threadId, text: '   ' })).rejects.toThrow();
    await expect(() => thread.appendCommand({ threadId: 'wt-none', text: 'x' })).rejects.toThrow(
      CoreThreadNotFound,
    );
  });

  it('appendCommand rejects writes to a closed thread (terminal state holds)', async () => {
    // 网关队列化（R6）后线程域输入一律入 Inbox；closed 是硬终态，指令
    // 入箱只会在无投递触发的状态下永久滞留——终态禁入由对象自身把守。
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 's1' } });
    await thread.closeThread(wt.threadId, { reason: 'done' });
    await expect(() => thread.appendCommand({ threadId: wt.threadId, text: 'late' }))
      .rejects.toMatchObject({ code: 'thread_closed', status: 409 });
    const record = await thread.getThread(wt.threadId);
    expect(record!.commands.every((c) => c.text !== 'late')).toBe(true);
  });

  it('appendCommand rejects unknown kind with 400 (no silent downgrade)', async () => {
    // kind 是官方封闭词表：未知值必须当场拒绝，而不是静默降级为
    // user_message——降级会让调用方误以为自定义意图已按原样入箱。
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 'k1' } });
    await expect(() => thread.appendCommand({ threadId: wt.threadId, text: 'x', kind: 'custom_kind' as never }))
      .rejects.toMatchObject({ code: 'invalid_request', status: 400 });
    // 未传 / 空串仍按官方默认
    await thread.appendCommand({ threadId: wt.threadId, text: 'a' });
    await thread.appendCommand({ threadId: wt.threadId, text: 'b', kind: '' });
    const after = await thread.getThread(wt.threadId);
    expect(after!.commands.map((c) => c.kind)).toEqual(['user_message', 'user_message']);
  });

  it('appendCommand persists kind "reminder" as turn identity (ADR-0024 decision 3)', async () => {
    // turn 身份槽位：定时唤醒提醒与用户消息共用指令入箱路径，身份落盘
    // 不丢——投递链路的转发由 bridge 契约测试覆盖。
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 'k2' } });
    const { command } = await thread.appendCommand({
      threadId: wt.threadId,
      text: '定时提醒：日程到点',
      kind: 'reminder',
    });
    expect(command.kind).toBe('reminder');
    const record = await thread.getThread(wt.threadId);
    expect(record!.commands[0].kind).toBe('reminder');
  });

  it('appendCommand persists metadata and accepts metadata-only turns', async () => {
    // user-turn 自由元数据随指令持久化（如会话引用）；K8 放宽为
    // text / images / metadata 至少其一非空——metadata-only 是内容承载。
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 'm1' } });

    const metadata = { 'session-reference': [{ agentId: 'programming-helper', sessionId: 'session-7', title: '引用' }] };
    const { command } = await thread.appendCommand({
      threadId: wt.threadId,
      text: '带引用的指令',
      metadata,
    });
    expect(command.metadata).toEqual(metadata);
    const record = await thread.getThread(wt.threadId);
    expect(record!.commands[0].metadata).toEqual(metadata);

    // metadata-only（空文本占位）：不再拒绝
    const only = await thread.appendCommand({ threadId: wt.threadId, text: ' ', metadata: { ref: 1 } });
    expect(only.command.metadata).toEqual({ ref: 1 });

    // 空文本且无任何附件字段：仍然拒绝
    await expect(() => thread.appendCommand({ threadId: wt.threadId, text: '   ' })).rejects.toThrow();
  });

  it('appendCommand duplicate keeps the existing metadata (no second command)', async () => {
    // 幂等命中既有指令时新 payload 不生效：重放携带不同 metadata 也不产生
    // 第二条指令，旧值胜出（宿主网关层负责差异留痕）。
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 'm2' } });

    const first = await thread.appendCommand({
      threadId: wt.threadId,
      text: '重放',
      idempotencyKey: 'dup-1',
      metadata: { ref: 'original' },
    });
    const second = await thread.appendCommand({
      threadId: wt.threadId,
      text: '重放',
      idempotencyKey: 'dup-1',
      metadata: { ref: 'replayed' },
    });

    expect(second.duplicate).toBe(true);
    expect(second.command.commandId).toBe(first.command.commandId);
    expect(second.command.metadata).toEqual({ ref: 'original' });
    const record = await thread.getThread(wt.threadId);
    expect(record!.commands).toHaveLength(1);
  });

  it('appendCommand rejects oversized or non-serializable metadata at the door', async () => {
    // 与 viewer user-turn 同源的形状防线（plain object、可序列化、≤16KB）：
    // 入箱必可投——缺防线时问题指令会在投递跳才失败落 FAILED。
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 'm3' } });

    await expect(() => thread.appendCommand({
      threadId: wt.threadId,
      text: 'x',
      metadata: { blob: 'a'.repeat(16_385) },
    })).rejects.toMatchObject({ code: 'invalid_request', status: 400 });

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await expect(() => thread.appendCommand({
      threadId: wt.threadId,
      text: 'x',
      metadata: circular,
    })).rejects.toMatchObject({ code: 'invalid_request', status: 400 });

    // 16KB 边界内放行
    const ok = await thread.appendCommand({
      threadId: wt.threadId,
      text: 'x',
      metadata: { blob: 'a'.repeat(16_360) },
    });
    expect(ok.command.metadata).toBeDefined();
  });

  it('findThreadBySession resolves indexed members without loading unrelated thread records', async () => {
    const { store, thread } = makeThread(root);
    await thread.start({ sessionRef: { agentId: 'a', sessionId: 'member-1' } });
    await thread.start({ sessionRef: { agentId: 'a', sessionId: 'member-2' } });
    const target = await thread.start({ sessionRef: { agentId: 'a', sessionId: 'member-3' } });

    let recordReads = 0;
    const originalGet = store.get.bind(store);
    store.get = async (threadId: string) => {
      recordReads += 1;
      return originalGet(threadId);
    };

    const found = await thread.findThreadBySession('a', 'member-3');
    expect(found?.threadId).toBe(target.threadId);
    expect(recordReads).toBe(1);
  });

  it('findThreadBySession keeps finding members when the index lacks member ids', async () => {
    const { store, thread } = makeThread(root);
    const target = await thread.start({ sessionRef: { agentId: 'a', sessionId: 'member-target' } });
    const index = await store.list() as Array<Record<string, unknown>>;
    const targetEntry = index.find((entry) => entry.threadId === target.threadId)!;
    delete targetEntry.sessionIds;
    await writeFile(join(root, 'index.json'), JSON.stringify({ revision: 99, threads: index }));

    // A fresh store instance reads the modified on-disk index rather than its prior cache.
    const reloadedThread = new WorkThread({ store: new WorkThreadStore({ rootDir: root }) });
    const found = await reloadedThread.findThreadBySession('a', 'member-target');
    expect(found?.threadId).toBe(target.threadId);
    expect(found?.sessionChain.some((entry) => entry.sessionId === 'member-target')).toBe(true);
  });

  it('findThreadByHeadSession returns full record for current head only', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 'h1' } });
    const found = await thread.findThreadByHeadSession('a', 'h1');
    expect(found?.threadId).toBe(wt.threadId);
    expect(await thread.findThreadByHeadSession('a', 'nope')).toBeNull();
    expect(await thread.findThreadByHeadSession('', 'h1')).toBeNull();
  });
});

describe('WorkThread membership index authority', () => {
  let root: string;
  beforeAll(async () => {
    root = await makeTempRoot();
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('findThreadBySession miss on a complete index reads no thread records', async () => {
    const { store, thread } = makeThread(root);
    await thread.start({ sessionRef: { agentId: 'a', sessionId: 'member-a' } });
    await thread.start({ sessionRef: { agentId: 'a', sessionId: 'member-b' } });

    let recordReads = 0;
    const originalGet = store.get.bind(store);
    store.get = async (threadId: string) => {
      recordReads += 1;
      return originalGet(threadId);
    };

    // A brand-new session is a member of no thread; the complete index must
    // answer that negative without re-reading any thread record file. This is
    // the host's pre-create startable check — it must stay O(1), not O(threads).
    expect(await thread.findThreadBySession('a', 'brand-new-session')).toBeNull();
    expect(recordReads).toBe(0);
  });

  it('findThreadBySession scans only legacy index entries lacking sessionIds', async () => {
    const { store, thread } = makeThread(root);
    const legacy = await thread.start({ sessionRef: { agentId: 'a', sessionId: 'legacy-root' } });
    await thread.start({ sessionRef: { agentId: 'a', sessionId: 'modern-root' } });
    const index = await store.list() as Array<Record<string, unknown>>;
    const legacyEntry = index.find((entry) => entry.threadId === legacy.threadId)!;
    delete legacyEntry.sessionIds;
    await writeFile(join(root, 'index.json'), JSON.stringify({ revision: 99, threads: index }));

    const reloadedThread = new WorkThread({ store: new WorkThreadStore({ rootDir: root }) });
    let recordReads = 0;
    const originalGet = reloadedThread.store.get.bind(reloadedThread.store);
    reloadedThread.store.get = async (threadId: string) => {
      recordReads += 1;
      return originalGet(threadId);
    };

    // Miss: only the legacy entry may be scanned; the modern entry carries
    // sessionIds and is an authoritative negative.
    expect(await reloadedThread.findThreadBySession('a', 'not-a-member')).toBeNull();
    expect(recordReads).toBe(1);

    // Legacy membership remains discoverable through the fallback scan.
    const found = await reloadedThread.findThreadBySession('a', 'legacy-root');
    expect(found?.threadId).toBe(legacy.threadId);
  });
});

describe('WorkThread delivery gating (anchor layer only)', () => {
  let root: string;
  beforeAll(async () => {
    root = await makeTempRoot();
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('deliverPendingCommands with dormant bridge keeps commands pending', async () => {
    const { thread } = makeThread(root); // bridge enabled=false
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 's1' } });
    await thread.appendCommand({ threadId: wt.threadId, text: '请继续' });

    const result = await thread.deliverPendingCommands(wt.threadId);
    expect(result.reason).toBe('bridge_disabled');
    expect(result.delivered).toBe(0);

    const record = await thread.getThread(wt.threadId);
    expect(record!.commands[0].status).toBe(WorkThreadCommandStatus.PENDING);
  });

  it('closed gates delivery with thread_closed', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 'g-s1' } });
    await thread.appendCommand({ threadId: wt.threadId, text: 'x' });
    await thread.closeThread(wt.threadId);
    const result = await thread.deliverPendingCommands(wt.threadId);
    expect(result.delivered).toBe(0);
    expect(result.reason).toBe('thread_closed');
  });

  it('active handoff gates delivery with handoff_in_progress', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 'g-s1' } });
    await thread.appendCommand({ threadId: wt.threadId, text: 'x' });
    await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'g-s1', reason: 'trim' });

    const result = await thread.deliverPendingCommands(wt.threadId);
    expect(result.delivered).toBe(0);
    expect(result.reason).toBe('handoff_in_progress');
    const record = await thread.getThread(wt.threadId);
    expect(record!.commands[0].status).toBe(WorkThreadCommandStatus.PENDING);
  });

  it('hold gates delivery with thread_held and persists', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 'h-s1' } });
    await thread.appendCommand({ threadId: wt.threadId, text: 'x' });

    await thread.setHold(wt.threadId, true);
    const held = await thread.deliverPendingCommands(wt.threadId);
    expect(held.delivered).toBe(0);
    expect(held.reason).toBe('thread_held');

    // 落盘第一等：重启不丢
    const reloaded = await thread.getThread(wt.threadId);
    expect(reloaded!.hold).toBe(true);

    // 清除后恢复
    await thread.setHold(wt.threadId, false);
    const again = await thread.deliverPendingCommands(wt.threadId);
    expect(again.delivered).toBe(0);
    expect(again.reason).toBe('bridge_disabled'); // dormant bridge
  });

  it('stale handoff intent no longer blocks delivery (failure-path self-healing)', async () => {
    const turns: Array<Record<string, unknown>> = [];
    const { thread } = makeThread(
      root,
      new WorkThreadRuntimeBridge({
        enabled: true,
        resolveRuntimeViewerId: () => 'viewer-x',
        submitTurn: async (params) => { turns.push(params); return { success: true }; },
      }),
    );
    const wt = await thread.start({ sessionRef: { agentId: 'coder', sessionId: 'hd-stale' } });
    await thread.appendCommand({ threadId: wt.threadId, text: 'later' });

    // 直接写一个 10 分钟前的交接意图（模拟 compact 崩溃后残留）
    await thread.store.update(wt.threadId, (draft) => {
      draft.pendingSuccession = { fromSessionId: 'hd-stale', reason: 'trim', startedAt: Date.now() - 10 * 60 * 1000 };
      return draft;
    });

    const result = await thread.deliverPendingCommands(wt.threadId);
    expect(result.delivered).toBe(1);
    const record = await thread.getThread(wt.threadId);
    expect(record!.pendingSuccession).toBeNull(); // 惰性清除落盘
  });

  it('beginSessionHandoff blocks delivery; advanceHead clears atomically and resumes', async () => {
    const turns: Array<Record<string, unknown>> = [];
    const { thread } = makeThread(
      root,
      new WorkThreadRuntimeBridge({
        enabled: true,
        resolveRuntimeViewerId: (agentId, sessionId) => (sessionId === 'hd-s2' ? 'viewer-s2' : null),
        submitTurn: async (params) => { turns.push(params); return { success: true }; },
      }),
    );
    const wt = await thread.start({ sessionRef: { agentId: 'coder', sessionId: 'hd-s1' } });
    await thread.appendCommand({ threadId: wt.threadId, text: '请继续' });

    const begun = await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'hd-s1', reason: 'trim' });
    expect(begun.status).toBe('rotating');

    const blocked = await thread.deliverPendingCommands(wt.threadId);
    expect(blocked.delivered).toBe(0);
    expect(blocked.reason).toBe('handoff_in_progress');
    let record = await thread.getThread(wt.threadId);
    expect(record!.commands[0].status).toBe(WorkThreadCommandStatus.PENDING);
    expect(record!.pendingSuccession!.fromSessionId).toBe('hd-s1');

    // head 推进：同一次落盘清除交接意图，随后投递恢复（begin 播种的恢复指令
    // 随积压一同投递，R3 前移后 delivered=2）
    const outcome = await thread.advanceHead({ threadId: wt.threadId, fromSessionId: 'hd-s1', toSessionId: 'hd-s2', endKind: 'trim' });
    expect(outcome.pendingSuccession).toBeNull();

    const delivered = await thread.deliverPendingCommands(wt.threadId);
    expect(delivered.delivered).toBe(2);
    record = await thread.getThread(wt.threadId);
    expect(record!.commands[0].status).toBe(WorkThreadCommandStatus.DELIVERED);
    expect(record!.commands[1].status).toBe(WorkThreadCommandStatus.DELIVERED);
  });

  it('voids the seeded succession instruction when handoff failed and head never advanced', async () => {
    // 事故链（wt-58471cd9）：接续失败 → 挡板收敛 → R3 恢复指令仍 PENDING →
    // 投给从未精简的旧 head（「上下文已精简接续」前提为假）。R3 指令的措辞
    // 前提是 head 已推进：head 仍等于播种 from = 前提不成立，作废；幂等键只认
    // PENDING/DELIVERED，重试接续（同 from 再 begin）会重新播种。
    const turns: Array<Record<string, unknown>> = [];
    const { thread } = makeThread(
      root,
      new WorkThreadRuntimeBridge({
        enabled: true,
        resolveRuntimeViewerId: (_agentId, sessionId) => (sessionId === 'sf-s1' ? 'viewer-s1' : null),
        submitTurn: async (params) => { turns.push(params); return { success: true }; },
      }),
    );
    const wt = await thread.start({ sessionRef: { agentId: 'coder', sessionId: 'sf-s1' } });
    await thread.appendCommand({ threadId: wt.threadId, text: 'later work' });

    await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'sf-s1', reason: 'trim' });
    await thread.failSessionHandoff(wt.threadId, { stage: 'persistence', error: 'boom' });
    // 宿主失败收敛清挡板（Claw failSuccession 路径）：head 未推进
    await thread.store.update(wt.threadId, (draft) => {
      draft.pendingSuccession = null;
      return draft;
    });

    const result = await thread.deliverPendingCommands(wt.threadId);
    expect(result.delivered).toBe(1); // 普通指令照常投递
    expect(turns).toHaveLength(1); // R3 指令不得进入旧 head
    const record = await thread.getThread(wt.threadId);
    const seeded = record!.commands.find((c) => typeof c.idempotencyKey === 'string' && c.idempotencyKey.startsWith('succession:'));
    expect(seeded!.status).toBe(WorkThreadCommandStatus.FAILED);
    expect(seeded!.lastReason).toBe('succession_precondition_violated');
    const normal = record!.commands.find((c) => c.text === 'later work');
    expect(normal!.status).toBe(WorkThreadCommandStatus.DELIVERED);

    // 补种：FAILED 不占幂等键，重试接续重新播种唤醒指令
    await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'sf-s1', reason: 'trim' });
    const reseen = await thread.getThread(wt.threadId);
    const reseeded = reseen!.commands.filter((c) => typeof c.idempotencyKey === 'string' && c.idempotencyKey.startsWith('succession:'));
    expect(reseeded).toHaveLength(2);
    expect(reseeded[1].status).toBe(WorkThreadCommandStatus.PENDING);
  });

  it('advanceHead lands on open with pendingSuccession cleared atomically', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 'ah-s1' } });
    await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'ah-s1', reason: 'context_guard' });

    const advanced = await thread.advanceHead({
      threadId: wt.threadId,
      toSessionId: 'ah-s2',
      fromSessionId: 'ah-s1',
      endKind: 'trim',
    });
    expect(advanced.status).toBe('open');
    expect(advanced.pendingSuccession).toBeNull();
    expect(advanced.lastLifecycleEvent?.type).toBe('handoff_completed');
  });

  it('rotation failure path: rotating → rotation_failed with pendingSuccession preserved', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'coder', sessionId: 'rot-s1' } });

    const begun = await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'rot-s1', reason: 'context_guard' });
    expect(begun.status).toBe('rotating');
    expect(begun.pendingSuccession!.fromSessionId).toBe('rot-s1');
    expect(begun.lastLifecycleEvent?.type).toBe('handoff_started');

    const failed = await thread.failSessionHandoff(wt.threadId, {
      reason: 'compact_crashed',
      stage: 'compact_or_successor',
      error: 'mirror timeout',
    });
    expect(failed.status).toBe('rotation_failed');
    expect(failed.pendingSuccession!.fromSessionId).toBe('rot-s1', '交接意图必须保留在盘上');
    expect(failed.lastLifecycleEvent?.reason).toBe('compact_crashed');
    expect(failed.lastLifecycleEvent?.stage).toBe('compact_or_successor');
  });
});

describe('WorkThread succession gates (K3 / K9 / R8 / R3)', () => {
  let root: string;
  beforeAll(async () => {
    root = await makeTempRoot();
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('beginSessionHandoff on held thread is rejected with thread_held (K9)', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 'sg-hold' } });
    await thread.setHold(wt.threadId, true);

    await expect(
      () => thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'sg-hold', reason: 'trim' }),
    ).rejects.toMatchObject({ code: 'thread_held', status: 409 });

    const record = await thread.getThread(wt.threadId);
    expect(record!.status).toBe('open');
    expect(record!.pendingSuccession).toBeNull();
  });

  it('advanceHead on held thread is rejected with thread_held (hold gates succession too)', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 'sg-adv-hold' } });
    await thread.setHold(wt.threadId, true);

    await expect(
      () => thread.advanceHead({ threadId: wt.threadId, fromSessionId: 'sg-adv-hold', toSessionId: 'sg-adv-s2' }),
    ).rejects.toMatchObject({ code: 'thread_held', status: 409 });

    // 线程记录零变更：旧 head 保持有效，无 succession 边落盘
    const record = await thread.getThread(wt.threadId);
    expect(record!.headSessionId).toBe('sg-adv-hold');
    expect(record!.sessionChain).toHaveLength(1);
    expect(record!.pendingSuccession).toBeNull();
  });

  it('in-flight succession arriving at a held thread is rejected, pendingSuccession preserved', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 'sg-race' } });
    // 模拟竞态：归档 setHold 竖起前 begin 已在办，advance 迟到
    await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'sg-race', reason: 'context_guard' });
    await thread.setHold(wt.threadId, true);

    await expect(
      () => thread.advanceHead({ threadId: wt.threadId, fromSessionId: 'sg-race', toSessionId: 'sg-race-s2' }),
    ).rejects.toMatchObject({ code: 'thread_held', status: 409 });

    const record = await thread.getThread(wt.threadId);
    expect(record!.headSessionId).toBe('sg-race');
    // 挡板保留：失败/残留交由既有 resume / stale 自愈路径处置，不在 hold 门禁内静默吞掉
    expect(record!.pendingSuccession!.fromSessionId).toBe('sg-race');
  });

  it('second begin while a fresh handoff is running is rejected, not refreshed (R8 single-flight)', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 'sg-conc' } });
    await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'sg-conc', reason: 'trim' });
    const firstStartedAt = (await thread.getThread(wt.threadId))!.pendingSuccession!.startedAt;

    await expect(
      () => thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'sg-conc', reason: 'trim' }),
    ).rejects.toMatchObject({ code: 'handoff_in_progress', status: 409 });

    const record = await thread.getThread(wt.threadId);
    expect(record!.pendingSuccession!.startedAt).toBe(firstStartedAt, '拒绝请求不得续命既有挡板时间戳');
  });

  it('begin over a stale rotating intent is allowed (recovery re-begin)', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 'sg-stale' } });
    await thread.store.update(wt.threadId, (draft) => {
      draft.status = 'rotating';
      draft.pendingSuccession = { fromSessionId: 'sg-stale', reason: 'trim', stage: 'started', startedAt: Date.now() - 10 * 60 * 1000 };
      return draft;
    });

    const begun = await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'sg-stale', reason: 'manual_recovery' });
    expect(begun.status).toBe('rotating');
    expect(begun.pendingSuccession!.reason).toBe('manual_recovery');
  });

  it('beginSessionHandoff seeds the continuation instruction atomically with the barrier (R3)', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'coder', sessionId: 'sg-seed' } });

    const begun = await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'sg-seed', reason: 'trim' });
    const record = await thread.getThread(wt.threadId);

    const instruction = record!.commands.find((c) => c.kind === 'system_continuation');
    expect(instruction).toBeTruthy();
    expect(instruction!.idempotencyKey).toBe(`succession:${wt.threadId}:sg-seed`);
    expect(instruction!.text).toBe(DEFAULT_SUCCESSION_INSTRUCTION);
    expect(instruction!.createdAt).toBe(record!.pendingSuccession!.startedAt, '指令与挡板同拍，排序早于一切交接期积压');
    expect(begun.commands.find((c) => c.commandId === instruction!.commandId)).toBeTruthy();
  });

  it('a custom continuation policy replaces the official default text (R3)', async () => {
    const { thread } = makeThread(root, new WorkThreadRuntimeBridge(), {
      continuationPolicy: { composeSuccessionInstruction: (ctx) => `resume ${ctx.fromSessionId} (${ctx.reason})` },
    });
    const wt = await thread.start({ sessionRef: { agentId: 'coder', sessionId: 'sg-policy' } });
    await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'sg-policy', reason: 'trim' });

    const record = await thread.getThread(wt.threadId);
    expect(record!.commands.find((c) => c.kind === 'system_continuation')!.text).toBe('resume sg-policy (trim)');
  });

  it('beginSessionHandoff with seedContinuation=false plants the barrier without seeding the instruction', async () => {
    let policyCalls = 0;
    const { thread } = makeThread(root, new WorkThreadRuntimeBridge(), {
      continuationPolicy: {
        composeSuccessionInstruction: () => {
          policyCalls += 1;
          return DEFAULT_SUCCESSION_INSTRUCTION;
        },
      },
    });
    const wt = await thread.start({ sessionRef: { agentId: 'coder', sessionId: 'sg-manual' } });

    // 手动接续免播：挡板照立（交接窗口 / Inbox 暂存语义不变），恢复指令
    // 不播种——新 head 变换完成后停住，等下一条真实输入。
    const begun = await thread.beginSessionHandoff({
      threadId: wt.threadId,
      fromSessionId: 'sg-manual',
      reason: 'trim',
      seedContinuation: false,
    });
    expect(begun.status).toBe('rotating');
    expect(begun.pendingSuccession!.fromSessionId).toBe('sg-manual');
    expect(begun.commands.filter((c) => c.kind === 'system_continuation')).toHaveLength(0);
    expect(policyCalls, '免播时策略彻底不参与').toBe(0);

    // 同线程后续自动接续（缺省）：播种语义恢复。
    await thread.advanceHead({ threadId: wt.threadId, fromSessionId: 'sg-manual', toSessionId: 'sg-manual-2', endKind: 'trim' });
    await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'sg-manual-2', reason: 'trim' });
    const after = await thread.getThread(wt.threadId);
    expect(after!.commands.filter((c) => c.kind === 'system_continuation')).toHaveLength(1);
    expect(policyCalls).toBe(1);
  });

  it('a throwing continuation policy fails begin without persisting a barrier', async () => {
    const { thread } = makeThread(root, new WorkThreadRuntimeBridge(), {
      continuationPolicy: {
        composeSuccessionInstruction: () => { throw new Error('policy broken'); },
      },
    });
    const wt = await thread.start({ sessionRef: { agentId: 'coder', sessionId: 'sg-throw' } });

    await expect(
      () => thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'sg-throw', reason: 'trim' }),
    ).rejects.toThrow('policy broken');

    const record = await thread.getThread(wt.threadId);
    expect(record!.status).toBe('open');
    expect(record!.pendingSuccession).toBeNull();
    expect(record!.commands.length).toBe(0);
  });

  it('failSessionHandoff never overwrites a closed thread (K3 / C8)', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 'sg-close' } });
    await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'sg-close', reason: 'trim' });
    await thread.closeThread(wt.threadId, { reason: 'head_session_deleted' });

    const after = await thread.failSessionHandoff(wt.threadId, { reason: 'late_failure', stage: 'advance_head' });
    expect(after.status).toBe('closed');
    expect(after.lastLifecycleEvent!.type).toBe('closed', 'closed 之上不得叠加 handoff_failed 事件');
  });

  it('failSessionHandoff without a live dossier is a no-op (K3 / C9: late loser cannot poison a healthy thread)', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 'sg-late' } });
    await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'sg-late', reason: 'trim' });
    // 竞争者成功推进：挡板已清、线程回到 open
    await thread.advanceHead({ threadId: wt.threadId, fromSessionId: 'sg-late', toSessionId: 'sg-late-2', endKind: 'trim' });

    const after = await thread.failSessionHandoff(wt.threadId, { reason: 'late_failure', stage: 'advance_head' });
    expect(after.status).toBe('open');
    expect(after.pendingSuccession).toBeNull();
    expect(after.lastLifecycleEvent!.type).toBe('handoff_completed');
  });

  it('failSessionHandoff on an idle open thread (no dossier ever) is a no-op (K3 / N-9)', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 'sg-idle' } });

    const after = await thread.failSessionHandoff(wt.threadId, { reason: 'unwarranted', stage: 'unknown' });
    expect(after.status).toBe('open');
    expect(after.lastLifecycleEvent).toBeNull();
  });
});

/**
 * PR-F2 特征测试：state-kernel 迁移前的现状行为锁定（只锁现状，不判断对错）。
 * 构造手法约定：
 * - 「构造态」用 store.update 直接写盘（与上方 stale / re-begin 用例同手法）
 * - 时钟相关用例直接构造盘上 startedAt，不 mock timers；fresh 侧在陈旧线内侧
 *   留时延裕量（构造与 begin 的时钟读数之间存在磁盘事务时延，精确压线
 *   STALE-1 会随时延翻转为 stale，方向不安全；stale 侧压线构造只会更陈旧，
 *   方向安全）
 */
describe('WorkThread handoff state characteristics (PR-F2 behavior lock)', () => {
  let root: string;
  beforeAll(async () => {
    root = await makeTempRoot();
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('failSessionHandoff repeats on rotation_failed: another handoff_failed event lands and stage is rewritable (现状允许重复立卷)', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'coder', sessionId: 'rf2-dup-s1' } });
    await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'rf2-dup-s1', reason: 'context_guard' });

    const first = await thread.failSessionHandoff(wt.threadId, { reason: 'compact_crashed', stage: 'compact_or_successor' });
    expect(first.status).toBe('rotation_failed');

    // 挡板仍在：第二次失败同样有立卷资格（守卫只看 closed 与 pendingSuccession，不看 status）
    const second = await thread.failSessionHandoff(wt.threadId, { reason: 'retry_crashed', stage: 'advance_head' });
    expect(second.status).toBe('rotation_failed');
    expect(second.pendingSuccession!.stage).toBe('advance_head', '挡板 stage 被新调用改写');
    expect(second.lastLifecycleEvent?.type).toBe('handoff_failed');
    expect(second.lastLifecycleEvent?.reason).toBe('retry_crashed');
    expect(second.lastLifecycleEvent?.stage).toBe('advance_head');

    // 事件流水：两次 handoff_failed 都在卷
    const record = await thread.getThread(wt.threadId);
    expect(record!.lifecycleEvents.filter((e) => e.type === 'handoff_failed')).toHaveLength(2);
  });

  it('failSessionHandoff on a constructed open + pendingSuccession state lands rotation_failed (ADR-0021 勘误回归锚：守卫不检查 status)', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'coder', sessionId: 'rf2-open-s1' } });

    // 直接写盘构造：status 保持 open，但挡板已在（异常残留形态）
    await thread.store.update(wt.threadId, (draft) => {
      draft.pendingSuccession = { fromSessionId: 'rf2-open-s1', reason: 'trim', stage: 'started', startedAt: Date.now() };
      return draft;
    });

    const failed = await thread.failSessionHandoff(wt.threadId, { reason: 'compact_crashed', stage: 'compact_or_successor' });
    expect(failed.status).toBe('rotation_failed', '现有守卫只检查终态与挡板存在，不检查 status');
    expect(failed.pendingSuccession!.stage).toBe('compact_or_successor');
    expect(failed.lastLifecycleEvent?.type).toBe('handoff_failed');
  });

  it('beginSessionHandoff on rotation_failed is allowed (恢复重走)：rotation_failed → rotating', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'coder', sessionId: 'rf2-rebegin-s1' } });
    await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'rf2-rebegin-s1', reason: 'context_guard' });
    await thread.failSessionHandoff(wt.threadId, { reason: 'compact_crashed', stage: 'compact_or_successor' });

    // handoff_in_progress 守卫只拦 status === 'rotating'；rotation_failed 可重开
    const rebegun = await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'rf2-rebegin-s1', reason: 'manual_recovery' });
    expect(rebegun.status).toBe('rotating');
    expect(rebegun.pendingSuccession!.reason).toBe('manual_recovery');
    expect(rebegun.pendingSuccession!.stage).toBe('started', '重走把 stage 复位为 started');
    expect(rebegun.lastLifecycleEvent?.type).toBe('handoff_started');
  });

  it('delivery path lazily clears a stale barrier on rotation_failed: barrier cleared, status stays rotation_failed', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'coder', sessionId: 'rf2-stale-s1' } });
    await thread.appendCommand({ threadId: wt.threadId, text: 'later' });
    await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'rf2-stale-s1', reason: 'context_guard' });
    await thread.failSessionHandoff(wt.threadId, { reason: 'compact_crashed', stage: 'compact_or_successor' });

    // 把挡板时间拨到 stale（对照 rotating 场景 stale 用例的构造手法）
    await thread.store.update(wt.threadId, (draft) => {
      draft.pendingSuccession!.startedAt = Date.now() - 10 * 60 * 1000;
      return draft;
    });

    const result = await thread.deliverPendingCommands(wt.threadId);
    expect(result.delivered).toBe(0);
    expect(result.reason).toBe('bridge_disabled'); // dormant bridge：清除后无投递发生

    const record = await thread.getThread(wt.threadId);
    expect(record!.pendingSuccession).toBeNull('惰性清除落盘');
    expect(record!.status).toBe('rotation_failed', 'clearStaleHandoff 只把 rotating 归回 open，rotation_failed 原样保持');
    expect(record!.lastLifecycleEvent?.type).toBe('handoff_stale');
    expect(record!.commands.find((c) => c.text === 'later')!.status).toBe(WorkThreadCommandStatus.PENDING);
  });

  it('closeThread is allowed on rotating and rotation_failed; pending command cancellation applies in both', async () => {
    // rotating 状态收口
    {
      const { thread } = makeThread(root);
      const wt = await thread.start({ sessionRef: { agentId: 'coder', sessionId: 'rf2-close-rot' } });
      await thread.appendCommand({ threadId: wt.threadId, text: 'x' });
      await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'rf2-close-rot', reason: 'trim' });

      const closed = await thread.closeThread(wt.threadId, { reason: 'user' });
      expect(closed.status).toBe('closed');
      expect(closed.commands.find((c) => c.text === 'x')!.status).toBe(WorkThreadCommandStatus.CANCELLED);
      expect(closed.pendingSuccession).toBeTruthy('现状：收口直接落 closed，不清挡板');
    }

    // rotation_failed 状态收口
    {
      const { thread } = makeThread(root);
      const wt = await thread.start({ sessionRef: { agentId: 'coder', sessionId: 'rf2-close-fail' } });
      await thread.appendCommand({ threadId: wt.threadId, text: 'y' });
      await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'rf2-close-fail', reason: 'trim' });
      await thread.failSessionHandoff(wt.threadId, { reason: 'compact_crashed', stage: 'compact_or_successor' });

      const closed = await thread.closeThread(wt.threadId, { reason: 'head_session_deleted' });
      expect(closed.status).toBe('closed');
      expect(closed.commands.find((c) => c.text === 'y')!.status).toBe(WorkThreadCommandStatus.CANCELLED);
      expect(closed.lastLifecycleEvent?.type).toBe('closed');
    }
  });

  it('advanceHead on rotation_failed is allowed: lands open with the barrier cleared', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'coder', sessionId: 'rf2-adv-s1' } });
    await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'rf2-adv-s1', reason: 'context_guard' });
    const failed = await thread.failSessionHandoff(wt.threadId, { reason: 'compact_crashed', stage: 'compact_or_successor' });
    expect(failed.status).toBe('rotation_failed');

    const advanced = await thread.advanceHead({
      threadId: wt.threadId,
      fromSessionId: 'rf2-adv-s1',
      toSessionId: 'rf2-adv-s2',
      endKind: 'trim',
    });
    expect(advanced.status).toBe('open');
    expect(advanced.pendingSuccession).toBeNull('挡板清空');
    expect(advanced.headSessionId).toBe('rf2-adv-s2');
    expect(advanced.lastLifecycleEvent?.type).toBe('handoff_completed');
  });

  it('beginSessionHandoff fresh clock boundary: inside HANDOFF_STALE_MS rejects, at the line reopens (stale 覆写重开)', async () => {
    // ── fresh 侧：elapsed < HANDOFF_STALE_MS → handoff_in_progress 拒绝
    {
      const { thread } = makeThread(root);
      const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 'rf2-clock-fresh' } });
      // 陈旧线内侧 60s 裕量：构造与 begin 之间的磁盘事务时延 << 60s，确定性地 fresh
      await thread.store.update(wt.threadId, (draft) => {
        draft.status = 'rotating';
        draft.pendingSuccession = {
          fromSessionId: 'rf2-clock-fresh',
          reason: 'trim',
          stage: 'started',
          startedAt: Date.now() - HANDOFF_STALE_MS + 60_000,
        };
        return draft;
      });
      const barrierStartedAt = (await thread.getThread(wt.threadId))!.pendingSuccession!.startedAt;

      await expect(
        () => thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'rf2-clock-fresh', reason: 'again' }),
      ).rejects.toMatchObject({ code: 'handoff_in_progress', status: 409 });

      const record = await thread.getThread(wt.threadId);
      expect(record!.pendingSuccession!.startedAt).toBe(barrierStartedAt, '拒绝请求不得续命既有挡板时间戳');
    }

    // ── stale 侧：恰好压线 startedAt = now - HANDOFF_STALE_MS（elapsed ≥ 陈旧线）
    // 构造到 begin 之间经过的任何时延只会让挡板更陈旧，方向安全 → 放行覆写重开
    {
      const { thread } = makeThread(root);
      const wt = await thread.start({ sessionRef: { agentId: 'a', sessionId: 'rf2-clock-stale' } });
      await thread.store.update(wt.threadId, (draft) => {
        draft.status = 'rotating';
        draft.pendingSuccession = {
          fromSessionId: 'rf2-clock-stale',
          reason: 'trim',
          stage: 'started',
          startedAt: Date.now() - HANDOFF_STALE_MS,
        };
        return draft;
      });

      const reopened = await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'rf2-clock-stale', reason: 'manual_recovery' });
      expect(reopened.status).toBe('rotating');
      expect(reopened.pendingSuccession!.reason).toBe('manual_recovery', 'stale 残卷可覆写重开');
    }
  });
});

describe('WorkThread delivery loop freshness (K20)', () => {
  let root: string;
  beforeAll(async () => {
    root = await makeTempRoot();
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('stops with head_changed when the head advances mid-loop; the rest stays pending', async () => {
    const turns: Array<Record<string, unknown>> = [];
    const { thread } = makeThread(
      root,
      new WorkThreadRuntimeBridge({
        enabled: true,
        resolveRuntimeViewerId: () => 'viewer-x',
        submitTurn: async (params) => {
          turns.push(params);
          if (turns.length === 1) {
            // 第一条投递期间换代（模拟并发接续）：先立挡板，再推进 head。
            await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'dl-s1', reason: 'trim', seedContinuation: false });
            await thread.advanceHead({ threadId: wt.threadId, fromSessionId: 'dl-s1', toSessionId: 'dl-s2', endKind: 'trim' });
          }
          return { success: true };
        },
      }),
    );
    const wt = await thread.start({ sessionRef: { agentId: 'coder', sessionId: 'dl-s1' } });
    await thread.appendCommand({ threadId: wt.threadId, text: 'first', idempotencyKey: 'k1' });
    await thread.appendCommand({ threadId: wt.threadId, text: 'second', idempotencyKey: 'k2' });
    const result = await thread.deliverPendingCommands(wt.threadId);
    expect(result.delivered).toBe(1);
    expect(result.reason).toBe('head_changed');

    const record = await thread.getThread(wt.threadId);
    const statuses = new Map(record!.commands.map((c) => [c.text, c.status]));
    expect(statuses.get('first')).toBe(WorkThreadCommandStatus.DELIVERED);
    expect(statuses.get('second')).toBe(WorkThreadCommandStatus.PENDING);
  });

  it('skips commands cancelled mid-loop without marking them failed', async () => {
    const { thread } = makeThread(
      root,
      new WorkThreadRuntimeBridge({
        enabled: true,
        resolveRuntimeViewerId: () => 'viewer-x',
        submitTurn: async () => ({ success: true }),
      }),
    );
    const wt = await thread.start({ sessionRef: { agentId: 'coder', sessionId: 'dl-c1' } });
    const first = await thread.appendCommand({ threadId: wt.threadId, text: 'first', idempotencyKey: 'c1' });
    const second = await thread.appendCommand({ threadId: wt.threadId, text: 'second', idempotencyKey: 'c2' });

    // 首条投递期间取消第二条（模拟归档/用户取消并发）
    const bridge = thread.getBridge();
    const originalDeliver = bridge.deliver.bind(bridge);
    bridge.deliver = async (params: { command?: { commandId?: string } }) => {
      const outcome = await originalDeliver(params);
      if (params.command?.commandId === first.command.commandId) {
        await thread.cancelCommand(wt.threadId, second.command.commandId);
      }
      return outcome;
    };

    const result = await thread.deliverPendingCommands(wt.threadId);
    expect(result.delivered).toBe(1);
    expect(result.results.length).toBe(1, '被取消的指令不进入结果集');

    const record = await thread.getThread(wt.threadId);
    const statuses = new Map(record!.commands.map((c) => [c.text, c.status]));
    expect(statuses.get('first')).toBe(WorkThreadCommandStatus.DELIVERED);
    expect(statuses.get('second')).toBe(WorkThreadCommandStatus.CANCELLED);
  });

  it('stops with handoff_in_progress when a handoff begins mid-loop', async () => {
    const { thread } = makeThread(
      root,
      new WorkThreadRuntimeBridge({
        enabled: true,
        resolveRuntimeViewerId: () => 'viewer-x',
        submitTurn: async () => ({ success: true }),
      }),
    );
    const wt = await thread.start({ sessionRef: { agentId: 'coder', sessionId: 'dl-b1' } });
    await thread.appendCommand({ threadId: wt.threadId, text: 'first', idempotencyKey: 'b1' });
    await thread.appendCommand({ threadId: wt.threadId, text: 'second', idempotencyKey: 'b2' });

    const bridge = thread.getBridge();
    const originalDeliver = bridge.deliver.bind(bridge);
    let deliverCount = 0;
    bridge.deliver = async (params: Parameters<typeof originalDeliver>[0]) => {
      deliverCount += 1;
      if (deliverCount === 1) {
        await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'dl-b1', reason: 'trim' });
      }
      return originalDeliver(params);
    };

    const result = await thread.deliverPendingCommands(wt.threadId);
    expect(result.delivered).toBe(1);
    expect(result.reason).toBe('handoff_in_progress');
  });

  it('landing does not overwrite a cancel that lands during the command own delivery', async () => {
    // 与上一条不同窗口：cancel 发生在该指令自己的 deliver 内部——fresh 重读
    // 已读到 PENDING，投递也已在 runtime 侧完成，随后落盘阶段才并发 cancel。
    // 落盘只改 PENDING：delivered 结果不得覆写取消终态（取消意图保留）。
    const { thread } = makeThread(
      root,
      new WorkThreadRuntimeBridge({
        enabled: true,
        resolveRuntimeViewerId: () => 'viewer-x',
        submitTurn: async () => ({ success: true }),
      }),
    );
    const wt = await thread.start({ sessionRef: { agentId: 'coder', sessionId: 'dl-w1' } });
    const target = await thread.appendCommand({ threadId: wt.threadId, text: 'only', idempotencyKey: 'w1' });

    const bridge = thread.getBridge();
    const originalDeliver = bridge.deliver.bind(bridge);
    bridge.deliver = async (params: Parameters<typeof originalDeliver>[0]) => {
      const outcome = await originalDeliver(params);
      if (params.command?.commandId === target.command.commandId) {
        await thread.cancelCommand(wt.threadId, target.command.commandId);
      }
      return outcome;
    };

    const result = await thread.deliverPendingCommands(wt.threadId);
    expect(result.delivered).toBe(1, 'runtime 侧确实收到了投递');

    const record = await thread.getThread(wt.threadId);
    expect(record!.commands[0].status).toBe(WorkThreadCommandStatus.CANCELLED, '盘上保留取消终态，不被 delivered 覆写');
  });
});

describe('WorkThread command status contract (K8) and image passthrough', () => {
  let root: string;
  beforeAll(async () => {
    root = await makeTempRoot();
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('in_flight is no longer part of the command status vocabulary', () => {
    expect((WorkThreadCommandStatus as Record<string, string>).IN_FLIGHT).toBeUndefined();
    expect(Object.values(WorkThreadCommandStatus).sort()).toEqual(['cancelled', 'delivered', 'failed', 'pending']);
  });

  it('appendCommand carries image references and the bridge forwards them to submitTurn', async () => {
    const turns: Array<Record<string, unknown>> = [];
    const { thread } = makeThread(
      root,
      new WorkThreadRuntimeBridge({
        enabled: true,
        resolveRuntimeViewerId: () => 'viewer-img',
        submitTurn: async (params) => { turns.push(params); return { success: true }; },
      }),
    );
    const wt = await thread.start({ sessionRef: { agentId: 'coder', sessionId: 'img-s1' } });
    await thread.appendCommand({ threadId: wt.threadId, text: '看这张图', images: ['/tmp/a.png', '/tmp/b.png'] });

    const result = await thread.deliverPendingCommands(wt.threadId);
    expect(result.delivered).toBe(1);
    expect(turns[0].images).toEqual(['/tmp/a.png', '/tmp/b.png']);
  });

  it('appendCommand carries turn identity kind and the bridge forwards it to submitTurn', async () => {
    // ADR-0024 决策 3：turn 身份（user_message | reminder）随投递链路原样
    // 转发到 submitTurn；未传 kind 的指令以官方默认 user_message 落地。
    const turns: Array<Record<string, unknown>> = [];
    const { thread } = makeThread(
      root,
      new WorkThreadRuntimeBridge({
        enabled: true,
        resolveRuntimeViewerId: () => 'viewer-kind',
        submitTurn: async (params) => { turns.push(params); return { success: true }; },
      }),
    );
    const wt = await thread.start({ sessionRef: { agentId: 'coder', sessionId: 'kind-s1' } });
    await thread.appendCommand({ threadId: wt.threadId, text: '时间到了，请提醒用户', kind: 'reminder' });
    await thread.appendCommand({ threadId: wt.threadId, text: '请继续' });

    const result = await thread.deliverPendingCommands(wt.threadId);
    expect(result.delivered).toBe(2);
    expect(turns.map((t) => t.kind)).toEqual(['reminder', 'user_message']);
  });

  it('legacy pending commands without kind deliver as user_message (no read error)', async () => {
    // 存量记录兼容：kind 槽位之前的旧指令记录（无 kind 字段）读取与投递
    // 均不报错，投递时身份守卫归一为 user_message。
    const turns: Array<Record<string, unknown>> = [];
    const { thread } = makeThread(
      root,
      new WorkThreadRuntimeBridge({
        enabled: true,
        resolveRuntimeViewerId: () => 'viewer-legacy',
        submitTurn: async (params) => { turns.push(params); return { success: true }; },
      }),
    );

    const legacyThreadId = 'wt-legacy-nokind';
    await mkdir(join(root, 'threads'), { recursive: true });
    await writeJson(join(root, 'threads', `${legacyThreadId}.json`), {
      threadId: legacyThreadId,
      agentId: 'coder',
      workspaceId: 'coder',
      title: '',
      status: 'open',
      rootSessionId: 'legacy-s1',
      headSessionId: 'legacy-s1',
      sessionChain: [
        { sessionId: 'legacy-s1', role: 'head', startedAt: 1, endedAt: null, endKind: null, successorSessionId: null },
      ],
      commands: [
        { commandId: 'cmd-legacy-1', text: '旧记录指令（无 kind）', status: 'pending', createdAt: 5, updatedAt: 5 },
      ],
      pendingSuccession: null,
      hold: false,
      lifecycleEvents: [],
      lastLifecycleEvent: null,
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    });

    const result = await thread.deliverPendingCommands(legacyThreadId);
    expect(result.delivered).toBe(1);
    expect(turns[0].kind).toBe('user_message');
    const record = await thread.getThread(legacyThreadId);
    expect(record!.commands[0].status).toBe(WorkThreadCommandStatus.DELIVERED);
  });
});

describe('WorkThread handoff abort transition (ADR-0077)', () => {
  let root: string;
  beforeAll(async () => {
    root = await makeTempRoot();
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('abortSessionHandoff on rotating clears the barrier and returns to open with an audit event', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'coder', sessionId: 'ab-s1' } });
    await thread.appendCommand({ threadId: wt.threadId, text: 'queued' });
    await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'ab-s1', reason: 'context_guard' });

    const aborted = await thread.abortSessionHandoff(wt.threadId, {
      stage: 'compact_or_successor',
      reason: 'context_rotation_failed',
      error: 'summary model timed out',
    });
    expect(aborted.status).toBe('open');
    expect(aborted.pendingSuccession).toBeNull('挡板清空');
    expect(aborted.lastLifecycleEvent?.type).toBe('handoff_aborted');
    expect(aborted.lastLifecycleEvent?.status).toBe('open');
    expect(aborted.lastLifecycleEvent?.stage).toBe('compact_or_successor');
    expect(aborted.lastLifecycleEvent?.reason).toBe('context_rotation_failed');
    expect((aborted.lastLifecycleEvent as { error?: string })?.error).toBe('summary model timed out');

    // 挡板清除后投递门禁放行（dormant bridge → bridge_disabled，而非 handoff_in_progress）
    const delivered = await thread.deliverPendingCommands(wt.threadId);
    expect(delivered.reason).toBe('bridge_disabled');
    expect(delivered.reason).not.toBe('handoff_in_progress');
  });

  it('abortSessionHandoff on rotation_failed clears the barrier but keeps the failed status', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'coder', sessionId: 'ab-s2' } });
    await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'ab-s2', reason: 'context_guard' });
    await thread.failSessionHandoff(wt.threadId, { reason: 'compact_failed', stage: 'compact_or_successor' });

    const aborted = await thread.abortSessionHandoff(wt.threadId, { stage: 'compact_or_successor', reason: 'compact_failed' });
    expect(aborted.status).toBe('rotation_failed', 'rotation_failed 清挡板后状态保持');
    expect(aborted.pendingSuccession).toBeNull();
    expect(aborted.lastLifecycleEvent?.type).toBe('handoff_aborted');
    expect((aborted.lastLifecycleEvent as { error?: string })?.error).toBeUndefined('无错误时不落 error 字段');
  });

  it('abortSessionHandoff without a barrier is a no-op (record unchanged, no event)', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'coder', sessionId: 'ab-s3' } });
    const before = await thread.getThread(wt.threadId);

    const after = await thread.abortSessionHandoff(wt.threadId, { stage: 'x', reason: 'y' });
    expect(after.status).toBe('open');
    expect(after.pendingSuccession).toBeNull();
    expect(after.revision).toBe(before!.revision, '无挡板不产生写入');
    expect(after.lifecycleEvents.some((e) => e.type === 'handoff_aborted')).toBe(false);
  });

  it('abortSessionHandoff on a closed thread is rejected without writing', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'coder', sessionId: 'ab-s4' } });
    await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'ab-s4', reason: 'trim' });
    await thread.closeThread(wt.threadId, { reason: 'user' });

    const after = await thread.abortSessionHandoff(wt.threadId, { stage: 'x', reason: 'y' });
    expect(after.status).toBe('closed');
    expect(after.lifecycleEvents.some((e) => e.type === 'handoff_aborted')).toBe(false);
  });

  it('abortSessionHandoffInRecord composes inside a caller store.update transaction', async () => {
    const { thread } = makeThread(root);
    const wt = await thread.start({ sessionRef: { agentId: 'coder', sessionId: 'ab-s5' } });
    await thread.beginSessionHandoff({ threadId: wt.threadId, fromSessionId: 'ab-s5', reason: 'trim' });
    const before = await thread.getThread(wt.threadId);

    const { record } = await thread.store.update(wt.threadId, (draft) => {
      const converged = thread.abortSessionHandoffInRecord(draft, { stage: 'archived', reason: 'archived' });
      expect(converged).toBe(true);
      draft.hold = true;
      return draft;
    });
    expect(record.revision).toBe(before!.revision + 1, '一次写入完成两处改动');
    expect(record.pendingSuccession).toBeNull();
    expect(record.status).toBe('open');
    expect(record.hold).toBe(true);
    expect(record.lastLifecycleEvent?.type).toBe('handoff_aborted');
    expect(record.lastLifecycleEvent?.stage).toBe('archived');

    // 无挡板时同步助手返回 false 且不改记录
    const unchanged = await thread.store.update(wt.threadId, (draft) => {
      expect(thread.abortSessionHandoffInRecord(draft, { stage: 'x', reason: 'y' })).toBe(false);
      return draft;
    });
    expect(unchanged.record.revision).toBe(record.revision);
  });
});

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await writeFile(filePath, JSON.stringify(data), 'utf8');
}
