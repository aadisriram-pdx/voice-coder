/**
 * ProgressLoop — keeps a listener informed while the agent works.
 *
 *   prompt sent to the agent    -> immediately an acknowledgement (ackFallback:
 *                                  "On it — building a weather app."; the app
 *                                  may replace it with a model-written one)
 *   every INTERVAL of silence   -> the newest update since the last thing said
 *                                  (tool call in plain words, or short narration),
 *                                  else "Continuing to work on this."
 *   turn_end                    -> stops (the reply takes over)
 *
 * "Silence" is reported by the caller (no speech playing, user not talking),
 * and time is passed in, so the loop is a deterministic state machine with
 * no timers of its own. An update is never said twice.
 */

import { ackFallback, spokenNarration, spokenTool } from './spoken.ts';

export interface AgentEventLike {
  type: string;
  name?: string;
  args?: unknown;
  text?: string;
}

export const DEFAULT_INTERVAL_MS = 5000;
export const CONTINUING = 'Continuing to work on this.';

export class ProgressLoop {
  readonly #interval: number;
  #running = false;
  #pending: string | null = null;
  /** Last time something was audible (us, the reply, or the user). */
  #lastSound = 0;

  constructor(opts: { intervalMs?: number } = {}) {
    this.#interval = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  }

  get running(): boolean {
    return this.#running;
  }

  /** A prompt went to the agent. Returns what to say right away. */
  onPrompt(prompt: string, now: number): string {
    this.#running = true;
    this.#pending = null;
    this.#lastSound = now;
    return ackFallback(prompt);
  }

  onEvent(e: AgentEventLike): void {
    if (e.type === 'turn_end') {
      this.#running = false;
      this.#pending = null;
      return;
    }
    if (!this.#running) return;
    if (e.type === 'tool_start') this.#pending = spokenTool(e.name ?? 'a tool', e.args);
    else if (e.type === 'assistant_text' && e.text) this.#pending = spokenNarration(e.text) ?? this.#pending;
    else if (e.type === 'steer_applied') this.#pending = 'Got your correction. Adjusting now.';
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
    if (now - this.#lastSound < this.#interval) return null;
    const say = this.#pending ?? CONTINUING;
    this.#pending = null;
    this.#lastSound = now;
    return say;
  }

  stop(): void {
    this.#running = false;
    this.#pending = null;
  }
}
