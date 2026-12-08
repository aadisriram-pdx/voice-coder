/**
 * Shelf end to end through the AppController: real MockGateway, fake speech,
 * an in-memory store standing in for localStorage.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppController, voicePhase, type ShelfStore } from '../../src/app/controller.ts';
import { localShelfStore, SHELF_KEY } from '../../src/app/shelf-store.ts';
import { MockGateway } from '../../src/gateway/mock-gateway.ts';
import { FakeSpeechInput, FakeSpeechOutput } from '../../src/speech/fake-speech.ts';
import type { ShelfItem } from '@voice-coder/middleware';
import { nextEvent, record, waitFor } from './helpers.ts';

function memoryStore(initial: ShelfItem[] = []): ShelfStore & { saved: ShelfItem[][] } {
  let items = initial;
  const saved: ShelfItem[][] = [];
  return { saved, load: () => items, save: (next) => void saved.push((items = next)) };
}

async function setup(opts: { wordMs?: number; toolMs?: number; store?: ShelfStore } = {}) {
  const gateway = new MockGateway({ stepMs: 0, toolMs: opts.toolMs ?? 0, connectMs: 0 });
  const speechIn = new FakeSpeechInput();
  const speechOut = new FakeSpeechOutput(opts.wordMs ?? 0);
  const c = new AppController({ gateway, speechIn, speechOut, initialMode: 'voice', progressUpdates: false, shelfStore: opts.store });
  await c.start();
  return { c, gateway, speechIn, speechOut };
}

test('"… shelve this" saves the thought, says "Shelved.", and never reaches the agent or the transcript', async () => {
  const store = memoryStore();
  const { c, gateway, speechOut } = await setup({ store });
  const rec = record(gateway);
  assert.equal(c.submit('Add retry logic to the payment flow. Shelve this.', 'voice'), 'command');
  assert.deepEqual(c.getState().shelf.map((i) => i.text), ['Add retry logic to the payment flow']);
  assert.deepEqual(store.saved.at(-1)!.map((i) => i.text), ['Add retry logic to the payment flow']);
  await waitFor(() => speechOut.spoken.includes('Shelved.'));
  assert.equal(rec.events.length, 0, 'nothing went to the agent');
  assert.equal(c.getState().conversation.items.length, 0, 'transcript unchanged');

  c.submit('read my shelf', 'voice');
  await waitFor(() => speechOut.spoken.at(-1) === 'One item on your shelf. Add retry logic to the payment flow.');
  c.submit('shelve this', 'voice');
  await waitFor(() => speechOut.spoken.at(-1) === 'Say the thought first, then shelve this.');
  c.submit('clear my shelf', 'voice');
  assert.deepEqual(c.getState().shelf, []);
  c.dispose();
});

test('mid-turn a shelved thought does not steer the agent', async () => {
  const { c, gateway } = await setup({ toolMs: 40 });
  c.submit('fix the bash env leak', 'text');
  await nextEvent(gateway, 'tool_start');
  assert.equal(c.submit('we should also audit the logs, shelve that', 'voice'), 'command');
  await waitFor(() => c.getState().agent === 'idle');
  assert.ok(!c.getState().conversation.items.some((i) => i.kind === 'steer'), 'no steer');
  assert.equal(c.getState().shelf[0]?.text, 'we should also audit the logs');
  assert.ok(c.getState().shelf[0]?.turnId, 'remembers the turn it was shelved during');
  c.dispose();
});

test('shelved over a reply: the reply carries on, "Shelved." follows it', async () => {
  const { c, speechIn, speechOut } = await setup({ wordMs: 15 });
  c.submit('run the tests', 'text');
  await waitFor(() => voicePhase(c.getState()) === 'speaking' && c.getState().mic === 'armed');
  speechIn.say('rename the auth module shelve this'); // barge-in
  assert.equal(voicePhase(c.getState()), 'listening');
  speechIn.stop();
  assert.equal(c.getState().shelf[0]?.text, 'rename the auth module');
  assert.equal(voicePhase(c.getState()), 'speaking', 'reply resumed');
  await waitFor(() => speechOut.spoken.at(-1) === 'Shelved.', 4000);
  assert.equal(speechOut.spoken.length, 2, 'reply, then the acknowledgement');
  c.dispose();
});

test('the shelf survives a reload (store), and a broken store never breaks the app', async () => {
  const mem = new Map<string, string>();
  const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
  const first = await setup({ store: localShelfStore(storage) });
  first.c.submit('try the websocket ping idea, shelve it', 'text');
  first.c.dispose();
  assert.match(mem.get(SHELF_KEY)!, /websocket ping/);
  const second = await setup({ store: localShelfStore(storage) });
  assert.deepEqual(second.c.getState().shelf.map((i) => i.text), ['try the websocket ping idea']);
  second.c.removeFromShelf(second.c.getState().shelf[0]!.at);
  assert.equal(mem.get(SHELF_KEY), '[]');
  second.c.dispose();

  const broken = localShelfStore({ getItem: () => '{not json', setItem: () => { throw new Error('quota'); } });
  const third = await setup({ store: broken });
  assert.deepEqual(third.c.getState().shelf, []);
  assert.equal(third.c.submit('something, shelve this', 'text'), 'command');
  assert.equal(third.c.getState().shelf.length, 1, 'works in memory');
  third.c.dispose();
});
