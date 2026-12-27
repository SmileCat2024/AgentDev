#!/usr/bin/env node
/**
 * thread-owned 测试的受控并发入口。
 *
 * 默认 `npm test -w @agentdevjs/core -- test/thread-owned` 会按文件数创建
 * 并行 worker；在 Windows 上多个真实 ThreadEventStore 测试同时 fsync 会产生
 * 磁盘争用，导致既有 5s/60s 用例超时。本脚本只限制 Vitest worker 并发数，
 * 不修改 testTimeout、不跳过或减少任何测试覆盖。
 *
 * 用法：
 *   npm run test:thread-owned:controlled
 *   THREAD_OWNED_MAX_WORKERS=4 npm run test:thread-owned:controlled
 *   npm run test:thread-owned:controlled -- test/thread-owned/binding-branch-contract.test.ts
 */

import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const coreDir = resolve(repoRoot, 'packages', 'core');
const vitestCli = resolve(repoRoot, 'node_modules', 'vitest', 'vitest.mjs');
const rawWorkers = process.env.THREAD_OWNED_MAX_WORKERS ?? '8';
if (!/^[1-9][0-9]*$/.test(rawWorkers)) {
  console.error(
    `[thread-owned] THREAD_OWNED_MAX_WORKERS must be a positive integer, got "${rawWorkers}"`,
  );
  process.exit(2);
}
const maxWorkers = Number(rawWorkers);
const extraArgs = process.argv.slice(2);
let reportPath = null;
const targets = [];
for (const arg of extraArgs) {
  if (arg.startsWith('--report=')) {
    reportPath = arg.slice('--report='.length);
  } else {
    targets.push(arg);
  }
}
const finalTargets = targets.length > 0 ? targets : ['test/thread-owned'];
const args = ['run', ...finalTargets, `--maxWorkers=${maxWorkers}`];
if (reportPath) {
  args.push('--reporter=json', `--outputFile=${resolve(repoRoot, reportPath)}`);
}

console.log(
  `[thread-owned] controlled concurrency: maxWorkers=${maxWorkers}; testTimeout/coverage unchanged; targets=${finalTargets.join(' ')}` +
    (reportPath ? `; report=${reportPath}` : ''),
);

const child = spawn(process.execPath, [vitestCli, ...args], {
  cwd: coreDir,
  stdio: 'inherit',
});
child.on('error', (error) => {
  console.error(`[thread-owned] failed to launch vitest: ${error.message}`);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  if (signal) {
    console.error(`[thread-owned] terminated by signal ${signal}`);
    process.exit(1);
  }
  process.exit(code ?? 1);
});
