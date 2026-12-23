import { expect, test, type Page } from '@playwright/test';
import { baseURL, createSearchResponse, stubShellApis } from '../utils/mockShell';

// Two-colour cover so UltraBlur has a palette to extract (same-origin SVG keeps the canvas untainted).
const cover = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#d4380d"/><stop offset="1" stop-color="#13c2c2"/></linearGradient></defs><rect width="300" height="300" fill="url(#g)"/></svg>`;

const album = {
  id: 'album-1', title: 'Material Album', artist_id: 'artist-1', artist_name: 'Bastille',
  cover_id: null, cover: null, cover_art_url: '/media-cover/Albums/1/cover.jpg', provider_cover_id: null,
  vibrant_color: null, release_date: '2024-01-01', quality: 'LOSSLESS', explicit: false,
  is_monitored: false, is_downloaded: false, downloaded: 0, monitored_lock: false, source: 'musicbrainz',
};

async function stubMaterials(page: Page) {
  await stubShellApis(page);
  await page.route((url) => url.pathname.startsWith('/media-cover/'), (route) =>
    route.fulfill({ contentType: 'image/svg+xml', body: cover }));
  await page.route((url) => url.pathname === '/api/v1/system/status/badges', (route) =>
    route.fulfill({ json: { unmappedFiles: 0, health: 'ok' } }));
  await page.route(/\/api\/v1\/album\/album-1\/(page|library-availability)$/, (route) => {
    if (route.request().url().endsWith('library-availability')) {
      return route.fulfill({ json: { releaseGroupId: 1, releaseGroupMbid: 'album-1', libraries: [], releases: [] } });
    }
    return route.fulfill({ json: { album: { ...album, track_count: 0 }, tracks: [], otherVersions: [], associatedVideos: [], artistPicture: null, artistCoverImageUrl: null } });
  });
  await page.route('**/api/v1/search?*', (route) => route.fulfill({
    json: createSearchResponse({
      artists: [{ id: 'artist-1', type: 'artist', name: 'Bastille', subtitle: 'Artist', imageId: null, monitored: false, in_library: false }],
    }),
  }));
}

const layers = (page: Page) => page.locator('[data-ultrablur-layer]');
const headerBackdrop = (page: Page) => page.locator('header [data-dg-acrylic="chrome"]');
const contentLayer = (page: Page) => page.locator('#main-content').locator('..');

/** One rendered pixel, as [r, g, b]: a screenshot decoded in the page's canvas. */
async function pixel(page: Page, x: number, y: number) {
  const shot = (await page.screenshot({ clip: { x, y, width: 1, height: 1 } })).toString('base64');
  return page.evaluate(async (src) => {
    const image = new Image();
    image.src = `data:image/png;base64,${src}`;
    await image.decode();
    const context = document.createElement('canvas').getContext('2d')!;
    context.drawImage(image, 0, 0);
    return Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3));
  }, shot);
}

/** Every element whose computed backdrop-filter is not `none`: its Fluent class, or its material role. */
function blurredElements(page: Page) {
  return page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('body *'))
    .filter((el) => getComputedStyle(el).backdropFilter !== 'none')
    .map((el) => el.className.split(' ').find((name) => name.startsWith('fui-'))
      ?? `${el.tagName}[${el.dataset.dgAcrylic ?? ''}]`));
}

// The header backdrop is the one blurred chrome surface: content scrolls under
// it. The inline pane only has the base beneath it, so it takes Acrylic fills unblurred.
const restingChrome = ['DIV[chrome]'];

async function openSortMenu(page: Page) {
  await page.goto(`${baseURL}/`);
  await page.getByRole('button', { name: 'Sort library' }).first().click();
  await expect(page.getByRole('menu')).toBeVisible();
  return page.locator('.fui-MenuPopover');
}

test.describe('Material system', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await stubMaterials(page);
  });

  test('pages without artwork rest on UltraBlur with Acrylic chrome; an open menu is the one blur', async ({ page }) => {
    await page.goto(`${baseURL}/`);
    await expect(page.getByRole('button', { name: 'Sort library' }).first()).toBeVisible();
    await expect(layers(page)).toHaveCount(1);
    await expect(layers(page)).toHaveCSS('opacity', '1');
    expect((await blurredElements(page)).sort()).toEqual(restingChrome.sort());
    await expect(page.locator('.fui-InlineDrawer')).toHaveCSS('background-color', 'rgba(252, 252, 252, 0.5)');

    const popover = await openSortMenu(page);
    await expect(popover).toHaveCSS('backdrop-filter', /blur\(30px\)/);
    await expect(popover).toHaveCSS('border-top-left-radius', '8px');
    expect(await blurredElements(page)).toEqual(['fui-MenuPopover']);
    // Chrome's thin luminosity fill needs its filter, so it is solid while the menu holds the blur.
    await expect(headerBackdrop(page)).toHaveCSS('background-color', 'rgb(249, 249, 249)');

    await page.keyboard.press('Escape');
    await expect(popover).toHaveCount(0);
    expect((await blurredElements(page)).sort()).toEqual(restingChrome.sort());
  });

  test('the content layer meets the chrome with CardStroke and an 8 px corner', async ({ page }) => {
    await page.goto(`${baseURL}/`);
    await expect(contentLayer(page)).toHaveCSS('border-top-left-radius', '8px');
    for (const edge of ['top', 'left']) {
      await expect(contentLayer(page)).toHaveCSS(`border-${edge}-width`, '1px');
      await expect(contentLayer(page)).toHaveCSS(`border-${edge}-color`, 'rgba(0, 0, 0, 0.06)');
    }
    // Header and pane are one chrome surface; the layer's stroke is the edge.
    await expect(headerBackdrop(page)).toHaveCSS('border-bottom-style', 'none');
    await expect(page.locator('.fui-InlineDrawer')).toHaveCSS('border-right-color', 'rgba(0, 0, 0, 0)');

    // Compact: no pane, so the header keeps its own edge over the content.
    await page.setViewportSize({ width: 400, height: 900 });
    await expect(contentLayer(page)).toHaveCSS('border-top-left-radius', '0px');
    await expect(headerBackdrop(page)).toHaveCSS('border-bottom-style', 'solid');
  });

  test('dark chrome over artwork carries the artwork hue', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    const blue = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300"><rect width="300" height="300" fill="#1e5a8c"/></svg>`;
    await page.route((url) => url.pathname.startsWith('/media-cover/'), (route) =>
      route.fulfill({ contentType: 'image/svg+xml', body: blue }));
    await page.goto(`${baseURL}/album/album-1`);
    await expect(layers(page).first()).toHaveCSS('opacity', '1');
    await expect(headerBackdrop(page)).toHaveCSS('backdrop-filter', 'blur(30px) contrast(0.5) brightness(0.35) saturate(3)');
    // Pane: low, past its items; header: right of the search box, over the UltraBlur.
    for (const [x, y] of [[140, 860], [1240, 24]]) {
      const [r, g, b] = await pixel(page, x, y);
      expect(b - r, `rgb(${r}, ${g}, ${b}) at ${x},${y}`).toBeGreaterThanOrEqual(12);
    }
  });

  test('the solid base beneath UltraBlur is SolidBackground Base', async ({ page }) => {
    await page.goto(`${baseURL}/`);
    await expect(page.getByTestId('app-base-layer')).toHaveCSS('background-color', 'rgb(243, 243, 243)');
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.getByTestId('app-base-layer')).toHaveCSS('background-color', 'rgb(32, 32, 32)');
  });

  test('the search flyout is the one blur while it is open, over the Acrylic header', async ({ page }) => {
    await page.goto(`${baseURL}/`);
    await page.getByRole('combobox', { name: /search/i }).fill('Bastille');
    const results = page.getByRole('dialog', { name: 'Search results' });
    await expect(results).toBeVisible();
    await expect(results).toHaveCSS('backdrop-filter', /blur\(30px\)/);
    expect(await blurredElements(page)).toEqual(['fui-Card']);
  });

  test('a tooltip over the overlay nav pane is solid; the pane is the one blur', async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 900 });
    await page.goto(`${baseURL}/`);
    await page.getByRole('button', { name: 'Toggle navigation' }).click();
    const drawer = page.locator('.fui-OverlayDrawer');
    await expect(drawer).toBeVisible();
    await expect(drawer).toHaveCSS('backdrop-filter', /blur\(30px\)/);

    await drawer.getByRole('button', { name: 'Close navigation' }).hover();
    const tooltip = page.locator('.fui-Tooltip__content', { hasText: 'Close navigation' });
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toHaveCSS('backdrop-filter', 'none');
    await expect(tooltip).toHaveCSS('background-color', 'rgb(249, 249, 249)');
    expect(await blurredElements(page)).toEqual(['fui-OverlayDrawer']);
  });

  test('a transient opened over another transient is solid', async ({ page }) => {
    await openSortMenu(page);
    // No screen in the app nests menus yet; add a second Fluent portal as a submenu would.
    await page.evaluate(() => {
      const portal = document.createElement('div');
      portal.setAttribute('data-portal-node', 'true');
      portal.innerHTML = '<div class="fui-MenuPopover" id="nested-surface">Submenu</div>';
      document.body.appendChild(portal);
    });
    await expect(page.locator('#nested-surface')).toHaveCSS('backdrop-filter', 'none');
    await expect(page.locator('#nested-surface')).toHaveCSS('background-color', 'rgb(249, 249, 249)');
    expect(await blurredElements(page)).toEqual(['fui-MenuPopover']);
  });

  test('artwork UltraBlur crossfades to the resting palette on a page without artwork', async ({ page }) => {
    await page.goto(`${baseURL}/album/album-1`);
    await expect(page.getByRole('heading', { name: 'Material Album' })).toBeVisible();
    await expect(layers(page)).toHaveCount(1);
    await expect(layers(page).first()).toHaveCSS('opacity', '1');
    expect((await blurredElements(page)).sort()).toEqual(restingChrome.sort());

    // Sample the incoming layer's computed opacity every frame until the artwork is removed.
    const samples = page.evaluate(() => new Promise<number[]>((resolve) => {
      const layer = document.querySelector('[data-testid="app-base-layer"] [data-ultrablur-layer]')!;
      const seen: number[] = [];
      const tick = () => {
        if (!layer.isConnected) return resolve(seen);
        if (layer.nextElementSibling) seen.push(Number(getComputedStyle(layer.nextElementSibling).opacity));
        requestAnimationFrame(tick);
      };
      tick();
    }));
    await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: 'Settings' }).click();
    const opacities = await samples;
    expect(opacities.some((opacity) => opacity > 0.05 && opacity < 0.95), opacities.join(',')).toBe(true);
    await expect(layers(page)).toHaveCount(1);
    await expect(layers(page)).toHaveCSS('opacity', '1');
  });

  test('reduced transparency: solid fills, no blur and no UltraBlur bitmap', async ({ page }) => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }] });

    await page.goto(`${baseURL}/`);
    await expect(page.getByRole('button', { name: 'Sort library' }).first()).toBeVisible();
    expect(await blurredElements(page)).toEqual([]);
    // LayerFill (#FFFFFF at 50 %) flattened onto #F3F3F3.
    await expect(page.locator('#main-content').locator('..')).toHaveCSS('background-color', 'rgb(249, 249, 249)');

    const popover = await openSortMenu(page);
    await expect(popover).toHaveCSS('backdrop-filter', 'none');
    // AcrylicInAppFillColorDefault fallback.
    await expect(popover).toHaveCSS('background-color', 'rgb(249, 249, 249)');
    await expect(popover).toHaveCSS('background-image', 'none');
    await page.keyboard.press('Escape');

    await page.goto(`${baseURL}/album/album-1`);
    await expect(layers(page).first()).toBeAttached();
    await expect(layers(page).first()).toHaveCSS('display', 'none');
  });

  test('forced colors: system colours with a stroke, no blur', async ({ page }) => {
    await page.emulateMedia({ forcedColors: 'active' });

    const popover = await openSortMenu(page);
    await expect(popover).toHaveCSS('backdrop-filter', 'none');
    await expect(popover).toHaveCSS('border-top-style', 'solid');
    await page.keyboard.press('Escape');
    expect(await blurredElements(page)).toEqual([]);
  });
});
