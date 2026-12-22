import { expect, it } from "vitest";
import { defaultStatusFilters, matchesStatusFilters } from "./statusFilters";

const none = { ...defaultStatusFilters, onlyMonitored: false };
const album = { monitored: true, locked: false, downloaded: false };

it("shows everything when a pair has no choice or both", () => {
  expect(matchesStatusFilters(none, album)).toBe(true);
  expect(matchesStatusFilters({ ...none, onlyLocked: true, onlyUnlocked: true }, album)).toBe(true);
});

it("needs a match in every pair with one choice", () => {
  expect(matchesStatusFilters({ ...none, onlyMonitored: true, onlyNotDownloaded: true }, album)).toBe(true);
  expect(matchesStatusFilters({ ...none, onlyMonitored: true, onlyDownloaded: true }, album)).toBe(false);
  expect(matchesStatusFilters({ ...none, onlyUnmonitored: true }, album)).toBe(false);
});
