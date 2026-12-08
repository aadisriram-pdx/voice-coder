import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TurnResult } from '@voice-coder/coding-agent';
import { turnLogLine } from '../src/turn-log.ts';

const base: TurnResult = {
  turnId: 'turn-3',
  status: 'completed',
  response: { text: 'SECRET TEXT', voice: 'secret voice' },
  voiceSource: 'model',
  iterations: 2,
  toolCalls: 4,
};

test('turn log line: metadata only, question outcome visible', () => {
  const ok = turnLogLine('abcdef0123456789', { ...base, question: { question: 'Q?', options: [{ label: 'A', recommended: true }, { label: 'B', recommended: false }] } });
  assert.equal(ok, '[agent] abcdef01 turn-3 completed tools=4 voice=model question=2 options');
  const bad = turnLogLine('abcdef0123456789', { ...base, questionError: 'ask_user needs 2 to 6 options' });
  assert.match(bad, /question rejected: ask_user needs 2 to 6 options$/);
  assert.doesNotMatch(ok + bad, /SECRET|secret|Q\?/);
});
