/**
 * Streaming TTS over wss://…/v1/speak. Runs in the browser with a short-lived
 * token (['bearer', jwt] subprotocol) and in Node with a key; WebSockets are
 * not subject to CORS, so the browser talks to Deepgram directly.
 *
 *   speak(text) -> {type:'Speak', text} + {type:'Flush'}
 *   server      -> binary audio chunks … then {type:'Flushed'}
 *   clear()     -> {type:'Clear'}  (drop queued audio, e.g. barge-in)
 *   close()     -> {type:'Close'} then the socket closes
 *
 * Events: open, audio(Uint8Array), flushed, warning, error, close (exactly once).
 */
import { wsSubprotocols } from './live.ts';
import { DEFAULT_TTS_MODEL, query } from './rest.ts';
import type { DeepgramAuth } from './types.ts';

export interface SpeakLiveOptions {
  model?: string;
  /** Raw PCM is what a browser can schedule as it arrives. */
  encoding?: 'linear16' | 'mulaw' | 'alaw';
  sampleRate?: number;
}

export type SpeakLiveEvent =
  | { type: 'open' }
  | { type: 'audio'; data: Uint8Array }
  | { type: 'flushed' }
  | { type: 'warning'; message: string }
  | { type: 'error'; message: string }
  | { type: 'close'; code: number; reason: string };

export interface LiveSpeech {
  readonly opened: Promise<void>;
  /** Queue text and flush it (audio for it follows, then 'flushed'). */
  speak(text: string): void;
  /** Drop audio not yet sent. */
  clear(): void;
  close(): void;
  subscribe(listener: (e: SpeakLiveEvent) => void): () => void;
}

export interface SpeakLiveContext {
  auth: DeepgramAuth;
  baseUrl: string;
  WebSocket: typeof WebSocket;
}

export function speakUrl(baseUrl: string, opts: SpeakLiveOptions = {}): string {
  const qs = query({ model: opts.model ?? DEFAULT_TTS_MODEL, encoding: opts.encoding ?? 'linear16', sample_rate: opts.sampleRate ?? 24000 });
  return `${baseUrl.replace(/^http/, 'ws')}/v1/speak?${qs}`;
}

export function speakLive(ctx: SpeakLiveContext, opts: SpeakLiveOptions = {}): LiveSpeech {
  const listeners = new Set<(e: SpeakLiveEvent) => void>();
  const queue: string[] = [];
  let closed = false;
  const emit = (e: SpeakLiveEvent) => {
    for (const l of [...listeners]) l(e);
  };
  let resolveOpen!: () => void;
  let rejectOpen!: (e: Error) => void;
  const opened = new Promise<void>((res, rej) => {
    resolveOpen = res;
    rejectOpen = rej;
  });
  opened.catch(() => {});

  const ws = new ctx.WebSocket(speakUrl(ctx.baseUrl, opts), wsSubprotocols(ctx.auth));
  ws.binaryType = 'arraybuffer';
  const send = (msg: object) => {
    const s = JSON.stringify(msg);
    if (ws.readyState === 1) ws.send(s);
    else if (ws.readyState === 0) queue.push(s);
  };
  const finish = (code: number, reason: string) => {
    if (closed) return;
    closed = true;
    rejectOpen(new Error(`Deepgram speak: socket closed before open (code ${code}${reason ? `, ${reason}` : ''}).`));
    emit({ type: 'close', code, reason });
  };

  ws.onopen = () => {
    for (const s of queue.splice(0)) ws.send(s);
    resolveOpen();
    emit({ type: 'open' });
  };
  ws.onmessage = (e: MessageEvent) => {
    if (typeof e.data !== 'string') {
      emit({ type: 'audio', data: new Uint8Array(e.data as ArrayBuffer) });
      return;
    }
    let m: { type?: string; description?: string; err_msg?: string };
    try {
      m = JSON.parse(e.data) as typeof m;
    } catch {
      return;
    }
    if (m.type === 'Flushed') emit({ type: 'flushed' });
    else if (m.type === 'Warning') emit({ type: 'warning', message: m.description ?? 'warning' });
    else if (m.type === 'Error') emit({ type: 'error', message: m.description ?? m.err_msg ?? 'error' });
  };
  ws.onerror = () => {
    // Node's WebSocket may not fire close after a rejected handshake.
    if (ws.readyState !== 1) setTimeout(() => finish(1006, 'connection failed'), 0);
  };
  ws.onclose = (e: { code: number; reason: string }) => finish(e.code, e.reason);

  return {
    opened,
    speak(text) {
      if (closed || !text.trim()) return;
      send({ type: 'Speak', text });
      send({ type: 'Flush' });
    },
    clear() {
      if (!closed) send({ type: 'Clear' });
    },
    close() {
      if (closed) return;
      if (ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'Close' }));
        setTimeout(() => ws.readyState < 2 && ws.close(), 500);
      } else ws.close();
    },
    subscribe(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
}
