import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { UtteranceAssembler } from '../src/utterance.ts';

const t = (text: string, isFinal: boolean, speechFinal = false) => ({ type: 'transcript' as const, text, isFinal, speechFinal });

describe('UtteranceAssembler', () => {
  it('joins is_final segments until speech_final, ignoring interims', () => {
    const a = new UtteranceAssembler();
    assert.equal(a.push(t('add a', false)), null);
    assert.equal(a.push(t('add a test', true)), null);
    assert.equal(a.push(t('for the', false)), null);
    assert.deepEqual(a.push(t('for the parser', true, true)), { text: 'add a test for the parser', reason: 'speech_final' });
    assert.equal(a.pending, '');
  });

  it('UtteranceEnd closes a pending utterance when endpointing never fired', () => {
    const a = new UtteranceAssembler();
    a.push(t('run the', true));
    a.push(t('tests', true));
    assert.deepEqual(a.push({ type: 'utterance_end', lastWordEnd: 2.1 }), { text: 'run the tests', reason: 'utterance_end' });
  });

  it('UtteranceEnd with last_word_end -1 after speech_final emits nothing twice', () => {
    const a = new UtteranceAssembler();
    assert.ok(a.push(t('stop', true, true)));
    assert.equal(a.push({ type: 'utterance_end', lastWordEnd: -1 }), null);
  });

  it('speech_final on an empty final still flushes earlier parts; empty stream emits nothing', () => {
    const a = new UtteranceAssembler();
    a.push(t('hello', true));
    assert.deepEqual(a.push(t('', true, true)), { text: 'hello', reason: 'speech_final' });
    assert.equal(a.push(t('', true, true)), null);
    assert.equal(a.flush(), null);
  });

  it('flush emits pending text as reason close', () => {
    const a = new UtteranceAssembler();
    a.push(t('half a thought', true));
    assert.deepEqual(a.flush(), { text: 'half a thought', reason: 'close' });
  });
});
