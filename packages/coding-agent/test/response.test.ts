import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { capVoice, DEFAULT_VOICE_FALLBACK, heuristicVoice, MAX_VOICE_WORDS, parseFinalMessage, toSpeakable } from '../src/response/dual.ts';
import { assertSpeakable } from './harness/assertions.ts';

describe('parseFinalMessage', () => {
  it('splits both sections', () => {
    const p = parseFinalMessage(
      'Preamble\n<text_response>\n## Done\nChanged `a.ts`\n</text_response>\n<voice_response>\nI fixed the bug. Tests pass.\n</voice_response>',
    );
    assert.equal(p.text, '## Done\nChanged `a.ts`');
    assert.equal(p.voice, 'I fixed the bug. Tests pass.');
  });

  it('treats an untagged reply as text with no voice', () => {
    const p = parseFinalMessage('Just some text.');
    assert.deepEqual(p, { text: 'Just some text.', voice: null });
  });

  it('keeps text when only the voice section is tagged', () => {
    const p = parseFinalMessage('Full details here.\n<voice_response>Short.</voice_response>');
    assert.deepEqual(p, { text: 'Full details here.', voice: 'Short.' });
  });

  it('recovers an unclosed voice section (max_tokens cut-off)', () => {
    const p = parseFinalMessage('<text_response>T</text_response><voice_response>All done and');
    assert.equal(p.text, 'T');
    assert.equal(p.voice, 'All done and.');
  });

  it('returns null voice when the voice section is only code', () => {
    const p = parseFinalMessage('<text_response>T</text_response><voice_response>```js\nx()\n```</voice_response>');
    assert.equal(p.voice, null);
  });
});

describe('toSpeakable', () => {
  it('strips code, markdown and URLs into flowing sentences', () => {
    const out = toSpeakable(
      '## Summary\nI updated **two files**:\n- the `auth` handler\n- the router\n```ts\nconst x = 1;\n```\nSee [the docs](https://example.com) or https://x.dev/a.',
    );
    assert.equal(out, 'Summary. I updated two files: the auth handler. the router. See the docs or a link.');
    assertSpeakable(out);
  });

  it('is idempotent', () => {
    const once = toSpeakable('- one\n- **two**');
    assert.equal(toSpeakable(once), once);
  });

  it('keeps snake_case identifiers intact', () => {
    assert.equal(toSpeakable('Renamed get_user_id.'), 'Renamed get_user_id.');
  });
});

describe('heuristicVoice', () => {
  it('takes the first sentences of speakable text', () => {
    const v = heuristicVoice('Fixed the bug. Added a test. Updated docs. Bumped version. Cleaned up.');
    assert.equal(v, 'Fixed the bug. Added a test. Updated docs.');
  });

  it('falls back to a canned line when nothing is speakable', () => {
    assert.equal(heuristicVoice('```\ncode only\n```'), DEFAULT_VOICE_FALLBACK);
  });

  it('bounds a single run-on sentence', () => {
    const v = heuristicVoice('word '.repeat(300));
    assert.ok(v.length <= 401);
    assertSpeakable(v);
  });
});

describe('capVoice', () => {
  const s = (n: number, w = 'word') => `${Array.from({ length: n }, () => w).join(' ')}.`;

  it('leaves short replies alone and is idempotent', () => {
    const v = 'Done. All tests pass.';
    assert.equal(capVoice(v), v);
    const long = [s(20), s(20), s(20)].join(' ');
    assert.equal(capVoice(capVoice(long)), capVoice(long));
  });

  it('keeps whole sentences up to the limit', () => {
    const out = capVoice([s(20, 'a'), s(20, 'b'), s(20, 'c')].join(' '), 45);
    assert.equal(out, [s(20, 'a'), s(20, 'b')].join(' '));
  });

  it('always keeps a closing question', () => {
    const out = capVoice([s(20, 'a'), s(20, 'b'), s(20, 'c'), 'Should I commit it?'].join(' '), 45);
    assert.equal(out, [s(20, 'a'), s(20, 'b'), 'Should I commit it?'].join(' '));
  });

  it('cuts a single run-on sentence at the limit', () => {
    const out = capVoice(s(80, 'x'), 50);
    assert.equal(out.split(' ').length, 50);
    assert.match(out, /\.$/);
  });

  it('is applied to the model voice channel', () => {
    const raw = `<text_response>t</text_response><voice_response>${[s(30), s(30), 'Want me to continue?'].join(' ')}</voice_response>`;
    const v = parseFinalMessage(raw).voice!;
    assert.ok(v.split(/\s+/).length <= MAX_VOICE_WORDS);
    assert.match(v, /Want me to continue\?$/);
  });
});
