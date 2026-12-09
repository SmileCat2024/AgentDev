/**
 * WorkThreadBoard — WorkThread 的可选平行执行看板（看板层）
 *
 * 移植自 Claw `server/thread-control/thread-controller.js` 的执行调度部分，按
 * ADR-0002/Q4=C 拆分为独立平行模块，经 workThreadId 与锚点层关联，宿主选用。
 *
 * 承载：
 *   - executionEvents 持久化（codex `turn.*` / `item.*` 事件审计）
 *   - `recordRuntimeEvent`（codex turn 事件流 → 看板状态翻译）
 *   - resume、mode
 *   - idle / running / waiting_input / failed 执行状态机
 *
 * 纪律（写死在本模块头注释）：**看板永不反写锚点状态。** 本模块只读锚点记录的
 * 定位信息（经 core.findThreadByHeadSession 取 workThreadId 与 closed 判定），
 * 只写自己独立的看板持久化域，绝不调用 core 的 advanceHead / beginSessionHandoff /
 * setHold / closeThread 等锚点写路径。
 *
 * closed 两处语义（核心 terminal 判定 + 看板终态）：看板对 closed 线程拒绝
 * runtime 事件（thread_closed）；宿主在锚点关闭时经 closeBoard 将看板置为终态。
 */

import { copyFile, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'fs/promises';
import { basename, join } from 'path';
import type { WorkThread } from './core.js';
import { sanitizeWorkThreadFragment } from './store.js';

export type WorkThreadBoardStatus =
  | 'idle'
  | 'running'
  | 'waiting_input'
  | 'failed'
  | 'closed';

export type WorkThreadBoardMode = 'interactive' | 'autonomous';

export interface WorkThreadBoardExecutionEvent {
  eventId: string;
  receivedAt: number;
  sessionId: string;
  runtimeInstanceId: string | null;
  event: Record<string, unknown>;
}

export interface WorkThreadBoardLifecycleEvent {
  type: string;
  status: string;
  at: number;
  [key: string]: unknown;
}

export interface WorkThreadBoardState {
  workThreadId: string;
  mode: WorkThreadBoardMode;
  status: WorkThreadBoardStatus;
  executionEvents: WorkThreadBoardExecutionEvent[];
  /**
   * 已从 executionEvents 窗口裁掉的事件总数（ticket 017）。
   * 绝对游标 = executionEventBaseOffset + executionEvents.length，随状态落盘，
   * 保证进程重启后 cursor 不回退。旧状态文件缺省时按 0 读取。
   */
  executionEventBaseOffset: number;
  lifecycleEvents: WorkThreadBoardLifecycleEvent[];
  lastLifecycleEvent: WorkThreadBoardLifecycleEvent | null;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * 看板状态的标量摘要：完整状态去掉三个事件体字段（executionEvents /
 * lifecycleEvents / lastLifecycleEvent）与事件游标。
 *
 * 给只需要状态本身的读路径用。典型是宿主的线程列表：逐线程合成生命状态
 * 只读 status / updatedAt，事件体却占看板文件的绝大多数字节。
 */
export interface WorkThreadBoardSummary {
  workThreadId: string;
  mode: WorkThreadBoardMode;
  status: WorkThreadBoardStatus;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export const WORKTHREAD_BOARD_STATUSES: ReadonlySet<WorkThreadBoardStatus> = new Set([
  'idle',
  'running',
  'waiting_input',
  'failed',
  'closed',
]);

export const WORKTHREAD_BOARD_OPEN_STATUSES: ReadonlySet<WorkThreadBoardStatus> = new Set([
  'idle',
  'running',
  'waiting_input',
  'failed',
]);

// 执行状态机转换矩阵（看板层契约）。closed 为终态。
//
// `waiting_input` 是宿主播种的预留状态，事件翻译（recordRuntimeEvent）永不产生它：
// turn.started → running、turn.completed → idle、turn.cancelled → idle、
// turn.failed → failed，item.* 不做状态转换。宿主经 setStatus 显式置位（如前端等待
// 人工输入）；其出边（→ running / idle / failed / closed）保证播种后后续 runtime
// 事件（含终态失败）仍能自洽收敛，不会卡死在预留态或丢失终态事件。
const BOARD_TRANSITIONS: Record<WorkThreadBoardStatus, ReadonlySet<WorkThreadBoardStatus>> = {
  idle: new Set(['running', 'waiting_input', 'failed', 'closed']),
  running: new Set(['idle', 'waiting_input', 'failed', 'closed']),
  waiting_input: new Set(['running', 'idle', 'failed', 'closed']),
  failed: new Set(['running', 'idle', 'closed']),
  closed: new Set(),
};

const BOARD_STATUSES = new Set<string>([
  'idle',
  'running',
  'waiting_input',
  'failed',
  'closed',
]);
const BOARD_MODES = new Set<string>(['interactive', 'autonomous']);

const MAX_EXECUTION_EVENTS = 500;
const MAX_LIFECYCLE_EVENTS = 200;

/** 从完整看板状态取出标量字段（见 WorkThreadBoardSummary）。 */
function summarizeBoardState(state: WorkThreadBoardState): WorkThreadBoardSummary {
  return {
    workThreadId: state.workThreadId,
    mode: state.mode,
    status: state.status,
    revision: state.revision,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
  };
}

export interface WorkThreadBoardOptions {
  core: WorkThread;
  rootDir: string;
}

export class WorkThreadBoard {
  readonly core: WorkThread;
  readonly boardsDir: string;
  private _locks = new Map<string, Promise<void>>();
  /**
   * 看板状态读缓存（mtime+size 失效，对齐宿主 readSessionIndexShared 模式）：
   * 列表类读路径（如宿主线程列表逐线程合成生命状态）会对全部线程的看板
   * 高频 getState，逐次读文件+解析的 IO 与分配成本随线程数线性放大。
   *
   * 契约：缓存值作为共享只读对象返回，调用方不得就地修改；本类内部
   * 变更路径（mutate）先 structuredClone 再改写，写后不刷缓存而是摘掉
   * 变更前的条目——它已随原子写（tmp+rename）失效，留着只会把变更前的
   * 事件体一直占在内存里；下一次读自然重读，自愈。
   *
   * 条目什么时候放、什么时候摘，受 _writeGen 约束，见那里的说明。
   */
  private _stateCache = new Map<string, { mtimeMs: number; size: number; value: WorkThreadBoardState }>();
  /**
   * 状态摘要读缓存，与 _stateCache 同一 mtime+size 失效口径，由 getSummaries
   * 使用。摘要只含标量，全部线程加起来也只有几十 KB；完整状态单份可达数 MB，
   * 只留给确实要读事件体的调用方。两份缓存的摘除统一走 _dropCached 与 _settleWrite。
   */
  private _summaryCache = new Map<string, { mtimeMs: number; size: number; value: WorkThreadBoardSummary }>();
  /**
   * 写入代际：本类对每个看板文件的改写次数，只增不减，条目永不清理（清理会让
   * 代际回退，早先记下旧值的读方就可能误判「期间没有写入」）。
   *
   * 只靠「写后摘条目」关不住并发读。文件调用上的 await 是两步：系统调用在
   * 线程池里完成，续体再回到主线程，两步之间别的操作可以插进来。读方在写盘
   * 之前读完文件、续体却排在写方续体之后执行时，会把变更前的内容重新放回缓存，
   * 而此后没有任何路径再去碰这条失效条目。
   *
   * 所以读方在读取起点（首个 await 之前）记下代际，读完放缓存之前比对，变了
   * 就不放（_storeIfUnchanged）；写方在写盘完成后的同一段同步代码里摘条目并
   * 把代际加一（_settleWrite）。两件事缺一不可：只摘不增，晚到的读方照旧放回；
   * 只增不摘，写方续体之前就已放回的条目没人摘。
   */
  private _writeGen = new Map<string, number>();

  constructor({ core, rootDir }: WorkThreadBoardOptions) {
    if (!rootDir || typeof rootDir !== 'string') {
      throw new Error('WorkThreadBoard requires a rootDir');
    }
    this.core = core;
    this.boardsDir = join(rootDir, 'boards');
  }

  // ── 内部持久化（独立看板域，与锚点 store 分离）──────────────

  private boardFilePath(workThreadId: string): string {
    return join(this.boardsDir, `${sanitizeWorkThreadFragment(workThreadId)}.board.json`);
  }

  async getBoardId(workThreadId: string): Promise<string> {
    return workThreadId;
  }

  async getState(workThreadId: string): Promise<WorkThreadBoardState | null> {
    const filePath = this.boardFilePath(workThreadId);
    const gen = this._writeGen.get(filePath);
    let fileStat: Awaited<ReturnType<typeof stat>> | null = null;
    try {
      fileStat = await stat(filePath);
    } catch {
      this._dropCached(filePath);
      return null;
    }
    const cached = this._stateCache.get(filePath);
    if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
      return cached.value;
    }
    try {
      const value = JSON.parse(
        await readFile(filePath, 'utf8'),
      ) as WorkThreadBoardState;
      this._storeIfUnchanged(filePath, gen, () => {
        this._stateCache.set(filePath, { mtimeMs: fileStat.mtimeMs, size: fileStat.size, value });
      });
      return value;
    } catch {
      this._dropCached(filePath);
      return null;
    }
  }

  /**
   * 批量读态：对每个 id 返回与 `getState` 相同的结果，但先读一次看板目录，
   * 跳过没有看板文件的线程的逐文件 stat。
   *
   * 列表类读路径（宿主线程列表对全部线程合成生命状态）会对每条线程调用
   * getState，而多数线程从未产生看板文件（惰性创建）——这些查询的结果必然
   * 是 null，却各自发起一次 stat（系统线程池 + 主线程回调），成本随线程数
   * 线性放大。惰性创建下一条线程至多创建一次看板文件，所以「文件名不在
   * 目录列表里」与「文件不存在」等价；目录列举之后才创建的极窄窗口内，
   * 结果延后到下一次读取，与读缓存 mtime/size 校验的陈旧上界同口径。
   *
   * 目录列举失败（目录不存在 / 不可读）时回退逐线程 getState，不猜。
   * 返回值含入参的全部 id（去重）。
   */
  async getStates(workThreadIds: string[]): Promise<Map<string, WorkThreadBoardState | null>> {
    const out = new Map<string, WorkThreadBoardState | null>();
    const { withBoard, withoutBoard } = await this._partitionByBoardFile(workThreadIds);
    for (const id of withoutBoard) out.set(id, null);
    await Promise.all(withBoard.map(async (id) => {
      out.set(id, await this.getState(id).catch(() => null));
    }));
    return out;
  }

  /**
   * 批量读状态摘要：入参去重、目录预筛与 null 语义都同 `getStates`，区别只有
   * 两处，都是为了让「不需要事件体」的读路径不必为事件体付内存代价：
   *
   *   - 解析出的完整状态不进 `_stateCache`，取完标量即弃。`getStates` 会把
   *     全部看板的完整状态留在读缓存里，而缓存只按文件变更失效、没有上限。
   *   - 逐个串行读取，一次只有一个看板文件处于「已读入、已解析」的状态。
   *     `getStates` 以 Promise.all 并发读取，冷启动时全部看板文件的内容与
   *     解析中间态同时驻留堆上，是一次与看板总量同量级的瞬时分配尖峰。
   *
   * 进程启动后首次调用仍要逐个解析全部看板文件（摘要缓存为空），之后按
   * mtime+size 命中，只有变更过的看板会被重新解析。
   *
   * 返回值含入参的全部 id（去重）；摘要对象是共享只读的，调用方不得就地修改。
   */
  async getSummaries(workThreadIds: string[]): Promise<Map<string, WorkThreadBoardSummary | null>> {
    const out = new Map<string, WorkThreadBoardSummary | null>();
    const { withBoard, withoutBoard } = await this._partitionByBoardFile(workThreadIds);
    for (const id of withoutBoard) out.set(id, null);
    for (const id of withBoard) {
      out.set(id, await this.readSummary(id).catch(() => null));
    }
    return out;
  }

  /**
   * 批量读路径共用的存在性预筛：先读一次看板目录，把入参（去重后）分成
   * 「目录里有看板文件」与「没有」两组。多数线程从未产生看板文件（惰性
   * 创建），后者的逐文件读取结果必然是 null。
   *
   * 惰性创建下一条线程至多创建一次看板文件，所以「文件名不在目录列表里」
    * 与「文件不存在」等价；目录列举之后才创建的极窄窗口内，结果延后到下一次
    * 读取，与读缓存 mtime/size 校验的陈旧上界同口径。目录列举失败（目录不存在
    * / 不可读）时不预筛，全部走逐文件读取，不猜。空入参不读目录。
    *
    * 目录列表读出之后，先把文件已不在列表里的缓存条目回收掉（_reclaimAbsent），
    * 与入参无关的文件也算：宿主删线程时直接删看板文件，不经本类。
    */
  private async _partitionByBoardFile(
    workThreadIds: string[],
  ): Promise<{ withBoard: string[]; withoutBoard: string[] }> {
    const ids = Array.from(new Set(workThreadIds || []));
    const withBoard: string[] = [];
    const withoutBoard: string[] = [];
    if (ids.length === 0) return { withBoard, withoutBoard };

    let present: Set<string> | null = null;
    try {
      present = new Set(await readdir(this.boardsDir));
    } catch {
      present = null;
    }
    if (present) this._reclaimAbsent(present);

    for (const id of ids) {
      if (!present || present.has(`${sanitizeWorkThreadFragment(id)}.board.json`)) {
        withBoard.push(id);
        continue;
      }
      // 与 getState 的 stat 失败分支一致：摘掉可能残留的缓存条目，避免
      // 已删除的看板在缓存里长期占位。
      this._dropCached(this.boardFilePath(id));
      withoutBoard.push(id);
    }
    return { withBoard, withoutBoard };
  }

  /**
   * 单线程读状态摘要，失效口径与 getState 相同（文件 mtime+size）。完整状态
   * 读缓存恰好新鲜时直接由它取标量；否则读文件、解析、取完标量即丢弃完整
   * 状态。stat 失败与解析失败都返回 null，并摘掉该文件的两份缓存条目。
   * 读文件之后放不放摘要条目，同 getState 受写入代际校验。
   */
  private async readSummary(workThreadId: string): Promise<WorkThreadBoardSummary | null> {
    const filePath = this.boardFilePath(workThreadId);
    const gen = this._writeGen.get(filePath);
    let fileStat: Awaited<ReturnType<typeof stat>>;
    try {
      fileStat = await stat(filePath);
    } catch {
      this._dropCached(filePath);
      return null;
    }
    const state = this._stateCache.get(filePath);
    if (state && state.mtimeMs === fileStat.mtimeMs && state.size === fileStat.size) {
      const value = summarizeBoardState(state.value);
      this._summaryCache.set(filePath, { mtimeMs: fileStat.mtimeMs, size: fileStat.size, value });
      return value;
    }
    const cached = this._summaryCache.get(filePath);
    if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
      return cached.value;
    }
    try {
      const parsed = JSON.parse(await readFile(filePath, 'utf8')) as WorkThreadBoardState;
      const value = summarizeBoardState(parsed);
      this._storeIfUnchanged(filePath, gen, () => {
        this._summaryCache.set(filePath, { mtimeMs: fileStat.mtimeMs, size: fileStat.size, value });
      });
      return value;
    } catch {
      this._dropCached(filePath);
      return null;
    }
  }

  /** 摘掉某看板文件的全部读缓存条目：完整状态与摘要一起失效。 */
  private _dropCached(filePath: string): void {
    this._stateCache.delete(filePath);
    this._summaryCache.delete(filePath);
  }

  /**
   * 本类改写看板文件之后的收尾：摘掉该文件的读缓存条目，并把写入代际加一。
   * 两件事必须在同一段同步代码里完成、中间不让出，理由见 _writeGen。
   *
   * 摘条目本身也是内存契约的一部分：mutate / ensureInit 开头的读取刚把变更前的
   * 完整状态（含事件体）放进去，文件一写它就已失效，留着只占内存——每个有过
   * 运行时事件的线程都会因此在进程里常驻一份。下一次读照旧重读，成本不变
   * （失效条目本来也命中不了）。
   */
  private _settleWrite(filePath: string): void {
    this._dropCached(filePath);
    this._writeGen.set(filePath, (this._writeGen.get(filePath) ?? 0) + 1);
  }

  /**
   * 读完文件之后放缓存之前的校验：读取期间本类没有改写过这个文件（代际没变）
   * 才执行 `store`。比对与 `store` 之间不让出。
   * `gen` 是读取起点记下的代际（见 _writeGen）。
   */
  private _storeIfUnchanged(filePath: string, gen: number | undefined, store: () => void): void {
    if (this._writeGen.get(filePath) === gen) store();
  }

  /**
   * 回收文件已不在看板目录里的缓存条目。宿主会绕过本类直接删看板文件或把它
   * 移走（线程删除、身份退役），此后没有任何读路径再去碰这些文件的条目。
   * 在批量读取拿到目录列表之后调用。摘条目只会让下一次读取重读文件，不会
   * 读错；列表里没有、缓存里有的文件，要么已被移走，要么是列表读出之后才
   * 创建的（那时它还没有条目）。
   */
  private _reclaimAbsent(present: Set<string>): void {
    for (const cache of [this._stateCache, this._summaryCache]) {
      for (const filePath of cache.keys()) {
        if (!present.has(basename(filePath))) cache.delete(filePath);
      }
    }
  }

  /**
   * 带完整性信号的看板读态（ADR-0047 阶段 2）：区分 ok / missing（无状态
   * 文件——惰性创建下是普通线程的合法态）/ corrupt（文件存在但解析失败）。
   *
   * getState 把后两者都吞成 null，宿主因此无法区分「没有证据」与「证据
   * 坏了」——消费分类只能一律按缺失处理。本方法补齐结构化信号：
   *   - ok：证据可用（state 同 getState 的缓存契约）；
   *   - missing：无文件（含 stat 失败的其它 IO 错误，主场景是未创建）；
   *   - corrupt：文件存在但 JSON 解析失败（携带错误说明）。corrupt 文件
   *     不会被本类自动修复或删除——修复是丢失证据的决定，走显式
   *     quarantineBoard 运维动作保留证物。
   */
  async readStateDetailed(workThreadId: string): Promise<
    | { integrity: 'ok'; state: WorkThreadBoardState }
    | { integrity: 'missing' }
    | { integrity: 'corrupt'; error: string }
  > {
    const filePath = this.boardFilePath(workThreadId);
    const gen = this._writeGen.get(filePath);
    let fileStat: Awaited<ReturnType<typeof stat>>;
    try {
      fileStat = await stat(filePath);
    } catch {
      this._dropCached(filePath);
      return { integrity: 'missing' };
    }
    const cached = this._stateCache.get(filePath);
    if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
      return { integrity: 'ok', state: cached.value };
    }
    try {
      const state = JSON.parse(await readFile(filePath, 'utf8')) as WorkThreadBoardState;
      this._storeIfUnchanged(filePath, gen, () => {
        this._stateCache.set(filePath, { mtimeMs: fileStat.mtimeMs, size: fileStat.size, value: state });
      });
      return { integrity: 'ok', state };
    } catch (error) {
      this._dropCached(filePath);
      return { integrity: 'corrupt', error: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * 损坏看板的运维隔离（ADR-0047 阶段 2）：把 corrupt 状态文件改名为
   * `<name>.corrupt-<timestamp>.json` 保留证物，随后看板按 missing 语义
   * 惰性重建。隔离是显式的证据放弃动作——重建后的空窗口意味着历史事件
   * 不可恢复，退役棒指令的消费分类将以 evidence_missing 进 unresolved。
   *
   * 与 mutate 同 _locks 串行链，隔离期间不会与状态写入交错。幂等：文件
   * 已缺失时返回 missing（无需隔离）；ok 时返回 intact（不应隔离）。
   */
  async quarantineBoard(workThreadId: string): Promise<{
    quarantined: boolean;
    outcome: 'quarantined' | 'missing' | 'intact';
    quarantinePath?: string;
  }> {
    return this._withBoardLock(workThreadId, async () => {
      const detailed = await this.readStateDetailed(workThreadId);
      if (detailed.integrity === 'ok') return { quarantined: false, outcome: 'intact' };
      if (detailed.integrity === 'missing') return { quarantined: false, outcome: 'missing' };

      const source = this.boardFilePath(workThreadId);
      const quarantinePath = `${source}.corrupt-${Date.now()}.json`;
      this._dropCached(source);
      await rename(source, quarantinePath);
      // 文件从此不在原路径上，并发读方可能还拿着它读到的旧内容：按写盘收尾。
      this._settleWrite(source);
      return { quarantined: true, outcome: 'quarantined', quarantinePath };
    });
  }

  /**
   * 原子写看板文件：先写临时文件再改名替换（对齐 FileSessionStore 模式，兼容
   * Windows EPERM / EXDEV）。只用于看板文件，本类改写看板文件的路径都经这里。
   *
   * 每次写尝试结束都调用 _settleWrite（摘条目、推进写入代际），成败都调：失败
   * 时文件也可能已经被动过（EPERM 分支先删后改名）。多收尾一次的代价只是并发
   * 读方少缓存一次。
   */
  private async atomicWriteJson(filePath: string, data: unknown): Promise<void> {
    const tmpPath = `${filePath}.tmp`;
    await writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    try {
      await rename(tmpPath, filePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EPERM' || code === 'EACCES') {
        await unlink(filePath).catch(() => {});
        await rename(tmpPath, filePath);
      } else if (code === 'EXDEV') {
        await copyFile(tmpPath, filePath);
        await unlink(tmpPath).catch(() => {});
      } else {
        throw err;
      }
    } finally {
      this._settleWrite(filePath);
    }
  }

  /**
   * 按线程串行化改看板的操作：同一链上的操作一个做完下一个才开始，前一个抛错
   * 不阻塞后面的。本类所有会改看板文件的路径（写盘、创建、隔离）都必须在链上：
   * 两个调用方各写各的，会共用同一个临时文件而互相拆台，后写的还会盖掉先写的。
   */
  private async _withBoardLock<T>(workThreadId: string, operation: () => Promise<T>): Promise<T> {
    const prev = this._locks.get(workThreadId) || Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => (release = r));
    this._locks.set(workThreadId, next);
    await prev.catch(() => {});
    try {
      return await operation();
    } finally {
      release();
      if (this._locks.get(workThreadId) === next) this._locks.delete(workThreadId);
    }
  }

  /**
   * 取看板状态，没有就创建初始看板。创建那一步在按线程的串行链上：两个调用方
   * 同时发现「还没有看板」时（如 resume 与一次运行时事件），后进的那个等前者
   * 建完再重新读取，读到就返回，不会再建一次。
   */
  private async ensureInit(workThreadId: string, mode: WorkThreadBoardMode): Promise<WorkThreadBoardState> {
    const existing = await this.getState(workThreadId);
    if (existing) return existing;
    return this._withBoardLock(workThreadId, () => this._createInitialState(workThreadId, mode));
  }

  /** 调用方已持有该线程的串行链（ensureInit 或 mutate）。 */
  private async _createInitialState(
    workThreadId: string,
    mode: WorkThreadBoardMode,
  ): Promise<WorkThreadBoardState> {
    const existing = await this.getState(workThreadId);
    if (existing) return existing;
    await mkdir(this.boardsDir, { recursive: true });
    const now = Date.now();
    const initial: WorkThreadBoardState = {
      workThreadId,
      mode,
      status: 'idle',
      executionEvents: [],
      executionEventBaseOffset: 0,
      lifecycleEvents: [],
      lastLifecycleEvent: null,
      revision: 1,
      createdAt: now,
      updatedAt: now,
    };
    await this.atomicWriteJson(this.boardFilePath(workThreadId), initial);
    return initial;
  }

  private async mutate(
    workThreadId: string,
    mutFn: (state: WorkThreadBoardState) => WorkThreadBoardState,
    mode: WorkThreadBoardMode = 'interactive',
  ): Promise<{ state: WorkThreadBoardState; changed: boolean }> {
    return this._withBoardLock(workThreadId, async () => {
      const loaded = (await this.getState(workThreadId)) || (await this._createInitialState(workThreadId, mode));
      // getState 命中读缓存时返回共享只读对象；变更路径先深拷贝，保证
      // mutFn 的就地改写永不污染缓存（含写盘失败的中途态）。
      const state = structuredClone(loaded);
      const before = JSON.stringify(state);
      const proposed = mutFn(state);
      if (!proposed) return { state, changed: false };
      const after = JSON.stringify(proposed);
      if (after === before) {
        return { state, changed: false };
      }
      const nextState: WorkThreadBoardState = {
        ...proposed,
        revision: (Number(state.revision) || 0) + 1,
        updatedAt: Date.now(),
      };
      await this.atomicWriteJson(this.boardFilePath(workThreadId), nextState);
      return { state: nextState, changed: true };
    });
  }

  private pushLifecycle(state: WorkThreadBoardState, event: WorkThreadBoardLifecycleEvent): void {
    state.lifecycleEvents = Array.isArray(state.lifecycleEvents) ? state.lifecycleEvents : [];
    state.lifecycleEvents.push(event);
    if (state.lifecycleEvents.length > MAX_LIFECYCLE_EVENTS) {
      state.lifecycleEvents.splice(0, state.lifecycleEvents.length - MAX_LIFECYCLE_EVENTS);
    }
    state.lastLifecycleEvent = event;
  }

  private canTransition(from: WorkThreadBoardStatus, to: WorkThreadBoardStatus): boolean {
    return from === to || BOARD_TRANSITIONS[from]?.has(to) === true;
  }

  // ── 查询 ─────────────────────────────────────────────────────────

  /**
   * 读取看板 executionEvents，支持 cursor 切片。
   *
   * cursor 是绝对游标（baseOffset + 窗口长度，ticket 017）：跨裁剪点单调递增，
   * 长期增量消费者（轮询 after=cursor）不丢事件。`after` 落后于窗口起点时
   * clamp 到窗口起点从头返回当前可用窗口——旧数据已裁掉不可恢复，但绝不以
   * 空数组静默丢读；消费者可用 eventId 去重。
   * @returns {{events, cursor}}
   */
  async getExecutionEvents(
    workThreadId: string,
    opts: { after?: number } = {},
  ): Promise<{ events: Record<string, unknown>[]; cursor: number }> {
    const state = await this.getState(workThreadId);
    if (!state) return { events: [], cursor: 0 };
    const events = Array.isArray(state.executionEvents) ? state.executionEvents : [];
    const baseOffset = Math.max(0, Number(state.executionEventBaseOffset) || 0);
    const after = Math.max(0, Number(opts.after) || 0);
    const from = after < baseOffset ? 0 : after - baseOffset;
    return {
      events: events.slice(from).map((entry) => entry.event),
      cursor: baseOffset + events.length,
    };
  }

  // ── 事件翻译（执行调度状态机）─────────────────────────────────

  /**
   * 把一个 codex (`turn.*` / `item.*`) 运行时事件应用到看板层。
   *
   * 通过 core.findThreadByHeadSession 定位 workThreadId（只读锚点定位），
   * 只在看板域写状态与 executionEvents；closed 线程拒绝迟到观测事件。
   *
   * 事件翻译只产生 running / idle / failed 三个目标态，永不产生 waiting_input
   * （该状态由宿主经 setStatus 显式播种，见 BOARD_TRANSITIONS 注释）。
   *
   * @returns {{applied: boolean, reason?: string, thread?: WorkThreadBoardState}}
   */
  async recordRuntimeEvent(opts: {
    agentId: string;
    sessionId: string;
    runtimeInstanceId?: string | null;
    event: Record<string, unknown>;
  }): Promise<{ applied: boolean; reason?: string; state?: WorkThreadBoardState }> {
    const { agentId, sessionId, runtimeInstanceId = null, event } = opts;

    const anchor = await this.core.findThreadByHeadSession(agentId, sessionId);
    if (!anchor) return { applied: false, reason: 'no_thread_for_session' };
    // closed 线程不再接受任何 runtime 事件（含 item.*），迟到的观测事件显式忽略。
    if (this.core.isTerminal(anchor)) return { applied: false, reason: 'thread_closed' };

    const type = typeof event?.type === 'string' ? event.type.trim() : '';
    if (!type) return { applied: false, reason: 'invalid_event' };

    const workThreadId = anchor.threadId;
    const details = {
      sessionId: typeof sessionId === 'string' ? sessionId.trim() : '',
      runtimeInstanceId:
        typeof runtimeInstanceId === 'string' && runtimeInstanceId.trim()
          ? runtimeInstanceId.trim()
          : null,
      turn: Number.isInteger(event?.turn) ? event.turn : null,
    };

    const eventId =
      (typeof event?.eventId === 'string' && event.eventId.trim()) ||
      `${details.runtimeInstanceId || 'runtime'}:${type}:${details.turn ?? 'none'}:${
        (event?.item as { id?: unknown })?.id || Date.now()
      }`;

    const appendExecutionEvent = async (threadId: string): Promise<WorkThreadBoardState> => {
      const { state } = await this.mutate(threadId, (draft) => {
        draft.executionEvents = Array.isArray(draft.executionEvents) ? draft.executionEvents : [];
        if (draft.executionEvents.some((entry) => entry.eventId === eventId)) return draft;
        draft.executionEvents.push({
          eventId,
          receivedAt: Date.now(),
          sessionId: details.sessionId,
          runtimeInstanceId: details.runtimeInstanceId,
          event: { ...event },
        });
        if (draft.executionEvents.length > MAX_EXECUTION_EVENTS) {
          const removed = draft.executionEvents.length - MAX_EXECUTION_EVENTS;
          draft.executionEvents.splice(0, removed);
          draft.executionEventBaseOffset = Math.max(0, Number(draft.executionEventBaseOffset) || 0) + removed;
        }
        return draft;
      });
      return state;
    };

    const transition = async (
      threadId: string,
      status: WorkThreadBoardStatus,
      eventType: string,
      extra: Record<string, unknown> = {},
    ): Promise<WorkThreadBoardState> => {
      const { state } = await this.mutate(threadId, (draft) => {
        if (draft.status === 'closed') return draft;
        if (!this.canTransition(draft.status, status)) {
          throw Object.assign(
            new Error(`Invalid board transition: ${draft.status} -> ${status}`),
            { code: 'invalid_board_transition', status: 409 },
          );
        }
        draft.status = status;
        this.pushLifecycle(draft, { type: eventType, status, at: Date.now(), ...details, ...extra });
        return draft;
      });
      return state;
    };

    if (type === 'item.started' || type === 'item.completed') {
      return { applied: true, state: await appendExecutionEvent(workThreadId) };
    }
    if (type === 'turn.started') {
      await transition(workThreadId, 'running', type);
      return { applied: true, state: await appendExecutionEvent(workThreadId) };
    }
    if (type === 'turn.completed') {
      await transition(workThreadId, 'idle', type, { usage: event.usage || null });
      return { applied: true, state: await appendExecutionEvent(workThreadId) };
    }
    if (type === 'turn.cancelled') {
      // 中断即结果（ADR-0005）：用户/宿主中断不是失败，回合收尾回空闲。
      await transition(workThreadId, 'idle', type);
      return { applied: true, state: await appendExecutionEvent(workThreadId) };
    }
    if (type === 'turn.failed') {
      await transition(workThreadId, 'failed', type, { error: event.error || null });
      return { applied: true, state: await appendExecutionEvent(workThreadId) };
    }
    return { applied: false, reason: 'unsupported_event' };
  }

  // ── resume / mode ──────────────────────────────────────────────

  /**
   * 从 failed / waiting_input 恢复执行（看板状态 running）。
   * 看板永不反写锚点状态——恢复只改看板状态，锚点交接意图由宿主另行收拾。
   */
  async resume(workThreadId: string, opts: { source?: string } = {}): Promise<WorkThreadBoardState> {
    const state = (await this.getState(workThreadId)) || (await this.ensureInit(workThreadId, 'interactive'));
    if (state.status === 'closed') {
      throw Object.assign(new Error(`WorkThreadBoard "${workThreadId}" is closed`), {
        code: 'thread_closed',
        status: 409,
      });
    }
    if (state.status !== 'failed' && state.status !== 'waiting_input') {
      throw Object.assign(new Error(`WorkThreadBoard "${workThreadId}" cannot be resumed from ${state.status}`), {
        code: 'board_not_resumable',
        status: 409,
      });
    }
    const { state: next } = await this.mutate(workThreadId, (draft) => {
      draft.status = 'running';
      this.pushLifecycle(draft, {
        type: 'resumed',
        status: 'running',
        at: Date.now(),
        source: typeof opts.source === 'string' ? opts.source.trim() : 'api',
      });
      return draft;
    });
    return next;
  }

  async setMode(workThreadId: string, mode: WorkThreadBoardMode): Promise<WorkThreadBoardState> {
    if (!BOARD_MODES.has(mode)) {
      throw Object.assign(new Error(`Invalid board mode: ${mode}`), {
        code: 'invalid_board_mode',
        status: 400,
      });
    }
    const { state } = await this.mutate(workThreadId, (draft) => {
      if (draft.mode === mode) return draft;
      draft.mode = mode;
      return draft;
    });
    return state;
  }

  /**
   * 手动播种看板状态（宿主用于 `waiting_input` 等无事件源的场景——例如前端在
   * 等待人工输入时显式置位）。仅改看板域，不反写锚点状态。
   */
  async setStatus(workThreadId: string, status: WorkThreadBoardStatus): Promise<WorkThreadBoardState> {
    if (!BOARD_STATUSES.has(status)) {
      throw Object.assign(new Error(`Invalid board status: ${status}`), {
        code: 'invalid_board_status',
        status: 400,
      });
    }
    const { state } = await this.mutate(workThreadId, (draft) => {
      if (draft.status === status) return draft;
      draft.status = status;
      this.pushLifecycle(draft, { type: 'status_seeded', status, at: Date.now() });
      return draft;
    });
    return state;
  }

  /**
   * 把看板置为终态（锚点已关闭）。与核心 terminal 判定对应的看板终态。
   */
  async closeBoard(workThreadId: string, opts: { reason?: string } = {}): Promise<WorkThreadBoardState> {
    const { state } = await this.mutate(workThreadId, (draft) => {
      if (draft.status === 'closed') return draft;
      draft.status = 'closed';
      this.pushLifecycle(draft, {
        type: 'board_closed',
        status: 'closed',
        at: Date.now(),
        reason: typeof opts.reason === 'string' ? opts.reason.trim() : 'closed',
      });
      return draft;
    });
    return state;
  }

  /**
   * Reopen a board after a host-level archive is cancelled.
   *
   * `closed` is terminal for runtime events, so reopening is intentionally
   * separate from `resume`: resume handles failed/waiting_input, while this
   * operation restores an archived board to an idle, not-running state.
   */
  async reopenBoard(workThreadId: string, opts: { source?: string } = {}): Promise<WorkThreadBoardState> {
    const state = await this.getState(workThreadId);
    if (!state) {
      return this.ensureInit(workThreadId, 'autonomous');
    }
    if (state.status !== 'closed') return state;
    const { state: next } = await this.mutate(workThreadId, (draft) => {
      draft.status = 'idle';
      this.pushLifecycle(draft, {
        type: 'board_reopened',
        status: 'idle',
        at: Date.now(),
        source: typeof opts.source === 'string' ? opts.source.trim() : 'api',
      });
      return draft;
    });
    return next;
  }

  /** 状态机转换矩阵（公开，供测试与宿主校验）。 */
  getTransitionMatrix(): Record<WorkThreadBoardStatus, WorkThreadBoardStatus[]> {
    const out = {} as Record<WorkThreadBoardStatus, WorkThreadBoardStatus[]>;
    for (const s of Object.keys(BOARD_STATUSES) as WorkThreadBoardStatus[]) {
      out[s] = [...BOARD_TRANSITIONS[s]];
    }
    return out;
  }
}
