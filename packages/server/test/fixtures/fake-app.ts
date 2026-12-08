/**
 * The real app server with a fake model, serving the built web app — what the
 * Playwright "real server" suite runs against. Not for production.
 *   node packages/server/test/fixtures/fake-app.ts   (PORT, WEB_DIST)
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startApp } from './harness.ts';

const webDist = process.env.WEB_DIST ?? resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../web/dist');
const h = await startApp({ port: Number(process.env.PORT) || 4180, webDist, modelDelayMs: 150 });
console.log(`fake app on ${h.origin}`);
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => void h.close().then(() => process.exit(0)));
