import { expect, test, type Page } from '@playwright/test';
import { baseURL, stubShellApis } from '../utils/mockShell';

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
}

const layers = (page: Page) => page.locator('[data-ultrablur-layer]');

/** Every element whose computed backdrop-filter is not `none`. */
function blurredElements(page: Page) {
  return page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('body *'))
    .filter((el) => getComputedStyle(el).backdropFilter !== 'none')
    .map((el) => el.className.split(' ').find((name) => name.startsWith('fui-')) ?? el.tagName));
}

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

  test('neutral pages show only the Fluent base, and an open menu is the one Acrylic blur', async ({ page }) => {
    const popover = await openSortMenu(page);
    await expect(layers(page)).toHaveCount(0);
    await expect(page.getByTestId('app-base-layer')).toHaveCSS('background-color', 'rgb(245, 245, 245)');

    await expect(popover).toHaveCSS('backdrop-filter', /blur\(30px\)/);
    expect(await blurredElements(page)).toEqual(['fui-MenuPopover']);
  });

  test('artwork UltraBlur fades in on the album page and out on a neutral page', async ({ page }) => {
    await page.goto(`${baseURL}/album/album-1`);
    await expect(page.getByRole('heading', { name: 'Material Album' })).toBeVisible();
    // One base copy plus the clipped header copy, both fully faded in.
    await expect(layers(page)).toHaveCount(2);
    await expect(layers(page).first()).toHaveCSS('opacity', '1');
    expect(await blurredElements(page)).toEqual([]);

    // Sample the base layer's computed opacity every frame until it is removed.
    const samples = page.evaluate(() => new Promise<number[]>((resolve) => {
      const layer = document.querySelector('[data-testid="app-base-layer"] [data-ultrablur-layer]')!;
      const seen: number[] = [];
      const tick = () => {
        if (!layer.isConnected) return resolve(seen);
        seen.push(Number(getComputedStyle(layer).opacity));
        requestAnimationFrame(tick);
      };
      tick();
    }));
    await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: 'Settings' }).click();
    const opacities = await samples;
    expect(opacities.some((opacity) => opacity > 0.05 && opacity < 0.95), opacities.join(',')).toBe(true);
    await expect(layers(page)).toHaveCount(0);
  });

  test('reduced transparency: solid Acrylic fallback and no UltraBlur bitmap', async ({ page }) => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }] });

    const popover = await openSortMenu(page);
    await expect(popover).toHaveCSS('backdrop-filter', 'none');
    await expect(popover).toHaveCSS('background-color', 'rgb(255, 255, 255)');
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
    expect(await blurredElements(page)).toEqual([]);
  });
});
