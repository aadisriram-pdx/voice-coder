import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseShelfCommand, shelve, spokenShelf, SHELF_MAX_ITEMS, type ShelfItem } from '../src/index.ts';

const item = (text: string, i = 0): ShelfItem => ({ text, at: 1000 + i, turnId: null });

describe('shelf', () => {
  it('"… shelve this" keeps everything before it; STT variants and punctuation', () => {
    const cases: Record<string, string> = {
      'Add retry logic to the payment flow. Shelve this.': 'Add retry logic to the payment flow',
      'we should rename the auth module, shelve that': 'we should rename the auth module',
      'Look into dark mode later shelf this': 'Look into dark mode later',
      'try the websocket ping idea - shelve it for later please': 'try the websocket ping idea',
      'Shelve this.': '',
    };
    for (const [said, kept] of Object.entries(cases)) assert.deepEqual(parseShelfCommand(said), { kind: 'shelve', text: kept }, said);
  });

  it('only at the end, and only the whole phrase', () => {
    for (const s of ['shelve this idea and fix the tests', 'add a shelf component', 'put the books on the shelf', 'run the tests']) assert.equal(parseShelfCommand(s), null, s);
  });

  it('read / clear', () => {
    for (const s of ['read my shelf', "What's on my shelf?", 'check the shelf']) assert.deepEqual(parseShelfCommand(s), { kind: 'read' }, s);
    for (const s of ['clear my shelf', 'Empty the shelf.']) assert.deepEqual(parseShelfCommand(s), { kind: 'clear' }, s);
  });

  it('reads the count and the newest items, newest first; capped storage', () => {
    assert.equal(spokenShelf([]), 'Your shelf is empty.');
    assert.equal(spokenShelf([item('rename the auth module')]), 'One item on your shelf. Rename the auth module.');
    const seven = Array.from({ length: 7 }, (_, i) => item(`idea ${i + 1}`, i));
    assert.equal(spokenShelf(seven), 'Seven items on your shelf. The newest five. Idea 7. Idea 6. Idea 5. Idea 4. Idea 3.');
    let many: ShelfItem[] = [];
    for (let i = 0; i < SHELF_MAX_ITEMS + 5; i++) many = shelve(many, item(`x${i}`, i));
    assert.equal(many.length, SHELF_MAX_ITEMS);
    assert.equal(many.at(-1)!.text, `x${SHELF_MAX_ITEMS + 4}`);
  });
});
