import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { DebugHub, type Agent, type Message } from '@agentdevjs/core';
import { ViewerWorker } from '../src/viewer-worker.js';

it('repairs a rejected final delta on the live socket without another Agent turn', async () => {
  const name = `viewer-message-recovery-${randomUUID()}`;
  const address = process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : join(tmpdir(), `${name}.sock`);
  vi.stubEnv('AGENTDEV_UDS_PATH', address);
  vi.stubEnv('AGENTDEV_VIEWER_ADDR', undefined);
  vi.stubEnv('AGENTDEV_VIEWER_HTTP_BIND', '127.0.0.1');
  vi.stubEnv('AGENTDEV_DEBUG_TRANSPORT', 'viewer-worker');
  const worker = new ViewerWorker(0, false, address);
  const hub = DebugHub.getInstance();
  const first: Message[] = [{ role: 'user', content: 'first' }];
  const last: Message[] = [...first, { role: 'assistant', content: 'final answer' }];
  let agentId: string | undefined;
  try {
    await worker.start();
    await hub.start(0, false);
    agentId = hub.registerAgent({ getContext: () => ({ getGeneration: () => 0 }) } as unknown as Agent, name);
    const http = (worker as any).server.address();
    const read = async () => {
      const response = await fetch(`http://127.0.0.1:${http.port}/api/agents/${agentId}/message-sync`);
      if (response.status === 404) return null;
      expect(response.status).toBe(200);
      return response.json();
    };
    hub.pushMessages(agentId, first, undefined, [100]);
    await vi.waitFor(async () => expect(await read()).toMatchObject({ messages: first, timestamps: [100] }));
    // Inject a receiver-side baseline mismatch. The publisher retains its last
    // sent base and will send an ordinary append, not a full snapshot.
    worker.handlePushMessages({ agentId, mode: 'full', generation: 0, messages: [] });
    expect(await read()).toMatchObject({ messages: [] });
    hub.pushMessages(agentId, last, undefined, [100, 200]);
    await vi.waitFor(async () => expect(await read()).toMatchObject({ messages: last, timestamps: [100, 200] }));
  } finally {
    if (agentId) hub.unregisterAgent(agentId);
    hub.disconnect();
    await worker.stop();
    vi.unstubAllEnvs();
  }
});
