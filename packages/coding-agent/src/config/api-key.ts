/**
 * Anthropic API key resolution. Lives outside the model adapter: the adapter
 * takes a key, this module decides where the key comes from.
 *
 * Order:
 *   1. env ANT_API_KEY          (Railway service variable)
 *   2. env ANTHROPIC_API_KEY    (SDK convention)
 *   3. ~/.claude/settings.json → env.ANT_API_KEY   (local dev)
 *
 * Errors never include key material or file contents.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type ApiKeySource = 'env:ANT_API_KEY' | 'env:ANTHROPIC_API_KEY' | 'claude-settings';

export interface ResolvedApiKey {
  key: string;
  source: ApiKeySource;
}

export interface ResolveApiKeyOptions {
  /** Defaults to process.env. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Defaults to ~/.claude/settings.json. */
  settingsPath?: string;
}

export const SETTINGS_KEY_NAME = 'ANT_API_KEY';

export class ApiKeyNotFoundError extends Error {
  override name = 'ApiKeyNotFoundError';
}

export class ApiKeySettingsError extends Error {
  override name = 'ApiKeySettingsError';
}

export function defaultSettingsPath(): string {
  return join(homedir(), '.claude', 'settings.json');
}

const nonEmpty = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;

function readSettingsKey(path: string): string | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new ApiKeySettingsError(`Cannot read ${path}: ${(err as NodeJS.ErrnoException).code ?? 'unknown error'}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ApiKeySettingsError(`${path} is not valid JSON`);
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const env = (parsed as { env?: unknown }).env;
  if (typeof env !== 'object' || env === null) return undefined;
  return nonEmpty((env as Record<string, unknown>)[SETTINGS_KEY_NAME]);
}

/** Returns null when no key is configured. Throws ApiKeySettingsError if the settings file exists but is unreadable/malformed. */
export function resolveApiKey(options: ResolveApiKeyOptions = {}): ResolvedApiKey | null {
  const env = options.env ?? process.env;
  const fromAnt = nonEmpty(env.ANT_API_KEY);
  if (fromAnt) return { key: fromAnt, source: 'env:ANT_API_KEY' };
  const fromAnthropic = nonEmpty(env.ANTHROPIC_API_KEY);
  if (fromAnthropic) return { key: fromAnthropic, source: 'env:ANTHROPIC_API_KEY' };
  const fromSettings = readSettingsKey(options.settingsPath ?? defaultSettingsPath());
  if (fromSettings) return { key: fromSettings, source: 'claude-settings' };
  return null;
}

export function requireApiKey(options: ResolveApiKeyOptions = {}): ResolvedApiKey {
  const resolved = resolveApiKey(options);
  if (resolved) return resolved;
  const path = options.settingsPath ?? defaultSettingsPath();
  throw new ApiKeyNotFoundError(
    `No Anthropic API key. Set ANT_API_KEY or ANTHROPIC_API_KEY, or add env.${SETTINGS_KEY_NAME} to ${path}.`,
  );
}
