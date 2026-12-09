/**
 * WorkThreadBoard 读缓存的性质测试。
 *
 * 判定基准是磁盘上的看板文件，不是另一套状态机。三条承诺：
 *   1. 读取接口返回的必须是读取期间磁盘上真实存在过的内容；
 *   2. 本类改写看板文件之后，缓存里不留与磁盘不符的条目；
 *   3. 绕过本类的外部修改留下的条目允许暂时失效，下一次读取自愈。
 *
 * 文件调用的 await 是两步：调用在线程池里完成，JS 续体再运行。两步之间别的操作
 * 可以插进来，所以这里显式扣住续体，不靠时序碰运气。
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import fsp, { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  WORKTHREAD_BOARD_STATUSES,
  WorkThreadBoard,
  type WorkThreadBoardState,
  type WorkThreadBoardStatus,
  type WorkThreadBoardSummary,
} from '../../src/core/workthread/board.js';
import { sanitizeWorkThreadFragment } from '../../src/core/workthread/store.js';

const IDS = ['wt-a', 'wt-b'] as const;

interface Fixture {
  board: WorkThreadBoard;
  rootDir: string;
  boardsDir: string;
  filePath: (id: string) => string;
}

const roots: string[] = [];

async function makeFixture(): Promise<Fixture> {
  const rootDir = await mkdtemp(join(tmpdir(), 'board-cache-'));
  roots.push(rootDir);
  const board = new WorkThreadBoard({ core: {} as never, rootDir });
  const filePath = (id: string) => join(board.boardsDir, `${sanitizeWorkThreadFragment(id)}.board.json`);
  return { board, rootDir, boardsDir: board.boardsDir, filePath };
}

afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

// ── 判定基准：磁盘内容 → 各读取接口应得的结果 ───────────────────────────────

type DiskContent = string | null;
const readDisk = (file: string): DiskContent => (existsSync(file) ? readFileSync(file, 'utf8') : null);

function scalarsOf(state: WorkThreadBoardState): WorkThreadBoardSummary {
  const { workThreadId, mode, status, revision, createdAt, updatedAt } = state;
  return { workThreadId, mode, status, revision, createdAt, updatedAt };
}

interface Reference {
  state: WorkThreadBoardState | null;
  summary: WorkThreadBoardSummary | null;
  detailed: unknown;
}

/** 磁盘内容对应的各读取接口应得的结果；损坏文本只认「解析失败」这一个事实。 */
function referenceOf(content: DiskContent): Reference {
  if (content === null) return { state: null, summary: null, detailed: { integrity: 'missing' } };
  try {
    const state = JSON.parse(content) as WorkThreadBoardState;
    return { state, summary: scalarsOf(state), detailed: { integrity: 'ok', state } };
  } catch {
    return { state: null, summary: null, detailed: { integrity: 'corrupt' } };
  }
}

function observed(api: string, id: string, result: unknown): unknown {
  if (api === 'getStates' || api === 'getSummaries') return (result as Map<string, unknown>).get(id);
  if (api === 'readStateDetailed') {
    const detailed = result as { integrity: string };
    return detailed.integrity === 'ok' ? detailed : { integrity: detailed.integrity };
  }
  return result;
}

const expected = (api: string, reference: Reference): unknown =>
  api === 'getState' || api === 'getStates' ? reference.state
    : api === 'readStateDetailed' ? reference.detailed : reference.summary;

// ── 缓存窥视 ─────────────────────────────────────────────────────────────
// 两份读缓存是私有实现细节；「失效条目不得常驻内存」这条承诺从公开返回值上
// 观察不到，所以直接看缓存里的条目与磁盘是否一致。

type Entry<T> = { mtimeMs: number; size: number; value: T };
interface Caches {
  _stateCache: Map<string, Entry<WorkThreadBoardState>>;
  _summaryCache: Map<string, Entry<WorkThreadBoardSummary>>;
}
const cachesOf = (board: WorkThreadBoard) => board as unknown as Caches;

/**
 * 该线程看板在两份缓存里的每条条目都必须与磁盘一致；文件读不出内容（不存在或
 * 损坏）时不得有条目。
 */
function expectCacheAgreesWithDisk(fx: Fixture, id: string, context: string) {
  const file = fx.filePath(id);
  const reference = referenceOf(readDisk(file));
  const stamps = existsSync(file) ? statSync(file) : null;
  for (const [name, cache, value] of [
    ['_stateCache', cachesOf(fx.board)._stateCache, reference.state],
    ['_summaryCache', cachesOf(fx.board)._summaryCache, reference.summary],
  ] as const) {
    const entry = cache.get(file);
    if (!entry) continue;
    expect(stamps, `${context}: ${name} still holds an entry for ${id}, whose board file cannot be read`).not.toBeNull();
    expect({ mtimeMs: entry.mtimeMs, size: entry.size }, `${context}: ${name} entry for ${id} is stamped unlike the file`)
      .toEqual({ mtimeMs: stamps!.mtimeMs, size: stamps!.size });
    expect(entry.value, `${context}: ${name} entry for ${id} differs from the file`).toEqual(value);
  }
}

// ── 扣住一次文件调用的续体 ─────────────────────────────────────────────────

/**
 * 扣住对 `filePath` 的第一次 `name` 调用（只扣这一次，之后同一文件的调用放行）：
 * `before` 扣在调用执行之前，`after` 扣在调用已执行完、续体还没跑的时候。
 * rename 的调用形式是 `rename(临时文件, filePath)`，按第二个参数认。
 */
function parkFirst(name: 'stat' | 'readFile' | 'rename', filePath: string, phase: 'before' | 'after') {
  const real = fsp[name] as (...args: unknown[]) => Promise<unknown>;
  let armed = true;
  let markReached!: () => void;
  const reached = new Promise<void>((resolve) => { markReached = resolve; });
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  const spy = vi.spyOn(fsp, name).mockImplementation(((...args: unknown[]) => {
    const calledPath = name === 'rename' ? args[1] : args[0];
    if (!armed || calledPath !== filePath) return real(...args);
    armed = false;
    return (async () => {
      if (phase === 'before') { markReached(); await gate; }
      const result = await real(...args);
      if (phase === 'after') { markReached(); await gate; }
      return result;
    })();
  }) as unknown as typeof fsp[typeof name]);
  syncBuiltinESMExports();
  return {
    reached,
    open,
    restore: () => { spy.mockRestore(); syncBuiltinESMExports(); },
  };
}

/** 等到被扣住的那一步；操作在到达之前就结束了，说明扣错了位置。 */
async function reachGate(park: { reached: Promise<void> }, operation: Promise<unknown>, what: string) {
  await Promise.race([
    park.reached,
    operation.then(() => { throw new Error(`${what} finished without reaching the parked call`); }),
  ]);
}

interface ColdRead { api: 'getState' | 'readStateDetailed' | 'getSummaries'; run: (fx: Fixture, id: string) => Promise<unknown> }

/** 三处会把读到的内容放进缓存的冷读取；getStates 逐个委托 getState，不单列。 */
const coldReads: ReadonlyArray<ColdRead> = [
  { api: 'getState', run: (fx, id) => fx.board.getState(id) },
  { api: 'readStateDetailed', run: (fx, id) => fx.board.readStateDetailed(id) },
  { api: 'getSummaries', run: (fx, id) => fx.board.getSummaries([id]) },
];

describe('WorkThreadBoard cache: writes that complete while a read is in flight', () => {
  it.each(coldReads)('$api: a read that began before a write and cached after it leaves no entry holding pre-write content', async ({ api, run }) => {
    const fx = await makeFixture();
    await fx.board.setStatus('wt-race', 'idle');
    const park = parkFirst('readFile', fx.filePath('wt-race'), 'after');
    const reading = run(fx, 'wt-race');
    try {
      await reachGate(park, reading, api); // 读方已读出写入前的内容，停在续体之前
      await fx.board.setStatus('wt-race', 'running');
    } finally {
      park.open();
      await reading.catch(() => {});
      park.restore();
    }
    expectCacheAgreesWithDisk(fx, 'wt-race', `${api} read parked after its file read, then setStatus completed`);
  });

  it.each(coldReads)('$api: a read that saw the pre-write stamp and the post-write content returns what it read and leaves no mislabelled entry', async ({ api, run }) => {
    const fx = await makeFixture();
    await fx.board.setStatus('wt-race', 'idle');
    const park = parkFirst('readFile', fx.filePath('wt-race'), 'before');
    const reading = run(fx, 'wt-race');
    let result: unknown;
    try {
      await reachGate(park, reading, api); // 读方查过文件戳（写入前的），还没读内容
      await fx.board.setStatus('wt-race', 'running');
      park.open();
      result = await reading;
    } finally {
      park.open();
      await reading.catch(() => {});
      park.restore();
    }
    // 它读文件时写入已经完成，所以返回的就是磁盘上的当前内容
    expect(observed(api, 'wt-race', result)).toEqual(expected(api, referenceOf(readDisk(fx.filePath('wt-race')))));
    expectCacheAgreesWithDisk(fx, 'wt-race', `${api} read parked before its file read, then setStatus completed`);
  });

  it.each(coldReads)('$api: rebuilding a corrupt board while a read is in flight leaves no entry under the corrupt file\'s stamp', async ({ api, run }) => {
    const fx = await makeFixture();
    mkdirSync(fx.boardsDir, { recursive: true });
    writeFileSync(fx.filePath('wt-reborn'), '{"workThreadId": "wt-reborn", "status":', 'utf8');
    const park = parkFirst('readFile', fx.filePath('wt-reborn'), 'before');
    const reading = run(fx, 'wt-reborn');
    try {
      await reachGate(park, reading, api); // 读方查过损坏文件的戳，读内容之前被扣住
      // reopenBoard 对没有可用状态的看板直接重建初始状态，这条写路径不经 mutate
      expect((await fx.board.reopenBoard('wt-reborn')).status).toBe('idle');
    } finally {
      park.open();
      await reading.catch(() => {});
      park.restore();
    }
    expectCacheAgreesWithDisk(fx, 'wt-reborn', `${api} read parked, then reopenBoard rebuilt the board`);
  });

  it('a read that caches after its board file was quarantined leaves no entry for the missing file', async () => {
    const fx = await makeFixture();
    await fx.board.setStatus('wt-corrupt', 'idle');
    const park = parkFirst('readFile', fx.filePath('wt-corrupt'), 'after');
    const reading = fx.board.getState('wt-corrupt');
    try {
      await reachGate(park, reading, 'getState'); // 读方已读出完好的内容，停在续体之前
      writeFileSync(fx.filePath('wt-corrupt'), '{"workThreadId":', 'utf8'); // 文件在这期间损坏
      expect(await fx.board.quarantineBoard('wt-corrupt')).toMatchObject({ outcome: 'quarantined' });
    } finally {
      park.open();
      await reading.catch(() => {});
      park.restore();
    }
    expect(existsSync(fx.filePath('wt-corrupt'))).toBe(false);
    expectCacheAgreesWithDisk(fx, 'wt-corrupt', 'getState read parked, then quarantineBoard removed the file');
  });

  it.each(['getStates', 'getSummaries'] as const)('%s reclaims entries of board files deleted without going through the board', async (api) => {
    const fx = await makeFixture();
    await fx.board.setStatus('wt-gone', 'idle');
    await fx.board.setStatus('wt-kept', 'running');
    await fx.board.getState('wt-gone'); // 完整状态进缓存
    await fx.board.getSummaries(['wt-gone']); // 摘要进缓存
    await fx.board.getState('wt-kept');
    // 宿主代码直接删看板文件（Claw 的线程删除就是这样做的），看板类不知情
    rmSync(fx.filePath('wt-gone'));
    expect((await fx.board[api](['wt-kept'])).get('wt-kept')?.status).toBe('running');
    expectCacheAgreesWithDisk(fx, 'wt-gone', `${api} listed the board directory after the file was deleted`);
    expectCacheAgreesWithDisk(fx, 'wt-kept', `${api} listed the board directory`);
  });

  it.each(coldReads)('$api: a read that completes after the temporary file is written but before the rename lands leaves no entry once the write has landed', async ({ api, run }) => {
    const fx = await makeFixture();
    await fx.board.setStatus('wt-race', 'idle');
    const before = referenceOf(readDisk(fx.filePath('wt-race')));
    const park = parkFirst('rename', fx.filePath('wt-race'), 'before');
    const writing = fx.board.setStatus('wt-race', 'running');
    let result: unknown;
    try {
      await reachGate(park, writing, 'setStatus'); // 写方写完临时文件，停在改名执行之前
      result = await run(fx, 'wt-race'); // 读方在改名落地之前读完
    } finally {
      park.open();
      await writing.catch(() => {});
      park.restore();
    }
    // 它读文件时写入还没有落地，所以返回的是写入前的内容
    expect(observed(api, 'wt-race', result)).toEqual(expected(api, before));
    expectCacheAgreesWithDisk(fx, 'wt-race', `${api} read completed before the rename landed, then the write landed`);
  });

  it('a read that caches after the rename has landed but before the write wraps up reads what is on disk, and the wrap-up removes its entry', async () => {
    const fx = await makeFixture();
    const file = fx.filePath('wt-race');
    await fx.board.setStatus('wt-race', 'idle');
    const reading = parkFirst('readFile', file, 'before'); // 读方查过文件戳，还没读内容
    const read = fx.board.getState('wt-race');
    let landing: ReturnType<typeof parkFirst> | null = null;
    let write: Promise<unknown> | null = null;
    try {
      // 先让读方被扣住，再放写方进来：写方内部也读同一个文件，两者同时起步时
      // 被扣住的可能是写方的那次读文件
      await reachGate(reading, read, 'getState');
      landing = parkFirst('rename', file, 'after'); // 写方的改名已执行，收尾还没跑
      write = fx.board.setStatus('wt-race', 'running');
      await reachGate(landing, write, 'setStatus');
      reading.open();
      const current = referenceOf(readDisk(file)).state;
      expect(await read).toEqual(current); // 它读文件时改名已经落地
      // 收尾之前条目允许短暂落后于文件（模型 EntryTruthfullyLabeled 探针对应的那一步），
      // 但它装的内容必须就是磁盘当前内容
      expect(cachesOf(fx.board)._stateCache.get(file)?.value ?? current).toEqual(current);
      expect(await fx.board.getState('wt-race')).toEqual(current); // 再读一次仍读到磁盘当前内容
    } finally {
      reading.open();
      landing?.open();
      await Promise.allSettled([read, ...(write ? [write] : [])]);
      reading.restore();
      landing?.restore();
    }
    expectCacheAgreesWithDisk(fx, 'wt-race', 'getState cached between the rename landing and the write wrapping up');
  });
});

describe('WorkThreadBoard cache: entries that were valid before a write', () => {
  it('a write discards them, for full states and for summaries alike', async () => {
    const fx = await makeFixture();
    const file = fx.filePath('wt-a');
    await fx.board.setStatus('wt-a', 'idle');
    await fx.board.getState('wt-a'); // 完整状态进缓存
    await fx.board.getSummaries(['wt-a']); // 摘要进缓存
    // 前置自检：两份缓存此刻都持有与磁盘一致的条目，否则下面的断言看不到「写后没摘」
    expect(cachesOf(fx.board)._stateCache.get(file)?.value.status).toBe('idle');
    expect(cachesOf(fx.board)._summaryCache.get(file)?.value.status).toBe('idle');

    await fx.board.setStatus('wt-a', 'running');

    // 先看缓存、再读：再读一次会把失效条目换成新的，掩盖「写完之后没人摘」
    expectCacheAgreesWithDisk(fx, 'wt-a', 'after setStatus, before any further read');
    expect((await fx.board.getState('wt-a'))?.status).toBe('running');
    expect((await fx.board.getSummaries(['wt-a'])).get('wt-a')?.status).toBe('running');
  });
});

// ── 受控调度下的交错性质 ───────────────────────────────────────────────────

type ClassOp =
  | { kind: 'getState' | 'readStateDetailed'; id: string }
  | { kind: 'getStates' | 'getSummaries'; ids: string[] }
  | { kind: 'setStatus'; id: string; status: WorkThreadBoardStatus }
  | { kind: 'setMode'; id: string; mode: 'interactive' | 'autonomous' }
  | { kind: 'closeBoard' | 'reopenBoard' | 'quarantineBoard'; id: string };
type ExternalOp = { kind: 'externalRewrite' | 'externalCorrupt'; id: string };
type Op = ClassOp | ExternalOp;
/**
 * 一轮受控调度的操作。`deleted` 是本轮开始之前被外部删掉看板文件的线程（宿主删
 * 线程就是这样做的）。删除只放在轮与轮之间：文件在本类读它或隔离它进行到一半时
 * 被删走，读取会把「文件已不在」报成 corrupt、隔离会以 ENOENT 失败。这两种表现
 * 算不算缺陷尚未裁决，BoardReadCache 模型也不覆盖，所以不在这条性质的声明域里。
 */
interface Round { deleted: string[]; ops: Op[]; order: number[] }
const trace = (ops: Op[], order: number[] = []): Round => ({ deleted: [], ops, order });

const READ_KINDS = new Set(['getState', 'readStateDetailed', 'getStates', 'getSummaries']);
const GATED_CALLS = ['stat', 'readdir', 'readFile', 'mkdir', 'writeFile', 'rename'] as const;

let externalSerial = 0;

/** 一份字段齐全的看板状态，给外部改写当底稿。 */
const freshBoard = (id: string): WorkThreadBoardState => ({
  workThreadId: id,
  mode: 'interactive',
  status: 'idle',
  executionEvents: [],
  executionEventBaseOffset: 0,
  lifecycleEvents: [],
  lastLifecycleEvent: null,
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
});

/** 绕过看板类直接改看板文件，像宿主代码或别的进程那样。 */
function applyExternal(fx: Fixture, op: ExternalOp | { kind: 'externalDelete'; id: string }) {
  const file = fx.filePath(op.id);
  if (op.kind === 'externalDelete') {
    rmSync(file, { force: true });
    return;
  }
  mkdirSync(fx.boardsDir, { recursive: true });
  if (op.kind === 'externalCorrupt') {
    writeFileSync(file, '{"workThreadId":', 'utf8');
    return;
  }
  const current = referenceOf(readDisk(file)).state;
  const next: WorkThreadBoardState = {
    ...freshBoard(op.id),
    ...current,
    status: [...WORKTHREAD_BOARD_STATUSES][externalSerial % WORKTHREAD_BOARD_STATUSES.size],
    revision: (Number(current?.revision) || 0) + 1,
    updatedAt: (Number(current?.updatedAt) || 0) + 1,
  };
  externalSerial += 1;
  // 每次外部改写字节数都变：同一次时钟滴答内的同长度改写是 mtime+size 口径自身的盲区，
  // 不在这条性质的声明域里。
  const pad = `  "externalMark": "${'x'.repeat(externalSerial * 32)}"\n}`;
  writeFileSync(file, `${JSON.stringify(next, null, 2).slice(0, -2)},\n${pad}`, 'utf8');
}

/**
 * 受控调度器：看板类在 `fx.rootDir` 下的每个文件调用都照常执行，执行完后把它的续体
 * 扣住；`order` 决定每一步推进哪个操作——放行该操作最早被扣住的那个续体。
 */
function createScheduler(fx: Fixture) {
  const ownerOf = new AsyncLocalStorage<number>();
  const tickets: Array<{ owner: number; open: () => void }> = [];
  const lastWriter = new Map<string, 'board' | 'external'>();
  let inFlight = 0;
  let active = false;
  let clock = 0;

  const park = () => new Promise<void>((open) => { tickets.push({ owner: ownerOf.getStore() ?? -1, open }); });

  // 先取原函数再装 spy：spy 装上之后 fsp[name] 就是 spy 本身，那时再取会调用到自己
  const realCalls = Object.fromEntries(GATED_CALLS.map((name) => [name, fsp[name]])) as {
    [K in (typeof GATED_CALLS)[number]]: (...args: unknown[]) => Promise<unknown>;
  };

  const gated = (name: (typeof GATED_CALLS)[number]) => {
    const real = realCalls[name];
    return (async (...args: unknown[]) => {
      if (!active || !String(args[0]).startsWith(fx.rootDir)) return real(...args);
      inFlight += 1;
      let result: unknown;
      try { result = await real(...args); } finally { inFlight -= 1; }
      if (name === 'rename') {
        // 本类写入的物理时刻：原子写的改名（目标是看板文件），或隔离的改名（源是看板文件）
        const boardFile = args.slice(0, 2).map(String).find((path) => path.endsWith('.board.json'));
        if (boardFile) lastWriter.set(boardFile, 'board');
      }
      await park();
      return result;
    }) as unknown as typeof fsp[typeof name];
  };
  const spies = GATED_CALLS.map((name) => vi.spyOn(fsp, name).mockImplementation(gated(name)));
  syncBuiltinESMExports();

  const start = (op: Op, index: number): Promise<unknown> => ownerOf.run(index, () => {
    const { board } = fx;
    switch (op.kind) {
      case 'getState': return board.getState(op.id);
      case 'readStateDetailed': return board.readStateDetailed(op.id);
      case 'getStates': return board.getStates(op.ids);
      case 'getSummaries': return board.getSummaries(op.ids);
      case 'setStatus': return board.setStatus(op.id, op.status);
      case 'setMode': return board.setMode(op.id, op.mode);
      case 'closeBoard': return board.closeBoard(op.id);
      case 'reopenBoard': return board.reopenBoard(op.id);
      case 'quarantineBoard': return board.quarantineBoard(op.id);
      default:
        return park().then(() => {
          applyExternal(fx, op);
          lastWriter.set(fx.filePath(op.id), 'external');
        });
    }
  });

  /** 等所有已发起的文件调用做完并停在续体前：这是一个静止点，磁盘与缓存都不再变化。 */
  const quiesce = async () => {
    do { await new Promise<void>((resolve) => setImmediate(resolve)); } while (inFlight > 0);
  };

  async function drive(
    ops: Array<{ promise: Promise<unknown>; settled: () => void }>,
    order: number[],
    atRest: (step: number) => void,
  ) {
    let pending = ops.length;
    const failures: unknown[] = [];
    const allSettled = new Promise<void>((resolve) => {
      const done = () => { if (--pending === 0) resolve(); };
      for (const op of ops) {
        op.promise.then(() => { op.settled(); done(); }, (error) => { failures.push(error); op.settled(); done(); });
      }
    });
    for (let step = 0; ; step += 1) {
      await quiesce();
      atRest(step);
      if (tickets.length === 0) break;
      if (step > 400) throw new Error('board operations did not settle under the controlled schedule');
      const ticket = tickets.find((t) => t.owner === (order[step] ?? step) % ops.length) ?? tickets[0];
      tickets.splice(tickets.indexOf(ticket), 1);
      clock = step + 1;
      ticket.open();
    }
    await allSettled;
    if (failures.length > 0) throw failures[0];
  }

  return {
    start,
    drive,
    lastWriter,
    clock: () => clock,
    activate: () => { active = true; },
    deactivate: () => {
      active = false;
      spies.forEach((spy) => spy.mockRestore());
      syncBuiltinESMExports();
    },
  };
}

async function playRound(fx: Fixture, scheduler: ReturnType<typeof createScheduler>, round: Round) {
  const files = IDS.map((id) => fx.filePath(id));
  for (const id of round.deleted) {
    applyExternal(fx, { kind: 'externalDelete', id });
    scheduler.lastWriter.set(fx.filePath(id), 'external');
  }
  const disks: DiskContent[][] = []; // disks[k] = 第 k 个静止点上各看板文件的内容
  const records = round.ops.map((op) => ({ op, end: -1, result: undefined as unknown }));
  const started = records.map((record, index) => {
    const promise = scheduler.start(record.op, index).then((value) => { record.result = value; return value; });
    return { promise, settled: () => { record.end = scheduler.clock(); } };
  });
  await scheduler.drive(started, round.order, () => { disks.push(files.map(readDisk)); });
  const context = `round ${JSON.stringify(round)}`;

  for (const { op, end, result } of records) {
    if (!READ_KINDS.has(op.kind)) continue;
    for (const id of 'ids' in op ? op.ids : [op.id]) {
      // 读取只能落在它执行期间磁盘上存在过的内容上
      const seen = new Set(disks.slice(0, end + 1).map((atStep) => atStep[(IDS as readonly string[]).indexOf(id)]));
      const acceptable = [...seen].map((content) => expected(op.kind, referenceOf(content)));
      expect(acceptable, `${context}: ${op.kind} of ${id} returned content that was never on disk during the read`)
        .toContainEqual(observed(op.kind, id, result));
    }
  }
  for (const id of IDS) {
    // 最后动文件的是外部修改时，条目失准不由本类负责，交给读完后的自愈检查
    if (scheduler.lastWriter.get(fx.filePath(id)) === 'external') continue;
    expectCacheAgreesWithDisk(fx, id, `${context}: after the round`);
  }
}

const idArb = fc.constantFrom(...IDS);
const readArb: fc.Arbitrary<ClassOp> = fc.oneof(
  fc.record({ kind: fc.constant('getState' as const), id: idArb }),
  fc.record({ kind: fc.constant('readStateDetailed' as const), id: idArb }),
  fc.record({ kind: fc.constant('getStates' as const), ids: fc.array(idArb, { maxLength: 3 }) }),
  fc.record({ kind: fc.constant('getSummaries' as const), ids: fc.array(idArb, { maxLength: 3 }) }),
);
const writeArb: fc.Arbitrary<ClassOp> = fc.oneof(
  fc.record({ kind: fc.constant('setStatus' as const), id: idArb, status: fc.constantFrom(...WORKTHREAD_BOARD_STATUSES) }),
  fc.record({ kind: fc.constant('setMode' as const), id: idArb, mode: fc.constantFrom('interactive' as const, 'autonomous' as const) }),
  fc.record({ kind: fc.constant('closeBoard' as const), id: idArb }),
  fc.record({ kind: fc.constant('reopenBoard' as const), id: idArb }),
  fc.record({ kind: fc.constant('quarantineBoard' as const), id: idArb }),
);
const externalArb: fc.Arbitrary<ExternalOp> = fc.oneof(
  fc.record({ kind: fc.constant('externalRewrite' as const), id: idArb }),
  fc.record({ kind: fc.constant('externalCorrupt' as const), id: idArb }),
);
const roundArb = fc.record({
  deleted: fc.array(idArb, { maxLength: 1 }).map((ids) => [...new Set(ids)]),
  ops: fc.array(fc.oneof(readArb, writeArb, externalArb, readArb, writeArb), { minLength: 2, maxLength: 4 }),
  order: fc.array(fc.integer({ min: 0, max: 3 }), { maxLength: 30 }),
});
const runArb = fc.array(roundArb, { minLength: 1, maxLength: 2 });

// 模型 BoardReadCache.tla 三条反例在真实代码上的对应调度：模型里的「续体」动作
// 在这里是放行一次被扣住的调用。
const createBoard = (id: string): Round => trace([{ kind: 'reopenBoard', id }]);
const baselineTrace: Round[] = [
  createBoard('wt-a'),
  // 读方查完文件戳被扣住；写方完整写完；读方才读内容并放缓存
  trace([{ kind: 'getSummaries', ids: ['wt-a'] }, { kind: 'setStatus', id: 'wt-a', status: 'running' }], [0, 1, 1, 1, 1, 0, 0]),
];
const rebuildTrace: Round[] = [
  createBoard('wt-a'),
  // 文件被外部损坏；读方查过损坏文件的戳后被扣住；reopenBoard 重建；读方读到重建后的内容
  trace([{ kind: 'externalCorrupt', id: 'wt-a' }, { kind: 'getSummaries', ids: ['wt-a'] }, { kind: 'reopenBoard', id: 'wt-a' }],
    [0, 1, 2, 2, 2, 2, 2, 1, 1]),
];
const quarantineTrace: Round[] = [
  createBoard('wt-a'),
  // 读方读完完好内容被扣住；文件损坏；隔离把文件移走；读方才放缓存
  trace([{ kind: 'getState', id: 'wt-a' }, { kind: 'externalCorrupt', id: 'wt-a' }, { kind: 'quarantineBoard', id: 'wt-a' }],
    [0, 1, 2, 2, 2, 0]),
];
const deletionTrace: Round[] = [
  createBoard('wt-a'),
  trace([{ kind: 'getState', id: 'wt-a' }, { kind: 'getSummaries', ids: ['wt-a'] }]), // 完整状态与摘要都进了缓存
  // 宿主直接删掉看板文件之后再来读：三个读取入口都读到「没有看板」，残留条目被回收
  { deleted: ['wt-a'],
    ops: [{ kind: 'readStateDetailed', id: 'wt-a' }, { kind: 'getStates', ids: ['wt-a', 'wt-b'] }, { kind: 'getSummaries', ids: ['wt-a'] }],
    order: [] },
];
const externalTrace: Round[] = [
  createBoard('wt-a'),
  trace([{ kind: 'getSummaries', ids: ['wt-a'] }, { kind: 'getState', id: 'wt-a' }]), // 两份缓存都持有有效条目
  trace([{ kind: 'externalRewrite', id: 'wt-a' }]), // 宿主绕过看板类改写了文件
  // 下一次读取必须读到改写后的内容，缓存条目随之更正
  trace([{ kind: 'getSummaries', ids: ['wt-a'] }, { kind: 'getState', id: 'wt-a' }]),
];

describe('WorkThreadBoard cache: controlled interleavings of reads, writes and external modifications', () => {
  it('reads return content that existed on disk during the read, and no cache entry disagrees with the file once a board write has settled', async () => {
    await fc.assert(fc.asyncProperty(runArb, async (run) => {
      const fx = await makeFixture();
      const scheduler = createScheduler(fx);
      try {
        scheduler.activate();
        for (const round of run) await playRound(fx, scheduler, round);
      } finally {
        scheduler.deactivate(); // 之后的读取不再被扣住
      }

      // 外部修改留下的失准条目：下一次读取自愈，读过之后两份缓存都与磁盘一致
      for (const id of IDS) {
        const reference = referenceOf(readDisk(fx.filePath(id)));
        const detailed = await fx.board.readStateDetailed(id);
        expect(detailed.integrity === 'ok' ? detailed : { integrity: detailed.integrity }).toEqual(reference.detailed);
        expect(await fx.board.getState(id)).toEqual(reference.state);
        expect((await fx.board.getStates([id, id])).get(id)).toEqual(reference.state);
        expect((await fx.board.getSummaries([id, id])).get(id)).toEqual(reference.summary);
        expectCacheAgreesWithDisk(fx, id, 'after the verification reads');
      }
    }), { numRuns: 40, examples: [[baselineTrace], [rebuildTrace], [quarantineTrace], [deletionTrace], [externalTrace]] });
  }, 60_000);
});

// ── 同一个缺失看板的并发创建 ───────────────────────────────────────────────

// 两个调用方同时发现「还没有看板」。创建那一步若不在按线程的串行链上，两边会各写
// 一个同名临时文件：后改名的撞 ENOENT；或者后写完的把先写完的状态盖回初始态。
// 两种串行顺序都给不出这样的结果，所以期望值按串行顺序写。
const concurrentCreations: ReadonlyArray<{
  name: string;
  ops: ClassOp[];
  order: number[];
  status: WorkThreadBoardStatus;
}> = [
  // 两边交替推进：都确认过「还没有看板」、都写完临时文件之后，才轮到改名
  { name: 'two reopenBoard calls', status: 'idle', order: [],
    ops: [{ kind: 'reopenBoard', id: 'wt-a' }, { kind: 'reopenBoard', id: 'wt-a' }] },
  // setStatus 全部写完之后，reopenBoard 才把自己的初始状态写下去
  { name: 'setStatus alongside reopenBoard', status: 'running', order: [1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    ops: [{ kind: 'setStatus', id: 'wt-a', status: 'running' }, { kind: 'reopenBoard', id: 'wt-a' }] },
];

describe('WorkThreadBoard: concurrent creation of the same missing board', () => {
  it.each(concurrentCreations)('$name: both calls succeed with the result a serial order would give', async ({ ops, order, status }) => {
    const fx = await makeFixture();
    const scheduler = createScheduler(fx);
    scheduler.activate();
    const started = ops.map((op, index) => ({ promise: scheduler.start(op, index), settled: () => {} }));
    try {
      await scheduler.drive(started, order, () => {});
    } finally {
      scheduler.deactivate();
    }
    const states = (await Promise.all(started.map((op) => op.promise))) as WorkThreadBoardState[];
    const onDisk = referenceOf(readDisk(fx.filePath('wt-a'))).state;
    expect(onDisk?.status).toBe(status);
    for (const [index, state] of states.entries()) {
      expect(state, `${ops[index].kind} returned`).toEqual(onDisk);
    }
  });
});

// ── 批量读取的输入域 ───────────────────────────────────────────────────────

describe('WorkThreadBoard batch reads: input domain', () => {
  it('do not touch the board directory for an empty input', async () => {
    const fx = await makeFixture();
    await fx.board.setStatus('wt-a', 'idle');
    const readdir = vi.spyOn(fsp, 'readdir');
    syncBuiltinESMExports();
    expect((await fx.board.getStates([])).size).toBe(0);
    expect((await fx.board.getSummaries([])).size).toBe(0);
    expect(readdir).not.toHaveBeenCalled();
  });

  it('return one entry per distinct id, equal to what the board file on disk holds', async () => {
    const executionEvent = fc.record({
      eventId: fc.string({ maxLength: 8 }),
      receivedAt: fc.nat(),
      sessionId: fc.string({ maxLength: 6 }),
      runtimeInstanceId: fc.option(fc.string({ maxLength: 6 }), { nil: null }),
      event: fc.record({ type: fc.string({ maxLength: 8 }), turn: fc.nat() }),
    });
    const lifecycleEvent = fc.record({
      type: fc.string({ maxLength: 8 }),
      status: fc.constantFrom(...WORKTHREAD_BOARD_STATUSES),
      at: fc.nat(),
    });
    const boardFile = fc.oneof(
      fc.constant(null), // 没有看板
      fc.constant('{"workThreadId": "wt-x", "status":'), // 损坏
      fc.record<WorkThreadBoardState>({
        workThreadId: fc.stringMatching(/^wt-[a-z]{1,4}$/),
        mode: fc.constantFrom('interactive', 'autonomous'),
        status: fc.constantFrom(...WORKTHREAD_BOARD_STATUSES),
        executionEvents: fc.array(executionEvent, { maxLength: 2 }),
        executionEventBaseOffset: fc.nat(),
        lifecycleEvents: fc.array(lifecycleEvent, { maxLength: 2 }),
        lastLifecycleEvent: fc.constant(null),
        revision: fc.nat(),
        createdAt: fc.nat(),
        updatedAt: fc.nat(),
      }).map((state) => JSON.stringify(state, null, 2)),
    );
    const idsArb = fc.array(fc.constantFrom('wt-a', 'wt-b', 'wt-no-board'), { maxLength: 5 });

    await fc.assert(fc.asyncProperty(
      fc.record({ files: fc.tuple(boardFile, boardFile), ids: idsArb }),
      async ({ files, ids }) => {
        const fx = await makeFixture();
        try {
          mkdirSync(fx.boardsDir, { recursive: true });
          files.forEach((content, index) => {
            if (content !== null) writeFileSync(fx.filePath(IDS[index]), content, 'utf8');
          });
          // wt-no-board 始终没有看板文件
          const reference = new Map([...IDS, 'wt-no-board'].map((id, index) => [id, referenceOf(files[index] ?? null)]));
          const stateCache = cachesOf(fx.board)._stateCache;

          const summaries = await fx.board.getSummaries(ids);
          expect([...stateCache.keys()]).toEqual([]); // 读摘要不新增完整状态
          const states = await fx.board.getStates(ids);
          const fullStateKeys = [...stateCache.keys()];
          const summariesAgain = await fx.board.getSummaries(ids);
          expect([...stateCache.keys()]).toEqual(fullStateKeys); // 已有的完整状态条目不增不动

          const distinct = Array.from(new Set(ids));
          const idsOf = (result: Map<string, unknown>) => [...result.keys()].sort();
          expect(idsOf(summaries)).toEqual([...distinct].sort());
          expect(idsOf(states)).toEqual(idsOf(summaries));
          expect(idsOf(summariesAgain)).toEqual(idsOf(summaries));
          for (const id of distinct) {
            expect(summaries.get(id), `getSummaries(${id})`).toEqual(reference.get(id)?.summary);
            expect(summariesAgain.get(id), `second getSummaries(${id})`).toEqual(reference.get(id)?.summary);
            expect(states.get(id), `getStates(${id})`).toEqual(reference.get(id)?.state);
          }
        } finally {
          await rm(fx.rootDir, { recursive: true, force: true });
        }
      },
    ), { numRuns: 60 });
  });
});
