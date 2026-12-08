/**
 * ProgressLoop — keeps a listener informed while the agent works, with
 * updates that say something: what was found, decided or done.
 *
 *   prompt sent to the agent    -> immediately an acknowledgement (ackFallback;
 *                                  the app may replace it with a model-written one)
 *   every INTERVAL of silence   -> an update about what happened since the last
 *                                  thing said, best first:
 *     1. a model-written update (optional `writer`: the client model, Sonnet
 *        5.5 at medium effort), requested as soon as there is something new
 *        after the last update (WRITER_LEAD_MS before it's due) so it is ready
 *     2. the agent's own latest note, if it reads well aloud
 *     3. a summary of the steps ("So far I've read three files and edited
 *        the player list file.")
 *     4. nothing new at all: how long it's been ("Still on it, about a minute in.")
 *   turn_end                    -> stops (the reply takes over)
 *
 * "Silence" is reported by the caller and time is passed in, so the loop is
 * deterministic apart from the optional writer. An update is never said twice.
 */

import { ackFallback, spokenCommand, spokenNarration, spokenTool } from './spoken.ts';

export interface AgentEventLike {
  type: string;
  name?: string;
  args?: unknown;
  text?: string;
}

/** What the update writer gets: the request and what the agent did since the last update. */
export interface ProgressRequest {
  prompt: string;
  /** Plain lines, oldest first: "Read player-list.js", "Note: The search box already exists…". */
  recent: string[];
  /** Updates already said this turn (don't repeat them). */
  said: string[];
  /** Seconds since the prompt. */
  elapsedS: number;
}

/** Port: one short spoken update. Must resolve to plain speakable text (or reject). */
export type ProgressWriter = (req: ProgressRequest) => Promise<string>;

export const DEFAULT_INTERVAL_MS = 5000;
/** The writer is asked this long before an update is due (Sonnet needs a few seconds). */
export const WRITER_LEAD_MS = 4500;
/** What "nothing new, just started" sounds like. */
export const CONTINUING = 'Still on it.';

interface Step {
  kind: 'read' | 'write' | 'edit' | 'bash' | 'other' | 'note' | 'steer';
  /** Basename for file tools; spoken description for bash; text for notes. */
  detail: string;
}

const NUM = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
const count = (n: number, noun: string) => `${NUM[n] ?? String(n)} ${noun}${n === 1 ? '' : 's'}`;
const base = (p: unknown) => (typeof p === 'string' ? (p.split(/[\\/]/).pop() ?? '') : '');
const spokenFile = (f: string) =>
  f
    .replace(/\.(?:ts|tsx|js|jsx|mjs|cjs|py|css|html|md|json)$/i, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[-_.]+/g, ' ')
    .toLowerCase()
    .trim();

export class ProgressLoop {
  readonly #interval: number;
  readonly #writer: ProgressWriter | null;
  #running = false;
  #prompt = '';
  #startedAt = 0;
  /** Last time something was audible (us, the reply, or the user). */
  #lastSound = 0;
  #steps: Step[] = [];
  /** Steps already covered by something we said. */
  #spokenUpTo = 0;
  #said: string[] = [];
  /** Model text for the steps up to `upTo`, once ready. */
  #written: { upTo: number; text: string } | null = null;
  #requestedUpTo = -1;
  #turn = 0;

  constructor(opts: { intervalMs?: number; writer?: ProgressWriter | null } = {}) {
    this.#interval = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.#writer = opts.writer ?? null;
  }

  get running(): boolean {
    return this.#running;
  }

  /** A prompt went to the agent. Returns what to say right away. */
  onPrompt(prompt: string, now: number): string {
    this.#running = true;
    this.#prompt = prompt;
    this.#startedAt = now;
    this.#lastSound = now;
    this.#steps = [];
    this.#spokenUpTo = 0;
    this.#said = [];
    this.#written = null;
    this.#requestedUpTo = -1;
    this.#turn++;
    return ackFallback(prompt);
  }

  onEvent(e: AgentEventLike): void {
    if (e.type === 'turn_end') {
      this.#running = false;
      return;
    }
    if (!this.#running) return;
    if (e.type === 'tool_start') {
      const a = (e.args ?? {}) as Record<string, unknown>;
      const name = e.name ?? 'tool';
      if (name === 'read' || name === 'write' || name === 'edit') this.#steps.push({ kind: name, detail: base(a.path) });
      else if (name === 'bash') this.#steps.push({ kind: 'bash', detail: spokenCommand(typeof a.command === 'string' ? a.command : '') });
      else this.#steps.push({ kind: 'other', detail: spokenTool(name, e.args) });
    } else if (e.type === 'assistant_text' && e.text?.trim()) this.#steps.push({ kind: 'note', detail: e.text.trim() });
    else if (e.type === 'steer_applied') this.#steps.push({ kind: 'steer', detail: 'Got your correction. Adjusting now.' });
  }

  /**
   * Call periodically. `silent` = nothing is playing and the user isn't
   * talking. Returns text to say, or null.
   */
  tick(now: number, silent: boolean): string | null {
    if (!this.#running) return null;
    if (!silent) {
      this.#lastSound = now;
      return null;
    }
    const quiet = now - this.#lastSound;
    if (quiet >= this.#interval - WRITER_LEAD_MS) this.#request(now);
    if (quiet < this.#interval) return null;
    const say = this.#next(now);
    this.#lastSound = now;
    this.#spokenUpTo = this.#steps.length;
    this.#said.push(say);
    return say;
  }

  stop(): void {
    this.#running = false;
  }

  // ------------------------------------------------------------------

  #next(now: number): string {
    const fresh = this.#steps.slice(this.#spokenUpTo);
    const steer = [...fresh].reverse().find((s) => s.kind === 'steer');
    if (steer) return steer.detail;
    // 1. The model's update, if it covers something new.
    const w = this.#written;
    if (w && w.upTo > this.#spokenUpTo && !this.#said.includes(w.text)) return w.text;
    // 2. The agent's own latest note, if it reads well aloud.
    for (const s of [...fresh].reverse()) {
      if (s.kind !== 'note') continue;
      const spoken = spokenNarration(s.detail);
      if (spoken && !this.#said.includes(spoken)) return spoken;
    }
    // 3. What got done.
    const tools = fresh.filter((s) => s.kind !== 'note');
    if (tools.length) return summarizeSteps(tools, this.#said.length === 0);
    // 4. Nothing new.
    return stillWorking((now - this.#startedAt) / 1000);
  }

  #request(now: number) {
    if (!this.#writer) return;
    const upTo = this.#steps.length;
    if (upTo <= this.#spokenUpTo || upTo === this.#requestedUpTo) return;
    this.#requestedUpTo = upTo;
    const turn = this.#turn;
    const recent = this.#steps.slice(this.#spokenUpTo, upTo).map(describeStep);
    this.#writer({ prompt: this.#prompt, recent, said: [...this.#said], elapsedS: Math.round((now - this.#startedAt) / 1000) })
      .then((text) => {
        const t = text.trim();
        if (t && turn === this.#turn && this.#running) this.#written = { upTo, text: t };
      })
      .catch(() => {
        /* the built-in update stands in */
      });
  }
}

function describeStep(s: Step): string {
  switch (s.kind) {
    case 'read':
      return `Read ${s.detail || 'a file'}`;
    case 'write':
      return `Wrote ${s.detail || 'a file'}`;
    case 'edit':
      return `Edited ${s.detail || 'a file'}`;
    case 'note':
      return `Note: ${s.detail.slice(0, 400)}`;
    default:
      return s.detail.replace(/\.$/, '');
  }
}

/** "So far I've read three files, edited the player list file and run the tests." */
export function summarizeSteps(steps: readonly { kind: string; detail: string }[], first: boolean): string {
  const files = (kind: string) => [...new Set(steps.filter((s) => s.kind === kind).map((s) => s.detail).filter(Boolean))];
  const parts: string[] = [];
  const reads = steps.filter((s) => s.kind === 'read').length;
  if (reads) parts.push(`read ${count(reads, 'file')}`);
  for (const [kind, verb] of [['write', 'created'], ['edit', 'edited']] as const) {
    const fs = files(kind);
    if (!fs.length) continue;
    parts.push(fs.length <= 2 ? `${verb} the ${fs.map(spokenFile).join(' and ')} file${fs.length === 1 ? '' : 's'}` : `${verb} ${count(fs.length, 'file')}`);
  }
  const ran = new Set(steps.filter((s) => s.kind === 'bash').map((s) => s.detail));
  const known: Array<[string, string]> = [
    ['Running the tests.', 'run the tests'],
    ['Running the build.', 'run the build'],
    ['Checking the code.', 'checked the code'],
    ['Installing dependencies.', 'installed dependencies'],
  ];
  for (const [said, part] of known) if (ran.has(said)) parts.push(part);
  if (!parts.length && ran.size) parts.push(`run ${count(steps.filter((s) => s.kind === 'bash').length, 'command')}`);
  if (!parts.length) return 'Still working through it.';
  const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
  return `${first ? 'So far' : 'Since then'} I've ${list}.`;
}

/** Nothing new happened: say how long it's been, roughly. */
export function stillWorking(elapsedS: number): string {
  if (elapsedS < 45) return CONTINUING;
  if (elapsedS < 90) return 'Still on it, about a minute in.';
  const min = Math.round(elapsedS / 60);
  return `Still on it, about ${NUM[min] ?? String(min)} minutes in.`;
}
