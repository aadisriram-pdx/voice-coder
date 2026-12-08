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
  webServer: {
    command: 'npm run build && npm run preview',
    url: 'http://localhost:4173',
    reuseExistingServer: !process.env.CI,
    env: { PORT: '4173' },
    timeout: 60_000,
  },
});
