import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { prepareActiveSchemaEnv, openActiveSchemaDb, closeActiveSchemaDb } from "../../test-support/active-schema-fixture.js";
import { seedCanonicalAlbum } from "../../test-support/normalized-provider-fixtures.js";

const { tempDir } = prepareActiveSchemaEnv("retag-desired-tags-once");
process.env.MUSIC_PATH = path.join(tempDir, "stereo");
process.env.SPATIAL_PATH = path.join(tempDir, "spatial");
process.env.VIDEO_PATH = path.join(tempDir, "video");
process.env.DOWNLOAD_PATH = path.join(tempDir, "downloads");
fs.mkdirSync(process.env.MUSIC_PATH, { recursive: true });

const { db, dbModule } = await openActiveSchemaDb();
const config = await import("../config/config.js");
const tags = await import("./audio-tag-service.js");
after(() => closeActiveSchemaDb(dbModule, tempDir));

test("apply plans managed tags once for a file that needs a write", async (t) => {
  seedCanonicalAlbum(db, {
    artistMbid: "artist-once",
    artistName: "Once Artist",
    releaseGroupMbid: "rg-once",
    releaseMbid: "rel-once",
    title: "Once",
    tracks: [{ trackMbid: "track-once", recordingMbid: "rec-once", title: "Once Track", position: 1 }],
  });
  const filePath = path.join(tempDir, "once.flac");
  fs.writeFileSync(filePath, "not-a-real-flac");
  const artistId = (db.prepare("SELECT id FROM ArtistMetadata WHERE mbid='artist-once'").get() as { id: number }).id;
  const fileId = Number(db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, file_path, filename, relative_path, library_root, extension,
      file_type, library_slot, canonical_track_mbid, canonical_recording_mbid, canonical_release_mbid,
      canonical_release_group_mbid, canonical_artist_mbid
    ) VALUES (?, ?, 'once.flac', 'once.flac', ?, 'flac', 'track', 'stereo',
      'track-once', 'rec-once', 'rel-once', 'rg-once', 'artist-once')
  `).run(artistId, filePath, tempDir).lastInsertRowid);

  config.updateConfig("metadata", {
    ...config.getConfigSection("metadata"),
    write_audio_tags_policy: "all_files",
  });

  const service = tags.AudioTagService as unknown as { buildDesiredTags: (...args: unknown[]) => unknown };
  const original = service.buildDesiredTags;
  assert.equal(typeof original, "function");
  let calls = 0;
  t.mock.method(service, "buildDesiredTags", function (this: unknown, ...args: unknown[]) {
    calls += 1;
    return original.apply(this, args);
  });

  const result = await tags.AudioTagService.apply([fileId]);
  assert.equal(calls, 1, `expected one desired-tag plan, saw ${calls}; result=${JSON.stringify(result)}`);
});
