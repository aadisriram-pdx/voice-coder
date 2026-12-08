import { useMemo } from 'react';
import { voicePhase, type AppController, type AppState, type VoicePhase } from '../app/controller.ts';
import { buildKaraoke } from '../conversation/karaoke.ts';
import { Icon, STATUS_LABEL, Wave, WorkspacePill } from './bits.tsx';
import { Karaoke } from './Karaoke.tsx';
import { ShelfButton } from './Shelf.tsx';
import { DemoButton } from './Demo.tsx';
import { useOrbButton } from './hooks.ts';

const ORB: Record<VoicePhase, { icon: string; caption: string }> = {
  offline: { icon: 'ph-plugs', caption: 'Connecting…' },
  idle: { icon: 'ph-microphone', caption: 'Tap to talk' },
  waiting: { icon: 'ph-microphone', caption: 'Tap to answer' },
  listening: { icon: 'ph-microphone', caption: 'Listening… tap to send' },
  speaking: { icon: 'ph-pause', caption: 'Tap to pause' },
  announcing: { icon: 'ph-microphone', caption: 'Tap to talk' },
  paused: { icon: 'ph-play', caption: 'Tap to resume' },
  working: { icon: 'ph-microphone', caption: 'Tap to steer' },
};

/** Open mic: the orb starts the conversation, sends mid-sentence, otherwise ends it. */
function orbFor(state: AppState, phase: VoicePhase): { icon: string; caption: string } {
  if (state.muted && phase !== 'offline') return { icon: 'ph-microphone-slash', caption: 'Muted · tap to unmute' };
  if (state.micMode !== 'open' || phase === 'offline') return ORB[phase];
  if (!state.openMic) return { icon: 'ph-microphone', caption: 'Tap to start talking' };
  if (phase === 'listening') return { icon: 'ph-paper-plane-tilt', caption: 'Tap to send' };
  return { icon: 'ph-microphone-slash', caption: 'Mic on · tap to end' };
}

const NUMBER_WORDS = ['one', 'two', 'three', 'four', 'five', 'six'];

export function VoiceView({ state, controller, lyricSize = 30, demoButton = false }: { state: AppState; controller: AppController; lyricSize?: number; demoButton?: boolean }) {
  const phase = voicePhase(state);
  const orb = useOrbButton(controller);
  const lines = useMemo(() => buildKaraoke(state.conversation.items, state.playback), [state.conversation.items, state.playback]);
  const compact = state.peek && state.peekStyle === 'split';
  const fontSize = Math.round(lyricSize * (compact ? 0.72 : 1));
  const q = state.question?.question;
  const ask = state.ask;
  const showWait = !!q && !compact && (phase === 'waiting' || !!ask);
  const ringsOn = !state.muted && (state.openMic || phase === 'listening' || phase === 'waiting' || phase === 'speaking');
  const running = state.agent === 'running';
  const orbLook = orbFor(state, phase);

  return (
    <div className="voice-layer" data-testid="voice-view" data-phase={phase} inert={state.mode === 'text' || (state.peek && state.peekStyle !== 'split')}>
      <div className="voice-top">
        <WorkspacePill state={state} />
        <span className="grow" />
        {demoButton && !compact && <DemoButton />}
        <button className="btn btn-secondary pill-btn" data-testid="peek-toggle" onClick={() => controller.togglePeek()}>
          <Icon name={compact ? 'ph-eye-slash' : 'ph-eye'} />
          {compact ? 'Close' : 'Peek'}
        </button>
      </div>

      <div className="voice-status">
        <Wave phase={phase} />
        <span data-testid="status">{state.muted && phase === 'idle' ? 'Muted' : phase === 'listening' && state.partial ? `“${state.partial}”` : state.openMic && phase === 'idle' ? 'Listening' : STATUS_LABEL[phase]}</span>
        <span className="grow" />
        <ShelfButton state={state} controller={controller} />
        {state.recapMode && (
          <>
            <span className="tag tag-accent" data-testid="recap-mode">
              Recap
            </span>
            <button className="tag tag-outline rewind-btn" data-testid="rewind" onClick={() => controller.rewind()}>
              <Icon name="ph-arrow-counter-clockwise" />
              Rewind
            </button>
          </>
        )}
        <button className="tag tag-outline speed" data-testid="speed" onClick={() => controller.cycleSpeed()} aria-label="Playback speed">
          {state.speed}×
        </button>
      </div>

      <Karaoke lines={lines} fontSize={fontSize} anchor={compact ? 0.19 : 0.3} />

      {state.announcement && (
        <p className="voice-announcement" data-testid="announcement" aria-live="polite">
          {state.announcement}
        </p>
      )}

      {state.notice && (
        <p className="voice-notice" role="status" data-testid="notice">
          {state.notice}
        </p>
      )}

      {showWait && q && (
        <div className="wait-panel" data-testid="wait-panel">
          <div className="wait-hint">
            <Icon name="ph-ear" />
            <span>
              {ask?.phase === 'reading'
                ? 'Say “bookmark” to save an option — or a number to choose'
                : `Say ${q.options.map((_, i) => NUMBER_WORDS[i] ?? String(i + 1)).join(', ').replace(/, ([^,]*)$/, ' or $1')} — or tap`}
            </span>
          </div>
          {q.options.map((o, i) => {
            const starred = !!ask?.bookmarks.includes(i);
            const current = ask?.phase === 'reading' && ask.current === i;
            return (
              <div key={o.label} className="wait-row" data-current={current} data-bookmarked={starred}>
                <button className="wait-option" data-testid="wait-option" data-n={i + 1} onClick={() => controller.answer({ kind: 'option', index: i }, 'tap')}>
                  <span className="wait-num">{i + 1}</span>
                  <span className="wait-text">
                    <span className="wait-label">{o.label}</span>
                    <span className="wait-sub">{[o.recommended ? 'Recommended' : '', o.description ?? ''].filter(Boolean).join(' · ')}</span>
                  </span>
                </button>
                {ask && (
                  <button
                    className="wait-star"
                    data-testid="bookmark"
                    data-n={i + 1}
                    aria-pressed={starred}
                    aria-label={starred ? `Remove bookmark from option ${i + 1}` : `Bookmark option ${i + 1}`}
                    onClick={() => controller.toggleBookmark(i)}
                  >
                    <Icon name="ph-star" fill={starred} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="voice-controls">
        <div className="side-group">
          <div className="side-ctl">
            <button className="btn btn-secondary round-btn" data-testid="to-text" aria-label="Type" onClick={() => controller.setMode('text')}>
              <Icon name="ph-keyboard" />
            </button>
            <span>Type</span>
          </div>
          <div className="side-ctl">
            <button
              className={`btn btn-secondary round-btn mute-btn${state.muted ? ' on' : ''}`}
              data-testid="mute"
              aria-pressed={state.muted}
              aria-label={state.muted ? 'Unmute the mic' : 'Mute the mic'}
              onClick={() => controller.toggleMute()}
            >
              <Icon name={state.muted ? 'ph-microphone-slash' : 'ph-microphone'} />
            </button>
            <span>{state.muted ? 'Muted' : 'Mute'}</span>
          </div>
        </div>
        <div className="orb-wrap">
          <div className="orb">
            {ringsOn && (
              <div className="orb-rings" data-cadence={phase === 'speaking' ? 'slow' : 'fast'}>
                <span />
                <span />
                <span />
              </div>
            )}
            <button
              className="orb-btn"
              data-testid="orb"
              aria-label={orbLook.caption}
              aria-pressed={state.openMic || state.mic === 'listening'}
              disabled={phase === 'offline'}
              {...orb}
            >
              <Icon name={orbLook.icon} />
            </button>
          </div>
          <span className="orb-caption" data-testid="orb-caption">{orbLook.caption}</span>
        </div>
        <div className="side-ctl">
          {running ? (
            <>
              <button className="btn btn-secondary round-btn" data-testid="stop" aria-label="Stop" onClick={() => controller.abort()}>
                <Icon name="ph-stop" />
              </button>
              <span>Stop</span>
            </>
          ) : (
            <>
              <button
                className="btn btn-secondary round-btn"
                data-testid="skip"
                aria-label="Skip"
                disabled={phase !== 'speaking' && phase !== 'paused'}
                onClick={() => controller.skip()}
              >
                <Icon name="ph-skip-forward" />
              </button>
              <span>Skip</span>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
