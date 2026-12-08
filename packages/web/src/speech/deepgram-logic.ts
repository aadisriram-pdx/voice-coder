/**
 * Pure pieces of the Deepgram adapters, node-testable.
 *
 * TranscriptAccumulator folds Deepgram live messages into one utterance:
 *   Results is_final=false   -> interim text (replaced on every update)
 *   Results is_final=true    -> appended to the final text
 *   UtteranceEnd             -> ends the utterance if anything was said
 * Deepgram's endpointing (speech_final) only closes a phrase; the utterance
 * ends on UtteranceEnd (utterance_end_ms of no words), which tolerates short
 * pauses mid-thought. That is the hands-free "I'm done talking" signal.
 *
 * wordAtFraction maps playback progress to a word index, weighting words by
 * length (TTS REST gives no word timings).
 */

export interface DeepgramResults {
  type: 'Results';
  is_final?: boolean;
  speech_final?: boolean;
  channel?: { alternatives?: Array<{ transcript?: string }> };
}
export type DeepgramMessage = DeepgramResults | { type: 'UtteranceEnd' } | { type: 'SpeechStarted' } | { type: 'Metadata' } | { type: string };

export class TranscriptAccumulator {
  #finals: string[] = [];
  #interim = '';
  #ended = false;

  get text(): string {
    return [...this.#finals, this.#interim].filter(Boolean).join(' ').trim();
  }
  get finalText(): string {
    return this.#finals.join(' ').trim();
  }
  /** Deepgram reported the end of the utterance after some speech. */
  get ended(): boolean {
    return this.#ended;
  }

  /** Returns true when the visible text changed. */
  apply(msg: DeepgramMessage): boolean {
    if (msg.type === 'UtteranceEnd') {
      if (this.text) {
        // Promote a dangling interim: Deepgram may end before finalising it.
        if (this.#interim) {
          this.#finals.push(this.#interim);
          this.#interim = '';
        }
        this.#ended = true;
      }
      return false;
    }
    if (msg.type !== 'Results') return false;
    const r = msg as DeepgramResults;
    const t = r.channel?.alternatives?.[0]?.transcript?.trim() ?? '';
    const before = this.text;
    if (r.is_final) {
      if (t) this.#finals.push(t);
      this.#interim = '';
    } else {
      this.#interim = t;
    }
    return this.text !== before;
  }
}

/** Index of the word playing at `fraction` (0..1) of the audio, by character weight. */
export function wordAtFraction(words: readonly string[], fraction: number): number {
  if (words.length === 0) return -1;
  const f = Math.min(Math.max(fraction, 0), 1);
  const total = words.reduce((n, w) => n + w.length + 1, 0);
  let acc = 0;
  for (let i = 0; i < words.length; i++) {
    acc += words[i]!.length + 1;
    if (acc / total >= f) return i;
  }
  return words.length - 1;
}

/** First MediaRecorder type the browser supports that Deepgram can decode. */
export function pickRecorderMime(isSupported: (t: string) => boolean): string | undefined {
  return ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'].find(isSupported);
}
