/**
 * Deepgram adapters for the speech ports, via the app server's proxy (the
 * browser never holds the Deepgram key):
 *
 * DeepgramSpeechInput — mic → MediaRecorder (250 ms chunks) → WS /api/stt →
 *   Deepgram live STT. Partials stream back; the utterance ends on Deepgram's
 *   UtteranceEnd (hands-free endpointing) or when stop() is called.
 *
 * DeepgramSpeechOutput — POST /api/tts → MP3 → one shared <audio> element.
 *   Word progress is estimated from playback position (wordAtFraction).
 *   The element is unlocked on the first user gesture so later replies can
 *   autoplay (iOS Safari requires this).
 */

import { authProtocols } from '../gateway/ws-gateway.ts';
import { pickRecorderMime, TranscriptAccumulator, wordAtFraction, type DeepgramMessage } from './deepgram-logic.ts';
import { splitWords, type SpeakOptions, type SpeechInput, type SpeechInputEvent, type SpeechOutput } from './types.ts';

export interface DeepgramSpeechOptions {
  /** Server origin, e.g. https://app.example.com */
  origin: string;
  accessToken: string;
}

const FINISH_GRACE_MS = 1500;

export class DeepgramSpeechInput implements SpeechInput {
  readonly supported: boolean;
  #opts: DeepgramSpeechOptions;
  #listeners = new Set<(e: SpeechInputEvent) => void>();
  #run: Run | null = null;

  constructor(opts: DeepgramSpeechOptions) {
    this.#opts = opts;
    this.supported = typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined';
  }

  start(): void {
    this.#run?.teardown();
    if (!this.supported) {
      this.#emit({ type: 'error', message: 'This browser cannot record audio.' });
      return;
    }
    this.#run = new Run(this.#opts, (e) => {
      if (e.type !== 'partial') this.#run = null;
      this.#emit(e);
    });
  }

  stop(): void {
    this.#run?.finish();
  }

  cancel(): void {
    this.#run?.teardown();
    this.#run = null;
  }

  subscribe(listener: (e: SpeechInputEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(e: SpeechInputEvent) {
    for (const l of [...this.#listeners]) l(e);
  }
}

/** One utterance: owns the mic stream, recorder and socket. Emits done/error exactly once. */
class Run {
  #acc = new TranscriptAccumulator();
  #ws: WebSocket;
  #stream: MediaStream | null = null;
  #rec: MediaRecorder | null = null;
  #queue: Blob[] = [];
  #over = false;
  #finishing = false;
  #emit: (e: SpeechInputEvent) => void;

  constructor(opts: DeepgramSpeechOptions, emit: (e: SpeechInputEvent) => void) {
    this.#emit = emit;
    const wsUrl = opts.origin.replace(/^http/, 'ws') + '/api/stt';
    this.#ws = new WebSocket(wsUrl, authProtocols(opts.accessToken));
    this.#ws.onopen = () => {
      for (const b of this.#queue.splice(0)) this.#ws.send(b);
    };
    this.#ws.onmessage = (e) => {
      let msg: DeepgramMessage;
      try {
        msg = JSON.parse(String(e.data)) as DeepgramMessage;
      } catch {
        return;
      }
      if (this.#acc.apply(msg)) this.#emit({ type: 'partial', text: this.#acc.text });
      if (this.#acc.ended) this.#done();
    };
    this.#ws.onclose = (e) => {
      if (this.#over) return;
      if (this.#finishing || this.#acc.text) this.#done();
      else this.#fail(e.code === 4401 ? 'The access code was rejected.' : e.reason || 'Lost the speech connection.');
    };

    navigator.mediaDevices
      .getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
      .then((stream) => {
        if (this.#over) return stream.getTracks().forEach((t) => t.stop());
        this.#stream = stream;
        const mimeType = pickRecorderMime((t) => MediaRecorder.isTypeSupported(t));
        const rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
        rec.ondataavailable = (ev) => {
          if (!ev.data.size) return;
          if (this.#ws.readyState === WebSocket.OPEN) this.#ws.send(ev.data);
          else if (this.#ws.readyState === WebSocket.CONNECTING) this.#queue.push(ev.data);
        };
        rec.start(250);
        this.#rec = rec;
      })
      .catch((err: unknown) => {
        const denied = err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
        this.#fail(denied ? 'Microphone permission denied.' : 'Could not open the microphone.');
      });
  }

  /** User tapped send: flush audio, ask Deepgram to finalise, then emit done. */
  finish() {
    if (this.#over || this.#finishing) return;
    this.#finishing = true;
    this.#stopMic();
    if (this.#ws.readyState === WebSocket.OPEN) {
      // Give the recorder's last chunk a moment to arrive before closing the stream.
      setTimeout(() => {
        if (this.#ws.readyState === WebSocket.OPEN) this.#ws.send(JSON.stringify({ type: 'CloseStream' }));
      }, 300);
    }
    setTimeout(() => this.#done(), FINISH_GRACE_MS);
  }

  teardown() {
    this.#over = true;
    this.#stopMic();
    if (this.#ws.readyState <= WebSocket.OPEN) this.#ws.close();
  }

  #done() {
    if (this.#over) return;
    const text = this.#acc.text;
    this.teardown();
    this.#emit({ type: 'done', text });
  }

  #fail(message: string) {
    if (this.#over) return;
    this.teardown();
    this.#emit({ type: 'error', message });
  }

  #stopMic() {
    if (this.#rec && this.#rec.state !== 'inactive') this.#rec.stop();
    this.#stream?.getTracks().forEach((t) => t.stop());
  }
}

export class DeepgramSpeechOutput implements SpeechOutput {
  readonly supported = typeof Audio !== 'undefined';
  #opts: DeepgramSpeechOptions;
  #audio: HTMLAudioElement | null = null;
  #end: (() => void) | null = null;
  #ticker: ReturnType<typeof setInterval> | null = null;
  #abort: AbortController | null = null;

  constructor(opts: DeepgramSpeechOptions) {
    this.#opts = opts;
    if (!this.supported) return;
    this.#audio = new Audio();
    const unlock = () => {
      const a = this.#audio!;
      if (a.src) return;
      // A muted play inside a gesture lets later programmatic play() calls through.
      a.muted = true;
      a.play().catch(() => {}).finally(() => {
        a.pause();
        a.muted = false;
      });
    };
    globalThis.addEventListener?.('pointerdown', unlock, { once: true, capture: true });
  }

  speak(text: string, opts: SpeakOptions = {}): Promise<void> {
    this.cancel();
    const audio = this.#audio;
    if (!audio || !text.trim()) return Promise.resolve();
    const words = splitWords(text);
    const abort = new AbortController();
    this.#abort = abort;

    return new Promise<void>((resolve) => {
      let last = -1;
      const report = (i: number) => {
        for (let k = last + 1; k <= i; k++) opts.onWord?.(k);
        last = Math.max(last, i);
      };
      const end = () => {
        if (this.#end !== end) return;
        this.#end = null;
        this.#stopTicker();
        abort.abort();
        if (audio.src) {
          URL.revokeObjectURL(audio.src);
          audio.removeAttribute('src');
          audio.load();
        }
        resolve();
      };
      this.#end = end;

      fetch(`${this.#opts.origin}/api/tts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.#opts.accessToken}` },
        body: JSON.stringify({ text }),
        signal: abort.signal,
      })
        .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(`tts ${r.status}`))))
        .then((blob) => {
          if (this.#end !== end) return;
          audio.src = URL.createObjectURL(blob);
          audio.playbackRate = opts.rate ?? 1;
          (audio as HTMLAudioElement & { preservesPitch?: boolean }).preservesPitch = true;
          audio.onended = () => {
            report(words.length - 1);
            end();
          };
          audio.onerror = end;
          this.#ticker = setInterval(() => {
            if (audio.duration > 0 && !audio.paused) report(wordAtFraction(words, audio.currentTime / audio.duration));
          }, 80);
          return audio.play();
        })
        .catch(() => end());
    });
  }

  pause(): void {
    if (this.#end && this.#audio && !this.#audio.paused) this.#audio.pause();
  }

  resume(): void {
    if (this.#end && this.#audio?.paused && this.#audio.src) void this.#audio.play().catch(() => this.#end?.());
  }

  cancel(): void {
    if (!this.#end) return;
    this.#audio?.pause();
    this.#end();
  }

  #stopTicker() {
    if (this.#ticker) clearInterval(this.#ticker);
    this.#ticker = null;
  }
}
