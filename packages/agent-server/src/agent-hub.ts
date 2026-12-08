/**
 * AgentHub: one coding-agent session and the clients attached to it (one
 * hub per session id; see SessionRegistry).
 * Translates protocol messages to session calls and fans events out. No
 * sockets here — the server hands it a `send` per client — so it is testable
 * with plain callbacks.
 *
 * Question handling: the hub remembers the latest turn's question. `answer`
 * is accepted only for that turn, formats the reply with the agent's
 * formatAnswer() and runs it as a prompt. Any new turn closes the question.
 *
 * Rewind (when the session has checkpoints and can be reseeded): after every
 * turn the workspace files and history are checkpointed. `rewind {turnId}`
 * (null = the start) restores the files to right after that turn and swaps
 * in a new agent seeded with that turn's history (turn ids get a fresh
 * prefix). Refused while a turn runs. Every client hears `rewound`.
 */

import {
  AgentBusyError,
  formatAnswer,
  type Message,
  type AgentEvent,
  type AgentQuestion,
  type QuestionAnswer,
  type SessionState,
  type TurnResult,
} from '@voice-coder/coding-agent';
import type { Checkpoints } from './checkpoints.ts';
import { PROTOCOL, type ClientMessage, type ServerMessage } from './protocol.ts';

/** The slice of AgentSession the hub uses (AgentSession satisfies it). */
export interface SessionPort {
  readonly state: SessionState;
  prompt(text: string): Promise<TurnResult>;
  steer(text: string): boolean;
  abort(): boolean;
  subscribe(listener: (e: AgentEvent) => void): () => void;
  /** Deep copy of the history (checkpoints). */
  messagesSnapshot?(): Message[];
}

export interface RewindSupport {
  checkpoints: Checkpoints;
  /** A new agent on the same workspace, seeded with `messages`, turn ids prefixed with `turnIdPrefix`. */
  reseed(messages: Message[], turnIdPrefix: string): SessionPort;
}

export type Send = (msg: ServerMessage) => void;

export class AgentHub {
  #session: SessionPort;
  readonly #label: string;
  readonly #clients = new Set<Send>();
  readonly #rewind: RewindSupport | null;
  #question: { turnId: string; question: AgentQuestion } | null = null;
  #unsubscribe: () => void = () => {};
  #forks = 0;
  readonly #onActivity: () => void;

  constructor(session: SessionPort, workspaceLabel: string, opts: { rewind?: RewindSupport | null; onActivity?: () => void } = {}) {
    this.#session = session;
    this.#label = workspaceLabel;
    this.#rewind = opts.rewind ?? null;
    this.#onActivity = opts.onActivity ?? (() => {});
    this.#attachSession(session);
    this.#checkpoint(null);
  }

  get clientCount(): number {
    return this.#clients.size;
  }

  /** The agent currently serving this session (changes on rewind). */
  get session(): SessionPort {
    return this.#session;
  }

  #attachSession(session: SessionPort) {
    this.#unsubscribe();
    this.#session = session;
    this.#unsubscribe = session.subscribe((event) => {
      this.#onActivity();
      if (event.type === 'turn_start') this.#question = null;
      if (event.type === 'turn_end') {
        if (event.result.question) this.#question = { turnId: event.result.turnId, question: event.result.question };
        this.#checkpoint(event.result.turnId);
      }
      for (const send of this.#clients) safeSend(send, { type: 'event', event });
    });
  }

  #checkpoint(turnId: string | null) {
    if (!this.#rewind || !this.#session.messagesSnapshot) return;
    try {
      this.#rewind.checkpoints.save(turnId, this.#session.messagesSnapshot());
    } catch (err) {
      console.error(`[agent] checkpoint failed: ${errMsg(err)}`);
    }
  }

  #doRewind(id: string, turnId: string | null, send: Send) {
    const rw = this.#rewind;
    if (!rw) return safeSend(send, { type: 'error', id, code: 'bad_request', message: 'Rewind is not available for this session.' });
    if (this.#session.state === 'running') return safeSend(send, { type: 'error', id, code: 'busy', message: 'Stop the running turn before rewinding.' });
    const cp = rw.checkpoints.find(turnId);
    if (!cp) return safeSend(send, { type: 'error', id, code: 'unknown_turn', message: `No checkpoint for ${turnId ?? 'the start'}.` });
    let next: SessionPort;
    try {
      const messages = rw.checkpoints.restore(cp);
      next = rw.reseed(messages, `r${++this.#forks}-`);
    } catch (err) {
      return safeSend(send, { type: 'error', id, code: 'internal', message: `Rewind failed: ${errMsg(err)}` });
    }
    this.#question = null;
    this.#attachSession(next);
    safeSend(send, { type: 'ack', id, ok: true });
    for (const c of this.#clients) safeSend(c, { type: 'rewound', turnId });
  }

  /** Registers a client and greets it. Returns the detach function. */
  attach(send: Send, who: { sessionId: string; resumed: boolean } = { sessionId: 'local', resumed: false }): () => void {
    this.#clients.add(send);
    safeSend(send, {
      type: 'hello',
      protocol: PROTOCOL,
      sessionId: who.sessionId,
      resumed: who.resumed,
      workspaceLabel: this.#label,
      sessionState: this.#session.state,
    });
    return () => this.#clients.delete(send);
  }

  /** Handles one raw message from a client. Never throws. */
  handle(raw: string, send: Send): void {
    const msg = parse(raw);
    if (!msg) {
      safeSend(send, { type: 'error', id: idOf(raw), code: 'bad_request', message: 'Malformed message.' });
      return;
    }
    switch (msg.type) {
      case 'prompt':
        this.#run(msg.id, msg.text, send);
        return;
      case 'answer': {
        const q = this.#question;
        if (!q || q.turnId !== msg.turnId) {
          safeSend(send, { type: 'error', id: msg.id, code: 'unknown_question', message: `No open question for turn ${msg.turnId}.` });
          return;
        }
        let text: string;
        try {
          text = formatAnswer(q.question, msg.answer);
        } catch (err) {
          safeSend(send, { type: 'error', id: msg.id, code: 'bad_request', message: errMsg(err) });
          return;
        }
        this.#run(msg.id, text, send);
        return;
      }
      case 'steer':
        safeSend(send, { type: 'ack', id: msg.id, ok: this.#session.steer(msg.text) });
        return;
      case 'abort':
        safeSend(send, { type: 'ack', id: msg.id, ok: this.#session.abort() });
        return;
      case 'rewind':
        this.#doRewind(msg.id, msg.turnId, send);
        return;
    }
  }

  #run(id: string, text: string, send: Send) {
    if (this.#session.state === 'running') {
      safeSend(send, { type: 'error', id, code: 'busy', message: 'Agent is already running a turn; steer or abort instead.' });
      return;
    }
    let pending: Promise<TurnResult>;
    try {
      pending = this.#session.prompt(text);
    } catch (err) {
      safeSend(send, { type: 'error', id, code: err instanceof AgentBusyError ? 'busy' : 'bad_request', message: errMsg(err) });
      return;
    }
    pending.then(
      (result) => safeSend(send, { type: 'result', id, result }),
      (err: unknown) => safeSend(send, { type: 'error', id, code: err instanceof AgentBusyError ? 'busy' : 'internal', message: errMsg(err) }),
    );
  }
}

function parse(raw: string): ClientMessage | null {
  let m: unknown;
  try {
    m = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof m !== 'object' || m === null) return null;
  const o = m as Record<string, unknown>;
  if (typeof o.id !== 'string' || !o.id) return null;
  switch (o.type) {
    case 'prompt':
    case 'steer':
      return typeof o.text === 'string' && o.text.trim() ? (o as unknown as ClientMessage) : null;
    case 'abort':
      return o as unknown as ClientMessage;
    case 'rewind':
      return o.turnId === null || (typeof o.turnId === 'string' && o.turnId) ? (o as unknown as ClientMessage) : null;
    case 'answer':
      return typeof o.turnId === 'string' && isAnswer(o.answer) ? (o as unknown as ClientMessage) : null;
    default:
      return null;
  }
}

function isAnswer(a: unknown): a is QuestionAnswer {
  if (typeof a !== 'object' || a === null) return false;
  const o = a as Record<string, unknown>;
  return (o.kind === 'option' && Number.isInteger(o.index)) || (o.kind === 'other' && typeof o.text === 'string');
}

function idOf(raw: string): string {
  try {
    const id = (JSON.parse(raw) as { id?: unknown }).id;
    return typeof id === 'string' ? id : '';
  } catch {
    return '';
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function safeSend(send: Send, msg: ServerMessage) {
  try {
    send(msg);
  } catch {
    /* a broken client must not affect the others */
  }
}
