/**
 * Pure transcript model: folds gateway events + local inputs into a list of
 * render-ready items. No I/O, no framework — node-testable.
 */

import { matchOption, spokenCommand } from '@voice-coder/middleware';
import type { AgentEvent, AgentQuestion, QuestionAnswer, TurnResult, TurnStatus } from '../gateway/types.ts';

export type InputVia = 'voice' | 'text' | 'tap';

export interface AnswerRecord {
  answer: QuestionAnswer;
  via: InputVia;
}

export type TranscriptItem =
  | { kind: 'user'; id: string; text: string; via: InputVia }
  | { kind: 'steer'; id: string; turnId: string; text: string; status: 'queued' | 'applied' }
  | { kind: 'narration'; id: string; turnId: string; text: string }
  /** Said by the middleware on the client (recaps). Never sent to the agent. */
  | { kind: 'note'; id: string; label: string; text: string }
  | {
      kind: 'tool';
      id: string;
      turnId: string;
      name: string;
      args: unknown;
      status: 'running' | 'ok' | 'error' | 'skipped';
      output?: string;
      skipReason?: 'steered' | 'aborted';
    }
  | {
      kind: 'reply';
      id: string;
      turnId: string;
      status: TurnStatus;
      text: string;
      voice: string;
      error?: string;
      question?: AgentQuestion;
      /** Set once the user answered `question` (locally, before the next turn starts). */
      answered?: AnswerRecord;
    };

export interface ConversationState {
  items: TranscriptItem[];
  activeTurnId: string | null;
  /** Short human description of what the agent is doing right now. */
  activity: string | null;
  lastResult: TurnResult | null;
}

export type ConversationAction =
  | AgentEvent
  | { type: 'local_user'; text: string; via: InputVia }
  | { type: 'local_answer'; turnId: string; answer: QuestionAnswer; via: InputVia }
  | { type: 'local_note'; label: string; text: string }
  | { type: 'local_error'; message: string }
  /** Files and history went back to right after a turn; the transcript stays (the controller adds a note). */
  | { type: 'rewound'; turnId: string | null };

export const initialConversation: ConversationState = {
  items: [],
  activeTurnId: null,
  activity: null,
  lastResult: null,
};

let localSeq = 0;
const localId = (p: string) => `${p}_${++localSeq}`;

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

/** "Running npm test", "Editing src/x.ts" … Plain words, safe to show in voice mode. */
export function describeTool(name: string, args: unknown): string {
  const a = (args ?? {}) as Record<string, unknown>;
  const path = str(a.path);
  switch (name) {
    case 'read':
      return path ? `Reading ${path}` : 'Reading a file';
    case 'write':
      return path ? `Writing ${path}` : 'Writing a file';
    case 'edit':
      return path ? `Editing ${path}` : 'Editing a file';
    case 'bash':
      // Never the command itself, on screen or aloud: what it does, in a few plain words.
      return spokenCommand(str(a.command) ?? '').replace(/\.$/, '');
    default:
      return `Using ${name}`;
  }
}

function update<T extends TranscriptItem>(items: TranscriptItem[], pred: (i: TranscriptItem) => i is T, patch: (i: T) => T) {
  return items.map((i) => (pred(i) ? patch(i) : i));
}

export function conversationReducer(state: ConversationState, action: ConversationAction): ConversationState {
  switch (action.type) {
    case 'local_user':
      return { ...state, items: [...state.items, { kind: 'user', id: localId('user'), text: action.text, via: action.via }] };

    case 'rewound':
      return { ...state, activeTurnId: null, activity: null };

    case 'local_note':
      return { ...state, items: [...state.items, { kind: 'note', id: localId('note'), label: action.label, text: action.text }] };

    case 'local_answer':
      return {
        ...state,
        items: update(
          state.items,
          (i): i is Extract<TranscriptItem, { kind: 'reply' }> => i.kind === 'reply' && i.turnId === action.turnId && !!i.question && !i.answered,
          (i) => ({ ...i, answered: { answer: action.answer, via: action.via } }),
        ),
      };

    case 'local_error':
      return {
        ...state,
        items: [
          ...state.items,
          { kind: 'reply', id: localId('err'), turnId: '', status: 'error', text: action.message, voice: action.message, error: action.message },
        ],
      };

    case 'turn_start':
      return { ...state, activeTurnId: action.turnId, activity: 'Thinking' };

    case 'assistant_text':
      return {
        ...state,
        activity: 'Thinking',
        items: [...state.items, { kind: 'narration', id: localId('nar'), turnId: action.turnId, text: action.text }],
      };

    case 'tool_start':
      return {
        ...state,
        activity: describeTool(action.name, action.args),
        items: [
          ...state.items,
          { kind: 'tool', id: action.callId, turnId: action.turnId, name: action.name, args: action.args, status: 'running' },
        ],
      };

    case 'tool_end':
      return {
        ...state,
        activity: 'Thinking',
        items: update(
          state.items,
          (i): i is Extract<TranscriptItem, { kind: 'tool' }> => i.kind === 'tool' && i.id === action.callId,
          (i) => ({ ...i, status: action.isError ? 'error' : 'ok', output: action.output }),
        ),
      };

    case 'tool_skipped':
      return {
        ...state,
        items: [
          ...state.items,
          { kind: 'tool', id: action.callId, turnId: action.turnId, name: action.name, args: undefined, status: 'skipped', skipReason: action.reason },
        ],
      };

    case 'steer_queued':
      return {
        ...state,
        items: [...state.items, { kind: 'steer', id: localId('steer'), turnId: action.turnId, text: action.text, status: 'queued' }],
      };

    case 'steer_applied': {
      const pending = new Set(action.texts);
      return {
        ...state,
        activity: 'Re-planning',
        items: update(
          state.items,
          (i): i is Extract<TranscriptItem, { kind: 'steer' }> =>
            i.kind === 'steer' && i.turnId === action.turnId && i.status === 'queued' && pending.has(i.text),
          (i) => ({ ...i, status: 'applied' }),
        ),
      };
    }

    case 'turn_end': {
      const r = action.result;
      const reply: TranscriptItem = {
        kind: 'reply',
        id: `reply_${r.turnId}`,
        turnId: r.turnId,
        status: r.status,
        text: r.response.text,
        voice: r.response.voice,
        ...(r.error !== undefined ? { error: r.error } : {}),
        ...(r.question ? { question: r.question } : {}),
      };
      return { ...state, activeTurnId: null, activity: null, lastResult: r, items: [...state.items, reply] };
    }
  }
}

// ---------------------------------------------------------------- questions

export type ReplyItem = Extract<TranscriptItem, { kind: 'reply' }>;

/** The question waiting for an answer: the latest reply's, if unanswered and nothing ran since. */
export function openQuestion(state: ConversationState): ReplyItem | null {
  if (state.activeTurnId) return null;
  for (let i = state.items.length - 1; i >= 0; i--) {
    const it = state.items[i]!;
    if (it.kind === 'reply') return it.question && !it.answered ? it : null;
    if (it.kind === 'user') return null;
  }
  return null;
}

const NUMBER_WORDS = ['one', 'two', 'three', 'four', 'five', 'six'];

/** The question and its options as one text (karaoke; voice mode reads them via the ask flow). */
export function questionSpeech(q: AgentQuestion): string {
  const opts = q.options.map((o, i) => `${cap(NUMBER_WORDS[i] ?? String(i + 1))}: ${o.label}${o.recommended ? ', recommended' : ''}.`);
  return `${q.question} ${opts.join(' ')}`;
}

/** Everything spoken for a reply: the voice text, then the question if any. */
export function playbackText(reply: Pick<ReplyItem, 'voice' | 'question'>): string {
  return reply.question ? `${reply.voice} ${questionSpeech(reply.question)}` : reply.voice;
}

/**
 * Maps a spoken or typed answer to an option. Accepts "2", "two", "option two",
 * "the second one", or text naming an option's label; anything else is a
 * free-form answer.
 */
export function parseAnswer(raw: string, q: AgentQuestion): QuestionAnswer {
  const text = raw.trim();
  const idx = matchOption(text, q.options.map((o) => o.label));
  return idx === null ? { kind: 'other', text } : { kind: 'option', index: idx };
}

/** Short words for the user's line after answering ("Two. Retry the confirm click."). */
export function describeAnswer(q: AgentQuestion, a: QuestionAnswer): string {
  if (a.kind === 'other') return a.text;
  const label = q.options[a.index]?.label ?? '';
  return `${cap(NUMBER_WORDS[a.index] ?? String(a.index + 1))}. ${label}.`;
}

// ---------------------------------------------------------------- code in replies

export interface CodeBlock {
  /** File path from a leading `// path` comment, else the fence language, else "code". */
  file: string;
  lines: string[];
}

/** Fenced code blocks of a markdown reply, in order. Shown on screen, never spoken. */
export function codeBlocks(markdown: string): CodeBlock[] {
  const out: CodeBlock[] = [];
  const re = /```([^\n`]*)\n([\s\S]*?)(?:```|$)/g;
  for (let m = re.exec(markdown); m; m = re.exec(markdown)) {
    const lines = m[2]!.replace(/\n$/, '').split('\n');
    const head = /^\s*(?:\/\/|#)\s*(\S+\.\w+(?::\d+)?)\s*$/.exec(lines[0] ?? '');
    if (head) lines.shift();
    out.push({ file: head?.[1] ?? (m[1]!.trim() || 'code'), lines });
  }
  return out;
}

function cap(s: string) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
