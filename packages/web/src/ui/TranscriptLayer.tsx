import { useEffect, useMemo, useRef, useState } from 'react';
import { isSpeaking, PEEK_STYLES, voicePhase, type AppController, type AppState, type PeekStyle } from '../app/controller.ts';
import { codeBlocks, describeTool, type ReplyItem, type TranscriptItem } from '../conversation/conversation.ts';
import { buildKaraoke, nowLine, toolIcon, toolResult } from '../conversation/karaoke.ts';
import { Icon, STATUS_LABEL, Wave, WorkspacePill } from './bits.tsx';
import { ShelfButton } from './Shelf.tsx';
import { Markdown } from './Markdown.tsx';

/**
 * The full transcript. One layer, two roles:
 * - voice mode + peek: slides over/under the karaoke (pull-down, sheet or split)
 *   while audio keeps playing; a mini player stands in for the voice screen.
 * - text mode: the whole screen, with a composer. Never speaks.
 */
export function TranscriptLayer({ state, controller }: { state: AppState; controller: AppController }) {
  const voice = state.mode === 'voice';
  const peekOpen = voice && state.peek;
  const style = state.peekStyle;
  const phase = voicePhase(state);
  const playing = isSpeaking(state);

  return (
    <div className="transcript-layer" data-testid="transcript-layer" data-open={!voice || state.peek} data-style={voice ? style : 'text'} inert={voice && !state.peek}>
      {peekOpen && (
        <>
          {style !== 'pulldown' && (
            <div className="sheet-handle" onClick={() => controller.closePeek()}>
              <span />
            </div>
          )}
          <div className="layer-head">
            <div className="layer-title">
              <span className="title">Transcript</span>
              <span className="sub">{style === 'split' ? 'Voice continues above' : playing ? 'Voice still playing' : 'Voice session'}</span>
            </div>
            <span className="grow" />
            <div className="seg peek-seg" role="radiogroup" aria-label="Peek style">
              {PEEK_STYLES.map((k) => (
                <label key={k} className="seg-opt" data-testid={`peek-style-${k}`}>
                  <input type="radio" name="peek-style" checked={style === k} onChange={() => controller.setPeekStyle(k)} />
                  <Icon name={PEEK_ICON[k]} />
                </label>
              ))}
            </div>
            <button className="btn btn-secondary pill-btn" data-testid="peek-close" onClick={() => controller.closePeek()}>
              <Icon name={style === 'pulldown' ? 'ph-caret-up' : 'ph-caret-down'} />
              Close
            </button>
          </div>
        </>
      )}
      {!voice && (
        <div className="layer-head">
          <WorkspacePill state={state} />
          <span className="grow" />
          <ShelfButton state={state} controller={controller} />
          <button className="btn btn-primary pill-btn" data-testid="to-voice" onClick={() => controller.setMode('voice')}>
            <Icon name="ph-waveform" />
            Voice
          </button>
        </div>
      )}

      <TranscriptList state={state} controller={controller} />

      {peekOpen && style !== 'split' && <MiniPlayer state={state} controller={controller} phase={phase} />}
      {!voice && <Composer state={state} controller={controller} />}
    </div>
  );
}

function TranscriptList({ state, controller }: { state: AppState; controller: AppController }) {
  const { items } = state.conversation;
  const ref = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onScroll = () => {
      stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    };
    el.addEventListener('scroll', onScroll);
    return () => el.removeEventListener('scroll', onScroll);
  }, []);

  useEffect(() => {
    const el = ref.current;
    if (el && stuck.current) el.scrollTop = el.scrollHeight;
  });

  const playingId = state.playback && !state.playback.finished ? state.playback.replyId : null;

  return (
    <div className="transcript" ref={ref} data-testid="transcript">
      {items.length === 0 && (
        <div className="empty">
          <p>Ask for a change, a test run, or an explanation of some code.</p>
          <p className="muted">Try “the checkout tests are flaky” or “run the tests”.</p>
        </div>
      )}
      {items.map((it) => (
        <Item key={it.id} item={it} speaking={it.id === playingId} open={state.question?.id === it.id && state.agent === 'idle'} bookmarks={state.ask?.replyId === it.id ? state.ask.bookmarks : []} controller={controller} />
      ))}
      {state.agent === 'running' && (
        <div className="activity" data-testid="activity">
          <span className="pulse" />
          {state.conversation.activity ?? 'Thinking'}
        </div>
      )}
    </div>
  );
}

function Item({ item, speaking, open, bookmarks, controller }: { item: TranscriptItem; speaking: boolean; open: boolean; bookmarks: number[]; controller: AppController }) {
  switch (item.kind) {
    case 'user':
      return (
        <div className="bubble-wrap" data-testid="msg-user">
          <div className="bubble">{item.text}</div>
          <span className="bubble-meta">
            <Icon name={item.via === 'voice' ? 'ph-microphone' : 'ph-keyboard'} />
            {item.via === 'voice' ? 'Spoken' : 'Typed'}
          </span>
        </div>
      );
    case 'steer':
      return (
        <div className="bubble-wrap" data-testid="msg-steer" data-status={item.status}>
          <div className="bubble">{item.text}</div>
          <span className="bubble-meta">
            <Icon name="ph-arrow-bend-up-right" />
            {item.status === 'queued' ? 'Correction queued' : 'Correction applied'}
          </span>
        </div>
      );
    case 'narration':
      return <p className="narration">{item.text}</p>;
    case 'note':
      return (
        <div className="card elev-sm note-card" data-testid="note">
          <div className="card-kicker">{item.label}</div>
          <div className="note-text">{item.text}</div>
        </div>
      );
    case 'tool':
      return <ToolRow item={item} />;
    case 'reply':
      return (
        <>
          <div className="agent-msg" data-testid="msg-reply" data-status={item.status}>
            {speaking && (
              <span className="speaking-badge" data-testid="speaking-badge">
                <Icon name="ph-speaker-high" />
                Speaking the short version
              </span>
            )}
            <ReplyBody text={item.text} />
          </div>
          {item.question && <QuestionCard item={item} open={open} bookmarks={bookmarks} controller={controller} />}
        </>
      );
  }
}

const PEEK_ICON: Record<PeekStyle, string> = { pulldown: 'ph-arrow-line-down', sheet: 'ph-cards', split: 'ph-rows' };

const TOOL_VERB: Record<string, string> = { read: 'Read', write: 'Wrote', edit: 'Edited', bash: 'Ran' };

function ToolRow({ item }: { item: Extract<TranscriptItem, { kind: 'tool' }> }) {
  const [open, setOpen] = useState(false);
  const args = (item.args ?? {}) as Record<string, unknown>;
  const detail = typeof args.path === 'string' ? args.path : describeTool(item.name, item.args); // commands are never shown
  const label = item.status === 'skipped' ? 'Skipped' : item.status === 'running' ? describeTool(item.name, item.args).split(' ')[0] : TOOL_VERB[item.name] ?? item.name;
  return (
    <div className="tool-row-wrap" data-testid="tool" data-status={item.status} data-name={item.name}>
      <button className="tool-row" onClick={() => item.output && setOpen(!open)} disabled={!item.output} aria-expanded={item.output ? open : undefined}>
        <Icon name={toolIcon(item.name)} className="accent" />
        <span className="tool-label">{label}</span>
        <span className="tool-detail">{item.status === 'skipped' ? item.name : detail}</span>
        <span className="tool-result">{toolResult(item)}</span>
      </button>
      {open && item.output && <pre className="tool-out">{item.output}</pre>}
    </div>
  );
}

/** Markdown prose with fenced code pulled out into the design's code cards. */
function ReplyBody({ text }: { text: string }) {
  const parts = useMemo(() => {
    const out: Array<{ md: string } | { code: ReturnType<typeof codeBlocks>[number] }> = [];
    const blocks = codeBlocks(text);
    const chunks = text.split(/```[^\n`]*\n[\s\S]*?(?:```|$)/);
    chunks.forEach((md, i) => {
      if (md.trim()) out.push({ md });
      const b = blocks[i];
      if (b) out.push({ code: b });
    });
    return out;
  }, [text]);
  return (
    <div className="reply-body">
      {parts.map((p, i) =>
        'md' in p ? (
          <Markdown key={i} source={p.md} />
        ) : (
          <div key={i} className="code-card small">
            <div className="code-card-head">
              <span className="code-file">{p.code.file}</span>
            </div>
            <pre className="code-card-body">{p.code.lines.join('\n')}</pre>
          </div>
        ),
      )}
    </div>
  );
}

const VIA: Record<string, [string, string]> = {
  voice: ['Answered by voice', 'ph-microphone'],
  tap: ['Answered by tap', 'ph-hand-tap'],
  text: ['Answered by text', 'ph-keyboard'],
};

function QuestionCard({ item, open, bookmarks, controller }: { item: ReplyItem; open: boolean; bookmarks: number[]; controller: AppController }) {
  const q = item.question!;
  const ans = item.answered;
  const chosen = ans?.answer.kind === 'option' ? ans.answer.index : -1;
  const [meta, icon] = ans ? VIA[ans.via] ?? VIA.tap! : ['', ''];
  return (
    <div className="card elev-sm question-card" data-testid="question-card" data-open={open} data-answered={!!ans}>
      <div className="card-kicker">Question</div>
      <div className="question-text">{q.question}</div>
      {q.options.map((o, i) => (
        <button
          key={o.label}
          className={`q-option ${chosen === i ? 'chosen' : ''} ${ans && chosen !== i ? 'faded' : ''}`}
          data-testid="option"
          data-n={i + 1}
          data-bookmarked={bookmarks.includes(i)}
          disabled={!open}
          onClick={() => controller.answer({ kind: 'option', index: i }, 'tap')}
        >
          <span className="q-num">{i + 1}</span>
          <span className="q-text">
            <span className="q-label">{o.label}</span>
            <span className="q-sub">{[o.recommended ? 'Recommended' : '', o.description ?? ''].filter(Boolean).join(' · ')}</span>
          </span>
          {bookmarks.includes(i) && chosen !== i && <Icon name="ph-star" fill className="accent" />}
          {chosen === i && <Icon name="ph-check" className="accent" />}
        </button>
      ))}
      {ans && (
        <div className="card-meta" data-testid="answer-meta">
          <Icon name={icon} />
          {ans.answer.kind === 'other' ? `“${ans.answer.text}” · ${meta}` : meta}
        </div>
      )}
    </div>
  );
}

function MiniPlayer({ state, controller, phase }: { state: AppState; controller: AppController; phase: ReturnType<typeof voicePhase> }) {
  const line = useMemo(() => nowLine(buildKaraoke(state.conversation.items, state.playback)), [state.conversation.items, state.playback]);
  const playing = phase === 'speaking' || phase === 'paused';
  return (
    <div className="mini-wrap">
      <div className="mini-player" data-testid="mini-player" onClick={() => controller.closePeek()}>
        <Wave phase={phase} />
        <div className="mini-text">
          <span className="mini-status">{STATUS_LABEL[phase]}</span>
          <span className="mini-line">{phase === 'waiting' ? state.question?.question?.question : line}</span>
        </div>
        <button
          className="btn btn-ghost mini-pause"
          data-testid="mini-pause"
          aria-label={phase === 'speaking' ? 'Pause' : 'Play'}
          disabled={!playing}
          onClick={(e) => {
            e.stopPropagation();
            controller.togglePause();
          }}
        >
          <Icon name={phase === 'speaking' ? 'ph-pause' : 'ph-play'} fill />
        </button>
        <Icon name="ph-arrows-out-simple" className="mini-expand" />
      </div>
    </div>
  );
}

function Composer({ state, controller }: { state: AppState; controller: AppController }) {
  const [draft, setDraft] = useState('');
  const running = state.agent === 'running';
  const disabled = state.connection !== 'connected';
  const placeholder = running ? 'Change course…' : state.question ? 'Type a number or your own answer' : 'Message the agent';

  const send = () => {
    if (controller.submit(draft, 'text') !== 'ignored') setDraft('');
  };

  return (
    <div className="composer">
      <div className="composer-meta">
        {state.notice ? <span data-testid="notice">{state.notice}</span> : <span />}
        <span className="grow" />
        <span>Voice muted</span>
      </div>
      <form
        className="composer-row"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <input data-testid="composer-input" value={draft} onChange={(e) => setDraft(e.target.value)} placeholder={placeholder} disabled={disabled} aria-label="Message" />
        <button type="button" className="btn btn-secondary round-sm" aria-label="Switch to voice" onClick={() => controller.setMode('voice')}>
          <Icon name="ph-microphone" />
        </button>
        {running && !draft.trim() ? (
          <button type="button" className="btn btn-primary round-sm" data-testid="stop" aria-label="Stop" onClick={() => controller.abort()}>
            <Icon name="ph-stop" />
          </button>
        ) : (
          <button type="submit" className="btn btn-primary round-sm" data-testid="send" aria-label={running ? 'Steer' : 'Send'} disabled={disabled || !draft.trim()}>
            <Icon name={running ? 'ph-arrow-bend-up-right' : 'ph-arrow-up'} />
          </button>
        )}
      </form>
    </div>
  );
}
