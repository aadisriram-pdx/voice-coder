/**
 * The stash (code name: shelf) — a per-device scratchpad. Thoughts the user
 * wants to keep for later without sending them to the agent or touching the
 * conversation.
 *
 *   "<anything>, stash this" / "… send (this) to (the) stash" /
 *   "… add (it) to my stash"              -> saved; "Stashed."
 *   ("… shelve this" still works)
 *   "read my stash" / "what's in my stash" -> the newest items, read aloud
 *   "clear my stash"                       -> emptied
 *
 * A bare trailing "stash" does not count ("run git stash" is a prompt).
 *
 * Whole-utterance grammar, checked before any other routing (mid-turn too, so
 * a thought never steers the agent by accident). Pure: no storage, no timers —
 * the caller persists `items`.
 */

export interface ShelfItem {
  text: string;
  /** Epoch ms. */
  at: number;
  /** Turn running (or last finished) when it was shelved. */
  turnId: string | null;
}

export type ShelfCommand = { kind: 'shelve'; text: string } | { kind: 'read' } | { kind: 'clear' };

/** The trailing phrase that saves a thought. The content is everything before it. */
const SHELVE = new RegExp(
  '^(.*?)[\\s,.;:!?-]*\\b(?:please |and |then )?(?:' +
    [
      '(?:stash|shelve|shelf) (?:this|that|it)(?: for later)?', // "stash this", legacy "shelve this"
      '(?:send|put|add|save|move) (?:(?:this|that|it) )?(?:to|in|into|on) (?:the |my )?stash(?: for later)?', // "send to stash"
    ].join('|') +
    ')(?: please)?[\\s.!?]*$',
  'i',
);
const PLACE = "(?:stash|shelf)";
const READ = new RegExp(`^(?:read|what'?s (?:on|in)|what is (?:on|in)|list|check|open) (?:me )?(?:my |the )?${PLACE}(?: please)?[.!?]?$`, 'i');
const CLEAR = new RegExp(`^(?:clear|empty|wipe) (?:my |the )?${PLACE}(?: please)?[.!?]?$`, 'i');

export function parseShelfCommand(raw: string): ShelfCommand | null {
  const t = raw.trim();
  if (!t) return null;
  if (READ.test(t)) return { kind: 'read' };
  if (CLEAR.test(t)) return { kind: 'clear' };
  const m = SHELVE.exec(t);
  if (m) return { kind: 'shelve', text: (m[1] ?? '').replace(/[\s,.;:!?-]+$/, '').trim() };
  return null;
}

const NUMBER_WORDS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const sentence = (s: string) => (/[.!?]$/.test(s.trim()) ? s.trim() : `${s.trim()}.`);

export const SHELF_READ_MAX = 5;
export const SHELF_MAX_ITEMS = 100;

/** Adds an item (newest last), keeping at most SHELF_MAX_ITEMS. */
export function shelve(items: readonly ShelfItem[], item: ShelfItem): ShelfItem[] {
  return [...items, item].slice(-SHELF_MAX_ITEMS);
}

/** What "read my stash" says: count, then the newest few, newest first. */
export function spokenShelf(items: readonly ShelfItem[]): string {
  if (items.length === 0) return 'Your stash is empty.';
  const n = items.length;
  const head = `${cap(NUMBER_WORDS[n - 1] ?? String(n))} item${n === 1 ? '' : 's'} in your stash${n > SHELF_READ_MAX ? `. The newest ${NUMBER_WORDS[SHELF_READ_MAX - 1]}` : ''}.`;
  const newest = items.slice(-SHELF_READ_MAX).reverse();
  return [head, ...newest.map((it) => sentence(cap(it.text)))].join(' ');
}
