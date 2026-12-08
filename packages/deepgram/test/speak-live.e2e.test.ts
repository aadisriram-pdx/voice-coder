/**
 * Streaming TTS client against the fake server over a real WebSocket:
 * subprotocol auth (bearer token, as in a browser), query params, Speak/Flush
 * framing, binary audio, Flushed, Clear, Close, and failure before open.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { createDeepgramClient, speakUrl, type SpeakLiveEvent } from '../src/index.ts';
import { startFakeDeepgram, type FakeDeepgram } from './harness/fake-deepgram.ts';

let fake: FakeDeepgram;
before(async () => (fake = await startFakeDeepgram()));
after(() => fake.stop());
beforeEach(() => {
  fake.connections.length = 0;
  fake.onConnection = () => {};
  fake.authorizeWs = (p) => p[0] === 'bearer' && p[1] === 'jwt-ok';
});

const client = (token = 'jwt-ok') => createDeepgramClient({ auth: { kind: 'token', token }, baseUrl: fake.baseUrl });

describe('speakLive', () => {
  it('builds the speak URL with PCM defaults', () => {
    assert.equal(speakUrl('https://api.deepgram.com'), 'wss://api.deepgram.com/v1/speak?model=aura-2-thalia-en&encoding=linear16&sample_rate=24000');
  });

  it('speaks with a bearer token: Speak + Flush, binary audio back, then Flushed; Close ends it', async () => {
    fake.onConnection = (conn) => {
      conn.onControl = (m) => {
        if (m.type === 'Flush') {
          conn.sendBinary(new Uint8Array([1, 2, 3, 4]));
          conn.sendBinary(new Uint8Array([5, 6]));
          conn.sendJson({ type: 'Flushed', sequence_id: 0 });
        }
        if (m.type === 'Close') conn.close(1000);
      };
    };
    const s = client().speakLive({ sampleRate: 16000 });
    const events: SpeakLiveEvent[] = [];
    s.subscribe((e) => events.push(e));
    s.speak('Hello there.'); // before open: queued
    await s.opened;
    await waitFor(() => events.some((e) => e.type === 'flushed'));
    const audio = events.filter((e): e is Extract<SpeakLiveEvent, { type: 'audio' }> => e.type === 'audio');
    assert.deepEqual(audio.map((a) => [...a.data]), [[1, 2, 3, 4], [5, 6]]);
    const conn = fake.connections[0]!;
    assert.equal(conn.path, '/v1/speak');
    assert.equal(conn.query.get('sample_rate'), '16000');
    assert.deepEqual(conn.controls.slice(0, 2), [{ type: 'Speak', text: 'Hello there.' }, { type: 'Flush' }]);
    s.clear();
    s.close();
    await waitFor(() => events.some((e) => e.type === 'close'));
    assert.deepEqual(conn.controls.slice(2).map((c) => c.type), ['Clear', 'Close']);
    assert.equal(events.filter((e) => e.type === 'close').length, 1);
  });

  it('a rejected token fails `opened` and closes once', async () => {
    const s = client('expired').speakLive();
    const events: SpeakLiveEvent[] = [];
    s.subscribe((e) => events.push(e));
    await assert.rejects(s.opened, /closed before open/);
    await waitFor(() => events.some((e) => e.type === 'close'));
    assert.equal(events.filter((e) => e.type === 'close').length, 1);
  });
});

async function waitFor(pred: () => boolean, ms = 3000) {
  const t = Date.now();
  while (!pred()) {
    if (Date.now() - t > ms) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}
