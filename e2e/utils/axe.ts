import AxeBuilder from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";

/**
 * WCAG A/AA axe scan once finite animations have settled: measured mid-fade,
 * text contrast is the animation's, not the page's. Spinners loop forever,
 * so only finite animations are awaited.
 */
export async function expectNoAxeViolations(page: Page) {
  await page.evaluate(() => Promise.all(document.getAnimations()
    .filter((animation) => animation.effect?.getTiming().iterations !== Infinity)
    .map((animation) => animation.finished)));
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    // Fluent's Tabster focus sentinels are intentionally aria-hidden and
    // focusable. Exclude only those generated nodes, not the rule itself.
    .exclude("[data-tabster-dummy]")
    .analyze();
  expect(results.violations).toEqual([]);
}
