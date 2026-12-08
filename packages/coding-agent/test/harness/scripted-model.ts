import type {
  AssistantBlock,
  ModelClient,
  ModelRequest,
  ModelResponse,
  ToolUseBlock,
} from '../../src/model/types.ts';

/** A step is a canned response or a function (to assert on / react to the request). */
export type Step = ModelResponse | ((req: ModelRequest, callIndex: number) => ModelResponse | Promise<ModelResponse>);

export type RecordedRequest = Omit<ModelRequest, 'signal'>;

/**
 * Deterministic stand-in for an LLM. Records a deep snapshot of every request
 * (the session mutates its history afterwards) and replays steps in order.
 */
export class ScriptedModel implements ModelClient {
  readonly requests: RecordedRequest[] = [];
  readonly signals: (AbortSignal | undefined)[] = [];
  readonly #steps: Step[];
  #next = 0;

  constructor(steps: Step[]) {
    this.#steps = [...steps];
  }

  get callCount(): number {
    return this.#next;
  }

  get remainingSteps(): number {
    return this.#steps.length - this.#next;
  }

  async complete(req: ModelRequest): Promise<ModelResponse> {
    const { signal, ...rest } = req;
    this.requests.push(structuredClone(rest));
    this.signals.push(signal);
    const index = this.#next++;
    const step = this.#steps[index];
    if (!step) throw new Error(`ScriptedModel: no scripted step for call #${index}`);
    return typeof step === 'function' ? step(req, index) : structuredClone(step);
  }
}

let idCounter = 0;
export function call(name: string, input: unknown, id = `toolu_${++idCounter}`): ToolUseBlock {
  return { type: 'tool_use', id, name, input };
}

export function toolTurn(...blocks: AssistantBlock[]): ModelResponse {
  return { content: blocks, stopReason: 'tool_use' };
}

export function say(text: string): AssistantBlock {
  return { type: 'text', text };
}

export function finalReply(text: string, voice: string): ModelResponse {
  return {
    content: [{ type: 'text', text: `<text_response>\n${text}\n</text_response>\n<voice_response>\n${voice}\n</voice_response>` }],
    stopReason: 'end_turn',
  };
}

export function plainReply(text: string): ModelResponse {
  return { content: [{ type: 'text', text }], stopReason: 'end_turn' };
}

/** Simulates a slow model call that only ends when the turn is aborted (like fetch). */
export function hangUntilAborted(req: ModelRequest): Promise<ModelResponse> {
  return new Promise((_, reject) => {
    const signal = req.signal;
    if (!signal) return reject(new Error('hangUntilAborted: no signal passed to model'));
    const fail = () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
    if (signal.aborted) fail();
    else signal.addEventListener('abort', fail, { once: true });
  });
}
