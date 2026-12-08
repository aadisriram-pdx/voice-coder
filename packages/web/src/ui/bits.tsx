import type { AppState, VoicePhase } from '../app/controller.ts';

/** Phosphor icon (web font). `fill` uses the filled weight. */
export function Icon({ name, fill = false, className = '' }: { name: string; fill?: boolean; className?: string }) {
  return <i className={`${fill ? 'ph-fill' : 'ph'} ${name} ${className}`.trim()} aria-hidden="true" />;
}

const CONNECTION_LABEL = { connecting: 'Connecting…', connected: 'Connected', disconnected: 'Offline' } as const;

/** Repo pill: workspace name over the connection state. */
export function WorkspacePill({ state }: { state: AppState }) {
  return (
    <div className="ws-pill">
      <Icon name="ph-git-branch" className="accent" />
      <div className="ws-pill-text">
        <span className="ws-name">{state.workspaceLabel}</span>
        <span className="ws-sub" data-testid="connection" data-state={state.connection}>
          {CONNECTION_LABEL[state.connection]}
        </span>
      </div>
    </div>
  );
}

const WAVE_DELAYS = [0.9, 0.5, 1, 0.7];

/** Four-bar level meter; animates while speaking or listening. */
export function Wave({ phase }: { phase: VoicePhase }) {
  const on = phase === 'speaking' || phase === 'listening';
  return (
    <span className={`wave ${on ? 'on' : ''}`} aria-hidden="true">
      {WAVE_DELAYS.map((d, k) => (
        <span key={k} style={{ animationDuration: `${0.35 + d * 0.3}s`, animationDelay: `${k * 0.12}s` }} />
      ))}
    </span>
  );
}

export const STATUS_LABEL: Record<VoicePhase, string> = {
  offline: 'Connecting',
  listening: 'Listening',
  paused: 'Paused',
  speaking: 'Speaking',
  announcing: 'Update',
  working: 'Working',
  waiting: 'Waiting for you',
  idle: 'Ready',
};
