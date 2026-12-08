/**
 * AskFlow — reads an agent question aloud one option at a time and lets the
 * user bookmark options, review the bookmarks, and choose.
 *
 *   reading   question · GAP · option 1 · GAP · option 2 · … · option n · GAP
 *   review    "You bookmarked two options." · GAP · each bookmarked option · GAP · "Which one?"
 *             (none bookmarked: "You didn't bookmark any. Say a number, repeat, or your own answer.")
 *   choosing  waits for the user
 *   confirm   "Going with option two, <label>. Say no to change." · GAP · send
 *   done
 *
 * The GAP after each option is the window to say "bookmark". "bookmark"
 * stars the option being read or just read (the caller passes the option that
 * was current when the user started talking), says "Bookmarked." and moves
 * straight on to the next option. A number or label at any point chooses that
 * option; anything else is a free-form answer. Both are confirmed by
 * read-back before they're sent, and "no" during that read-back cancels.
 *
 * Pure and deterministic: no timers, no I/O. The caller pulls cues with
 * next() and plays them (say = speak, gap = wait ms with the mic open, wait =
 * idle until the user speaks, send = deliver the answer); hear() feeds each
 * user utterance back in.
 */

export interface AskOption {
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface AskQuestion {
  question: string;
  options: AskOption[];
}

export type AskAnswer = { kind: 'option'; index: number } | { kind: 'other'; text: string };

export type AskCue =
  | { kind: 'say'; text: string }
  | { kind: 'gap'; ms: number }
  | { kind: 'wait' }
  | { kind: 'send'; answer: AskAnswer };

export type AskPhase = 'reading' | 'review' | 'choosing' | 'confirm' | 'done';

export interface AskSnapshot {
  phase: AskPhase;
  /** Option being read or last read in this pass; -1 before the first. */
  current: number;
  /** Bookmarked option indexes, ascending. */
  bookmarks: number[];
  /** Answer being read back for confirmation. */
  pending: AskAnswer | null;
}

export const DEFAULT_GAP_MS = 2000;

const NUMBER_WORDS = ['one', 'two', 'three', 'four', 'five', 'six'];
const ORDINALS = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth'];

const clean = (t: string) => t.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();

const BOOKMARK = /^(?:(?:ok(?:ay)? |yes )?(?:book ?mark|star|save)(?: (?:this|that|it))?(?: one)?(?: please)?)$/;
const UNBOOKMARK = /^(?:un ?book ?mark|unstar|remove (?:the )?(?:book ?mark|star))(?: (?:this|that|it))?(?: one)?$/;
const REPEAT = /^(?:repeat|repeat (?:that|it)|say (?:that|it) again|again|what)(?: please)?$/;
const BACK = /^(?:back|go back|read (?:them|all|all of them|the options) again|repeat (?:them|all|the options|all options)|start over|read all(?: options)?|all options)(?: please)?$/;
const YES = /^(?:yes|yeah|yep|yup|sure|ok(?:ay)?|correct|that one|that's (?:it|the one)|go with (?:that|it)|do (?:that|it)|send(?: it)?|accept)(?: please)?$/;
const NO = /^(?:no|nope|wait|hold on|cancel|change(?: it)?|not that(?: one)?|wrong(?: one)?)$/;

/** Option a reply names: "2", "two", "option two", "the second one", or its label. Null if none. */
export function matchOption(raw: string, labels: readonly string[]): number | null {
  const t = clean(raw);
  if (!t) return null;
  const lead = /^(?:option |number |the )?(\d|one|two|three|four|five|six|first|second|third|fourth|fifth|sixth)(?: one| option)?\b/.exec(t);
  if (lead) {
    const w = lead[1]!;
    const idx = /^\d$/.test(w) ? Number(w) - 1 : Math.max(NUMBER_WORDS.indexOf(w), ORDINALS.indexOf(w));
    if (idx >= 0 && idx < labels.length) return idx;
  }
  const byLabel = labels.findIndex((l) => l && t.includes(clean(l)));
  return byLabel === -1 ? null : byLabel;
}

/** Control words the flow understands. Barge-in treats these as the user, never as echo. */
export function isAskControl(raw: string): boolean {
  const t = clean(raw);
  return [BOOKMARK, UNBOOKMARK, REPEAT, BACK, YES, NO].some((re) => re.test(t));
}

/** Spoken number of option index i (0 -> "one"). */
const num = (i: number) => NUMBER_WORDS[i] ?? String(i + 1);
/** Spoken count (3 -> "three"). */
const count = (n: number) => num(n - 1);
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const sentence = (s: string) => (/[.!?]$/.test(s.trim()) ? s.trim() : `${s.trim()}.`);

interface Step {
  cue: AskCue;
  /** Set on the cue that reads an option in the reading pass. */
  option?: number;
}

export class AskFlow {
  readonly question: AskQuestion;
  readonly #gap: number;
  #phase: AskPhase = 'reading';
  #script: Step[] = [];
  #cursor = 0;
  #current = -1;
  #bookmarks = new Set<number>();
  #pending: AskAnswer | null = null;

  constructor(question: AskQuestion, opts: { gapMs?: number } = {}) {
    this.question = question;
    this.#gap = opts.gapMs ?? DEFAULT_GAP_MS;
    this.#read();
  }

  get phase(): AskPhase {
    return this.#phase;
  }

  snapshot(): AskSnapshot {
    return { phase: this.#phase, current: this.#current, bookmarks: [...this.#bookmarks].sort((a, b) => a - b), pending: this.#pending };
  }

  optionText(i: number): string {
    const o = this.question.options[i]!;
    const parts = [`Option ${num(i)}: ${sentence(o.label)}`];
    if (o.recommended) parts.push('Recommended.');
    if (o.description?.trim()) parts.push(sentence(o.description));
    return parts.join(' ');
  }

  /** The next thing to play. Advances the flow; returns wait when nothing is left until the user speaks. */
  next(): AskCue {
    if (this.#phase === 'done') return { kind: 'wait' };
    if (this.#cursor >= this.#script.length) {
      if (this.#phase === 'reading') this.#review();
      else return { kind: 'wait' };
    }
    const step = this.#script[this.#cursor++]!;
    if (step.option !== undefined) this.#current = step.option;
    if (step.cue.kind === 'wait') {
      this.#phase = this.#phase === 'confirm' ? 'confirm' : 'choosing';
      this.#cursor--; // stay parked on wait
    }
    if (step.cue.kind === 'send') this.#phase = 'done';
    return step.cue;
  }

  /**
   * A user utterance. `at` = the option that was current when they started
   * talking (defaults to the current one). After this, keep pulling next().
   */
  hear(text: string, at: number = this.#current): void {
    if (this.#phase === 'done') return;
    const t = clean(text);
    if (!t) return;
    const n = this.question.options.length;

    if (this.#phase === 'confirm') {
      if (YES.test(t)) return this.#run([{ cue: { kind: 'send', answer: this.#pending! } }]);
      if (NO.test(t)) {
        this.#pending = null;
        this.#phase = 'choosing';
        return this.#run([this.#say('Okay. Which one? Say its number, or repeat.'), { cue: { kind: 'wait' } }]);
      }
    }

    if (BOOKMARK.test(t)) {
      if (this.#phase === 'review') return; // already reading the bookmarks back
      if (this.#phase !== 'reading') {
        this.#pending = null;
        return this.#run([this.#say('Say the number you want.'), { cue: { kind: 'wait' } }], 'choosing');
      }
      if (at < 0 || at >= n) return this.#insert([this.#say('Wait for an option, then say bookmark.')]);
      this.#bookmarks.add(at);
      this.#skipGap();
      return this.#insert([this.#say('Bookmarked.')]);
    }
    if (UNBOOKMARK.test(t)) {
      const i = this.#phase === 'reading' ? at : -1;
      if (i >= 0 && this.#bookmarks.delete(i)) {
        if (this.#phase === 'reading') this.#skipGap();
        return this.#insert([this.#say('Removed.')]);
      }
      return this.#insert([this.#say('Nothing to remove.')]);
    }
    if (BACK.test(t) || (REPEAT.test(t) && this.#phase !== 'reading')) return this.#read();
    if (REPEAT.test(t)) {
      const from = this.#script.findIndex((s) => s.option === this.#current);
      this.#cursor = from === -1 ? 0 : from;
      return;
    }
    if (YES.test(t)) {
      const marks = [...this.#bookmarks].sort((a, b) => a - b);
      if (this.#phase !== 'reading' && marks.length === 1) return this.#confirm({ kind: 'option', index: marks[0]! });
      if (this.#phase === 'reading') return; // "yes" to what? keep reading
      return this.#run([this.#say('Which one? Say its number.'), { cue: { kind: 'wait' } }], 'choosing');
    }
    if (NO.test(t)) return; // nothing to cancel outside confirm

    const idx = matchOption(text, this.question.options.map((o) => o.label));
    if (idx !== null) return this.#confirm({ kind: 'option', index: idx });
    return this.#confirm({ kind: 'other', text: text.trim() });
  }

  /** The user cut the reading short ("stop"): go quiet and wait for their choice. */
  halt(): void {
    if (this.#phase === 'done') return;
    this.#phase = this.#pending ? 'confirm' : 'choosing';
    this.#script = [{ cue: { kind: 'wait' } }];
    this.#cursor = 0;
  }

  /** Bookmark toggled by tap (any phase but done). */
  toggleBookmark(i: number): void {
    if (this.#phase === 'done' || i < 0 || i >= this.question.options.length) return;
    if (!this.#bookmarks.delete(i)) this.#bookmarks.add(i);
  }

  // ---- scripts ---------------------------------------------------------

  #read() {
    const n = this.question.options.length;
    const steps: Step[] = [this.#say(`${sentence(this.question.question)} ${cap(count(n))} options.`)];
    for (let i = 0; i < n; i++) steps.push(this.#gapStep(), { cue: { kind: 'say', text: this.optionText(i) }, option: i });
    steps.push(this.#gapStep());
    this.#pending = null;
    this.#current = -1;
    this.#run(steps, 'reading');
  }

  #review() {
    const marks = [...this.#bookmarks].sort((a, b) => a - b);
    const steps: Step[] = [];
    if (marks.length === 0) {
      steps.push(this.#say("You didn't bookmark any. Say a number, say repeat to hear them again, or say your own answer."));
    } else {
      steps.push(this.#say(`You bookmarked ${count(marks.length)} option${marks.length === 1 ? '' : 's'}.`));
      for (const i of marks) steps.push(this.#gapStep(), this.#say(this.optionText(i)));
      steps.push(this.#gapStep(), this.#say(marks.length === 1 ? 'Want that one? Say yes, or another number.' : 'Which one? Say its number.'));
    }
    steps.push({ cue: { kind: 'wait' } });
    this.#run(steps, 'review');
  }

  #confirm(answer: AskAnswer) {
    this.#pending = answer;
    const what =
      answer.kind === 'option'
        ? `Going with option ${num(answer.index)}, ${sentence(this.question.options[answer.index]!.label)}`
        : `Going with: ${sentence(answer.text)}`;
    this.#run([this.#say(`${what} Say no to change.`), this.#gapStep(), { cue: { kind: 'send', answer } }], 'confirm');
  }

  #run(steps: Step[], phase?: AskPhase) {
    this.#script = steps;
    this.#cursor = 0;
    if (phase) this.#phase = phase;
  }

  /** Play these first, then carry on where the flow was. */
  #insert(steps: Step[]) {
    this.#script.splice(this.#cursor, 0, ...steps);
    if (this.#phase === 'choosing') {
      // parked on wait: make sure the wait stays last
      const w = this.#script.findIndex((s, i) => i >= this.#cursor + steps.length && s.cue.kind === 'wait');
      if (w === -1) this.#script.push({ cue: { kind: 'wait' } });
    }
  }

  /** After a bookmark the listening gap has served its purpose: go straight on. */
  #skipGap() {
    if (this.#script[this.#cursor]?.cue.kind === 'gap') this.#cursor++;
  }

  #say(text: string): Step {
    return { cue: { kind: 'say', text } };
  }

  #gapStep(): Step {
    return { cue: { kind: 'gap', ms: this.#gap } };
  }
}
