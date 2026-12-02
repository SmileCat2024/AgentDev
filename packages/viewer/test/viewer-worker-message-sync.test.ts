import { expect, it } from 'vitest';
import { ViewerWorker } from '../src/viewer-worker.js';

const row = (content: string) => ({ role: 'assistant', content });
const agentId = 'message-sync-test';
function fixture() {
  const worker = new ViewerWorker(0, false);
  worker.handleRegisterAgent({ agentId, name: 'Message sync' }, 'sender-1');
  const publish = (messages: ReturnType<typeof row>[], timestamps = messages.map((_, i) => i + 100), wire = {}) =>
    worker.handlePushMessages({ agentId, mode: 'full', generation: 1, messages, timestamps, ...wire });
  const read = (path = '/message-sync') => {
    let status = 0, body = '';
    (worker as any).handleAPI({ method: 'GET', url: `/api/agents/${agentId}${path}` }, {
      writeHead(value: number) { status = value; }, end(value: string) { body = value; },
    });
    return { status, json: status === 404 ? null : JSON.parse(body) };
  };
  return { worker, publish, read };
}

it('keeps the most recent rows across append, tail and full publications under a byte limit', () => {
  const { worker, publish, read } = fixture();
  const [a, b, c, d] = ['甲', '乙', '丙', '丁'].map(row);
  (worker as any).MAX_BYTES = 2 * Buffer.byteLength(JSON.stringify(a));
  publish([a, b], [1, 2]);
  publish([c], [3], { mode: 'append', baseCount: 2 });
  expect(read().json).toMatchObject({ messages: [b, c], timestamps: [2, 3] });
  publish([d], [4], { mode: 'tail', baseCount: 3 });
  expect(read().json).toMatchObject({ messages: [b, d], timestamps: [2, 4] });
  publish([a, b, d], [1, 2, 4]);
  expect(read().json).toMatchObject({ messages: [b, d], timestamps: [2, 4] });
  const oversized = row('新'.repeat(100));
  publish([a, b, oversized], [1, 2, 5]);
  expect(read().json).toMatchObject({ messages: [oversized], timestamps: [5] });
});

it('accepts successive appends after trimming by count and keeps timestamps aligned', () => {
  const { worker, publish, read } = fixture();
  (worker as any).MAX_MESSAGES = 2;
  publish([row('1'), row('2')], [1, 2]);
  publish([row('3')], [3], { mode: 'append', baseCount: 2 });
  publish([row('4')], [4], { mode: 'append', baseCount: 3 });
  publish([row('4 updated')], [5], { mode: 'tail', baseCount: 4 });
  expect(read().json).toMatchObject({ messages: [row('3'), row('4 updated')], timestamps: [3, 5] });
});

it('a replacement publisher does not expose the old transcript as its own baseline', () => {
  const { worker, publish, read } = fixture();
  publish([row('old')]);
  const baseline = read().json.messageSync.version;
  const query = `/message-sync?from=${baseline}`;
  (worker as any).handleUDSMessage({ type: 'register-agent', agentId, name: 'Replacement' }, {}, 'sender-2');
  expect(read().status).toBe(503);
  expect(read(query).status).toBe(503);
  (worker as any).handleUDSMessage({ type: 'push-messages', agentId, messages: [row('late old')] }, {}, 'sender-1');
  expect(read(query).status).toBe(503);
  (worker as any).handleUDSMessage({ type: 'unregister-agent', agentId }, {}, 'sender-1');
  expect(read(query).status).toBe(503);
  (worker as any).handleUDSMessage({ type: 'push-messages', agentId, messages: [], mode: 'full' }, {}, 'sender-2');
  const reply = read(query);
  expect(reply.status).toBe(200);
  expect(reply.json).toMatchObject({ messageSync: { kind: 'snapshot' }, messages: [], timestamps: [] });
  expect(reply.json.messageSync.version).not.toBe(baseline);
});

it('serves timestamp-only edits and then an unchanged reply without a message body', () => {
  const { publish, read } = fixture();
  const messages = [row('head'), row('tail')];
  publish(messages, [1, 2]);
  const base = read().json.messageSync.version;
  publish(messages, [1, 3]);
  const edited = read(`/message-sync?from=${base}`).json;
  expect(edited).toMatchObject({ messageSync: { kind: 'patch', base, keep: 1 }, messages: [row('tail')], timestamps: [3] });
  expect(read(`/message-sync?from=${edited.messageSync.version}`).json).toEqual({
    messageSync: { kind: 'unchanged', version: edited.messageSync.version },
  });
});

it('only the versioned route serves live messages and rejects positional reads', () => {
  const { worker, publish, read } = fixture();
  expect(read().status).toBe(503);
  publish([row('live')]);
  for (const suffix of ['', '?since=0', '?tail=1', '?sync=1']) expect(read(`/messages${suffix}`).status).toBe(404);
  for (const suffix of ['?since=0', '?tail=1', '?from=a&from=b']) expect(read(`/message-sync${suffix}`).status).toBe(400);
  worker.handleUnregisterAgent({ agentId });
  expect(read().status).toBe(410);
});
