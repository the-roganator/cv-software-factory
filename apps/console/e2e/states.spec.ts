/**
 * The states the design system's README describes for when there is nothing ordinary to show, each made by
 * standing in for the server's answer.
 */
import { AxeBuilder } from '@axe-core/playwright';
import { type Page, type Route, webkit } from '@playwright/test';
import { adminService, consoleUrl, emptyStore, expect, test } from './support.ts';

const noFindings = async (page: Page) =>
  expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).analyze()).violations).toEqual([]);

test('while connecting, the stations wait, idle, and the header says so', async ({ page }) => {
  await page.route('**/api/events?after=0', () => {});
  await page.goto(consoleUrl());
  await expect(page.locator('header .status')).toHaveText('Connecting to the factory');
  await expect(page.getByRole('button', { name: 'Sense: reading the factory’s events' })).toBeDisabled();
  await noFindings(page);
});

/** Opens the page with its entry's script held, as on a slow connection, and says what asked for the events. */
async function readsOnOpening(page: Page) {
  let arrive = () => {};
  const arrived = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  await page.route('**/assets/index-*.js', async (route) => {
    await arrived;
    await route.continue();
  });
  const reads: string[] = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/api/events?after=0')) reads.push(request.resourceType());
  });
  const first = page.waitForRequest('**/api/events?after=0');
  await page.goto(consoleUrl(), { waitUntil: 'commit' });
  await first;
  const early = [...reads];

  arrive();
  await expect(page.getByRole('button', { name: /^Sense: / })).toBeEnabled();
  return { early, reads };
}

test('the page asks for its events once, while the rest of its script is still on its way', async ({ page }) => {
  // A `fetch`, which the page's script takes up, and not a preload, which only some browsers match to one.
  expect(await readsOnOpening(page)).toEqual({ early: ['fetch'], reads: ['fetch'] });
});

test('Safari’s engine asks for the events once too', async ({ baseURL }) => {
  // WebKit matches no preload to a `fetch`: with one in the page, it asked for the whole log twice.
  // With no arguments: the configuration's are Chromium's, which WebKit refuses.
  const browser = await webkit.launch({ args: [] });
  try {
    const page = await browser.newPage({ ...(baseURL && { baseURL }) });
    expect(await readsOnOpening(page)).toEqual({ early: ['fetch'], reads: ['fetch'] });
  } finally {
    await browser.close();
  }
});

test('the stations take their states as the events arrive, and keep still when motion is switched off', async ({
  page,
}) => {
  // The stations are custom elements: JSX hands them their state as properties, which they reflect as attributes.
  const stations = () =>
    page
      .locator('sf-station')
      .evaluateAll((elements) =>
        elements.map((element) => ['kind', 'status', 'beacon', 'motion'].map((name) => element.getAttribute(name))),
      );
  let arrive = () => {};
  const arrived = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  await page.route('**/api/events?after=0', async (route) => {
    await arrived;
    await route.continue();
  });
  await page.goto(consoleUrl({ motion: true }));
  await expect(page.getByRole('button', { name: 'Sense: reading the factory’s events' })).toBeDisabled();
  const kinds = ['sense', 'triage', 'plan', 'build', 'gates', 'review', 'release', 'verify'];
  expect(await stations()).toEqual(kinds.map((kind) => [kind, 'idle', null, null]));

  arrive();
  const drawn = [
    ['sense', 'idle', null],
    ['triage', 'blocked', null],
    ['plan', 'blocked', null],
    ['build', 'working', 'needs-you'],
    ['gates', 'blocked', null],
    ['review', 'blocked', null],
    // The canary runs; #1321's deploy is not Martin's yet, its checks running.
    ['release', 'working', null],
    // #1294's flag waits for Martin to widen it.
    ['verify', 'blocked', null],
  ];
  await expect.poll(stations).toEqual(drawn.map((station) => [...station, null]));
  await page.getByRole('group', { name: 'Motion' }).getByRole('button', { name: 'STILL' }).click();
  await expect.poll(stations).toEqual(drawn.map((station) => [...station, 'off']));
  await page.getByRole('group', { name: 'Motion' }).getByRole('button', { name: 'MOTION' }).click();
  await expect.poll(stations).toEqual(drawn.map((station) => [...station, null]));
});

test('when the factory can’t be reached, the console says so and keeps trying', async ({ page }) => {
  let tries = 0;
  await page.route('**/api/events?after=0', (route) => {
    tries++;
    return route.fulfill({ status: 503, body: '' });
  });
  await page.goto(consoleUrl());
  await expect(page.getByRole('status').filter({ hasText: 'Unreachable' })).toBeVisible();
  await expect.poll(() => tries, { timeout: 8000 }).toBeGreaterThan(1);
  await noFindings(page);
});

test('an empty store keeps the idle line, and says where the work will appear', async ({ page }) => {
  await emptyStore(page, null);
  await page.goto(consoleUrl());
  await expect(page.getByText('Nothing yet')).toBeVisible();
  await expect(page.locator('header .status')).toHaveText('Line not started');
  await expect(page.getByRole('button', { name: /^Sense: idle, none/ })).toBeVisible();
  await noFindings(page);
});

test('an empty store for real events says the senses are watching, and sends nobody to the samples', async ({
  page,
}) => {
  await emptyStore(page, 'real');
  await page.goto(consoleUrl());
  await expect(page.getByText('Watching, nothing yet')).toBeVisible();
  await expect(page.getByText('The first tickets usually appear within fifteen minutes.')).toBeVisible();
  await expect(page.getByText('make samples won’t load into it')).toBeVisible();
  await expect(page.getByText('Nothing yet', { exact: true })).toHaveCount(0);
  await noFindings(page);
});

test('a dropped connection keeps the page, and says when it dropped', async ({ page }) => {
  await page.route('**/api/events/stream*', (route) => route.fulfill({ status: 503, body: '' }));
  await page.goto(consoleUrl());
  await expect(page.getByRole('status').filter({ hasText: 'The connection to the factory dropped at' })).toBeVisible();
  await expect(page.locator('header .status')).toHaveText('Reconnecting');
  await expect(page.locator('.card[data-place="centre"]')).toBeVisible();
});

/**
 * Martin's full stream, standing in for an admin service a deploy replaces: each of the first `stopping` streams opens
 * and is told the service is stopping, and the next stays open. When each was opened, and what the header said then, is kept.
 */
async function stoppingService(page: Page, stopping: number): Promise<() => Promise<{ at: number; status: string }[]>> {
  await adminService(page, 'martin');
  await page.addInitScript((stopping: number) => {
    const Real = globalThis.EventSource;
    const opened: { at: number; status: string }[] = [];
    (globalThis as { sfOpened?: unknown }).sfOpened = opened;
    class Full extends EventTarget {
      readyState = 0;
      onopen: ((event: Event) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      constructor() {
        super();
        const nth = opened.push({
          at: performance.now(),
          status: document.querySelector('header .status')?.textContent ?? '',
        });
        setTimeout(() => {
          if (this.readyState === 2) return;
          this.readyState = 1;
          this.onopen?.(new Event('open'));
          if (nth <= stopping) {
            this.dispatchEvent(new MessageEvent('ended', { data: JSON.stringify({ why: 'stopping' }) }));
          }
        }, 50);
      }
      close() {
        this.readyState = 2;
      }
    }
    class Either {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSED = 2;
      constructor(url: string, init?: EventSourceInit) {
        // biome-ignore lint/correctness/noConstructorReturn: one name for two kinds of stream, as the page knows it
        return url.startsWith('/admin/events/stream') ? new Full() : new Real(url, init);
      }
    }
    (globalThis as { EventSource: unknown }).EventSource = Either;
  }, stopping);
  return () => page.evaluate(() => (globalThis as { sfOpened?: { at: number; status: string }[] }).sfOpened ?? []);
}

test('an admin service that stops for a deploy is followed on the next at once, and the page says nothing', async ({
  page,
}) => {
  const opened = await stoppingService(page, 1);
  await page.goto(consoleUrl());
  await expect.poll(async () => (await opened()).length).toBe(2);
  const [first, second] = await opened();
  // At once, not after the wait a dropped connection gets, and never said to be reconnecting.
  expect((second?.at ?? 0) - (first?.at ?? 0)).toBeLessThan(1000);
  await expect(page.locator('header .status')).not.toHaveText('Reconnecting');
  await expect(page.getByRole('status').filter({ hasText: 'The connection to the factory dropped at' })).toHaveCount(0);
  // And it stays the one stream.
  await page.waitForTimeout(500);
  expect(await opened()).toHaveLength(2);
});

test('an admin service that says it is stopping again at once is waited for, as one that is down', async ({ page }) => {
  const opened = await stoppingService(page, 2);
  await page.goto(consoleUrl());
  await expect(page.locator('header .status')).toHaveText('Reconnecting');
  await expect(page.getByRole('status').filter({ hasText: 'The connection to the factory dropped at' })).toBeVisible();
  await expect.poll(async () => (await opened()).length, { timeout: 10_000 }).toBe(3);
  const [, second, third] = await opened();
  expect((third?.at ?? 0) - (second?.at ?? 0)).toBeGreaterThan(4000);
  await expect(page.locator('header .status')).not.toHaveText('Reconnecting');
});

test('an empty store whose connection drops draws no bottom row, as before it answered', async ({ page }) => {
  await page.route('**/api/events?after=0', (route) => route.fulfill({ json: [] }));
  const held: Route[] = [];
  await page.route('**/api/events/stream*', (route) => {
    held.push(route);
  });
  await page.goto(consoleUrl());
  // The store answered, empty: the bottom row draws once its chunks are in.
  await expect(page.locator('section.bottom')).toBeVisible();
  for (const route of held.splice(0)) await route.fulfill({ status: 503, body: '' });
  await expect(page.locator('header .status')).toHaveText('Reconnecting');
  await expect(page.locator('section.bottom')).toHaveCount(0);
});

test('events from a newer factory are left out, with a note', async ({ page, request }) => {
  const events = (await (await request.get('/api/events')).json()) as { seq: number }[];
  const last = events.at(-1) ?? { seq: 0 };
  await page.route('**/api/events?after=0', (route) =>
    route.fulfill({ json: [...events, { ...last, seq: last.seq + 1, type: 'robot.danced', version: 1 }] }),
  );
  let after: string | null = null;
  await page.route('**/api/events/stream*', (route) => {
    after = new URL(route.request().url()).searchParams.get('after');
  });
  await page.goto(consoleUrl());
  await expect(page.getByText('One event was written by a newer version of the factory')).toBeVisible();
  await expect(page.locator('.transport .count')).toHaveText('29 of 29');
  // The stream carries on after the event left out, so it is never sent, or counted, twice.
  await expect.poll(() => after).toBe(String(last.seq + 1));
});

test('a screenshot that fails to load says so in its place', async ({ page }) => {
  await page.route('**/artifacts/**', (route) => route.fulfill({ status: 404, body: '' }));
  await page.goto(consoleUrl({ item: '1296' }));
  const card = page.locator('.card[data-place="centre"]');
  await card.scrollIntoViewIfNeeded();
  await expect(card.getByRole('img', { name: /It could not be loaded/ }).first()).toBeVisible();
});

test('a whole page shows the window around its first mark, and counts the marks outside it', async ({
  page,
  request,
}) => {
  type Shot = { kind: string; width: number; height: number; boxes: { y: number; label: string }[] };
  type Event = { work_item: string | null; type: string; artifacts: Shot[] };
  const events = (await (await request.get('/api/events')).json()) as Event[];
  // The fix's picture as a whole page, 1600 tall: its first mark far down, and a second where the mark was, near the top.
  for (const event of events) {
    if (event.work_item !== '1296' || event.type !== 'verification.finished') continue;
    for (const shot of event.artifacts) {
      const [mark] = shot.boxes;
      if (shot.kind !== 'screenshot' || !mark) continue;
      shot.height = 1600;
      shot.boxes = [{ ...mark, y: 1200, label: 'Further down' }, mark];
    }
  }
  await page.route('**/api/events?after=0', (route) => route.fulfill({ json: events }));
  await page.goto(consoleUrl({ item: '1296' }));
  const after = page.locator('.card[data-place="centre"] .wipe .wipe-after .shot');
  await after.scrollIntoViewIfNeeded();
  await expect(after.locator('.fold')).toHaveText('↑ 1 more mark outside the frame');
  await expect(after.locator('.mk')).toHaveCount(1);
  const frame = await after.boundingBox();
  const mark = await after.locator('.mk').boundingBox();
  if (!frame || !mark) throw new Error('No frame or mark');
  // The window would put the mark a third of the way down, but stops at the page's foot: it shows the last 800 of
  // the page's 1600, each of the 1280 wide page's pixels drawn at the frame's width.
  expect(Math.abs(mark.y - frame.y - ((1200 - 800) / 1280) * frame.width)).toBeLessThan(1);
  // The before side, 800 tall, has no window further down to show: it stays at its top.
  const before = page.locator('.card[data-place="centre"] .wipe .wipe-before .shot');
  const image = await before.locator('img').boundingBox();
  if (!image) throw new Error('No image');
  expect(Math.abs(image.y - frame.y)).toBeLessThan(1);
});

test('a wipe’s two sides show one window when one page is longer than the other', async ({ page, request }) => {
  type Shot = { kind: string; height: number; boxes: { y: number }[] };
  type Event = { work_item: string | null; type: string; artifacts: Shot[] };
  const events = (await (await request.get('/api/events')).json()) as Event[];
  // The fix's picture as a longer page than the one before it, 1411 tall against 800, its mark where it was.
  for (const event of events) {
    if (event.work_item !== '1296' || event.type !== 'verification.finished') continue;
    for (const shot of event.artifacts) if (shot.kind === 'screenshot' && shot.boxes.length) shot.height = 1411;
  }
  await page.route('**/api/events?after=0', (route) => route.fulfill({ json: events }));
  await page.goto(consoleUrl({ item: '1296' }));
  const wipe = page.locator('.card[data-place="centre"] .wipe');
  await wipe.scrollIntoViewIfNeeded();
  await expect(wipe.locator('.wipe-after .mk')).toHaveCount(1);
  const before = await wipe.locator('.wipe-before img').boundingBox();
  const after = await wipe.locator('.wipe-after img').boundingBox();
  if (!before || !after) throw new Error('No image');
  expect(Math.abs(after.y - before.y)).toBeLessThan(0.5);
});

test('a panel’s chunk that never arrives leaves the page as it is, with a notice in its place', async ({ page }) => {
  // As a page older than the console's last deploy would ask for a chunk no longer served.
  await page.route('**/assets/NeedsYou-*.js', (route) => route.fulfill({ status: 404 }));
  await page.goto(consoleUrl());
  await expect(
    page.getByText('Needs you, Patching, Controls, Flags, Guardrails and Spend couldn’t be shown.'),
  ).toContainText('Reloading the page may bring them back.');
  // The first view is whole, and nothing of the bottom row draws in its place.
  await expect(page.locator('sf-station')).toHaveCount(8);
  await expect(page.locator('section.canary')).toBeVisible();
  await expect(page.locator('#guardrails-summary')).toHaveCount(0);
  const notice = await new AxeBuilder({ page })
    .include('main .notice')
    .withTags(['wcag2a', 'wcag2aa', 'wcag22aa'])
    .analyze();
  expect(notice.violations).toEqual([]);
});

test('the bottom row draws when the summaries can’t, and says what is missing in their place', async ({ page }) => {
  await page.route('**/assets/Summaries-*.js', (route) => route.fulfill({ status: 404 }));
  await page.goto(consoleUrl());
  // Each in its place: Patching's under Needs you, and Guardrails' between Flags and Spend; the rest of the row is whole.
  await expect(page.locator('.bottom-main > *')).toHaveCount(2);
  await expect(page.locator('.bottom-main > :nth-child(1)')).toHaveClass(/needs/);
  await expect(page.locator('.bottom-main > :nth-child(2)')).toHaveText(
    'Not loadedPatching couldn’t be shown. Reloading the page may bring it back.',
  );
  await expect(page.locator('.bottom-side > *')).toHaveCount(4);
  await expect(page.locator('.bottom-side > :nth-child(3)')).toHaveText(
    'Not loadedGuardrails couldn’t be shown. Reloading the page may bring it back.',
  );
  await expect(page.locator('#patching-summary, #guardrails-summary')).toHaveCount(0);
});

test('a panel’s sheet whose chunk never arrives says so over the page, and opening it again asks again', async ({
  page,
}) => {
  // Patching's sheet's code fails to come, as on a poor connection, until the notice has said so (the page asks for it
  // twice each time: a preload, then the import); then it is answered.
  let failing = true;
  let answered = 0;
  await page.route('**/assets/Patching-*.js', (route) => {
    if (failing) return route.fulfill({ status: 404 });
    answered++;
    return route.continue();
  });
  await page.goto(consoleUrl());
  const open = page.locator('#patching-summary').getByRole('button', { name: /^All \d+ moves$/ });
  await open.click();
  const notice = page.locator('.notice.over');
  await expect(notice).toContainText(
    'Patching’s sheet couldn’t be shown. Close this and open it again to try again, or reload the page.',
  );
  await expect(notice).toBeInViewport();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await notice.getByRole('button', { name: 'Close' }).click();
  await expect(notice).toHaveCount(0);
  failing = false;
  // Opened again, it asks again, and opens.
  await open.click();
  await expect(page.getByRole('dialog', { name: 'Patching' })).toBeVisible();
  expect(answered).toBeGreaterThan(0);
  await expect(notice).toHaveCount(0);
});
