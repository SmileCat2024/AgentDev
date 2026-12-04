// 测试用的开发服务替身：把自己的 PID 写进 pidFile，存活 lifeSeconds 秒后自行退出。
// 自毁时限是测试的安全约束：清理失败时进程自己退出，测试不需要按 PID 去结束它。
import { writeFileSync } from 'node:fs';

const [pidFile, lifeSeconds] = process.argv.slice(2);
writeFileSync(pidFile, String(process.pid));
setTimeout(() => {}, Number(lifeSeconds) * 1000);
