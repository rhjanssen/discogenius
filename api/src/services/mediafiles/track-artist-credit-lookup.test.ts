import assert from "node:assert/strict";
import { after, test } from "node:test";
import { prepareActiveSchemaEnv, openActiveSchemaDb, closeActiveSchemaDb } from "../../test-support/active-schema-fixture.js";
import { seedCanonicalAlbum } from "../../test-support/normalized-provider-fixtures.js";

const { tempDir } = prepareActiveSchemaEnv("track-artist-credit-lookup");
const { db, dbModule } = await openActiveSchemaDb();
const tags = await import("./audio-tag-service.js");
after(() => closeActiveSchemaDb(dbModule, tempDir));

const TRACK_MBID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const RECORDING_MBID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ARTIST_MBID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

seedCanonicalAlbum(db, {
  artistMbid: ARTIST_MBID,
  artistName: "Credit Artist",
  releaseGroupMbid: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  releaseMbid: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
  title: "Credit Album",
  tracks: [{ trackMbid: TRACK_MBID, recordingMbid: RECORDING_MBID, title: "Track", position: 1 }],
});
db.prepare("UPDATE ArtistMetadata SET sort_name = 'Artist, Credit' WHERE mbid = ?").run(ARTIST_MBID);
const artistId = (db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = ?").get(ARTIST_MBID) as { id: number }).id;
const recordingId = (db.prepare("SELECT id FROM Recordings WHERE mbid = ?").get(RECORDING_MBID) as { id: number }).id;
const trackId = (db.prepare("SELECT id FROM Tracks WHERE mbid = ?").get(TRACK_MBID) as { id: number }).id;
db.prepare(`
  INSERT INTO TrackArtistCredits (track_id, artist_id, ordinal, credited_name, join_phrase)
  VALUES (?, ?, 0, 'Credit Artist', '')
`).run(trackId, artistId);
db.prepare(`
  INSERT INTO RecordingArtistCredits (recording_id, artist_id, ordinal, credited_name, join_phrase)
  VALUES (?, ?, 0, 'Credit Artist', '')
`).run(recordingId, artistId);

function planDetails(sql: string, value: string): string {
  return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(value) as Array<{ detail: string }>)
    .map((row) => row.detail)
    .join("\n");
}

test("track and recording credit lookups use the mbid unique index", () => {
  const trackPlan = planDetails(tags.TRACK_ARTIST_CREDIT_LOOKUP_SQL, TRACK_MBID);
  const recordingPlan = planDetails(tags.RECORDING_ARTIST_CREDIT_LOOKUP_SQL, RECORDING_MBID);
  assert.match(trackPlan, /SEARCH track USING.*mbid/i, trackPlan);
  assert.doesNotMatch(trackPlan, /SCAN track/i, trackPlan);
  assert.match(recordingPlan, /SEARCH recording USING.*mbid/i, recordingPlan);
  assert.doesNotMatch(recordingPlan, /SCAN recording/i, recordingPlan);
});

test("credit lookups find mixed-case caller input against lowercase stored mbids", () => {
  const track = tags.readTrackArtistCreditNames(TRACK_MBID.toUpperCase());
  const recording = tags.readRecordingArtistCreditNames(RECORDING_MBID.toUpperCase());
  assert.deepEqual(track.map((part) => [part.artistMbid, part.creditedName]), [[ARTIST_MBID, "Credit Artist"]]);
  assert.deepEqual(recording.map((part) => [part.artistMbid, part.creditedName]), [[ARTIST_MBID, "Credit Artist"]]);
});
