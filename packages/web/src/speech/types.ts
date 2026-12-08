/**
 * Speech ports. The controller only sees these interfaces; the browser Web
 * Speech API and the test fake are interchangeable adapters (Deepgram later).
 *
 * SpeechInput lifecycle (one utterance):
 *   start() -> partial* -> [stop()] -> done(text)       (text may be '')
 *   start() -> error(message)                           (no done after error)
 *   cancel() -> nothing further is emitted for that utterance
 *
 * SpeechOutput lifecycle (one utterance):
 *   speak(text, opts) -> onWord(0) … onWord(n-1) -> promise resolves
 *   pause()/resume() hold and continue playback (and word progress)
 *   cancel() resolves the pending promise immediately; no further onWord
 *   Word indices refer to text.split(/\s+/) of the trimmed text (see splitWords).
 */

export type SpeechInputEvent =
  | { type: 'partial'; text: string }
  | { type: 'done'; text: string }
  | { type: 'error'; message: string };

export interface SpeechInput {
  readonly supported: boolean;
  start(): void;
  stop(): void;
  cancel(): void;
  subscribe(listener: (e: SpeechInputEvent) => void): () => void;
}

export interface SpeakOptions {
  /** Playback speed multiplier (1 = normal). */
  rate?: number;
  /** Called when word `index` starts playing. Indices are monotonic per utterance. */
  onWord?: (index: number) => void;
}

export interface SpeechOutput {
  readonly supported: boolean;
  /** Resolves when playback ends or is cancelled. Never rejects. */
  speak(text: string, opts?: SpeakOptions): Promise<void>;
  pause(): void;
  resume(): void;
  cancel(): void;
}

/** The word split every adapter and the karaoke view agree on. */
export function splitWords(text: string): string[] {
  const t = text.trim();
  return t ? t.split(/\s+/) : [];
}
