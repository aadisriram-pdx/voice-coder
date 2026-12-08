/**
 * Structured questions. When the model needs a decision with discrete choices
 * it adds an <ask_user> section (JSON) next to its dual response:
 *
 *   <ask_user>
 *   {"question": "Which store?", "options": [
 *     {"label": "Postgres", "description": "Matches prod", "recommended": true},
 *     {"label": "SQLite"}
 *   ]}
 *   </ask_user>
 *
 * The agent only parses and validates it into TurnResult.question. Reading it
 * aloud, bookmarking and confirming belong to the middleware's ask-flow, which
 * sends the answer back as a normal prompt built with formatAnswer().
 */

export const ASK_TAG = 'ask_user';
export const MIN_OPTIONS = 2;
/** Read aloud one at a time, so few: more than this are trimmed (the recommended one is kept). */
export const MAX_OPTIONS = 3;
export const ANSWER_PREFIX = '[Answer to your question]';

export interface QuestionOption {
  /** A few words; read aloud verbatim, so plain text only. */
  label: string;
  /** Optional one-line detail, for the screen and an optional "more" in voice. */
  description?: string;
  recommended: boolean;
}

export interface AgentQuestion {
  question: string;
  /** MIN_OPTIONS..MAX_OPTIONS options; at most one is recommended. */
  options: QuestionOption[];
}

export type QuestionAnswer = { kind: 'option'; index: number } | { kind: 'other'; text: string };

export type ParsedQuestion =
  | { kind: 'none' }
  | { kind: 'ok'; question: AgentQuestion }
  | { kind: 'invalid'; reason: string };

/** Body of the first <ask_user> section, or null. Unclosed sections take the remainder. */
export function extractAskSection(raw: string): string | null {
  const openTag = `<${ASK_TAG}>`;
  const open = raw.indexOf(openTag);
  if (open === -1) return null;
  const start = open + openTag.length;
  const close = raw.indexOf(`</${ASK_TAG}>`, start);
  return (close === -1 ? raw.slice(start) : raw.slice(start, close)).trim();
}

/** Removes every <ask_user> section (including unclosed trailing ones). */
export function stripAskSections(raw: string): string {
  return raw.replace(new RegExp(`<${ASK_TAG}>[\\s\\S]*?(</${ASK_TAG}>|$)`, 'g'), '');
}

export function parseQuestion(raw: string): ParsedQuestion {
  const body = extractAskSection(raw);
  if (body === null) return { kind: 'none' };
  let data: unknown;
  try {
    // Tolerate a ```json fence around the payload.
    data = JSON.parse(body.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
  } catch {
    return { kind: 'invalid', reason: 'ask_user body is not valid JSON' };
  }
  return validateQuestion(data);
}

export function validateQuestion(data: unknown): ParsedQuestion {
  if (!isRecord(data)) return { kind: 'invalid', reason: 'ask_user must be a JSON object' };
  const question = plain(data.question);
  if (!question) return { kind: 'invalid', reason: 'question must be a non-empty string' };
  if (!Array.isArray(data.options)) return { kind: 'invalid', reason: 'options must be an array' };
  if (data.options.length < MIN_OPTIONS) {
    return { kind: 'invalid', reason: `options must have ${MIN_OPTIONS} to ${MAX_OPTIONS} entries` };
  }

  const options: QuestionOption[] = [];
  const seen = new Set<string>();
  let recommendedTaken = false;
  for (const [i, raw] of data.options.entries()) {
    const opt = typeof raw === 'string' ? { label: raw } : raw;
    if (!isRecord(opt)) return { kind: 'invalid', reason: `option ${i + 1} must be an object or string` };
    const label = plain(opt.label);
    if (!label) return { kind: 'invalid', reason: `option ${i + 1} has no label` };
    const key = label.toLowerCase();
    if (seen.has(key)) return { kind: 'invalid', reason: `duplicate option label "${label}"` };
    seen.add(key);
    const description = plain(opt.description);
    // More than one "recommended" is a model slip, not worth dropping the question: keep the first.
    const recommended = opt.recommended === true && !recommendedTaken;
    if (recommended) recommendedTaken = true;
    options.push({ label, ...(description ? { description } : {}), recommended });
  }
  return { kind: 'ok', question: { question, options: trimOptions(options) } };
}

/** At most MAX_OPTIONS, in their original order, always keeping the recommended one. */
function trimOptions(options: QuestionOption[]): QuestionOption[] {
  if (options.length <= MAX_OPTIONS) return options;
  const rec = options.find((o) => o.recommended);
  const keep = new Set(options.filter((o) => o !== rec).slice(0, rec ? MAX_OPTIONS - 1 : MAX_OPTIONS));
  if (rec) keep.add(rec);
  return options.filter((o) => keep.has(o));
}

/** The prompt text the middleware sends back once the user has answered. */
export function formatAnswer(q: AgentQuestion, answer: QuestionAnswer): string {
  if (answer.kind === 'other') {
    const text = answer.text.trim();
    if (!text) throw new Error('free-form answer must not be empty');
    return `${ANSWER_PREFIX} "${q.question}" -> none of the options. The user said: ${text}`;
  }
  const opt = q.options[answer.index];
  if (!opt) throw new RangeError(`option index ${answer.index} out of range (0..${q.options.length - 1})`);
  return `${ANSWER_PREFIX} "${q.question}" -> option ${answer.index + 1}: ${opt.label}`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Trimmed single-line string, or '' for anything else. */
function plain(v: unknown): string {
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
}
