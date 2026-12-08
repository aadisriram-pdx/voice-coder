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
 *   "Claude recap" / "recap" -> instant recap of the last 3 turns (model text
 *   if prefetched, else built from the turns' voice replies); each further
 *   "recap" goes one turn back (next step precomputed); "done" returns.
 *   Prompts to the agent -> a short "starting on it" sentence at once (model-
 *   written via ackWriter within 3 s, else built in), then after every 5 s
 *   of silence an update on what was found, decided or done (model-written
 *   via progressWriter when ready, else the agent's own note or a summary of
 *   its steps) until the reply arrives.
 *   Middleware speech is an "announcement": spoken, interruptible, not karaoke.
 *   "rewind" in recap mode (or the Rewind button): files and the agent's
 *   memory go back to right after the turn being heard about (past the first
 *   turn: the very beginning). Work still running: a second "rewind" stops it
 *   first. Every device on the session hears "Rewound …".
 *
 * Ask flow (voice mode, reply with a question): after the reply's voice text
 *   the middleware AskFlow reads the question, then each option with a 2 s
 *   gap (mic open) between them. "bookmark" stars the option being read or
 *   just read and moves on; "pick" chooses it, sends the answer and ends the
 *   flow. After the last option the bookmarks are recapped ("You bookmarked
 *   two options." + each one) and the user picks. While options are read,
 *   anything that isn't a flow word is treated like echo: playback resumes.
 *   Taps still answer at once; text mode uses the question card only.
 *
 * Open mic (micMode 'open', the product default): the first orb tap starts a
 *   conversation and the mic then stays on until the user ends it (orb tap
 *   while not mid-sentence, or "stop listening"). Nothing audible -> the
 *   stream just listens (utterances prompt / steer / answer); something
 *   audible or the ask flow running -> the same stream is "armed" (barge-in
 *   with the echo guard). Each utterance end reopens the mic. Orb tap
 *   mid-sentence sends now. micMode 'ptt' keeps the old tap-per-utterance mic.
 *
 * Stash (@voice-coder/middleware shelf): "<thought>, stash this" / "… send to
 *   stash" saves the thought on this device and says "Stashed." — never sent to the agent, never in the
 *   transcript, works mid-turn. Said over a reply, the reply resumes and
 *   "Stashed." follows it. "read my stash" / "clear my stash".
 *
 * Peek shows the transcript over voice mode without touching playback.
 * Text mode never speaks (recaps appear as notes).
 */

import { UnknownTurnError, type AgentGateway, type ConnectionState, type GatewayEvent, type QuestionAnswer, type SessionState } from '../gateway/types.ts';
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
import {
  AskFlow,
  DEFAULT_GAP_MS,
  isAskControl,
  parseCommand,
  ProgressLoop,
  RecapBook,
  gist,
  parseShelfCommand,
  shelve,
  spokenShelf,
  type AskSnapshot,
  type ProgressWriter,
  type RecapResult,
  type RecapSummarizer,
  type ShelfCommand,
  type ShelfItem,
} from '@voice-coder/middleware';

/** Where the shelf lives (browser: localStorage). Must never throw. */
export interface ShelfStore {
  load(): ShelfItem[];
  save(items: ShelfItem[]): void;
}

export type Mode = 'voice' | 'text';
/** armed = open during playback, waiting for the user to barge in. */
export type MicState = 'off' | 'armed' | 'listening';
/** open = the mic stays on for the whole conversation; ptt = one utterance per tap. */
export type MicMode = 'open' | 'ptt';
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
  /** Voice ask flow for the open question (reading, bookmarks, choice). */
  ask: (AskSnapshot & { replyId: string }) | null;
  micMode: MicMode;
  /** Open-mic conversation running: the mic stays on until the user ends it. */
  openMic: boolean;
  /** Mute: the mic is off (no listening, no barge-in) until unmuted; the conversation and replies carry on. */
  muted: boolean;
  /** This device's shelf, oldest first. */
  shelf: ShelfItem[];
}

export type VoicePhase = 'offline' | 'listening' | 'announcing' | 'paused' | 'speaking' | 'working' | 'waiting' | 'idle';

/** The user is talking right now (in open mic, an open stream alone isn't talking). */
export function isUserTalking(s: AppState): boolean {
  return s.mic === 'listening' && (!s.openMic || s.partial !== '');
}

export function voicePhase(s: AppState): VoicePhase {
  if (s.connection !== 'connected') return 'offline';
  if (isUserTalking(s)) return 'listening';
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
  /** Speak the "starting on it" acknowledgement and progress updates while the agent works (default true). */
  progressUpdates?: boolean;
  /** Silence before a progress update (default 5000 ms). */
  progressIntervalMs?: number;
  /** Progress ticker period; 0 = tests call pulse() themselves (default 500 ms). */
  tickMs?: number;
  now?: () => number;
  /** Silence before each option and after the last, while the ask flow reads (default 2000 ms). */
  askGapMs?: number;
  /** 'open': mic stays on for the conversation; 'ptt': one utterance per tap (default). */
  micMode?: MicMode;
  /** Persists the shelf on this device (default: memory only). */
  shelfStore?: ShelfStore;
  /** Writes spoken progress updates from the agent's recent steps (server /api/progress). Without it the built-in summary is said. */
  progressWriter?: ProgressWriter | null;
  /** Writes the instant "starting on it" sentence (server /api/ack). Without it the built-in one is said. */
  ackWriter?: ((prompt: string) => Promise<string>) | null;
}

/** How long a prompt's acknowledgement waits for the model's sentence before the built-in one. */
export const ACK_WAIT_MS = 3000; // client model (Sonnet 5.5, medium); else the built-in sentence

/** How long a recap waits for a summary that is being written before using the built-in one. */
export const RECAP_WAIT_MS = 6000;

/** Starting to talk this soon after an option begins means the previous one (reaction time). */
export const ASK_REACTION_MS = 1500;

const STOP_WORDS = /^(stop|cancel|abort|halt|never ?mind)[.!]?$/i;
const MIC_OFF = /^(?:ok(?:ay)?[, ]+)?(?:stop listening|mic off|end (?:the )?conversation|that'?s all(?: for now)?|goodbye|bye)[.!]?$/i;
/** Said to pause for a bit: the mic goes off until the Mute button (or the orb) is tapped. */
const MUTE = /^(?:ok(?:ay)?[, ]+)?(?:mute(?: (?:the |my )?mic(?:rophone)?)?|pause (?:the |my )?mic(?:rophone)?)[.!]?$/i;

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
  #ask: { flow: AskFlow; replyId: string } | null = null;
  #askGapMs: number;
  /** Bumped to stop the running ask driver. */
  #askSeq = 0;
  /** Seq of the driver currently playing cues, if any. */
  #askDriver: number | null = null;
  /** Option that was current when the user started talking. */
  #askAt: number | null = null;
  /** When the option being read started playing. */
  #askOptionStartedAt: number | null = null;
  #recapSeq = 0;
  /** "rewind" said once while work runs: the next one stops it and rewinds. */
  #rewindConfirm = false;
  /** Rewind waiting for the stopped turn to end. */
  #pendingRewind: string | null | undefined = undefined;
  #ackWriter: ((prompt: string) => Promise<string>) | null;
  /** Bumped when an acknowledgement is no longer wanted (reply arrived, newer prompt). */
  #ackSeq = 0;
  /** Last text heard while armed that wasn't the user (echo): the stream must restart before it listens. */
  #armedText = '';
  #micErrors = 0;
  #shelfStore: ShelfStore | null;
  /** Said once the current reply finishes (e.g. "Shelved." for a thought shelved over it). */
  #pendingAck: string | null = null;

  constructor(deps: AppControllerDeps) {
    this.#gw = deps.gateway;
    this.#in = deps.speechIn;
    this.#out = deps.speechOut;
    this.#bargeIn = deps.bargeIn ?? true;
    this.#book = new RecapBook({ summarizer: deps.recapSummarizer ?? null });
    this.#progress = new ProgressLoop({ intervalMs: deps.progressIntervalMs ?? 5000, writer: deps.progressWriter ?? null });
    this.#now = deps.now ?? (() => Date.now());
    this.#tickMs = deps.tickMs ?? 500;
    this.#progressUpdates = deps.progressUpdates ?? true;
    this.#askGapMs = deps.askGapMs ?? DEFAULT_GAP_MS;
    this.#shelfStore = deps.shelfStore ?? null;
    this.#ackWriter = deps.ackWriter ?? null;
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
      ask: null,
      micMode: deps.micMode ?? 'ptt',
      openMic: false,
      muted: false,
      shelf: this.#shelfStore?.load() ?? [],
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
    const silent = !this.#audible() && !isUserTalking(this.#state);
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
      this.endOpenMic();
      this.#askEnd();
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
    const reply = this.#playingReply();
    this.#finishPlayback();
    if (reply) this.#askBegin(reply);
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
    if (this.#state.muted) return this.setMuted(false);
    if (this.#state.micMode === 'open' && this.#state.connection === 'connected') {
      if (!this.#state.openMic) return this.startOpenMic();
      if (isUserTalking(this.#state) && !this.#barged) return this.stopListening(); // send now
      return this.endOpenMic();
    }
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

  /**
   * Mute: stop prompting for a bit. The mic closes (no listening, no barge-in)
   * and stays closed while replies and the agent carry on; unmuting picks up
   * where the conversation was (open mic resumes listening).
   */
  setMuted(muted: boolean): void {
    if (muted === this.#state.muted) return;
    if (muted) {
      if (this.#state.mic !== 'off') {
        this.#in.cancel();
        this.#barged = false;
        this.#armedText = '';
      }
      this.#set({ muted: true, mic: 'off', partial: '', notice: null });
      return;
    }
    this.#set({ muted: false });
    if (this.#state.openMic) this.#ensureMic();
    else if (this.#wantsMic()) this.#arm();
  }

  toggleMute(): void {
    this.setMuted(!this.#state.muted);
  }

  /** Open mic: start the conversation; the mic stays on until endOpenMic(). */
  startOpenMic(): void {
    if (this.#state.mode !== 'voice' || !this.#in.supported) return;
    this.#micErrors = 0;
    this.#set({ openMic: true, notice: null });
    this.#ensureMic();
  }

  /** Open mic: the user ended the conversation. */
  endOpenMic(): void {
    if (!this.#state.openMic) return;
    this.#set({ openMic: false });
    if (this.#state.mic !== 'off') {
      this.#in.cancel();
      this.#barged = false;
      this.#armedText = '';
      this.#set({ mic: 'off', partial: '' });
    }
    if (this.#state.playback?.paused) this.togglePause();
    if (this.#announcementPaused) {
      this.#announcementPaused = false;
      this.#out.resume();
    }
    if (this.#wantsMic()) this.#arm(); // barge-in still works while something plays
  }

  /** Open mic: keep a stream running — armed while something plays or the ask flow runs, else listening. */
  #ensureMic() {
    if (this.#state.muted || !this.#state.openMic || this.#state.mode !== 'voice' || !this.#in.supported) return;
    const mic = this.#state.mic;
    if (mic === 'off') {
      if (this.#wantsMic()) return this.#arm();
      this.#barged = false;
      this.#armedText = '';
      this.#set({ mic: 'listening', partial: '' });
      this.#in.start();
    } else if (mic === 'listening' && this.#wantsMic()) this.#arm();
    else if (mic === 'armed' && !this.#wantsMic()) this.#disarm();
  }

  startListening(): void {
    if (this.#state.muted || this.#state.mic === 'listening') return;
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
    if (this.#state.openMic && MIC_OFF.test(text)) {
      this.endOpenMic();
      return 'command';
    }
    if (via === 'voice' && MUTE.test(text)) {
      this.setMuted(true);
      return 'command';
    }
    // Shelf before anything else: a thought for later must never steer the agent.
    const shelfCmd = parseShelfCommand(text);
    if (shelfCmd) return this.#shelf(shelfCmd);
    // Built-in commands first: answered on the client, never sent to the agent.
    const cmd = parseCommand(text);
    if (cmd?.kind !== 'rewind') this.#rewindConfirm = false;
    if (cmd?.kind === 'recap') return this.#recap();
    if (cmd?.kind === 'rewind') return this.rewind();
    if (this.#book.inRecap) {
      if (cmd?.kind === 'done') {
        this.#book.end();
        this.#recapSeq++;
        this.#set({ recapMode: false });
        void this.#announce('Okay, back to now.').then((ok) => ok && this.#askKick());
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
    if (this.#ask && this.#state.question?.id === this.#ask.replyId) {
      const at = this.#askAt ?? undefined;
      this.#askAt = null;
      if (isStopCommand(text)) this.#ask.flow.halt();
      else this.#ask.flow.hear(text, at);
      this.#askRestart();
      return 'command';
    }
    const q = this.#state.question;
    if (q?.question) return this.answer(parseAnswer(text, q.question), via);

    this.#dispatch({ type: 'local_user', text, via });
    this.#set({ notice: null });
    const fallback = this.#progress.onPrompt(text, this.#now());
    this.#gw.prompt(text).catch((err: unknown) => this.#fail(err));
    if (this.#progressUpdates) this.#acknowledge(text, fallback);
    return 'prompted';
  }

  /**
   * "rewind" (or the Rewind button) in recap mode: back to right after the
   * turn being heard about (or the start). Running work is stopped first,
   * after a second "rewind" to confirm.
   */
  rewind(): SubmitOutcome {
    const target = this.#book.inRecap ? this.#book.rewindTarget : null;
    if (!target) {
      this.#say('To rewind, say recap, then recap again until you hear the turn you want, then say rewind.');
      return 'command';
    }
    if (this.#gw.sessionState === 'running') {
      if (!this.#rewindConfirm) {
        this.#rewindConfirm = true;
        this.#say('Work is still running. Say rewind again to stop it and rewind.');
        return 'command';
      }
      this.#rewindConfirm = false;
      this.#pendingRewind = target.turnId; // after the stopped turn ends
      this.abort();
      return 'command';
    }
    this.#rewindConfirm = false;
    this.#startRewind(target.turnId);
    return 'command';
  }

  #startRewind(turnId: string | null) {
    this.#say('Rewinding.');
    this.#gw.rewind(turnId).catch((err: unknown) => {
      this.#say(err instanceof UnknownTurnError ? "I couldn't rewind: I no longer have that point saved." : "I couldn't rewind. Nothing was changed.");
    });
  }

  /** Middleware speech in voice mode (shown as the announcement line), a notice in text mode. */
  #say(text: string) {
    if (this.#state.mode === 'voice' && this.#out.supported) void this.#announce(text);
    else this.#set({ notice: text });
  }

  #onRewound(turnId: string | null) {
    const kept = turnId ? this.#book.turns.find((t) => t.turnId === turnId) : null;
    this.#book.truncateAfter(turnId);
    this.#recapSeq++;
    this.#askEnd();
    this.#finishPlayback();
    const text = kept ? `Rewound. We're back to right after: ${gist(kept.prompt)}. What next?` : 'Rewound to the very beginning. What next?';
    this.#dispatch({ type: 'local_note', label: 'Rewound', text });
    this.#set({ recapMode: false });
    this.#say(text);
  }

  #shelf(cmd: ShelfCommand): SubmitOutcome {
    let say: string;
    if (cmd.kind === 'shelve') {
      if (!cmd.text) say = 'Say the thought first, then stash this.';
      else {
        this.#addToShelf(cmd.text);
        say = 'Stashed.';
      }
    } else if (cmd.kind === 'clear') {
      this.#saveShelf([]);
      say = 'Stash cleared.';
    } else say = spokenShelf(this.#state.shelf);
    this.#set({ notice: say });
    // An interrupted ask flow carries on after the acknowledgement.
    void this.#announce(say).then((ok) => ok && this.#askKick());
    return 'command';
  }

  /** Removes one shelf item (tap). */
  removeFromShelf(at: number): void {
    this.#saveShelf(this.#state.shelf.filter((i) => i.at !== at));
  }

  #addToShelf(text: string) {
    const c = this.#state.conversation;
    const turnId = c.activeTurnId ?? c.lastResult?.turnId ?? null;
    const last = this.#state.shelf.at(-1)?.at ?? 0;
    this.#saveShelf(shelve(this.#state.shelf, { text, at: Math.max(this.#now(), last + 1), turnId }));
  }

  #saveShelf(items: ShelfItem[]) {
    this.#set({ shelf: items });
    try {
      this.#shelfStore?.save(items);
    } catch {
      /* storage unavailable: the shelf still works for this visit */
    }
  }

  #recap(): SubmitOutcome {
    const kind = this.#book.inRecap ? 'step' : 'start';
    const seq = ++this.#recapSeq;
    this.#set({ recapMode: true, notice: null });
    const say = (r: RecapResult) => {
      if (seq !== this.#recapSeq || !this.#book.inRecap) return; // superseded, or "done" meanwhile
      this.#dispatch({ type: 'local_note', label: 'Recap', text: r.text });
      void this.#announce(r.text);
    };
    if (!this.#book.pending(kind)) {
      say(kind === 'step' ? this.#book.step() : this.#book.start());
      return 'command';
    }
    // The summary is being written right now: a short wait beats a list of turns.
    void this.#announce('One moment.');
    void (kind === 'step' ? this.#book.stepWhenReady(RECAP_WAIT_MS) : this.#book.startWhenReady(RECAP_WAIT_MS)).then(say);
    return 'command';
  }

  /** Answer the open question (tap on an option card, or routed from submit). */
  answer(answer: QuestionAnswer, via: InputVia): SubmitOutcome {
    const q = this.#state.question;
    if (!q || this.#gw.sessionState === 'running') return 'ignored';
    this.#askEnd();
    this.#finishPlayback();
    this.#dispatch({ type: 'local_answer', turnId: q.turnId, answer, via });
    this.#set({ notice: null });
    const label = answer.kind === 'option' ? (q.question?.options[answer.index]?.label ?? 'that') : answer.text;
    this.#progress.onPrompt(label, this.#now());
    this.#gw.answer(q.turnId, answer).catch((err: unknown) => this.#fail(err));
    if (this.#progressUpdates) {
      this.#ackSeq++;
      void this.#announce(answer.kind === 'option' ? `Okay, going with ${label.replace(/[.!?]+$/, '')}.` : 'Okay, going with that.');
    }
    return 'answered';
  }

  /**
   * The instant "starting on it" sentence: the model's (ackWriter) if it
   * arrives within ACK_WAIT_MS, else the built-in one. Dropped if the reply
   * (or another prompt) got there first, or the user is talking.
   */
  #acknowledge(prompt: string, fallback: string) {
    const seq = ++this.#ackSeq;
    if (!this.#ackWriter) {
      void this.#announce(fallback);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), ACK_WAIT_MS)));
    void Promise.race([this.#ackWriter(prompt).catch(() => null), late]).then((text) => {
      clearTimeout(timer);
      if (seq !== this.#ackSeq || isUserTalking(this.#state) || this.#audible()) return;
      void this.#announce(text?.trim() || fallback);
    });
  }

  abort(): boolean {
    return this.#gw.abort();
  }

  /** Tap the star on an option while the ask flow runs. */
  toggleBookmark(index: number): void {
    if (!this.#ask) return;
    this.#ask.flow.toggleBookmark(index);
    this.#askPublish();
  }

  // ---- ask flow ---------------------------------------------------------

  #askBegin(reply: ReplyItem) {
    if (this.#state.mode !== 'voice' || !this.#out.supported || !reply.question) return;
    if (this.#state.question?.id !== reply.id || this.#ask?.replyId === reply.id) return;
    this.#ask = { flow: new AskFlow(reply.question, { gapMs: this.#askGapMs }), replyId: reply.id };
    this.#askAt = null;
    this.#askPublish();
    this.#askRestart();
  }

  #askEnd() {
    if (!this.#ask) return;
    this.#ask = null;
    this.#askSeq++;
    this.#askDriver = null;
    this.#askAt = null;
    this.#stopAnnouncement();
    this.#set({ ask: null });
    if (!this.#wantsMic()) this.#disarm();
  }

  #askPublish() {
    this.#set({ ask: this.#ask ? { ...this.#ask.flow.snapshot(), replyId: this.#ask.replyId } : null });
  }

  /** Start a fresh driver from the flow's current position. */
  #askRestart() {
    this.#askSeq++;
    this.#askDriver = null;
    void this.#askDrive();
  }

  /** Resume if nothing is driving (after a false alarm, a recap, a missed utterance). */
  #askKick() {
    if (this.#ask && this.#askDriver === null && this.#ask.flow.phase !== 'done') void this.#askDrive();
  }

  /** Plays the flow's cues until it waits for the user, the user talks, or something else takes over. */
  async #askDrive() {
    const seq = this.#askSeq;
    this.#askDriver = seq;
    const live = () => seq === this.#askSeq && !!this.#ask;
    try {
      while (live()) {
        if (isUserTalking(this.#state)) return; // the user is talking: their utterance restarts us
        const before = this.#ask!.flow.snapshot().current;
        const cue = this.#ask!.flow.next();
        if (this.#ask!.flow.snapshot().current !== before) this.#askOptionStartedAt = this.#now();
        this.#askPublish();
        if (cue.kind === 'wait') {
          this.#arm();
          return;
        }
        if (cue.kind === 'send') {
          this.answer(cue.answer, 'voice');
          return;
        }
        if (cue.kind === 'say') {
          if (!(await this.#announce(cue.text))) return; // cut off (barge-in, tap, recap)
        } else {
          this.#arm();
          await new Promise((r) => setTimeout(r, cue.ms));
        }
      }
    } finally {
      if (this.#askDriver === seq) this.#askDriver = null;
    }
  }

  /** While the flow reads aloud, only its own words count: anything else (echo, chatter) is a false alarm. */
  #askNoise(text: string): boolean {
    if (!this.#ask || this.#ask.flow.phase === 'choosing' || this.#ask.flow.phase === 'done') return false;
    return !isAskControl(text) && !isStopCommand(text) && !parseCommand(text);
  }

  /** The mic should stay open: something is playing, or the ask flow is listening for the user. */
  #wantsMic(): boolean {
    return this.#audible() || (!!this.#ask && this.#ask.flow.phase !== 'done');
  }

  // ---- event handling ---------------------------------------------------

  #onGateway(e: GatewayEvent) {
    if (e.type === 'connection') {
      this.#set({ connection: e.state, workspaceLabel: this.#gw.workspaceLabel, agent: this.#gw.sessionState });
      return;
    }
    if (e.type === 'rewound') {
      this.#dispatch(e);
      this.#onRewound(e.turnId);
      return;
    }
    if (e.type === 'turn_start') {
      this.#book.live = true;
      this.#askEnd();
      this.#finishPlayback();
      this.#prompts.set(e.turnId, e.prompt);
    }
    if (e.type === 'turn_end') {
      this.#ackSeq++; // a late acknowledgement must not talk over the reply
      this.#stopAnnouncement(); // the reply takes over from progress updates
      const r = e.result;
      this.#book.live = false;
      this.#book.record({ turnId: r.turnId, prompt: this.#prompts.get(r.turnId) ?? '', voice: r.response.voice, status: r.status });
      this.#prompts.delete(r.turnId);
    }
    this.#progress.onEvent(e);
    this.#dispatch(e);
    this.#set({ agent: this.#gw.sessionState });
    if (e.type === 'turn_end' && this.#pendingRewind !== undefined) {
      // The user asked to stop and rewind: skip the "stopped" reply and rewind now.
      const target = this.#pendingRewind;
      this.#pendingRewind = undefined;
      this.#startRewind(target);
      return;
    }
    if (e.type === 'turn_end' && this.#state.mode === 'voice' && !isUserTalking(this.#state)) {
      const reply = this.#state.conversation.items.at(-1);
      if (reply?.kind === 'reply') void this.#speak(reply);
    }
  }

  #onSpeech(e: SpeechInputEvent) {
    this.#handleSpeech(e);
    if (e.type !== 'partial') queueMicrotask(() => this.#ensureMic()); // open mic: reopen after every utterance
  }

  #handleSpeech(e: SpeechInputEvent) {
    const mic = this.#state.mic;
    switch (e.type) {
      case 'partial':
        if (mic === 'armed') {
          if (this.#isEcho(e.text)) {
            this.#armedText = e.text;
            return;
          }
          this.#bargeInNow(e.text);
          return;
        }
        this.#set({ partial: e.text });
        return;
      case 'error':
        this.#barged = false;
        this.#armedText = '';
        this.#set({ mic: 'off', partial: '', notice: e.message });
        // Open mic retries a dropped stream a couple of times, then gives up (the user taps to restart).
        if (this.#state.openMic && ++this.#micErrors > 2) this.#set({ openMic: false });
        return;
      case 'done': {
        if (mic === 'armed') {
          // An utterance ended without real speech (echo / noise): stay armed while the reply plays.
          this.#armedText = '';
          this.#set({ mic: 'off', partial: '' });
          if (this.#wantsMic() && !this.#state.playback?.paused && !this.#announcementPaused) this.#arm();
          return;
        }
        const barged = this.#barged;
        this.#barged = false;
        this.#micErrors = 0;
        this.#set({ mic: 'off', partial: '' });
        const text = e.text.trim();
        if (!text || (barged && (this.#isEcho(text) || this.#askNoise(text)))) {
          this.#askAt = null;
          if (barged && this.#announcementPaused) {
            this.#announcementPaused = false; // false alarm: carry on
            this.#out.resume();
            this.#arm();
          } else if (barged && this.#state.playback?.paused) this.togglePause();
          else if (!barged && !this.#state.openMic) this.#set({ notice: "Didn't catch that." });
          this.#askKick();
          return;
        }
        if (barged) {
          // A thought shelved over a reply: keep it, let the reply carry on, say "Shelved." after it.
          const sh = parseShelfCommand(text);
          if (sh?.kind === 'shelve' && sh.text && this.#state.playback?.paused) {
            this.#addToShelf(sh.text);
            this.#pendingAck = 'Stashed.';
            this.#set({ notice: 'Stashed.' });
            this.togglePause();
            this.#arm();
            return;
          }
          this.#finishPlayback();
          this.#stopAnnouncement();
          // "stop" over a reply means stop talking (and stop work, if any) — never a prompt.
          if (isStopCommand(text) && !this.#ask) {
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
    if (this.#state.muted || !this.#bargeIn || this.#state.mode !== 'voice' || !this.#in.supported) return;
    // Open mic: the listening stream becomes the armed one (no reconnect), unless the user is mid-sentence.
    if (this.#state.mic === 'listening' && this.#state.openMic && !isUserTalking(this.#state) && !this.#barged) {
      this.#armedText = '';
      this.#set({ mic: 'armed', partial: '' });
      return;
    }
    if (this.#state.mic !== 'off') return;
    this.#barged = false;
    this.#armedText = '';
    this.#set({ mic: 'armed', partial: '' });
    this.#in.start();
  }

  #disarm() {
    if (this.#state.mic !== 'armed') return;
    if (this.#state.openMic) {
      // Keep listening. If the stream already holds our own audio, start a clean one so it isn't sent as a prompt.
      if (this.#armedText) {
        this.#armedText = '';
        this.#in.cancel();
        this.#set({ mic: 'listening', partial: '' });
        this.#in.start();
      } else this.#set({ mic: 'listening', partial: '' });
      return;
    }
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
    if (this.#ask) {
      // "pick" / "bookmark" mean the option last read out: just after the next one starts, that's the previous one.
      const snap = this.#ask.flow.snapshot();
      const started = this.#askOptionStartedAt;
      const reading = this.#state.announcement !== null; // an option is playing right now (not a gap)
      const justStarted = reading && started !== null && this.#now() - started < ASK_REACTION_MS && snap.previous >= 0;
      this.#askAt = justStarted ? snap.previous : snap.current;
    }
    this.#set({ mic: 'listening', partial: text, notice: null });
  }

  #isEcho(text: string): boolean {
    // Commands and short option answers always count as the user, even if the agent just said those words.
    if (isStopCommand(text)) return false;
    if (this.#ask && isAskControl(text)) return false;
    const reply = this.#playingReply();
    if (reply?.question && text.trim().split(/\s+/).length <= 4 && parseAnswer(text, reply.question).kind === 'option') return false;
    const p = this.#state.playback;
    // Announcements report no word progress: treat all of their words as possibly heard.
    const spoken = this.#state.announcement ? this.#playedWords.length : (p?.spoken ?? -1);
    return isLikelyEcho(text, recentlyPlayed(this.#playedWords, spoken, this.#ask ? 120 : 30));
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
  async #announce(text: string): Promise<boolean> {
    if (this.#state.mode !== 'voice' || !this.#out.supported || !text.trim()) return false;
    this.#finishPlayback();
    this.#stopAnnouncement();
    const seq = ++this.#announceSeq;
    this.#announcementPaused = false;
    // The ask flow reads many short pieces into one open stream: echo can be any of them.
    this.#playedWords = this.#ask ? [...this.#playedWords, ...splitWords(text)].slice(-120) : splitWords(text);
    this.#set({ announcement: text });
    this.#arm();
    await this.#out.speak(text, { rate: this.#state.speed });
    if (seq !== this.#announceSeq) return false;
    this.#announcementPaused = false;
    this.#set({ announcement: null });
    if (!this.#wantsMic()) this.#disarm();
    return true;
  }

  #stopAnnouncement() {
    if (!this.#state.announcement) return;
    this.#announceSeq++;
    this.#announcementPaused = false;
    this.#out.cancel();
    this.#set({ announcement: null });
    if (!this.#wantsMic()) this.#disarm();
  }

  #playingReply(): ReplyItem | null {
    const id = this.#state.playback?.replyId;
    const it = id ? this.#state.conversation.items.find((i) => i.id === id) : undefined;
    return it?.kind === 'reply' ? it : null;
  }

  async #speak(reply: ReplyItem) {
    // The ask flow reads the question itself, option by option, after the voice text.
    const text = reply.question ? reply.voice : playbackText(reply);
    if (!this.#out.supported) return;
    if (!text.trim()) return this.#askBegin(reply);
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
    if (seq === this.#speakSeq) {
      this.#endPlayback();
      const ack = this.#pendingAck;
      this.#pendingAck = null;
      if (ack) void this.#announce(ack).then(() => this.#askBegin(reply));
      else this.#askBegin(reply);
    }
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
    if (!this.#wantsMic()) this.#disarm();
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
