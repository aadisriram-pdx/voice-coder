/**
 * Karaoke view-model: what the voice screen shows, line by line, given the
 * transcript and how far TTS has got. Pure, so it is node-testable.
 *
 * Rules (from the design):
 * - Agent replies show only what is SPOKEN (voice text, then the question),
 *   split into sentences: past (dim), active (bright), future (faint).
 * - Within the active sentence, words not yet spoken are dimmed.
 * - Code from the text reply appears as a card after the sentences. It is
 *   never read aloud, so while the reply plays it reads "On screen · not read aloud".
 * - User prompts, corrections and answers are "You" lines; tools are one-liners.
 * - Narration between tool calls is skipped (it may contain code).
 */

import {
  codeBlocks,
  describeAnswer,
  describeTool,
  playbackText,
  type CodeBlock,
  type TranscriptItem,
} from './conversation.ts';
import { splitWords } from '../speech/types.ts';

export interface Playback {
  /** Reply item being spoken. */
  replyId: string;
  /** Index of the last word that started playing; -1 before the first. */
  spoken: number;
  /** All words have played (or playback was skipped). */
  finished: boolean;
}

export type LineState = 'past' | 'active' | 'future';

export type KaraokeLine =
  | { kind: 'you'; id: string; label: string; text: string; state: LineState }
  | { kind: 'tool'; id: string; icon: string; text: string; result: string; state: LineState }
  | {
      kind: 'sentence';
      id: string;
      words: string[];
      /** Words [0, lit) are spoken; the rest are dimmed (only differs while active). */
      lit: number;
      state: LineState;
    }
  | { kind: 'code'; id: string; block: CodeBlock; reading: boolean; state: LineState };

const TOOL_ICON: Record<string, string> = {
  read: 'ph-file-text',
  write: 'ph-file-plus',
  edit: 'ph-pencil-simple-line',
  bash: 'ph-terminal-window',
};

export function toolIcon(name: string): string {
  return TOOL_ICON[name] ?? 'ph-wrench';
}

export function toolResult(item: Extract<TranscriptItem, { kind: 'tool' }>): string {
  switch (item.status) {
    case 'running':
      return 'running…';
    case 'ok':
      return 'done';
    case 'error':
      return 'failed';
    case 'skipped':
      return item.skipReason === 'steered' ? 'skipped · changed course' : 'skipped · stopped';
  }
}

/** Sentence ranges over a word list. Falls back to one sentence if punctuation is odd. */
export function sentenceRanges(words: string[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let start = 0;
  words.forEach((w, i) => {
    if (/[.?!]["”')]*$/.test(w)) {
      out.push([start, i + 1]);
      start = i + 1;
    }
  });
  if (start < words.length) out.push([start, words.length]);
  return out.length ? out : [[0, words.length]];
}

export function buildKaraoke(items: readonly TranscriptItem[], playback: Playback | null): KaraokeLine[] {
  const lines: KaraokeLine[] = [];
  let latestReply: string | undefined;
  for (const it of items) if (it.kind === 'reply') latestReply = it.id;
  const focusReply = playback?.replyId ?? latestReply;
  for (const it of items) {
    switch (it.kind) {
      case 'user':
        lines.push({ kind: 'you', id: it.id, label: 'You', text: it.text, state: 'past' });
        break;
      case 'steer':
        lines.push({ kind: 'you', id: it.id, label: 'Correction', text: it.text, state: 'past' });
        break;
      case 'tool':
        lines.push({
          kind: 'tool',
          id: it.id,
          icon: toolIcon(it.name),
          text: it.status === 'skipped' ? `Skipped ${it.name}` : describeTool(it.name, it.args),
          result: toolResult(it),
          state: it.status === 'running' ? 'active' : 'past',
        });
        break;
      case 'narration':
        break;
      case 'note':
        lines.push({ kind: 'you', id: it.id, label: it.label, text: it.text, state: 'past' });
        break;
      case 'reply': {
        const words = splitWords(playbackText(it));
        const isPlaying = playback?.replyId === it.id && !playback.finished;
        const spoken = isPlaying ? playback.spoken : words.length - 1;
        const ranges = sentenceRanges(words);
        const isLatest = focusReply === it.id;
        ranges.forEach(([a, b], si) => {
          let state: LineState;
          if (!isLatest) state = 'past';
          else if (!isPlaying) state = si === ranges.length - 1 ? 'active' : 'past';
          else if (spoken >= b) state = 'past';
          else if (spoken >= a) state = 'active';
          else state = 'future';
          const lit = state === 'active' && isPlaying ? Math.max(0, spoken - a + 1) : b - a;
          lines.push({ kind: 'sentence', id: `${it.id}:s${si}`, words: words.slice(a, b), lit, state });
        });
        const code = codeBlocks(it.text)[0];
        if (code) {
          lines.push({ kind: 'code', id: `${it.id}:code`, block: code, reading: isPlaying, state: isLatest && !isPlaying ? 'active' : isLatest ? 'future' : 'past' });
        }
        if (it.answered && it.question) {
          lines.push({ kind: 'you', id: `${it.id}:answer`, label: 'You', text: describeAnswer(it.question, it.answered.answer), state: 'past' });
        }
        break;
      }
    }
  }
  // The newest "you" line stays bright until something follows it.
  const last = lines.at(-1);
  if (last && last.kind === 'you') last.state = 'active';
  return lines;
}

/** Index of the line the viewport should anchor on: the last active non-code line, else the last line. */
export function anchorIndex(lines: readonly KaraokeLine[]): number {
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i]!.state === 'active' && lines[i]!.kind !== 'code') return i;
  return lines.length - 1;
}

/** One-line "now playing" text for the mini player. */
export function nowLine(lines: readonly KaraokeLine[]): string {
  const l = lines[anchorIndex(lines)];
  if (!l) return '';
  switch (l.kind) {
    case 'sentence':
      return l.words.join(' ');
    case 'code':
      return l.block.file;
    default:
      return l.text;
  }
}
