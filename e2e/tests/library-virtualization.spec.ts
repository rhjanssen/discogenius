import { expect, test, type Page } from '@playwright/test';

import { baseURL, stubShellApis } from '../utils/mockShell';

const TOTAL = 2000;

function pagedResponse(url: URL, makeItem: (index: number) => Record<string, unknown>) {
  const limit = Number(url.searchParams.get('limit') ?? 50);
  const offset = Number(url.searchParams.get('offset') ?? 0);
  const end = Math.min(TOTAL, offset + limit);
  const items = Array.from({ length: Math.max(0, end - offset) }, (_, i) => makeItem(offset + i));
  return JSON.stringify({ items, limit, offset, total: TOTAL, hasMore: end < TOTAL });
}

async function stubLargeLibrary(page: Page) {
  await stubShellApis(page);
  await page.route((url) => url.pathname === '/api/v1/track', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pagedResponse(new URL(route.request().url()), (i) => ({
        id: `track-${i}`,
        title: `Track ${i}`,
        artist_name: 'Test Artist',
        album_title: 'Test Album',
        album_id: 'album-1',
        duration: 180,
        quality: 'FLAC',
        track_number: (i % 12) + 1,
        volume_number: 1,
        downloaded: false,
        is_downloaded: false,
        is_monitored: true,
        files: [],
      })),
    });
  });
  await page.route((url) => url.pathname === '/api/v1/video', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pagedResponse(new URL(route.request().url()), (i) => ({
        id: `video-${i}`,
        title: `Video ${i}`,
        artist_id: 'artist-1',
        artist_name: 'Test Artist',
        duration: 240,
        cover_id: null,
        quality: null,
        is_monitored: true,
        is_downloaded: false,
      })),
    });
  });
}

const domNodeCount = (page: Page) => page.evaluate(() => document.querySelectorAll('*').length);

// Scrolls to the bottom until every page is loaded, as a user reaching the end of the list would.
async function scrollThroughAllPages(page: Page, lastItemText: string) {
  for (let step = 0; step < 200; step += 1) {
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await page.waitForTimeout(50);
    if (await page.getByText(lastItemText, { exact: true }).count()) return;
  }
  throw new Error(`never reached ${lastItemText}`);
}

for (const { tab, first, last } of [
  { tab: 'Tracks', first: 'Track 0', last: `Track ${TOTAL - 1}` },
  { tab: 'Videos', first: 'Video 0', last: `Video ${TOTAL - 1}` },
]) {
  test(`${tab} keeps the DOM bounded while scrolling through ${TOTAL / 50} pages`, async ({ page }) => {
    await stubLargeLibrary(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${baseURL}/`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('tab', { name: new RegExp(`^${tab}$`) }).click();
    await expect(page.getByText(first, { exact: true })).toBeVisible();
    const firstPageNodes = await domNodeCount(page);

    await scrollThroughAllPages(page, last);

    expect(await page.getByText(first, { exact: true }).count()).toBe(0);
    expect(await domNodeCount(page)).toBeLessThanOrEqual(firstPageNodes * 2);
  });
}
