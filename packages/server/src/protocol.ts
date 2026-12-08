/**
 * Wire protocol between the web app and the server, over the `/api/agent`
 * WebSocket. Type-only: the web app imports it through a tsconfig alias
 * (`@voice-coder/server-protocol`), like the agent contract, so there is no
 * runtime coupling and the two sides cannot drift.
 *
 * Auth: the browser cannot set headers on a WebSocket, so it offers two
 * subprotocols: PROTOCOL and `token.<base64url(access token)>`. The server
 * picks PROTOCOL. HTTP endpoints take `Authorization: Bearer <token>`.
 *
 *   client                                  server
 *   ── connect ──────────────────────────▶   hello {workspaceLabel, sessionState}
 *   prompt {id, text}                ──▶     event* … result {id, result} | error {id}
 *   answer {id, turnId, answer}      ──▶     event* … result {id, result} | error {id}
 *   steer {id, text} / abort {id}    ──▶     ack {id, ok}
 *
 * Events go to every connected client (one shared agent session per server);
 * result/ack/error go only to the client that sent the request.
 */

import type { AgentEvent, QuestionAnswer, SessionState, TurnResult } from '@voice-coder/coding-agent';

export const PROTOCOL = 'voice-coder.v1';
export const TOKEN_PROTOCOL_PREFIX = 'token.';

export type ClientMessage =
  | { type: 'prompt'; id: string; text: string }
  | { type: 'answer'; id: string; turnId: string; answer: QuestionAnswer }
  | { type: 'steer'; id: string; text: string }
  | { type: 'abort'; id: string };

export type ErrorCode = 'busy' | 'unknown_question' | 'bad_request' | 'internal';

export type ServerMessage =
  | { type: 'hello'; protocol: typeof PROTOCOL; workspaceLabel: string; sessionState: SessionState }
  | { type: 'event'; event: AgentEvent }
  | { type: 'result'; id: string; result: TurnResult }
  | { type: 'ack'; id: string; ok: boolean }
  | { type: 'error'; id: string; code: ErrorCode; message: string };

/** GET /api/session (auth probe) response. */
export interface SessionInfo {
  workspaceLabel: string;
  /** Server has DEEPGRAM_API_KEY: /api/stt and /api/tts work. */
  deepgram: boolean;
  /** /api/recap is available (fast-model recap summaries). */
  recap: boolean;
}

/** Close codes the server uses on the agent socket. */
export const CLOSE_UNAUTHORIZED = 4401;
