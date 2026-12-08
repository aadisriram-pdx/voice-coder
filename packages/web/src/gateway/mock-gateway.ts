import {
  GatewayBusyError,
  GatewayDisconnectedError,
  UnknownQuestionError,
  UnknownTurnError,
  type AgentQuestion,
  type AgentEvent,
  type AgentGateway,
  type ConnectionState,
  type DualResponse,
  type GatewayEvent,
  type GatewayListener,
  type QuestionAnswer,
  type SessionState,
  type TurnResult,
  type TurnStatus,
} from './types.ts';
import { ANSWER_PREFIX, defaultScenario, type Scenario, type ScriptStep } from './mock-scenarios.ts';

export interface MockGatewayOptions {
  scenario?: Scenario;
  /** Delay between scripted steps (ms). 0 in unit tests. */
  stepMs?: number;
  /** Extra delay a tool "runs" for (ms). */
  toolMs?: number;
  connectMs?: number;
  workspaceLabel?: string;
}

const ABORTED: DualResponse = { text: '_Stopped._', voice: 'Okay, stopped.' };

/**
 * In-browser stand-in for the middleware. Plays deterministic scripts but
 * honours the real session semantics: steer skips remaining tool calls and
 * re-plans, abort stops mid-tool, state goes idle before turn_end.
 */
export class MockGateway implements AgentGateway {
  readonly workspaceLabel: string;
  #connection: ConnectionState = 'disconnected';
  #state: SessionState = 'idle';
  #listeners = new Set<GatewayListener>();
  #scenario: Scenario;
  #stepMs: number;
  #toolMs: number;
  #connectMs: number;
  #turnSeq = 0;
  #callSeq = 0;
  #steerQueue: string[] = [];
  #abortRequested = false;
  #wake: (() => void) | null = null;
  #lastQuestion: { turnId: string; question: AgentQuestion } | null = null;

  constructor(opts: MockGatewayOptions = {}) {
    this.#scenario = opts.scenario ?? defaultScenario;
    this.#stepMs = opts.stepMs ?? 700;
    this.#toolMs = opts.toolMs ?? 900;
    this.#connectMs = opts.connectMs ?? 300;
    this.workspaceLabel = opts.workspaceLabel ?? 'voice-coder';
  }

  get connection(): ConnectionState {
    return this.#connection;
  }
  get sessionState(): SessionState {
    return this.#state;
  }

  async connect(): Promise<void> {
    if (this.#connection === 'connected') return;
    this.#setConnection('connecting');
    await this.#sleep(this.#connectMs);
    this.#setConnection('connected');
  }

  subscribe(listener: GatewayListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  steer(text: string): boolean {
    if (this.#state !== 'running' || !this.#currentTurn) return false;
    this.#steerQueue.push(text);
    this.#emit({ type: 'steer_queued', turnId: this.#currentTurn, text });
    return true;
  }

  abort(): boolean {
    if (this.#state !== 'running') return false;
    this.#abortRequested = true;
    this.#wake?.();
    return true;
  }

  dispose(): void {
    this.abort();
    this.#listeners.clear();
    this.#connection = 'disconnected';
  }

  #currentTurn: string | null = null;
  /** Finished turns (the checkpoints a real backend would keep). */
  #done: string[] = [];

  /** Mirrors the agent server: back to right after `turnId` (null = start). */
  async rewind(turnId: string | null): Promise<void> {
    if (this.#connection !== 'connected') throw new GatewayDisconnectedError();
    if (this.#state === 'running') throw new GatewayBusyError();
    const i = turnId === null ? -1 : this.#done.indexOf(turnId);
    if (turnId !== null && i === -1) throw new UnknownTurnError(turnId);
    this.#done = this.#done.slice(0, i + 1);
    this.#lastQuestion = null;
    await this.#sleep(this.#stepMs);
    this.#emit({ type: 'rewound', turnId });
  }

  /** Mirrors the agent's formatAnswer(); a real backend formats server-side. */
  async answer(turnId: string, answer: QuestionAnswer): Promise<TurnResult> {
    if (this.#connection !== 'connected') throw new GatewayDisconnectedError();
    if (this.#state === 'running') throw new GatewayBusyError();
    const open = this.#lastQuestion;
    if (!open || open.turnId !== turnId) throw new UnknownQuestionError(turnId);
    const q = open.question;
    let text: string;
    if (answer.kind === 'option') {
      const opt = q.options[answer.index];
      if (!opt) throw new RangeError(`option index ${answer.index} out of range`);
      text = `${ANSWER_PREFIX} "${q.question}" -> option ${answer.index + 1}: ${opt.label}`;
    } else {
      if (!answer.text.trim()) throw new Error('free-form answer must not be empty');
      text = `${ANSWER_PREFIX} "${q.question}" -> none of the options. The user said: ${answer.text.trim()}`;
    }
    return this.prompt(text);
  }

  async prompt(text: string): Promise<TurnResult> {
    if (this.#connection !== 'connected') throw new GatewayDisconnectedError();
    if (this.#state === 'running') throw new GatewayBusyError();

    const turnId = `turn_${++this.#turnSeq}`;
    this.#currentTurn = turnId;
    this.#state = 'running';
    this.#abortRequested = false;
    this.#steerQueue = [];
    this.#lastQuestion = null;
    this.#emit({ type: 'turn_start', turnId, prompt: text });

    const steersApplied: string[] = [];
    let script = this.#scenario(text, steersApplied);
    let iterations = 0;
    let toolCalls = 0;
    let status: TurnStatus = 'completed';

    outer: for (;;) {
      const steps: ScriptStep[] = script.steps;
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i]!;
        await this.#sleep(this.#stepMs);
        if (this.#abortRequested) {
          this.#skipRemaining(turnId, steps, i, 'aborted');
          status = 'aborted';
          break outer;
        }
        if (this.#steerQueue.length > 0) {
          this.#skipRemaining(turnId, steps, i, 'steered');
          script = this.#applySteers(turnId, text, steersApplied);
          continue outer;
        }
        if (step.kind === 'narrate') {
          iterations++;
          this.#emit({ type: 'assistant_text', turnId, text: step.text });
          continue;
        }
        const callId = `call_${++this.#callSeq}`;
        this.#emit({ type: 'tool_start', turnId, callId, name: step.name, args: step.args });
        await this.#sleep(this.#toolMs);
        if (this.#abortRequested) {
          this.#emit({ type: 'tool_end', turnId, callId, name: step.name, isError: true, output: 'Aborted by user.' });
          toolCalls++;
          this.#skipRemaining(turnId, steps, i + 1, 'aborted');
          status = 'aborted';
          break outer;
        }
        toolCalls++;
        this.#emit({ type: 'tool_end', turnId, callId, name: step.name, isError: step.isError ?? false, output: step.output });
      }
      // Final model call. A steer arriving here reopens the turn.
      iterations++;
      await this.#sleep(this.#stepMs);
      if (this.#abortRequested) {
        status = 'aborted';
        break;
      }
      if (this.#steerQueue.length > 0) {
        script = this.#applySteers(turnId, text, steersApplied);
        continue;
      }
      break;
    }

    const result: TurnResult = {
      turnId,
      status,
      response: status === 'aborted' ? ABORTED : script.final,
      voiceSource: status === 'aborted' ? 'canned' : 'model',
      iterations,
      toolCalls,
      ...(status === 'completed' && script.question ? { question: script.question } : {}),
    };
    if (result.question) this.#lastQuestion = { turnId, question: result.question };
    this.#state = 'idle';
    this.#currentTurn = null;
    this.#done.push(turnId);
    this.#emit({ type: 'turn_end', turnId, result });
    return result;
  }

  #applySteers(turnId: string, prompt: string, applied: string[]) {
    const texts = this.#steerQueue.splice(0);
    applied.push(...texts);
    this.#emit({ type: 'steer_applied', turnId, texts });
    return this.#scenario(prompt, applied);
  }

  #skipRemaining(turnId: string, steps: ScriptStep[], from: number, reason: 'steered' | 'aborted') {
    for (const s of steps.slice(from)) {
      if (s.kind !== 'tool') continue;
      this.#emit({ type: 'tool_skipped', turnId, callId: `call_${++this.#callSeq}`, name: s.name, reason });
    }
  }

  #setConnection(state: ConnectionState) {
    this.#connection = state;
    this.#emit({ type: 'connection', state });
  }

  #emit(event: GatewayEvent | AgentEvent) {
    for (const l of [...this.#listeners]) l(event);
  }

  /** Interruptible by abort(). */
  #sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(t);
        this.#wake = null;
        resolve();
      };
      const t = setTimeout(done, ms);
      this.#wake = done;
    });
  }
}
