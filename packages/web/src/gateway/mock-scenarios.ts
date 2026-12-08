import type { AgentQuestion, DualResponse } from './types.ts';

/** Same prefix the coding agent's formatAnswer() uses. */
export const ANSWER_PREFIX = '[Answer to your question]';

export type ScriptStep =
  | { kind: 'narrate'; text: string }
  | { kind: 'tool'; name: 'read' | 'write' | 'edit' | 'bash'; args: Record<string, unknown>; output: string; isError?: boolean };

export interface Script {
  steps: ScriptStep[];
  final: DualResponse;
  /** Ends the turn with a structured question (TurnResult.question). */
  question?: AgentQuestion;
}

/** Builds the scripted turn for a prompt. `steers` is non-empty when re-planning after a steer. */
export type Scenario = (prompt: string, steers: readonly string[]) => Script;

const TEST_OUTPUT = `> @voice-coder/coding-agent test
✔ session.e2e › steer skips remaining tool calls (41ms)
✔ session.e2e › abort kills bash process group (112ms)
✔ tools › edit rejects ambiguous match (3ms)
ℹ tests 51
ℹ pass 51
ℹ fail 0`;

function steeredScript(prompt: string, steers: readonly string[]): Script {
  const last = steers[steers.length - 1] ?? '';
  return {
    steps: [
      { kind: 'narrate', text: `Got it — adjusting: "${last}".` },
      { kind: 'tool', name: 'read', args: { path: 'src/session.ts' }, output: '…312 lines' },
    ],
    final: {
      text: `Switched course per your note (**${last}**) while working on: _${prompt}_.\n\nI re-read \`src/session.ts\` and will apply the change on the next turn if you confirm.`,
      voice: `Okay, I changed course like you asked. I re-read the session file. Say go ahead and I will apply it.`,
    },
  };
}

/** Keyword-routed demo scenarios. Deterministic so e2e tests can assert on them. */
export const defaultScenario: Scenario = (prompt, steers) => {
  if (steers.length > 0) return steeredScript(prompt, steers);
  if (prompt.startsWith(ANSWER_PREFIX)) return answerScript(prompt);
  const p = prompt.toLowerCase();

  if (/\b(flaky|checkout)\b/.test(p)) return flakyCheckoutScript();

  const f1 = f1Script(p);
  if (f1) return f1;

  if (/\btests?\b/.test(p)) {
    return {
      steps: [
        { kind: 'narrate', text: 'Running the test suite.' },
        { kind: 'tool', name: 'bash', args: { command: 'npm test -w @voice-coder/coding-agent' }, output: TEST_OUTPUT },
      ],
      final: {
        text: 'All **51 tests pass** in `@voice-coder/coding-agent`.\n\n```\nℹ tests 51\nℹ pass 51\nℹ fail 0\n```',
        voice: 'All fifty one tests pass in the coding agent package. Nothing is failing.',
      },
    };
  }

  if (/\b(explain|what does|read|summar)/.test(p)) {
    return {
      steps: [
        { kind: 'tool', name: 'read', args: { path: 'packages/coding-agent/src/contract.ts' }, output: '…72 lines' },
      ],
      final: {
        text: 'The contract exposes `AgentSession` with `prompt`, `steer`, `abort` and `subscribe`.\n\n- Every turn resolves with a `DualResponse { text, voice }`.\n- State returns to `idle` **before** `turn_end`.',
        voice: 'The agent session has four calls: prompt, steer, abort and subscribe. Every turn returns a screen answer and a short spoken answer.',
      },
    };
  }

  return {
    steps: [
      { kind: 'narrate', text: 'Let me look at the relevant code first.' },
      { kind: 'tool', name: 'read', args: { path: 'packages/coding-agent/src/tools/bash.ts' }, output: '…118 lines' },
      {
        kind: 'tool',
        name: 'edit',
        args: { path: 'packages/coding-agent/src/tools/bash.ts', oldText: 'env: process.env', newText: 'env: scrubEnv(process.env)' },
        output: 'Edited 1 occurrence.',
      },
      { kind: 'tool', name: 'bash', args: { command: 'npm test -w @voice-coder/coding-agent' }, output: TEST_OUTPUT },
    ],
    final: {
      text: `Done: _${prompt}_\n\n- Edited \`packages/coding-agent/src/tools/bash.ts\` to spawn children with \`scrubEnv(process.env)\`.\n- Test suite: **51/51 passing**.`,
      voice: 'Done. I updated the bash tool so child processes no longer see secret variables. All tests still pass.',
    },
  };
};

const FIX_QUESTION: AgentQuestion = {
  question: 'How should I fix the race?',
  options: [
    { label: 'Wait for the Stripe ready event', description: 'Deterministic, no extra retries', recommended: true },
    { label: 'Retry the confirm click', description: 'Quick, but hides the race', recommended: false },
    { label: 'Mock Stripe in e2e', description: 'Faster tests, less coverage', recommended: false },
  ],
};

/** The design's story: diagnose a flaky test, then ask how to fix it. */
function flakyCheckoutScript(): Script {
  return {
    steps: [
      { kind: 'tool', name: 'bash', args: { command: 'pnpm test checkout --repeat 5' }, output: '3 passed, 2 failed\n  ✕ pays with card (timeout at #confirm-payment)\n  ✕ 3DS challenge (timeout at #confirm-payment)', isError: true },
      { kind: 'tool', name: 'read', args: { path: 'e2e/checkout.spec.ts' }, output: '…142 lines' },
    ],
    final: {
      text:
        'Ran `pnpm test checkout` 5×: 3 passed, **2 failed**. Both time out at `#confirm-payment`.\n\n' +
        '```ts\n// e2e/checkout.spec.ts:88\nawait fillCard(page, testCard);\nawait page.click(\'#confirm-payment\');\nawait expect(page).toHaveURL(/success/);\n```\n\n' +
        'Root cause: line 88 clicks confirm before the Stripe iframe has mounted. On slower CI runners the click lands on an empty frame and the payment never submits.',
      voice:
        'I ran the checkout suite five times and it failed twice. Both failures happen at payment confirmation. The test clicks confirm before the Stripe frame has finished loading.',
    },
    question: FIX_QUESTION,
  };
}

function answerScript(prompt: string): Script {
  const m = /-> option (\d+): (.+)$/.exec(prompt);
  if (!m) {
    const said = prompt.split('The user said: ')[1] ?? 'your approach';
    return {
      steps: [{ kind: 'narrate', text: 'Working out your approach.' }],
      final: {
        text: `Going with your approach: _${said}_. I'll draft it and show you the diff before running the suite.`,
        voice: `Okay, I'll do it your way. I'll show you the change before running the tests.`,
      },
    };
  }
  const label = m[2]!;
  const driver = F1_DRIVERS.find((d) => label.startsWith(d));
  if (driver) return f1BuildScript(driver);
  return {
    steps: [
      { kind: 'tool', name: 'write', args: { path: 'e2e/helpers/stripe.ts' }, output: 'Wrote 4 lines.' },
      { kind: 'tool', name: 'edit', args: { path: 'e2e/checkout.spec.ts' }, output: 'Edited 3 occurrences.' },
      { kind: 'tool', name: 'bash', args: { command: 'pnpm test checkout --repeat 20' }, output: '✓ pays with card            20/20\n✓ pays with saved card      20/20\n✓ 3DS challenge             20/20' },
    ],
    final: {
      text:
        `Went with **${label}**.\n\n` +
        "```ts\n// e2e/helpers/stripe.ts\nexport async function waitForStripeReady(page) {\n  const frame = page.frameLocator('iframe[name^=__privateStripe]');\n  await frame.locator('[data-ready]').waitFor();\n}\n```\n\n" +
        '**20/20 passed** across all three payment tests.',
      voice: 'Done. I added a helper that waits for the Stripe frame, and used it in the three payment tests. Twenty out of twenty runs passed.',
    },
  };
}

// ---- Demo mode: the Formula 1 tracker (dummy data, no real APIs) -----------

const F1_DRIVERS = ['Lando Norris', 'Max Verstappen', 'Charles Leclerc'];

const F1_QUESTION: AgentQuestion = {
  question: 'Which driver should the tracker follow?',
  options: [
    { label: 'Lando Norris', description: 'Best recent form, the most news coverage', recommended: true },
    { label: 'Max Verstappen', description: 'Four-time champion, steady stream of stories', recommended: false },
    { label: 'Charles Leclerc', description: 'Ferrari lead, strong qualifying record', recommended: false },
  ],
};

const f1Tool = (name: 'write' | 'edit', path: string, output: string): ScriptStep => ({ kind: 'tool', name, args: { path }, output });

/** Keyword-routed scripts for the demo walkthrough (see src/demo/director.ts). */
function f1Script(p: string): Script | null {
  if (/\b(formula (1|one)|f1)\b/.test(p)) {
    return {
      steps: [
        { kind: 'narrate', text: 'Planning the Formula 1 tracker.' },
        { kind: 'tool', name: 'bash', args: { command: 'ls' }, output: '(empty workspace)' },
      ],
      final: {
        text: 'Plan: a single-page **F1 tracker** with a season calendar and a news feed filtered to your driver, all from dummy data.\n\nThree drivers worth following:',
        voice: "I'll build a single page Formula 1 tracker from dummy data, with the season calendar and news about your driver. Here are three drivers I'd recommend.",
      },
      question: F1_QUESTION,
    };
  }
  if (/\btabs?\b/.test(p)) {
    return {
      steps: [
        f1Tool('edit', 'index.html', 'Edited 4 occurrences.'),
        f1Tool('write', 'src/tabs.js', 'Wrote 38 lines.'),
      ],
      final: {
        text: 'Added tabs: **Calendar · Last race · Next race · Driver · News**. Each view loads on the same page; the selected tab is kept in the URL hash.',
        voice: 'Done. There are now tabs for the calendar, last race, next race, driver and news, all on one page.',
      },
    };
  }
  if (/\blast race\b/.test(p)) {
    return {
      steps: [f1Tool('edit', 'src/data.js', 'Added lastRace results.'), f1Tool('write', 'src/last-race.js', 'Wrote 54 lines.')],
      final: {
        text: '**Last race — Abu Dhabi GP** (dummy data)\n\n| Pos | Driver | Gap |\n|---|---|---|\n| 1 | L. Norris | — |\n| 2 | M. Verstappen | +2.1s |\n| 3 | C. Leclerc | +6.8s |\n\nFastest lap 1:26.7, pole to win, 58 laps.',
        voice: 'Added a last race panel. In the sample data Lando won Abu Dhabi from pole, two seconds ahead of Verstappen.',
      },
    };
  }
  if (/\bnext race\b/.test(p)) {
    return {
      steps: [f1Tool('edit', 'src/data.js', 'Added nextRace.'), f1Tool('write', 'src/next-race.js', 'Wrote 47 lines.')],
      final: {
        text: '**Next race — Australian GP**, Albert Park (dummy data)\n\n- Lights out: Sunday 15:00 local, with a countdown\n- 58 laps · 5.278 km\n- Last year: Norris P1',
        voice: 'Added the next race card: the Australian Grand Prix, with a countdown to lights out and the track facts.',
      },
    };
  }
  if (/\bdriver\b/.test(p)) {
    return {
      steps: [f1Tool('edit', 'src/data.js', 'Added driver career totals.'), f1Tool('write', 'src/driver.js', 'Wrote 61 lines.')],
      final: {
        text: '**Driver — Lando Norris** (dummy data)\n\n| Races | Wins | Podiums | Laps | Distance |\n|---|---|---|---|---|\n| 152 | 11 | 44 | 8,640 | 26,210 mi |',
        voice: 'Added driver stats for Lando Norris: one hundred fifty two races, eleven wins, and about twenty six thousand miles driven.',
      },
    };
  }
  return null;
}

function f1BuildScript(driver: string): Script {
  return {
    steps: [
      f1Tool('write', 'src/data.js', 'Wrote a sample 2026 season and 12 articles.'),
      f1Tool('write', 'index.html', 'Wrote 42 lines.'),
      f1Tool('write', 'src/app.js', 'Wrote 88 lines.'),
      { kind: 'tool', name: 'bash', args: { command: 'npx serve -l 3000 .' }, output: 'Serving on http://localhost:3000' },
    ],
    final: {
      text: `Built the **F1 tracker** with dummy data.\n\n- \`index.html\`, \`src/app.js\` — calendar of all 24 rounds, next one highlighted\n- \`src/data.js\` — sample season + news, filtered to **${driver}**\n\nNo API calls; everything runs offline.`,
      voice: `Done. The tracker shows the full calendar and a news feed for ${driver}, all from sample data, so no API calls.`,
    },
  };
}
