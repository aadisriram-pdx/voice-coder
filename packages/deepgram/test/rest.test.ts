import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { createDeepgramClient, DeepgramError } from '../src/index.ts';
import { startFakeDeepgram, type FakeDeepgram } from './harness/fake-deepgram.ts';

const KEY = 'dg-fake-key';
let fake: FakeDeepgram;
before(async () => (fake = await startFakeDeepgram()));
after(() => fake.stop());
beforeEach(() => (fake.calls.length = 0));

const keyClient = () => createDeepgramClient({ auth: { kind: 'key', key: KEY }, baseUrl: fake.baseUrl });

describe('speak', () => {
  it('posts text with Token auth and media params, returns audio bytes and dg headers', async () => {
    fake.http = () => ({ status: 200, headers: { 'content-type': 'audio/wav', 'dg-model-name': 'aura-2-thalia-en', 'dg-request-id': 'req-1' }, body: new Uint8Array([1, 2, 3, 4]) });
    const r = await keyClient().speak('Hello there.', { encoding: 'linear16', sampleRate: 16000, container: 'none' });
    const call = fake.calls[0]!;
    assert.equal(call.method, 'POST');
    assert.equal(call.path, '/v1/speak');
    assert.equal(call.headers.authorization, `Token ${KEY}`);
    assert.equal(call.query.get('model'), 'aura-2-thalia-en');
    assert.equal(call.query.get('encoding'), 'linear16');
    assert.equal(call.query.get('sample_rate'), '16000');
    assert.equal(call.query.get('container'), 'none');
    assert.deepEqual(JSON.parse(call.body.toString()), { text: 'Hello there.' });
    assert.deepEqual([...r.audio], [1, 2, 3, 4]);
    assert.equal(r.contentType, 'audio/wav');
    assert.equal(r.model, 'aura-2-thalia-en');
    assert.equal(r.requestId, 'req-1');
  });

  it('omits unset media params so Deepgram defaults apply', async () => {
    fake.http = () => ({ status: 200, body: new Uint8Array([0]) });
    await keyClient().speak('hi');
    assert.deepEqual([...fake.calls[0]!.query.keys()], ['model']);
  });

  it('rejects empty and over-long text before calling the API', async () => {
    await assert.rejects(keyClient().speak('   '), /empty/);
    await assert.rejects(keyClient().speak('x'.repeat(2001)), /2000/);
    assert.equal(fake.calls.length, 0);
  });

  it('maps API errors to DeepgramError with status, err_msg and request id', async () => {
    fake.http = () => ({ status: 401, headers: { 'dg-request-id': 'req-bad' }, body: JSON.stringify({ err_code: 'INVALID_AUTH', err_msg: 'Invalid credentials.' }) });
    await assert.rejects(keyClient().speak('hi'), (err: unknown) => {
      assert.ok(err instanceof DeepgramError);
      assert.equal(err.status, 401);
      assert.equal(err.requestId, 'req-bad');
      assert.match(err.message, /INVALID_AUTH: Invalid credentials/);
      assert.ok(!err.message.includes(KEY), 'error must not echo the key');
      return true;
    });
  });
});

describe('transcribe', () => {
  it('posts raw audio with its content type and maps the first alternative', async () => {
    fake.http = () => ({
      status: 200,
      body: JSON.stringify({
        metadata: { request_id: 'req-2', duration: 1.5 },
        results: { channels: [{ alternatives: [{ transcript: 'Hello there.', confidence: 0.99 }] }] },
      }),
    });
    const audio = new Uint8Array([9, 8, 7]);
    const r = await keyClient().transcribe(audio, { contentType: 'audio/wav' });
    const call = fake.calls[0]!;
    assert.equal(call.path, '/v1/listen');
    assert.equal(call.headers['content-type'], 'audio/wav');
    assert.equal(call.query.get('model'), 'nova-3');
    assert.equal(call.query.get('smart_format'), 'true');
    assert.deepEqual([...call.body], [9, 8, 7]);
    assert.deepEqual(r, { transcript: 'Hello there.', confidence: 0.99, duration: 1.5, requestId: 'req-2' });
  });

  it('returns an empty transcript for silence instead of throwing', async () => {
    fake.http = () => ({ status: 200, body: JSON.stringify({ metadata: { duration: 1 }, results: { channels: [{ alternatives: [{ transcript: '' }] }] } }) });
    const r = await keyClient().transcribe(new Uint8Array(4), { contentType: 'audio/wav' });
    assert.equal(r.transcript, '');
  });
});

describe('tokens and auth', () => {
  it('grantToken posts ttl_seconds and returns the JWT', async () => {
    fake.http = () => ({ status: 200, body: JSON.stringify({ access_token: 'jwt.abc', expires_in: 60 }) });
    const t = await keyClient().grantToken({ ttlSeconds: 60 });
    assert.equal(fake.calls[0]!.path, '/v1/auth/grant');
    assert.deepEqual(JSON.parse(fake.calls[0]!.body.toString()), { ttl_seconds: 60 });
    assert.deepEqual(t, { accessToken: 'jwt.abc', expiresIn: 60 });
  });

  it('a token client uses Bearer auth and cannot mint tokens', async () => {
    fake.http = () => ({ status: 200, body: JSON.stringify({ projects: [{}, {}] }) });
    const c = createDeepgramClient({ auth: { kind: 'token', token: 'jwt.abc' }, baseUrl: fake.baseUrl });
    assert.deepEqual(await c.checkAuth(), { projects: 2 });
    assert.equal(fake.calls[0]!.headers.authorization, 'Bearer jwt.abc');
    await assert.rejects(c.grantToken(), /requires API key/);
  });

  it('refuses an empty credential at construction', () => {
    assert.throws(() => createDeepgramClient({ auth: { kind: 'key', key: '' } }), /empty/);
  });
});
