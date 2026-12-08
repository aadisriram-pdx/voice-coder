/**
 * SessionRegistry: session isolation for the agent server. One AgentHub (and
 * so one agent, history and workspace) per client-chosen session id.
 *
 *   attach(id)  existing id -> resume (same agent, same history)
 *               new id      -> create via the factory, if under maxSessions
 *                              (idle sessions are reaped first to make room)
 *   reap()      drops sessions with no clients, not running, idle > idleMs
 *
 * Two people (or two phones) with different ids never share an agent, a turn
 * lock, or a workspace directory.
 */

import { AgentHub, type RewindSupport, type Send, type SessionPort } from './agent-hub.ts';

export interface CreatedSession {
  session: SessionPort;
  workspaceLabel: string;
  /** Called when the session is reaped (abort work, release resources). */
  dispose?: () => void;
  /** Checkpoints + reseeding: enables rewind for this session. */
  rewind?: RewindSupport;
}

export type SessionFactory = (id: string) => CreatedSession;

interface Entry {
  hub: AgentHub;
  created: CreatedSession;
  clients: number;
  lastActive: number;
}

export type AttachResult = { ok: true; hub: AgentHub; resumed: boolean; detach: () => void } | { ok: false; reason: 'full' };

export class SessionRegistry {
  readonly #create: SessionFactory;
  readonly #max: number;
  readonly #idleMs: number;
  readonly #now: () => number;
  readonly #entries = new Map<string, Entry>();

  constructor(opts: { create: SessionFactory; maxSessions?: number; idleMs?: number; now?: () => number }) {
    this.#create = opts.create;
    this.#max = opts.maxSessions ?? 20;
    this.#idleMs = opts.idleMs ?? 60 * 60_000;
    this.#now = opts.now ?? Date.now;
  }

  get size(): number {
    return this.#entries.size;
  }

  has(id: string): boolean {
    return this.#entries.has(id);
  }

  attach(id: string, send: Send): AttachResult {
    let entry = this.#entries.get(id);
    const resumed = !!entry;
    if (!entry) {
      if (this.#entries.size >= this.#max) this.reap();
      if (this.#entries.size >= this.#max) return { ok: false, reason: 'full' };
      const created = this.#create(id);
      const e = { created, clients: 0, lastActive: this.#now() } as Entry;
      e.hub = new AgentHub(created.session, created.workspaceLabel, { rewind: created.rewind ?? null, onActivity: () => (e.lastActive = this.#now()) });
      this.#entries.set(id, e);
      entry = e;
    }
    const e = entry;
    e.clients++;
    e.lastActive = this.#now();
    const detachHub = e.hub.attach(send, { sessionId: id, resumed });
    let detached = false;
    return {
      ok: true,
      hub: e.hub,
      resumed,
      detach: () => {
        if (detached) return;
        detached = true;
        detachHub();
        e.clients--;
        e.lastActive = this.#now();
      },
    };
  }

  /** Marks activity (a message arrived). */
  touch(id: string): void {
    const e = this.#entries.get(id);
    if (e) e.lastActive = this.#now();
  }

  /** Removes idle, unattached, not-running sessions. Returns how many were removed. */
  reap(): number {
    let n = 0;
    for (const [id, e] of this.#entries) {
      if (e.clients > 0 || e.hub.session.state === 'running') continue;
      if (this.#now() - e.lastActive < this.#idleMs) continue;
      e.hub.session.abort();
      e.created.dispose?.();
      e.created.rewind?.checkpoints.dispose();
      this.#entries.delete(id);
      n++;
    }
    return n;
  }

  /** Aborts and drops everything (shutdown). */
  clear(): void {
    for (const e of this.#entries.values()) {
      e.hub.session.abort();
      e.created.dispose?.();
    }
    this.#entries.clear();
  }
}
