/**
 * The app server. One HTTP server, three jobs:
 *   GET  /healthz        liveness (no auth) — Railway health check
 *   GET  /api/session    auth probe: SessionInfo with a valid token, 401 otherwise
 *   POST /api/tts        Deepgram TTS proxy (auth)
 *   POST /api/recap      recap summary by the fast model (auth; middleware prefetch)
 *   WS   /api/agent      agent gateway (auth via subprotocol; see protocol.ts)
 *   WS   /api/stt        Deepgram live STT relay (auth via subprotocol)
 *   GET  *               the built web app, SPA fallback to index.html
 *
 * Everything is injected (session, Deepgram base URLs, web dist dir), so tests
 * start a real server on port 0 with a scripted model and a fake Deepgram.
 */

import { timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { AgentHub, type SessionPort } from './agent-hub.ts';
import { handleTts, json, relayStt, type DeepgramOptions } from './deepgram.ts';
import { handleRecap, type RecapSummarizerFn } from './recap.ts';
import { CLOSE_UNAUTHORIZED, PROTOCOL, TOKEN_PROTOCOL_PREFIX, type SessionInfo } from './protocol.ts';

export interface AppServerOptions {
  accessToken: string;
  session: SessionPort;
  workspaceLabel: string;
  webDist: string;
  /** null disables /api/tts and /api/stt (503). */
  deepgram: Omit<DeepgramOptions, 'apiKey'> & { apiKey: string | null };
  /** null disables /api/recap (503); clients then use deterministic recaps only. */
  recap?: RecapSummarizerFn | null;
}

export interface AppServer {
  server: Server;
  hub: AgentHub;
  close(): Promise<void>;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.webmanifest': 'application/manifest+json',
};

/** Token from `Authorization: Bearer …` (HTTP) or the `token.<b64url>` subprotocol (WS). */
export function presentedToken(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) return auth.slice(7).trim();
  const protos = (req.headers['sec-websocket-protocol'] ?? '').split(',').map((p) => p.trim());
  const t = protos.find((p) => p.startsWith(TOKEN_PROTOCOL_PREFIX));
  if (!t) return null;
  try {
    return Buffer.from(t.slice(TOKEN_PROTOCOL_PREFIX.length), 'base64url').toString('utf8');
  } catch {
    return null;
  }
}

export function tokenMatches(expected: string, given: string | null): boolean {
  if (!given) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createAppServer(opts: AppServerOptions): AppServer {
  const hub = new AgentHub(opts.session, opts.workspaceLabel);
  const authed = (req: IncomingMessage) => tokenMatches(opts.accessToken, presentedToken(req));
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 4 * 1024 * 1024,
    handleProtocols: (protocols) => (protocols.has(PROTOCOL) ? PROTOCOL : false),
  });

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    const path = url.pathname;
    setSecurityHeaders(res);

    if (path === '/healthz') return json(res, 200, { ok: true });
    if (path.startsWith('/api/')) {
      if (!authed(req)) return json(res, 401, { error: 'Access code required.' });
      if (path === '/api/session' && req.method === 'GET') {
        const info: SessionInfo = { workspaceLabel: opts.workspaceLabel, deepgram: !!opts.deepgram.apiKey, recap: !!opts.recap };
        return json(res, 200, info);
      }
      if (path === '/api/tts' && req.method === 'POST') {
        if (!opts.deepgram.apiKey) return json(res, 503, { error: 'DEEPGRAM_API_KEY is not set on the server.' });
        void handleTts(req, res, { ...opts.deepgram, apiKey: opts.deepgram.apiKey });
        return;
      }
      if (path === '/api/recap' && req.method === 'POST') {
        if (!opts.recap) return json(res, 503, { error: 'Recap summaries are not configured.' });
        void handleRecap(req, res, opts.recap);
        return;
      }
      return json(res, 404, { error: 'Not found.' });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Method not allowed.' });
    serveStatic(opts.webDist, path, res);
  });

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = new URL(req.url ?? '/', 'http://local').pathname;
    if (path !== '/api/agent' && path !== '/api/stt') return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (!authed(req)) return ws.close(CLOSE_UNAUTHORIZED, 'Access code required.');
      if (path === '/api/agent') return attachAgent(ws, hub);
      if (!opts.deepgram.apiKey) return ws.close(1011, 'DEEPGRAM_API_KEY is not set on the server.');
      relayStt(ws, { ...opts.deepgram, apiKey: opts.deepgram.apiKey });
    });
  });

  return {
    server,
    hub,
    close: () =>
      new Promise((resolve) => {
        for (const c of wss.clients) c.terminate();
        wss.close();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function attachAgent(ws: WebSocket, hub: AgentHub) {
  const send = (m: unknown) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m));
  };
  const detach = hub.attach(send);
  ws.on('message', (data, isBinary) => {
    if (!isBinary) hub.handle(data.toString(), send);
  });
  ws.on('close', detach);
  ws.on('error', detach);
}

function serveStatic(root: string, urlPath: string, res: ServerResponse) {
  let rel: string;
  try {
    rel = normalize(decodeURIComponent(urlPath)).replace(/^([/\\])+/, '');
  } catch {
    return json(res, 400, { error: 'Bad path.' });
  }
  let file = join(root, rel);
  if (!file.startsWith(root + sep) && file !== root) return json(res, 403, { error: 'Forbidden.' });
  const isFile = (p: string) => existsSync(p) && statSync(p).isFile();
  if (!isFile(file)) {
    // SPA fallback for routes; real asset misses are 404s.
    if (extname(rel)) return json(res, 404, { error: 'Not found.' });
    file = join(root, 'index.html');
    if (!isFile(file)) return json(res, 503, { error: 'Web app is not built. Run `npm run build -w @voice-coder/web`.' });
  }
  const hashed = /[/\\]assets[/\\]/.test(file);
  res.writeHead(200, {
    'Content-Type': MIME[extname(file)] ?? 'application/octet-stream',
    'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  createReadStream(file).pipe(res);
}

function setSecurityHeaders(res: ServerResponse) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'microphone=(self)');
}
