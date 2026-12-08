/**
 * Composition root: picks adapters. Nothing else reads the URL.
 *
 * Default (the real app): WebSocketGateway to the agent server named by the web
 * host's config (this device's session id), Deepgram speech in the browser when
 * the host can mint tokens, else the browser's speech API.
 *
 *   ?gateway=mock  in-browser scripted agent (no server, no access code)
 *   ?speech=fake   scriptable speech for e2e; exposes window.__vc
 *   ?speech=web    force the browser speech API
 *   ?fast=1        mock gateway with short delays (e2e); ask-flow gaps 400 ms
 *   ?mic=ptt       one utterance per tap (default: open mic for the whole conversation)
 *   ?gap=<ms>      ask-flow gap between options (default 2000)
 *   ?mode=text     start in text mode
 *   ?peek=sheet    peek style: pulldown (default) | sheet | split (remembered)
 *   ?bargein=0     don't keep the mic open while replies play (e.g. heavy speaker echo)
 *   ?progress=0    no spoken acknowledgement / progress updates
 *   ?demo=1        demo walkthrough: a scripted user (second voice + live
 *                  transcript) drives the real app; fresh session, stash in
 *                  memory, open mic. See src/demo/director.ts.
 */

import { localShelfStore } from './shelf-store.ts';
import type { HostConfig } from '@voice-coder/web-host-api';
import { deepgramTokens, deviceSessionId } from './access.ts';
import type { ProgressRequest, RecapSummarizer } from '@voice-coder/middleware';
import { AppController, PEEK_STYLES, type Mode, type PeekStyle } from './controller.ts';
import { MockGateway } from '../gateway/mock-gateway.ts';
import { WebSocketGateway } from '../gateway/ws-gateway.ts';
import type { AgentGateway } from '../gateway/types.ts';
import { DeepgramSpeechInput, DeepgramSpeechOutput } from '../speech/deepgram-speech.ts';
import { FakeSpeechInput, FakeSpeechOutput } from '../speech/fake-speech.ts';
import { WebSpeechInput, WebSpeechOutput } from '../speech/web-speech.ts';
import type { SpeechInput, SpeechOutput } from '../speech/types.ts';
import { DemoDirector } from '../demo/director.ts';
import type { ShelfStore } from './controller.ts';

export interface TestHooks {
  controller: AppController;
  speechIn: FakeSpeechInput;
  speechOut: FakeSpeechOutput;
  demo: DemoDirector | null;
}

export interface ComposedApp {
  controller: AppController;
  /** Set with ?demo=1. */
  demo: DemoDirector | null;
}

/** The voice the demo's scripted user speaks in (the agent keeps the default voice). */
export const DEMO_USER_VOICE = 'aura-2-orion-en';

export function isDemo(search: string): boolean {
  return new URLSearchParams(search).get('demo') === '1';
}

/** Demo-mode stash: in memory, so a walkthrough never touches the device's real stash. */
function memoryShelfStore(): ShelfStore {
  let items: ReturnType<ShelfStore['load']> = [];
  return { load: () => items, save: (next) => void (items = [...next]) };
}

declare global {
  interface Window {
    __vc?: TestHooks;
  }
}

const PEEK_KEY = 'voice-coder.peekStyle';

export function usesMockGateway(search: string): boolean {
  return new URLSearchParams(search).get('gateway') === 'mock';
}

export interface ComposeEnv {
  origin: string;
  /** Required unless ?gateway=mock. */
  accessCode?: string;
  /** Web host config (agent URL, helpers). Required unless ?gateway=mock. */
  host?: HostConfig;
  onUnauthorized?: () => void;
}

export function composeApp(search: string, env: ComposeEnv): ComposedApp {
  const params = new URLSearchParams(search);
  const fast = params.get('fast') === '1';
  const demo = isDemo(search);

  let gateway: AgentGateway;
  if (usesMockGateway(search)) {
    gateway = new MockGateway(fast ? { stepMs: 150, toolMs: 500, connectMs: 10 } : {});
  } else {
    if (!env.accessCode || !env.host) throw new Error('composeApp: access code and host config required for the real gateway');
    gateway = new WebSocketGateway({
      url: `${env.host.agentUrl}/api/agent`,
      accessToken: env.accessCode,
      // The demo starts from an empty workspace every time and leaves this device's session alone.
      sessionId: demo ? `demo-${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}` : deviceSessionId(),
      ...(env.onUnauthorized ? { onUnauthorized: env.onUnauthorized } : {}),
    });
  }

  let speechIn: SpeechInput;
  let speechOut: SpeechOutput;
  let fakeOut: FakeSpeechOutput | null = null;
  let userVoice: SpeechOutput | null = null;
  const speech = params.get('speech');
  const deepgram = speech !== 'web' && speech !== 'fake' && !!env.host?.deepgram && !!env.accessCode;
  if (speech === 'fake') {
    speechOut = fakeOut = new FakeSpeechOutput(fast ? 60 : 300);
  } else if (deepgram) {
    const token = deepgramTokens(env.origin, env.accessCode!);
    speechOut = new DeepgramSpeechOutput({ token });
    // Demo: the scripted user's lines are real audio too, in a second voice on its own channel.
    if (demo) userVoice = new DeepgramSpeechOutput({ token, voice: DEMO_USER_VOICE });
  } else {
    speechOut = new WebSpeechOutput();
  }
  // Demo and e2e: a scripted microphone. Otherwise the real one.
  const fakeIn = speech === 'fake' || demo ? new FakeSpeechInput() : null;
  if (fakeIn) speechIn = fakeIn;
  else if (deepgram) speechIn = new DeepgramSpeechInput({ token: deepgramTokens(env.origin, env.accessCode!) });
  else speechIn = new WebSpeechInput();

  const initialMode: Mode = params.get('mode') === 'text' ? 'text' : 'voice';
  const code = env.accessCode;
  const recapSummarizer: RecapSummarizer | null =
    env.host?.recap && code
      ? async (req) => {
          const r = await fetch(`${env.origin}/api/recap`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${code}` },
            body: JSON.stringify(req),
          });
          if (!r.ok) throw new Error(`recap ${r.status}`);
          return ((await r.json()) as { text: string }).text;
        }
      : null;

  const ackWriter =
    env.host?.ack && code
      ? async (prompt: string) => {
          const r = await fetch(`${env.origin}/api/ack`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${code}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ prompt }),
            signal: AbortSignal.timeout(3000),
          });
          if (!r.ok) throw new Error(`ack ${r.status}`);
          return ((await r.json()) as { text: string }).text;
        }
      : null;

  const progressWriter =
    env.host?.progress && code
      ? async (req: ProgressRequest) => {
          const r = await fetch(`${env.origin}/api/progress`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${code}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(req),
            signal: AbortSignal.timeout(4000),
          });
          if (!r.ok) throw new Error(`progress ${r.status}`);
          return ((await r.json()) as { text: string }).text;
        }
      : null;

  const controller = new AppController({
    ackWriter,
    progressWriter,
    recapSummarizer,
    gateway,
    speechIn,
    speechOut,
    initialMode,
    peekStyle: peekStyle(params.get('peek')),
    bargeIn: params.get('bargein') !== '0',
    progressUpdates: params.get('progress') !== '0',
    micMode: params.get('mic') === 'ptt' && !demo ? 'ptt' : 'open',
    shelfStore: demo ? memoryShelfStore() : localShelfStore(),
    askGapMs: params.has('gap') ? Number(params.get('gap')) : fast ? 400 : undefined,
  });
  controller.subscribe(() => remember(PEEK_KEY, controller.getState().peekStyle));
  const director = demo && fakeIn ? new DemoDirector({ controller, speechIn: fakeIn, userVoice, ...(fast ? { settleMs: 400, wordMs: 40 } : {}) }) : null;
  if (fakeIn && fakeOut) window.__vc = { controller, speechIn: fakeIn, speechOut: fakeOut, demo: director };
  return { controller, demo: director };
}

function peekStyle(param: string | null): PeekStyle {
  const isStyle = (v: string | null): v is PeekStyle => !!v && (PEEK_STYLES as readonly string[]).includes(v);
  if (isStyle(param)) return param;
  const saved = recall(PEEK_KEY);
  return isStyle(saved) ? saved : 'pulldown';
}

function recall(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function remember(key: string, value: string) {
  try {
    if (localStorage.getItem(key) !== value) localStorage.setItem(key, value);
  } catch {
    /* ignore */
  }
}
