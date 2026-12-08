/**
 * The client middleware inside the AppController: built-in commands, recap
 * (instant, deterministic or prefetched model text), and the progress loop
 * (announce on prompt, update after silence). Fake clock, fake speech,
 * real MockGateway.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ProgressRequest, RecapRequest } from '@voice-coder/middleware';
import { AppController, voicePhase, type Mode } from '../../src/app/controller.ts';
import { MockGateway } from '../../src/gateway/mock-gateway.ts';
import { FakeSpeechInput, FakeSpeechOutput } from '../../src/speech/fake-speech.ts';
import { waitFor } from './helpers.ts';

function setup(opts: { toolMs?: number; mode?: Mode; summarizer?: (r: RecapRequest) => Promise<string>; ackWriter?: (p: string) => Promise<string>; progressWriter?: (r: ProgressRequest) => Promise<string> } = {}) {
  let now = 0;
  const gateway = new MockGateway({ stepMs: 0, toolMs: opts.toolMs ?? 0, connectMs: 0 });
  const speechIn = new FakeSpeechInput();
  const speechOut = new FakeSpeechOutput(0);
  const c = new AppController({
    gateway,
    speechIn,
    speechOut,
    initialMode: opts.mode ?? 'voice',
    tickMs: 0,
    now: () => now,
    progressIntervalMs: 5000,
    recapSummarizer: opts.summarizer ?? null,
    ackWriter: opts.ackWriter ?? null,
    progressWriter: opts.progressWriter ?? null,
  });
  return { c, gateway, speechIn, speechOut, advance: (ms: number) => (now += ms) };
}

const idle = (c: AppController) => waitFor(() => c.getState().agent === 'idle' && !c.getState().announcement && c.getState().playback?.finished !== false);

test('a prompt is acknowledged at once ("On it — fixing …"), before the agent replies', async () => {
  const { c, speechOut } = setup();
  await c.start();
  c.submit('Please fix the bash env leak', 'voice');
  assert.equal(speechOut.spoken[0], 'On it — fixing the bash env leak.');
  await idle(c);
  assert.match(speechOut.spoken.at(-1)!, /updated the bash tool/, 'the reply follows');
});

test('the acknowledgement is the model\'s sentence when it arrives in time; built in when it is late or fails', async () => {
  const fast = setup({ toolMs: 200, ackWriter: async (p) => (assert.equal(p, 'I want to build a weather app'), 'On it, starting your weather app now.') });
  await fast.c.start();
  fast.c.submit('I want to build a weather app', 'voice');
  await waitFor(() => fast.speechOut.spoken.length > 0);
  assert.equal(fast.speechOut.spoken[0], 'On it, starting your weather app now.');
  fast.c.abort();

  const failing = setup({ toolMs: 200, ackWriter: async () => Promise.reject(new Error('502')) });
  await failing.c.start();
  failing.c.submit('I want to build a weather app', 'voice');
  await waitFor(() => failing.speechOut.spoken.length > 0);
  assert.equal(failing.speechOut.spoken[0], 'On it — building a weather app.');
  failing.c.abort();

  // Slower than the reply: never talks over it.
  const slow = setup({ ackWriter: () => new Promise((r) => setTimeout(() => r('On it, late.'), 300)) });
  await slow.c.start();
  slow.c.submit('run the tests', 'voice');
  await idle(slow.c);
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(!slow.speechOut.spoken.includes('On it, late.'));
  assert.match(slow.speechOut.spoken.join(' '), /fifty one tests pass/);
});

test('after 5 s of silence while working: what happened since (the agent\'s note, else a summary), never a canned "continuing"; nothing once the reply is in', async () => {
  const { c, speechOut, advance } = setup({ toolMs: 60_000 });
  await c.start();
  c.submit('fix the bash env leak', 'voice');
  await waitFor(() => !c.getState().announcement); // the acknowledgement finished playing
  await waitFor(() => c.getState().conversation.activity?.startsWith('Reading') === true);
  advance(4000);
  c.pulse();
  assert.equal(speechOut.spoken.length, 1, 'not yet');
  advance(1000);
  c.pulse();
  assert.equal(speechOut.spoken.at(-1), 'Let me look at the relevant code first.', "the agent's own note");
  await waitFor(() => !c.getState().announcement);
  advance(5000);
  c.pulse();
  assert.equal(speechOut.spoken.at(-1), 'Still on it.', 'nothing new yet');
  await waitFor(() => !c.getState().announcement);
  advance(60_000);
  c.pulse();
  assert.equal(speechOut.spoken.at(-1), 'Still on it, about a minute in.');
  c.abort();
  await idle(c);
  const n = speechOut.spoken.length;
  advance(20_000);
  c.pulse();
  assert.equal(speechOut.spoken.length, n, 'loop stopped at turn_end');
});

test('progress updates come from the model when it is ready in time, written from the agent\'s recent steps', async () => {
  const asked: ProgressRequest[] = [];
  const { c, speechOut, advance } = setup({
    toolMs: 60_000,
    progressWriter: async (r) => (asked.push(r), 'I found the bash tool and I am about to stop it passing secrets to child processes.'),
  });
  await c.start();
  c.submit('fix the bash env leak', 'voice');
  await waitFor(() => !c.getState().announcement);
  await waitFor(() => c.getState().conversation.activity?.startsWith('Reading') === true);
  advance(2600);
  c.pulse(); // asks the writer ahead of time
  assert.deepEqual(asked[0]?.recent, ['Note: Let me look at the relevant code first.', 'Read bash.ts']);
  await new Promise((r) => setTimeout(r, 0));
  advance(2400);
  c.pulse();
  assert.equal(speechOut.spoken.at(-1), 'I found the bash tool and I am about to stop it passing secrets to child processes.');
  c.abort();
  await idle(c);
});

test('"Claude recap" answers instantly from the turn log, never reaches the agent; recap steps back; done returns', async () => {
  const { c, gateway, speechOut } = setup();
  await c.start();
  for (const p of ['explain the contract', 'run the tests', 'fix the bash env leak', 'run the tests again']) {
    c.submit(p, 'text');
    await idle(c);
  }
  const prompts: string[] = [];
  gateway.subscribe((e) => e.type === 'turn_start' && prompts.push(e.prompt));

  assert.equal(c.submit('Claude recap', 'voice'), 'command');
  assert.equal(c.getState().recapMode, true);
  const recap = speechOut.spoken.at(-1)!;
  assert.match(recap, /^Recently you asked me to .*run the tests again\. Where it stands: /);
  assert.doesNotMatch(recap, /\b(?:First|Then|Last),? /, 'a summary, not a turn-by-turn list');
  assert.equal(voicePhase(c.getState()), 'announcing');
  const note = c.getState().conversation.items.at(-1);
  assert.ok(note?.kind === 'note' && note.label === 'Recap' && note.text === recap);

  c.submit('recap', 'voice');
  assert.match(speechOut.spoken.at(-1)!, /^Before that, you asked me to fix the bash env leak\./);
  c.submit('recap', 'voice');
  c.submit('recap', 'voice');
  assert.match(speechOut.spoken.at(-1)!, /^Before that, you asked me to explain the contract\./);
  c.submit('recap', 'voice');
  assert.match(speechOut.spoken.at(-1)!, /start of the session/);
  c.submit('done', 'voice');
  assert.equal(speechOut.spoken.at(-1), 'Okay, back to now.');
  assert.equal(c.getState().recapMode, false);
  assert.deepEqual(prompts, [], 'no command went to the agent');
});

test('recap works mid-turn (read-only) and anything else leaves recap mode and routes normally', async () => {
  const { c, speechOut } = setup({ toolMs: 60_000 });
  await c.start();
  c.submit('explain the contract', 'text');
  await waitFor(() => c.getState().agent === 'running');
  assert.equal(c.submit('recap', 'voice'), 'command', 'not a steer');
  assert.equal(speechOut.spoken.at(-1), 'Nothing to recap yet.');
  assert.equal(c.submit('only touch the tests', 'voice'), 'steered');
  assert.equal(c.getState().recapMode, false);
  c.abort();
  await idle(c);
});

test('recap prefers the prefetched model summary; a missing one never delays it', async () => {
  const asked: RecapRequest[] = [];
  const { c, speechOut } = setup({
    summarizer: async (r) => {
      asked.push(r);
      return r.kind === 'window' ? 'Haiku says: you ran the tests and they passed.' : 'Haiku step.';
    },
  });
  await c.start();
  c.submit('run the tests', 'text');
  await idle(c);
  await waitFor(() => asked.length >= 1);
  await new Promise((r) => setTimeout(r, 5));
  c.submit('recap', 'voice');
  assert.equal(speechOut.spoken.at(-1), 'Haiku says: you ran the tests and they passed.');
});

test('the user wins over announcements too: talking over a recap stops it and routes the utterance', async () => {
  let now = 0;
  const gateway = new MockGateway({ stepMs: 0, toolMs: 0, connectMs: 0 });
  const speechIn = new FakeSpeechInput();
  const speechOut = new FakeSpeechOutput(500);
  const c = new AppController({ gateway, speechIn, speechOut, initialMode: 'voice', tickMs: 0, now: () => now, progressUpdates: false });
  await c.start();
  c.submit('run the tests', 'text');
  await waitFor(() => voicePhase(c.getState()) === 'speaking');
  c.skip();
  c.submit('recap', 'voice');
  assert.equal(voicePhase(c.getState()), 'announcing');
  assert.equal(c.getState().mic, 'armed');
  speechIn.say('explain the session contract');
  assert.equal(voicePhase(c.getState()), 'listening');
  assert.ok(speechOut.paused);
  speechIn.stop();
  assert.equal(c.getState().announcement, null);
  assert.equal(c.getState().agent, 'running');
  now += 1;
});

test('text mode: recap is a note in the transcript and nothing is spoken', async () => {
  const { c, speechOut } = setup({ mode: 'text' });
  await c.start();
  c.submit('run the tests', 'text');
  await idle(c);
  c.submit('recap', 'text');
  const note = c.getState().conversation.items.at(-1);
  assert.ok(note?.kind === 'note' && /run the tests/.test(note.text));
  assert.deepEqual(speechOut.spoken, []);
});
