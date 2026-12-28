import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import {
  closeActiveSchemaDb, openActiveSchemaDb, prepareActiveSchemaEnv, resetActiveSchemaRows, seedLibraryArtistMonitoring,
} from "../../test-support/active-schema-fixture.js";
import { seedArtistWithTidalEditions } from "../../test-support/tidal-editions-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("settlement");
const { db, dbModule } = await openActiveSchemaDb();
after(() => closeActiveSchemaDb(dbModule, tempDir));
const { readConfig, updateConfig, writeConfig } = await import("../config/config.js");
const { CurationService } = await import("../music/curation-service.js");
const { applyLibrarySettingsFromConfig } = await import("../music/library-settings-sync.js");
const { previewUnmonitoredFiles, settleArtistFiles } = await import("./unmonitored-file-settlement.js");
const { MusicBrainzReleaseGroupReadService } = await import("../metadata/musicbrainz-release-group-read-service.js");

const ARTIST = "0a000000-0000-4000-8000-000000000001";
const root = path.join(tempDir, "music");
const stereo = db.prepare("SELECT id FROM Libraries WHERE enabled = 1 AND name = 'Stereo'").pluck().get() as number;
const HIRES = { codec: "FLAC", bitDepth: 24, sampleRate: 192_000 };
const CD = { codec: "FLAC", bitDepth: 16, sampleRate: 44_100 };

// Making Movies: a 2008 (101) and a 2018 (102) edition of one album, that share their recording.
beforeEach(() => {
  resetActiveSchemaRows(db);
  db.prepare("DELETE FROM LibraryUserExclusions").run();
  db.prepare("DELETE FROM commands").run();
  fs.rmSync(root, { recursive: true, force: true });
  const config = readConfig();
  config.path.music_path = root;
  config.naming.artist_folder = "{artistName}";
  config.naming.album_track_path_single = "{albumTitle} {mbid-{releaseMbId}}/{trackNumber00} - {trackTitle}";
  writeConfig(config);
  updateConfig("monitoring", { remove_unmonitored_files: true });
  useQuality("max");

  seedArtistWithTidalEditions(db, ARTIST, [101, 102]);
  db.prepare("UPDATE AlbumEditions SET release_group_id = 1, release_group_mbid = 'group-1', title = 'Album 1' WHERE id = 102").run();
  db.prepare("DELETE FROM Albums WHERE id = 2").run();
  db.prepare("UPDATE Recordings SET length_ms = 400000, title = 'Skateaway'").run();
  db.prepare("UPDATE Tracks SET recording_id = 102, recording_mbid = 'recording-102', title = 'Skateaway'").run();
  db.prepare("UPDATE ProviderTrackMatches SET recording_id = 102").run();
  db.prepare("UPDATE AlbumEditions SET date = '2008-01-01' WHERE id = 101").run();
  db.prepare("UPDATE AlbumEditions SET date = '2018-01-01', country = 'GB' WHERE id = 102").run();
  seedLibraryArtistMonitoring(db, ARTIST);
});

const useQuality = (audioQuality: "max" | "high") => applyLibrarySettingsFromConfig(db, { audioQuality, includeSpatial: false });
const monitored = () => db.prepare("SELECT edition_id FROM LibraryEditions WHERE library_id = ?").pluck().all(stereo);
const quality = (edition: number, facts: typeof CD, name: string) => db.prepare(`
  UPDATE ProviderItemAudioVariants SET quality_class = ?, variant_key = ?, bit_depth = ?, sample_rate = ? WHERE provider_item_id = ?
`).run(name, name, facts.bitDepth, facts.sampleRate, 30_000 + edition);

function file(edition: number, facts: typeof CD, content: string, recordingId = 102): number {
  const relative = `Bastille/Album 1 {mbid-edition-${edition}}/01 - Skateaway.flac`;
  const filePath = path.join(root, relative);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  return Number(db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, library_id, release_group_id, album_edition_id, track_id, recording_id, provider_item_id,
      canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid,
      provider, provider_entity_type, provider_id, file_path, relative_path, library_root, filename, extension, file_type,
      codec, bit_depth, sample_rate
    ) VALUES (1, ?, 1, ?, ?, ?, ?, ?, 'group-1', ?, ?, ?, 'tidal', 'track', ?, ?, ?, ?, '01 - Skateaway.flac', 'flac', 'track', ?, ?, ?)
  `).run(
    stereo, edition, edition, recordingId, 30_000 + edition, ARTIST, `edition-${edition}`, `track-${edition}`, `recording-${recordingId}`,
    `track-${edition}`, filePath, relative, root, facts.codec, facts.bitDepth, facts.sampleRate,
  ).lastInsertRowid);
}

function onDisk(): Record<string, string> {
  const found: Record<string, string> = {};
  for (const entry of fs.existsSync(root) ? fs.readdirSync(root, { recursive: true, withFileTypes: true }) : []) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    found[path.relative(root, full).replaceAll("\\", "/")] = fs.readFileSync(full, "utf8");
  }
  return found;
}
const on = (edition: number, content: string, name = "01 - Skateaway.flac") =>
  ({ [`Bastille/Album 1 {mbid-edition-${edition}}/${name}`]: content });

test("with equal music, the edition offered in the better quality is monitored", async () => {
  db.prepare("UPDATE Tracks SET recording_id = 101, recording_mbid = 'recording-101' WHERE id = 101").run();
  db.prepare("UPDATE ProviderTrackMatches SET recording_id = 101 WHERE id = 50101").run();
  await CurationService.processAll(ARTIST);
  assert.deepEqual(monitored(), [102], "the GB edition wins while both are lossless");

  quality(101, HIRES, "hires-lossless");
  await CurationService.processAll(ARTIST);
  assert.deepEqual(monitored(), [101]);
});

test("curation removes the copy of an edition it replaced", async () => {
  file(101, CD, "2008");
  file(102, CD, "2018");
  await CurationService.processAll(ARTIST);
  assert.deepEqual(monitored(), [102]);
  assert.deepEqual(onDisk(), on(102, "2018"));
  assert.deepEqual(db.prepare("SELECT album_edition_id FROM TrackFiles").pluck().all(), [102]);
  const flags = (edition: number) => MusicBrainzReleaseGroupReadService.getEditionTracks("group-1", edition).map((track) => track.is_monitored);
  assert.deepEqual([flags(101), flags(102)], [[false], [true]]);
});

test("a better copy moves to the monitored edition instead of being deleted", async () => {
  const better = file(101, HIRES, "24 bit");
  file(102, CD, "16 bit");
  await CurationService.processAll(ARTIST);
  assert.deepEqual(monitored(), [102]);
  assert.deepEqual(onDisk(), on(102, "24 bit"));
  assert.deepEqual(db.prepare("SELECT id, album_edition_id, track_id, canonical_release_mbid FROM TrackFiles").all(),
    [{ id: better, album_edition_id: 102, track_id: 102, canonical_release_mbid: "edition-102" }]);
  assert.deepEqual(
    db.prepare("SELECT json_extract(payload, '$.ids') FROM commands WHERE name = 'RetagFiles'").pluck().all(), [JSON.stringify([better])],
  );
});

test("a library that is content with lossless keeps its copy", async () => {
  useQuality("high");
  file(101, HIRES, "24 bit");
  file(102, CD, "16 bit");
  await CurationService.processAll(ARTIST);
  assert.deepEqual(onDisk(), on(102, "16 bit"));
});

test("a track the monitored edition lacks is filled from the edition it replaced, lyrics included", async () => {
  const id = file(101, CD, "2008");
  const lyrics = path.join(root, "Bastille/Album 1 {mbid-edition-101}/01 - Skateaway.lrc");
  fs.writeFileSync(lyrics, "words");
  fs.writeFileSync(path.join(path.dirname(lyrics), "cover.jpg"), "cover of 2008");
  db.prepare(`
    INSERT INTO LyricFiles (artist_id, track_file_id, relative_path, file_path, library_root, extension,
      canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid)
    VALUES (?, ?, ?, ?, ?, 'lrc', ?, 'group-1', 'edition-101', 'track-101', 'recording-102')
  `).run(ARTIST, id, path.relative(root, lyrics), lyrics, root, ARTIST);
  await CurationService.processAll(ARTIST);
  assert.deepEqual(onDisk(), { ...on(102, "2008"), ...on(102, "words", "01 - Skateaway.lrc") });
  assert.equal(fs.existsSync(path.dirname(lyrics)), false, "the old folder is gone");
});

test("a shorter recording that was filled from the same provider track is the same music", async () => {
  db.prepare("UPDATE Recordings SET length_ms = 378800 WHERE id = 101").run();
  db.prepare("UPDATE Tracks SET recording_id = 101, recording_mbid = 'recording-101' WHERE id = 101").run();
  db.prepare("UPDATE ProviderItems SET duration_ms = 397533 WHERE id = 30102").run();
  db.prepare("UPDATE ProviderEditionMembers SET member_item_id = 30102 WHERE id = 40101").run();
  db.prepare("UPDATE ProviderTrackMatches SET recording_id = 101, provider_track_item_id = 30102 WHERE id = 50101").run();
  const short = file(101, CD, "2008", 101);
  db.prepare("UPDATE TrackFiles SET provider_item_id = 30102 WHERE id = ?").run(short);
  file(102, CD, "2018");
  await CurationService.processAll(ARTIST);
  assert.deepEqual(monitored(), [102]);
  assert.deepEqual(onDisk(), on(102, "2018"));
});

test("the copy of a track that has another length on the edition it replaced goes too", async () => {
  db.prepare("UPDATE Recordings SET length_ms = 330000 WHERE id = 101").run();
  db.prepare("UPDATE Tracks SET recording_id = 101, recording_mbid = 'recording-101' WHERE id = 101").run();
  db.prepare("UPDATE ProviderTrackMatches SET recording_id = 101 WHERE id = 50101").run();
  file(101, CD, "2008", 101);
  file(102, CD, "2018");
  await CurationService.processAll(ARTIST);
  assert.deepEqual(monitored(), [102]);
  assert.deepEqual(onDisk(), on(102, "2018"));
});

test("a missing track is filled by the provider track it was matched to, whatever length the catalogue lists", async () => {
  db.prepare("UPDATE Recordings SET length_ms = 378800 WHERE id = 102").run();
  db.prepare("UPDATE Tracks SET recording_id = 101, recording_mbid = 'recording-101' WHERE id = 101").run();
  db.prepare("UPDATE ProviderItems SET duration_ms = 397533 WHERE id = 30102").run();
  db.prepare("UPDATE ProviderEditionMembers SET member_item_id = 30102 WHERE id = 40101").run();
  db.prepare("UPDATE ProviderTrackMatches SET recording_id = 101, provider_track_item_id = 30102 WHERE id = 50101").run();
  const long = file(101, CD, "2008", 101);
  db.prepare("UPDATE TrackFiles SET provider_item_id = 30102 WHERE id = ?").run(long);
  await CurationService.processAll(ARTIST);
  assert.deepEqual(monitored(), [102]);
  assert.deepEqual(onDisk(), on(102, "2008"));
});

test("a better copy improves its own album and the copy it replaces fills another one", async () => {
  db.prepare("INSERT INTO Albums (id, mbid, title, artist_mbid, artist_metadata_id) VALUES (9, 'group-9', 'Best Of', ?, 1)").run(ARTIST);
  db.prepare(`INSERT INTO AlbumEditions (id, mbid, release_group_id, release_group_mbid, artist_mbid, title)
    VALUES (109, 'edition-109', 9, 'group-9', ?, 'Best Of')`).run(ARTIST);
  db.prepare(`INSERT INTO Tracks (id, mbid, album_edition_id, release_mbid, recording_id, recording_mbid, medium_position, position, title)
    VALUES (109, 'track-109', 109, 'edition-109', 102, 'recording-102', 1, 1, 'Skateaway')`).run();
  for (const [edition, album] of [[102, 1], [109, 9]]) {
    db.prepare("INSERT OR IGNORE INTO LibraryAlbums (library_id, release_group_id, selection_mode) VALUES (?, ?, 'auto')").run(stereo, album);
    db.prepare("INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, representative, curation_version) VALUES (?, ?, 'auto', 1, 1)").run(stereo, edition);
  }
  file(101, HIRES, "24 bit");
  file(102, CD, "16 bit");
  const { files, movedFiles } = await previewUnmonitoredFiles();
  assert.deepEqual({ files, movedFiles }, { files: 0, movedFiles: 2 });
  await settleArtistFiles(ARTIST);
  assert.deepEqual(onDisk(), { ...on(102, "24 bit"), "Bastille/Best Of {mbid-edition-109}/01 - Skateaway.flac": "16 bit" });
});

test("a better copy listed as another recording still takes the place of the lesser one", async () => {
  db.prepare("UPDATE Recordings SET length_ms = 378800 WHERE id = 101").run();
  db.prepare("UPDATE Tracks SET recording_id = 101, recording_mbid = 'recording-101' WHERE id = 101").run();
  db.prepare("UPDATE ProviderItems SET duration_ms = 397533 WHERE id = 30102").run();
  db.prepare("UPDATE ProviderEditionMembers SET member_item_id = 30102 WHERE id = 40101").run();
  db.prepare("UPDATE ProviderTrackMatches SET recording_id = 101, provider_track_item_id = 30102 WHERE id = 50101").run();
  const better = file(101, HIRES, "24 bit", 101);
  db.prepare("UPDATE TrackFiles SET provider_item_id = 30102 WHERE id = ?").run(better);
  const own = file(102, CD, "16 bit");
  db.prepare("UPDATE TrackFiles SET provider_item_id = NULL WHERE id = ?").run(own);
  await CurationService.processAll(ARTIST);
  assert.deepEqual(monitored(), [102]);
  assert.deepEqual(onDisk(), on(102, "24 bit"));
});

test("a better copy without a known track is kept", async () => {
  const better = file(101, HIRES, "24 bit");
  db.prepare("UPDATE TrackFiles SET track_id = NULL, canonical_track_mbid = NULL WHERE id = ?").run(better);
  file(102, CD, "16 bit");
  await CurationService.processAll(ARTIST);
  assert.deepEqual(onDisk(), { ...on(101, "24 bit"), ...on(102, "16 bit") });
});

test("music on no monitored edition stays, and so does everything while the setting is off", async () => {
  file(101, CD, "other song", 101);
  db.prepare("UPDATE Recordings SET title = 'Hand in Hand' WHERE id = 101").run();
  file(102, CD, "2018");
  await CurationService.processAll(ARTIST);
  assert.deepEqual(onDisk(), { ...on(101, "other song"), ...on(102, "2018") });

  db.prepare("UPDATE TrackFiles SET recording_id = 102, canonical_recording_mbid = 'recording-102'").run();
  updateConfig("monitoring", { remove_unmonitored_files: false });
  await CurationService.processAll(ARTIST);
  assert.equal(Object.keys(onDisk()).length, 2);
});

test("files of an album the user removed do not move to another edition", async () => {
  file(101, HIRES, "2008");
  await CurationService.processAll(ARTIST);
  assert.deepEqual(onDisk(), on(102, "2008"));

  resetFiles();
  file(101, HIRES, "2008");
  file(102, CD, "2018");
  db.prepare("INSERT INTO LibraryUserExclusions (library_id, release_group_id, edition_id) VALUES (?, 1, 101)").run(stereo);
  await settleArtistFiles(ARTIST);
  assert.deepEqual(onDisk(), on(102, "2018"));
});

test("settleArtistFiles never holds the SQLite write gate during filesystem deletions and preserves recycle/history/leftover semantics", async (t) => {
  const { writeGateIsHeld } = await import("../commands/disk-admission.js");
  const { HISTORY_EVENT_TYPES } = await import("../commands/history-events.js");
  const { sqliteWriteMutexDiagnostics } = await import("../../database/sqlite-write-mutex.js");

  db.prepare("DELETE FROM history_events").run();
  updateConfig("monitoring", { remove_unmonitored_files: true, recycle_bin_days: 7 });

  // Seed 30 tracks on both editions (101 unmonitored, 102 monitored) so settlement deletes > 25 files in chunks
  // plus linked lyrics and an untracked cover.jpg leftover in edition 101's folder.
  db.prepare("INSERT OR IGNORE INTO LibraryAlbums (library_id, release_group_id, selection_mode) VALUES (?, 1, 'auto')").run(stereo);
  db.prepare("INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, representative, curation_version) VALUES (?, 102, 'auto', 1, 1)").run(stereo);

  const trackCount = 30;
  for (let i = 2; i <= trackCount; i += 1) {
    const recId = 200 + i;
    db.prepare("INSERT INTO Recordings (id, mbid, title, artist_mbid, length_ms, is_video) VALUES (?, ?, ?, ?, 240000, 0)")
      .run(recId, `recording-${recId}`, `Song ${i}`, ARTIST);
    for (const edition of [101, 102]) {
      const trackId = edition * 100 + i;
      db.prepare(`
        INSERT INTO Tracks (id, mbid, album_edition_id, release_mbid, recording_id, recording_mbid, medium_position, position, title)
        VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
      `).run(trackId, `track-${trackId}`, edition, `edition-${edition}`, recId, `recording-${recId}`, i, `Song ${i}`);
    }
  }

  const insertTrackFile = (edition: number, index: number, recordingId: number, trackId: number, content: string): number => {
    const name = `${String(index).padStart(2, "0")} - Song ${index}.flac`;
    const relative = `Bastille/Album 1 {mbid-edition-${edition}}/${name}`;
    const filePath = path.join(root, relative);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
    return Number(db.prepare(`
      INSERT INTO TrackFiles (
        artist_metadata_id, library_id, release_group_id, album_edition_id, track_id, recording_id,
        canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid,
        file_path, relative_path, library_root, filename, extension, file_type, codec, bit_depth, sample_rate
      ) VALUES (1, ?, 1, ?, ?, ?, ?, 'group-1', ?, ?, ?, ?, ?, ?, ?, 'flac', 'track', 'FLAC', 16, 44100)
    `).run(
      stereo, edition, trackId, recordingId, ARTIST, `edition-${edition}`, `track-${trackId}`, `recording-${recordingId}`,
      filePath, relative, root, name,
    ).lastInsertRowid);
  };

  // Track 1 uses existing seeded track/recording ids (101/102, recording 102).
  const firstUnmonId = file(101, CD, "unmon-1");
  file(102, CD, "mon-1");
  for (let i = 2; i <= trackCount; i += 1) {
    insertTrackFile(101, i, 200 + i, 101 * 100 + i, `unmon-${i}`);
    insertTrackFile(102, i, 200 + i, 102 * 100 + i, `mon-${i}`);
  }

  // Add linked lyrics and an untracked cover.jpg in unmonitored edition 101's folder.
  const unmonDir = path.join(root, "Bastille/Album 1 {mbid-edition-101}");
  const lrcPath = path.join(unmonDir, "01 - Skateaway.lrc");
  const coverPath = path.join(unmonDir, "cover.jpg");
  fs.writeFileSync(lrcPath, "lyrics-101");
  fs.writeFileSync(coverPath, "cover-101");
  db.prepare(`
    INSERT INTO LyricFiles (artist_id, track_file_id, relative_path, file_path, library_root, extension,
      canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid)
    VALUES (?, ?, ?, ?, ?, 'lrc', ?, 'group-1', 'edition-101', 'track-101', 'recording-102')
  `).run(ARTIST, firstUnmonId, path.relative(root, lrcPath), lrcPath, root, ARTIST);

  const fsOpsUnderWriteGate: string[] = [];
  const fsOpsTotal = { rename: 0, rm: 0, unlink: 0, rmdir: 0 };
  const wrapFs = <K extends "renameSync" | "rmSync" | "unlinkSync" | "rmdirSync">(
    method: K,
    counterKey: keyof typeof fsOpsTotal,
  ) => {
    const orig = fs[method].bind(fs) as (...args: any[]) => any;
    t.mock.method(fs, method, (...args: any[]) => {
      fsOpsTotal[counterKey] += 1;
      if (writeGateIsHeld()) {
        fsOpsUnderWriteGate.push(`${method}(${String(args[0])})`);
      }
      return orig(...args);
    });
  };
  wrapFs("renameSync", "rename");
  wrapFs("rmSync", "rm");
  wrapFs("unlinkSync", "unlink");
  wrapFs("rmdirSync", "rmdir");

  const beforeDeleteGrants = sqliteWriteMutexDiagnostics().byLabel.find((entry) => entry.label === "unmonitored-files:delete")?.grants ?? 0;
  const result = await settleArtistFiles(ARTIST);
  const afterDeleteGrants = sqliteWriteMutexDiagnostics().byLabel.find((entry) => entry.label === "unmonitored-files:delete")?.grants ?? 0;

  assert.deepEqual(
    fsOpsUnderWriteGate,
    [],
    `filesystem deletion/recycle must never run while holding the SQLite write gate; observed: ${fsOpsUnderWriteGate.slice(0, 5).join(", ")}`,
  );
  assert.ok(afterDeleteGrants - beforeDeleteGrants >= 3, "30 deletes + extras + leftovers must commit in multiple bounded write-gate chunks");
  assert.ok(fsOpsTotal.rename >= trackCount + 2, "expected files + lyrics + cover to be recycled via renameSync");
  assert.equal(result.errors, 0);
  assert.equal(result.deleted, trackCount + 2, "30 tracks + 1 linked lyric + 1 leftover cover");
  assert.equal(fs.existsSync(unmonDir), false, "unmonitored edition folder should be removed after cleanup");

  // Recycled files exist in the recycle bin.
  const recycleDir = path.join(root, ".discogenius-recycle");
  assert.equal(fs.existsSync(recycleDir), true, "recycled files must be moved to the recycle bin");

  // Remaining TrackFiles belong only to monitored edition 102.
  const remainingEditions = db.prepare("SELECT DISTINCT album_edition_id FROM TrackFiles").pluck().all();
  assert.deepEqual(remainingEditions, [102]);
  assert.equal(db.prepare("SELECT COUNT(*) FROM TrackFiles").pluck().get(), trackCount);
  assert.equal(db.prepare("SELECT COUNT(*) FROM LyricFiles").pluck().get(), 0);

  // History recorded TrackFileDeleted for every deleted TrackFile.
  const historyDeletes = db.prepare("SELECT COUNT(*) FROM history_events WHERE event_type = ?").pluck().get(HISTORY_EVENT_TYPES.TrackFileDeleted);
  assert.equal(historyDeletes, trackCount);
});

test("settleArtistFiles chunks move assignments into bounded <= 25 transactions without holding write gate during renames", async (t) => {
  const { writeGateIsHeld } = await import("../commands/disk-admission.js");

  updateConfig("monitoring", { remove_unmonitored_files: true, recycle_bin_days: 0 });
  db.prepare("INSERT OR IGNORE INTO LibraryAlbums (library_id, release_group_id, selection_mode) VALUES (?, 1, 'auto')").run(stereo);
  db.prepare("INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, representative, curation_version) VALUES (?, 102, 'auto', 1, 1)").run(stereo);

  // Seed 28 tracks on both editions; put files only on unmonitored edition 101 so all 28 move to monitored edition 102.
  const moveCount = 28;
  for (let i = 2; i <= moveCount; i += 1) {
    const recId = 300 + i;
    db.prepare("INSERT INTO Recordings (id, mbid, title, artist_mbid, length_ms, is_video) VALUES (?, ?, ?, ?, 240000, 0)")
      .run(recId, `recording-${recId}`, `Move Song ${i}`, ARTIST);
    for (const edition of [101, 102]) {
      const trackId = edition * 1000 + i;
      db.prepare(`
        INSERT INTO Tracks (id, mbid, album_edition_id, release_mbid, recording_id, recording_mbid, medium_position, position, title)
        VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
      `).run(trackId, `track-${trackId}`, edition, `edition-${edition}`, recId, `recording-${recId}`, i, `Move Song ${i}`);
    }
  }

  file(101, CD, "move-1");
  for (let i = 2; i <= moveCount; i += 1) {
    const name = `${String(i).padStart(2, "0")} - Move Song ${i}.flac`;
    const relative = `Bastille/Album 1 {mbid-edition-101}/${name}`;
    const filePath = path.join(root, relative);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `move-${i}`);
    const trackId = 101 * 1000 + i;
    const recId = 300 + i;
    db.prepare(`
      INSERT INTO TrackFiles (
        artist_metadata_id, library_id, release_group_id, album_edition_id, track_id, recording_id,
        canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid,
        file_path, relative_path, library_root, filename, extension, file_type, codec, bit_depth, sample_rate
      ) VALUES (1, ?, 1, 101, ?, ?, ?, 'group-1', 'edition-101', ?, ?, ?, ?, ?, ?, 'flac', 'track', 'FLAC', 16, 44100)
    `).run(stereo, trackId, recId, ARTIST, `track-${trackId}`, `recording-${recId}`, filePath, relative, root, name);
  }

  // Track how many times `unmonitored-files:move` enters the write gate via sqliteWriteMutexDiagnostics.
  const { sqliteWriteMutexDiagnostics } = await import("../../database/sqlite-write-mutex.js");
  const beforeMoveCount = sqliteWriteMutexDiagnostics().byLabel.find((entry) => entry.label === "unmonitored-files:move")?.grants ?? 0;

  const fsUnderGate: string[] = [];
  const origRename = fs.renameSync.bind(fs);
  t.mock.method(fs, "renameSync", (...args: Parameters<typeof fs.renameSync>) => {
    if (writeGateIsHeld()) fsUnderGate.push(String(args[0]));
    return origRename(...args);
  });

  const result = await settleArtistFiles(ARTIST);
  const afterMoveCount = sqliteWriteMutexDiagnostics().byLabel.find((entry) => entry.label === "unmonitored-files:move")?.grants ?? 0;

  assert.deepEqual(fsUnderGate, [], "no renameSync may run while holding the SQLite write gate");
  assert.equal(result.moved, moveCount);
  assert.equal(result.errors, 0);
  assert.equal(afterMoveCount - beforeMoveCount, 2, "28 moves must be chunked into 2 write-gate transactions (25 + 3)");
  assert.equal(db.prepare("SELECT COUNT(*) FROM TrackFiles WHERE album_edition_id = 102").pluck().get(), moveCount);
});

test("repeated settlements coalesce moved-file RetagFiles jobs into a single queued batch", async () => {
  const firstMove = file(101, HIRES, "24 bit");
  file(102, CD, "16 bit");
  await CurationService.processAll(ARTIST);

  // Add a second album whose unmonitored edition also moves a better copy.
  db.prepare("INSERT INTO Albums (id, mbid, title, artist_mbid, artist_metadata_id) VALUES (20, 'group-20', 'Album 20', ?, 1)").run(ARTIST);
  for (const [editionId, date, country] of [[201, "2009-01-01", null], [202, "2019-01-01", "GB"]] as const) {
    db.prepare("INSERT INTO AlbumEditions (id, mbid, release_group_id, release_group_mbid, artist_mbid, title, date, country) VALUES (?, ?, 20, 'group-20', ?, 'Album 20', ?, ?)")
      .run(editionId, `edition-${editionId}`, ARTIST, date, country);
    db.prepare("INSERT INTO Tracks (id, mbid, album_edition_id, release_mbid, recording_id, recording_mbid, medium_position, position, title) VALUES (?, ?, ?, ?, 102, 'recording-102', 1, 1, 'Skateaway')")
      .run(editionId, `track-${editionId}`, editionId, `edition-${editionId}`);
  }
  db.prepare("INSERT INTO LibraryAlbums (library_id, release_group_id, selection_mode, curation_version) VALUES (?, 20, 'auto', 1)").run(stereo);
  db.prepare("INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, representative, curation_version) VALUES (?, 202, 'auto', 1, 1)").run(stereo);
  const insertAlbum20File = (edition: number, facts: typeof CD, content: string): number => {
    const relative = `Bastille/Album 20 {mbid-edition-${edition}}/01 - Skateaway.flac`;
    const filePath = path.join(root, relative);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
    return Number(db.prepare(`
      INSERT INTO TrackFiles (
        artist_metadata_id, library_id, release_group_id, album_edition_id, track_id, recording_id,
        canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid,
        file_path, relative_path, library_root, filename, extension, file_type, codec, bit_depth, sample_rate
      ) VALUES (1, ?, 20, ?, ?, 102, ?, 'group-20', ?, ?, 'recording-102', ?, ?, ?, '01 - Skateaway.flac', 'flac', 'track', ?, ?, ?)
    `).run(stereo, edition, edition, ARTIST, `edition-${edition}`, `track-${edition}`, filePath, relative, root, facts.codec, facts.bitDepth, facts.sampleRate).lastInsertRowid);
  };
  const secondMove = insertAlbum20File(201, HIRES, "24 bit 20");
  insertAlbum20File(202, CD, "16 bit 20");
  await settleArtistFiles(ARTIST);

  const rows = db.prepare("SELECT payload FROM commands WHERE name = 'RetagFiles' AND status = 'queued'").all() as Array<{ payload: string }>;
  assert.equal(rows.length, 1, "two settlement passes must coalesce into one queued RetagFiles command");
  assert.deepEqual(JSON.parse(rows[0].payload).ids, [firstMove, secondMove]);
});

function resetFiles() {
  db.prepare("DELETE FROM TrackFiles").run();
  fs.rmSync(root, { recursive: true, force: true });
}
