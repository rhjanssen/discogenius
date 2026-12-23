import { expect, test } from "@playwright/test";
import { expectNoAxeViolations } from "../utils/axe";
import { baseURL, stubShellApis } from "../utils/mockShell";

test.describe("Accessibility smoke", () => {
  test.beforeEach(async ({ page }) => {
    await stubShellApis(page);
  });

  for (const route of [
    { path: "/", heading: "Artists" },
    { path: "/activity/queue", heading: "Queue" },
    { path: "/settings", heading: "Settings" },
  ]) {
    test(route.heading + " has landmarks, a page heading, and no axe violations", async ({ page }) => {
      await page.goto(baseURL + route.path, { waitUntil: "domcontentloaded" });
      await expect(page.getByRole("navigation", { name: "Primary navigation" })).toBeVisible();
      await expect(page.getByRole("main")).toBeVisible();
      await expect(page.getByRole("heading", { level: 1, name: route.heading, includeHidden: true })).toBeAttached();
      await expectNoAxeViolations(page);
    });
  }

  for (const width of [400, 1280, 1440]) {
    test(`queue, history and tasks with running items have no axe violations at ${width}px`, async ({ page }) => {
      await stubShellApis(page, {
        queueResponse: {
          items: [{
            id: 8401, provider: "tidal", providerId: "248852093", type: "album",
            status: "downloading", progress: 40, title: "Bad Blood", artist: "Bastille",
            album_id: "album-bad-blood", quality: "LOSSLESS",
            created_at: "2026-12-17T10:00:00Z", updated_at: "2026-12-17T10:01:00Z",
          }],
          total: 1,
          limit: 50,
          offset: 0,
          hasMore: false,
        },
        activityResponse: {
          items: [{ id: 1, type: "RefreshArtist", name: "Refresh artist", status: "started", description: "Bakermat", startTime: Date.now() - 5_000 }],
          total: 1,
          limit: 100,
          offset: 0,
          hasMore: false,
        },
      });
      // The queue row's ProgressBar renders from live progress, which arrives over SSE.
      await page.addInitScript(() => {
        class ProgressEventSource {
          onerror: ((event: Event) => void) | null = null;
          readyState = 1;
          private listeners: Record<string, Array<(event: MessageEvent) => void>> = {};
          constructor(readonly url: string) {
            if (!url.includes("/api/v1/queue/progress-stream")) return;
            setTimeout(() => {
              const event = { data: JSON.stringify([{ jobId: 8401, providerId: "248852093", type: "album", title: "Bad Blood", artist: "Bastille", progress: 40, state: "downloading" }]) } as MessageEvent;
              (this.listeners["progress-batch"] || []).forEach((callback) => callback(event));
            }, 0);
          }
          addEventListener(type: string, callback: (event: MessageEvent) => void) {
            (this.listeners[type] ||= []).push(callback);
          }
          removeEventListener() {}
          close() { this.readyState = 2; }
        }
        // @ts-expect-error test-only EventSource replacement
        window.EventSource = ProgressEventSource;
      });
      await page.setViewportSize({ width, height: 900 });

      await page.goto(baseURL + "/activity/queue", { waitUntil: "domcontentloaded" });
      await expect(page.getByRole("progressbar", { name: "Download progress for Bad Blood" })).toBeVisible();
      await expectNoAxeViolations(page);

      await page.goto(baseURL + "/activity/history", { waitUntil: "domcontentloaded" });
      await expect(page.getByRole("heading", { level: 1, name: "History" })).toBeVisible();
      await expectNoAxeViolations(page);

      await page.goto(baseURL + "/system/tasks", { waitUntil: "domcontentloaded" });
      await expect(page.getByRole("progressbar", { name: "Running" }).first()).toBeAttached();
      await expectNoAxeViolations(page);
    });
  }

  test("skip link moves focus to main content", async ({ page }) => {
    await page.goto(baseURL, { waitUntil: "domcontentloaded" });
    const skipLink = page.getByRole("link", { name: "Skip to main content" });

    // Fluent Tabster may insert an initial focus sentinel. The skip link must
    // still be the first user-facing stop in the page.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (await skipLink.evaluate((element) => element === document.activeElement)) break;
      await page.keyboard.press("Tab");
    }
    await expect(skipLink).toBeFocused();
    await skipLink.press("Enter");
    await expect(page.getByRole("main")).toBeFocused();
  });

  test("client-side navigation announces and focuses the new page", async ({ page }) => {
    await page.goto(baseURL, { waitUntil: "domcontentloaded" });

    await page.getByRole("link", { name: "Settings" }).click();

    const heading = page.getByRole("heading", { level: 1, name: "Settings" });
    await expect(page).toHaveTitle("Settings | Discogenius");
    await expect(heading).toBeFocused();
    await expect(page.locator('[role="status"][aria-atomic="true"]')).toHaveText("Settings page");
  });
});
