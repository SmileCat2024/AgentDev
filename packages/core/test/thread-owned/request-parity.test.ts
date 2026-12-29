import { it, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assembleThreadHost, classifyAndWrapError, openJsonlThreadStore } from '../../src/index.js';
import { createThread } from './wo08-helpers.js';

it('ThreadHost recovers a rejected request once without duplicating the user input or resetting effort', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'request-parity-'));
  try {
    const store = openJsonlThreadStore({rootDir});
    const threadId = 'probe-auth';
    await createThread(store, {threadId, sessionId:'s0', generation:1});
    const swaps: unknown[] = [], requests: string[][] = [];
    const host = await assembleThreadHost({ store, threadId, sessionId:'s0', generation:1,
      features:[{name:'probe',description:'probe',captureState:()=>({ok:true})}],
      config:{name:'probe'}, modelControl:{getLLMMeta:()=>({modelName:'probe', presetName:'p1',thinkingEffort:'high'}),
        setModel(name,opts){ swaps.push([name,opts]); return true; }},
      llm:{modelName:'probe',async chat(messages){
        requests.push(messages.filter(m=>m.role==='user').map(m=>String(m.content)));
        if (!swaps.length) throw classifyAndWrapError(new Error('401 Unauthorized'),401);
        return {content:'done',stopReason:'stop'};
      }} });
    try {
      const result = await host.runCall('hi');
      expect(swaps).toEqual([['p1',{source:'auth-recovery',thinkingEffort:'high'}]]);
      expect(requests).toEqual([['hi'],['hi']]);
      expect(result.status).toBe('completed');
    } finally { await host.dispose(); }
  } finally { await rm(rootDir,{recursive:true,force:true}); }
});
