/**
 * Contract tests for AgentGateway. Written against the interface; run here on
 * MockGateway. The WebSocket adapter must pass the same suite.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MockGateway } from '../../src/gateway/mock-gateway.ts';
import { GatewayBusyError, GatewayDisconnectedError, UnknownQuestionError, type AgentGateway } from '../../src/gateway/types.ts';
import { nextEvent, record } from './helpers.ts';

async function connected(): Promise<AgentGateway> {
  const gw = new MockGateway({ stepMs: 0, toolMs: 0, connectMs: 0 });
  await gw.connect();
  return gw;
}

test('connect emits connecting then connected', async () => {
  const gw = new MockGateway({ connectMs: 0 });
  const rec = record(gw);
  await gw.connect();
  assert.deepEqual(rec.events, [
    { type: 'connection', state: 'connecting' },
    { type: 'connection', state: 'connected' },
  ]);
});

test('prompt before connect rejects', async () => {
  const gw = new MockGateway();
  await assert.rejects(gw.prompt('hi'), GatewayDisconnectedError);
});

test('full turn: ordered events, paired tool calls, result equals turn_end payload', async () => {
  const gw = await connected();
  const rec = record(gw);
  const result = await gw.prompt('fix the bash env leak');

  const types = rec.types();
  assert.equal(types[0], 'turn_start');
  assert.equal(types.at(-1), 'turn_end');
  const starts = rec.events.filter((e) => e.type === 'tool_start');
  const ends = rec.events.filter((e) => e.type === 'tool_end');
  assert.equal(starts.length, 3);
  assert.deepEqual(
    starts.map((s) => s.callId),
    ends.map((e) => e.callId),
  );
  const end = rec.events.at(-1);
  assert.ok(end?.type === 'turn_end');
  assert.deepEqual(end.result, result);
  assert.equal(result.status, 'completed');
  assert.equal(result.toolCalls, 3);
  assert.ok(result.response.voice.length > 0 && !/[`/]/.test(result.response.voice), 'voice has no code or paths');
});

test('state is idle before turn_end is emitted, so a listener can prompt again', async () => {
  const gw = await connected();
  const rec = record(gw);
  let second: Promise<unknown> | null = null;
  gw.subscribe((e) => {
    if (e.type === 'turn_end' && !second) second = gw.prompt('run the tests');
  });
  await gw.prompt('explain the contract');
  assert.equal(rec.stateAt.find((s) => s.type === 'turn_end')?.state, 'idle');
  assert.ok(second);
  await second;
});

test('busy: prompt rejects while running; steer/abort return false when idle', async () => {
  const gw = await connected();
  assert.equal(gw.steer('x'), false);
  assert.equal(gw.abort(), false);
  const p = gw.prompt('run the tests');
  await assert.rejects(gw.prompt('again'), GatewayBusyError);
  await p;
});

test('steer mid-turn skips remaining tools as steered and re-plans', async () => {
  const gw = await connected();
  const rec = record(gw);
  const p = gw.prompt('fix the bash env leak');
  await nextEvent(gw, 'tool_start');
  assert.equal(gw.steer('use an allowlist instead'), true);
  const result = await p;

  const skipped = rec.events.filter((e) => e.type === 'tool_skipped');
  assert.ok(skipped.length >= 1);
  assert.ok(skipped.every((s) => s.type === 'tool_skipped' && s.reason === 'steered'));
  const applied = rec.events.find((e) => e.type === 'steer_applied');
  assert.deepEqual(applied && applied.type === 'steer_applied' && applied.texts, ['use an allowlist instead']);
  assert.ok(rec.types().indexOf('steer_queued') < rec.types().indexOf('steer_applied'));
  assert.equal(result.status, 'completed');
  assert.match(result.response.text, /allowlist/);
});

test('abort mid-tool ends the running tool, skips the rest, resolves aborted with canned voice', async () => {
  const gw = new MockGateway({ stepMs: 0, toolMs: 50, connectMs: 0 });
  await gw.connect();
  const rec = record(gw);
  const p = gw.prompt('fix the bash env leak');
  await nextEvent(gw, 'tool_start');
  assert.equal(gw.abort(), true);
  const result = await p;

  assert.equal(result.status, 'aborted');
  assert.equal(result.voiceSource, 'canned');
  const firstEnd = rec.events.find((e) => e.type === 'tool_end');
  assert.ok(firstEnd?.type === 'tool_end' && firstEnd.isError);
  const skipped = rec.events.filter((e) => e.type === 'tool_skipped');
  assert.equal(skipped.length, 2);
  assert.ok(skipped.every((s) => s.type === 'tool_skipped' && s.reason === 'aborted'));
  assert.equal(gw.sessionState, 'idle');
});

test('a turn that ends with a question carries it on the result', async () => {
  const gw = await connected();
  const r = await gw.prompt('the checkout tests are flaky');
  assert.equal(r.status, 'completed');
  assert.equal(r.question?.options.length, 3);
  assert.equal(r.question?.options.filter((o) => o.recommended).length, 1);
  assert.ok(!/How should I fix/.test(r.response.voice), 'voice is the lead-in only; the question travels separately');
});

test('answer(): routes like prompt, only for the latest question, and closes it', async () => {
  const gw = await connected();
  await assert.rejects(gw.answer('turn_1', { kind: 'option', index: 0 }), UnknownQuestionError);
  const asked = await gw.prompt('the checkout tests are flaky');
  const rec = record(gw);

  const answered = await gw.answer(asked.turnId, { kind: 'option', index: 1 });
  const start = rec.events[0];
  assert.ok(start?.type === 'turn_start');
  assert.match(start.prompt, /^\[Answer to your question\] "How should I fix the race\?" -> option 2: Retry the confirm click$/);
  assert.equal(answered.status, 'completed');
  assert.match(answered.response.text, /Retry the confirm click/);
  assert.equal(answered.question, undefined);
  await assert.rejects(gw.answer(asked.turnId, { kind: 'option', index: 0 }), UnknownQuestionError, 'answered questions are closed');
});

test('answer(): free-form answers, busy and range errors', async () => {
  const gw = await connected();
  const asked = await gw.prompt('the checkout tests are flaky');
  await assert.rejects(gw.answer(asked.turnId, { kind: 'option', index: 3 }), RangeError);
  const p = gw.answer(asked.turnId, { kind: 'other', text: 'bump the timeout' });
  await assert.rejects(gw.answer(asked.turnId, { kind: 'other', text: 'again' }), GatewayBusyError);
  const r = await p;
  assert.match(r.response.text, /bump the timeout/);
});
