/**
 * Model port. Provider-neutral shapes (they happen to mirror the Anthropic
 * Messages API, which keeps the adapter trivial). The agent loop depends only
 * on this file — never on a concrete provider.
 */

export type TextBlock = { type: 'text'; text: string };
export type ToolUseBlock = { type: 'tool_use'; id: string; name: string; input: unknown };
export type ToolResultBlock = {
  type: 'tool_result';
  tool_use_id: string;
  content: string;
  is_error?: boolean;
};

export type AssistantBlock = TextBlock | ToolUseBlock;
export type UserBlock = TextBlock | ToolResultBlock;

export type UserMessage = { role: 'user'; content: UserBlock[] };
export type AssistantMessage = { role: 'assistant'; content: AssistantBlock[] };
export type Message = UserMessage | AssistantMessage;

export type ToolSchema = {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
};

export type StopReason =
  | 'end_turn'
  | 'tool_use'
  | 'max_tokens'
  | 'stop_sequence'
  | 'refusal'
  | 'other';

export interface ModelRequest {
  system: string;
  messages: readonly Message[];
  tools: readonly ToolSchema[];
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface ModelResponse {
  content: AssistantBlock[];
  stopReason: StopReason;
  usage?: ModelUsage;
}

export interface ModelClient {
  complete(request: ModelRequest): Promise<ModelResponse>;
}

export class ModelError extends Error {
  readonly status: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'ModelError';
    this.status = status;
  }
}
