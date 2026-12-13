/**
 * Utility for tools to return images alongside text results.
 *
 * Tools call {@link withImages} in their `execute()` function to declare
 * that the result carries image data. The tool-executor detects the
 * `__withImages` marker and routes the images into {@link ToolExecResult.images},
 * which is then propagated to the tool message in context.
 *
 * The text portion is stored as the normal tool result string, while the
 * images bypass `JSON.stringify` and are attached directly to the message —
 * the LLM compilers handle them per-provider (image blocks for vision models,
 * text placeholders for non-vision models).
 */

import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { resolve } from 'path';

import type { ImageInput } from './types.js';

const TOOL_IMAGES_MARKER = '__withImages';

/** 可固化为快照的图片类型 → 扩展名。SVG 不在其中：视觉服务商不支持，是否接收由各工具自行决定。 */
const SNAPSHOT_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
};

/**
 * Structured return shape recognized by the tool-executor.
 * Tools should not construct this object manually — use {@link withImages} instead.
 */
export interface WithImagesResult {
  /** Marker field — always `true`. Do not set manually. */
  readonly __withImages: true;
  /** Text result returned to the LLM as the normal tool output. */
  readonly text: string;
  /** Images to inject into the conversation context. */
  readonly images: ImageInput[];
}

/**
 * Wrap a text result with images so the framework knows to inject them
 * into the conversation context alongside the tool output.
 *
 * `path` 指向运行时主机上的文件，模型编译请求时按需读取。宿主配置了受管
 * 图片目录时，先用 {@link persistImageSnapshot} 固化，再引用返回的快照路径：
 * 直接引用工作目录或临时目录里的文件，原文件被修改或清理后历史轮次里的
 * 这张图会随之改变或丢失；宿主若只从受管目录向界面提供图片，它也显示不出来。
 *
 * @example
 * ```ts
 * execute: async ({ path }) => {
 *   const snapshot = persistImageSnapshot({ storageDir, data: readFileSync(path), mediaType: 'image/png' });
 *   return withImages(`Read image: ${path}`, [{ path: snapshot.path, mediaType: 'image/png', source: path }]);
 * }
 * ```
 *
 * The returned object is recognized by the tool-executor via the
 * `__withImages` marker. Tools that don't need images should simply
 * return a normal value (string, object, etc.) — no wrapper needed.
 */
export function withImages(text: string, images: ImageInput[]): WithImagesResult {
  return { __withImages: true, text, images };
}

export interface ImageSnapshotInput {
  /** 受管图片目录，由宿主决定；本函数不规定它的位置。 */
  storageDir: string;
  /** 图片字节。 */
  data: Buffer;
  /** MIME 类型；不在可固化列表内时必须同时给出 ext。 */
  mediaType?: string;
  /** 显式扩展名（不含点），用于宿主既有的命名约定；给出时不再按 mediaType 推导。 */
  ext?: string;
}

export interface ImageSnapshot {
  /** 快照的绝对路径，可直接作为 ImageInput.path。 */
  path: string;
  /** 库内文件名：内容哈希 + 扩展名。 */
  filename: string;
  /** 字节数。 */
  size: number;
}

/**
 * 把图片字节固化成内容寻址的快照，返回可直接引用的路径。
 *
 * 所有产图方（工具、MCP 适配器、宿主的上传路由）共用这一份实现，因此
 * 字节相同的图片无论来自哪条路径都落到同一个文件：
 * - 文件名 = 内容哈希 + 扩展名。消息引用快照后，原文件被移动、删除或
 *   覆盖都不会改变历史上下文。
 * - 目标文件已存在且字节一致时不重写；同名但字节不一致（损坏）时重写。
 *
 * 目录只是参数：本函数不知道、也不规定宿主把图片库放在哪里。
 */
export function persistImageSnapshot(input: ImageSnapshotInput): ImageSnapshot {
  const { data } = input;
  const derived = input.mediaType !== undefined && Object.hasOwn(SNAPSHOT_EXTENSIONS, input.mediaType)
    ? SNAPSHOT_EXTENSIONS[input.mediaType]
    : undefined;
  const ext = input.ext ?? derived;
  if (!ext) {
    throw new Error(`Unsupported image MIME type: ${input.mediaType ?? '(none)'}`);
  }
  if (!/^[a-z0-9]+$/i.test(ext)) {
    throw new Error(`Invalid image extension: ${ext}`);
  }
  const storageDir = resolve(input.storageDir);
  const hash = createHash('sha256').update(data.toString('base64')).digest('hex').slice(0, 32);
  const filename = `${hash}.${ext}`;
  const snapshotPath = resolve(storageDir, filename);
  mkdirSync(storageDir, { recursive: true });
  if (!existsSync(snapshotPath) || !readFileSync(snapshotPath).equals(data)) {
    writeFileSync(snapshotPath, data);
  }
  return { path: snapshotPath, filename, size: data.length };
}

/**
 * Type guard: does this value carry the `__withImages` marker?
 */
export function isWithImagesResult(data: unknown): data is WithImagesResult {
  return (
    typeof data === 'object' &&
    data !== null &&
    !Array.isArray(data) &&
    (data as Record<string, unknown>)[TOOL_IMAGES_MARKER] === true
  );
}
