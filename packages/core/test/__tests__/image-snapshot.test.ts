/**
 * persistImageSnapshot 内容寻址快照测试
 *
 * 使用者是所有产图方：read_image、MCP 适配器、宿主的上传路由。它们依赖两项承诺：
 * 1. 字节相同 → 库里是同一个文件、返回同一个路径（跨来源去重，重复读取不重写）；
 * 2. 文件名规则不变：宿主磁盘上已有按该规则命名的快照，规则一变即全部失配。
 *    所以下面的文件名用固定字面量钉死（2026-12-13 由当时的实现算出），
 *    不在测试里重算哈希——重算会把实现的错误原样带进预期。
 */

import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { persistImageSnapshot } from '../../src/core/tool-result-images.js';

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZQAAAABJRU5ErkJggg==',
  'base64',
);
const PNG_NAME_HASH = '890f8724925e4917bb51f21dba0f1455';
const SVG_BYTES = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
const SVG_NAME_HASH = '0bf81c0447835e8d3f37cd059d3b26d2';

describe('persistImageSnapshot', () => {
  const roots: string[] = [];

  function store(): { root: string; storageDir: string } {
    const root = mkdtempSync(join(tmpdir(), 'agentdev-snapshot-'));
    roots.push(root);
    return { root, storageDir: join(root, 'images') };
  }

  afterEach(() => {
    while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
  });

  it('stores the bytes under their content-addressed name and returns a reference to that file', () => {
    const { storageDir } = store();

    const snapshot = persistImageSnapshot({ storageDir, data: PNG_BYTES, mediaType: 'image/png' });

    expect(snapshot).toEqual({ path: join(storageDir, `${PNG_NAME_HASH}.png`), filename: `${PNG_NAME_HASH}.png`, size: 67 });
    expect(readFileSync(snapshot.path).equals(PNG_BYTES)).toBe(true);
  });

  it('returns the same file for identical bytes and leaves that file untouched', () => {
    const { storageDir } = store();
    const first = persistImageSnapshot({ storageDir, data: PNG_BYTES, mediaType: 'image/png' });
    const writtenAt = statSync(first.path).mtimeMs;

    const second = persistImageSnapshot({ storageDir, data: Buffer.from(PNG_BYTES), mediaType: 'image/png' });

    expect(second.path).toBe(first.path);
    expect(readdirSync(storageDir)).toEqual([`${PNG_NAME_HASH}.png`]);
    expect(statSync(first.path).mtimeMs).toBe(writtenAt);
  });

  it('keeps different bytes apart and repairs a snapshot whose bytes no longer match its name', () => {
    const { storageDir } = store();
    const first = persistImageSnapshot({ storageDir, data: PNG_BYTES, mediaType: 'image/png' });
    writeFileSync(first.path, 'damaged');

    const repaired = persistImageSnapshot({ storageDir, data: PNG_BYTES, mediaType: 'image/png' });
    const other = persistImageSnapshot({ storageDir, data: Buffer.from('another-image'), mediaType: 'image/png' });

    // 调用方拿到的路径必须永远指向与入参一致的字节，哪怕库里的同名文件被改坏过。
    expect(repaired.path).toBe(first.path);
    expect(readFileSync(repaired.path).equals(PNG_BYTES)).toBe(true);
    expect(other.path).not.toBe(first.path);
    expect(readdirSync(storageDir)).toHaveLength(2);
  });

  it('keeps the extensions every producer used before the storage logic was shared', () => {
    const { storageDir } = store();

    const jpeg = persistImageSnapshot({ storageDir, data: PNG_BYTES, mediaType: 'image/jpeg' });
    const webp = persistImageSnapshot({ storageDir, data: PNG_BYTES, mediaType: 'image/webp' });

    // read_image 曾把 jpeg 存成 .jpg、MCP 适配器与上传路由各有一张 MIME 表；
    // 扩展名一旦改变，同名不同扩展的旧快照就不再被复用。
    expect(jpeg.filename).toBe(`${PNG_NAME_HASH}.jpg`);
    expect(webp.filename).toBe(`${PNG_NAME_HASH}.webp`);
  });

  it('lets a host keep its own extension for image types outside the snapshot list', () => {
    const { storageDir } = store();

    const snapshot = persistImageSnapshot({ storageDir, data: SVG_BYTES, mediaType: 'image/svg+xml', ext: 'svg' });

    expect(snapshot.filename).toBe(`${SVG_NAME_HASH}.svg`);
    expect(readFileSync(snapshot.path).equals(SVG_BYTES)).toBe(true);
  });

  it('rejects input it cannot name, before creating anything on disk', () => {
    const { storageDir } = store();

    expect(() => persistImageSnapshot({ storageDir, data: PNG_BYTES, mediaType: 'image/svg+xml' }))
      .toThrow('Unsupported image MIME type: image/svg+xml');
    expect(() => persistImageSnapshot({ storageDir, data: PNG_BYTES }))
      .toThrow('Unsupported image MIME type: (none)');
    // MIME 类型可能来自第三方 MCP 服务器：不能靠原型链上的键蒙混过关。
    expect(() => persistImageSnapshot({ storageDir, data: PNG_BYTES, mediaType: 'constructor' }))
      .toThrow('Unsupported image MIME type: constructor');
    // 扩展名会成为文件名的一段，不能夹带路径分隔符。
    expect(() => persistImageSnapshot({ storageDir, data: PNG_BYTES, mediaType: 'image/png', ext: 'png/../../x' }))
      .toThrow('Invalid image extension');

    expect(existsSync(storageDir)).toBe(false);
  });

  it('throws instead of returning a path when the store directory cannot be created', () => {
    const { root, storageDir } = store();
    writeFileSync(storageDir, 'not a directory');

    // 静默返回一个不存在的路径，会让调用方把一张永远加载不出来的图写进对话记录。
    expect(() => persistImageSnapshot({ storageDir, data: PNG_BYTES, mediaType: 'image/png' })).toThrow();
    expect(readdirSync(root)).toEqual(['images']);
    expect(readFileSync(storageDir, 'utf8')).toBe('not a directory');
  });
});
