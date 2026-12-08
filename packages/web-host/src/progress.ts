/**
 * Spoken progress updates while the agent works, written by the client-side
 * model (CLIENT_MODEL, Sonnet 5.5 at medium effort by default) from the request and what the agent did since
 * the last update. The client asks a little before an update is due and falls
 * back to its built-in summary when this is late or fails.
 *
 *   POST /api/progress  body: ProgressRequest  ->  { text }
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { capVoice, toSpeakable, type ModelClient } from '@voice-coder/coding-agent';
import type { ProgressRequest } from '@voice-coder/middleware';
import { json, readBody } from './http.ts';

export type ProgressWriterFn = (req: ProgressRequest, signal?: AbortSignal) => Promise<string>;

export const PROGRESS_SYSTEM = `You give a short spoken progress update for a voice coding assistant that is working on the user's request. The user is listening, not reading (they may be driving).
From the assistant's recent steps and notes, say in ONE sentence of at most 20 words what is relevant to the user: what was found, decided, built or fixed so far, or what is happening now and why.
Speak as the assistant ("I"). Prefer findings and decisions over tool names; never list files one by one.
No code, commands, flags, file paths, URLs or symbols. File names only as plain words ("the player list"). Don't repeat earlier updates. Don't ask questions or promise times.
Output only the sentence.`;

export function progressUserMessage(req: ProgressRequest): string {
  const said = req.said.length ? `\nAlready said: ${req.said.slice(-3).join(' | ')}` : '';
  return `Request: ${req.prompt.slice(0, 1000)}\nWorking for ${req.elapsedS} seconds.${said}\nRecent steps:\n${req.recent.slice(-15).map((l) => `- ${l.slice(0, 400)}`).join('\n')}`;
}

export function createProgressWriter(model: ModelClient, opts: { timeoutMs?: number } = {}): ProgressWriterFn {
  return async (req, signal) => {
    const timeout = AbortSignal.timeout(opts.timeoutMs ?? 8000);
    const res = await model.complete({
      system: PROGRESS_SYSTEM,
      messages: [{ role: 'user', content: [{ type: 'text', text: progressUserMessage(req) }] }],
      tools: [],
      maxTokens: 768, // room for medium-effort thinking; the sentence is capped below
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const text = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join(' ');
    return capVoice(toSpeakable(text.trim().replace(/^["'“]+|["'”]+$/g, '')), 24);
  };
}

export function isProgressRequest(b: unknown): b is ProgressRequest {
  const o = b as Record<string, unknown> | null;
  return (
    !!o &&
    typeof o.prompt === 'string' &&
    Array.isArray(o.recent) &&
    o.recent.length > 0 &&
    o.recent.length <= 100 &&
    o.recent.every((l) => typeof l === 'string') &&
    Array.isArray(o.said) &&
    o.said.every((l) => typeof l === 'string') &&
    typeof o.elapsedS === 'number'
  );
}

/** POST /api/progress handler. 400 on a malformed request, 502 if the model fails. */
export async function handleProgress(req: IncomingMessage, res: ServerResponse, write: ProgressWriterFn): Promise<void> {
  let body: unknown;
  try {
    body = JSON.parse(await readBody(req, 64_000));
  } catch {
    return json(res, 400, { error: 'Bad JSON.' });
  }
  if (!isProgressRequest(body)) return json(res, 400, { error: 'Expected a ProgressRequest.' });
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  try {
    const text = await write(body, abort.signal);
    if (!text) return json(res, 502, { error: 'Empty update.' });
    json(res, 200, { text });
  } catch {
    if (!res.headersSent) json(res, 502, { error: 'Progress model failed.' });
  }
}
