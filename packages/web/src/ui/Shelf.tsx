import { useState } from 'react';
import type { AppController, AppState } from '../app/controller.ts';
import { Icon } from './bits.tsx';

/** "Stash · N" tag that opens this device's stash (newest first). Hidden while it is empty. */
export function ShelfButton({ state, controller }: { state: AppState; controller: AppController }) {
  const [open, setOpen] = useState(false);
  const items = state.shelf;
  if (items.length === 0 && !open) return null;
  return (
    <span className="shelf-anchor">
      <button className="tag tag-outline" data-testid="shelf-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="ph-archive-box" />
        Stash · {items.length}
      </button>
      {open && (
        <div className="card elev-md shelf-panel" data-testid="shelf-panel" role="dialog" aria-label="Stash">
          <div className="card-kicker">Stash · this device</div>
          {items.length === 0 && <div className="shelf-empty">Nothing stashed. Say “… stash this”.</div>}
          {[...items].reverse().map((it) => (
            <div className="shelf-item" data-testid="shelf-item" key={it.at}>
              <span className="shelf-text">{it.text}</span>
              <span className="shelf-time">{new Date(it.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span>
              <button className="shelf-remove" aria-label="Remove from stash" onClick={() => controller.removeFromShelf(it.at)}>
                <Icon name="ph-x" />
              </button>
            </div>
          ))}
        </div>
      )}
    </span>
  );
}
