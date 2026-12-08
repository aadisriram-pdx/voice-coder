/**
 * Web host entry point: `npm start -w @voice-coder/web-host` (or `npm run app`
 * at the repo root). Listens on $PORT, 0.0.0.0.
 */
import { createAnthropicClient } from '@voice-coder/coding-agent';
import { createDeepgramClient } from '@voice-coder/deepgram';
import { ConfigError, loadConfig } from './config.ts';
import { createAckWriter } from './ack.ts';
import { createProgressWriter } from './progress.ts';
import { createRecapSummarizer } from './recap.ts';
import { createWebHost } from './server.ts';

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(err instanceof ConfigError ? err.message : err);
  process.exit(1);
}
const cfg = config;
const dg = cfg.deepgramApiKey ? createDeepgramClient({ auth: { kind: 'key', key: cfg.deepgramApiKey } }) : null;

const host = createWebHost({
  accessToken: cfg.accessToken,
  webDist: cfg.webDist,
  agentUrl: cfg.agentUrl,
  deepgramToken: dg ? () => dg.grantToken({ ttlSeconds: 60 }) : null,
  recap: cfg.anthropicApiKey
    ? createRecapSummarizer(createAnthropicClient({ apiKey: cfg.anthropicApiKey, model: cfg.recapModel, effort: cfg.recapEffort }))
    : null,
  ack: cfg.anthropicApiKey ? createAckWriter(createAnthropicClient({ apiKey: cfg.anthropicApiKey, model: cfg.ackModel, effort: null })) : null,
  progress: cfg.anthropicApiKey ? createProgressWriter(createAnthropicClient({ apiKey: cfg.anthropicApiKey, model: cfg.ackModel, effort: null })) : null,
});

host.server.listen(Number(process.env.PORT) || cfg.port, '0.0.0.0', () => {
  const addr = host.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : cfg.port;
  console.log(`[web] Voice Coder on http://localhost:${port}  (agent: ${cfg.agentUrl})`);
  console.log(`[web] speech: ${dg ? 'Deepgram (browser, short-lived tokens)' : 'browser fallback (no Deepgram key)'}; recaps: ${cfg.anthropicApiKey ? `${cfg.recapModel} (${cfg.recapEffort})` : 'deterministic only'}; acks: ${cfg.anthropicApiKey ? cfg.ackModel : 'built-in only'}`);
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => void host.close().then(() => process.exit(0)));
