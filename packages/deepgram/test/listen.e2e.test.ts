/**
 * Live-STT client against the fake server over a real WebSocket: handshake,
 * subprotocol auth, query params, audio framing, event mapping, utterance
 * assembly, Finalize/CloseStream, and failure before open.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { createDeepgramClient, type ListenEvent } from '../src/index.ts';
import { results, startFakeDeepgram, type FakeDeepgram } from './harness/fake-deepgram.ts';

let fake: FakeDeepgram;
before(async () => (fake = await startFakeDeepgram()));
after(() => fake.stop());
beforeEach(() => {
  fake.connections.length = 0;
  fake.onConnection = () => {};
  fake.authorizeWs = (p) => p[0] === 'token' || p[0] === 'bearer';
});

const client = (auth: { kind: 'key'; key: string } | { kind: 'token'; token: string } = { kind: 'key', key: 'dg-fake-key' }) =>
  createDeepgramClient({ auth, baseUrl: fake.baseUrl });

const OPTS = { encoding: 'linear16', sampleRate: 16000 } as const;

function record(stream: { subscribe(l: (e: ListenEvent) => void): () => void }): ListenEvent[] {
  const events: ListenEvent[] = [];
  stream.subscribe((e) => events.push(e));
  return events;
}

/** Server behaviour: speak a scripted sequence after audio arrives; on CloseStream send Metadata and close. */
function scriptServer(script: unknown[]) {
  fake.onConnection = (conn) => {
    let sent = false;
    conn.onAudio = () => {
      if (sent) return;
      sent = true;
      for (const m of script) conn.sendJson(m);
    };
    conn.onControl = (m) => {
      if (m.type === 'CloseStream') {
        conn.sendJson({ type: 'Metadata', request_id: 'req-live', duration: 1.25, channels: 1 });
        conn.close(1000);
      }
    };
  };
}

describe('listen', () => {
  it('opens with key subprotocol and endpointing params, streams audio, assembles the utterance, closes cleanly', async () => {
    scriptServer([
      { type: 'SpeechStarted', timestamp: 0.1 },
      results('run the', { isFinal: false }),
      results('run the tests', { isFinal: true }),
      results('in the', { isFinal: false }),
      results('in the parser', { isFinal: true, speechFinal: true }),
      { type: 'UtteranceEnd', channel: [0, 1], last_word_end: -1 },
    ]);
    const stream = client().listen({ ...OPTS, endpointingMs: 400, utteranceEndMs: 1200 });
    const events = record(stream);

    // Sent before open: must be queued, not dropped.
    stream.send(new Uint8Array([1, 2, 3, 4]));
    await stream.opened;
    assert.equal(stream.state, 'open');
    stream.send(new Uint8Array(3200).fill(7));

    const info = await waitForUtteranceThenClose(stream, events);
    assert.deepEqual(info, { code: 1000, reason: '' });
    assert.equal(stream.state, 'closed');

    const conn = fake.connections[0]!;
    assert.deepEqual(conn.protocols, ['token', 'dg-fake-key']);
    assert.equal(conn.query.get('model'), 'nova-3');
    assert.equal(conn.query.get('encoding'), 'linear16');
    assert.equal(conn.query.get('sample_rate'), '16000');
    assert.equal(conn.query.get('endpointing'), '400');
    assert.equal(conn.query.get('interim_results'), 'true');
    assert.equal(conn.query.get('utterance_end_ms'), '1200');
    assert.equal(conn.query.get('vad_events'), 'true');
    assert.deepEqual(conn.audio.map((b) => b.length), [4, 3200], 'queued chunk first, in order');
    assert.deepEqual(conn.controls, [{ type: 'CloseStream' }]);

    const types = events.map((e) => e.type);
    assert.deepEqual(types, ['open', 'speech_started', 'transcript', 'transcript', 'transcript', 'transcript', 'utterance', 'utterance_end', 'metadata', 'close']);
    const utterances = events.filter((e) => e.type === 'utterance');
    assert.deepEqual(utterances, [{ type: 'utterance', text: 'run the tests in the parser', reason: 'speech_final' }]);
    assert.deepEqual(events.find((e) => e.type === 'metadata'), { type: 'metadata', requestId: 'req-live', duration: 1.25 });
  });

  it('UtteranceEnd completes an utterance when speech_final never arrives', async () => {
    scriptServer([results('open the', { isFinal: true }), results('readme', { isFinal: true }), { type: 'UtteranceEnd', channel: [0, 1], last_word_end: 1.8 }]);
    const stream = client().listen(OPTS);
    const events = record(stream);
    stream.send(new Uint8Array(320));
    await waitForUtteranceThenClose(stream, events);
    assert.deepEqual(events.filter((e) => e.type === 'utterance'), [{ type: 'utterance', text: 'open the readme', reason: 'utterance_end' }]);
  });

  it('flushes a half utterance as reason close when the stream ends', async () => {
    scriptServer([results('wait', { isFinal: true })]);
    const stream = client().listen(OPTS);
    const events = record(stream);
    stream.send(new Uint8Array(320));
    await until(() => events.some((e) => e.type === 'transcript'));
    await stream.close();
    assert.deepEqual(events.filter((e) => e.type === 'utterance'), [{ type: 'utterance', text: 'wait', reason: 'close' }]);
    assert.equal(events.at(-1)?.type, 'close');
  });

  it('finalize sends Finalize; audio after close is dropped', async () => {
    scriptServer([]);
    const stream = client().listen(OPTS);
    await stream.opened;
    stream.finalize();
    await stream.close();
    stream.send(new Uint8Array(10));
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(fake.connections[0]!.controls, [{ type: 'Finalize' }, { type: 'CloseStream' }]);
    assert.equal(fake.connections[0]!.audio.length, 0);
  });

  it('a token client authenticates with the bearer subprotocol', async () => {
    scriptServer([]);
    const stream = client({ kind: 'token', token: 'jwt.abc' }).listen(OPTS);
    await stream.opened;
    await stream.close();
    assert.deepEqual(fake.connections[0]!.protocols, ['bearer', 'jwt.abc']);
  });

  it('rejected handshake: opened rejects, one close event, no crash when nobody awaits', async () => {
    fake.authorizeWs = () => false;
    const stream = client().listen(OPTS);
    const events = record(stream);
    await assert.rejects(stream.opened, /closed before open/);
    assert.equal(stream.state, 'closed');
    const closes = events.filter((e) => e.type === 'close');
    assert.deepEqual(closes, [{ type: 'close', code: 1006, reason: 'connection failed' }]);
    assert.equal(events.filter((e) => e.type === 'error').length, 1, 'no late duplicate errors');
    assert.deepEqual(await stream.close(), { code: 1006, reason: 'connection failed' }, 'close() after failure resolves immediately');

    // Fire-and-forget: an unawaited failing stream must not raise an unhandled rejection.
    client().listen(OPTS);
    await new Promise((r) => setTimeout(r, 50));
  });

  it('close() times out and forces the socket shut if the server never closes', async () => {
    fake.onConnection = () => {}; // ignores CloseStream
    const stream = client().listen(OPTS);
    await stream.opened;
    const started = Date.now();
    const info = await stream.close(100);
    assert.ok(Date.now() - started < 2000);
    assert.equal(stream.state, 'closed');
    assert.equal(typeof info.code, 'number');
  });
});

async function until(cond: () => boolean, timeoutMs = 2000) {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function waitForUtteranceThenClose(stream: { close(): Promise<{ code: number; reason: string }> }, events: ListenEvent[]) {
  await until(() => events.some((e) => e.type === 'utterance'));
  // Let trailing messages (e.g. UtteranceEnd -1) land before closing.
  await new Promise((r) => setTimeout(r, 20));
  return stream.close();
}
