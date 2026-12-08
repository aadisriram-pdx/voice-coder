/**
 * Shelf — a per-device scratchpad. Thoughts the user wants to keep for later
 * without sending them to the agent or touching the conversation.
 *
 *   "<anything>, shelve this"            -> saved; "Shelved."
 *   "read my shelf" / "what's on my shelf" -> the newest items, read aloud
 *   "clear my shelf"                     -> emptied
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

/** Trailing "shelve this" (STT often hears "shelf"). The content is everything before it. */
const SHELVE = /^(.*?)[\s,.;:!?-]*\b(?:please )?(?:shelve|shelf) (?:this|that|it)(?: for later)?(?: please)?[\s.!?]*$/i;
const READ = /^(?:read|what'?s on|what is on|list|check) (?:me )?(?:my |the )?shelf(?: please)?[.!?]?$/i;
const CLEAR = /^(?:clear|empty|wipe) (?:my |the )?shelf(?: please)?[.!?]?$/i;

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

/** What "read my shelf" says: count, then the newest few, newest first. */
export function spokenShelf(items: readonly ShelfItem[]): string {
  if (items.length === 0) return 'Your shelf is empty.';
  const n = items.length;
  const head = `${cap(NUMBER_WORDS[n - 1] ?? String(n))} item${n === 1 ? '' : 's'} on your shelf${n > SHELF_READ_MAX ? `. The newest ${NUMBER_WORDS[SHELF_READ_MAX - 1]}` : ''}.`;
  const newest = items.slice(-SHELF_READ_MAX).reverse();
  return [head, ...newest.map((it) => sentence(cap(it.text)))].join(' ');
}
