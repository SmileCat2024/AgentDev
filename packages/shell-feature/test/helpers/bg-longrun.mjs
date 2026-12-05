// 测试用的长跑命令：每 0.5 秒打印一拍，跑满给定秒数后打印 LONG_DONE 并以 0 退出。
// 用法：node bg-longrun.mjs <pidFile|-> <seconds>
// 自毁时限是测试的安全约束：清理失败时进程自己退出，测试不需要按 PID 去结束它。
import { writeFileSync } from 'node:fs';

const [pidFile, secondsArg] = process.argv.slice(2);
const seconds = Number(secondsArg);
const runMs = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;

if (pidFile && pidFile !== '-') writeFileSync(pidFile, String(process.pid));

let tick = 0;
const tickTimer = setInterval(() => {
  tick += 1;
  console.log(`LONG_TICK ${tick}`);
}, 500);

// 自毁时限：比计划运行时间多 60 秒，用例异常时不会留下永久进程。
const selfDestruct = setTimeout(() => {
  console.log('LONG_SELF_DESTRUCT');
  process.exit(0);
}, runMs + 60_000);

setTimeout(() => {
  clearInterval(tickTimer);
  clearTimeout(selfDestruct);
  console.log('LONG_DONE');
}, runMs);
