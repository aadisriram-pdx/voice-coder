/**
 * The real two-service stack for Playwright: the agent server (real sessions,
 * real tools, fake model) and the web host serving the built app, pointing at
 * it. No Deepgram (the suite uses ?speech=fake) and deterministic recaps.
 *   node test/e2e/fixtures/real-stack.ts   (PORT = web host; agent on PORT+1)
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startAgent, ACCESS } from '../../../../agent-server/test/fixtures/harness.ts';
import { createWebHost } from '../../../../web-host/src/index.ts';

const port = Number(process.env.PORT) || 4180;
const agent = await startAgent({ port: port + 1, modelDelayMs: 150 });
const host = createWebHost({
  accessToken: ACCESS,
  webDist: resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../dist'),
  agentUrl: agent.wsOrigin,
  deepgramToken: null,
  recap: null,
});
host.server.listen(port, '127.0.0.1', () => console.log(`real stack: web :${port}, agent :${port + 1}`));
for (const sig of ['SIGINT', 'SIGTERM'] as const)
  process.on(sig, () => void Promise.all([host.close(), agent.close()]).then(() => process.exit(0)));
