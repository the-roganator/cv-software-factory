/**
 * Martin's view, end to end: the console against the real admin service and the console's own server, both on one
 * throwaway store holding the samples (`admin.ts`), with a virtual passkey in the browser. Signed in, the page reads
 * the full events and shows him a visitor's report text, made plain; a visitor reads the public ones, which carry none.
 * Preview as visitor reads the public events from the console's server, and Back to admin the full ones again. The
 * audit log reads the public events for him too, and shows him what it shows a visitor. A session ended elsewhere closes the stream, and the page goes to the sign-in door. Needs Postgres: TEST_DATABASE_URL,
 * or Docker.
 */
import type { Page } from '@playwright/test';
import { enrolThroughTheDoor, type Harness, startHarness, virtualPasskey } from './admin.ts';
import { MARTINS_WORDS, REPORT_SHOWN } from './full.ts';
import { expect, test } from './support.ts';

const PORT = 18_328;

test.use({ baseURL: `http://localhost:${PORT}` });
test.describe.configure({ mode: 'serial' });

let harness: Harness;

test.beforeAll(async () => {
  harness = await startHarness(PORT, 'martins_view');
});
test.afterAll(async () => {
  await harness?.stop();
});

const SHEET = '/?motion=off&item=1268&sheet';
const WITHHELD = 'A visitor’s report from /contact.';

/** The event streams the page opens, by path, as they open. */
function streams(page: Page): string[] {
  const opened: string[] = [];
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.endsWith('/stream')) opened.push(pathname);
  });
  return opened;
}

test('a visitor reads the public events, and no report’s text', async ({ page }) => {
  const opened = streams(page);
  await page.goto(SHEET);
  const sheet = page.getByRole('dialog');
  await expect(sheet).toContainText(WITHHELD);
  await expect(sheet.locator('.report-said')).toHaveCount(0);
  expect(opened).toEqual(['/api/events/stream']);
});

test('Martin reads the full events, previews as a visitor, and comes back', async ({ page, browser }) => {
  await virtualPasskey(page);
  await enrolThroughTheDoor(page, await harness.code());
  const opened = streams(page);

  await test.step('signed in, the sheet quotes the report, made plain and inserted as text', async () => {
    await page.goto(SHEET);
    const said = page.getByRole('dialog').locator('.report-said');
    await expect(said).toContainText('Only you see this: a visitor wrote it');
    await expect(said.locator('blockquote')).toHaveText(REPORT_SHOWN);
    // The visitor's `<b>` is two letters, not markup.
    await expect(said.locator('b')).toHaveCount(0);
    await expect.poll(() => opened.includes('/admin/events/stream')).toBe(true);
    await expect(page.getByRole('link', { name: 'Martin’s sign-in' })).toHaveCount(0);
  });

  await test.step('Preview as visitor reads the public events from the console’s server', async () => {
    opened.length = 0;
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('button', { name: 'Martin', exact: true }).click();
    await page.getByRole('button', { name: 'Preview as visitor' }).click();
    const banner = page.getByRole('region', { name: 'Preview as visitor' });
    await expect(banner).toContainText(
      'Previewing as a visitor: the public stream, as the server sends it to anyone without your session. You are still signed in.',
    );
    await expect(page.getByRole('button', { name: 'Back to admin' })).toBeFocused();
    await expect(page.locator('header.top')).toContainText('VISITOR VIEW');
    await expect(page.getByRole('button', { name: 'Martin', exact: true })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Martin’s sign-in' })).toHaveCount(0);
    await expect.poll(() => opened).toEqual(['/api/events/stream']);

    await page.locator('.card[data-place="centre"]').click({ position: { x: 300, y: 40 } });
    const sheet = page.getByRole('dialog');
    await expect(sheet).toContainText(WITHHELD);
    await expect(sheet.locator('.report-said')).toHaveCount(0);
    await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  });

  await test.step('Back to admin reads the full events again', async () => {
    opened.length = 0;
    await page.getByRole('button', { name: 'Back to admin' }).click();
    await expect(page.getByRole('region', { name: 'Preview as visitor' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Martin', exact: true })).toBeVisible();
    await expect.poll(() => opened).toEqual(['/admin/events/stream']);
    await page.locator('.card[data-place="centre"]').click({ position: { x: 300, y: 40 } });
    await expect(page.getByRole('dialog').locator('.report-said blockquote')).toHaveText(REPORT_SHOWN);
  });

  await test.step('the audit log reads the public events, and shows him what it shows a visitor', async () => {
    opened.length = 0;
    const audit = '/?view=audit&item=1329';
    const rows = (p: Page) => p.locator('table.audit tbody tr:not(.day)');
    await page.goto(audit);
    await expect(page.getByRole('button', { name: 'Martin', exact: true })).toBeVisible();
    await expect(rows(page).filter({ hasText: 'A visitor reported a problem on /search' })).toContainText(
      'Its text is left out: a visitor wrote it.',
    );
    await expect(page.locator('main')).not.toContainText(MARTINS_WORDS);
    const his = await rows(page).allInnerTexts();
    await expect.poll(() => opened).toEqual(['/api/events/stream']);

    const visitor = await browser.newPage({ baseURL: harness.origin });
    await visitor.goto(audit);
    await expect(rows(visitor)).toHaveCount(his.length);
    expect(await rows(visitor).allInnerTexts()).toEqual(his);
    await visitor.close();

    // Back on the console, his full events again, for the session's end below.
    opened.length = 0;
    await page.goto(SHEET);
    await expect.poll(() => opened.includes('/admin/events/stream')).toBe(true);
  });

  await test.step('a session ended elsewhere closes the stream, and the page goes to the sign-in door', async () => {
    await harness.database.owner`update sessions set ended_at = now(), ended_by = 'revoked' where ended_at is null`;
    await expect(page).toHaveURL(/\?view=sign-in&ended=here$/, { timeout: 15_000 });
  });
});

test('Martin has his way out to Claude Code on a work item’s sheet, and a visitor is told it is his', async ({
  page,
}) => {
  // A visitor first: the sheet names it, links nowhere, and its tooltip says what it does when signed in.
  await page.goto('/?motion=off&item=1335&sheet');
  const sheet = page.getByRole('dialog', { name: /parser moves past a critical finding/ });
  await expect(sheet.locator('dt', { hasText: 'New session' })).toHaveCount(1);
  const fact = sheet.locator('dd', { has: page.locator('.claude-code') });
  await expect(fact).toHaveText('Claude Code');
  await expect(fact.locator('.claude-code')).toHaveAttribute(
    'title',
    'Start a Claude Code session on a real work item when signed in.',
  );
  await expect(fact.getByRole('link')).toHaveCount(0);
  // Once a session has opened a pull request for a work item, the sheet credits it apart from the line's own, and
  // the session to resume takes the new one's place: named for a visitor, never linked.
  await page.goto('/?motion=off&item=1315&sheet');
  const held = page.getByRole('dialog', { name: /The product page shows the wrong stock/ });
  await expect(held.locator('dt', { hasText: 'From a session' })).toHaveCount(1);
  await expect(held.locator('dd', { hasText: 'Martin’s own' })).toHaveText('#1338Martin’s own · open');
  await expect(held.locator('dt', { hasText: 'New session' })).toHaveCount(0);
  await expect(held.locator('dt', { hasText: 'Resume session' })).toHaveCount(1);
  await expect(held.locator('.claude-code')).toHaveText('Claude Code');
  await expect(held.locator('.claude-code')).toHaveAttribute(
    'title',
    'Resume a Claude Code session on a real work item when signed in.',
  );
  await expect(held.locator('dd', { has: page.locator('.claude-code') }).getByRole('link')).toHaveCount(0);
  // A second passkey, on a second device: the admin service holds two at most.
  await virtualPasskey(page);
  await enrolThroughTheDoor(page, await harness.code(), 'Phone');
  await page.goto('/?motion=off&item=1335&sheet');
  // One of the sheet's facts, and nowhere else on the page: a hold's card has none.
  await expect(page.locator('.claude-code')).toHaveCount(1);
  await expect(sheet.locator('dt', { hasText: 'New session' })).toHaveCount(1);
  // His is the two words alone. A sample is not work on the app, so it links nowhere, as its pull request's number does.
  await expect(fact).toHaveText('Claude Code');
  await expect(fact.getByRole('link')).toHaveCount(0);
});
