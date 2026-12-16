import { expect, test, type Page } from '@playwright/test';

const baseURL = process.env.BASE_URL || `http://127.0.0.1:${process.env.E2E_PORT || '3737'}`;
const routeFallbackPattern = /Failed to load (Library|Search|Dashboard|Settings|Artist|Album|Video)|Something went wrong/i;
const routeBoundaryConsolePattern = /PageErrorBoundary|ErrorBoundary caught an error|Rendered more hooks|Failed to load (Library|Search|Dashboard|Settings|Artist|Album|Video)/i;

function watchRouteFailures(page: Page) {
  const pageErrors: Error[] = [];
  const boundaryErrors: string[] = [];

  page.on('pageerror', (error) => pageErrors.push(error));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    if (routeBoundaryConsolePattern.test(text)) {
      boundaryErrors.push(text);
    }
  });

  return {
    expectClean() {
      expect(pageErrors.map((error) => error.message)).toEqual([]);
      expect(boundaryErrors).toEqual([]);
    },
  };
}

async function expectNoRouteFallback(page: Page) {
  await expect(page.getByText(routeFallbackPattern)).toHaveCount(0);
}

async function expectLibraryRoot(page: Page) {
  await expect(page.locator('main')).toContainText(/Artists|Albums|Tracks|Videos|Your library is empty/i);
}

test.describe('App shell & navigation', () => {
  test('renders main layout with nav and search', async ({ page }) => {
    await page.goto(`${baseURL}/`, { waitUntil: 'domcontentloaded' });
    await expect(page).not.toHaveURL(/\/auth$/);

    // Layout should have nav drawer, search, and primary IA destinations
    await expect(page.getByRole('navigation', { name: 'Primary navigation' })).toBeVisible();
    const searchBox = page.getByRole('searchbox', { name: /search/i });
    await expect(searchBox).toBeVisible();

    // Settings link should be accessible
    const settingsBtn = page.getByRole('link', { name: /settings/i }).first();
    await expect(settingsBtn).toBeVisible();

    // Library, Activity, Discover, Playlists, and System should be in the drawer (no Dashboard link)
    await expect(page.getByRole('button', { name: /^library$/i })).toBeVisible();
    await expect(page.getByRole('button', { name: /^activity$/i })).toBeVisible();
    await expect(page.getByRole('link', { name: /^discover$/i })).toBeVisible();
    await expect(page.getByRole('link', { name: /^playlists$/i })).toBeVisible();
    await expect(page.getByRole('link', { name: /dashboard/i })).toHaveCount(0);
  });

  test('navigates to activity queue page and redirects /dashboard', async ({ page }) => {
    const failures = watchRouteFailures(page);

    await page.goto(`${baseURL}/`, { waitUntil: 'domcontentloaded' });
    await expect(page).not.toHaveURL(/\/auth$/);

    await page.getByRole('button', { name: /^activity$/i }).click();
    await page.getByRole('link', { name: /^queue/i }).first().click();
    await expect(page).toHaveURL(/\/activity\/queue/);
    await expectNoRouteFallback(page);

    await page.goto(`${baseURL}/dashboard`, { waitUntil: 'domcontentloaded' });
    await expect(page).toHaveURL(/\/activity\/queue/);
    await expectNoRouteFallback(page);
    failures.expectClean();
  });

  test('navigates to settings page', async ({ page }) => {
    const failures = watchRouteFailures(page);

    await page.goto(`${baseURL}/`, { waitUntil: 'domcontentloaded' });
    await expect(page).not.toHaveURL(/\/auth$/);

    const settingsBtn = page.getByRole('link', { name: /settings/i }).first();
    await settingsBtn.click();
    await expect(page).toHaveURL(/\/settings/);
    await expect(page.getByRole('main').getByText('Settings', { exact: true })).toBeVisible();
    await expectNoRouteFallback(page);
    failures.expectClean();
  });

  test('logo click navigates back to library (root)', async ({ page }) => {
    const failures = watchRouteFailures(page);

    await page.goto(`${baseURL}/dashboard`, { waitUntil: 'domcontentloaded' });
    await expect(page).not.toHaveURL(/\/auth$/);

    // Click logo to go home
    const logo = page.getByRole('link', { name: 'Discogenius library' });
    await logo.click();
    await expect(page).toHaveURL(`${baseURL}/`);
    await expectLibraryRoot(page);
    await expectNoRouteFallback(page);
    failures.expectClean();
  });

  test('top-level app routes render content instead of error fallbacks', async ({ page }) => {
    const failures = watchRouteFailures(page);
    const routes: Array<{ path: string; text: string | RegExp }> = [
      { path: '/', text: /Artists|Albums|Tracks|Videos|Your library is empty/i },
      { path: '/library', text: /Artists|Albums|Tracks|Videos|Your library is empty/i },
      { path: '/dashboard', text: 'Dashboard' },
      { path: '/settings', text: 'Settings' },
      // NOTE: the dedicated /search route was removed in 2.0.4 — search now lives
      // in the persistent nav bar, so there is no standalone /search page to test.
    ];

    for (const route of routes) {
      await page.goto(`${baseURL}${route.path}`, { waitUntil: 'domcontentloaded' });
      await expect(page).not.toHaveURL(/\/auth$/);
      await expect(page.locator('main')).toContainText(route.text);
      await expectNoRouteFallback(page);
    }

    failures.expectClean();
  });

  test('404 page shown for unknown routes', async ({ page }) => {
    await page.goto(`${baseURL}/nonexistent-route-12345`, { waitUntil: 'domcontentloaded' });
    await expect(page).not.toHaveURL(/\/auth$/);

    // Should show some kind of not-found content
    await expect(page.locator('body')).toContainText(/not found|404|page/i);
  });

  test('public health is minimal while API health reports authenticated diagnostics', async ({ request }) => {
    const publicResponse = await request.get(`${baseURL}/health`);
    expect(publicResponse.status()).toBe(200);
    const publicData = await publicResponse.json();
    // Liveness plus the login banner. Diagnostics stay on /api/health.
    expect(Object.keys(publicData).sort()).toEqual(['providerAuth', 'status']);
    expect(Array.isArray(publicData.providerAuth)).toBe(true);
    expect(['ok', 'degraded']).toContain(publicData.status);

    // E2E runs with application authentication disabled. Deployments with an
    // admin password require the normal API bearer token for this endpoint.
    const diagnosticsResponse = await request.get(`${baseURL}/api/health`);
    expect(diagnosticsResponse.status()).toBe(200);
    const diagnostics = await diagnosticsResponse.json();
    expect(['ok', 'degraded']).toContain(diagnostics.status);
    expect(diagnostics.preflight).toBeTruthy();
    expect(diagnostics.startup).toBeTruthy();
    expect(diagnostics.preflight.subsystems.database.schema.status).toBe('ok');
    expect(diagnostics.preflight.subsystems.database.deep).toMatchObject({
      status: 'warning',
      message: 'No completed deep database integrity check has been recorded',
    });
    expect(diagnostics.preflight.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ scope: 'database.deep', status: 'warning' }),
    ]));
  });
});
