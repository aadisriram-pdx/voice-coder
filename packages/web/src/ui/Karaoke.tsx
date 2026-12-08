import { useLayoutEffect, useMemo, useRef } from 'react';
import { anchorIndex, type KaraokeLine } from '../conversation/karaoke.ts';
import { Icon } from './bits.tsx';

/**
 * Lyrics view. The active line is pinned at `anchor` (fraction of the viewport
 * height); everything else scrolls by a transform, so nothing is user-scrollable
 * and the eye always lands in the same place.
 */
export function Karaoke({ lines, fontSize, anchor, highlight = 'word' }: { lines: KaraokeLine[]; fontSize: number; anchor: number; highlight?: 'word' | 'line' }) {
  const vp = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const focus = useMemo(() => Math.max(0, anchorIndex(lines)), [lines]);

  useLayoutEffect(() => {
    const v = vp.current;
    const el = inner.current?.children[focus] as HTMLElement | undefined;
    if (!v || !inner.current) return;
    const y = el ? Math.round(v.clientHeight * anchor - el.offsetTop) : 0;
    inner.current.style.transform = `translateY(${y}px)`;
  });

  return (
    <div className="lyrics-vp" ref={vp} data-testid="karaoke">
      <div className="lyrics" ref={inner}>
        {lines.length === 0 ? (
          <div className="lyric-line" data-state="active">
            <div className="lyric-words" style={{ fontSize }}>What should we build?</div>
            <div className="lyric-hint">Tap the orb and describe a change.</div>
          </div>
        ) : (
          lines.map((l) => <Line key={l.id} line={l} fontSize={fontSize} highlight={highlight} />)
        )}
      </div>
    </div>
  );
}

function Line({ line, fontSize, highlight }: { line: KaraokeLine; fontSize: number; highlight: 'word' | 'line' }) {
  const common = { 'data-testid': 'karaoke-line', 'data-kind': line.kind, 'data-state': line.state } as const;
  switch (line.kind) {
    case 'you':
      return (
        <div className="lyric-line you" {...common}>
          <div className="lyric-label">{line.label}</div>
          <div className="lyric-words you-words" style={{ fontSize: Math.round(fontSize * 0.7) }}>
            {line.text}
          </div>
        </div>
      );
    case 'tool':
      return (
        <div className="lyric-line tool" {...common}>
          <Icon name={line.icon} className="accent" />
          <span className="lyric-tool-text">{line.text}</span>
          <span className="lyric-tool-result">{line.result}</span>
        </div>
      );
    case 'sentence':
      return (
        <div className="lyric-line" {...common}>
          <div className="lyric-words" style={{ fontSize }}>
            {line.words.map((w, i) => (
              <span key={i} className={highlight === 'word' && i >= line.lit ? 'unlit' : ''}>
                {w}{' '}
              </span>
            ))}
          </div>
        </div>
      );
    case 'code':
      return (
        <div className="lyric-line code" {...common} data-reading={line.reading}>
          <div className="code-card">
            <div className="code-card-head">
              <Icon name="ph-code" className="accent" />
              <span className="code-file">{line.block.file}</span>
              {line.reading && <span className="code-status">On screen · not read aloud</span>}
            </div>
            <div className="code-card-body">
              {line.block.lines.map((t, i) => (
                <div key={i}>{t || ' '}</div>
              ))}
            </div>
          </div>
        </div>
      );
  }
}
