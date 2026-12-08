/**
 * End-to-end over real sockets: real server, real AgentSession + tools in a
 * temp workspace, fake model, fake Deepgram. Covers auth, static serving,
 * the agent protocol (prompt / question+answer / steer / abort / busy), and
 * both Deepgram proxies.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import WebSocket from 'ws';
import { CLOSE_UNAUTHORIZED, PROTOCOL, type ServerMessage } from '../src/index.ts';
import { ACCESS, DG_KEY, startApp, type Harness } from './fixtures/harness.ts';

const auth = { Authorization: `Bearer ${ACCESS}` };
const protocols = (token = ACCESS) => [PROTOCOL, `token.${Buffer.from(token).toString('base64url')}`];

/** A protocol client that records every server message. */
async function client(h: Harness, token = ACCESS) {
  const ws = new WebSocket(`${h.wsOrigin}/api/agent`, protocols(token));
  const msgs: ServerMessage[] = [];
  const waiters: Array<{ pred: (m: ServerMessage) => boolean; resolve: (m: ServerMessage) => void }> = [];
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString()) as ServerMessage;
    msgs.push(m);
    for (const w of [...waiters]) if (w.pred(m)) {
      waiters.splice(waiters.indexOf(w), 1);
      w.resolve(m);
    }
  });
  const next = (pred: (m: ServerMessage) => boolean) =>
    new Promise<ServerMessage>((resolve, reject) => {
      const hit = msgs.find(pred);
      if (hit) return resolve(hit);
      waiters.push({ pred, resolve });
      setTimeout(() => reject(new Error('timed out waiting for message')), 8000);
    });
  await next((m) => m.type === 'hello');
  return { ws, msgs, next, send: (m: unknown) => ws.send(JSON.stringify(m)) };
}

describe('http', () => {
  let h: Harness;
  before(async () => (h = await startApp()));
  after(() => h.close());

  it('healthz is open; /api needs the access code', async () => {
    assert.equal((await fetch(`${h.origin}/healthz`)).status, 200);
    assert.equal((await fetch(`${h.origin}/api/session`)).status, 401);
    assert.equal((await fetch(`${h.origin}/api/session`, { headers: { Authorization: 'Bearer wrong-code-wrong-code' } })).status, 401);
    const ok = await fetch(`${h.origin}/api/session`, { headers: auth });
    assert.deepEqual(await ok.json(), { workspaceLabel: 'demo-workspace', deepgram: false, recap: true });
  });

  it('serves the web app with SPA fallback, caches hashed assets, blocks traversal', async () => {
    const index = await fetch(`${h.origin}/`);
    assert.match(await index.text(), /Voice Coder/);
    assert.equal(index.headers.get('cache-control'), 'no-cache');
    assert.match(await (await fetch(`${h.origin}/some/route`)).text(), /Voice Coder/);
    const asset = await fetch(`${h.origin}/assets/app-abc123.js`);
    assert.equal(asset.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal((await fetch(`${h.origin}/assets/missing.js`)).status, 404);
    for (const raw of ['/../../../../etc/passwd', '/assets/..%2f..%2f..%2fetc%2fpasswd', '/..%5c..%5cetc%5cpasswd']) {
      const res = await rawGet(h.origin, raw);
      assert.doesNotMatch(res.body, /root:/, raw);
      assert.ok([403, 404].includes(res.status) || /Voice Coder/.test(res.body), `${raw} -> ${res.status}`);
    }
    assert.equal(index.headers.get('x-frame-options'), 'DENY');
  });

  it('recap: the fast model writes a speakable summary; bad requests are 400; auth required', async () => {
    const post = (body: unknown, headers: Record<string, string> = auth) =>
      fetch(`${h.origin}/api/recap`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const turns = [
      { turnId: 'turn-1', prompt: 'add a login page', voice: 'Done.', status: 'completed' },
      { turnId: 'turn-2', prompt: 'run the tests', voice: 'All pass.', status: 'completed' },
    ];
    const w = await post({ kind: 'window', turns });
    assert.equal(w.status, 200);
    assert.deepEqual(await w.json(), { text: 'Recap: Turn 1 was add a login page. Turn 2 was run the tests.' }, 'markdown stripped');
    const t = await post({ kind: 'turn', turn: turns[0], stepsBack: 1 });
    assert.deepEqual(await t.json(), { text: 'Before that, you asked for add a login page. Say recap to go further back, or done.' });
    assert.equal((await post({ kind: 'window', turns: [] })).status, 400);
    assert.equal((await post({ kind: 'nope' })).status, 400);
    assert.equal((await post({ kind: 'window', turns }, {})).status, 401);
  });

  it('speech endpoints answer 503 without a Deepgram key', async () => {
    const r = await fetch(`${h.origin}/api/tts`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{"text":"hi"}' });
    assert.equal(r.status, 503);
  });
});

describe('agent socket', () => {
  let h: Harness;
  const open: WebSocket[] = [];
  before(async () => (h = await startApp()));
  afterEach(() => open.splice(0).forEach((w) => w.terminate()));
  after(() => h.close());

  it('rejects a bad access code with close 4401', async () => {
    const ws = new WebSocket(`${h.wsOrigin}/api/agent`, protocols('nope-nope-nope-nope'));
    const code = await new Promise<number>((r) => ws.on('close', (c) => r(c)));
    assert.equal(code, CLOSE_UNAUTHORIZED);
  });

  it('prompt: events stream to every client, result only to the sender, tools really run', async () => {
    const a = await client(h);
    const b = await client(h);
    open.push(a.ws, b.ws);
    assert.deepEqual(a.msgs[0], { type: 'hello', protocol: PROTOCOL, workspaceLabel: 'demo-workspace', sessionState: 'idle' });

    a.send({ type: 'prompt', id: 'p1', text: 'remember to buy milk' });
    const res = await a.next((m) => m.type === 'result');
    assert.ok(res.type === 'result' && res.result.status === 'completed');
    assert.match(res.result.response.voice, /saved that to your notes/);
    assert.equal(readFileSync(join(h.workspace, 'notes.md'), 'utf8'), 'remember to buy milk\n');

    await b.next((m) => m.type === 'event' && m.event.type === 'turn_end');
    const kinds = (msgs: ServerMessage[]) => msgs.filter((m) => m.type === 'event').map((m) => (m.type === 'event' ? m.event.type : ''));
    assert.deepEqual(kinds(b.msgs), ['turn_start', 'tool_start', 'tool_end', 'turn_end']);
    assert.ok(!b.msgs.some((m) => m.type === 'result'), 'results are private to the requester');
    const end = a.msgs.find((m) => m.type === 'event' && m.event.type === 'turn_end');
    assert.ok(end?.type === 'event' && end.event.type === 'turn_end');
    assert.deepEqual(end.event.result, res.result, 'result equals the turn_end payload');
    assert.ok(a.msgs.indexOf(end) < a.msgs.indexOf(res), 'turn_end arrives before the result');
  });

  it('question → answer: only for the latest turn, formatted by the agent', async () => {
    const c = await client(h);
    open.push(c.ws);
    c.send({ type: 'answer', id: 'x', turnId: 'turn-999', answer: { kind: 'option', index: 0 } });
    const unknown = await c.next((m) => m.type === 'error' && m.id === 'x');
    assert.ok(unknown.type === 'error' && unknown.code === 'unknown_question');

    c.send({ type: 'prompt', id: 'q', text: 'the checkout tests are flaky' });
    const asked = await c.next((m) => m.type === 'result' && m.id === 'q');
    assert.ok(asked.type === 'result');
    assert.equal(asked.result.question?.options.length, 3);
    assert.doesNotMatch(asked.result.response.text, /ask_user/);

    c.send({ type: 'answer', id: 'a', turnId: asked.result.turnId, answer: { kind: 'option', index: 1 } });
    const start = await c.next((m) => m.type === 'event' && m.event.type === 'turn_start' && m.event.prompt.startsWith('[Answer'));
    assert.ok(start.type === 'event' && start.event.type === 'turn_start');
    assert.equal(start.event.prompt, '[Answer to your question] "How should I fix the race?" -> option 2: Retry the confirm click');
    const answered = await c.next((m) => m.type === 'result' && m.id === 'a');
    assert.ok(answered.type === 'result' && /Retry the confirm click/.test(answered.result.response.text));

    c.send({ type: 'answer', id: 'again', turnId: asked.result.turnId, answer: { kind: 'option', index: 0 } });
    const closed = await c.next((m) => m.type === 'error' && m.id === 'again');
    assert.ok(closed.type === 'error' && closed.code === 'unknown_question', 'answered questions are closed');
  });

  it('busy while running; steer and abort are acknowledged', async () => {
    const c = await client(h);
    open.push(c.ws);
    c.send({ type: 'prompt', id: 's1', text: 'do the slow thing' });
    await c.next((m) => m.type === 'event' && m.event.type === 'tool_start');
    c.send({ type: 'prompt', id: 's2', text: 'another' });
    const busy = await c.next((m) => m.type === 'error' && m.id === 's2');
    assert.ok(busy.type === 'error' && busy.code === 'busy');

    c.send({ type: 'steer', id: 'st', text: 'use the fast path' });
    const ack = await c.next((m) => m.type === 'ack' && m.id === 'st');
    assert.ok(ack.type === 'ack' && ack.ok);
    const steered = await c.next((m) => m.type === 'result' && m.id === 's1');
    assert.ok(steered.type === 'result' && /changed course/i.test(steered.result.response.voice));

    c.send({ type: 'prompt', id: 's3', text: 'slow again' });
    await c.next((m) => m.type === 'event' && m.event.type === 'tool_start' && a(m) > 1);
    c.send({ type: 'abort', id: 'ab' });
    const aborted = await c.next((m) => m.type === 'result' && m.id === 's3');
    assert.ok(aborted.type === 'result' && aborted.result.status === 'aborted');
    c.send({ type: 'abort', id: 'idle' });
    const idleAck = await c.next((m) => m.type === 'ack' && m.id === 'idle');
    assert.ok(idleAck.type === 'ack' && !idleAck.ok);

    function a(_m: ServerMessage) {
      return c.msgs.filter((m) => m.type === 'event' && m.event.type === 'tool_start').length;
    }
  });

  it('malformed messages get bad_request, the socket stays usable', async () => {
    const c = await client(h);
    open.push(c.ws);
    c.ws.send('not json');
    c.send({ type: 'prompt', id: 'empty', text: '   ' });
    const err = await c.next((m) => m.type === 'error' && m.id === 'empty');
    assert.ok(err.type === 'error' && err.code === 'bad_request');
    assert.equal(c.ws.readyState, WebSocket.OPEN);
  });
});

describe('deepgram proxy', () => {
  let h: Harness;
  before(async () => (h = await startApp({ deepgram: true })));
  after(() => h.close());

  it('session reports deepgram; TTS streams audio using the server key', async () => {
    assert.deepEqual(await (await fetch(`${h.origin}/api/session`, { headers: auth })).json(), { workspaceLabel: 'demo-workspace', deepgram: true, recap: true });
    const r = await fetch(`${h.origin}/api/tts`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Hello there.' }) });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'audio/mpeg');
    assert.equal(Buffer.from(await r.arrayBuffer()).toString(), 'ID3fake-mp3-bytes');
    const sent = h.deepgram!.ttsRequests.at(-1)!;
    assert.equal(sent.auth, `Token ${DG_KEY}`);
    assert.match(sent.query, /model=aura-2-thalia-en/);
    assert.deepEqual(JSON.parse(sent.body), { text: 'Hello there.' });
  });

  it('TTS: bad bodies are 400, upstream failures are 502 without leaking upstream details', async () => {
    const post = (body: string) => fetch(`${h.origin}/api/tts`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body });
    assert.equal((await post('{"text":"  "}')).status, 400);
    assert.equal((await post('nope')).status, 400);
    h.deepgram!.ttsStatus = 500;
    const r = await post('{"text":"hi"}');
    assert.equal(r.status, 502);
    assert.doesNotMatch(await r.text(), /request id/);
    h.deepgram!.ttsStatus = 200;
    assert.equal((await fetch(`${h.origin}/api/tts`, { method: 'POST', body: '{"text":"hi"}' })).status, 401);
  });

  it('STT: relays audio up and Deepgram JSON down, with endpointing params and the server key', async () => {
    const ws = new WebSocket(`${h.wsOrigin}/api/stt`, protocols());
    const got: string[] = [];
    ws.on('message', (d) => got.push(d.toString()));
    await new Promise((r) => ws.on('open', r));
    ws.send(Buffer.from([1, 2, 3, 4]));
    await waitFor(() => got.length >= 3);
    assert.deepEqual(got.map((g) => JSON.parse(g).type), ['Results', 'Results', 'UtteranceEnd']);
    const closed = new Promise<number>((r) => ws.on('close', (c) => r(c)));
    ws.send(JSON.stringify({ type: 'CloseStream' }));
    assert.equal(await closed, 1000, 'Deepgram closing ends the client socket');

    const conn = h.deepgram!.sttConnections.at(-1)!;
    assert.equal(conn.auth, `Token ${DG_KEY}`);
    for (const p of ['model=nova-3', 'interim_results=true', 'endpointing=300', 'utterance_end_ms=1000']) assert.match(conn.query, new RegExp(p));
    assert.deepEqual(conn.received[0], Buffer.from([1, 2, 3, 4]));
  });

  it('STT rejects a bad access code', async () => {
    const ws = new WebSocket(`${h.wsOrigin}/api/stt`, protocols('bad-bad-bad-bad-bad'));
    assert.equal(await new Promise<number>((r) => ws.on('close', (c) => r(c))), CLOSE_UNAUTHORIZED);
  });
});

/** GET without URL normalisation, so `..` reaches the server as sent. */
function rawGet(origin: string, path: string): Promise<{ status: number; body: string }> {
  const { hostname, port } = new URL(origin);
  return new Promise((resolve, reject) => {
    const req = request({ host: hostname, port, path, method: 'GET' }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function waitFor(pred: () => boolean, ms = 4000) {
  const t = Date.now();
  while (!pred()) {
    if (Date.now() - t > ms) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}
