/**
 * ReAct 循环收敛后的结构不变量（31de98c → 1dd5ffa → aa8e8c9 → 1af848d）。
 *
 * 收敛后的唯一事实：
 * - 轮次循环控制流只有 `src/core/loop/kernel.ts` 一份；
 * - `BasicAgent`（`src/core/agent/react-loop.ts`）与 `ThreadHost`
 *   （`src/core/thread-owned/host.ts`）各自只实现 `LoopPorts` 作为驱动。
 *
 * 本测试把上述结构事实固化在测试层，越界（在驱动里重写步循环、给内核加 `?.`、
 * 重新引入「对齐旧实现」供词注释、削弱端口必需性 / 判别式 Union）直接变红。
 */

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import type {
  ContinuationPort,
  HookSurfacePort,
  LoopPorts,
  ModelControlPort,
  StepPersistencePort,
  TurnControlPort,
} from '../../src/core/loop/ports.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC_CORE = join(HERE, '../../src/core');

function readCore(relativePath: string): string {
  return readFileSync(join(SRC_CORE, relativePath), 'utf8');
}

const HOST_SOURCE = readCore('thread-owned/host.ts');
const REACT_LOOP_SOURCE = readCore('agent/react-loop.ts');
const KERNEL_SOURCE = readCore('loop/kernel.ts');
const LOOP_DIR = join(SRC_CORE, 'loop');

/** 供词注释：把「旧实现」当作行为基准的任何措辞（大小写不敏感）。 */
const CONFESSION_COMMENT_PATTERN =
  /旧[ \t]*react-loop|对齐旧|同旧|与旧[^\n]*?一致|old[ \t]+react-loop|legacy loop/i;

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Expect<T extends true> = T;

/** `{} extends LoopPorts` 为 true 意味着存在可选成员（端口被削弱）。 */
type _LoopPortsHasNoOptionalMember = Expect<Equal<{} extends LoopPorts ? true : false, false>>;

/**
 * 映射后仍保留原键名的键集合：成员类型接受 undefined（或本身可选）的键会被
 * 剔除，于是逐键断言 `_RequiredKeys[K] === K` 即可证明成员不接受 undefined。
 */
type _RequiredKeys = {
  [K in keyof LoopPorts]-?: undefined extends LoopPorts[K] ? never : K;
};

type _RequiredCommitAssistant = Expect<Equal<_RequiredKeys['commitAssistant'], 'commitAssistant'>>;
type _RequiredCommitToolResults = Expect<Equal<_RequiredKeys['commitToolResults'], 'commitToolResults'>>;
type _RequiredRunToolBatch = Expect<Equal<_RequiredKeys['runToolBatch'], 'runToolBatch'>>;
type _RequiredEmitError = Expect<Equal<_RequiredKeys['emitError'], 'emitError'>>;
type _RequiredDrainPendingInputs = Expect<Equal<_RequiredKeys['drainPendingInputs'], 'drainPendingInputs'>>;
type _RequiredStepPersistence = Expect<Equal<_RequiredKeys['stepPersistence'], 'stepPersistence'>>;
type _RequiredTurnControl = Expect<Equal<_RequiredKeys['turnControl'], 'turnControl'>>;
type _RequiredHookSurface = Expect<Equal<_RequiredKeys['hookSurface'], 'hookSurface'>>;
type _RequiredContinuation = Expect<Equal<_RequiredKeys['continuation'], 'continuation'>>;
type _RequiredModelControl = Expect<Equal<_RequiredKeys['modelControl'], 'modelControl'>>;
type _RequiredObservation = Expect<Equal<_RequiredKeys['observation'], 'observation'>>;
type _RequiredBudget = Expect<Equal<_RequiredKeys['budget'], 'budget'>>;
type _RequiredTranscript = Expect<Equal<_RequiredKeys['transcript'], 'transcript'>>;

describe('loop structure invariants', () => {
  it('host.ts 不得包含步循环（ThreadHost 只是 LoopPorts 驱动）', () => {
    expect(
      HOST_SOURCE,
      '违反了「步循环唯一实现于 loop/kernel.ts」约束：ThreadHost 只是 LoopPorts 驱动，'
        + '在 host.ts 里重写步循环会形成第二份控制流。',
    ).not.toMatch(/for\s*\(\s*let\s+step\b/);
  });

  it('host.ts 与 react-loop.ts 不得出现「对齐旧实现」类供词注释', () => {
    expect(
      HOST_SOURCE,
      '违反了「不留旧实现对齐痕迹」约束：收敛后旧实现已删除，以旧实现为准的供词注释'
        + '会诱导后来者把内核行为改回旧语义。',
    ).not.toMatch(CONFESSION_COMMENT_PATTERN);
    expect(
      REACT_LOOP_SOURCE,
      '违反了「不留旧实现对齐痕迹」约束：收敛后旧实现已删除，以旧实现为准的供词注释'
        + '会诱导后来者把内核行为改回旧语义。',
    ).not.toMatch(CONFESSION_COMMENT_PATTERN);
  });

  it('loop/kernel.ts 不得使用可选链 ?.（端口全部是必需成员）', () => {
    expect(
      KERNEL_SOURCE,
      '违反了「端口全部必需」约束：内核里的 ?. 意味着端口定义被削弱，'
        + '能力缺席应经判别式 Union 的 variant 表达。',
    ).not.toContain('?.');
  });

  it('loop/*.ts 不得残留「旧 / legacy / new-side / LegacyParity」措辞', () => {
    const forbidden = /旧|legacy|new-side|LegacyParity/i;
    const files = readdirSync(LOOP_DIR).filter((name) => name.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const source = readFileSync(join(LOOP_DIR, file), 'utf8');
      expect(
        source,
        `违反了「内核层不承载收敛过程措辞」约束：loop/${file} 出现旧实现/新旧对照词汇，`
          + '内核只表达当前语义。',
      ).not.toMatch(forbidden);
    }
  });

  it('ports.ts 的 5 个固有差异端口保持判别式 Union', () => {
    expect(
      true as Expect<Equal<StepPersistencePort['kind'], 'checkpoint' | 'none'>>,
      '违反了「固有差异用判别式 Union 表达」约束：stepPersistence 只能有 checkpoint / none 两个 variant。',
    ).toBe(true);
    expect(
      true as Expect<Equal<TurnControlPort['kind'], 'authority' | 'abort'>>,
      '违反了「固有差异用判别式 Union 表达」约束：turnControl 只能有 authority / abort 两个 variant。',
    ).toBe(true);
    expect(
      true as Expect<Equal<HookSurfacePort['kind'], 'forward' | 'reverse-only'>>,
      '违反了「固有差异用判别式 Union 表达」约束：hookSurface 只能有 forward / reverse-only 两个 variant。',
    ).toBe(true);
    expect(
      true as Expect<Equal<ContinuationPort['kind'], 'peek' | 'none'>>,
      '违反了「固有差异用判别式 Union 表达」约束：continuation 只能有 peek / none 两个 variant。',
    ).toBe(true);
    expect(
      true as Expect<Equal<ModelControlPort['kind'], 'hot-swap' | 'readonly'>>,
      '违反了「固有差异用判别式 Union 表达」约束：modelControl 只能有 hot-swap / readonly 两个 variant。',
    ).toBe(true);
  });

  it('LoopPorts 的 13 个成员全部为必需（无可选成员、不接受 undefined）', () => {
    const reasons = '违反了「端口全部必需」约束：能力缺席由 variant 表达，不用可选成员或 undefined 隐藏。';
    expect(true as Expect<Equal<{} extends LoopPorts ? true : false, false>>, reasons).toBe(true);
    expect(true as _RequiredCommitAssistant, `${reasons}（commitAssistant）`).toBe(true);
    expect(true as _RequiredCommitToolResults, `${reasons}（commitToolResults）`).toBe(true);
    expect(true as _RequiredRunToolBatch, `${reasons}（runToolBatch）`).toBe(true);
    expect(true as _RequiredEmitError, `${reasons}（emitError）`).toBe(true);
    expect(true as _RequiredDrainPendingInputs, `${reasons}（drainPendingInputs）`).toBe(true);
    expect(true as _RequiredStepPersistence, `${reasons}（stepPersistence）`).toBe(true);
    expect(true as _RequiredTurnControl, `${reasons}（turnControl）`).toBe(true);
    expect(true as _RequiredHookSurface, `${reasons}（hookSurface）`).toBe(true);
    expect(true as _RequiredContinuation, `${reasons}（continuation）`).toBe(true);
    expect(true as _RequiredModelControl, `${reasons}（modelControl）`).toBe(true);
    expect(true as _RequiredObservation, `${reasons}（observation）`).toBe(true);
    expect(true as _RequiredBudget, `${reasons}（budget）`).toBe(true);
    expect(true as _RequiredTranscript, `${reasons}（transcript）`).toBe(true);
  });

  it('host.ts 与 react-loop.ts 都驱动 runLoop 且不定义 stepLoop', () => {
    for (const [label, source] of [
      ['thread-owned/host.ts', HOST_SOURCE],
      ['agent/react-loop.ts', REACT_LOOP_SOURCE],
    ] as const) {
      expect(
        /import[^\n]*\brunLoop\b/.test(source),
        `违反了「驱动只实现 LoopPorts 并调用共享内核」约束：${label} 没有引入 runLoop。`,
      ).toBe(true);
      expect(
        /\brunLoop\s*\(/.test(source),
        `违反了「驱动只实现 LoopPorts 并调用共享内核」约束：${label} 没有调用 runLoop。`,
      ).toBe(true);
      expect(
        source,
        `违反了「步循环唯一实现于 loop/kernel.ts」约束：${label} 不得定义名为 stepLoop 的函数。`,
      ).not.toMatch(/\bstepLoop\b/);
    }
  });
});
