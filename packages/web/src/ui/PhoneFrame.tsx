import type { ReactNode } from 'react';
import { Icon } from './bits.tsx';

/**
 * 6.1" phone at CSS-pixel scale (390 x 844). Pure chrome from the design:
 * 54px corners, status bar with island, home indicator. Content fills the screen.
 */
export function PhoneFrame({ children }: { children: ReactNode }) {
  return (
    <div className="phone" data-testid="phone">
      <div className="phone-screen" data-testid="phone-screen">
        <div className="status-bar" aria-hidden="true">
          <span>9:41</span>
          <span className="island" />
          <span className="status-icons">
            <Icon name="ph-cell-signal-full" fill />
            <Icon name="ph-wifi-high" />
            <Icon name="ph-battery-full" fill />
          </span>
        </div>
        {children}
        <div className="home-indicator" aria-hidden="true" />
      </div>
    </div>
  );
}
