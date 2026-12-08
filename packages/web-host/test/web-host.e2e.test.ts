/**
 * The web host over real HTTP: auth, config (agent URL + which helpers are
 * on), Deepgram token minting (injected minter), recap summaries (fake model),
 * static serving with SPA fallback, and graceful "off" states.
 */
import { createProgressWriter, PROGRESS_SYSTEM } from '../src/progress.ts';
import { ACK_SYSTEM, createAckWriter } from '../src/ack.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { ModelClient } from '@voice-coder/coding-agent';
import { createRecapSummarizer, createWebHost, type WebHost } from '../src/index.ts';

const CODE = 'host-access-code-0123456789';
const auth = { Authorization: `Bearer ${CODE}` };
const dirs: string[] = [];

const ackSeen: string[] = [];
const progressSeen: string[] = [];

async function start(opts: { deepgram?: boolean; recap?: boolean } = {}) {
  const dist = mkdtempSync(join(tmpdir(), 'vc-host-'));
  dirs.push(dist);
  mkdirSync(join(dist, 'assets'));
  writeFileSync(join(dist, 'index.html'), '<!doctype html><title>Voice Coder</title>');
  writeFileSync(join(dist, 'assets', 'app-1.js'), 'x');
  let minted = 0;
  const model: ModelClient = {
    complete: async (req) => {
      const body = req.messages[0]?.content[0];
      const asked = body && body.type === 'text' ? [...body.text.matchAll(/User asked: (.+)/g)].map((m) => m[1]) : [];
      return { content: [{ type: 'text', text: `**Recap:** you asked to ${asked.join(', then ')}.` }], stopReason: 'end_turn' };
    },
  };
  const host: WebHost = createWebHost({
    accessToken: CODE,
    webDist: dist,
    agentUrl: 'wss://agent.example.test',
    deepgramToken: opts.deepgram === false ? null : async () => ({ accessToken: `jwt-${++minted}`, expiresIn: 60 }),
    recap: opts.recap === false ? null : createRecapSummarizer(model),
    progress:
      opts.recap === false
        ? null
        : createProgressWriter({
            complete: async (req) => {
              const body = req.messages[0]?.content[0];
              progressSeen.push(body && body.type === 'text' ? body.text : '');
              return { content: [{ type: 'text', text: 'I found the `matches` list and I am adding a filter.' }], stopReason: 'end_turn' };
            },
          }),
    ack:
      opts.recap === false
        ? null
        : createAckWriter({
            complete: async (req) => {
              ackSeen.push(req.system);
              return { content: [{ type: 'text', text: '"On it, starting your `weather` app now."' }], stopReason: 'end_turn' };
            },
          }),
  });
  await new Promise<void>((r) => host.server.listen(0, '127.0.0.1', r));
  return { host, origin: `http://127.0.0.1:${(host.server.address() as AddressInfo).port}` };
}

after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

describe('web host', () => {
  let s: Awaited<ReturnType<typeof start>>;
  before(async () => (s = await start()));
  after(() => s.host.close());

  it('config tells the client where the agent is and what is available; needs the access code', async () => {
    assert.equal((await fetch(`${s.origin}/api/config`)).status, 401);
    assert.deepEqual(await (await fetch(`${s.origin}/api/config`, { headers: auth })).json(), { agentUrl: 'wss://agent.example.test', deepgram: true, recap: true, ack: true, progress: true });
  });

  it('mints a fresh short-lived Deepgram token per request, never cached', async () => {
    const r1 = await fetch(`${s.origin}/api/deepgram/token`, { headers: auth });
    assert.equal(r1.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await r1.json(), { accessToken: 'jwt-1', expiresIn: 60 });
    assert.deepEqual(await (await fetch(`${s.origin}/api/deepgram/token`, { headers: auth })).json(), { accessToken: 'jwt-2', expiresIn: 60 });
    assert.equal((await fetch(`${s.origin}/api/deepgram/token`)).status, 401);
  });

  it('recap: fast-model text, cleaned for speech; malformed requests are 400', async () => {
    const turns = [{ turnId: 't1', prompt: 'add login', voice: 'Done.', status: 'completed' }];
    const r = await fetch(`${s.origin}/api/recap`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'window', turns }) });
    assert.deepEqual(await r.json(), { text: 'Recap: you asked to add login.' });
    const bad = await fetch(`${s.origin}/api/recap`, { method: 'POST', headers: auth, body: '{"kind":"window","turns":[]}' });
    assert.equal(bad.status, 400);
  });

  it('ack: one short "starting on it" sentence from the fast model, cleaned for speech; needs the code', async () => {
    const r = await fetch(`${s.origin}/api/ack`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: 'I want to build a weather app' }) });
    assert.deepEqual(await r.json(), { text: 'On it, starting your weather app now.' });
    assert.equal(ackSeen.at(-1), ACK_SYSTEM);
    assert.match(ACK_SYSTEM, /never by repeating their phrasing/);
    assert.equal((await fetch(`${s.origin}/api/ack`, { method: 'POST', headers: auth, body: '{"prompt":" "}' })).status, 400);
    assert.equal((await fetch(`${s.origin}/api/ack`, { method: 'POST', body: '{"prompt":"x"}' })).status, 401);
  });

  it('progress: a short update from the fast model about the recent steps, cleaned for speech', async () => {
    const body = { prompt: 'show only my players', recent: ['Read matches.js', 'Note: Matches are grouped by day.'], said: ['On it.'], elapsedS: 12 };
    const r = await fetch(`${s.origin}/api/progress`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.deepEqual(await r.json(), { text: 'I found the matches list and I am adding a filter.' });
    assert.match(progressSeen.at(-1)!, /Request: show only my players[\s\S]*Working for 12 seconds[\s\S]*Already said: On it\.[\s\S]*- Read matches\.js\n- Note: Matches are grouped by day\./);
    assert.match(PROGRESS_SYSTEM, /Prefer findings and decisions over tool names/);
    assert.equal((await fetch(`${s.origin}/api/progress`, { method: 'POST', headers: auth, body: JSON.stringify({ ...body, recent: [] }) })).status, 400);
    assert.equal((await fetch(`${s.origin}/api/progress`, { method: 'POST', body: JSON.stringify(body) })).status, 401);
  });

  it('serves the app with SPA fallback and immutable hashed assets', async () => {
    assert.match(await (await fetch(`${s.origin}/anything`)).text(), /Voice Coder/);
    assert.equal((await fetch(`${s.origin}/assets/app-1.js`)).headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal((await fetch(`${s.origin}/assets/nope.js`)).status, 404);
    assert.deepEqual(await (await fetch(`${s.origin}/healthz`)).json(), { ok: true });
  });
});

describe('web host without keys', () => {
  it('reports helpers off and answers 503, so the client falls back cleanly', async () => {
    const s = await start({ deepgram: false, recap: false });
    try {
      assert.deepEqual(await (await fetch(`${s.origin}/api/config`, { headers: auth })).json(), { agentUrl: 'wss://agent.example.test', deepgram: false, recap: false, ack: false, progress: false });
      assert.equal((await fetch(`${s.origin}/api/deepgram/token`, { headers: auth })).status, 503);
      assert.equal((await fetch(`${s.origin}/api/recap`, { method: 'POST', headers: auth, body: '{}' })).status, 503);
      assert.equal((await fetch(`${s.origin}/api/ack`, { method: 'POST', headers: auth, body: '{"prompt":"x"}' })).status, 503);
    } finally {
      await s.host.close();
    }
  });
});
