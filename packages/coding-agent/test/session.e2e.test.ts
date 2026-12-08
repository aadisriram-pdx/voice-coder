/**
 * End-to-end tests of the agent loop: scripted model + REAL tools + real temp
 * workspace. Only the LLM is faked; everything across the agent boundary
 * (files, processes, events, history) is real.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { AgentBusyError, type AgentEvent } from '../src/contract.ts';
import type { ToolResultBlock } from '../src/model/types.ts';
import { STEER_PREFIX } from '../src/prompt.ts';
import { AgentSession, type AgentSessionOptions } from '../src/session.ts';
import { assertSpeakable, assertValidHistory, lastUserTexts, recordEvents } from './harness/assertions.ts';
import {
  ScriptedModel,
  call,
  finalReply,
  hangUntilAborted,
  plainReply,
  say,
  toolTurn,
  type Step,
} from './harness/scripted-model.ts';
import { createWorkspace, type Workspace } from './harness/workspace.ts';

const cleanups: Workspace[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((w) => w.cleanup()));
});

async function setup(files: Record<string, string>, steps: Step[], opts: Partial<AgentSessionOptions> = {}) {
  const ws = await createWorkspace(files);
  cleanups.push(ws);
  const model = new ScriptedModel(steps);
  const session = new AgentSession({ cwd: ws.dir, model, now: () => new Date('2026-12-01T00:00:00Z'), ...opts });
  const events = recordEvents(session);
  return { ws, model, session, events };
}

function toolResults(req: { messages: readonly { role: string; content: readonly unknown[] }[] }): ToolResultBlock[] {
  const last = req.messages.at(-1);
  return (last?.content ?? []).filter((b): b is ToolResultBlock => (b as { type: string }).type === 'tool_result');
}

describe('AgentSession e2e', () => {
  it('reads, edits, runs a check and returns a dual response', async () => {
    const files = {
      'src/math.js': 'export const add = (a, b) => a - b;\n',
      'check.js': "import { add } from './src/math.js';\nif (add(2, 3) !== 5) { console.log('FAIL'); process.exit(1); }\nconsole.log('PASS');\n",
      'package.json': '{"type":"module"}\n',
    };
    const { ws, model, session, events } = await setup(files, [
      toolTurn(say('Let me look at the add function.'), call('read', { path: 'src/math.js' })),
      (req) => {
        assert.match(toolResults(req)[0]?.content ?? '', /a - b/, 'model must see file contents');
        return toolTurn(call('edit', { path: 'src/math.js', oldText: 'a - b', newText: 'a + b' }));
      },
      toolTurn(call('bash', { command: 'node check.js' })),
      (req) => {
        const [r] = toolResults(req);
        assert.equal(r?.is_error, undefined);
        assert.match(r?.content ?? '', /PASS/);
        return finalReply(
          'Fixed `add` in `src/math.js` — it subtracted instead of adding.\n\n```diff\n- a - b\n+ a + b\n```\nCheck: **PASS**',
          'I fixed the add function. It was subtracting. The check passes now.',
        );
      },
    ]);

    const result = await session.prompt('the add function is broken, fix it');

    assert.equal(result.status, 'completed');
    assert.equal(result.voiceSource, 'model');
    assert.equal(result.iterations, 4);
    assert.equal(result.toolCalls, 3);
    assert.match(result.response.text, /```diff/);
    assert.equal(result.response.voice, 'I fixed the add function. It was subtracting. The check passes now.');
    assertSpeakable(result.response.voice);
    assert.equal(await ws.read('src/math.js'), 'export const add = (a, b) => a + b;\n');

    assert.deepEqual(
      events.map((e) => e.type),
      ['turn_start', 'assistant_text', 'tool_start', 'tool_end', 'tool_start', 'tool_end', 'tool_start', 'tool_end', 'turn_end'],
    );
    const end = events.at(-1) as Extract<AgentEvent, { type: 'turn_end' }>;
    assert.deepEqual(end.result, result);

    const first = model.requests[0]!;
    assert.deepEqual(first.tools.map((t) => t.name), ['read', 'write', 'edit', 'bash']);
    assert.match(first.system, new RegExp(`Working directory: ${ws.dir}`));
    assert.match(first.system, /<voice_response>/);
    assert.equal(session.state, 'idle');
    assertValidHistory(session.messages);
  });

  it('feeds tool errors back so the model can recover', async () => {
    const { ws, model, session } = await setup({ 'a.txt': 'hello world\n' }, [
      toolTurn(call('edit', { path: 'a.txt', oldText: 'hello  world', newText: 'hi' }), call('nonexistent', {}), call('read', { nope: 1 })),
      (req) => {
        const results = toolResults(req);
        assert.equal(results.length, 3);
        assert.ok(results.every((r) => r.is_error === true));
        assert.match(results[0]!.content, /Could not find oldText/);
        assert.match(results[1]!.content, /Unknown tool "nonexistent"\. Available: read, write, edit, bash/);
        assert.match(results[2]!.content, /Invalid arguments for read/);
        return toolTurn(call('edit', { path: 'a.txt', oldText: 'hello world', newText: 'hi' }));
      },
      finalReply('Replaced greeting.', 'Done. I changed the greeting.'),
    ]);

    const result = await session.prompt('change greeting to hi');
    assert.equal(result.status, 'completed');
    assert.equal(await ws.read('a.txt'), 'hi\n');
    assert.equal(model.remainingSteps, 0);
    assertValidHistory(session.messages);
  });

  it('steering mid-tool skips the rest of the batch and reaches the next model call', async () => {
    let session!: AgentSession;
    const ctx = await setup({}, [
      toolTurn(call('bash', { command: 'sleep 0.3; echo first' }, 'c1'), call('write', { path: 'second.txt', content: 'x' }, 'c2')),
      (req) => {
        const results = toolResults(req);
        assert.equal(results.find((r) => r.tool_use_id === 'c1')?.content, 'first');
        assert.match(results.find((r) => r.tool_use_id === 'c2')?.content ?? '', /Skipped: the user sent a new instruction/);
        assert.deepEqual(lastUserTexts(req.messages), [`${STEER_PREFIX}: actually use python instead`]);
        return finalReply('Switched to Python as asked.', 'Okay, switching to Python.');
      },
    ]);
    session = ctx.session;
    session.subscribe((e) => {
      if (e.type === 'tool_start' && e.callId === 'c1') assert.equal(session.steer('actually use python instead'), true);
    });

    const result = await session.prompt('write two files with node');
    assert.equal(result.status, 'completed');
    assert.equal(result.toolCalls, 1);
    assert.equal(ctx.ws.exists('second.txt'), false, 'skipped tool must not run');

    const types = ctx.events.map((e) => e.type);
    assert.deepEqual(types, ['turn_start', 'tool_start', 'steer_queued', 'tool_end', 'tool_skipped', 'steer_applied', 'turn_end']);
    assertValidHistory(session.messages);
  });

  it('steering that arrives during the final model call reopens the turn', async () => {
    let session!: AgentSession;
    const ctx = await setup({}, [
      () => {
        session.steer('also add a README');
        return finalReply('All done.', 'All done.');
      },
      (req) => {
        assert.equal(req.messages.at(-2)?.role, 'assistant', 'superseded reply stays in history');
        assert.deepEqual(lastUserTexts(req.messages), [`${STEER_PREFIX}: also add a README`]);
        return toolTurn(call('write', { path: 'README.md', content: '# Project\n' }));
      },
      finalReply('Added README.md.', 'I added the readme too.'),
    ]);
    session = ctx.session;

    const result = await session.prompt('set up the project');
    assert.equal(result.response.voice, 'I added the readme too.');
    assert.equal(result.iterations, 3);
    assert.ok(ctx.ws.exists('README.md'));
    assertValidHistory(session.messages);
  });

  it('abort kills a running command, keeps history valid, and the session is reusable', async () => {
    let session!: AgentSession;
    const ctx = await setup({}, [
      toolTurn(call('bash', { command: 'echo started; sleep 30' }, 'long'), call('write', { path: 'never.txt', content: '' }, 'w')),
      (req) => {
        const user = req.messages.at(-1)!;
        assert.equal(user.role, 'user');
        const results = toolResults(req);
        assert.match(results.find((r) => r.tool_use_id === 'long')!.content, /aborted by user/);
        assert.match(results.find((r) => r.tool_use_id === 'w')!.content, /Aborted by user/);
        assert.deepEqual(lastUserTexts(req.messages), ['what happened?']);
        return finalReply('You stopped the long command.', 'You stopped it. Nothing else ran.');
      },
    ]);
    session = ctx.session;
    session.subscribe((e) => {
      if (e.type === 'tool_start' && e.callId === 'long') setTimeout(() => session.abort(), 100);
    });

    const t0 = Date.now();
    const aborted = await session.prompt('run the long job');
    assert.ok(Date.now() - t0 < 5000, 'abort must be prompt');
    assert.equal(aborted.status, 'aborted');
    assert.equal(aborted.response.voice, 'Okay, stopped.');
    assert.equal(ctx.ws.exists('never.txt'), false);
    assert.ok(ctx.events.some((e) => e.type === 'tool_skipped' && e.reason === 'aborted'));
    assertValidHistory(session.messages);

    const next = await session.prompt('what happened?');
    assert.equal(next.status, 'completed');
    assertValidHistory(session.messages);
  });

  it('abort during a model call resolves as aborted and the next prompt merges cleanly', async () => {
    let session!: AgentSession;
    const ctx = await setup({}, [
      (req) => {
        setTimeout(() => session.abort(), 50);
        return hangUntilAborted(req);
      },
      (req) => {
        assert.equal(req.messages.length, 1, 'both prompts merge into one user message');
        assert.deepEqual(lastUserTexts(req.messages), ['first question', 'second question']);
        return finalReply('Answer.', 'Here is the answer.');
      },
    ]);
    session = ctx.session;

    assert.equal((await session.prompt('first question')).status, 'aborted');
    assert.equal(session.state, 'idle');
    assert.equal((await session.prompt('second question')).status, 'completed');
    assertValidHistory(session.messages);
  });

  it('missing voice section -> tool-less rewrite call, sanitized', async () => {
    const { session, model } = await setup({}, [
      plainReply('Renamed `getUser` to `fetchUser` in 3 files.\n```ts\nexport function fetchUser() {}\n```'),
      (req) => {
        assert.equal(req.tools.length, 0, 'rewrite call must not offer tools');
        assert.match(req.system, /spoken update/);
        assert.match(JSON.stringify(req.messages), /fetchUser/);
        return plainReply('I renamed the `getUser` function in three files.\n- Nothing else changed.');
      },
    ]);

    const result = await session.prompt('rename getUser');
    assert.equal(result.voiceSource, 'rewrite');
    assert.equal(result.response.voice, 'I renamed the getUser function in three files. Nothing else changed.');
    assert.match(result.response.text, /```ts/);
    assert.equal(model.callCount, 2);
    assertValidHistory(session.messages);
  });

  it('rewrite failure falls back to the heuristic voice', async () => {
    const { session } = await setup({}, [
      plainReply('## Result\nAll **12** tests pass. Coverage is unchanged. Linted the code. Pushed nothing.'),
      () => {
        throw new Error('rate limited');
      },
    ]);
    const result = await session.prompt('run tests');
    assert.equal(result.status, 'completed');
    assert.equal(result.voiceSource, 'heuristic');
    assert.equal(result.response.voice, 'Result. All 12 tests pass. Coverage is unchanged.');
  });

  it('heuristic mode never makes an extra model call', async () => {
    const { session, model } = await setup({}, [plainReply('Done with the change.')], { voiceFallback: 'heuristic' });
    const result = await session.prompt('do it');
    assert.equal(result.voiceSource, 'heuristic');
    assert.equal(model.callCount, 1);
  });

  it('stops at maxIterations with a canned spoken question', async () => {
    const loop = () => toolTurn(call('bash', { command: 'true' }));
    const { session, model } = await setup({}, [loop, loop, loop, loop], { maxIterations: 3 });
    const result = await session.prompt('loop forever');
    assert.equal(result.status, 'max_iterations');
    assert.equal(model.callCount, 3);
    assertSpeakable(result.response.voice);
    assertValidHistory(session.messages);
  });

  it('model errors resolve as status=error and the session stays usable', async () => {
    const { session } = await setup({}, [
      () => {
        throw new Error('Anthropic API error 529: overloaded');
      },
      finalReply('Ok.', 'Okay.'),
    ]);
    const failed = await session.prompt('hi');
    assert.equal(failed.status, 'error');
    assert.match(failed.error ?? '', /529/);
    assertSpeakable(failed.response.voice);
    assert.equal(session.state, 'idle');
    assert.equal((await session.prompt('again')).status, 'completed');
  });

  it('enforces the state machine: busy prompt rejects, idle steer/abort are no-ops', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { session } = await setup({}, [
      async () => {
        await gate;
        return finalReply('Done.', 'Done.');
      },
    ]);

    assert.equal(session.steer('x'), false);
    assert.equal(session.abort(), false);

    const running = session.prompt('go');
    assert.equal(session.state, 'running');
    await assert.rejects(session.prompt('again'), AgentBusyError);
    assert.equal(session.steer('   '), false, 'blank steer rejected');
    release();
    assert.equal((await running).status, 'completed');
    assert.equal(session.state, 'idle');
    await assert.rejects(session.prompt('  '), /must not be empty/);
  });

  it('keeps context across turns and a throwing listener cannot break the loop', async () => {
    const { session } = await setup({}, [
      finalReply('Noted: we use pnpm.', 'Got it, pnpm.'),
      (req) => {
        assert.equal(req.messages.length, 3);
        assert.match(JSON.stringify(req.messages[0]), /we use pnpm/);
        return finalReply('Use pnpm install.', 'Use pnpm install.');
      },
    ]);
    session.subscribe(() => {
      throw new Error('bad listener');
    });
    await session.prompt('remember we use pnpm');
    const r = await session.prompt('how do I install deps?');
    assert.equal(r.status, 'completed');
    assertValidHistory(session.messages);
  });
});
