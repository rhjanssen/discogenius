import { expect, test } from '@playwright/test';

const baseURL = process.env.BASE_URL || `http://127.0.0.1:${process.env.E2E_PORT || '3737'}`;

const SETTINGS_SECTIONS = [
  ['media-management', 'Media Management'],
  ['metadata', 'Metadata'],
  ['metadata-source', 'Metadata Source'],
  ['audio-quality', 'Audio'],
  ['music-videos', 'Music Videos'],
  ['curation', 'Filters'],
  ['monitoring', 'Monitoring'],
  ['streaming-providers', 'Providers'],
  ['media-servers', 'Media Servers'],
  ['notifications', 'Notifications'],
  ['appearance', 'Appearance'],
  ['about', 'About'],
] as const;

test.describe('Settings page', () => {
  test('desktop: every category opens beside the list, without moving the page', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${baseURL}/settings`, { waitUntil: 'domcontentloaded' });
    const nav = page.getByRole('navigation', { name: 'Settings sections' });
    await expect(page.getByRole('heading', { name: 'Media Management', level: 2 })).toBeVisible();
    const top = (await nav.boundingBox())!.y;

    for (const [id, label] of SETTINGS_SECTIONS) {
      await nav.getByRole('link', { name: label, exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`/settings/${id}$`));
      await expect(page.locator('main section')).toHaveCount(1);
      await expect(page.locator(`#${id}`).getByRole('heading', { name: label, level: 2 })).toBeVisible();
      expect((await nav.boundingBox())!.y, label).toBe(top);
      expect(await page.evaluate(() => window.scrollY), label).toBe(0);
    }
  });

  test('phone: a list of categories, and one page per category with a way back', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${baseURL}/settings`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('main section')).toHaveCount(0);
    await page.getByRole('link', { name: 'Media Servers', exact: true }).click();
    await expect(page.locator('#media-servers')).toBeVisible();
    await page.getByRole('main').getByRole('link', { name: 'Settings', exact: true }).click();
    await expect(page).toHaveURL(/\/settings$/);
    await expect(page.getByRole('link', { name: 'Audio', exact: true })).toBeVisible();
  });

  test('theme selector works', async ({ page }) => {
    await page.goto(`${baseURL}/settings/appearance`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('radio', { name: /light/i })).toBeVisible();
    await expect(page.getByRole('radio', { name: /system/i })).toBeVisible();
    await page.getByRole('radio', { name: /dark/i }).click();
    await expect(page.locator('html')).toHaveClass(/dark/);
  });
});

test('settings about section shows current and latest version status', async ({ page }) => {
  await page.route('**/api/v1/config/about', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        version: '1.0.4',
        appVersion: '1.0.4',
        apiVersion: '1.0.4',
        latestVersion: '1.0.5',
        latestReleaseName: 'v1.0.5',
        latestReleaseUrl: 'https://github.com/rhjanssen/discogenius/releases/tag/v1.0.5',
        latestReleasePublishedAt: '2026-03-20T12:00:00.000Z',
        updateAvailable: true,
        updateStatus: 'update-available',
        checkedAt: '2026-03-20T12:30:00.000Z',
      }),
    });
  });

  await page.goto(`${baseURL}/settings/about`, { waitUntil: 'domcontentloaded' });
  const aboutHeading = page.locator('#about').getByText('About', { exact: true });
  await expect(aboutHeading).toBeVisible();

  await expect(page.locator('#about').getByText(/Current Version/i)).toBeVisible();
  await expect(page.locator('#about').getByText(/Latest Version/i)).toBeVisible();
  await expect(page.locator('#about').getByText(/Update Status/i)).toBeVisible();
  await expect(page.locator('#about').getByText('v1.0.4', { exact: true })).toBeVisible();
  await expect(page.locator('#about').getByText('v1.0.5', { exact: true })).toBeVisible();
  await expect(page.locator('#about').getByText('Update available', { exact: true })).toBeVisible();
  await expect(page.locator('#about').getByRole('link', { name: /open latest release notes/i })).toBeVisible();
});
