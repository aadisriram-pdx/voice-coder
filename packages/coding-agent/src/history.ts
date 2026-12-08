/**
 * LLM history validation and copying. Used to seed a session from a checkpoint
 * (AgentSession({ initialMessages })) and to hand out snapshots that later
 * turns cannot mutate.
 */
import type { Message } from './model/types.ts';

export class InvalidHistoryError extends Error {
  constructor(reason: string) {
    super(`Invalid initial history: ${reason}`);
    this.name = 'InvalidHistoryError';
  }
}

/**
 * Returns null when `messages` can be sent to the model as-is, else a reason.
 * Rules (the ones the Anthropic API enforces, plus the agent's own):
 * - starts with user, roles alternate, no empty content
 * - every tool_use is answered by a tool_result in the next (user) message
 * - every tool_result answers a tool_use in the previous (assistant) message
 * - tool_results come before text in a user message
 */
export function validateHistory(messages: readonly Message[]): string | null {
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i] as Message;
    if (m.role !== 'user' && m.role !== 'assistant') return `message ${i} has unknown role`;
    if (i === 0 && m.role !== 'user') return 'history must start with a user message';
    if (i > 0 && m.role === messages[i - 1]?.role) return `roles must alternate (message ${i})`;
    if (!Array.isArray(m.content) || m.content.length === 0) return `message ${i} has empty content`;

    if (m.role === 'assistant') {
      for (const b of m.content) {
        if (b.type !== 'text' && b.type !== 'tool_use') return `message ${i} has a ${(b as { type: string }).type} block`;
      }
      const ids = m.content.flatMap((b) => (b.type === 'tool_use' ? [b.id] : []));
      if (ids.length === 0) continue;
      const next = messages[i + 1];
      if (!next) return `tool_use in message ${i} has no tool_result`;
      const answered = new Set(next.content.flatMap((b) => (b.type === 'tool_result' ? [b.tool_use_id] : [])));
      const missing = ids.find((id) => !answered.has(id));
      if (missing) return `tool_use ${missing} in message ${i} has no tool_result`;
      continue;
    }

    let seenText = false;
    const prev = messages[i - 1];
    const asked = new Set(
      prev?.role === 'assistant' ? prev.content.flatMap((b) => (b.type === 'tool_use' ? [b.id] : [])) : [],
    );
    for (const b of m.content) {
      if (b.type === 'text') seenText = true;
      else if (b.type === 'tool_result') {
        if (seenText) return `tool_result after text in message ${i}`;
        if (!asked.has(b.tool_use_id)) return `tool_result ${b.tool_use_id} in message ${i} answers no tool_use`;
      } else return `message ${i} has a ${(b as { type: string }).type} block`;
    }
  }
  return null;
}

/** Deep copy; history objects are mutated in place by the session (trailing user merges). */
export function cloneHistory(messages: readonly Message[]): Message[] {
  return structuredClone(messages) as Message[];
}
