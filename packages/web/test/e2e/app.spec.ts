/**
 * Browser e2e of the UI: real components + MockGateway (fast, in-browser) +
 * fake speech on window.__vc. The real server path is real-server.spec.ts.
 */
import { expect, test, type Page } from '@playwright/test';

const APP = '/?gateway=mock&speech=fake&fast=1&progress=0&mic=ptt';

async function say(page: Page, text: string) {
  await page.getByTestId('orb').click(); // tap = start listening
  await page.evaluate((t) => window.__vc!.speechIn.say(t), text);
  await page.getByTestId('orb').click(); // tap again = send
}

const spoken = (page: Page) => page.evaluate(() => window.__vc!.speechOut.spoken);
const finishSpeech = (page: Page) => page.evaluate(() => window.__vc!.speechOut.finish());
const phase = (page: Page) => page.getByTestId('voice-view');

test('a phone-sized screen on desktop, full viewport on a phone', async ({ page }) => {
  await page.goto(APP);
  const screen = (await page.getByTestId('phone-screen').boundingBox())!;
  expect(screen).toMatchObject({ width: 390, height: 844 });
  await expect(page.getByTestId('connection')).toHaveText('Connected');
  const bg = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--color-bg').trim());
  expect(bg).toBe('#161826');
  await page.setViewportSize({ width: 393, height: 852 });
  expect(await page.getByTestId('phone-screen').boundingBox()).toMatchObject({ x: 0, y: 0, width: 393, height: 852 });
  await expect(page.getByTestId('orb')).toBeInViewport();
});

test('voice loop: talk, agent works, karaoke follows the spoken words', async ({ page }) => {
  await page.goto(APP);
  await expect(phase(page)).toHaveAttribute('data-phase', 'idle');
  await page.getByTestId('orb').click();
  await expect(phase(page)).toHaveAttribute('data-phase', 'listening');
  await page.evaluate(() => window.__vc!.speechIn.say('run the tests'));
  await expect(page.getByTestId('status')).toHaveText('“run the tests”');
  await page.getByTestId('orb').click();

  await expect(phase(page)).toHaveAttribute('data-phase', 'working');
  await expect(page.locator('[data-testid=karaoke-line][data-kind=you][data-state=active]')).toContainText('run the tests');
  await expect(page.locator('[data-testid=karaoke-line][data-kind=tool]')).toHaveCount(0); // tools only in the text view
  await expect(phase(page)).toHaveAttribute('data-phase', 'speaking');
  expect(await spoken(page)).toEqual([expect.stringContaining('fifty one tests pass')]);

  // Mid-utterance there is exactly one active sentence, with unspoken words dimmed.
  const active = page.locator('[data-testid=karaoke-line][data-kind=sentence][data-state=active]');
  await expect(active).toHaveCount(1);
  await expect(phase(page)).toHaveAttribute('data-phase', 'idle');
  await expect(active).toContainText('Nothing is failing.');
  await expect(active.locator('.unlit')).toHaveCount(0);
});

test('orb pauses and resumes, skip finishes, speed cycles', async ({ page }) => {
  await page.goto(APP);
  await page.getByTestId('speed').click();
  await expect(page.getByTestId('speed')).toHaveText('1.25×');
  await say(page, 'fix the bash env leak');
  await expect(phase(page)).toHaveAttribute('data-phase', 'speaking');
  await page.getByTestId('orb').click();
  await expect(phase(page)).toHaveAttribute('data-phase', 'paused');
  expect(await page.evaluate(() => window.__vc!.speechOut.paused)).toBe(true);
  await page.getByTestId('orb').click();
  await expect(phase(page)).toHaveAttribute('data-phase', 'speaking');
  await page.getByTestId('skip').click();
  await expect(phase(page)).toHaveAttribute('data-phase', 'idle');
  expect(await page.evaluate(() => window.__vc!.speechOut.rates)).toEqual([1.25]);
});

/** Talk while the mic is armed (the ask flow keeps it open between options). */
async function talk(page: Page, text: string) {
  await page.evaluate((t) => {
    window.__vc!.speechIn.say(t);
    window.__vc!.speechIn.stop();
  }, text);
}
const lastSpoken = async (page: Page) => (await spoken(page)).at(-1) ?? '';

test('ask flow: options read one by one, "bookmark" stars them, review repeats them, "pick" chooses', async ({ page }) => {
  await page.goto(APP);
  await say(page, 'the checkout tests are flaky');
  await expect(phase(page)).toHaveAttribute('data-phase', 'speaking');
  // Code from the text reply is on screen but flagged as not read aloud.
  await expect(page.locator('[data-testid=karaoke-line][data-kind=code]')).toContainText('On screen · not read aloud');
  await finishSpeech(page);

  // Question on its own, then option one with the panel tracking it.
  await expect.poll(() => lastSpoken(page), { intervals: [50], timeout: 10_000 }).toBe('How should I fix the race? Three options.');
  await expect(page.getByTestId('wait-panel')).toContainText('Say “bookmark” to save an option');
  await expect.poll(() => lastSpoken(page), { intervals: [50], timeout: 10_000 }).toMatch(/^Option one: Wait for the Stripe ready event\. Recommended\./);
  await expect(page.locator('.wait-row[data-current=true] [data-testid=wait-option]')).toHaveAttribute('data-n', '1');
  expect((await spoken(page)).join(' ')).not.toContain('await page.click');

  await talk(page, 'bookmark');
  await expect(page.locator('[data-testid=bookmark][data-n="1"]')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => lastSpoken(page), { intervals: [50], timeout: 10_000 }).toMatch(/^Option two:/);
  await page.locator('[data-testid=bookmark][data-n="3"]').click(); // a tap works too
  await expect.poll(() => lastSpoken(page), { intervals: [50], timeout: 10_000 }).toBe('Which one?');
  const all = await spoken(page);
  expect(all.slice(all.indexOf('You bookmarked two options.')).map((t) => t.split(':')[0])).toEqual([
    'You bookmarked two options.',
    'Option one',
    'Option three',
    'Which one?',
  ]);
  await expect(page.getByTestId('wait-panel')).toContainText('Say one, two or three — or tap');

  await talk(page, 'pick three');
  await expect(phase(page)).toHaveAttribute('data-phase', 'working', { timeout: 10_000 });
  await expect(page.getByTestId('wait-panel')).toHaveCount(0);
  await expect(page.locator('[data-testid=karaoke-line][data-kind=you]').last()).toContainText('Three. Mock Stripe in e2e.');

  await page.getByTestId('peek-toggle').click();
  const card = page.getByTestId('question-card');
  await expect(card).toHaveAttribute('data-answered', 'true');
  await expect(card.getByTestId('answer-meta')).toHaveText('Answered by voice');
  await expect(card.locator('[data-testid=option][data-n="3"]')).toHaveClass(/chosen/);
});

test('ask flow: a tap on an option answers at once', async ({ page }) => {
  await page.goto(APP);
  await say(page, 'the checkout tests are flaky');
  await expect(phase(page)).toHaveAttribute('data-phase', 'speaking');
  await finishSpeech(page);
  await expect(page.getByTestId('wait-option')).toHaveCount(3);
  await page.locator('[data-testid=wait-option][data-n="1"]').click();
  await expect(phase(page)).toHaveAttribute('data-phase', 'working');
  await page.getByTestId('to-text').click();
  await expect(page.getByTestId('answer-meta')).toHaveText('Answered by tap');
  await expect(page.getByTestId('msg-reply').last()).toContainText('20/20 passed');
});

for (const style of ['pulldown', 'sheet', 'split'] as const) {
  test(`peek (${style}) shows the full transcript while audio keeps playing`, async ({ page }) => {
    await page.goto(`${APP}&peek=${style}`);
    await say(page, 'run the tests');
    await expect(phase(page)).toHaveAttribute('data-phase', 'speaking');
    await page.getByTestId('peek-toggle').click();
    await expect(page.getByTestId('app')).toHaveAttribute('data-peek', style);
    const layer = page.getByTestId('transcript-layer');
    await expect(layer).toHaveAttribute('data-open', 'true');
    await expect(page.getByTestId('speaking-badge')).toBeVisible();
    await expect(page.getByTestId('msg-reply').locator('strong')).toHaveText('51 tests pass');
    expect(await page.evaluate(() => window.__vc!.speechOut.cancelled)).toBe(0);
    await expect(page.getByTestId('mini-player')).toHaveCount(style === 'split' ? 0 : 1);
    // Split keeps the karaoke live and clickable above the sheet.
    await expect(page.getByTestId('orb')).toBeVisible();
    await page.getByTestId('peek-close').click();
    await expect(layer).toHaveAttribute('data-open', 'false');
  });
}

test('peek has no style switcher; the style comes from ?peek=', async ({ page }) => {
  await page.goto(`${APP}&peek=sheet`);
  await page.getByTestId('peek-toggle').click();
  await expect(page.getByTestId('app')).toHaveAttribute('data-peek', 'sheet');
  await expect(page.locator('[data-testid^=peek-style-]')).toHaveCount(0);
});
test('steer by voice while working; stop by voice and by button', async ({ page }) => {
  await page.goto(APP);
  await say(page, 'fix the bash env leak');
  await expect(phase(page)).toHaveAttribute('data-phase', 'working');
  await say(page, 'use an allowlist instead');
  await expect(phase(page)).toHaveAttribute('data-phase', 'speaking');
  expect((await spoken(page))[0]).toMatch(/changed course/);
  await page.getByTestId('peek-toggle').click();
  await expect(page.getByTestId('msg-steer')).toHaveAttribute('data-status', 'applied');
  await expect(page.locator('[data-testid=tool][data-status=skipped]').first()).toBeVisible();
  await page.getByTestId('peek-close').click();

  await say(page, 'fix the bash env leak');
  await expect(page.getByTestId('stop')).toBeVisible();
  await say(page, 'stop');
  await expect.poll(async () => (await spoken(page)).at(-1)).toBe('Okay, stopped.');
  await finishSpeech(page);
  await say(page, 'fix the bash env leak');
  await page.getByTestId('stop').click();
  await expect.poll(async () => (await spoken(page)).filter((s) => s === 'Okay, stopped.').length).toBe(2);
});

test('text mode: send, tools, markdown + code card, answer by number, never speaks', async ({ page }) => {
  await page.goto(`${APP}&mode=text`);
  await expect(page.getByTestId('app')).toHaveAttribute('data-mode', 'text');
  const input = page.getByTestId('composer-input');
  await input.fill('the checkout tests are flaky');
  await input.press('Enter');
  await expect(page.getByTestId('msg-user')).toContainText('the checkout tests are flaky');
  await expect(page.getByTestId('activity')).toBeVisible();
  const reply = page.getByTestId('msg-reply');
  await expect(reply.locator('strong')).toHaveText('2 failed');
  await expect(reply.locator('.code-card')).toContainText('e2e/checkout.spec.ts:88');

  const tool = page.locator('[data-testid=tool][data-name=bash]');
  await expect(tool).toHaveAttribute('data-status', 'error');
  await tool.getByRole('button').click();
  await expect(tool.locator('pre')).toContainText('3 passed, 2 failed');

  await expect(input).toHaveAttribute('placeholder', 'Type a number or your own answer');
  await input.fill('3');
  await input.press('Enter');
  await expect(page.getByTestId('answer-meta')).toHaveText('Answered by text');
  await expect(page.getByTestId('msg-reply').last()).toContainText('Mock Stripe in e2e');
  expect(await spoken(page)).toEqual([]);
});

test('text mode: typing while running steers; switching back to voice', async ({ page }) => {
  await page.goto(`${APP}&mode=text`);
  const input = page.getByTestId('composer-input');
  await input.fill('fix the bash env leak');
  await input.press('Enter');
  const layer = page.getByTestId('transcript-layer');
  await expect(layer.getByTestId('stop')).toBeVisible();
  await expect(page.getByTestId('voice-view')).toHaveAttribute('inert', '');
  await input.fill('only touch the tests');
  await expect(page.getByTestId('send')).toHaveAttribute('aria-label', 'Steer');
  await input.press('Enter');
  await expect(page.getByTestId('msg-steer')).toHaveAttribute('data-status', 'applied');
  await expect(page.getByTestId('msg-user')).toHaveCount(1);
  await page.getByTestId('to-voice').click();
  await expect(page.getByTestId('app')).toHaveAttribute('data-mode', 'voice');
});

test('empty utterance shows a prompt to retry', async ({ page }) => {
  await page.goto(APP);
  await page.getByTestId('orb').click();
  await page.getByTestId('orb').click();
  await expect(page.getByTestId('notice')).toHaveText("Didn't catch that.");
});

test('barge-in: talking over a reply pauses it and sends the new request, hands-free', async ({ page }) => {
  await page.goto(APP);
  await say(page, 'run the tests');
  await expect(phase(page)).toHaveAttribute('data-phase', 'speaking');
  // No tap: the mic is already armed while the agent speaks.
  await page.evaluate(() => window.__vc!.speechIn.say('actually fix the bash env leak'));
  await expect(phase(page)).toHaveAttribute('data-phase', 'listening');
  expect(await page.evaluate(() => window.__vc!.speechOut.paused)).toBe(true);
  await page.evaluate(() => window.__vc!.speechIn.stop()); // endpointing
  await expect(phase(page)).toHaveAttribute('data-phase', 'working');
  await page.getByTestId('peek-toggle').click();
  await expect(page.getByTestId('msg-user').last()).toContainText('actually fix the bash env leak');
});

test('progress: a prompt is acknowledged aloud at once, shown under the status', async ({ page }) => {
  await page.goto('/?gateway=mock&speech=fake&fast=1&mic=ptt');
  await say(page, 'please fix the bash env leak');
  await expect(page.getByTestId('announcement')).toHaveText('On it — fixing the bash env leak.');
  expect((await spoken(page))[0]).toBe('On it — fixing the bash env leak.');
  await expect(phase(page)).toHaveAttribute('data-phase', 'speaking', { timeout: 10_000 });
});

test('recap in voice mode: instant, spoken, and "done" returns', async ({ page }) => {
  await page.goto('/?gateway=mock&speech=fake&fast=1&progress=0&mic=ptt');
  await say(page, 'run the tests');
  await expect(phase(page)).toHaveAttribute('data-phase', 'speaking');
  await finishSpeech(page);
  await say(page, 'Claude recap');
  await expect(page.getByTestId('recap-mode')).toBeVisible();
  await expect(page.getByTestId('announcement')).toContainText('Recently you asked me to run the tests');
  await page.evaluate(() => window.__vc!.speechOut.finish());
  await say(page, 'done');
  await expect(page.getByTestId('recap-mode')).toHaveCount(0);
});

test('open mic (default): one tap, then talk turn after turn without touching the screen; tap to end', async ({ page }) => {
  await page.goto('/?gateway=mock&speech=fake&fast=1&progress=0');
  const utter = (t: string) =>
    page.evaluate((text) => {
      window.__vc!.speechIn.say(text);
      window.__vc!.speechIn.stop(); // Deepgram's utterance end
    }, t);
  const listening = () => page.evaluate(() => window.__vc!.speechIn.listening);
  await expect(page.getByTestId('orb-caption')).toHaveText('Tap to start talking');
  await page.getByTestId('orb').click();
  await expect(page.getByTestId('orb-caption')).toHaveText('Mic on · tap to end');
  await expect(page.getByTestId('status')).toHaveText('Listening');

  await utter('run the tests');
  await expect(phase(page)).toHaveAttribute('data-phase', 'speaking', { timeout: 10_000 });
  expect(await listening()).toBe(true); // armed while the reply plays
  await finishSpeech(page);
  await expect(page.getByTestId('status')).toHaveText('Listening');

  await utter('fix the bash env leak'); // no tap
  await expect(page.getByTestId('msg-user').or(page.locator('[data-testid=karaoke-line][data-kind=you]')).last()).toContainText('fix the bash env leak');
  await expect(phase(page)).toHaveAttribute('data-phase', 'speaking', { timeout: 10_000 });
  await finishSpeech(page);
  await expect.poll(listening).toBe(true);

  await page.getByTestId('orb').click();
  await expect(page.getByTestId('orb-caption')).toHaveText('Tap to start talking');
  expect(await listening()).toBe(false);
});

test('stash: "… stash this" / "… send to stash" by voice is kept on the device, listed, and never sent', async ({ page }) => {
  await page.goto(APP);
  await expect(page.getByTestId('shelf-toggle')).toHaveCount(0);
  await say(page, 'Add retry logic to the payment flow. Stash this.');
  await expect(page.getByTestId('notice')).toHaveText('Stashed.');
  expect(await spoken(page)).toEqual(['Stashed.']);
  await expect(phase(page)).not.toHaveAttribute('data-phase', 'working');
  await page.getByTestId('shelf-toggle').click();
  await expect(page.getByTestId('shelf-item')).toHaveCount(1);
  await expect(page.getByTestId('shelf-item')).toContainText('Add retry logic to the payment flow');

  await page.reload();
  await expect(page.getByTestId('shelf-toggle')).toHaveText(/Stash · 1/);
  await page.getByTestId('to-text').click();
  await expect(page.locator('[data-testid=msg-user]')).toHaveCount(0);
  await page.getByTestId('composer-input').fill('rename the auth module, send to stash');
  await page.getByTestId('composer-input').press('Enter');
  await expect(page.getByTestId('shelf-toggle').last()).toHaveText(/Stash · 2/);
  await expect(page.locator('[data-testid=msg-user]')).toHaveCount(0);
});

test('rewind: recap back to a turn, then the Rewind button; the transcript marks it', async ({ page }) => {
  await page.goto(APP);
  await say(page, 'run the tests');
  await expect(phase(page)).toHaveAttribute('data-phase', 'speaking', { timeout: 10_000 });
  await finishSpeech(page);
  await say(page, 'fix the bash env leak');
  await expect(phase(page)).toHaveAttribute('data-phase', 'speaking', { timeout: 10_000 });
  await finishSpeech(page);
  await say(page, 'recap');
  await say(page, 'recap');
  await expect(page.getByTestId('announcement')).toContainText('Before that, you asked me to run the tests');
  await page.getByTestId('rewind').click();
  await expect(page.getByTestId('announcement')).toHaveText("Rewound. We're back to right after: run the tests. What next?", { timeout: 10_000 });
  await expect(page.getByTestId('recap-mode')).toHaveCount(0);
  await page.getByTestId('to-text').click();
  await expect(page.getByTestId('note').last()).toContainText('Rewound');
});

test('mute: the button closes the mic for a while; replies still play; tap the orb or the button to unmute', async ({ page }) => {
  await page.goto('/?gateway=mock&speech=fake&fast=1&progress=0');
  const listening = () => page.evaluate(() => window.__vc!.speechIn.listening);
  await page.getByTestId('orb').click();
  await expect(page.getByTestId('status')).toHaveText('Listening');
  await page.getByTestId('mute').click();
  await expect(page.getByTestId('mute')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('status')).toHaveText('Muted');
  await expect(page.getByTestId('orb-caption')).toHaveText('Muted · tap to unmute');
  expect(await listening()).toBe(false);
  await page.getByTestId('orb').click(); // unmute, conversation still on
  await expect(page.getByTestId('orb-caption')).toHaveText('Mic on · tap to end');
  await expect.poll(listening).toBe(true);
  await page.getByTestId('mute').click();
  await page.getByTestId('mute').click();
  await expect(page.getByTestId('status')).toHaveText('Listening');
});
