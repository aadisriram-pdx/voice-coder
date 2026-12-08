/**
 * Public shapes for the Deepgram client. Provider wire formats stay inside
 * rest.ts / live.ts; callers only see these.
 */

/** Long-lived API key (server side) or a short-lived JWT from grantToken() (browser side). */
export type DeepgramAuth = { kind: 'key'; key: string } | { kind: 'token'; token: string };

export interface DeepgramClientOptions {
  auth: DeepgramAuth;
  /** HTTP base. The WebSocket base is derived from it (http→ws, https→wss). */
  baseUrl?: string;
  /** Injected for tests. */
  fetch?: typeof fetch;
  /** Injected for tests or non-Node runtimes. */
  WebSocket?: typeof WebSocket;
}

export class DeepgramError extends Error {
  override name = 'DeepgramError';
  readonly status: number;
  readonly requestId: string | undefined;
  constructor(message: string, status: number, requestId?: string) {
    super(message);
    this.status = status;
    this.requestId = requestId;
  }
}

// ---------------------------------------------------------------- TTS

export type TtsEncoding = 'linear16' | 'mulaw' | 'alaw' | 'mp3' | 'opus' | 'flac' | 'aac';

export interface SpeakOptions {
  /** Default aura-2-thalia-en. */
  model?: string;
  encoding?: TtsEncoding;
  sampleRate?: number;
  /** linear16: 'wav' (default) or 'none' for raw PCM. */
  container?: 'wav' | 'none' | 'ogg';
  signal?: AbortSignal;
}

export interface SpeakResult {
  audio: Uint8Array;
  contentType: string;
  model: string | undefined;
  requestId: string | undefined;
}

export const MAX_TTS_CHARS = 2000;

// ---------------------------------------------------------------- STT (prerecorded)

export interface TranscribeOptions {
  /** MIME type of the audio, e.g. audio/wav, audio/mpeg. */
  contentType: string;
  /** Default nova-3. */
  model?: string;
  smartFormat?: boolean;
  language?: string;
  signal?: AbortSignal;
}

export interface TranscribeResult {
  transcript: string;
  confidence: number;
  /** Audio duration in seconds. */
  duration: number;
  requestId: string | undefined;
}

// ---------------------------------------------------------------- STT (live)

export interface ListenOptions {
  /** Default nova-3. */
  model?: string;
  encoding: 'linear16' | 'mulaw' | 'alaw' | 'opus' | 'flac';
  sampleRate: number;
  channels?: number;
  /** Silence (ms) that ends a phrase → speech_final. false disables. Default 300. */
  endpointingMs?: number | false;
  /** Word-gap (ms) that emits UtteranceEnd; 1000–5000, needs interim results. Default 1000. */
  utteranceEndMs?: number;
  /** Default true (required by utteranceEndMs). */
  interimResults?: boolean;
  /** SpeechStarted events. Default true. */
  vadEvents?: boolean;
  smartFormat?: boolean;
  language?: string;
}

export type ListenState = 'connecting' | 'open' | 'closing' | 'closed';

export type ListenEvent =
  | { type: 'open' }
  | { type: 'transcript'; text: string; isFinal: boolean; speechFinal: boolean; start: number; duration: number; confidence: number }
  | { type: 'speech_started'; timestamp: number }
  | { type: 'utterance_end'; lastWordEnd: number }
  /** Assembled from final transcripts; see UtteranceAssembler. */
  | { type: 'utterance'; text: string; reason: 'speech_final' | 'utterance_end' | 'close' }
  | { type: 'metadata'; requestId: string | undefined; duration: number }
  | { type: 'error'; message: string }
  | { type: 'close'; code: number; reason: string };

export interface CloseInfo {
  code: number;
  reason: string;
}

export interface LiveTranscription {
  readonly state: ListenState;
  /** Resolves on open; rejects if the socket closes first (bad auth, bad params). */
  readonly opened: Promise<void>;
  /** Audio sent before open is queued and flushed on open. */
  send(audio: Uint8Array | ArrayBuffer): void;
  /** Flush buffered audio into final results now (e.g. push-to-talk release). */
  finalize(): void;
  /** CloseStream → server flushes finals + Metadata → socket closes. */
  close(timeoutMs?: number): Promise<CloseInfo>;
  subscribe(listener: (event: ListenEvent) => void): () => void;
}
