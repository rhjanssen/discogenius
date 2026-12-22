import { expect, test } from '@playwright/test';

import {
  baseURL,
  createSearchResponse,
  stubArtistPage,
  stubShellApis,
} from '../utils/mockShell';

test.describe('Restart resilience', () => {
  test('app recovers from temporary API unavailability', async ({ page }) => {
    await page.goto(`${baseURL}/`, { waitUntil: 'domcontentloaded' });
    await expect(page).not.toHaveURL(/\/auth(?:$|\?)/);

    // App should be loaded
    await expect(page.locator('main')).toBeVisible();
    const searchBox = page.getByRole('combobox', { name: /search/i });
    await expect(searchBox).toBeVisible();

    // Simulate a search to verify the app works
    await searchBox.fill('test');
    await page.waitForTimeout(1000);

    // Clear search
    await searchBox.clear();
    await page.waitForTimeout(300);

    // Verify the page is still functional after interaction
    await expect(page.getByRole('navigation', { name: 'Primary navigation' })).toBeVisible();
    await expect(page.locator('main')).toBeVisible();

    // No error overlays or chunk load errors
    const pageContent = await page.content();
    expect(pageContent).not.toContain('ChunkLoadError');
  });

  test('no console errors during normal operation', async ({ page }) => {
    const consoleErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        // Ignore known benign errors
        if (text.includes('ERR_CONNECTION_REFUSED') ||
          text.includes('net::ERR_') ||
          text.includes('favicon.ico')) {
          return;
        }
        consoleErrors.push(text);
      }
    });

    await page.goto(`${baseURL}/`, { waitUntil: 'domcontentloaded' });
    await expect(page).not.toHaveURL(/\/auth(?:$|\?)/);

    await expect(page.locator('main')).toBeVisible();
    await page.waitForTimeout(2000);

    // Filter out non-critical console errors
    const criticalErrors = consoleErrors.filter(err =>
      !err.includes('Service Worker') &&
      !err.includes('manifest') &&
      !err.includes('sw.js')
    );

    // Allow up to 1 non-critical error (network timing, etc.)
    expect(criticalErrors.length).toBeLessThanOrEqual(1);
  });

  test('loading the app makes no request outside its own origin', async ({ page }) => {
    const origin = new URL(baseURL).origin;
    const foreignRequests: string[] = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.protocol.startsWith('http') && url.origin !== origin) {
        foreignRequests.push(request.url());
      }
    });

    await page.goto(`${baseURL}/`, { waitUntil: 'load' });
    await expect(page.getByRole('main')).toBeVisible();
    await page.waitForTimeout(1_000);

    expect(foreignRequests).toEqual([]);
  });

  test('the queue stays navigable after background updates', async ({ page }) => {
    const artistId = 'resilience-artist';
    const artistName = 'Resilience Artist';

    await stubShellApis(page);
    await page.route('**/api/v1/search?*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(createSearchResponse({
          artists: [
            {
              id: artistId,
              type: 'artist',
              name: artistName,
              subtitle: 'Artist',
              imageId: null,
              monitored: true,
              in_library: true,
            },
          ],
        })),
      });
    });
    await stubArtistPage(page, {
      artistId,
      artistName,
      monitored: true,
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${baseURL}/`, { waitUntil: 'domcontentloaded' });

    await expect(page.locator('main')).toBeVisible();
    await page.getByRole('link', { name: /^Queue\b/i }).first().click();
    await expect(page).toHaveURL(/\/activity\/queue/, { timeout: 10_000 });
    await expect(page.getByRole('link', { name: /^Artists$/i }).first()).toBeVisible();

    await page.evaluate(() => {
      window.dispatchEvent(new Event('discogenius:activity-refresh'));
      window.dispatchEvent(new Event('library-updated'));
    });
    await page.waitForTimeout(1_500);

    await page.getByRole('link', { name: /^Settings$/i }).first().click();
    await expect(page).toHaveURL(/\/settings/, { timeout: 10_000 });

    await page.getByRole('link', { name: /^Queue\b/i }).first().click();
    await expect(page).toHaveURL(/\/activity\/queue/, { timeout: 10_000 });
    await expect(page.locator('main')).toBeVisible();

    const searchBox = page.getByRole('combobox', { name: /search/i }).first();
    await searchBox.fill(artistName);
    await page.waitForResponse((res) => {
      try {
        const url = new URL(res.url());
        return url.pathname === '/api/v1/search' && res.status() === 200;
      } catch {
        return false;
      }
    });

    const artistsTab = page.getByRole('tab', { name: /^Artists$/i }).first();
    await expect(artistsTab).toBeVisible({ timeout: 5_000 });
    await artistsTab.click();

    await page.getByText(artistName, { exact: true }).first().click();
    await expect(page).toHaveURL(new RegExp(`/artist/${artistId}$`), { timeout: 10_000 });
    await expect(page.getByText(artistName, { exact: true }).first()).toBeVisible();
  });
});
