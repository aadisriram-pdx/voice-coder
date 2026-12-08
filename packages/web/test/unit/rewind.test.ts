/**
 * Rewind through the AppController (MockGateway, fake speech): recap steps
 * back, "rewind" goes back to right after the turn being heard about, the
 * turn log forgets later turns; running work is stopped after a confirm.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppController } from '../../src/app/controller.ts';
import { MockGateway } from '../../src/gateway/mock-gateway.ts';
import { FakeSpeechInput, FakeSpeechOutput } from '../../src/speech/fake-speech.ts';
import { nextEvent, record, waitFor } from './helpers.ts';

async function setup(toolMs = 0) {
  const gateway = new MockGateway({ stepMs: 0, toolMs, connectMs: 0 });
  const speechIn = new FakeSpeechInput();
  const speechOut = new FakeSpeechOutput(0);
  const c = new AppController({ gateway, speechIn, speechOut, initialMode: 'voice', progressUpdates: false, tickMs: 0 });
  await c.start();
  const idle = () => waitFor(() => c.getState().agent === 'idle' && c.getState().playback?.finished !== false && !c.getState().announcement);
  return { c, gateway, speechOut, idle };
}

test('recap, recap, rewind: back to right after the turn heard about; later turns forgotten', async () => {
  const { c, gateway, speechOut, idle } = await setup();
  for (const p of ['explain the contract', 'run the tests', 'fix the bash env leak']) {
    c.submit(p, 'text');
    await idle();
  }
  const rec = record(gateway);
  assert.equal(c.submit('rewind', 'voice'), 'command', 'outside recap: explains, never a prompt');
  assert.match(speechOut.spoken.at(-1)!, /^To rewind, say recap/);
  c.submit('Claude recap', 'voice');
  c.submit('recap', 'voice');
  assert.match(speechOut.spoken.at(-1)!, /^Before that, you asked me to run the tests\..*rewind to go back to here/);
  c.submit('rewind', 'voice');
  await waitFor(() => rec.types().includes('rewound'));
  await waitFor(() => /^Rewound\./.test(speechOut.spoken.at(-1) ?? ''));
  assert.equal(speechOut.spoken.at(-1), "Rewound. We're back to right after: run the tests. What next?");
  assert.equal(c.getState().recapMode, false);
  const note = c.getState().conversation.items.at(-1);
  assert.ok(note?.kind === 'note' && note.label === 'Rewound');
  assert.equal(rec.events.filter((e) => e.type === 'turn_start').length, 0, 'nothing was sent as a prompt');

  // The turn log forgot "fix the bash env leak": the next recap is about the two kept turns.
  c.submit('recap', 'voice');
  assert.doesNotMatch(speechOut.spoken.at(-1)!, /bash env leak/);
  assert.match(speechOut.spoken.at(-1)!, /explain the contract.*run the tests|run the tests/);
  c.dispose();
});

test('past the first turn, rewind goes back to the very beginning', async () => {
  const { c, gateway, speechOut, idle } = await setup();
  c.submit('run the tests', 'text');
  await idle();
  c.submit('recap', 'voice');
  c.submit('recap', 'voice');
  assert.match(speechOut.spoken.at(-1)!, /start of the session\. Say rewind to go back to the very beginning/);
  const rewound = nextEvent(gateway, 'rewound');
  c.rewind(); // the button
  assert.equal((await rewound).turnId, null);
  await waitFor(() => speechOut.spoken.at(-1) === 'Rewound to the very beginning. What next?');
  c.dispose();
});

test('work still running: the first rewind asks, the second stops it and rewinds', async () => {
  const { c, gateway, speechOut, idle } = await setup(300);
  c.submit('run the tests', 'text');
  await idle();
  c.submit('fix the bash env leak', 'text');
  await nextEvent(gateway, 'tool_start');
  c.submit('recap', 'voice');
  c.submit('recap', 'voice'); // now on "run the tests"
  c.submit('rewind', 'voice');
  assert.equal(speechOut.spoken.at(-1), 'Work is still running. Say rewind again to stop it and rewind.');
  assert.equal(c.getState().agent, 'running');
  const rewound = nextEvent(gateway, 'rewound');
  c.submit('rewind', 'voice');
  assert.equal((await rewound).turnId, 'turn_1');
  await waitFor(() => /^Rewound\./.test(speechOut.spoken.at(-1) ?? ''));
  assert.ok(!speechOut.spoken.includes('Okay, stopped.'), 'the stopped turn is not read out');
  c.dispose();
});
