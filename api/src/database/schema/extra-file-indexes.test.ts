import assert from "node:assert/strict";
import { after, test } from "node:test";
import {
  closeActiveSchemaDb,
  openActiveSchemaDb,
  prepareActiveSchemaEnv,
} from "../../test-support/active-schema-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("extra-file-indexes");
const { db, dbModule } = await openActiveSchemaDb();
const { ensureExtraFileLookupIndexes, ensureTrackFileForeignKeyTriggers } = await import("./files.js");

after(() => closeActiveSchemaDb(dbModule, tempDir));

function queryPlanDetails(sql: string, params: unknown[]): string[] {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
  return rows.map((row) => row.detail);
}

test("sidecar identity album OR queries use indexes on MetadataFiles, LyricFiles, and ExtraFiles", () => {
  const cases = [
    {
      table: "MetadataFiles",
      sql: `
        SELECT id FROM MetadataFiles
        WHERE (canonical_release_group_mbid = ? OR canonical_release_mbid = ? OR (provider = ? AND provider_entity_type = ? AND provider_id = ?))
          AND canonical_track_mbid IS NULL AND canonical_recording_mbid IS NULL
          AND file_type = ? AND library_slot = ? AND library_root = ?
      `,
      params: ["rg-1", "rel-1", "tidal", "album", "123", "cover", "stereo", "/music"],
    },
    {
      table: "LyricFiles",
      sql: `
        SELECT id FROM LyricFiles
        WHERE (canonical_release_group_mbid = ? OR canonical_release_mbid = ? OR (provider = ? AND provider_entity_type = ? AND provider_id = ?))
          AND canonical_track_mbid IS NULL AND canonical_recording_mbid IS NULL
          AND library_slot = ? AND library_root = ?
      `,
      params: ["rg-1", "rel-1", "tidal", "album", "123", "stereo", "/music"],
    },
    {
      table: "ExtraFiles",
      sql: `
        SELECT id FROM ExtraFiles
        WHERE (canonical_release_group_mbid = ? OR canonical_release_mbid = ? OR (provider = ? AND provider_entity_type = ? AND provider_id = ?))
          AND canonical_track_mbid IS NULL AND canonical_recording_mbid IS NULL
          AND file_type = ? AND library_slot = ? AND library_root = ?
      `,
      params: ["rg-1", "rel-1", "tidal", "album", "123", "duplicate", "stereo", "/music"],
    },
  ];

  for (const entry of cases) {
    const details = queryPlanDetails(entry.sql, entry.params);
    const joined = details.join(" | ");
    assert.ok(
      !details.some((detail) => detail.startsWith(`SCAN ${entry.table}`)),
      `${entry.table} must not full-scan: ${joined}`,
    );
    assert.ok(
      details.some((detail) => detail.includes("USING INDEX")),
      `${entry.table} must use indexes: ${joined}`,
    );
  }
});

test("ensureExtraFileLookupIndexes is idempotent", () => {
  assert.doesNotThrow(() => ensureExtraFileLookupIndexes(db));
});

test("ensureTrackFileForeignKeyTriggers upgrades unguarded trigger and skips update when FKs are populated", () => {
  // Simulate a pre-guard installed trigger and verify upgrade replaces it.
  db.exec(`
    DROP TRIGGER IF EXISTS trg_trackfiles_canonical_fks_ai;
    DROP TRIGGER IF EXISTS trg_trackfiles_canonical_fks_au;
    CREATE TRIGGER trg_trackfiles_canonical_fks_ai
    AFTER INSERT ON TrackFiles
    BEGIN
      UPDATE TrackFiles SET release_group_id = COALESCE(release_group_id, (SELECT id FROM Albums WHERE mbid = NEW.canonical_release_group_mbid))
      WHERE id = NEW.id AND (SELECT 1 FROM ProviderItems pi WHERE pi.provider_id = NEW.provider_id LIMIT 1) IS NOT NULL;
    END;
  `);

  ensureTrackFileForeignKeyTriggers(db);
  const triggerSql = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'trg_trackfiles_canonical_fks_ai'")
    .pluck().get() as string;
  assert.ok(triggerSql.includes("WHEN"), "expected WHEN guard on upgraded trigger");
  assert.ok(triggerSql.includes("NEW.release_group_id IS NULL"), "expected FK null check in WHEN guard");

  const libraryId = (db.prepare("SELECT id FROM Libraries ORDER BY id LIMIT 1").get() as { id: number }).id;
  const artist = db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('art-trg-1', 'Trigger Artist') RETURNING id")
    .get() as { id: number };
  const album = db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES ('rg-trg-1', 'art-trg-1', 'Trigger Album') RETURNING id")
    .get() as { id: number };
  const edition = db.prepare("INSERT INTO AlbumEditions (mbid, release_group_mbid, release_group_id, artist_mbid, title) VALUES ('rel-trg-1', 'rg-trg-1', ?, 'art-trg-1', 'Trigger Edition') RETURNING id")
    .get(album.id) as { id: number };
  const recording = db.prepare("INSERT INTO Recordings (mbid, artist_mbid, title) VALUES ('rec-trg-1', 'art-trg-1', 'Trigger Track') RETURNING id")
    .get() as { id: number };
  const track = db.prepare("INSERT INTO Tracks (mbid, release_mbid, album_edition_id, recording_mbid, recording_id, title, position, medium_position) VALUES ('trk-trg-1', 'rel-trg-1', ?, 'rec-trg-1', ?, 'Trigger Track', 1, 1) RETURNING id")
    .get(edition.id, recording.id) as { id: number };

  db.exec(`
    CREATE TABLE _track_file_update_log (id INTEGER PRIMARY KEY AUTOINCREMENT, track_file_id INTEGER);
    CREATE TRIGGER _log_track_file_updates AFTER UPDATE ON TrackFiles
    BEGIN
      INSERT INTO _track_file_update_log (track_file_id) VALUES (NEW.id);
    END;
  `);

  try {
    // Fully populated FKs: trigger must NOT run a redundant second UPDATE.
    const populated = db.prepare(`
      INSERT INTO TrackFiles (
        artist_metadata_id, library_id, release_group_id, album_edition_id, track_id, recording_id,
        canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid,
        file_path, relative_path, library_root, filename, extension, file_type
      ) VALUES (?, ?, ?, ?, ?, ?, 'art-trg-1', 'rg-trg-1', 'rel-trg-1', 'trk-trg-1', 'rec-trg-1',
        '/music/populated.flac', 'populated.flac', '/music', 'populated.flac', 'flac', 'track')
      RETURNING id
    `).get(artist.id, libraryId, album.id, edition.id, track.id, recording.id) as { id: number };

    const afterPopulated = (db.prepare("SELECT COUNT(*) AS count FROM _track_file_update_log WHERE track_file_id = ?")
      .get(populated.id) as { count: number }).count;
    assert.equal(afterPopulated, 0, "populated TrackFiles INSERT must not trigger a redundant UPDATE");

    // Missing FKs: trigger MUST still backfill them.
    const unpopulated = db.prepare(`
      INSERT INTO TrackFiles (
        artist_metadata_id, library_id,
        canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid,
        file_path, relative_path, library_root, filename, extension, file_type
      ) VALUES (?, ?, 'art-trg-1', 'rg-trg-1', 'rel-trg-1', 'trk-trg-1', 'rec-trg-1',
        '/music/unpopulated.flac', 'unpopulated.flac', '/music', 'unpopulated.flac', 'flac', 'track')
      RETURNING id
    `).get(artist.id, libraryId) as { id: number };

    const row = db.prepare("SELECT release_group_id, album_edition_id, track_id, recording_id FROM TrackFiles WHERE id = ?")
      .get(unpopulated.id) as { release_group_id: number; album_edition_id: number; track_id: number; recording_id: number };
    assert.equal(row.release_group_id, album.id);
    assert.equal(row.album_edition_id, edition.id);
    assert.equal(row.track_id, track.id);
    assert.equal(row.recording_id, recording.id);
  } finally {
    db.exec("DROP TRIGGER IF EXISTS _log_track_file_updates; DROP TABLE IF EXISTS _track_file_update_log;");
  }
});
