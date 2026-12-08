import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ackFallback, CONTINUING, gist, parseCommand, ProgressLoop, RecapBook, spokenNarration, spokenTool, type RecapRequest, type TurnRecord } from '../src/index.ts';

const turn = (n: number, prompt: string, voice: string, status: TurnRecord['status'] = 'completed'): TurnRecord => ({ turnId: `turn-${n}`, prompt, voice, status });

describe('parseCommand', () => {
  it('matches whole-utterance commands only', () => {
    for (const s of ['Claude recap', 'recap', 'Recap.', 'give me a recap', 'another recap', 'recap please', 'hey Claude recap']) assert.deepEqual(parseCommand(s), { kind: 'recap' }, s);
    for (const s of ['done', 'Got it.', 'continue', "I'm done", 'okay done']) assert.deepEqual(parseCommand(s), { kind: 'done' }, s);
    for (const s of ['rewind', 'Rewind to here', 'go back there']) assert.deepEqual(parseCommand(s), { kind: 'rewind' }, s);
    for (const s of ['recap the auth changes', 'continue with the migration', 'done with tests, now deploy', '', 'rewind the git history']) assert.equal(parseCommand(s), null, s);
  });
});

describe('spoken helpers', () => {
  it('ackFallback: a short "starting on it" sentence in our words, not the user\'s phrasing', () => {
    const said: Record<string, string> = {
      'I want to build a weather app': 'On it — building a weather app.',
      'build an app that gives me the names of the tennis players': 'On it — building an app.',
      "Hey Claude, I'd like you to add dark mode to my settings page": 'On it — adding dark mode to your settings page.',
      'can you run the tests': 'On it — running the tests.',
      'I want to build a tennis tournament tracker that lets me follow players and see when their matches are': 'On it — building a tennis tournament tracker.',
      'the checkout tests are flaky': 'On it — taking a look now.',
      'um': 'On it — taking a look now.',
    };
    for (const [p, out] of Object.entries(said)) assert.equal(ackFallback(p), out, p);
  });

  it('gist strips filler and keeps the first clause', () => {
    assert.equal(gist('Can you please fix the flaky checkout tests? They time out.'), 'fix the flaky checkout tests');
    assert.equal(gist('Hey Claude, add a login page, and then deploy it'), 'add a login page');
    assert.equal(gist('[Answer to your question] "Which?" -> option 2: Retry the confirm click'), 'retry the confirm click');
    assert.equal(gist('one two three four five six seven eight nine ten'), 'one two three four five six seven eight');
  });

  it('tool calls and narration in plain, path-free words', () => {
    assert.equal(spokenTool('read', { path: 'src/app/session.ts' }), 'Reading session.ts.');
    // Commands are never read aloud: described by kind in ≤ 8 words.
    const said: Record<string, string> = {
      'npm test -w @voice-coder/web': 'Running the tests.',
      'cd app && pytest -k checkout': 'Running the tests.',
      'npm install express': 'Installing dependencies.',
      'npx tsc --noEmit': 'Checking the code.',
      'npm run build': 'Running the build.',
      'git status --short': 'Checking the git history.',
      'grep -rn foo src': 'Looking through the files.',
      'cat ./a/b > out.txt': 'Looking through the files.',
      'mkdir -p src/components': 'Rearranging files.',
      'openssl rand -hex 16': 'Running a command.',
    };
    for (const [cmd, out] of Object.entries(said)) {
      const s = spokenTool('bash', { command: cmd });
      assert.equal(s, out, cmd);
      assert.ok(s.split(' ').length <= 8);
    }
    assert.equal(spokenNarration('Let me look at the session handling first.'), 'Let me look at the session handling first.');
    assert.equal(spokenNarration('Checking `src/x.ts` now.'), null);
    assert.equal(spokenNarration('Let me run npm install first.'), null, 'narration quoting a command is not said');
    assert.equal(spokenNarration('Running the linter with --fix.'), null);
  });
});

describe('ProgressLoop', () => {
  it('announces at once, then the newest update after each 5 s of silence, else "continuing"', () => {
    const p = new ProgressLoop();
    assert.equal(p.onPrompt('Please fix the flaky checkout tests.', 0), 'On it — fixing the flaky checkout tests.');
    assert.equal(p.tick(4999, true), null, 'not yet 5 s');
    p.onEvent({ type: 'tool_start', name: 'read', args: { path: 'e2e/checkout.spec.ts' } });
    p.onEvent({ type: 'tool_start', name: 'bash', args: { command: 'pnpm test checkout' } });
    assert.equal(p.tick(5000, true), 'Running the tests.', 'only the newest update');
    assert.equal(p.tick(9000, true), null);
    assert.equal(p.tick(10_000, true), CONTINUING, 'nothing new: continuing');
  });

  it('silence is measured from the last sound, and turn_end stops it', () => {
    const p = new ProgressLoop({ intervalMs: 5000 });
    p.onPrompt('build it', 0);
    assert.equal(p.tick(4000, false), null, 'something audible resets the clock');
    assert.equal(p.tick(8000, true), null);
    assert.equal(p.tick(9000, true), CONTINUING);
    p.onEvent({ type: 'steer_applied' });
    assert.equal(p.tick(14_000, true), 'Got your correction. Adjusting now.');
    p.onEvent({ type: 'turn_end' });
    assert.equal(p.tick(30_000, true), null);
    assert.equal(p.running, false);
  });
});

describe('RecapBook', () => {
  const four = () => [
    turn(1, 'Can you add a login page?', 'I added the login page. It uses the session store.'),
    turn(2, 'Run the tests', 'All fifty tests pass.'),
    turn(3, 'Fix the flaky checkout test', 'I fixed the race in checkout. It passed twenty times.'),
    turn(4, 'Open a pull request', 'Pull request 482 is open.'),
  ];

  it('deterministic window recap: one summary of the last 3 turns (not turn by turn), instant', () => {
    const b = new RecapBook();
    assert.deepEqual(b.start(), { text: 'Nothing to recap yet.', source: 'deterministic' });
    four().forEach((t) => b.record(t));
    const r = b.start();
    assert.equal(r.source, 'deterministic');
    assert.equal(
      r.text,
      'Recently you asked me to run the tests, fix the flaky checkout test and open a pull request. Where it stands: pull request 482 is open.',
    );
    assert.ok(b.inRecap);
  });

  it('step goes one turn further back from the latest, then to the start; rewindTarget follows; done leaves recap mode', () => {
    const b = new RecapBook();
    four().forEach((t) => b.record(t));
    b.start();
    assert.equal(b.rewindTarget, null, 'the window recap is about now: nothing to rewind to');
    assert.match(b.step().text, /^Before that, you asked me to fix the flaky checkout test\. I fixed the race in checkout\. It passed twenty times\. Say recap to go further back, rewind to go back to here, or done\.$/);
    assert.equal(b.rewindTarget?.turnId, 'turn-3', 'rewind keeps the turn being heard about');
    b.step();
    assert.match(b.step().text, /^Before that, you asked me to add a login page\./);
    assert.equal(b.rewindTarget?.turnId, 'turn-1');
    assert.match(b.step().text, /start of the session\. Say rewind to go back to the very beginning/);
    assert.deepEqual(b.rewindTarget, { turnId: null, turn: null });
    assert.match(b.step().text, /start of the session\. Say done/);
    b.end();
    assert.equal(b.inRecap, false);
    assert.equal(b.rewindTarget, null);
  });

  it('while a turn runs, it counts as now: the first step back is the last finished turn', () => {
    const b = new RecapBook();
    four().forEach((t) => b.record(t));
    b.live = true;
    b.start();
    assert.match(b.step().text, /^Before that, you asked me to open a pull request\./);
    assert.equal(b.rewindTarget?.turnId, 'turn-4');
  });

  it('truncateAfter drops the turns after a rewind target (null = all) and leaves recap mode', () => {
    const b = new RecapBook();
    four().forEach((t) => b.record(t));
    b.start();
    b.step();
    b.truncateAfter('turn-2');
    assert.deepEqual(b.turns.map((t) => t.turnId), ['turn-1', 'turn-2']);
    assert.equal(b.inRecap, false);
    b.truncateAfter(null);
    assert.deepEqual(b.turns, []);
  });

  it('with a summarizer: window prefetched on every turn, next step prefetched on recap; model text served once ready', async () => {
    const asked: RecapRequest[] = [];
    const b = new RecapBook({
      summarizer: async (req) => {
        asked.push(req);
        return req.kind === 'window' ? `Model window of ${req.turns.map((t) => t.turnId).join(' ')}.` : `Model step ${req.stepsBack}.`;
      },
    });
    four().forEach((t) => b.record(t));
    await b.idle();
    assert.equal(asked.filter((r) => r.kind === 'window').length, 4, 'one prefetch per recorded turn');
    assert.deepEqual(b.start(), { text: 'Model window of turn-2 turn-3 turn-4.', source: 'model' });
    await b.idle();
    assert.ok(asked.some((r) => r.kind === 'turn' && r.stepsBack === 1), 'the next step was precomputed during start()');
    assert.deepEqual(b.step(), { text: 'Model step 1. Say recap to go further back, rewind to go back to here, or done.', source: 'model' }, 'the way out is always said');
  });

  it('a slow or failing summarizer never delays or breaks a recap', async () => {
    let release!: () => void;
    const slow = new RecapBook({ summarizer: () => new Promise((r) => (release = () => r('late'))) });
    slow.record(turn(1, 'do x', 'Did x.'));
    assert.equal(slow.start().source, 'deterministic');
    release();
    await slow.idle();
    assert.deepEqual(slow.start(), { text: 'late', source: 'model' });

    const failing = new RecapBook({ summarizer: () => Promise.reject(new Error('rate limited')) });
    failing.record(turn(1, 'do x', 'Did x.'));
    await failing.idle();
    assert.equal(failing.start().source, 'deterministic');
  });

  it('keeps "I" and acronyms capitalised mid-sentence', () => {
    const b = new RecapBook();
    b.record(turn(1, 'ship', 'Shipped it.'));
    b.record(turn(2, 'check CI', 'CI is green.'));
    assert.equal(b.start().text, 'Recently you asked me to ship and check CI. Where it stands: CI is green.');
  });

  it('whenReady waits a bounded time for a summary being written, then uses it', async () => {
    let release!: (t: string) => void;
    const b = new RecapBook({ summarizer: () => new Promise((r) => (release = r)) });
    b.record(turn(1, 'run the tests', 'All pass.'));
    assert.equal(b.pending('start'), true);
    const p = b.startWhenReady(1000);
    release('The tests are green and nothing else is pending.');
    assert.deepEqual(await p, { text: 'The tests are green and nothing else is pending.', source: 'model' });
    const slow = new RecapBook({ summarizer: () => new Promise(() => {}) });
    slow.record(turn(1, 'run the tests', 'All pass.'));
    const t0 = Date.now();
    assert.equal((await slow.startWhenReady(30)).source, 'deterministic');
    assert.ok(Date.now() - t0 < 500);
  });

  it('describes stopped and failed turns plainly', () => {
    const b = new RecapBook();
    b.record(turn(1, 'deploy', '', 'aborted'));
    b.record(turn(2, 'migrate', '', 'error'));
    assert.equal(b.start().text, 'Recently you asked me to deploy and migrate. Where it stands: it failed.');
    const c = new RecapBook();
    c.record(turn(1, 'deploy', '', 'aborted'));
    assert.equal(c.start().text, 'Recently you asked me to deploy. Where it stands: you stopped it.');
  });
});
