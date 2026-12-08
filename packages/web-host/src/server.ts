/**
 * The web host (front-end service). Serves the built web app and the small
 * helpers the client-side middleware needs that require secrets:
 *   GET  /healthz              liveness
 *   GET  /api/config           where the agent server is; which helpers are on
 *   GET  /api/deepgram/token   short-lived Deepgram token (browser streams audio to Deepgram itself)
 *   POST /api/recap            recap summary (Sonnet 5.5, medium effort)
 *   POST /api/ack              instant "starting on it" sentence (client model)
 *   POST /api/progress         spoken progress update while the agent works (client model)
 *   GET  *                     web app, SPA fallback
 * No agent and no audio pass through here.
 */

import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import type { DeepgramToken, HostConfig } from './api.ts';
import { bearer, json, tokenMatches } from './http.ts';
import { handleAck, type AckWriterFn } from './ack.ts';
import { handleProgress, type ProgressWriterFn } from './progress.ts';
import { handleRecap, type RecapSummarizerFn } from './recap.ts';

export interface WebHostOptions {
  accessToken: string;
  webDist: string;
  agentUrl: string;
  /** Mints a short-lived Deepgram token; null when no Deepgram key is configured. */
  deepgramToken: (() => Promise<DeepgramToken>) | null;
  recap: RecapSummarizerFn | null;
  /** Writes the instant "starting on it" sentence; null without an Anthropic key. */
  ack?: AckWriterFn | null;
  /** Writes spoken progress updates; null without an Anthropic key. */
  progress?: ProgressWriterFn | null;
}

export interface WebHost {
  server: Server;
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

export function createWebHost(opts: WebHostOptions): WebHost {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = new URL(req.url ?? '/', 'http://local').pathname;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'microphone=(self)');

    if (path === '/healthz') return json(res, 200, { ok: true });
    if (path.startsWith('/api/')) {
      if (!tokenMatches(opts.accessToken, bearer(req))) return json(res, 401, { error: 'Access code required.' });
      if (path === '/api/config' && req.method === 'GET') {
        const cfg: HostConfig = { agentUrl: opts.agentUrl, deepgram: !!opts.deepgramToken, recap: !!opts.recap, ack: !!opts.ack, progress: !!opts.progress };
        return json(res, 200, cfg);
      }
      if (path === '/api/deepgram/token' && req.method === 'GET') {
        if (!opts.deepgramToken) return json(res, 503, { error: 'No Deepgram key is configured.' });
        opts.deepgramToken().then(
          (t) => json(res, 200, t),
          () => json(res, 502, { error: 'Could not get a Deepgram token.' }),
        );
        return;
      }
      if (path === '/api/recap' && req.method === 'POST') {
        if (!opts.recap) return json(res, 503, { error: 'Recap summaries are not configured.' });
        void handleRecap(req, res, opts.recap);
        return;
      }
      if (path === '/api/progress' && req.method === 'POST') {
        if (!opts.progress) return json(res, 503, { error: 'Progress updates are not configured.' });
        void handleProgress(req, res, opts.progress);
        return;
      }
      if (path === '/api/ack' && req.method === 'POST') {
        if (!opts.ack) return json(res, 503, { error: 'Acknowledgements are not configured.' });
        void handleAck(req, res, opts.ack);
        return;
      }
      return json(res, 404, { error: 'Not found.' });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Method not allowed.' });
    serveStatic(opts.webDist, path, res);
  });

  return {
    server,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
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
