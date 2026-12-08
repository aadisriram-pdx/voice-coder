/**
 * Recap summaries for the middleware's RecapBook, written by a fast model
 * (Haiku by default, same Anthropic key). Called off the critical path: the
 * client prefetches after every turn and on each recap step, and speaks a
 * deterministic recap whenever a summary isn't ready, so latency here never
 * reaches the user. Output is forced speakable and capped in code.
 *
 *   POST /api/recap  body: RecapRequest  ->  { text }
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { capVoice, toSpeakable, type ModelClient } from '@voice-coder/coding-agent';
import type { RecapRequest, TurnRecord } from '@voice-coder/middleware';
import { json } from './deepgram.ts';

export type RecapSummarizerFn = (req: RecapRequest, signal?: AbortSignal) => Promise<string>;

export const RECAP_SYSTEM = `You recap a voice coding session for someone who is listening, not reading (they may be driving).
Write plain spoken English. No code, commands, file paths with slashes, URLs, markdown, lists or symbols.
Say what the user asked for and what happened, in order. Be specific, never vague.
Output only the recap text.`;

const MAX_TURN_CHARS = 1200;

export function recapUserMessage(req: RecapRequest): string {
  const fmt = (t: TurnRecord, i: number) =>
    `Turn ${i + 1}\nUser asked: ${clip(t.prompt)}\nStatus: ${t.status}\nAssistant said: ${clip(t.voice)}`;
  if (req.kind === 'window') {
    return `Recap these ${req.turns.length} most recent turns in at most 4 short sentences, one per turn after a short opener.\n\n${req.turns.map(fmt).join('\n\n')}`;
  }
  return `Recap this one earlier turn in at most 2 short sentences. Start with "Before that,". End with: "Say recap to go further back, or done."\n\n${fmt(req.turn, 0)}`;
}

export function createRecapSummarizer(model: ModelClient, opts: { timeoutMs?: number } = {}): RecapSummarizerFn {
  return async (req, signal) => {
    const timeout = AbortSignal.timeout(opts.timeoutMs ?? 15_000);
    const res = await model.complete({
      system: RECAP_SYSTEM,
      messages: [{ role: 'user', content: [{ type: 'text', text: recapUserMessage(req) }] }],
      tools: [],
      maxTokens: 300,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const text = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join(' ');
    return capVoice(toSpeakable(text), req.kind === 'window' ? 70 : 45);
  };
}

/** POST /api/recap handler. 400 on a malformed request, 502 if the model fails. */
export async function handleRecap(req: IncomingMessage, res: ServerResponse, summarize: RecapSummarizerFn): Promise<void> {
  let body: unknown;
  try {
    body = JSON.parse(await readBody(req, 64_000));
  } catch {
    return json(res, 400, { error: 'Bad JSON.' });
  }
  if (!isRecapRequest(body)) return json(res, 400, { error: 'Expected a RecapRequest.' });
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  try {
    const text = await summarize(body, abort.signal);
    if (!text) return json(res, 502, { error: 'Empty recap.' });
    json(res, 200, { text });
  } catch {
    if (!res.headersSent) json(res, 502, { error: 'Recap model failed.' });
  }
}

function isTurn(t: unknown): t is TurnRecord {
  const o = t as Record<string, unknown> | null;
  return !!o && typeof o.turnId === 'string' && typeof o.prompt === 'string' && typeof o.voice === 'string' && typeof o.status === 'string';
}

export function isRecapRequest(b: unknown): b is RecapRequest {
  const o = b as Record<string, unknown> | null;
  if (!o) return false;
  if (o.kind === 'window') return Array.isArray(o.turns) && o.turns.length > 0 && o.turns.length <= 10 && o.turns.every(isTurn);
  if (o.kind === 'turn') return isTurn(o.turn) && Number.isInteger(o.stepsBack);
  return false;
}

function clip(s: string): string {
  return s.length > MAX_TURN_CHARS ? `${s.slice(0, MAX_TURN_CHARS)}…` : s;
}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
