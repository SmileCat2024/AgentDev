#!/usr/bin/env node
/**
 * WO-07 官方运行包逐包可重跑验证入口。
 *
 * 覆盖全部 workspace 包：
 *  - 逐包 build（npm run build -w <name>）
 *  - 逐包严格类型检查（tsc --noEmit -p packages/<dir>/tsconfig.json，全部 tsconfig strict=true）
 *  - 逐包装配/调用/故障契约测试（packages/<dir>/test/official-host.test.ts）
 *  - Core 公共宿主契约、受控并发与官方包共享生命周期 property test
 *  - 受控并发入口 scripts/test-thread-owned-controlled.mjs
 *
 * 子进程环境清除 AgentDevClaw / Claw 运行时注入的变量与真实凭证，避免测试
 * 静默依赖本机产品进程、UI、端口或账号。
 *
 * 用法：
 *   node scripts/verify-official-packages.mjs
 *   node scripts/verify-official-packages.mjs --skip-controlled
 *   node scripts/verify-official-packages.mjs --only=core --only=llm
 *   node scripts/verify-official-packages.mjs --report=test/official/wo-07-report.json
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const PACKAGE_ORDER = [
  'core',
  'llm',
  'viewer',
  'mcp',
  'create-feature',
  'audio-feedback-feature',
  'audit-feature',
  'feishu-bot',
  'image-reader-feature',
  'memory-feature',
  'plugin-compat-feature',
  'qqbot-feature',
  'rokid-feature',
  'shell-feature',
  'tts-feature',
  'visual-feature',
  'websearch-feature',
  'wecom-bot',
  'weixin-bot',
];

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
  const options = { only: new Set(), skipControlled: false, report: null };
  for (const arg of argv) {
    if (arg === '--skip-controlled') options.skipControlled = true;
    else if (arg.startsWith('--only=')) options.only.add(arg.slice('--only='.length));
    else if (arg.startsWith('--report=')) options.report = arg.slice('--report='.length);
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/verify-official-packages.mjs [--skip-controlled] [--only=<dir>] [--report=<path>]');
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
    signal: result.signal ?? null,
    durationMs: Date.now() - startedAt,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error ? String(result.error) : undefined,
  };
}

function npmRun(args, env) {
  const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  return run(npmCommand, args, { env, shell: process.platform === 'win32' });
}

function tail(text, maxLines = 25) {
  const lines = text.trimEnd().split(/\r?\n/);
  return lines.slice(-maxLines).join('\n');
}

function packageInfo(dir) {
  const packageJsonPath = join(root, 'packages', dir, 'package.json');
  const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
  return {
    dir,
    name: packageJson.name,
    version: packageJson.version,
    packageJsonPath,
    main: packageJson.main ?? null,
  };
}

function testTargetsFor(dir) {
  if (dir === 'core') {
    const targets = [
      'packages/core/test/official-host.test.ts',
      'packages/core/test/thread-owned/host-contract.test.ts',
      'packages/core/test/official-packages-lifecycle.property.test.ts',
    ];
    return targets.filter((target) => existsSync(join(root, target)));
  }
  const official = `packages/${dir}/test/official-host.test.ts`;
  if (existsSync(join(root, official))) return [official];
  if (dir === 'create-feature') {
    const scaffold = 'packages/create-feature/test/create-feature-scaffold.test.ts';
    if (existsSync(join(root, scaffold))) return [scaffold];
  }
  return [];
}

function parseVitestReport(reportPath) {
  if (!existsSync(reportPath)) {
    return { total: null, passed: null, failed: null, testFiles: [] };
  }
  try {
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    return {
      total: report.numTotalTests ?? null,
      passed: report.numPassedTests ?? null,
      failed: report.numFailedTests ?? null,
      testFiles: (report.testResults ?? []).map((entry) => ({
        name: entry.name ? entry.name.replace(`${root}\\`, '').replace(`${root}/`, '') : '',
        status: entry.status,
      })),
    };
  } catch (error) {
    return {
      total: null,
      passed: null,
      failed: null,
      testFiles: [],
      parseError: error instanceof Error ? error.message : String(error),
    };
  }
}

function runPackageTests(dir) {
  const targets = testTargetsFor(dir);
  if (targets.length === 0) {
    return {
      ok: null,
      skipped: true,
      command: null,
      reason: 'no official-host contract test declared',
    };
  }
  const reportPath = join(tmpdir(), `agentdev-wo07-vitest-${dir}-${process.pid}-${Date.now()}.json`);
  const args = [
    join(root, 'node_modules', 'vitest', 'vitest.mjs'),
    'run',
    ...targets,
    '--maxWorkers=1',
    '--reporter=json',
    `--outputFile=${reportPath}`,
  ];
  const result = run(process.execPath, args);
  const parsed = parseVitestReport(reportPath);
  try {
    rmSync(reportPath, { force: true });
  } catch {
    // ignore cleanup failure
  }
  const ok = result.ok && (parsed.failed === null || parsed.failed === 0);
  return {
    ok,
    skipped: false,
    command: `node node_modules/vitest/vitest.mjs run ${targets.join(' ')} --maxWorkers=1`,
    targets,
    ...parsed,
    exitCode: result.status,
    durationMs: result.durationMs,
    ...(ok ? {} : { outputTail: tail(`${result.stdout}\n${result.stderr}`) }),
  };
}

function runTypecheck(dir) {
  const result = run(process.execPath, [
    join(root, 'node_modules', 'typescript', 'bin', 'tsc'),
    '--noEmit',
    '-p',
    join('packages', dir, 'tsconfig.json'),
  ]);
  return {
    ok: result.ok,
    command: `node node_modules/typescript/bin/tsc --noEmit -p packages/${dir}/tsconfig.json`,
    exitCode: result.status,
    durationMs: result.durationMs,
    ...(result.ok ? {} : { outputTail: tail(`${result.stdout}\n${result.stderr}`) }),
  };
}

function runBuild(dir, name, env) {
  const result = npmRun(['run', 'build', '-w', name], env);
  return {
    ok: result.ok,
    command: `npm run build -w ${name}`,
    exitCode: result.status,
    durationMs: result.durationMs,
    ...(result.ok ? {} : { outputTail: tail(`${result.stdout}\n${result.stderr}`) }),
  };
}

function runControlledConcurrency() {
  const env = sanitizedEnv({ THREAD_OWNED_MAX_WORKERS: process.env.THREAD_OWNED_MAX_WORKERS ?? '4' });
  const result = run(process.execPath, [join(root, 'scripts', 'test-thread-owned-controlled.mjs')], { env });
  return {
    ok: result.ok,
    command: `THREAD_OWNED_MAX_WORKERS=${env.THREAD_OWNED_MAX_WORKERS} node scripts/test-thread-owned-controlled.mjs`,
    exitCode: result.status,
    durationMs: result.durationMs,
    ...(result.ok ? {} : { outputTail: tail(`${result.stdout}\n${result.stderr}`) }),
  };
}

const options = parseArgs(process.argv.slice(2));
const env = sanitizedEnv();
const selectedDirs = PACKAGE_ORDER.filter(
  (dir) => options.only.size === 0 || options.only.has(dir),
);

const report = {
  tool: 'wo-07-verify-official-packages',
  generatedAt: new Date().toISOString(),
  node: process.version,
  platform: process.platform,
  sanitizedEnvironmentKeys: SANITIZED_ENV_KEYS,
  packages: [],
  controlledConcurrency: null,
};

let failed = false;

console.log(`[wo-07] verifying ${selectedDirs.length} package(s) with sanitized environment`);

// 阶段 1：先完成所有选中包的 build 与严格类型检查，保证后续跨包契约测试
//（尤其是 core 的官方包共享生命周期 property test）消费的是本批次真实 dist。
const entries = new Map();
for (const dir of selectedDirs) {
  const info = packageInfo(dir);
  console.log(`\n[wo-07] === ${info.name}@${info.version} (packages/${dir}) ===`);
  const build = runBuild(dir, info.name, env);
  console.log(
    `[wo-07] build: ${build.ok ? 'PASS' : 'FAIL'} (${build.durationMs}ms; entry=${info.main ?? 'n/a'})`,
  );
  if (!build.ok) {
    console.log(build.outputTail);
    failed = true;
  }

  const typecheck = runTypecheck(dir);
  console.log(`[wo-07] typecheck: ${typecheck.ok ? 'PASS' : 'FAIL'} (${typecheck.durationMs}ms)`);
  if (!typecheck.ok) {
    console.log(typecheck.outputTail);
    failed = true;
  }

  const entryPath = info.main ? `packages/${dir}/${info.main.replace(/^\.\//, '')}` : null;
  const entry = {
    dir,
    name: info.name,
    version: info.version,
    entryPath,
    entryExists: entryPath ? existsSync(join(root, entryPath)) : false,
    build: { ok: build.ok, exitCode: build.exitCode, durationMs: build.durationMs },
    typecheck: {
      ok: typecheck.ok,
      exitCode: typecheck.exitCode,
      durationMs: typecheck.durationMs,
      command: typecheck.command,
    },
    tests: null,
  };
  entries.set(dir, entry);
  report.packages.push(entry);
}

// 阶段 2：全部构建就位后，逐包运行装配/调用/故障契约测试。
for (const dir of selectedDirs) {
  const entry = entries.get(dir);
  const tests = runPackageTests(dir);
  entry.tests = tests;
  if (tests.skipped) {
    console.log(`[wo-07] tests ${entry.name}: SKIP (${tests.reason})`);
  } else {
    console.log(
      `[wo-07] tests ${entry.name}: ${tests.ok ? 'PASS' : 'FAIL'} (${tests.durationMs}ms; ` +
        `passed=${tests.passed ?? '?'} failed=${tests.failed ?? '?'} total=${tests.total ?? '?'})`,
    );
    if (!tests.ok) {
      console.log(tests.outputTail ?? '');
      failed = true;
    }
  }
}

if (!options.skipControlled) {
  console.log('\n[wo-07] === controlled concurrency (thread-owned) ===');
  const controlled = runControlledConcurrency();
  console.log(`[wo-07] controlled concurrency: ${controlled.ok ? 'PASS' : 'FAIL'} (${controlled.durationMs}ms)`);
  if (!controlled.ok) {
    console.log(controlled.outputTail ?? '');
    failed = true;
  }
  report.controlledConcurrency = controlled;
}

report.summary = {
  ok: !failed,
  packagesTotal: report.packages.length,
  packagesBuilt: report.packages.filter((entry) => entry.build.ok).length,
  packagesTypechecked: report.packages.filter((entry) => entry.typecheck.ok).length,
  packagesTested: report.packages.filter((entry) => !entry.tests.skipped).length,
  packagesTestPassed: report.packages.filter((entry) => entry.tests.ok === true).length,
  packagesTestSkipped: report.packages.filter((entry) => entry.tests.skipped).map((entry) => entry.name),
};

console.log('\n[wo-07] === summary ===');
console.log(
  `[wo-07] build ${report.summary.packagesBuilt}/${report.summary.packagesTotal}; ` +
    `typecheck ${report.summary.packagesTypechecked}/${report.summary.packagesTotal}; ` +
    `contract tests ${report.summary.packagesTestPassed}/${report.summary.packagesTested} passed` +
    (report.summary.packagesTestSkipped.length > 0
      ? `; skipped: ${report.summary.packagesTestSkipped.join(', ')}`
      : ''),
);
if (report.controlledConcurrency) {
  console.log(`[wo-07] controlled concurrency: ${report.controlledConcurrency.ok ? 'PASS' : 'FAIL'}`);
}

if (options.report) {
  const reportPath = resolve(root, options.report);
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`[wo-07] report written: ${reportPath}`);
}

process.exit(failed ? 1 : 0);
