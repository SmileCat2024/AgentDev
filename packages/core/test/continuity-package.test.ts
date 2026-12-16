/**
 * ADR-0074 D7/D8：接续包单一 schema 与 continuity 协议层测试。
 *
 * 覆盖：
 * - 规范包序列化 / 解析往返；
 * - schemaVersion 必填、版本不符直接拒绝（不迁移、不降级）；
 * - 宿主簿记段独立、消费方不依赖；
 * - 旧版包仅经单一传统入口兼容读取（纯文本兜底退役）；
 * - 协议描述符校验与按 protocol 注册的适配器（导出 / 导入路径）；
 * - trim / summary 产物同构（字段形状一致，差异仅在内容）。
 */

import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { Context } from '../src/core/context.js';
import { placeContextSeed } from '../src/core/context-seed.js';
import {
  CONTINUITY_PACKAGE_SCHEMA_VERSION,
  LEGACY_CONTINUITY_SCHEMA_VERSION,
  ContinuityPackageValidationError,
  ContinuityPackageVersionError,
  validateContinuityPackage,
  parseContinuityPackage,
  serializeContinuityPackage,
  type ContinuityPackage,
} from '../src/core/continuity/package.js';
import { parseLegacyContinuityPackage } from '../src/core/continuity/legacy.js';
import {
  CONTINUITY_FIELD_KEY,
  validateContinuityDescriptor,
} from '../src/core/continuity/participant.js';
import {
  ContinuityProtocolRegistry,
  exportContinuityStates,
} from '../src/core/continuity/protocol.js';
import { importContextContinuityStates } from '../src/core/context-construction.js';
import {
  TrimTranscriptTransformation,
  SummaryTransformation,
} from '../src/core/continuity/transforms/index.js';
import type { AgentSessionSnapshot } from '../src/core/session-store.js';
import type { AgentFeature, FeatureStateSnapshot, RestoreContext, RestoreOrigin } from '../src/core/feature.js';
import type { TransformContext } from '../src/core/continuity/index.js';

const CUSTOM_PROTOCOL = 'test.continuity.package.protocol.v1';

function makeFullPackage(): ContinuityPackage {
  return {
    schemaVersion: CONTINUITY_PACKAGE_SCHEMA_VERSION,
    content: {
      seedMessages: [
        { role: 'user', content: 'hello', turn: 1 },
        { role: 'assistant', content: 'world', turn: 2 },
      ],
      seedBoundary: {
        seedMessageCount: 2,
        appendedInjection: [{ kind: 'summary', messageIndex: 1 }],
      },
      sourceSummary: 'summary text',
      importantFiles: ['a.ts', 'b.ts'],
      importantSkills: ['demo-skill'],
      fileRanges: { 'a.ts': '1-10' },
      appendix: { kind: 'recent-user-input', content: 'recent input' },
    },
    states: [
      {
        featureName: 'demo',
        protocol: CUSTOM_PROTOCOL,
        state: { count: 2, items: ['x'] },
        mode: 'trim-transcript',
        importMode: 'replace',
      },
    ],
    identity: {
      packageId: 'pkg-1',
      sourceSessionId: 'source-session-1',
      mode: 'trim-transcript',
      sourceCallIndex: 4,
    },
    bookkeeping: {
      policy: { keep: 3 },
      stats: { kept: 2 },
      sourcePath: '/tmp/source.json',
      audit: { by: 'host' },
    },
  };
}

describe('连续性边界：接续包单一 schema', () => {
  it('序列化 / 解析往返保持规范结构', () => {
    const pkg = makeFullPackage();
    const text = serializeContinuityPackage(pkg);
    const parsed = parseContinuityPackage(text);
    assert.deepEqual(parsed, pkg);

    // 对象入口与字符串入口等价
    assert.deepEqual(parseContinuityPackage({ ...pkg }), pkg);
  });

  it('schemaVersion 必填，非数值直接校验失败', () => {
    const pkg = makeFullPackage() as any;
    delete pkg.schemaVersion;
    assert.throws(() => validateContinuityPackage(pkg), ContinuityPackageValidationError);
    assert.throws(
      () => validateContinuityPackage({ ...makeFullPackage(), schemaVersion: '2' }),
      ContinuityPackageValidationError,
    );
  });

  it('版本不符或未知直接拒绝，不做迁移也不静默降级', () => {
    for (const version of [0, 1, 3, 99]) {
      assert.throws(
        () => validateContinuityPackage({ ...makeFullPackage(), schemaVersion: version }),
        (error: unknown) => error instanceof ContinuityPackageVersionError
          && error.schemaVersion === version
          && error.expectedSchemaVersion === CONTINUITY_PACKAGE_SCHEMA_VERSION,
      );
    }
    assert.throws(
      () => parseContinuityPackage(JSON.stringify({ ...makeFullPackage(), schemaVersion: 3 })),
      ContinuityPackageVersionError,
    );
    assert.throws(
      () => serializeContinuityPackage({ ...makeFullPackage(), schemaVersion: 1 }),
      ContinuityPackageVersionError,
    );
  });

  it('非法 JSON 与未知字段直接拒绝', () => {
    assert.throws(() => parseContinuityPackage('{not json'), ContinuityPackageValidationError);
    assert.throws(() => parseContinuityPackage('纯文本摘要'), ContinuityPackageValidationError);
    assert.throws(
      () => validateContinuityPackage({ ...makeFullPackage(), summaryText: 'fallback' }),
      ContinuityPackageValidationError,
    );
    assert.throws(
      () => validateContinuityPackage({
        ...makeFullPackage(),
        content: { ...makeFullPackage().content, handoffSummary: 'fallback' },
      }),
      ContinuityPackageValidationError,
    );
    assert.throws(
      () => validateContinuityPackage({
        ...makeFullPackage(),
        content: { ...makeFullPackage().content, sourceSummary: 123 },
      }),
      ContinuityPackageValidationError,
    );
    assert.throws(
      () => validateContinuityPackage({
        ...makeFullPackage(),
        content: {
          ...makeFullPackage().content,
          seedBoundary: { seedMessageCount: 99, appendedInjection: [] },
        },
      }),
      ContinuityPackageValidationError,
    );
  });

  it('宿主簿记段可选、内部字段不校验，且不参与消费', () => {
    const pkg = makeFullPackage();
    const withoutBookkeeping = validateContinuityPackage({
      schemaVersion: pkg.schemaVersion,
      content: pkg.content,
      states: pkg.states,
      identity: pkg.identity,
    });
    assert.equal(withoutBookkeeping.bookkeeping, undefined);

    // bookkeeping 内任意字段都被接受
    const withArbitrary = validateContinuityPackage({
      ...pkg,
      bookkeeping: {
        anything: true,
        nested: { deep: [1, 2, 3] },
        sourceSummary: 'BOOKKEEPING_SUMMARY',
        states: [{ featureName: 'fake' }],
      },
    });
    assert.equal(withArbitrary.content.sourceSummary, 'summary text');
    assert.equal(withArbitrary.states.length, 1);
    assert.equal(withArbitrary.states[0].featureName, 'demo');

    // 种子安放只读 content / identity，不读 bookkeeping
    const summaryOnly = validateContinuityPackage({
      schemaVersion: CONTINUITY_PACKAGE_SCHEMA_VERSION,
      content: { seedMessages: [], sourceSummary: 'summary text' },
      states: [],
      identity: { sourceSessionId: 'source-summary', mode: 'summary-message', sourceCallIndex: 4 },
      bookkeeping: {
        sourceSummary: 'BOOKKEEPING_SUMMARY',
        content: { sourceSummary: 'BOOKKEEPING_CONTENT' },
        states: [{ featureName: 'fake' }],
      },
    });
    const context = new Context();
    const result = placeContextSeed(
      context,
      { package: summaryOnly },
      { callIndex: 0 },
    );
    assert.equal(result.placed, true);
    assert.equal(result.callIndex, 5);
    const contents = context.getAll().map(message => String(message.content));
    assert.ok(contents.some(text => text.includes('summary text')));
    assert.ok(!contents.some(text => text.includes('BOOKKEEPING_SUMMARY')));
    assert.ok(!contents.some(text => text.includes('bookkeeping')));
  });

  it('旧版 v1 只在显式传统入口兼容读取，归一化为当前 schema', () => {
    const legacy = {
      schemaVersion: LEGACY_CONTINUITY_SCHEMA_VERSION,
      packageId: 'old-pkg',
      sourceSessionId: 'old-session',
      mode: 'summarized-nine-section',
      sourceCallIndex: 2,
      seedMessages: [
        { role: 'user', content: 'old user', turn: 0 },
        { role: 'assistant', content: 'old assistant' },
      ],
      sourceSummary: 'old summary',
      compactOutput: {
        sessionTitle: 'old title',
        importantFiles: ['old.ts'],
        importantSkills: ['old-skill'],
        fileRanges: { 'old.ts': '1-3' },
      },
      featureContinuity: {
        mode: 'continuity-old',
        states: [
          { featureName: 'todo', protocol: 'test.legacy.protocol.v1', state: { tasks: [] }, importMode: 'merge' },
        ],
      },
      appendix: { kind: 'recent-user-input', content: 'old appendix' },
      policy: { preserveToolNames: [] },
      exportedAt: '2026-01-01T00:00:00.000Z',
    };

    const normalized = parseLegacyContinuityPackage(JSON.stringify(legacy));
    assert.equal(normalized.schemaVersion, CONTINUITY_PACKAGE_SCHEMA_VERSION);
    assert.equal(normalized.identity.packageId, 'old-pkg');
    assert.equal(normalized.identity.sourceSessionId, 'old-session');
    assert.equal(normalized.identity.mode, 'summarized-nine-section');
    assert.equal(normalized.identity.sourceCallIndex, 2);
    assert.equal(normalized.content.sourceSummary, 'old summary');
    assert.deepEqual(normalized.content.importantFiles, ['old.ts']);
    assert.deepEqual(normalized.content.importantSkills, ['old-skill']);
    assert.deepEqual(normalized.content.fileRanges, { 'old.ts': '1-3' });
    assert.equal(normalized.content.seedMessages.length, 2);
    assert.equal(normalized.content.appendix?.content, 'old appendix');
    assert.equal(normalized.states[0].featureName, 'todo');
    assert.equal(normalized.states[0].importMode, 'merge');
    // 宿主簿记保留在独立段，不混入 content/identity
    assert.ok(normalized.bookkeeping);
    assert.deepEqual(normalized.bookkeeping?.policy, { preserveToolNames: [] });
    assert.equal(normalized.bookkeeping?.exportedAt, '2026-01-01T00:00:00.000Z');
    // compactOutput 作为资产来源被整体消费，其中的宿主簿记字段 sessionTitle 要带出
    assert.equal(normalized.bookkeeping?.sessionTitle, 'old title');
  });

  it('传统入口拒绝对非 v1 与纯文本兜底', () => {
    assert.throws(() => parseLegacyContinuityPackage('plain summary text'), ContinuityPackageValidationError);
    assert.throws(
      () => parseLegacyContinuityPackage(JSON.stringify({ schemaVersion: 2 })),
      ContinuityPackageVersionError,
    );
    assert.throws(
      () => parseLegacyContinuityPackage(JSON.stringify({ handoffSummary: 'fallback' })),
      ContinuityPackageVersionError,
    );
  });
});

describe('连续性边界：协议校验与适配器注册面', () => {
  it('descriptor 校验：protocol 必填非空，importMode 仅 replace / merge', () => {
    assert.deepEqual(validateContinuityDescriptor({ protocol: ' p1 ' }), { protocol: 'p1', importMode: 'replace' });
    assert.deepEqual(validateContinuityDescriptor({ protocol: 'p1', importMode: 'merge' }), { protocol: 'p1', importMode: 'merge' });
    assert.equal(validateContinuityDescriptor({}), null);
    assert.equal(validateContinuityDescriptor({ protocol: '' }), null);
    assert.equal(validateContinuityDescriptor({ protocol: 'p1', importMode: 'append' }), null);
    assert.equal(validateContinuityDescriptor(null), null);
    assert.equal(validateContinuityDescriptor('p1'), null);
  });

  it('注册表按 protocol 分派 export/import adapter，未登记走透传', () => {
    const registry = new ContinuityProtocolRegistry();
    registry.register(CUSTOM_PROTOCOL, {
      exportAdapter: raw => ({ extracted: (raw as Record<string, unknown>).value, dropped: true }),
      importAdapter: (state, options) => ({
        ...(state as Record<string, unknown>),
        metadata: { mode: options.mode ?? null, sourceSessionId: options.sourceSessionId ?? null },
      }),
    });

    assert.equal(registry.has(CUSTOM_PROTOCOL), true);
    assert.equal(
      registry.exportState(CUSTOM_PROTOCOL, { value: 7, [CONTINUITY_FIELD_KEY]: { protocol: CUSTOM_PROTOCOL } }) !== null,
      true,
    );
    assert.deepEqual(
      registry.exportState(CUSTOM_PROTOCOL, { value: 7 }),
      { extracted: 7, dropped: true },
    );

    const imported = registry.importState(CUSTOM_PROTOCOL, { count: 1 }, {
      kind: 'continuity-import',
      mode: 'summary-message',
      sourceSessionId: 's1',
      featureName: 'demo',
      protocol: CUSTOM_PROTOCOL,
      importMode: 'replace',
    });
    assert.deepEqual(imported, {
      count: 1,
      metadata: { mode: 'summary-message', sourceSessionId: 's1' },
    });

    // 未登记 protocol 透传（仅剥离 descriptor 保留字段）
    assert.deepEqual(
      registry.exportState('unknown.protocol', {
        value: 1,
        [CONTINUITY_FIELD_KEY]: { protocol: 'unknown.protocol' },
      }),
      { value: 1 },
    );
    assert.deepEqual(registry.importState('unknown.protocol', { value: 1 }, {
      kind: 'continuity-import',
      featureName: 'demo',
      protocol: 'unknown.protocol',
      importMode: 'replace',
    }), { value: 1 });

    // adapter 返回 null 表示丢弃
    registry.register('drop.protocol', { exportAdapter: () => null, importAdapter: () => null });
    assert.equal(registry.exportState('drop.protocol', { a: 1 }), null);
    assert.equal(registry.importState('drop.protocol', { a: 1 }, {
      kind: 'continuity-import',
      featureName: 'demo',
      protocol: 'drop.protocol',
      importMode: 'replace',
    }), null);

    assert.equal(registry.unregister(CUSTOM_PROTOCOL), true);
    assert.equal(registry.has(CUSTOM_PROTOCOL), false);
    assert.throws(() => registry.register('', {}), Error);
  });

  it('exportContinuityStates 只采集自声明 descriptor 的 feature，并附 mode 与 importMode', () => {
    const snapshot = {
      runtime: {
        featureStates: [
          {
            featureName: 'demo',
            snapshot: {
              count: 1,
              [CONTINUITY_FIELD_KEY]: { protocol: CUSTOM_PROTOCOL, importMode: 'merge' },
            },
          },
          {
            featureName: 'plain',
            snapshot: { count: 2 },
          },
          {
            featureName: 'invalid-descriptor',
            snapshot: { [CONTINUITY_FIELD_KEY]: { protocol: '' } },
          },
        ],
      },
    } as unknown as AgentSessionSnapshot;

    const registry = new ContinuityProtocolRegistry();
    registry.register(CUSTOM_PROTOCOL, {
      exportAdapter: raw => {
        const record = raw as Record<string, unknown>;
        return record.count === 0 ? null : { count: record.count };
      },
    });

    const states = exportContinuityStates(snapshot, { registry, mode: 'trim-transcript' });
    assert.deepEqual(states, [
      {
        featureName: 'demo',
        protocol: CUSTOM_PROTOCOL,
        state: { count: 1 },
        mode: 'trim-transcript',
        importMode: 'merge',
      },
    ]);

    // adapter 返回 null 的条目被丢弃
    const droppedSnapshot = {
      runtime: {
        featureStates: [{
          featureName: 'demo',
          snapshot: { count: 0, [CONTINUITY_FIELD_KEY]: { protocol: CUSTOM_PROTOCOL } },
        }],
      },
    } as unknown as AgentSessionSnapshot;
    assert.deepEqual(exportContinuityStates(droppedSnapshot, { registry }), []);
  });

  it('importContextContinuityStates 走同一协议校验 / 适配路径，mode 经 RestoreOrigin 透传', async () => {
    const restored: Array<{ state: unknown; ctx?: RestoreContext }> = [];
    const makeFeature = (protocol: string): AgentFeature => ({
      name: 'demo',
      dependencies: [],
      getContinuityDescriptor: () => ({ protocol }),
      restoreState: (state: FeatureStateSnapshot, ctx?: RestoreContext) => {
        restored.push({ state, ctx });
      },
    });

    const registry = new ContinuityProtocolRegistry();
    const seenAdapterOptions: unknown[] = [];
    registry.register(CUSTOM_PROTOCOL, {
      importAdapter: (state, options) => {
        seenAdapterOptions.push(options);
        if ((state as Record<string, unknown>).skip === true) return null;
        return { ...(state as Record<string, unknown>), adapted: true };
      },
    });

    const features = new Map<string, AgentFeature>([['demo', makeFeature(CUSTOM_PROTOCOL)]]);
    const origin: RestoreOrigin = {
      kind: 'continuity-import',
      sourceSessionId: 's-entry',
      mode: 'trim-transcript',
    };

    const imported = await importContextContinuityStates(
      features,
      [
        // 合法条目：entry.mode 覆盖 origin.mode 透传给 adapter 与 restoreState
        {
          featureName: 'demo',
          protocol: CUSTOM_PROTOCOL,
          state: { count: 1 },
          mode: 'summarized-nine-section',
          importMode: 'replace',
        },
        // 协议不匹配：跳过
        { featureName: 'demo', protocol: 'other.protocol', state: { count: 2 } },
        // adapter 返回 null：跳过
        { featureName: 'demo', protocol: CUSTOM_PROTOCOL, state: { skip: true } },
        // feature 未装配：跳过
        { featureName: 'missing', protocol: CUSTOM_PROTOCOL, state: { count: 3 } },
      ],
      origin,
      { registry },
    );

    assert.deepEqual(imported, ['demo']);
    assert.equal(restored.length, 1);
    assert.deepEqual(restored[0].state, { count: 1, adapted: true });
    assert.deepEqual(restored[0].ctx?.origin, {
      kind: 'continuity-import',
      sourceSessionId: 's-entry',
      mode: 'summarized-nine-section',
    });
    assert.equal(seenAdapterOptions.length, 2);
    assert.deepEqual(seenAdapterOptions[0], {
      kind: 'continuity-import',
      sourceSessionId: 's-entry',
      mode: 'summarized-nine-section',
      featureName: 'demo',
      protocol: CUSTOM_PROTOCOL,
      importMode: 'replace',
    });

    // descriptor 校验失败（importMode 非法）同样跳过
    const invalidFeature: AgentFeature = {
      name: 'invalid',
      dependencies: [],
      getContinuityDescriptor: () => ({ protocol: CUSTOM_PROTOCOL, importMode: 'bad' as any }),
      restoreState: () => { restored.push({ state: 'should-not-happen' }); },
    };
    features.set('invalid', invalidFeature);
    const importedInvalid = await importContextContinuityStates(
      features,
      [{ featureName: 'invalid', protocol: CUSTOM_PROTOCOL, state: { count: 9 } }],
      origin,
      { registry },
    );
    assert.deepEqual(importedInvalid, []);
    assert.equal(restored.length, 1);
  });
});

describe('连续性边界：trim / summary 产物同构（D8）', () => {
  function makeSnapshotWithFeatureState(): AgentSessionSnapshot {
    return {
      version: 1,
      sessionId: 's-iso',
      savedAt: 0,
      agentType: 'test',
      runtime: {
        initialized: true,
        callIndex: 6,
        context: {
          messages: [
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'hello' },
            { role: 'assistant', content: 'world' },
          ],
        },
        featureStates: [
          {
            featureName: 'demo',
            snapshot: {
              count: 1,
              [CONTINUITY_FIELD_KEY]: { protocol: CUSTOM_PROTOCOL, importMode: 'replace' },
            },
          },
        ],
      },
      rollbackHistory: [],
    } as unknown as AgentSessionSnapshot;
  }

  function makeLLM(): TransformContext {
    return {
      llm: {
        async chat() {
          return { content: '<summary>iso summary</summary>', stopReason: 'end_turn' } as any;
        },
      } as any,
    };
  }

  it('trim 与 summary 产出相同 schema 形状（差异仅在 content 内容）', async () => {
    const snapshot = makeSnapshotWithFeatureState();
    const trim = await new TrimTranscriptTransformation().transform({ sourceSnapshot: snapshot }, makeLLM());
    const summary = await new SummaryTransformation().transform({ sourceSnapshot: snapshot }, makeLLM());

    const trimPkg = validateContinuityPackage(trim);
    const summaryPkg = validateContinuityPackage(summary);
    assert.equal(trimPkg.schemaVersion, CONTINUITY_PACKAGE_SCHEMA_VERSION);
    assert.equal(summaryPkg.schemaVersion, CONTINUITY_PACKAGE_SCHEMA_VERSION);

    // 顶层与需要跨边界消费的三段字段形状一致
    assert.deepEqual(Object.keys(trimPkg).sort(), Object.keys(summaryPkg).sort());
    assert.deepEqual(Object.keys(trimPkg.content).sort(), Object.keys(summaryPkg.content).sort());
    assert.deepEqual(Object.keys(trimPkg.identity).sort(), Object.keys(summaryPkg.identity).sort());
    assert.equal(trimPkg.states.length, 1);
    assert.equal(summaryPkg.states.length, 1);
    assert.deepEqual(Object.keys(trimPkg.states[0]).sort(), Object.keys(summaryPkg.states[0]).sort());

    // 状态条目同构：同一 feature / protocol / importMode，且都带各自 mode
    assert.equal(trimPkg.states[0].featureName, 'demo');
    assert.equal(summaryPkg.states[0].featureName, 'demo');
    assert.equal(trimPkg.states[0].protocol, CUSTOM_PROTOCOL);
    assert.equal(summaryPkg.states[0].protocol, CUSTOM_PROTOCOL);
    assert.equal(trimPkg.states[0].importMode, 'replace');
    assert.equal(summaryPkg.states[0].importMode, 'replace');
    assert.equal(trimPkg.states[0].mode, trimPkg.identity.mode);
    assert.equal(summaryPkg.states[0].mode, summaryPkg.identity.mode);

    // 身份连续同构：源会话与轮次编号一致；mode 体现变换策略差异
    assert.equal(trimPkg.identity.sourceSessionId, 's-iso');
    assert.equal(summaryPkg.identity.sourceSessionId, 's-iso');
    assert.equal(trimPkg.identity.sourceCallIndex, 6);
    assert.equal(summaryPkg.identity.sourceCallIndex, 6);
    assert.ok(trimPkg.identity.mode?.startsWith('trim'));
    assert.notEqual(trimPkg.identity.mode, summaryPkg.identity.mode);

    // 内容差异仅在「哪些对话原文过边界」
    assert.ok(trimPkg.content.seedMessages.length > 1);
    assert.equal(summaryPkg.content.seedMessages.length, 1);
    assert.equal(trimPkg.content.sourceSummary, '');
    assert.ok(summaryPkg.content.sourceSummary && summaryPkg.content.sourceSummary.length > 0);

    // 经序列化 / 解析往返后同构仍成立
    const parse = (pkg: ContinuityPackage) => parseContinuityPackage(serializeContinuityPackage(pkg));
    const trimRoundtrip = parse(trimPkg);
    const summaryRoundtrip = parse(summaryPkg);
    assert.deepEqual(Object.keys(trimRoundtrip.content).sort(), Object.keys(summaryRoundtrip.content).sort());
  });
});
