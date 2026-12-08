import { useEffect } from 'react';
import type { AppController } from '../app/controller.ts';
import { PhoneFrame } from './PhoneFrame.tsx';
import { TranscriptLayer } from './TranscriptLayer.tsx';
import { VoiceView } from './VoiceView.tsx';
import { useAppState } from './hooks.ts';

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
