import { useSyncExternalStore } from 'react';
import { DEMO_SCRIPT, type DemoDirector, type DemoStatus, type DemoStep } from '../demo/director.ts';
import { Icon } from './bits.tsx';

function useDemoStatus(d: DemoDirector): DemoStatus {
  return useSyncExternalStore(d.subscribe, () => d.status);
}

/** The app's URL with ?demo=1 (keeps the other params, e.g. the access code). */
export function demoUrl(href: string = window.location.href): string {
  const u = new URL(href);
  u.searchParams.set('demo', '1');
  return u.toString();
}

export function exitDemoUrl(href: string = window.location.href): string {
  const u = new URL(href);
  u.searchParams.delete('demo');
  return u.toString();
}

/** Top-bar button in the normal app: opens the walkthrough. */
export function DemoButton() {
  return (
    <a className="btn btn-secondary pill-btn" data-testid="demo-open" href={demoUrl()}>
      <Icon name="ph-play-circle" />
      Demo
    </a>
  );
}

const STEP_LINE: Record<DemoStep['kind'], (s: DemoStep) => string> = {
  prompt: (s) => (s.kind === 'prompt' ? `“${s.text}”${s.peek ? ' · Peek opens while the agent works' : ''}` : ''),
  stash: (s) => (s.kind === 'stash' ? `“${s.text}”` : ''),
  recap: (s) => (s.kind === 'recap' ? s.lines.map((l) => `“${l}”`).join(' · ') : ''),
  rewind: () => '“rewind”',
};

/**
 * Demo panel: beside the phone on wide screens, a strip over the phone on
 * small ones. Before the start it is the one-click "Start demo" card (the
 * click also unlocks audio playback in the browser).
 */
export function DemoPanel({ demo }: { demo: DemoDirector }) {
  const s = useDemoStatus(demo);
  const running = s.state === 'running';
  return (
    <aside className={`demo-panel demo-${s.state}`} data-testid="demo-panel" data-state={s.state} aria-live="polite">
      <div className="demo-head">
        <span className="tag tag-accent">Demo</span>
        <span className="demo-title">Voice Coder walkthrough</span>
      </div>
      {s.state === 'ready' ? (
        <p className="demo-copy">
          A scripted user talks to the real app, out loud: it builds a Formula 1 tracker, answers the agent's question by voice (bookmark, bookmark, pick),
          adds features turn by turn (peeking at the full transcript mid-turn), stashes a side thought, then recaps and rewinds. Sound on.
        </p>
      ) : (
        <p className="demo-now" data-testid="demo-status">
          {s.state === 'done' ? 'Demo complete' : s.state === 'error' ? `Stopped: ${s.error}` : s.state === 'stopped' ? 'Stopped' : `${s.step}/${s.total} · ${s.label}`}
          {running && s.detail && <span className="demo-detail"> — {s.detail}</span>}
        </p>
      )}
      <ol className="demo-steps">
        {DEMO_SCRIPT.map((step, i) => {
          const n = i + 1;
          const state = s.state === 'done' || n < s.step ? 'past' : n === s.step && running ? 'active' : 'future';
          return (
            <li key={step.label} className={`demo-step ${state}`} data-testid="demo-step" data-state={state}>
              <span className="demo-step-label">{step.label}</span>
              <span className="demo-step-line">{STEP_LINE[step.kind](step)}</span>
            </li>
          );
        })}
      </ol>
      <div className="demo-actions">
        {s.state === 'ready' && (
          <button className="btn btn-primary demo-start" data-testid="demo-start" onClick={() => void demo.run()}>
            <Icon name="ph-play" />
            Start demo
          </button>
        )}
        {running && (
          <button className="btn btn-secondary" data-testid="demo-stop" onClick={() => demo.stop()}>
            <Icon name="ph-stop" />
            Stop
          </button>
        )}
        {!running && s.state !== 'ready' && (
          <button className="btn btn-secondary" data-testid="demo-restart" onClick={() => window.location.reload()}>
            <Icon name="ph-arrow-clockwise" />
            Run again
          </button>
        )}
        <a className="btn btn-ghost" data-testid="demo-exit" href={exitDemoUrl()}>
          Exit demo
        </a>
      </div>
    </aside>
  );
}
