import { expect, test, type Page } from '@playwright/test';

import { baseURL, createSearchResponse, stubShellApis } from '../utils/mockShell';

const libraryArtist = {
  id: '777',
  type: 'artist',
  name: 'Bastille',
  subtitle: 'Artist',
  imageId: null,
  monitored: true,
  in_library: true,
};

async function stubSearch(page: Page, options: { localArtists: unknown[]; remoteStatus: number }) {
  const legs: string[] = [];
  await page.route('**/api/v1/search?*', async (route) => {
    const isRemote = new URL(route.request().url()).searchParams.get('remote') === '1';
    legs.push(isRemote ? 'remote' : 'local');
    if (isRemote && options.remoteStatus !== 200) {
      await route.fulfill({ status: options.remoteStatus, json: { detail: 'The music catalog is unavailable' } });
      return;
    }
    await route.fulfill({
      json: createSearchResponse({ artists: isRemote ? [] : options.localArtists as Array<Record<string, unknown>> }),
    });
  });
  return legs;
}

async function typeSearch(page: Page, query: string) {
  await page.goto(`${baseURL}/`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('searchbox', { name: /search/i }).fill(query);
}

test.describe('Failures are not shown as empty results', () => {
  test('a catalog outage with no library match says the catalog is unavailable, and Retry searches again', async ({ page }) => {
    await stubShellApis(page);
    const legs = await stubSearch(page, { localArtists: [], remoteStatus: 503 });

    await typeSearch(page, 'Zzz Unknown Band');

    const alert = page.getByRole('alert').filter({ hasText: 'Music catalog unavailable' });
    await expect(alert).toBeVisible();
    await expect(page.getByText(/No results found for/)).toHaveCount(0);

    const before = legs.length;
    await alert.getByRole('button', { name: 'Retry' }).click();
    await expect.poll(() => legs.length).toBeGreaterThan(before);
    await expect(alert).toBeVisible();
  });

  test('a catalog outage keeps library results visible beside the warning', async ({ page }) => {
    await stubShellApis(page);
    await stubSearch(page, { localArtists: [libraryArtist], remoteStatus: 500 });

    await typeSearch(page, 'Bastille');

    await expect(page.getByText('The music catalog is unavailable. Only library results are shown.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Bastille' }).first()).toBeVisible();
    await expect(page.getByText(/No results found for/)).toHaveCount(0);
  });

  test('a failed unmapped-files load shows an error with Retry, not the empty state', async ({ page }) => {
    await stubShellApis(page);
    let calls = 0;
    await page.route('**/api/v1/unmapped**', async (route) => {
      calls += 1;
      await route.fulfill({ status: 500, json: { detail: 'Unmapped files query failed' } });
    });

    await page.goto(`${baseURL}/unmapped`, { waitUntil: 'domcontentloaded' });

    const alert = page.getByRole('alert').filter({ hasText: 'Failed to load unmapped files' });
    await expect(alert).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('No unmapped files found')).toHaveCount(0);

    const before = calls;
    await alert.getByRole('button', { name: 'Retry' }).click();
    await expect.poll(() => calls).toBeGreaterThan(before);
  });
});
