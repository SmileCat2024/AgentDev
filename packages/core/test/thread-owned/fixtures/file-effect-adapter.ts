/**
 * WO-04 受控工具的外部副作用替身（位于 Core 事件账本之外）。
 *
 * - 副作用计数与结果摘要写入独立目录，由执行它的进程之外的文件系统见证；
 * - `execute` 以幂等键哈希独占创建效果文件，重复调用不会产生第二次副作用；
 * - 每次 `execute` / `reconcile` 调用追加独立日志，供测试核对是否发生静默重做；
 * - `reconcile` 只返回能力方证据（executed 或已核实 absent），不授权重做。
 */

import { createHash } from 'node:crypto';
import { appendFile, mkdir, open, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import type {
  ToolEffectCheckpoint,
  ToolEffectRequest,
  ToolEffectResult,
  ToolReconcileEvidence,
  ToolReconcileRequest,
  ToolSideEffectAdapter,
} from '../../../src/core/thread-owned/index.js';

const EFFECT_FILE_PREFIX = 'effect-';
const EXECUTE_LOG = 'execute-invocations.ndjson';
const RECONCILE_LOG = 'reconcile-invocations.ndjson';

export interface FileEffectRecord {
  readonly callId: string;
  readonly toolName: string;
  readonly idempotencyKey: string;
  readonly resultDigest: string;
  readonly count: number;
}

export function effectDigest(callId: string, toolName: string): string {
  return `sha256:${createHash('sha256')
    .update(JSON.stringify(['wo04-tool-effect', callId, toolName]), 'utf8')
    .digest('hex')}`;
}

function fileKey(idempotencyKey: string): string {
  return createHash('sha256').update(idempotencyKey, 'utf8').digest('hex');
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

export class FileEffectAdapter implements ToolSideEffectAdapter {
  readonly effectDir: string;

  constructor(effectDir: string) {
    this.effectDir = effectDir;
  }

  private effectFile(idempotencyKey: string): string {
    return join(this.effectDir, `${EFFECT_FILE_PREFIX}${fileKey(idempotencyKey)}.json`);
  }

  async execute(
    request: ToolEffectRequest,
    checkpoint: ToolEffectCheckpoint,
  ): Promise<ToolEffectResult> {
    await mkdir(this.effectDir, { recursive: true });
    await appendFile(
      join(this.effectDir, EXECUTE_LOG),
      `${JSON.stringify({ callId: request.callId, idempotencyKey: request.idempotencyKey })}\n`,
      'utf8',
    );
    await checkpoint('during-side-effect');

    const file = this.effectFile(request.idempotencyKey);
    let existing: string | null = null;
    try {
      existing = await readFile(file, 'utf8');
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
    if (existing !== null) {
      const parsed = JSON.parse(existing) as FileEffectRecord;
      return { resultDigest: parsed.resultDigest };
    }

    const digest = effectDigest(request.callId, request.toolName);
    const record: FileEffectRecord = {
      callId: request.callId,
      toolName: request.toolName,
      idempotencyKey: request.idempotencyKey,
      resultDigest: digest,
      count: 1,
    };
    try {
      const handle = await open(file, 'wx');
      try {
        await handle.writeFile(JSON.stringify(record), 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
      const raceExisting = JSON.parse(await readFile(file, 'utf8')) as FileEffectRecord;
      return { resultDigest: raceExisting.resultDigest };
    }
    return { resultDigest: digest };
  }

  async reconcile(request: ToolReconcileRequest): Promise<ToolReconcileEvidence> {
    await mkdir(this.effectDir, { recursive: true });
    await appendFile(
      join(this.effectDir, RECONCILE_LOG),
      `${JSON.stringify({ callId: request.callId, idempotencyKey: request.idempotencyKey })}\n`,
      'utf8',
    );
    const file = this.effectFile(request.idempotencyKey);
    try {
      const content = await readFile(file, 'utf8');
      const parsed = JSON.parse(content) as FileEffectRecord;
      return { outcome: 'executed', resultDigest: parsed.resultDigest };
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
      return { outcome: 'absent' };
    }
  }
}

export async function readEffectRecords(effectDir: string): Promise<FileEffectRecord[]> {
  let names: string[];
  try {
    names = await readdir(effectDir);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  }
  const records: FileEffectRecord[] = [];
  for (const name of names.filter((entry) => entry.startsWith(EFFECT_FILE_PREFIX)).sort()) {
    records.push(JSON.parse(await readFile(join(effectDir, name), 'utf8')) as FileEffectRecord);
  }
  return records;
}

export async function totalEffectCount(effectDir: string): Promise<number> {
  return (await readEffectRecords(effectDir)).reduce((total, record) => total + record.count, 0);
}

export async function effectCountForCall(effectDir: string, callId: string): Promise<number> {
  return (await readEffectRecords(effectDir))
    .filter((record) => record.callId === callId)
    .reduce((total, record) => total + record.count, 0);
}

async function readInvocationLog(effectDir: string, fileName: string): Promise<Array<{ callId: string }>> {
  try {
    const content = await readFile(join(effectDir, fileName), 'utf8');
    return content
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { callId: string });
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  }
}

export async function executeInvocationCountForCall(
  effectDir: string,
  callId: string,
): Promise<number> {
  return (await readInvocationLog(effectDir, EXECUTE_LOG)).filter(
    (entry) => entry.callId === callId,
  ).length;
}

export async function reconcileInvocationCountForCall(
  effectDir: string,
  callId: string,
): Promise<number> {
  return (await readInvocationLog(effectDir, RECONCILE_LOG)).filter(
    (entry) => entry.callId === callId,
  ).length;
}
