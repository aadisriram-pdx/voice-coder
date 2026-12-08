/**
 * WebSocketGateway against the real app server (real AgentSession + tools,
 * fake model) using Node's built-in WebSocket — the same AgentGateway
 * invariants the MockGateway is held to, plus auth and reconnect.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { CLOSE_BAD_SESSION, CLOSE_SERVER_FULL, CLOSE_UNAUTHORIZED, PROTOCOL, SESSION_PROTOCOL_PREFIX, TOKEN_PROTOCOL_PREFIX } from '../../../agent-server/src/protocol.ts';
import { ACCESS, startAgent, type Harness } from '../../../agent-server/test/fixtures/harness.ts';
import { GatewayBusyError, GatewayDisconnectedError, UnknownQuestionError, UnknownTurnError } from '../../src/gateway/types.ts';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { UnauthorizedError, WebSocketGateway, WIRE } from '../../src/gateway/ws-gateway.ts';
import { AppController, voicePhase } from '../../src/app/controller.ts';
import { FakeSpeechInput, FakeSpeechOutput } from '../../src/speech/fake-speech.ts';
import { record, waitFor } from './helpers.ts';

let h: Harness;
before(async () => (h = await startAgent()));
after(() => h.close());

let seq = 0;
const gateway = (token = ACCESS, extra: Partial<ConstructorParameters<typeof WebSocketGateway>[0]> = {}) =>
  new WebSocketGateway({ url: `${h.wsOrigin}/api/agent`, accessToken: token, sessionId: `gw-test-session-${++seq}`, reconnectMs: 0, ...extra });

describe('WebSocketGateway', () => {
  it('mirrors the server wire constants', () => {
    assert.deepEqual(WIRE, {
      PROTOCOL,
      TOKEN_PREFIX: TOKEN_PROTOCOL_PREFIX,
      SESSION_PREFIX: SESSION_PROTOCOL_PREFIX,
      CLOSE_UNAUTHORIZED,
      CLOSE_BAD_SESSION,
      CLOSE_SERVER_FULL,
    });
  });

  it('connects, learns the workspace, runs a turn; result equals turn_end and state is idle at turn_end', async () => {
    const gw = gateway();
    const rec = record(gw);
    await gw.connect();
    assert.equal(gw.connection, 'connected');
    assert.equal(gw.workspaceLabel, 'demo-workspace');
    const result = await gw.prompt('note: ship it');
    const types = rec.types().filter((t) => t !== 'connection');
    assert.deepEqual(types, ['turn_start', 'tool_start', 'tool_end', 'turn_end']);
    const end = rec.events.find((e) => e.type === 'turn_end');
    assert.ok(end?.type === 'turn_end');
    assert.deepEqual(end.result, result);
    assert.equal(rec.stateAt.find((s) => s.type === 'turn_end')?.state, 'idle');
    gw.dispose();
  });

  it('busy, steer and abort follow the session', async () => {
    const gw = gateway();
    await gw.connect();
    assert.equal(gw.steer('x'), false);
    assert.equal(gw.abort(), false);
    const slow = gw.prompt('a slow job');
    await assert.rejects(gw.prompt('again'), GatewayBusyError);
    await waitFor(() => gw.sessionState === 'running');
    assert.equal(gw.abort(), true);
    assert.equal((await slow).status, 'aborted');
    gw.dispose();
  });

  it('answer(): routed to the agent for the open question; unknown turns are refused', async () => {
    const gw = gateway();
    await gw.connect();
    await assert.rejects(gw.answer('turn-0', { kind: 'option', index: 0 }), UnknownQuestionError);
    assert.equal(gw.sessionState, 'idle', 'a refused request does not leave the gateway "running"');
    const asked = await gw.prompt('flaky tests again');
    assert.equal(asked.question?.options.length, 3);
    const answered = await gw.answer(asked.turnId, { kind: 'option', index: 2 });
    assert.match(answered.response.text, /Mock Stripe in e2e/);
    gw.dispose();
  });

  it('rewind(): files and history back to right after a turn; every device hears rewound; unknown turns refused', async () => {
    const id = `gw-test-session-rewind`;
    const a = gateway(ACCESS, { sessionId: id });
    const b = gateway(ACCESS, { sessionId: id });
    await a.connect();
    await b.connect();
    const recB = record(b);
    const t1 = await a.prompt('first note');
    await a.prompt('second note');
    const notes = join(h.workspaceOf(id), 'notes.md');
    assert.equal(readFileSync(notes, 'utf8'), 'second note\n');
    await a.rewind(t1.turnId);
    assert.equal(readFileSync(notes, 'utf8'), 'first note\n');
    await waitFor(() => recB.events.some((e) => e.type === 'rewound' && e.turnId === t1.turnId));
    const t3 = await a.prompt('third note');
    assert.match(t3.turnId, /^r1-/);
    await assert.rejects(a.rewind('turn-99'), UnknownTurnError);
    await a.rewind(null);
    assert.equal(existsSync(notes), false);
    a.dispose();
    b.dispose();
  });

  it('a rejected access code fails connect with UnauthorizedError and does not retry', async () => {
    let told = 0;
    const gw = gateway('wrong-wrong-wrong-wrong', { reconnectMs: 50, onUnauthorized: () => told++ });
    await assert.rejects(gw.connect(), UnauthorizedError);
    assert.equal(gw.unauthorized, true);
    assert.equal(told, 1);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(gw.connection, 'disconnected');
    await assert.rejects(gw.prompt('x'), GatewayDisconnectedError);
  });

  it('two devices get separate sessions; the same device resumes its own', async () => {
    const a = gateway(ACCESS, { sessionId: 'device-aaaa-1111' });
    const b = gateway(ACCESS, { sessionId: 'device-bbbb-2222' });
    await a.connect();
    await b.connect();
    const busy = a.prompt('a slow job');
    await waitFor(() => a.sessionState === 'running');
    assert.equal((await b.prompt('note from b')).status, 'completed', 'b is not blocked by a');
    a.abort();
    await busy;
    a.dispose();
    const again = gateway(ACCESS, { sessionId: 'device-aaaa-1111' });
    const seen: string[] = [];
    again.subscribe((e) => e.type === 'turn_start' && seen.push(e.prompt));
    await again.connect();
    const r = await again.prompt('the checkout tests are flaky');
    assert.equal(r.turnId, 'turn-2', 'history continued in the resumed session');
    again.dispose();
    b.dispose();
  });

  it('drives the real AppController end to end (text in, question, typed answer)', async () => {
    const gw = gateway();
    const c = new AppController({ gateway: gw, speechIn: new FakeSpeechInput(), speechOut: new FakeSpeechOutput(0), initialMode: 'voice', progressUpdates: false, askGapMs: 5 });
    await c.start();
    c.submit('the checkout tests are flaky', 'text');
    await waitFor(() => voicePhase(c.getState()) === 'waiting', 8000);
    assert.equal(c.getState().workspaceLabel, 'demo-workspace', 'label arrives with the server hello');
    assert.equal(c.submit('pick one', 'voice'), 'command', 'the ask flow handles the choice');
    await waitFor(() => c.getState().agent === 'idle' && /Wait for the Stripe ready event/.test(c.getState().conversation.lastResult?.response.text ?? ''), 8000);
    c.dispose();
  });
});
