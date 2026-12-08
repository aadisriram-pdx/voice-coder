import { listen } from './live.ts';
import { speakLive, type LiveSpeech, type SpeakLiveOptions } from './speak-live.ts';
import { checkAuth, DEFAULT_BASE_URL, grantToken, speak, transcribe, type RestContext } from './rest.ts';
import type {
  DeepgramClientOptions,
  ListenOptions,
  LiveTranscription,
  SpeakOptions,
  SpeakResult,
  TranscribeOptions,
  TranscribeResult,
} from './types.ts';

export interface DeepgramClient {
  speak(text: string, opts?: SpeakOptions): Promise<SpeakResult>;
  transcribe(audio: Uint8Array, opts: TranscribeOptions): Promise<TranscribeResult>;
  listen(opts: ListenOptions): LiveTranscription;
  /** Streaming TTS over WebSocket (works in browsers with a token; no CORS). */
  speakLive(opts?: SpeakLiveOptions): LiveSpeech;
  grantToken(opts?: { ttlSeconds?: number }): Promise<{ accessToken: string; expiresIn: number }>;
  checkAuth(): Promise<{ projects: number }>;
}

export function createDeepgramClient(options: DeepgramClientOptions): DeepgramClient {
  const auth = options.auth;
  if ((auth.kind === 'key' && !auth.key) || (auth.kind === 'token' && !auth.token)) {
    throw new Error('createDeepgramClient: credential is empty');
  }
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const rest: RestContext = { auth, baseUrl, fetch: options.fetch ?? fetch };
  const WS = options.WebSocket ?? globalThis.WebSocket;
  return {
    speak: (text, opts) => speak(rest, text, opts),
    transcribe: (audio, opts) => transcribe(rest, audio, opts),
    listen: (opts) => listen({ auth, baseUrl, WebSocket: WS }, opts),
    speakLive: (opts) => speakLive({ auth, baseUrl, WebSocket: WS }, opts),
    grantToken: (opts) => grantToken(rest, opts),
    checkAuth: () => checkAuth(rest),
  };
}

export * from './types.ts';
export { DEFAULT_BASE_URL, DEFAULT_STT_MODEL, DEFAULT_TTS_MODEL } from './rest.ts';
export { listenUrl, wsSubprotocols } from './live.ts';
export { speakUrl, type LiveSpeech, type SpeakLiveEvent, type SpeakLiveOptions } from './speak-live.ts';
export { UtteranceAssembler, type AssemblerInput, type Utterance } from './utterance.ts';
export {
  resolveDeepgramKey,
  requireDeepgramKey,
  DeepgramKeyNotFoundError,
  DeepgramSettingsError,
  DEEPGRAM_KEY_NAME,
  DEEPGRAM_KEY_NAMES,
  type DeepgramKeyName,
  type DeepgramKeySource,
  type ResolvedDeepgramKey,
  type ResolveDeepgramKeyOptions,
} from './config/api-key.ts';
