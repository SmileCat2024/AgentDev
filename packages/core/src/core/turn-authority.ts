/**
 * 轮次继续权（ADR-0066 决策 1）。
 *
 * 一轮一个对象，回答「这一轮是否还允许继续」，只能从「有」到「无」。
 * 它不承载执行细节，只承载撤销事实；执行段的中止信号、Feature 的接手与
 * 收口通知、后台工作的唤醒门禁都从这里派生。
 */

/** 收口钩子的默认等待预算（毫秒）。 */
export const TURN_SETTLED_HOOK_BUDGET_DEFAULT_MS = 2000;

/** 一次撤销的事实记录。 */
export interface TurnRevocation {
  readonly turnId: string;
  /** 首次撤销时申报的原因；未申报为 null。框架不解释该值。 */
  readonly cause: string | null;
  readonly revokedAt: number;
  /** 撤销时是否有执行段正在运行。 */
  readonly callActive: boolean;
}

/**
 * 轮次继续权（ADR-0066 决策 1）：一轮一张，只能从「有」到「无」。
 * 它是「本轮是否被打断」的唯一持有者：执行段的中止信号、Feature 的接手与收口通知、
 * 后台工作的唤醒门禁都从它派生，其他层不得另行维护打断标志。
 */
export class TurnAuthority {
  readonly turnId: string;
  private _revocation: TurnRevocation | null = null;

  constructor(turnId: string) { this.turnId = turnId; }

  get revoked(): boolean { return this._revocation !== null; }
  get revocation(): TurnRevocation | null { return this._revocation; }

  /** 首次调用翻转并返回撤销记录；已撤销返回 null（原因以首次为准，不被覆盖）。 */
  revoke(cause: string | null, callActive: boolean): TurnRevocation | null {
    if (this._revocation) return null;
    this._revocation = { turnId: this.turnId, cause, revokedAt: Date.now(), callActive };
    return this._revocation;
  }
}

/** 对外只读视图：宿主与测试读取继续权状态，不能经它撤销。 */
export type TurnAuthorityView = Readonly<Pick<TurnAuthority, 'turnId' | 'revoked' | 'revocation'>>;
