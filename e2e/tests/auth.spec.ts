import { expect, test } from '@playwright/test';

const baseURL = process.env.BASE_URL || `http://127.0.0.1:${process.env.E2E_PORT || '3737'}`;

test.describe('Connect a service', () => {
  test('connecting TIDAL from the settings opens its page and shows the code', async ({ page }) => {
    const verificationUrl = `${baseURL}/health`;

    await page.route('**/api/v1/provider', async (route) => {
      const response = await route.fetch();
      const registry = await response.json();
      await route.fulfill({ json: { ...registry, providers: registry.providers.map((provider: Record<string, unknown>) => ({ ...provider, authenticated: false })) } });
    });

    await page.route('**/api/auth/status', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          connected: false,
          tokenExpired: false,
          refreshTokenExpired: false,
          hoursUntilExpiry: 0,
          canAccessShell: false,
          canAccessLocalLibrary: false,
          remoteCatalogAvailable: false,
          canAuthenticate: true,
          user: null,
          message: 'Connect your TIDAL account to access remote catalog features.',
        }),
      });
    });

    await page.route('**/api/auth/device-login**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          userCode: 'ABCD-EFGH',
          url: verificationUrl,
          expiresIn: 300,
          interval: 3,
        }),
      });
    });

    await page.route('**/api/auth/check-login', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          logged_in: false,
        }),
      });
    });

    await page.goto(`${baseURL}/settings/streaming-providers`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: /^add service$/i }).click();
    // The page is scrolled down here, and the app bar has to stay where it is.
    await expect.poll(async () => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await expect.poll(async () => page.evaluate(() => document.querySelector('header')?.getBoundingClientRect().top)).toBe(0);
    await page.getByRole('dialog').getByRole('button', { name: /^tidal$/i }).click();

    const popupPromise = page.waitForEvent('popup');
    await page.getByRole('button', { name: /^sign in to tidal$/i }).click();
    const popup = await popupPromise;

    await expect(page.getByText('ABCD-EFGH')).toBeVisible();
    await expect.poll(() => popup.url()).toBe(verificationUrl);

    await page.goBack();
    await expect(page.getByText('ABCD-EFGH')).toBeHidden();
  });
});
