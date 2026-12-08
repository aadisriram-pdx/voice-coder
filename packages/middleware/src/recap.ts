/**
 * RecapBook — the turn log and recap mode.
 *
 *   start()  "Claude recap": summary of the last WINDOW turns (≤ 4 sentences)
 *   step()   each further "recap": one turn further back from the latest
 *            (the one before it, then the one before that, … then "the start"),
 *            summarised alone
 *   end()    "done": leave recap mode
 *   rewindTarget  the turn being heard about (null turnId = the start) — what
 *            "rewind" goes back to; truncateAfter() drops later turns after one
 *
 * The window recap is one connected summary (where things stand, what got
 * done), never a turn-by-turn list. Text comes from a cache filled in the
 * background by an optional summarizer (a model on the server); start() /
 * step() return at once (deterministic text until a summary is ready), and
 * startWhenReady() / stepWhenReady() wait a bounded time for an in-flight
 * summary first. Prefetching:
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
export const STEP_HINT = 'Say recap to go further back, rewind to go back to here, or done.';

export class RecapBook {
  readonly #turns: TurnRecord[] = [];
  readonly #cache = new Map<string, string>();
  readonly #inflight = new Map<string, Promise<void>>();
  readonly #summarize: RecapSummarizer | null;
  readonly #maxSteps: number;
  /** null = not in recap mode; 0 = window shown; k = k steps back. */
  #depth: number | null = null;
  /**
   * A turn is running right now. It counts as "now", so the first step back
   * lands on the last finished turn (otherwise on the one before it).
   */
  live = false;

  /** Index in #turns of the turn k steps back. */
  #back(k: number): number {
    return this.#turns.length - (this.live ? 0 : 1) - k;
  }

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
  /**
   * What "rewind" goes back to: right after the turn step() is on (turnId),
   * or the start (turnId null) once step() went past the first turn. Null
   * while not stepped back (the window recap is about now).
   */
  get rewindTarget(): { turnId: string | null; turn: TurnRecord | null } | null {
    const k = this.#depth;
    if (!k) return null;
    const i = this.#back(k);
    if (i < 0) return { turnId: null, turn: null };
    const t = this.#turns[i]!;
    return { turnId: t.turnId, turn: t };
  }

  /** After a rewind: forget the turns after `turnId` (null = all) and leave recap mode. */
  truncateAfter(turnId: string | null): void {
    const i = turnId === null ? -1 : this.#turns.findIndex((t) => t.turnId === turnId);
    if (turnId !== null && i === -1) return;
    this.#turns.splice(i + 1);
    this.#depth = null;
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

  /** Like start(), but waits up to `waitMs` for a summary that is being written. */
  async startWhenReady(waitMs: number): Promise<RecapResult> {
    this.#depth = 0;
    await this.#await(this.#windowRequest(), waitMs);
    return this.start();
  }

  /** Like step(), but waits up to `waitMs` for a summary that is being written. */
  async stepWhenReady(waitMs: number): Promise<RecapResult> {
    await this.#await(this.#stepRequest((this.#depth ?? 0) + 1), waitMs);
    return this.step();
  }

  /** True if this recap would have to wait for its summary (one is being written right now). */
  pending(kind: 'start' | 'step'): boolean {
    const req = kind === 'start' ? this.#windowRequest() : this.#stepRequest((this.#depth ?? 0) + 1);
    return !!req && !this.#cache.has(key(req)) && this.#inflight.has(key(req));
  }

  step(): RecapResult {
    const next = (this.#depth ?? 0) + 1;
    const req = this.#stepRequest(next);
    if (!req) {
      if (next > this.#maxSteps) return { text: "That's as far back as I keep. Say rewind to go back here, or done.", source: 'deterministic' };
      if (this.#back(next) === -1 && this.#depth !== next) {
        this.#depth = next; // past the first turn: "rewind" now means the very beginning
        return { text: "That's the start of the session. Say rewind to go back to the very beginning, or done.", source: 'deterministic' };
      }
      return { text: "That's the start of the session. Say done to continue.", source: 'deterministic' };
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
    const turn = this.#turns[this.#back(stepsBack)];
    return turn ? { kind: 'turn', turn, stepsBack } : null;
  }

  #resolve(req: RecapRequest | null): RecapResult {
    if (!req) return { text: 'Nothing to recap yet.', source: 'deterministic' };
    const cached = this.#cache.get(key(req));
    if (!cached) return { text: deterministicRecap(req), source: 'deterministic' };
    // The way out is always said, whatever the model wrote (its text can be trimmed for length).
    const text = req.kind === 'turn' && !/\brewind\b/i.test(cached) ? `${cached} ${STEP_HINT}` : cached;
    return { text, source: 'model' };
  }

  async #await(req: RecapRequest | null, waitMs: number) {
    if (!req || waitMs <= 0) return;
    this.#prefetch(req);
    const p = this.#inflight.get(key(req));
    if (!p) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([p, new Promise<void>((r) => (timer = setTimeout(r, waitMs)))]);
    clearTimeout(timer);
  }

  #prefetch(req: RecapRequest | null) {
    if (!req || !this.#summarize) return;
    const k = key(req);
    if (this.#cache.has(k) || this.#inflight.has(k)) return;
    const p = this.#summarize(req)
      .then((text) => {
        const t = text.trim();
        if (t) this.#cache.set(k, t);
      })
      .catch(() => {
        /* the deterministic text stands in */
      })
      .finally(() => this.#inflight.delete(k));
    this.#inflight.set(k, p);
  }
}

function key(req: RecapRequest): string {
  return req.kind === 'window' ? `w:${req.turns.map((t) => t.turnId).join(',')}` : `t:${req.turn.turnId}`;
}

/**
 * Deterministic recap from the turns' own words. The window is one summary,
 * not a list: what we've been working on, then where it stands now.
 */
export function deterministicRecap(req: RecapRequest): string {
  if (req.kind === 'window') {
    const topics = [...new Set(req.turns.map((t) => gist(t.prompt, 6)))];
    const last = req.turns.at(-1)!;
    const worked = topics.length === 1 ? topics[0] : `${topics.slice(0, -1).join(', ')} and ${topics.at(-1)}`;
    return `Recently you asked me to ${worked}. Where it stands: ${lowerFirst(outcome(last))}`;
  }
  const t = req.turn;
  const body = sentences(t.voice).slice(0, 2).join(' ') || outcome(t);
  return `Before that, you asked me to ${gist(t.prompt)}. ${body} ${STEP_HINT}`;
}

function outcome(t: TurnRecord): string {
  if (t.status === 'aborted') return 'you stopped it.';
  if (t.status === 'error') return 'it failed.';
  const s = firstSentence(t.voice);
  return s ? (/[.!?]$/.test(s) ? s : `${s}.`) : 'it finished.';
}
