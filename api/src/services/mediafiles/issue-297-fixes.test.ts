import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { openActiveSchemaDb, closeActiveSchemaDb, prepareActiveSchemaEnv } from "../../test-support/active-schema-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("issue-297-fixes");
let database: Awaited<ReturnType<typeof openActiveSchemaDb>>;

before(async () => {
  database = await openActiveSchemaDb();
});

after(() => closeActiveSchemaDb(database.dbModule, tempDir));

test("retagUnderDiskAdmission syncs track artist credits before acquiring the HDD I/O permit", async () => {
  const { ioPermitIsHeld } = await import("../commands/disk-admission.js");
  const { TrackArtistCreditSync } = await import("../metadata/track-artist-credit-sync.js");
  const { AudioTagService } = await import("./audio-tag-service.js");
  const { retagUnderDiskAdmission } = await import("./lossless-library-conversion.js");

  const folder = path.join(tempDir, "album-folder");
  fs.mkdirSync(folder, { recursive: true });

  const originalSync = TrackArtistCreditSync.syncForTrackFiles;
  const originalApply = AudioTagService.apply;
  let syncPermitHeld: boolean | null = null;
  let applyPermitHeld: boolean | null = null;
  let applyTrackCreditsSynced: boolean | undefined;

  TrackArtistCreditSync.syncForTrackFiles = async () => {
    syncPermitHeld = ioPermitIsHeld();
    return { supported: true, requested: 0, changed: 0, artistsRepaired: 0 };
  };
  AudioTagService.apply = async (_ids, options) => {
    applyPermitHeld = ioPermitIsHeld();
    applyTrackCreditsSynced = options?.trackCreditsSynced;
    return { retagged: 0, skipped: 0, missing: 0, errors: [] };
  };

  try {
    await retagUnderDiskAdmission(folder, [1], { role: "retag", commandId: 1, reason: "test" });
    assert.equal(syncPermitHeld, false, "TrackArtistCreditSync must run before acquiring the HDD I/O permit");
    assert.equal(applyPermitHeld, true, "AudioTagService.apply must still run under the HDD I/O permit");
    assert.equal(applyTrackCreditsSynced, true, "AudioTagService.apply must skip duplicate credit sync inside the permit");
  } finally {
    TrackArtistCreditSync.syncForTrackFiles = originalSync;
    AudioTagService.apply = originalApply;
  }
});

test("retagUnderDiskAdmission persists file facts in chunked transactions under retag:file-facts", async () => {
  const { TrackArtistCreditSync } = await import("../metadata/track-artist-credit-sync.js");
  const { AudioTagService } = await import("./audio-tag-service.js");
  const { retagUnderDiskAdmission } = await import("./lossless-library-conversion.js");

  const folder = path.join(tempDir, "facts-folder");
  fs.mkdirSync(folder, { recursive: true });

  const fileIds: number[] = [];
  for (let i = 1; i <= 25; i++) {
    const filePath = path.join(folder, `${String(i).padStart(2, "0")}.flac`);
    const id = Number(database.db.prepare(`
      INSERT INTO TrackFiles (file_path, filename, relative_path, library_root, extension, file_type, library_slot, file_size)
      VALUES (?, ?, ?, ?, 'flac', 'track', 'stereo', 0)
    `).run(filePath, path.basename(filePath), path.basename(filePath), folder).lastInsertRowid);
    fileIds.push(id);
  }

  const originalSync = TrackArtistCreditSync.syncForTrackFiles;
  const originalApply = AudioTagService.apply;
  TrackArtistCreditSync.syncForTrackFiles = async () => ({
    supported: true,
    requested: 0,
    changed: 0,
    artistsRepaired: 0,
  });
  AudioTagService.apply = async (ids) => ({
    retagged: ids.length,
    skipped: 0,
    missing: 0,
    errors: [],
    fileFacts: ids.map((id) => ({ id, size: 1234, modifiedAt: "2026-01-01T00:00:00.000Z", fingerprint: `fp-${id}` })),
  });

  try {
    await retagUnderDiskAdmission(folder, fileIds, { role: "retag", commandId: 2, reason: "test-facts" });
    const updated = database.db.prepare("SELECT COUNT(*) AS count FROM TrackFiles WHERE file_size = 1234 AND managed_tag_fingerprint IS NOT NULL")
      .get() as { count: number };
    assert.equal(updated.count, 25);
  } finally {
    TrackArtistCreditSync.syncForTrackFiles = originalSync;
    AudioTagService.apply = originalApply;
  }
});

test("ArtistStatisticsService.refreshAsync computes stats before entering the SQLite write gate", async () => {
  const { writeGateIsHeld } = await import("../commands/disk-admission.js");
  const { ArtistStatisticsService } = await import("../music/artist-statistics-service.js");

  const library = database.db.prepare("SELECT id FROM Libraries WHERE enabled = 1 ORDER BY id LIMIT 1").get() as { id: number };
  const artistMetaId = Number(database.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('stats-artist-mbid', 'Stats Artist')").run().lastInsertRowid);
  database.db.prepare("INSERT INTO LibraryArtists (library_id, artist_metadata_id) VALUES (?, ?)").run(library.id, artistMetaId);

  const originalAll = database.db.prepare.bind(database.db);
  let sawWriteGateDuringRead = false;
  const origPrepare = database.db.prepare;
  // Detect whether ArtistReleaseGroups/Albums read runs while write gate is held.
  database.db.prepare = function patchedPrepare(sql: string) {
    if (sql.includes("FROM ArtistReleaseGroups") || sql.includes("FROM Albums")) {
      if (writeGateIsHeld()) {
        sawWriteGateDuringRead = true;
      }
    }
    return originalAll(sql);
  } as typeof database.db.prepare;

  try {
    const rows = await ArtistStatisticsService.refreshAsync(["stats-artist-mbid"]);
    assert.equal(rows.length, 1);
    assert.equal(sawWriteGateDuringRead, false, "read-only statistics rollup must run outside the SQLite write gate");
  } finally {
    database.db.prepare = origPrepare;
  }
});
