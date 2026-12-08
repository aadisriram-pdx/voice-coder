/**
 * Deepgram API key resolution. Same shape as the coding agent's resolver,
 * kept package-local so the two packages stay independent.
 *
 * Order:
 *   1. env DEEPGRAM_API_KEY                               (Railway service variable)
 *   2. ~/.claude/settings.json → env.DEEPGRAM_API_KEY     (local dev)
 *
 * Errors never include key material or file contents.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DEEPGRAM_KEY_NAME = 'DEEPGRAM_API_KEY';

export type DeepgramKeySource = 'env' | 'claude-settings';

export interface ResolvedDeepgramKey {
  key: string;
  source: DeepgramKeySource;
}

export interface ResolveDeepgramKeyOptions {
  /** Defaults to process.env. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Defaults to ~/.claude/settings.json. */
  settingsPath?: string;
}

export class DeepgramKeyNotFoundError extends Error {
  override name = 'DeepgramKeyNotFoundError';
}

export class DeepgramSettingsError extends Error {
  override name = 'DeepgramSettingsError';
}

export const defaultSettingsPath = (): string => join(homedir(), '.claude', 'settings.json');

const nonEmpty = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;

function readSettingsKey(path: string): string | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new DeepgramSettingsError(`Cannot read ${path}: ${(err as NodeJS.ErrnoException).code ?? 'unknown error'}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new DeepgramSettingsError(`${path} is not valid JSON`);
  }
  const env = (parsed as { env?: unknown } | null)?.env;
  if (typeof env !== 'object' || env === null) return undefined;
  return nonEmpty((env as Record<string, unknown>)[DEEPGRAM_KEY_NAME]);
}

/** Null when no key is configured. Throws DeepgramSettingsError if the settings file exists but is unreadable or malformed. */
export function resolveDeepgramKey(options: ResolveDeepgramKeyOptions = {}): ResolvedDeepgramKey | null {
  const fromEnv = nonEmpty((options.env ?? process.env)[DEEPGRAM_KEY_NAME]);
  if (fromEnv) return { key: fromEnv, source: 'env' };
  const fromSettings = readSettingsKey(options.settingsPath ?? defaultSettingsPath());
  if (fromSettings) return { key: fromSettings, source: 'claude-settings' };
  return null;
}

export function requireDeepgramKey(options: ResolveDeepgramKeyOptions = {}): ResolvedDeepgramKey {
  const resolved = resolveDeepgramKey(options);
  if (resolved) return resolved;
  throw new DeepgramKeyNotFoundError(
    `No Deepgram API key. Set ${DEEPGRAM_KEY_NAME} or add env.${DEEPGRAM_KEY_NAME} to ${options.settingsPath ?? defaultSettingsPath()}.`,
  );
}
