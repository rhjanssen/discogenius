import assert from "node:assert/strict";
import test, { after } from "node:test";
import {
  closeActiveSchemaDb,
  openActiveSchemaDb,
  prepareActiveSchemaEnv,
  resetActiveSchemaRows,
} from "../../test-support/active-schema-fixture.js";

/**
 * This suite used to build its database from `domain-baseline.ts`. That is the
 * aspirational core schema (32 tables) — production never creates it — and the
 * divergence hid a real bug: the boundary wrote TrackFiles.provider_item_id
 * against an active schema that had no such column, and every test still passed.
 *
 * It now boots the ACTIVE schema, so these cases exercise the table production
 * actually writes. The 55 `ALTER TABLE TrackFiles ADD COLUMN` statements the old
 * fixture needed are gone: canonical_track_mbid, canonical_recording_mbid,
 * provider, provider_entity_type, provider_id and quality all exist natively
 * there.
 */
const { tempDir } = prepareActiveSchemaEnv("canonical-manual-import");
const { db, dbModule } = await openActiveSchemaDb();
const { CanonicalManualImportService } = await import("./canonical-manual-import-service.js");
type CanonicalManualImportService = InstanceType<typeof CanonicalManualImportService>;

after(() => closeActiveSchemaDb(dbModule, tempDir));

function fixture() {
  resetActiveSchemaRows(db, ["UnmappedFiles", "Libraries", "MetadataProfiles", "quality_profiles"]);

  db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist', 'Artist')").run();
  // TrackFiles.artist_metadata_id is INTEGER FK to ArtistMetadata.
  db.prepare("INSERT INTO Albums (id, mbid, artist_mbid, title) VALUES (1, 'group', 'artist', 'Group')").run();
  db.prepare(`
    INSERT INTO AlbumEditions (id, mbid, release_group_id, release_group_mbid, artist_mbid, title)
    VALUES (10, 'release-a', 1, 'group', 'artist', 'Release A')
  `).run();
  db.prepare(`
    INSERT INTO AlbumEditions (id, mbid, release_group_id, release_group_mbid, artist_mbid, title)
    VALUES (20, 'release-b', 1, 'group', 'artist', 'Release B')
  `).run();
  db.prepare("INSERT INTO Recordings (id, mbid, title) VALUES (100, 'recording-a', 'Track A')").run();
  db.prepare("INSERT INTO Recordings (id, mbid, title) VALUES (200, 'recording-b', 'Track B')").run();
  db.prepare(`
    INSERT INTO Tracks (
      id, mbid, album_edition_id, release_mbid, recording_id, recording_mbid,
      medium_position, position, title
    ) VALUES (1000, 'track-a', 10, 'release-a', 100, 'recording-a', 1, 1, 'Track A')
  `).run();
  db.prepare(`
    INSERT INTO Tracks (
      id, mbid, album_edition_id, release_mbid, recording_id, recording_mbid,
      medium_position, position, title
    ) VALUES (2000, 'track-b', 20, 'release-b', 200, 'recording-b', 1, 1, 'Track B')
  `).run();
  db.prepare(`
    INSERT INTO MetadataProfiles (
      id, name, release_type_policy, explicit_policy,
      require_provider_availability, redundancy_enabled
    ) VALUES (1, 'Default', '{}', 'allow', 1, 0)
  `).run();
  db.prepare(`
    INSERT INTO quality_profiles (
      id, name, allowed_source_formats, preference_order, cutoff,
      continue_upgrades, fallback_policy, output_format, transcode_policy
    ) VALUES (1, 'High', '["lossless"]', '["lossless"]', 'lossless', 0, 'none', '{}', 'preserve')
  `).run();
  db.prepare(`
    INSERT INTO Libraries (id, name, root_path, metadata_profile_id, quality_profile_id)
    VALUES (1, 'Stereo', '/library/stereo', 1, 1)
  `).run();
  db.prepare(`
    INSERT INTO UnmappedFiles (id, file_path, relative_path, library_root, filename, extension)
    VALUES (1, '/incoming/a.flac', 'a.flac', '/incoming', 'a.flac', 'flac')
  `).run();
  return { db, folder: tempDir };
}

test("canonical manual import pins Library, Release, Track and Recording", async () => {
  fixture();
  try {
    let receivedRoot = "";
    const service = new CanonicalManualImportService(db, async (items, options) => {
      receivedRoot = options?.libraryRootPath || "";
      db.prepare(`
        INSERT INTO TrackFiles (
          id, artist_metadata_id, library_root, file_type, library_id, album_edition_id, track_id, recording_id,
          file_path, relative_path, filename, extension, file_class,
          source_quality, imported_quality
        ) VALUES (
          1, 1, '/library/stereo', 'track', 1, 10, 1000, 100,
          '/library/stereo/Artist/Release A/01 Track A.flac',
          'Artist/Release A/01 Track A.flac',
          '01 Track A.flac', 'flac', 'audio', 'lossless', 'lossless'
        )
      `).run();
      db.prepare("UPDATE TrackFiles SET canonical_track_mbid = ? WHERE id = 1").run(items[0].providerId);
      return { requested: 1, imported: 1, duplicates: 0, skipped: 0, importedFileIds: { 1: 1 } };
    });

    const summary = await service.import({
      libraryId: 1,
      editionId: 10,
      mappings: [{ unmappedFileId: 1, trackId: 1000 }],
    });

    assert.equal(receivedRoot, "/library/stereo");
    assert.equal(summary.imported, 1);
    assert.deepEqual(db.prepare(`
      SELECT library_id, album_edition_id, track_id, recording_id, file_class, provider
      FROM TrackFiles WHERE id = 1
    `).get(), {
      library_id: 1,
      album_edition_id: 10,
      track_id: 1000,
      recording_id: 100,
      file_class: "audio",
      provider: null,
    });
    assert.deepEqual(db.prepare(`
      SELECT
        release_group.selection_mode AS group_mode,
        release_group.locked AS group_locked,
        release.selection_mode AS release_mode
      FROM LibraryAlbums release_group
      JOIN LibraryEditions release
        ON release.library_id = release_group.library_id
       AND release.edition_id = 10
      WHERE release_group.library_id = 1 AND release_group.release_group_id = 1
    `).get(), {
      group_mode: "auto",
      // Importing monitors the group. It is not an edition choice and not a lock.
      group_locked: 0,
      release_mode: "auto",
    });
  } finally {
    resetActiveSchemaRows(db, ["UnmappedFiles", "Libraries", "MetadataProfiles", "quality_profiles"]);
  }
});

test("changing release rejects stale track assignments before importing", async () => {
  fixture();
  try {
    let called = false;
    const service = new CanonicalManualImportService(db, async () => {
      called = true;
      return { requested: 1, imported: 1, duplicates: 0, skipped: 0, importedFileIds: { 1: 1 } };
    });
    await assert.rejects(
      service.import({
        libraryId: 1,
        editionId: 20,
        mappings: [{ unmappedFileId: 1, trackId: 1000 }],
      }),
      /not an audio track on release 20/,
    );
    assert.equal(called, false);
  } finally {
    resetActiveSchemaRows(db, ["UnmappedFiles", "Libraries", "MetadataProfiles", "quality_profiles"]);
  }
});

test("manual import needs no acquisition plan and no provider item at all", async () => {
  fixture();
  try {
    // The whole point of manual import: a user maps files onto canonical
    // Library/Release/Track identity with nothing provider-side in the database.
    assert.equal((db.prepare("SELECT COUNT(*) c FROM AcquisitionPlans").get() as { c: number }).c, 0);
    assert.equal((db.prepare("SELECT COUNT(*) c FROM ProviderItems").get() as { c: number }).c, 0);

    const service = new CanonicalManualImportService(db, async () => {
      db.prepare(`
        INSERT INTO TrackFiles (
          id, artist_metadata_id, library_root, file_type, library_id, album_edition_id, track_id, recording_id,
          file_path, relative_path, filename, extension, file_class
        ) VALUES (
          1, 1, '/library/stereo', 'track', 1, 10, 1000, 100,
          '/library/stereo/Artist/Release A/01 Track A.flac',
          'Artist/Release A/01 Track A.flac',
          '01 Track A.flac', 'flac', 'audio'
        )
      `).run();
      return { requested: 1, imported: 1, duplicates: 0, skipped: 0, importedFileIds: { 1: 1 } };
    });

    const summary = await service.import({
      libraryId: 1,
      editionId: 10,
      mappings: [{ unmappedFileId: 1, trackId: 1000 }],
    });

    assert.equal(summary.imported, 1);
    assert.deepEqual(db.prepare(`
      SELECT library_id, album_edition_id, track_id, recording_id, provider_item_id
      FROM TrackFiles WHERE id = 1
    `).get(), {
      library_id: 1,
      album_edition_id: 10,
      track_id: 1000,
      recording_id: 100,
      provider_item_id: null,
    });
    // Still no acquisition plan was invented on the way through.
    assert.equal((db.prepare("SELECT COUNT(*) c FROM AcquisitionPlans").get() as { c: number }).c, 0);
  } finally {
    resetActiveSchemaRows(db, ["UnmappedFiles", "Libraries", "MetadataProfiles", "quality_profiles"]);
  }
});

test("canonical manual import rejects provider provenance from stale command payloads", async () => {
  fixture();
  try {
    const providerItem = db.prepare(`
      INSERT INTO ProviderItems (provider, entity_type, provider_id, title)
      VALUES ('tidal', 'track', 'tidal-track-1', 'Provider Track Title')
      RETURNING id
    `).get() as { id: number };

    let importerCalled = false;
    const service = new CanonicalManualImportService(db, async () => {
      importerCalled = true;
      return { requested: 0, imported: 0, duplicates: 0, skipped: 0, importedFileIds: {} };
    });

    await assert.rejects(
      () => service.import({
        libraryId: 1,
        editionId: 10,
        mappings: [{
          unmappedFileId: 1,
          trackId: 1000,
          providerItemId: providerItem.id,
        }],
      } as unknown as Parameters<CanonicalManualImportService["import"]>[0]),
      /does not accept providerItemId/,
    );
    assert.equal(importerCalled, false, "invalid provider provenance is rejected before filesystem work");
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM TrackFiles").get() as { count: number }).count, 0);
  } finally {
    resetActiveSchemaRows(db, ["UnmappedFiles", "Libraries", "MetadataProfiles", "quality_profiles"]);
  }
});

test("a recording shared by two selected releases keeps the release-track the user chose", async () => {
  fixture();
  try {
    // Release B also carries recording 100 — the SAME recording as Release A's
    // track 1000 — as its own release-track occurrence.
    db.prepare(`
      INSERT INTO Tracks (
        id, mbid, album_edition_id, release_mbid, recording_id, recording_mbid,
        medium_position, position, title
      ) VALUES (2100, 'track-b-shared', 20, 'release-b', 100, 'recording-a', 1, 2, 'Track A')
    `).run();
    // Both releases are selected into the library.
    db.prepare(`
      INSERT INTO LibraryAlbums (
      library_id, release_group_id, selection_mode, locked, reason, curation_version
    ) VALUES (1, 1, 'auto', 0, 'test', 1)
    `).run();
    for (const editionId of [10, 20]) {
      db.prepare(`
        INSERT INTO LibraryEditions (
          library_id, edition_id, selection_mode, reason, curation_version
        ) VALUES (1, ?, 'auto', 'test', 1)
      `).run(editionId);
    }

    const service = new CanonicalManualImportService(db, async () => {
      db.prepare(`
        INSERT INTO TrackFiles (
          id, artist_metadata_id, library_root, file_type, library_id, album_edition_id, track_id, recording_id,
          file_path, relative_path, filename, extension, file_class
        ) VALUES (
          1, 1, '/library/stereo', 'track', 1, 20, 2100, 100,
          '/library/stereo/Artist/Release B/02 Track A.flac',
          'Artist/Release B/02 Track A.flac',
          '02 Track A.flac', 'flac', 'audio'
        )
      `).run();
      return { requested: 1, imported: 1, duplicates: 0, skipped: 0, importedFileIds: { 1: 1 } };
    });

    // The user explicitly imports onto Release B's occurrence of the recording.
    await service.import({
      libraryId: 1,
      editionId: 20,
      mappings: [{ unmappedFileId: 1, trackId: 2100 }],
    });

    const row = db.prepare(`
      SELECT album_edition_id, track_id, recording_id FROM TrackFiles WHERE id = 1
    `).get() as Record<string, number>;
    // The explicitly chosen release-track occurrence survives; it is NOT
    // re-anchored to Release A's sibling track just because both selected
    // releases share recording 100.
    assert.equal(row.album_edition_id, 20);
    assert.equal(row.track_id, 2100);
    assert.equal(row.recording_id, 100);
  } finally {
    resetActiveSchemaRows(db, ["UnmappedFiles", "Libraries", "MetadataProfiles", "quality_profiles"]);
  }
});

test("only the newly imported row is updated when the same track exists in another library", async () => {
  fixture();
  try {

    // A SECOND library already holds the very same canonical track.
    db.prepare(`
      INSERT INTO Libraries (id, name, root_path, metadata_profile_id, quality_profile_id)
      VALUES (2, 'Spatial', '/library/spatial', 1, 1)
    `).run();
    db.prepare(`
      INSERT INTO TrackFiles (
        id, artist_metadata_id, library_root, file_type, library_id, album_edition_id, track_id, recording_id,
        canonical_track_mbid, file_path, relative_path, filename, extension, file_class,
        verified_at
      ) VALUES (
        99, 1, '/library/stereo', 'track', 2, 10, 1000, 100,
        'track-a', '/library/spatial/Artist/Release A/01 Track A.m4a',
        'Artist/Release A/01 Track A.m4a', '01 Track A.m4a', 'm4a', 'audio',
        CURRENT_TIMESTAMP
      )
    `).run();

    const service = new CanonicalManualImportService(db, async () => {
      db.prepare(`
        INSERT INTO TrackFiles (
          id, artist_metadata_id, library_root, file_type, library_id, album_edition_id, track_id, recording_id,
          canonical_track_mbid, file_path, relative_path, filename, extension, file_class
        ) VALUES (
          1, 1, '/library/stereo', 'track', 1, 10, 1000, 100,
          'track-a', '/library/stereo/Artist/Release A/01 Track A.flac',
          'Artist/Release A/01 Track A.flac', '01 Track A.flac', 'flac', 'audio'
        )
      `).run();
      // The importer reports exactly which row it created for which request.
      return {
        requested: 1, imported: 1, duplicates: 0, skipped: 0,
        importedFileIds: { 1: 1 },
      };
    });

    await service.import({
      libraryId: 1,
      editionId: 10,
      mappings: [{ unmappedFileId: 1, trackId: 1000 }],
    });

    // The newly imported row was updated...
    const imported = db.prepare(`
      SELECT library_id, track_id, recording_id, verified_at FROM TrackFiles WHERE id = 1
    `).get() as Record<string, unknown>;
    assert.equal(imported.library_id, 1);
    assert.equal(imported.track_id, 1000);
    assert.ok(imported.verified_at, "the imported row is verified");

    // ...and the other library's pre-existing copy was left completely alone.
    const other = db.prepare(`
      SELECT library_id, file_path, album_edition_id FROM TrackFiles WHERE id = 99
    `).get() as Record<string, unknown>;
    assert.equal(other.library_id, 2, "the other library's row must not be re-pointed");
    assert.equal(other.file_path, "/library/spatial/Artist/Release A/01 Track A.m4a");
    assert.equal(other.album_edition_id, 10);
  } finally {
    resetActiveSchemaRows(db, ["UnmappedFiles", "Libraries", "MetadataProfiles", "quality_profiles"]);
  }
});

test("manual import monitors without making an edition choice or locking", async () => {
  fixture();
  try {

    // Reports the row it created for the item it was actually given — this test
    // imports twice with different unmapped file ids, and the operation result
    // must follow the request rather than echo a fixed id.
    const service = new CanonicalManualImportService(db, async (items) => {
      db.prepare(`
        INSERT INTO TrackFiles (
          id, artist_metadata_id, library_root, file_type, library_id, album_edition_id, track_id, recording_id,
          canonical_track_mbid, file_path, relative_path, filename, extension, file_class
        ) VALUES (
          1, 1, '/library/stereo', 'track', 1, 10, 1000, 100, 'track-a',
          '/library/stereo/a.flac', 'a.flac', 'a.flac', 'flac', 'audio'
        )
      `).run();
      return {
        requested: items.length,
        imported: 1,
        duplicates: 0,
        skipped: 0,
        importedFileIds: { [String(items[0].id)]: 1 },
      };
    });

    await service.import({
      libraryId: 1,
      editionId: 10,
      mappings: [{ unmappedFileId: 1, trackId: 1000 }],
    });

    // Monitored, automatic, and not locked.
    const group = db.prepare(`
      SELECT selection_mode, locked FROM LibraryAlbums
      WHERE library_id = 1 AND release_group_id = 1
    `).get() as Record<string, unknown> | undefined;
    // The row's existence is the monitoring statement.
    assert.ok(group, "importing monitors the album in this library");
    assert.equal(group.selection_mode, "auto", "an import is not an edition choice");
    assert.equal(group.locked, 0, "manual import must not lock the group");

    // An existing manual choice and lock are preserved across a later import.
    db.prepare(`
      UPDATE LibraryAlbums SET selection_mode = 'manual', locked = 1 WHERE library_id = 1
    `).run();
    db.prepare("DELETE FROM TrackFiles WHERE id = 1").run();
    db.prepare(`
      INSERT INTO UnmappedFiles (id, file_path, relative_path, library_root, filename, extension)
      VALUES (2, '/incoming/b.flac', 'b.flac', '/incoming', 'b.flac', 'flac')
    `).run();

    await service.import({
      libraryId: 1,
      editionId: 10,
      mappings: [{ unmappedFileId: 2, trackId: 1000 }],
    });

    const kept = db.prepare(`
      SELECT selection_mode, locked FROM LibraryAlbums WHERE library_id = 1 AND release_group_id = 1
    `).get() as { selection_mode: string; locked: number };
    assert.equal(kept.locked, 1, "an existing lock survives a later import");
    assert.equal(kept.selection_mode, "manual", "an existing edition choice survives a later import");
  } finally {
    resetActiveSchemaRows(db, ["UnmappedFiles", "Libraries", "MetadataProfiles", "quality_profiles"]);
  }
});

test("a reported row outside the target library root fails closed", async () => {
  fixture();
  try {

    const service = new CanonicalManualImportService(db, async () => {
      // The row exists but lives outside /library/stereo.
      db.prepare(`
        INSERT INTO TrackFiles (
          id, artist_metadata_id, library_root, file_type, library_id, album_edition_id, track_id, recording_id,
          file_path, relative_path, filename, extension, file_class
        ) VALUES (
          7, 1, '/library/stereo', 'track', 1, 10, 1000, 100,
          '/somewhere/else/01 Track A.flac', '01 Track A.flac',
          '01 Track A.flac', 'flac', 'audio'
        )
      `).run();
      return { requested: 1, imported: 1, duplicates: 0, skipped: 0, importedFileIds: { 1: 7 } };
    });

    await assert.rejects(
      () => service.import({
        libraryId: 1,
        editionId: 10,
        mappings: [{ unmappedFileId: 1, trackId: 1000 }],
      }),
      /outside library root/,
    );
  } finally {
    resetActiveSchemaRows(db, ["UnmappedFiles", "Libraries", "MetadataProfiles", "quality_profiles"]);
  }
});

test("a reported row that does not exist fails closed", async () => {
  fixture();
  try {
    const service = new CanonicalManualImportService(db, async () =>
      ({ requested: 1, imported: 1, duplicates: 0, skipped: 0, importedFileIds: { 1: 4242 } }));

    await assert.rejects(
      () => service.import({
        libraryId: 1,
        editionId: 10,
        mappings: [{ unmappedFileId: 1, trackId: 1000 }],
      }),
      /no such row exists/,
    );
  } finally {
    resetActiveSchemaRows(db, ["UnmappedFiles", "Libraries", "MetadataProfiles", "quality_profiles"]);
  }
});

test("an import claimed without operation identity fails closed", async () => {
  fixture();
  try {
    // The importer says it imported a file but names no row for it. Silently
    // treating that as "skipped" would leave a real file on disk with no
    // canonical authority attached.
    const service = new CanonicalManualImportService(db, async () =>
      ({ requested: 1, imported: 1, duplicates: 0, skipped: 0, importedFileIds: {} }));

    await assert.rejects(
      () => service.import({
        libraryId: 1,
        editionId: 10,
        mappings: [{ unmappedFileId: 1, trackId: 1000 }],
      }),
      /reported 0 imported file id\(s\) but claims 1/,
    );
  } finally {
    resetActiveSchemaRows(db, ["UnmappedFiles", "Libraries", "MetadataProfiles", "quality_profiles"]);
  }
});

test("an operation identity for an unsubmitted mapping fails closed", async () => {
  fixture();
  try {
    // Item 99 was never part of this request — accepting it would let one
    // request's authority land on another operation's row.
    const service = new CanonicalManualImportService(db, async () =>
      ({ requested: 1, imported: 1, duplicates: 0, skipped: 0, importedFileIds: { 99: 1 } }));

    await assert.rejects(
      () => service.import({
        libraryId: 1,
        editionId: 10,
        mappings: [{ unmappedFileId: 1, trackId: 1000 }],
      }),
      /reported unmapped file 99, which was not part of this import request/,
    );
  } finally {
    resetActiveSchemaRows(db, ["UnmappedFiles", "Libraries", "MetadataProfiles", "quality_profiles"]);
  }
});

test("a retry finishes the mappings an interrupted attempt left behind", async () => {
  fixture();
  try {
    // Import is a sequence of file moves and the command queue retries. The
    // first attempt consumed unmapped file 1 (moved the file, deleted the row)
    // and then died; the retry arrives with the original two-file payload. It
    // must import what is left instead of refusing the whole batch, which is
    // what stranded four of eleven files with the user seeing no error at all.
    db.prepare(`
      INSERT INTO UnmappedFiles (id, file_path, relative_path, library_root, filename, extension)
      VALUES (2, '/incoming/b.flac', 'b.flac', '/incoming', 'b.flac', 'flac')
    `).run();
    db.prepare(`
      INSERT INTO Tracks (
        id, mbid, album_edition_id, release_mbid, recording_id, recording_mbid,
        medium_position, position, title
      ) VALUES (1001, 'track-a2', 10, 'release-a', 200, 'recording-b', 1, 2, 'Track A2')
    `).run();
    db.prepare("DELETE FROM UnmappedFiles WHERE id = 1").run();

    const submitted: number[] = [];
    const service = new CanonicalManualImportService(db, async (items) => {
      submitted.push(...items.map((item) => item.id));
      db.prepare(`
        INSERT INTO TrackFiles (
          id, artist_metadata_id, library_root, file_type, library_id, album_edition_id, track_id, recording_id,
          file_path, relative_path, filename, extension, file_class,
          source_quality, imported_quality
        ) VALUES (
          9001, 1, 'music', 'audio', 1, 10, 1001, 200,
          '/library/stereo/b.flac', 'b.flac', 'b.flac', 'flac', 'audio', 'LOSSLESS', 'LOSSLESS'
        )
      `).run();
      return { requested: 1, imported: 1, duplicates: 0, skipped: 0, importedFileIds: { 2: 9001 } };
    });

    const summary = await service.import({
      libraryId: 1,
      editionId: 10,
      mappings: [
        { unmappedFileId: 1, trackId: 1000 },
        { unmappedFileId: 2, trackId: 1001 },
      ],
    });

    assert.deepEqual(submitted, [2], "only the mapping still pending is submitted");
    assert.equal(summary.imported, 1);
  } finally {
    resetActiveSchemaRows(db, ["UnmappedFiles", "Libraries", "MetadataProfiles", "quality_profiles", "TrackFiles"]);
  }
});


test("canonical operation identities are bound before tag finalization and survive a failed writer", async () => {
  fixture();
  let attempts = 0;
  const service = new CanonicalManualImportService(db, async (_items, options) => {
    attempts++;
    db.prepare(`INSERT INTO TrackFiles (id, artist_metadata_id, file_type, file_path, relative_path, library_root, filename, extension)
      VALUES (123, 1, 'track', '/library/stereo/recovery.flac', 'recovery.flac', '/library/stereo', 'recovery.flac', 'flac')
      ON CONFLICT(id) DO NOTHING`).run();
    await options!.onImportedFiles!({ 1: 123 });
    assert.deepEqual(db.prepare(`SELECT track_id, album_edition_id, canonical_release_mbid, canonical_track_mbid
      FROM TrackFiles WHERE id=123`).get(), {
      track_id: 1000, album_edition_id: 10, canonical_release_mbid: 'release-a', canonical_track_mbid: 'track-a',
    });
    if (attempts === 1) throw new Error("simulated tag writer failure");
    db.prepare('DELETE FROM UnmappedFiles WHERE id=1').run();
    return { requested: 1, imported: 1, duplicates: 0, skipped: 0, importedFileIds: { 1: 123 } };
  });
  const request = { libraryId: 1, editionId: 10, mappings: [{ unmappedFileId: 1, trackId: 1000 }] };
  await assert.rejects(service.import(request), /tag writer failure/);
  assert.ok(db.prepare('SELECT id FROM UnmappedFiles WHERE id=1').get());
  assert.equal((await service.import(request)).imported, 1);
  assert.equal((db.prepare('SELECT COUNT(*) count FROM TrackFiles WHERE id=123').get() as { count: number }).count, 1);
});

test("manual import replaces the album's existing file for the same recording and deletes it from disk", async () => {
  fixture();
  const fs = await import("node:fs");
  const path = await import("node:path");
  const oldPath = path.join(tempDir, "old-copy.flac");
  fs.writeFileSync(oldPath, "old");
  try {
    // Existing file of the same edition track (release A) being replaced.
    db.prepare(`
      INSERT INTO TrackFiles (id, artist_metadata_id, library_root, file_type, library_id, release_group_id, album_edition_id, track_id, recording_id,
        file_path, relative_path, filename, extension, file_class)
      VALUES (5, 1, '/library/stereo', 'track', 1, 1, 10, 1000, 100, ?, 'old-copy.flac', 'old-copy.flac', 'flac', 'audio')
    `).run(oldPath);
    let duplicateSeen = false;
    const service = new CanonicalManualImportService(db, async () => {
      duplicateSeen = Boolean(db.prepare("SELECT 1 FROM TrackFiles WHERE id = 5").get());
      db.prepare(`
        INSERT INTO TrackFiles (id, artist_metadata_id, library_root, file_type, library_id, album_edition_id, track_id, recording_id,
          file_path, relative_path, filename, extension, file_class)
        VALUES (6, 1, '/library/stereo', 'track', 1, 10, 1000, 100, '/library/stereo/Artist/Release A/01 Track A.flac',
          'Artist/Release A/01 Track A.flac', '01 Track A.flac', 'flac', 'audio')
      `).run();
      return { requested: 1, imported: 1, duplicates: 0, skipped: 0, importedFileIds: { 1: 6 } };
    });
    await service.import({ libraryId: 1, editionId: 10, mappings: [{ unmappedFileId: 1, trackId: 1000 }] });
    assert.equal(duplicateSeen, false, "the old file steps aside before the importer runs");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM TrackFiles WHERE id = 5").get() as any).n, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM UnmappedFiles WHERE file_path = ?").get(oldPath) as any).n, 0);
    assert.equal(fs.existsSync(oldPath), false);
  } finally {
    resetActiveSchemaRows(db, ["UnmappedFiles", "Libraries", "MetadataProfiles", "quality_profiles"]);
  }
});

test("a damaged file never replaces the file the library has, not even when forced", async () => {
  fixture();
  const fs = await import("node:fs");
  const path = await import("node:path");
  const goodPath = path.join(tempDir, "good-copy.flac");
  const damagedPath = path.join(tempDir, "damaged-copy.flac");
  fs.writeFileSync(goodPath, "good");
  fs.writeFileSync(damagedPath, "fLaC and nothing after it");
  try {
    db.prepare("UPDATE UnmappedFiles SET file_path = ? WHERE id = 1").run(damagedPath);
    db.prepare(`
      INSERT INTO TrackFiles (id, artist_metadata_id, library_root, file_type, library_id, release_group_id, album_edition_id, track_id, recording_id,
        file_path, relative_path, filename, extension, file_class)
      VALUES (5, 1, '/library/stereo', 'track', 1, 1, 10, 1000, 100, ?, 'good-copy.flac', 'good-copy.flac', 'flac', 'audio')
    `).run(goodPath);
    const service = new CanonicalManualImportService(db, async () => { throw new Error("nothing is left to import"); });
    const summary = await service.import({ libraryId: 1, editionId: 10, force: true, mappings: [{ unmappedFileId: 1, trackId: 1000 }] });
    assert.equal(summary.imported, 0);
    assert.deepEqual(db.prepare("SELECT reason FROM UnmappedFiles WHERE id = 1").get(), { reason: "This file is damaged and cannot be played" });
    assert.ok(db.prepare("SELECT 1 FROM TrackFiles WHERE id = 5").get());
    assert.equal(fs.existsSync(goodPath), true);
  } finally {
    fs.rmSync(goodPath, { force: true });
    fs.rmSync(damagedPath, { force: true });
    resetActiveSchemaRows(db, ["UnmappedFiles", "Libraries", "MetadataProfiles", "quality_profiles"]);
  }
});

test("a failed manual import leaves the replaced file in Unmapped, on disk", async () => {
  fixture();
  const fs = await import("node:fs");
  const path = await import("node:path");
  const oldPath = path.join(tempDir, "keep-copy.flac");
  fs.writeFileSync(oldPath, "old");
  try {
    db.prepare(`
      INSERT INTO TrackFiles (id, artist_metadata_id, library_root, file_type, library_id, release_group_id, album_edition_id, track_id, recording_id,
        file_path, relative_path, filename, extension, file_class)
      VALUES (7, 1, '/library/stereo', 'track', 1, 1, 10, 1000, 100, ?, 'keep-copy.flac', 'keep-copy.flac', 'flac', 'audio')
    `).run(oldPath);
    const service = new CanonicalManualImportService(db, async () => ({ requested: 1, imported: 0, duplicates: 0, skipped: 1, importedFileIds: {} }));
    await service.import({ libraryId: 1, editionId: 10, mappings: [{ unmappedFileId: 1, trackId: 1000 }] });
    assert.equal((db.prepare("SELECT reason FROM UnmappedFiles WHERE file_path = ?").get(oldPath) as any).reason, "Replaced by manual import");
    assert.equal(fs.existsSync(oldPath), true);
  } finally {
    resetActiveSchemaRows(db, ["UnmappedFiles", "Libraries", "MetadataProfiles", "quality_profiles"]);
  }
});

test("manual import holds confident AcoustID mismatch in review unless forced, and falls back when unverified", async () => {
  fixture();
  try {
    let importerCalled = false;
    const mismatchService = new CanonicalManualImportService(
      db,
      async () => {
        importerCalled = true;
        db.prepare(`
          INSERT INTO TrackFiles (id, artist_metadata_id, library_root, file_type, library_id, album_edition_id, track_id, recording_id,
            file_path, relative_path, filename, extension, file_class)
          VALUES (1, 1, '/library/stereo', 'track', 1, 10, 1000, 100, '/library/stereo/Artist/Release A/01 Track A.flac',
            'Artist/Release A/01 Track A.flac', '01 Track A.flac', 'flac', 'audio')
        `).run();
        return { requested: 1, imported: 1, duplicates: 0, skipped: 0, importedFileIds: { 1: 1 } };
      },
      async () => ({
        status: "mismatch",
        verified: false,
        reason: 'Fingerprint matches rec-wrong ("Wrong Track") not rec-1 ("Track A")',
        matchedRecordingId: null,
        detectedRecordingIds: ["rec-wrong"],
        detectedLabel: 'rec-wrong ("Wrong Track")',
        expectedLabel: 'rec-1 ("Track A")',
      }),
    );

    const rejected = await mismatchService.import({
      libraryId: 1,
      editionId: 10,
      mappings: [{ unmappedFileId: 1, trackId: 1000 }],
    });
    assert.equal(importerCalled, false);
    assert.equal(rejected.imported, 0);
    assert.equal(rejected.skipped, 1);
    assert.match(rejected.reviewReasons?.["1"] ?? "", /Fingerprint matches rec-wrong/);
    assert.match(
      (db.prepare("SELECT reason FROM UnmappedFiles WHERE id = 1").get() as { reason: string }).reason,
      /Fingerprint matches rec-wrong/,
    );

    // Explicit force overrides the confident mismatch
    const forced = await mismatchService.import({
      libraryId: 1,
      editionId: 10,
      force: true,
      mappings: [{ unmappedFileId: 1, trackId: 1000 }],
    });
    assert.equal(importerCalled, true);
    assert.equal(forced.imported, 1);

    // No AcoustID result / API error falls back to tag/length import and records unverified
    const fallbackService = new CanonicalManualImportService(
      db,
      async () => {
        db.prepare(`
          INSERT INTO TrackFiles (id, artist_metadata_id, library_root, file_type, library_id, album_edition_id, track_id, recording_id,
            file_path, relative_path, filename, extension, file_class)
          VALUES (2, 1, '/library/stereo', 'track', 1, 10, 1000, 100, '/library/stereo/Artist/Release A/01 Track A.flac',
            'Artist/Release A/01 Track A.flac', '01 Track A.flac', 'flac', 'audio')
        `).run();
        return { requested: 1, imported: 1, duplicates: 0, skipped: 0, importedFileIds: { 1: 2 } };
      },
      async () => ({
        status: "unverified",
        verified: false,
        reason: "no_match",
        matchedRecordingId: null,
        detectedRecordingIds: [],
        detectedLabel: null,
        expectedLabel: 'rec-1 ("Track A")',
      }),
    );
    const unverifiedResult = await fallbackService.import({
      libraryId: 1,
      editionId: 10,
      mappings: [{ unmappedFileId: 1, trackId: 1000 }],
    });
    assert.equal(unverifiedResult.imported, 1);
    assert.equal(unverifiedResult.unverified, 1);
  } finally {
    resetActiveSchemaRows(db, ["UnmappedFiles", "Libraries", "MetadataProfiles", "quality_profiles"]);
  }
});

test("manual import replacement on Edition B leaves Edition A files sharing the same recording untouched", async () => {
  fixture();
  try {
    db.prepare(`
      INSERT INTO TrackFiles (
        id, artist_metadata_id, library_root, file_type, library_id, album_edition_id, release_group_id, track_id, recording_id,
        file_path, relative_path, filename, extension, file_class
      ) VALUES (
        50, 1, '/library/stereo', 'track', 1, 10, 1, 1000, 100,
        '/library/stereo/Artist/Release A/01 Track A.flac', 'Artist/Release A/01 Track A.flac', '01 Track A.flac', 'flac', 'audio'
      )
    `).run();

    const service = new CanonicalManualImportService(db, async (items) => {
      db.prepare(`
        INSERT INTO TrackFiles (
          id, artist_metadata_id, library_root, file_type, library_id, album_edition_id, release_group_id, track_id, recording_id,
          file_path, relative_path, filename, extension, file_class
        ) VALUES (
          51, 1, '/library/stereo', 'track', 1, 20, 1, 2000, 100,
          '/library/stereo/Artist/Release B/01 Track A.flac', 'Artist/Release B/01 Track A.flac', '01 Track A.flac', 'flac', 'audio'
        )
      `).run();
      return { requested: items.length, imported: 1, duplicates: 0, skipped: 0, importedFileIds: { [String(items[0].id)]: 51 } };
    });

    const result = await service.import({
      libraryId: 1,
      editionId: 20,
      mappings: [{ unmappedFileId: 1, trackId: 2000 }],
    });
    assert.equal(result.imported, 1);

    const editionAFile = db.prepare("SELECT id, album_edition_id, track_id FROM TrackFiles WHERE id = 50").get() as { id: number; album_edition_id: number; track_id: number } | undefined;
    assert.ok(editionAFile, "Edition A TrackFiles row must remain untouched when importing onto Edition B");
    assert.equal(editionAFile.album_edition_id, 10);
    assert.equal(editionAFile.track_id, 1000);
  } finally {
    resetActiveSchemaRows(db, ["UnmappedFiles", "Libraries", "MetadataProfiles", "quality_profiles"]);
  }
});
