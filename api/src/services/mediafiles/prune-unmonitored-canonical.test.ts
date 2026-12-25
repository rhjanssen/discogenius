import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  enableVideoLibraryForTests,
  selectVideoInVideoLibraries,
  seedLibraryArtistMonitoring,
} from "../../test-support/active-schema-fixture.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-prune-canonical-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

const dbModule = await import("../../database.js");
dbModule.initDatabase();
const { db } = dbModule;
enableVideoLibraryForTests(db);
const { LibraryFilesService } = await import("./library-files.js");
const settlement = await import("./unmonitored-file-settlement.js");

function reset() {
  for (const t of [
    "TrackFiles", "ExtraFiles", "LibraryVideos", "LibraryEditions", "LibraryAlbums",
    "LibraryArtists",
    "ProviderVideoMatches", "ProviderItems", "Tracks", "Recordings", "AlbumEditions",
    "Albums", "ArtistMetadata",
  ]) {
    db.prepare(`DELETE FROM ${t}`).run();
  }
}
beforeEach(reset);
afterEach(reset);

let testLibraryId = 0;

function seedArtist() {
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run("artist-mbid", "Prune Artist");
  db.prepare(`
    INSERT OR IGNORE INTO MetadataProfiles (name, release_type_policy)
    VALUES ('Prune Canonical', '{}')
  `).run();
  db.prepare(`
    INSERT OR IGNORE INTO Libraries (
      name, root_path, metadata_profile_id, quality_profile_id, enabled
    )
    SELECT
      'Prune Canonical',
      'C:/lib',
      metadata_profile.id,
      quality_profile.id,
      1
    FROM MetadataProfiles metadata_profile
    JOIN quality_profiles quality_profile
      ON NOT EXISTS (
        SELECT 1
        FROM json_each(COALESCE(quality_profile.allowed_source_formats, '[]')) allowed
        WHERE allowed.value = 'spatial'
      )
    WHERE metadata_profile.name = 'Prune Canonical'
    ORDER BY quality_profile.id
    LIMIT 1
  `).run();
  testLibraryId = (db.prepare(`
    SELECT id FROM Libraries WHERE name = 'Prune Canonical'
  `).get() as { id: number }).id;
  seedLibraryArtistMonitoring(db, "artist-mbid");
}

function seedLibraryGroup(rg: string, monitored: number, lock = 0) {
  db.prepare(`INSERT INTO Albums (mbid, artist_mbid, title, primary_type) VALUES (?, ?, ?, 'album')`)
    .run(rg, "artist-mbid", `RG ${rg}`);
  // Unmonitored means no row at all — there is no monitored column to set to 0.
  if (monitored) {
    db.prepare(`
      INSERT INTO LibraryAlbums (
        library_id, release_group_id, selection_mode, locked, curation_version
      )
      SELECT ?, id, 'auto', ?, 1
      FROM Albums
      WHERE mbid = ?
    `).run(testLibraryId, lock, rg);
  }
}

function seedVideoRecording(monitored: number, providerId: string) {
  const recording = db.prepare(`
    INSERT INTO Recordings (mbid, title, artist_mbid, is_video)
    VALUES (?, ?, ?, 1)
    RETURNING id
  `).get(`mb-video-${providerId}`, "A Video", "artist-mbid") as { id: number };
  // A LibraryVideos row is the monitoring statement; unmonitored means none.
  if (monitored) selectVideoInVideoLibraries(db, recording.id);
  const providerItem = db.prepare(`INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'video', ?, 'A Video')
    RETURNING id`).get(providerId) as { id: number };
  db.prepare(`
    INSERT INTO ProviderVideoMatches (
      provider_video_item_id, recording_id, match_state, decision_source,
      confidence, method, matcher_version
    ) VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(providerItem.id, recording.id);
  return recording.id;
}

let tfId = 0;
function insertFile(o: {
  fileType: string; slot: string; rg?: string | null; rec?: string | null;
  recordingId?: number | null;
  providerEntityType?: string | null; providerId?: string | null;
  albumEditionId?: number | null;
  releaseMbid?: string | null;
  quality?: string | null;
  folder?: string;
}) {
  tfId += 1;
  const info = db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, library_id, release_group_id, album_edition_id,
      recording_id,
      canonical_release_group_mbid, canonical_release_mbid, canonical_recording_mbid,
      provider, provider_entity_type, provider_id, library_slot,
      file_path, relative_path, library_root, filename, extension, file_type, quality
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    (db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = 'artist-mbid'").get() as { id: number }).id,
    o.rg ? testLibraryId : null,
    o.rg ? (db.prepare("SELECT id FROM Albums WHERE mbid = ?").get(o.rg) as { id: number }).id : null,
    o.albumEditionId ?? null,
    o.recordingId ?? null,
    o.rg ?? null,
    o.releaseMbid ?? null,
    o.rec ?? null,
    o.providerId ? "tidal" : null, o.providerEntityType ?? null, o.providerId ?? null, o.slot,
    `${o.folder ?? "C:/lib"}/f${tfId}`, `f${tfId}`, "C:/lib", `f${tfId}`, "flac", o.fileType, o.quality ?? null,
  );
  return Number(info.lastInsertRowid);
}

test("selectUnmonitoredFileRows keeps monitored/locked anchors and selects only unmonitored, classifiable files", () => {
  seedArtist();
  seedLibraryGroup("rg-mon", 1);
  seedLibraryGroup("rg-unmon", 0);
  // A lock lives on the LibraryAlbums row, so it cannot outlive monitoring: an
  // unmonitored-but-locked Album is unrepresentable now, and the locked case
  // that matters is a monitored Album the user pinned.
  seedLibraryGroup("rg-lock", 1, 1);
  const monitoredVideoRecordingId = seedVideoRecording(1, "vp-mon");
  const unmonitoredVideoRecordingId = seedVideoRecording(0, "vp-unmon");

  const fMonAudio = insertFile({ fileType: "track", slot: "stereo", rg: "rg-mon" });        // keep
  const fUnmonAudio = insertFile({ fileType: "track", slot: "stereo", rg: "rg-unmon" });     // SELECT
  const fLockAudio = insertFile({ fileType: "track", slot: "stereo", rg: "rg-lock" });       // keep (monitored + locked)
  const fMonVideo = insertFile({
    fileType: "video",
    slot: "video",
    recordingId: monitoredVideoRecordingId,
    providerEntityType: "video",
    providerId: "vp-mon",
  }); // keep
  const fUnmonVideo = insertFile({
    fileType: "video",
    slot: "video",
    recordingId: unmonitoredVideoRecordingId,
    providerEntityType: "video",
    providerId: "vp-unmon",
  }); // SELECT
  const fNoAnchor = insertFile({ fileType: "track", slot: "stereo" });                       // keep (unclassifiable)

  const selectedIds = LibraryFilesService.selectUnmonitoredFileRows("artist-mbid").map((r) => r.id).sort((a, b) => a - b);

  assert.deepEqual(selectedIds, [fUnmonAudio, fUnmonVideo].sort((a, b) => a - b));
  // Sanity: the kept ones are absent.
  for (const keptId of [fMonAudio, fLockAudio, fMonVideo, fNoAnchor]) {
    assert.equal(selectedIds.includes(keptId), false, `file ${keptId} should be kept`);
  }
});

test("an unmonitored library release group does not affect monitored sibling release groups", () => {
  seedArtist();
  seedLibraryGroup("rg-a", 1);
  seedLibraryGroup("rg-b", 0);
  const keep = insertFile({ fileType: "track", slot: "stereo", rg: "rg-a" });
  const select = insertFile({ fileType: "track", slot: "stereo", rg: "rg-b" });

  const ids = LibraryFilesService.selectUnmonitoredFileRows("artist-mbid").map((r) => r.id);
  assert.deepEqual(ids, [select]);
  assert.equal(ids.includes(keep), false);
});

test("files of an unmonitored edition are pruned even when the album stays monitored", () => {
  seedArtist();
  seedLibraryGroup("rg-bad-blood", 1);
  const albumId = (db.prepare("SELECT id FROM Albums WHERE mbid = 'rg-bad-blood'").get() as { id: number }).id;
  const dutch = db.prepare(`
    INSERT INTO AlbumEditions (
      mbid, release_group_id, release_group_mbid, artist_mbid, title, track_count
    ) VALUES ('ed-dutch', ?, 'rg-bad-blood', 'artist-mbid', 'Bad Blood', 1)
    RETURNING id
  `).get(albumId) as { id: number };
  const deluxe = db.prepare(`
    INSERT INTO AlbumEditions (
      mbid, release_group_id, release_group_mbid, artist_mbid, title, track_count
    ) VALUES ('ed-x', ?, 'rg-bad-blood', 'artist-mbid', 'Bad Blood X', 1)
    RETURNING id
  `).get(albumId) as { id: number };
  db.prepare(`
    INSERT INTO LibraryEditions (
      library_id, edition_id, selection_mode, representative, curation_version
    ) VALUES (?, ?, 'manual', 1, 1)
  `).run(testLibraryId, dutch.id);

  const keep = insertFile({
    fileType: "track",
    slot: "stereo",
    rg: "rg-bad-blood",
    albumEditionId: dutch.id,
    releaseMbid: "ed-dutch",
  });
  const prune = insertFile({
    fileType: "track",
    slot: "stereo",
    rg: "rg-bad-blood",
    albumEditionId: deluxe.id,
    releaseMbid: "ed-x",
  });

  const ids = LibraryFilesService.selectUnmonitoredFileRows("artist-mbid").map((r) => r.id);
  assert.deepEqual(ids, [prune]);
  assert.equal(ids.includes(keep), false);
});

test("unmonitored-edition files are pruned even when they could fill a hole on the remaining edition", () => {
  seedArtist();
  seedLibraryGroup("rg-bad-blood", 1);
  const albumId = (db.prepare("SELECT id FROM Albums WHERE mbid = 'rg-bad-blood'").get() as { id: number }).id;
  const dutch = db.prepare(`
    INSERT INTO AlbumEditions (
      mbid, release_group_id, release_group_mbid, artist_mbid, title, track_count
    ) VALUES ('ed-dutch-hole', ?, 'rg-bad-blood', 'artist-mbid', 'Bad Blood', 1)
    RETURNING id
  `).get(albumId) as { id: number };
  const deluxe = db.prepare(`
    INSERT INTO AlbumEditions (
      mbid, release_group_id, release_group_mbid, artist_mbid, title, track_count
    ) VALUES ('ed-x-hole', ?, 'rg-bad-blood', 'artist-mbid', 'Bad Blood X', 1)
    RETURNING id
  `).get(albumId) as { id: number };
  const older = db.prepare(`
    INSERT INTO AlbumEditions (
      mbid, release_group_id, release_group_mbid, artist_mbid, title, track_count
    ) VALUES ('ed-2014-hole', ?, 'rg-bad-blood', 'artist-mbid', 'All This Bad Blood', 1)
    RETURNING id
  `).get(albumId) as { id: number };
  db.prepare(`
    INSERT INTO LibraryEditions (
      library_id, edition_id, selection_mode, representative, curation_version
    ) VALUES (?, ?, 'manual', 1, 1)
  `).run(testLibraryId, dutch.id);

  const recording = db.prepare(`
    INSERT INTO Recordings (mbid, title, artist_mbid, is_video)
    VALUES ('rec-oblivion', 'Oblivion', 'artist-mbid', 0)
    RETURNING id
  `).get() as { id: number };
  const bonusRecording = db.prepare(`
    INSERT INTO Recordings (mbid, title, artist_mbid, is_video)
    VALUES ('rec-bonus', 'Bonus Track', 'artist-mbid', 0)
    RETURNING id
  `).get() as { id: number };
  db.prepare(`
    INSERT INTO Tracks (
      mbid, album_edition_id, release_mbid, recording_id, recording_mbid,
      medium_position, position, title
    ) VALUES ('trk-dutch-oblivion', ?, 'ed-dutch-hole', ?, 'rec-oblivion', 1, 1, 'Oblivion')
  `).run(dutch.id, recording.id);
  db.prepare(`
    INSERT INTO Tracks (
      mbid, album_edition_id, release_mbid, recording_id, recording_mbid,
      medium_position, position, title
    ) VALUES ('trk-x-oblivion', ?, 'ed-x-hole', ?, 'rec-oblivion', 1, 1, 'Oblivion')
  `).run(deluxe.id, recording.id);
  db.prepare(`
    INSERT INTO Tracks (
      mbid, album_edition_id, release_mbid, recording_id, recording_mbid,
      medium_position, position, title
    ) VALUES ('trk-x-bonus', ?, 'ed-x-hole', ?, 'rec-bonus', 1, 2, 'Bonus Track')
  `).run(deluxe.id, bonusRecording.id);

  const keepFiller = insertFile({
    fileType: "track",
    slot: "stereo",
    rg: "rg-bad-blood",
    albumEditionId: older.id,
    releaseMbid: "ed-2014-hole",
    recordingId: recording.id,
    quality: "HIRES_LOSSLESS",
  });
  const pruneDuplicate = insertFile({
    fileType: "track",
    slot: "stereo",
    rg: "rg-bad-blood",
    albumEditionId: deluxe.id,
    releaseMbid: "ed-x-hole",
    recordingId: recording.id,
    quality: "LOSSLESS",
  });
  const pruneBonus = insertFile({
    fileType: "track",
    slot: "stereo",
    rg: "rg-bad-blood",
    albumEditionId: deluxe.id,
    releaseMbid: "ed-x-hole",
    recordingId: bonusRecording.id,
    quality: "LOSSLESS",
  });

  const ids = LibraryFilesService.selectUnmonitoredFileRows("artist-mbid").map((r) => r.id).sort((a, b) => a - b);
  assert.deepEqual(ids, [keepFiller, pruneDuplicate, pruneBonus].sort((a, b) => a - b));
});

test("unmonitored edition folders lose untracked extra media when cleanup is on, and the preview says so", async () => {
  seedArtist();
  seedLibraryGroup("rg-bad-blood", 1);
  const albumId = (db.prepare("SELECT id FROM Albums WHERE mbid = 'rg-bad-blood'").get() as { id: number }).id;
  const deluxe = db.prepare(`
    INSERT INTO AlbumEditions (
      mbid, release_group_id, release_group_mbid, artist_mbid, title, track_count
    ) VALUES ('ed-x-live', ?, 'rg-bad-blood', 'artist-mbid', 'Bad Blood X', 1)
    RETURNING id
  `).get(albumId) as { id: number };
  const leftover = db.prepare(`
    INSERT INTO AlbumEditions (
      mbid, release_group_id, release_group_mbid, artist_mbid, title, track_count
    ) VALUES ('ed-2014-live', ?, 'rg-bad-blood', 'artist-mbid', 'All This Bad Blood', 1)
    RETURNING id
  `).get(albumId) as { id: number };
  db.prepare(`
    INSERT INTO LibraryEditions (
      library_id, edition_id, selection_mode, representative, curation_version
    ) VALUES (?, ?, 'manual', 1, 1)
  `).run(testLibraryId, deluxe.id);

  const recording = db.prepare(`
    INSERT INTO Recordings (mbid, title, artist_mbid, is_video)
    VALUES ('rec-oblivion-live', 'Oblivion', 'artist-mbid', 0)
    RETURNING id
  `).get() as { id: number };
  db.prepare(`
    INSERT INTO Tracks (
      mbid, album_edition_id, release_mbid, recording_id, recording_mbid,
      medium_position, position, title
    ) VALUES ('trk-x-oblivion-live', ?, 'ed-x-live', ?, 'rec-oblivion-live', 1, 1, 'Oblivion')
  `).run(deluxe.id, recording.id);
  const coveredPath = path.join(tempDir, "Bad Blood X", "01 - Oblivion.flac");
  fs.mkdirSync(path.dirname(coveredPath), { recursive: true });
  fs.writeFileSync(coveredPath, "covered");
  db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, library_id, release_group_id, album_edition_id, recording_id,
      canonical_recording_mbid, library_slot, file_path, relative_path, library_root,
      filename, extension, file_type, quality
    ) VALUES (?, ?, ?, ?, ?, ?, 'stereo', ?, ?, ?, '01 - Oblivion.flac', 'flac', 'track', 'LOSSLESS')
  `).run(
    (db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = 'artist-mbid'").get() as { id: number }).id,
    testLibraryId,
    albumId,
    deluxe.id,
    recording.id,
    "rec-oblivion-live",
    coveredPath,
    path.relative(tempDir, coveredPath),
    tempDir,
  );

  const leftoverDir = path.join(tempDir, "All This Bad Blood (2014)");
  fs.mkdirSync(leftoverDir, { recursive: true });
  const holeFillPath = path.join(leftoverDir, "108 - Oblivion.flac");
  const extraPath = path.join(leftoverDir, "101 - Pompeii.flac");
  const extraMp3Path = path.join(leftoverDir, "108 - Oblivion.mp3");
  fs.writeFileSync(holeFillPath, "hole-fill");
  fs.writeFileSync(extraPath, "untracked-extra");
  fs.writeFileSync(extraMp3Path, "duplicate-extra");

  db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, library_id, release_group_id, album_edition_id, recording_id,
      canonical_release_group_mbid, canonical_release_mbid, canonical_recording_mbid,
      library_slot, file_path, relative_path, library_root, filename, extension, file_type, quality
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    (db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = 'artist-mbid'").get() as { id: number }).id,
    testLibraryId,
    albumId,
    leftover.id,
    recording.id,
    "rg-bad-blood",
    "ed-2014-live",
    "rec-oblivion-live",
    "stereo",
    holeFillPath,
    path.relative(tempDir, holeFillPath),
    tempDir,
    "108 - Oblivion.flac",
    "flac",
    "track",
    "LOSSLESS",
  );

  db.prepare(`
    INSERT INTO ExtraFiles (
      artist_id, track_file_id, relative_path, file_path, library_root,
      extension, file_type, library_slot
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    "artist-mbid",
    Number((db.prepare("SELECT id FROM TrackFiles WHERE file_path = ?").get(holeFillPath) as { id: number }).id),
    path.relative(tempDir, extraMp3Path),
    extraMp3Path,
    tempDir,
    "mp3",
    "duplicate",
    "stereo",
  );

  const preview = await settlement.previewUnmonitoredFiles();
  assert.deepEqual(preview.folders.map(({ path: folder, files }) => [folder, files]), [[leftoverDir, 3]]);
  assert.ok([holeFillPath, extraPath, extraMp3Path].every((file) => fs.existsSync(file)));

  const result = LibraryFilesService.pruneUnmonitoredFiles("artist-mbid");
  assert.equal(fs.existsSync(holeFillPath), false, "unmonitored-edition audio is removed with the folder");
  assert.equal(fs.existsSync(extraPath), false, "untracked extra in the unmonitored folder is removed");
  assert.equal(fs.existsSync(extraMp3Path), false, "duplicate ExtraFiles mp3 leaves with the unmonitored folder");
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS n FROM ExtraFiles").get() as { n: number }).n,
    0,
    "ExtraFiles rows for deleted duplicates must not linger",
  );
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS n FROM TrackFiles").get() as { n: number }).n,
    1,
    "the monitored edition's copy of the same recording stays",
  );
  assert.ok(result.deleted >= 1);
});

test("the preview counts what cleanup would delete, by folder, and deletes nothing", async () => {
  seedArtist();
  seedLibraryGroup("rg-keep", 1);
  seedLibraryGroup("rg-studio-old", 0);
  seedLibraryGroup("rg-hits", 0);
  db.prepare("UPDATE Albums SET secondary_types = ? WHERE mbid = 'rg-hits'").run(JSON.stringify(["compilation"]));
  const recording = db.prepare(`
    INSERT INTO Recordings (mbid, title, artist_mbid, is_video)
    VALUES ('rec-preview', 'Song', 'artist-mbid', 0)
    RETURNING id
  `).get() as { id: number };
  const keepAlbumId = (db.prepare("SELECT id FROM Albums WHERE mbid = 'rg-keep'").get() as { id: number }).id;
  const keepEdition = db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_mbid, title)
    VALUES ('ed-keep-preview', ?, 'rg-keep', 'artist-mbid', 'Keep')
    RETURNING id
  `).get(keepAlbumId) as { id: number };
  db.prepare(`
    INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, representative, curation_version)
    VALUES (?, ?, 'auto', 1, 1)
  `).run(testLibraryId, keepEdition.id);
  insertFile({
    fileType: "track", slot: "stereo", rg: "rg-keep", folder: "C:/lib/Keep",
    albumEditionId: keepEdition.id, recordingId: recording.id, rec: "rec-preview",
  });
  insertFile({
    fileType: "track", slot: "stereo", rg: "rg-studio-old", folder: "C:/lib/Studio",
    recordingId: recording.id, rec: "rec-preview",
  });
  insertFile({
    fileType: "track", slot: "stereo", rg: "rg-hits", folder: "C:/lib/Hits",
    recordingId: recording.id, rec: "rec-preview",
  });
  insertFile({
    fileType: "track", slot: "stereo", rg: "rg-hits", folder: "C:/lib/Hits",
    recordingId: recording.id, rec: "rec-preview",
  });
  const before = (db.prepare("SELECT COUNT(*) AS n FROM TrackFiles").get() as { n: number }).n;

  db.prepare("UPDATE TrackFiles SET file_size = 100").run();

  assert.deepEqual(await settlement.previewUnmonitoredFiles(), {
    files: 3, bytes: 300, movedFiles: 0, folderCount: 2,
    folders: [{ path: "C:/lib/Hits", files: 2, bytes: 200 }, { path: "C:/lib/Studio", files: 1, bytes: 100 }],
  });

  db.prepare("UPDATE TrackFiles SET missing_since = CURRENT_TIMESTAMP WHERE album_edition_id = ?").run(keepEdition.id);
  assert.equal((await settlement.previewUnmonitoredFiles()).files, 0, "a copy the last scan could not find covers nothing");
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM TrackFiles").get() as { n: number }).n, before);
});

test("import settlement waits for a competing writer instead of failing on SQLITE_BUSY", async () => {
  const { updateConfig } = await import("../config/config.js");
  const { default: Database } = await import("better-sqlite3");
  updateConfig("monitoring", { remove_unmonitored_files: true });
  seedArtist();
  seedLibraryGroup("rg-keep", 1);
  seedLibraryGroup("rg-old", 0);
  const recording = db.prepare(`
    INSERT INTO Recordings (mbid, title, artist_mbid, is_video)
    VALUES ('rec-settle', 'Song', 'artist-mbid', 0)
    RETURNING id
  `).get() as { id: number };
  const keepAlbumId = (db.prepare("SELECT id FROM Albums WHERE mbid = 'rg-keep'").get() as { id: number }).id;
  const keepEdition = db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_mbid, title)
    VALUES ('ed-keep-settle', ?, 'rg-keep', 'artist-mbid', 'Keep')
    RETURNING id
  `).get(keepAlbumId) as { id: number };
  db.prepare(`
    INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, representative, curation_version)
    VALUES (?, ?, 'auto', 1, 1)
  `).run(testLibraryId, keepEdition.id);
  const kept = insertFile({
    fileType: "track", slot: "stereo", rg: "rg-keep", folder: "C:/lib/Keep",
    albumEditionId: keepEdition.id, recordingId: recording.id, rec: "rec-settle",
  });
  insertFile({
    fileType: "track", slot: "stereo", rg: "rg-old", folder: "C:/lib/Old",
    recordingId: recording.id, rec: "rec-settle",
  });

  // Another connection (a worker) holds the shared writer with an open write transaction.
  const worker = new Database(process.env.DB_PATH!);
  let releaseWorker!: () => void;
  const workerHolds = new Promise<void>((resolve) => { releaseWorker = resolve; });
  let workerStarted!: () => void;
  const started = new Promise<void>((resolve) => { workerStarted = resolve; });
  const workerWrite = dbModule.withSqliteWriteGateAsyncForTests(async () => {
    worker.exec("BEGIN IMMEDIATE");
    workerStarted();
    await workerHolds;
    worker.exec("COMMIT");
  }, "test:competing-writer");
  try {
    await started;
    const settled = settlement.settleImportedRecordings([recording.id]);
    setTimeout(releaseWorker, 50);
    await settled;
    await workerWrite;
  } finally {
    releaseWorker();
    worker.close();
    updateConfig("monitoring", { remove_unmonitored_files: false });
  }

  assert.deepEqual(
    (db.prepare("SELECT id FROM TrackFiles").all() as Array<{ id: number }>).map((row) => row.id),
    [kept],
    "the unmonitored copy is settled once the writer is free",
  );
});

test("housekeeping leaves the files of an artist who is not followed alone", async () => {
  const { updateConfig } = await import("../config/config.js");
  updateConfig("monitoring", { remove_unmonitored_files: true });
  try {
    seedArtist();
    seedLibraryGroup("rg-chosen", 1);
    seedLibraryGroup("rg-owned", 0);
    const recording = db.prepare(`
      INSERT INTO Recordings (mbid, title, artist_mbid, is_video)
      VALUES ('rec-shared', 'Song', 'artist-mbid', 0) RETURNING id
    `).get() as { id: number };
    const chosen = db.prepare(`
      INSERT INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_mbid, title)
      SELECT 'ed-chosen', id, mbid, 'artist-mbid', 'Chosen' FROM Albums WHERE mbid = 'rg-chosen' RETURNING id
    `).get() as { id: number };
    db.prepare(`
      INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, representative, curation_version)
      VALUES (?, ?, 'auto', 1, 1)
    `).run(testLibraryId, chosen.id);
    insertFile({
      fileType: "track", slot: "stereo", rg: "rg-chosen", folder: "C:/lib/Chosen",
      albumEditionId: chosen.id, recordingId: recording.id, rec: "rec-shared",
    });
    const owned = insertFile({
      fileType: "track", slot: "stereo", rg: "rg-owned", folder: "C:/lib/Owned",
      recordingId: recording.id, rec: "rec-shared",
    });
    const files = () => db.prepare("SELECT id FROM TrackFiles WHERE id = ?").get(owned);

    db.prepare("UPDATE LibraryArtists SET policy = 'none'").run();
    await settlement.settleFollowedArtists();
    assert.ok(files());

    db.prepare("UPDATE LibraryArtists SET policy = 'all'").run();
    await settlement.settleFollowedArtists();
    assert.equal(files(), undefined, "a followed artist is still cleaned up");
  } finally {
    updateConfig("monitoring", { remove_unmonitored_files: false });
  }
});

test("a cover and lyrics leave an album folder that has no music any more", () => {
  seedArtist();
  const folder = path.join(tempDir, "Prune Artist", "Gone Album (2014)");
  const kept = path.join(tempDir, "Prune Artist", "Not Scanned Yet (2015)");
  for (const directory of [folder, kept]) {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, "cover.jpg"), "cover");
    db.prepare(`
      INSERT INTO MetadataFiles (artist_id, canonical_release_group_mbid, relative_path, file_path, library_root, extension, type, file_type)
      VALUES ('artist-mbid', 'rg-gone', ?, ?, ?, 'jpg', 'AlbumImage', 'cover')
    `).run(path.relative(tempDir, path.join(directory, "cover.jpg")), path.join(directory, "cover.jpg"), tempDir);
  }
  fs.writeFileSync(path.join(folder, "01 - Song.lrc"), "words");
  fs.writeFileSync(path.join(kept, "01 - Song.flac"), "music without a row");
  fs.writeFileSync(path.join(tempDir, "Prune Artist", "folder.jpg"), "artist");

  LibraryFilesService.pruneUnmonitoredFiles("artist-mbid");

  assert.equal(fs.existsSync(folder), false);
  assert.deepEqual(fs.readdirSync(kept).sort(), ["01 - Song.flac", "cover.jpg"]);
  assert.equal(fs.existsSync(path.join(tempDir, "Prune Artist", "folder.jpg")), true);
  assert.deepEqual(db.prepare("SELECT file_path FROM MetadataFiles").pluck().all(), [path.join(kept, "cover.jpg")]);
});
