/**
 * WO-16 锁持有替身：在真实子进程中取得指定 Thread 的跨进程写锁并一直持有，
 * 直到父进程以 SIGKILL 终止。用于验证持有进程崩溃后内核立即释放锁。
 */

import { createFileStoreTestSupport } from '../file-store-test-support.js';

const LINE_PREFIX = '@@WO16LOCK@@';
const ENV_KEY = 'WO16_LOCK_HOLDER_INPUT';

interface LockHolderInput {
  readonly rootDir: string;
  readonly threadId: string;
}

const rawInput = process.env[ENV_KEY];
if (!rawInput) {
  throw new Error(`missing ${ENV_KEY}`);
}
const input = JSON.parse(rawInput) as LockHolderInput;

async function main(): Promise<void> {
  const lock = await createFileStoreTestSupport(input.rootDir).acquireWriteLock(input.threadId);
  process.stdout.write(`${LINE_PREFIX}${JSON.stringify({ type: 'ready' })}\n`);
  // 保留 lock 引用并阻塞，直到进程被父进程终止。
  await new Promise<void>((resolve) => {
    void lock;
    void resolve;
  });
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.stack || error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
