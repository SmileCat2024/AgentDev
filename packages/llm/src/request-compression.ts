/**
 * HTTP 传输层的请求体压缩。
 *
 * 只改变线上字节的编码（Content-Encoding: gzip），JSON 文档本身不变：共享端 /
 * 反向代理后的服务按标准 HTTP 语义解压后拿到同一份原生请求。用于远程模型
 * 共享这类经过请求体上限较小网关的链路，不改变模型协议与流式响应。
 */

import { gzip } from 'node:zlib';
import { promisify } from 'node:util';

export type RequestCompression = 'gzip';

const gzipAsync = promisify(gzip);

/** 按配置压缩序列化后的 JSON 请求体；未启用时返回 null。 */
export async function compressRequestBody(
  body: string,
  compression: RequestCompression | undefined,
): Promise<Uint8Array | null> {
  if (compression !== 'gzip') return null;
  return gzipAsync(Buffer.from(body));
}
