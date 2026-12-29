/**
 * 上下文管理器
 * 管理消息数组，提供简单的操作方法
 *
 * 内核化能力：
 * - 消息元数据包装（EnrichedMessage）
 * - 内容解析和索引
 * - 查询接口
 */

import type {
  Message,
  JsonValue,
  ToolCall,
  LLMResponse,
  EnrichedMessage,
  MessageMeta,
  MessageTag,
  ParsedContent,
  ImageInput,
  MessageExecutionMeta,
  InputReceiptIdentity,
  ToolTerminationReason,
} from './types.js';
import { cloneMessages, toReplayableMessage, type ReplayableMessage } from './message.js';
import { ContextQuery } from './context-query.js';
import { emitAssistantResponseEvents, emitToolResultEvents } from './session-events.js';

/**
 * 深拷贝 enriched 消息（tags/parsed 独立副本）。
 */
function cloneEnrichedMessages(messages: EnrichedMessage[]): EnrichedMessage[] {
  return messages.map(message => ({
    ...message,
    tags: [...message.tags],
    parsed: { ...message.parsed },
  }));
}

/**
 * 深拷贝 tombstone 条目。
 */
function cloneTombstone(entry: ContextTombstoneEntry): ContextTombstoneEntry {
  return {
    id: entry.id,
    boundary: { ...entry.boundary },
    removedMessageCount: entry.removedMessageCount,
    truncatedAt: entry.truncatedAt,
    removedMessages: cloneMessages(entry.removedMessages),
    removedEnrichedMessages: cloneEnrichedMessages(entry.removedEnrichedMessages),
  };
}

/**
 * 工具执行结果（用于 addToolMessage）
 */
export interface ToolExecResult {
  success: boolean;
  result: string | Record<string, any>;
  error?: string;
  /**
   * 终止标注（ticket 023 / ADR-0005）：工具被超时/用户打断终止但仍在 settle
   * 窗口内收尾时，结果以 success: true 返回并携带此字段。
   * reason: 'timeout'（框架统一超时）| 'user'（外部用户中断）。
   */
  interrupted?: { reason: ToolTerminationReason };
  /** 工具返回的图片（注入到 tool 消息，视觉模式下传给 LLM） */
  images?: ImageInput[];
  /** 前端展示数据（不注入 LLM，仅 tool 消息） */
  display?: unknown;
  /**
   * 实际生效的调用（ADR-0023）。框架内部字段，不供工具手工填写：
   * 执行器仅从 withRewrite(...) 的标记结果中取出并填入，由校验链确认后
   * 应用到 assistant 历史。id 必须与原调用一致（wire 层配对不变），
   * name/arguments 为生效值。校验失败（工具未声明 rewritable、id 不符、
   * 目标工具未注册）则剥离本字段，历史按原始调用写入。
   */
  effectiveCall?: ToolCall;
}

/**
 * 上下文快照类型 - 用于序列化
 */
export interface ContextSnapshot {
  version: number;
  messages: Message[];
  enrichedMessages?: EnrichedMessage[];
  sequence?: number;
  generation?: number;
  /** 截断归档（tombstone）。旧快照可能没有该字段，加载时视为空归档。 */
  tombstones?: ContextTombstoneEntry[];
}

/**
 * Context 边界快照 — 用于增量 rollback。
 *
 * 记录某个时间点两个数组的长度、sequence 和 generation，
 * 截断时只需按长度切片即可恢复到该边界。
 *
 * generation 用于防止 ABA 问题：如果 Context 经历了
 * clear/apply/restore 等非追加 mutation，generation 会递增，
 * 旧 boundary 会被拒绝。
 */
export interface ContextBoundaryV2 {
  messagesLength: number;
  enrichedMessagesLength: number;
  sequence: number;
  generation: number;
}

/**
 * Tombstone 摘要 — 轻量元数据，不含消息内容。
 */
export interface ContextTombstoneSummary {
  /** 单调递增的 tombstone ID（同一 Context 实例内唯一） */
  id: number;
  /** 截断恢复到的边界 */
  boundary: ContextBoundaryV2;
  /** 被截断的消息条数 */
  removedMessageCount: number;
  /** 截断发生时间（ISO 字符串） */
  truncatedAt: string;
}

/**
 * Tombstone 完整条目 — 含被截断的消息内容。
 *
 * rollback 截断不再物理丢失内容：被截尾部进入 tombstone 归档，
 * 可查询（listTombstones / getTombstone），在 Context 仍处于该边界时
 * 可完整恢复（restoreTombstone）。
 */
export interface ContextTombstoneEntry extends ContextTombstoneSummary {
  removedMessages: Message[];
  removedEnrichedMessages: EnrichedMessage[];
}

/**
 * 为 Feature 提供带来源绑定的 Context 视图。所有消息入口都由框架盖戳，
 * 调用方传入的 source 不参与归属判定。
 */
export function withMessageSource(context: Context, source: string): Context {
  const owner = source.trim();
  let view: Context;
  view = new Proxy(context, {
    get(target, property) {
      if (property === 'add') return (message: Message) => { target.add({ ...message, source: owner }); return view; };
      if (property === 'addAll') return (messages: Message[]) => { for (const message of messages) target.add({ ...message, source: owner }); return view; };
      if (property === 'replayMessage') return (message: ReplayableMessage, turn: number) => target.replayMessage({ ...message, source: owner }, turn);
      if (property === 'addAssistantMessage') return (response: LLMResponse, turn: number, timestamp?: number) => target.addAssistantMessage({ ...response, source: owner }, turn, timestamp);
      if (property === 'addSystemMessage') return (content: string, turn: number, _source?: string, tag?: JsonValue, timestamp?: number) => target.addSystemMessage(content, turn, owner, tag, timestamp);
      if (property === 'addUserMessage') return (content: string, turn: number, images?: ImageInput[], timestamp?: number, _source?: string, tag?: JsonValue, inputReceipt?: InputReceiptIdentity) => target.addUserMessage(content, turn, images, timestamp, owner, tag, inputReceipt);
      if (property === 'addSerializedToolMessage') return (id: string, content: string, turn: number, images?: ImageInput[], display?: unknown, timestamp?: number) => target.addSerializedToolMessage(id, content, turn, images, display, timestamp, owner);
      if (property === 'addToolMessage') return (call: ToolCall, result: ToolExecResult, turn: number) => target.addToolMessage(call, result, turn, owner);
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return view;
}

export class Context {
  // ========== 字段 ==========

  private messages: Message[] = [];

  // 新增字段：内核化能力
  private enrichedMessages: EnrichedMessage[] = [];
  private indexes = new Map<string, Set<string>>();
  private sequence: number = 0;

  /**
   * Lineage generation，用于检测非追加 mutation。
   *
   * - 纯追加 typed message（addUserMessage 等）：不变
   * - rollback 的合法截断（truncateToBoundary）：不变
   * - clear / apply：递增
   * - restore：使用 snapshot 携带的 generation，否则递增
   */
  private generation: number = 0;

  /**
   * 截断归档（tombstone）。append-only：clear/apply/restore 不清空，
   * 只有 restore(snapshot) 采用快照携带的归档。
   */
  private tombstones: ContextTombstoneEntry[] = [];
  private tombstoneSeq: number = 0;

  /**
   * 添加一条消息
   */
  add(message: Message): this {
    // enriched 侧同步落一条（时间锚 = 注入时刻）：add 是 feature 注入的公共
    // API，只写 messages 会造成 enrichedMessages 失配，getTimestamps() 的
    // 索引投影随之错位（增量推送的时间元表整体漂移为 null）。
    this.addMessage(message, {
      turn: message.turn ?? 0,
      source: message.source,
      tag: message.tag,
    });
    this.messages.push({ ...message });
    return this;
  }

  /**
   * 重放一条已经存在的历史消息。消息内容与展示数据原样保留；只在新
   * Context 中重新分配消息 ID、序号和索引，不产生新的执行事件。
   */
  replayMessage(history: ReplayableMessage, turn: number): void {
    const { timestamp, ...payload } = toReplayableMessage(history);
    const message = {
      ...payload,
      content: typeof payload.content === 'string' ? payload.content : '',
      turn,
    } as Message; // 兼容旧交接包中已序列化的工具参数，不在重放时改写。
    this.addMessage(message, { turn, timestamp, source: message.source, tag: message.tag });
    this.messages.push(message);
  }

  /**
   * 添加多条消息
   */
  addAll(messages: Message[]): this {
    for (const m of messages) {
      this.add(m);
    }
    return this;
  }

  /**
   * 获取所有消息的副本
   */
  getAll(): Message[] {
    return cloneMessages(this.messages);
  }

  /**
   * getAll() 的平行时间投影：逐条返回消息的发生时刻（毫秒）。
   *
   * 消息本身（wire 格式）不携带时间；enriched 侧的 timestamp 是唯一权威。
   * enriched 缺位的条目（理论上仅出现在结构失配的旧快照）返回 null，
   * 消费方（调试推送层）按"无时间锚"降级处理。
   */
  getTimestamps(): (number | null)[] {
    return this.messages.map((_, index) => this.enrichedMessages[index]?.timestamp ?? null);
  }

  /**
   * 获取消息数量
   */
  get length(): number {
    return this.messages.length;
  }

  /**
   * 获取当前 Context lineage generation。
   * 供调试传输层校验消息增量基线，不改变 Context 的 mutation 语义。
   */
  getGeneration(): number {
    return this.generation;
  }

  /**
   * 获取最后一条消息
   */
  getLast(): Message | undefined {
    return this.messages[this.messages.length - 1];
  }

  /**
   * 清空消息
   */
  clear(): void {
    this.messages = [];
    this.generation++;
  }

  /**
   * 应用中间件处理消息
   *
   * middleware 结果同时应用到 messages 与 enrichedMessages：与原消息对象
   * 引用一致的幸存消息保留其 enriched 条目（id/timestamp/sequence 等元数据
   * 不变），middleware 新增的消息按当前 sequence 全新丰富化。两数组对齐后
   * 重建查询索引。
   */
  apply(middleware: (messages: Message[]) => Message[]): this {
    const prevEnriched = this.enrichedMessages;
    // 引用对齐仅在两数组等长时有效（全部类型化写入路径均保持逐条对齐；
    // legacy add() 不写 enriched，此时放弃对齐、全部重新丰富化）
    const aligned = this.messages.length === prevEnriched.length;
    const prevByRef = new Map<Message, EnrichedMessage>();
    if (aligned) {
      this.messages.forEach((m, i) => prevByRef.set(m, prevEnriched[i]));
    }

    const newMessages = middleware(this.messages);
    const reused = new Set<EnrichedMessage>();
    const newEnriched = newMessages.map(m => {
      const prev = aligned ? prevByRef.get(m) : undefined;
      if (prev && !reused.has(prev)) {
        reused.add(prev);
        return prev;
      }
      return this.enrich(m, { turn: m.turn ?? 0 });
    });

    this.messages = newMessages;
    this.enrichedMessages = newEnriched;
    this.rebuildIndexes();
    this.generation++;
    return this;
  }

  /**
   * 按 id 定位 assistant 消息中的 toolCall 并替换为 effective（ADR-0023）。
   *
   * 实现纪律：
   * - 以新 toolCalls 数组 + 新 ToolCall 对象替换，不原地修改已共享的数组与
   *   对象——已推送的 DebugHub 快照与已发射的会话事件持有原引用，不受影响；
   * - messages 与 enrichedMessages 两侧同步替换，parsed.toolCalls 与工具名
   *   索引随之重建；
   * - 长度与 sequence 不变，generation 不递增：改写后的历史是唯一真相
   *   （ADR-0023 决策 6），增量 rollback 的 boundary（长度/sequence/generation）
   *   在改写前后保持有效。
   *
   * @returns 是否命中。未命中 = 不存在含该 id 的 assistant toolCall，
   *          历史保持不变，由调用方记日志放弃改写。
   */
  rewriteToolCall(effective: ToolCall): boolean {
    let hit = false;

    this.messages = this.messages.map(m => {
      if (m.role !== 'assistant' || !m.toolCalls) return m;
      const idx = m.toolCalls.findIndex(c => c.id === effective.id);
      if (idx === -1) return m;
      hit = true;
      const toolCalls = [...m.toolCalls];
      toolCalls[idx] = { ...effective };
      return { ...m, toolCalls };
    });

    if (!hit) return false;

    this.enrichedMessages = this.enrichedMessages.map(m => {
      if (m.role !== 'assistant' || !m.toolCalls) return m;
      const idx = m.toolCalls.findIndex(c => c.id === effective.id);
      if (idx === -1) return m;
      const toolCalls = [...m.toolCalls];
      toolCalls[idx] = { ...effective };
      return { ...m, toolCalls, parsed: { ...m.parsed, toolCalls: toolCalls.map(c => c.name) } };
    });

    this.rebuildIndexes();
    return true;
  }

  /**
   * 过滤消息
   */
  filter(predicate: (msg: Message) => boolean): Message[] {
    return this.messages.filter(predicate);
  }

  /**
   * 切片
   */
  slice(start?: number, end?: number): Message[] {
    return this.messages.slice(start, end);
  }

  /**
   * 序列化为快照
   */
  toJSON(): ContextSnapshot {
    return {
      version: 2,
      messages: cloneMessages(this.messages),
      enrichedMessages: cloneEnrichedMessages(this.enrichedMessages),
      sequence: this.sequence,
      generation: this.generation,
      tombstones: this.tombstones.map(cloneTombstone),
    };
  }

  /**
   * 从快照恢复
   */
  static fromJSON(snapshot: ContextSnapshot): Context {
    const ctx = new Context();
    ctx.restore(snapshot);
    return ctx;
  }

  /**
   * 用快照原地恢复当前 Context
   */
  restore(snapshot: ContextSnapshot): this {
    this.messages = cloneMessages(snapshot.messages);
    this.enrichedMessages = snapshot.enrichedMessages
      ? cloneEnrichedMessages(snapshot.enrichedMessages)
      : [];
    // 消息身份契约：sequence 是本 Context 内单调的身份分配器。
    // 先按已保留 enriched 的最大序号与快照分配器确定起点，再补建缺位：
    // - 不能沿用旧 Context 的 sequence（会把已存在序号重新分配给新消息）；
    // - 不能先补建再无条件用 snapshot.sequence 覆盖（会回退分配器，导致后续
    //   追加与补建条目序号冲突）。
    let maxExistingSequence = -1;
    for (const enriched of this.enrichedMessages) {
      if (
        typeof enriched.sequence === 'number'
        && Number.isFinite(enriched.sequence)
        && enriched.sequence > maxExistingSequence
      ) {
        maxExistingSequence = enriched.sequence;
      }
    }
    const snapshotSequence =
      typeof snapshot.sequence === 'number' && Number.isFinite(snapshot.sequence)
        ? snapshot.sequence
        : null;
    this.sequence =
      snapshotSequence === null
        ? Math.max(this.enrichedMessages.length, maxExistingSequence + 1)
        : Math.max(snapshotSequence, maxExistingSequence + 1);
    // 结构失配的存量快照（旧版本写入路径不落 enriched）：缺位按对应
    // messages 补建对齐，时间锚不可知（null，消费方按"无时间锚"降级）。
    // 不对齐会让后续追加消息的 enriched 索引持续错位。
    if (this.enrichedMessages.length < this.messages.length) {
      for (let i = this.enrichedMessages.length; i < this.messages.length; i++) {
        const m = this.messages[i];
        const enriched = this.enrich(m, { turn: m.turn ?? 0 });
        enriched.timestamp = null;
        this.enrichedMessages.push(enriched);
        this.updateIndexes(enriched);
      }
    }
    this.generation = snapshot.generation ?? this.generation + 1;
    this.tombstones = snapshot.tombstones
      ? snapshot.tombstones.map(cloneTombstone)
      : [];
    this.tombstoneSeq = this.tombstones.reduce((max, t) => Math.max(max, t.id), 0);
    this.rebuildIndexes();
    return this;
  }

  /**
   * 序列化为 JSON 字符串
   */
  serialize(): string {
    return JSON.stringify(this.toJSON());
  }

  /**
   * 从 JSON 字符串反序列化
   */
  static deserialize(json: string): Context {
    return Context.fromJSON(JSON.parse(json));
  }

  // ========== 内核化能力：消息包装 ==========

  /**
   * 统一消息入口（内部方法）
   */
  private addMessage(msg: Message, meta: MessageMeta): void {
    const enriched = this.enrich(msg, meta);
    this.enrichedMessages.push(enriched);
    this.updateIndexes(enriched);
  }

  /**
   * 添加用户消息
   */
  addUserMessage(content: string, turn: number, images?: ImageInput[], timestamp?: number, source?: string, tag?: JsonValue, inputReceipt?: InputReceiptIdentity): void {
    this.addMessage(
      { role: 'user', content, turn, images, ...(source ? { source } : {}), ...(tag !== undefined ? { tag } : {}), ...(inputReceipt ? { inputReceipt } : {}) },
      { turn, source, ...(tag !== undefined ? { tag } : {}), ...(typeof timestamp === 'number' ? { timestamp } : {}) }
    );
    // 同步到 messages 数组（保持向后兼容）
    this.messages.push({ role: 'user', content, turn, images, ...(source ? { source } : {}), ...(tag !== undefined ? { tag } : {}), ...(inputReceipt ? { inputReceipt } : {}) });
  }

  /**
   * 添加助手响应
   *
   * 框架合成消息（错误/截断说明）可通过 execution 字段附带执行终态元数据。
   */
  addAssistantMessage(response: LLMResponse & { execution?: MessageExecutionMeta }, turn: number, timestamp?: number): void {
    // 会话事件流：reasoning / agent_message / tool_call started
    emitAssistantResponseEvents(response, turn);

    // 从 LLM 响应中提取用量信息，盖戳到 assistant 消息上
    const usage = response.usage
      ? {
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
        ...(response.usage.reasoningTokens ? { reasoningTokens: response.usage.reasoningTokens } : {}),
      }
      : undefined;
    // 请求计时原样盖戳（适配器记录的三个时刻 + react-loop 盖的重试次数）
    const timing = response.timing ? { ...response.timing } : undefined;
    // 框架盖戳的执行终态元数据（错误/截断消息）原样透传到消息上
    const { execution } = response;

    this.addMessage(
      {
        role: 'assistant',
        content: response.content,
        turn,
        toolCalls: response.toolCalls,
        reasoning: response.reasoning,
        thinkingBlocks: response.thinkingBlocks,
        usage,
        ...(timing ? { timing } : {}),
        ...(execution ? { execution } : {}),
        ...(typeof (response as any).source === 'string' ? { source: (response as any).source } : {}),
        ...((response as any).tag !== undefined ? { tag: (response as any).tag } : {}),
      },
      { turn, source: (response as any).source, tag: (response as any).tag, ...(typeof timestamp === 'number' && Number.isFinite(timestamp) ? { timestamp } : {}) }
    );
    // 同步到 messages 数组
    this.messages.push({
      role: 'assistant',
      content: response.content,
      turn,
      toolCalls: response.toolCalls,
      reasoning: response.reasoning,
      thinkingBlocks: response.thinkingBlocks,
      usage,
      ...(timing ? { timing } : {}),
      ...(execution ? { execution } : {}),
      ...((response as any).source ? { source: (response as any).source } : {}),
      ...((response as any).tag !== undefined ? { tag: (response as any).tag } : {}),
    });
  }

  /**
   * 添加工具结果
   */
  addToolMessage(call: ToolCall, result: ToolExecResult, turn: number, source?: string): void {
    // 会话事件流：tool_call completed
    emitToolResultEvents(call, result, turn);

    const content = JSON.stringify({
      success: result.success,
      result: result.result,
      ...(result.error ? { error: result.error } : {}),
      ...(result.interrupted ? { interrupted: result.interrupted } : {}),
    });
    this.addSerializedToolMessage(call.id, content, turn, result.images, result.display, undefined, source);
  }

  /**
   * 添加已经序列化的工具消息。
   *
   * 用于 session/handoff 恢复等边界：原始 tool content 已经是 provider 可重放的
   * 序列化字符串，不应先解析成 ToolExecResult 再重新编码。该入口同时维护
   * messages[] 与 enrichedMessages[]，并保留工具返回的图片附件。
   */
  addSerializedToolMessage(toolCallId: string, content: string, turn: number, images?: ImageInput[], display?: unknown, timestamp?: number, source?: string): void {
    const normalizedImages = images?.length ? images : undefined;
    const message: Message = {
      role: 'tool',
      turn,
      toolCallId,
      content,
      ...(normalizedImages ? { images: normalizedImages } : {}),
      ...(display !== undefined ? { display } : {}),
      ...(source ? { source } : {}),
    };
    this.addMessage(message, { turn, source, ...(typeof timestamp === 'number' && Number.isFinite(timestamp) ? { timestamp } : {}) });
    this.messages.push({ ...message });
  }

  /**
   * 添加系统消息
   */
  addSystemMessage(content: string, turn: number, source?: string, tag?: JsonValue, timestamp?: number, inputReceipt?: InputReceiptIdentity): void {
    const message: Message = { role: 'system', content, turn, ...(source ? { source } : {}),
      ...(tag !== undefined ? { tag } : {}), ...(inputReceipt ? { inputReceipt } : {}) };
    this.addMessage(message,
      { turn, source, ...(tag !== undefined ? { tag } : {}), ...(typeof timestamp === 'number' ? { timestamp } : {}) }
    );
    this.messages.push({ ...message });
  }

  // ========== 内核化能力：查询接口 ==========

  /**
   * 查询构建器
   */
  query(): ContextQuery {
    return new ContextQuery(this.enrichedMessages, this.indexes);
  }

  /**
   * 按轮次获取消息
   */
  getByTurn(turn: number): EnrichedMessage[] {
    return this.enrichedMessages.filter(m => m.turn === turn);
  }

  /**
   * 获取最近 N 条消息
   */
  getRecent(n: number): EnrichedMessage[] {
    return this.enrichedMessages.slice(-n);
  }

  /**
   * 获取所有丰富化消息（内部使用）
   */
  getAllEnriched(): EnrichedMessage[] {
    return [...this.enrichedMessages];
  }

  // ========== 私有方法 ==========

  /**
   * 丰富化消息：添加元数据
   */
  private enrich(message: Message, meta: MessageMeta): EnrichedMessage {
    const id = this.generateId();
    const timestamp = typeof meta.timestamp === 'number' && Number.isFinite(meta.timestamp)
      ? meta.timestamp
      : Date.now();

    return {
      // 消息载荷与原始视图同源；下方只追加或重建本 Context 的元数据。
      ...message,

      // 元数据字段
      id,
      timestamp,
      turn: meta.turn,
      sequence: this.sequence++,
      agentId: meta.agentId,
      source: message.source ?? meta.source,
      tag: message.tag ?? meta.tag,

      // 分类标签
      tags: this.inferTags(message),

      // 解析结果
      parsed: this.parseContent(message),
    };
  }

  /**
   * 推断消息标签
   */
  private inferTags(message: Message): MessageTag[] {
    const tags: MessageTag[] = [];

    if (message.role === 'user') {
      tags.push('user');
    } else if (message.role === 'system') {
      tags.push('system');
    } else if (message.role === 'assistant') {
      tags.push('assistant');
      if (message.toolCalls && message.toolCalls.length > 0) {
        tags.push('tool-call');
      }
    } else if (message.role === 'tool') {
      tags.push('tool-result');
    }

    return tags;
  }

  /**
   * 解析 content 提取结构化信息
   */
  private parseContent(message: Message): ParsedContent {
    const content = message.content;

    // 提取 taskId: 匹配 "taskId":"xxx" 或 'taskId':'xxx'
    const taskIdRegex = /["']taskId["']\s*:\s*["']([^"']+)["']/g;
    const taskIds: string[] = [];
    let match;
    while ((match = taskIdRegex.exec(content)) !== null) {
      taskIds.push(match[1]);
    }

    // 提取工具调用名：从 toolCalls 或 content 中提取
    const toolCalls: string[] = [];
    if (message.toolCalls) {
      message.toolCalls.forEach(call => toolCalls.push(call.name));
    }

    // 提取 @ 提及
    const mentions: string[] = [];
    const mentionRegex = /@(\w+)/g;
    while ((match = mentionRegex.exec(content)) !== null) {
      mentions.push(match[1]);
    }

    return { taskIds, toolCalls, mentions };
  }

  /**
   * 更新索引
   */
  private updateIndexes(message: EnrichedMessage): void {
    // 按工具名索引
    message.toolCalls?.forEach(call => {
      const key = `tool:${call.name}`;
      const set = this.indexes.get(key) ?? new Set<string>();
      set.add(message.id);
      this.indexes.set(key, set);
    });

    // 按 taskId 索引
    message.parsed.taskIds.forEach(taskId => {
      const key = `task:${taskId}`;
      const set = this.indexes.get(key) ?? new Set<string>();
      set.add(message.id);
      this.indexes.set(key, set);
    });
  }

  /**
   * 从 enrichedMessages 重建索引
   */
  private rebuildIndexes(): void {
    this.indexes = new Map<string, Set<string>>();
    for (const message of this.enrichedMessages) {
      this.updateIndexes(message);
    }
  }

  /**
   * 生成唯一 ID
   */
  private generateId(): string {
    return `msg_${Date.now()}_${this.sequence}`;
  }

  // ========== 边界原语（增量 rollback） ==========

  /**
   * 捕获当前 Context 的前缀边界。
   *
   * 返回一个轻量快照，记录两个数组的长度、sequence 和 generation。
   * 后续可传给 truncateToBoundary() 恢复到此边界。
   *
   * generation 不变：纯读取操作。
   */
  captureBoundary(): ContextBoundaryV2 {
    return {
      messagesLength: this.messages.length,
      enrichedMessagesLength: this.enrichedMessages.length,
      sequence: this.sequence,
      generation: this.generation,
    };
  }

  /**
   * 校验 boundary 是否与当前 Context 兼容。
   *
   * @throws 如果 generation 不匹配、长度非法或超出当前数组。
   */
  private assertBoundaryCompatible(boundary: ContextBoundaryV2): void {
    if (boundary.generation !== this.generation) {
      throw new Error(
        `Context boundary generation mismatch: boundary=${boundary.generation}, current=${this.generation}. ` +
          'Context has been mutated by clear/apply/restore since the boundary was captured.',
      );
    }
    if (!Number.isInteger(boundary.messagesLength) || boundary.messagesLength < 0) {
      throw new Error(
        `Context boundary messagesLength must be a non-negative integer, got ${boundary.messagesLength}`,
      );
    }
    if (
      !Number.isInteger(boundary.enrichedMessagesLength) ||
      boundary.enrichedMessagesLength < 0
    ) {
      throw new Error(
        `Context boundary enrichedMessagesLength must be a non-negative integer, got ${boundary.enrichedMessagesLength}`,
      );
    }
    if (boundary.messagesLength > this.messages.length) {
      throw new Error(
        `Context boundary messagesLength (${boundary.messagesLength}) exceeds current length (${this.messages.length})`,
      );
    }
    if (boundary.enrichedMessagesLength > this.enrichedMessages.length) {
      throw new Error(
        `Context boundary enrichedMessagesLength (${boundary.enrichedMessagesLength}) exceeds current length (${this.enrichedMessages.length})`,
      );
    }
  }

  /**
   * 将两个数组截断到指定边界。
   *
   * 这是合法的 rollback 操作：generation 保持不变，
   * 截断后同一 lineage 的旧 boundary 仍然可以继续使用。
   *
   * 被截尾部进入 tombstone 归档（不物理丢失）：
   * 通过 listTombstones() / getTombstone() 查询，
   * Context 仍处于该边界时可通过 restoreTombstone() 完整恢复。
   *
   * @throws 如果 boundary 与当前 Context 不兼容（generation 不匹配或长度越界）。
   */
  truncateToBoundary(boundary: ContextBoundaryV2): void {
    this.assertBoundaryCompatible(boundary);

    const removedMessages = this.messages.slice(boundary.messagesLength);
    const removedEnrichedMessages = this.enrichedMessages.slice(
      boundary.enrichedMessagesLength,
    );

    if (removedMessages.length > 0 || removedEnrichedMessages.length > 0) {
      this.tombstones.push({
        id: ++this.tombstoneSeq,
        boundary: { ...boundary },
        truncatedAt: new Date().toISOString(),
        removedMessageCount: removedMessages.length,
        removedMessages: cloneMessages(removedMessages),
        removedEnrichedMessages: cloneEnrichedMessages(removedEnrichedMessages),
      });
    }

    this.messages = this.messages.slice(0, boundary.messagesLength);
    this.enrichedMessages = this.enrichedMessages.slice(
      0,
      boundary.enrichedMessagesLength,
    );
    this.sequence = boundary.sequence;
    this.rebuildIndexes();
  }

  // ========== Tombstone 归档（诚实反悔：被截内容不物理丢失） ==========

  /**
   * 列出 tombstone 摘要（不含消息内容）。
   */
  listTombstones(): ContextTombstoneSummary[] {
    return this.tombstones.map(entry => ({
      id: entry.id,
      boundary: { ...entry.boundary },
      removedMessageCount: entry.removedMessageCount,
      truncatedAt: entry.truncatedAt,
    }));
  }

  /**
   * 按 ID 取回 tombstone 完整内容（深拷贝，修改返回值不影响归档）。
   */
  getTombstone(id: number): ContextTombstoneEntry | undefined {
    const entry = this.tombstones.find(t => t.id === id);
    return entry ? cloneTombstone(entry) : undefined;
  }

  /**
   * 从 tombstone 恢复被截尾部。
   *
   * 仅当 Context 仍精确处于该 tombstone 的边界时允许
   * （generation、两个数组长度、sequence 全部匹配）——此时恢复是
   * 截断的精确逆操作，不破坏 lineage。
   *
   * 恢复后 sequence 续接被截尾部的最大序号，generation 不变。
   *
   * @throws 如果 Context 已离开该边界（例如截断后追加了新消息）。
   *         此时内容仍可通过 getTombstone() 提取，由调用方决定如何重组。
   */
  restoreTombstone(id: number): void {
    const entry = this.tombstones.find(t => t.id === id);
    if (!entry) {
      throw new Error(`Tombstone ${id} not found`);
    }

    const b = entry.boundary;
    const atBoundary =
      b.generation === this.generation &&
      b.messagesLength === this.messages.length &&
      b.enrichedMessagesLength === this.enrichedMessages.length &&
      b.sequence === this.sequence;

    if (!atBoundary) {
      throw new Error(
        `Cannot restore tombstone ${id}: context is no longer at the tombstone boundary ` +
          `(boundary: generation=${b.generation}, messagesLength=${b.messagesLength}, ` +
          `enrichedMessagesLength=${b.enrichedMessagesLength}, sequence=${b.sequence}; ` +
          `current: generation=${this.generation}, messagesLength=${this.messages.length}, ` +
          `enrichedMessagesLength=${this.enrichedMessages.length}, sequence=${this.sequence}). ` +
          'Extract the content via getTombstone() instead.',
      );
    }

    this.messages = [...this.messages, ...cloneMessages(entry.removedMessages)];
    this.enrichedMessages = [
      ...this.enrichedMessages,
      ...cloneEnrichedMessages(entry.removedEnrichedMessages),
    ];
    const lastRestored =
      entry.removedEnrichedMessages[entry.removedEnrichedMessages.length - 1];
    if (lastRestored) {
      this.sequence = lastRestored.sequence + 1;
    }
    this.rebuildIndexes();
  }
}
