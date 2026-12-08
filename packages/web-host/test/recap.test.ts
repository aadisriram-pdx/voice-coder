import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ModelRequest } from '@voice-coder/coding-agent';
import { createRecapSummarizer, recapUserMessage, RECAP_SYSTEM } from '../src/recap.ts';

const turn = { turnId: 'turn-1', prompt: 'fix the flaky test', voice: 'Fixed it.', status: 'completed' as const };

describe('recap summarizer', () => {
  it('asks for one connected summary (≤3 sentences, never turn by turn) for a window and ≤2 for one turn; no tools; small budget', async () => {
    assert.match(recapUserMessage({ kind: 'window', turns: [turn] }), /one connected recap in at most 3 short sentences[\s\S]*do not go turn by turn/);
    assert.match(RECAP_SYSTEM, /never narrate turn by turn/);
    assert.match(recapUserMessage({ kind: 'turn', turn, stepsBack: 2 }), /at most 2 short sentences[\s\S]*Before that/);
    let seen: ModelRequest | null = null;
    const s = createRecapSummarizer({
      complete: async (req) => {
        seen = req;
        return { content: [{ type: 'text', text: 'You fixed the `flaky` test in https://x.y/z.' }], stopReason: 'end_turn' };
      },
    });
    assert.equal(await s({ kind: 'window', turns: [turn] }), 'You fixed the flaky test in a link.');
    assert.equal(seen!.system, RECAP_SYSTEM);
    assert.deepEqual(seen!.tools, []);
    assert.equal(seen!.maxTokens, 1024);
  });

  it('caps runaway output and gives up after its timeout', async () => {
    const long = Array.from({ length: 40 }, (_, i) => `Sentence number ${i} is here.`).join(' ');
    const s = createRecapSummarizer({ complete: async () => ({ content: [{ type: 'text', text: long }], stopReason: 'end_turn' }) });
    assert.ok((await s({ kind: 'turn', turn, stepsBack: 1 })).split(' ').length <= 45);
    const hang = createRecapSummarizer(
      { complete: (req) => new Promise((_, rej) => req.signal?.addEventListener('abort', () => rej(new Error('aborted')))) },
      { timeoutMs: 50 },
    );
    const keepAlive = setTimeout(() => {}, 2000); // AbortSignal.timeout is unref'd; a live server always has sockets open
    await assert.rejects(hang({ kind: 'window', turns: [turn] }));
    clearTimeout(keepAlive);
  });
});
