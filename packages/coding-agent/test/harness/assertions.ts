import assert from 'node:assert/strict';
import type { AgentEvent } from '../../src/contract.ts';
import type { Message } from '../../src/model/types.ts';
import type { AgentSession } from '../../src/session.ts';

export function recordEvents(session: AgentSession): AgentEvent[] {
  const events: AgentEvent[] = [];
  session.subscribe((e) => events.push(e));
  return events;
}

/**
 * History invariants the Anthropic API enforces; asserting them catches the
 * class of bugs where an abort/steer leaves the conversation unsendable.
 */
export function assertValidHistory(messages: readonly Message[]): void {
  assert.ok(messages.length > 0, 'history is empty');
  assert.equal(messages[0]?.role, 'user', 'history must start with a user message');
  for (let i = 1; i < messages.length; i++) {
    assert.notEqual(messages[i]?.role, messages[i - 1]?.role, `roles must alternate (index ${i})`);
  }
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i] as Message;
    assert.ok(m.content.length > 0, `message ${i} has empty content`);
    if (m.role !== 'assistant') continue;
    const ids = m.content.flatMap((b) => (b.type === 'tool_use' ? [b.id] : []));
    if (ids.length === 0) continue;
    const next = messages[i + 1];
    assert.ok(next && next.role === 'user', `tool_use at ${i} must be followed by a user message`);
    const resultIds = next.content.flatMap((b) => (b.type === 'tool_result' ? [b.tool_use_id] : []));
    assert.deepEqual([...resultIds].sort(), [...ids].sort(), `tool_use ids at ${i} must all have tool_results`);
    const firstNonResult = next.content.findIndex((b) => b.type !== 'tool_result');
    if (firstNonResult !== -1) {
      assert.ok(
        next.content.slice(firstNonResult).every((b) => b.type !== 'tool_result'),
        'tool_result blocks must precede text in a user message',
      );
    }
  }
}

/** Voice text must be TTS-safe: no code fences, backticks, markdown, or URLs. */
export function assertSpeakable(voice: string): void {
  assert.ok(voice.trim().length > 0, 'voice is empty');
  assert.doesNotMatch(voice, /```|`/, 'voice contains code markers');
  assert.doesNotMatch(voice, /https?:\/\//, 'voice contains a URL');
  assert.doesNotMatch(voice, /^\s*([-*#]|\d+\.)\s/m, 'voice contains markdown list/header');
  assert.doesNotMatch(voice, /\n/, 'voice contains line breaks');
}

export function lastUserTexts(messages: readonly Message[]): string[] {
  const last = [...messages].reverse().find((m) => m.role === 'user');
  return last ? last.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])) : [];
}
