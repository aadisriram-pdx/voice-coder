import { defineConfig } from '@playwright/test';

// Uses Playwright's bundled Chromium (`npx playwright install chromium`).
// Set PW_CHROME_PATH to use an existing Chrome binary instead.
const executablePath = process.env.PW_CHROME_PATH;

export default defineConfig({
  testDir: 'test/e2e',
  timeout: 20_000,
  fullyParallel: true,
  reporter: [['list']],
  use: {
    baseURL: 'http://localhost:4173',
    viewport: { width: 1280, height: 960 },
    launchOptions: executablePath ? { executablePath } : {},
  },
  webServer: [
    // The built app with the in-browser mock agent (app.spec.ts uses ?gateway=mock).
    {
      command: 'npm run build && npm run preview',
      url: 'http://localhost:4173',
      reuseExistingServer: !process.env.CI,
      env: { PORT: '4173' },
      timeout: 60_000,
    },
    // The real stack: agent server (real sessions + tools, fake model) + web host serving the same build (real-server.spec.ts).
    {
      command: 'node test/e2e/fixtures/real-stack.ts',
      url: 'http://localhost:4180/healthz',
      reuseExistingServer: !process.env.CI,
      env: { PORT: '4180' },
      timeout: 30_000,
    },
  ],
});
