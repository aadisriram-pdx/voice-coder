/**
 * Cross-boundary contract of the coding agent. This is the ONLY surface the
 * middleware should depend on.
 *
 * Session state machine:
 *
 *   idle --prompt()--> running --(final reply | abort | error | max_iterations)--> idle
 *
 *   while running:
 *     steer(text)  -> queued; injected before the next model call. Remaining
 *                     tool calls of the current batch are skipped.
 *     abort()      -> in-flight model request and bash processes are killed;
 *                     turn resolves with status "aborted".
 *     prompt()     -> rejects (AgentBusyError). Use steer() instead.
 *
 * Construction: `initialMessages` seeds the history (e.g. from a checkpoint);
 * it is validated (InvalidHistoryError) and deep-copied. messagesSnapshot()
 * returns a deep copy safe to store.
 *
 * Every turn resolves (never rejects after start) with a TurnResult carrying a
 * DualResponse, so the caller always has something to show and to speak.
 */

import type { DualResponse } from './response/dual.ts';
import type { AgentQuestion } from './response/question.ts';

export type { DualResponse } from './response/dual.ts';
export type { AgentQuestion, QuestionOption, QuestionAnswer } from './response/question.ts';

export type SessionState = 'idle' | 'running';

export type TurnStatus = 'completed' | 'aborted' | 'error' | 'max_iterations';

export interface TurnResult {
  turnId: string;
  status: TurnStatus;
  response: DualResponse;
  /** Where the voice text came from — useful for telemetry and tests. */
  voiceSource: 'model' | 'rewrite' | 'heuristic' | 'canned';
  /**
   * Set when the turn ended by asking the user to pick from discrete options
   * (status "completed" only). Answer with prompt(formatAnswer(question, answer)).
   * response.voice is the lead-in only; it never repeats the question or options.
   */
  question?: AgentQuestion;
  /** Set when the model sent an <ask_user> that failed validation (question is then absent). */
  questionError?: string;
  /** Set when status === "error". */
  error?: string;
  /** Model calls made during the turn. */
  iterations: number;
  /** Tool calls actually executed (skipped ones excluded). */
  toolCalls: number;
}

export type AgentEvent =
  | { type: 'turn_start'; turnId: string; prompt: string }
  /** Narration emitted alongside tool calls (not the final reply). */
  | { type: 'assistant_text'; turnId: string; text: string }
  | { type: 'tool_start'; turnId: string; callId: string; name: string; args: unknown }
  | { type: 'tool_end'; turnId: string; callId: string; name: string; isError: boolean; output: string }
  | { type: 'tool_skipped'; turnId: string; callId: string; name: string; reason: 'steered' | 'aborted' }
  | { type: 'steer_queued'; turnId: string; text: string }
  | { type: 'steer_applied'; turnId: string; texts: string[] }
  | { type: 'turn_end'; turnId: string; result: TurnResult };

export type AgentEventListener = (event: AgentEvent) => void;

export class AgentBusyError extends Error {
  constructor() {
    super('Agent is already running a turn; use steer() or abort().');
    this.name = 'AgentBusyError';
  }
}
