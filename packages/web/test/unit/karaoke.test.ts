/**
 * Karaoke view-model over real transcripts (MockGateway event streams folded
 * through the reducer), with hand-set playback positions.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MockGateway } from '../../src/gateway/mock-gateway.ts';
import { conversationReducer, initialConversation, playbackText, type ConversationState, type ReplyItem } from '../../src/conversation/conversation.ts';
import { anchorIndex, buildKaraoke, nowLine, sentenceRanges, type KaraokeLine } from '../../src/conversation/karaoke.ts';
import { splitWords } from '../../src/speech/types.ts';

async function transcript(prompt: string): Promise<ConversationState> {
  const gw = new MockGateway({ stepMs: 0, toolMs: 0, connectMs: 0 });
  await gw.connect();
  let s = conversationReducer(initialConversation, { type: 'local_user', text: prompt, via: 'voice' });
  gw.subscribe((e) => {
    if (e.type !== 'connection') s = conversationReducer(s, e);
  });
  await gw.prompt(prompt);
  return s;
}

const reply = (s: ConversationState) => s.items.findLast((i): i is ReplyItem => i.kind === 'reply')!;
const sentences = (ls: KaraokeLine[]) => ls.filter((l): l is Extract<KaraokeLine, { kind: 'sentence' }> => l.kind === 'sentence');

test('sentenceRanges splits on terminal punctuation and keeps a trailing fragment', () => {
  assert.deepEqual(sentenceRanges(splitWords('One two. Three? Four five')), [[0, 2], [2, 3], [3, 5]]);
  assert.deepEqual(sentenceRanges([]), [[0, 0]]);
});

test('layout: you line, spoken sentences (voice + question), code card; tools and narration are not shown', async () => {
  const s = await transcript('the checkout tests are flaky');
  const lines = buildKaraoke(s.items, null);
  assert.deepEqual(
    lines.map((l) => l.kind),
    ['you', ...sentences(lines).map(() => 'sentence' as const), 'code'],
  );
  const spoken = sentences(lines).map((l) => l.words.join(' ')).join(' ');
  assert.equal(spoken, playbackText(reply(s)), 'karaoke shows exactly what is spoken');
  assert.ok(!spoken.includes('await page.click'), 'code is never in the spoken lines');
  const code = lines.at(-1);
  assert.ok(code?.kind === 'code' && code.block.file === 'e2e/checkout.spec.ts:88');
});

test('playback drives sentence states and word lighting', async () => {
  const s = await transcript('the checkout tests are flaky');
  const r = reply(s);
  const words = splitWords(playbackText(r));
  const [first, second] = sentenceRanges(words);
  // Halfway through the second sentence.
  const at = second![0] + 2;
  const lines = buildKaraoke(s.items, { replyId: r.id, spoken: at, finished: false });
  const ss = sentences(lines);
  assert.equal(ss[0]!.state, 'past');
  assert.equal(ss[1]!.state, 'active');
  assert.equal(ss[1]!.lit, 3, 'three words of the active sentence have started');
  assert.ok(ss.slice(2).every((l) => l.state === 'future'));
  assert.equal(first![1], second![0]);
  const code = lines.at(-1)!;
  assert.ok(code.kind === 'code' && code.reading && code.state === 'future', 'code card says it is not being read');
  assert.equal(lines[anchorIndex(lines)], ss[1], 'viewport anchors on the active sentence');
  assert.equal(nowLine(lines), ss[1]!.words.join(' '));
});

test('finished playback: last sentence active, code card fully shown, anchor never on code', async () => {
  const s = await transcript('the checkout tests are flaky');
  const r = reply(s);
  const lines = buildKaraoke(s.items, { replyId: r.id, spoken: 999, finished: true });
  const ss = sentences(lines);
  assert.equal(ss.at(-1)!.state, 'active');
  assert.ok(ss.slice(0, -1).every((l) => l.state === 'past'));
  const code = lines.at(-1)!;
  assert.ok(code.kind === 'code' && !code.reading && code.state === 'active');
  assert.equal(lines[anchorIndex(lines)], ss.at(-1));
});

test('without playback (text mode) the latest reply still reads as current', async () => {
  const s = await transcript('run the tests');
  const ss = sentences(buildKaraoke(s.items, null));
  assert.equal(ss.at(-1)!.state, 'active');
});

test('an answered question adds a "You" line with the chosen option', async () => {
  const s = await transcript('the checkout tests are flaky');
  const r = reply(s);
  const answered = conversationReducer(s, { type: 'local_answer', turnId: r.turnId, answer: { kind: 'option', index: 0 }, via: 'voice' });
  const last = buildKaraoke(answered.items, null).at(-1)!;
  assert.ok(last.kind === 'you' && last.text === 'One. Wait for the Stripe ready event.' && last.state === 'active');
});

test('voice mode shows no tool calls: while a tool runs, the prompt stays the active line', () => {
  const lines = buildKaraoke(
    [
      { kind: 'user', id: 'u', text: 'go', via: 'voice' },
      { kind: 'tool', id: 't', turnId: 'x', name: 'bash', args: { command: 'npm test' }, status: 'running' },
    ],
    null,
  );
  assert.deepEqual(lines.map((l) => l.kind), ['you']);
  const t = lines[anchorIndex(lines)]!;
  assert.ok(t.kind === 'you' && t.text === 'go' && t.state === 'active');
});
