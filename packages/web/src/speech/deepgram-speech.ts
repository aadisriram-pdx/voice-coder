/**
 * Deepgram adapters for the speech ports. Client side: the browser talks to
 * Deepgram directly over WebSockets with a short-lived token from the web host
 * (['bearer', jwt] subprotocol; no CORS involved). No audio touches our servers.
 *
 * DeepgramSpeechInput — mic → Web Audio → 16-bit PCM → live STT (nova-3,
 *   interim results, endpointing 300 ms, utterance end 1 s). The utterance
 *   ends on Deepgram's UtteranceEnd (hands-free) or when stop() is called.
 *
 * DeepgramSpeechOutput — streaming TTS (Aura-2, 16-bit PCM 24 kHz) scheduled
 *   on an AudioContext as chunks arrive, so speech starts before synthesis
 *   finishes. Word progress is estimated from playback position.
 *
 * Both use @voice-coder/deepgram, the same client the Node tests exercise
 * against a fake Deepgram.
 */

import { createDeepgramClient, type ListenEvent } from '@voice-coder/deepgram';
import { TranscriptAccumulator, wordAtFraction } from './deepgram-logic.ts';
import { splitWords, type SpeakOptions, type SpeechInput, type SpeechInputEvent, type SpeechOutput } from './types.ts';

export interface DeepgramSpeechOptions {
  /** Short-lived token source (web host /api/deepgram/token). */
  token: () => Promise<string>;
  /** TTS voice (Deepgram Aura model); default aura-2-thalia-en. The demo speaks the user's lines in another voice. */
  voice?: string;
}

const STT_RATE = 16000;
const TTS_RATE = 24000;
const FINISH_GRACE_MS = 1500;

type AudioCtor = typeof AudioContext;
const AudioCtx: AudioCtor | undefined =
  (globalThis as { AudioContext?: AudioCtor; webkitAudioContext?: AudioCtor }).AudioContext ??
  (globalThis as { webkitAudioContext?: AudioCtor }).webkitAudioContext;

export class DeepgramSpeechInput implements SpeechInput {
  readonly supported: boolean;
  #opts: DeepgramSpeechOptions;
  #listeners = new Set<(e: SpeechInputEvent) => void>();
  #run: Run | null = null;

  constructor(opts: DeepgramSpeechOptions) {
    this.#opts = opts;
    this.supported = typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia && !!AudioCtx;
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

/** One utterance: owns the mic, the audio graph and the Deepgram socket. Emits done/error once. */
class Run {
  #acc = new TranscriptAccumulator();
  #over = false;
  #finishing = false;
  #stream: ReturnType<ReturnType<typeof createDeepgramClient>['listen']> | null = null;
  #media: MediaStream | null = null;
  #ctx: AudioContext | null = null;
  #node: ScriptProcessorNode | null = null;
  #emit: (e: SpeechInputEvent) => void;

  constructor(opts: DeepgramSpeechOptions, emit: (e: SpeechInputEvent) => void) {
    this.#emit = emit;
    void this.#begin(opts);
  }

  async #begin(opts: DeepgramSpeechOptions) {
    try {
      const [token, media] = await Promise.all([
        opts.token(),
        navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } }),
      ]);
      if (this.#over) return media.getTracks().forEach((t) => t.stop());
      this.#media = media;
      const ctx = new AudioCtx!({ sampleRate: STT_RATE });
      this.#ctx = ctx;
      const stream = createDeepgramClient({ auth: { kind: 'token', token } }).listen({
        encoding: 'linear16',
        sampleRate: ctx.sampleRate,
        endpointingMs: 300,
        utteranceEndMs: 1000,
        interimResults: true,
      });
      this.#stream = stream;
      stream.subscribe((e) => this.#onEvent(e));
      const source = ctx.createMediaStreamSource(media);
      const node = ctx.createScriptProcessor(4096, 1, 1);
      node.onaudioprocess = (ev) => {
        if (!this.#over && !this.#finishing) stream.send(toPcm16(ev.inputBuffer.getChannelData(0)));
      };
      source.connect(node);
      node.connect(ctx.destination); // ScriptProcessor only runs while connected; it outputs silence
      this.#node = node;
    } catch (err) {
      const denied = err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
      this.#fail(denied ? 'Microphone permission denied.' : 'Could not start listening.');
    }
  }

  #onEvent(e: ListenEvent) {
    if (e.type === 'transcript') {
      const changed = this.#acc.apply({ type: 'Results', is_final: e.isFinal, speech_final: e.speechFinal, channel: { alternatives: [{ transcript: e.text }] } });
      if (changed) this.#emit({ type: 'partial', text: this.#acc.text });
    } else if (e.type === 'utterance_end') {
      this.#acc.apply({ type: 'UtteranceEnd' });
      if (this.#acc.ended) this.#done();
    } else if (e.type === 'close' && !this.#over) {
      if (this.#finishing || this.#acc.text) this.#done();
      else this.#fail(e.code === 1006 ? 'Could not reach the speech service.' : 'The speech connection closed.');
    }
  }

  /** User tapped send: stop the mic, flush finals, emit done. */
  finish() {
    if (this.#over || this.#finishing) return;
    this.#finishing = true;
    this.#stopMic();
    this.#stream?.finalize();
    void this.#stream?.close(FINISH_GRACE_MS);
    setTimeout(() => this.#done(), FINISH_GRACE_MS);
  }

  teardown() {
    this.#over = true;
    this.#stopMic();
    void this.#stream?.close(200);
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
    if (this.#node) {
      this.#node.onaudioprocess = null;
      this.#node.disconnect();
    }
    this.#media?.getTracks().forEach((t) => t.stop());
    void this.#ctx?.close().catch(() => {});
    this.#node = null;
    this.#ctx = null;
  }
}

export class DeepgramSpeechOutput implements SpeechOutput {
  readonly supported = !!AudioCtx;
  #opts: DeepgramSpeechOptions;
  #ctx: AudioContext | null = null;
  #current: Utterance | null = null;

  constructor(opts: DeepgramSpeechOptions) {
    this.#opts = opts;
    // Browsers only let audio start after a gesture: create/resume the context on the first tap.
    globalThis.addEventListener?.('pointerdown', () => void this.#context().resume().catch(() => {}), { capture: true });
  }

  #context(): AudioContext {
    this.#ctx ??= new AudioCtx!();
    return this.#ctx;
  }

  speak(text: string, opts: SpeakOptions = {}): Promise<void> {
    this.cancel();
    if (!this.supported || !text.trim()) return Promise.resolve();
    const u = new Utterance(this.#context(), text, opts, this.#opts);
    this.#current = u;
    return u.done.finally(() => {
      if (this.#current === u) this.#current = null;
    });
  }

  pause(): void {
    if (this.#current) void this.#ctx?.suspend();
  }

  resume(): void {
    if (this.#current) void this.#ctx?.resume();
  }

  cancel(): void {
    this.#current?.cancel();
    this.#current = null;
    void this.#ctx?.resume(); // a cancelled pause must not leave the context suspended
  }
}

/** One streamed TTS utterance scheduled on the shared AudioContext. */
class Utterance {
  readonly done: Promise<void>;
  #resolve!: () => void;
  #over = false;
  #sources: AudioBufferSourceNode[] = [];
  #startAt = 0;
  #endAt = 0;
  #flushed = false;
  #ticker: ReturnType<typeof setInterval> | null = null;
  #speech: ReturnType<ReturnType<typeof createDeepgramClient>['speakLive']> | null = null;

  private readonly ctx: AudioContext;

  constructor(ctx: AudioContext, text: string, opts: SpeakOptions, source: DeepgramSpeechOptions) {
    this.ctx = ctx;
    this.done = new Promise((r) => (this.#resolve = r));
    const words = splitWords(text);
    const rate = opts.rate ?? 1;
    // Until the stream is flushed, assume ~2.7 words/s so progress doesn't run ahead.
    const estimate = words.length / 2.7 / rate;
    let last = -1;
    const report = (i: number) => {
      for (let k = last + 1; k <= i; k++) opts.onWord?.(k);
      last = Math.max(last, i);
    };

    source
      .token()
      .then((token) => {
        if (this.#over) return;
        const s = createDeepgramClient({ auth: { kind: 'token', token } }).speakLive({ encoding: 'linear16', sampleRate: TTS_RATE, ...(source.voice ? { model: source.voice } : {}) });
        this.#speech = s;
        s.subscribe((e) => {
          if (this.#over) return;
          if (e.type === 'audio') this.#schedule(e.data, rate);
          else if (e.type === 'flushed') this.#flushed = true;
          else if (e.type === 'close' && this.#sources.length === 0) this.#finish();
          else if (e.type === 'error') this.#finish();
        });
        s.speak(text);
        this.#ticker = setInterval(() => {
          if (!this.#startAt || this.ctx.state !== 'running') return;
          const played = this.ctx.currentTime - this.#startAt;
          const total = this.#flushed ? this.#endAt - this.#startAt : Math.max(this.#endAt - this.#startAt, estimate);
          report(wordAtFraction(words, total > 0 ? played / total : 0));
          if (this.#flushed && this.ctx.currentTime >= this.#endAt) {
            report(words.length - 1);
            this.#finish();
          }
        }, 80);
      })
      .catch(() => this.#finish());
  }

  #schedule(bytes: Uint8Array, rate: number) {
    const samples = fromPcm16(bytes);
    if (!samples.length) return;
    const buf = this.ctx.createBuffer(1, samples.length, TTS_RATE);
    buf.copyToChannel(samples, 0);
    const node = this.ctx.createBufferSource();
    node.buffer = buf;
    node.playbackRate.value = rate;
    node.connect(this.ctx.destination);
    const at = Math.max(this.ctx.currentTime + 0.02, this.#endAt);
    if (!this.#startAt) this.#startAt = at;
    node.start(at);
    this.#endAt = at + buf.duration / rate;
    this.#sources.push(node);
  }

  cancel() {
    this.#finish();
  }

  #finish() {
    if (this.#over) return;
    this.#over = true;
    if (this.#ticker) clearInterval(this.#ticker);
    for (const s of this.#sources) {
      try {
        s.stop();
      } catch {
        /* not started */
      }
    }
    this.#speech?.close();
    this.#resolve();
  }
}

/** Float32 [-1, 1] → little-endian 16-bit PCM. */
export function toPcm16(f32: Float32Array): Uint8Array {
  const out = new DataView(new ArrayBuffer(f32.length * 2));
  for (let i = 0; i < f32.length; i++) {
    const v = Math.max(-1, Math.min(1, f32[i]!));
    out.setInt16(i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
  }
  return new Uint8Array(out.buffer);
}

/** Little-endian 16-bit PCM → Float32 [-1, 1]. Ignores a trailing odd byte. */
export function fromPcm16(bytes: Uint8Array): Float32Array<ArrayBuffer> {
  const n = Math.floor(bytes.length / 2);
  const view = new DataView(bytes.buffer, bytes.byteOffset, n * 2);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = view.getInt16(i * 2, true) / 0x8000;
  return out;
}
