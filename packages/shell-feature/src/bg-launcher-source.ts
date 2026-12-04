/**
 * Windows 启动层的源码，经 `node --input-type=commonjs -e` 运行。背景见
 * bg-process-host.ts 头注。
 *
 * 启动层读到 stdin 上的一个放行字节后才启动命令，stdio 原样交给命令，退出码
 * 原样交回。读到 EOF 说明宿主进程已经退出，这时不启动命令。
 *
 * 这段源码不用反引号和模板字符串：它本身放在一个模板字符串里。
 */
export const LAUNCHER_SOURCE = String.raw`
const { spawn } = require('node:child_process');
const { readSync } = require('node:fs');

// 启动层不能继承宿主的 NODE_OPTIONS（--inspect 会让每条命令多出一个调试端口），
// 命令需要原来的值，所以宿主把它挪到这个变量里带过来。
const nodeOptions = process.env.AGENTDEV_BG_LAUNCH_NODE_OPTIONS;
delete process.env.AGENTDEV_BG_LAUNCH_NODE_OPTIONS;
if (nodeOptions === undefined) delete process.env.NODE_OPTIONS;
else process.env.NODE_OPTIONS = nodeOptions;

const [execPath, ...args] = process.argv.slice(1);

// stdin 只做这一次同步读。用流式接口读过之后，继承同一管道的 bash 不再执行命令。
const gate = Buffer.alloc(1);
let released = 0;
try {
  released = readSync(0, gate, 0, 1, null);
} catch (error) {
  console.error('[bg-launcher] cannot read the release byte, command not started: ' + error.message);
  process.exitCode = 1;
}

if (released === 1) {
  const child = spawn(execPath, args, { stdio: 'inherit', windowsHide: true });
  child.on('error', (error) => {
    console.error('[bg-launcher] cannot start ' + execPath + ': ' + error.message);
    process.exitCode = 127;
  });
  child.on('close', (code) => {
    process.exitCode = code === null ? 1 : code;
  });
}
`;
