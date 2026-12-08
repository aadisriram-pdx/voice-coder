import {
  ModelError,
  type AssistantBlock,
  type ModelClient,
  type ModelRequest,
  type ModelResponse,
  type StopReason,
} from './types.ts';

export const ANTHROPIC_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type AnthropicEffort = (typeof ANTHROPIC_EFFORTS)[number];
export const isAnthropicEffort = (v: unknown): v is AnthropicEffort =>
  typeof v === 'string' && (ANTHROPIC_EFFORTS as readonly string[]).includes(v);

export interface AnthropicClientOptions {
  apiKey: string;
  model?: string;
  /** Sent as output_config.effort. Defaults to DEFAULT_ANTHROPIC_EFFORT; null omits it (models without effort support). */
  effort?: AnthropicEffort | null;
  baseUrl?: string;
  maxTokens?: number;
  /** Injected for tests. */
  fetch?: typeof fetch;
}

export const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-5-5';
/** Low by default to keep dev usage cheap; raise per deployment via options/AGENT_EFFORT. */
export const DEFAULT_ANTHROPIC_EFFORT: AnthropicEffort = 'low';
const API_VERSION = '2023-06-01';

type RawBlock = { type: string; [k: string]: unknown };
type RawResponse = {
  content?: RawBlock[];
  stop_reason?: string | null;
  usage?: { input_tokens?: number; output_tokens?: number };
};

const STOP_REASONS = new Set<StopReason>(['end_turn', 'tool_use', 'max_tokens', 'stop_sequence', 'refusal']);

export function createAnthropicClient(options: AnthropicClientOptions): ModelClient {
  if (!options.apiKey) throw new Error('createAnthropicClient: apiKey is required');
  const model = options.model ?? DEFAULT_ANTHROPIC_MODEL;
  const effort = options.effort === null ? null : (options.effort ?? DEFAULT_ANTHROPIC_EFFORT);
  if (effort !== null && !isAnthropicEffort(effort)) throw new Error(`createAnthropicClient: invalid effort "${String(effort)}"`);
  const baseUrl = (options.baseUrl ?? 'https://api.anthropic.com').replace(/\/+$/, '');
  const defaultMaxTokens = options.maxTokens ?? 8192;
  const doFetch = options.fetch ?? fetch;

  return {
    async complete(request: ModelRequest): Promise<ModelResponse> {
      const body: Record<string, unknown> = {
        model,
        max_tokens: request.maxTokens ?? defaultMaxTokens,
        // Cache the (static) system prompt + tool block across loop iterations.
        system: [{ type: 'text', text: request.system, cache_control: { type: 'ephemeral' } }],
        messages: request.messages,
      };
      if (effort) body.output_config = { effort };
      if (request.tools.length > 0) body.tools = request.tools;

      const res = await doFetch(`${baseUrl}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': options.apiKey,
          'anthropic-version': API_VERSION,
        },
        body: JSON.stringify(body),
        ...(request.signal ? { signal: request.signal } : {}),
      });

      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new ModelError(`Anthropic API error ${res.status}: ${detail.slice(0, 500)}`, res.status);
      }

      const json = (await res.json()) as RawResponse;
      const content: AssistantBlock[] = [];
      for (const block of json.content ?? []) {
        if (block.type === 'text' && typeof block.text === 'string') {
          content.push({ type: 'text', text: block.text });
        } else if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
          content.push({ type: 'tool_use', id: block.id, name: block.name, input: block.input ?? {} });
        }
        // thinking / other block types are not part of the agent contract; dropped.
      }

      const raw = json.stop_reason ?? 'other';
      const stopReason: StopReason = STOP_REASONS.has(raw as StopReason) ? (raw as StopReason) : 'other';
      const usage = json.usage
        ? { inputTokens: json.usage.input_tokens ?? 0, outputTokens: json.usage.output_tokens ?? 0 }
        : undefined;

      return usage ? { content, stopReason, usage } : { content, stopReason };
    },
  };
}
