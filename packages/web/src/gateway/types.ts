/**
 * AgentGateway — the ONLY surface the UI uses to talk to the backend.
 *
 * It mirrors the coding-agent session API (prompt / steer / abort / subscribe)
 * so the future middleware adapter (WebSocket) is a thin pass-through. Agent
 * wire types are imported type-only from the coding-agent contract, so the two
 * sides cannot drift silently.
 *
 *   connection: connecting -> connected <-> disconnected
 *   session:    idle --prompt()--> running --turn_end--> idle
 *
 * Invariants every implementation must keep (enforced by test/unit/gateway-conformance):
 *   - sessionState is 'idle' before 'turn_end' is emitted.
 *   - prompt() rejects with GatewayBusyError while running; otherwise it never
 *     rejects after turn_start and resolves with the TurnResult of turn_end.
 *   - steer()/abort() return false when idle.
 *   - answer() is prompt() for a reply to TurnResult.question: same busy /
 *     disconnected rules; rejects (UnknownQuestionError) unless `turnId` is the
 *     latest turn and it carried a question. The backend owns the prompt format
 *     (coding-agent formatAnswer), so the UI never builds it.
 */

import type { AgentEvent, QuestionAnswer, SessionState, TurnResult } from '@voice-coder/agent-contract';

export type {
  AgentEvent,
  AgentQuestion,
  QuestionAnswer,
  QuestionOption,
  DualResponse,
  SessionState,
  TurnResult,
  TurnStatus,
} from '@voice-coder/agent-contract';

export type ConnectionState = 'connecting' | 'connected' | 'disconnected';

export type GatewayEvent =
  | AgentEvent
  | { type: 'connection'; state: ConnectionState }
  /** The session was rewound (by this or another device): files and history are back to right after `turnId` (null = the start). */
  | { type: 'rewound'; turnId: string | null };

export type GatewayListener = (event: GatewayEvent) => void;

export interface AgentGateway {
  readonly connection: ConnectionState;
  readonly sessionState: SessionState;
  /** Human label of the workspace the agent operates in (e.g. repo name). */
  readonly workspaceLabel: string;
  connect(): Promise<void>;
  prompt(text: string): Promise<TurnResult>;
  steer(text: string): boolean;
  abort(): boolean;
  answer(turnId: string, answer: QuestionAnswer): Promise<TurnResult>;
  /**
   * Back to right after `turnId` (null = the start): files restored, a new
   * agent from that turn's history. Rejects GatewayBusyError while running,
   * UnknownTurnError for a turn without a checkpoint. Emits 'rewound'.
   */
  rewind(turnId: string | null): Promise<void>;
  subscribe(listener: GatewayListener): () => void;
  dispose(): void;
}

export class GatewayBusyError extends Error {
  constructor() {
    super('Agent is already running a turn; use steer() or abort().');
    this.name = 'GatewayBusyError';
  }
}

export class GatewayDisconnectedError extends Error {
  constructor() {
    super('Gateway is not connected.');
    this.name = 'GatewayDisconnectedError';
  }
}

export class UnknownTurnError extends Error {
  constructor(turnId: string | null) {
    super(`Can't rewind to ${turnId ?? 'the start'}.`);
    this.name = 'UnknownTurnError';
  }
}

export class UnknownQuestionError extends Error {
  constructor(turnId: string) {
    super(`No open question for turn ${turnId}.`);
    this.name = 'UnknownQuestionError';
  }
}
