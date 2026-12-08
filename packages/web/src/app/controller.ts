/**
 * AppController — the only stateful orchestrator. Owns UI state and routes
 * user input (voice, typed text or taps) to the gateway. Framework-free:
 * React reads it via subscribe/getState, tests drive it directly.
 *
 * Input routing:
 *   agent running            -> "stop"/"cancel"/… aborts, anything else steers
 *   idle + open question     -> answer (parseAnswer: "2", "two", a label, or free text)
 *   idle                     -> prompt(text)
 *
 * Voice loop (mode === 'voice'):
 *   tap orb -> listening -> Deepgram endpointing ends the utterance (or tap again /
 *   release) -> utterance routed as above
 *   turn_end -> speak voice text (+ the question and its options), with word
 *               progress driving the karaoke view
 *   orb while speaking pauses/resumes; Skip finishes the utterance
 *   barge-in (the user always wins): while a reply plays the mic is armed; the
 *   first speech that is not the agent's own echo pauses playback and becomes a
 *   normal utterance (routed as above). Nothing real said -> playback resumes.
 *
 * Middleware (@voice-coder/middleware), deterministic and checked first:
 *   "Claude recap" / "recap" -> instant recap of the last 3 turns (Haiku text
 *   if prefetched, else built from the turns' voice replies); each further
 *   "recap" goes one turn back (next step precomputed); "done" returns.
 *   Prompts to the agent -> "Working on <gist> now." immediately, then the
 *   latest update after every 5 s of silence until the reply arrives.
 *   Middleware speech is an "announcement": spoken, interruptible, not karaoke.
 *
 * Peek shows the transcript over voice mode without touching playback.
 * Text mode never speaks (recaps appear as notes).
 */

import type { AgentGateway, ConnectionState, GatewayEvent, QuestionAnswer, SessionState } from '../gateway/types.ts';
import { splitWords, type SpeechInput, type SpeechInputEvent, type SpeechOutput } from '../speech/types.ts';
import { isLikelyEcho, recentlyPlayed } from './barge-in.ts';
import {
  conversationReducer,
  initialConversation,
  openQuestion,
  parseAnswer,
  playbackText,
  type ConversationAction,
  type ConversationState,
  type InputVia,
  type ReplyItem,
} from '../conversation/conversation.ts';
import type { Playback } from '../conversation/karaoke.ts';
import { parseCommand, ProgressLoop, RecapBook, type RecapSummarizer } from '@voice-coder/middleware';

export type Mode = 'voice' | 'text';
/** armed = open during playback, waiting for the user to barge in. */
export type MicState = 'off' | 'armed' | 'listening';
export type PeekStyle = 'pulldown' | 'sheet' | 'split';
export const PEEK_STYLES: readonly PeekStyle[] = ['pulldown', 'sheet', 'split'];
export const SPEEDS = [1, 1.25, 1.5] as const;
export type Speed = (typeof SPEEDS)[number];

export interface PlaybackState extends Playback {
  paused: boolean;
}

export interface AppState {
  mode: Mode;
  connection: ConnectionState;
  agent: SessionState;
  mic: MicState;
  /** Live transcript while listening. */
  partial: string;
  /** Transient one-line message (mic errors, "didn't catch that"). */
  notice: string | null;
  conversation: ConversationState;
  workspaceLabel: string;
  speechInputSupported: boolean;
  /** TTS progress of the reply being spoken; null when nothing has played yet. */
  playback: PlaybackState | null;
  speed: Speed;
  peek: boolean;
  peekStyle: PeekStyle;
  /** Reply whose question is waiting for an answer. */
  question: ReplyItem | null;
  /** Middleware speech playing right now (progress update, recap). */
  announcement: string | null;
  /** In recap mode: "recap" steps back, "done" returns. */
  recapMode: boolean;
}

export type VoicePhase = 'offline' | 'listening' | 'announcing' | 'paused' | 'speaking' | 'working' | 'waiting' | 'idle';

export function voicePhase(s: AppState): VoicePhase {
  if (s.connection !== 'connected') return 'offline';
  if (s.mic === 'listening') return 'listening';
  if (s.announcement) return 'announcing';
  if (s.playback && !s.playback.finished) return s.playback.paused ? 'paused' : 'speaking';
  if (s.agent === 'running') return 'working';
  if (s.question) return 'waiting';
  return 'idle';
}

export function isSpeaking(s: AppState): boolean {
  return !!s.playback && !s.playback.finished;
}

export interface AppControllerDeps {
  gateway: AgentGateway;
  speechIn: SpeechInput;
  speechOut: SpeechOutput;
  initialMode?: Mode;
  peekStyle?: PeekStyle;
  /** Keep the mic armed while replies play so the user can interrupt (default true). */
  bargeIn?: boolean;
  /** Fast-model recap text (server /api/recap). Without it recaps are deterministic only. */
  recapSummarizer?: RecapSummarizer | null;
  /** Speak "Working on…" and progress updates while the agent works (default true). */
  progressUpdates?: boolean;
  /** Silence before a progress update (default 5000 ms). */
  progressIntervalMs?: number;
  /** Progress ticker period; 0 = tests call pulse() themselves (default 500 ms). */
  tickMs?: number;
  now?: () => number;
}

const STOP_WORDS = /^(stop|cancel|abort|halt|never ?mind)[.!]?$/i;

export function isStopCommand(text: string): boolean {
  return STOP_WORDS.test(text.trim());
}

export type SubmitOutcome = 'prompted' | 'steered' | 'aborted' | 'answered' | 'command' | 'ignored';

export class AppController {
  #gw: AgentGateway;
  #in: SpeechInput;
  #out: SpeechOutput;
  #state: AppState;
  #listeners = new Set<() => void>();
  #unsubs: Array<() => void> = [];
  #speakSeq = 0;
  #bargeIn: boolean;
  /** Words of the utterance being played, for the echo guard. */
  #playedWords: string[] = [];
  /** The current listening session started as a barge-in (playback is paused under it). */
  #barged = false;
  #book: RecapBook;
  #progress: ProgressLoop;
  #now: () => number;
  #tickMs: number;
  #progressUpdates: boolean;
  #ticker: ReturnType<typeof setInterval> | null = null;
  #announceSeq = 0;
  #announcementPaused = false;
  /** turnId -> prompt, for the recap turn log. */
  #prompts = new Map<string, string>();

  constructor(deps: AppControllerDeps) {
    this.#gw = deps.gateway;
    this.#in = deps.speechIn;
    this.#out = deps.speechOut;
    this.#bargeIn = deps.bargeIn ?? true;
    this.#book = new RecapBook({ summarizer: deps.recapSummarizer ?? null });
    this.#progress = new ProgressLoop({ intervalMs: deps.progressIntervalMs ?? 5000 });
    this.#now = deps.now ?? (() => Date.now());
    this.#tickMs = deps.tickMs ?? 500;
    this.#progressUpdates = deps.progressUpdates ?? true;
    this.#state = {
      mode: deps.initialMode ?? 'voice',
      connection: this.#gw.connection,
      agent: this.#gw.sessionState,
      mic: 'off',
      partial: '',
      notice: null,
      conversation: initialConversation,
      workspaceLabel: this.#gw.workspaceLabel,
      speechInputSupported: this.#in.supported,
      playback: null,
      speed: 1,
      peek: false,
      peekStyle: deps.peekStyle ?? 'pulldown',
      question: null,
      announcement: null,
      recapMode: false,
    };
    this.#unsubs.push(
      this.#gw.subscribe((e) => this.#onGateway(e)),
      this.#in.subscribe((e) => this.#onSpeech(e)),
    );
  }

  getState = (): AppState => this.#state;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  async start(): Promise<void> {
    if (this.#tickMs > 0 && !this.#ticker) {
      this.#ticker = setInterval(() => this.pulse(), this.#tickMs);
      (this.#ticker as { unref?: () => void }).unref?.(); // Node (tests): never keeps the process alive
    }
    await this.#gw.connect();
  }

  /** One progress-loop tick: says the latest update after enough silence (voice mode only). */
  pulse(): void {
    if (this.#state.mode !== 'voice' || !this.#progressUpdates) return;
    const silent = !this.#audible() && this.#state.mic !== 'listening';
    const say = this.#progress.tick(this.#now(), silent);
    if (say) void this.#announce(say);
  }

  dispose(): void {
    if (this.#ticker) clearInterval(this.#ticker);
    this.#ticker = null;
    this.#unsubs.forEach((u) => u());
    this.#gw.dispose();
    this.#in.cancel();
    this.#out.cancel();
  }

  // ---- modes & view -----------------------------------------------------

  setMode(mode: Mode): void {
    if (mode === this.#state.mode) return;
    if (mode === 'text') {
      this.#finishPlayback();
      this.#stopAnnouncement();
    }
    this.#set({ mode, peek: false });
  }

  togglePeek(): void {
    if (this.#state.mode !== 'voice') return;
    this.#set({ peek: !this.#state.peek });
  }

  closePeek(): void {
    this.#set({ peek: false });
  }

  /** Switching style opens the peek so the change is visible (as in the design). */
  setPeekStyle(style: PeekStyle, open = true): void {
    this.#set({ peekStyle: style, ...(open ? { peek: true, mode: 'voice' as Mode } : {}) });
  }

  cycleSpeed(): void {
    const i = SPEEDS.indexOf(this.#state.speed);
    this.#set({ speed: SPEEDS[(i + 1) % SPEEDS.length]! });
  }

  // ---- playback ----------------------------------------------------------

  togglePause(): void {
    const p = this.#state.playback;
    if (!p || p.finished) return;
    if (p.paused) this.#out.resume();
    else this.#out.pause();
    this.#set({ playback: { ...p, paused: !p.paused } });
  }

  /** Finish the current utterance now (the screen keeps the full text). */
  skip(): void {
    this.#finishPlayback();
  }

  /** Legacy name kept for callers that only want silence. */
  stopSpeaking(): void {
    this.#finishPlayback();
  }

  /**
   * The orb: one big target whose meaning follows the phase.
   *   speaking/paused -> pause/resume · listening -> send · otherwise -> listen
   */
  orbTap(): void {
    switch (voicePhase(this.#state)) {
      case 'speaking':
      case 'paused':
        this.togglePause();
        return;
      case 'listening':
        this.stopListening();
        return;
      case 'announcing':
        this.startListening(); // the user wins: cut the update and listen
        return;
      case 'offline':
        return;
      default:
        this.startListening();
    }
  }

  // ---- microphone -------------------------------------------------------

  startListening(): void {
    if (this.#state.mic === 'listening') return;
    if (isSpeaking(this.#state)) this.#finishPlayback();
    this.#stopAnnouncement();
    if (this.#state.mic === 'armed') this.#in.cancel();
    this.#barged = false;
    this.#set({ mic: 'listening', partial: '', notice: null });
    this.#in.start();
  }

  stopListening(): void {
    if (this.#state.mic !== 'listening') return;
    this.#in.stop();
  }

  toggleListening(): void {
    if (this.#state.mic === 'listening') this.stopListening();
    else this.startListening();
  }

  cancelListening(): void {
    this.#in.cancel();
    this.#barged = false;
    this.#set({ mic: 'off', partial: '' });
  }

  // ---- input routing ----------------------------------------------------

  /** Routes text from any channel. Returns what happened, for UI feedback/tests. */
  submit(raw: string, via: InputVia): SubmitOutcome {
    const text = raw.trim();
    if (!text) return 'ignored';
    // Built-in commands first: answered on the client, never sent to the agent.
    const cmd = parseCommand(text);
    if (cmd?.kind === 'recap') return this.#recap();
    if (this.#book.inRecap) {
      if (cmd?.kind === 'done') {
        this.#book.end();
        this.#set({ recapMode: false });
        void this.#announce('Okay, back to now.');
        return 'command';
      }
      if (cmd?.kind === 'rewind') {
        void this.#announce("Rewind isn't built yet. Say recap to keep going back, or done.");
        return 'command';
      }
      this.#book.end(); // anything else leaves recap mode and is routed normally
      this.#set({ recapMode: false });
    }
    if (this.#state.connection !== 'connected') {
      this.#set({ notice: 'Not connected to the agent.' });
      return 'ignored';
    }
    if (this.#gw.sessionState === 'running') {
      if (isStopCommand(text)) return this.abort() ? 'aborted' : 'ignored';
      return this.#gw.steer(text) ? 'steered' : 'ignored';
    }
    const q = this.#state.question;
    if (q?.question) return this.answer(parseAnswer(text, q.question), via);

    this.#dispatch({ type: 'local_user', text, via });
    this.#set({ notice: null });
    const working = this.#progress.onPrompt(text, this.#now());
    this.#gw.prompt(text).catch((err: unknown) => this.#fail(err));
    if (this.#progressUpdates) void this.#announce(working);
    return 'prompted';
  }

  #recap(): SubmitOutcome {
    const r = this.#book.inRecap ? this.#book.step() : this.#book.start();
    this.#dispatch({ type: 'local_note', label: 'Recap', text: r.text });
    this.#set({ recapMode: true, notice: null });
    void this.#announce(r.text);
    return 'command';
  }

  /** Answer the open question (tap on an option card, or routed from submit). */
  answer(answer: QuestionAnswer, via: InputVia): SubmitOutcome {
    const q = this.#state.question;
    if (!q || this.#gw.sessionState === 'running') return 'ignored';
    this.#finishPlayback();
    this.#dispatch({ type: 'local_answer', turnId: q.turnId, answer, via });
    this.#set({ notice: null });
    const label = answer.kind === 'option' ? (q.question?.options[answer.index]?.label ?? 'that') : answer.text;
    const working = this.#progress.onPrompt(label, this.#now());
    this.#gw.answer(q.turnId, answer).catch((err: unknown) => this.#fail(err));
    if (this.#progressUpdates) void this.#announce(working);
    return 'answered';
  }

  abort(): boolean {
    return this.#gw.abort();
  }

  // ---- event handling ---------------------------------------------------

  #onGateway(e: GatewayEvent) {
    if (e.type === 'connection') {
      this.#set({ connection: e.state, workspaceLabel: this.#gw.workspaceLabel, agent: this.#gw.sessionState });
      return;
    }
    if (e.type === 'turn_start') {
      this.#finishPlayback();
      this.#prompts.set(e.turnId, e.prompt);
    }
    if (e.type === 'turn_end') {
      this.#stopAnnouncement(); // the reply takes over from progress updates
      const r = e.result;
      this.#book.record({ turnId: r.turnId, prompt: this.#prompts.get(r.turnId) ?? '', voice: r.response.voice, status: r.status });
      this.#prompts.delete(r.turnId);
    }
    this.#progress.onEvent(e);
    this.#dispatch(e);
    this.#set({ agent: this.#gw.sessionState });
    if (e.type === 'turn_end' && this.#state.mode === 'voice' && this.#state.mic !== 'listening') {
      const reply = this.#state.conversation.items.at(-1);
      if (reply?.kind === 'reply') void this.#speak(reply);
    }
  }

  #onSpeech(e: SpeechInputEvent) {
    const mic = this.#state.mic;
    switch (e.type) {
      case 'partial':
        if (mic === 'armed') {
          if (this.#isEcho(e.text)) return;
          this.#bargeInNow(e.text);
          return;
        }
        this.#set({ partial: e.text });
        return;
      case 'error':
        this.#barged = false;
        this.#set({ mic: 'off', partial: '', notice: e.message });
        return;
      case 'done': {
        if (mic === 'armed') {
          // An utterance ended without real speech (echo / noise): stay armed while the reply plays.
          this.#set({ mic: 'off', partial: '' });
          if (this.#audible() && !this.#state.playback?.paused && !this.#announcementPaused) this.#arm();
          return;
        }
        const barged = this.#barged;
        this.#barged = false;
        this.#set({ mic: 'off', partial: '' });
        const text = e.text.trim();
        if (!text || (barged && this.#isEcho(text))) {
          if (barged && this.#announcementPaused) {
            this.#announcementPaused = false; // false alarm: carry on
            this.#out.resume();
            this.#arm();
          } else if (barged && this.#state.playback?.paused) this.togglePause();
          else if (!barged) this.#set({ notice: "Didn't catch that." });
          return;
        }
        if (barged) {
          this.#finishPlayback();
          this.#stopAnnouncement();
          // "stop" over a reply means stop talking (and stop work, if any) — never a prompt.
          if (isStopCommand(text)) {
            if (this.#gw.sessionState === 'running') this.abort();
            return;
          }
        }
        this.submit(text, 'voice');
      }
    }
  }

  /** Mic open during playback, waiting for the user. */
  #arm() {
    if (!this.#bargeIn || this.#state.mode !== 'voice' || this.#state.mic !== 'off' || !this.#in.supported) return;
    this.#barged = false;
    this.#set({ mic: 'armed', partial: '' });
    this.#in.start();
  }

  #disarm() {
    if (this.#state.mic !== 'armed') return;
    this.#in.cancel();
    this.#set({ mic: 'off', partial: '' });
  }

  /** The user started talking over the reply: pause it and listen to them. */
  #bargeInNow(text: string) {
    const p = this.#state.playback;
    if (p && !p.finished && !p.paused) {
      this.#out.pause();
      this.#set({ playback: { ...p, paused: true } });
    } else if (this.#state.announcement && !this.#announcementPaused) {
      this.#out.pause();
      this.#announcementPaused = true;
    }
    this.#barged = true;
    this.#set({ mic: 'listening', partial: text, notice: null });
  }

  #isEcho(text: string): boolean {
    // Commands and short option answers always count as the user, even if the agent just said those words.
    if (isStopCommand(text)) return false;
    const reply = this.#playingReply();
    if (reply?.question && text.trim().split(/\s+/).length <= 4 && parseAnswer(text, reply.question).kind === 'option') return false;
    const p = this.#state.playback;
    // Announcements report no word progress: treat all of their words as possibly heard.
    const spoken = this.#state.announcement ? this.#playedWords.length : (p?.spoken ?? -1);
    return isLikelyEcho(text, recentlyPlayed(this.#playedWords, spoken));
  }

  /** Something the app is saying right now (reply or announcement). */
  #audible(): boolean {
    return isSpeaking(this.#state) || !!this.#state.announcement;
  }

  /**
   * Middleware speech: progress updates, recaps, acknowledgements. Voice mode
   * only. Replaces any earlier announcement and the reply's playback (the user
   * asked for it, or nothing was playing). Barge-in applies as for replies.
   */
  async #announce(text: string) {
    if (this.#state.mode !== 'voice' || !this.#out.supported || !text.trim()) return;
    this.#finishPlayback();
    this.#stopAnnouncement();
    const seq = ++this.#announceSeq;
    this.#announcementPaused = false;
    this.#playedWords = splitWords(text);
    this.#set({ announcement: text });
    if (this.#state.mic === 'off') this.#arm();
    await this.#out.speak(text, { rate: this.#state.speed });
    if (seq !== this.#announceSeq) return;
    this.#announcementPaused = false;
    this.#set({ announcement: null });
    if (!isSpeaking(this.#state)) this.#disarm();
  }

  #stopAnnouncement() {
    if (!this.#state.announcement) return;
    this.#announceSeq++;
    this.#announcementPaused = false;
    this.#out.cancel();
    this.#set({ announcement: null });
    if (!isSpeaking(this.#state)) this.#disarm();
  }

  #playingReply(): ReplyItem | null {
    const id = this.#state.playback?.replyId;
    const it = id ? this.#state.conversation.items.find((i) => i.id === id) : undefined;
    return it?.kind === 'reply' ? it : null;
  }

  async #speak(reply: ReplyItem) {
    const text = playbackText(reply);
    if (!this.#out.supported || !text.trim()) return;
    const seq = ++this.#speakSeq;
    this.#playedWords = splitWords(text);
    this.#set({ playback: { replyId: reply.id, spoken: -1, finished: false, paused: false } });
    this.#arm();
    await this.#out.speak(text, {
      rate: this.#state.speed,
      onWord: (i) => {
        const p = this.#state.playback;
        if (seq !== this.#speakSeq || !p) return;
        this.#set({ playback: { ...p, spoken: i } });
      },
    });
    if (seq === this.#speakSeq) this.#endPlayback();
  }

  #finishPlayback() {
    const p = this.#state.playback;
    if (!p || p.finished) return;
    this.#speakSeq++;
    this.#out.cancel();
    this.#endPlayback();
  }

  #endPlayback() {
    const p = this.#state.playback;
    if (p && !p.finished) this.#set({ playback: { ...p, finished: true, paused: false } });
    this.#disarm();
  }

  #fail(err: unknown) {
    this.#dispatch({ type: 'local_error', message: err instanceof Error ? err.message : String(err) });
  }

  #dispatch(action: ConversationAction) {
    const conversation = conversationReducer(this.#state.conversation, action);
    this.#set({ conversation, question: openQuestion(conversation) });
  }

  #set(patch: Partial<AppState>) {
    this.#state = { ...this.#state, ...patch };
    for (const l of [...this.#listeners]) l();
  }
}
