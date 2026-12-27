#!/usr/bin/env node
/**
 * 隔离全仓测试入口。
 *
 * 目标：在宿主进程（Claw / 本机调试壳）中运行 `npm test --workspaces` 时，
 * 不继承宿主的环境注入（AGENTDEV_* / PROTOCLAW_* / CLAW_* / 外部平台凭证与代理），
 * 避免测试误连正式 Viewer/Claw 服务、误用宿主数据目录或触发非回环 Bearer 鉴权。
 * 仅清理子进程环境并转发测试参数，不修改测试覆盖、超时或业务语义。
 *
 * 用法：
 *   npm run test:workspaces:isolated
 *   npm run test:workspaces:isolated -- --maxWorkers=2 --reporter=dot
 *   node scripts/test-workspaces-isolated.mjs --log=.agentdev/temp/isolated-workspaces.log
 */

import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

let maxWorkers = '2';
let reporter = 'dot';
let logPath = '.agentdev/temp/isolated-workspaces.log';
const extra = [];

for (const arg of process.argv.slice(2)) {
  if (arg.startsWith('--maxWorkers=')) {
    maxWorkers = arg.slice('--maxWorkers='.length);
  } else if (arg.startsWith('--reporter=')) {
    reporter = arg.slice('--reporter='.length);
  } else if (arg.startsWith('--log=')) {
    logPath = arg.slice('--log='.length) || null;
  } else if (arg === '--no-log') {
    logPath = null;
  } else {
    extra.push(arg);
  }
}

if (!/^[1-9][0-9]*$/.test(maxWorkers)) {
  console.error(`[isolated] maxWorkers must be a positive integer, got "${maxWorkers}"`);
  process.exit(2);
}

// 宿主/平台环境前缀：不传给测试子进程，防止测试读到宿主服务地址、数据目录、
// 内部令牌或外部平台凭证而访问正式服务。变量名可打印，值不输出。
const STRIPPED_PREFIXES = [
  'AGENTDEV_',
  'PROTOCLAW_',
  'CLAW_',
  'ADVCLAW_',
  'QQBOT_',
  'WECOM_',
  'WEIXIN_',
  'FEISHU_',
  'LARK_',
  'DINGTALK_',
  'XIAOMI_',
  'FISH_AUDIO_',
  'AZURE_TTS_',
  'TENCENT_',
  'OPENAI_',
  'ANTHROPIC_',
];
const STRIPPED_EXACT = new Set([
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'npm_config_proxy',
  'npm_config_https_proxy',
  'npm_package_bin_claw',
  'npm_package_bin_advclaw',
]);

const childEnv = {};
const strippedKeys = [];
for (const [key, value] of Object.entries(process.env)) {
  if (value === undefined) continue;
  const upper = key.toUpperCase();
  if (STRIPPED_EXACT.has(key) || STRIPPED_PREFIXES.some(prefix => upper.startsWith(prefix))) {
    strippedKeys.push(key);
    continue;
  }
  childEnv[key] = value;
}
// 本地回环测试不经过任何代理，避免宿主代理配置把请求带出本机。
childEnv.NO_PROXY = ['127.0.0.1', 'localhost', '::1'].join(',');
childEnv.no_proxy = childEnv.NO_PROXY;

const npmArgs = [
  'test',
  '--workspaces',
  '--if-present',
  '--',
  `--maxWorkers=${maxWorkers}`,
  `--reporter=${reporter}`,
  ...extra,
];

const resolvedLog = logPath ? resolve(repoRoot, logPath) : null;
let logStream = null;
if (resolvedLog) {
  mkdirSync(dirname(resolvedLog), { recursive: true });
  logStream = createWriteStream(resolvedLog);
}

function emit(message) {
  process.stdout.write(message);
  logStream?.write(message);
}

emit(
  `[isolated] workspaces test: maxWorkers=${maxWorkers}; reporter=${reporter}; ` +
    `stripped=${strippedKeys.sort().join(',') || '(none)'}` +
    (resolvedLog ? `; log=${resolvedLog}` : '') +
    '\n',
);

const npmCli = process.env.npm_execpath;
const useNodeNpmCli = Boolean(npmCli && /\.(?:c?js|mjs)$/i.test(npmCli));
const child = useNodeNpmCli
  ? spawn(process.execPath, [npmCli, ...npmArgs], {
      cwd: repoRoot,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  : (() => {
      const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      return spawn(npmCommand, npmArgs, {
        cwd: repoRoot,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(process.platform === 'win32' ? { shell: true } : {}),
      });
    })();

child.stdout.on('data', chunk => {
  process.stdout.write(chunk);
  logStream?.write(chunk);
});
child.stderr.on('data', chunk => {
  process.stderr.write(chunk);
  logStream?.write(chunk);
});
child.on('error', error => {
  const message = `[isolated] failed to launch npm: ${error.message}\n`;
  process.stderr.write(message);
  logStream?.write(message);
  logStream?.end(() => process.exit(1));
});
child.on('exit', (code, signal) => {
  const suffix = signal ? `\n[isolated] terminated by signal ${signal}\n` : '';
  if (suffix) emit(suffix);
  logStream?.end(() => {
    process.exit(signal ? 1 : (code ?? 1));
  });
});
