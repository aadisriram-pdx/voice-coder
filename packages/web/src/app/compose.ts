/**
 * Composition root: picks adapters from URL params. Nothing else reads the URL.
 *
 *   ?speech=fake   scriptable speech (e2e / demos without a mic); exposes window.__vc
 *   ?fast=1        mock gateway with short delays (e2e)
 *   ?mode=text     start in text mode
 *   ?peek=sheet    peek style: pulldown (default) | sheet | split
 *
 * Only the mock gateway exists until the middleware lands; its WebSocket adapter
 * will plug in here behind ?gateway=ws.
 */

import { AppController, PEEK_STYLES, type Mode, type PeekStyle } from './controller.ts';
import { MockGateway } from '../gateway/mock-gateway.ts';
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

export function composeApp(search: string): AppController {
  const params = new URLSearchParams(search);
  const fast = params.get('fast') === '1';
  const gateway = new MockGateway(fast ? { stepMs: 150, toolMs: 500, connectMs: 10 } : {});

  let speechIn: SpeechInput;
  let speechOut: SpeechOutput;
  let fakes: { in: FakeSpeechInput; out: FakeSpeechOutput } | null = null;
  if (params.get('speech') === 'fake') {
    fakes = { in: new FakeSpeechInput(), out: new FakeSpeechOutput(fast ? 60 : 300) };
    speechIn = fakes.in;
    speechOut = fakes.out;
  } else {
    speechIn = new WebSpeechInput();
    speechOut = new WebSpeechOutput();
  }

  const initialMode: Mode = params.get('mode') === 'text' ? 'text' : 'voice';
  const peekParam = params.get('peek') as PeekStyle | null;
  const peekStyle = peekParam && PEEK_STYLES.includes(peekParam) ? peekParam : 'pulldown';
  const controller = new AppController({ gateway, speechIn, speechOut, initialMode, peekStyle });
  if (fakes) window.__vc = { controller, speechIn: fakes.in, speechOut: fakes.out };
  return controller;
}
