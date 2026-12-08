import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MockGateway } from '../../src/gateway/mock-gateway.ts';
import {
  codeBlocks,
  conversationReducer,
  describeAnswer,
  describeTool,
  initialConversation,
  openQuestion,
  parseAnswer,
  playbackText,
  questionSpeech,
  type ConversationState,
} from '../../src/conversation/conversation.ts';
import { nextEvent } from './helpers.ts';

/** Folds a real event stream from the mock gateway through the reducer. */
async function foldTurn(prompt: string, during?: (gw: MockGateway) => Promise<void>): Promise<ConversationState> {
  const gw = new MockGateway({ stepMs: 0, toolMs: 0, connectMs: 0 });
  await gw.connect();
  let state = conversationReducer(initialConversation, { type: 'local_user', text: prompt, via: 'voice' });
  gw.subscribe((e) => {
    if (e.type !== 'connection') state = conversationReducer(state, e);
  });
  const p = gw.prompt(prompt);
  await during?.(gw);
  await p;
  return state;
}

test('completed turn renders user, narration, finished tools, and reply in order', async () => {
  const s = await foldTurn('fix the bash env leak');
  assert.deepEqual(
    s.items.map((i) => i.kind),
    ['user', 'narration', 'tool', 'tool', 'tool', 'reply'],
  );
  assert.ok(s.items.filter((i) => i.kind === 'tool').every((t) => t.kind === 'tool' && t.status === 'ok' && t.output));
  assert.equal(s.activeTurnId, null);
  assert.equal(s.activity, null);
  assert.equal(s.lastResult?.status, 'completed');
});

test('activity tracks the running tool in plain words', async () => {
  const gw = new MockGateway({ stepMs: 0, toolMs: 20, connectMs: 0 });
  await gw.connect();
  let state = initialConversation;
  gw.subscribe((e) => {
    if (e.type !== 'connection') state = conversationReducer(state, e);
  });
  const p = gw.prompt('run the tests');
  await nextEvent(gw, 'tool_start');
  assert.equal(state.activity, 'Running the tests', 'commands are described, never shown');
  await p;
});

test('steer goes queued -> applied and skipped tools are marked', async () => {
  const s = await foldTurn('fix the bash env leak', async (gw) => {
    await nextEvent(gw, 'tool_start');
    gw.steer('only touch tests');
  });
  const steer = s.items.find((i) => i.kind === 'steer');
  assert.ok(steer?.kind === 'steer' && steer.status === 'applied');
  assert.ok(s.items.some((i) => i.kind === 'tool' && i.status === 'skipped' && i.skipReason === 'steered'));
});

test('describeTool', () => {
  assert.equal(describeTool('read', { path: 'a.ts' }), 'Reading a.ts');
  assert.equal(describeTool('edit', {}), 'Editing a file');
  assert.equal(describeTool('bash', { command: 'python3 --version; node --version' }), 'Running a command');
  assert.equal(describeTool('bash', { command: 'npm install express' }), 'Installing dependencies');
  assert.equal(describeTool('grep', {}), 'Using grep');
});

const Q = {
  question: 'How should I fix the race?',
  options: [
    { label: 'Wait for the Stripe ready event', recommended: true },
    { label: 'Retry the confirm click', recommended: false },
    { label: 'Mock Stripe in e2e', recommended: false },
  ],
};

test('question turn: reply carries the question, local_answer closes it once', async () => {
  const s = await foldTurn('the checkout tests are flaky');
  const reply = openQuestion(s);
  assert.ok(reply && reply.question?.options.length === 3);
  const answered = conversationReducer(s, { type: 'local_answer', turnId: reply.turnId, answer: { kind: 'option', index: 1 }, via: 'voice' });
  assert.equal(openQuestion(answered), null);
  const r = answered.items.at(-1);
  assert.deepEqual(r?.kind === 'reply' && r.answered, { answer: { kind: 'option', index: 1 }, via: 'voice' });
  const again = conversationReducer(answered, { type: 'local_answer', turnId: reply.turnId, answer: { kind: 'option', index: 0 }, via: 'tap' });
  assert.deepEqual(again.items, answered.items, 'a second answer is ignored');
});

test('openQuestion is null while a turn runs or after a newer prompt', async () => {
  const s = await foldTurn('the checkout tests are flaky');
  const running = conversationReducer(s, { type: 'turn_start', turnId: 'turn_9', prompt: 'x' });
  assert.equal(openQuestion(running), null);
  const prompted = conversationReducer(s, { type: 'local_user', text: 'something else', via: 'text' });
  assert.equal(openQuestion(prompted), null);
});

test('parseAnswer: numbers, words, ordinals, labels, and free text', () => {
  const cases: Array<[string, unknown]> = [
    ['2', { kind: 'option', index: 1 }],
    ['Two.', { kind: 'option', index: 1 }],
    ['option three', { kind: 'option', index: 2 }],
    ['the first one', { kind: 'option', index: 0 }],
    ['number one please', { kind: 'option', index: 0 }],
    ['let us mock stripe in e2e', { kind: 'option', index: 2 }],
    ['4', { kind: 'other', text: '4' }],
    ['someone should bump the timeout', { kind: 'other', text: 'someone should bump the timeout' }],
  ];
  for (const [text, want] of cases) assert.deepEqual(parseAnswer(text, Q), want, text);
});

test('questionSpeech / playbackText / describeAnswer read naturally', () => {
  assert.equal(
    questionSpeech(Q),
    'How should I fix the race? One: Wait for the Stripe ready event, recommended. Two: Retry the confirm click. Three: Mock Stripe in e2e.',
  );
  assert.equal(playbackText({ voice: 'Found it.', question: Q }), `Found it. ${questionSpeech(Q)}`);
  assert.equal(playbackText({ voice: 'Done.' }), 'Done.');
  assert.equal(describeAnswer(Q, { kind: 'option', index: 1 }), 'Two. Retry the confirm click.');
  assert.equal(describeAnswer(Q, { kind: 'other', text: 'bump it' }), 'bump it');
});

test('codeBlocks: file from a leading path comment, else the language', () => {
  const md = 'x\n```ts\n// e2e/a.spec.ts:88\nawait a();\n```\ny\n```\nplain\n```';
  assert.deepEqual(codeBlocks(md), [
    { file: 'e2e/a.spec.ts:88', lines: ['await a();'] },
    { file: 'code', lines: ['plain'] },
  ]);
  assert.deepEqual(codeBlocks('```bash\nls\n'), [{ file: 'bash', lines: ['ls'] }], 'unterminated fence');
});
