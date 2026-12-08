/**
 * Starts the real agent server on an ephemeral port: a real SessionRegistry
 * creating real AgentSessions (fake model, real tools) in per-session temp
 * workspaces.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentSession } from '@voice-coder/coding-agent';
import { createAgentServer, SessionRegistry, type AgentServer } from '../../src/index.ts';
import { fakeModel } from './fake-model.ts';

export const ACCESS = 'test-access-code-0123456789';

export interface Harness {
  app: AgentServer;
  sessions: SessionRegistry;
  /** ws://127.0.0.1:<port> */
  wsOrigin: string;
  httpOrigin: string;
  root: string;
  workspaceOf(id: string): string;
  close(): Promise<void>;
}

export async function startAgent(
  opts: { modelDelayMs?: number; port?: number; maxSessions?: number; idleMs?: number; now?: () => number } = {},
): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'vc-agent-server-'));
  const workspaceOf = (id: string) => join(root, id);
  const sessions = new SessionRegistry({
    ...(opts.maxSessions ? { maxSessions: opts.maxSessions } : {}),
    ...(opts.idleMs !== undefined ? { idleMs: opts.idleMs } : {}),
    ...(opts.now ? { now: opts.now } : {}),
    create: (id) => {
      const cwd = workspaceOf(id);
      mkdirSync(cwd, { recursive: true });
      writeFileSync(join(cwd, 'README.md'), `# workspace ${id}\n`);
      const session = new AgentSession({ cwd, model: fakeModel(opts.modelDelayMs ? { delayMs: opts.modelDelayMs } : {}), voiceFallback: 'heuristic' });
      return { session, workspaceLabel: 'demo-workspace', dispose: () => session.abort() };
    },
  });
  const app = createAgentServer({ accessToken: ACCESS, sessions, reapEveryMs: 0 });
  await new Promise<void>((r) => app.server.listen(opts.port ?? 0, '127.0.0.1', r));
  const port = (app.server.address() as AddressInfo).port;
  return {
    app,
    sessions,
    wsOrigin: `ws://127.0.0.1:${port}`,
    httpOrigin: `http://127.0.0.1:${port}`,
    root,
    workspaceOf,
    close: async () => {
      await app.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
