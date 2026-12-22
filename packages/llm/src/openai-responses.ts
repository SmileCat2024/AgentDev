/**
 * OpenAI Responses LLM 适配器
 *
 * 只负责把框架的 Message / Tool 编译为 Responses 输入，
 * 再把 Responses 输出收敛回 LLMResponse。
 */

import OpenAI from 'openai';
import type { AgentConfigFile, ModelConfig, CustomHeaderEntry, ThinkingEffort } from '@agentdevjs/core';
import { OPENAI_THINKING_EFFORTS } from '@agentdevjs/core';
import type { LLMClient, LLMResponse, LLMPhase, Message, Tool, ToolCall, UsageInfo, ThinkingBlock } from '@agentdevjs/core';
import { resolveCustomHeaders } from './custom-headers.js';
import { resolveImageDataUri } from './image-resolver.js';
import { sanitizeToolSchema } from './schema-sanitizer.js';
import { getRetryDelay, parseRetryAfter, shouldRetry, resolveModelCallPolicy, withIdleDeadline, throwIfAborted } from '@agentdevjs/core';
import { classifyAndWrapError } from '@agentdevjs/core';
import { initHttpClient } from './http-client.js';
import { emitRetryObservability } from './retry-observability.js';
import { normalizeApiBaseUrl } from './api-url.js';
import { createStreamSegmentTracker } from './stream-segments.js';
import { compressRequestBody, type RequestCompression } from './request-compression.js';

async function emitOpenAIResponsesComplete(charCount: number): Promise<void> {
  try {
    const { emitNotification, createLLMComplete } = await import('@agentdevjs/core');
    emitNotification(createLLMComplete(charCount));
  } catch {
    // Ignore notification failures.
  }
}

// 确保 HTTP 客户端基础设施（DNS 缓存、代理、连接池）在首次 fetch 前初始化
let httpClientInitPromise: Promise<void> | null = null;
function ensureHttpClientInitialized() {
  if (!httpClientInitPromise) {
    httpClientInitPromise = initHttpClient();
  }
  return httpClientInitPromise;
}

export function buildCodexRoutingHint(model: unknown, serviceTier: unknown): string {
  const tier = serviceTier === 'fast' ? 'priority' : serviceTier;
  return `model=${String(model || '')}${tier ? `;tier=${String(tier)}` : ''}`;
}

function resolveCustomRequestHeaders(headers: CustomHeaderEntry[] | undefined, profile: OpenAIResponsesProfile): CustomHeaderEntry[] {
  const entries = Array.isArray(headers) ? headers : [];
  return profile === 'codex'
    ? entries.filter((header) => header?.key?.trim().toLowerCase() !== 'x-codex-routing-hint')
    : entries;
}

function readCodexRoutingHint(body: unknown): string | null {
  if (typeof body !== 'string') return null;
  try {
    const request = JSON.parse(body);
    if (!request || typeof request !== 'object' || typeof request.model !== 'string') return null;
    return buildCodexRoutingHint(request.model, request.service_tier);
  } catch {
    return null;
  }
}

type ResponsesRequest = {
  model: string;
  instructions?: string;
  input: any[];
  tools?: Array<Record<string, unknown>>;
  tool_choice?: 'auto';
  max_output_tokens?: number;
  parallel_tool_calls?: boolean;
  reasoning?: Record<string, unknown>;
  previous_response_id?: string;
  store?: boolean;
  text?: Record<string, unknown>;
  include?: Array<string>;
  [key: string]: unknown;
};

export type OpenAIResponsesProfile = 'standard' | 'codex';

const DEFAULT_CODEX_INSTRUCTIONS = 'You are a helpful assistant.';

type ResponsesSnapshot = {
  output?: any[];
  output_text?: string;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
    input_tokens_details?: { cached_tokens?: number };
    output_tokens_details?: { reasoning_tokens?: number };
  };
  status?: string;
  incomplete_details?: { reason?: string } | null;
};

interface AccumulatedFunctionCall {
  call_id: string;
  name: string;
  arguments: string;
}

interface AccumulatedReasoning {
  id: string;
  summary: string[];
}

export class OpenAIResponsesLLM implements LLMClient {
  private client: OpenAI;
  private _modelName: string;
  private maxTokens?: number;
  private thinkingEffort?: ThinkingEffort;
  private thinkingBudgetTokens?: number;
  private providerOptions?: Record<string, unknown>;
  private customHeaders?: CustomHeaderEntry[];
  private visionEnabled: boolean;
  private responsesProfile: OpenAIResponsesProfile;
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
    apiKey: string,
    modelName: string = 'gpt-4o',
    baseUrl?: string,
    maxTokens?: number,
    thinkingEffort?: ThinkingEffort,
    thinkingBudgetTokens?: number,
    providerOptions?: Record<string, unknown>,
    customHeaders?: CustomHeaderEntry[],
    visionEnabled: boolean = false,
    responsesProfile: OpenAIResponsesProfile = 'standard',
    callPolicy?: { maxRetries?: number; timeoutMs?: number },
    private readonly requestCompression?: RequestCompression,
  ) {
    const resolved = resolveModelCallPolicy(callPolicy);
    this.maxRetries = resolved.maxRetries;
    this.deadlineMs = resolved.timeoutMs;
    this.firstTokenDeadlineMs = resolved.firstTokenTimeoutMs;
    const resolvedCustomHeaders = resolveCustomRequestHeaders(customHeaders, responsesProfile);
    this.client = new OpenAI({
      apiKey,
      baseURL: normalizeApiBaseUrl(baseUrl),
      // Always route through globalThis.fetch (see OpenAILLM for the reason:
      // the SDK's default node-fetch transport bypasses the host dispatcher
      // and therefore the proxy). Previously this was limited to presets with
      // custom headers or the codex profile, which made every other
      // OpenAI-protocol preset connect direct.
      fetch: async (input: any, init: any) => {
        init = init || {};
        const headers = new Headers(init.headers);
        for (const [k, v] of Object.entries(resolveCustomHeaders(resolvedCustomHeaders))) {
          headers.set(k, v);
        }
        const routingHint = this.responsesProfile === 'codex'
          ? readCodexRoutingHint(init.body)
          : null;
        if (routingHint) headers.set('x-codex-routing-hint', routingHint);
        // The OpenAI SDK has already serialized the body and sets its
        // own Content-Length.  Once a custom fetch forwards that header
        // through Undici's ProxyAgent, Undici 7 rejects it before the
        // request reaches the proxy (UND_ERR_INVALID_ARG).  Let the
        // final fetch implementation calculate it after header
        // injection instead.
        headers.delete('content-length');
        if (typeof init.body === 'string') {
          const compressedBody = await compressRequestBody(init.body, requestCompression);
          if (compressedBody) {
            init.body = compressedBody;
            headers.set('content-encoding', 'gzip');
          }
        }
        init.headers = headers;
        return globalThis.fetch(input, init);
      },
    });
    this._modelName = modelName;
    this.maxTokens = maxTokens;
    this.thinkingEffort = thinkingEffort;
    this.thinkingBudgetTokens = thinkingBudgetTokens;
    this.providerOptions = providerOptions;
    this.customHeaders = customHeaders;
    this.visionEnabled = visionEnabled;
    this.responsesProfile = responsesProfile;
    this.initPromise = ensureHttpClientInitialized();
  }

  async chat(messages: Message[], tools: Tool[], options?: { signal?: AbortSignal }): Promise<LLMResponse> {
    await this.initPromise;

    const compiled = compileContextForOpenAIResponses(messages, tools, {
      modelName: this._modelName,
      maxTokens: this.maxTokens,
      thinkingEffort: this.thinkingEffort,
      thinkingBudgetTokens: this.thinkingBudgetTokens,
      providerOptions: this.providerOptions,
      visionEnabled: this.visionEnabled,
      responsesProfile: this.responsesProfile,
    });
    let preferNonStreaming = false;
    // 空闲时限：首段（发出请求 → 第一个数据）用首段预算，之后用间隔预算；
    // 持续无数据达预算才中止，不进入重试
    const deadline = withIdleDeadline(options?.signal, this.deadlineMs, this.firstTokenDeadlineMs);
    const signal = deadline.signal;

    for (let attempt = 1; attempt <= this.maxRetries + 1; attempt++) {
      let sawAnyStreamEvent = false;
      try {
        // 检查中断信号（deadline 超时 → TimeoutError，外部取消 → AbortError）
        throwIfAborted(signal);
        // 新 attempt 开始视为活动：重试退避不占用空闲预算
        deadline.touch();

        if (preferNonStreaming) {
          return await this.createResponsesCompletion(compiled, options, Date.now(), attempt - 1);
        }

        // 请求计时：发出时刻在发起请求之前记，重试按每次请求各自计时
        const requestStartedAt = Date.now();
        const stream = this.client.responses.stream(
          {
            ...compiled,
            stream: true,
          } as any,
          { signal },
        );

        let content = '';
        let reasoning = '';
        let currentPhase: LLMPhase = 'content';
        let stopReason: string | null = null;
        let usageInfo: UsageInfo | null = null;
        let completedSnapshot: ResponsesSnapshot | null = null;
        let completedText = '';
        // 首个有效片段的到达时刻与类型（首字延迟 / 速度口径的依据）
        let firstTokenAt: number | undefined;
        let firstTokenKind: LLMPhase | undefined;
        // 流式分段追踪（速度口径要丢弃含歧义的第一段）
        const segmentTracker = createStreamSegmentTracker();

        const functionCalls = new Map<string, AccumulatedFunctionCall>();
        const reasoningItems = new Map<string, AccumulatedReasoning>();

        for await (const event of stream) {
          // 只有事件携带实际模型进展时才续命 deadline。空 delta、usage、ping
          // 等结构性事件不代表模型仍在生成，不能阻止 ReAct 循环超时收口。
          const hasMeaningfulProgress = event.type === 'response.output_text.delta'
            ? Boolean(extractTextDelta(event.delta))
            : event.type === 'response.function_call_arguments.delta'
              ? typeof event.delta === 'string' && event.delta.length > 0
              : event.type === 'response.function_call_arguments.done'
                ? Boolean(event.arguments)
                : event.type === 'response.output_item.added' || event.type === 'response.output_item.done'
                  ? event.item?.type === 'function_call'
                  : event.type === 'response.reasoning_summary.delta'
                    || event.type === 'response.reasoning_summary_text.delta'
                    ? Boolean(extractTextDelta(event.delta))
                    : event.type === 'response.reasoning_summary.done'
                      || event.type === 'response.reasoning_summary_text.done'
                      ? Boolean(event.text)
                      : false;
          // 本事件送出的生成字符数（仅增量事件计数，done / item 事件是整段快照，不重复计）
          let progressChars = 0;
          if (event.type === 'response.output_text.delta') {
            progressChars = extractTextDelta(event.delta).length;
          } else if (event.type === 'response.function_call_arguments.delta') {
            progressChars = typeof event.delta === 'string' ? event.delta.length : 0;
          } else if (event.type === 'response.reasoning_summary.delta' || event.type === 'response.reasoning_summary_text.delta') {
            progressChars = extractTextDelta(event.delta).length;
          }
          if (hasMeaningfulProgress) {
            deadline.touchData();
            const at = Date.now();
            segmentTracker.add(at, progressChars);
            if (firstTokenAt === undefined) {
              firstTokenAt = at;
              firstTokenKind = responsesProgressKind(event);
            }
          }
          sawAnyStreamEvent = true;
          throwIfAborted(signal);

          switch (event.type) {
            case 'response.output_text.delta': {
              const delta = String(event.delta || '');
              if (delta) {
                currentPhase = 'content';
                content += delta;
              }
              break;
            }
            case 'response.output_text.done': {
              completedText = String(event.text || completedText || '');
              break;
            }
            case 'response.function_call_arguments.delta': {
              const key = String(event.item_id || event.output_index);
              currentPhase = 'tool_calling';
              if (!functionCalls.has(key)) {
                functionCalls.set(key, {
                  call_id: '',
                  name: '',
                  arguments: '',
                });
              }
              functionCalls.get(key)!.arguments += String(event.delta || '');
              break;
            }
            case 'response.function_call_arguments.done': {
              const key = String(event.item_id || event.output_index);
              if (!functionCalls.has(key)) {
                functionCalls.set(key, {
                  call_id: '',
                  name: '',
                  arguments: '',
                });
              }
              functionCalls.get(key)!.arguments = String(event.arguments || functionCalls.get(key)!.arguments || '');
              break;
            }
            case 'response.output_item.added':
            case 'response.output_item.done': {
              const item = event.item || {};
              if (item.type === 'function_call') {
                const key = String(item.id || event.output_index);
                currentPhase = 'tool_calling';
                functionCalls.set(key, {
                  call_id: String(item.call_id || ''),
                  name: String(item.name || ''),
                  arguments: String(item.arguments || ''),
                });
              } else if (item.type === 'reasoning') {
                recordReasoningItem(reasoningItems, item);
              } else if (item.type === 'message' && event.type === 'response.output_item.done') {
                completedText = extractOutputMessageText(item) || completedText;
              }
              break;
            }
            case 'response.reasoning_summary.delta':
            case 'response.reasoning_summary_text.delta': {
              const key = String(event.item_id || event.output_index);
              if (!reasoningItems.has(key)) {
                reasoningItems.set(key, { id: String(event.item_id || ''), summary: [] });
              }
              const delta = extractTextDelta(event.delta);
              if (delta) {
                const entry = reasoningItems.get(key)!;
                if (entry.summary.length === 0) {
                  entry.summary.push(delta);
                } else {
                  entry.summary[entry.summary.length - 1] += delta;
                }
                currentPhase = 'thinking';
                reasoning += delta;
              }
              break;
            }
            case 'response.reasoning_summary.done': {
              const key = String(event.item_id || event.output_index);
              const text = String(event.text || '');
              if (!reasoningItems.has(key)) {
                reasoningItems.set(key, { id: String(event.item_id || ''), summary: [] });
              }
              const entry = reasoningItems.get(key)!;
              if (text) {
                entry.summary = [text];
                currentPhase = 'thinking';
                reasoning += text;
              }
              break;
            }
            case 'response.reasoning_summary_text.done': {
              const key = String(event.item_id || event.output_index);
              const text = String(event.text || '');
              if (!reasoningItems.has(key)) {
                reasoningItems.set(key, { id: String(event.item_id || ''), summary: [] });
              }
              const entry = reasoningItems.get(key)!;
              if (text) {
                entry.summary = [text];
                currentPhase = 'thinking';
                reasoning += text;
              }
              break;
            }
            case 'response.completed': {
              completedSnapshot = event.response as ResponsesSnapshot | null;
              stopReason = mapResponseStatusToStopReason(completedSnapshot);
              break;
            }
            case 'response.failed': {
              completedSnapshot = event.response as ResponsesSnapshot | null;
              stopReason = 'failed';
              break;
            }
            case 'response.incomplete': {
              completedSnapshot = event.response as ResponsesSnapshot | null;
              stopReason = mapResponseStatusToStopReason(completedSnapshot);
              break;
            }
            default:
              break;
          }

          try {
            const { emitNotification, createLLMCharCount } = await import('@agentdevjs/core');
            // 各 phase 独立计数：正文阶段不应延续思考阶段的累计值
            const phaseCharCount = currentPhase === 'thinking' ? reasoning.length : content.length;
            if (phaseCharCount > 0 || functionCalls.size > 0) {
              const toolNames = Array.from(functionCalls.values()).map(fc => fc.name).filter(Boolean);
              emitNotification(createLLMCharCount(phaseCharCount, currentPhase, {
                thinkingChars: reasoning.length,
                contentChars: content.length,
                toolCallCount: functionCalls.size,
                ...(toolNames.length > 0 ? { streamToolNames: toolNames } : {}),
              }));
            }
          } catch {
            // Ignore notification failures.
          }
        }

        // The SDK can end iteration after aborting its internal stream.
        throwIfAborted(signal);
        const parsedSnapshot = completedSnapshot ? parseOpenAIResponsesSnapshot(completedSnapshot) : null;
        if (parsedSnapshot?.usage) {
          usageInfo = parsedSnapshot.usage;
        }

        const parsedToolCalls = parsedSnapshot?.toolCalls?.length
          ? parsedSnapshot.toolCalls
          : finalizeToolCalls(functionCalls);
        const parsedThinkingBlocks = parsedSnapshot?.thinkingBlocks?.length
          ? parsedSnapshot.thinkingBlocks
          : finalizeThinkingBlocks(reasoningItems);
        // ChatGPT's Codex backend currently emits the actual message through
        // stream events but returns response.completed with output: []. Never
        // let that sparse terminal snapshot erase text already received.
        const finalContent = parsedSnapshot?.content || content || completedText;
        const finalReasoning = parsedSnapshot?.reasoning || reasoning;
        const finalStopReason = parsedSnapshot?.stopReason ?? stopReason;

        await emitOpenAIResponsesComplete(finalContent.length + finalReasoning.length);
        return {
          content: finalContent,
          ...(parsedToolCalls.length > 0 ? { toolCalls: parsedToolCalls } : {}),
          ...(finalReasoning ? { reasoning: finalReasoning } : {}),
          ...(parsedThinkingBlocks.length > 0 ? { thinkingBlocks: parsedThinkingBlocks } : {}),
          ...(usageInfo ? { usage: usageInfo } : {}),
          timing: {
            requestStartedAt,
            completedAt: Date.now(),
            ...(firstTokenAt !== undefined ? { firstTokenAt, firstTokenKind } : {}),
            ...segmentTracker.summary(),
            ...(attempt > 1 ? { adapterRetries: attempt - 1 } : {}),
          },
          stopReason: finalStopReason,
        };
      } catch (error) {
        // SDK may replace the abort reason; the request signal owns its origin.
        if (signal?.aborted) {
          if (options?.signal?.aborted) throwIfAborted(options.signal);
          throw classifyAndWrapError(signal.reason);
        }
        if (error instanceof DOMException && error.name === 'AbortError') {
          throw error;
        }
        if (error instanceof Error && error.name === 'AbortError') {
          throw error;
        }

        if (isEmptyResponsesStreamError(error) && !sawAnyStreamEvent) {
          preferNonStreaming = true;
          try {
            return await this.createResponsesCompletion(compiled, options, Date.now(), attempt - 1);
          } catch (fallbackError) {
            if (fallbackError instanceof DOMException && fallbackError.name === 'AbortError') {
              throw fallbackError;
            }
            if (fallbackError instanceof Error && fallbackError.name === 'AbortError') {
              throw fallbackError;
            }

            const fallbackStatus = (fallbackError as any)?.status as number | undefined;
            if (attempt <= this.maxRetries && shouldRetry(fallbackError, fallbackStatus)) {
              const retryAfterMs = parseRetryAfter((fallbackError as any)?.headers);
              const delayMs = getRetryDelay(attempt, retryAfterMs);
              await emitRetryObservability({
                attempt,
                maxRetries: this.maxRetries,
                delayMs,
                signal,
                error: fallbackError,
                status: fallbackStatus,
              });
              continue;
            }

            throw classifyAndWrapError(fallbackError, fallbackStatus);
          }
        }

        const status = (error as any)?.status as number | undefined;
        if (attempt <= this.maxRetries && shouldRetry(error, status)) {
          const retryAfterMs = parseRetryAfter((error as any)?.headers);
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

        throw classifyAndWrapError(error, status);
      }
    }

    throw new Error('OpenAI Responses API call failed after all retries');
  }

  private async createResponsesCompletion(
    compiled: ResponsesRequest,
    options?: { signal?: AbortSignal },
    requestStartedAt: number = Date.now(),
    adapterRetries: number = 0,
  ): Promise<LLMResponse> {
    const response = await this.client.responses.create(compiled as any, { signal: options?.signal } as any);
    const parsedSnapshot = parseOpenAIResponsesSnapshot(response as ResponsesSnapshot);

    return {
      content: parsedSnapshot.content,
      ...(parsedSnapshot.toolCalls.length > 0 ? { toolCalls: parsedSnapshot.toolCalls } : {}),
      ...(parsedSnapshot.reasoning ? { reasoning: parsedSnapshot.reasoning } : {}),
      ...(parsedSnapshot.thinkingBlocks.length > 0 ? { thinkingBlocks: parsedSnapshot.thinkingBlocks } : {}),
      ...(parsedSnapshot.usage ? { usage: parsedSnapshot.usage } : {}),
      // 非流式没有首片段时刻：首字延迟退化为整个请求时长
      timing: {
        requestStartedAt,
        completedAt: Date.now(),
        ...(adapterRetries > 0 ? { adapterRetries } : {}),
      },
      stopReason: parsedSnapshot.stopReason,
    };
  }
}

/**
 * Responses 流事件对应的进展类型（只在 hasMeaningfulProgress 为真的事件上调用）。
 */
function responsesProgressKind(event: { type?: string; item?: { type?: string } }): LLMPhase {
  const type = String(event?.type || '');
  if (type.startsWith('response.reasoning_summary')) return 'thinking';
  if (type === 'response.function_call_arguments.delta' || type === 'response.function_call_arguments.done') return 'tool_calling';
  if ((type === 'response.output_item.added' || type === 'response.output_item.done') && event.item?.type === 'function_call') return 'tool_calling';
  return 'content';
}

export interface CompileOpenAIResponsesOptions {
  modelName?: string;
  maxTokens?: number;
  thinkingEffort?: ThinkingEffort;
  thinkingBudgetTokens?: number;
  providerOptions?: Record<string, unknown>;
  visionEnabled?: boolean;
  responsesProfile?: OpenAIResponsesProfile;
}

export function compileContextForOpenAIResponses(
  messages: Message[],
  tools: Tool[],
  options: CompileOpenAIResponsesOptions = {},
): ResponsesRequest {
  const input: any[] = [];
  const responsesProfile = options.responsesProfile ?? 'standard';
  const codexInstructionParts: string[] = [];
  let reachedConversation = false;

  for (const message of messages) {
    if (!message) continue;

    if (message.role === 'system') {
      if (responsesProfile === 'codex' && !reachedConversation && !message.source) {
        const instruction = String(message.content ?? '').trim();
        if (instruction) codexInstructionParts.push(instruction);
        continue;
      }

      input.push({
        type: 'message',
        // ChatGPT's Codex endpoint only accepts the stable, leading system
        // identity through `instructions`. Runtime reminders can be injected
        // after the conversation starts without a `source` marker, so every
        // remaining system message must be replayed as user input.
        role: responsesProfile === 'codex' ? 'user' : 'system',
        content: [
          {
            type: 'input_text',
            text: String(message.content ?? ''),
          },
        ],
      });
      if (responsesProfile === 'codex') reachedConversation = true;
      continue;
    }

    reachedConversation = true;

    if (message.role === 'user') {
      const visionEnabled = options.visionEnabled ?? false;
      let textContent = String(message.content ?? '');

      // 处理图片
      if (message.images && message.images.length > 0) {
        if (visionEnabled) {
          // 视觉模式：生成 input_image 内容块
          const contentParts: any[] = [
            { type: 'input_text', text: textContent },
          ];
          for (const img of message.images) {
            const url = resolveImageDataUri(img) || img.source;
            if (url) {
              contentParts.push({ type: 'input_image', image_url: url, detail: 'auto' });
            }
          }
          input.push({ type: 'message', role: 'user', content: contentParts });
          continue;
        }
        // 非视觉模式：降级为文字占位符
        const placeholders = message.images
          .map(img => `【Image】${img.source || '(inline image)'}`)
          .join('\n');
        textContent = `${textContent}\n${placeholders}`;
      }

      input.push({
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: textContent }],
      });
      continue;
    }

    if (message.role === 'assistant') {
      const assistantItems = compileAssistantMessageToResponsesItems(message, responsesProfile);
      input.push(...assistantItems);
      continue;
    }

    if (message.role === 'tool') {
      if (!message.toolCallId) {
        throw new Error('OpenAI Responses compilation requires tool messages to include toolCallId');
      }
      input.push({
        type: 'function_call_output',
        call_id: message.toolCallId,
        output: String(message.content ?? ''),
      });
      // tool 消息附带图片：保守策略——追加一条 user 消息携带图片
      if (message.images && message.images.length > 0) {
        const visionEnabled = options.visionEnabled ?? false;
        if (visionEnabled) {
          const contentParts: any[] = [
            { type: 'input_text', text: `[Tool image result for ${message.toolCallId}]` },
          ];
          for (const img of message.images) {
            const url = resolveImageDataUri(img) || img.source;
            if (url) {
              contentParts.push({ type: 'input_image', image_url: url, detail: 'auto' });
            }
          }
          input.push({ type: 'message', role: 'user', content: contentParts });
        } else {
          const placeholders = message.images
            .map(img => `【Image】${img.source || '(inline image)'}`)
            .join('\n');
          input.push({
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: `[Tool image placeholders]\n${placeholders}` }],
          });
        }
      }
      continue;
    }

    input.push({
      type: 'message',
      role: 'user',
      content: [
        {
          type: 'input_text',
          text: String(message.content ?? ''),
        },
      ],
    });
  }

  const compiledTools = tools.length > 0
    ? tools.map((tool) => ({
        type: 'function',
        name: tool.name,
        description: tool.description,
        parameters: normalizeToolParameters(tool.parameters),
        strict: false,
      }))
    : undefined;

  const request: ResponsesRequest = {
    model: options.modelName || 'gpt-4o',
    input,
    ...(compiledTools ? { tools: compiledTools } : {}),
    ...(responsesProfile !== 'codex'
      && typeof options.maxTokens === 'number'
      && Number.isFinite(options.maxTokens)
      && options.maxTokens > 0
      ? { max_output_tokens: options.maxTokens }
      : {}),
    ...(tools.length > 0
      ? {
          parallel_tool_calls: true,
          ...(responsesProfile === 'codex' ? { tool_choice: 'auto' as const } : {}),
        }
      : {}),
    ...(options.thinkingEffort && OPENAI_THINKING_EFFORTS.includes(options.thinkingEffort)
      ? {
          reasoning: {
            effort: options.thinkingEffort,
            summary: 'auto',
          },
        }
      : typeof options.thinkingBudgetTokens === 'number' && options.thinkingBudgetTokens > 0
        ? {
            reasoning: {
              effort: mapThinkingBudgetToEffort(options.thinkingBudgetTokens),
              summary: 'auto',
            },
          }
        : {}),
    ...(options.providerOptions ?? {}),
  };

  if (responsesProfile === 'codex') {
    // ChatGPT's Codex endpoint uses a stricter Responses contract than the
    // public API. Keep these fields runtime-owned so generic provider options
    // cannot accidentally turn a valid OAuth request back into a 400.
    request.model = options.modelName || 'gpt-4o';
    request.instructions = codexInstructionParts.join('\n\n').trim() || DEFAULT_CODEX_INSTRUCTIONS;
    request.input = input;
    request.store = false;
  }

  return request;
}

function compileAssistantMessageToResponsesItems(
  message: Message,
  responsesProfile: OpenAIResponsesProfile,
): any[] {
  const items: any[] = [];

  // Reasoning summaries (message.reasoning / thinkingBlocks text) are display
  // data, not replayable input items, so neither profile emits a reasoning item
  // here. A valid replay needs the server-issued `rs_...` id together with its
  // `encrypted_content`; a synthetic id such as `reasoning-N` is rejected with
  // a 400 as soon as `store` is enabled (the default). Assistant messages below
  // also carry no `msg_...` id, which is what makes omitting the reasoning item
  // legal: if an assistant message ever gains an id, the matching reasoning item
  // must be replayed with it, otherwise OpenAI answers with
  // "message was provided without its required reasoning item".
  if (typeof message.content === 'string' && message.content.trim()) {
    items.push({
      type: 'message',
      role: 'assistant',
      content: [
        {
          type: 'output_text',
          text: message.content,
          ...(responsesProfile === 'standard' ? { annotations: [] } : {}),
        },
      ],
    });
  }

  if (Array.isArray(message.toolCalls)) {
    for (const toolCall of message.toolCalls) {
      items.push({
        type: 'function_call',
        call_id: toolCall.id,
        name: toolCall.name,
        arguments: JSON.stringify(toolCall.arguments ?? {}),
      });
    }
  }

  if (items.length === 0 && responsesProfile === 'standard') {
    items.push({
      type: 'message',
      role: 'assistant',
      content: [],
    });
  }

  return items;
}

function parseOpenAIResponsesSnapshot(snapshot: ResponsesSnapshot): {
  content: string;
  toolCalls: ToolCall[];
  reasoning?: string;
  thinkingBlocks: ThinkingBlock[];
  usage?: UsageInfo;
  stopReason: string | null;
} {
  const output = Array.isArray(snapshot?.output) ? snapshot.output : [];
  const contentParts: string[] = [];
  const reasoningParts: string[] = [];
  const toolCalls: ToolCall[] = [];
  const thinkingBlocks: ThinkingBlock[] = [];

  for (const item of output) {
    if (!item || typeof item !== 'object') continue;

    if (item.type === 'message' && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part?.type === 'output_text' && typeof part.text === 'string') {
          contentParts.push(part.text);
        }
      }
      continue;
    }

    if (item.type === 'function_call') {
      toolCalls.push({
        id: String(item.call_id || item.id || ''),
        name: String(item.name || ''),
        arguments: parseToolArguments(String(item.arguments || ''), item.name),
      });
      continue;
    }

    if (item.type === 'reasoning') {
      const summaryText = Array.isArray(item.summary)
        ? item.summary.map((part: any) => String(part?.text || '')).filter(Boolean).join('\n').trim()
        : '';
      if (summaryText) {
        reasoningParts.push(summaryText);
        thinkingBlocks.push({
          signature: String(item.id || ''),
          thinking: summaryText,
        });
      }
    }
  }

  const usage = snapshot.usage
    ? {
        inputTokens: Number(snapshot.usage.input_tokens || 0),
        outputTokens: Number(snapshot.usage.output_tokens || 0),
        totalTokens: Number(snapshot.usage.total_tokens || 0),
        ...(Number(snapshot.usage.input_tokens_details?.cached_tokens || 0) > 0
          ? { cacheReadTokens: Number(snapshot.usage.input_tokens_details?.cached_tokens || 0) }
          : {}),
        ...(Number(snapshot.usage.output_tokens_details?.reasoning_tokens || 0) > 0
          ? { reasoningTokens: Number(snapshot.usage.output_tokens_details?.reasoning_tokens || 0) }
          : {}),
      }
    : undefined;

  const content = typeof snapshot.output_text === 'string' && snapshot.output_text.trim()
    ? snapshot.output_text
    : contentParts.join('');

  return {
    content,
    toolCalls,
    ...(reasoningParts.length > 0 ? { reasoning: reasoningParts.join('\n') } : {}),
    thinkingBlocks,
    ...(usage ? { usage } : {}),
    stopReason: mapResponseStatusToStopReason(snapshot),
  };
}

function finalizeToolCalls(functionCalls: Map<string, AccumulatedFunctionCall>): ToolCall[] {
  return Array.from(functionCalls.values())
    .map((call) => ({
      id: call.call_id || call.name || `tool-${Math.random().toString(36).slice(2, 8)}`,
      name: call.name,
      arguments: parseToolArguments(call.arguments, call.name),
    }))
    .filter((call) => Boolean(call.name));
}

function finalizeThinkingBlocks(reasoningItems: Map<string, AccumulatedReasoning>): ThinkingBlock[] {
  return Array.from(reasoningItems.values())
    .map((item) => ({
      signature: item.id,
      thinking: item.summary.join('\n').trim(),
    }))
    .filter((block) => Boolean(block.signature) && Boolean(block.thinking));
}

function recordReasoningItem(
  reasoningItems: Map<string, AccumulatedReasoning>,
  item: { id?: string; summary?: Array<{ text?: string }> },
): void {
  const id = String(item?.id || '');
  if (!id) return;
  const summary = Array.isArray(item.summary)
    ? item.summary.map((part) => String(part?.text || '')).filter(Boolean)
    : [];
  if (!reasoningItems.has(id)) {
    reasoningItems.set(id, { id, summary: [] });
  }
  const entry = reasoningItems.get(id)!;
  if (summary.length > 0) {
    entry.summary = summary;
  }
}

function extractTextDelta(delta: unknown): string {
  if (typeof delta === 'string') return delta;
  if (delta && typeof delta === 'object' && 'text' in delta && typeof (delta as any).text === 'string') {
    return (delta as any).text;
  }
  return '';
}

function extractOutputMessageText(item: any): string {
  if (!Array.isArray(item?.content)) return '';
  return item.content
    .filter((part: any) => part?.type === 'output_text' && typeof part.text === 'string')
    .map((part: any) => part.text)
    .join('');
}

function mapThinkingBudgetToEffort(thinkingBudgetTokens: number): 'low' | 'medium' | 'high' {
  if (thinkingBudgetTokens >= 100000) return 'high';
  if (thinkingBudgetTokens >= 10000) return 'medium';
  return 'low';
}

function normalizeToolParameters(parameters: Record<string, any> | undefined): Record<string, unknown> {
  if (!parameters || typeof parameters !== 'object') {
    return { type: 'object', properties: {} };
  }
  return sanitizeToolSchema(parameters);
}

function parseToolArguments(raw: string, toolName?: string): Record<string, any> {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, any>;
    }
  } catch {
    // fall through
  }

  console.warn(
    `[OpenAI Responses] Failed to parse tool arguments${toolName ? ` for tool "${toolName}"` : ''}. ` +
    `Input length: ${trimmed.length}, preview: ${trimmed.slice(0, 200)}`,
  );
  return {};
}

function isEmptyResponsesStreamError(error: unknown): boolean {
  return error instanceof Error && /request ended without sending any events/i.test(error.message);
}

function mapResponseStatusToStopReason(snapshot: ResponsesSnapshot | null): string | null {
  if (!snapshot) return null;
  if (snapshot.status === 'incomplete') {
    const reason = snapshot.incomplete_details?.reason || 'incomplete';
    return reason === 'max_output_tokens' ? 'max_tokens' : reason;
  }
  if (snapshot.status === 'failed' || snapshot.status === 'cancelled') {
    return snapshot.status;
  }
  if (snapshot.status === 'completed') {
    if (Array.isArray(snapshot.output) && snapshot.output.some((item) => item?.type === 'function_call')) {
      return 'tool_calls';
    }
    return 'stop';
  }
  return snapshot.status || null;
}

export function createOpenAIResponsesLLM(config: AgentConfigFile): OpenAIResponsesLLM;
export function createOpenAIResponsesLLM(modelConfig: ModelConfig): OpenAIResponsesLLM;
export function createOpenAIResponsesLLM(
  apiKey: string,
  modelName: string,
  baseUrl?: string,
): OpenAIResponsesLLM;
export function createOpenAIResponsesLLM(
  configOrApiKey: AgentConfigFile | ModelConfig | string,
  modelName?: string,
  baseUrl?: string,
): OpenAIResponsesLLM {
  if (typeof configOrApiKey === 'object' && 'defaultModel' in configOrApiKey) {
    return new OpenAIResponsesLLM(
      configOrApiKey.defaultModel.apiKey,
      configOrApiKey.defaultModel.model,
      configOrApiKey.defaultModel.baseUrl,
      configOrApiKey.defaultModel.maxTokens,
      configOrApiKey.defaultModel.thinkingEffort,
      configOrApiKey.defaultModel.thinkingBudgetTokens,
      configOrApiKey.defaultModel.providerOptions,
      configOrApiKey.defaultModel.customHeaders,
      configOrApiKey.defaultModel.vision ?? false,
      configOrApiKey.defaultModel.responsesProfile ?? 'standard',
      { maxRetries: configOrApiKey.defaultModel.maxRetries, timeoutMs: configOrApiKey.defaultModel.timeoutMs },
      configOrApiKey.defaultModel.requestCompression,
    );
  }

  if (typeof configOrApiKey === 'object') {
    return new OpenAIResponsesLLM(
      configOrApiKey.apiKey,
      configOrApiKey.model,
      configOrApiKey.baseUrl,
      configOrApiKey.maxTokens,
      configOrApiKey.thinkingEffort,
      configOrApiKey.thinkingBudgetTokens,
      configOrApiKey.providerOptions,
      configOrApiKey.customHeaders,
      configOrApiKey.vision ?? false,
      configOrApiKey.responsesProfile ?? 'standard',
      { maxRetries: configOrApiKey.maxRetries, timeoutMs: configOrApiKey.timeoutMs },
      configOrApiKey.requestCompression,
    );
  }

  return new OpenAIResponsesLLM(configOrApiKey, modelName!, baseUrl);
}
