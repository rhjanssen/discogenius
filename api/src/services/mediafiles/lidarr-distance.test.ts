import assert from "node:assert/strict";
import test from "node:test";
import { mapReleaseTracks, trackDistance, type LocalTrackInfo, type MbTrack } from "./lidarr-distance.js";

const file = (id: number, title: string, trackNumber: number | null = null): LocalTrackInfo => ({
  id, title, trackNumber, artist: null, album: null, discNumber: null, discCount: null, year: null, country: null,
  label: null, disambiguation: null, releaseMbid: null, recordingMbid: null, durationSeconds: 200,
});
const track = (id: number, title: string, position = id): MbTrack =>
  ({ id, title, position, mediumPosition: 1, durationMs: 200_000, recordingMbid: null });
const titleDistance = (local: string, catalog: string) =>
  trackDistance(file(1, local), track(1, catalog), 1).penalties.get("track_title")![0];

test("guests in a file's title cost nothing and edition text costs little", () => {
  assert.equal(titleDistance("Bad Blood (feat. Kendrick Lamar)", "Bad Blood"), 0);
  assert.equal(titleDistance("Song ft. Someone", "Song"), 0);
  assert.equal(titleDistance("Song featuring X", "Song"), 0);
  assert.equal(titleDistance("Left Field", "Left Field"), 0);
  assert.equal(titleDistance("Style (Remastered)", "Style"), 0.1);
  assert.equal(titleDistance("Style (Album Version)", "Style"), 0.1);
  // Voice-memo titles distinguish the 1989 deluxe edition from a standard or bootleg copy.
  assert.ok(titleDistance("Blank Space (voice memo)", "Blank Space") > 0.4);
});

test("a title that is in the catalogue as written is that track", () => {
  assert.equal(titleDistance("Cupid (deluxe edition version)", "Cupid (deluxe edition version)"), 0);
  assert.ok(titleDistance("Flaws (acoustic version // live from Unit 24)", "Flaws") > 0.8, "a live take is not the studio track");

  const files = [file(1, "Flaws", 10), file(2, "Flaws (acoustic version // live from Unit 24)", 4)];
  const { mapping } = mapReleaseTracks(files, [track(10, "Flaws"), track(4, "Flaws (acoustic version // live from Unit 24)")]);
  assert.deepEqual(mapping.map(({ local, track: found, distance }) => [local.id, found.id, distance.normalized()]), [[1, 10, 0], [2, 4, 0]]);
});
