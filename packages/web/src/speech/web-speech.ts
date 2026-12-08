import { splitWords, type SpeakOptions, type SpeechInput, type SpeechInputEvent, type SpeechOutput } from './types.ts';

// Minimal typing for the (still prefixed in Chrome/Safari) Web Speech recognition API.
interface RecognitionResult {
  readonly isFinal: boolean;
  readonly 0: { transcript: string };
}
interface RecognitionEvent {
  readonly resultIndex: number;
  readonly results: ArrayLike<RecognitionResult>;
}
interface Recognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((e: RecognitionEvent) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type RecognitionCtor = new () => Recognition;

function recognitionCtor(): RecognitionCtor | null {
  const w = globalThis as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

/**
 * Push-to-talk over the browser recogniser. Accumulates every result of the
 * utterance and emits one `done` when the recogniser ends after stop().
 */
export class WebSpeechInput implements SpeechInput {
  readonly supported: boolean;
  #ctor: RecognitionCtor | null;
  #rec: Recognition | null = null;
  #transcript = '';
  #cancelled = false;
  #failed = false;
  #listeners = new Set<(e: SpeechInputEvent) => void>();

  readonly #lang: string;

  constructor(lang = 'en-US') {
    this.#lang = lang;
    this.#ctor = recognitionCtor();
    this.supported = this.#ctor !== null;
  }

  start(): void {
    if (!this.#ctor) {
      this.#emit({ type: 'error', message: 'Speech recognition is not supported in this browser.' });
      return;
    }
    this.#rec?.abort();
    const rec = new this.#ctor();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = this.#lang;
    this.#transcript = '';
    this.#cancelled = false;
    this.#failed = false;
    rec.onresult = (e) => {
      let text = '';
      for (let i = 0; i < e.results.length; i++) text += e.results[i]![0].transcript;
      this.#transcript = text.trim();
      this.#emit({ type: 'partial', text: this.#transcript });
    };
    rec.onerror = (e) => {
      if (e.error === 'aborted' || e.error === 'no-speech') return;
      this.#failed = true;
      this.#emit({ type: 'error', message: e.error === 'not-allowed' ? 'Microphone permission denied.' : `Speech error: ${e.error}` });
    };
    rec.onend = () => {
      if (this.#rec !== rec) return;
      this.#rec = null;
      if (!this.#cancelled && !this.#failed) this.#emit({ type: 'done', text: this.#transcript });
    };
    this.#rec = rec;
    rec.start();
  }

  stop(): void {
    this.#rec?.stop();
  }

  cancel(): void {
    this.#cancelled = true;
    this.#rec?.abort();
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
 * Browser TTS with word progress. Uses `boundary` events where the voice
 * provides them; many voices (e.g. Chrome's network voices) never fire them,
 * so a timer estimates progress until the first real boundary arrives.
 */
export class WebSpeechOutput implements SpeechOutput {
  readonly supported = typeof globalThis.speechSynthesis !== 'undefined';
  #pending: (() => void) | null = null;
  #estimator: ReturnType<typeof setInterval> | null = null;
  #paused = false;

  readonly #lang: string;
  readonly #baseRate: number;

  constructor(lang = 'en-US', baseRate = 1.05) {
    this.#lang = lang;
    this.#baseRate = baseRate;
  }

  speak(text: string, opts: SpeakOptions = {}): Promise<void> {
    if (!this.supported) return Promise.resolve();
    this.cancel();
    const words = splitWords(text);
    const starts: number[] = [];
    let at = 0;
    const trimmed = text.trim();
    for (const w of words) {
      at = trimmed.indexOf(w, at);
      starts.push(at);
      at += w.length;
    }
    const rate = this.#baseRate * (opts.rate ?? 1);
    let last = -1;
    const emit = (i: number) => {
      if (i <= last || i >= words.length) return;
      for (let k = last + 1; k <= i; k++) opts.onWord?.(k);
      last = i;
    };

    return new Promise((resolve) => {
      const u = new SpeechSynthesisUtterance(trimmed);
      u.lang = this.#lang;
      u.rate = rate;
      let realBoundaries = false;
      const finish = () => {
        this.#stopEstimator();
        if (this.#pending === finish) this.#pending = null;
        resolve();
      };
      u.onstart = () => {
        emit(0);
        // ~2.7 words/s at rate 1; replaced by real boundaries if the voice sends them.
        const ms = 370 / rate;
        this.#estimator = setInterval(() => {
          if (!realBoundaries && !this.#paused) emit(last + 1);
        }, ms);
      };
      u.onboundary = (e) => {
        if (e.name !== 'word') return;
        realBoundaries = true;
        this.#stopEstimator();
        let idx = 0;
        while (idx + 1 < starts.length && starts[idx + 1]! <= e.charIndex) idx++;
        emit(idx);
      };
      u.onend = () => {
        emit(words.length - 1);
        finish();
      };
      u.onerror = finish;
      this.#pending = finish;
      this.#paused = false;
      speechSynthesis.speak(u);
    });
  }

  pause(): void {
    if (!this.supported || !this.#pending) return;
    this.#paused = true;
    speechSynthesis.pause();
  }

  resume(): void {
    if (!this.supported || !this.#pending) return;
    this.#paused = false;
    speechSynthesis.resume();
  }

  cancel(): void {
    if (!this.supported) return;
    const pending = this.#pending;
    this.#pending = null;
    this.#paused = false;
    this.#stopEstimator();
    speechSynthesis.cancel();
    pending?.();
  }

  #stopEstimator() {
    if (this.#estimator) clearInterval(this.#estimator);
    this.#estimator = null;
  }
}
