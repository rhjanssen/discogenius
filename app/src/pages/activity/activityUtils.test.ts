import { describe, expect, it } from "vitest";
import { formatProgressStatus } from "./activityUtils";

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
