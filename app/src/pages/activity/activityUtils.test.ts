import { describe, expect, it } from "vitest";
import { formatJobDescription, formatProgressStatus, matchesActivityFilter } from "./activityUtils";

describe("formatProgressStatus", () => {
  it("formats rounded percentage and clamped counts when total is known", () => {
    expect(formatProgressStatus({ progress: 33.6, current: 4, total: 10 })).toEqual({
      barValue: 0.336,
      label: "34% · 4/10 files",
    });
    expect(formatProgressStatus({ current: 12, total: 10 })).toEqual({
      barValue: 1,
      label: "100% · 10/10 files",
    });
  });

  it("never emits a fake 0% when total is unknown", () => {
    expect(formatProgressStatus({ progress: 0, current: null, total: null })).toEqual({
      barValue: undefined,
      label: null,
    });
    expect(formatProgressStatus({ progress: 0, total: 0 })).toEqual({
      barValue: undefined,
      label: null,
    });
  });

  it("shows percentage without counts for command progress > 0", () => {
    expect(formatProgressStatus({ progress: 40 })).toEqual({
      barValue: 0.4,
      label: "40%",
    });
    expect(formatProgressStatus({ progress: 140 })).toEqual({
      barValue: 1,
      label: "100%",
    });
  });
});

describe("formatJobDescription fallbacks", () => {
  it("distinguishes scan, upgrade, rename, and retag jobs clearly", () => {
    expect(formatJobDescription({ type: "RescanFolders", status: "queued" })).toBe(
      "Reconcile library folders and sidecars on disk",
    );
    expect(formatJobDescription({ type: "CheckUpgrades", status: "queued" })).toBe(
      "Check services for higher-quality downloads",
    );
    expect(formatJobDescription({ type: "RenameFiles", status: "queued" })).toBe(
      "Rename and organize files to match your naming scheme",
    );
    expect(formatJobDescription({ type: "RetagFiles", status: "queued" })).toBe(
      "Write embedded metadata tags to media files",
    );
  });
});

describe("matchesActivityFilter", () => {
  it.each([
    "EnrichImportedFiles",
    "ReconcileLyrics",
    "ReconcileMediaServers",
    "SyncMediaServerPlaylists",
  ])("includes %s under the metadata filter", (type) => {
    const job = { type };
    expect(matchesActivityFilter(job, "metadata")).toBe(true);
    expect(matchesActivityFilter(job, "all")).toBe(true);
    expect(matchesActivityFilter(job, "downloads")).toBe(false);
    expect(matchesActivityFilter(job, "imports")).toBe(false);
    expect(matchesActivityFilter(job, "curation")).toBe(false);
  });
});
