/**
 * Built-in voice commands. Matched on the whole utterance (so "recap the
 * auth changes" is a prompt, not a command) and checked before any other
 * routing, including mid-turn.
 *
 *   recap   "claude recap", "recap", "give me a recap", "recap please", "another recap"
 *   done    "done", "got it", "continue", "back to now"      (only meaningful in recap mode)
 *   rewind  "rewind", "rewind to here", "go back there"       (only meaningful in recap mode)
 */

export type Command = { kind: 'recap' } | { kind: 'done' } | { kind: 'rewind' };

const clean = (t: string) => t.toLowerCase().replace(/[^a-z' ]+/g, ' ').replace(/\s+/g, ' ').trim();

const RECAP = /^(?:hey )?(?:claude )?(?:(?:give me |do )?(?:a |another |one more )?recap|recap (?:please|again|more|that|it)|go back (?:one )?more)(?: please)?$/;
const DONE = /^(?:ok(?:ay)? )?(?:done|i'?m done|got it|continue|back to now|resume|that's enough)(?: thanks| thank you)?$/;
const REWIND = /^(?:claude )?(?:rewind|rewind (?:to )?(?:here|there|that)|go back (?:to )?there)$/;

export function parseCommand(text: string): Command | null {
  const t = clean(text);
  if (!t) return null;
  if (RECAP.test(t)) return { kind: 'recap' };
  if (DONE.test(t)) return { kind: 'done' };
  if (REWIND.test(t)) return { kind: 'rewind' };
  return null;
}
