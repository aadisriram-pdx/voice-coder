/**
 * Demo sessions (session id `demo-…`, made by the web app's demo mode) start
 * from a small starter project instead of an empty workspace, so each demo
 * step is a short edit. Other sessions are untouched.
 *
 *   seedDemoWorkspace(id, cwd)  copies demo-seed/f1 into an EMPTY workspace
 *                               (a resumed session keeps its files) and
 *                               returns the agent's extra instructions;
 *                               null for non-demo sessions.
 *
 * Call it before the first checkpoint, so rewind's "start" includes the starter.
 */
import { cpSync, existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEMO_SESSION_PREFIX = 'demo-';
export const DEMO_SEED_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../demo-seed/f1');

export const DEMO_AGENT_NOTE = `This is a live demo session. The workspace already holds a starter F1 tracker: a static page (index.html, styles.css, app.js) and data.js with dummy data for drivers and their career stats, the season calendar, the last race, the next race and news. Build on it:
- First turn: no driver is chosen yet (favoriteDriverId is null). Before building anything, ask the user which driver to follow with ask_user: three drivers from data.js, one recommended. Do not pick a driver yourself and do not ask in the voice response. Build only after the answer.
- Keep it a static page. No npm install, no frameworks, no build step, no servers, no tests.
- Use the dummy data in data.js; never call real APIs.
- Make small, direct edits; read only the files you need.
- Each turn should take a few tool calls at most.`;

export function isDemoSession(id: string): boolean {
  return id.startsWith(DEMO_SESSION_PREFIX);
}

export function seedDemoWorkspace(id: string, cwd: string, seedDir: string = DEMO_SEED_DIR): string | null {
  if (!isDemoSession(id)) return null;
  const empty = !existsSync(cwd) || readdirSync(cwd).length === 0;
  if (empty && existsSync(seedDir)) cpSync(seedDir, cwd, { recursive: true });
  return DEMO_AGENT_NOTE;
}
