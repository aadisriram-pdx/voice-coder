/**
 * AskFlow — reads an agent question aloud one option at a time. The user
 * says "bookmark" to save the option they just heard and "pick" to choose it.
 *
 *   reading   question · GAP · option 1 · GAP · option 2 · … · option n · GAP
 *   review    "You bookmarked two options." · GAP · each bookmarked option · GAP · "Which one?"
 *             (none: "No options were bookmarked. Say repeat to hear them again, or a number.")
 *   choosing  waits for the user
 *   done      answer sent
 *
 * Words act on the option being read or just read (the caller passes the
 * option that was current when the user started talking):
 *   bookmark   star it, say "Bookmarked.", go straight on to the next option
 *   pick       choose it: the answer is sent and the flow ends
 * Both are matched anywhere in the utterance ("okay bookmark that", or a
 * transcript with some of our own audio in front), and may name an option
 * ("bookmark two", "pick option three").
 *
 * Also: unbookmark, next/skip, repeat (current option; in choosing, the
 * review), back / read them again (all options, bookmarks kept), yes (the
 * only bookmark). Numbers, labels and free-form answers count only while
 * choosing: while options are read aloud, a stray number or a sentence is far
 * more likely to be our own audio than the user, so it is ignored.
 *
 * Pure and deterministic: no timers, no I/O. The caller pulls cues with
 * next() (say = speak, gap = wait ms with the mic open, wait = idle until the
 * user speaks, send = deliver the answer) and feeds utterances to hear().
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

export type AskPhase = 'reading' | 'review' | 'choosing' | 'done';

export interface AskSnapshot {
  phase: AskPhase;
  /** Option being read or last read; -1 before the first. */
  current: number;
  /** Option read before `current` in this pass; -1 if none. */
  previous: number;
  /** Bookmarked option indexes, ascending. */
  bookmarks: number[];
}

export const DEFAULT_GAP_MS = 2000;

const NUMBER_WORDS = ['one', 'two', 'three', 'four', 'five', 'six'];
const ORDINALS = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth'];

const clean = (t: string) => t.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();

/** "bookmark" anywhere (not "bookmarked", which is what we say back), optionally naming an option. */
const BOOKMARK = /(?:^| )(?:book ?mark|star)(?: (?:option |number )?(\d|one|two|three|four|five|six))?(?= |$)/;
const PICK = /(?:^| )(?:pick|choose)(?: (?:option |number )?(\d|one|two|three|four|five|six))?(?= |$)/;
const UNBOOKMARK = /^(?:un ?book ?mark|unstar|remove (?:the )?(?:book ?mark|star))(?: (?:this|that|it))?(?: one)?$/;
const NEXT = /^(?:next|skip|skip (?:it|this|that)|next one|move on)(?: please)?$/;
const REPEAT = /^(?:repeat|repeat (?:that|it)|say (?:that|it) again|again|what)(?: please)?$/;
const BACK = /^(?:back|go back|read (?:them|all|all of them|the options) again|repeat (?:them|all|the options|all options)|start over|read all(?: options)?|all options)(?: please)?$/;
const YES = /^(?:yes|yeah|yep|yup|sure|ok(?:ay)?|that one|that's (?:it|the one)|go with (?:that|it))(?: please)?$/;

const wordIndex = (w: string) => (/^\d$/.test(w) ? Number(w) - 1 : NUMBER_WORDS.indexOf(w));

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

/** Words the flow acts on. Barge-in treats these as the user, never as echo. */
export function isAskControl(raw: string): boolean {
  const t = clean(raw);
  return BOOKMARK.test(t) || PICK.test(t) || [UNBOOKMARK, NEXT, REPEAT, BACK, YES].some((re) => re.test(t));
}

const num = (i: number) => NUMBER_WORDS[i] ?? String(i + 1);
const count = (n: number) => num(n - 1);
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const sentence = (s: string) => (/[.!?]$/.test(s.trim()) ? s.trim() : `${s.trim()}.`);

interface Step {
  cue: AskCue;
  /** Set on cues that read an option. */
  option?: number;
}

export class AskFlow {
  readonly question: AskQuestion;
  readonly #gap: number;
  #phase: AskPhase = 'reading';
  #script: Step[] = [];
  #cursor = 0;
  #current = -1;
  #previous = -1;
  #bookmarks = new Set<number>();

  constructor(question: AskQuestion, opts: { gapMs?: number } = {}) {
    this.question = question;
    this.#gap = opts.gapMs ?? DEFAULT_GAP_MS;
    this.#read();
  }

  get phase(): AskPhase {
    return this.#phase;
  }

  snapshot(): AskSnapshot {
    return { phase: this.#phase, current: this.#current, previous: this.#previous, bookmarks: this.#marks() };
  }

  /** Only the label is read (the description stays on screen). */
  optionText(i: number): string {
    const o = this.question.options[i]!;
    return `Option ${num(i)}: ${sentence(o.label)}${o.recommended ? ' Recommended.' : ''}`;
  }

  /** The next thing to play. Returns wait when nothing is left until the user speaks. */
  next(): AskCue {
    if (this.#phase === 'done') return { kind: 'wait' };
    if (this.#cursor >= this.#script.length) {
      if (this.#phase === 'reading') this.#review();
      else return { kind: 'wait' };
    }
    const step = this.#script[this.#cursor++]!;
    if (step.option !== undefined) {
      this.#previous = this.#current;
      this.#current = step.option;
    }
    if (step.cue.kind === 'wait') {
      this.#phase = 'choosing';
      this.#cursor--; // stay parked on wait
    }
    if (step.cue.kind === 'send') this.#phase = 'done';
    return step.cue;
  }

  /**
   * A user utterance. `at` = the option that was current when they started
   * talking (defaults to the current one). Keep pulling next() afterwards.
   * Returns false when the utterance meant nothing to the flow (ignored).
   */
  hear(text: string, at: number = this.#current): boolean {
    if (this.#phase === 'done') return false;
    const t = clean(text);
    if (!t) return false;
    const n = this.question.options.length;
    const named = (m: RegExpExecArray) => (m[1] ? wordIndex(m[1]) : at);
    const choosing = this.#phase === 'choosing';

    const pick = PICK.exec(t);
    if (pick) {
      const i = named(pick);
      if (i >= 0 && i < n) return this.#send({ kind: 'option', index: i });
      return this.#insert([this.#say('Wait until an option is read.')]);
    }
    const mark = BOOKMARK.exec(t);
    if (mark) {
      const i = named(mark);
      if (i < 0 || i >= n) return this.#insert([this.#say('Wait until an option is read.')]);
      this.#bookmarks.add(i);
      if (this.#phase === 'reading') this.#skipGap();
      return this.#insert([this.#say('Bookmarked.')]);
    }
    if (UNBOOKMARK.test(t)) {
      if (at >= 0 && this.#bookmarks.delete(at)) {
        if (this.#phase === 'reading') this.#skipGap();
        return this.#insert([this.#say('Removed.')]);
      }
      return this.#insert([this.#say('Nothing to remove.')]);
    }
    if (NEXT.test(t)) {
      if (this.#script[this.#cursor]?.cue.kind === 'gap') this.#cursor++;
      return true;
    }
    if (BACK.test(t)) return this.#read(), true;
    if (REPEAT.test(t)) {
      if (choosing) return this.#marks().length ? this.#review() : this.#read(), true;
      const from = this.#script.findIndex((s) => s.option === this.#current);
      this.#cursor = from === -1 ? 0 : from;
      return true;
    }
    if (YES.test(t)) {
      const marks = this.#marks();
      if (choosing && marks.length === 1) return this.#send({ kind: 'option', index: marks[0]! });
      if (choosing) return this.#insert([this.#say('Which one? Say its number.')]);
      return false;
    }
    if (!choosing) return false; // a number or a sentence while we read: likely our own audio

    const idx = matchOption(text, this.question.options.map((o) => o.label));
    return this.#send(idx === null ? { kind: 'other', text: text.trim() } : { kind: 'option', index: idx });
  }

  /** The user cut the reading short ("stop"): go quiet and wait for their choice. */
  halt(): void {
    if (this.#phase === 'done') return;
    this.#run([{ cue: { kind: 'wait' } }], 'choosing');
  }

  /** Bookmark toggled by tap. */
  toggleBookmark(i: number): void {
    if (this.#phase === 'done' || i < 0 || i >= this.question.options.length) return;
    if (!this.#bookmarks.delete(i)) this.#bookmarks.add(i);
  }

  // ---- scripts ---------------------------------------------------------

  #marks(): number[] {
    return [...this.#bookmarks].sort((a, b) => a - b);
  }

  #read() {
    const n = this.question.options.length;
    const steps: Step[] = [this.#say(`${sentence(this.question.question)} ${cap(count(n))} options.`)];
    for (let i = 0; i < n; i++) steps.push(this.#gapStep(), { cue: { kind: 'say', text: this.optionText(i) }, option: i });
    steps.push(this.#gapStep());
    this.#current = -1;
    this.#previous = -1;
    this.#run(steps, 'reading');
  }

  #review() {
    const marks = this.#marks();
    const steps: Step[] = [];
    this.#previous = -1;
    if (marks.length === 0) {
      steps.push(this.#say('No options were bookmarked. Say repeat to hear them again, or a number.'));
    } else {
      steps.push(this.#say(`You bookmarked ${count(marks.length)} option${marks.length === 1 ? '' : 's'}.`));
      for (const i of marks) steps.push(this.#gapStep(), { cue: { kind: 'say', text: this.optionText(i) }, option: i });
      steps.push(this.#gapStep(), this.#say(marks.length === 1 ? 'Want that one? Say yes, or a number.' : 'Which one?'));
    }
    steps.push({ cue: { kind: 'wait' } });
    this.#run(steps, 'review');
  }

  #send(answer: AskAnswer): true {
    this.#run([{ cue: { kind: 'send', answer } }]);
    return true;
  }

  #run(steps: Step[], phase?: AskPhase) {
    this.#script = steps;
    this.#cursor = 0;
    if (phase) this.#phase = phase;
  }

  /** Play these first, then carry on where the flow was (a parked wait stays last). */
  #insert(steps: Step[]): true {
    this.#script.splice(this.#cursor, 0, ...steps);
    return true;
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
