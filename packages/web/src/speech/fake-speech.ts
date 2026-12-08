import { splitWords, type SpeakOptions, type SpeechInput, type SpeechInputEvent, type SpeechOutput } from './types.ts';

/**
 * Scriptable speech input. Tests call say(text) while listening (emits a
 * partial); stop() then emits done with the last text said.
 */
export class FakeSpeechInput implements SpeechInput {
  readonly supported = true;
  listening = false;
  #text = '';
  #listeners = new Set<(e: SpeechInputEvent) => void>();

  start(): void {
    this.listening = true;
    this.#text = '';
  }
  stop(): void {
    if (!this.listening) return;
    this.listening = false;
    this.#emit({ type: 'done', text: this.#text });
  }
  cancel(): void {
    this.listening = false;
    this.#text = '';
  }
  say(text: string): void {
    if (!this.listening) throw new Error('FakeSpeechInput.say() called while not listening');
    this.#text = text;
    this.#emit({ type: 'partial', text });
  }
  fail(message: string): void {
    this.listening = false;
    this.#emit({ type: 'error', message });
  }
  subscribe(listener: (e: SpeechInputEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  #emit(e: SpeechInputEvent) {
    for (const l of [...this.#listeners]) l(e);
  }
}

/**
 * Records what would be spoken and plays it on a clock: `wordMs` per word,
 * divided by the rate. With wordMs = 0 every word fires synchronously and the
 * promise resolves on the next macrotask. pause()/resume() hold the clock.
 */
export class FakeSpeechOutput implements SpeechOutput {
  readonly supported = true;
  readonly spoken: string[] = [];
  readonly rates: number[] = [];
  cancelled = 0;
  paused = false;
  #words: string[] = [];
  #next = 0;
  #interval = 0;
  #onWord: ((i: number) => void) | undefined;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #end: (() => void) | null = null;

  readonly #wordMs: number;

  constructor(wordMs = 0) {
    this.#wordMs = wordMs;
  }

  speak(text: string, opts: SpeakOptions = {}): Promise<void> {
    this.cancel();
    this.spoken.push(text);
    const rate = opts.rate ?? 1;
    this.rates.push(rate);
    this.#words = splitWords(text);
    this.#next = 0;
    this.#interval = this.#wordMs / rate;
    this.#onWord = opts.onWord;
    this.paused = false;
    return new Promise((resolve) => {
      this.#end = () => {
        this.#clear();
        this.#end = null;
        resolve();
      };
      this.#schedule(0);
    });
  }

  /** Test hook: jump playback to the end of the current utterance. */
  finish(): void {
    while (this.#end && this.#next < this.#words.length) this.#fire();
    this.#end?.();
  }

  pause(): void {
    if (!this.#end || this.paused) return;
    this.paused = true;
    this.#clear();
  }

  resume(): void {
    if (!this.#end || !this.paused) return;
    this.paused = false;
    this.#schedule(this.#interval);
  }

  cancel(): void {
    if (this.#end) {
      this.cancelled++;
      this.#end();
    }
  }

  #fire() {
    const i = this.#next++;
    this.#onWord?.(i);
  }

  #schedule(delay: number) {
    this.#clear();
    if (this.#interval === 0) {
      while (this.#end && !this.paused && this.#next < this.#words.length) this.#fire();
      if (this.#end && !this.paused) this.#timer = setTimeout(() => this.#end?.(), 0);
      return;
    }
    this.#timer = setTimeout(() => {
      if (this.#next < this.#words.length) {
        this.#fire();
        this.#schedule(this.#interval);
      } else this.#end?.();
    }, delay);
  }

  #clear() {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }
}
