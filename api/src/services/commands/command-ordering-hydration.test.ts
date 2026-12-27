import assert from "node:assert/strict";
import test from "node:test";
import { shouldDeferBackgroundMaintenance, shouldDeferCatalogHydration } from "./command-ordering.js";

test("catalog hydration keeps the last worker free when operator work is queued", () => {
  assert.equal(shouldDeferCatalogHydration({
    candidateName: "RefreshArtist",
    remainingSlotsIncludingThis: 2,
    pendingNames: ["Housekeeping"],
  }), false);
  assert.equal(shouldDeferCatalogHydration({
    candidateName: "RefreshArtist",
    remainingSlotsIncludingThis: 1,
    pendingNames: ["Housekeeping", "CurateArtist"],
  }), true);
  assert.equal(shouldDeferCatalogHydration({
    candidateName: "Housekeeping",
    remainingSlotsIncludingThis: 1,
    pendingNames: ["RefreshArtist"],
  }), false);
  assert.equal(shouldDeferCatalogHydration({
    candidateName: "MatchArtistProviders",
    remainingSlotsIncludingThis: 1,
    pendingNames: ["RefreshArtist", "RefreshMetadata"],
  }), false);
});

test("EnrichImportedFiles and long maintenance jobs do not cause RefreshArtist to defer", () => {
  for (const bg of ["EnrichImportedFiles", "ConvertLossless", "ReconcileLyrics", "BackfillReplayGain", "CheckFlacCompression"]) {
    assert.equal(shouldDeferCatalogHydration({
      candidateName: "RefreshArtist",
      remainingSlotsIncludingThis: 1,
      pendingNames: [bg],
    }), false, `${bg} must not defer RefreshArtist`);
  }
});

test("background maintenance yields the last worker slot when zero hydration jobs are running", () => {
  assert.equal(shouldDeferBackgroundMaintenance({
    candidateName: "EnrichImportedFiles",
    candidatePriority: 0,
    remainingSlotsIncludingThis: 1,
    activeCatalogHydrationCount: 0,
    pendingHydrationPriorities: [0],
  }), true);
  assert.equal(shouldDeferBackgroundMaintenance({
    candidateName: "ConvertLossless",
    candidatePriority: 0,
    remainingSlotsIncludingThis: 1,
    activeCatalogHydrationCount: 0,
    pendingHydrationPriorities: [0],
  }), true);
  assert.equal(shouldDeferBackgroundMaintenance({
    candidateName: "ReconcileLyrics",
    candidatePriority: 0,
    remainingSlotsIncludingThis: 1,
    activeCatalogHydrationCount: 0,
    pendingHydrationPriorities: [0],
  }), true);

  assert.equal(shouldDeferBackgroundMaintenance({
    candidateName: "EnrichImportedFiles",
    candidatePriority: 0,
    remainingSlotsIncludingThis: 1,
    activeCatalogHydrationCount: 1,
    pendingHydrationPriorities: [0],
  }), false, "a hydration job is already running");
  assert.equal(shouldDeferBackgroundMaintenance({
    candidateName: "EnrichImportedFiles",
    candidatePriority: 0,
    remainingSlotsIncludingThis: 2,
    activeCatalogHydrationCount: 0,
    pendingHydrationPriorities: [0],
  }), false, "more than one slot is available");
  assert.equal(shouldDeferBackgroundMaintenance({
    candidateName: "EnrichImportedFiles",
    candidatePriority: 5,
    remainingSlotsIncludingThis: 1,
    activeCatalogHydrationCount: 0,
    pendingHydrationPriorities: [0],
  }), false, "higher-priority maintenance still wins");
  assert.equal(shouldDeferBackgroundMaintenance({
    candidateName: "Housekeeping",
    candidatePriority: 0,
    remainingSlotsIncludingThis: 1,
    activeCatalogHydrationCount: 0,
    pendingHydrationPriorities: [0],
  }), false, "operator work is not background maintenance");
});
