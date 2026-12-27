#!/usr/bin/env node
/**
 * WO-08 V6 长链路可重复验收入口。
 *
 * 串行执行并汇总：
 *  1. `scripts/verify-official-packages.mjs --skip-controlled`：逐包 build、严格
 *     typecheck 与官方契约测试（含加载来源核销）；
 *  2. `scripts/test-thread-owned-controlled.mjs --report=...`：受控并发运行全部
 *     thread-owned 测试（含 WO-08 V6-1..V6-9 长链路与真实子进程故障）；
 *  3. 解析两份 JSON 报告，核销 V6 场景 1..9 与逐包矩阵，输出汇总报告。
 *
 * 任一包构建/类型检查/契约测试失败、任一 V6 场景缺失或未通过、或受控并发失败，
 * 均以非零退出码结束。不修改超时、不跳过用例、不把模型结果作为实现验证。
 *
 * 用法：
 *   node scripts/verify-wo08-long-chain.mjs
 *   node scripts/verify-wo08-long-chain.mjs --report=.agentdev/temp/wo08-long-chain-report.json
 *   node scripts/verify-wo08-long-chain.mjs --skip-official
 *   THREAD_OWNED_MAX_WORKERS=4 node scripts/verify-wo08-long-chain.mjs
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const SANITIZED_ENV_KEYS = [
  'AGENTDEV_DEBUG_TRANSPORT',
  'AGENTDEV_UDS_PATH',
  'AGENTDEV_DATA_DIR',
  'AGENTDEV_VIEWER_ADDR',
  'AGENTDEV_VIEWER_HTTP_BIND',
  'AGENTDEV_VIEWER_PORT',
  'PROTOCLAW_INTERNAL_TOKEN',
  'PROTOCLAW_SERVER_ORIGIN',
  'PROTOCLAW_HANDOFF_PATH',
  'PROTOCLAW_SESSION_TYPE',
  'PROTOCLAW_PREBUILT_AGENT_ID',
  'PROTOCLAW_PREBUILT_SESSION_ID',
  'XIAOMI_TTS_API_KEY',
];

function parseArgs(argv) {
  const options = { skipOfficial: false, report: null };
  for (const arg of argv) {
    if (arg === '--skip-official') options.skipOfficial = true;
    else if (arg.startsWith('--report=')) options.report = arg.slice('--report='.length);
    else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/verify-wo08-long-chain.mjs [--skip-official] [--report=<path>]',
      );
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return options;
}

function sanitizedEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of SANITIZED_ENV_KEYS) delete env[key];
  return env;
}

function run(command, args, options = {}) {
  const startedAt = Date.now();
  const result = spawnSync(command, args, {
    cwd: root,
    env: options.env ?? sanitizedEnv(),
    encoding: 'utf8',
    shell: options.shell ?? false,
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    ok: result.status === 0,
    status: result.status,
    durationMs: Date.now() - startedAt,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function tail(text, maxLines = 30) {
  const lines = text.trimEnd().split(/\r?\n/);
  return lines.slice(-maxLines).join('\n');
}

function readJson(path) {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function extractScenarios(vitestReport) {
  const scenarios = {};
  if (!vitestReport) return scenarios;
  for (const file of vitestReport.testResults ?? []) {
    for (const assertion of file.assertionResults ?? []) {
      const title = assertion.title ?? '';
      const match = /^V6-([1-9])\b/.exec(title);
      if (!match) continue;
      const scenario = `V6-${match[1]}`;
      scenarios[scenario] = {
        title,
        status: assertion.status,
        file: file.name ? file.name.replace(`${root}\\`, '').replace(`${root}/`, '') : '',
        durationMs: typeof assertion.duration === 'number' ? assertion.duration : null,
        ...(assertion.failureMessages && assertion.failureMessages.length > 0
          ? { failureMessages: assertion.failureMessages }
          : {}),
      };
    }
  }
  return scenarios;
}

const options = parseArgs(process.argv.slice(2));
const stamp = `${process.pid}-${Date.now()}`;
const officialReportPath = join(tmpdir(), `agentdev-wo08-official-${stamp}.json`);
const controlledReportPath = join(tmpdir(), `agentdev-wo08-controlled-${stamp}.json`);

const report = {
  tool: 'wo-08-verify-long-chain',
  generatedAt: new Date().toISOString(),
  node: process.version,
  platform: process.platform,
  sanitizedEnvironmentKeys: SANITIZED_ENV_KEYS,
  steps: {},
  scenarios: {},
  officialPackages: null,
  controlledConcurrency: null,
  summary: { ok: false },
};

let failed = false;

console.log('[wo-08] === V6 long-chain acceptance ===');

if (!options.skipOfficial) {
  console.log('[wo-08] step 1/2: official packages build / strict typecheck / contract tests');
  const official = run(process.execPath, [
    join(root, 'scripts', 'verify-official-packages.mjs'),
    '--skip-controlled',
    `--report=${officialReportPath}`,
  ]);
  report.steps.officialPackages = {
    ok: official.ok,
    exitCode: official.status,
    durationMs: official.durationMs,
    ...(official.ok ? {} : { outputTail: tail(`${official.stdout}\n${official.stderr}`) }),
  };
  console.log(`[wo-08] official packages: ${official.ok ? 'PASS' : 'FAIL'} (${official.durationMs}ms)`);
  if (!official.ok) {
    console.log(report.steps.officialPackages.outputTail);
    failed = true;
  }
  const officialData = readJson(officialReportPath);
  if (officialData) {
    report.officialPackages = {
      summary: officialData.summary ?? null,
      packages: (officialData.packages ?? []).map((entry) => ({
        dir: entry.dir,
        name: entry.name,
        version: entry.version,
        entryPath: entry.entryPath,
        entryExists: entry.entryExists,
        buildOk: entry.build?.ok ?? null,
        typecheckOk: entry.typecheck?.ok ?? null,
        tests: entry.tests
          ? {
              ok: entry.tests.ok,
              skipped: entry.tests.skipped,
              total: entry.tests.total ?? null,
              passed: entry.tests.passed ?? null,
              failed: entry.tests.failed ?? null,
              command: entry.tests.command ?? null,
            }
          : null,
      })),
    };
    report.steps.officialPackages.summary = officialData.summary ?? null;
    if (!officialData.summary?.ok) failed = true;
  } else {
    report.steps.officialPackages.missingReport = true;
    failed = true;
  }
  try {
    rmSync(officialReportPath, { force: true });
  } catch {
    // ignore cleanup failure
  }
} else {
  console.log('[wo-08] step 1/2: official packages SKIPPED (--skip-official)');
  report.steps.officialPackages = { ok: null, skipped: true };
}

console.log('[wo-08] step 2/2: controlled thread-owned concurrency (includes V6-1..V6-9)');
// Windows 上并行 fsync 争用会放大既有 60s 用例墙钟时间（见测试并发调查）；
// 本入口默认使用 2 个 worker，仍为受控并发、不修改超时与覆盖，可用环境变量覆盖。
const maxWorkers = process.env.THREAD_OWNED_MAX_WORKERS ?? '2';
const controlled = run(
  process.execPath,
  [
    join(root, 'scripts', 'test-thread-owned-controlled.mjs'),
    `--report=${controlledReportPath}`,
  ],
  { env: sanitizedEnv({ THREAD_OWNED_MAX_WORKERS: maxWorkers }) },
);
console.log(`[wo-08] controlled concurrency: ${controlled.ok ? 'PASS' : 'FAIL'} (${controlled.durationMs}ms)`);
const controlledData = readJson(controlledReportPath);
report.steps.controlledConcurrency = {
  ok: controlled.ok,
  exitCode: controlled.status,
  durationMs: controlled.durationMs,
  maxWorkers,
  ...(controlled.ok ? {} : { outputTail: tail(`${controlled.stdout}\n${controlled.stderr}`) }),
};
if (!controlled.ok) {
  console.log(report.steps.controlledConcurrency.outputTail);
  failed = true;
}
if (controlledData) {
  report.scenarios = extractScenarios(controlledData);
  report.controlledConcurrency = {
    ok: controlled.ok,
    maxWorkers,
    totalTests: controlledData.numTotalTests ?? null,
    passedTests: controlledData.numPassedTests ?? null,
    failedTests: controlledData.numFailedTests ?? null,
    totalTestFiles: controlledData.numTotalTestSuites ?? null,
    testFiles: (controlledData.testResults ?? []).map((entry) => ({
      name: entry.name ? entry.name.replace(`${root}\\`, '').replace(`${root}/`, '') : '',
      status: entry.status,
    })),
  };
  if ((controlledData.numFailedTests ?? 1) > 0) failed = true;
} else {
  report.steps.controlledConcurrency.missingReport = true;
  failed = true;
}
try {
  rmSync(controlledReportPath, { force: true });
} catch {
  // ignore cleanup failure
}

const missingScenarios = [];
const failedScenarios = [];
for (let number = 1; number <= 9; number += 1) {
  const key = `V6-${number}`;
  const scenario = report.scenarios[key];
  if (!scenario) missingScenarios.push(key);
  else if (scenario.status !== 'passed') failedScenarios.push(key);
}
if (missingScenarios.length > 0 || failedScenarios.length > 0) failed = true;

report.summary = {
  ok: !failed,
  scenariosTotal: Object.keys(report.scenarios).length,
  scenariosPassed: Object.values(report.scenarios).filter(
    (scenario) => scenario.status === 'passed',
  ).length,
  missingScenarios,
  failedScenarios,
  officialPackages: report.officialPackages?.summary ?? null,
  controlledConcurrencyOk:
    report.steps.controlledConcurrency?.ok === null
      ? null
      : report.steps.controlledConcurrency?.ok === true,
};

console.log('\n[wo-08] === summary ===');
console.log(
  `[wo-08] V6 scenarios: ${report.summary.scenariosPassed}/${report.summary.scenariosTotal} passed` +
    (missingScenarios.length > 0 ? `; missing: ${missingScenarios.join(', ')}` : '') +
    (failedScenarios.length > 0 ? `; failed: ${failedScenarios.join(', ')}` : ''),
);
if (report.officialPackages?.summary) {
  const summary = report.officialPackages.summary;
  console.log(
    `[wo-08] official packages: build ${summary.packagesBuilt}/${summary.packagesTotal}, ` +
      `typecheck ${summary.packagesTypechecked}/${summary.packagesTotal}, ` +
      `contract tests ${summary.packagesTestPassed}/${summary.packagesTested}`,
  );
}
console.log(`[wo-08] result: ${failed ? 'FAIL' : 'PASS'}`);

if (options.report) {
  const reportPath = resolve(root, options.report);
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`[wo-08] report written: ${reportPath}`);
}

process.exit(failed ? 1 : 0);
