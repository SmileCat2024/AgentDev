import { describe, it, expect } from 'vitest';
import { ViewerWorker } from '../src/viewer-worker.js';

/**
 * 执行者归属（ADR-0065 / RuntimeBinding）：一份状态副本只属于当前绑定的执行
 * 实例与其连接。旧连接、旧实例的迟到帧不能改写已确认的新状态，重连也不能
 * 凭输入租约推断轮次是否存活。
 *
 * 观察点走真实 IPC 入口（handleUDSMessage），连接归属校验就在那里生效；
 * 直接调用 handlePushNotification 会绕过该边界，测不到本契约。
 */

function getTestUdsPath(): string {
  return `\\\\.\\pipe\\agentdev-runtime-ownership-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 一个可写入的假连接；只记录写出的帧，不需要真实 socket。 */
function fakeSocket() {
  const frames: any[] = [];
  return { frames, write(line: string) { frames.push(JSON.parse(line)); return true; } };
}

function connect(worker: ViewerWorker, clientId: string) {
  const socket = fakeSocket();
  (worker as any).udsClients.set(clientId, socket as any);
  return socket;
}

function registerVia(worker: ViewerWorker, clientId: string, runtimeInstanceId: string, agentId: string): void {
  const socket = (worker as any).udsClients.get(clientId);
  (worker as any).handleUDSMessage({
    type: 'register-agent', agentId, name: 'Ownership Test', runtimeInstanceId,
  }, socket, clientId);
}

function notifyVia(worker: ViewerWorker, clientId: string, agentId: string, type: string, data = {}): void {
  const socket = (worker as any).udsClients.get(clientId);
  (worker as any).handleUDSMessage({
    type: 'push-notification', agentId,
    notification: { type, category: type.startsWith('tool.') ? 'event' : 'state', timestamp: Date.now(), data },
  }, socket, clientId);
}

function runtime(worker: ViewerWorker, agentId: string) {
  return worker.getNotificationSnapshot(agentId)!.runtime;
}

function createWorker(agentId: string): ViewerWorker {
  const worker = new ViewerWorker(0, false, getTestUdsPath());
  worker.getOrCreateSession(agentId, 'Ownership Test');
  return worker;
}

describe('ViewerWorker runtime state: publisher ownership', () => {
  it('rejects state from a connection that no longer owns the session', () => {
    const agentId = 'owner-fencing';
    const worker = createWorker(agentId);
    connect(worker, 'link-a');
    connect(worker, 'link-b');
    registerVia(worker, 'link-a', 'instance-A', agentId);
    registerVia(worker, 'link-b', 'instance-B', agentId);

    // Positive control: the current owner really can publish, so a later
    // "unchanged" reading means the frame was refused, not that the path is dead.
    notifyVia(worker, 'link-b', agentId, 'call.start');
    expect(runtime(worker, agentId).callActive).toBe(true);

    notifyVia(worker, 'link-a', agentId, 'call.finish', { status: 'completed', reason: 'completed' });
    expect(runtime(worker, agentId).callActive).toBe(true);
  });

  it('rejects a state frame whose instance identity is not the bound one', () => {
    const agentId = 'instance-fenced-frames';
    const worker = createWorker(agentId);
    connect(worker, 'link-b');
    registerVia(worker, 'link-b', 'instance-B', agentId);
    notifyVia(worker, 'link-b', agentId, 'call.start');
    expect(runtime(worker, agentId).callActive).toBe(true);

    // Same connection, stale instance identity: a frame from the replaced
    // execution side must not finish the new instance's turn.
    const socket = (worker as any).udsClients.get('link-b');
    (worker as any).handleUDSMessage({
      type: 'push-notification', agentId, runtimeInstanceId: 'instance-A',
      notification: { type: 'call.finish', category: 'state', timestamp: Date.now(),
        data: { status: 'completed', reason: 'completed' } },
    }, socket, 'link-b');
    expect(runtime(worker, agentId).callActive).toBe(true);
  });

  it('rejects a registration from an instance the host already replaced', () => {
    const agentId = 'superseded-instance';
    const worker = createWorker(agentId);
    connect(worker, 'link-a');
    connect(worker, 'link-b');
    registerVia(worker, 'link-a', 'instance-A', agentId);
    // The host replaces the execution instance only after the old connection is
    // gone, so drop link-a before registering instance-B — otherwise the
    // live-owner check, not the superseded check, is what rejects link-a later.
    (worker as any).udsClients.delete('link-a');
    registerVia(worker, 'link-b', 'instance-B', agentId);
    notifyVia(worker, 'link-b', agentId, 'call.start');

    // instance-A was replaced; its late registration must not become the owner
    // again — otherwise its state frames would pass the ownership check.
    connect(worker, 'link-a');
    registerVia(worker, 'link-a', 'instance-A', agentId);
    notifyVia(worker, 'link-a', agentId, 'call.finish', { status: 'completed', reason: 'completed' });
    expect(runtime(worker, agentId).callActive).toBe(true);
  });

  it('keeps the running turn across a reconnect of the same instance without an input lease', () => {
    const agentId = 'same-instance-reconnect';
    const worker = createWorker(agentId);
    connect(worker, 'link-a');
    registerVia(worker, 'link-a', 'instance-A', agentId);
    notifyVia(worker, 'link-a', agentId, 'call.start');
    notifyVia(worker, 'link-a', agentId, 'tool.start', { toolName: 'read', callId: 'call-1' });

    // The old connection drops, a new one registers the same instance with no
    // input lease (no interactive input is pending). Same instance = reconnect,
    // so the live turn survives; an input lease is not the identity of a process.
    (worker as any).udsClients.delete('link-a');
    connect(worker, 'link-b');
    registerVia(worker, 'link-b', 'instance-A', agentId);

    expect(runtime(worker, agentId).callActive).toBe(true);
    expect(runtime(worker, agentId).activeToolCount).toBe(1);
  });

  it('discards a replaced instance’s residual turn state', () => {
    const agentId = 'instance-replacement';
    const worker = createWorker(agentId);
    connect(worker, 'link-a');
    registerVia(worker, 'link-a', 'instance-A', agentId);
    notifyVia(worker, 'link-a', agentId, 'call.start');
    notifyVia(worker, 'link-a', agentId, 'tool.start', { toolName: 'read', callId: 'call-1' });

    // A different instance means the old process is gone; its unfinished call
    // cannot be carried into the newcomer, or the bar stays on "executing".
    (worker as any).udsClients.delete('link-a');
    connect(worker, 'link-b');
    registerVia(worker, 'link-b', 'instance-B', agentId);

    expect(runtime(worker, agentId).callActive).toBe(false);
    expect(runtime(worker, agentId).activeToolCount).toBe(0);
    expect(runtime(worker, agentId).stage).toBe('idle');
  });
});
