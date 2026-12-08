/**
 * Barge-in echo guard. While the agent speaks, the mic stays open so the user
 * can interrupt. The mic can also hear the agent's own voice (speakerphone, car
 * audio), so an utterance only counts as the user when it contains a word the
 * agent has not just said. Deterministic: no model call between hearing and
 * pausing.
 */

const norm = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');

/** Words the agent played recently: up to `spoken` + lookahead, last `window` words. */
export function recentlyPlayed(words: readonly string[], spoken: number, window = 30, lookahead = 4): Set<string> {
  const end = Math.min(words.length, Math.max(0, spoken + 1 + lookahead));
  return new Set(words.slice(Math.max(0, end - window), end).map(norm).filter(Boolean));
}

/** True when everything heard could be the agent's own audio coming back. */
export function isLikelyEcho(heard: string, played: ReadonlySet<string>): boolean {
  const ws = heard.split(/\s+/).map(norm).filter(Boolean);
  if (ws.length === 0) return true;
  return ws.every((w) => played.has(w));
}
