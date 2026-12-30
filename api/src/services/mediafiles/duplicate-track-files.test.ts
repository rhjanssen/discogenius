import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyTrackPathCollision, type TrackFileClaim } from "./duplicate-track-files.js";

const claim = (over: Partial<TrackFileClaim>): TrackFileClaim => ({
  id: 1, library_id: 1, album_edition_id: 7, track_id: null, recording_id: 50, file_path: "", manual: false,
  codec: "flac", bit_depth: 16, sample_rate: 44_100, bitrate: 900_000, ...over,
});

test("an unlinked copy goes, whichever of the two is in place", () => {
  const linked = claim({ id: 41447, track_id: 900 });
  const copy = claim({ id: 43248 });
  assert.deepEqual(classifyTrackPathCollision(copy, linked), { kind: "delete", deleteIds: [43248], keepId: 41447 });
  assert.deepEqual(classifyTrackPathCollision(linked, copy), { kind: "delete", deleteIds: [43248], keepId: 41447 });
});

test("of two files of one song the better stays, and the one in place when they are equal", () => {
  const alac = claim({ id: 5, track_id: 914, codec: "alac" });
  const aac = claim({ id: 6, track_id: 914, codec: "aac", bit_depth: null, bitrate: 256_000 });
  assert.deepEqual(classifyTrackPathCollision(alac, aac), { kind: "delete", deleteIds: [6], keepId: 5 });
  assert.deepEqual(classifyTrackPathCollision(aac, alac), { kind: "delete", deleteIds: [6], keepId: 5 });
  assert.deepEqual(classifyTrackPathCollision(alac, claim({ id: 7, track_id: 914, codec: "alac" })), { kind: "delete", deleteIds: [5], keepId: 7 });
});

test("two different songs that claim one path are both kept", () => {
  assert.equal(classifyTrackPathCollision(claim({ id: 5, track_id: 6 }), claim({ id: 6, track_id: 7 })), null);
  assert.equal(classifyTrackPathCollision(claim({ id: 5 }), claim({ id: 6 })), null);
  for (const recording_id of [51, null]) {
    assert.equal(classifyTrackPathCollision(claim({ id: 5, track_id: 6 }), claim({ id: 6, recording_id })), null, "an unlinked file at the path");
  }
});

test("a manually imported file claiming an occupied track goes to unmapped files, not deleted", () => {
  assert.deepEqual(classifyTrackPathCollision(claim({ id: 5, manual: true }), claim({ id: 6, track_id: 1 })), { kind: "unmapped", unmapIds: [5], keepId: 6 });
});

test("other editions and the spatial library are never treated as duplicates", () => {
  const occupant = claim({ id: 6, track_id: 1 });
  assert.equal(classifyTrackPathCollision(claim({ id: 5, track_id: 1, album_edition_id: 8 }), occupant), null);
  assert.equal(classifyTrackPathCollision(claim({ id: 5, track_id: 1, library_id: 2 }), occupant), null);
});
