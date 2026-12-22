import { expect, test } from '@playwright/test';

import { baseURL, stubShellApis } from '../utils/mockShell';

test.describe('Offline', () => {
  test('the shell says it is offline, and a page opened offline loads once the connection returns', async ({ page, context }) => {
    await stubShellApis(page);
    await page.goto(`${baseURL}/`, { waitUntil: 'networkidle' });
    await expect(page.getByRole('link', { name: 'Albums' })).toBeVisible();
    const offlineNotice = page.getByTestId('offline-notice');
    await expect(offlineNotice).toHaveCount(0);

    await context.setOffline(true);
    await expect(offlineNotice).toBeVisible();
    await expect(offlineNotice).toContainText("You're offline");

    let albumRequests = 0;
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/v1/album') albumRequests += 1;
    });
    await page.getByRole('link', { name: 'Albums' }).click();
    await expect(offlineNotice).toBeVisible();
    expect(albumRequests).toBe(0);

    const albumsLoaded = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/v1/album' && response.ok());
    await context.setOffline(false);
    await albumsLoaded;
    await expect(offlineNotice).toHaveCount(0);
  });
});
