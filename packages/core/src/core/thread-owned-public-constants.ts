/**
 * Thread-Owned 存储根格式公共常量。
 *
 * 权威定义在 JSONL Adapter（物理布局守卫仅允许 Adapter 与测试支撑引用具体
 * 布局名）；此处只把公开常量名转发到 Core 包根导出，供 Claw 等宿主工具
 * 按 Core 当前代际做校验，避免在调用方硬编码代际或标记文件名。
 */
export {
  THREAD_STORE_ROOT_FORMAT_GENERATION,
  THREAD_STORE_ROOT_MARKER_FILE,
} from './thread-owned/jsonl-store-adapter.js';
