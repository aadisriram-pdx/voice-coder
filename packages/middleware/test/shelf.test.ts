import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseShelfCommand, shelve, spokenShelf, SHELF_MAX_ITEMS, type ShelfItem } from '../src/index.ts';

const item = (text: string, i = 0): ShelfItem => ({ text, at: 1000 + i, turnId: null });

describe('shelf', () => {
  it('"… stash this" / "… send to stash" keep everything before it; punctuation; "shelve this" still works', () => {
    const cases: Record<string, string> = {
      'Add retry logic to the payment flow. Stash this.': 'Add retry logic to the payment flow',
      'we should rename the auth module, stash that': 'we should rename the auth module',
      'look into dark mode later, send to stash': 'look into dark mode later',
      'try a websocket ping. Send this to the stash please.': 'try a websocket ping',
      'cache the player list and add it to my stash': 'cache the player list',
      'switch to postgres eventually, save that to my stash': 'switch to postgres eventually',
      'Stash it.': '',
      'Add retry logic to the payment flow. Shelve this.': 'Add retry logic to the payment flow',
      'we should rename the auth module, shelve that': 'we should rename the auth module',
      'Look into dark mode later shelf this': 'Look into dark mode later',
      'try the websocket ping idea - shelve it for later please': 'try the websocket ping idea',
      'Shelve this.': '',
    };
    for (const [said, kept] of Object.entries(cases)) assert.deepEqual(parseShelfCommand(said), { kind: 'shelve', text: kept }, said);
  });

  it('only at the end, and only the whole phrase', () => {
    for (const s of ['shelve this idea and fix the tests', 'add a shelf component', 'put the books on the shelf', 'run the tests', 'run git stash', 'git stash pop', 'stash this change and switch branches']) assert.equal(parseShelfCommand(s), null, s);
  });

  it('read / clear', () => {
    for (const s of ['read my stash', "What's in my stash?", 'check the stash', 'read my shelf']) assert.deepEqual(parseShelfCommand(s), { kind: 'read' }, s);
    for (const s of ['clear my stash', 'Empty the stash.']) assert.deepEqual(parseShelfCommand(s), { kind: 'clear' }, s);
  });

  it('reads the count and the newest items, newest first; capped storage', () => {
    assert.equal(spokenShelf([]), 'Your stash is empty.');
    assert.equal(spokenShelf([item('rename the auth module')]), 'One item in your stash. Rename the auth module.');
    const seven = Array.from({ length: 7 }, (_, i) => item(`idea ${i + 1}`, i));
    assert.equal(spokenShelf(seven), 'Seven items in your stash. The newest five. Idea 7. Idea 6. Idea 5. Idea 4. Idea 3.');
    let many: ShelfItem[] = [];
    for (let i = 0; i < SHELF_MAX_ITEMS + 5; i++) many = shelve(many, item(`x${i}`, i));
    assert.equal(many.length, SHELF_MAX_ITEMS);
    assert.equal(many.at(-1)!.text, `x${SHELF_MAX_ITEMS + 4}`);
  });
});
