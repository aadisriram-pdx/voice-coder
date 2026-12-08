import type { ReactNode } from 'react';

/**
 * The app's screen. On a phone it is the whole viewport (safe areas honoured).
 * On a wide screen it is a 390 x 844 phone-sized panel, so desktop use matches
 * the mobile layout the design targets.
 */
export function PhoneFrame({ children }: { children: ReactNode }) {
  return (
    <div className="phone" data-testid="phone">
      <div className="phone-screen" data-testid="phone-screen">
        {children}
      </div>
    </div>
  );
}
