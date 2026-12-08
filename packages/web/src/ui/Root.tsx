import { useEffect, useState } from 'react';
import type { SessionInfo } from '@voice-coder/server-protocol';
import { accessCodeStore, checkAccess, takeCodeFromUrl } from '../app/access.ts';
import { composeApp, usesMockGateway } from '../app/compose.ts';
import type { AppController } from '../app/controller.ts';
import { App } from './App.tsx';
import { Icon } from './bits.tsx';
import { PhoneFrame } from './PhoneFrame.tsx';

type Phase =
  | { kind: 'checking' }
  | { kind: 'locked'; error: string | null }
  | { kind: 'ready'; code?: string; session?: SessionInfo };

/**
 * Gate in front of the app: verifies the stored access code with the server
 * (or asks for one), then composes the controller once and starts it.
 * `?gateway=mock` skips the gate (no server involved).
 */
export function Root() {
  const origin = window.location.origin;
  const search = window.location.search;
  const mock = usesMockGateway(search);
  const [phase, setPhase] = useState<Phase>(() => (mock ? { kind: 'ready' } : { kind: 'checking' }));

  const verify = async (code: string | null) => {
    if (!code) return setPhase({ kind: 'locked', error: null });
    setPhase({ kind: 'checking' });
    const r = await checkAccess(origin, code);
    if (r.ok) {
      accessCodeStore.set(code);
      setPhase({ kind: 'ready', code, session: r.info });
    } else if (r.reason === 'unauthorized') {
      accessCodeStore.clear();
      setPhase({ kind: 'locked', error: 'That access code was not accepted.' });
    } else {
      setPhase({ kind: 'locked', error: 'Cannot reach the server. Check that it is running, then try again.' });
    }
  };

  useEffect(() => {
    if (!mock) void verify(takeCodeFromUrl() ?? accessCodeStore.get());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (phase.kind === 'ready') {
    return (
      <Ready
        search={search}
        origin={origin}
        {...(phase.code ? { code: phase.code } : {})}
        {...(phase.session ? { session: phase.session } : {})}
        onUnauthorized={() => {
          accessCodeStore.clear();
          setPhase({ kind: 'locked', error: 'The access code is no longer valid.' });
        }}
      />
    );
  }
  return (
    <main className="stage">
      <PhoneFrame>
        <AccessGate phase={phase} onSubmit={(c) => void verify(c.trim())} />
      </PhoneFrame>
    </main>
  );
}

/** One controller per verified code for the page's lifetime (StrictMode renders twice in dev). */
const controllers = new Map<string, AppController>();

function Ready({ search, origin, code, session, onUnauthorized }: { search: string; origin: string; code?: string; session?: SessionInfo; onUnauthorized: () => void }) {
  const key = code ?? 'mock';
  let controller = controllers.get(key);
  if (!controller) {
    controller = composeApp(search, { origin, ...(code ? { accessCode: code } : {}), ...(session ? { session } : {}), onUnauthorized });
    controllers.set(key, controller);
    void controller.start().catch(() => {
      /* connection state is shown in the UI; the gateway retries */
    });
  }
  return <App controller={controller} />;
}

function AccessGate({ phase, onSubmit }: { phase: Exclude<Phase, { kind: 'ready' }>; onSubmit: (code: string) => void }) {
  const [code, setCode] = useState('');
  const checking = phase.kind === 'checking';
  return (
    <form
      className="gate"
      data-testid="access-gate"
      onSubmit={(e) => {
        e.preventDefault();
        if (code.trim()) onSubmit(code);
      }}
    >
      <div className="gate-mark">
        <Icon name="ph-waveform" />
      </div>
      <h2>Voice Coder</h2>
      <p className="gate-copy">Enter the access code for this server. It's the APP_ACCESS_TOKEN you set when starting it.</p>
      <div className="field">
        <label htmlFor="access-code">Access code</label>
        <input
          id="access-code"
          className="input"
          data-testid="access-code"
          type="password"
          autoComplete="current-password"
          value={code}
          onChange={(e) => setCode(e.target.value)}
          disabled={checking}
          autoFocus
        />
      </div>
      {phase.kind === 'locked' && phase.error && (
        <p className="gate-error" role="alert" data-testid="access-error">
          {phase.error}
        </p>
      )}
      <button className="btn btn-primary gate-btn" type="submit" data-testid="access-submit" disabled={checking || !code.trim()}>
        {checking ? 'Checking…' : 'Continue'}
      </button>
    </form>
  );
}
