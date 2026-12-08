/**
 * Web host configuration from the environment (repo rule 1). Both keys are
 * optional here: without Deepgram the browser falls back to its own speech
 * API; without Anthropic, recaps are the deterministic ones. Keys fall back to
 * ~/.claude/settings.json for local dev.
 */

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isAnthropicEffort, resolveApiKey, type AnthropicEffort } from '@voice-coder/coding-agent';
import { resolveDeepgramKey } from '@voice-coder/deepgram';

export interface WebHostConfig {
  port: number;
  accessToken: string;
  /** Public WebSocket origin of the agent server (AGENT_URL), e.g. wss://agent.up.railway.app */
  agentUrl: string;
  webDist: string;
  deepgramApiKey: string | null;
  anthropicApiKey: string | null;
  recapModel: string;
  recapEffort: AnthropicEffort | null;
  /** Fast model for the instant acknowledgement (no effort setting). */
  ackModel: string;
}

export class ConfigError extends Error {
  constructor(problems: string[]) {
    super(`Web host configuration is incomplete:\n${problems.map((p) => `  - ${p}`).join('\n')}\nSee .env.example.`);
    this.name = 'ConfigError';
  }
}

const HERE = fileURLToPath(new URL('.', import.meta.url));
export const DEFAULT_WEB_DIST = resolve(HERE, '../../web/dist');
export const DEFAULT_RECAP_MODEL = 'claude-sonnet-5-5';
export const DEFAULT_RECAP_EFFORT: AnthropicEffort = 'medium';
export const DEFAULT_ACK_MODEL = 'claude-haiku-5-5';
export const MIN_TOKEN_LENGTH = 4;

export function loadConfig(env: NodeJS.ProcessEnv = process.env, opts: { settingsPath?: string } = {}): WebHostConfig {
  const problems: string[] = [];
  const accessToken = env.APP_ACCESS_TOKEN?.trim() ?? '';
  if (accessToken.length < MIN_TOKEN_LENGTH) problems.push(`APP_ACCESS_TOKEN must be set to at least ${MIN_TOKEN_LENGTH} characters (same value as the agent server).`);
  const agentUrl = (env.AGENT_URL?.trim() || 'ws://localhost:8788').replace(/\/+$/, '');
  if (!/^wss?:\/\//.test(agentUrl)) problems.push('AGENT_URL must be a ws:// or wss:// URL of the agent server.');
  const recapEffort = env.RECAP_EFFORT?.trim() || DEFAULT_RECAP_EFFORT;
  if (recapEffort && !isAnthropicEffort(recapEffort)) problems.push(`RECAP_EFFORT must be one of low, medium, high, xhigh, max (got "${recapEffort}").`);
  if (problems.length) throw new ConfigError(problems);
  const settings = opts.settingsPath ? { settingsPath: opts.settingsPath } : {};
  return {
    port: Number(env.PORT) || 8787,
    accessToken,
    agentUrl,
    webDist: env.WEB_DIST?.trim() ? resolve(env.WEB_DIST) : DEFAULT_WEB_DIST,
    deepgramApiKey: resolveDeepgramKey({ env, ...settings })?.key ?? null,
    anthropicApiKey: resolveApiKey({ env, ...settings })?.key ?? null,
    recapModel: env.RECAP_MODEL?.trim() || DEFAULT_RECAP_MODEL,
    recapEffort: recapEffort as AnthropicEffort | null,
    ackModel: env.ACK_MODEL?.trim() || DEFAULT_ACK_MODEL,
  };
}
