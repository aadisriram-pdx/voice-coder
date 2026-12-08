/**
 * Access code handling. The server runs shell commands, so every API call
 * carries a shared access code (APP_ACCESS_TOKEN on the server). The browser
 * keeps it in localStorage (per-device convenience; wrapped because storage
 * can be unavailable) and can take it once from `?code=` in the URL.
 */

import type { HostConfig } from '@voice-coder/web-host-api';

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

export type AccessResult = { ok: true; info: HostConfig } | { ok: false; reason: 'unauthorized' | 'unreachable' };

export async function checkAccess(origin: string, code: string, fetchImpl: typeof fetch = fetch): Promise<AccessResult> {
  try {
    const r = await fetchImpl(`${origin}/api/config`, { headers: { Authorization: `Bearer ${code}` } });
    if (r.status === 401) return { ok: false, reason: 'unauthorized' };
    if (!r.ok) return { ok: false, reason: 'unreachable' };
    return { ok: true, info: (await r.json()) as HostConfig };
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

const SESSION_KEY = 'voice-coder.sessionId';

/** This device's agent session id: created once, kept so reconnects resume the same session. */
export function deviceSessionId(): string {
  try {
    const saved = localStorage.getItem(SESSION_KEY);
    if (saved && /^[A-Za-z0-9_-]{8,64}$/.test(saved)) return saved;
  } catch {
    /* storage unavailable: a fresh id per page */
  }
  const id = crypto.randomUUID().replace(/-/g, '');
  try {
    localStorage.setItem(SESSION_KEY, id);
  } catch {
    /* ignore */
  }
  return id;
}

/** Short-lived Deepgram tokens from the web host, reused until shortly before expiry. */
export function deepgramTokens(origin: string, code: string, fetchImpl: typeof fetch = fetch, now: () => number = Date.now): () => Promise<string> {
  let cached: { token: string; until: number } | null = null;
  return async () => {
    if (cached && now() < cached.until) return cached.token;
    const r = await fetchImpl(`${origin}/api/deepgram/token`, { headers: { Authorization: `Bearer ${code}` } });
    if (!r.ok) throw new Error(`deepgram token ${r.status}`);
    const t = (await r.json()) as { accessToken: string; expiresIn: number };
    cached = { token: t.accessToken, until: now() + Math.max(0, t.expiresIn - 15) * 1000 };
    return t.accessToken;
  };
}
