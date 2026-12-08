/**
 * One log line per finished turn, for the server logs (Railway). Metadata
 * only — never the prompt, reply or file contents.
 */

import type { TurnResult } from '@voice-coder/coding-agent';

export function turnLogLine(sessionId: string, r: TurnResult): string {
  const parts = [`[agent] ${sessionId.slice(0, 8)} ${r.turnId} ${r.status}`, `tools=${r.toolCalls}`, `voice=${r.voiceSource}`];
  if (r.question) parts.push(`question=${r.question.options.length} options`);
  else if (r.questionError) parts.push(`question rejected: ${r.questionError}`);
  if (r.error) parts.push(`error: ${r.error}`);
  return parts.join(' ');
}
