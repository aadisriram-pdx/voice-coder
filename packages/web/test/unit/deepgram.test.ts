import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { pickRecorderMime, TranscriptAccumulator, wordAtFraction } from '../../src/speech/deepgram-logic.ts';
import { checkAccess } from '../../src/app/access.ts';

const results = (transcript: string, is_final = false, speech_final = false) => ({ type: 'Results', is_final, speech_final, channel: { alternatives: [{ transcript }] } });

describe('TranscriptAccumulator', () => {
  it('interims replace, finals append, UtteranceEnd ends only after speech', () => {
    const a = new TranscriptAccumulator();
    a.apply({ type: 'UtteranceEnd' });
    assert.equal(a.ended, false, 'silence alone does not end anything');
    assert.equal(a.apply(results('fix the')), true);
    assert.equal(a.text, 'fix the');
    a.apply(results('fix the checkout'));
    assert.equal(a.text, 'fix the checkout');
    a.apply(results('fix the checkout tests', true, true));
    assert.equal(a.text, 'fix the checkout tests');
    assert.equal(a.ended, false, 'speech_final (endpointing) closes a phrase, not the utterance');
    a.apply(results('please'));
    assert.equal(a.text, 'fix the checkout tests please');
    a.apply({ type: 'UtteranceEnd' });
    assert.equal(a.ended, true);
    assert.equal(a.finalText, 'fix the checkout tests please', 'a dangling interim is kept');
  });

  it('ignores empty finals and other message types', () => {
    const a = new TranscriptAccumulator();
    assert.equal(a.apply({ type: 'Metadata' }), false);
    assert.equal(a.apply(results('', true)), false);
    assert.equal(a.text, '');
  });
});

describe('wordAtFraction', () => {
  it('maps playback progress to words by length', () => {
    const w = ['I', 'fixed', 'the', 'flaky', 'test.'];
    assert.equal(wordAtFraction(w, 0), 0);
    assert.equal(wordAtFraction(w, 1), 4);
    assert.equal(wordAtFraction(w, 0.5), 2);
    assert.equal(wordAtFraction([], 0.5), -1);
    assert.equal(wordAtFraction(w, 7), 4);
  });
});

it('pickRecorderMime prefers WebM/Opus, falls back to MP4 (Safari)', () => {
  assert.equal(pickRecorderMime(() => true), 'audio/webm;codecs=opus');
  assert.equal(pickRecorderMime((t) => t === 'audio/mp4'), 'audio/mp4');
  assert.equal(pickRecorderMime(() => false), undefined);
});

describe('checkAccess', () => {
  const fetchWith = (status: number, body: unknown = {}) => (async (_url: string | URL | Request, init?: RequestInit) => {
    assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer the-code');
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;

  it('ok / unauthorized / unreachable', async () => {
    assert.deepEqual(await checkAccess('http://x', 'the-code', fetchWith(200, { workspaceLabel: 'w', deepgram: true })), { ok: true, info: { workspaceLabel: 'w', deepgram: true } });
    assert.deepEqual(await checkAccess('http://x', 'the-code', fetchWith(401)), { ok: false, reason: 'unauthorized' });
    assert.deepEqual(await checkAccess('http://x', 'the-code', fetchWith(500)), { ok: false, reason: 'unreachable' });
    assert.deepEqual(await checkAccess('http://x', 'the-code', (async () => { throw new TypeError('down'); }) as typeof fetch), { ok: false, reason: 'unreachable' });
  });
});
