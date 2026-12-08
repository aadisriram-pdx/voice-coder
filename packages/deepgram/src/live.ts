/**
 * Live STT over wss://…/v1/listen.
 *
 * Auth goes in Sec-WebSocket-Protocol (['token', key] or ['bearer', jwt]) because
 * browser WebSockets cannot set headers; Node's global WebSocket is the same API,
 * so this module runs unchanged in both.
 *
 * State: connecting → open → closing → closed  (connecting → closed on failure).
 * Every socket ends with exactly one 'close' event; a pending utterance is
 * flushed as reason 'close' just before it.
 */
import { DEFAULT_STT_MODEL, query } from './rest.ts';
import {
  type CloseInfo,
  type DeepgramAuth,
  type ListenEvent,
  type ListenOptions,
  type ListenState,
  type LiveTranscription,
} from './types.ts';
import { UtteranceAssembler } from './utterance.ts';

export interface LiveContext {
  auth: DeepgramAuth;
  baseUrl: string;
  WebSocket: typeof WebSocket;
}

export const wsSubprotocols = (auth: DeepgramAuth): string[] =>
  auth.kind === 'key' ? ['token', auth.key] : ['bearer', auth.token];

export function listenUrl(baseUrl: string, opts: ListenOptions): string {
  const ws = baseUrl.replace(/^http/, 'ws');
  const interim = opts.interimResults ?? true;
  const qs = query({
    model: opts.model ?? DEFAULT_STT_MODEL,
    encoding: opts.encoding,
    sample_rate: opts.sampleRate,
    channels: opts.channels ?? 1,
    endpointing: opts.endpointingMs === undefined ? 300 : opts.endpointingMs,
    interim_results: interim,
    // UtteranceEnd requires interim results; don't send a param the server will reject.
    utterance_end_ms: interim ? (opts.utteranceEndMs ?? 1000) : undefined,
    vad_events: opts.vadEvents ?? true,
    smart_format: opts.smartFormat ?? true,
    language: opts.language,
  });
  return `${ws}/v1/listen?${qs}`;
}

type Raw = {
  type?: string;
  is_final?: boolean;
  speech_final?: boolean;
  start?: number;
  duration?: number;
  timestamp?: number;
  last_word_end?: number;
  request_id?: string;
  channel?: { alternatives?: Array<{ transcript?: string; confidence?: number }> };
};

export function listen(ctx: LiveContext, opts: ListenOptions): LiveTranscription {
  const listeners = new Set<(e: ListenEvent) => void>();
  const assembler = new UtteranceAssembler();
  const queue: Array<Uint8Array | ArrayBuffer> = [];
  let state: ListenState = 'connecting';
  let wasOpened = false;
  let closeInfo: CloseInfo | undefined;
  const closeWaiters: Array<(info: CloseInfo) => void> = [];

  const emit = (e: ListenEvent) => {
    for (const l of [...listeners]) l(e);
  };

  let resolveOpen!: () => void;
  let rejectOpen!: (err: Error) => void;
  const opened = new Promise<void>((res, rej) => {
    resolveOpen = res;
    rejectOpen = rej;
  });
  opened.catch(() => {}); // callers that never await `opened` must not crash the process

  const ws = new ctx.WebSocket(listenUrl(ctx.baseUrl, opts), wsSubprotocols(ctx.auth));
  ws.binaryType = 'arraybuffer';

  ws.addEventListener('open', () => {
    if (state !== 'connecting') return;
    state = 'open';
    wasOpened = true;
    emit({ type: 'open' });
    resolveOpen();
    for (const chunk of queue.splice(0)) ws.send(chunk);
  });

  ws.addEventListener('message', (ev: MessageEvent) => {
    const data = typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer);
    let msg: Raw;
    try {
      msg = JSON.parse(data) as Raw;
    } catch {
      emit({ type: 'error', message: 'non-JSON message from server' });
      return;
    }
    switch (msg.type) {
      case 'Results': {
        const alt = msg.channel?.alternatives?.[0];
        const t = {
          type: 'transcript' as const,
          text: alt?.transcript ?? '',
          isFinal: msg.is_final === true,
          speechFinal: msg.speech_final === true,
          start: msg.start ?? 0,
          duration: msg.duration ?? 0,
          confidence: alt?.confidence ?? 0,
        };
        emit(t);
        const u = assembler.push(t);
        if (u) emit({ type: 'utterance', ...u });
        break;
      }
      case 'SpeechStarted':
        emit({ type: 'speech_started', timestamp: msg.timestamp ?? 0 });
        break;
      case 'UtteranceEnd': {
        const lastWordEnd = msg.last_word_end ?? -1;
        emit({ type: 'utterance_end', lastWordEnd });
        const u = assembler.push({ type: 'utterance_end', lastWordEnd });
        if (u) emit({ type: 'utterance', ...u });
        break;
      }
      case 'Metadata':
        emit({ type: 'metadata', requestId: msg.request_id, duration: msg.duration ?? 0 });
        break;
      default:
        break; // unknown/forward-compatible message types are ignored
    }
  });

  /** Single terminal transition; safe to call from error, close or a timeout. */
  const finish = (code: number, reason: string) => {
    if (state === 'closed') return;
    const wasConnecting = state === 'connecting';
    state = 'closed';
    queue.length = 0;
    const u = assembler.flush();
    if (u) emit({ type: 'utterance', ...u });
    closeInfo = { code, reason };
    emit({ type: 'close', ...closeInfo });
    if (wasConnecting) {
      rejectOpen(new Error(`Deepgram listen: socket closed before open (code ${code}${reason ? `, ${reason}` : ''}). Check the key/token and query params.`));
    }
    for (const w of closeWaiters.splice(0)) w(closeInfo);
  };

  ws.addEventListener('error', () => {
    if (state === 'closed') return; // late errors from tearing down a failed socket
    // No detail is exposed here (browser or Node). A failed handshake in Node's
    // WebSocket fires 'error' without a following 'close', so end it ourselves.
    const connecting = state === 'connecting' || (state === 'closing' && !wasOpened);
    emit({ type: 'error', message: connecting ? 'connection failed (handshake rejected or unreachable)' : 'socket error' });
    if (connecting) {
      finish(1006, 'connection failed');
      try {
        ws.close();
      } catch {
        /* already failed */
      }
    }
  });

  ws.addEventListener('close', (ev) => {
    const { code, reason } = ev as unknown as { code: number; reason: string }; // CloseEvent isn't a Node global type
    finish(code, reason);
  });

  const sendControl = (type: 'CloseStream' | 'Finalize' | 'KeepAlive') => {
    if (state === 'open') ws.send(JSON.stringify({ type }));
  };

  return {
    get state() {
      return state;
    },
    opened,
    send(audio) {
      if (state === 'connecting') queue.push(audio);
      else if (state === 'open') ws.send(audio);
      // closing/closed: dropped — the server has been told no more audio is coming.
    },
    finalize() {
      sendControl('Finalize');
    },
    close(timeoutMs = 5000) {
      if (closeInfo) return Promise.resolve(closeInfo);
      const done = new Promise<CloseInfo>((res) => closeWaiters.push(res));
      if (state === 'open') {
        sendControl('CloseStream');
        state = 'closing';
        const timer = setTimeout(() => {
          if (state === 'closed') return;
          ws.close(1000, 'client timeout waiting for server close');
          // Don't depend on the server answering our close frame either.
          setTimeout(() => finish(1000, 'client timeout waiting for server close'), 1000);
        }, timeoutMs);
        void done.then(() => clearTimeout(timer));
      } else if (state === 'connecting') {
        state = 'closing';
        ws.close(1000);
      }
      return done;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
