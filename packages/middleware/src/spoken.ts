/**
 * Deterministic text helpers for things the middleware says aloud. No model:
 * every function here is pure string work, so voice controls stay instant.
 */

const FILLER = /^(?:hey claude[,\s]*|claude[,\s]+|ok(?:ay)?[,\s]+|so[,\s]+|please\s+|can you\s+|could you\s+|would you\s+|i want you to\s+|i'd like you to\s+|let's\s+|go ahead and\s+)+/i;

export const ANSWER_PREFIX = '[Answer to your question]';
export const STEER_PREFIX = '[User interjection while you were working]';

/** First clause of a request, filler stripped, at most `maxWords` words, no trailing punctuation. */
export function gist(text: string, maxWords = 8): string {
  let t = text.trim();
  if (t.startsWith(ANSWER_PREFIX)) {
    const m = /-> option \d+: (.+)$/.exec(t) ?? /The user said: (.+)$/.exec(t);
    t = m ? m[1]! : 'your answer';
  }
  t = t.replace(FILLER, '');
  t = t.split(/[.?!;\n]|,\s+(?:and|but|then)\s+/)[0] ?? t;
  const words = t.split(/\s+/).filter(Boolean).slice(0, maxWords);
  const out = words.join(' ').replace(/[,:;\-–—]+$/, '').trim();
  return out ? out.charAt(0).toLowerCase() + out.slice(1) : 'that';
}

/** Sentences of plain spoken text. */
export function sentences(text: string): string[] {
  return (text.match(/[^.!?]+[.!?]+["')]*|[^.!?]+$/g) ?? []).map((s) => s.trim()).filter(Boolean);
}

export function firstSentence(text: string): string {
  return sentences(text)[0] ?? '';
}

/** Lower-cases the first letter so a sentence can follow "and" or a comma. */
export function lowerFirst(s: string): string {
  const first = s.split(/\s+/)[0] ?? '';
  // Keep "I", "I'm" and acronyms (CI, PR) as they are.
  if (!s || /^I\b/.test(s) || (first.length > 1 && first === first.toUpperCase())) return s;
  return s.charAt(0).toLowerCase() + s.slice(1);
}

const PATHISH = /[/\\{}()<>=`$]|\.\w{1,4}\b.*\.\w{1,4}\b/;

/** Plain words for a tool call, safe to say aloud (no paths, no long commands). */
export function spokenTool(name: string, args: unknown): string {
  const a = (args ?? {}) as Record<string, unknown>;
  const file = typeof a.path === 'string' ? (a.path.split(/[\\/]/).pop() ?? '') : '';
  switch (name) {
    case 'read':
      return file ? `Reading ${file}.` : 'Reading a file.';
    case 'write':
      return file ? `Writing ${file}.` : 'Writing a file.';
    case 'edit':
      return file ? `Editing ${file}.` : 'Editing a file.';
    case 'bash': {
      const cmd = typeof a.command === 'string' ? a.command.trim() : '';
      const head = cmd.split(/\s+/).slice(0, 3).join(' ');
      return head && !PATHISH.test(head) ? `Running ${head}.` : 'Running a command.';
    }
    default:
      return `Using ${name}.`;
  }
}

/** Narration worth saying aloud, or null if it looks like code or is empty. One sentence, ≤ 20 words. */
export function spokenNarration(text: string): string | null {
  const s = firstSentence(text.replace(/\s+/g, ' '));
  if (!s || PATHISH.test(s) || /```|`/.test(text)) return null;
  const words = s.split(' ');
  return words.length > 20 ? null : s;
}
