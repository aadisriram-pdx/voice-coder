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

export interface TestHooks {
  controller: AppController;
  speechIn: FakeSpeechInput;
  speechOut: FakeSpeechOutput;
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

export function composeApp(search: string, env: ComposeEnv): AppController {
  const params = new URLSearchParams(search);
  const fast = params.get('fast') === '1';

  let gateway: AgentGateway;
  if (usesMockGateway(search)) {
    gateway = new MockGateway(fast ? { stepMs: 150, toolMs: 500, connectMs: 10 } : {});
  } else {
    if (!env.accessCode || !env.host) throw new Error('composeApp: access code and host config required for the real gateway');
    gateway = new WebSocketGateway({
      url: `${env.host.agentUrl}/api/agent`,
      accessToken: env.accessCode,
      sessionId: deviceSessionId(),
      ...(env.onUnauthorized ? { onUnauthorized: env.onUnauthorized } : {}),
    });
  }

  let speechIn: SpeechInput;
  let speechOut: SpeechOutput;
  let fakes: { in: FakeSpeechInput; out: FakeSpeechOutput } | null = null;
  const speech = params.get('speech');
  if (speech === 'fake') {
    fakes = { in: new FakeSpeechInput(), out: new FakeSpeechOutput(fast ? 60 : 300) };
    speechIn = fakes.in;
    speechOut = fakes.out;
  } else if (speech !== 'web' && env.host?.deepgram && env.accessCode) {
    const opts = { token: deepgramTokens(env.origin, env.accessCode) };
    speechIn = new DeepgramSpeechInput(opts);
    speechOut = new DeepgramSpeechOutput(opts);
  } else {
    speechIn = new WebSpeechInput();
    speechOut = new WebSpeechOutput();
  }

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
    micMode: params.get('mic') === 'ptt' ? 'ptt' : 'open',
    shelfStore: localShelfStore(),
    askGapMs: params.has('gap') ? Number(params.get('gap')) : fast ? 400 : undefined,
  });
  controller.subscribe(() => remember(PEEK_KEY, controller.getState().peekStyle));
  if (fakes) window.__vc = { controller, speechIn: fakes.in, speechOut: fakes.out };
  return controller;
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
