import { it, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assembleThreadHost, classifyAndWrapError, openJsonlThreadStore } from '../../src/index.js';
import { createThread } from './wo08-helpers.js';

it('ThreadHost terminates with auth_required after one rejected recovery retry and preserves null effort', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'request-edge-auth-'));
  try {
    const store = openJsonlThreadStore({ rootDir });
    const threadId = 'probe-auth-reject';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });
    const swaps: unknown[] = [];
    let requests = 0;
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [{ name: 'probe', description: 'probe', captureState: () => ({ ok: true }) }],
      config: { name: 'probe' },
      modelControl: {
        getLLMMeta: () => ({ modelName: 'probe', presetName: 'p1', thinkingEffort: null }),
        setModel(name, opts) {
          swaps.push([name, opts]);
          return true;
        },
      },
      llm: {
        modelName: 'probe',
        async chat() {
          requests += 1;
          throw classifyAndWrapError(new Error('401 Unauthorized'), 401);
        },
      },
    });
    try {
      const result = await host.runCall('hi');
      expect(swaps).toEqual([['p1', { source: 'auth-recovery', thinkingEffort: null }]]);
      expect(requests).toBe(2);
      expect(result.status).toBe('error');
      expect(result.reason).toBe('auth_required');
      expect(result.error).toMatchObject({
        code: 'auth_required',
        statusCode: 401,
        retryable: false,
      });
    } finally {
      await host.dispose();
    }
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

it('ThreadHost terminates with auth_required without retrying when model recovery cannot resolve', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'request-edge-auth-unresolvable-'));
  try {
    const store = openJsonlThreadStore({ rootDir });
    const threadId = 'probe-auth-unresolvable';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });
    const swaps: unknown[] = [];
    let requests = 0;
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [{ name: 'probe', description: 'probe', captureState: () => ({ ok: true }) }],
      config: { name: 'probe' },
      modelControl: {
        getLLMMeta: () => ({ modelName: 'probe', presetName: 'p1' }),
        setModel(name, opts) {
          swaps.push([name, opts]);
          return false;
        },
      },
      llm: {
        modelName: 'probe',
        async chat() {
          requests += 1;
          throw classifyAndWrapError(new Error('401 Unauthorized'), 401);
        },
      },
    });
    try {
      const result = await host.runCall('hi');
      expect(swaps).toEqual([['p1', { source: 'auth-recovery' }]]);
      expect(requests).toBe(1);
      expect(result.status).toBe('error');
      expect(result.reason).toBe('auth_required');
      expect(result.error).toMatchObject({
        code: 'auth_required',
        statusCode: 401,
        retryable: false,
      });
    } finally {
      await host.dispose();
    }
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

it('ThreadHost classifies non-auth API errors with statusCode/retryable and does not attempt recovery', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'request-edge-rate-limit-'));
  try {
    const store = openJsonlThreadStore({ rootDir });
    const threadId = 'probe-rate-limit';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });
    let requests = 0;
    const swaps: unknown[] = [];
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [{ name: 'probe', description: 'probe', captureState: () => ({ ok: true }) }],
      config: { name: 'probe' },
      modelControl: {
        getLLMMeta: () => ({ modelName: 'probe', presetName: 'p1' }),
        setModel(name, opts) {
          swaps.push([name, opts]);
          return true;
        },
      },
      llm: {
        modelName: 'probe',
        async chat() {
          requests += 1;
          throw classifyAndWrapError(new Error('429 Too Many Requests'), 429);
        },
      },
    });
    try {
      const result = await host.runCall('hi');
      expect(swaps).toEqual([]);
      expect(requests).toBe(1);
      expect(result.status).toBe('error');
      expect(result.reason).toBe('rate_limit');
      expect(result.error).toMatchObject({
        code: 'rate_limit',
        statusCode: 429,
        retryable: true,
      });
    } finally {
      await host.dispose();
    }
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

it('ThreadHost classifies connection errors as retryable without credential recovery', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'request-edge-conn-'));
  try {
    const store = openJsonlThreadStore({ rootDir });
    const threadId = 'probe-conn';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });
    let requests = 0;
    const swaps: unknown[] = [];
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [{ name: 'probe', description: 'probe', captureState: () => ({ ok: true }) }],
      config: { name: 'probe' },
      modelControl: {
        getLLMMeta: () => ({ modelName: 'probe', presetName: 'p1' }),
        setModel(name, opts) {
          swaps.push([name, opts]);
          return true;
        },
      },
      llm: {
        modelName: 'probe',
        async chat() {
          requests += 1;
          throw classifyAndWrapError(new Error('fetch failed'));
        },
      },
    });
    try {
      const result = await host.runCall('hi');
      expect(swaps).toEqual([]);
      expect(requests).toBe(1);
      expect(result.status).toBe('error');
      expect(result.reason).toBe('connection_error');
      expect(result.error).toMatchObject({
        code: 'connection_error',
        retryable: true,
      });
    } finally {
      await host.dispose();
    }
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

it('ThreadHost cancels a pending model request when the turn signal aborts', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'request-edge-cancel-'));
  try {
    const store = openJsonlThreadStore({ rootDir });
    const threadId = 'probe-cancel';
    await createThread(store, { threadId, sessionId: 's0', generation: 1 });
    let started = false;
    let requests = 0;
    const swaps: unknown[] = [];
    const host = await assembleThreadHost({
      store,
      threadId,
      sessionId: 's0',
      generation: 1,
      features: [{ name: 'probe', description: 'probe', captureState: () => ({ ok: true }) }],
      config: { name: 'probe' },
      modelControl: {
        getLLMMeta: () => ({ modelName: 'probe', presetName: 'p1' }),
        setModel(name, opts) {
          swaps.push([name, opts]);
          return true;
        },
      },
      llm: {
        modelName: 'probe',
        chat(_messages, _tools, options) {
          requests += 1;
          started = true;
          return new Promise((_, reject) => {
            const signal = options?.signal;
            const abort = () =>
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            if (signal?.aborted) {
              abort();
              return;
            }
            signal?.addEventListener('abort', abort, { once: true });
          });
        },
      },
    });
    try {
      const controller = new AbortController();
      const run = host.runCall('cancel me', { signal: controller.signal });
      while (!started) await new Promise((resolve) => setTimeout(resolve, 2));
      controller.abort();
      const result = await run;
      expect(result.status).toBe('cancelled');
      expect(result.reason).toBe('cancelled');
      expect(swaps).toEqual([]);
      expect(requests).toBe(1);
    } finally {
      await host.dispose();
    }
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
