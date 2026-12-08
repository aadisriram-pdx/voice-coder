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
 * Peek shows the transcript over voice mode without touching playback.
 * Text mode never speaks.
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
}

export type VoicePhase = 'offline' | 'listening' | 'paused' | 'speaking' | 'working' | 'waiting' | 'idle';

export function voicePhase(s: AppState): VoicePhase {
  if (s.connection !== 'connected') return 'offline';
  if (s.mic === 'listening') return 'listening';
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
}

const STOP_WORDS = /^(stop|cancel|abort|halt|never ?mind)[.!]?$/i;

export function isStopCommand(text: string): boolean {
  return STOP_WORDS.test(text.trim());
}

export type SubmitOutcome = 'prompted' | 'steered' | 'aborted' | 'answered' | 'ignored';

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

  constructor(deps: AppControllerDeps) {
    this.#gw = deps.gateway;
    this.#in = deps.speechIn;
    this.#out = deps.speechOut;
    this.#bargeIn = deps.bargeIn ?? true;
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
    await this.#gw.connect();
  }

  dispose(): void {
    this.#unsubs.forEach((u) => u());
    this.#gw.dispose();
    this.#in.cancel();
    this.#out.cancel();
  }

  // ---- modes & view -----------------------------------------------------

  setMode(mode: Mode): void {
    if (mode === this.#state.mode) return;
    if (mode === 'text') this.#finishPlayback();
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
    this.#gw.prompt(text).catch((err: unknown) => this.#fail(err));
    return 'prompted';
  }

  /** Answer the open question (tap on an option card, or routed from submit). */
  answer(answer: QuestionAnswer, via: InputVia): SubmitOutcome {
    const q = this.#state.question;
    if (!q || this.#gw.sessionState === 'running') return 'ignored';
    this.#finishPlayback();
    this.#dispatch({ type: 'local_answer', turnId: q.turnId, answer, via });
    this.#set({ notice: null });
    this.#gw.answer(q.turnId, answer).catch((err: unknown) => this.#fail(err));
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
    if (e.type === 'turn_start') this.#finishPlayback();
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
          if (isSpeaking(this.#state) && !this.#state.playback?.paused) this.#arm();
          return;
        }
        const barged = this.#barged;
        this.#barged = false;
        this.#set({ mic: 'off', partial: '' });
        const text = e.text.trim();
        if (!text || (barged && this.#isEcho(text))) {
          if (barged && this.#state.playback?.paused) this.togglePause(); // false alarm: carry on
          else if (!barged) this.#set({ notice: "Didn't catch that." });
          return;
        }
        if (barged) {
          this.#finishPlayback();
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
    return isLikelyEcho(text, recentlyPlayed(this.#playedWords, p?.spoken ?? -1));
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
