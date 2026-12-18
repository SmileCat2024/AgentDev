/**
 * 框架数据目录约定
 *
 * `AGENTDEV_DATA_DIR` 是框架约定的数据目录入口：宿主应用（如 Claw）把自己的
 * 数据根经该环境变量注入到运行中的 agent 进程，框架内的持久化路径（如全局
 * 技能目录）以它为准；未设置时回退到框架默认的 `~/.agentdev`。
 */

import { homedir } from 'os';
import { join, resolve } from 'path';

/** 框架数据目录环境变量名 */
export const AGENTDEV_DATA_DIR_ENV = 'AGENTDEV_DATA_DIR';

/**
 * 解析框架数据目录。
 *
 * 每次调用时读取环境变量（不在模块加载时固化），便于测试与同一进程内的
 * 数据目录切换。
 */
export function resolveAgentDevDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = typeof env[AGENTDEV_DATA_DIR_ENV] === 'string'
    ? env[AGENTDEV_DATA_DIR_ENV].trim()
    : '';
  return override ? resolve(override) : join(homedir(), '.agentdev');
}
