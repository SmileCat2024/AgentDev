/**
 * ShellFeature 后台通知投递注入与 ThreadHost 禁止 Viewer 回退。
 */

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WakeupDeliveryEvent, WakeupDeliver } from '@agentdevjs/core';
import { ShellFeature } from '../src/index.js';

const root = mkdtempSync(join(tmpdir(), 'agentdev-shell-deliver-'));
const fakeBash = join(root, 'fake-bash');
writeFileSync(fakeBash, '');

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function initCtx(deliverWakeup?: WakeupDeliver) {
  return {
    agentId: `agent-shell-deliver-${Math.random().toString(36).slice(2, 8)}`,
    config: {},
    logger: console,
    featureConfig: { bashPath: fakeBash, powershellEnabled: false },
    getFeature: () => undefined,
    registerTool: () => {},
    dataSourceRegistry: {},
    ...(deliverWakeup ? { deliverWakeup } : {}),
  } as never;
}

async function flushAggregation(): Promise<void> {
  await vi.advanceTimersByTimeAsync(300);
}

describe('ShellFeature host-injected wakeup deliver', () => {
  it('uses the deliver injected through ShellFeature config and never falls back to Viewer', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const events: WakeupDeliveryEvent[] = [];
    const feature = new ShellFeature({
      workspaceDir: root,
      workdir: root,
      resourceRoot: root,
      deliver: async (event) => {
        events.push(event);
      },
    });
    await feature.getAsyncTools(initCtx());
    const access = feature.getBackgroundAccess();
    expect(access).not.toBeNull();
    const handle = access!.registerWork({ id: 'w-config', summary: 'config deliver' });
    access!.submitNotice({ workId: 'w-config', text: 'config-delivered', terminal: true });
    await flushAggregation();
    expect(events).toHaveLength(1);
    expect(events[0]!.text).toBe('config-delivered');
    expect(events[0]!.workIds).toEqual(['w-config']);
    expect(fetchMock).not.toHaveBeenCalled();
    handle.release();
    await feature.onDestroy();
  });

  it('uses FeatureInitContext.deliverWakeup for ThreadHost and never touches Viewer HTTP', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const events: WakeupDeliveryEvent[] = [];
    const deliverWakeup: WakeupDeliver = async (event) => {
      events.push(event);
    };
    const feature = new ShellFeature({ workspaceDir: root, workdir: root, resourceRoot: root });
    await feature.getAsyncTools(initCtx(deliverWakeup));
    const access = feature.getBackgroundAccess();
    expect(access).not.toBeNull();
    const handle = access!.registerWork({ id: 'w-host', summary: 'host deliver' });
    access!.submitNotice({ workId: 'w-host', text: 'host-delivered', terminal: true });
    await flushAggregation();
    expect(events).toHaveLength(1);
    expect(events[0]!.text).toBe('host-delivered');
    expect(fetchMock).not.toHaveBeenCalled();
    handle.release();
    await feature.onDestroy();
  });

  it('keeps failed ThreadHost wakeup deliveries as unsent without falling back to Viewer', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const deliverWakeup: WakeupDeliver = async () => {
      throw new Error('Background wakeup delivery is not available in this ThreadHost');
    };
    const feature = new ShellFeature({ workspaceDir: root, workdir: root, resourceRoot: root });
    await feature.getAsyncTools(initCtx(deliverWakeup));
    const access = feature.getBackgroundAccess();
    expect(access).not.toBeNull();
    const handle = access!.registerWork({ id: 'w-unsent', summary: 'unsent deliver' });
    access!.submitNotice({ workId: 'w-unsent', text: 'retained', terminal: true });
    await flushAggregation();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(access!.hasUndelivered('w-unsent')).toBe(true);
    handle.release();
    await feature.onDestroy();
  });

  it('preserves legacy Viewer delivery only when no host channel is provided', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ success: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const feature = new ShellFeature({ workspaceDir: root, workdir: root, resourceRoot: root });
    await feature.getAsyncTools(initCtx());
    const access = feature.getBackgroundAccess();
    expect(access).not.toBeNull();
    const handle = access!.registerWork({ id: 'w-legacy', summary: 'legacy deliver' });
    access!.submitNotice({ workId: 'w-legacy', text: 'legacy-delivered', terminal: true });
    await flushAggregation();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    handle.release();
    await feature.onDestroy();
  });
});
