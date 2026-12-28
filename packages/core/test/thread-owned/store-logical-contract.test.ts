/**
 * WO-12：同一套逻辑 Thread Store 契约测试分别驱动文件 Adapter 与内存 Adapter 替身。
 *
 * 断言只通过 `ThreadEventStore` 逻辑接口与 `ThreadStoreAdapter` 语义操作；
 * 不读取事件文件名、快照文件名、临时目录或其他物理布局。
 */

import { registerLogicalStoreContract } from './logical-store-contract.js';
import { createFileStoreContractHarness } from './file-store-test-support.js';
import { createMemoryStoreContractHarness } from './fixtures/memory-store-adapter.js';

registerLogicalStoreContract('file', async () => createFileStoreContractHarness());
registerLogicalStoreContract('memory', async () => createMemoryStoreContractHarness());
