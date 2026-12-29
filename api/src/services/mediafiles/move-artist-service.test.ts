import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { seedAcceptedProviderTrackMatch } from "../../test-support/normalized-provider-fixtures.js";
import { seedTestLibrary } from "../../test-support/library-fixtures.js";
import { seedLibraryArtistMonitoring } from "../../test-support/active-schema-fixture.js";
import { stampArtistLibraryPath, resolveArtistMetadataId } from "../music/managed-artists.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-move-artist-service-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let configModule: typeof import("../config/config.js");
let libraryFilesModule: typeof import("./library-files.js");
let moveArtistServiceModule: typeof import("./move-artist-service.js");
let queueModule: typeof import("../commands/command-queue-manager.js");
let validationModule: typeof import("../../utils/request-validation.js");

function writeTestConfig() {
  const config = configModule.readConfig();
  config.path.music_path = path.join(tempDir, "library", "music");
  config.path.spatial_path = path.join(tempDir, "library", "spatial");
  config.path.video_path = path.join(tempDir, "library", "videos");
  config.naming.artist_folder = "{artistName}";
  config.naming.album_track_path_single = "{albumTitle}/{trackNumber00} - {trackTitle}";
  config.naming.album_track_path_multi = "{albumTitle}/Disc {volumeNumber0}/{trackNumber00} - {trackTitle}";
  configModule.writeConfig(config);
}

function seedArtistTrack(params?: { artistPath?: string; fileName?: string }) {
  const artistPath = params?.artistPath ?? "Old Artist";
  const fileName = params?.fileName ?? "01 - Track One.flac";
  const musicRoot = configModule.Config.getMusicPath();
  const trackDir = path.join(musicRoot, artistPath, "Album One");
  const trackPath = path.join(trackDir, fileName);

  fs.mkdirSync(trackDir, { recursive: true });
  fs.writeFileSync(trackPath, "test-audio");

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)").run("artist-one-mbid", "Artist One");
  seedLibraryArtistMonitoring(dbModule.db, "artist-one-mbid");
  const artistMetadataId = resolveArtistMetadataId("artist-one-mbid");
  assert.ok(artistMetadataId != null);
  stampArtistLibraryPath(artistMetadataId, artistPath, true);

  // Canonical graph + provider availability (naming resolves from these).
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title, primary_type, first_release_date) VALUES (?, ?, ?, ?, ?)")
    .run("rg-one", "artist-one-mbid", "Album One", "Album", "2024-01-01");
  dbModule.db.prepare(`INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, media_count, track_count, date)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run("rel-one", "rg-one", "artist-one-mbid", "Album One", 1, 1, "2024-01-01");
  dbModule.db.prepare("INSERT INTO Recordings (mbid, title, artist_mbid, length_ms) VALUES (?, ?, ?, ?)")
    .run("rec-one", "Track One", "artist-one-mbid", 180000);
  dbModule.db.prepare(`INSERT INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, number, title)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run("trk-one", "rel-one", "rec-one", 1, 1, "1", "Track One");
  dbModule.db.prepare(`INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'release', '10', 'Album One')`).run();
  dbModule.db.prepare(`INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'track', '100', 'Track One')`).run();
  seedAcceptedProviderTrackMatch(dbModule.db, {
    provider: "tidal",
    providerEditionId: "10",
    providerTrackId: "100",
    releaseMbid: "rel-one",
    trackMbid: "trk-one",
  });

  libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "artist-one-mbid",
    albumId: "10",
    mediaId: "100",
    filePath: trackPath,
    libraryRoot: musicRoot,
    fileType: "track",
  });

  return { musicRoot, trackPath };
}

before(async () => {
  fs.mkdirSync(path.join(tempDir, "library", "music"), { recursive: true });
  fs.mkdirSync(path.join(tempDir, "library", "spatial"), { recursive: true });
  fs.mkdirSync(path.join(tempDir, "library", "videos"), { recursive: true });

  dbModule = await import("../../database.js");
  dbModule.initDatabase();

  configModule = await import("../config/config.js");
  libraryFilesModule = await import("./library-files.js");
  moveArtistServiceModule = await import("./move-artist-service.js");
  queueModule = await import("../commands/command-queue-manager.js");
  validationModule = await import("../../utils/request-validation.js");

  writeTestConfig();
});

beforeEach(() => {
  const { db } = dbModule;
  db.prepare("DELETE FROM commands").run();
  db.prepare("DELETE FROM MetadataFiles").run();
  db.prepare("DELETE FROM TrackFiles").run();
  db.prepare("DELETE FROM ProviderItems").run();
  db.prepare("DELETE FROM Tracks").run();
  db.prepare("DELETE FROM Recordings").run();
  db.prepare("DELETE FROM AlbumEditions").run();
  db.prepare("DELETE FROM Albums").run();
  db.prepare("DELETE FROM LibraryArtists").run();
  db.prepare("DELETE FROM ArtistMetadata").run();
  db.prepare("DELETE FROM LibraryArtists").run();
  db.prepare("DELETE FROM ArtistMetadata").run();
  db.prepare("DELETE FROM Libraries").run();

  fs.rmSync(path.join(tempDir, "library"), { recursive: true, force: true });
  fs.mkdirSync(path.join(tempDir, "library", "music"), { recursive: true });
  fs.mkdirSync(path.join(tempDir, "library", "spatial"), { recursive: true });
  fs.mkdirSync(path.join(tempDir, "library", "videos"), { recursive: true });

  writeTestConfig();
  seedTestLibrary(db, { name: "Move Stereo", rootPath: configModule.Config.getMusicPath() });
  seedTestLibrary(db, { name: "Move Spatial", rootPath: configModule.Config.getSpatialPath() });
  seedTestLibrary(db, { name: "Move Video", rootPath: configModule.Config.getVideoPath() });
});

after(() => {
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("moveArtist changes the stored folder and produces an artist-scoped rename plan", () => {
  seedArtistTrack();

  const result = moveArtistServiceModule.MoveArtistService.moveArtist({
    artistId: "artist-one-mbid",
    path: "Artist One",
    moveFiles: false,
  });

  assert.ok(result);
  assert.equal(result?.changed, true);
  assert.equal(result?.oldPath, "Old Artist");
  assert.equal(result?.path, "Artist One");
  assert.equal(result?.moveFilesQueued, false);
  assert.equal(result?.renameStatus.renameNeeded, 1);

  const artist = dbModule.db.prepare("SELECT path FROM LibraryArtists la JOIN ArtistMetadata am ON am.id = la.artist_metadata_id WHERE am.mbid = ?").get("artist-one-mbid") as { path: string };
  assert.equal(artist.path, "Artist One");

  // getRenameStatus is read-only (no expected_path writes); the plan lives on renameStatus.
  const sample = result?.renameStatus.sample[0];
  assert.ok(sample?.expected_path?.includes(path.join("Artist One", "Album One", "01 - Track One.flac")));
  assert.equal(sample?.needs_rename, true);
});

test("moveArtist queues MoveArtist when moveFiles is requested", () => {
  seedArtistTrack();

  const result = moveArtistServiceModule.MoveArtistService.moveArtist({
    artistId: "artist-one-mbid",
    path: "Artist Prime",
    moveFiles: true,
  });

  assert.ok(result);
  assert.equal(result?.moveFilesQueued, true);
  assert.ok(result?.commandId);

  const job = dbModule.db.prepare(`
    SELECT name, ref_id as refId
    FROM commands
    WHERE id = ?
  `).get(result?.commandId) as { name: string; refId: string };

  assert.equal(job.name, queueModule.CommandNames.MoveArtist);
  assert.equal(job.refId, "artist-one-mbid");
});

test("moveArtist can rebuild the artist path from the current naming template", () => {
  seedArtistTrack({ artistPath: "Artist One" });
  const config = configModule.readConfig();
  config.naming.artist_folder = "{artistName} [{artistMbId}]";
  configModule.writeConfig(config);

  const result = moveArtistServiceModule.MoveArtistService.moveArtist({
    artistId: "artist-one-mbid",
    applyNamingTemplate: true,
    moveFiles: true,
  });

  assert.ok(result);
  assert.equal(result?.path, "Artist One [artist-one-mbid]");
  assert.equal(result?.moveFilesQueued, true);
  assert.ok(result?.commandId);
});

test("executeMoveArtistJob moves the artist folder and rebases tracked file paths", async () => {
  const seeded = seedArtistTrack();

  moveArtistServiceModule.MoveArtistService.moveArtist({
    artistId: "artist-one-mbid",
    path: "Artist Prime",
    moveFiles: true,
  });

  const result = await moveArtistServiceModule.MoveArtistService.executeMoveArtistJob({
    artistId: "artist-one-mbid",
    sourcePath: "Old Artist",
    destinationPath: "Artist Prime",
  });

  const movedTrackPath = path.join(seeded.musicRoot, "Artist Prime", "Album One", "01 - Track One.flac");
  const trackedFile = dbModule.db.prepare(`
    SELECT file_path as filePath, relative_path as relativePath, expected_path as expectedPath, needs_rename as needsRename
    FROM TrackFiles
    WHERE provider = ? AND provider_entity_type = ? AND provider_id = ?
  `).get("tidal", "track", "100") as {
    filePath: string;
    relativePath: string;
    expectedPath: string;
    needsRename: number;
  };

  assert.equal(result.movedRoots, 1);
  assert.equal(result.updatedFiles, 1);
  assert.equal(fs.existsSync(seeded.trackPath), false);
  assert.equal(fs.existsSync(movedTrackPath), true);
  assert.equal(trackedFile.filePath, movedTrackPath);
  assert.equal(trackedFile.relativePath, path.join("Artist Prime", "Album One", "01 - Track One.flac"));
  assert.equal(trackedFile.expectedPath, movedTrackPath);
  assert.equal(trackedFile.needsRename, 0);
});

test("executeMoveArtistJob rolls back the stored artist path when the destination already exists", async () => {
  const seeded = seedArtistTrack();
  const conflictingDir = path.join(seeded.musicRoot, "Artist Prime");

  fs.mkdirSync(conflictingDir, { recursive: true });
  fs.writeFileSync(path.join(conflictingDir, "keep.txt"), "existing");

  moveArtistServiceModule.MoveArtistService.moveArtist({
    artistId: "artist-one-mbid",
    path: "Artist Prime",
    moveFiles: true,
  });

  await assert.rejects(
    () => moveArtistServiceModule.MoveArtistService.executeMoveArtistJob({
      artistId: "artist-one-mbid",
      sourcePath: "Old Artist",
      destinationPath: "Artist Prime",
    }),
  );

  const artist = dbModule.db.prepare("SELECT path FROM LibraryArtists la JOIN ArtistMetadata am ON am.id = la.artist_metadata_id WHERE am.mbid = ?").get("artist-one-mbid") as { path: string };
  assert.equal(artist.path, "Old Artist");
  assert.equal(fs.existsSync(seeded.trackPath), true);
});

test("executeMoveArtistJob atomically rolls back every file row when sidecar rebasing fails", async () => {
  const seeded = seedArtistTrack();
  const sourceCoverPath = path.join(seeded.musicRoot, "Old Artist", "Album One", "cover.jpg");
  fs.writeFileSync(sourceCoverPath, "cover");
  libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "artist-one-mbid",
    filePath: sourceCoverPath,
    libraryRoot: seeded.musicRoot,
    fileType: "cover",
  });

  moveArtistServiceModule.MoveArtistService.moveArtist({
    artistId: "artist-one-mbid",
    path: "Artist Prime",
    moveFiles: true,
  });

  dbModule.db.exec(`
    CREATE TRIGGER fail_move_sidecar_rebase
    BEFORE UPDATE OF file_path ON MetadataFiles
    BEGIN
      SELECT RAISE(ABORT, 'simulated sidecar rebase failure');
    END;
  `);

  try {
    await assert.rejects(
      () => moveArtistServiceModule.MoveArtistService.executeMoveArtistJob({
        artistId: "artist-one-mbid",
        sourcePath: "Old Artist",
        destinationPath: "Artist Prime",
      }),
      /simulated sidecar rebase failure/,
    );
  } finally {
    dbModule.db.exec("DROP TRIGGER IF EXISTS fail_move_sidecar_rebase");
  }

  const trackRow = dbModule.db.prepare(`
    SELECT file_path AS filePath, relative_path AS relativePath
    FROM TrackFiles
    WHERE provider_id = '100'
  `).get() as { filePath: string; relativePath: string };
  const coverRow = dbModule.db.prepare(`
    SELECT file_path AS filePath, relative_path AS relativePath
    FROM MetadataFiles
    WHERE file_path = ?
  `).get(sourceCoverPath) as { filePath: string; relativePath: string } | undefined;
  const artist = dbModule.db.prepare("SELECT path FROM LibraryArtists la JOIN ArtistMetadata am ON am.id = la.artist_metadata_id WHERE am.mbid = 'artist-one-mbid'")
    .get() as { path: string };

  assert.equal(trackRow.filePath, seeded.trackPath);
  assert.equal(trackRow.relativePath, path.join("Old Artist", "Album One", "01 - Track One.flac"));
  assert.equal(coverRow?.filePath, sourceCoverPath);
  assert.equal(coverRow?.relativePath, path.join("Old Artist", "Album One", "cover.jpg"));
  assert.equal(artist.path, "Old Artist");
  assert.equal(fs.existsSync(seeded.trackPath), true);
  assert.equal(fs.existsSync(sourceCoverPath), true);
  assert.equal(
    fs.existsSync(path.join(seeded.musicRoot, "Artist Prime")),
    false,
  );
});

test("moveArtist rejects overlapping artist folders", () => {
  seedArtistTrack({ artistPath: "Artists/Artist One" });
  dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)
  `).run("artist-two-mbid", "Artist Two");
  seedLibraryArtistMonitoring(dbModule.db, "artist-two-mbid");
  stampArtistLibraryPath(resolveArtistMetadataId("artist-two-mbid")!, "Artists", true);

  assert.throws(
    () => moveArtistServiceModule.MoveArtistService.moveArtist({
      artistId: "artist-one-mbid",
      path: "Artists",
    }),
    validationModule.RequestValidationError,
  );
});

test("moveArtist rejects a folder inside or around the artist's own folder", () => {
  seedArtistTrack({ artistPath: "Pop/Artist One" });
  for (const target of ["Pop/Artist One/Archive", "Pop"]) {
    assert.throws(
      () => moveArtistServiceModule.MoveArtistService.moveArtist({ artistId: "artist-one-mbid", path: target, moveFiles: true }),
      validationModule.RequestValidationError,
    );
  }
  const stored = dbModule.db.prepare("SELECT path FROM LibraryArtists").pluck().get();
  assert.equal(stored, "Pop/Artist One");
});

test("a second artist can't take a folder that differs only by case when the library ignores case", async () => {
  const { setCaseSensitivityOverride } = await import("./path-utils.js");
  const { findArtistPathConflict } = await import("../music/artist-paths.js");
  seedArtistTrack({ artistPath: "Bastille" });
  const root = configModule.Config.getMusicPath();
  try {
    setCaseSensitivityOverride(root, false);
    assert.equal(findArtistPathConflict("BASTILLE"), null);
    setCaseSensitivityOverride(root, true);
    assert.equal(findArtistPathConflict("BASTILLE")?.relation, "same");
  } finally {
    setCaseSensitivityOverride(root, null);
  }
});

test("moving a stored folder uses its exact name, not a cleaned-up one", async () => {
  seedArtistTrack({ artistPath: "R.E.M." });
  const result = await moveArtistServiceModule.MoveArtistService.executeMoveArtistJob({
    artistId: "artist-one-mbid", sourcePath: "R.E.M.", destinationPath: "REM",
  });
  assert.equal(result.movedRoots, 1);
  assert.equal(fs.existsSync(path.join(configModule.Config.getMusicPath(), "REM", "Album One")), true);
});

test("executeMoveArtistJob does not copy+delete the source folder when rename fails with a non-EXDEV error", async (t) => {
  const seeded = seedArtistTrack({ artistPath: "Old Artist" });
  moveArtistServiceModule.MoveArtistService.moveArtist({
    artistId: "artist-one-mbid",
    path: "New Artist",
    moveFiles: true,
  });

  t.mock.method(fs.promises, "rename", async () => {
    const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
    err.code = "EACCES";
    throw err;
  });

  await assert.rejects(
    () => moveArtistServiceModule.MoveArtistService.executeMoveArtistJob({
      artistId: "artist-one-mbid",
      sourcePath: "Old Artist",
      destinationPath: "New Artist",
    }),
    /EACCES/,
  );

  assert.equal(fs.existsSync(seeded.trackPath), true, "source track must survive non-EXDEV rename error");
  assert.equal(fs.existsSync(path.join(seeded.musicRoot, "New Artist")), false, "destination must not be created via fallback copy");
});

test("executeMoveArtistJob handles case-only artist folder rename cleanly on case-insensitive mounts", async (t) => {
  const seeded = seedArtistTrack({ artistPath: "old artist" });
  const sourceDir = path.join(seeded.musicRoot, "old artist");
  const destinationDir = path.join(seeded.musicRoot, "Old Artist");

  moveArtistServiceModule.MoveArtistService.moveArtist({
    artistId: "artist-one-mbid",
    path: "Old Artist",
    moveFiles: true,
  });

  // Simulate case-insensitive ZFS: existsSync and lstatSync on destinationDir alias sourceDir.
  const origExists = fs.existsSync.bind(fs);
  const origLstat = fs.lstatSync.bind(fs);
  const origReaddir = fs.promises.readdir.bind(fs.promises);
  t.mock.method(fs, "existsSync", (target: fs.PathLike) => {
    if (path.resolve(String(target)) === path.resolve(destinationDir)) {
      return origExists(sourceDir) || origExists(destinationDir);
    }
    return origExists(target);
  });
  t.mock.method(fs, "lstatSync", ((target: fs.PathLike, options?: any) => {
    if (path.resolve(String(target)) === path.resolve(destinationDir) && !origExists(destinationDir) && origExists(sourceDir)) {
      return origLstat(sourceDir, options);
    }
    return origLstat(target, options);
  }) as typeof fs.lstatSync);
  t.mock.method(fs.promises, "readdir", (async (target: fs.PathLike, options?: any) => {
    if (path.resolve(String(target)) === path.resolve(destinationDir) && !origExists(destinationDir) && origExists(sourceDir)) {
      return origReaddir(sourceDir, options);
    }
    return origReaddir(target, options);
  }) as typeof fs.promises.readdir);

  const result = await moveArtistServiceModule.MoveArtistService.executeMoveArtistJob({
    artistId: "artist-one-mbid",
    sourcePath: "old artist",
    destinationPath: "Old Artist",
  });

  assert.equal(result.movedRoots, 1);
  assert.equal(result.updatedFiles, 1);
  assert.equal(origExists(path.join(destinationDir, "Album One", "01 - Track One.flac")), true);
});

test("executeMoveArtistJob rebases files in bounded chunks, yields, stats asynchronously, and rolls back committed chunks on failure", async (t) => {
  const seeded = seedArtistTrack({ artistPath: "Old Artist" });
  const albumDir = path.join(seeded.musicRoot, "Old Artist", "Album One");
  for (let i = 2; i <= 5; i += 1) {
    const p = path.join(albumDir, `0${i} - Track ${i}.flac`);
    fs.writeFileSync(p, `audio-${i}`);
    libraryFilesModule.LibraryFilesService.upsertLibraryFile({
      fileStat: null,
      artistId: "artist-one-mbid",
      provider: "tidal",
      providerEntityType: "track",
      providerId: String(100 + i),
      filePath: p,
      libraryRoot: seeded.musicRoot,
      fileType: "track",
      quality: "LOSSLESS",
    });
  }
  const coverPath = path.join(albumDir, "cover.jpg");
  fs.writeFileSync(coverPath, "cover");
  libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "artist-one-mbid",
    filePath: coverPath,
    libraryRoot: seeded.musicRoot,
    fileType: "cover",
  });

  moveArtistServiceModule.MoveArtistService.moveArtist({
    artistId: "artist-one-mbid",
    path: "Artist Bounded",
    moveFiles: true,
  });

  let statSyncCalls = 0;
  const origStatSync = fs.statSync.bind(fs);
  const origStatAsync = fs.promises.stat.bind(fs.promises);
  let statAsyncCalls = 0;
  t.mock.method(fs, "statSync", ((...args: Parameters<typeof fs.statSync>) => {
    const p = String(args[0]);
    if (p.includes("Artist Bounded") && p.endsWith(".flac")) statSyncCalls += 1;
    return origStatSync(...args);
  }) as typeof fs.statSync);
  t.mock.method(fs.promises, "stat", (async (...args: Parameters<typeof fs.promises.stat>) => {
    const p = String(args[0]);
    if (p.includes("Artist Bounded") && p.endsWith(".flac")) statAsyncCalls += 1;
    return origStatAsync(...args);
  }) as typeof fs.promises.stat);

  let yields = 0;
  let interleavedWriterRan = false;
  const result = await moveArtistServiceModule.MoveArtistService.executeMoveArtistJob({
    artistId: "artist-one-mbid",
    sourcePath: "Old Artist",
    destinationPath: "Artist Bounded",
    rebaseChunkSize: 2,
    yieldToEventLoop: async () => {
      yields += 1;
      if (yields === 3) {
        await dbModule.withSqliteWriteGate(() => {
          interleavedWriterRan = true;
        }, "test:interleaved-writer");
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  });

  assert.equal(result.updatedFiles, 6);
  assert.equal(statSyncCalls, 0, "rebase must not call fs.statSync inside the write gate");
  assert.equal(statAsyncCalls, 5, "rebase must stat every moved TrackFile asynchronously");
  assert.ok(yields >= 4, `expected yields between roots and rebase chunks, got ${yields}`);
  assert.equal(interleavedWriterRan, true, "peer writer must be able to acquire write gate between chunks");

  dbModule.db.exec(`
    CREATE TRIGGER fail_move_sidecar_bounded
    BEFORE UPDATE OF file_path ON MetadataFiles
    BEGIN
      SELECT RAISE(ABORT, 'bounded rollback trigger');
    END;
  `);
  moveArtistServiceModule.MoveArtistService.moveArtist({
    artistId: "artist-one-mbid",
    path: "Artist RolledBack",
    moveFiles: true,
  });
  try {
    await assert.rejects(
      () => moveArtistServiceModule.MoveArtistService.executeMoveArtistJob({
        artistId: "artist-one-mbid",
        sourcePath: "Artist Bounded",
        destinationPath: "Artist RolledBack",
        rebaseChunkSize: 2,
      }),
      /bounded rollback trigger/,
    );
  } finally {
    dbModule.db.exec("DROP TRIGGER IF EXISTS fail_move_sidecar_bounded");
  }

  const paths = dbModule.db.prepare("SELECT file_path FROM TrackFiles ORDER BY id").pluck().all() as string[];
  assert.equal(paths.length, 5);
  for (const p of paths) {
    assert.ok(p.includes("Artist Bounded"), `expected committed chunks to roll back to Artist Bounded, got ${p}`);
  }
  const coverRow = dbModule.db.prepare("SELECT file_path FROM MetadataFiles").pluck().get() as string;
  assert.ok(coverRow.includes("Artist Bounded"));
  assert.equal(fs.existsSync(path.join(seeded.musicRoot, "Artist Bounded", "Album One", "01 - Track One.flac")), true);
});

