import {
  AgentBusyError,
  type AgentEvent,
  type AgentEventListener,
  type SessionState,
  type TurnResult,
  type TurnStatus,
} from './contract.ts';
import type {
  AssistantBlock,
  Message,
  ModelClient,
  ToolResultBlock,
  ToolSchema,
  ToolUseBlock,
  UserBlock,
} from './model/types.ts';
import { InvalidHistoryError, cloneHistory, validateHistory } from './history.ts';
import { STEER_PREFIX, VOICE_REWRITE_QUESTION_NOTE, VOICE_REWRITE_SYSTEM_PROMPT, buildSystemPrompt } from './prompt.ts';
import { capVoice, heuristicVoice, parseFinalMessage, toSpeakable, type DualResponse } from './response/dual.ts';
import { parseQuestion, type AgentQuestion } from './response/question.ts';
import { defaultTools } from './tools/index.ts';
import { errorMessage, type AgentTool } from './tools/types.ts';

export interface AgentSessionOptions {
  /** Absolute project directory the tools operate in. */
  cwd: string;
  model: ModelClient;
  /** Defaults to the pi set: read, write, edit, bash. */
  tools?: AgentTool[];
  /** Hard cap on model calls per turn. Default 50. */
  maxIterations?: number;
  /** Appended to the system prompt (project conventions etc.). */
  systemPromptExtra?: string;
  /**
   * How to produce voice text when the model omits <voice_response>:
   * "rewrite" = one extra tool-less model call (falls back to heuristic on failure),
   * "heuristic" = deterministic first-sentences extraction only.
   */
  voiceFallback?: 'rewrite' | 'heuristic';
  /** Injected clock for deterministic prompts in tests. */
  now?: () => Date;
  /**
   * Seed history, e.g. a checkpoint's messagesSnapshot() when forking.
   * Validated (throws InvalidHistoryError) and deep-copied; the caller's array is never mutated.
   */
  initialMessages?: readonly Message[];
  /** Prefix for turn ids ("r1-" -> "r1-turn-1"), so a forked session's turns never collide with the original's. */
  turnIdPrefix?: string;
}

const CANNED: Record<Exclude<TurnStatus, 'completed'>, (detail: string) => DualResponse> = {
  aborted: () => ({ text: 'Stopped at your request.', voice: 'Okay, stopped.' }),
  error: (detail) => ({
    text: `The turn failed: ${detail}`,
    voice: 'Something went wrong on my side. The details are in the app.',
  }),
  max_iterations: (detail) => ({
    text: `Stopped after ${detail} model calls without finishing. Ask me to continue if you want me to keep going.`,
    voice: 'I hit my step limit before finishing. Should I keep going?',
  }),
};

type Final = {
  kind: 'final';
  response: DualResponse;
  voiceSource: TurnResult['voiceSource'];
  question?: AgentQuestion;
  questionError?: string;
};
type Outcome =
  | Final
  | { kind: 'aborted' }
  | { kind: 'max_iterations' };

export class AgentSession {
  readonly cwd: string;
  readonly #model: ModelClient;
  readonly #tools: Map<string, AgentTool>;
  readonly #schemas: ToolSchema[];
  readonly #system: string;
  readonly #maxIterations: number;
  readonly #voiceFallback: 'rewrite' | 'heuristic';

  #messages: Message[] = [];
  #state: SessionState = 'idle';
  #steerQueue: string[] = [];
  #abort: AbortController | null = null;
  #turnId: string | null = null;
  #turnCounter = 0;
  readonly #turnIdPrefix: string;
  #listeners = new Set<AgentEventListener>();

  constructor(options: AgentSessionOptions) {
    this.cwd = options.cwd;
    this.#model = options.model;
    const tools = options.tools ?? defaultTools();
    this.#tools = new Map(tools.map((t) => [t.name, t]));
    this.#schemas = tools.map((t) => t.schema);
    this.#maxIterations = options.maxIterations ?? 50;
    this.#voiceFallback = options.voiceFallback ?? 'rewrite';
    this.#turnIdPrefix = options.turnIdPrefix ?? '';
    if (options.initialMessages) {
      const reason = validateHistory(options.initialMessages);
      if (reason) throw new InvalidHistoryError(reason);
      this.#messages = cloneHistory(options.initialMessages);
    }
    this.#system = buildSystemPrompt({
      cwd: options.cwd,
      date: (options.now ?? (() => new Date()))(),
      ...(options.systemPromptExtra ? { extra: options.systemPromptExtra } : {}),
    });
  }

  get state(): SessionState {
    return this.#state;
  }

  get systemPrompt(): string {
    return this.#system;
  }

  /** LLM-facing history (owned by the agent; middleware keeps its own transcript). */
  get messages(): readonly Message[] {
    return this.#messages;
  }

  /** Deep copy of the history, safe to store (e.g. in a checkpoint) and to pass as initialMessages. */
  messagesSnapshot(): Message[] {
    return cloneHistory(this.#messages);
  }

  subscribe(listener: AgentEventListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Queue a mid-turn instruction. Returns false when idle (use prompt()) or text is blank. */
  steer(text: string): boolean {
    const trimmed = text.trim();
    if (this.#state !== 'running' || !trimmed || !this.#turnId) return false;
    this.#steerQueue.push(trimmed);
    this.#emit({ type: 'steer_queued', turnId: this.#turnId, text: trimmed });
    return true;
  }

  /** Abort the running turn. Returns false when idle. */
  abort(): boolean {
    if (this.#state !== 'running' || !this.#abort) return false;
    this.#abort.abort();
    return true;
  }

  async prompt(text: string): Promise<TurnResult> {
    if (this.#state === 'running') throw new AgentBusyError();
    const trimmed = text.trim();
    if (!trimmed) throw new Error('prompt text must not be empty');

    const turnId = `${this.#turnIdPrefix}turn-${++this.#turnCounter}`;
    const controller = new AbortController();
    this.#state = 'running';
    this.#turnId = turnId;
    this.#abort = controller;
    this.#steerQueue = [];
    this.#emit({ type: 'turn_start', turnId, prompt: trimmed });

    const stats = { iterations: 0, toolCalls: 0 };
    let result: TurnResult;
    try {
      const outcome = await this.#run(turnId, trimmed, controller.signal, stats);
      result =
        outcome.kind === 'final'
          ? {
              turnId,
              status: 'completed',
              response: outcome.response,
              voiceSource: outcome.voiceSource,
              ...(outcome.question ? { question: outcome.question } : {}),
              ...(outcome.questionError ? { questionError: outcome.questionError } : {}),
              ...stats,
            }
          : outcome.kind === 'aborted'
            ? { turnId, status: 'aborted', response: CANNED.aborted(''), voiceSource: 'canned', ...stats }
            : {
                turnId,
                status: 'max_iterations',
                response: CANNED.max_iterations(String(this.#maxIterations)),
                voiceSource: 'canned',
                ...stats,
              };
    } catch (err) {
      const msg = errorMessage(err);
      result = controller.signal.aborted
        ? { turnId, status: 'aborted', response: CANNED.aborted(''), voiceSource: 'canned', ...stats }
        : { turnId, status: 'error', error: msg, response: CANNED.error(msg), voiceSource: 'canned', ...stats };
    } finally {
      // Back to idle BEFORE turn_end so listeners can immediately prompt() again.
      this.#state = 'idle';
      this.#abort = null;
      this.#turnId = null;
      this.#steerQueue = [];
    }
    this.#emit({ type: 'turn_end', turnId, result });
    return result;
  }

  // ---------------------------------------------------------------- loop

  async #run(
    turnId: string,
    prompt: string,
    signal: AbortSignal,
    stats: { iterations: number; toolCalls: number },
  ): Promise<Outcome> {
    this.#appendUser([{ type: 'text', text: prompt }]);

    for (;;) {
      if (signal.aborted) return { kind: 'aborted' };
      if (stats.iterations >= this.#maxIterations) return { kind: 'max_iterations' };
      this.#drainSteering(turnId);

      stats.iterations++;
      const response = await this.#model.complete({
        system: this.#system,
        messages: this.#messages,
        tools: this.#schemas,
        signal,
      });
      if (signal.aborted) return { kind: 'aborted' };

      const content = response.content.filter((b) => b.type !== 'text' || b.text.trim().length > 0);
      if (content.length === 0) content.push({ type: 'text', text: '(empty response)' });
      this.#messages.push({ role: 'assistant', content });

      const toolUses = content.filter((b): b is ToolUseBlock => b.type === 'tool_use');
      const text = joinText(content);

      if (toolUses.length === 0) {
        // Steering that landed during the model call supersedes this reply.
        if (this.#steerQueue.length > 0) continue;
        const final = await this.#finalize(text, signal);
        if (signal.aborted) return { kind: 'aborted' };
        if (this.#steerQueue.length > 0) continue;
        return final;
      }

      if (text) this.#emit({ type: 'assistant_text', turnId, text });

      const results: ToolResultBlock[] = [];
      for (const call of toolUses) {
        if (signal.aborted) {
          results.push(skipped(call, 'Aborted by user before this tool ran.'));
          this.#emit({ type: 'tool_skipped', turnId, callId: call.id, name: call.name, reason: 'aborted' });
          continue;
        }
        if (this.#steerQueue.length > 0) {
          results.push(skipped(call, 'Skipped: the user sent a new instruction before this tool ran.'));
          this.#emit({ type: 'tool_skipped', turnId, callId: call.id, name: call.name, reason: 'steered' });
          continue;
        }
        this.#emit({ type: 'tool_start', turnId, callId: call.id, name: call.name, args: call.input });
        const tool = this.#tools.get(call.name);
        const r = tool
          ? await tool.run(call.input, { cwd: this.cwd, signal })
          : { output: `Unknown tool "${call.name}". Available: ${[...this.#tools.keys()].join(', ')}.`, isError: true };
        stats.toolCalls++;
        this.#emit({ type: 'tool_end', turnId, callId: call.id, name: call.name, isError: r.isError, output: r.output });
        results.push({ type: 'tool_result', tool_use_id: call.id, content: r.output, ...(r.isError ? { is_error: true } : {}) });
      }
      // Invariant: every tool_use gets a tool_result, even on abort — keeps history valid for the next turn.
      this.#appendUser(results);
    }
  }

  async #finalize(raw: string, signal: AbortSignal): Promise<Final> {
    const parsed = parseFinalMessage(raw);
    const q = parseQuestion(raw);
    const extra =
      q.kind === 'ok' ? { question: q.question } : q.kind === 'invalid' ? { questionError: q.reason } : {};
    const final = (voice: string, voiceSource: Final['voiceSource']): Final => ({
      kind: 'final',
      response: { text: parsed.text, voice },
      voiceSource,
      ...extra,
    });
    if (parsed.voice) return final(parsed.voice, 'model');

    if (this.#voiceFallback === 'rewrite' && parsed.text) {
      try {
        const res = await this.#model.complete({
          system: q.kind === 'ok' ? `${VOICE_REWRITE_SYSTEM_PROMPT}\n${VOICE_REWRITE_QUESTION_NOTE}` : VOICE_REWRITE_SYSTEM_PROMPT,
          messages: [{ role: 'user', content: [{ type: 'text', text: parsed.text }] }],
          tools: [],
          maxTokens: 400,
          signal,
        });
        const voice = capVoice(toSpeakable(joinText(res.content)));
        if (voice) return final(voice, 'rewrite');
      } catch {
        /* fall through to heuristic */
      }
    }
    return final(heuristicVoice(parsed.text), 'heuristic');
  }

  #drainSteering(turnId: string): void {
    if (this.#steerQueue.length === 0) return;
    const texts = this.#steerQueue.splice(0);
    this.#appendUser(texts.map((t) => ({ type: 'text', text: `${STEER_PREFIX}: ${t}` })));
    this.#emit({ type: 'steer_applied', turnId, texts });
  }

  /** Merge into a trailing user message so roles always alternate (tool_results stay first). */
  #appendUser(blocks: UserBlock[]): void {
    const last = this.#messages.at(-1);
    if (last?.role === 'user') last.content.push(...blocks);
    else this.#messages.push({ role: 'user', content: blocks });
  }

  #emit(event: AgentEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        /* a faulty listener must not break the agent loop */
      }
    }
  }
}

function joinText(blocks: readonly AssistantBlock[]): string {
  return blocks
    .filter((b) => b.type === 'text')
    .map((b) => (b as { text: string }).text)
    .join('\n')
    .trim();
}

function skipped(call: ToolUseBlock, reason: string): ToolResultBlock {
  return { type: 'tool_result', tool_use_id: call.id, content: reason, is_error: true };
}
