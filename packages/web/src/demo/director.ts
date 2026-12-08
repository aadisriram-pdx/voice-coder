/**
 * DemoDirector — a one-click, hands-off walkthrough of the real app.
 *
 * It plays the user's part: each line is spoken in a second voice (when one
 * is available) while its transcript streams into the app word by word,
 * exactly as Deepgram's live transcription would. Everything else is the real
 * app: the controller, the middleware and the agent behind the gateway.
 *
 * Script (DEMO_SCRIPT):
 *   1. Opening prompt: an F1 calendar + driver news app (dummy data); the
 *      agent offers three drivers to follow.
 *   2. Every question the agent asks: bookmark options one and two while they
 *      are read, then pick: the dummy-data option if there is one (no real
 *      API calls in a demo), else the recommended one, else option one.
 *   3–6. Incremental features: last race (with Peek opened mid-turn to show
 *      the full transcript while audio keeps playing), next race, driver
 *      stats, tabs.
 *   7. A side thought, stashed: "I also would love to know the weather in Bangalore, stash it."
 *   8. "Claude recap", "recap" again (one turn back), "rewind".
 *
 * The director only waits on what the app shows (state) and speaks; it never
 * reaches into the controller's internals. Timeouts end the demo with an error
 * instead of hanging.
 */

import type { AppController, AppState } from '../app/controller.ts';
import type { FakeSpeechInput } from '../speech/fake-speech.ts';
import { splitWords, type SpeechOutput } from '../speech/types.ts';

export type DemoStep =
  | { kind: 'prompt'; label: string; text: string; /** Open Peek while the agent works, then close it. */ peek?: boolean }
  | { kind: 'stash'; label: string; text: string }
  | { kind: 'recap'; label: string; lines: string[] }
  | { kind: 'rewind'; label: string };

export const DEMO_SCRIPT: readonly DemoStep[] = [
  {
    kind: 'prompt',
    label: 'Opening prompt',
    text: 'Build an app that tracks the Formula 1 calendar and all news articles about my favorite driver. Use dummy data, but give me three driver choices that you recommend I follow.',
  },
  { kind: 'prompt', label: 'Last race stats, with Peek', text: 'Add stats about the last race.', peek: true },
  { kind: 'prompt', label: 'Next race stats', text: 'Now add stats about the next race.' },
  { kind: 'prompt', label: 'Driver stats', text: 'Add stats about my driver, like total miles driven and races.' },
  { kind: 'prompt', label: 'Tabs for each view', text: 'Add tabs for each of these views so I can see them all on a single page.' },
  { kind: 'stash', label: 'Stash a side thought', text: 'I also would love to know the weather in Bangalore, stash it.' },
  { kind: 'recap', label: 'Recap, then step back', lines: ['Claude recap', 'recap'] },
  { kind: 'rewind', label: 'Rewind' },
];

/** Said when the agent asks an open question (no options) mid-demo. */
export const OPEN_ANSWER = 'My favorite driver is Lando Norris.';

export interface DemoStatus {
  state: 'ready' | 'running' | 'done' | 'stopped' | 'error';
  /** 1-based index of the current step, 0 before the start. */
  step: number;
  total: number;
  label: string;
  /** What's happening inside the step ("Waiting for the agent", "Bookmarking option one"). */
  detail: string;
  error?: string;
}

export interface DemoDirectorDeps {
  controller: AppController;
  /** The scripted microphone (the app runs on it instead of a real one in demo mode). */
  speechIn: FakeSpeechInput;
  /** Second voice for the user's lines; null = transcript only. */
  userVoice: SpeechOutput | null;
  script?: readonly DemoStep[];
  /** Per-word pace of the transcript when there is no user voice. */
  wordMs?: number;
  /** How long the app must stay quiet before the next line (ms). */
  settleMs?: number;
  /** Longest wait for one agent turn (ms). */
  turnTimeoutMs?: number;
}

class Stopped extends Error {}

export class DemoDirector {
  readonly #c: AppController;
  readonly #in: FakeSpeechInput;
  readonly #voice: SpeechOutput | null;
  readonly #script: readonly DemoStep[];
  readonly #wordMs: number;
  readonly #settleMs: number;
  readonly #turnTimeout: number;
  #status: DemoStatus;
  #listeners = new Set<(s: DemoStatus) => void>();
  #stopped = false;
  #answeredOpen = false;

  constructor(deps: DemoDirectorDeps) {
    this.#c = deps.controller;
    this.#in = deps.speechIn;
    this.#voice = deps.userVoice;
    this.#script = deps.script ?? DEMO_SCRIPT;
    this.#wordMs = deps.wordMs ?? 170;
    this.#settleMs = deps.settleMs ?? 1200;
    this.#turnTimeout = deps.turnTimeoutMs ?? 10 * 60_000;
    this.#status = { state: 'ready', step: 0, total: this.#script.length, label: 'Ready', detail: '' };
  }

  get status(): DemoStatus {
    return this.#status;
  }

  readonly subscribe = (fn: (s: DemoStatus) => void): (() => void) => {
    this.#listeners.add(fn);
    return () => void this.#listeners.delete(fn);
  };

  /** Runs the whole script. Resolves when done, stopped or failed (see status). */
  async run(): Promise<void> {
    if (this.#status.state === 'running') return;
    this.#stopped = false;
    this.#answeredOpen = false;
    try {
      this.#set({ state: 'running', step: 0, label: 'Starting', detail: 'Connecting' });
      await this.#until(() => this.#s().connection === 'connected', 20_000, 'the agent to connect');
      if (this.#s().mode !== 'voice') this.#c.setMode('voice');
      if (!this.#s().openMic) this.#c.startOpenMic();
      await this.#until(() => this.#in.listening, 5000, 'the microphone to open');
      for (const [i, step] of this.#script.entries()) {
        this.#set({ step: i + 1, label: step.label, detail: '' });
        await this.#runStep(step);
      }
      this.#set({ state: 'done', label: 'Demo complete', detail: 'Tap the orb to keep talking, or Peek to read the transcript' });
    } catch (err) {
      if (err instanceof Stopped) this.#set({ state: 'stopped', detail: 'Stopped' });
      else this.#set({ state: 'error', detail: '', error: err instanceof Error ? err.message : String(err) });
    } finally {
      this.#voice?.cancel();
    }
  }

  stop(): void {
    this.#stopped = true;
    this.#voice?.cancel();
  }

  // ---- steps -------------------------------------------------------------

  async #runStep(step: DemoStep) {
    switch (step.kind) {
      case 'prompt':
        await this.#settle();
        await this.#say(step.text);
        await this.#followTurn(step.peek ?? false);
        return;
      case 'stash':
        await this.#settle();
        const before = this.#s().shelf.length;
        this.#detail('A side thought goes to the stash, not the agent');
        await this.#say(step.text);
        await this.#until(() => this.#s().shelf.length > before, 10_000, 'the stash');
        await this.#settle();
        return;
      case 'recap':
        for (const line of step.lines) {
          await this.#settle();
          this.#detail(line === step.lines[0] ? 'Recap of the last three turns' : 'One turn further back');
          await this.#say(line);
          await this.#until(() => this.#s().recapMode && !!this.#s().announcement && this.#s().announcement !== 'One moment.', 15_000, 'the recap');
        }
        await this.#settle();
        return;
      case 'rewind': {
        const notes = () => this.#s().conversation.items.filter((i) => i.kind === 'note' && i.label === 'Rewound').length;
        const before = notes();
        this.#detail('Going back to right after that turn');
        await this.#say('rewind');
        await this.#until(() => notes() > before, 60_000, 'the rewind');
        await this.#settle();
        return;
      }
    }
  }

  /** After a prompt: follow the turn (and any questions it asks) until the agent is done and quiet. */
  async #followTurn(peek: boolean) {
    this.#detail('Agent working');
    await this.#until(() => this.#s().agent === 'running', 20_000, 'the agent to start');
    if (peek) await this.#peek();
    for (let guard = 0; guard < 8; guard++) {
      await this.#until(() => this.#s().agent === 'idle' && (this.#quiet() || !!this.#s().ask), this.#turnTimeout, 'the agent to finish');
      if (this.#s().ask) {
        await this.#answerQuestion();
        await this.#until(() => this.#s().agent === 'running', 20_000, 'the agent to take the answer');
        this.#detail('Agent working');
        continue;
      }
      await this.#settle();
      const last = [...this.#s().conversation.items].reverse().find((i) => i.kind === 'reply');
      if (!this.#answeredOpen && last?.kind === 'reply' && !last.question && /\?\s*$/.test(last.voice)) {
        // An open question (no options), e.g. "Who is your favorite driver?": answer it once so the demo keeps moving.
        this.#answeredOpen = true;
        this.#detail('Answering an open question');
        await this.#say(OPEN_ANSWER);
        await this.#until(() => this.#s().agent === 'running', 20_000, 'the agent to take the answer');
        continue;
      }
      return;
    }
  }

  /**
   * Peek mid-turn: open the full transcript (tool calls, narration, the reply
   * as text) while the agent works and speaks, hold it, then close it.
   */
  async #peek() {
    await sleep(800); // let the first tool call land, so there is something to see
    if (this.#s().mode !== 'voice') return;
    this.#detail('Peek: the full transcript, while audio keeps playing');
    if (!this.#s().peek) this.#c.togglePeek();
    try {
      const t0 = Date.now();
      const replyPlaying = () => (this.#s().playback?.spoken ?? -1) >= 6;
      await this.#until(() => replyPlaying() || Date.now() - t0 > 12_000 || (this.#s().agent === 'idle' && this.#quiet()), this.#turnTimeout, 'the reply');
      await sleep(2500);
    } finally {
      this.#c.closePeek();
    }
    this.#detail('Agent working');
  }

  /** Ask flow: bookmark options one and two while they are read, then pick one. */
  async #answerQuestion() {
    const ask = () => this.#s().ask;
    const readingGap = (option: number) => {
      const a = ask();
      return !!a && a.phase === 'reading' && a.current === option && !this.#s().announcement;
    };
    const options = this.#s().question?.question?.options ?? [];
    const n = options.length;
    // A demo makes no real API calls: prefer a dummy/sample-data option, then the recommended one, then option one.
    const dummy = options.findIndex((o) => DUMMY_DATA.test(`${o.label} ${o.description ?? ''}`));
    const recommended = options.findIndex((o) => o.recommended);
    const choice = NUMBER_WORDS[dummy >= 0 ? dummy : recommended >= 0 ? recommended : 0] ?? 'one';
    for (const option of n >= 2 ? [0, 1] : [0]) {
      this.#detail(`Bookmarking option ${option === 0 ? 'one' : 'two'}`);
      await this.#untilStable(() => readingGap(option) || (ask()?.phase ?? 'reading') !== 'reading', 60_000, `option ${option + 1} to be read`);
      if (readingGap(option)) await this.#say('bookmark');
    }
    this.#detail(`Choosing option ${choice}`);
    await this.#untilStable(() => !ask() || (ask()!.phase === 'choosing' && !this.#s().announcement), 60_000, 'the bookmarked options to be read back');
    if (ask()) await this.#say(`pick ${choice}`);
  }

  // ---- speaking ------------------------------------------------------------

  /** Speaks a user line: second voice + streaming transcript, then the utterance ends. */
  async #say(text: string) {
    this.#check();
    await this.#until(() => this.#in.listening, 10_000, 'the microphone');
    const words = splitWords(text);
    let heard = 0;
    const hear = (i: number) => {
      if (i < heard || !this.#in.listening) return;
      heard = i + 1;
      this.#in.say(words.slice(0, heard).join(' '));
    };
    if (this.#voice?.supported) {
      await this.#voice.speak(text, { onWord: hear });
    } else {
      for (let i = 0; i < words.length; i++) {
        this.#check();
        hear(i);
        await sleep(this.#wordMs);
      }
    }
    hear(words.length - 1);
    await sleep(250);
    if (this.#in.listening) this.#in.stop();
    await sleep(100);
  }

  // ---- waiting ---------------------------------------------------------------

  #s(): AppState {
    return this.#c.getState();
  }

  /** Nothing playing, nobody talking, no ask flow, agent idle. */
  #quiet(): boolean {
    const s = this.#s();
    return s.agent === 'idle' && !s.announcement && (!s.playback || s.playback.finished) && !s.ask && s.partial === '';
  }

  /** Waits until the app has been quiet for settleMs. */
  async #settle() {
    this.#detail(this.#status.detail || 'Waiting for quiet');
    for (;;) {
      await this.#until(() => this.#quiet(), this.#turnTimeout, 'the app to go quiet');
      await sleep(this.#settleMs);
      if (this.#quiet()) return;
    }
  }

  /** Resolves true when `pred` holds; throws on timeout or stop. */
  async #until(pred: () => boolean, timeoutMs: number, what: string): Promise<boolean> {
    const t0 = Date.now();
    while (!pred()) {
      this.#check();
      if (Date.now() - t0 > timeoutMs) throw new Error(`Timed out waiting for ${what}.`);
      await sleep(100);
    }
    return true;
  }

  /** Like #until, but `pred` must still hold 200 ms later (state settles between a cue and its audio). */
  async #untilStable(pred: () => boolean, timeoutMs: number, what: string) {
    for (;;) {
      await this.#until(pred, timeoutMs, what);
      await sleep(200);
      if (pred()) return;
    }
  }

  #check() {
    if (this.#stopped) throw new Stopped('stopped');
  }

  #detail(detail: string) {
    this.#set({ detail });
  }

  #set(patch: Partial<DemoStatus>) {
    this.#status = { ...this.#status, ...patch };
    for (const l of [...this.#listeners]) l(this.#status);
  }
}

const DUMMY_DATA = /\b(dummy|sample|mock|fake|seed(ed)?|placeholder|static|hard-?coded|local json)\b/i;
const NUMBER_WORDS = ['one', 'two', 'three'];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
