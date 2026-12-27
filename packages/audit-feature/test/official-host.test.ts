/**
 * WO-07 官方运行包契约：@agentdevjs/audit-feature。
 *
 * 真实 AuditFeature guard 与真实 ShellFeature bash 工具接入 ThreadHost；
 * 审计模型使用回环 HTTP 的 OpenAI 兼容确定性替身，不连接真实模型服务。
 */

import { afterEach, describe, expect, it } from 'vitest';
import { access, readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { AuditFeature } from '@agentdevjs/audit-feature';
import { ShellFeature } from '@agentdevjs/shell-feature';
import {
  createOfficialHarness,
  lastToolMessage,
  parseToolMessage,
  scriptedLlm,
} from '../../../test/official/helpers.js';

const servers: Server[] = [];
const harnesses: Array<{ dispose(): Promise<void> }> = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.dispose();
  }
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
});

async function startAuditModelServer(): Promise<{ port: number; requests: string[] }> {
  const requests: string[] = [];
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end();
      return;
    }
    let raw = '';
    for await (const chunk of request) raw += String(chunk);
    const body = JSON.parse(raw) as {
      messages?: Array<{ role?: string; content?: string }>;
    };
    const userContent = body.messages?.find((m) => m.role === 'user')?.content ?? '';
    requests.push(userContent);
    if (userContent.includes('MODEL_ERROR')) {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'deterministic audit outage' } }));
      return;
    }
    const malicious = userContent.includes('rm -rf') || userContent.includes('nope');
    const content = JSON.stringify(
      malicious
        ? {
            is_malicious: true,
            risk_level: 'High',
            threat_types: ['destructive'],
            analysis: 'blocked by deterministic audit',
            obfuscation_detected: true,
          }
        : {
            is_malicious: false,
            risk_level: 'Low',
            threat_types: [],
            analysis: 'transparent safe command',
            obfuscation_detected: false,
          },
    );
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        id: 'chatcmpl-audit',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: 'audit-test-model',
        choices: [
          { index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as AddressInfo).port, requests };
}

describe('official package: @agentdevjs/audit-feature', () => {
  it('guards real bash calls: denies malicious commands, allows safe ones, and records hook effects', async () => {
    const { port, requests } = await startAuditModelServer();
    const harness = await createOfficialHarness({
      featureFactories: (root) => [
        new AuditFeature({
          enabled: true,
          enableCache: false,
          baseUrl: `http://127.0.0.1:${port}`,
          model: 'audit-test-model',
          workspaceDir: root,
        }),
        new ShellFeature({
          workspaceDir: root,
          workdir: root,
          resourceRoot: root,
          bashEnabled: true,
          powershellEnabled: false,
        }),
      ],
      llm: scriptedLlm([
        () => ({
          content: '',
          toolCalls: [{
            id: 'audit-deny',
            name: 'bash',
            arguments: { command: 'echo nope > audit-denied.txt' },
          }],
          stopReason: 'tool_calls',
        }),
        (messages) => {
          const envelope = parseToolMessage(lastToolMessage(messages));
          expect(envelope.success).toBe(false);
          expect(String(envelope.error ?? envelope.result ?? '')).toContain('blocked by deterministic audit');
          return {
            content: '',
            toolCalls: [{
              id: 'audit-allow',
              name: 'bash',
              arguments: { command: 'echo safe > audit-allowed.txt' },
            }],
            stopReason: 'tool_calls',
          };
        },
        (messages) => {
          const envelope = parseToolMessage(lastToolMessage(messages));
          expect(envelope.success).toBe(true);
          return { content: 'audit flow complete', stopReason: 'stop' };
        },
      ]),
    });
    harnesses.push(harness);

    const declaration = harness.host.getDeclaration();
    const audit = declaration.features.find((feature) => feature.featureName === 'audit');
    expect(audit).toMatchObject({
      packageName: '@agentdevjs/audit-feature',
      packageVersion: expect.any(String),
      stateful: false,
      tools: [],
    });
    expect(audit?.hooks).toEqual([
      expect.objectContaining({ lifecycle: 'ToolUse', kind: 'guard', role: 'advisor' }),
    ]);
    expect(declaration.tools).toContain('bash');

    const outcome = await harness.host.runCall('audit commands');
    expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
    expect(outcome.response).toBe('audit flow complete');
    expect(requests).toHaveLength(2);

    await expect(access(join(harness.root, 'audit-denied.txt'))).rejects.toThrow();
    expect((await readFile(join(harness.root, 'audit-allowed.txt'), 'utf-8')).trim()).toBe('safe');

    const effects = (await harness.store.readHookEffects(harness.threadId)).effects;
    expect(effects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          hookName: 'audit.auditBashCommand',
          effect: 'deny',
          target: expect.objectContaining({ kind: 'tool-call' }),
        }),
        expect.objectContaining({
          hookName: 'audit.auditBashCommand',
          effect: 'allow',
        }),
      ]),
    );
  });

  it('fails open with a recorded warning when the audit model endpoint errors', async () => {
    const { port, requests } = await startAuditModelServer();
    const harness = await createOfficialHarness({
      featureFactories: (root) => [
        new AuditFeature({
          enabled: true,
          enableCache: false,
          baseUrl: `http://127.0.0.1:${port}`,
          model: 'audit-test-model',
          workspaceDir: root,
        }),
        new ShellFeature({
          workspaceDir: root,
          workdir: root,
          resourceRoot: root,
          bashEnabled: true,
          powershellEnabled: false,
        }),
      ],
      llm: scriptedLlm([
        () => ({
          content: '',
          toolCalls: [{ id: 'audit-outage', name: 'bash', arguments: { command: 'echo MODEL_ERROR > audit-outage.txt' } }],
          stopReason: 'tool_calls',
        }),
        (messages) => {
          const envelope = parseToolMessage(lastToolMessage(messages));
          expect(envelope.success).toBe(true);
          return { content: 'outage handled', stopReason: 'stop' };
        },
      ]),
    });
    harnesses.push(harness);
    const outcome = await harness.host.runCall('audit outage');
    expect(outcome.status, JSON.stringify(outcome.error)).toBe('completed');
    expect(outcome.response).toBe('outage handled');
    expect(requests).toHaveLength(1);
    expect((await readFile(join(harness.root, 'audit-outage.txt'), 'utf-8')).trim()).toBe('MODEL_ERROR');
  });
});
