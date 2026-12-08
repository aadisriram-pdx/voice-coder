/**
 * Turns Deepgram's live stream into whole utterances.
 *
 * Deepgram's guidance: concatenate `is_final` transcripts until `speech_final`
 * arrives; `speech_final` alone is not the full utterance. UtteranceEnd is the
 * backstop when noise keeps endpointing from firing. Pure: no I/O, no timers.
 */
export type AssemblerInput =
  | { type: 'transcript'; text: string; isFinal: boolean; speechFinal: boolean }
  | { type: 'utterance_end'; lastWordEnd: number };

export interface Utterance {
  text: string;
  reason: 'speech_final' | 'utterance_end' | 'close';
}

export class UtteranceAssembler {
  #parts: string[] = [];

  /** Returns an utterance when one completes, else null. */
  push(input: AssemblerInput): Utterance | null {
    if (input.type === 'utterance_end') {
      // -1: the results were already finalized by speech_final; nothing pending.
      if (input.lastWordEnd === -1) return null;
      return this.#emit('utterance_end');
    }
    if (input.isFinal && input.text.trim() !== '') this.#parts.push(input.text.trim());
    return input.speechFinal ? this.#emit('speech_final') : null;
  }

  /** Emit whatever is pending (stream closing). */
  flush(): Utterance | null {
    return this.#emit('close');
  }

  get pending(): string {
    return this.#parts.join(' ');
  }

  #emit(reason: Utterance['reason']): Utterance | null {
    if (this.#parts.length === 0) return null;
    const text = this.#parts.join(' ');
    this.#parts = [];
    return { text, reason };
  }
}
