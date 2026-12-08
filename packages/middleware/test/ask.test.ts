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

/** Pull cues until wait/send, or until `stop` is true for the cue just played. */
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
      'Option three: Bump the timeout.',
      '<gap 2000>',
      'No options were bookmarked. Say repeat to hear them again, or a number.',
      '<wait>',
    ]);
    assert.equal(f.phase, 'choosing');
  });

  it('bookmark stars the option and moves on; the review repeats only the bookmarked ones; pick sends and ends', () => {
    const f = new AskFlow(Q, { gapMs: 10 });
    play(f, isOption(1));
    assert.ok(f.hear('Bookmark.')); // while option one plays: gap skipped, straight to option two
    assert.deepEqual(play(f, isOption(2)), ['Bookmarked.', 'Option two: Retry the confirm click.']);
    play(f, isOption(3));
    assert.ok(f.hear('okay bookmark that one'));
    assert.deepEqual(f.snapshot().bookmarks, [0, 2]);
    assert.deepEqual(play(f), [
      'Bookmarked.',
      'You bookmarked two options.',
      '<gap 10>',
      'Option one: Wait for the Stripe ready event. Recommended.',
      '<gap 10>',
      'Option three: Bump the timeout.',
      '<gap 10>',
      'Which one?',
      '<wait>',
    ]);
    assert.ok(f.hear('pick three'));
    assert.deepEqual(play(f), ['<send {"kind":"option","index":2}>']);
    assert.equal(f.phase, 'done');
    assert.equal(f.hear('bookmark'), false, 'nothing after done');
  });

  it('pick while an option is read (or in the review) chooses that option at once', () => {
    const f = new AskFlow(Q, { gapMs: 0 });
    play(f, isOption(2));
    f.hear('pick');
    assert.deepEqual(play(f), ['<send {"kind":"option","index":1}>']);

    const g = new AskFlow(Q, { gapMs: 0 });
    play(g, isOption(1));
    g.hear('bookmark');
    play(g, isOption(3));
    g.hear('bookmark');
    play(g, (c) => c.kind === 'say' && c.text.startsWith('Option one:') && g.phase === 'review');
    g.hear('pick this one');
    assert.deepEqual(play(g), ['<send {"kind":"option","index":0}>']);
  });

  it('only labels are read aloud; snapshot tracks the option read before the current one', () => {
    const f = new AskFlow(Q, { gapMs: 0 });
    assert.ok(play(f).every((t) => !t.includes('Quickest')), 'descriptions stay on screen');
    const g = new AskFlow(Q, { gapMs: 0 });
    play(g, isOption(1));
    assert.deepEqual([g.snapshot().current, g.snapshot().previous], [0, -1]);
    play(g, isOption(2));
    assert.deepEqual([g.snapshot().current, g.snapshot().previous], [1, 0]);
  });

  it('words act on the option current when the user started talking; they can also name one', () => {
    const f = new AskFlow(Q, { gapMs: 10 });
    play(f, isOption(2));
    f.hear('bookmark', 0); // started during option one's gap, transcript landed late
    f.hear('bookmark option three');
    assert.deepEqual(f.snapshot().bookmarks, [0, 2]);
  });

  it('our own audio in front of the word still counts; a stray number or sentence while reading is ignored', () => {
    const f = new AskFlow(Q, { gapMs: 0 });
    play(f, isOption(2));
    assert.equal(f.hear('two'), false);
    assert.equal(f.hear('retry the confirm click'), false);
    assert.ok(f.hear('retry the confirm click bookmark'));
    assert.deepEqual(f.snapshot().bookmarks, [1]);
    assert.equal(f.hear('Bookmarked.'), false, 'our acknowledgement echoed back is not a bookmark');
  });

  it('one bookmark: "yes" picks it; numbers and free-form answers once choosing', () => {
    const f = new AskFlow(Q, { gapMs: 0 });
    play(f, isOption(3));
    f.hear('star it');
    const review = play(f);
    assert.ok(review.includes('You bookmarked one option.'));
    assert.equal(review.at(-2), 'Want that one? Say yes, or a number.');
    f.hear('yes');
    assert.deepEqual(play(f), ['<send {"kind":"option","index":2}>']);

    const g = new AskFlow(Q, { gapMs: 0 });
    play(g);
    g.hear('the first one');
    assert.deepEqual(play(g), ['<send {"kind":"option","index":0}>']);

    const h = new AskFlow(Q, { gapMs: 0 });
    play(h);
    h.hear('mock stripe in the tests instead');
    assert.deepEqual(play(h), ['<send {"kind":"other","text":"mock stripe in the tests instead"}>']);
  });

  it('repeat rereads the current option; next skips the gap; back replays all, keeping bookmarks; repeat when choosing replays the review', () => {
    const f = new AskFlow(Q, { gapMs: 0 });
    play(f, isOption(2));
    f.hear('repeat');
    assert.equal(play(f, isOption(2)).at(-1), 'Option two: Retry the confirm click.');
    f.hear('next');
    assert.ok(play(f, isOption(3)).at(0)!.startsWith('Option three:'), 'gap skipped');
    f.hear('bookmark');
    play(f);
    assert.equal(f.phase, 'choosing');
    f.hear('repeat');
    assert.equal(play(f, (c) => c.kind === 'say')[0], 'You bookmarked one option.');
    play(f);
    f.hear('read them again');
    assert.equal(f.phase, 'reading');
    assert.deepEqual(f.snapshot().bookmarks, [2]);
    assert.equal(play(f, (c) => c.kind === 'say')[0], 'How should I fix the race? Three options.');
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
    for (const s of ['bookmark', 'Book mark.', 'okay bookmark that', 'star it', 'pick', 'Pick this one.', 'pick option two', 'yes', 'repeat', 'next', 'read them again', 'unbookmark']) assert.ok(isAskControl(s), s);
    for (const s of ['two', 'Bookmarked.', 'fix it', 'picking up the pace']) assert.ok(!isAskControl(s), s);
  });
});
