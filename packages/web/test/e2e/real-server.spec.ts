/**
 * The real app path in a browser: built web app served by the web host, a
 * WebSocketGateway to the agent server, real AgentSessions running real tools
 * in per-session workspaces, the client middleware (recap). Only the model
 * (scripted) and speech (window.__vc fakes) are stand-ins.
 */
import { expect, test, type Page } from '@playwright/test';

const ORIGIN = 'http://localhost:4180';
const CODE = 'test-access-code-0123456789';
test.describe.configure({ mode: 'serial' });

async function unlock(page: Page, query = '?speech=fake') {
  await page.goto(`${ORIGIN}/${query}&mic=ptt`);
  await expect(page.getByTestId('access-gate')).toBeVisible();
  await page.getByTestId('access-code').fill(CODE);
  await page.getByTestId('access-submit').click();
  // Text mode renders a second workspace pill; the last one is the visible layer's.
  await expect(page.getByTestId('connection').last()).toHaveText('Connected');
}

async function say(page: Page, text: string) {
  await page.getByTestId('orb').click();
  await page.evaluate((t) => window.__vc!.speechIn.say(t), text);
  await page.getByTestId('orb').click();
}

test('access gate: wrong code refused, right code unlocks and is remembered', async ({ page }) => {
  await page.goto(`${ORIGIN}/?speech=fake`);
  await page.getByTestId('access-code').fill('definitely-not-the-code');
  await page.getByTestId('access-submit').click();
  await expect(page.getByTestId('access-error')).toHaveText('That access code was not accepted.');
  await page.getByTestId('access-code').fill(CODE);
  await page.getByTestId('access-submit').click();
  await expect(page.getByTestId('connection')).toHaveText('Connected');
  await expect(page.locator('.ws-name')).toHaveText('demo-workspace');
  await page.reload();
  await expect(page.getByTestId('connection')).toHaveText('Connected');
  await expect(page.getByTestId('access-gate')).toHaveCount(0);
});

test('?code= in the link unlocks once and is removed from the address bar', async ({ page }) => {
  await page.goto(`${ORIGIN}/?speech=fake&code=${CODE}`);
  await expect(page.getByTestId('connection')).toHaveText('Connected');
  expect(page.url()).not.toContain('code=');
});

test('voice: the real agent asks a question; the ask flow reads it; "pick" during option two sends it', async ({ page }) => {
  await unlock(page, '?speech=fake&progress=0&gap=1500');
  await say(page, 'the checkout tests are flaky');
  const view = page.getByTestId('voice-view');
  await expect(view).toHaveAttribute('data-phase', 'working');
  await expect(page.locator('[data-testid=karaoke-line][data-kind=tool]')).toHaveCount(0); // tool calls only in the text view
  await expect(view).toHaveAttribute('data-phase', 'speaking', { timeout: 10_000 });
  await page.evaluate(() => window.__vc!.speechOut.finish());
  await expect(page.getByTestId('wait-option')).toHaveCount(3);
  await expect.poll(() => page.evaluate(() => window.__vc!.speechOut.spoken.at(-1)), { intervals: [50], timeout: 15_000 }).toMatch(/^Option one:/);
  // Say "pick" in the gap right after option two (the option last read out).
  await expect
    .poll(() => page.evaluate(() => /^Option two:/.test(window.__vc!.speechOut.spoken.at(-1) ?? '') && window.__vc!.controller.getState().announcement === null), { intervals: [50], timeout: 15_000 })
    .toBe(true);
  await page.evaluate(() => {
    window.__vc!.speechIn.say('pick'); // the mic is open while options play
    window.__vc!.speechIn.stop();
  });
  await expect.poll(() => page.evaluate(() => window.__vc!.speechOut.spoken.at(-1)), { timeout: 10_000 }).toBe('Okay, going with Retry the confirm click.');
  const spoken = await page.evaluate(() => window.__vc!.speechOut.spoken);
  expect(spoken).toContain('Option one: Wait for the Stripe ready event. Recommended.');
});

test('recap is answered on the client, instantly, from this session only', async ({ page, browser }) => {
  await unlock(page, '?speech=fake&mode=text&progress=0');
  const input = page.getByTestId('composer-input');
  await input.fill('remember the release notes');
  await input.press('Enter');
  await expect(page.getByTestId('msg-reply').last()).toContainText('Saved your note', { timeout: 10_000 });
  await input.fill('recap');
  await input.press('Enter');
  await expect(page.getByTestId('note').last()).toContainText('Recently you asked me to remember the release notes');

  // A second person (fresh browser profile = new session id) has their own history.
  const other = await browser.newContext();
  const p2 = await other.newPage();
  await unlock(p2, '?speech=fake&mode=text&progress=0');
  await p2.getByTestId('composer-input').fill('recap');
  await p2.getByTestId('composer-input').press('Enter');
  await expect(p2.getByTestId('note').last()).toHaveText(/Nothing to recap yet/);
  await other.close();
});

test('text: a typed prompt runs real tools and renders the full reply', async ({ page }) => {
  await unlock(page, '?speech=fake&mode=text');
  const input = page.getByTestId('composer-input');
  await input.fill('remember the deploy checklist');
  await input.press('Enter');
  await expect(page.locator('[data-testid=tool][data-name=write]')).toHaveAttribute('data-status', 'ok', { timeout: 10_000 });
  await expect(page.getByTestId('msg-reply').last()).toContainText('Saved your note to notes.md');
  expect(await page.evaluate(() => window.__vc!.speechOut.spoken)).toEqual([]);
});

test('rewind on the real stack: typed in text mode, files and memory go back', async ({ page }) => {
  await unlock(page, '?speech=fake&mode=text&progress=0');
  const input = page.getByTestId('composer-input');
  for (const t of ['remember the alpha plan', 'remember the beta plan']) {
    await input.fill(t);
    await input.press('Enter');
    await expect(page.getByTestId('msg-reply').last()).toContainText(t.replace('remember ', ''), { timeout: 10_000 });
  }
  for (const t of ['recap', 'recap', 'rewind']) {
    await input.fill(t);
    await input.press('Enter');
  }
  await expect(page.getByTestId('note').last()).toHaveText(/Rewound\. We're back to right after: remember the alpha plan/, { timeout: 10_000 });
});
