/**
 * Access code handling. The server runs shell commands, so every API call
 * carries a shared access code (APP_ACCESS_TOKEN on the server). The browser
 * keeps it in localStorage (per-device convenience; wrapped because storage
 * can be unavailable) and can take it once from `?code=` in the URL.
 */

import type { SessionInfo } from '@voice-coder/server-protocol';

const KEY = 'voice-coder.accessCode';

export const accessCodeStore = {
  get(): string | null {
    try {
      return localStorage.getItem(KEY);
    } catch {
      return null;
    }
  },
  set(code: string): void {
    try {
      localStorage.setItem(KEY, code);
    } catch {
      /* private mode: the code lives for this page only */
    }
  },
  clear(): void {
    try {
      localStorage.removeItem(KEY);
    } catch {
      /* ignore */
    }
  },
};

export type AccessResult = { ok: true; info: SessionInfo } | { ok: false; reason: 'unauthorized' | 'unreachable' };

export async function checkAccess(origin: string, code: string, fetchImpl: typeof fetch = fetch): Promise<AccessResult> {
  try {
    const r = await fetchImpl(`${origin}/api/session`, { headers: { Authorization: `Bearer ${code}` } });
    if (r.status === 401) return { ok: false, reason: 'unauthorized' };
    if (!r.ok) return { ok: false, reason: 'unreachable' };
    return { ok: true, info: (await r.json()) as SessionInfo };
  } catch {
    return { ok: false, reason: 'unreachable' };
  }
}

/** Takes `?code=` from the URL (then removes it so it doesn't linger in history). */
export function takeCodeFromUrl(): string | null {
  const url = new URL(window.location.href);
  const code = url.searchParams.get('code');
  if (!code) return null;
  url.searchParams.delete('code');
  window.history.replaceState(null, '', url.toString());
  return code;
}
