/**
 * The real app path in a browser: built web app served by the real server,
 * WebSocketGateway, a real AgentSession running real tools in a temp
 * workspace. Only the model (scripted) and speech (window.__vc fakes) are
 * stand-ins. One shared agent session, so these run in order.
 */
import { expect, test, type Page } from '@playwright/test';

const ORIGIN = 'http://localhost:4180';
const CODE = 'test-access-code-0123456789';
test.describe.configure({ mode: 'serial' });

async function unlock(page: Page, query = '?speech=fake') {
  await page.goto(`${ORIGIN}/${query}`);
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

test('voice: the real agent asks a question, answered by saying "two"', async ({ page }) => {
  await unlock(page);
  await say(page, 'the checkout tests are flaky');
  const view = page.getByTestId('voice-view');
  await expect(view).toHaveAttribute('data-phase', 'working');
  await expect(page.locator('[data-testid=karaoke-line][data-kind=tool]').first()).toContainText('Reading README.md');
  await expect(view).toHaveAttribute('data-phase', 'speaking', { timeout: 10_000 });
  await page.evaluate(() => window.__vc!.speechOut.finish());
  await expect(view).toHaveAttribute('data-phase', 'waiting');
  await expect(page.getByTestId('wait-option')).toHaveCount(3);
  await say(page, 'two');
  await expect(view).toHaveAttribute('data-phase', 'speaking', { timeout: 10_000 });
  const spoken = await page.evaluate(() => window.__vc!.speechOut.spoken);
  expect(spoken.at(-1)).toBe('Okay, going with Retry the confirm click.');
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
