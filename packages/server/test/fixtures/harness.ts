/**
 * Starts the real app server on an ephemeral port with a real AgentSession
 * (fake model, real tools, temp workspace) and, optionally, a fake Deepgram
 * (HTTP + WS on another ephemeral port).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentSession } from '@voice-coder/coding-agent';
import { WebSocketServer, type WebSocket } from 'ws';
import { createAppServer, createRecapSummarizer, type AppServer } from '../../src/index.ts';
import { fakeModel, fakeRecapModel } from './fake-model.ts';

export const ACCESS = 'test-access-code-0123456789';
export const DG_KEY = 'fake-deepgram-key';

export interface FakeDeepgram {
  httpBase: string;
  wsBase: string;
  ttsRequests: Array<{ auth: string | undefined; query: string; body: string }>;
  sttConnections: Array<{ auth: string | undefined; query: string; received: Array<Buffer | string> }>;
  ttsStatus: number;
  close(): Promise<void>;
}

export async function startFakeDeepgram(): Promise<FakeDeepgram> {
  const fake: FakeDeepgram = {
    httpBase: '',
    wsBase: '',
    ttsRequests: [],
    sttConnections: [],
    ttsStatus: 200,
    close: async () => {},
  };
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      fake.ttsRequests.push({ auth: req.headers.authorization, query: (req.url ?? '').split('?')[1] ?? '', body });
      if (fake.ttsStatus !== 200) {
        res.writeHead(fake.ttsStatus, { 'Content-Type': 'application/json' });
        return res.end('{"err_msg":"upstream detail with request id"}');
      }
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      res.end(Buffer.from('ID3fake-mp3-bytes'));
    });
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
    const conn = { auth: req.headers.authorization, query: (req.url ?? '').split('?')[1] ?? '', received: [] as Array<Buffer | string> };
    fake.sttConnections.push(conn);
    ws.on('message', (data, isBinary) => {
      conn.received.push(isBinary ? (data as Buffer) : data.toString());
      if (isBinary) {
        ws.send(JSON.stringify({ type: 'Results', is_final: false, channel: { alternatives: [{ transcript: 'run the' }] } }));
        ws.send(JSON.stringify({ type: 'Results', is_final: true, speech_final: true, channel: { alternatives: [{ transcript: 'run the tests' }] } }));
        ws.send(JSON.stringify({ type: 'UtteranceEnd' }));
      } else if (data.toString().includes('CloseStream')) ws.close(1000);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  fake.httpBase = `http://127.0.0.1:${port}`;
  fake.wsBase = `ws://127.0.0.1:${port}`;
  fake.close = () =>
    new Promise((r) => {
      for (const c of wss.clients) c.terminate();
      wss.close();
      server.close(() => r());
      server.closeAllConnections();
    });
  return fake;
}

export interface Harness {
  app: AppServer;
  session: AgentSession;
  origin: string;
  wsOrigin: string;
  workspace: string;
  webDist: string;
  deepgram: FakeDeepgram | null;
  close(): Promise<void>;
}

export async function startApp(opts: { deepgram?: boolean; modelDelayMs?: number; port?: number; webDist?: string; recap?: boolean } = {}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'vc-server-'));
  const workspace = join(root, 'workspace');
  const webDist = join(root, 'dist');
  mkdirSync(join(webDist, 'assets'), { recursive: true });
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'README.md'), '# demo\n');
  writeFileSync(join(webDist, 'index.html'), '<!doctype html><title>Voice Coder</title><div id="root"></div>');
  writeFileSync(join(webDist, 'assets', 'app-abc123.js'), 'console.log(1)');

  const deepgram = opts.deepgram ? await startFakeDeepgram() : null;
  const session = new AgentSession({ cwd: workspace, model: fakeModel(opts.modelDelayMs ? { delayMs: opts.modelDelayMs } : {}), voiceFallback: 'heuristic' });
  const app = createAppServer({
    accessToken: ACCESS,
    session,
    workspaceLabel: 'demo-workspace',
    webDist: opts.webDist ?? webDist,
    recap: opts.recap === false ? null : createRecapSummarizer(fakeRecapModel()),
    deepgram: deepgram ? { apiKey: DG_KEY, httpBase: deepgram.httpBase, wsBase: deepgram.wsBase } : { apiKey: null },
  });
  await new Promise<void>((r) => app.server.listen(opts.port ?? 0, '127.0.0.1', r));
  const port = (app.server.address() as AddressInfo).port;
  return {
    app,
    session,
    origin: `http://127.0.0.1:${port}`,
    wsOrigin: `ws://127.0.0.1:${port}`,
    workspace,
    webDist,
    deepgram,
    close: async () => {
      await app.close();
      await deepgram?.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
