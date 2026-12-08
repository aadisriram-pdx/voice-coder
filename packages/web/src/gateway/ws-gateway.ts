/**
 * WebSocketGateway — the real AgentGateway, talking to packages/server over
 * /api/agent. Message shapes are imported type-only from the server protocol;
 * the three wire constants are mirrored here (a test asserts they match), so
 * the web bundle has no runtime dependency on server code.
 *
 * State: sessionState follows turn_start / turn_end events (set before the
 * event is re-emitted, so listeners see 'idle' at turn_end). A prompt marks the
 * session running locally right away, so a second prompt fails fast.
 *
 * Disconnects: pending requests reject with GatewayDisconnectedError and the
 * gateway reconnects with backoff, unless the server rejected the access code
 * (close 4401) — then it stays down and reports `unauthorized`.
 */

import type { ClientMessage, ServerMessage } from '@voice-coder/server-protocol';
import {
  GatewayBusyError,
  GatewayDisconnectedError,
  UnknownQuestionError,
  UnknownTurnError,
  type AgentEvent,
  type AgentGateway,
  type ConnectionState,
  type GatewayEvent,
  type GatewayListener,
  type QuestionAnswer,
  type SessionState,
  type TurnResult,
} from './types.ts';

export const WIRE = {
  PROTOCOL: 'voice-coder.v1',
  TOKEN_PREFIX: 'token.',
  SESSION_PREFIX: 'session.',
  CLOSE_UNAUTHORIZED: 4401,
  CLOSE_BAD_SESSION: 4400,
  CLOSE_SERVER_FULL: 4429,
} as const;

export class UnauthorizedError extends Error {
  constructor() {
    super('The access code was rejected.');
    this.name = 'UnauthorizedError';
  }
}

type WebSocketLike = WebSocket;
type WebSocketCtor = new (url: string, protocols?: string | string[]) => WebSocketLike;

export interface WebSocketGatewayOptions {
  /** ws(s)://host/api/agent */
  url: string;
  accessToken: string;
  /** This device's session id (isolated agent, history and workspace on the server). */
  sessionId: string;
  WebSocketImpl?: WebSocketCtor;
  /** Reconnect backoff start (ms); doubles to 10 s. 0 disables reconnecting. */
  reconnectMs?: number;
  onUnauthorized?: () => void;
}

interface Pending {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  resolve(r: any): void;
  reject(e: Error): void;
}

export function base64url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function authProtocols(token: string, sessionId?: string): string[] {
  return [WIRE.PROTOCOL, WIRE.TOKEN_PREFIX + base64url(token), ...(sessionId ? [WIRE.SESSION_PREFIX + sessionId] : [])];
}

export class WebSocketGateway implements AgentGateway {
  #opts: Required<Omit<WebSocketGatewayOptions, 'onUnauthorized'>> & Pick<WebSocketGatewayOptions, 'onUnauthorized'>;
  #ws: WebSocketLike | null = null;
  #connection: ConnectionState = 'disconnected';
  #state: SessionState = 'idle';
  #label = '';
  #listeners = new Set<GatewayListener>();
  #pending = new Map<string, Pending>();
  #seq = 0;
  #backoff: number;
  #retry: ReturnType<typeof setTimeout> | null = null;
  #disposed = false;
  #unauthorized = false;
  #connecting: Promise<void> | null = null;
  /** A turn_start arrived since the last prompt/answer was sent. */
  #turnStarted = false;

  constructor(opts: WebSocketGatewayOptions) {
    this.#opts = { WebSocketImpl: globalThis.WebSocket, reconnectMs: 1500, ...opts };
    this.#backoff = this.#opts.reconnectMs;
  }

  get connection(): ConnectionState {
    return this.#connection;
  }
  get sessionState(): SessionState {
    return this.#state;
  }
  get workspaceLabel(): string {
    return this.#label;
  }
  get unauthorized(): boolean {
    return this.#unauthorized;
  }

  connect(): Promise<void> {
    if (this.#connection === 'connected') return Promise.resolve();
    if (this.#connecting) return this.#connecting;
    this.#connecting = new Promise<void>((resolve, reject) => {
      this.#setConnection('connecting');
      const ws = new this.#opts.WebSocketImpl(this.#opts.url, authProtocols(this.#opts.accessToken, this.#opts.sessionId));
      this.#ws = ws;
      let greeted = false;
      ws.onmessage = (e) => {
        let msg: ServerMessage;
        try {
          msg = JSON.parse(String(e.data)) as ServerMessage;
        } catch {
          return;
        }
        if (msg.type === 'hello') {
          greeted = true;
          this.#label = msg.workspaceLabel;
          this.#state = msg.sessionState;
          this.#backoff = this.#opts.reconnectMs;
          this.#connecting = null;
          this.#setConnection('connected');
          resolve();
          return;
        }
        this.#onMessage(msg);
      };
      ws.onclose = (e) => {
        if (this.#ws !== ws) return;
        this.#ws = null;
        this.#connecting = null;
        const unauthorized = e.code === WIRE.CLOSE_UNAUTHORIZED;
        if (unauthorized) this.#unauthorized = true;
        this.#failPending(unauthorized ? new UnauthorizedError() : new GatewayDisconnectedError());
        this.#state = 'idle';
        this.#setConnection('disconnected');
        if (!greeted) reject(unauthorized ? new UnauthorizedError() : new GatewayDisconnectedError());
        if (unauthorized) this.#opts.onUnauthorized?.();
        else this.#scheduleReconnect();
      };
      ws.onerror = () => {
        /* onclose follows */
      };
    });
    return this.#connecting;
  }

  prompt(text: string): Promise<TurnResult> {
    return this.#request({ type: 'prompt', id: this.#nextId(), text });
  }

  answer(turnId: string, answer: QuestionAnswer): Promise<TurnResult> {
    return this.#request({ type: 'answer', id: this.#nextId(), turnId, answer });
  }

  rewind(turnId: string | null): Promise<void> {
    if (this.#connection !== 'connected') return Promise.reject(new GatewayDisconnectedError());
    if (this.#state === 'running') return Promise.reject(new GatewayBusyError());
    const id = this.#nextId();
    return new Promise<void>((resolve, reject) => {
      this.#pending.set(id, { resolve: () => resolve(), reject: (e) => reject(e instanceof UnknownTurnError ? new UnknownTurnError(turnId) : e) });
      if (!this.#send({ type: 'rewind', id, turnId })) {
        this.#pending.delete(id);
        reject(new GatewayDisconnectedError());
      }
    });
  }

  steer(text: string): boolean {
    if (this.#state !== 'running' || !this.#send({ type: 'steer', id: this.#nextId(), text })) return false;
    return true;
  }

  abort(): boolean {
    if (this.#state !== 'running' || !this.#send({ type: 'abort', id: this.#nextId() })) return false;
    return true;
  }

  subscribe(listener: GatewayListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  dispose(): void {
    this.#disposed = true;
    if (this.#retry) clearTimeout(this.#retry);
    this.#failPending(new GatewayDisconnectedError());
    const ws = this.#ws;
    this.#ws = null;
    ws?.close();
    this.#listeners.clear();
    this.#connection = 'disconnected';
  }

  // ------------------------------------------------------------------

  #request(msg: Extract<ClientMessage, { type: 'prompt' | 'answer' }>): Promise<TurnResult> {
    if (this.#connection !== 'connected') return Promise.reject(new GatewayDisconnectedError());
    if (this.#state === 'running') return Promise.reject(new GatewayBusyError());
    return new Promise<TurnResult>((resolve, reject) => {
      this.#pending.set(msg.id, { resolve, reject });
      if (!this.#send(msg)) {
        this.#pending.delete(msg.id);
        reject(new GatewayDisconnectedError());
        return;
      }
      this.#state = 'running';
      this.#turnStarted = false;
    });
  }

  #onMessage(msg: ServerMessage) {
    switch (msg.type) {
      case 'event': {
        const e: AgentEvent = msg.event;
        if (e.type === 'turn_start') {
          this.#state = 'running';
          this.#turnStarted = true;
        }
        if (e.type === 'turn_end') this.#state = 'idle';
        this.#emit(e);
        return;
      }
      case 'result':
        this.#settle(msg.id, (p) => p.resolve(msg.result));
        return;
      case 'error':
        this.#settle(msg.id, (p) => {
          if (msg.code === 'busy') p.reject(new GatewayBusyError());
          else if (msg.code === 'unknown_turn') p.reject(new UnknownTurnError(null));
          else if (msg.code === 'unknown_question') p.reject(new UnknownQuestionError(msg.message.replace(/^.*turn /, '').replace(/\.$/, '')));
          else p.reject(new Error(msg.message));
        });
        // The request was refused before any turn started: undo the optimistic 'running'.
        if (msg.code !== 'busy' && !this.#turnStarted) this.#state = 'idle';
        return;
      case 'ack':
        this.#settle(msg.id, (p) => p.resolve(undefined)); // only rewind waits on an ack
        return;
      case 'rewound':
        this.#emit({ type: 'rewound', turnId: msg.turnId });
        return;
      case 'hello':
        return;
    }
  }

  #settle(id: string, fn: (p: Pending) => void) {
    const p = this.#pending.get(id);
    if (!p) return;
    this.#pending.delete(id);
    fn(p);
  }

  #failPending(err: Error) {
    const all = [...this.#pending.values()];
    this.#pending.clear();
    for (const p of all) p.reject(err);
  }

  #send(msg: ClientMessage): boolean {
    const ws = this.#ws;
    if (!ws || ws.readyState !== 1) return false;
    ws.send(JSON.stringify(msg));
    return true;
  }

  #scheduleReconnect() {
    if (this.#disposed || this.#opts.reconnectMs <= 0) return;
    const wait = this.#backoff;
    this.#backoff = Math.min(this.#backoff * 2, 10_000);
    this.#retry = setTimeout(() => {
      this.#retry = null;
      this.connect().catch(() => {
        /* onclose already scheduled the next attempt */
      });
    }, wait);
  }

  #setConnection(state: ConnectionState) {
    this.#connection = state;
    this.#emit({ type: 'connection', state });
  }

  #emit(e: GatewayEvent) {
    for (const l of [...this.#listeners]) l(e);
  }

  #nextId(): string {
    return `c${++this.#seq}`;
  }
}
