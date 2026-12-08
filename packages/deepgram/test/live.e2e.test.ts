/**
 * Live Deepgram suite. Skipped unless run via `npm run test:live` (VC_LIVE=1)
 * and a key resolves (DEEPGRAM_API_KEY or DEEPGRAM_KEY, env first, then ~/.claude/settings.json env).
 *
 * No audio fixtures: TTS generates the speech, STT must recover it. Tests run
 * in order and share the generated audio. Cost: ~100 TTS characters and well
 * under a minute of STT audio per run.
 *
 * Prints the numbers the endpointing work cares about:
 *   - endpoint latency: last speech byte sent → speech_final received (real time, endpointing=300ms)
 *   - finalize latency: Finalize sent → final transcript received (push-to-talk release)
 */
import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { createDeepgramClient, DeepgramError, resolveDeepgramKey, type DeepgramClient, type ListenEvent } from '../src/index.ts';
import { chunks, norm, parseWav, silence, sleep } from './harness/audio.ts';

const live = process.env.VC_LIVE === '1';
const resolved = live ? resolveDeepgramKey() : null;
const SKIP = (!live && 'run via npm run test:live') || (!resolved && 'no Deepgram key configured (DEEPGRAM_API_KEY or DEEPGRAM_KEY in env or ~/.claude/settings.json env)');

const SENTENCE = 'Run the unit tests for the parser and tell me what failed.';
const RATE = 16000;
const CHUNK_MS = 50;

/** Fraction of expected words present in the transcript (order-insensitive). */
function recall(expected: string, got: string): number {
  const have = new Set(norm(got).split(' '));
  const want = norm(expected).split(' ');
  return want.filter((w) => have.has(w)).length / want.length;
}

/** Stream PCM at real-time pace, as a microphone would. */
async function streamRealtime(send: (c: Uint8Array) => void, pcm: Uint8Array) {
  for (const c of chunks(pcm, CHUNK_MS, RATE)) {
    send(c);
    await sleep(CHUNK_MS);
  }
}

describe('deepgram live', { skip: SKIP }, () => {
  let dg: DeepgramClient;
  let wav: Uint8Array;
  let pcm: Uint8Array;

  before(() => {
    console.log(`  key source: ${resolved?.source} (${resolved?.name})`); // source only, never the key
    dg = createDeepgramClient({ auth: { kind: 'key', key: resolved!.key } });
  });

  it('key works (free call: list projects)', { timeout: 15_000 }, async () => {
    const r = await dg.checkAuth();
    console.log(`  projects visible: ${r.projects}`);
    assert.ok(r.projects >= 0);
  });

  it('TTS: returns 16 kHz mono 16-bit WAV of plausible length', { timeout: 30_000 }, async () => {
    const t0 = Date.now();
    const r = await dg.speak(SENTENCE, { encoding: 'linear16', sampleRate: RATE, container: 'wav' });
    const info = parseWav(r.audio);
    const seconds = info.dataBytes / (RATE * 2);
    console.log(`  tts: model=${r.model} ${r.audio.length} bytes, ${seconds.toFixed(2)}s audio in ${Date.now() - t0}ms (request ${r.requestId})`);
    assert.equal(info.sampleRate, RATE);
    assert.equal(info.channels, 1);
    assert.equal(info.bitsPerSample, 16);
    assert.ok(seconds > 1.5 && seconds < 10, `unexpected duration ${seconds}s`);
    wav = r.audio;
    pcm = info.pcm;
  });

  it('STT prerecorded: transcribes the TTS audio back', { timeout: 30_000 }, async () => {
    assert.ok(wav, 'needs the TTS test');
    const t0 = Date.now();
    const r = await dg.transcribe(wav, { contentType: 'audio/wav' });
    console.log(`  stt: "${r.transcript}" conf=${r.confidence.toFixed(2)} in ${Date.now() - t0}ms`);
    assert.ok(recall(SENTENCE, r.transcript) >= 0.8, `transcript too far from input: "${r.transcript}"`);
  });

  it('STT live: endpointing ends the utterance after trailing silence', { timeout: 60_000 }, async () => {
    assert.ok(pcm, 'needs the TTS test');
    const stream = dg.listen({ encoding: 'linear16', sampleRate: RATE, endpointingMs: 300, utteranceEndMs: 1000 });
    const events: Array<ListenEvent & { at: number }> = [];
    stream.subscribe((e) => events.push({ ...e, at: Date.now() }));
    await stream.opened;

    await streamRealtime((c) => stream.send(c), pcm);
    const speechEndedAt = Date.now();
    await streamRealtime((c) => stream.send(c), silence(2000, RATE));
    const info = await stream.close();

    const speechFinal = events.find((e) => e.type === 'transcript' && e.speechFinal);
    const utterances = events.filter((e) => e.type === 'utterance');
    const kinds = [...new Set(events.map((e) => e.type))].join(', ');
    console.log(`  events seen: ${kinds}`);
    console.log(`  utterances: ${JSON.stringify(utterances.map((u) => u.type === 'utterance' && `${u.reason}: ${u.text}`))}`);
    if (speechFinal) console.log(`  endpoint latency: ${speechFinal.at - speechEndedAt}ms after last speech byte (endpointing=300ms)`);

    assert.equal(info.code, 1000, `closed with ${info.code} ${info.reason}`);
    assert.ok(events.some((e) => e.type === 'speech_started'), 'expected SpeechStarted (vad_events)');
    assert.ok(speechFinal, 'expected speech_final from endpointing');
    assert.ok(events.some((e) => e.type === 'utterance_end'), 'expected UtteranceEnd after 2s of silence');
    assert.ok(events.some((e) => e.type === 'metadata'), 'expected Metadata after CloseStream');
    const text = utterances.map((u) => (u.type === 'utterance' ? u.text : '')).join(' ');
    assert.ok(recall(SENTENCE, text) >= 0.8, `assembled utterance too far from input: "${text}"`);
  });

  it('STT live: Finalize flushes without waiting for silence (push-to-talk release)', { timeout: 60_000 }, async () => {
    assert.ok(pcm, 'needs the TTS test');
    // Endpointing off: only Finalize can produce the final.
    const stream = dg.listen({ encoding: 'linear16', sampleRate: RATE, endpointingMs: false });
    const events: Array<ListenEvent & { at: number }> = [];
    stream.subscribe((e) => events.push({ ...e, at: Date.now() }));
    await stream.opened;
    await streamRealtime((c) => stream.send(c), pcm);
    const finalizedAt = Date.now();
    stream.finalize();
    const deadline = Date.now() + 5000;
    while (!events.some((e) => e.type === 'transcript' && e.isFinal && e.at >= finalizedAt) && Date.now() < deadline) await sleep(10);
    const final = events.find((e) => e.type === 'transcript' && e.isFinal && e.at >= finalizedAt);
    await stream.close();
    if (final) console.log(`  finalize latency: ${final.at - finalizedAt}ms`);
    assert.ok(final, 'expected a final transcript after Finalize');
    const text = events.filter((e) => e.type === 'transcript' && e.isFinal).map((e) => (e.type === 'transcript' ? e.text : '')).join(' ');
    assert.ok(recall(SENTENCE, text) >= 0.8, `finals too far from input: "${text}"`);
  });

  it('temporary token (browser path): mint, then REST + WebSocket with it', { timeout: 60_000 }, async (t) => {
    assert.ok(wav && pcm, 'needs the TTS test');
    let token: string;
    try {
      const g = await dg.grantToken({ ttlSeconds: 30 });
      token = g.accessToken;
      console.log(`  token minted, expires_in=${g.expiresIn}s`);
    } catch (err) {
      if (err instanceof DeepgramError && err.status === 403) {
        t.skip('key lacks Member permission for /v1/auth/grant; browser token path untested');
        return;
      }
      throw err;
    }
    const browser = createDeepgramClient({ auth: { kind: 'token', token } });

    const rest = await browser.transcribe(wav, { contentType: 'audio/wav' });
    assert.ok(recall(SENTENCE, rest.transcript) >= 0.8, `token REST transcript: "${rest.transcript}"`);

    const stream = browser.listen({ encoding: 'linear16', sampleRate: RATE });
    try {
      await stream.opened;
    } catch (err) {
      assert.fail(`WebSocket with ['bearer', token] subprotocol was rejected — the browser path needs another auth route. ${(err as Error).message}`);
    }
    stream.send(pcm.subarray(0, RATE * 2)); // 1s is enough to prove auth
    const info = await stream.close();
    assert.equal(info.code, 1000);
  });
});
