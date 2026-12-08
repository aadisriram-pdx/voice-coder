import { useCallback, useRef, useSyncExternalStore } from 'react';
import { voicePhase, type AppController, type AppState } from '../app/controller.ts';

export function useAppState(c: AppController): AppState {
  return useSyncExternalStore(c.subscribe, c.getState);
}

const HOLD_MS = 350;

/**
 * The orb: a quick tap does orbTap() (pause/resume while speaking, otherwise
 * toggle listening). A long press while not speaking is push-to-talk: listening
 * starts on press and the utterance is sent on release.
 */
export function useOrbButton(c: AppController) {
  const downAt = useRef<number | null>(null);
  const startedListening = useRef(false);

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      e.preventDefault();
      downAt.current = performance.now();
      if (c.getState().micMode === 'open') {
        startedListening.current = false; // open mic: the orb is a plain toggle (start / send / end)
        return;
      }
      const phase = voicePhase(c.getState());
      startedListening.current = phase !== 'speaking' && phase !== 'paused' && phase !== 'listening' && phase !== 'offline';
      if (startedListening.current) c.startListening();
    },
    [c],
  );

  const onPointerUp = useCallback(() => {
    if (downAt.current === null) return;
    const held = performance.now() - downAt.current;
    downAt.current = null;
    if (startedListening.current) {
      if (held >= HOLD_MS) c.stopListening();
      return;
    }
    c.orbTap();
  }, [c]);

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) {
        e.preventDefault();
        c.orbTap();
      }
    },
    [c],
  );

  return { onPointerDown, onPointerUp, onPointerCancel: onPointerUp, onKeyDown };
}
