/**
 * The agent server: the coding agent and nothing else.
 *   GET /healthz      liveness (no auth) — Railway health check
 *   WS  /api/agent    agent gateway (auth + session via subprotocols; protocol.ts)
 * Speech, the web app and the middleware live on the client side (web-host).
 *
 * Sessions are isolated by id (SessionRegistry). Everything is injected, so
 * tests run a real server on port 0 with a fake model.
 */

import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  CLOSE_BAD_SESSION,
  CLOSE_SERVER_FULL,
  CLOSE_UNAUTHORIZED,
  PROTOCOL,
  SESSION_ID,
  SESSION_PROTOCOL_PREFIX,
  TOKEN_PROTOCOL_PREFIX,
} from './protocol.ts';
import type { SessionRegistry } from './sessions.ts';

export interface AgentServerOptions {
  accessToken: string;
  sessions: SessionRegistry;
  /** How often idle sessions are reaped (default 60 s; 0 disables). */
  reapEveryMs?: number;
}

export interface AgentServer {
  server: Server;
  sessions: SessionRegistry;
  close(): Promise<void>;
}

function protocols(req: IncomingMessage): string[] {
  return (req.headers['sec-websocket-protocol'] ?? '').split(',').map((p) => p.trim());
}

function decoded(req: IncomingMessage, prefix: string): string | null {
  const p = protocols(req).find((x) => x.startsWith(prefix));
  if (!p) return null;
  try {
    return Buffer.from(p.slice(prefix.length), 'base64url').toString('utf8');
  } catch {
    return null;
  }
}

/** Access code from `Authorization: Bearer …` or the `token.<b64url>` subprotocol. */
export function presentedToken(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) return auth.slice(7).trim();
  return decoded(req, TOKEN_PROTOCOL_PREFIX);
}

/** Session id from the `session.<id>` subprotocol (sent as-is: ids are subprotocol-safe). */
export function presentedSession(req: IncomingMessage): string | null {
  const p = protocols(req).find((x) => x.startsWith(SESSION_PROTOCOL_PREFIX));
  const id = p?.slice(SESSION_PROTOCOL_PREFIX.length) ?? null;
  return id && SESSION_ID.test(id) ? id : null;
}

export function tokenMatches(expected: string, given: string | null): boolean {
  if (!given) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createAgentServer(opts: AgentServerOptions): AgentServer {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 1024 * 1024,
    handleProtocols: (p) => (p.has(PROTOCOL) ? PROTOCOL : false),
  });

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = new URL(req.url ?? '/', 'http://local').pathname;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (path === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return void res.end(JSON.stringify({ ok: true, sessions: opts.sessions.size }));
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"error":"Not found."}');
  });

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (new URL(req.url ?? '/', 'http://local').pathname !== '/api/agent') return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (!tokenMatches(opts.accessToken, presentedToken(req))) return ws.close(CLOSE_UNAUTHORIZED, 'Access code required.');
      const id = presentedSession(req);
      if (!id) return ws.close(CLOSE_BAD_SESSION, 'A session id is required.');
      attach(ws, id, opts.sessions);
    });
  });

  const reaper = opts.reapEveryMs === 0 ? null : setInterval(() => opts.sessions.reap(), opts.reapEveryMs ?? 60_000);
  reaper?.unref();

  return {
    server,
    sessions: opts.sessions,
    close: () =>
      new Promise((resolve) => {
        if (reaper) clearInterval(reaper);
        for (const c of wss.clients) c.terminate();
        wss.close();
        opts.sessions.clear();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function attach(ws: WebSocket, id: string, sessions: SessionRegistry) {
  const send = (m: unknown) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m));
  };
  const r = sessions.attach(id, send);
  if (!r.ok) return ws.close(CLOSE_SERVER_FULL, 'Too many active sessions. Try again later.');
  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    sessions.touch(id);
    r.hub.handle(data.toString(), send);
  });
  ws.on('close', r.detach);
  ws.on('error', r.detach);
}
