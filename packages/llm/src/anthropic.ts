import type { AgentConfigFile, ModelConfig, CustomHeaderEntry, ThinkingEffort } from '@agentdevjs/core';
import { resolveCustomHeaders } from './custom-headers.js';
import type { ImageInput, LLMClient, LLMResponse, LLMChatOptions, Message, ThinkingBlock, Tool, ToolCall, UsageInfo } from '@agentdevjs/core';
import type { LLMPhase, LLMRequestTiming } from '@agentdevjs/core';
import { getRetryDelay, parseRetryAfter, shouldRetry, resolveModelCallPolicy, withIdleDeadline, throwIfAborted, type IdleDeadlineHandle } from '@agentdevjs/core';
import { classifyAndWrapError } from '@agentdevjs/core';
import { initHttpClient } from './http-client.js';
import { resolveExplicitImageUrl, resolveImageBase64 } from './image-resolver.js';
import { sanitizeToolSchema } from './schema-sanitizer.js';
import { emitRetryObservability } from './retry-observability.js';
import { wrapReminder } from './reminder.js';
import { resolveAnthropicMessagesUrl } from './api-url.js';
import { createStreamSegmentTracker } from './stream-segments.js';
import { compressRequestBody, type RequestCompression } from './request-compression.js';

// 确保 HTTP 客户端基础设施（DNS 缓存、代理、连接池）在首次 fetch 前初始化
let httpClientInitPromise: Promise<void> | null = null;
function ensureHttpClientInitialized() {
  if (!httpClientInitPromise) {
    httpClientInitPromise = initHttpClient();
  }
  return httpClientInitPromise;
}

type AnthropicTextBlock = {
  type: 'text';
  text: string;
  cache_control?: { type: 'ephemeral' };
};

type AnthropicThinkingBlock = {
  type: 'thinking';
  thinking: string;
  signature: string;
};

type AnthropicToolResultBlock = {
  type: 'tool_result';
  tool_use_id: string;
  content: string | (AnthropicTextBlock | AnthropicImageBlock)[];
  is_error?: boolean;
};

type AnthropicToolUseBlock = {
  type: 'tool_use';
  id: string;
  name: string;
  input?: unknown;
};

type AnthropicImageBlock = {
  type: 'image';
  source:
    | {
        type: 'base64';
        media_type: string;
        data: string;
      }
    | {
        type: 'url';
        url: string;
      };
};

type AnthropicContentBlock = AnthropicTextBlock | AnthropicThinkingBlock | AnthropicToolResultBlock | AnthropicToolUseBlock | AnthropicImageBlock;

interface AnthropicRequestMessage {
  role: 'user' | 'assistant';
  content: string | AnthropicContentBlock[];
}

interface AnthropicToolDef {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

interface AnthropicStreamEvent {
  type?: string;
  index?: number;
  content_block?: AnthropicContentBlock;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
  delta?: {
    type?: string;
    text?: string;
    thinking?: string;
    partial_json?: string;
    stop_reason?: string | null;
    stop_sequence?: string | null;
  };
  message?: {
    id?: string;
    stop_reason?: string | null;
    stop_sequence?: string | null;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
    };
  };
}

interface CompiledAnthropicRequest {
  system?: AnthropicTextBlock[];
  messages: AnthropicRequestMessage[];
  tools?: AnthropicToolDef[];
}

interface AnthropicCompatErrorPayload {
  code?: number;
  msg?: string;
  message?: string;
  success?: boolean;
}

interface PendingToolUse {
  id: string;
  name: string;
  inputJson: string;
}

interface PendingThinkingBlock {
  thinking: string;
  signature: string;
}

const DEFAULT_BASE_URL = 'https://api.anthropic.com/v1';
const DEFAULT_MAX_TOKENS = 4096;

export class AnthropicLLM implements LLMClient {
  private initPromise: Promise<void>;
  /** 装配层可调优（transform 场景实例覆盖；与 tuneMirrorLLM 调优其余实例字段同模式） */
  maxRetries: number;
  /** 装配层可调优：空闲时限毫秒数；持续无远端活动达此值即中止（不重试） */
  deadlineMs: number | undefined;
  /** 装配层可调优：首段预算毫秒数（请求发出 → 第一个数据）；缺省独立于 deadlineMs */
  firstTokenDeadlineMs: number | undefined;

  /** 返回当前 LLM 实例使用的模型名 */
  get modelName(): string { return this._modelName; }

  constructor(
    private readonly apiKey: string,
    private readonly _modelName: string = 'claude-sonnet-4-5-20250929',
    private readonly baseUrl: string = DEFAULT_BASE_URL,
    private readonly maxTokens: number = DEFAULT_MAX_TOKENS,
    private readonly thinkingEffort?: ThinkingEffort,
    private readonly _thinkingBudgetTokens?: number,
    private readonly _thinkingKeepTurns: number = 5,
    private readonly customHeaders?: CustomHeaderEntry[],
    private readonly visionEnabled: boolean = false,
    callPolicy?: { maxRetries?: number; timeoutMs?: number },
    private readonly providerOptions?: Record<string, unknown>,
    private readonly requestCompression?: RequestCompression,
  ) {
    const resolved = resolveModelCallPolicy(callPolicy);
    this.maxRetries = resolved.maxRetries;
    this.deadlineMs = resolved.timeoutMs;
    this.firstTokenDeadlineMs = resolved.firstTokenTimeoutMs;
    this.initPromise = ensureHttpClientInitialized();
  }

  async chat(messages: Message[], tools: Tool[], options?: LLMChatOptions): Promise<LLMResponse> {
    // 确保 HTTP 客户端已初始化
    await this.initPromise;
    // 空闲时限：首段（发出请求 → 第一个数据）用首段预算，之后用间隔预算；
    // 持续无数据达预算才中止，不进入重试
    const deadline = withIdleDeadline(options?.signal, this.deadlineMs, this.firstTokenDeadlineMs);
    const signal = deadline.signal;
    const compiled = compileContextForAnthropic(messages, tools, this.visionEnabled);
    const noStream = options?.noStream === true;

    for (let attempt = 1; attempt <= this.maxRetries + 1; attempt++) {
      let response: Response | undefined;
      try {
        // 检查中断信号（deadline 超时 → TimeoutError，外部取消 → AbortError）
        throwIfAborted(signal);
        // 新 attempt 开始视为活动：重试退避不占用空闲预算
        deadline.touch();

        const effectiveMaxTokens = this.maxTokens;

        // thinkingEffort controls whether thinking is on/off:
        //   - valid effort value + budgetTokens > 0 → thinking: { type: 'enabled', budget_tokens }
        //   - 'none'          → thinking: { type: 'disabled' }
        //   - undefined       → no thinking params (vendor decides)
        const effort = this.thinkingEffort;
        const validEfforts: ThinkingEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
        const wantsThinking = effort !== undefined && validEfforts.includes(effort);
        const useDisabled = effort === 'none';
        const budget = this._thinkingBudgetTokens;
        const useEnabled = wantsThinking && typeof budget === 'number' && budget > 0;
        // Clamp budget to leave room for output (budget_tokens must be < max_tokens)
        const effectiveBudget = useEnabled ? Math.min(budget!, effectiveMaxTokens - 1) : undefined;

        const requestBody = JSON.stringify({
          model: this._modelName,
          max_tokens: effectiveMaxTokens,
          ...(noStream ? {} : { stream: true }),
          ...(useDisabled
            ? { thinking: { type: 'disabled' } }
            : useEnabled
              ? { thinking: { type: 'enabled', budget_tokens: effectiveBudget } }
              : {}),
          ...(compiled.system ? { system: compiled.system } : {}),
          messages: compiled.messages,
          ...(compiled.tools && compiled.tools.length > 0 ? { tools: compiled.tools } : {}),
          ...(this.providerOptions ?? {}),
        });
        const compressedBody = await compressRequestBody(requestBody, this.requestCompression);
        // 请求计时：发出时刻在发起请求之前记，重试按每次请求各自计时
        const requestStartedAt = Date.now();
        response = await fetch(resolveAnthropicMessagesUrl(this.baseUrl), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(compressedBody ? { 'content-encoding': 'gzip' } : {}),
            'x-api-key': this.apiKey,
            'anthropic-version': '2023-06-01',
            ...resolveCustomHeaders(this.customHeaders),
          },
          body: (compressedBody ?? requestBody) as BodyInit,
          signal,
        });
        // 响应头已到达
        deadline.touch();

        if (!response.ok) {
          const errorText = await response.text();
          const err = new Error(`Anthropic API error ${response.status}: ${errorText}`);
          (err as any).status = response.status;
          throw err;
        }

        if (noStream) {
          const payload = await response.json() as AnthropicCompatErrorPayload;
          if (isCompatErrorPayload(payload)) {
            const err = new Error(`Anthropic-compatible API error ${payload.code ?? 'unknown'}: ${payload.msg ?? payload.message ?? 'unknown error'}`);
            (err as any).status = payload.code;
            throw err;
          }
          return withTiming(parseAnthropicJsonResponse(payload), {
            requestStartedAt,
            completedAt: Date.now(),
            ...(attempt > 1 ? { adapterRetries: attempt - 1 } : {}),
          });
        }

        const contentType = response.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          const payload = await response.json() as AnthropicCompatErrorPayload;
          if (isCompatErrorPayload(payload)) {
            const err = new Error(`Anthropic-compatible API error ${payload.code ?? 'unknown'}: ${payload.msg ?? payload.message ?? 'unknown error'}`);
            (err as any).status = payload.code;
            throw err;
          }
          throw new Error(`Anthropic streaming expected SSE but received JSON: ${JSON.stringify(payload)}`);
        }

        if (!response.body) {
          throw new Error('Anthropic API returned an empty response body');
        }

        return await readAnthropicStream(response.body, deadline, requestStartedAt, attempt - 1);
      } catch (error) {
        // Fetch may replace the abort reason; the request signal owns its origin.
        if (signal?.aborted) {
          if (options?.signal?.aborted) throwIfAborted(options.signal);
          throw classifyAndWrapError(signal.reason);
        }
        // 中断错误不重试，直接传播
        if (error instanceof DOMException && error.name === 'AbortError') {
          throw error;
        }
        if (error instanceof Error && error.name === 'AbortError') {
          throw error;
        }

        const status = (error as any)?.status as number | undefined;
        if (attempt <= this.maxRetries && shouldRetry(error, status)) {
          const retryAfterMs = parseRetryAfter(response?.headers);
          const delayMs = getRetryDelay(attempt, retryAfterMs);
          await emitRetryObservability({
            attempt,
            maxRetries: this.maxRetries,
            delayMs,
            signal,
            error,
            status,
          });
          continue;
        }
        // 重试耗尽或不可重试 → 分类包装后抛出
        throw classifyAndWrapError(error, status);
      }
    }

    // 理论上不会到这里，但 TypeScript 需要返回值
    throw new Error('Anthropic API call failed after all retries');
  }
}

function isCompatErrorPayload(payload: AnthropicCompatErrorPayload): boolean {
  if (payload.success === false) return true;
  if (typeof payload.code === 'number' && payload.code !== 0) return true;
  return false;
}

/** 把请求计时盖到响应上（字段形状由核心 LLMRequestTiming 约定） */
function withTiming(response: LLMResponse, timing: LLMRequestTiming): LLMResponse {
  return { ...response, timing };
}

export function compileContextForAnthropic(messages: Message[], tools: Tool[], visionEnabled: boolean = false): CompiledAnthropicRequest {
  const systemBlocks: AnthropicTextBlock[] = [];
  const compiledMessages: AnthropicRequestMessage[] = [];
  let seenFirstUser = false;
  let pendingUserBlocks: AnthropicContentBlock[] = [];

  const flushPendingUserBlocks = (): void => {
    if (pendingUserBlocks.length === 0) return;
    compiledMessages.push({ role: 'user', content: pendingUserBlocks });
    pendingUserBlocks = [];
  };

  for (const message of messages) {
    if (!seenFirstUser && message.role === 'system') {
      // Agent system prompt (no source) → top-level system parameter.
      // Feature-injected system messages (source set, e.g. 'handoff-seed',
      // 'partial-compact') → wrap as <reminder> and embed in the next user
      // turn, so they don't mix into the top-level system parameter.
      if (!message.source) {
        systemBlocks.push({
          type: 'text',
          text: message.content,
          cache_control: { type: 'ephemeral' },
        });
      } else {
        pendingUserBlocks.push({
          type: 'text',
          text: wrapReminder(message.content),
        });
      }
      continue;
    }

    if (!seenFirstUser && message.role !== 'user') {
      // 前导 system reminder（带 source 的 handoff-seed / thread 等）攒在
      // pendingUserBlocks 里等 user 承载。若其后直接跟 assistant——典型场景是
      // 上下文接续后的会话已经产生了一轮工具调用，恢复指令才作为 system 追加
      // 进来——此时必须把攒下的 reminder 先物化成 user turn，否则 Anthropic
      // 「首条非 system 消息必须是 user」被破坏，该会话后续每次调用都会失败。
      // tool 不在此列：没有前序 assistant 的 tool_result 本身不合法，仍按错处理。
      if (message.role === 'assistant' && pendingUserBlocks.length > 0) {
        flushPendingUserBlocks();
        seenFirstUser = true;
      } else {
        throw new Error(`Anthropic compilation requires the first non-system message to be user, got '${message.role}'`);
      }
    }

    switch (message.role) {
      case 'system':
        pendingUserBlocks.push({
          type: 'text',
          text: wrapReminder(message.content),
        });
        break;
      case 'tool':
        pendingUserBlocks.push(toolMessageToAnthropicBlock(message, visionEnabled));
        break;
      case 'user': {
        seenFirstUser = true;
        const contentBlocks: AnthropicContentBlock[] = [...pendingUserBlocks];
        let textContent = message.content;

        // 处理图片
        if (message.images && message.images.length > 0) {
          if (visionEnabled) {
            for (const img of message.images) {
              const block = imageInputToAnthropicBlock(img);
              if (block) contentBlocks.push(block);
            }
          } else {
            // 非视觉模式：降级为文字占位符
            const placeholders = message.images
              .map(img => `【Image】${img.source || '(inline image)'}`)
              .join('\n');
            textContent = `${message.content}\n${placeholders}`;
          }
        }

        contentBlocks.push({ type: 'text', text: textContent });
        compiledMessages.push({
          role: 'user',
          content: contentBlocks.length === 1 ? textContent : contentBlocks,
        });
        pendingUserBlocks = [];
        break;
      }
      case 'assistant':
        flushPendingUserBlocks();
        compiledMessages.push({
          role: 'assistant',
          content: assistantMessageToAnthropicContent(message),
        });
        break;
      default:
        throw new Error(`Anthropic compilation does not support message role '${message.role}'`);
    }
  }

  flushPendingUserBlocks();

  return {
    ...(systemBlocks.length > 0 ? { system: systemBlocks } : {}),
    messages: compiledMessages,
    ...(tools.length > 0 ? { tools: tools.map(toolToAnthropicDefinition) } : {}),
  };
}

function toolToAnthropicDefinition(tool: Tool): AnthropicToolDef {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: sanitizeToolSchema(tool.parameters),
  };
}

function assistantMessageToAnthropicContent(message: Message): string | AnthropicContentBlock[] {
  const blocks: AnthropicContentBlock[] = [];
  if (message.thinkingBlocks) {
    for (const thinkingBlock of message.thinkingBlocks) {
      blocks.push({
        type: 'thinking',
        thinking: thinkingBlock.thinking,
        signature: thinkingBlock.signature,
      });
    }
  }

  if (message.content) {
    blocks.push({ type: 'text', text: message.content });
  }

  if (message.toolCalls) {
    for (const toolCall of message.toolCalls) {
      blocks.push({
        type: 'tool_use',
        id: toolCall.id,
        name: toolCall.name,
        input: toolCall.arguments,
      });
    }
  }

  if (blocks.length === 0) {
    return '';
  }

  if (blocks.length === 1 && blocks[0].type === 'text') {
    return blocks[0].text;
  }

  return blocks;
}

/**
 * 编译单张图片为 Anthropic image block：显式 HTTP(S) URL 原样透传为 url source，
 * 否则从 path / base64 读成 base64 source。
 */
function imageInputToAnthropicBlock(img: ImageInput): AnthropicImageBlock | null {
  const url = resolveExplicitImageUrl(img);
  if (url) return { type: 'image', source: { type: 'url', url } };
  const data = resolveImageBase64(img);
  if (data) {
    return {
      type: 'image',
      source: {
        type: 'base64',
        media_type: img.mediaType || 'image/png',
        data,
      },
    };
  }
  return null;
}

function toolMessageToAnthropicBlock(message: Message, visionEnabled: boolean): AnthropicToolResultBlock {
  if (!message.toolCallId) {
    throw new Error('Anthropic compilation requires tool messages to include toolCallId');
  }

  const parsed = parseToolPayload(message.content);
  const isError = parsed.isError;

  // No images → simple string content (unchanged behavior)
  if (!message.images || message.images.length === 0) {
    return {
      type: 'tool_result',
      tool_use_id: message.toolCallId,
      content: parsed.content,
      ...(isError ? { is_error: true } : {}),
    };
  }

  // Images present
  if (visionEnabled) {
    // Vision mode: embed image blocks inside tool_result.content array
    const contentParts: (AnthropicTextBlock | AnthropicImageBlock)[] = [
      { type: 'text', text: parsed.content },
    ];
    for (const img of message.images) {
      const block = imageInputToAnthropicBlock(img);
      if (block) contentParts.push(block);
    }
    return {
      type: 'tool_result',
      tool_use_id: message.toolCallId,
      content: contentParts,
      ...(isError ? { is_error: true } : {}),
    };
  }

  // Non-vision mode: degrade to text placeholders appended to tool result
  const placeholders = message.images
    .map(img => `【Image】${img.source || '(inline image)'}`)
    .join('\n');
  return {
    type: 'tool_result',
    tool_use_id: message.toolCallId,
    content: `${parsed.content}\n${placeholders}`,
    ...(isError ? { is_error: true } : {}),
  };
}

function parseToolPayload(content: string): { content: string; isError: boolean } {
  try {
    const parsed = JSON.parse(content) as { success?: boolean; result?: unknown; error?: unknown };
    if (parsed && typeof parsed === 'object' && ('result' in parsed || 'error' in parsed || 'success' in parsed)) {
      const isError = parsed.success === false || !!parsed.error;
      if (isError && typeof parsed.error === 'string' && parsed.error.trim()) {
        return { content: parsed.error, isError: true };
      }
      if (parsed.result !== undefined) {
        return { content: stringifyToolValue(parsed.result), isError };
      }
      return { content, isError };
    }
  } catch {
    // Keep raw tool content if it is not JSON.
  }

  return { content, isError: false };
}

function stringifyToolValue(value: unknown): string {
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

/**
 * Find the index right after the first SSE event boundary in a text buffer.
 * Matches the Anthropic SDK's findDoubleNewlineIndex behavior — supports
 * \n\n, \r\r, and \r\n\r\n separators. Returns -1 if none found.
 */
function findDoubleNewlineIndex(buffer: string): { index: number; separatorLen: number } {
  for (let i = 0; i < buffer.length - 1; i++) {
    const ch = buffer[i];
    const next = buffer[i + 1];
    if (ch === '\n' && next === '\n') return { index: i, separatorLen: 2 };
    if (ch === '\r' && next === '\r') return { index: i, separatorLen: 2 };
    if (ch === '\r' && next === '\n' && i + 3 < buffer.length && buffer[i + 2] === '\r' && buffer[i + 3] === '\n') {
      return { index: i, separatorLen: 4 };
    }
  }
  return { index: -1, separatorLen: 0 };
}

/**
 * Parse a non-streaming Anthropic API JSON response into LLMResponse.
 * Used when noStream option is set — avoids SSE fragility for one-shot calls.
 */
function parseAnthropicJsonResponse(data: Record<string, any>): LLMResponse {
  let content = '';
  let reasoning = '';
  const toolCalls: ToolCall[] = [];
  const thinkingBlocks: ThinkingBlock[] = [];

  if (Array.isArray(data.content)) {
    for (const block of data.content) {
      if (block.type === 'text' && typeof block.text === 'string') {
        content += block.text;
      } else if (block.type === 'thinking') {
        const thinking = typeof block.thinking === 'string' ? block.thinking : '';
        const signature = typeof block.signature === 'string' ? block.signature : '';
        if (thinking) reasoning += thinking;
        if (signature.length > 0 && thinking.length > 0) {
          thinkingBlocks.push({ thinking, signature });
        }
      } else if (block.type === 'tool_use') {
        toolCalls.push({
          id: String(block.id ?? ''),
          name: String(block.name ?? ''),
          arguments: (block.input && typeof block.input === 'object' && !Array.isArray(block.input))
            ? block.input as Record<string, any>
            : {},
        });
      }
    }
  }

  const usageRaw = data.usage;
  let usageInfo: UsageInfo | undefined;
  if (usageRaw && (usageRaw.input_tokens !== undefined || usageRaw.output_tokens !== undefined)) {
    const realInput = (usageRaw.input_tokens || 0)
      + (usageRaw.cache_creation_input_tokens || 0)
      + (usageRaw.cache_read_input_tokens || 0);
    usageInfo = {
      inputTokens: realInput,
      outputTokens: usageRaw.output_tokens || 0,
      totalTokens: realInput + (usageRaw.output_tokens || 0),
      ...(usageRaw.cache_creation_input_tokens ? { cacheCreationTokens: usageRaw.cache_creation_input_tokens } : {}),
      ...(usageRaw.cache_read_input_tokens ? { cacheReadTokens: usageRaw.cache_read_input_tokens } : {}),
    };
  }

  return {
    content,
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(thinkingBlocks.length > 0 ? { thinkingBlocks } : {}),
    ...(usageInfo ? { usage: usageInfo } : {}),
    stopReason: data.stop_reason ?? null,
  };
}

async function readAnthropicStream(
  body: ReadableStream<Uint8Array>,
  deadline: IdleDeadlineHandle,
  requestStartedAt: number,
  adapterRetries: number,
): Promise<LLMResponse> {
  const reader = body.getReader();
  const signal = deadline.signal;
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let reasoning = '';
  const pendingThinkingBlocks = new Map<number, PendingThinkingBlock>();
  let charCount = 0;
  let currentPhase: LLMPhase = 'content';
  const pendingToolUses = new Map<number, PendingToolUse>();
  // 首个有效片段的到达时刻与类型（首字延迟 / 速度口径的依据）
  let firstTokenAt: number | undefined;
  let firstTokenKind: LLMPhase | undefined;
  // 流式分段追踪（速度口径要丢弃含歧义的第一段）
  const segmentTracker = createStreamSegmentTracker();

  // 收集 usage 数据
  let usageInfo: UsageInfo | null = null;

  // 收集 stop_reason
  let stopReason: string | null = null;

  // 流式完整性追踪
  let receivedMessageStart = false;
  let receivedMessageStop = false;

  // 只注册一次 abort listener，用于中断 reader.read()。
  // 旧实现在 while 循环每次迭代中创建新的 abort Promise 并注册 listener，
  // 导致正常完成时 listener 累积不释放（MaxListenersExceededWarning）。
  const onStreamAbort = () => reader.cancel().catch(() => {});
  if (signal && !signal.aborted) {
    signal.addEventListener('abort', onStreamAbort, { once: true });
  }

  // 各 phase 独立计数：正文阶段不应延续思考阶段的累计值
  const phaseCharCount = (phase: LLMPhase): number =>
    phase === 'thinking' ? reasoning.length : content.length;

  const applyEvent = (event: AnthropicStreamEvent): void => {
    if (event.type === 'message_start') receivedMessageStart = true;
    if (event.type === 'message_stop') receivedMessageStop = true;
    applyAnthropicStreamEvent(event, pendingThinkingBlocks, pendingToolUses, (delta) => {
      content += delta.content;
      reasoning += delta.reasoning;
      charCount += delta.charCount;
      currentPhase = delta.phase;
    }, (usage) => {
      // Merge instead of replace: message_delta may omit input_tokens
      // (some Anthropic-compatible providers only send output_tokens in
      // deltas). Preserve inputTokens/cache tokens from message_start so
      // the final usageInfo accurately reflects the actual context size.
      if (usageInfo) {
        const inputTokens = usage.inputTokens || usageInfo.inputTokens;
        const outputTokens = usage.outputTokens || usageInfo.outputTokens;
        usageInfo = {
          ...usageInfo,
          ...usage,
          inputTokens,
          totalTokens: inputTokens + outputTokens,
        };
      } else {
        usageInfo = usage;
      }
    }, (reason) => {
      stopReason = reason;
    });
  };

  try {
    while (true) {
      // signal 已中止则抛出对应错误（deadline 超时 → TimeoutError，外部取消 → AbortError）
      throwIfAborted(signal);
      const { value, done } = await reader.read();
      // reader.read() 可能被 abort 中断后返回，检查是否需要提前退出
      throwIfAborted(signal);
      if (done) break;
      // 仅在下面解析出携带实际模型进展的 SSE 事件后刷新 deadline。
      // reader.read() 得到的 body 分片可能只是空白、心跳或半个 SSE 事件；
      // 这些都不能阻止模型调用在真正无进展时超时。
      buffer += decoder.decode(value, { stream: true });

      let sep = findDoubleNewlineIndex(buffer);
      while (sep.index >= 0) {
        const rawEvent = buffer.slice(0, sep.index);
        buffer = buffer.slice(sep.index + sep.separatorLen);
        const event = parseSSEEvent(rawEvent);
        if (event) {
          applyEvent(event);
          const hasMeaningfulProgress = isMeaningfulAnthropicProgress(event);
          if (hasMeaningfulProgress) {
            deadline.touchData();
            const at = Date.now();
            segmentTracker.add(at, anthropicProgressChars(event));
            if (firstTokenAt === undefined) {
              firstTokenAt = at;
              firstTokenKind = anthropicProgressKind(event);
            }
          }
          const toolNames = Array.from(pendingToolUses.values()).map(t => t.name).filter(Boolean);
          await emitAnthropicProgress(
            phaseCharCount(currentPhase),
            currentPhase,
            pendingToolUses.size,
            toolNames,
            reasoning.length,
            content.length,
          );
        }
        sep = findDoubleNewlineIndex(buffer);
      }
    }
  } catch (e) {
    // AbortError 直接传播
    if (e instanceof DOMException && e.name === 'AbortError') throw e;
    if (e instanceof Error && e.name === 'AbortError') throw e;
    throw e;
  } finally {
    // 确保移除 abort listener，避免泄漏
    signal?.removeEventListener('abort', onStreamAbort);
  }

  // 处理缓冲区中最后的残余数据
  if (buffer.trim()) {
    const event = parseSSEEvent(buffer);
    if (event) {
      applyEvent(event);
      if (isMeaningfulAnthropicProgress(event)) {
        const at = Date.now();
        segmentTracker.add(at, anthropicProgressChars(event));
        if (firstTokenAt === undefined) {
          firstTokenAt = at;
          firstTokenKind = anthropicProgressKind(event);
        }
      }
      const toolNames = Array.from(pendingToolUses.values()).map(t => t.name).filter(Boolean);
      await emitAnthropicProgress(
        phaseCharCount(currentPhase),
        currentPhase,
        pendingToolUses.size,
        toolNames,
        reasoning.length,
        content.length,
      );
    }
  }

  // 检测不完整流：收到了 message_start 但没有 message_stop，也没有任何有效内容
  if (receivedMessageStart && !receivedMessageStop && !content && pendingToolUses.size === 0 && !reasoning) {
    throw new Error('Anthropic stream ended incompletely: received message_start but no message_stop or content');
  }

  const toolCalls = finalizeToolCalls(pendingToolUses);
  const thinkingBlocks = finalizeThinkingBlocks(pendingThinkingBlocks);
  await emitAnthropicComplete(charCount);
  const timing: LLMRequestTiming = {
    requestStartedAt,
    completedAt: Date.now(),
    ...(firstTokenAt !== undefined ? { firstTokenAt, firstTokenKind } : {}),
    ...segmentTracker.summary(),
    ...(adapterRetries > 0 ? { adapterRetries } : {}),
  };
  return {
    content,
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(thinkingBlocks.length > 0 ? { thinkingBlocks } : {}),
    ...(usageInfo ? { usage: usageInfo } : {}),
    timing,
    stopReason,
  };
}

/**
 * 事件是否携带实际模型进展（与 deadline 续命、首片段判定同一判据）。
 */
function isMeaningfulAnthropicProgress(event: AnthropicStreamEvent): boolean {
  return event.type === 'content_block_delta'
    ? Boolean(
      event.delta?.text
      || event.delta?.thinking
      || event.delta?.partial_json
      || (event.delta as { signature?: string } | undefined)?.signature,
    )
    : event.type === 'content_block_start'
      ? event.content_block?.type === 'tool_use'
        && Boolean(event.content_block.id || event.content_block.name)
      : false;
}

/**
 * 有效进展事件对应的片段类型（只在 isMeaningfulAnthropicProgress 为真的事件上调用）。
 * signature 增量跟在 thinking 块之后，按思考计。
 */
function anthropicProgressKind(event: AnthropicStreamEvent): LLMPhase {
  if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') return 'tool_calling';
  const delta = event.delta as { thinking?: string; partial_json?: string; text?: string; signature?: string } | undefined;
  if (delta?.thinking || delta?.signature) return 'thinking';
  if (delta?.partial_json) return 'tool_calling';
  return 'content';
}

/**
 * 有效进展事件送出的生成字符数（正文 + 思考 + 工具参数），用于分段占比估算。
 * signature 不是生成内容，不计入。
 */
function anthropicProgressChars(event: AnthropicStreamEvent): number {
  if (event.type !== 'content_block_delta') return 0;
  const delta = event.delta as { text?: string; thinking?: string; partial_json?: string } | undefined;
  return (delta?.text?.length ?? 0)
    + (delta?.thinking?.length ?? 0)
    + (delta?.partial_json?.length ?? 0);
}

function parseSSEEvent(rawEvent: string): AnthropicStreamEvent | null {
  const dataLines = rawEvent
    .split(/\r?\n/)
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).trim());

  if (dataLines.length === 0) return null;
  const data = dataLines.join('\n');
  if (data === '[DONE]') return null;

  try {
    return JSON.parse(data) as AnthropicStreamEvent;
  } catch {
    // Skip malformed SSE events instead of crashing the entire stream.
    console.warn(`[Anthropic] Skipping malformed SSE event: ${data.slice(0, 200)}`);
    return null;
  }
}

function applyAnthropicStreamEvent(
  event: AnthropicStreamEvent,
  pendingThinkingBlocks: Map<number, PendingThinkingBlock>,
  pendingToolUses: Map<number, PendingToolUse>,
  append: (delta: { content: string; reasoning: string; charCount: number; phase: LLMPhase }) => void,
  onUsage: (usage: UsageInfo) => void,
  onStopReason?: (stopReason: string) => void,
): void {
  switch (event.type) {
    case 'content_block_start': {
      if (event.content_block?.type === 'thinking' && typeof event.index === 'number') {
        pendingThinkingBlocks.set(event.index, {
          thinking: event.content_block.thinking || '',
          signature: event.content_block.signature || '',
        });
      }
      if (event.content_block?.type === 'tool_use' && typeof event.index === 'number') {
        pendingToolUses.set(event.index, {
          id: event.content_block.id,
          name: event.content_block.name,
          // Always start with empty string — the API sends input: {} at
          // content_block_start but actual content arrives via
          // input_json_delta events.  Initializing with a stringified
          // non-empty object would corrupt the accumulated JSON when
          // deltas are appended.  (Matches Claude Code's approach.)
          inputJson: '',
        });
      }
      break;
    }
    case 'content_block_delta': {
      const deltaType = event.delta?.type;
      if (deltaType === 'text_delta') {
        const text = event.delta?.text ?? '';
        append({ content: text, reasoning: '', charCount: text.length, phase: 'content' });
      } else if (deltaType === 'thinking_delta') {
        const thinking = event.delta?.thinking ?? '';
        if (typeof event.index === 'number') {
          const block = pendingThinkingBlocks.get(event.index) ?? { thinking: '', signature: '' };
          block.thinking += thinking;
          pendingThinkingBlocks.set(event.index, block);
        }
        append({ content: '', reasoning: thinking, charCount: thinking.length, phase: 'thinking' });
      } else if (deltaType === 'signature_delta' && typeof event.index === 'number') {
        const block = pendingThinkingBlocks.get(event.index) ?? { thinking: '', signature: '' };
        block.signature += ((event.delta as { signature?: string }).signature ?? '');
        pendingThinkingBlocks.set(event.index, block);
      } else if (deltaType === 'input_json_delta' && typeof event.index === 'number') {
        const toolUse = pendingToolUses.get(event.index);
        if (toolUse) {
          const partial = event.delta?.partial_json ?? '';
          toolUse.inputJson = mergeToolInputJson(toolUse.inputJson, partial);
          append({ content: '', reasoning: '', charCount: 0, phase: 'tool_calling' });
        } else {
          console.warn(`[Anthropic] input_json_delta for unknown content block index ${event.index}, skipping`);
        }
      }
      break;
    }
    case 'message_start': {
      const usage = event.message?.usage;
      if (usage && (usage.input_tokens !== undefined || usage.output_tokens !== undefined)) {
        const realInput = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
        onUsage({
          inputTokens: realInput,
          outputTokens: usage.output_tokens || 0,
          totalTokens: realInput + (usage.output_tokens || 0),
          ...(usage.cache_creation_input_tokens ? { cacheCreationTokens: usage.cache_creation_input_tokens } : {}),
          ...(usage.cache_read_input_tokens ? { cacheReadTokens: usage.cache_read_input_tokens } : {}),
        });
      }
      break;
    }
    case 'message_delta': {
      // Anthropic 的 message_delta usage 在事件顶层，不在 delta 里
      if (event.delta?.stop_reason && onStopReason) {
        onStopReason(event.delta.stop_reason);
      }
      const usage = event.usage;
      if (usage && (usage.input_tokens !== undefined || usage.output_tokens !== undefined)) {
        const realInput = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
        onUsage({
          inputTokens: realInput,
          outputTokens: usage.output_tokens || 0,
          totalTokens: realInput + (usage.output_tokens || 0),
          ...(usage.cache_creation_input_tokens ? { cacheCreationTokens: usage.cache_creation_input_tokens } : {}),
          ...(usage.cache_read_input_tokens ? { cacheReadTokens: usage.cache_read_input_tokens } : {}),
        });
      }
      break;
    }
    default:
      break;
  }
}

async function emitAnthropicProgress(
  charCount: number,
  phase: LLMPhase,
  toolCallCount: number,
  toolNames?: string[],
  thinkingChars?: number,
  contentChars?: number,
): Promise<void> {
  try {
    const { emitNotification, createLLMCharCount } = await import('@agentdevjs/core');
    if (charCount > 0 || toolCallCount > 0) {
      emitNotification(createLLMCharCount(charCount, phase, {
        toolCallCount,
        ...(typeof thinkingChars === 'number' ? { thinkingChars } : {}),
        ...(typeof contentChars === 'number' ? { contentChars } : {}),
        ...(Array.isArray(toolNames) && toolNames.length > 0 ? { streamToolNames: toolNames } : {}),
      }));
    }
  } catch {
    // Ignore notification failures.
  }
}

async function emitAnthropicComplete(charCount: number): Promise<void> {
  try {
    const { emitNotification, createLLMComplete } = await import('@agentdevjs/core');
    emitNotification(createLLMComplete(charCount));
  } catch {
    // Ignore notification failures.
  }
}

function mergeToolInputJson(current: string, partial: string): string {
  if (!current.trim()) return partial;
  return current + partial;
}

function finalizeThinkingBlocks(pendingThinkingBlocks: Map<number, PendingThinkingBlock>): ThinkingBlock[] {
  return Array.from(pendingThinkingBlocks.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, block]) => ({
      signature: block.signature,
      thinking: block.thinking,
    }))
    .filter(block => block.signature.length > 0 && block.thinking.length > 0);
}

function finalizeToolCalls(pendingToolUses: Map<number, PendingToolUse>): ToolCall[] {
  return Array.from(pendingToolUses.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, toolUse]) => ({
      id: toolUse.id,
      name: toolUse.name,
      arguments: parseToolInput(toolUse.inputJson, toolUse.name),
    }));
}

function stripBOM(str: string): string {
  // eslint-disable-next-line no-irregular-whitespace -- BOM 字符 (U+FEFF) 是正则匹配目标
  return str.replace(/^﻿/, '');
}

function safeParseJSON(json: string): unknown {
  if (!json) return null;
  try {
    return JSON.parse(stripBOM(json));
  } catch {
    return null;
  }
}

function parseToolInput(inputJson: string, toolName?: string): Record<string, any> {
  const trimmed = inputJson.trim();
  if (!trimmed) return {};

  const parsed = safeParseJSON(trimmed);
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed as Record<string, any>;
  }

  // Fallback: some Anthropic-compatible endpoints produce tool-call input JSON
  // with trailing non-JSON content in streaming deltas. Try extracting the
  // first valid JSON object from the string.
  const braceStart = trimmed.indexOf('{');
  if (braceStart >= 0) {
    let depth = 0;
    let inString = false;
    let escape = false;
    for (let i = braceStart; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (escape) { escape = false; continue; }
      if (ch === '\\') { if (inString) escape = true; continue; }
      if (ch === '"') { inString = !inString; continue; }
      if (inString) continue;
      if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') {
        depth--;
        if (depth === 0) {
          const candidate = trimmed.slice(braceStart, i + 1);
          const recovered = safeParseJSON(candidate);
          if (recovered !== null && typeof recovered === 'object' && !Array.isArray(recovered)) {
            return recovered as Record<string, any>;
          }
          break;
        }
      }
    }
  }

  // Graceful degradation: never throw — return empty object and let the
  // downstream tool execution deal with missing arguments. This mirrors
  // Claude Code's approach where a parse failure falls back to `{}` so the
  // ReAct loop keeps running instead of crashing entirely.
  console.warn(
    `[Anthropic] Failed to parse tool input JSON${toolName ? ` for tool "${toolName}"` : ''}. ` +
    `Input length: ${trimmed.length}, preview: ${trimmed.slice(0, 200)}`,
  );
  return {};
}

export function createAnthropicLLM(config: AgentConfigFile): AnthropicLLM;
export function createAnthropicLLM(modelConfig: ModelConfig): AnthropicLLM;
export function createAnthropicLLM(
  apiKey: string,
  modelName: string,
  baseUrl?: string,
): AnthropicLLM;
export function createAnthropicLLM(
  configOrApiKey: AgentConfigFile | ModelConfig | string,
  modelName?: string,
  baseUrl?: string,
): AnthropicLLM {
  if (typeof configOrApiKey === 'object' && 'defaultModel' in configOrApiKey) {
    return new AnthropicLLM(
      configOrApiKey.defaultModel.apiKey,
      configOrApiKey.defaultModel.model,
      configOrApiKey.defaultModel.baseUrl,
      (configOrApiKey.defaultModel.maxTokens && configOrApiKey.defaultModel.maxTokens > 0) ? configOrApiKey.defaultModel.maxTokens : DEFAULT_MAX_TOKENS,
      configOrApiKey.defaultModel.thinkingEffort,
      configOrApiKey.defaultModel.thinkingBudgetTokens,
      configOrApiKey.defaultModel.thinkingKeepTurns ?? 5,
      configOrApiKey.defaultModel.customHeaders,
      configOrApiKey.defaultModel.vision ?? false,
      { maxRetries: configOrApiKey.defaultModel.maxRetries, timeoutMs: configOrApiKey.defaultModel.timeoutMs },
      configOrApiKey.defaultModel.providerOptions,
      configOrApiKey.defaultModel.requestCompression,
    );
  }

  if (typeof configOrApiKey === 'object') {
    return new AnthropicLLM(
      configOrApiKey.apiKey,
      configOrApiKey.model,
      configOrApiKey.baseUrl,
      (configOrApiKey.maxTokens && configOrApiKey.maxTokens > 0) ? configOrApiKey.maxTokens : DEFAULT_MAX_TOKENS,
      configOrApiKey.thinkingEffort,
      configOrApiKey.thinkingBudgetTokens,
      configOrApiKey.thinkingKeepTurns ?? 5,
      configOrApiKey.customHeaders,
      configOrApiKey.vision ?? false,
      { maxRetries: configOrApiKey.maxRetries, timeoutMs: configOrApiKey.timeoutMs },
      configOrApiKey.providerOptions,
      configOrApiKey.requestCompression,
    );
  }

  return new AnthropicLLM(configOrApiKey, modelName!, baseUrl);
}
