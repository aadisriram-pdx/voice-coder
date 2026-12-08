import { useEffect } from 'react';
import { PEEK_STYLES, type AppController, type PeekStyle } from '../app/controller.ts';
import { Icon } from './bits.tsx';
import { PhoneFrame } from './PhoneFrame.tsx';
import { TranscriptLayer } from './TranscriptLayer.tsx';
import { VoiceView } from './VoiceView.tsx';
import { useAppState } from './hooks.ts';

const PEEK_COPY: Record<PeekStyle, [string, string]> = {
  pulldown: ['Pull-down', 'Transcript drops over karaoke; a mini player keeps the voice.'],
  sheet: ['Card sheet', 'Karaoke recedes behind a sheet, still glowing at the top.'],
  split: ['Split', 'Karaoke shrinks to the top third and keeps reading.'],
};

export function App({ controller }: { controller: AppController }) {
  const state = useAppState(controller);

  // Desktop demo affordance: hold Space to talk in voice mode.
  useEffect(() => {
    const typing = (t: EventTarget | null) => t instanceof HTMLElement && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'BUTTON');
    const down = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || e.repeat || typing(e.target) || controller.getState().mode !== 'voice') return;
      e.preventDefault();
      controller.startListening();
    };
    const up = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || typing(e.target) || controller.getState().mode !== 'voice') return;
      controller.stopListening();
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
    };
  }, [controller]);

  const voice = state.mode === 'voice';
  return (
    <main className="stage">
      <aside className="stage-side">
        <div className="side-block">
          <div className="side-kicker">Voice Coder</div>
          <h3>Voice-first coding agent</h3>
          <p>The agent speaks; the screen follows like lyrics. Peek at the full chat without stopping audio, or switch to text — it's one session either way.</p>
        </div>
        <div className="side-block">
          <div className="side-label">Peek transition</div>
          {PEEK_STYLES.map((k) => (
            <button
              key={k}
              className={`btn btn-secondary side-choice ${state.peekStyle === k ? 'on' : ''}`}
              data-testid={`peek-style-${k}`}
              aria-pressed={state.peekStyle === k}
              onClick={() => controller.setPeekStyle(k)}
            >
              <span className="side-choice-title">{PEEK_COPY[k][0]}</span>
              <span className="side-choice-desc">{PEEK_COPY[k][1]}</span>
            </button>
          ))}
        </div>
        <div className="side-block tips">
          <div className="side-label">Try</div>
          <div className="tip">
            <Icon name="ph-circle" className="accent" />
            <span>Tap the orb to talk; tap it while the agent speaks to pause. Hold Space to talk from the keyboard.</span>
          </div>
          <div className="tip">
            <Icon name="ph-eye" className="accent" />
            <span>Peek keeps audio playing. Karaoke speaks the short voice reply; the transcript holds the full text reply with code.</span>
          </div>
          <div className="tip">
            <Icon name="ph-keyboard" className="accent" />
            <span>Say “the checkout tests are flaky”, then answer with “two”, a tap, or anything custom.</span>
          </div>
        </div>
      </aside>

      <PhoneFrame>
        <div
          className={`app mode-${state.mode} peek-${state.peek && voice ? state.peekStyle : 'none'}`}
          data-testid="app"
          data-mode={state.mode}
          data-peek={voice && state.peek ? state.peekStyle : 'none'}
        >
          <VoiceView state={state} controller={controller} />
          <TranscriptLayer state={state} controller={controller} />
        </div>
      </PhoneFrame>
    </main>
  );
}
