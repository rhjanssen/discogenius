import { expect, it } from "vitest";
import { albumCompletion, artistSubtitle } from "./artistDisplay";

it("shows the songs you have of an album, also of one that is not monitored", () => {
  expect(albumCompletion({ is_monitored: false, track_count: 12, track_file_count: 1 }))
    .toMatchObject({ value: 1, total: 12, label: "1 of 12 tracks downloaded" });
  expect(albumCompletion({ is_monitored: false, track_count: 12, track_file_count: 0 })).toBeNull();
  expect(albumCompletion({ is_monitored: true, track_count: 12, track_file_count: 0 })).toMatchObject({ value: 0, total: 12 });
  expect(albumCompletion({ is_monitored: true, track_count: 0 })).toBeNull();
});

it("shows under an artist what the list is sorted by", () => {
  const artist = { monitored_album_count: 32, popularity: 468562, size_on_disk: 45 * 1024 ** 3, last_scanned: null };
  expect(artistSubtitle(artist, "name")).toBe("32 albums");
  expect(artistSubtitle(artist, "popularity")).toBe("468.6K listeners · 32 albums");
  expect(artistSubtitle(artist, "size")).toBe("45.00 GB · 32 albums");
  expect(artistSubtitle({ ...artist, monitored_album_count: 1 }, "scannedAt")).toBe("1 album");
});
