/**
 * Deepgram proxy. The browser never sees the API key:
 *   - STT: the browser streams mic audio (WebM/Opus or MP4 chunks) over
 *     /api/stt; we relay it to Deepgram's live endpoint and relay its JSON
 *     results back unchanged. Endpointing and utterance-end detection happen
 *     at Deepgram (see LISTEN_PARAMS).
 *   - TTS: POST /api/tts {text} → Deepgram /v1/speak → audio/mpeg streamed back.
 * Base URLs are injectable so tests run against a fake Deepgram.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import WebSocket from 'ws';

export interface DeepgramOptions {
  apiKey: string;
  httpBase?: string;
  wsBase?: string;
  ttsModel?: string;
  sttModel?: string;
}

export const MAX_TTS_CHARS = 2000;

export function listenParams(model = 'nova-3'): URLSearchParams {
  return new URLSearchParams({
    model,
    smart_format: 'true',
    interim_results: 'true',
    // ms of silence that finalises a phrase (speech_final)
    endpointing: '300',
    // ms of no words that ends the utterance (UtteranceEnd message)
    utterance_end_ms: '1000',
    vad_events: 'true',
  });
}

/** Relays one client STT socket to a fresh Deepgram live socket. */
export function relayStt(client: WebSocket, opts: DeepgramOptions): void {
  const base = opts.wsBase ?? 'wss://api.deepgram.com';
  const upstream = new WebSocket(`${base}/v1/listen?${listenParams(opts.sttModel)}`, {
    headers: { Authorization: `Token ${opts.apiKey}` },
  });
  const queue: Array<Buffer | string> = [];
  let closed = false;

  const closeBoth = (code = 1000, reason = '') => {
    if (closed) return;
    closed = true;
    if (client.readyState === WebSocket.OPEN) client.close(code, reason);
    if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) upstream.terminate();
  };

  client.on('message', (data, isBinary) => {
    const payload = isBinary ? (data as Buffer) : data.toString();
    if (upstream.readyState === WebSocket.OPEN) upstream.send(payload);
    else queue.push(payload);
  });
  upstream.on('open', () => {
    for (const p of queue.splice(0)) upstream.send(p);
  });
  upstream.on('message', (data, isBinary) => {
    if (!isBinary && client.readyState === WebSocket.OPEN) client.send(data.toString());
  });
  upstream.on('unexpected-response', (_req, res) => {
    closeBoth(1011, `Deepgram refused the connection (${res.statusCode}).`);
  });
  upstream.on('error', () => closeBoth(1011, 'Speech service error.'));
  upstream.on('close', () => closeBoth(1000));
  client.on('close', () => closeBoth());
  client.on('error', () => closeBoth());
}

/** POST /api/tts handler. Body: {"text": "..."}; streams audio/mpeg. */
export async function handleTts(req: IncomingMessage, res: ServerResponse, opts: DeepgramOptions): Promise<void> {
  let text: string;
  try {
    const body = JSON.parse(await readBody(req, 16_384)) as { text?: unknown };
    if (typeof body.text !== 'string' || !body.text.trim()) throw new Error('text is required');
    text = body.text.trim().slice(0, MAX_TTS_CHARS);
  } catch (err) {
    return json(res, 400, { error: err instanceof Error ? err.message : 'Bad request' });
  }
  const base = opts.httpBase ?? 'https://api.deepgram.com';
  const url = `${base}/v1/speak?${new URLSearchParams({ model: opts.ttsModel ?? 'aura-2-thalia-en', encoding: 'mp3' })}`;
  let upstream: Response;
  try {
    upstream = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Token ${opts.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
  } catch {
    return json(res, 502, { error: 'Speech service unreachable.' });
  }
  if (!upstream.ok || !upstream.body) {
    // Never echo upstream bodies: they can contain request details.
    return json(res, 502, { error: `Speech service error (${upstream.status}).` });
  }
  res.writeHead(200, { 'Content-Type': upstream.headers.get('content-type') ?? 'audio/mpeg', 'Cache-Control': 'no-store' });
  Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream).pipe(res);
}

export function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('Body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
