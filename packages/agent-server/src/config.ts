/**
 * Agent server configuration, all from the environment (repo rule 1). Locally
 * `npm run app` loads the git-ignored repo-root .env; on Railway the same names
 * are service variables. See `.env.example`.
 */

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_ANTHROPIC_MODEL, isAnthropicEffort, resolveApiKey, type AnthropicEffort } from '@voice-coder/coding-agent';

export interface AgentServerConfig {
  port: number;
  /** Shared access code. The agent runs shell commands, so it never runs open. */
  accessToken: string;
  anthropicApiKey: string;
  agentModel: string;
  agentEffort: AnthropicEffort;
  /** Root for workspaces. */
  workspaceRoot: string;
  /** true: each session works in <root>/<sessionId>; false: all share <root> (local, single user). */
  workspacePerSession: boolean;
  workspaceLabel: string | null;
  maxSessions: number;
  sessionIdleMs: number;
}

export class ConfigError extends Error {
  constructor(problems: string[]) {
    super(`Agent server configuration is incomplete:\n${problems.map((p) => `  - ${p}`).join('\n')}\nSee .env.example.`);
    this.name = 'ConfigError';
  }
}

const HERE = fileURLToPath(new URL('.', import.meta.url));
/** Repo-root ./workspace (git-ignored) unless WORKSPACE_DIR is set. */
export const DEFAULT_WORKSPACE_ROOT = resolve(HERE, '../../../workspace');
export const MIN_TOKEN_LENGTH = 16;
export const DEFAULT_APP_EFFORT: AnthropicEffort = 'high';

export function loadConfig(env: NodeJS.ProcessEnv = process.env, opts: { settingsPath?: string } = {}): AgentServerConfig {
  const problems: string[] = [];
  const accessToken = env.APP_ACCESS_TOKEN?.trim() ?? '';
  if (accessToken.length < MIN_TOKEN_LENGTH) problems.push(`APP_ACCESS_TOKEN must be set to at least ${MIN_TOKEN_LENGTH} characters (e.g. \`openssl rand -hex 16\`).`);
  if (!/^[\x21-\x7e]*$/.test(accessToken)) problems.push('APP_ACCESS_TOKEN must be printable ASCII without spaces.');
  const key = resolveApiKey({ env, ...(opts.settingsPath ? { settingsPath: opts.settingsPath } : {}) });
  if (!key) problems.push('ANT_API_KEY (or ANTHROPIC_API_KEY) must be set.');
  const effort = env.AGENT_EFFORT?.trim() || DEFAULT_APP_EFFORT;
  if (!isAnthropicEffort(effort)) problems.push(`AGENT_EFFORT must be one of low, medium, high, xhigh, max (got "${effort}").`);
  const maxSessions = Number(env.MAX_SESSIONS ?? 20);
  if (!Number.isInteger(maxSessions) || maxSessions < 1) problems.push('MAX_SESSIONS must be a positive integer.');
  const idleMin = Number(env.SESSION_IDLE_MINUTES ?? 60);
  if (!(idleMin > 0)) problems.push('SESSION_IDLE_MINUTES must be a positive number.');
  if (problems.length) throw new ConfigError(problems);

  return {
    port: Number(env.PORT) || 8788,
    accessToken,
    anthropicApiKey: key!.key,
    agentModel: env.AGENT_MODEL?.trim() || DEFAULT_ANTHROPIC_MODEL,
    agentEffort: effort as AnthropicEffort,
    workspaceRoot: resolve(env.WORKSPACE_DIR?.trim() || DEFAULT_WORKSPACE_ROOT),
    workspacePerSession: env.WORKSPACE_SHARED !== '1',
    workspaceLabel: env.WORKSPACE_LABEL?.trim() || null,
    maxSessions,
    sessionIdleMs: idleMin * 60_000,
  };
}
