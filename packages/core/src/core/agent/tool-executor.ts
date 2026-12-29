/**
 * 工具执行器
 *
 * 封装单个工具的执行逻辑
 */

import type { ToolCall, ToolExecutionContext, ToolTerminationReason } from '../types.js';
import type { ToolRegistry } from '../tool.js';
import { createToolStart, emitNotification } from '../notification.js';
import { withMessageSource, type Context } from '../context.js';
import type { AgentFeature, ContextInjector } from '../feature.js';
import type { ToolContext, ToolResult, HookResult, ToolFinishedDecisionContext, ToolResultTransformContext } from '../lifecycle.js';
import type { ToolExecResult } from '../context.js';
import type { CallContinuationRequest } from '../continuation.js';
import type { HooksRegistry } from '../hooks-registry.js';
import { CoreLifecycle, normalizeDecision, Decision } from '../lifecycle.js';
import { createLogger, runWithLogScope } from '../logging.js';
import { executeToolWithTermination, toToolExecResult } from './tool-execution.js';

const logger = createLogger('agent.tool');

/**
 * 工具执行器类
 */
export class ToolExecutor {
  constructor(
    private tools: ToolRegistry,
    private contextInjectors: Array<{
      pattern: string | RegExp;
      injector: ContextInjector;
    }>,
    private parentAgent: any,
    private executeHookFn: (
      hookName: string,
      hookFn: () => Promise<any>,
      options: { input?: string; step?: number }
    ) => Promise<any>,
    private onToolUseFn: (ctx: ToolContext) => Promise<HookResult | undefined>,
    private onToolFinishedFn: (result: ToolResult) => Promise<void>,
    private hooksRegistry: HooksRegistry
  ) {}

  /**
   * effectiveCall 校验链（ADR-0023）。返回 undefined 表示通过；
   * 返回错误原因字符串表示失败（调用方放弃改写）。
   */
  private validateEffectiveCall(call: ToolCall, effective: ToolCall): string | undefined {
    if (effective.id !== call.id) {
      return `effectiveCall.id "${effective.id}" does not match original call id "${call.id}"`;
    }
    if (this.tools.get(call.name)?.rewritable !== true) {
      return `tool "${call.name}" is not declared rewritable`;
    }
    if (!this.tools.has(effective.name)) {
      return `rewrite target tool "${effective.name}" is not registered`;
    }
    return undefined;
  }

  /**
   * 执行单个工具
   */
  async execute(
    call: ToolCall,
    input: string,
    context: Context,
    step: number,
    _callIndex: number  // 用户交互序号
  ): Promise<ToolExecResult> {
    return await runWithLogScope({
      step,
      toolName: call.name,
      toolCallId: call.id,
      feature: this.tools.getSource(call.name),
      namespace: 'agent.tool',
      tags: [
        'tool',
        `tool:${call.name}`,
        ...(this.tools.getSource(call.name) ? [`feature:${this.tools.getSource(call.name)}`] : []),
      ],
    }, async () => {
      const tool = this.tools.get(call.name);
      const startTime = Date.now();

      const toolSource = this.tools.getSource(call.name);
      const toolContext = toolSource ? withMessageSource(context, toolSource) : context;
      const toolCtx: ToolContext = {
        call,
        tool: tool!,
        step,
        input,
        context: toolContext,
        getFeature: <T extends AgentFeature>(featureName: string): T | undefined => {
          return this.parentAgent.getFeature(featureName) as T | undefined;
        },
      };

      logger.info('Tool execution scheduled', {
        toolName: call.name,
        arguments: call.arguments,
        step,
      });

      if (tool && this.tools.isDisabled(call.name)) {
        const result: ToolResult = {
          success: false,
          data: null,
          error: 'This tool is currently disabled and cannot be used.',
          duration: Date.now() - startTime,
          call,
          tool,
          step,
          input,
          context: toolContext,
          getFeature: <T extends AgentFeature>(featureName: string): T | undefined => {
            return this.parentAgent.getFeature(featureName) as T | undefined;
          },
        };

        logger.warn('Tool execution blocked', {
          toolName: call.name,
          reason: result.error,
        });

        const errorResult: ToolExecResult = {
          success: false,
          result: { error: result.error },
        };

        await this.executeHookFn(
          'onToolFinished',
          () => this.onToolFinishedFn(result),
          { input, step }
        );

        const decisionCtx: ToolFinishedDecisionContext = {
          ...result,
          delivered: errorResult,
          toolName: call.name,
        };
        await this.hooksRegistry.executeVoid(CoreLifecycle.ToolFinished, decisionCtx);

        return errorResult;
      }

      // ========== ToolUse 正向钩子 ==========
      let blocked = false;
      let blockReason: string | undefined;

      const hookResult = await this.executeHookFn(
        'onToolUse',
        () => this.onToolUseFn(toolCtx),
        { input, step }
      );

      if (hookResult) {
        if (hookResult.action === 'block') {
          blocked = true;
          blockReason = hookResult.reason;
        }
        // action: 'allow' 或 undefined 都放行
      }

      // ========== ToolUse 反向钩子（流程控制）==========
      const useDecisionResult = await this.hooksRegistry.executeDecision(CoreLifecycle.ToolUse, toolCtx);
      const useDecision = normalizeDecision(useDecisionResult);

      // 处理反向钩子的决策
      if (useDecision === Decision.Deny) {
        blocked = true;
        blockReason = typeof useDecisionResult === 'object' && useDecisionResult.reason
          ? useDecisionResult.reason
          : 'Tool blocked by reverse hook';
      }

      const result: ToolResult = {
        success: false,
        data: null,
        error: this.tools.isDisabled(call.name)
          ? 'This tool is currently disabled and cannot be used.'
          : blockReason || (tool ? undefined : `Tool "${call.name}" not found`),
        duration: Date.now() - startTime,
        call,
        tool: tool!,
        step,
        input,
        context: toolContext,
        getFeature: <T extends AgentFeature>(featureName: string): T | undefined => {
          return this.parentAgent.getFeature(featureName) as T | undefined;
        },
      };

      if (blocked || !tool || this.tools.isDisabled(call.name)) {
        logger.warn('Tool execution blocked', {
          toolName: call.name,
          reason: result.error,
        });

        // 添加阻止结果到上下文
        const errorResult: ToolExecResult = {
          success: false,
          result: { error: result.error || 'Tool not found' },
        };

        // ========== ToolFinished 正向钩子 ==========
        await this.executeHookFn(
          'onToolFinished',
          () => this.onToolFinishedFn(result),
          { input, step }
        );

        // ========== ToolFinished 反向钩子（纯通知）==========
        const decisionCtx: ToolFinishedDecisionContext = {
          ...result,
          delivered: errorResult,
          toolName: call.name,
        };
        await this.hooksRegistry.executeVoid(CoreLifecycle.ToolFinished, decisionCtx);

        return errorResult;
      }

      let execResult: ToolExecResult;

      // 执行工具
      // 使用声明的上下文注入器
      let executionContext: ToolExecutionContext | undefined = undefined;

      for (const { pattern, injector } of this.contextInjectors) {
        if (typeof pattern === 'string' && pattern === call.name) {
          executionContext = { ...(executionContext ?? {}), ...injector(call) };
        } else if (pattern instanceof RegExp && pattern.test(call.name)) {
          executionContext = { ...(executionContext ?? {}), ...injector(call) };
        }
      }

      // 注入 continuation request sink（供控制工具使用）
      executionContext = {
        ...(executionContext ?? {}),
        registerContinuationRequest: (request: CallContinuationRequest) => {
          this.parentAgent.registerContinuationRequest(request);
        },
      };

      // 注入 callId 与终止原因查询函数（progress 配对 / 工具填写终止元数据）。
      // 纯增量注入：未声明 timeout 的工具不读取即无感；legacy 路径下
      // termination() 恒返回 null。
      executionContext = {
        ...executionContext,
        ...(call.id !== undefined ? { callId: call.id } : {}),
        termination: (): ToolTerminationReason | null => null,
      };

      const outcome = await executeToolWithTermination({
        tool,
        call,
        context: executionContext,
        ...(this.parentAgent._abortController?.signal
          ? { externalSignal: this.parentAgent._abortController.signal }
          : {}),
        execute: (executionContext) => {
          emitNotification(createToolStart(call.name, call.id));
          return tool.execute(call.arguments, executionContext);
        },
      });
      if (outcome.success) {
        result.success = true;
        result.data = outcome.data;
      } else {
        result.error = outcome.error;
      }
      execResult = toToolExecResult(outcome);

      // ========== ToolResultTransform 反向钩子（数据变换）==========
      // 在结果写入 context 前，允许 Feature 对结果进行变换（如截断、脱敏）。
      // 变换在 ToolFinished 通知之前执行，这样通知钩子看到的是最终结果。
      execResult = await this.hooksRegistry.executeTransform<ToolExecResult>(
        CoreLifecycle.ToolResultTransform,
        execResult,
        (current) => ({
          toolName: call.name,
          call,
          result: current,
          step,
        } satisfies ToolResultTransformContext),
      );

      // ========== 工具调用改写校验（ADR-0023）==========
      // 校验看到的是 ToolResultTransform 之后的最终结果。任一失败 → error 日志
      // + 放弃改写（剥离 effectiveCall）：历史按原始调用写入，结果原样，
      // 行为退回现状，不中断本轮。
      if (execResult.effectiveCall) {
        const failure = this.validateEffectiveCall(call, execResult.effectiveCall);
        if (failure) {
          logger.error('Tool call rewrite rejected', {
            event: 'tool.rewrite.rejected',
            toolName: call.name,
            reason: failure,
            original: { name: call.name, arguments: call.arguments },
            effective: { name: execResult.effectiveCall.name, arguments: execResult.effectiveCall.arguments },
          });
          delete execResult.effectiveCall;
        }
      }

      result.duration = Date.now() - startTime;

      // feature 事件流（C 项）：tool.executed 事件（scope 提供 feature/toolName context）
      logger.info(`tool ${call.name} executed`, {
        event: 'tool.executed',
        durationMs: result.duration,
        success: result.success,
      });

      try {
        const { emitNotification, createToolComplete } = await import('../notification.js');
        emitNotification(createToolComplete(call.name, result.success, result.duration, call.id));
      } catch {
        // Ignore notification failures.
      }

      // ========== ToolFinished 正向钩子 ==========
      await this.executeHookFn(
        'onToolFinished',
        () => this.onToolFinishedFn(result),
        { input, step }
      );

      // ========== ToolFinished 反向钩子（纯通知）==========
      const decisionCtx: ToolFinishedDecisionContext = {
        ...result,
        delivered: execResult,
        toolName: call.name,
      };
      await this.hooksRegistry.executeVoid(CoreLifecycle.ToolFinished, decisionCtx);

      if (result.success) {
        logger.info('Tool execution completed', {
          toolName: call.name,
          duration: result.duration,
        });
      } else {
        logger.error('Tool execution failed', {
          toolName: call.name,
          duration: result.duration,
          error: result.error,
        });
      }

      return execResult;
    });
  }
}
