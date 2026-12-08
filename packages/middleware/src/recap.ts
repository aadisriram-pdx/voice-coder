/**
 * RecapBook — the turn log and recap mode.
 *
 *   start()  "Claude recap": summary of the last WINDOW turns (≤ 4 sentences)
 *   step()   each further "recap": one turn further back, summarised alone
 *   end()    "done": leave recap mode
 *
 * Every call returns text immediately. Text comes from a cache filled in the
 * background by an optional summarizer (Haiku on the server); until a summary
 * is ready — or if the summarizer fails — a deterministic version built from
 * the turns' own voice replies is used. Prefetching:
 *   - every recorded turn prefetches the window recap,
 *   - start() / step() prefetch the NEXT step back,
 * so the next request is normally already cached.
 */

import { firstSentence, gist, lowerFirst, sentences } from './spoken.ts';

export interface TurnRecord {
  turnId: string;
  /** The prompt as sent to the agent. */
  prompt: string;
  /** The turn's spoken reply. */
  voice: string;
  status: 'completed' | 'aborted' | 'error' | 'max_iterations';
}

export type RecapRequest =
  | { kind: 'window'; turns: TurnRecord[] }
  | { kind: 'turn'; turn: TurnRecord; stepsBack: number };

/** Port: model-written recap text. Must resolve to plain speakable text. */
export type RecapSummarizer = (req: RecapRequest) => Promise<string>;

export interface RecapResult {
  text: string;
  /** 'model' if the summarizer's text was ready, else 'deterministic'. */
  source: 'model' | 'deterministic';
}

export const WINDOW = 3;

export class RecapBook {
  readonly #turns: TurnRecord[] = [];
  readonly #cache = new Map<string, string>();
  readonly #inflight = new Set<string>();
  readonly #summarize: RecapSummarizer | null;
  readonly #maxSteps: number;
  /** null = not in recap mode; 0 = window shown; k = k turns before the window shown. */
  #depth: number | null = null;

  constructor(opts: { summarizer?: RecapSummarizer | null; maxSteps?: number } = {}) {
    this.#summarize = opts.summarizer ?? null;
    this.#maxSteps = opts.maxSteps ?? 6;
  }

  get turns(): readonly TurnRecord[] {
    return this.#turns;
  }
  get inRecap(): boolean {
    return this.#depth !== null;
  }
  /** Turn currently being recapped by step() (the rewind target), if any. */
  get focusTurn(): TurnRecord | null {
    if (!this.#depth) return null;
    return this.#turns[this.#turns.length - WINDOW - this.#depth] ?? null;
  }

  record(turn: TurnRecord): void {
    this.#turns.push(turn);
    this.#prefetch(this.#windowRequest());
  }

  start(): RecapResult {
    this.#depth = 0;
    const res = this.#resolve(this.#windowRequest());
    this.#prefetch(this.#stepRequest(1));
    return res;
  }

  step(): RecapResult {
    const next = (this.#depth ?? 0) + 1;
    const req = this.#stepRequest(next);
    if (!req) {
      const atLimit = next > this.#maxSteps;
      return {
        text: atLimit ? "That's as far back as I keep. Say done to continue." : "That's the start of the session. Say done to continue.",
        source: 'deterministic',
      };
    }
    this.#depth = next;
    const res = this.#resolve(req);
    this.#prefetch(this.#stepRequest(next + 1));
    return res;
  }

  end(): void {
    this.#depth = null;
  }

  /** Resolves when every background summary has settled (tests). */
  async idle(): Promise<void> {
    while (this.#inflight.size) await new Promise((r) => setTimeout(r, 1));
  }

  // ------------------------------------------------------------------

  #windowRequest(): RecapRequest | null {
    if (!this.#turns.length) return null;
    return { kind: 'window', turns: this.#turns.slice(-WINDOW) };
  }

  #stepRequest(stepsBack: number): RecapRequest | null {
    if (stepsBack > this.#maxSteps) return null;
    const turn = this.#turns[this.#turns.length - WINDOW - stepsBack];
    return turn ? { kind: 'turn', turn, stepsBack } : null;
  }

  #resolve(req: RecapRequest | null): RecapResult {
    if (!req) return { text: 'Nothing to recap yet.', source: 'deterministic' };
    const cached = this.#cache.get(key(req));
    return cached ? { text: cached, source: 'model' } : { text: deterministicRecap(req), source: 'deterministic' };
  }

  #prefetch(req: RecapRequest | null) {
    if (!req || !this.#summarize) return;
    const k = key(req);
    if (this.#cache.has(k) || this.#inflight.has(k)) return;
    this.#inflight.add(k);
    this.#summarize(req)
      .then((text) => {
        const t = text.trim();
        if (t) this.#cache.set(k, t);
      })
      .catch(() => {
        /* the deterministic text stands in */
      })
      .finally(() => this.#inflight.delete(k));
  }
}

function key(req: RecapRequest): string {
  return req.kind === 'window' ? `w:${req.turns.map((t) => t.turnId).join(',')}` : `t:${req.turn.turnId}`;
}

/** Deterministic recap text from the turns' own words. ≤ 4 sentences for a window. */
export function deterministicRecap(req: RecapRequest): string {
  if (req.kind === 'window') {
    const lines = req.turns.map((t, i) => {
      const lead = i === 0 ? 'You asked me to' : i === req.turns.length - 1 ? 'Last, you asked me to' : 'Then you asked me to';
      return `${lead} ${gist(t.prompt)}, and ${lowerFirst(outcome(t))}`;
    });
    const intro = req.turns.length === 1 ? 'Here is the last turn.' : `Here are the last ${req.turns.length} turns.`;
    return [intro, ...lines].join(' ');
  }
  const t = req.turn;
  const body = sentences(t.voice).slice(0, 2).join(' ') || outcome(t);
  return `Before that, you asked me to ${gist(t.prompt)}. ${body} Say recap to go further back, or done.`;
}

function outcome(t: TurnRecord): string {
  if (t.status === 'aborted') return 'you stopped it.';
  if (t.status === 'error') return 'it failed.';
  const s = firstSentence(t.voice);
  return s ? (/[.!?]$/.test(s) ? s : `${s}.`) : 'it finished.';
}
