import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { after, before, beforeEach, test } from "node:test";
import {
  seedAcceptedProviderTrackMatch,
  seedAcceptedProviderVideoMatch,
} from "../../test-support/normalized-provider-fixtures.js";
import { seedTestLibrary } from "../../test-support/library-fixtures.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-rename-track-file-service-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let configModule: typeof import("../config/config.js");
let libraryFilesModule: typeof import("./library-files.js");
let renameTrackFileServiceModule: typeof import("./rename-track-file-service.js");
let managedArtistsModule: typeof import("../music/managed-artists.js");

function assertRetiredProviderCatalogTablesAbsent() {
  const rows = dbModule.db.prepare(`
    SELECT name
    FROM sqlite_master
    WHERE type = 'table'
      AND name IN ('ProviderAlbums', 'ProviderMedia', 'ProviderAlbumArtists', 'ProviderMediaArtists')
  `).all() as Array<{ name: string }>;
  assert.deepEqual(rows, []);
}

function writeTestConfig() {
  const config = configModule.readConfig();
  config.path.music_path = path.join(tempDir, "library", "music");
  config.path.spatial_path = path.join(tempDir, "library", "spatial");
  config.path.video_path = path.join(tempDir, "library", "videos");
  config.naming.artist_folder = "{artistName}";
  config.naming.album_track_path_single = "{albumTitle}/{trackNumber00} - {trackTitle}";
  config.naming.album_track_path_multi = "{albumTitle}/Disc {volumeNumber0}/{trackNumber00} - {trackTitle}";
  config.naming.video_file = "{artistName} - {videoTitle}";
  configModule.writeConfig(config);
}

function seedTrackedFile() {
  const musicRoot = configModule.Config.getMusicPath();
  const sourceDir = path.join(musicRoot, "Artist One", "Imports");
  const sourcePath = path.join(sourceDir, "track-one.flac");
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.writeFileSync(sourcePath, "test-audio");

  dbModule.db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, ?, ?)").run("artist-one-mbid", "Artist One");
  managedArtistsModule.addArtistToLibraries(1, { path: "Artist One" });

  // Canonical graph + provider availability.
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title, primary_type, first_release_date) VALUES (?, ?, ?, ?, ?)")
    .run("rg-one", "artist-one-mbid", "Album One", "Album", "2024-01-01");
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, media_count, track_count, date)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run("rel-one", "rg-one", "artist-one-mbid", "Album One", 1, 1, "2024-01-01");
  dbModule.db.prepare("INSERT INTO Recordings (mbid, title, artist_mbid, length_ms) VALUES (?, ?, ?, ?)")
    .run("rec-one", "Track One", "artist-one-mbid", 180000);
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, number, title)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run("trk-one", "rel-one", "rec-one", 1, 1, "1", "Track One");
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'release', '10', 'Album One')
  `).run();
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'track', '100', 'Track One')
  `).run();
  seedAcceptedProviderTrackMatch(dbModule.db, {
    provider: "tidal",
    providerEditionId: "10",
    providerTrackId: "100",
    releaseMbid: "rel-one",
    trackMbid: "trk-one",
  });

  libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "1",
    albumId: "10",
    mediaId: "100",
    filePath: sourcePath,
    libraryRoot: musicRoot,
    fileType: "track",
  });

  return {
    musicRoot,
    sourceDir,
    sourcePath,
    expectedPath: path.join(musicRoot, "Artist One", "Album One", "01 - Track One.flac"),
  };
}

function seedCanonicalGraph(options: { albumTitle?: string; trackTitle?: string } = {}) {
  const albumTitle = options.albumTitle || "Canonical Album";
  const trackTitle = options.trackTitle || "Canonical Song";

  dbModule.db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, ?, ?)").run("artist-one-mbid", "Artist One");
  managedArtistsModule.addArtistToLibraries(1, { path: "Artist One" });

dbModule.db.prepare(`
    INSERT INTO Albums (foreign_album_id, mbid, artist_mbid, title, primary_type, first_release_date)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("release-group-mbid-1", "release-group-mbid-1", "artist-one-mbid", albumTitle, "Album", "2024-03-01");

  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (foreign_release_id, mbid, release_group_mbid, artist_mbid, title, status, country, date, media_count, track_count)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run("release-mbid-1", "release-mbid-1", "release-group-mbid-1", "artist-one-mbid", albumTitle, "Official", "[\"[Worldwide]\"]", "2024-03-01", 1, 1);

  dbModule.db.prepare(`
    INSERT INTO Recordings (foreign_recording_id, mbid, artist_mbid, title)
    VALUES (?, ?, ?, ?)
  `).run("recording-mbid-1", "recording-mbid-1", "artist-one-mbid", trackTitle);

  dbModule.db.prepare(`
    INSERT INTO Tracks (foreign_track_id, mbid, release_mbid, recording_mbid, medium_position, position, number, title)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run("track-mbid-1", "track-mbid-1", "release-mbid-1", "recording-mbid-1", 1, 1, "1", trackTitle);
}

function upsertCanonicalAudioFile(input: {
  filePath: string;
  libraryRoot: string;
  librarySlot: "stereo" | "spatial";
  quality?: string | null;
  albumId?: string | null;
  mediaId?: string | null;
  providerId?: string | null;
}) {
  return libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "1",
    albumId: input.albumId || null,
    mediaId: input.mediaId || null,
    filePath: input.filePath,
    libraryRoot: input.libraryRoot,
    fileType: "track",
    quality: input.quality || "LOSSLESS",
    librarySlot: input.librarySlot,
    canonicalArtistMbid: "artist-one-mbid",
    canonicalReleaseGroupMbid: "release-group-mbid-1",
    canonicalReleaseMbid: "release-mbid-1",
    canonicalTrackMbid: "track-mbid-1",
    canonicalRecordingMbid: "recording-mbid-1",
    provider: input.providerId ? "tidal" : null,
    providerEntityType: input.providerId ? "track" : null,
    providerId: input.providerId || null,
  });
}

before(async () => {
  fs.mkdirSync(path.join(tempDir, "library", "music"), { recursive: true });
  fs.mkdirSync(path.join(tempDir, "library", "spatial"), { recursive: true });
  fs.mkdirSync(path.join(tempDir, "library", "videos"), { recursive: true });

  dbModule = await import("../../database.js");
  dbModule.initDatabase();

  configModule = await import("../config/config.js");
  libraryFilesModule = await import("./library-files.js");
  renameTrackFileServiceModule = await import("./rename-track-file-service.js");
  managedArtistsModule = await import("../music/managed-artists.js");

  writeTestConfig();
});

beforeEach(() => {
  const { db } = dbModule;
  db.prepare("DELETE FROM history_events").run();
  db.prepare("DELETE FROM MetadataFiles").run();
  db.prepare("DELETE FROM LyricFiles").run();
  db.prepare("DELETE FROM ExtraFiles").run();
  db.prepare("DELETE FROM TrackFiles").run();
  db.prepare("DELETE FROM RecordingRelations").run();
  db.prepare("DELETE FROM ProviderItems").run();
  db.prepare("DELETE FROM Tracks").run();
  db.prepare("DELETE FROM Recordings").run();
  db.prepare("DELETE FROM AlbumEditions").run();
  db.prepare("DELETE FROM Albums").run();
  db.prepare("DELETE FROM LibraryArtists").run();
  db.prepare("DELETE FROM ArtistMetadata").run();
  db.prepare("DELETE FROM Libraries").run();

  fs.rmSync(path.join(tempDir, "library"), { recursive: true, force: true });
  fs.mkdirSync(path.join(tempDir, "library", "music"), { recursive: true });
  fs.mkdirSync(path.join(tempDir, "library", "spatial"), { recursive: true });
  fs.mkdirSync(path.join(tempDir, "library", "videos"), { recursive: true });

  writeTestConfig();
  seedTestLibrary(db, { name: "Rename Stereo", rootPath: configModule.Config.getMusicPath() });
  seedTestLibrary(db, { name: "Rename Spatial", rootPath: configModule.Config.getSpatialPath() });
  seedTestLibrary(db, { name: "Rename Video", rootPath: configModule.Config.getVideoPath() });
});

after(() => {
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("RenameTrackFileService owns preview and apply flow for tracked renames", async () => {
  const seeded = seedTrackedFile();

  const statusBefore = renameTrackFileServiceModule.RenameTrackFileService.getRenameStatus({ artistId: "1" }, 10);
  assert.equal(statusBefore.renameNeeded, 1);
  assert.equal(statusBefore.conflicts, 0);
  assert.equal(statusBefore.missing, 0);

  const result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameArtist({ artistId: "1" });

  assert.equal(result.renamed, 1);
  assert.equal(result.conflicts, 0);
  assert.equal(result.missing, 0);
  assert.equal(result.cleanedDirectories, 1);
  assert.equal(fs.existsSync(seeded.sourcePath), false);
  assert.equal(fs.existsSync(seeded.expectedPath), true);
  assert.equal(fs.existsSync(seeded.sourceDir), false);

  const trackedFile = dbModule.db.prepare(`
    SELECT file_path as filePath, relative_path as relativePath, expected_path as expectedPath, needs_rename as needsRename
    FROM TrackFiles
    WHERE provider_id = ?
  `).get("100") as { filePath: string; relativePath: string; expectedPath: string; needsRename: number };

  assert.equal(path.resolve(trackedFile.filePath), path.resolve(seeded.expectedPath));
  assert.equal(trackedFile.relativePath, path.join("Artist One", "Album One", "01 - Track One.flac"));
  assert.equal(path.resolve(trackedFile.expectedPath), path.resolve(seeded.expectedPath));
  assert.equal(trackedFile.needsRename, 0);
});

test("case-only path renames the directory entry instead of conflicting", async () => {
  const seeded = seedTrackedFile();
  const wrongPath = path.join(seeded.musicRoot, "Artist One", "album one", "01 - track one.flac");
  fs.mkdirSync(path.dirname(wrongPath), { recursive: true });
  fs.renameSync(seeded.sourcePath, wrongPath);
  dbModule.db.prepare(`
    UPDATE TrackFiles
    SET file_path = ?, relative_path = ?, needs_rename = 1
    WHERE provider_id = '100'
  `).run(wrongPath, path.join("Artist One", "album one", "01 - track one.flac"));

  const tracked = dbModule.db.prepare("SELECT id FROM TrackFiles WHERE provider_id = '100'").get() as { id: number };
  const result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameFiles([tracked.id]);

  assert.equal(result.conflicts, 0);
  assert.equal(result.errors.length, 0);
  assert.equal(result.renamed, 1);
  assert.equal(fs.existsSync(seeded.expectedPath), true);
  assert.ok(fs.readdirSync(path.join(seeded.musicRoot, "Artist One")).includes("Album One"));
  assert.ok(fs.readdirSync(path.dirname(seeded.expectedPath)).includes("01 - Track One.flac"));
});

test("rename work ids leave an already-correct file out of the command plan", () => {
  const seeded = seedTrackedFile();
  const service = renameTrackFileServiceModule.RenameTrackFileService;
  assert.equal(service.getRenameWorkIds({ artistId: "1" }).length, 1);

  fs.mkdirSync(path.dirname(seeded.expectedPath), { recursive: true });
  fs.renameSync(seeded.sourcePath, seeded.expectedPath);
  dbModule.db.prepare(`
    UPDATE TrackFiles
    SET file_path = ?, relative_path = ?, needs_rename = 1
    WHERE provider_id = '100'
  `).run(seeded.expectedPath, path.join("Artist One", "Album One", "01 - Track One.flac"));

  assert.deepEqual(service.getRenameWorkIds({ artistId: "1" }), []);
});

test("id-only renames avoid library-wide post-processing", async () => {
  const seeded = seedTrackedFile();
  const unrelatedEmptyDir = path.join(configModule.Config.getVideoPath(), "Unrelated Artist", "Empty Album");
  fs.mkdirSync(unrelatedEmptyDir, { recursive: true });
  const trackedFile = dbModule.db.prepare("SELECT id FROM TrackFiles WHERE provider_id = ?")
    .get("100") as { id: number };

  const result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameFiles([trackedFile.id]);

  assert.equal(result.renamed, 1);
  assert.equal(result.cleanedDirectories, 1);
  assert.equal(fs.existsSync(seeded.expectedPath), true);
  assert.equal(fs.existsSync(seeded.sourceDir), false);
  assert.equal(fs.existsSync(unrelatedEmptyDir), true);
});

test("artist-wide renames clean moved parents without walking unrelated library folders", async () => {
  const seeded = seedTrackedFile();
  const unrelatedEmptyDir = path.join(configModule.Config.getVideoPath(), "Unrelated Artist", "Empty Album");
  fs.mkdirSync(unrelatedEmptyDir, { recursive: true });
  const result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameArtist({ artistId: "1" });
  assert.equal(result.renamed, 1);
  assert.equal(fs.existsSync(seeded.expectedPath), true);
  assert.equal(fs.existsSync(seeded.sourceDir), false);
  assert.equal(fs.existsSync(unrelatedEmptyDir), true);
});

test("RenameTrackFileService applies the same quality-token path shown in preview", async () => {
  const config = configModule.readConfig();
  config.naming.album_track_path_single = "{albumTitle}/{QUALITY}/{trackNumber00} - {trackTitle}";
  configModule.writeConfig(config);

  seedTrackedFile();
  dbModule.db.prepare(`
    UPDATE TrackFiles
    SET quality = ?, codec = ?, sample_rate = ?, bit_depth = ?, channels = ?
    WHERE provider_id = ?
  `).run("HIRES_LOSSLESS", "FLAC", 96000, 24, 2, "100");

  const expectedPath = path.join(
    configModule.Config.getMusicPath(),
    "Artist One",
    "Album One",
    "HIRES_LOSSLESS",
    "01 - Track One.flac",
  );

  const statusBefore = renameTrackFileServiceModule.RenameTrackFileService.getRenameStatus({ artistId: "1" }, 10);
  assert.equal(statusBefore.renameNeeded, 1);
  assert.equal(path.resolve(statusBefore.sample[0]?.expected_path || ""), path.resolve(expectedPath));

  const result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameArtist({ artistId: "1" });
  assert.equal(result.renamed, 1);
  assert.equal(fs.existsSync(expectedPath), true);

  const trackedFile = dbModule.db.prepare(`
    SELECT file_path as filePath, expected_path as expectedPath, needs_rename as needsRename
    FROM TrackFiles
    WHERE provider_id = ?
  `).get("100") as { filePath: string; expectedPath: string; needsRename: number };

  assert.equal(path.resolve(trackedFile.filePath), path.resolve(expectedPath));
  assert.equal(path.resolve(trackedFile.expectedPath), path.resolve(expectedPath));
  assert.equal(trackedFile.needsRename, 0);
});

test("RenameTrackFileService accepts library root aliases for rename status and apply", async () => {
  const seeded = seedTrackedFile();

  const statusByAlias = renameTrackFileServiceModule.RenameTrackFileService.getRenameStatus({ libraryRoot: "music" }, 10);
  assert.equal(statusByAlias.total, 1);
  assert.equal(statusByAlias.renameNeeded, 1);

  const statusByPath = renameTrackFileServiceModule.RenameTrackFileService.getRenameStatus({ libraryRoot: configModule.Config.getMusicPath() }, 10);
  assert.equal(statusByPath.total, 1);
  assert.equal(statusByPath.renameNeeded, 1);

  const result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameFilesByQuery({ libraryRoot: "music" });
  assert.equal(result.renamed, 1);
  assert.equal(fs.existsSync(seeded.expectedPath), true);

  const statusAfter = renameTrackFileServiceModule.RenameTrackFileService.getRenameStatus({ libraryRoot: "music" }, 10);
  assert.equal(statusAfter.total, 1);
  assert.equal(statusAfter.renameNeeded, 0);
});

test("RenameTrackFileService stores the destination root after a configured root change", async () => {
  seedTrackedFile();
  const nextMusicRoot = path.join(tempDir, "library", "music-next");
  const config = configModule.readConfig();
  config.path.music_path = nextMusicRoot;
  configModule.writeConfig(config);

  const result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameArtist({ artistId: "1" });
  assert.equal(result.renamed, 1);

  const trackedFile = dbModule.db.prepare(`
    SELECT file_path as filePath, relative_path as relativePath, library_root as libraryRoot
    FROM TrackFiles
    WHERE provider_id = ?
  `).get("100") as { filePath: string; relativePath: string; libraryRoot: string };
  const expectedPath = path.join(nextMusicRoot, "Artist One", "Album One", "01 - Track One.flac");

  assert.equal(path.resolve(trackedFile.filePath), path.resolve(expectedPath));
  assert.equal(path.resolve(trackedFile.libraryRoot), path.resolve(nextMusicRoot));
  assert.equal(trackedFile.relativePath, path.join("Artist One", "Album One", "01 - Track One.flac"));
});

test("RenameTrackFileService keeps the stored artist path canonical until path updates are applied explicitly", () => {
  writeTestConfig();
  const musicRoot = configModule.Config.getMusicPath();
  const legacyPath = path.join(musicRoot, "Artist One", "Album One", "01 - Track One.flac");
  fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
  fs.writeFileSync(legacyPath, "test-audio");

  dbModule.db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, ?, ?)").run("artist-one-mbid", "Artist One");
  managedArtistsModule.addArtistToLibraries(1, { path: "Artist One" });

libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "1",
    albumId: "10",
    mediaId: "100",
    filePath: legacyPath,
    libraryRoot: musicRoot,
    fileType: "track",
  });

  const config = configModule.readConfig();
  config.naming.artist_folder = "{artistName} [{artistMbId}]";
  configModule.writeConfig(config);

  const status = renameTrackFileServiceModule.RenameTrackFileService.getRenameStatus({ artistId: "1" }, 10);
  const artist = dbModule.db.prepare("SELECT path FROM LibraryArtists WHERE artist_metadata_id = ?").get(1) as { path: string };

  assert.equal(artist.path, "Artist One");
  assert.equal(status.renameNeeded, 0);
  assert.equal(status.sample.length, 0);
});

test("RenameTrackFileService derives track paths from canonical MusicBrainz rows without provider catalog rows", async () => {
  const musicRoot = configModule.Config.getMusicPath();
  const sourceDir = path.join(musicRoot, "Artist One", "Imports");
  const sourcePath = path.join(sourceDir, "providerless-track.flac");
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.writeFileSync(sourcePath, "test-audio");

  dbModule.db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, ?, ?)").run("artist-one-mbid", "Artist One");
  managedArtistsModule.addArtistToLibraries(1, { path: "Artist One" });

dbModule.db.prepare(`
    INSERT INTO Albums (foreign_album_id, mbid, artist_mbid, title, primary_type, first_release_date)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("release-group-mbid-1", "release-group-mbid-1", "artist-one-mbid", "Canonical Album", "Album", "2024-03-01");

  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (foreign_release_id, mbid, release_group_mbid, artist_mbid, title, status, country, date, media_count, track_count)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run("release-mbid-1", "release-mbid-1", "release-group-mbid-1", "artist-one-mbid", "Canonical Album", "Official", "[\"[Worldwide]\"]", "2024-03-01", 1, 1);

  dbModule.db.prepare(`
    INSERT INTO Recordings (foreign_recording_id, mbid, artist_mbid, title)
    VALUES (?, ?, ?, ?)
  `).run("recording-mbid-1", "recording-mbid-1", "artist-one-mbid", "Canonical Song");

  dbModule.db.prepare(`
    INSERT INTO Tracks (foreign_track_id, mbid, release_mbid, recording_mbid, medium_position, position, number, title)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run("track-mbid-1", "track-mbid-1", "release-mbid-1", "recording-mbid-1", 1, 1, "1", "Canonical Song");

  libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "1",
    albumId: null,
    mediaId: null,
    filePath: sourcePath,
    libraryRoot: musicRoot,
    fileType: "track",
    canonicalArtistMbid: "artist-one-mbid",
    canonicalReleaseGroupMbid: "release-group-mbid-1",
    canonicalReleaseMbid: "release-mbid-1",
    canonicalTrackMbid: "track-mbid-1",
    canonicalRecordingMbid: "recording-mbid-1",
  });

  const expectedPath = path.join(musicRoot, "Artist One", "Canonical Album", "01 - Canonical Song.flac");
  const statusBefore = renameTrackFileServiceModule.RenameTrackFileService.getRenameStatus({ artistId: "1" }, 10);
  assert.equal(statusBefore.renameNeeded, 1);
  assert.equal(path.resolve(statusBefore.sample[0]?.expected_path || ""), path.resolve(expectedPath));

  const result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameArtist({ artistId: "1" });
  assert.equal(result.renamed, 1);
  assert.equal(fs.existsSync(expectedPath), true);

  const trackedFile = dbModule.db.prepare(`
    SELECT file_path as filePath, canonical_track_mbid as canonicalTrackMbid
    FROM TrackFiles
    WHERE canonical_track_mbid = ?
  `).get("track-mbid-1") as { filePath: string; canonicalTrackMbid: string };

  assert.equal(path.resolve(trackedFile.filePath), path.resolve(expectedPath));
  assert.equal(trackedFile.canonicalTrackMbid, "track-mbid-1");
});

test("rename preload retains stored track identity until an explicit edition rebind", () => {
  const musicRoot = configModule.Config.getMusicPath();
  const sourcePath = path.join(musicRoot, "Artist One", "Imports", "hybrid-source.flac");
  fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
  fs.writeFileSync(sourcePath, "test-audio");

  seedCanonicalGraph({ albumTitle: "Hybrid Album", trackTitle: "Selected Track" });
  dbModule.db.prepare(`
    INSERT INTO LibraryAlbums (
      library_id, release_group_id, selection_mode, locked, reason, curation_version
    ) SELECT library.id, album.id, 'manual', 0, 'hybrid_rename_test', 1
    FROM Libraries library
    JOIN quality_profiles profile ON profile.id = library.quality_profile_id
    JOIN Albums album ON album.mbid = 'release-group-mbid-1'
    WHERE library.enabled = 1
      AND NOT EXISTS (
        SELECT 1 FROM json_each(COALESCE(profile.allowed_source_formats, '[]')) allowed
        WHERE allowed.value = 'spatial'
      )
    ORDER BY library.id
    LIMIT 1
  `).run();
  dbModule.db.prepare(`
    INSERT INTO LibraryEditions (
      library_id, edition_id, selection_mode, reason, curation_version
    )
    SELECT library_group.library_id, release.id, 'manual', 'hybrid_rename_test', 1
    FROM LibraryAlbums library_group
    JOIN Albums album ON album.id = library_group.release_group_id
    JOIN AlbumEditions release ON release.mbid = 'release-mbid-1'
    WHERE album.mbid = 'release-group-mbid-1'
  `).run();
  dbModule.db.prepare(`
    UPDATE Tracks
    SET position = 2, number = '2', title = 'Selected Track'
    WHERE mbid = 'track-mbid-1'
  `).run();
  dbModule.db.prepare(`
    INSERT INTO Albums (foreign_album_id, mbid, artist_mbid, title, primary_type, first_release_date)
    VALUES ('source-rg', 'source-rg', 'artist-one-mbid', 'Source Single', 'Single', '2024-02-01')
  `).run();
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (
      foreign_release_id, mbid, release_group_mbid, artist_mbid, title,
      status, country, date, media_count, track_count
    ) VALUES (
      'source-release', 'source-release', 'source-rg', 'artist-one-mbid', 'Source Single',
      'Official', '["[Worldwide]"]', '2024-02-01', 1, 1
    )
  `).run();
  dbModule.db.prepare(`
    INSERT INTO Tracks (
      foreign_track_id, mbid, release_mbid, recording_mbid,
      medium_position, position, number, title
    ) VALUES (
      'source-track', 'source-track', 'source-release', 'recording-mbid-1',
      1, 1, '1', 'Source Track'
    )
  `).run();
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'track', 'hybrid-track', 'Source Track')
  `).run();

  libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "1",
    albumId: "hybrid-album",
    mediaId: "hybrid-track",
    filePath: sourcePath,
    libraryRoot: musicRoot,
    fileType: "track",
    quality: "LOSSLESS",
    librarySlot: "stereo",
    canonicalArtistMbid: "artist-one-mbid",
    canonicalReleaseGroupMbid: "release-group-mbid-1",
    canonicalReleaseMbid: "source-release",
    canonicalTrackMbid: "source-track",
    canonicalRecordingMbid: "recording-mbid-1",
    provider: "tidal",
    providerEntityType: "track",
    providerId: "hybrid-track",
  });

  // A pre-remap row must retain its recorded track identity during rename.
  // Explicit edition rebinding owns the migration to the curated destination.
  dbModule.db.prepare(`
    UPDATE TrackFiles
    SET canonical_release_mbid = 'source-release',
        canonical_track_mbid = 'source-track'
    WHERE provider_id = 'hybrid-track'
  `).run();

  const previews = renameTrackFileServiceModule.RenameTrackFileService.getRenamePreviews({ artistId: "1" });
  const expectedPath = path.join(musicRoot, "Artist One", "Hybrid Album", "01 - Source Track.flac");

  assert.equal(previews.length, 1);
  assert.equal(path.resolve(previews[0]?.expected_path || ""), path.resolve(expectedPath));
  assert.equal(previews[0]?.album_id, "release-group-mbid-1");
  assert.equal(previews[0]?.reason, undefined);
});

test("rename path cache keeps provider-scoped album folders distinct across slots", () => {
  seedCanonicalGraph();
  const config = configModule.readConfig();
  config.naming.album_track_path_single = "{providerName}/{albumTitle}/{trackNumber00} - {trackTitle}";
  configModule.writeConfig(config);

  const cache = libraryFilesModule.createExpectedPathCache();
  const commonRow = {
    artist_metadata_id: 1,
    album_id: null,
    media_id: null,
    canonical_artist_mbid: "artist-one-mbid",
    canonical_release_group_mbid: "release-group-mbid-1",
    canonical_release_mbid: "release-mbid-1",
    canonical_track_mbid: null,
    canonical_recording_mbid: null,
    provider_entity_type: "album",
    file_type: "cover",
    extension: "jpg",
    relative_path: null,
  };

  const tidal = libraryFilesModule.LibraryFilesService.computeExpectedPath({
    ...commonRow,
    id: 501,
    provider: "tidal",
    provider_id: "tidal-album",
    library_slot: "stereo",
    library_root: configModule.Config.getMusicPath(),
    file_path: path.join(configModule.Config.getMusicPath(), "Imports", "tidal.jpg"),
    quality: "LOSSLESS",
  }, cache);
  assert.equal(cache.albumDirs.size, 1);
  const apple = libraryFilesModule.LibraryFilesService.computeExpectedPath({
    ...commonRow,
    id: 502,
    provider: "apple-music",
    provider_id: "apple-album",
    library_slot: "spatial",
    library_root: configModule.Config.getSpatialPath(),
    file_path: path.join(configModule.Config.getSpatialPath(), "Imports", "apple.jpg"),
    quality: "DOLBY_ATMOS",
  }, cache);

  assert.ok(tidal.expectedPath?.includes(path.join("Artist One", "TIDAL", "Canonical Album")));
  assert.ok(apple.expectedPath?.includes(path.join("Artist One", "Apple Music", "Canonical Album")));
  assert.equal(cache.albumDirs.size, 2);
});

test("rename preview batches canonical metadata lookups", () => {
  const seeded = seedTrackedFile();
  for (let index = 2; index <= 4; index += 1) {
    const providerId = String(index * 100);
    const recordingMbid = `rec-${index}`;
    const trackMbid = `trk-${index}`;
    const trackTitle = `Track ${index}`;
    const sourcePath = path.join(seeded.musicRoot, "Artist One", "Imports", `track-${index}.flac`);
    fs.writeFileSync(sourcePath, `test-audio-${index}`);

    dbModule.db.prepare(
      "INSERT INTO Recordings (mbid, title, artist_mbid, length_ms) VALUES (?, ?, ?, ?)",
    ).run(recordingMbid, trackTitle, "artist-one-mbid", 180000);
    dbModule.db.prepare(`
      INSERT INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, number, title)
      VALUES (?, 'rel-one', ?, 1, ?, ?, ?)
    `).run(trackMbid, recordingMbid, index, String(index), trackTitle);
    dbModule.db.prepare(`
      INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'track', ?, ?)
    `).run( providerId, trackTitle );
    libraryFilesModule.LibraryFilesService.upsertLibraryFile({
      fileStat: null,
      artistId: "1",
      albumId: "10",
      mediaId: providerId,
      filePath: sourcePath,
      libraryRoot: seeded.musicRoot,
      fileType: "track",
      canonicalArtistMbid: "artist-one-mbid",
      canonicalReleaseGroupMbid: "rg-one",
      canonicalReleaseMbid: "rel-one",
      canonicalTrackMbid: trackMbid,
      canonicalRecordingMbid: recordingMbid,
      provider: "tidal",
      providerEntityType: "track",
      providerId,
    });
  }

  const observedSql: string[] = [];
  const database = (dbModule.db.prepare("SELECT 1") as any).database as typeof dbModule.db;
  const originalPrepare = database.prepare;
  (database as any).prepare = function instrumentedPrepare(sql: string) {
    observedSql.push(sql.replace(/\s+/g, " ").trim());
    return originalPrepare.call(this, sql);
  };

  let previews: ReturnType<typeof renameTrackFileServiceModule.RenameTrackFileService.getRenamePreviews>;
  try {
    previews = renameTrackFileServiceModule.RenameTrackFileService.getRenamePreviews({ artistId: "1" });
  } finally {
    delete (database as any).prepare;
  }

  assert.equal(previews.length, 4);
  assert.equal(previews.every((preview) => preview.needs_rename && !preview.conflict), true);
  assert.equal(
    observedSql.filter((sql) =>
      /FROM Tracks t LEFT JOIN Recordings r ON r\.mbid = t\.recording_mbid WHERE t\.mbid = \?/i.test(sql)
    ).length,
    0,
  );
});

test("benchmark: 200-row rename preview statement shape", () => {
  seedCanonicalGraph();
  const insertRecording = dbModule.db.prepare(`
    INSERT INTO Recordings (foreign_recording_id, mbid, artist_mbid, title)
    VALUES (?, ?, 'artist-one-mbid', ?)
  `);
  const insertTrack = dbModule.db.prepare(`
    INSERT INTO Tracks (
      foreign_track_id, mbid, release_mbid, recording_mbid,
      medium_position, position, number, title
    ) VALUES (?, ?, 'release-mbid-1', ?, 1, ?, ?, ?)
  `);
  const insertOffer = {
    run: (providerTrackId: string, trackMbid: string, _recordingMbid: string, title: string) => {
      seedAcceptedProviderTrackMatch(dbModule.db, {
        provider: "tidal",
        providerEditionId: "album-1",
        providerTrackId,
        releaseMbid: "release-mbid-1",
        trackMbid,
      });
      dbModule.db.prepare(`
        UPDATE ProviderItems SET title = ?
        WHERE provider = 'tidal' AND entity_type = 'track' AND provider_id = ?
      `).run(title, providerTrackId);
    },
  };
  const insertFile = dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, canonical_artist_mbid, canonical_release_group_mbid,
      canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid,
      provider, provider_entity_type, provider_id, library_slot,
      file_path, relative_path, library_root, filename, extension,
      file_type, quality
    ) VALUES (
      1, 'artist-one-mbid', 'release-group-mbid-1',
      'release-mbid-1', ?, ?, 'tidal', 'track', ?, 'stereo',
      ?, ?, ?, ?, 'flac', 'track', 'LOSSLESS'
    )
  `);
  const musicRoot = configModule.Config.getMusicPath();
  dbModule.db.transaction(() => {
    for (let index = 1; index <= 200; index += 1) {
      const recordingMbid = index === 1 ? "recording-mbid-1" : `recording-mbid-${index}`;
      const trackMbid = index === 1 ? "track-mbid-1" : `track-mbid-${index}`;
      const title = `Canonical Song ${index}`;
      const providerId = `provider-track-${index}`;
      if (index > 1) {
        insertRecording.run(recordingMbid, recordingMbid, title);
        insertTrack.run(trackMbid, trackMbid, recordingMbid, index, String(index), title);
      }
      insertOffer.run(providerId, trackMbid, recordingMbid, title);
      const relativePath = path.join("Artist One", "Imports", `${index}.flac`);
      insertFile.run(
        trackMbid,
        recordingMbid,
        providerId,
        path.join(musicRoot, relativePath),
        relativePath,
        musicRoot,
        `${index}.flac`,
      );
    }
  })();

  let statementCount = 0;
  const statementsBySql = new Map<string, number>();
  const database = (dbModule.db.prepare("SELECT 1") as any).database as typeof dbModule.db;
  const originalPrepare = database.prepare;
  (database as any).prepare = function instrumentedPrepare(sql: string) {
    statementCount += 1;
    const normalized = sql.replace(/\s+/g, " ").trim();
    statementsBySql.set(normalized, (statementsBySql.get(normalized) || 0) + 1);
    return originalPrepare.call(this, sql);
  };

  let previews: ReturnType<typeof renameTrackFileServiceModule.RenameTrackFileService.getRenamePreviews>;
  const startedAt = performance.now();
  try {
    previews = renameTrackFileServiceModule.RenameTrackFileService.getRenamePreviews({
      artistId: "1",
      limit: 200,
    });
  } finally {
    delete (database as any).prepare;
  }
  const elapsedMs = performance.now() - startedAt;

  assert.equal(previews.length, 200);
  console.log(`[rename benchmark] rows=200 statements=${statementCount} elapsedMs=${elapsedMs.toFixed(1)}`);
  console.log(
    [...statementsBySql.entries()]
      .sort((left, right) => right[1] - left[1])
      .slice(0, 12)
      .map(([sql, count]) => `${count}x ${sql}`)
      .join("\n"),
  );
});

test("a rename gives spatial audio in a shared root its own name", () => {
  seedCanonicalGraph();
  const musicRoot = configModule.Config.getMusicPath();
  const config = configModule.readConfig();
  config.path.spatial_path = musicRoot;
  configModule.writeConfig(config);

  const stereoPath = path.join(musicRoot, "Artist One", "Canonical Album", "01 - Canonical Song.m4a");
  const spatialSource = path.join(musicRoot, "Artist One", "Imports", "canonical-song-atmos.m4a");
  fs.mkdirSync(path.dirname(stereoPath), { recursive: true });
  fs.mkdirSync(path.dirname(spatialSource), { recursive: true });
  fs.writeFileSync(stereoPath, "stereo-audio");
  fs.writeFileSync(spatialSource, "spatial-audio");

  upsertCanonicalAudioFile({
    filePath: stereoPath,
    libraryRoot: musicRoot,
    librarySlot: "stereo",
    quality: "LOSSLESS",
  });
  upsertCanonicalAudioFile({
    filePath: spatialSource,
    libraryRoot: musicRoot,
    librarySlot: "spatial",
    quality: "DOLBY_ATMOS",
  });

  const previews = renameTrackFileServiceModule.RenameTrackFileService.getRenamePreviews({ artistId: "1" });
  const spatial = previews.find((preview) => preview.file_path === spatialSource);
  const expectedSpatialPath = path.join(
    musicRoot,
    "Artist One",
    "Canonical Album",
    "01 - Canonical Song [Dolby Atmos].m4a",
  );

  assert.ok(spatial);
  assert.equal(path.resolve(spatial.expected_path || ""), path.resolve(expectedSpatialPath));
  assert.equal(spatial.conflict, false);
});

test("stereo and spatial audio move into one folder and apart again, each with its lyrics and cover", async () => {
  seedCanonicalGraph();
  const { db } = dbModule;
  const { syncLibrariesFromSettings } = await import("../music/library-curation-repository.js");
  db.prepare("DELETE FROM Libraries").run();
  const musicRoot = configModule.Config.getMusicPath();
  const spatialRoot = configModule.Config.getSpatialPath();
  const libraryIds = {
    stereo: seedTestLibrary(db, { name: "Stereo", rootPath: musicRoot }),
    spatial: seedTestLibrary(db, { name: "Spatial", rootPath: spatialRoot }),
  };
  const chooseSpatialFolder = (folder: string) => {
    const config = configModule.readConfig();
    config.path.spatial_path = folder;
    configModule.writeConfig(config);
    syncLibrariesFromSettings(db);
  };
  const files = (root: string) => fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => entry.name).sort();

  const audio = {} as Record<"stereo" | "spatial", number>;
  for (const [slot, root, extension] of [["stereo", musicRoot, "flac"], ["spatial", spatialRoot, "m4a"]] as const) {
    const folder = path.join(root, "Artist One", "Canonical Album");
    const song = path.join(folder, `01 - Canonical Song.${extension}`);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(song, slot);
    audio[slot] = Number(upsertCanonicalAudioFile({
      filePath: song, libraryRoot: root, librarySlot: slot, quality: slot === "spatial" ? "DOLBY_ATMOS" : "LOSSLESS",
    }));
    for (const [fileType, file] of [["lyrics", song.replace(`.${extension}`, ".lrc")], ["cover", path.join(folder, "cover.jpg")]] as const) {
      fs.writeFileSync(file, fileType === "lyrics" ? `[00:01.00] ${slot}` : "cover");
      libraryFilesModule.LibraryFilesService.upsertLibraryFile({
        fileStat: null, artistId: "1", albumId: null, mediaId: null, filePath: file, libraryRoot: root, fileType,
        librarySlot: slot, trackFileId: fileType === "lyrics" ? audio[slot] : null,
        canonicalArtistMbid: "artist-one-mbid", canonicalReleaseGroupMbid: "release-group-mbid-1",
        canonicalReleaseMbid: "release-mbid-1",
        ...(fileType === "lyrics" ? { canonicalTrackMbid: "track-mbid-1", canonicalRecordingMbid: "recording-mbid-1" } : {}),
      });
    }
  }
  const rename = async () => {
    const result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameFiles([audio.stereo, audio.spatial]);
    assert.deepEqual({ conflicts: result.conflicts, errors: result.errors }, { conflicts: 0, errors: [] });
  };

  chooseSpatialFolder(musicRoot);
  await rename();
  assert.deepEqual(files(musicRoot), [
    "01 - Canonical Song [Dolby Atmos].lrc",
    "01 - Canonical Song [Dolby Atmos].m4a",
    "01 - Canonical Song.flac",
    "01 - Canonical Song.lrc",
    "cover.jpg",
  ]);
  const shared = db.prepare("SELECT file_path FROM TrackFiles WHERE id = ?").get(audio.spatial) as { file_path: string };
  upsertCanonicalAudioFile({ filePath: shared.file_path, libraryRoot: musicRoot, librarySlot: "spatial", quality: "DOLBY_ATMOS" });
  assert.deepEqual(db.prepare("SELECT id, library_id FROM TrackFiles ORDER BY library_id").all(), [
    { id: audio.stereo, library_id: libraryIds.stereo },
    { id: audio.spatial, library_id: libraryIds.spatial },
  ]);

  chooseSpatialFolder(spatialRoot);
  await rename();
  assert.deepEqual(files(musicRoot), ["01 - Canonical Song.flac", "01 - Canonical Song.lrc", "cover.jpg"]);
  assert.deepEqual(files(spatialRoot), ["01 - Canonical Song.lrc", "01 - Canonical Song.m4a", "cover.jpg"]);
  assert.equal(
    fs.readFileSync(path.join(spatialRoot, "Artist One", "Canonical Album", "01 - Canonical Song.lrc"), "utf8"),
    "[00:01.00] spatial",
  );
});

test("RenameTrackFileService derives video paths from canonical MusicBrainz recordings without provider media rows", async () => {
  const videoRoot = configModule.Config.getVideoPath();
  const sourceDir = path.join(videoRoot, "Artist One", "Imports");
  const sourcePath = path.join(sourceDir, "provider-video.mp4");
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.writeFileSync(sourcePath, "test-video");

  dbModule.db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, ?, ?)").run("artist-one-mbid", "Artist One");

const recording = dbModule.db.prepare(`
    INSERT INTO Recordings (foreign_recording_id, mbid, artist_mbid, title, is_video, metadata_status)
    VALUES (?, ?, ?, ?, 1, 'musicbrainz')
    RETURNING Id
  `).get("mb-video-123", "mb-video-123", "artist-one-mbid", "Canonical Video") as { id: number };

  seedAcceptedProviderVideoMatch(dbModule.db, {
    provider: "tidal", providerVideoId: "tidal-video-123",
    recordingId: recording.id, title: "provider Video Title",
  });

  libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "1",
    albumId: null,
    mediaId: null,
    filePath: sourcePath,
    libraryRoot: videoRoot,
    fileType: "video",
    provider: "tidal",
    providerEntityType: "video",
    providerId: "tidal-video-123",
    librarySlot: "video",
    canonicalArtistMbid: "artist-one-mbid",
  });

  const expectedPath = path.join(videoRoot, "Artist One", "Artist One - Canonical Video.mp4");
  const statusBefore = renameTrackFileServiceModule.RenameTrackFileService.getRenameStatus({ artistId: "1", libraryRoot: "videos" }, 10);
  assert.equal(statusBefore.renameNeeded, 1);
  assert.equal(path.resolve(statusBefore.sample[0]?.expected_path || ""), path.resolve(expectedPath));

  const result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameFilesByQuery({ artistId: "1", libraryRoot: "videos" });
  assert.equal(result.renamed, 1);
  assert.equal(fs.existsSync(expectedPath), true);

  const trackedFile = dbModule.db.prepare(`
    SELECT file_path as filePath, provider, provider_entity_type as providerEntityType, provider_id as providerId
    FROM TrackFiles
    WHERE provider_id = ?
  `).get("tidal-video-123") as { filePath: string; provider: string; providerEntityType: string; providerId: string };

  assert.equal(path.resolve(trackedFile.filePath), path.resolve(expectedPath));
  assert.equal(trackedFile.provider, "tidal");
  assert.equal(trackedFile.providerEntityType, "video");
  assert.equal(trackedFile.providerId, "tidal-video-123");
});

test("RenameTrackFileService replicates canonical lyrics across separated roots without provider catalog rows", async () => {
  seedCanonicalGraph();

  const musicRoot = configModule.Config.getMusicPath();
  const spatialRoot = configModule.Config.getSpatialPath();
  const sourceTrackPath = path.join(musicRoot, "Artist One", "Imports", "canonical-song.flac");
  const expectedMusicTrackPath = path.join(musicRoot, "Artist One", "Canonical Album", "01 - Canonical Song.flac");
  const spatialTrackPath = path.join(spatialRoot, "Artist One", "Canonical Album", "01 - Canonical Song.flac");
  const sourceLyricPath = path.join(musicRoot, "Artist One", "Canonical Album", "01 - Canonical Song.lrc");
  const expectedSpatialLyricPath = path.join(spatialRoot, "Artist One", "Canonical Album", "01 - Canonical Song.lrc");

  fs.mkdirSync(path.dirname(sourceTrackPath), { recursive: true });
  fs.writeFileSync(sourceTrackPath, "test-audio");
  fs.mkdirSync(path.dirname(sourceLyricPath), { recursive: true });
  fs.writeFileSync(sourceLyricPath, "[00:00.00]Canonical lyric");

  upsertCanonicalAudioFile({
    filePath: sourceTrackPath,
    libraryRoot: musicRoot,
    librarySlot: "stereo",
  });
  upsertCanonicalAudioFile({
    filePath: spatialTrackPath,
    libraryRoot: spatialRoot,
    librarySlot: "spatial",
    quality: "DOLBY_ATMOS",
  });
  libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "1",
    albumId: null,
    mediaId: null,
    filePath: sourceLyricPath,
    libraryRoot: musicRoot,
    fileType: "lyrics",
    quality: "LOSSLESS",
    librarySlot: "stereo",
    canonicalArtistMbid: "artist-one-mbid",
    canonicalReleaseGroupMbid: "release-group-mbid-1",
    canonicalReleaseMbid: "release-mbid-1",
    canonicalTrackMbid: "track-mbid-1",
    canonicalRecordingMbid: "recording-mbid-1",
  });

  assertRetiredProviderCatalogTablesAbsent();

  const result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameArtist({ artistId: "1" });

  assert.equal(result.renamed, 1);
  assert.equal(fs.existsSync(expectedMusicTrackPath), true);
  assert.equal(fs.existsSync(expectedSpatialLyricPath), true);
  assert.equal(fs.readFileSync(expectedSpatialLyricPath, "utf8"), "[00:00.00]Canonical lyric");

  const replicatedLyric = dbModule.db.prepare(`
    SELECT track_file_id AS trackFileId,
           canonical_release_group_mbid AS canonicalReleaseGroupMbid,
           canonical_track_mbid AS canonicalTrackMbid,
           canonical_recording_mbid AS canonicalRecordingMbid,
           library_slot AS librarySlot
    FROM LyricFiles
    WHERE file_path = ?
  `).get(expectedSpatialLyricPath) as {
    trackFileId: number | null;
    canonicalReleaseGroupMbid: string | null;
    canonicalTrackMbid: string | null;
    canonicalRecordingMbid: string | null;
    librarySlot: string;
  };

  assert.equal(replicatedLyric.canonicalReleaseGroupMbid, "release-group-mbid-1");
  assert.equal(replicatedLyric.canonicalTrackMbid, "track-mbid-1");
  assert.equal(replicatedLyric.canonicalRecordingMbid, "recording-mbid-1");
  assert.equal(replicatedLyric.librarySlot, "spatial");
  assert.ok(replicatedLyric.trackFileId);
});

test("RenameTrackFileService replicates album sidecars by ProviderItems release group, not provider titles", async () => {
  seedCanonicalGraph();

  const musicRoot = configModule.Config.getMusicPath();
  const spatialRoot = configModule.Config.getSpatialPath();
  const sourceTrackPath = path.join(musicRoot, "Artist One", "Imports", "canonical-song.flac");
  const spatialTrackPath = path.join(spatialRoot, "Artist One", "Canonical Album", "01 - Canonical Song.flac");
  const sourceCoverPath = path.join(musicRoot, "Artist One", "Canonical Album", "cover.jpg");
  const expectedSpatialCoverPath = path.join(spatialRoot, "Artist One", "Canonical Album", "cover.jpg");

  fs.mkdirSync(path.dirname(sourceTrackPath), { recursive: true });
  fs.writeFileSync(sourceTrackPath, "test-audio");
  fs.mkdirSync(path.dirname(sourceCoverPath), { recursive: true });
  fs.writeFileSync(sourceCoverPath, "cover-bytes");

  // Legacy rows exist only for TrackFiles foreign keys and deliberately have
  // different titles. Replication should use ProviderItems release-group links.

  // Both provider releases resolve to the SAME canonical release through accepted
  // release matches — that shared canonical identity, not the provider titles, is
  // what makes the cover replicable across the stereo and spatial copies.
  for (const [providerEditionId, providerTrackId] of [["10", "100"], ["20", "200"]]) {
    seedAcceptedProviderTrackMatch(dbModule.db, {
      provider: "tidal",
      providerEditionId,
      providerTrackId,
      releaseMbid: "release-mbid-1",
      trackMbid: "track-mbid-1",
    });
  }

  upsertCanonicalAudioFile({
    filePath: sourceTrackPath,
    libraryRoot: musicRoot,
    librarySlot: "stereo",
    albumId: "10",
    mediaId: "100",
    providerId: "100",
  });
  upsertCanonicalAudioFile({
    filePath: spatialTrackPath,
    libraryRoot: spatialRoot,
    librarySlot: "spatial",
    quality: "DOLBY_ATMOS",
    albumId: "20",
    mediaId: "200",
    providerId: "200",
  });
  libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "1",
    albumId: "10",
    mediaId: null,
    filePath: sourceCoverPath,
    libraryRoot: musicRoot,
    fileType: "cover",
    librarySlot: "stereo",
    canonicalArtistMbid: "artist-one-mbid",
    canonicalReleaseGroupMbid: "release-group-mbid-1",
    canonicalReleaseMbid: "release-mbid-1",
    provider: "tidal",
    providerEntityType: "album",
    providerId: "10",
  });

  const result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameArtist({ artistId: "1" });

  assert.equal(result.renamed, 1);
  assert.equal(fs.existsSync(expectedSpatialCoverPath), true);
  assert.equal(fs.readFileSync(expectedSpatialCoverPath, "utf8"), "cover-bytes");

  const replicatedCover = dbModule.db.prepare(`
    SELECT canonical_release_group_mbid AS canonicalReleaseGroupMbid,
           canonical_release_mbid AS canonicalReleaseMbid,
           canonical_track_mbid AS canonicalTrackMbid,
           canonical_recording_mbid AS canonicalRecordingMbid,
           provider, provider_entity_type AS providerEntityType,
           provider_id AS providerId, library_slot AS librarySlot
    FROM MetadataFiles
    WHERE file_path = ?
  `).get(expectedSpatialCoverPath) as {
    canonicalReleaseGroupMbid: string | null;
    canonicalReleaseMbid: string | null;
    canonicalTrackMbid: string | null;
    canonicalRecordingMbid: string | null;
    provider: string | null;
    providerEntityType: string | null;
    providerId: string | null;
    librarySlot: string;
  };

  assert.equal(replicatedCover.canonicalReleaseGroupMbid, "release-group-mbid-1");
  assert.equal(replicatedCover.canonicalReleaseMbid, "release-mbid-1");
  assert.equal(replicatedCover.canonicalTrackMbid, null);
  assert.equal(replicatedCover.canonicalRecordingMbid, null);
  assert.equal(replicatedCover.provider, "tidal");
  assert.equal(replicatedCover.providerEntityType, "album");
  assert.equal(replicatedCover.providerId, "20");
  assert.equal(replicatedCover.librarySlot, "spatial");
});

function seedInlineVideoTransferFixture(options: { stereoMonitored?: boolean } = {}) {
  const stereoMonitored = options.stereoMonitored !== false;
  const musicRoot = configModule.Config.getMusicPath();
  const videoRoot = configModule.Config.getVideoPath();

  seedCanonicalGraph({ albumTitle: "Bad Blood", trackTitle: "Pompeii" });
  dbModule.db.prepare(`
    INSERT INTO LibraryAlbums (
      library_id, release_group_id, selection_mode, locked, reason, curation_version
    )
    SELECT id, (SELECT id FROM Albums WHERE mbid = 'release-group-mbid-1'), 'manual', 0, 'inline_video_test', 1
    FROM Libraries
    WHERE enabled = 1 AND ? = 1
  `).run(stereoMonitored ? 1 : 0);

  const audioRecId = (dbModule.db.prepare("SELECT id FROM Recordings WHERE mbid = ?")
    .get("recording-mbid-1") as { id: number }).id;
  dbModule.db.prepare(`
    INSERT INTO Recordings (mbid, title, artist_mbid, is_video)
    VALUES (?, ?, ?, 1)
  `).run("video-rec-pompeii", "Pompeii", "artist-one-mbid");
  const videoRecId = (dbModule.db.prepare("SELECT id FROM Recordings WHERE mbid = ?")
    .get("video-rec-pompeii") as { id: number }).id;
  seedAcceptedProviderVideoMatch(dbModule.db, {
    provider: "tidal", providerVideoId: "video-pompeii",
    recordingId: videoRecId, title: "Pompeii",
  });
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'track', 'track-pompeii', 'Pompeii')
  `).run();
  dbModule.db.prepare(`
    INSERT INTO RecordingRelations (source_recording_id, target_recording_id, relation_type, confidence)
    VALUES (?, ?, 'provider_video_for', 0.98)
  `).run(videoRecId, audioRecId);

  // Curation's decision: this video's one file belongs beside that exact track.
  // Rename reads the stored placement rather than re-deriving a destination.
  if (stereoMonitored) {
    const inlineTrackId = (dbModule.db.prepare(`
      SELECT track.id FROM Tracks track
      WHERE track.recording_id = ? OR track.recording_mbid = (
        SELECT mbid FROM Recordings WHERE id = ?
      )
      ORDER BY track.id LIMIT 1
    `).get(audioRecId, audioRecId) as { id: number } | undefined)?.id;
    if (inlineTrackId != null) {
      dbModule.db.prepare(`
        INSERT INTO LibraryVideos (
          library_id, video_recording_id, selection_mode, placement_mode,
          placement_library_id, inline_track_id, inline_slot, reason
        )
        SELECT
          (SELECT id FROM Libraries ORDER BY id LIMIT 1), ?, 'auto', 'inline',
          (SELECT library.id FROM Libraries library
           JOIN quality_profiles profile ON profile.id = library.quality_profile_id
           WHERE library.enabled = 1
             AND COALESCE(profile.allowed_source_formats, '[]') NOT LIKE '%spatial%'
             AND COALESCE(profile.allowed_source_formats, '[]') NOT LIKE '%video%'
           ORDER BY library.id LIMIT 1),
          ?, 'video', 'test'
        ON CONFLICT(library_id, video_recording_id) DO NOTHING
      `).run(videoRecId, inlineTrackId);
    }
  }

  const separatedVideoPath = path.join(videoRoot, "Artist One", "Pompeii.mp4");
  fs.mkdirSync(path.dirname(separatedVideoPath), { recursive: true });
  fs.writeFileSync(separatedVideoPath, "test-video");

  const videoFileId = libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "1",
    albumId: null,
    mediaId: "video-pompeii",
    filePath: separatedVideoPath,
    libraryRoot: videoRoot,
    fileType: "video",
    quality: "MP4_1080P",
    provider: "tidal",
    providerEntityType: "video",
    providerId: "video-pompeii",
    librarySlot: "video",
    canonicalArtistMbid: "artist-one-mbid",
    canonicalRecordingMbid: "video-rec-pompeii",
  });

  const audioPath = path.join(musicRoot, "Artist One", "Bad Blood", "01 - Pompeii.flac");
  fs.mkdirSync(path.dirname(audioPath), { recursive: true });
  fs.writeFileSync(audioPath, "test-audio");
  const audioFileId = libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "1",
    albumId: null,
    mediaId: "track-pompeii",
    filePath: audioPath,
    libraryRoot: musicRoot,
    fileType: "track",
    quality: "LOSSLESS",
    provider: "tidal",
    providerEntityType: "track",
    providerId: "track-pompeii",
    librarySlot: "stereo",
    canonicalArtistMbid: "artist-one-mbid",
    canonicalReleaseGroupMbid: "release-group-mbid-1",
    canonicalReleaseMbid: "release-mbid-1",
    canonicalTrackMbid: "track-mbid-1",
    canonicalRecordingMbid: "recording-mbid-1",
  });

  return {
    audioFileId,
    videoFileId,
    separatedVideoPath,
    inlineVideoPath: path.join(musicRoot, "Artist One", "Bad Blood", "01 - Pompeii-video.mp4"),
  };
}

test("RenameTrackFileService moves separated video to inline when association and stereo RG are ready", async () => {
  const config = configModule.readConfig();
  config.path.video_folder_layout = "inline";
  configModule.writeConfig(config);

  const fixture = seedInlineVideoTransferFixture();
  const videoRow = dbModule.db.prepare(`
    SELECT id, artist_metadata_id AS artist_id, NULL AS album_id, provider_id AS media_id,
           file_path, relative_path, library_root, file_type, extension
    FROM TrackFiles WHERE id = ?
  `).get(fixture.videoFileId) as any;

  const expected = libraryFilesModule.LibraryFilesService.computeExpectedPath(videoRow);
  assert.equal(path.resolve(expected.expectedPath || ""), path.resolve(fixture.inlineVideoPath));

  const result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameFiles([fixture.videoFileId]);
  assert.equal(result.renamed, 1);
  assert.equal(fs.existsSync(fixture.separatedVideoPath), false);
  assert.equal(fs.existsSync(fixture.inlineVideoPath), true);

  const moved = dbModule.db.prepare(`
    SELECT file_path AS filePath, library_root AS libraryRoot, needs_rename AS needsRename
    FROM TrackFiles WHERE id = ?
  `).get(fixture.videoFileId) as { filePath: string; libraryRoot: string; needsRename: number };
  assert.equal(path.resolve(moved.filePath), path.resolve(fixture.inlineVideoPath));
  assert.equal(moved.needsRename, 0);
});

test("relocateRelatedInlineVideosForImportedAudio moves linked videos when stereo audio is imported", async () => {
  const config = configModule.readConfig();
  config.path.video_folder_layout = "inline";
  configModule.writeConfig(config);

  const fixture = seedInlineVideoTransferFixture();
  const result = await renameTrackFileServiceModule.RenameTrackFileService
    .relocateRelatedInlineVideosForImportedAudio([fixture.audioFileId]);

  assert.equal(result.renamed, 1);
  assert.equal(fs.existsSync(fixture.separatedVideoPath), false);
  assert.equal(fs.existsSync(fixture.inlineVideoPath), true);
});

test("relocateRelatedInlineVideosForImportedAudio is a no-op when layout is separated", async () => {
  const config = configModule.readConfig();
  config.path.video_folder_layout = "separated";
  configModule.writeConfig(config);

  const fixture = seedInlineVideoTransferFixture();
  const result = await renameTrackFileServiceModule.RenameTrackFileService
    .relocateRelatedInlineVideosForImportedAudio([fixture.audioFileId]);

  assert.equal(result.renamed, 0);
  assert.equal(fs.existsSync(fixture.separatedVideoPath), true);
  assert.equal(fs.existsSync(fixture.inlineVideoPath), false);
});

test("relocateRelatedInlineVideosForImportedAudio does not move to inline when stereo RG is unmonitored", async () => {
  const config = configModule.readConfig();
  config.path.video_folder_layout = "inline";
  configModule.writeConfig(config);

  const fixture = seedInlineVideoTransferFixture({ stereoMonitored: false });
  await renameTrackFileServiceModule.RenameTrackFileService
    .relocateRelatedInlineVideosForImportedAudio([fixture.audioFileId]);

  assert.equal(fs.existsSync(fixture.inlineVideoPath), false);
  const videoRow = dbModule.db.prepare(`
    SELECT file_path AS filePath FROM TrackFiles WHERE id = ?
  `).get(fixture.videoFileId) as { filePath: string };
  const videoRoot = path.resolve(configModule.Config.getVideoPath());
  assert.ok(
    path.resolve(videoRow.filePath).toLowerCase().startsWith(videoRoot.toLowerCase()),
    `expected video to remain under videos root, got ${videoRow.filePath}`,
  );
});
test("relocateRelatedInlineVideosForImportedAudio ignores unrelated imported audio", async () => {
  const config = configModule.readConfig();
  config.path.video_folder_layout = "inline";
  configModule.writeConfig(config);

  const fixture = seedInlineVideoTransferFixture();
  dbModule.db.prepare(`
    INSERT INTO Recordings (mbid, title, artist_mbid)
    VALUES (?, ?, ?)
  `).run("recording-mbid-other", "Other Song", "artist-one-mbid");
  const otherAudioPath = path.join(configModule.Config.getMusicPath(), "Artist One", "Other.flac");
  fs.mkdirSync(path.dirname(otherAudioPath), { recursive: true });
  fs.writeFileSync(otherAudioPath, "other-audio");
  const otherAudioId = libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "1",
    albumId: null,
    mediaId: "track-other",
    filePath: otherAudioPath,
    libraryRoot: configModule.Config.getMusicPath(),
    fileType: "track",
    quality: "LOSSLESS",
    provider: "tidal",
    providerEntityType: "track",
    providerId: "track-other",
    librarySlot: "stereo",
    canonicalArtistMbid: "artist-one-mbid",
    canonicalRecordingMbid: "recording-mbid-other",
  });

  const result = await renameTrackFileServiceModule.RenameTrackFileService
    .relocateRelatedInlineVideosForImportedAudio([otherAudioId]);

  assert.equal(result.renamed, 0);
  assert.equal(fs.existsSync(fixture.separatedVideoPath), true);
});

test("rename preview lists media files only; id-based apply co-moves the linked lyric", async () => {
  seedCanonicalGraph({ albumTitle: "Album One", trackTitle: "Track One" });
  const musicRoot = configModule.Config.getMusicPath();
  const importDir = path.join(musicRoot, "Artist One", "Imports");
  fs.mkdirSync(importDir, { recursive: true });
  const audioPath = path.join(importDir, "track-one.flac");
  const lyricPath = path.join(importDir, "track-one.lrc");
  fs.writeFileSync(audioPath, "audio-bytes");
  fs.writeFileSync(lyricPath, "[00:01.00] la la la");

  const audioId = upsertCanonicalAudioFile({
    filePath: audioPath,
    libraryRoot: musicRoot,
    librarySlot: "stereo",
  });

  // Lidarr's ExtraFile.TrackFileId link: this .lrc belongs to the audio file above.
  dbModule.db.prepare(`
    INSERT INTO LyricFiles (
      artist_id, track_file_id, relative_path, file_path, library_root, extension, library_slot,
      canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid,
      canonical_track_mbid, canonical_recording_mbid, needs_rename
    ) VALUES ('artist-one-mbid', ?, ?, ?, ?, 'lrc', 'stereo',
      'artist-one-mbid', 'release-group-mbid-1', 'release-mbid-1',
      'track-mbid-1', 'recording-mbid-1', 0)
  `).run(audioId, path.relative(musicRoot, lyricPath), lyricPath, musicRoot);

  // Preview shows the media file only — the lyric is not its own rename decision.
  const previews = renameTrackFileServiceModule.RenameTrackFileService.getRenamePreviews({ artistId: "1" });
  assert.equal(previews.length, 1);
  assert.equal(previews[0].file_type, "track");

  // Applying by the media id alone must still move the linked lyric alongside it.
  const result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameFiles([audioId]);
  assert.equal(result.renamed >= 1, true);

  const expectedAudio = path.join(musicRoot, "Artist One", "Album One", "01 - Track One.flac");
  const expectedLyric = path.join(musicRoot, "Artist One", "Album One", "01 - Track One.lrc");
  assert.equal(fs.existsSync(expectedAudio), true, "audio moved to expected path");
  assert.equal(fs.existsSync(expectedLyric), true, "linked lyric co-moved to expected path");
  assert.equal(fs.existsSync(lyricPath), false, "lyric no longer at old path");

  const lyricRow = dbModule.db.prepare(
    "SELECT file_path FROM LyricFiles WHERE track_file_id = ?",
  ).get(audioId) as { file_path: string };
  assert.equal(path.resolve(lyricRow.file_path), path.resolve(expectedLyric));
});

test("a failed rename leaves the DB pointing at the surviving original file", async () => {
  const seeded = seedTrackedFile();
  const trackedFile = dbModule.db.prepare(`
    SELECT id, file_path AS filePath FROM TrackFiles WHERE provider_id = ?
  `).get("100") as { id: number; filePath: string };
  const originalPath = trackedFile.filePath;
  assert.equal(fs.existsSync(originalPath), true);

  // Make the move fail the way a cross-device/permission error would.
  const realLink = fs.linkSync;
  const realCopy = fs.copyFileSync;
  (fs as any).linkSync = () => { throw new Error("EACCES: simulated move failure"); };
  (fs as any).copyFileSync = () => { throw new Error("EACCES: simulated copy failure"); };

  let result: Awaited<ReturnType<typeof renameTrackFileServiceModule.RenameTrackFileService.executeRenameFiles>>;
  try {
    result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameFiles([trackedFile.id]);
  } finally {
    (fs as any).linkSync = realLink;
    (fs as any).copyFileSync = realCopy;
  }

  // The failure is reported, not swallowed as a rename.
  assert.equal(result.renamed, 0);
  assert.equal(result.errors.length, 1);

  // Filesystem success must precede DB completion state: the destination was
  // never created, the original still exists, and the row still points at it.
  assert.equal(fs.existsSync(seeded.expectedPath), false);
  assert.equal(fs.existsSync(originalPath), true);
  const after = dbModule.db.prepare(`
    SELECT file_path AS filePath FROM TrackFiles WHERE id = ?
  `).get(trackedFile.id) as { filePath: string };
  assert.equal(path.resolve(after.filePath), path.resolve(originalPath));
});

test("a failed rename database commit restores the original file path", async () => {
  const seeded = seedTrackedFile();
  const trackedFile = dbModule.db.prepare(`
    SELECT id, file_path AS filePath FROM TrackFiles WHERE provider_id = ?
  `).get("100") as { id: number; filePath: string };
  const originalPath = trackedFile.filePath;

  dbModule.db.exec(`
    CREATE TRIGGER fail_rename_file_commit
    BEFORE UPDATE OF file_path ON TrackFiles
    WHEN OLD.id = ${trackedFile.id}
    BEGIN
      SELECT RAISE(ABORT, 'simulated rename database failure');
    END;
  `);

  let result: Awaited<ReturnType<typeof renameTrackFileServiceModule.RenameTrackFileService.executeRenameFiles>>;
  try {
    result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameFiles([trackedFile.id]);
  } finally {
    dbModule.db.exec("DROP TRIGGER IF EXISTS fail_rename_file_commit");
  }
  assert.equal(result.renamed, 0);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0]?.error || "", /simulated rename database failure/);

  assert.equal(fs.existsSync(originalPath), true);
  assert.equal(fs.existsSync(seeded.expectedPath), false);
  const after = dbModule.db.prepare(`
    SELECT file_path AS filePath FROM TrackFiles WHERE id = ?
  `).get(trackedFile.id) as { filePath: string };
  assert.equal(path.resolve(after.filePath), path.resolve(originalPath));
});

function seedAudioDuplicate(differentAudio = false) {
  seedCanonicalGraph({ albumTitle: "Album One", trackTitle: "Track One" });
  const root = configModule.Config.getMusicPath();
  const source = path.join(root, "Artist One", "Imports", "source.flac");
  const destination = path.join(root, "Artist One", "Album One", "01 - Track One.flac");
  for (const file of [source, destination]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    execFileSync(process.env.FFMPEG_PATH || (process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg"),
      ["-v", "error", "-f", "lavfi", "-i", `sine=frequency=${file === destination && differentAudio ? 880 : 440}:duration=0.2`,
        "-ac", "2", "-ar", "44100", "-c:a", "flac", "-metadata", `comment=${file === source ? "old tags" : "retained tags"}`, file],
      { windowsHide: true });
  }
  const sourceId = upsertCanonicalAudioFile({ filePath: source, libraryRoot: root, librarySlot: "stereo" });
  const destinationId = upsertCanonicalAudioFile({ filePath: destination, libraryRoot: root, librarySlot: "stereo" });
  dbModule.db.prepare("UPDATE TrackFiles SET codec='FLAC',sample_rate=44100,bit_depth=16,channels=2 WHERE id IN (?,?)")
    .run(sourceId, destinationId);
  return { root, source, destination, sourceId, destinationId };
}

test("same-edition decoded audio duplicates retain the destination and transfer exact sidecar ownership", async () => {
  const f = seedAudioDuplicate();
  const retainedBytes = fs.readFileSync(f.destination);
  const preview = renameTrackFileServiceModule.RenameTrackFileService.getRenamePreviews({artistId:"1"})
    .find(item => item.id === f.sourceId);
  assert.equal(preview?.conflict,true);
  assert.equal(preview?.verify_duplicate,true);
  assert.equal(preview?.drop_duplicate,undefined,"preview has not proved equal audio");
  assert.notDeepEqual(fs.readFileSync(f.source), retainedBytes, "different metadata must not require equal container bytes");
  const linked: Array<{ table: string; id: number }> = [];
  for (const table of ["MetadataFiles", "LyricFiles", "ExtraFiles"]) {
    const file = path.join(path.dirname(f.source), `${table}.lrc`);
    const extra = table === "MetadataFiles" ? ", type, file_type" : table === "ExtraFiles" ? ", file_type" : "";
    const values = table === "MetadataFiles" ? ", 'lyrics', 'lyrics'" : table === "ExtraFiles" ? ", 'lyrics'" : "";
    const id = Number(dbModule.db.prepare(`INSERT INTO ${table}
      (artist_id,track_file_id,file_path,relative_path,library_root,extension${extra})
      VALUES ('1',?,?,?,?,'lrc'${values})`).run(f.sourceId, file, path.relative(f.root,file), f.root).lastInsertRowid);
    linked.push({ table, id });
  }
  const result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameFiles([f.sourceId]);
  assert.equal(result.conflicts, 0);
  assert.deepEqual(result.errors, []);
  assert.equal(fs.existsSync(f.source), false);
  assert.deepEqual(fs.readFileSync(f.destination), retainedBytes);
  assert.equal(dbModule.db.prepare("SELECT id FROM TrackFiles WHERE id=?").get(f.sourceId), undefined);
  for (const { table,id } of linked) assert.equal((dbModule.db.prepare(`SELECT track_file_id FROM ${table} WHERE id=?`)
    .get(id) as {track_file_id:number}).track_file_id, f.destinationId);
  assert.equal((await import("./file-mutation-journal.js")).FileMutationJournal.hasPending(), false);
});

test("audio consolidation co-moves real lyrics and its repeat is a no-op", async () => {
  const f = seedAudioDuplicate();
  const sourceLyric = path.join(path.dirname(f.source), "source.lrc");
  fs.writeFileSync(sourceLyric,"[00:01.00] retained lyric");
  const lyricId = Number(dbModule.db.prepare(`INSERT INTO LyricFiles
    (artist_id,track_file_id,file_path,relative_path,library_root,extension,
     canonical_artist_mbid,canonical_release_group_mbid,canonical_release_mbid,canonical_track_mbid,canonical_recording_mbid)
    VALUES ('1',?,?,?,?,'lrc','artist-one-mbid','release-group-mbid-1','release-mbid-1','track-mbid-1','recording-mbid-1')`)
    .run(f.sourceId,sourceLyric,path.relative(f.root,sourceLyric),f.root).lastInsertRowid);
  const result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameFiles([f.sourceId]);
  assert.deepEqual(result.errors,[]);
  assert.equal(result.conflicts,0);
  const lyric = dbModule.db.prepare("SELECT file_path,track_file_id FROM LyricFiles WHERE id=?")
    .get(lyricId) as {file_path:string;track_file_id:number};
  assert.equal(lyric.track_file_id,f.destinationId);
  assert.equal(lyric.file_path,path.join(path.dirname(f.destination),"01 - Track One.lrc"));
  assert.equal(fs.readFileSync(lyric.file_path,"utf8"),"[00:01.00] retained lyric");
  assert.equal(fs.existsSync(path.dirname(f.source)),false);
  const repeat = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameFiles([f.destinationId]);
  assert.equal(repeat.renamed,0);
  assert.equal(repeat.conflicts,0);
  assert.deepEqual(repeat.errors,[]);
});

test("same-slot audio with different samples remains a rename conflict", async () => {
  const f = seedAudioDuplicate(true);
  const result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameFiles([f.sourceId]);
  assert.equal(result.conflicts, 1);
  assert.deepEqual(result.errors, []);
  assert.equal(fs.existsSync(f.source), true);
});

test("equal audio from another edition is never consolidated", async () => {
  const f = seedAudioDuplicate();
  dbModule.db.prepare(`INSERT INTO AlbumEditions (mbid,release_group_mbid,artist_mbid,title)
    VALUES ('other-edition','release-group-mbid-1','artist-one-mbid','Album One')`).run();
  const edition = dbModule.db.prepare("SELECT id FROM AlbumEditions WHERE mbid='other-edition'").get() as {id:number};
  dbModule.db.prepare("UPDATE TrackFiles SET album_edition_id=?,canonical_release_mbid='other-edition' WHERE id=?")
    .run(edition.id,f.destinationId);
  const result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameFiles([f.sourceId]);
  assert.equal(result.conflicts, 1);
  assert.equal(fs.existsSync(f.source), true);
});

for (const field of ["library_slot", "sample_rate", "bit_depth", "track_id"] as const) {
  test(`audio duplicate consolidation preserves incompatible ${field}`, async () => {
    const f = seedAudioDuplicate();
    const value = field === "library_slot" ? "spatial" : field === "sample_rate" ? 48000 : field === "bit_depth" ? 24 : null;
    dbModule.db.prepare(`UPDATE TrackFiles SET ${field}=? WHERE id=?`).run(value,f.destinationId);
    const result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameFiles([f.sourceId]);
    assert.equal(result.conflicts,1);
    assert.deepEqual(result.errors,[]);
    assert.equal(fs.existsSync(f.source),true);
    assert.equal(fs.existsSync(f.destination),true);
  });
}

test("audio duplicate transaction failure restores the source and its linked sidecars", async () => {
  const f = seedAudioDuplicate();
  const lyric = path.join(path.dirname(f.source), "source.lrc");
  const id = Number(dbModule.db.prepare(`INSERT INTO LyricFiles
    (artist_id,track_file_id,file_path,relative_path,library_root,extension)
    VALUES ('1',?,?,?,?,'lrc')`).run(f.sourceId,lyric,path.relative(f.root,lyric),f.root).lastInsertRowid);
  dbModule.db.exec(`CREATE TRIGGER fail_audio_duplicate BEFORE DELETE ON TrackFiles WHEN OLD.id=${f.sourceId}
    BEGIN SELECT RAISE(ABORT,'simulated audio consolidation failure'); END;`);
  let result;
  try { result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameFiles([f.sourceId]); }
  finally { dbModule.db.exec("DROP TRIGGER fail_audio_duplicate"); }
  assert.match(result.errors[0]?.error || "", /simulated audio consolidation failure/);
  assert.equal(fs.existsSync(f.source), true);
  assert.equal((dbModule.db.prepare("SELECT track_file_id FROM LyricFiles WHERE id=?").get(id) as {track_file_id:number}).track_file_id,f.sourceId);
  assert.equal((await import("./file-mutation-journal.js")).FileMutationJournal.hasPending(),false);
});

test("audio duplicate destination replacement after staging restores the source", async () => {
  const f = seedAudioDuplicate();
  const { FileMutationJournal } = await import("./file-mutation-journal.js");
  const move = FileMutationJournal.move;
  FileMutationJournal.move = async id => {
    const staged = await move.call(FileMutationJournal,id);
    fs.writeFileSync(f.destination,"external replacement");
    return staged;
  };
  let result;
  try { result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameFiles([f.sourceId]); }
  finally { FileMutationJournal.move=move; }
  assert.match(result.errors[0]?.error || "", /audio or ownership changed/);
  assert.equal(fs.existsSync(f.source),true);
  assert.equal(dbModule.db.prepare("SELECT id FROM TrackFiles WHERE id=?").get(f.sourceId) != null,true);
  assert.equal(FileMutationJournal.hasPending(),false);
});

function seedConflictingLyrics(destinationContents = "[00:01.00] source") {
  seedCanonicalGraph({ albumTitle: "Album One", trackTitle: "Track One" });
  const musicRoot = configModule.Config.getMusicPath();
  const albumDir = path.join(musicRoot, "Artist One", "Album One");
  const importDir = path.join(musicRoot, "Artist One", "Imports");
  fs.mkdirSync(albumDir, { recursive: true });
  fs.mkdirSync(importDir, { recursive: true });

  const audioPath = path.join(albumDir, "01 - Track One.flac");
  const sourceLyricPath = path.join(importDir, "track-one.lrc");
  const destinationLyricPath = path.join(albumDir, "01 - Track One.lrc");
  fs.writeFileSync(audioPath, "audio");
  fs.writeFileSync(sourceLyricPath, "[00:01.00] source");
  fs.writeFileSync(destinationLyricPath, destinationContents);
  const audioId = upsertCanonicalAudioFile({
    filePath: audioPath,
    libraryRoot: musicRoot,
    librarySlot: "stereo",
  });

  const lyricId = Number((dbModule.db.prepare(`
    INSERT INTO LyricFiles (
      artist_id, track_file_id, relative_path, file_path, library_root,
      extension, library_slot,
      canonical_artist_mbid, canonical_release_group_mbid,
      canonical_release_mbid, canonical_track_mbid,
      canonical_recording_mbid, needs_rename
    ) VALUES (
    'artist-one-mbid', ?, ?, ?, ?, 'lrc', 'stereo',
      'artist-one-mbid', 'release-group-mbid-1',
      'release-mbid-1', 'track-mbid-1',
      'recording-mbid-1', 1
    )
    RETURNING id
  `).get(
    audioId,
    path.relative(musicRoot, sourceLyricPath),
    sourceLyricPath,
    musicRoot,
  ) as { id: number }).id);

  return { audioId, lyricId, importDir, sourceLyricPath, destinationLyricPath };
}

test("rename keeps a different lyric beside the existing one instead of blocking", async () => {
  const seeded = seedConflictingLyrics("[00:01.00] a different transcription");
  const result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameFiles([seeded.audioId]);
  const kept = path.join(path.dirname(seeded.destinationLyricPath), "01 - Track One (2).lrc");
  assert.equal(result.conflicts, 0);
  assert.equal(result.errors.length, 0);
  assert.equal(fs.existsSync(seeded.sourceLyricPath), false);
  assert.equal(fs.readFileSync(kept, "utf8"), "[00:01.00] source");
  assert.equal(fs.readFileSync(seeded.destinationLyricPath, "utf8"), "[00:01.00] a different transcription");
  assert.equal((dbModule.db.prepare("SELECT file_path FROM LyricFiles WHERE id = ?")
    .get(seeded.lyricId) as { file_path: string }).file_path, kept);
});

test("rename removes identical duplicate lyrics and prunes their abandoned folder", async () => {
  const seeded = seedConflictingLyrics();
  const result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameFiles([seeded.audioId]);
  assert.equal(result.conflicts, 0);
  assert.equal(result.errors.length, 0);
  assert.equal(result.cleanedDirectories, 1);
  assert.equal(fs.existsSync(seeded.sourceLyricPath), false);
  assert.equal(fs.existsSync(seeded.importDir), false);
  assert.equal(fs.readFileSync(seeded.destinationLyricPath, "utf8"), "[00:01.00] source");
  assert.equal(dbModule.db.prepare("SELECT id FROM LyricFiles WHERE id = ?").get(seeded.lyricId), undefined);
});

test("duplicate cleanup restores its staged source when the retained file changes", async () => {
  const seeded = seedConflictingLyrics();
  const { FileMutationJournal } = await import("./file-mutation-journal.js");
  const originalMove = FileMutationJournal.move;
  FileMutationJournal.move = async (id: string) => {
    const staged = await originalMove.call(FileMutationJournal, id);
    fs.writeFileSync(seeded.destinationLyricPath, "new retained transcription");
    return staged;
  };
  let result: Awaited<ReturnType<typeof renameTrackFileServiceModule.RenameTrackFileService.executeRenameFiles>>;
  try {
    result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameFiles([seeded.audioId]);
  } finally {
    FileMutationJournal.move = originalMove;
  }
  assert.match(result.errors[0]?.error || "", /changed before deletion/);
  assert.equal(fs.readFileSync(seeded.sourceLyricPath, "utf8"), "[00:01.00] source");
  assert.equal(fs.readFileSync(seeded.destinationLyricPath, "utf8"), "new retained transcription");
  assert.equal((dbModule.db.prepare("SELECT file_path FROM LyricFiles WHERE id = ?")
    .get(seeded.lyricId) as { file_path: string }).file_path, seeded.sourceLyricPath);
  assert.equal(FileMutationJournal.hasPending(), false);
});

for (const identical of [true, false]) {
  test(`rename ${identical ? "removes identical" : "preserves different"} tracked album cover collision`, async () => {
    seedCanonicalGraph({ albumTitle: "Album One", trackTitle: "Track One" });
    const root = configModule.Config.getMusicPath();
    const source = path.join(root, "Artist One", "Imports", "cover.jpg");
    const destination = path.join(root, "Artist One", "Album One", "cover.jpg");
    for (const file of [source, destination]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, file === source || identical ? "selected original cover" : "alternate original cover");
      libraryFilesModule.LibraryFilesService.upsertLibraryFile({
        fileStat: null,
        artistId: "1", albumId: null, mediaId: null, filePath: file,
        libraryRoot: root, fileType: "cover", librarySlot: "stereo",
        canonicalArtistMbid: "artist-one-mbid", canonicalReleaseGroupMbid: "release-group-mbid-1",
        canonicalReleaseMbid: "release-mbid-1",
      });
    }
    const sourceRow = dbModule.db.prepare("SELECT id FROM MetadataFiles WHERE file_path = ?")
      .get(source) as { id: number };
    const result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameFiles([10_000_000 + sourceRow.id]);
    assert.equal(result.errors.length, 0);
    assert.equal(result.conflicts, identical ? 0 : 1);
    assert.equal(fs.existsSync(source), !identical);
    assert.equal(Boolean(dbModule.db.prepare("SELECT id FROM MetadataFiles WHERE id = ?").get(sourceRow.id)), !identical);
    assert.equal(fs.readFileSync(destination, "utf8"), identical ? "selected original cover" : "alternate original cover");
  });
}

// The stale-row branch only exists where both spellings resolve to one
// directory entry (case-insensitive mounts such as Windows/macOS/SMB). On a
// case-sensitive filesystem the two spellings are separate entries and the
// canonical row is a genuine DB conflict, so the premise cannot be built.
function filesystemFoldsCase(dir: string): boolean {
  fs.mkdirSync(dir, { recursive: true });
  const probe = path.join(dir, `.CaseProbe-${process.pid}`);
  fs.writeFileSync(probe, "");
  try {
    return fs.existsSync(probe.toLowerCase().replace(dir.toLowerCase(), dir));
  } finally {
    fs.rmSync(probe, { force: true });
  }
}

test("case-only cover rename drops the stale row when the canonical path is already registered", async (t) => {
  if (!filesystemFoldsCase(configModule.Config.getMusicPath())) {
    t.skip("requires a case-insensitive filesystem");
    return;
  }
  seedCanonicalGraph({ albumTitle: "Album One", trackTitle: "Track One" });
  const root = configModule.Config.getMusicPath();
  const stalePath = path.join(root, "Artist One", "album one", "cover.jpg");
  const canonicalPath = path.join(root, "Artist One", "Album One", "cover.jpg");
  fs.mkdirSync(path.dirname(stalePath), { recursive: true });
  fs.writeFileSync(stalePath, "cover-bytes");
  const insert = dbModule.db.prepare(`
    INSERT INTO MetadataFiles (
      artist_id, relative_path, file_path, library_root, extension, type, file_type,
      canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid
    ) VALUES ('1', ?, ?, ?, 'jpg', 'AlbumImage', 'cover', 'artist-one-mbid', 'release-group-mbid-1', 'release-mbid-1')
  `);
  const stale = insert.run(path.relative(root, stalePath), stalePath, root);
  const occupant = insert.run(path.relative(root, canonicalPath), canonicalPath, root);

  const result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameFiles([
    10_000_000 + Number(stale.lastInsertRowid),
  ]);

  assert.equal(result.errors.length, 0, result.errors.map((error) => error.error).join("; "));
  assert.equal(result.conflicts, 0);
  assert.equal(fs.existsSync(canonicalPath), true);
  assert.equal(fs.readFileSync(canonicalPath, "utf8"), "cover-bytes");
  assert.equal(dbModule.db.prepare("SELECT id FROM MetadataFiles WHERE id = ?").get(stale.lastInsertRowid), undefined);
  assert.equal(
    (dbModule.db.prepare("SELECT file_path FROM MetadataFiles WHERE id = ?").get(occupant.lastInsertRowid) as { file_path: string }).file_path,
    canonicalPath,
  );
  assert.ok(fs.readdirSync(path.join(root, "Artist One")).includes("Album One"));
});

test("a failed duplicate-sidecar commit restores the staged source sidecar", async () => {
  const { audioId, lyricId, importDir, sourceLyricPath, destinationLyricPath } = seedConflictingLyrics();

  dbModule.db.exec(`
    CREATE TRIGGER fail_duplicate_sidecar_commit
    BEFORE DELETE ON LyricFiles
    WHEN OLD.id = ${lyricId}
    BEGIN
      SELECT RAISE(ABORT, 'simulated duplicate sidecar database failure');
    END;
  `);

  let result: Awaited<ReturnType<typeof renameTrackFileServiceModule.RenameTrackFileService.executeRenameFiles>>;
  try {
    result = await renameTrackFileServiceModule.RenameTrackFileService.executeRenameFiles([audioId]);
  } finally {
    dbModule.db.exec("DROP TRIGGER IF EXISTS fail_duplicate_sidecar_commit");
  }
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0]?.error || "", /simulated duplicate sidecar database failure/);

  assert.equal(fs.existsSync(sourceLyricPath), true);
  assert.equal(fs.existsSync(destinationLyricPath), true);
  assert.equal(
    (dbModule.db.prepare("SELECT file_path FROM LyricFiles WHERE id = ?")
      .get(lyricId) as { file_path: string }).file_path,
    sourceLyricPath,
  );
  assert.deepEqual(
    fs.readdirSync(importDir).filter((name) => name.includes(".discogenius-delete-")),
    [],
  );
});

test("RenameTrackFileService supports albumId and editionId scopes without column errors", () => {
  const previewsByAlbum = renameTrackFileServiceModule.RenameTrackFileService.getRenamePreviews({ albumId: "f227498f-7faa-465c-9b3b-a60656034a7d" });
  assert.equal(Array.isArray(previewsByAlbum), true);

  const statusByAlbum = renameTrackFileServiceModule.RenameTrackFileService.getRenameStatus({ albumId: "f227498f-7faa-465c-9b3b-a60656034a7d" });
  assert.equal(typeof statusByAlbum.total, "number");

  const previewsByEdition = renameTrackFileServiceModule.RenameTrackFileService.getRenamePreviews({ editionId: "edition-test-123" });
  assert.equal(Array.isArray(previewsByEdition), true);

  const statusByEdition = renameTrackFileServiceModule.RenameTrackFileService.getRenameStatus({ editionId: "edition-test-123" });
  assert.equal(typeof statusByEdition.total, "number");
});

test("rename waits for another database writer without failing or blocking timers", async () => {
  const seeded = seedTrackedFile();
  const row = dbModule.db.prepare("SELECT id FROM TrackFiles WHERE provider_id = ?").get("100") as { id: number };
  let release!: () => void;
  let acquired!: () => void;
  const ready = new Promise<void>(resolve => { acquired = resolve; });
  const blocker = dbModule.withSqliteWriteGateAsyncForTests(() => {
    acquired();
    return new Promise<void>(resolve => { release = resolve; });
  }, "test:catalog-writer");
  await ready;
  let settled = false;
  const rename = renameTrackFileServiceModule.RenameTrackFileService.executeRenameFiles([row.id]);
  void rename.then(() => { settled = true; }, () => { settled = true; });
  try {
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(settled, false, "rename must wait for the writer rather than fail");
  } finally {
    release();
    await blocker;
  }
  const result = await rename;
  assert.equal(result.renamed, 1);
  assert.deepEqual(result.errors, []);
  const stored = dbModule.db.prepare("SELECT file_path FROM TrackFiles WHERE id = ?").get(row.id) as { file_path: string };
  assert.equal(path.resolve(stored.file_path), path.resolve(seeded.expectedPath));
  assert.equal(fs.existsSync(stored.file_path), true);
});

test("an Atmos file moves out of the stereo library only when the edition's track has a stereo file there", async () => {
  const { db } = dbModule;
  seedCanonicalGraph();
  const musicRoot = configModule.Config.getMusicPath();
  const spatialRoot = configModule.Config.getSpatialPath();
  const service = renameTrackFileServiceModule.RenameTrackFileService;
  const atmosPath = path.join(musicRoot, "Artist One", "Imports", "song-atmos.m4a");
  const stereoPath = path.join(musicRoot, "Artist One", "Imports", "song.flac");
  fs.mkdirSync(path.dirname(atmosPath), { recursive: true });
  fs.writeFileSync(atmosPath, "atmos");
  const atmosId = upsertCanonicalAudioFile({ filePath: atmosPath, libraryRoot: musicRoot, librarySlot: "spatial", quality: "DOLBY_ATMOS" });
  const expectedRoot = () => {
    const expected = service.getRenamePreviews({ artistId: "1" }).find((item) => item.file_path === atmosPath)?.expected_path || "";
    return expected.startsWith(spatialRoot) ? "spatial" : "music";
  };
  assert.equal(expectedRoot(), "music");

  fs.writeFileSync(stereoPath, "stereo");
  upsertCanonicalAudioFile({ filePath: stereoPath, libraryRoot: musicRoot, librarySlot: "stereo" });
  assert.equal(expectedRoot(), "spatial");
  fs.rmSync(stereoPath);
  assert.equal(expectedRoot(), "music", "a stereo row without its file does not count");
  fs.writeFileSync(stereoPath, "stereo");

  const destination = String(service.getRenamePreviews({ artistId: "1" }).find((item) => item.file_path === atmosPath)?.expected_path);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, "already here");
  await service.executeRenameArtist({ artistId: "1" });
  assert.equal(fs.readFileSync(destination, "utf8"), "already here");
  assert.equal(fs.readFileSync(atmosPath, "utf8"), "atmos");

  fs.rmSync(destination);
  await service.executeRenameArtist({ artistId: "1" });
  assert.equal(fs.readFileSync(destination, "utf8"), "atmos");
  assert.deepEqual(db.prepare("SELECT file_path, library_id FROM TrackFiles WHERE id = ?").get(atmosId), {
    file_path: destination,
    library_id: (db.prepare("SELECT id FROM Libraries WHERE root_path = ?").get(spatialRoot) as { id: number }).id,
  });
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM TrackFiles").get() as { n: number }).n, 2);
});

test("a duplicate whose twin is gone from disk is the only copy and is not deleted", async () => {
  seedCanonicalGraph();
  const musicRoot = configModule.Config.getMusicPath();
  const service = renameTrackFileServiceModule.RenameTrackFileService;
  const only = path.join(musicRoot, "Artist One", "Moved", "song.flac");
  fs.mkdirSync(path.dirname(only), { recursive: true });
  fs.writeFileSync(only, "audio");
  upsertCanonicalAudioFile({ filePath: only, libraryRoot: musicRoot, librarySlot: "stereo", providerId: "1" });
  const expected = String(service.getRenamePreviews({ artistId: "1" })[0].expected_path);
  upsertCanonicalAudioFile({ filePath: expected, libraryRoot: musicRoot, librarySlot: "stereo", providerId: "2" });

  await service.executeRenameArtist({ artistId: "1" });
  assert.equal(fs.readFileSync(only, "utf8"), "audio");
});

test("the rename preview lists every file that is not in place, and none that is", async () => {
  const { default: router } = await import("../../routes/library-files.js");
  const { sourcePath, expectedPath } = seedTrackedFile();
  const preview = async (query: Record<string, string>) => {
    const layer = (router as any).stack.find((entry: any) => entry.route?.path === "/rename/preview" && entry.route.methods.get);
    const res = { statusCode: 200, body: undefined as any, status(code: number) { this.statusCode = code; return this; }, json(body: unknown) { this.body = body; return this; } };
    await layer.route.stack[0].handle({ query }, res);
    return res;
  };

  const root = configModule.Config.getMusicPath();
  const columns = (dbModule.db.prepare("SELECT name FROM pragma_table_info('TrackFiles') WHERE name NOT IN ('id', 'file_path', 'relative_path')")
    .pluck().all() as string[]).join(", ");
  const addAnother = dbModule.db.prepare(`
    INSERT INTO TrackFiles (file_path, relative_path, ${columns}) SELECT ?, ?, ${columns} FROM TrackFiles WHERE file_path = ?
  `);
  for (let index = 0; index < 600; index += 1) addAnother.run(path.join(root, `copy-${index}.flac`), `copy-${index}.flac`, sourcePath);
  const all = (await preview({ artistId: "1" })).body.items as Array<{ file_path: string }>;
  assert.equal(all.length, 601);
  assert.equal(all.some((item) => item.file_path === sourcePath), true);

  dbModule.db.prepare("DELETE FROM TrackFiles WHERE file_path <> ?").run(sourcePath);
  fs.mkdirSync(path.dirname(expectedPath), { recursive: true });
  fs.renameSync(sourcePath, expectedPath);
  dbModule.db.prepare("UPDATE TrackFiles SET file_path = ?, relative_path = ?").run(expectedPath, path.relative(root, expectedPath));
  assert.deepEqual((await preview({ artistId: "1" })).body.items, []);
  assert.equal((await preview({})).statusCode, 400);
});

test("executeRenameFiles does not AB-BA deadlock with a concurrent tagger holding the HDD I/O permit on a colliding media-file-lock lane", async () => {
  const { Worker } = await import("node:worker_threads");
  const { fileURLToPath } = await import("node:url");
  const {
    albumFolderLane,
    configureHddIoLimit,
    diskAdmissionSnapshot,
    diskAdmissionWorkerData,
    DISK_ADMISSION_OWNER_KEY,
    hddIoLimit,
    releaseExitedDiskAdmissionOwner,
    withDiskAdmissionCommand,
  } = await import("../commands/disk-admission.js");
  const {
    mediaFileLockWorkerData,
    MEDIA_FILE_LOCK_OWNER_KEY,
    releaseExitedMediaFileOwner,
  } = await import("./media-file-lock.js");
  const { normalizeResolvedPath } = await import("./path-utils.js");

  const { musicRoot, sourcePath, expectedPath } = seedTrackedFile();
  const row = dbModule.db.prepare("SELECT id FROM TrackFiles WHERE file_path = ?").get(sourcePath) as { id: number };

  const mediaLane = (file: string): number => {
    let hash = 2166136261;
    for (const char of normalizeResolvedPath(file)) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
    return (hash >>> 0) % 256 + 1;
  };
  const renameFolderLanes = new Set([albumFolderLane(path.dirname(sourcePath)), albumFolderLane(path.dirname(expectedPath))]);
  const targetMediaLane = mediaLane(sourcePath);
  let otherFolder = "";
  let collidingFile = "";
  for (let i = 0; i < 50000; i += 1) {
    const candidateFolder = path.join(musicRoot, `Other Artist ${i}`, "Other Album");
    if (renameFolderLanes.has(albumFolderLane(candidateFolder))) continue;
    const candidateFile = path.join(candidateFolder, `01 - Track ${i}.flac`);
    if (mediaLane(candidateFile) === targetMediaLane) {
      otherFolder = candidateFolder;
      collidingFile = candidateFile;
      break;
    }
  }
  assert.ok(collidingFile, "must find a file on a different album folder lane with a colliding media-file-lock lane");

  const previousLimit = hddIoLimit();
  configureHddIoLimit(1);
  const diskData = diskAdmissionWorkerData();
  const fileLockData = mediaFileLockWorkerData();
  const diskEntry = fileURLToPath(new URL("../commands/disk-admission.ts", import.meta.url));
  const mediaLockEntry = fileURLToPath(new URL("./media-file-lock.ts", import.meta.url));

  const taggerWorker = new Worker(`
    require("tsx/cjs");
    const { parentPort, workerData } = require("node:worker_threads");
    const { withAlbumFolder, withHddIoPermit } = require(workerData.diskEntry);
    const { withMediaFileLock } = require(workerData.mediaLockEntry);
    let releaseGo = () => {};
    const go = new Promise((resolve) => { releaseGo = resolve; });
    parentPort.on("message", (msg) => { if (msg === "go") releaseGo(); });
    const meta = { role: "other", commandId: 56882, reason: "reconcile lyrics" };
    withAlbumFolder(workerData.otherFolder, meta, () =>
      withHddIoPermit(meta, async () => {
        parentPort.postMessage("permit-held");
        await go;
        await withMediaFileLock(workerData.collidingFile, async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
      }),
    ).then(() => parentPort.postMessage("done"))
     .catch((error) => parentPort.postMessage({ error: String(error) }));
  `, {
    eval: true,
    workerData: { ...diskData, ...fileLockData, diskEntry, mediaLockEntry, otherFolder, collidingFile },
  });

  try {
    assert.deepEqual(await once(taggerWorker, "message"), ["permit-held"]);
    const renamePromise = withDiskAdmissionCommand(58364, () =>
      renameTrackFileServiceModule.RenameTrackFileService.executeRenameFiles([row.id]));
    const waitStart = Date.now();
    while (!diskAdmissionSnapshot().waits.some((wait) => wait.kind === "io") && Date.now() - waitStart < 1000) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const ioWait = diskAdmissionSnapshot().waits.find((wait) => wait.kind === "io");
    assert.equal(ioWait?.commandId, 58364, "rename wait must report the live command id instead of 0");

    const workerDone = once(taggerWorker, "message");
    taggerWorker.postMessage("go");

    const outcome = await Promise.race([
      Promise.all([workerDone, renamePromise]).then(([workerMsg, renameResult]) => ({ status: "ok" as const, workerMsg, renameResult })),
      new Promise<{ status: "deadlock" }>((resolve) => setTimeout(() => resolve({ status: "deadlock" }), 2000)),
    ]);

    assert.equal(outcome.status, "ok", `rename and tagger deadlocked: ${JSON.stringify(diskAdmissionSnapshot())}`);
    assert.deepEqual(outcome.workerMsg, ["done"]);
    assert.equal(outcome.renameResult.renamed, 1);
    assert.equal(fs.existsSync(expectedPath), true);
  } finally {
    await taggerWorker.terminate();
    releaseExitedDiskAdmissionOwner(Number(diskData[DISK_ADMISSION_OWNER_KEY]));
    releaseExitedMediaFileOwner(Number(fileLockData[MEDIA_FILE_LOCK_OWNER_KEY]));
    configureHddIoLimit(previousLimit);
  }
});
