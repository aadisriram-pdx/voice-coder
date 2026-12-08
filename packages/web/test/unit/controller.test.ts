/**
 * AppController end-to-end without a browser: real MockGateway, fake speech.
 * Covers the voice loop (talk -> prompt -> speak with word progress), pause /
 * skip / speed, steering, voice abort, barge-in, questions answered by voice,
 * tap and text, peek, and text mode.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppController, isStopCommand, voicePhase, type Mode } from '../../src/app/controller.ts';
import { playbackText } from '../../src/conversation/conversation.ts';
import { MockGateway } from '../../src/gateway/mock-gateway.ts';
import { FakeSpeechInput, FakeSpeechOutput } from '../../src/speech/fake-speech.ts';
import { splitWords } from '../../src/speech/types.ts';
import { nextEvent, record, waitFor } from './helpers.ts';

async function setup(opts: { mode?: Mode; toolMs?: number; wordMs?: number } = {}) {
  const gateway = new MockGateway({ stepMs: 0, toolMs: opts.toolMs ?? 0, connectMs: 0 });
  const speechIn = new FakeSpeechInput();
  const speechOut = new FakeSpeechOutput(opts.wordMs ?? 0);
  const c = new AppController({ gateway, speechIn, speechOut, initialMode: opts.mode ?? 'voice', progressUpdates: false });
  await c.start();
  return { c, gateway, speechIn, speechOut };
}

function utter(c: AppController, speechIn: FakeSpeechInput, text: string) {
  c.startListening();
  speechIn.say(text);
  c.stopListening();
}

const phase = (c: AppController) => voicePhase(c.getState());

/** Timer-driven flows (ask flow gaps, open mic). Skipped unless VC_TIMING_TESTS=1; Playwright covers them in the browser. */
const TIMING = { skip: process.env.VC_TIMING_TESTS === '1' ? false : 'timing-sensitive: set VC_TIMING_TESTS=1 to run' };

test('voice turn: utterance prompts the agent, reply voice is spoken word by word', async () => {
  const { c, speechIn, speechOut } = await setup();
  c.startListening();
  assert.equal(phase(c), 'listening');
  speechIn.say('run the tests');
  assert.equal(c.getState().partial, 'run the tests');
  c.stopListening();
  assert.equal(c.getState().agent, 'running');

  await waitFor(() => speechOut.spoken.length === 1 && c.getState().playback?.finished === true);
  assert.match(speechOut.spoken[0]!, /fifty one tests pass/);
  const p = c.getState().playback!;
  assert.equal(p.spoken, splitWords(speechOut.spoken[0]!).length - 1, 'every word was reported');
  assert.equal(phase(c), 'idle');
  const items = c.getState().conversation.items;
  assert.equal(items[0]?.kind === 'user' && items[0].via, 'voice');
  assert.equal(items.at(-1)?.id, p.replyId);
});

test('orb pauses and resumes playback; skip finishes it; speed sets the TTS rate', async () => {
  const { c, speechOut } = await setup({ wordMs: 20 });
  c.cycleSpeed();
  assert.equal(c.getState().speed, 1.25);
  c.submit('run the tests', 'text');
  await waitFor(() => phase(c) === 'speaking' && c.getState().playback!.spoken >= 1);
  assert.deepEqual(speechOut.rates, [1.25]);

  c.orbTap();
  assert.equal(phase(c), 'paused');
  assert.ok(speechOut.paused);
  const held = c.getState().playback!.spoken;
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(c.getState().playback!.spoken, held, 'no progress while paused');

  c.orbTap();
  assert.equal(phase(c), 'speaking');
  await waitFor(() => c.getState().playback!.spoken > held);

  c.skip();
  assert.equal(c.getState().playback?.finished, true);
  assert.equal(speechOut.cancelled, 1);
  assert.equal(phase(c), 'idle');
});

test('speaking while the agent runs steers it', async () => {
  const { c, gateway, speechIn } = await setup({ toolMs: 30 });
  c.submit('fix the bash env leak', 'text');
  await nextEvent(gateway, 'tool_start');
  assert.equal(phase(c), 'working');
  utter(c, speechIn, 'use an allowlist instead');
  await waitFor(() => c.getState().agent === 'idle');
  const items = c.getState().conversation.items;
  assert.ok(items.some((i) => i.kind === 'steer' && i.text === 'use an allowlist instead' && i.status === 'applied'));
  assert.equal(items.filter((i) => i.kind === 'user').length, 1, 'steer is not a new prompt');
});

test('saying "stop" while running aborts the turn', async () => {
  const { c, gateway, speechIn, speechOut } = await setup({ toolMs: 50 });
  c.submit('fix the bash env leak', 'text');
  await nextEvent(gateway, 'tool_start');
  utter(c, speechIn, 'Stop.');
  await waitFor(() => c.getState().agent === 'idle');
  assert.equal(c.getState().conversation.lastResult?.status, 'aborted');
  await waitFor(() => speechOut.spoken.length === 1);
  assert.equal(speechOut.spoken[0], 'Okay, stopped.');
});

test('talking while the reply is being spoken cuts playback (barge-in)', async () => {
  const { c, speechOut } = await setup({ wordMs: 1000 });
  c.submit('run the tests', 'text');
  await waitFor(() => phase(c) === 'speaking');
  c.orbTap(); // pauses — the orb does not barge in while speaking
  c.startListening(); // the mic does
  assert.equal(c.getState().playback?.finished, true);
  assert.equal(speechOut.cancelled, 1);
  c.cancelListening();
});

test('ask flow: question, then options one at a time with gaps; "bookmark" stars; review repeats the bookmarked ones; a choice is sent', TIMING, async () => {
  const gateway = new MockGateway({ stepMs: 0, toolMs: 0, connectMs: 0 });
  const speechIn = new FakeSpeechInput();
  const speechOut = new FakeSpeechOutput(0);
  const c = new AppController({ gateway, speechIn, speechOut, initialMode: 'voice', progressUpdates: false, askGapMs: 40 });
  await c.start();
  const last = () => speechOut.spoken.at(-1) ?? '';
  /** Talk over whatever is happening (the mic is armed throughout the flow). */
  const talk = (text: string) => {
    assert.ok(speechIn.listening, 'mic is open during the flow');
    speechIn.say(text);
    speechIn.stop();
  };

  c.submit('the checkout tests are flaky', 'text');
  await waitFor(() => c.getState().ask !== null);
  const reply = c.getState().question!;
  assert.equal(speechOut.spoken[0], reply.voice, 'the reply voice is spoken on its own');
  await waitFor(() => last() === 'How should I fix the race? Three options.');
  assert.equal(c.getState().ask?.phase, 'reading');

  // Option one plays after a gap; mic stays open through the gaps.
  const t0 = Date.now();
  await waitFor(() => last().startsWith('Option one:'));
  assert.ok(Date.now() - t0 >= 30, 'gap before the first option');
  assert.equal(last(), 'Option one: Wait for the Stripe ready event. Recommended.');
  await waitFor(() => c.getState().announcement === null); // option one finished: now in the gap
  assert.equal(c.getState().mic, 'armed');
  talk('Bookmark.');
  assert.deepEqual(c.getState().ask?.bookmarks, [0]);
  await waitFor(() => last().startsWith('Option two:'));
  assert.equal(speechOut.spoken.at(-2), 'Bookmarked.');

  await waitFor(() => last().startsWith('Option three:'));
  assert.equal(speechOut.spoken.at(-2)!.startsWith('Option two:'), true, 'no bookmark, no ack');
  await waitFor(() => c.getState().announcement === null);
  talk('bookmark that');
  await waitFor(() => c.getState().ask?.phase === 'choosing');
  assert.equal(last(), 'Which one?');
  const review = speechOut.spoken.slice(speechOut.spoken.indexOf('You bookmarked two options.'));
  assert.deepEqual(
    review.map((t) => t.split(':')[0]),
    ['You bookmarked two options.', 'Option one', 'Option three', 'Which one?'],
  );
  assert.equal(voicePhase(c.getState()), 'waiting');
  assert.equal(c.getState().agent, 'idle', 'nothing sent yet');

  const rec = record(gateway);
  talk('three');
  assert.equal(c.getState().ask, null, 'the flow ends with the choice');
  await waitFor(() => rec.types().includes('turn_start'));
  const start = rec.events.find((e) => e.type === 'turn_start');
  assert.ok(start?.type === 'turn_start');
  assert.match(start.prompt, /option 3: Mock Stripe in e2e$/);
  assert.equal(c.getState().ask, null);
  const answered = c.getState().conversation.items.find((i) => i.kind === 'reply' && i.id === reply.id);
  assert.deepEqual(answered?.kind === 'reply' && answered.answered, { answer: { kind: 'option', index: 2 }, via: 'voice' });
  await waitFor(() => c.getState().agent === 'idle');
  c.dispose();
});

test('ask flow: "pick" while an option plays sends it; stray words and echo while reading resume playback', TIMING, async () => {
  const gateway = new MockGateway({ stepMs: 0, toolMs: 0, connectMs: 0 });
  const speechIn = new FakeSpeechInput();
  const speechOut = new FakeSpeechOutput(30); // options take a while to read, so we can talk over them
  const c = new AppController({ gateway, speechIn, speechOut, initialMode: 'voice', progressUpdates: false, askGapMs: 400 });
  await c.start();
  const last = () => speechOut.spoken.at(-1) ?? '';
  c.submit('the checkout tests are flaky', 'text');
  await waitFor(() => c.getState().ask !== null);
  speechOut.finish(); // skip the voice text
  await waitFor(() => last().startsWith('Option one:') && c.getState().announcement !== null);

  // Our own audio says "two" (as in "Option two") — or the user mumbles: ignored, the option resumes.
  speechIn.say('two');
  assert.equal(c.getState().mic, 'listening', 'barge-in paused playback');
  assert.ok(speechOut.paused);
  speechIn.stop();
  assert.ok(!speechOut.paused, 'false alarm: playback resumed');
  assert.equal(c.getState().ask?.phase, 'reading');
  await waitFor(() => last().startsWith('Option two:'));

  // Echo in front of the word still works. (Said in the gap after option two: that's the one last read out.)
  await waitFor(() => c.getState().mic === 'armed' && !c.getState().announcement);
  const rec = record(gateway);
  speechIn.say('retry the confirm click pick');
  speechIn.stop();
  assert.equal(c.getState().ask, null, 'pick ends the flow');
  await waitFor(() => rec.types().includes('turn_start'));
  const start = rec.events.find((e) => e.type === 'turn_start');
  assert.ok(start?.type === 'turn_start' && /option 2: Retry the confirm click$/.test(start.prompt));
  await waitFor(() => c.getState().agent === 'idle');
  c.dispose();
});

test('ask flow: "stop" goes quiet; a tap answers at once', TIMING, async () => {
  const gateway = new MockGateway({ stepMs: 0, toolMs: 0, connectMs: 0 });
  const speechIn = new FakeSpeechInput();
  const speechOut = new FakeSpeechOutput(0);
  const c = new AppController({ gateway, speechIn, speechOut, initialMode: 'voice', progressUpdates: false, askGapMs: 40 });
  await c.start();
  const last = () => speechOut.spoken.at(-1) ?? '';
  c.submit('the checkout tests are flaky', 'text');
  await waitFor(() => last().startsWith('Option one:'));
  speechIn.say('stop');
  speechIn.stop();
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(last().startsWith('Option one:'), 'quiet after stop');
  assert.equal(c.getState().ask?.phase, 'choosing');
  c.toggleBookmark(1);
  assert.deepEqual(c.getState().ask?.bookmarks, [1]);
  assert.equal(c.answer({ kind: 'option', index: 1 }, 'tap'), 'answered');
  assert.equal(c.getState().ask, null);
  await waitFor(() => c.getState().agent === 'idle' && /Retry/.test(c.getState().conversation.lastResult?.response.text ?? ''));
  c.dispose();
});

test('question by tap and by free text', async () => {
  const tap = await setup();
  tap.c.submit('the checkout tests are flaky', 'text');
  await waitFor(() => phase(tap.c) === 'waiting');
  assert.equal(tap.c.answer({ kind: 'option', index: 0 }, 'tap'), 'answered');
  assert.equal(tap.c.answer({ kind: 'option', index: 0 }, 'tap'), 'ignored', 'no double answers');
  await waitFor(() => tap.c.getState().agent === 'idle' && tap.c.getState().conversation.lastResult?.response.text.includes('Wait for the Stripe ready event') === true);

  const text = await setup({ mode: 'text' });
  text.c.submit('the checkout tests are flaky', 'text');
  await waitFor(() => text.c.getState().question !== null);
  assert.equal(text.c.submit('bump the timeout instead', 'text'), 'answered');
  await waitFor(() => text.c.getState().agent === 'idle' && /bump the timeout/.test(text.c.getState().conversation.lastResult?.response.text ?? ''));
  assert.equal(text.speechOut.spoken.length, 0, 'text mode never speaks');
});

test('peek keeps audio playing; text mode stops it', async () => {
  const { c, speechOut } = await setup({ wordMs: 1000 });
  c.submit('run the tests', 'text');
  await waitFor(() => phase(c) === 'speaking');
  c.togglePeek();
  assert.equal(c.getState().peek, true);
  assert.equal(phase(c), 'speaking');
  assert.equal(speechOut.cancelled, 0);
  c.setPeekStyle('split', false);
  assert.equal(c.getState().peekStyle, 'split');
  c.setMode('text');
  assert.equal(c.getState().peek, false);
  assert.equal(c.getState().playback?.finished, true);
  assert.equal(speechOut.cancelled, 1);
  c.togglePeek();
  assert.equal(c.getState().peek, false, 'no peek in text mode');
});

test('empty utterance and mic errors surface a notice and do not prompt', async () => {
  const { c, speechIn } = await setup();
  utter(c, speechIn, '   ');
  assert.equal(c.getState().notice, "Didn't catch that.");
  assert.equal(c.getState().agent, 'idle');

  c.startListening();
  speechIn.fail('Microphone permission denied.');
  assert.equal(c.getState().mic, 'off');
  assert.equal(c.getState().notice, 'Microphone permission denied.');
  assert.equal(c.getState().conversation.items.length, 0);
});

test('isStopCommand only matches whole stop phrases', () => {
  for (const s of ['stop', 'Stop.', 'cancel', 'never mind', 'abort!']) assert.ok(isStopCommand(s), s);
  for (const s of ['stop using var', 'cancel the subscription logic']) assert.ok(!isStopCommand(s), s);
});

test('open mic: one tap starts a conversation; the mic stays on across prompts, replies and work until the user ends it', TIMING, async () => {
  const gateway = new MockGateway({ stepMs: 0, toolMs: 30, connectMs: 0 });
  const speechIn = new FakeSpeechInput();
  const speechOut = new FakeSpeechOutput(5);
  const c = new AppController({ gateway, speechIn, speechOut, initialMode: 'voice', micMode: 'open' });
  await c.start();
  const s = () => c.getState();
  const utterance = (t: string) => {
    speechIn.say(t);
    speechIn.stop(); // Deepgram's utterance end
  };

  c.orbTap();
  assert.equal(s().openMic, true);
  assert.equal(s().mic, 'listening');
  assert.equal(voicePhase(s()), 'idle', 'an open stream is not "the user talking"');

  utterance('fix the bash env leak');
  await waitFor(() => s().agent === 'running');
  await waitFor(() => speechIn.listening, 500); // reopened after the utterance
  assert.notEqual(s().mic, 'off');

  // Mid-work, with nothing playing, speech steers — no tap needed.
  await waitFor(() => !s().announcement && s().mic === 'listening');
  utterance('use an allowlist instead');
  await waitFor(() => s().agent === 'idle');
  assert.ok(s().conversation.items.some((i) => i.kind === 'steer' && i.text === 'use an allowlist instead'));

  // The reply plays with the stream armed (barge-in), then the mic goes back to listening — still on.
  await waitFor(() => s().playback?.finished === true && !s().announcement);
  await waitFor(() => s().mic === 'listening');
  assert.ok(speechIn.listening);

  // A second prompt with no tap.
  utterance('run the tests');
  await waitFor(() => s().agent === 'idle' && /fifty one tests pass/.test(s().conversation.lastResult?.response.voice ?? ''));
  await waitFor(() => s().mic !== 'off');

  // Tap mid-sentence sends; tap otherwise ends the conversation.
  await waitFor(() => s().playback?.finished === true && !s().announcement && s().mic === 'listening');
  speechIn.say('recap');
  c.orbTap();
  await waitFor(() => s().recapMode === true);
  assert.equal(s().openMic, true);
  await waitFor(() => !s().announcement && s().mic === 'listening');
  c.orbTap();
  assert.equal(s().openMic, false);
  assert.equal(s().mic, 'off');
  assert.equal(speechIn.listening, false);
  c.dispose();
});

test('open mic: "stop listening" ends it; text mode ends it; echo heard while armed never leaks into the next prompt', TIMING, async () => {
  const gateway = new MockGateway({ stepMs: 0, toolMs: 0, connectMs: 0 });
  const speechIn = new FakeSpeechInput();
  const speechOut = new FakeSpeechOutput(20);
  const c = new AppController({ gateway, speechIn, speechOut, initialMode: 'voice', micMode: 'open', progressUpdates: false });
  await c.start();
  c.startOpenMic();
  speechIn.say('run the tests');
  speechIn.stop();
  await waitFor(() => voicePhase(c.getState()) === 'speaking' && c.getState().mic === 'armed' && c.getState().playback!.spoken >= 4);
  speechIn.say('all fifty one tests'); // our own reply, heard through the speakers
  assert.equal(voicePhase(c.getState()), 'speaking', 'echo does not barge in');
  speechOut.finish();
  await waitFor(() => c.getState().mic === 'listening');
  speechIn.say('stop listening');
  speechIn.stop();
  await waitFor(() => c.getState().openMic === false);
  assert.equal(c.getState().conversation.items.filter((i) => i.kind === 'user').length, 1, 'neither echo nor "stop listening" became a prompt');

  c.startOpenMic();
  assert.equal(c.getState().mic, 'listening');
  c.setMode('text');
  assert.equal(c.getState().openMic, false);
  assert.equal(c.getState().mic, 'off');
  c.dispose();
});

test('ask flow: "pick" means the option last read out — just after the next one starts, that is the previous one', TIMING, async () => {
  for (const [when, expected] of [['in the gap after option two', 1], ['as option three starts', 1], ['well into option three', 2]] as const) {
    const gateway = new MockGateway({ stepMs: 0, toolMs: 0, connectMs: 0 });
    const speechIn = new FakeSpeechInput();
    const speechOut = new FakeSpeechOutput(60);
    let clock = 0;
    const c = new AppController({ gateway, speechIn, speechOut, initialMode: 'voice', progressUpdates: false, askGapMs: 300, now: () => clock });
    await c.start();
    const last = () => speechOut.spoken.at(-1) ?? '';
    c.submit('the checkout tests are flaky', 'text');
    await waitFor(() => c.getState().ask !== null);
    speechOut.finish();
    if (when === 'in the gap after option two') await waitFor(() => last().startsWith('Option two:') && !c.getState().announcement, 5000);
    else await waitFor(() => last().startsWith('Option three:') && !!c.getState().announcement, 5000);
    clock += when === 'well into option three' ? 3000 : 200; // ms since that option started
    const rec = record(gateway);
    speechIn.say('pick');
    speechIn.stop();
    await waitFor(() => rec.types().includes('turn_start'));
    const start = rec.events.find((e) => e.type === 'turn_start');
    assert.ok(start?.type === 'turn_start' && start.prompt.includes(`option ${expected + 1}:`), `${when}: ${start?.type === 'turn_start' ? start.prompt : ''}`);
    await waitFor(() => c.getState().agent === 'idle');
    c.dispose();
  }
});

test('mute: the mic closes (no listening, no barge-in) while replies carry on; tap or the button unmutes; "mute" by voice', async () => {
  const gateway = new MockGateway({ stepMs: 0, toolMs: 0, connectMs: 0 });
  const speechIn = new FakeSpeechInput();
  const speechOut = new FakeSpeechOutput(0);
  const c = new AppController({ gateway, speechIn, speechOut, initialMode: 'voice', micMode: 'open', progressUpdates: false });
  await c.start();
  const s = () => c.getState();

  c.orbTap();
  assert.equal(s().mic, 'listening');
  c.toggleMute();
  assert.deepEqual([s().muted, s().openMic, s().mic, speechIn.listening], [true, true, 'off', false]);
  assert.equal(voicePhase(s()), 'idle');

  // A typed prompt still runs and its reply plays, but the mic is not armed for barge-in.
  c.submit('run the tests', 'text');
  await waitFor(() => s().agent === 'idle' && s().playback?.finished === true);
  assert.match(speechOut.spoken.at(-1)!, /fifty one tests pass/);
  assert.equal(s().mic, 'off');
  assert.equal(speechIn.listening, false);
  c.startListening(); // nothing reopens it while muted
  assert.equal(speechIn.listening, false);

  // The orb unmutes (it does not end the conversation); listening resumes.
  c.orbTap();
  assert.deepEqual([s().muted, s().openMic, s().mic, speechIn.listening], [false, true, 'listening', true]);

  // "mute" by voice: muted, conversation kept, nothing sent.
  const users = s().conversation.items.filter((i) => i.kind === 'user').length;
  speechIn.say('Mute the mic.');
  speechIn.stop();
  await waitFor(() => s().muted);
  assert.deepEqual([s().openMic, s().mic, speechIn.listening], [true, 'off', false]);
  assert.equal(s().conversation.items.filter((i) => i.kind === 'user').length, users);
  c.toggleMute();
  assert.equal(s().mic, 'listening');
  c.dispose();
});
