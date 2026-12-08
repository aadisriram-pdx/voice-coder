/**
 * The instant acknowledgement when work starts, written by the client-side
 * model (CLIENT_MODEL, Sonnet 5.5 at medium effort by default): one short spoken sentence saying we're starting on what
 * the user asked, in our words — "On it, starting your weather app now." The
 * client waits only briefly for it and otherwise says its built-in version.
 *
 *   POST /api/ack  body: { prompt }  ->  { text }
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { capVoice, toSpeakable, type ModelClient } from '@voice-coder/coding-agent';
import { json, readBody } from './http.ts';

export type AckWriterFn = (prompt: string, signal?: AbortSignal) => Promise<string>;

export const ACK_SYSTEM = `You speak the instant acknowledgement of a voice coding assistant, said the moment the user finishes a request and before any work starts. The user is listening, not reading.
Reply with ONE short spoken sentence, at most 12 words, saying you're starting on what they asked.
Name what they want in your own words, never by repeating their phrasing: say "your weather app", not "I want to build a weather app". Speak to the user as "you".
No code, commands, file paths, URLs, questions, promises about the result, or filler like "Great idea".
Examples:
- "I want to build a weather app" -> "On it, starting your weather app now."
- "the checkout tests keep failing, can you look" -> "Okay, digging into the failing checkout tests."
- "add dark mode to settings" -> "Sure, adding dark mode to the settings page."
Output only the sentence.`;

const MAX_PROMPT_CHARS = 1500;

export function createAckWriter(model: ModelClient, opts: { timeoutMs?: number } = {}): AckWriterFn {
  return async (prompt, signal) => {
    const timeout = AbortSignal.timeout(opts.timeoutMs ?? 6000);
    const res = await model.complete({
      system: ACK_SYSTEM,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt.slice(0, MAX_PROMPT_CHARS) }] }],
      tools: [],
      maxTokens: 512, // room for medium-effort thinking; the sentence is capped below
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const text = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join(' ');
    return capVoice(toSpeakable(text.trim().replace(/^["'“]+|["'”]+$/g, '')), 16);
  };
}

/** POST /api/ack handler. 400 on a malformed request, 502 if the model fails. */
export async function handleAck(req: IncomingMessage, res: ServerResponse, write: AckWriterFn): Promise<void> {
  let body: unknown;
  try {
    body = JSON.parse(await readBody(req, 16_000));
  } catch {
    return json(res, 400, { error: 'Bad JSON.' });
  }
  const prompt = (body as { prompt?: unknown } | null)?.prompt;
  if (typeof prompt !== 'string' || !prompt.trim()) return json(res, 400, { error: 'Expected { prompt }.' });
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  try {
    const text = await write(prompt, abort.signal);
    if (!text) return json(res, 502, { error: 'Empty acknowledgement.' });
    json(res, 200, { text });
  } catch {
    if (!res.headersSent) json(res, 502, { error: 'Acknowledgement model failed.' });
  }
}
