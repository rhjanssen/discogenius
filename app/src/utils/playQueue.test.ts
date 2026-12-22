import { expect, it } from "vitest";
import type { TrackListItem } from "@/types/track-list";
import { buildPlayQueue } from "./playQueue";

const track = (id: string, extra: Partial<TrackListItem> = {}): TrackListItem => ({ id, title: id, duration: 1, ...extra });

it("goes on with library tracks only, also when a preview was started", () => {
  const tracks = [
    track("downloaded", { is_downloaded: true }),
    track("online"),
    track("preview"),
    track("imported", { files: [{ id: 1, file_type: "track" }] as TrackListItem["files"] }),
  ];
  expect(buildPlayQueue(tracks, "downloaded").map(({ id }) => id)).toEqual(["downloaded", "imported"]);
  expect(buildPlayQueue(tracks, "preview").map(({ id }) => id)).toEqual(["downloaded", "preview", "imported"]);
});

it("fills in what an album page knows and its tracks do not", () => {
  const context = { artistName: "Bastille", albumTitle: "Bad Blood", coverUrl: "/cover.jpg" };
  const [plain, guest] = buildPlayQueue([
    track("plain", { is_downloaded: true }),
    track("guest", { is_downloaded: true, artist_name: "Bastille & Ella", cover_url: "/own.jpg" }),
  ], "plain", context);
  expect(plain).toMatchObject({ artist_name: "Bastille", album_title: "Bad Blood", cover_url: "/cover.jpg" });
  expect(guest).toMatchObject({ artist_name: "Bastille & Ella", cover_url: "/own.jpg" });
});
