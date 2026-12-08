/**
 * Entry point: `npm start -w @voice-coder/server` (or `npm run app` at the
 * repo root, which builds the web app first). Reads config from the env —
 * locally from the git-ignored repo-root .env — and listens on $PORT, 0.0.0.0.
 */
import { mkdirSync } from 'node:fs';
import { AgentSession, createAnthropicClient } from '@voice-coder/coding-agent';
import { ConfigError, loadConfig } from './config.ts';
import { createRecapSummarizer } from './recap.ts';
import { createAppServer } from './server.ts';

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(err instanceof ConfigError ? err.message : err);
  process.exit(1);
}

mkdirSync(config.workspaceDir, { recursive: true });
const session = new AgentSession({
  cwd: config.workspaceDir,
  model: createAnthropicClient({ apiKey: config.anthropicApiKey, model: config.agentModel, effort: config.agentEffort }),
});
const app = createAppServer({
  accessToken: config.accessToken,
  session,
  workspaceLabel: config.workspaceLabel,
  webDist: config.webDist,
  deepgram: { apiKey: config.deepgramApiKey },
  recap: createRecapSummarizer(createAnthropicClient({ apiKey: config.anthropicApiKey, model: config.recapModel, effort: config.recapEffort })),
});

app.server.listen(Number(process.env.PORT) || config.port, '0.0.0.0', () => {
  const addr = app.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : config.port;
  console.log(`Voice Coder on http://localhost:${port}  (workspace: ${config.workspaceDir})`);
  console.log(`Agent: ${config.agentModel}, effort ${config.agentEffort}. Recaps: ${config.recapModel}`);
  console.log(config.deepgramApiKey ? 'Speech: Deepgram' : 'Speech: browser fallback (no DEEPGRAM_API_KEY / DEEPGRAM_KEY in env or ~/.claude/settings.json)');
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => void app.close().then(() => process.exit(0)));
