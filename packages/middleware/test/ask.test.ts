import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AskFlow, isAskControl, matchOption, type AskCue } from '../src/index.ts';

const Q = {
  question: 'How should I fix the race?',
  options: [
    { label: 'Wait for the Stripe ready event', recommended: true },
    { label: 'Retry the confirm click' },
    { label: 'Bump the timeout', description: 'Quickest, but hides the bug.' },
  ],
};

const show = (c: AskCue) => (c.kind === 'say' ? c.text : c.kind === 'gap' ? `<gap ${c.ms}>` : c.kind === 'send' ? `<send ${JSON.stringify(c.answer)}>` : '<wait>');

/** Pull cues until wait/send or `stop` returns true for the cue just played. */
function play(f: AskFlow, stop: (c: AskCue) => boolean = () => false): string[] {
  const out: string[] = [];
  for (let i = 0; i < 100; i++) {
    const c = f.next();
    out.push(show(c));
    if (c.kind === 'wait' || c.kind === 'send' || stop(c)) return out;
  }
  throw new Error('runaway flow');
}

const isOption = (n: number) => (c: AskCue) => c.kind === 'say' && c.text.startsWith(`Option ${['one', 'two', 'three'][n - 1]}:`);

describe('AskFlow', () => {
  it('reads the question, then each option with a gap before it and a listening gap after the last', () => {
    const f = new AskFlow(Q, { gapMs: 2000 });
    assert.deepEqual(play(f), [
      'How should I fix the race? Three options.',
      '<gap 2000>',
      'Option one: Wait for the Stripe ready event. Recommended.',
      '<gap 2000>',
      'Option two: Retry the confirm click.',
      '<gap 2000>',
      'Option three: Bump the timeout. Quickest, but hides the bug.',
      '<gap 2000>',
      "You didn't bookmark any. Say a number, say repeat to hear them again, or say your own answer.",
      '<wait>',
    ]);
    assert.equal(f.phase, 'choosing');
  });

  it('bookmark stars the option just read and moves on; the review recaps the bookmarks; choosing is read back, then sent', () => {
    const f = new AskFlow(Q, { gapMs: 10 });
    play(f, isOption(1));
    f.hear('Bookmark.'); // while option one plays: gap skipped, straight to option two
    assert.deepEqual(play(f, isOption(2)), ['Bookmarked.', 'Option two: Retry the confirm click.']);
    assert.deepEqual(play(f, (c) => c.kind === 'gap'), ['<gap 10>']);
    f.hear('bookmark that'); // in the gap after option two
    assert.deepEqual(f.snapshot().bookmarks, [0, 1]);
    assert.deepEqual(play(f), [
      'Bookmarked.',
      'Option three: Bump the timeout. Quickest, but hides the bug.',
      '<gap 10>',
      'You bookmarked two options.',
      '<gap 10>',
      'Option one: Wait for the Stripe ready event. Recommended.',
      '<gap 10>',
      'Option two: Retry the confirm click.',
      '<gap 10>',
      'Which one? Say its number.',
      '<wait>',
    ]);
    f.hear('two');
    assert.equal(f.phase, 'confirm');
    assert.deepEqual(play(f), ['Going with option two, Retry the confirm click. Say no to change.', '<gap 10>', '<send {"kind":"option","index":1}>']);
    assert.equal(f.phase, 'done');
  });

  it('bookmark uses the option current when the user started talking', () => {
    const f = new AskFlow(Q, { gapMs: 10 });
    play(f, isOption(2));
    f.hear('bookmark', 0); // started during option one's gap, transcript landed late
    assert.deepEqual(f.snapshot().bookmarks, [0]);
  });

  it('one bookmark: "yes" picks it; "no" during the read-back cancels', () => {
    const f = new AskFlow(Q, { gapMs: 0 });
    play(f, isOption(3));
    f.hear('star it');
    const review = play(f);
    assert.ok(review.includes('You bookmarked one option.'));
    assert.equal(review.at(-2), 'Want that one? Say yes, or another number.');
    f.hear('yes');
    assert.equal(play(f, (c) => c.kind === 'say')[0], 'Going with option three, Bump the timeout. Say no to change.');
    f.hear('no');
    assert.deepEqual(play(f), ['Okay. Which one? Say its number, or repeat.', '<wait>']);
    assert.equal(f.snapshot().pending, null);
    f.hear('the first one');
    assert.equal(play(f).at(-1), '<send {"kind":"option","index":0}>');
  });

  it('back replays every option keeping bookmarks; repeat while reading rereads the current option', () => {
    const f = new AskFlow(Q, { gapMs: 0 });
    play(f, isOption(2));
    f.hear('repeat');
    assert.equal(play(f, isOption(2)).at(-1), 'Option two: Retry the confirm click.');
    f.hear('bookmark');
    play(f);
    f.hear('read them again');
    assert.equal(f.phase, 'reading');
    assert.deepEqual(f.snapshot().bookmarks, [1]);
    assert.equal(play(f, (c) => c.kind === 'say')[0], 'How should I fix the race? Three options.');
  });

  it('a number mid-reading chooses at once; free text is a confirmed free-form answer', () => {
    const f = new AskFlow(Q, { gapMs: 0 });
    play(f, isOption(1));
    f.hear('option three');
    assert.equal(play(f).at(-1), '<send {"kind":"option","index":2}>');

    const g = new AskFlow(Q, { gapMs: 0 });
    play(g);
    g.hear('mock stripe in the tests instead');
    assert.deepEqual(play(g), ['Going with: mock stripe in the tests instead. Say no to change.', '<gap 0>', '<send {"kind":"other","text":"mock stripe in the tests instead"}>']);
  });

  it('halt goes quiet and waits; taps toggle bookmarks', () => {
    const f = new AskFlow(Q, { gapMs: 0 });
    play(f, isOption(1));
    f.halt();
    assert.equal(f.phase, 'choosing');
    assert.deepEqual(play(f), ['<wait>']);
    f.toggleBookmark(2);
    f.toggleBookmark(0);
    f.toggleBookmark(2);
    assert.deepEqual(f.snapshot().bookmarks, [0]);
  });

  it('grammar helpers', () => {
    const labels = Q.options.map((o) => o.label);
    assert.equal(matchOption('Two.', labels), 1);
    assert.equal(matchOption('the third one', labels), 2);
    assert.equal(matchOption('retry the confirm click', labels), 1);
    assert.equal(matchOption('seven', labels), null);
    for (const s of ['bookmark', 'Book mark.', 'bookmark that', 'star it', 'yes', 'no', 'repeat', 'read them again', 'unbookmark']) assert.ok(isAskControl(s), s);
    for (const s of ['two', 'bookmark the login page', 'fix it']) assert.ok(!isAskControl(s), s);
  });
});
