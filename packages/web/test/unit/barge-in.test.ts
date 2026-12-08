/**
 * Voice barge-in: the echo guard (pure) and the controller behaviour with the
 * real MockGateway and fake speech. The user always wins over playback.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isLikelyEcho, recentlyPlayed } from '../../src/app/barge-in.ts';
import { AppController, voicePhase } from '../../src/app/controller.ts';
import { MockGateway } from '../../src/gateway/mock-gateway.ts';
import { FakeSpeechInput, FakeSpeechOutput } from '../../src/speech/fake-speech.ts';
import { splitWords } from '../../src/speech/types.ts';
import { waitFor } from './helpers.ts';

test('echo guard: only words the agent just played count as echo', () => {
  const words = splitWords('All fifty one tests pass in the coding agent package. Nothing is failing.');
  const played = recentlyPlayed(words, 5);
  assert.ok(isLikelyEcho('fifty one tests', played));
  assert.ok(isLikelyEcho('Tests, pass!', played));
  assert.ok(!isLikelyEcho('wait use postgres', played));
  assert.ok(!isLikelyEcho('failing', played), 'words far ahead of playback are not echo yet');
  assert.ok(isLikelyEcho('   ', played), 'nothing heard is never a barge-in');
});

async function speaking(opts: { prompt?: string; bargeIn?: boolean } = {}) {
  const gateway = new MockGateway({ stepMs: 0, toolMs: 0, connectMs: 0 });
  const speechIn = new FakeSpeechInput();
  const speechOut = new FakeSpeechOutput(400);
  const c = new AppController({ gateway, speechIn, speechOut, initialMode: 'voice', progressUpdates: false, ...(opts.bargeIn === false ? { bargeIn: false } : {}) });
  await c.start();
  c.submit(opts.prompt ?? 'run the tests', 'text');
  await waitFor(() => voicePhase(c.getState()) === 'speaking');
  return { c, gateway, speechIn, speechOut };
}

test('the mic is armed while a reply plays, and only then', async () => {
  const { c, speechIn } = await speaking();
  assert.equal(c.getState().mic, 'armed');
  assert.ok(speechIn.listening);
  c.skip();
  assert.equal(c.getState().mic, 'off');
  assert.equal(speechIn.listening, false);
});

test('talking over the reply pauses it and the utterance becomes the next prompt', async () => {
  const { c, speechIn, speechOut } = await speaking();
  speechIn.say('wait, use postgres instead');
  assert.equal(voicePhase(c.getState()), 'listening');
  assert.equal(c.getState().partial, 'wait, use postgres instead');
  assert.ok(speechOut.paused, 'playback paused at the first real word');
  speechIn.stop(); // Deepgram endpointing ends the utterance
  assert.equal(c.getState().playback?.finished, true, 'the interrupted reply is dropped');
  assert.equal(c.getState().agent, 'running');
  const users = c.getState().conversation.items.filter((i) => i.kind === 'user');
  assert.deepEqual(users.at(-1), { ...users.at(-1), text: 'wait, use postgres instead', via: 'voice' });
});

test('the agent hearing itself does not interrupt; a false alarm resumes playback', async () => {
  const { c, speechIn, speechOut } = await speaking();
  await waitFor(() => (c.getState().playback?.spoken ?? -1) >= 2);
  speechIn.say('all fifty one');
  assert.equal(voicePhase(c.getState()), 'speaking', 'echo ignored');
  assert.equal(speechOut.paused, false);
  speechIn.stop();
  assert.equal(c.getState().mic, 'armed', 're-armed after an echo-only utterance');

  speechIn.say('hmm');
  assert.equal(voicePhase(c.getState()), 'listening');
  assert.ok(speechOut.paused);
  speechIn.say(''); // nothing real came of it
  speechIn.stop();
  assert.equal(voicePhase(c.getState()), 'speaking', 'playback resumes');
  assert.equal(speechOut.paused, false);
});

test('"stop" over a reply silences it without sending a prompt', async () => {
  const { c, speechIn } = await speaking();
  await waitFor(() => (c.getState().playback?.spoken ?? -1) >= 0);
  const before = c.getState().conversation.items.length;
  speechIn.say('Stop.');
  speechIn.stop();
  assert.equal(c.getState().playback?.finished, true);
  assert.equal(c.getState().agent, 'idle');
  assert.equal(c.getState().conversation.items.length, before);
});

test('option numbers over a question count as the user (answer mid-read)', async () => {
  const q = await speaking({ prompt: 'the checkout tests are flaky' });
  await waitFor(() => (q.c.getState().playback?.spoken ?? -1) >= 0);
  q.speechIn.say('two');
  assert.equal(voicePhase(q.c.getState()), 'listening');
  q.speechIn.stop();
  assert.equal(q.c.getState().question, null, 'answered mid-read');
  await waitFor(() => /Retry the confirm click/.test(q.c.getState().conversation.lastResult?.response.text ?? ''));
});

test('bargeIn: false keeps the mic closed during playback (tap still interrupts)', async () => {
  const { c, speechIn } = await speaking({ bargeIn: false });
  assert.equal(c.getState().mic, 'off');
  assert.equal(speechIn.listening, false);
  c.startListening();
  assert.equal(c.getState().playback?.finished, true);
  c.cancelListening();
});
