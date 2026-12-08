/**
 * Wire protocol between the web app and the agent server, over the
 * `/api/agent` WebSocket. Type-only for the web app (tsconfig alias
 * `@voice-coder/server-protocol`); the few wire constants are mirrored there
 * and checked by a test.
 *
 * Connect: the browser cannot set headers on a WebSocket, so it offers
 * subprotocols:  PROTOCOL, `token.<base64url(access code)>`, `session.<id>`.
 * The server picks PROTOCOL. The session id (8–64 chars of [A-Za-z0-9_-]) is
 * chosen by the client and kept on the device; reconnecting with the same id
 * resumes that session (history + workspace). Sessions are isolated: each has
 * its own agent, history and workspace directory.
 *
 *   client                                  server
 *   ── connect ──────────────────────────▶   hello {sessionId, resumed, workspaceLabel, sessionState}
 *   prompt {id, text}                ──▶     event* … result {id, result} | error {id}
 *   answer {id, turnId, answer}      ──▶     event* … result {id, result} | error {id}
 *   steer {id, text} / abort {id}    ──▶     ack {id, ok}
 *   rewind {id, turnId|null}         ──▶     ack {id, ok} + rewound {turnId} to every client | error {id}
 *       files back to right after that turn (null = the start), new agent from that turn's history
 *
 * Events go to every client attached to the same session; result/ack/error
 * only to the requester.
 */

import type { AgentEvent, QuestionAnswer, SessionState, TurnResult } from '@voice-coder/coding-agent';

export const PROTOCOL = 'voice-coder.v1';
export const TOKEN_PROTOCOL_PREFIX = 'token.';
export const SESSION_PROTOCOL_PREFIX = 'session.';
export const SESSION_ID = /^[A-Za-z0-9_-]{8,64}$/;

export type ClientMessage =
  | { type: 'prompt'; id: string; text: string }
  | { type: 'answer'; id: string; turnId: string; answer: QuestionAnswer }
  | { type: 'steer'; id: string; text: string }
  | { type: 'abort'; id: string }
  | { type: 'rewind'; id: string; turnId: string | null };

export type ErrorCode = 'busy' | 'unknown_question' | 'unknown_turn' | 'bad_request' | 'internal';

export type ServerMessage =
  | { type: 'hello'; protocol: typeof PROTOCOL; sessionId: string; resumed: boolean; workspaceLabel: string; sessionState: SessionState }
  | { type: 'event'; event: AgentEvent }
  | { type: 'result'; id: string; result: TurnResult }
  | { type: 'ack'; id: string; ok: boolean }
  | { type: 'rewound'; turnId: string | null }
  | { type: 'error'; id: string; code: ErrorCode; message: string };

/** Close codes on the agent socket. */
export const CLOSE_UNAUTHORIZED = 4401;
export const CLOSE_BAD_SESSION = 4400;
export const CLOSE_SERVER_FULL = 4429;
