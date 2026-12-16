import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { baseURL, stubShellApis } from "../utils/mockShell";

// One width inside each NavigationView mode: minimal, compact rail, expanded pane.
const widths = {
  compact: { width: 400, height: 860 },
  medium: { width: 800, height: 900 },
  expanded: { width: 1280, height: 900 },
} as const;

const destinations = ["/", "/unmapped", "/activity/queue", "/activity/history", "/settings", "/system/status"];
const routeFallback = /Page not found|Failed to load|Something went wrong/i;

async function stubBadges(page: Page) {
  await page.route((url) => url.pathname === "/api/v1/system/status/badges", (route) =>
    route.fulfill({ json: { unmappedFiles: 7, health: "degraded" } }),
  );
}

async function expectNoAxeViolations(page: Page) {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    // Fluent's Tabster focus sentinels are intentionally aria-hidden and focusable.
    .exclude("[data-tabster-dummy]")
    .analyze();
  expect(results.violations).toEqual([]);
}

const primaryNav = (page: Page) => page.getByRole("navigation", { name: "Primary navigation" });

test.describe("Adaptive shell navigation", () => {
  test.beforeEach(async ({ page }) => {
    await stubShellApis(page);
    await stubBadges(page);
  });

  test("expanded: inline pane, selection follows the route, Back after navigating", async ({ page }) => {
    await page.setViewportSize(widths.expanded);
    await page.goto(`${baseURL}/`, { waitUntil: "domcontentloaded" });

    const nav = primaryNav(page);
    await expect(nav).toBeVisible();
    await expect(nav.getByRole("link", { name: /Unmapped Files/ })).toContainText("7");
    await expect(nav.getByRole("img", { name: "System health: needs attention" })).toBeVisible();
    for (const label of ["Wanted", "Discover", "Playlists"]) {
      await expect(nav.getByText(label, { exact: true })).toHaveCount(0);
    }
    await expect(page.getByRole("searchbox", { name: /search/i })).toBeVisible();
    await expect(page.getByRole("button", { name: "Back" })).toHaveCount(0);

    await nav.getByRole("button", { name: /^Activity/ }).click();
    await nav.getByRole("link", { name: "History" }).click();
    await expect(page).toHaveURL(/\/activity\/history$/);
    await expect(nav.getByRole("link", { name: "History" })).toHaveAttribute("aria-current", "page");

    await page.getByRole("button", { name: "Back" }).click();
    await expect(page).toHaveURL(`${baseURL}/`);

    await page.getByRole("button", { name: "Toggle navigation" }).click();
    await expect(nav.getByRole("link", { name: "Library, 7 unmapped" })).toBeVisible();
    await expect(nav.getByText("Unmapped Files")).toHaveCount(0);

    await expectNoAxeViolations(page);
  });

  test("medium: compact rail with tooltips and always-visible search", async ({ page }) => {
    await page.setViewportSize(widths.medium);
    await page.goto(`${baseURL}/`, { waitUntil: "domcontentloaded" });

    const nav = primaryNav(page);
    await expect(page.getByRole("searchbox", { name: /search/i })).toBeVisible();
    const box = await nav.boundingBox();
    expect(box?.width).toBeLessThanOrEqual(64);

    await nav.getByRole("link", { name: "Settings" }).hover();
    await expect(page.getByRole("tooltip", { name: "Settings" })).toBeVisible();
    await nav.getByRole("link", { name: "Settings" }).click();
    await expect(page).toHaveURL(/\/settings$/);
    await expect(nav.getByRole("link", { name: "Settings" })).toHaveAttribute("aria-current", "page");

    await nav.getByRole("link", { name: /^System/ }).click();
    await expect(page).toHaveURL(/\/system\/status$/);
    await expect(nav.getByRole("link", { name: /^System/ })).toHaveAttribute("aria-current", "page");

    await page.getByRole("button", { name: "Toggle navigation" }).click();
    // The rail opens the full pane as an overlay, with sub-items.
    await expect(page.getByRole("link", { name: "Status", exact: true })).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(page.getByRole("link", { name: "Status", exact: true })).toHaveCount(0);
    await expectNoAxeViolations(page);
  });

  test("compact: hamburger opens the pane, search collapses to an icon", async ({ page }) => {
    await page.setViewportSize(widths.compact);
    await page.goto(`${baseURL}/`, { waitUntil: "domcontentloaded" });

    await expect(primaryNav(page)).toHaveCount(0);
    await expect(page.getByRole("searchbox")).toHaveCount(0);

    await page.getByRole("button", { name: "Search" }).click();
    await expect(page.getByRole("searchbox", { name: /search/i })).toBeVisible();
    await page.getByRole("button", { name: "Close search" }).click();
    await expect(page.getByRole("searchbox")).toHaveCount(0);

    await page.getByRole("button", { name: "Toggle navigation" }).click();
    const nav = primaryNav(page);
    await expect(nav).toBeVisible();
    await nav.getByRole("button", { name: /^Activity/ }).click();
    await nav.getByRole("link", { name: "Queue" }).click();
    await expect(page).toHaveURL(/\/activity\/queue$/);
    await expect(primaryNav(page)).toHaveCount(0);

    await expectNoAxeViolations(page);
  });

  for (const [mode, size] of Object.entries(widths)) {
    test(`${mode}: every nav destination is a real page`, async ({ page }) => {
      await page.setViewportSize(size);
      for (const path of destinations) {
        await page.goto(`${baseURL}${path}`, { waitUntil: "domcontentloaded" });
        await expect(page.getByRole("main")).toBeVisible();
        await expect(page.getByRole("heading", { level: 1 }).first(), path).toBeAttached();
        await expect(page.getByText(routeFallback), path).toHaveCount(0);
      }
    });
  }
});
