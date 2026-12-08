/**
 * End-to-end over real sockets: the agent server with real AgentSessions and
 * tools (fake model). Covers auth, the agent protocol, and session isolation:
 * separate agents, histories, turn locks and workspaces per session id;
 * resume by id; capacity; reaping.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import WebSocket from 'ws';
import { CLOSE_BAD_SESSION, CLOSE_SERVER_FULL, CLOSE_UNAUTHORIZED, PROTOCOL, type ServerMessage } from '../src/index.ts';
import { ACCESS, startAgent, type Harness } from './fixtures/harness.ts';

const protocols = (session: string | null, token = ACCESS) =>
  [PROTOCOL, `token.${Buffer.from(token).toString('base64url')}`, ...(session ? [`session.${session}`] : [])];

const open: WebSocket[] = [];
afterEach(() => open.splice(0).forEach((w) => w.terminate()));

/** A protocol client that records every server message. */
async function client(h: Harness, session: string) {
  const ws = new WebSocket(`${h.wsOrigin}/api/agent`, protocols(session));
  open.push(ws);
  const msgs: ServerMessage[] = [];
  const waiters: Array<{ pred: (m: ServerMessage) => boolean; resolve: (m: ServerMessage) => void }> = [];
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString()) as ServerMessage;
    msgs.push(m);
    for (const w of [...waiters])
      if (w.pred(m)) {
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
  const hello = await next((m) => m.type === 'hello');
  return { ws, msgs, next, hello, send: (m: unknown) => ws.send(JSON.stringify(m)) };
}

const closeCode = (ws: WebSocket) => new Promise<number>((r) => ws.on('close', (c) => r(c)));

describe('agent server', () => {
  let h: Harness;
  before(async () => (h = await startAgent()));
  after(() => h.close());

  it('healthz is open and reports sessions; nothing else is served', async () => {
    assert.deepEqual(await (await fetch(`${h.httpOrigin}/healthz`)).json(), { ok: true, sessions: h.sessions.size });
    assert.equal((await fetch(`${h.httpOrigin}/`)).status, 404, 'no web app here');
    assert.equal((await fetch(`${h.httpOrigin}/api/tts`, { method: 'POST' })).status, 404, 'no speech here');
  });

  it('rejects a bad access code (4401) and a missing or malformed session id (4400)', async () => {
    assert.equal(await closeCode(new WebSocket(`${h.wsOrigin}/api/agent`, protocols('session-aaaa', 'wrong-wrong-wrong-wrong'))), CLOSE_UNAUTHORIZED);
    assert.equal(await closeCode(new WebSocket(`${h.wsOrigin}/api/agent`, protocols(null))), CLOSE_BAD_SESSION);
    assert.equal(await closeCode(new WebSocket(`${h.wsOrigin}/api/agent`, protocols('bad'))), CLOSE_BAD_SESSION);
  });

  it('prompt: events to every client of the session, result to the sender, tools really run', async () => {
    const a = await client(h, 'session-prompt-1');
    const b = await client(h, 'session-prompt-1');
    assert.equal(a.hello.type === 'hello' && a.hello.resumed, false);
    assert.equal(b.hello.type === 'hello' && b.hello.resumed, true, 'second tab joins the same session');
    a.send({ type: 'prompt', id: 'p1', text: 'remember to buy milk' });
    const res = await a.next((m) => m.type === 'result');
    assert.ok(res.type === 'result' && res.result.status === 'completed');
    assert.equal(readFileSync(join(h.workspaceOf('session-prompt-1'), 'notes.md'), 'utf8'), 'remember to buy milk\n');
    await b.next((m) => m.type === 'event' && m.event.type === 'turn_end');
    assert.ok(!b.msgs.some((m) => m.type === 'result'), 'results are private to the requester');
  });

  it('question → answer, busy, steer and abort — per session', async () => {
    const c = await client(h, 'session-qa-0001');
    c.send({ type: 'prompt', id: 'q', text: 'the checkout tests are flaky' });
    const asked = await c.next((m) => m.type === 'result' && m.id === 'q');
    assert.ok(asked.type === 'result' && asked.result.question?.options.length === 3);
    c.send({ type: 'answer', id: 'a', turnId: asked.result.turnId, answer: { kind: 'option', index: 1 } });
    const answered = await c.next((m) => m.type === 'result' && m.id === 'a');
    assert.ok(answered.type === 'result' && /Retry the confirm click/.test(answered.result.response.text));

    c.send({ type: 'prompt', id: 's1', text: 'do the slow thing' });
    await c.next((m) => m.type === 'event' && m.event.type === 'tool_start' && m.event.name === 'bash');
    c.send({ type: 'prompt', id: 's2', text: 'another' });
    const busy = await c.next((m) => m.type === 'error' && m.id === 's2');
    assert.ok(busy.type === 'error' && busy.code === 'busy');
    c.send({ type: 'abort', id: 'ab' });
    const aborted = await c.next((m) => m.type === 'result' && m.id === 's1');
    assert.ok(aborted.type === 'result' && aborted.result.status === 'aborted');
  });
});

describe('session isolation', () => {
  let h: Harness;
  before(async () => (h = await startAgent()));
  after(() => h.close());

  it('two people at once: separate agents, histories, turn locks and workspaces', async () => {
    const alice = await client(h, 'alice-session-1');
    const bob = await client(h, 'bob-session-002');

    alice.send({ type: 'prompt', id: 'a1', text: 'do the slow thing for alice' });
    await alice.next((m) => m.type === 'event' && m.event.type === 'tool_start');
    // Bob is not blocked by Alice's running turn.
    bob.send({ type: 'prompt', id: 'b1', text: 'note for bob' });
    const b1 = await bob.next((m) => m.type === 'result' && m.id === 'b1');
    assert.ok(b1.type === 'result' && b1.result.status === 'completed');
    const a1 = await alice.next((m) => m.type === 'result' && m.id === 'a1');
    assert.ok(a1.type === 'result' && a1.result.status === 'completed');

    // Each saw only their own events.
    const prompts = (msgs: ServerMessage[]) => msgs.flatMap((m) => (m.type === 'event' && m.event.type === 'turn_start' ? [m.event.prompt] : []));
    assert.deepEqual(prompts(alice.msgs), ['do the slow thing for alice']);
    assert.deepEqual(prompts(bob.msgs), ['note for bob']);

    // Separate workspaces: Bob's note is in Bob's directory only.
    assert.equal(readFileSync(join(h.workspaceOf('bob-session-002'), 'notes.md'), 'utf8'), 'note for bob\n');
    assert.equal(existsSync(join(h.workspaceOf('alice-session-1'), 'notes.md')), false);
    assert.equal(h.sessions.size, 2);
  });

  it('reconnecting with the same id resumes the session (history continues)', async () => {
    const first = await client(h, 'resume-session-x');
    first.send({ type: 'prompt', id: 'r1', text: 'the checkout tests are flaky' });
    const asked = await first.next((m) => m.type === 'result');
    first.ws.close();
    await new Promise((r) => setTimeout(r, 50));
    const again = await client(h, 'resume-session-x');
    assert.ok(again.hello.type === 'hello' && again.hello.resumed);
    // The open question from before the reconnect can still be answered.
    assert.ok(asked.type === 'result');
    again.send({ type: 'answer', id: 'r2', turnId: asked.result.turnId, answer: { kind: 'option', index: 0 } });
    const answered = await again.next((m) => m.type === 'result' && m.id === 'r2');
    assert.ok(answered.type === 'result' && /Wait for the Stripe ready event/.test(answered.result.response.text));
  });
});

describe('capacity and reaping', () => {
  let now = 0;
  let h: Harness;
  before(async () => (h = await startAgent({ maxSessions: 2, idleMs: 1000, now: () => now })));
  after(() => h.close());

  it('refuses new sessions when full (4429), reaps idle unattached ones to make room', async () => {
    const a = await client(h, 'cap-session-a');
    const b = await client(h, 'cap-session-b');
    assert.equal(await closeCode(new WebSocket(`${h.wsOrigin}/api/agent`, protocols('cap-session-c'))), CLOSE_SERVER_FULL);
    a.ws.close();
    await new Promise((r) => setTimeout(r, 50));
    now += 500;
    assert.equal(await closeCode(new WebSocket(`${h.wsOrigin}/api/agent`, protocols('cap-session-c'))), CLOSE_SERVER_FULL, 'not idle long enough');
    now += 1000;
    const c = await client(h, 'cap-session-c');
    assert.ok(c.hello.type === 'hello' && !c.hello.resumed);
    assert.ok(!h.sessions.has('cap-session-a'), 'a was reaped');
    assert.ok(h.sessions.has('cap-session-b'), 'b is attached, never reaped');
    b.ws.close();
  });
});
