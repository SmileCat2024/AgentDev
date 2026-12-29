/**
 * ThreadHost 受控 Context 写入权。
 *
 * Feature 只允许在框架派发的钩子/激活/元数据回调执行期间向当前 Session 的
 * 工作上下文追加消息；窗口结束即撤销。保留旧引用、异步晚写与 facade 旁路
 * 拿到的视图都不能污染上下文，正常在钩子内 `await` 后追加仍然有效。
 *
 * 该守卫只服务于 ThreadHost 工作副本；账本前缀的提交与恢复仍在宿主内部
 * 使用原始 Context 完成，不经过这些视图。
 */

import type { Context } from '../context.js';
import type { Message } from '../types.js';

export class ContextWriteDeniedError extends Error {
  readonly code = 'context_write_denied';

  constructor(message = 'context write is not authorized in this context view') {
    super(message);
    this.name = 'ContextWriteDeniedError';
  }
}

/** 可在钩子窗口内追加消息的方法（只追加）。 */
const APPEND_METHODS = new Set<string>([
  'add',
  'addAll',
  'replayMessage',
  'addAssistantMessage',
  'addToolMessage',
  'addSerializedToolMessage',
  'addSystemMessage',
  'addUserMessage',
]);

/** 会改写结构/历史的方法：任何 Feature 视图都不允许（框架内部用原始 Context）。 */
const STRUCTURAL_METHODS = new Set<string>([
  'clear',
  'apply',
  'rewriteToolCall',
  'restore',
  'truncateToBoundary',
  'restoreTombstone',
]);

/** Context 内部可变状态字段：视图不得直接读写。 */
const INTERNAL_FIELDS = new Set<string>([
  'messages',
  'enrichedMessages',
  'indexes',
  'sequence',
  'generation',
  'tombstones',
  'tombstoneSeq',
]);

export interface ContextWriteGuardState {
  active: boolean;
}

export interface ContextWriteWindow {
  readonly guard: ContextWriteGuardState;
  revoke(): void;
}

export function createContextWriteWindow(): ContextWriteWindow {
  const guard: ContextWriteGuardState = { active: true };
  return {
    guard,
    revoke(): void {
      guard.active = false;
    },
  };
}

function cloneReadableValue<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

function createContextView(
  base: Context,
  guard: ContextWriteGuardState | null,
): Context {
  const view: Context = new Proxy(base, {
    get(target, property, _receiver) {
      if (typeof property === 'string' && INTERNAL_FIELDS.has(property)) {
        throw new ContextWriteDeniedError(
          `context internal state "${property}" is not accessible through a host context view`,
        );
      }
      if (typeof property === 'string' && STRUCTURAL_METHODS.has(property)) {
        return () => {
          throw new ContextWriteDeniedError(
            `context mutation "${property}" is not permitted through a host context view`,
          );
        };
      }
      if (typeof property === 'string' && APPEND_METHODS.has(property)) {
        return (...args: unknown[]) => {
          if (guard === null) {
            throw new ContextWriteDeniedError(
              `context write "${property}" is not permitted through a read-only host context view`,
            );
          }
          if (!guard.active) {
            throw new ContextWriteDeniedError(
              `context write "${property}" is outside the active hook invocation window`,
            );
          }
          const method = (target as unknown as Record<string, (...values: unknown[]) => unknown>)[property];
          const result = method.apply(target, args);
          return result === target ? view : result;
        };
      }
      // 读方法：返回克隆，避免通过读回对象反向修改工作上下文。
      if (property === 'getLast' || property === 'slice' || property === 'filter') {
        return (...args: unknown[]) => {
          const all = target.getAll();
          if (property === 'getLast') return all[all.length - 1];
          if (property === 'slice') {
            return cloneReadableValue((all as unknown as { slice: (...a: unknown[]) => Message[] }).slice(...args));
          }
          const predicate = args[0] as (message: Message) => boolean;
          return cloneReadableValue(all.filter(predicate));
        };
      }
      if (property === 'getAllEnriched') {
        return () => cloneReadableValue(target.getAllEnriched());
      }
      if (property === 'getByTurn' || property === 'getRecent') {
        return (...args: unknown[]) => {
          const value = (target as unknown as Record<string, (...values: unknown[]) => unknown>)[property]
            .apply(target, args);
          return cloneReadableValue(value);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
    set(target, property) {
      throw new ContextWriteDeniedError(
        `direct context property write "${String(property)}" is not permitted through a host context view`,
      );
    },
    defineProperty(target, property) {
      throw new ContextWriteDeniedError(
        `context property definition "${String(property)}" is not permitted through a host context view`,
      );
    },
    deleteProperty(target, property) {
      throw new ContextWriteDeniedError(
        `context property deletion "${String(property)}" is not permitted through a host context view`,
      );
    },
  });
  return view;
}

/** 钩子窗口内的可写（仅追加）Context 视图。窗口撤销后追加方法显式失败。 */
export function createGuardedContextView(
  base: Context,
  guard: ContextWriteGuardState,
): Context {
  return createContextView(base, guard);
}

/** 给宿主/facade 暴露的只读 Context 视图：可读，不可追加，不可结构改写。 */
export function createReadOnlyContextView(base: Context): Context {
  return createContextView(base, null);
}
