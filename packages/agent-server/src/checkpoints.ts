/**
 * Checkpoints for rewind: after every turn, a copy of the session's workspace
 * files and the agent's history. Restoring one puts the files back exactly as
 * they were after that turn (later files removed) and hands back the history
 * to seed a new agent from.
 *
 *   <storeDir>/<n>/          copy of the workspace after a turn
 *   "start" (turnId null)    the workspace before the first turn; always kept
 *
 * Plain file copies rather than git: no git needed in the container, and
 * workspaces are small once dependency/build folders are left out. Those
 * (node_modules, .venv, …) are neither copied nor touched by a restore.
 * The newest `max` turn checkpoints are kept (plus "start").
 */

import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Message } from '@voice-coder/coding-agent';

/** Never copied or restored (big, regenerable, or our own store). */
export const CHECKPOINT_EXCLUDE = new Set(['node_modules', '.venv', 'venv', '__pycache__', '.next', '.turbo', '.cache', '.checkpoints']);

export interface Checkpoint {
  /** The turn this is the state after; null = before the first turn. */
  turnId: string | null;
  messages: Message[];
  at: number;
  dir: string;
}

export class Checkpoints {
  readonly #workspace: string;
  readonly #store: string;
  readonly #max: number;
  #list: Checkpoint[] = [];
  #seq = 0;

  constructor(opts: { workspace: string; storeDir: string; max?: number }) {
    this.#workspace = opts.workspace;
    this.#store = opts.storeDir;
    this.#max = opts.max ?? 6;
    rmSync(this.#store, { recursive: true, force: true }); // a new agent starts a new line
    mkdirSync(this.#store, { recursive: true });
  }

  get list(): readonly Checkpoint[] {
    return this.#list;
  }

  find(turnId: string | null): Checkpoint | undefined {
    return this.#list.find((c) => c.turnId === turnId);
  }

  /** Snapshot the workspace now, as the state after `turnId` (null = start). */
  save(turnId: string | null, messages: Message[]): Checkpoint {
    const dir = join(this.#store, String(++this.#seq));
    mkdirSync(dir, { recursive: true });
    copyTree(this.#workspace, dir);
    const cp: Checkpoint = { turnId, messages, at: Date.now(), dir };
    this.#list = this.#list.filter((c) => c.turnId !== turnId || removeDir(c));
    this.#list.push(cp);
    // Keep "start" and the newest `max` turns.
    const turns = this.#list.filter((c) => c.turnId !== null);
    for (const old of turns.slice(0, Math.max(0, turns.length - this.#max))) {
      removeDir(old);
      this.#list = this.#list.filter((c) => c !== old);
    }
    return cp;
  }

  /** Puts the files back as they were at `cp` and drops every later checkpoint. Returns its history. */
  restore(cp: Checkpoint): Message[] {
    for (const name of readdirSync(this.#workspace)) {
      if (!CHECKPOINT_EXCLUDE.has(name)) rmSync(join(this.#workspace, name), { recursive: true, force: true });
    }
    copyTree(cp.dir, this.#workspace);
    const i = this.#list.indexOf(cp);
    for (const later of this.#list.slice(i + 1)) removeDir(later);
    this.#list = this.#list.slice(0, i + 1);
    return cp.messages;
  }

  dispose(): void {
    rmSync(this.#store, { recursive: true, force: true });
    this.#list = [];
  }
}

function copyTree(from: string, to: string) {
  if (!existsSync(from)) return;
  for (const name of readdirSync(from)) {
    if (CHECKPOINT_EXCLUDE.has(name)) continue;
    cpSync(join(from, name), join(to, name), { recursive: true, force: true, verbatimSymlinks: true });
  }
}

function removeDir(c: Checkpoint): false {
  rmSync(c.dir, { recursive: true, force: true });
  return false;
}
