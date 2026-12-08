/**
 * Demo mode (?demo=1): one click plays the whole walkthrough against the real
 * app (mock agent here). The scripted user speaks through the fake mic; the
 * test only clicks "Start demo" and then checks what happened.
 */
import { expect, test } from '@playwright/test';

const DEMO = '/?gateway=mock&speech=fake&fast=1&demo=1';

test('the app has a Demo button that opens the walkthrough', async ({ page }) => {
  await page.goto('/?gateway=mock&speech=fake&fast=1');
  const open = page.getByTestId('demo-open');
  await expect(open).toBeVisible();
  expect(new URL((await open.getAttribute('href'))!).searchParams.get('demo')).toBe('1');
  await open.click();
  await expect(page.getByTestId('demo-panel')).toHaveAttribute('data-state', 'ready');
  await expect(page.getByTestId('demo-open')).toHaveCount(0);
  await expect(page.getByTestId('demo-step')).toHaveCount(8);
});

test('one click: F1 app by voice, question answered by bookmark/bookmark/pick, features with Peek, stash, recap ×2, rewind', async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto(DEMO);
  await expect(page.getByTestId('connection')).toHaveText('Connected');
  // Record every Peek open/close the walkthrough makes.
  await page.evaluate(() => {
    const w = window as unknown as { __peeks: boolean[] };
    w.__peeks = [window.__vc!.controller.getState().peek];
    window.__vc!.controller.subscribe(() => {
      const p = window.__vc!.controller.getState().peek;
      if (w.__peeks.at(-1) !== p) w.__peeks.push(p);
    });
  });
  await page.getByTestId('demo-start').click();
  await expect(page.getByTestId('demo-panel')).toHaveAttribute('data-state', 'running');
  await expect(page.getByTestId('demo-panel')).toHaveAttribute('data-state', 'done', { timeout: 170_000 });
  await expect(page.getByTestId('demo-status')).toHaveText('Demo complete');

  const spoken = await page.evaluate(() => window.__vc!.speechOut.spoken);
  const said = (re: RegExp) => expect(spoken.some((t) => re.test(t)), `spoken: ${re}`).toBe(true);
  // The question: options read one at a time, two bookmarked, read back, option one picked.
  said(/^Which driver should the tracker follow\?/);
  said(/^Option one: Lando Norris\. Recommended\.$/);
  said(/^You bookmarked two options\.$/);
  said(/^Okay, going with Lando Norris\.$/);
  said(/news feed for Lando Norris, all from sample data/); // built for the picked driver
  // Incremental features, each a voice turn.
  said(/last race panel/);
  said(/next race card/);
  said(/driver stats for Lando Norris/);
  said(/tabs for the calendar/);
  // Side thought stashed, not sent.
  said(/^Stashed\.$/);
  // Peek opened once mid-turn and closed again.
  expect(await page.evaluate(() => (window as unknown as { __peeks: boolean[] }).__peeks)).toEqual([false, true, false]);
  // Recap, recap again, rewind.
  said(/^Rewound\./);

  const s = await page.evaluate(() => window.__vc!.controller.getState());
  expect(s.peek).toBe(false);
  expect(s.shelf.map((i) => i.text)).toEqual([expect.stringMatching(/weather in Bangalore/i)]);
  expect(s.conversation.items.filter((i) => i.kind === 'user').map((i) => (i.kind === 'user' ? i.text : ''))).not.toContain(
    expect.stringMatching(/Bangalore/),
  );
  const notes = s.conversation.items.flatMap((i) => (i.kind === 'note' ? [i.label] : []));
  expect(notes).toEqual(expect.arrayContaining(['Recap', 'Rewound']));
  const answered = s.conversation.items.find((i) => i.kind === 'reply' && !!i.question);
  expect(answered?.kind === 'reply' && answered.answered?.answer).toEqual({ kind: 'option', index: 0 });
  expect(s.openMic).toBe(true);
});
