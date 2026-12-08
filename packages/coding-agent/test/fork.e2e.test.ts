/**
 * Seeding a session from a checkpoint (initialMessages + messagesSnapshot).
 * This is the agent half of rewind/branch: the middleware restores files from
 * its shadow store and starts a new AgentSession from the stored history.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { InvalidHistoryError, validateHistory } from '../src/history.ts';
import type { Message } from '../src/model/types.ts';
import { AgentSession } from '../src/session.ts';
import { assertValidHistory, lastUserTexts } from './harness/assertions.ts';
import { ScriptedModel, call, finalReply, hangUntilAborted, toolTurn, type Step } from './harness/scripted-model.ts';
import { createWorkspace, type Workspace } from './harness/workspace.ts';

const cleanups: Workspace[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((w) => w.cleanup()));
});

const NOW = () => new Date('2026-12-08T00:00:00Z');

async function workspace() {
  const ws = await createWorkspace({ 'a.txt': 'one\n' });
  cleanups.push(ws);
  return ws;
}

function userTexts(messages: readonly Message[]): string[] {
  return messages.flatMap((m) => (m.role === 'user' ? m.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])) : []));
}

describe('initialMessages / messagesSnapshot', () => {
  it('a forked session continues from the checkpoint, not from later turns', async () => {
    const ws = await workspace();
    const original = new AgentSession({
      cwd: ws.dir,
      now: NOW,
      model: new ScriptedModel([
        toolTurn(call('write', { path: 'b.txt', content: 'two\n' })),
        finalReply('Wrote b.', 'I wrote b.'),
        toolTurn(call('write', { path: 'c.txt', content: 'three\n' })),
        finalReply('Wrote c.', 'I wrote c.'),
      ]),
    });
    await original.prompt('write b');
    const checkpoint = original.messagesSnapshot();
    await original.prompt('write c');
    assert.deepEqual(userTexts(original.messages), ['write b', 'write c']);
    assert.deepEqual(userTexts(checkpoint), ['write b'], 'snapshot is not affected by later turns');

    const forkModel = new ScriptedModel([finalReply('Wrote d.', 'I wrote d.')]);
    const fork = new AgentSession({ cwd: ws.dir, now: NOW, model: forkModel, initialMessages: checkpoint, turnIdPrefix: 'r1-' });
    assert.equal(fork.state, 'idle');
    const r = await fork.prompt('write d instead');
    assert.equal(r.status, 'completed');
    assert.equal(r.turnId, 'r1-turn-1', 'forked turns never collide with the original\'s ids');

    const sent = forkModel.requests[0]?.messages ?? [];
    assert.deepEqual(userTexts(sent), ['write b', 'write d instead']);
    assert.equal(sent.length, checkpoint.length + 1);
    assertValidHistory(fork.messages);
    // Original is untouched by the fork.
    assert.deepEqual(userTexts(original.messages), ['write b', 'write c']);
  });

  it('the caller-owned seed array is never mutated, so one checkpoint can seed many forks', async () => {
    const ws = await workspace();
    const seed: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'assistant', content: [{ type: 'text', text: '<text_response>hey</text_response><voice_response>Hey.</voice_response>' }] },
    ];
    const frozen = structuredClone(seed);
    for (const prompt of ['left', 'right']) {
      const s = new AgentSession({ cwd: ws.dir, now: NOW, model: new ScriptedModel([finalReply('ok', 'Okay.')]), initialMessages: seed });
      await s.prompt(prompt);
      assert.deepEqual(userTexts(s.messages), ['hi', prompt]);
    }
    assert.deepEqual(seed, frozen);
  });

  it('seeds from an aborted turn (history ends with tool_results) and stays valid', async () => {
    const ws = await workspace();
    let session!: AgentSession;
    const steps: Step[] = [
      toolTurn(call('read', { path: 'a.txt' })),
      (req) => {
        queueMicrotask(() => session.abort());
        return hangUntilAborted(req);
      },
    ];
    session = new AgentSession({ cwd: ws.dir, now: NOW, model: new ScriptedModel(steps) });
    const aborted = await session.prompt('read a');
    assert.equal(aborted.status, 'aborted');
    const checkpoint = session.messagesSnapshot();
    assert.equal(checkpoint.at(-1)?.role, 'user');

    const model = new ScriptedModel([finalReply('ok', 'Okay.')]);
    const fork = new AgentSession({ cwd: ws.dir, now: NOW, model, initialMessages: checkpoint });
    await fork.prompt('carry on');
    const sent = model.requests[0]?.messages ?? [];
    assert.equal(sent.length, checkpoint.length, 'new prompt merges into the trailing user message');
    assert.deepEqual(sent.at(-1)?.content.map((blk) => blk.type), ['tool_result', 'text']);
    assert.deepEqual(lastUserTexts(sent), ['carry on']);
    assertValidHistory(fork.messages);
  });

  it('empty initialMessages behaves like a fresh session', async () => {
    const ws = await workspace();
    const s = new AgentSession({ cwd: ws.dir, now: NOW, model: new ScriptedModel([finalReply('ok', 'Okay.')]), initialMessages: [] });
    await s.prompt('hi');
    assert.equal(s.messages.length, 2);
  });

  const u = (text: string): Message => ({ role: 'user', content: [{ type: 'text', text }] });
  const a = (text: string): Message => ({ role: 'assistant', content: [{ type: 'text', text }] });
  const invalid: [string, Message[], RegExp][] = [
    ['starts with assistant', [a('x')], /start with a user/],
    ['two users in a row', [u('x'), u('y')], /alternate/],
    ['empty content', [{ role: 'user', content: [] }], /empty content/],
    ['dangling tool_use', [u('x'), { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read', input: {} }] }], /no tool_result/],
    [
      'unanswered tool_use',
      [u('x'), { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read', input: {} }] }, u('y')],
      /t1 in message 1 has no tool_result/,
    ],
    [
      'orphan tool_result',
      [u('x'), a('y'), { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'nope', content: '' }] }],
      /answers no tool_use/,
    ],
    [
      'tool_result after text',
      [
        u('x'),
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read', input: {} }] },
        { role: 'user', content: [{ type: 'text', text: 'hm' }, { type: 'tool_result', tool_use_id: 't1', content: '' }] },
      ],
      /after text/,
    ],
  ];
  for (const [name, messages, reason] of invalid) {
    it(`rejects a seed that ${name}`, async () => {
      const ws = await workspace();
      assert.match(validateHistory(messages) ?? '', reason);
      assert.throws(
        () => new AgentSession({ cwd: ws.dir, now: NOW, model: new ScriptedModel([]), initialMessages: messages }),
        (err) => err instanceof InvalidHistoryError && reason.test(err.message),
      );
    });
  }
});
