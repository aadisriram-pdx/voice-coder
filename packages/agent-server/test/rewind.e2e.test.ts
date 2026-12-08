/**
 * Rewind end to end over real sockets: real AgentSessions and tools (fake
 * model) writing real files; checkpoints after every turn; `rewind` restores
 * the files and continues from that turn's history with a fresh agent.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import WebSocket from 'ws';
import { PROTOCOL, type ServerMessage } from '../src/index.ts';
import { ACCESS, startAgent, type Harness } from './fixtures/harness.ts';

const protocols = (session: string) => [PROTOCOL, `token.${Buffer.from(ACCESS).toString('base64url')}`, `session.${session}`];
const open: WebSocket[] = [];
afterEach(() => open.splice(0).forEach((w) => w.terminate()));

async function client(h: Harness, session: string) {
  const ws = new WebSocket(`${h.wsOrigin}/api/agent`, protocols(session));
  open.push(ws);
  const msgs: ServerMessage[] = [];
  ws.on('message', (d) => msgs.push(JSON.parse(d.toString()) as ServerMessage));
  const next = async (pred: (m: ServerMessage) => boolean, from = 0): Promise<ServerMessage> => {
    const t0 = Date.now();
    for (;;) {
      const hit = msgs.slice(from).find(pred);
      if (hit) return hit;
      if (Date.now() - t0 > 8000) throw new Error('timed out waiting for message');
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  await next((m) => m.type === 'hello');
  let n = 0;
  const send = (m: Record<string, unknown>) => {
    const id = `m${++n}`;
    ws.send(JSON.stringify({ ...m, id }));
    return id;
  };
  const reply = (id: string) => next((m) => 'id' in m && m.id === id);
  const prompt = async (text: string) => {
    const r = await reply(send({ type: 'prompt', text }));
    assert.equal(r.type, 'result', JSON.stringify(r));
    return r.type === 'result' ? r.result : null!;
  };
  return { ws, msgs, send, reply, prompt, next };
}

/** User prompts in the agent's history, via the registry. */
function historyPrompts(h: Harness, id: string): string[] {
  const at = h.sessions.attach(id, () => {});
  assert.ok(at.ok);
  const texts = at.hub.session.messagesSnapshot!().flatMap((m) => (m.role === 'user' ? m.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])) : []));
  at.detach();
  return texts;
}

describe('rewind', () => {
  let h: Harness;
  before(async () => (h = await startAgent()));
  after(() => h.close());

  it('restores files to right after the chosen turn and continues from that turn\'s history', async () => {
    const id = 'session-rewind-1';
    const a = await client(h, id);
    const b = await client(h, id); // a second device on the same session
    const ws = h.workspaceOf(id);
    const notes = () => readFileSync(join(ws, 'notes.md'), 'utf8');

    const t1 = await a.prompt('first note');
    assert.equal(notes(), 'first note\n');
    await a.prompt('second note');
    writeFileSync(join(ws, 'later.txt'), 'made after turn one'); // a file that did not exist after turn one
    mkdirSync(join(ws, 'node_modules', 'dep'), { recursive: true });
    writeFileSync(join(ws, 'node_modules', 'dep', 'index.js'), 'kept'); // dependencies are never touched
    assert.equal(notes(), 'second note\n');

    const from = b.msgs.length;
    const r = await a.reply(a.send({ type: 'rewind', turnId: t1.turnId }));
    assert.deepEqual(r, { type: 'ack', id: (r as { id: string }).id, ok: true });
    await b.next((m) => m.type === 'rewound' && m.turnId === t1.turnId, from);

    assert.equal(notes(), 'first note\n', 'files are back to right after turn one');
    assert.equal(existsSync(join(ws, 'later.txt')), false, 'later files are gone');
    assert.equal(readFileSync(join(ws, 'README.md'), 'utf8'), `# workspace ${id}\n`);
    assert.equal(readFileSync(join(ws, 'node_modules', 'dep', 'index.js'), 'utf8'), 'kept');
    assert.deepEqual(historyPrompts(h, id), ['first note'], 'the agent remembers turn one only');

    const t3 = await a.prompt('third note');
    assert.equal(t3.turnId, 'r1-turn-1', 'turn ids never collide with the abandoned line');
    assert.equal(notes(), 'third note\n');
    assert.deepEqual(historyPrompts(h, id), ['first note', 'third note']);

    // Back to the very start: no notes at all, empty history.
    const r2 = await a.reply(a.send({ type: 'rewind', turnId: null }));
    assert.equal(r2.type, 'ack');
    assert.equal(existsSync(join(ws, 'notes.md')), false);
    assert.deepEqual(historyPrompts(h, id), []);
  });

  it('refuses while a turn runs, and for an unknown turn', async () => {
    const a = await client(h, 'session-rewind-2');
    const t1 = await a.prompt('a note');
    const running = a.send({ type: 'prompt', text: 'a slow task' });
    await a.next((m) => m.type === 'event' && m.event.type === 'tool_start');
    const busy = await a.reply(a.send({ type: 'rewind', turnId: t1.turnId }));
    assert.equal(busy.type === 'error' && busy.code, 'busy');
    await a.reply(running);
    const unknown = await a.reply(a.send({ type: 'rewind', turnId: 'turn-99' }));
    assert.equal(unknown.type === 'error' && unknown.code, 'unknown_turn');
    const bad = await a.reply(a.send({ type: 'rewind' }));
    assert.equal(bad.type === 'error' && bad.code, 'bad_request');
  });
});
