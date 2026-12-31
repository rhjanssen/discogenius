import { expect, it } from "vitest";
import { albumCompletion } from "./artistDisplay";

it("shows the songs you have of an album, also of one that is not monitored", () => {
  expect(albumCompletion({ is_monitored: false, track_count: 12, track_file_count: 1 }))
    .toMatchObject({ value: 1, total: 12, label: "1 of 12 tracks downloaded" });
  expect(albumCompletion({ is_monitored: false, track_count: 12, track_file_count: 0 })).toBeNull();
  expect(albumCompletion({ is_monitored: true, track_count: 12, track_file_count: 0 })).toMatchObject({ value: 0, total: 12 });
  expect(albumCompletion({ is_monitored: true, track_count: 0 })).toBeNull();
});
