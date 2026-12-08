/** REST endpoints: /v1/speak, /v1/listen (prerecorded), /v1/auth/grant, /v1/projects. */
import {
  DeepgramError,
  MAX_TTS_CHARS,
  type DeepgramAuth,
  type SpeakOptions,
  type SpeakResult,
  type TranscribeOptions,
  type TranscribeResult,
} from './types.ts';

export const DEFAULT_BASE_URL = 'https://api.deepgram.com';
export const DEFAULT_TTS_MODEL = 'aura-2-thalia-en';
export const DEFAULT_STT_MODEL = 'nova-3';

export const authHeader = (auth: DeepgramAuth): string =>
  auth.kind === 'key' ? `Token ${auth.key}` : `Bearer ${auth.token}`;

export function query(params: Record<string, string | number | boolean | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, String(v));
  return q.toString();
}

export interface RestContext {
  auth: DeepgramAuth;
  baseUrl: string;
  fetch: typeof fetch;
}

async function failure(res: Response): Promise<DeepgramError> {
  const requestId = res.headers.get('dg-request-id') ?? undefined;
  const body = await res.text().catch(() => '');
  let detail = body.slice(0, 300);
  try {
    const j = JSON.parse(body) as { err_msg?: string; message?: string; err_code?: string };
    detail = [j.err_code, j.err_msg ?? j.message].filter(Boolean).join(': ') || detail;
  } catch {
    /* non-JSON body */
  }
  return new DeepgramError(`Deepgram API error ${res.status}${detail ? `: ${detail}` : ''}`, res.status, requestId);
}

export async function speak(ctx: RestContext, text: string, opts: SpeakOptions = {}): Promise<SpeakResult> {
  if (text.trim() === '') throw new Error('speak: text is empty');
  if (text.length > MAX_TTS_CHARS) throw new Error(`speak: text exceeds ${MAX_TTS_CHARS} characters`);
  const qs = query({
    model: opts.model ?? DEFAULT_TTS_MODEL,
    encoding: opts.encoding,
    sample_rate: opts.sampleRate,
    container: opts.container,
  });
  const res = await ctx.fetch(`${ctx.baseUrl}/v1/speak?${qs}`, {
    method: 'POST',
    headers: { authorization: authHeader(ctx.auth), 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  if (!res.ok) throw await failure(res);
  return {
    audio: new Uint8Array(await res.arrayBuffer()),
    contentType: res.headers.get('content-type') ?? 'application/octet-stream',
    model: res.headers.get('dg-model-name') ?? undefined,
    requestId: res.headers.get('dg-request-id') ?? undefined,
  };
}

type RawListen = {
  metadata?: { request_id?: string; duration?: number };
  results?: { channels?: Array<{ alternatives?: Array<{ transcript?: string; confidence?: number }> }> };
};

export async function transcribe(
  ctx: RestContext,
  audio: Uint8Array,
  opts: TranscribeOptions,
): Promise<TranscribeResult> {
  const qs = query({
    model: opts.model ?? DEFAULT_STT_MODEL,
    smart_format: opts.smartFormat ?? true,
    language: opts.language,
  });
  const res = await ctx.fetch(`${ctx.baseUrl}/v1/listen?${qs}`, {
    method: 'POST',
    headers: { authorization: authHeader(ctx.auth), 'content-type': opts.contentType },
    // Cast: DOM and Node lib typings disagree on Uint8Array's buffer type.
    body: audio as unknown as RequestInit['body'],
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  if (!res.ok) throw await failure(res);
  const json = (await res.json()) as RawListen;
  const alt = json.results?.channels?.[0]?.alternatives?.[0];
  return {
    transcript: alt?.transcript ?? '',
    confidence: alt?.confidence ?? 0,
    duration: json.metadata?.duration ?? 0,
    requestId: json.metadata?.request_id ?? res.headers.get('dg-request-id') ?? undefined,
  };
}

/** Mint a short-lived JWT for the browser. Needs a key with Member permissions or higher. */
export async function grantToken(
  ctx: RestContext,
  opts: { ttlSeconds?: number } = {},
): Promise<{ accessToken: string; expiresIn: number }> {
  if (ctx.auth.kind !== 'key') throw new Error('grantToken: requires API key auth, not a token');
  const res = await ctx.fetch(`${ctx.baseUrl}/v1/auth/grant`, {
    method: 'POST',
    headers: { authorization: authHeader(ctx.auth), 'content-type': 'application/json' },
    body: JSON.stringify(opts.ttlSeconds !== undefined ? { ttl_seconds: opts.ttlSeconds } : {}),
  });
  if (!res.ok) throw await failure(res);
  const json = (await res.json()) as { access_token?: unknown; expires_in?: unknown };
  if (typeof json.access_token !== 'string') throw new DeepgramError('grantToken: response has no access_token', res.status);
  return { accessToken: json.access_token, expiresIn: typeof json.expires_in === 'number' ? json.expires_in : 0 };
}

/** Free call that proves the credential works: lists the projects it can see. */
export async function checkAuth(ctx: RestContext): Promise<{ projects: number }> {
  const res = await ctx.fetch(`${ctx.baseUrl}/v1/projects`, { headers: { authorization: authHeader(ctx.auth) } });
  if (!res.ok) throw await failure(res);
  const json = (await res.json()) as { projects?: unknown[] };
  return { projects: json.projects?.length ?? 0 };
}
