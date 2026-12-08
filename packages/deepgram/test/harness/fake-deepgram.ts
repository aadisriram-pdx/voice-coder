/**
 * Local stand-in for api.deepgram.com: an HTTP server plus a minimal RFC 6455
 * WebSocket server (no deps). The client under test uses its real fetch and
 * the real global WebSocket against it, so handshake, subprotocol auth, binary
 * audio frames and close codes are all exercised for real.
 */
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';

export interface HttpCall {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage['headers'];
  body: Buffer;
}

export type HttpHandler = (call: HttpCall) => { status: number; headers?: Record<string, string>; body?: string | Uint8Array };

export interface WsConnection {
  /** Request path, e.g. /v1/listen or /v1/speak. */
  path: string;
  query: URLSearchParams;
  /** The subprotocol list the client offered. */
  protocols: string[];
  audio: Buffer[];
  controls: Array<{ type: string }>;
  sendJson(msg: unknown): void;
  sendBinary(data: Uint8Array): void;
  /** Close with code; sends a close frame then ends the socket. */
  close(code?: number, reason?: string): void;
  onAudio?: (chunk: Buffer) => void;
  onControl?: (msg: { type: string }) => void;
}

export interface FakeDeepgram {
  baseUrl: string;
  calls: HttpCall[];
  connections: WsConnection[];
  /** Set per test. */
  http: HttpHandler;
  /** Called for each accepted WS connection. */
  onConnection: (conn: WsConnection) => void;
  /** Return false to reject the handshake with 401. */
  authorizeWs: (protocols: string[]) => boolean;
  stop(): Promise<void>;
}

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function frame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  const head = len < 126 ? Buffer.alloc(2) : len < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
  head[0] = 0x80 | opcode;
  if (len < 126) head[1] = len;
  else if (len < 65536) {
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, payload]);
}

/** Parse as many complete client (masked) frames as the buffer holds. */
function parseFrames(buf: Buffer): { frames: Array<{ opcode: number; payload: Buffer }>; rest: Buffer } {
  const frames: Array<{ opcode: number; payload: Buffer }> = [];
  let off = 0;
  while (buf.length - off >= 2) {
    const b0 = buf[off]!;
    const b1 = buf[off + 1]!;
    let len = b1 & 0x7f;
    let p = off + 2;
    if (len === 126) {
      if (buf.length < p + 2) break;
      len = buf.readUInt16BE(p);
      p += 2;
    } else if (len === 127) {
      if (buf.length < p + 8) break;
      len = Number(buf.readBigUInt64BE(p));
      p += 8;
    }
    const masked = (b1 & 0x80) !== 0;
    const maskEnd = p + (masked ? 4 : 0);
    if (buf.length < maskEnd + len) break;
    const payload = Buffer.from(buf.subarray(maskEnd, maskEnd + len));
    if (masked) for (let i = 0; i < len; i++) payload[i]! ^= buf[p + (i % 4)]!;
    frames.push({ opcode: b0 & 0x0f, payload });
    off = maskEnd + len;
  }
  return { frames, rest: buf.subarray(off) };
}

export async function startFakeDeepgram(): Promise<FakeDeepgram> {
  const sockets = new Set<Duplex>();
  const fake: FakeDeepgram = {
    baseUrl: '',
    calls: [],
    connections: [],
    http: () => ({ status: 404, body: '{"err_msg":"no handler"}' }),
    onConnection: () => {},
    authorizeWs: (protocols) => protocols[0] === 'token' || protocols[0] === 'bearer',
    stop: () =>
      new Promise<void>((res) => {
        for (const s of sockets) s.destroy();
        server.close(() => res());
      }),
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x');
      const call: HttpCall = { method: req.method ?? 'GET', path: url.pathname, query: url.searchParams, headers: req.headers, body: Buffer.concat(chunks) };
      fake.calls.push(call);
      const out = fake.http(call);
      res.writeHead(out.status, { 'content-type': 'application/json', ...out.headers });
      res.end(out.body ?? '');
    });
  });

  server.on('upgrade', (req: IncomingMessage, socket: Duplex) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const protocols = String(req.headers['sec-websocket-protocol'] ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!fake.authorizeWs(protocols)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}${GUID}`).digest('base64');
    socket.write(
      ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${accept}`, `Sec-WebSocket-Protocol: ${protocols[0]}`, '', ''].join('\r\n'),
    );

    let closed = false;
    const conn: WsConnection = {
      path: new URL(req.url ?? '/', 'http://x').pathname,
      query: new URL(req.url ?? '/', 'http://x').searchParams,
      protocols,
      audio: [],
      controls: [],
      sendJson: (msg) => {
        if (!closed) socket.write(frame(0x1, Buffer.from(JSON.stringify(msg))));
      },
      sendBinary: (data) => {
        if (!closed) socket.write(frame(0x2, Buffer.from(data)));
      },
      close: (code = 1000, reason = '') => {
        if (closed) return;
        closed = true;
        const p = Buffer.alloc(2 + Buffer.byteLength(reason));
        p.writeUInt16BE(code, 0);
        p.write(reason, 2);
        socket.write(frame(0x8, p));
        socket.end();
      },
    };
    fake.connections.push(conn);

    let pending: Buffer = Buffer.alloc(0);
    socket.on('data', (d: Buffer) => {
      const parsed = parseFrames(Buffer.concat([pending, d]));
      pending = parsed.rest;
      for (const f of parsed.frames) {
        if (f.opcode === 0x2) {
          conn.audio.push(f.payload);
          conn.onAudio?.(f.payload);
        } else if (f.opcode === 0x1) {
          const msg = JSON.parse(f.payload.toString('utf8')) as { type: string };
          conn.controls.push(msg);
          conn.onControl?.(msg);
        } else if (f.opcode === 0x8) {
          const code = f.payload.length >= 2 ? f.payload.readUInt16BE(0) : 1000;
          conn.close(code);
        }
      }
    });
    fake.onConnection(conn);
  });

  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
  fake.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}

/** Deepgram-shaped Results message. */
export function results(text: string, flags: { isFinal?: boolean; speechFinal?: boolean; start?: number; duration?: number } = {}) {
  return {
    type: 'Results',
    is_final: flags.isFinal ?? false,
    speech_final: flags.speechFinal ?? false,
    start: flags.start ?? 0,
    duration: flags.duration ?? 0.5,
    channel: { alternatives: [{ transcript: text, confidence: 0.98 }] },
  };
}
