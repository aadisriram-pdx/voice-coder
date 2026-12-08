/**
 * Structured questions: parsing/validation units, plus e2e through the real
 * session loop (scripted model, real tools) so the TurnResult contract the
 * middleware's ask-flow consumes is pinned down.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { AgentSession } from '../src/session.ts';
import { parseFinalMessage, toSpeakable } from '../src/response/dual.ts';
import {
  ANSWER_PREFIX,
  formatAnswer,
  parseQuestion,
  type AgentQuestion,
} from '../src/response/question.ts';
import { assertSpeakable, assertValidHistory, lastUserTexts } from './harness/assertions.ts';
import { ScriptedModel, call, plainReply, toolTurn, type Step } from './harness/scripted-model.ts';
import { createWorkspace, type Workspace } from './harness/workspace.ts';

const ask = (payload: unknown) => `<ask_user>\n${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n</ask_user>`;

const STORE_Q = {
  question: 'Which store should I use for sessions?',
  options: [
    { label: 'Postgres', description: 'Matches production', recommended: true },
    { label: 'SQLite', description: 'Zero setup' },
    { label: 'In memory' },
  ],
};

describe('parseQuestion', () => {
  it('parses a valid question and normalizes fields', () => {
    const r = parseQuestion(`blah ${ask(STORE_Q)}`);
    assert.equal(r.kind, 'ok');
    assert.deepEqual(r.kind === 'ok' && r.question, {
      question: 'Which store should I use for sessions?',
      options: [
        { label: 'Postgres', description: 'Matches production', recommended: true },
        { label: 'SQLite', description: 'Zero setup', recommended: false },
        { label: 'In memory', recommended: false },
      ],
    });
  });

  it('returns none without a tag', () => {
    assert.deepEqual(parseQuestion('<text_response>x</text_response>'), { kind: 'none' });
  });

  it('accepts string options, a json fence, an unclosed tag, and collapses whitespace', () => {
    const r = parseQuestion('<ask_user>```json\n{"question":"  Pick\\n one? ","options":["A",  "B"]}\n```');
    assert.equal(r.kind, 'ok');
    assert.deepEqual(r.kind === 'ok' && r.question, {
      question: 'Pick one?',
      options: [
        { label: 'A', recommended: false },
        { label: 'B', recommended: false },
      ],
    });
  });

  it('keeps only the first recommended option', () => {
    const r = parseQuestion(ask({ question: 'Q?', options: [{ label: 'A' }, { label: 'B', recommended: true }, { label: 'C', recommended: true }] }));
    assert.deepEqual(r.kind === 'ok' && r.question.options.map((o) => o.recommended), [false, true, false]);
  });

  it('more than 3 options are trimmed to 3, keeping the recommended one', () => {
    const r = parseQuestion(ask({ question: 'Q?', options: ['A', 'B', 'C', { label: 'D', recommended: true }, 'E'] }));
    assert.deepEqual(r.kind === 'ok' && r.question.options.map((o) => o.label), ['A', 'B', 'D']);
    const plainFive = parseQuestion(ask({ question: 'Q?', options: ['A', 'B', 'C', 'D', 'E'] }));
    assert.deepEqual(plainFive.kind === 'ok' && plainFive.question.options.map((o) => o.label), ['A', 'B', 'C']);
  });

  const invalid: [string, unknown, RegExp][] = [
    ['bad json', '{question:', /not valid JSON/],
    ['array body', ['A', 'B'], /JSON object/],
    ['empty question', { question: ' ', options: ['A', 'B'] }, /question/],
    ['one option', { question: 'Q?', options: ['A'] }, /2 to 3/],
    ['missing label', { question: 'Q?', options: [{ label: 'A' }, { description: 'x' }] }, /option 2 has no label/],
    ['duplicate labels', { question: 'Q?', options: ['Same', 'same'] }, /duplicate/],
  ];
  for (const [name, payload, reason] of invalid) {
    it(`rejects ${name}`, () => {
      const r = parseQuestion(ask(payload));
      assert.equal(r.kind, 'invalid');
      assert.match(r.kind === 'invalid' ? r.reason : '', reason);
    });
  }
});

describe('ask_user never leaks into text or voice', () => {
  it('is stripped from the tagged text, the untagged fallback and toSpeakable', () => {
    const inside = parseFinalMessage(`<text_response>Done.\n${ask(STORE_Q)}</text_response><voice_response>Done.</voice_response>`);
    assert.equal(inside.text, 'Done.');
    const untagged = parseFinalMessage(`Plain reply.\n${ask(STORE_Q)}`);
    assert.equal(untagged.text, 'Plain reply.');
    assert.equal(toSpeakable(`Okay. ${ask(STORE_Q)}`), 'Okay.');
  });
});

describe('formatAnswer', () => {
  const q: AgentQuestion = { question: 'Which?', options: [{ label: 'A', recommended: true }, { label: 'B', recommended: false }] };
  it('formats option and free-form answers', () => {
    assert.equal(formatAnswer(q, { kind: 'option', index: 1 }), `${ANSWER_PREFIX} "Which?" -> option 2: B`);
    assert.equal(formatAnswer(q, { kind: 'other', text: ' neither, use redis ' }), `${ANSWER_PREFIX} "Which?" -> none of the options. The user said: neither, use redis`);
  });
  it('rejects out-of-range and empty answers', () => {
    assert.throws(() => formatAnswer(q, { kind: 'option', index: 2 }), RangeError);
    assert.throws(() => formatAnswer(q, { kind: 'other', text: '  ' }));
  });
});

// ------------------------------------------------------------------ e2e

const cleanups: Workspace[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((w) => w.cleanup()));
});

async function setup(steps: Step[], voiceFallback: 'rewrite' | 'heuristic' = 'rewrite') {
  const ws = await createWorkspace({ 'notes.md': 'sessions are in memory today\n' });
  cleanups.push(ws);
  const model = new ScriptedModel(steps);
  const session = new AgentSession({ cwd: ws.dir, model, voiceFallback, now: () => new Date('2026-12-08T00:00:00Z') });
  return { ws, model, session };
}

describe('AgentSession questions e2e', () => {
  it('system prompt documents the ask_user channel and answer prefix', async () => {
    const { session } = await setup([]);
    assert.match(session.systemPrompt, /<ask_user>/);
    assert.match(session.systemPrompt, /must not repeat the question or the options/);
    assert.ok(session.systemPrompt.includes(ANSWER_PREFIX));
    // Voice-first: options are the default way to ask; one decision at a time, scoping included.
    assert.match(session.systemPrompt, /ask_user is the default way to ask anything/);
    assert.match(session.systemPrompt, /One decision per question/);
    assert.match(session.systemPrompt, /Scoping or clarifying a request/);
    // Commands are never read out: narration and voice describe them in ≤ 8 words.
    assert.match(session.systemPrompt, /never quote a shell command/);
    assert.match(session.systemPrompt, /narration about what you found or decided/);
    assert.match(session.systemPrompt, /Never read out a command you ran; if it matters, describe it in eight words or fewer/);
    assert.doesNotMatch(session.systemPrompt, /For open-ended questions without discrete options, do not use ask_user/);
  });

  it('surfaces a question on TurnResult and round-trips the answer', async () => {
    const { model, session } = await setup([
      toolTurn(call('read', { path: 'notes.md' })),
      plainReply(
        `<text_response>Sessions are kept in memory today. I need a store before continuing.</text_response>\n` +
          `<voice_response>Sessions live in memory right now. I need one decision.</voice_response>\n${ask(STORE_Q)}`,
      ),
      plainReply('<text_response>Switched to Postgres.</text_response><voice_response>Done, using Postgres.</voice_response>'),
    ]);

    const first = await session.prompt('make sessions persistent');
    assert.equal(first.status, 'completed');
    assert.equal(first.voiceSource, 'model');
    assert.equal(first.question?.question, STORE_Q.question);
    assert.deepEqual(first.question?.options.map((o) => o.label), ['Postgres', 'SQLite', 'In memory']);
    assert.equal(first.questionError, undefined);
    assert.doesNotMatch(first.response.text, /ask_user|Postgres/);
    assertSpeakable(first.response.voice);

    const answer = formatAnswer(first.question as AgentQuestion, { kind: 'option', index: 0 });
    const second = await session.prompt(answer);
    assert.equal(second.question, undefined, 'question is per-turn, never sticky');
    assert.deepEqual(lastUserTexts(model.requests[2]?.messages ?? []), [answer]);
    assertValidHistory(session.messages);
  });

  it('voice rewrite is told not to restate the question', async () => {
    const { model, session } = await setup([
      plainReply(`<text_response>Need a store. Which one?</text_response>\n${ask(STORE_Q)}`),
      (req) => {
        assert.equal(req.tools.length, 0);
        assert.match(req.system, /read aloud separately/);
        assert.doesNotMatch(JSON.stringify(req.messages), /ask_user/);
        return plainReply('I need one decision from you.');
      },
    ]);
    const r = await session.prompt('persist sessions');
    assert.equal(r.voiceSource, 'rewrite');
    assert.equal(r.response.voice, 'I need one decision from you.');
    assert.equal(r.question?.options.length, 3);
    assert.equal(model.remainingSteps, 0);
  });

  it('invalid ask_user: no question, reason reported, text still clean', async () => {
    const { session } = await setup(
      [plainReply(`<text_response>Pick one: A or B?</text_response><voice_response>Pick A or B?</voice_response>${ask({ question: 'Q?', options: ['A'] })}`)],
      'heuristic',
    );
    const r = await session.prompt('go');
    assert.equal(r.status, 'completed');
    assert.equal(r.question, undefined);
    assert.match(r.questionError ?? '', /2 to 3/);
    assert.equal(r.response.text, 'Pick one: A or B?');
  });
});
