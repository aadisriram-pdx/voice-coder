/**
 * Server configuration, all from the environment (repo rule 1). Locally the
 * start script loads a git-ignored `.env` at the repo root; on Railway the
 * same names are service variables. See `.env.example`.
 * Keys: Anthropic via the coding agent's resolver, Deepgram via
 * @voice-coder/deepgram's (DEEPGRAM_API_KEY or DEEPGRAM_KEY) — both fall back
 * to env.* in ~/.claude/settings.json for local dev.
 */

import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_ANTHROPIC_MODEL, isAnthropicEffort, resolveApiKey, type AnthropicEffort } from '@voice-coder/coding-agent';
import { resolveDeepgramKey } from '@voice-coder/deepgram';

export interface ServerConfig {
  port: number;
  /** Shared access code. The server runs shell commands, so it never runs open. */
  accessToken: string;
  anthropicApiKey: string;
  /** Claude model for the coding agent (AGENT_MODEL; default Sonnet). */
  agentModel: string;
  /** Reasoning effort (AGENT_EFFORT; the app defaults to high — the library's low default is for tests/REPL). */
  agentEffort: AnthropicEffort;
  /** Fast model for recap summaries (RECAP_MODEL; default Haiku). */
  recapModel: string;
  /** RECAP_EFFORT, or null to omit effort for the recap model (default). */
  recapEffort: AnthropicEffort | null;
  /** Speech endpoints answer 503 without it. Env, then ~/.claude/settings.json. */
  deepgramApiKey: string | null;
  /** Directory the coding agent works in. */
  workspaceDir: string;
  workspaceLabel: string;
  /** Built web app (packages/web/dist). */
  webDist: string;
}

export class ConfigError extends Error {
  constructor(problems: string[]) {
    super(`Server configuration is incomplete:\n${problems.map((p) => `  - ${p}`).join('\n')}\nSee .env.example.`);
    this.name = 'ConfigError';
  }
}

const HERE = fileURLToPath(new URL('.', import.meta.url));
export const DEFAULT_WEB_DIST = resolve(HERE, '../../web/dist');
/** Repo-root ./workspace (git-ignored) unless WORKSPACE_DIR points at a real project. */
export const DEFAULT_WORKSPACE = resolve(HERE, '../../../workspace');
export const MIN_TOKEN_LENGTH = 16;
export const DEFAULT_APP_EFFORT: AnthropicEffort = 'high';
export const DEFAULT_RECAP_MODEL = 'claude-haiku-5-5';

export function loadConfig(env: NodeJS.ProcessEnv = process.env, opts: { settingsPath?: string } = {}): ServerConfig {
  const problems: string[] = [];
  const accessToken = env.APP_ACCESS_TOKEN?.trim() ?? '';
  if (accessToken.length < MIN_TOKEN_LENGTH) problems.push(`APP_ACCESS_TOKEN must be set to at least ${MIN_TOKEN_LENGTH} characters (e.g. \`openssl rand -hex 16\`).`);
  if (!/^[\x21-\x7e]*$/.test(accessToken)) problems.push('APP_ACCESS_TOKEN must be printable ASCII without spaces.');

  const key = resolveApiKey({ env, ...(opts.settingsPath ? { settingsPath: opts.settingsPath } : {}) });
  if (!key) problems.push('ANT_API_KEY (or ANTHROPIC_API_KEY) must be set.');
  const effort = env.AGENT_EFFORT?.trim() || DEFAULT_APP_EFFORT;
  if (!isAnthropicEffort(effort)) problems.push(`AGENT_EFFORT must be one of low, medium, high, xhigh, max (got "${effort}").`);
  const recapEffort = env.RECAP_EFFORT?.trim() || null;
  if (recapEffort && !isAnthropicEffort(recapEffort)) problems.push(`RECAP_EFFORT must be one of low, medium, high, xhigh, max (got "${recapEffort}").`);

  if (problems.length) throw new ConfigError(problems);

  const workspaceDir = resolve(env.WORKSPACE_DIR?.trim() || DEFAULT_WORKSPACE);
  return {
    port: Number(env.PORT) || 8787,
    accessToken,
    anthropicApiKey: key!.key,
    agentModel: env.AGENT_MODEL?.trim() || DEFAULT_ANTHROPIC_MODEL,
    agentEffort: effort as AnthropicEffort,
    recapModel: env.RECAP_MODEL?.trim() || DEFAULT_RECAP_MODEL,
    recapEffort: recapEffort as AnthropicEffort | null,
    deepgramApiKey: resolveDeepgramKey({ env, ...(opts.settingsPath ? { settingsPath: opts.settingsPath } : {}) })?.key ?? null,
    workspaceDir,
    workspaceLabel: env.WORKSPACE_LABEL?.trim() || basename(workspaceDir),
    webDist: env.WEB_DIST?.trim() ? resolve(env.WEB_DIST) : DEFAULT_WEB_DIST,
  };
}
