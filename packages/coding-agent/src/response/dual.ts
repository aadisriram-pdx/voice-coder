/**
 * Dual-channel response handling. The model ends a turn with:
 *   <text_response>...</text_response>
 *   <voice_response>...</voice_response>
 * The voice channel is always passed through toSpeakable(), so "no code in
 * voice" is guaranteed by this module, not by model obedience.
 */

export interface DualResponse {
  /** Full, markdown-friendly response for the screen / later review. */
  text: string;
  /** Short, plain, code-free response safe to hand to TTS. */
  voice: string;
}

export interface ParsedFinal {
  text: string;
  /** null when the model omitted the voice section (caller decides the fallback). */
  voice: string | null;
}

import { stripAskSections } from './question.ts';

const TEXT_TAG = 'text_response';
const VOICE_TAG = 'voice_response';

function extract(raw: string, tag: string): string | null {
  const open = raw.indexOf(`<${tag}>`);
  if (open === -1) return null;
  const start = open + tag.length + 2;
  const close = raw.indexOf(`</${tag}>`, start);
  // Unclosed tag (e.g. max_tokens cut-off): take the remainder.
  return (close === -1 ? raw.slice(start) : raw.slice(start, close)).trim();
}

function removeSection(raw: string, tag: string): string {
  const open = raw.indexOf(`<${tag}>`);
  if (open === -1) return raw;
  const closeTag = `</${tag}>`;
  const close = raw.indexOf(closeTag, open);
  return close === -1 ? raw.slice(0, open) : raw.slice(0, open) + raw.slice(close + closeTag.length);
}

export function parseFinalMessage(raw: string): ParsedFinal {
  const tagged = extract(raw, TEXT_TAG);
  // <ask_user> is a separate channel (see question.ts); it never leaks into text or voice.
  const text = stripAskSections(tagged ?? removeSection(raw, VOICE_TAG)).trim();
  const voiceRaw = extract(raw, VOICE_TAG);
  const voice = voiceRaw === null ? null : capVoice(toSpeakable(voiceRaw));
  return { text, voice: voice && voice.length > 0 ? voice : null };
}

/** Strip everything a TTS engine shouldn't read aloud. Idempotent. */
export function toSpeakable(input: string): string {
  let s = stripAskSections(input);
  s = s.replace(/```[\s\S]*?(```|$)/g, ' '); // fenced code (incl. unterminated)
  s = s.replace(/<\/?(text_response|voice_response)>/g, ' ');
  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, ' '); // images
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1'); // links -> label
  s = s.replace(/https?:\/\/\S+/g, 'a link');
  s = s.replace(/`([^`\n]*)`/g, '$1'); // inline code -> bare words
  s = s.replace(/`/g, '');

  const sentences: string[] = [];
  for (let line of s.split('\n')) {
    line = line.trim();
    if (!line) continue;
    if (/^\|.*\|$/.test(line) || /^[-=*_]{3,}$/.test(line)) continue; // tables, rules
    if (/^( {4}|\t)/.test(line)) continue;
    line = line
      .replace(/^#{1,6}\s+/, '')
      .replace(/^>\s?/, '')
      .replace(/^[-*+•]\s+/, '')
      .replace(/^\d+[.)]\s+/, '');
    line = line.replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1').replace(/\*(\S(?:.*?\S)?)\*/g, '$1');
    line = line.replace(/[*#|<>{}~^]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!line) continue;
    // Each former line/bullet becomes its own sentence so TTS pauses naturally.
    sentences.push(/[.!?:;,]$/.test(line) ? line : `${line}.`);
  }
  return sentences.join(' ').replace(/\s+([.!?,;:])/g, '$1').trim();
}

export const DEFAULT_VOICE_FALLBACK = 'Done. The details are in the app.';

/** Deterministic last resort: first few sentences of the speakable text. */
export function heuristicVoice(text: string, maxSentences = 3, maxChars = 400): string {
  const speakable = toSpeakable(text);
  if (!speakable) return DEFAULT_VOICE_FALLBACK;
  const sentences = speakable.match(/[^.!?]+[.!?]+/g) ?? [speakable];
  let out = '';
  for (const sentence of sentences.slice(0, maxSentences)) {
    const next = `${out} ${sentence.trim()}`.trim();
    if (next.length > maxChars) break;
    out = next;
  }
  if (!out) out = `${speakable.slice(0, maxChars).replace(/\s+\S*$/, '')}.`;
  return out;
}

/** Hard ceiling on spoken length, enforced in code whatever the model does. */
export const MAX_VOICE_WORDS = 50;

/**
 * Trims speakable text to whole sentences within `maxWords`. The first
 * sentence is always kept (cut at the limit if it alone is too long), and a
 * closing question is kept even when sentences before it are dropped, so a
 * request for a decision is never lost. Idempotent.
 */
export function capVoice(voice: string, maxWords = MAX_VOICE_WORDS): string {
  const words = (s: string) => s.split(/\s+/).filter(Boolean).length;
  if (words(voice) <= maxWords) return voice;
  const sentences = voice.match(/[^.!?]+[.!?]+["')]*|[^.!?]+$/g)?.map((x) => x.trim()).filter(Boolean) ?? [voice];
  const last = sentences.at(-1)!;
  const question = /\?["')]*$/.test(last) && sentences.length > 1 ? last : null;
  const budget = maxWords - (question ? words(question) : 0);
  const kept: string[] = [];
  let used = 0;
  for (const s of question ? sentences.slice(0, -1) : sentences) {
    const n = words(s);
    if (kept.length > 0 && used + n > budget) break;
    if (kept.length === 0 && n > budget) {
      kept.push(s.split(/\s+/).slice(0, Math.max(budget, 8)).join(' ').replace(/[,;:]$/, '') + '.');
      used = budget;
      break;
    }
    kept.push(s);
    used += n;
  }
  if (question) kept.push(question);
  return kept.join(' ');
}
