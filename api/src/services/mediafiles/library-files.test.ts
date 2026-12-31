import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { seedLibraryArtistMonitoring } from "../../test-support/active-schema-fixture.js";
import { seedTestLibrary } from "../../test-support/library-fixtures.js";
import { seedAcceptedProviderTrackMatch } from "../../test-support/normalized-provider-fixtures.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-library-files-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let configModule: typeof import("../config/config.js");
let libraryFilesModule: typeof import("./library-files.js");
let artistPathsModule: typeof import("../music/artist-paths.js");
let downloadStateModule: typeof import("../download/download-state.js");
let libraryStatsModule: typeof import("../music/library-stats-query-service.js");
let libraryScanModule: typeof import("./library-scan.js");
let audioLibraryPathModule: typeof import("./audio-library-path.js");
let artistStatisticsModule: typeof import("../music/artist-statistics-service.js");
let extraFileServiceModule: typeof import("../extras/files/extra-file-service.js");
let managedArtistsModule: typeof import("../music/managed-artists.js");


function seedCatalogArtist(options: {
  mbid: string;
  name: string;
  path?: string | null;
  monitored?: boolean;
}): { metadataId: number; mbid: string } {
  dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name)
    VALUES (?, ?)
    ON CONFLICT(mbid) DO UPDATE SET name = excluded.name
  `).run(options.mbid, options.name);
  const { artistMetadataId } = seedLibraryArtistMonitoring(dbModule.db, options.mbid, {
    monitored: options.monitored !== false,
  });
  if (options.path) {
    managedArtistsModule.stampArtistLibraryPath(artistMetadataId, options.path, true);
  }
  return { metadataId: artistMetadataId, mbid: options.mbid };
}

function requireCatalogArtistId(mbidOrKey: string): number {
  const id = managedArtistsModule.resolveArtistMetadataId(mbidOrKey);
  if (id == null) throw new Error(`missing ArtistMetadata for ${mbidOrKey}`);
  return id;
}

function writeTestConfig(overrides?: {
  artistFolder?: string;
  albumTrackPathSingle?: string;
  createEmptyArtistFolders?: boolean;
  includeSpatial?: boolean;
  includeVideos?: boolean;
}) {
  const config = configModule.readConfig();
  config.path.music_path = path.join(tempDir, "library", "music");
  config.path.spatial_path = path.join(tempDir, "library", "spatial");
  config.path.video_path = path.join(tempDir, "library", "videos");
  if (overrides?.artistFolder) {
    config.naming.artist_folder = overrides.artistFolder;
  }
  if (overrides?.albumTrackPathSingle) {
    config.naming.album_track_path_single = overrides.albumTrackPathSingle;
  }
  if (overrides?.createEmptyArtistFolders !== undefined) {
    config.path.create_empty_artist_folders = overrides.createEmptyArtistFolders;
  }
  if (overrides?.includeSpatial !== undefined) {
    config.filtering.include_spatial = overrides.includeSpatial;
  }
  if (overrides?.includeVideos !== undefined) {
    config.filtering.include_videos = overrides.includeVideos;
  }
  configModule.writeConfig(config);
}

function seedLibraryReleaseSelection(options: {
  key: string;
  releaseGroupMbid: string;
  releaseMbid: string;
  monitored: boolean;
  spatial?: boolean;
  rootPath?: string;
}): number {
  const { db } = dbModule;
  const metadataProfileName = `Library Files ${options.key}`;
  db.prepare(`
    INSERT OR IGNORE INTO MetadataProfiles (name, release_type_policy)
    VALUES (?, '{}')
  `).run(metadataProfileName);
  const metadataProfile = db.prepare(`
    SELECT id FROM MetadataProfiles WHERE name = ?
  `).get(metadataProfileName) as { id: number };

  let qualityProfile: { id: number };
  if (options.spatial) {
    const qualityProfileName = `Library Files Spatial ${options.key}`;
    db.prepare(`
      INSERT OR IGNORE INTO quality_profiles (
        name, upgrade_allowed, cutoff, items, allowed_source_formats,
        preference_order, continue_upgrades, fallback_policy,
        output_format, transcode_policy
      ) VALUES (?, 0, 'DOLBY_ATMOS', '["DOLBY_ATMOS"]', '["spatial"]',
        '["spatial"]', 0, 'best_allowed', '{"codec":"preserve"}', 'preserve')
    `).run(qualityProfileName);
    qualityProfile = db.prepare(`
      SELECT id FROM quality_profiles WHERE name = ?
    `).get(qualityProfileName) as { id: number };
  } else {
    qualityProfile = db.prepare(`
      SELECT id
      FROM quality_profiles
      WHERE NOT EXISTS (
        SELECT 1
        FROM json_each(COALESCE(quality_profiles.allowed_source_formats, '[]')) allowed
        WHERE allowed.value = 'spatial'
      )
      ORDER BY id
      LIMIT 1
    `).get() as { id: number };
  }

  const rootPath = options.rootPath ?? path.join(tempDir, "normalized-libraries", options.key);
  db.prepare(`
    INSERT OR IGNORE INTO Libraries (
      name, root_path, metadata_profile_id, quality_profile_id, enabled
    ) VALUES (?, ?, ?, ?, 1)
  `).run(`Library Files ${options.key}`, rootPath, metadataProfile.id, qualityProfile.id);
  const library = db.prepare(`
    SELECT id FROM Libraries WHERE root_path = ?
  `).get(rootPath) as { id: number };
  const releaseGroup = db.prepare(`
    SELECT id FROM Albums WHERE mbid = ?
  `).get(options.releaseGroupMbid) as { id: number };
  const release = db.prepare(`
    SELECT id FROM AlbumEditions WHERE mbid = ?
  `).get(options.releaseMbid) as { id: number };

  // Unmonitored means no row at all — there is no monitored column to set to 0.
  if (options.monitored) {
    db.prepare(`
      INSERT INTO LibraryAlbums (
        library_id, release_group_id, selection_mode, locked, curation_version
      ) VALUES (?, ?, 'auto', 0, 1)
    `).run(library.id, releaseGroup.id);
  }
  db.prepare(`
    INSERT INTO LibraryEditions (
      library_id, edition_id, selection_mode, curation_version
    ) VALUES (?, ?, 'auto', 1)
  `).run(library.id, release.id);
  return library.id;
}

before(async () => {
  fs.mkdirSync(path.join(tempDir, "library", "music"), { recursive: true });
  fs.mkdirSync(path.join(tempDir, "library", "spatial"), { recursive: true });
  fs.mkdirSync(path.join(tempDir, "library", "videos"), { recursive: true });

  dbModule = await import("../../database.js");
  dbModule.initDatabase();
  managedArtistsModule = await import("../music/managed-artists.js");

  configModule = await import("../config/config.js");
  libraryFilesModule = await import("./library-files.js");
  artistPathsModule = await import("../music/artist-paths.js");
  downloadStateModule = await import("../download/download-state.js");
  libraryStatsModule = await import("../music/library-stats-query-service.js");
  libraryScanModule = await import("./library-scan.js");
  audioLibraryPathModule = await import("./audio-library-path.js");
  artistStatisticsModule = await import("../music/artist-statistics-service.js");
  extraFileServiceModule = await import("../extras/files/extra-file-service.js");

  writeTestConfig();
});

beforeEach(() => {
  const { db } = dbModule;
  db.prepare("DELETE FROM LyricFiles").run();
  db.prepare("DELETE FROM MetadataFiles").run();
  db.prepare("DELETE FROM ExtraFiles").run();
  db.prepare("DELETE FROM TrackFiles").run();
  // Candidate plans outlive the monitored rows now, so the reset has to
  // drop them explicitly instead of relying on a cascade.
  db.prepare("DELETE FROM AcquisitionPlanTracks").run();
  db.prepare("DELETE FROM AcquisitionPlanSources").run();
  db.prepare("DELETE FROM AcquisitionPlans").run();
  db.prepare("DELETE FROM LibraryEditions").run();
  db.prepare("DELETE FROM LibraryAlbums").run();
  db.prepare("DELETE FROM LibraryArtists").run();
  db.prepare("DELETE FROM ProviderItems").run();
  db.prepare("DELETE FROM Tracks").run();
  db.prepare("DELETE FROM Recordings").run();
  db.prepare("DELETE FROM AlbumEditions").run();
  db.prepare("DELETE FROM Albums").run();
  db.prepare("DELETE FROM LibraryArtists").run();
  db.prepare("DELETE FROM ArtistMetadata").run();

  libraryStatsModule?.LibraryStatsQueryService.clearCache();

  writeTestConfig();
});

after(() => {
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("one physical sidecar can be owned by two libraries sharing a root", () => {
  const { db } = dbModule;
  const metadataProfile = db.prepare(`
    SELECT id FROM MetadataProfiles ORDER BY id LIMIT 1
  `).get() as { id: number };
  const qualityProfiles = db.prepare(`
    SELECT id FROM quality_profiles ORDER BY id LIMIT 2
  `).all() as Array<{ id: number }>;
  assert.equal(qualityProfiles.length, 2);

  const sharedRoot = path.join(tempDir, "shared-sidecar-root");
  fs.mkdirSync(sharedRoot, { recursive: true });
  const coverPath = path.join(sharedRoot, "Artist", "Album", "cover.jpg");
  fs.mkdirSync(path.dirname(coverPath), { recursive: true });
  fs.writeFileSync(coverPath, "cover");

  const insertLibrary = db.prepare(`
    INSERT INTO Libraries (name, root_path, metadata_profile_id, quality_profile_id)
    VALUES (?, ?, ?, ?)
    RETURNING id
  `);
  const lossless = insertLibrary.get(
    "Shared sidecar lossless",
    sharedRoot,
    metadataProfile.id,
    qualityProfiles[0].id,
  ) as { id: number };
  const lossy = insertLibrary.get(
    "Shared sidecar lossy",
    sharedRoot,
    metadataProfile.id,
    qualityProfiles[1].id,
  ) as { id: number };

  seedCatalogArtist({ mbid: "shared-sidecar-artist", name: "Shared Sidecar Artist" });

  const firstId = libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "shared-sidecar-artist",
    libraryId: lossless.id,
    albumId: "shared-sidecar-album",
    filePath: coverPath,
    libraryRoot: sharedRoot,
    fileType: "cover",
  });
  const secondId = libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "shared-sidecar-artist",
    libraryId: lossy.id,
    albumId: "shared-sidecar-album",
    filePath: coverPath,
    libraryRoot: sharedRoot,
    fileType: "cover",
  });

  assert.equal(secondId, firstId);
  assert.deepEqual(
    extraFileServiceModule.ExtraFileService.libraryIds("MetadataFiles", firstId),
    [lossless.id, lossy.id],
  );

  const firstRelease = extraFileServiceModule.ExtraFileService.releaseLibrary(
    "MetadataFiles",
    firstId,
    lossless.id,
  );
  assert.equal(firstRelease.mayDeletePhysicalFile, false);
  assert.deepEqual(firstRelease.remainingLibraryIds, [lossy.id]);
  assert.equal(fs.existsSync(coverPath), true);

  const finalRelease = extraFileServiceModule.ExtraFileService.releaseLibrary(
    "MetadataFiles",
    firstId,
    lossy.id,
  );
  assert.equal(finalRelease.mayDeletePhysicalFile, true);
  assert.deepEqual(finalRelease.remainingLibraryIds, []);
});

test("active-schema upsert refuses media and sidecar rows outside the owning Library root", () => {
  const { db } = dbModule;
  const ownedRoot = path.join(tempDir, "containment-owned-root");
  const outsideRoot = path.join(tempDir, "containment-outside-root");
  const outsideTrack = path.join(outsideRoot, "escaped.flac");
  const outsideCover = path.join(outsideRoot, "cover.jpg");
  fs.mkdirSync(outsideRoot, { recursive: true });
  fs.writeFileSync(outsideTrack, "audio");
  fs.writeFileSync(outsideCover, "image");

  const libraryId = seedTestLibrary(db, {
    name: "Containment gate",
    rootPath: ownedRoot,
  });
  seedCatalogArtist({ mbid: "containment-artist", name: "Containment Artist" });

  for (const [filePath, fileType] of [
    [outsideTrack, "track"],
    [outsideCover, "cover"],
  ] as const) {
    assert.throws(
      () => libraryFilesModule.LibraryFilesService.upsertLibraryFile({
        fileStat: null,
        artistId: "containment-artist",
        libraryId,
        filePath,
        libraryRoot: ownedRoot,
        fileType,
      }),
      /outside (?:the )?library root/i,
    );
  }

  assert.equal(
    (db.prepare("SELECT COUNT(*) AS count FROM TrackFiles").get() as { count: number }).count,
    0,
  );
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS count FROM MetadataFiles").get() as { count: number }).count,
    0,
  );
});

test("playable files fail closed when a shared root has no explicit library", () => {
  const { db } = dbModule;
  const metadataProfile = db.prepare(`
    SELECT id FROM MetadataProfiles ORDER BY id LIMIT 1
  `).get() as { id: number };
  const qualityProfiles = db.prepare(`
    SELECT id FROM quality_profiles ORDER BY id LIMIT 2
  `).all() as Array<{ id: number }>;
  const sharedRoot = path.join(tempDir, "ambiguous-playable-root");
  const trackPath = path.join(sharedRoot, "Artist", "Album", "01 - Track.flac");
  fs.mkdirSync(path.dirname(trackPath), { recursive: true });
  fs.writeFileSync(trackPath, "audio");

  const insertLibrary = db.prepare(`
    INSERT INTO Libraries (name, root_path, metadata_profile_id, quality_profile_id)
    VALUES (?, ?, ?, ?)
  `);
  insertLibrary.run(
    "Ambiguous playable A",
    sharedRoot,
    metadataProfile.id,
    qualityProfiles[0].id,
  );
  insertLibrary.run(
    "Ambiguous playable B",
    sharedRoot,
    metadataProfile.id,
    qualityProfiles[1].id,
  );

  seedCatalogArtist({ mbid: "ambiguous-playable-artist", name: "Ambiguous Playable Artist" });

  assert.throws(
    () => libraryFilesModule.LibraryFilesService.upsertLibraryFile({
      fileStat: null,
      artistId: "ambiguous-playable-artist",
      filePath: trackPath,
      libraryRoot: sharedRoot,
      fileType: "track",
    }),
    /multiple enabled libraries share the requested root.*provide libraryId/u,
  );
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS count FROM TrackFiles WHERE file_path = ?")
      .get(trackPath) as { count: number }).count,
    0,
  );
});

test("computeExpectedPath keeps the stored artist folder canonical when naming changes", () => {
  writeTestConfig({
    artistFolder: "{artistName} [{artistMbId}]",
    albumTrackPathSingle: "{albumTitle}/{trackNumber00} - {trackTitle}",
  });

  seedCatalogArtist({ mbid: "artist-mbid-1", name: "Queen", path: "Queen (legacy-folder)" });

  // Canonical graph (post-DB-alignment: naming resolves from canonical tables).
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title, primary_type, first_release_date) VALUES (?, ?, ?, ?, ?)")
    .run("rg-mbid-1", "artist-mbid-1", "A Night at the Opera", "Album", "1975-11-21");
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, media_count, track_count, date)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run("release-mbid-1", "rg-mbid-1", "artist-mbid-1", "A Night at the Opera", 1, 1, "1975-11-21");
  dbModule.db.prepare("INSERT INTO Recordings (mbid, title, artist_mbid) VALUES (?, ?, ?)")
    .run("recording-mbid-1", "Bohemian Rhapsody", "artist-mbid-1");
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, number, title)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run("track-mbid-1", "release-mbid-1", "recording-mbid-1", 1, 1, "1", "Bohemian Rhapsody");
  // Provider availability mapped to the canonical ids (no legacy ProviderAlbums/ProviderMedia rows).
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'release', '10', 'A Night at the Opera')
  `).run();
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'track', '100', 'Bohemian Rhapsody')
  `).run();
  seedAcceptedProviderTrackMatch(dbModule.db, {
    provider: "tidal",
    providerEditionId: "10",
    providerTrackId: "100",
    releaseMbid: "release-mbid-1",
    trackMbid: "track-mbid-1",
  });

  const expected = libraryFilesModule.LibraryFilesService.computeExpectedPath({
    id: 500,
    artist_metadata_id: requireCatalogArtistId("artist-mbid-1"),
    album_id: "10" as unknown as number,
    media_id: "100" as unknown as number,
    canonical_artist_mbid: "artist-mbid-1",
    canonical_release_group_mbid: "rg-mbid-1",
    canonical_release_mbid: "release-mbid-1",
    canonical_track_mbid: "track-mbid-1",
    canonical_recording_mbid: "recording-mbid-1",
    provider: "tidal",
    provider_entity_type: "track",
    provider_id: "100",
    library_slot: "stereo",
    file_path: path.join(tempDir, "legacy", "Queen", "old.flac"),
    relative_path: null,
    library_root: "music",
    file_type: "track",
    extension: "flac",
  });

  const expectedRoot = path.join(configModule.Config.getMusicPath(), "Queen (legacy-folder)");
  assert.ok(expected.expectedPath);
  assert.ok(expected.expectedPath?.startsWith(expectedRoot));
  assert.ok(!expected.expectedPath?.includes("Queen [artist-mbid-1]"));
});

test("computeExpectedPath prefers canonical release-group and track metadata over provider naming", () => {
  writeTestConfig({
    albumTrackPathSingle: "{albumTitle}/{trackNumber00} - {trackTitle}",
  });

  seedCatalogArtist({ mbid: "artist-mbid-1", name: "Queen", path: "Queen" });
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title, primary_type) VALUES (?, ?, ?, ?)")
    .run("rg-mbid-1", "artist-mbid-1", "Canonical Group Title", "Album");
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, media_count, track_count)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("release-mbid-1", "rg-mbid-1", "artist-mbid-1", "Edition-Specific Title", 1, 1);
  dbModule.db.prepare("INSERT INTO Recordings (mbid, title) VALUES (?, ?)")
    .run("recording-mbid-1", "Canonical Recording");
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, number, title)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run("track-mbid-1", "release-mbid-1", "recording-mbid-1", 1, 7, "7", "Canonical Track Title");
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'release', '10', 'provider Album Title')
  `).run();
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'track', '100', 'provider Track Title')
  `).run();

  const expected = libraryFilesModule.LibraryFilesService.computeExpectedPath({
    id: 500,
    artist_metadata_id: requireCatalogArtistId("artist-mbid-1"),
    album_id: "10" as unknown as number,
    media_id: "100" as unknown as number,
    file_path: path.join(tempDir, "legacy.flac"),
    relative_path: null,
    library_root: "music",
    library_slot: "stereo",
    file_type: "track",
    extension: "flac",
    canonical_artist_mbid: "artist-mbid-1",
    canonical_release_group_mbid: "rg-mbid-1",
    canonical_release_mbid: "release-mbid-1",
    canonical_track_mbid: "track-mbid-1",
    canonical_recording_mbid: "recording-mbid-1",
    provider: "tidal",
    provider_entity_type: "track",
    provider_id: "100",
  });

  assert.equal(
    expected.expectedPath,
    path.join(configModule.Config.getMusicPath(), "Queen", "Canonical Group Title", "07 - Canonical Track Title.flac"),
  );
});

test("a spatial file in a folder shared with stereo carries its format in its name", () => {
  const unifiedRoot = path.join(tempDir, "library", "unified");

  assert.equal(
    audioLibraryPathModule.renderAudioRelativePathForLibrary({
      relativePath: path.join("Album", "01 - Example Track"),
      quality: "DOLBY_ATMOS",
      musicRoot: unifiedRoot,
      spatialRoot: unifiedRoot,
    }),
    path.join("Album", "01 - Example Track [Dolby Atmos]"),
  );

  assert.equal(
    audioLibraryPathModule.renderAudioRelativePathForLibrary({
      relativePath: path.join("Album", "01 - Example Track"),
      quality: "DOLBY_ATMOS",
      musicRoot: unifiedRoot,
      spatialRoot: path.join(tempDir, "library", "spatial"),
    }),
    path.join("Album", "01 - Example Track"),
  );

  assert.equal(
    audioLibraryPathModule.renderAudioRelativePathForLibrary({
      relativePath: path.join("Album", "01 - Example Track"),
      quality: "LOSSLESS",
      musicRoot: unifiedRoot,
      spatialRoot: unifiedRoot,
    }),
    path.join("Album", "01 - Example Track"),
  );
});

test("resolveArtistFolderForPersistence disambiguates same-name artists with numeric suffixes outside the repository layer", () => {
  seedCatalogArtist({ mbid: "1", name: "Phoenix", path: "Phoenix" });

  const resolved = artistPathsModule.resolveArtistFolderForPersistence({
    artistId: "2",
    artistName: "Phoenix",
  });

  assert.equal(resolved, "Phoenix (1)");
});

test("resolveArtistFolderForPersistence prefers MusicBrainz disambiguation for same-name artist collisions", () => {
  seedCatalogArtist({ mbid: "1", name: "Phoenix", path: "Phoenix" });

  const resolved = artistPathsModule.resolveArtistFolderForPersistence({
    artistId: "2",
    artistName: "Phoenix",
    artistDisambiguation: "French band",
  });

  assert.equal(resolved, "Phoenix (French band)");
});

test("ensureEmptyArtistFoldersIfEnabled creates only stereo folders when spatial/video are disabled", () => {
  writeTestConfig({
    createEmptyArtistFolders: true,
    includeSpatial: false,
    includeVideos: false,
  });

  const ensured = artistPathsModule.ensureEmptyArtistFoldersIfEnabled(path.join("Bastille {mbid-artist-mbid-1}"));

  assert.equal(ensured.length, 1);
  assert.ok(fs.existsSync(path.join(configModule.Config.getMusicPath(), "Bastille {mbid-artist-mbid-1}")));
  assert.equal(fs.existsSync(path.join(configModule.Config.getSpatialPath(), "Bastille {mbid-artist-mbid-1}")), false);
  assert.equal(fs.existsSync(path.join(configModule.Config.getVideoPath(), "Bastille {mbid-artist-mbid-1}")), false);
});

test("ensureEmptyArtistFoldersIfEnabled creates spatial and video folders when those features are enabled", () => {
  writeTestConfig({
    createEmptyArtistFolders: true,
    includeSpatial: true,
    includeVideos: true,
  });

  const ensured = artistPathsModule.ensureEmptyArtistFoldersIfEnabled(path.join("Bastille {mbid-artist-mbid-1}"));

  assert.equal(ensured.length, 3);
  assert.ok(fs.existsSync(path.join(configModule.Config.getMusicPath(), "Bastille {mbid-artist-mbid-1}")));
  assert.ok(fs.existsSync(path.join(configModule.Config.getSpatialPath(), "Bastille {mbid-artist-mbid-1}")));
  assert.ok(fs.existsSync(path.join(configModule.Config.getVideoPath(), "Bastille {mbid-artist-mbid-1}")));
});

test("removeEmptyParents prunes nested empty download folders up to the stop directory", () => {
  const downloadRoot = path.join(tempDir, "downloads-prune");
  const jobDir = path.join(downloadRoot, "tidal", "12345", "album", "job_abc");
  fs.mkdirSync(jobDir, { recursive: true });
  fs.rmdirSync(jobDir);

  assert.equal(libraryFilesModule.removeEmptyParents(path.dirname(jobDir), downloadRoot), 3);

  assert.equal(fs.existsSync(path.join(downloadRoot, "tidal", "12345", "album")), false);
  assert.equal(fs.existsSync(path.join(downloadRoot, "tidal", "12345")), false);
  assert.equal(fs.existsSync(path.join(downloadRoot, "tidal")), false);
  assert.ok(fs.existsSync(downloadRoot));
  assert.equal(libraryFilesModule.removeEmptyParents(path.dirname(jobDir), downloadRoot), 0);
});

test("removeEmptyParents prunes empty video job trees under downloads/videos", () => {
  const downloadRoot = path.join(tempDir, "downloads-videos-prune");
  const jobDir = path.join(downloadRoot, "videos", "tidal", "99999", "job_42");
  fs.mkdirSync(jobDir, { recursive: true });
  fs.rmdirSync(jobDir);

  assert.equal(libraryFilesModule.removeEmptyParents(path.dirname(jobDir), downloadRoot), 3);

  assert.equal(fs.existsSync(path.join(downloadRoot, "videos", "tidal", "99999")), false);
  assert.equal(fs.existsSync(path.join(downloadRoot, "videos", "tidal")), false);
  assert.equal(fs.existsSync(path.join(downloadRoot, "videos")), false);
  assert.ok(fs.existsSync(downloadRoot));
});

test("removeEmptyParents never prunes a prefix-sibling outside the stop root", () => {
  const stopRoot = path.join(tempDir, "prune-root");
  const outsideRoot = `${stopRoot}-outside`;
  const outsideNested = path.join(outsideRoot, "nested");
  fs.mkdirSync(stopRoot, { recursive: true });
  fs.mkdirSync(outsideNested, { recursive: true });

  libraryFilesModule.removeEmptyParents(outsideNested, stopRoot);

  assert.equal(fs.existsSync(outsideNested), true);
  assert.equal(fs.existsSync(outsideRoot), true);
});

test("removeEmptyParents preserves a nonempty ancestor and reports only removed folders", () => {
  const root = path.join(tempDir, "prune-nonempty-root");
  const parent = path.join(root, "artist");
  const empty = path.join(parent, "old-album", "disc");
  fs.mkdirSync(empty, { recursive: true });
  fs.writeFileSync(path.join(parent, "artist.nfo"), "owned sidecar");

  assert.equal(libraryFilesModule.removeEmptyParents(empty, root), 2);
  assert.equal(fs.existsSync(empty), false);
  assert.equal(fs.readFileSync(path.join(parent, "artist.nfo"), "utf8"), "owned sidecar");
  assert.equal(fs.existsSync(root), true);
});

test("removeEmptyParents never traverses a directory link to delete outside the root", () => {
  const root = path.join(tempDir, "prune-link-root");
  const outside = path.join(tempDir, "prune-link-outside");
  const outsideEmpty = path.join(outside, "album", "disc");
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outsideEmpty, { recursive: true });
  const alias = path.join(root, "artist");
  fs.symlinkSync(outside, alias, process.platform === "win32" ? "junction" : "dir");

  assert.equal(libraryFilesModule.removeEmptyParents(path.join(alias, "album", "disc"), root), 0);
  assert.equal(fs.existsSync(outsideEmpty), true);
  assert.equal(fs.lstatSync(alias).isSymbolicLink(), true);
  assert.equal(fs.existsSync(root), true);
});

test("removeEmptyParents recognizes the same Windows root with different path casing", { skip: process.platform !== "win32" }, () => {
  const root = path.join(tempDir, "prune-casing-root");
  const empty = path.join(root, "artist", "album");
  fs.mkdirSync(empty, { recursive: true });
  assert.equal(libraryFilesModule.removeEmptyParents(empty, root.toLowerCase()), 2);
  assert.equal(fs.existsSync(root), true);
  assert.equal(libraryFilesModule.removeEmptyParents(root.toUpperCase(), root.toLowerCase()), 0);
  assert.equal(fs.existsSync(root), true);
});

test("resolveArtistFolderForPersistence reuses the canonical folder for provider rows with the same MusicBrainz artist", () => {
  writeTestConfig({ artistFolder: "{artistName} {mbid-{artistMbId}}" });

  seedCatalogArtist({
    mbid: "artist-mbid-1",
    name: "Bastille",
    path: "Bastille {mbid-artist-mbid-1}",
  });

  const resolved = artistPathsModule.resolveArtistFolderForPersistence({
    artistId: 4526830,
    artistName: "Bastille",
    artistMbId: "artist-mbid-1",
  });

  assert.equal(resolved, "Bastille {mbid-artist-mbid-1}");
});

test("resolveArtistFolderForPersistence avoids nested folder collisions for generated artist paths", () => {
  writeTestConfig({ artistFolder: "Artists/{artistName}" });

  seedCatalogArtist({ mbid: "1", name: "Air", path: "Artists" });

  const resolved = artistPathsModule.resolveArtistFolderForPersistence({
    artistId: "2",
    artistName: "Air",
  });

  assert.equal(resolved, path.join("Artists (1)", "Air"));
});

test("shouldReapplyArtistPathTemplate detects legacy generated folders once artist MBIDs exist", () => {
  writeTestConfig({ artistFolder: "{artistName} [{artistMbId}]" });

  const shouldReapply = artistPathsModule.shouldReapplyArtistPathTemplate({
    artistId: "1",
    artistName: "Queen",
    artistMbId: "artist-mbid-1",
    existingPath: "Queen",
  });

  assert.equal(shouldReapply, true);
});

test("shouldReapplyArtistPathTemplate detects obsolete provider-id disambiguators for canonical artists", () => {
  writeTestConfig({ artistFolder: "{artistName} {mbid-{artistMbId}}" });

  const shouldReapply = artistPathsModule.shouldReapplyArtistPathTemplate({
    artistId: 4526830,
    artistName: "Bastille",
    artistMbId: "artist-mbid-1",
    existingPath: "Bastille {mbid-artist-mbid-1} (4526830)",
  });

  assert.equal(shouldReapply, true);
});

test("resolveArtistFolderForIdentityUpdate replaces generated legacy folders after MBID resolution", () => {
  writeTestConfig({ artistFolder: "{artistName} {mbid-{artistMbId}}" });

  const resolved = artistPathsModule.resolveArtistFolderForIdentityUpdate({
    artistId: 4526830,
    artistName: "Bastille",
    artistMbId: "7808accb-6395-4b25-858c-678bbb73896b",
    existingPath: "Bastille",
  });

  assert.equal(resolved.shouldReplaceExistingPath, true);
  assert.equal(resolved.path, "Bastille {mbid-7808accb-6395-4b25-858c-678bbb73896b}");
});

test("resolveArtistFolderForIdentityUpdate preserves custom folders after MBID resolution", () => {
  writeTestConfig({ artistFolder: "{artistName} {mbid-{artistMbId}}" });

  const resolved = artistPathsModule.resolveArtistFolderForIdentityUpdate({
    artistId: 4526830,
    artistName: "Bastille",
    artistMbId: "7808accb-6395-4b25-858c-678bbb73896b",
    existingPath: path.join("Indie", "Bastille"),
  });

  assert.equal(resolved.shouldReplaceExistingPath, false);
  assert.equal(resolved.path, path.join("Indie", "Bastille"));
});

test("upsertLibraryFile stores canonical MusicBrainz and provider identity for imported tracks", () => {
  seedCatalogArtist({ mbid: "artist-mbid-1", name: "Queen", path: "Queen" });
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type)
    VALUES (?, ?, ?, ?)
  `).run("rg-mbid-1", "artist-mbid-1", "A Night at the Opera", "Album");
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, track_count)
    VALUES (?, ?, ?, ?, ?)
  `).run("release-mbid-1", "rg-mbid-1", "artist-mbid-1", "A Night at the Opera", 1);
  dbModule.db.prepare(`
    INSERT INTO Recordings (mbid, title)
    VALUES (?, ?)
  `).run("recording-mbid-1", "Bohemian Rhapsody");
  dbModule.db.prepare(`
    INSERT INTO Tracks (
      mbid, release_mbid, recording_mbid, medium_position, position, number, title
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run("track-mbid-1", "release-mbid-1", "recording-mbid-1", 1, 1, "1", "Bohemian Rhapsody");

  // Provider availability rows supply the streaming identity; TrackFiles links
  // through canonical MBIDs/catalog FKs plus provider provenance.

dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'release', '10', 'A Night at the Opera')
  `).run();
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'track', '100', 'Bohemian Rhapsody')
  `).run();
  seedAcceptedProviderTrackMatch(dbModule.db, {
    provider: "tidal",
    providerEditionId: "10",
    providerTrackId: "100",
    releaseMbid: "release-mbid-1",
    trackMbid: "track-mbid-1",
  });
  const libraryId = seedLibraryReleaseSelection({
    key: "identity-stereo",
    releaseGroupMbid: "rg-mbid-1",
    releaseMbid: "release-mbid-1",
    monitored: true,
    rootPath: configModule.Config.getMusicPath(),
  });

  const filePath = path.join(configModule.Config.getMusicPath(), "Queen", "01 - Bohemian Rhapsody.flac");
  const id = libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    artistId: "artist-mbid-1",
    libraryId,
    albumId: "10",
    mediaId: "100",
    filePath,
    libraryRoot: configModule.Config.getMusicPath(),
    fileType: "track",
    quality: "LOSSLESS",
    // Read before the write section by the importer; the file is not on this disk.
    fileStat: { size: 31_415_926, modifiedAt: "2026-12-06T10:00:00.000Z" },
  });

  assert.deepEqual(
    dbModule.db.prepare("SELECT file_size, modified_at FROM TrackFiles WHERE id = ?").get(id),
    { file_size: 31_415_926, modified_at: "2026-12-06T10:00:00.000Z" },
  );

  const row = dbModule.db.prepare(`
    SELECT
      canonical_artist_mbid,
      canonical_release_group_mbid,
      canonical_release_mbid,
      canonical_track_mbid,
      canonical_recording_mbid,
      provider,
      provider_entity_type,
      provider_id,
      library_slot
    FROM TrackFiles
    WHERE id = ?
  `).get(id) as Record<string, string | null>;

  assert.deepEqual(row, {
    canonical_artist_mbid: "artist-mbid-1",
    canonical_release_group_mbid: "rg-mbid-1",
    canonical_release_mbid: "release-mbid-1",
    canonical_track_mbid: "track-mbid-1",
    canonical_recording_mbid: "recording-mbid-1",
    provider: "tidal",
    provider_entity_type: "track",
    provider_id: "100",
    library_slot: "stereo",
  });

  const stats = downloadStateModule.getReleaseGroupDownloadStatsMap(["rg-mbid-1"]).get("rg-mbid-1");
  assert.equal(stats?.totalTracks, 1);
  assert.equal(stats?.downloadedTracks, 1);
  assert.equal(stats?.isDownloaded, true);
});

test("upsertLibraryFile uses accepted typed matches instead of provider shadow identity", () => {
  seedCatalogArtist({ mbid: "artist-mbid-1", name: "Bastille", path: "Bastille {mbid-artist-mbid-1}" });
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type, secondary_types)
    VALUES (?, ?, ?, ?, ?)
  `).run("release-group-mbid-1", "artist-mbid-1", "Give Me The Future", "album", null);
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, date, country, status, media_count, track_count)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    "legacy-release-mbid",
    "release-group-mbid-1",
    "artist-mbid-1",
    "Give Me The Future",
    "2022-02-04",
    "US",
    "official",
    1,
    1,
    "selected-release-mbid",
    "release-group-mbid-1",
    "artist-mbid-1",
    "Give Me The Future + Dreams Of The Past",
    "2022-08-26",
    "XW",
    "official",
    1,
    1,
  );
  dbModule.db.prepare(`
    INSERT INTO Recordings (mbid, artist_mbid, title, is_video)
    VALUES (?, ?, ?, ?)
  `).run("recording-mbid-1", "artist-mbid-1", "Shut Off The Lights", 0);
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, recording_mbid, release_mbid, medium_position, position, title)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("selected-track-mbid", "recording-mbid-1", "selected-release-mbid", 1, 1, "Shut Off The Lights");
  // Provider availability rows intentionally point at a different provider
  // release so the selected MusicBrainz release-group identity wins.

dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES (?, ?, ?, ?)
  `).run( "tidal", "release", "provider-album-1", "Give Me The Future" );
  // Track offer carries the recording mbid; the selected slot resolves the exact
  // release/track (preferring the selected-release over the offer's legacy release).
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'track', 'provider-track-1', 'Shut Off The Lights')
  `).run();
  seedAcceptedProviderTrackMatch(dbModule.db, {
    provider: "tidal",
    providerEditionId: "provider-album-1",
    providerTrackId: "provider-track-1",
    releaseMbid: "selected-release-mbid",
    trackMbid: "selected-track-mbid",
  });

  const root = configModule.Config.getMusicPath();
  const filePath = path.join(root, "Bastille {mbid-artist-mbid-1}", "Give Me The Future", "01 - Shut Off The Lights.flac");
  const id = libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "artist-mbid-1",
    albumId: "provider-album-1",
    mediaId: "provider-track-1",
    filePath,
    libraryRoot: root,
    fileType: "track",
    quality: "LOSSLESS",
  });

  const row = dbModule.db.prepare(`
    SELECT canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid
    FROM TrackFiles
    WHERE id = ?
  `).get(id) as Record<string, string | null>;

  assert.deepEqual(row, {
    canonical_release_mbid: "selected-release-mbid",
    canonical_track_mbid: "selected-track-mbid",
    canonical_recording_mbid: "recording-mbid-1",
  });
});

test("upsertLibraryFile does not invent provider ids for canonical artist assets", () => {
  seedCatalogArtist({ mbid: "artist-mbid-1", name: "Bastille", path: "Bastille {mbid-artist-mbid-1}" });

  const root = configModule.Config.getMusicPath();
  const filePath = path.join(root, "Bastille {mbid-artist-mbid-1}", "folder.jpg");
  const id = libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "artist-mbid-1",
    albumId: null,
    mediaId: null,
    filePath,
    libraryRoot: root,
    fileType: "cover",
    quality: null,
  });

  const row = dbModule.db.prepare(`
    SELECT provider AS provider, provider_entity_type AS provider_entity_type, provider_id AS provider_id
    FROM MetadataFiles
    WHERE id = ?
  `).get(id) as Record<string, string | null>;

  assert.deepEqual(row, {
    provider: null,
    provider_entity_type: "artist",
    provider_id: null,
  });
});

test("disk scan relinks album covers and renamed lyrics to their provider album and track", () => {
  seedCatalogArtist({ mbid: "artist-mbid-1", name: "Bastille", path: "Bastille {mbid-artist-mbid-1}" });

  const releaseItem = dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES (?, ?, ?, ?)
    RETURNING id
  `).get("tidal", "release", "provider-album-1", "SAVE MY SOUL") as { id: number };
  const trackItem = dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES (?, ?, ?, ?)
    RETURNING id
  `).get("tidal", "track", "provider-track-1", "SAVE MY SOUL") as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ProviderEditionMembers (
      provider_edition_item_id, member_item_id, medium_position, position
    ) VALUES (?, ?, 1, 1)
  `).run(releaseItem.id, trackItem.id);
  // Scope the provider release/track to the managed artist through the typed
  // credit chain, the way real ingestion does.
  dbModule.db.prepare(`
    INSERT OR IGNORE INTO ArtistMetadata (mbid, name) VALUES ('artist-mbid-1', 'Bastille')
  `).run();
  const artistMeta = dbModule.db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = 'artist-mbid-1'")
    .get() as { id: number };
  const artistItem = dbModule.db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title)
    VALUES ('tidal', 'artist', 'provider-artist-1', 'Bastille')
    RETURNING id
  `).get() as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ProviderArtistMatches (
      provider_artist_item_id, artist_id, match_state, decision_source,
      confidence, method, matcher_version
    ) VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(artistItem.id, artistMeta.id);
  for (const itemId of [releaseItem.id, trackItem.id]) {
    dbModule.db.prepare(`
      INSERT INTO ProviderItemCredits (item_id, artist_item_id, ordinal, credited_name)
      VALUES (?, ?, 0, 'Bastille')
    `).run(itemId, artistItem.id);
  }

  const root = configModule.Config.getMusicPath();
  const albumDir = path.join(root, "Bastille {mbid-artist-mbid-1}", "SAVE MY SOUL (2025)");
  const audioPath = path.join(albumDir, "Track 01 - SAVE MY SOUL.flac");
  const lyricPath = path.join(albumDir, "Track 01 - SAVE MY SOUL.txt");
  const coverPath = path.join(albumDir, "cover.jpg");
  fs.mkdirSync(albumDir, { recursive: true });
  fs.writeFileSync(audioPath, "audio");
  fs.writeFileSync(lyricPath, "lyrics");
  fs.writeFileSync(coverPath, "cover");

  libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "artist-mbid-1",
    albumId: "provider-album-1",
    mediaId: "provider-track-1",
    filePath: audioPath,
    libraryRoot: root,
    fileType: "track",
    quality: "LOSSLESS",
  });

  const matchFileToMedia = (libraryScanModule.DiskScanService as any).matchFileToMedia.bind(libraryScanModule.DiskScanService);
  const scanArtistId = "artist-mbid-1";
  assert.deepEqual(matchFileToMedia(coverPath, scanArtistId, "music"), {
    albumId: "provider-album-1",
    mediaId: null,
    fileType: "cover",
    quality: null,
  });
  assert.deepEqual(matchFileToMedia(lyricPath, scanArtistId, "music"), {
    albumId: "provider-album-1",
    mediaId: "provider-track-1",
    fileType: "lyrics",
    quality: null,
  });
});

test("upsertLibraryFile links lyric sidecars through TrackFiles provider identity", () => {
  seedCatalogArtist({ mbid: "1", name: "Queen", path: "Queen" });

  const root = configModule.Config.getMusicPath();
  const albumDir = path.join(root, "Queen", "A Night at the Opera");
  const audioPath = path.join(albumDir, "01 - Bohemian Rhapsody.flac");
  const lyricPath = path.join(albumDir, "01 - Bohemian Rhapsody.lrc");
  fs.mkdirSync(albumDir, { recursive: true });
  fs.writeFileSync(audioPath, "audio");
  fs.writeFileSync(lyricPath, "lyrics");

  const trackFileId = libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "1",
    albumId: "10",
    mediaId: "100",
    filePath: audioPath,
    libraryRoot: root,
    fileType: "track",
    quality: "LOSSLESS",
    provider: "tidal",
    providerEntityType: "track",
    providerId: "100",
    librarySlot: "stereo",
  });

  libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "1",
    albumId: "10",
    mediaId: "100",
    filePath: lyricPath,
    libraryRoot: root,
    fileType: "lyrics",
    quality: "LOSSLESS",
    provider: "tidal",
    providerEntityType: "track",
    providerId: "100",
    librarySlot: "stereo",
  });

  const lyric = dbModule.db.prepare(`
    SELECT canonical_track_mbid AS canonicalTrackMbid,
           canonical_recording_mbid AS canonicalRecordingMbid,
           provider_id AS providerId,
           track_file_id AS trackFileId
    FROM LyricFiles
    WHERE file_path = ?
  `).get(lyricPath) as {
    canonicalTrackMbid: string | null;
    canonicalRecordingMbid: string | null;
    providerId: string | null;
    trackFileId: number | null;
  } | undefined;

  assert.equal(lyric?.canonicalTrackMbid, null);
  assert.equal(lyric?.canonicalRecordingMbid, null);
  assert.equal(lyric?.providerId, "100");
  assert.equal(lyric?.trackFileId, trackFileId);
});

test("upsertLibraryFile preserves distinct physical files sharing a provider resource", () => {
  seedCatalogArtist({ mbid: "1", name: "Queen", path: "Queen" });

const root = configModule.Config.getMusicPath();
  const library = dbModule.db.prepare(`
    SELECT id
    FROM Libraries
    WHERE root_path = ?
    ORDER BY id
    LIMIT 1
  `).get(root) as { id: number };
  const targetPath = path.join(root, "Queen", "01 - Bohemian Rhapsody.flac");
  const stalePath = path.join(root, "Queen", "old.flac");
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, "audio");
  fs.writeFileSync(stalePath, "audio");

  dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, library_id, provider, provider_entity_type, provider_id, library_slot,
      file_path, relative_path, library_root, filename, extension, file_size, file_type, quality
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    requireCatalogArtistId("1"), library.id, "tidal", "track", "101", "stereo", targetPath, path.relative(root, targetPath), root, path.basename(targetPath), "flac", 5, "track", "LOSSLESS",
    requireCatalogArtistId("1"), library.id, "tidal", "track", "100", "stereo", stalePath, path.relative(root, stalePath), root, path.basename(stalePath), "flac", 5, "track", "LOSSLESS",
  );

  const id = libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "1",
    albumId: "10",
    mediaId: "100",
    provider: "tidal",
    providerEntityType: "track",
    providerId: "100",
    filePath: targetPath,
    libraryRoot: root,
    fileType: "track",
    quality: "LOSSLESS",
  });

  const rows = dbModule.db.prepare(`
    SELECT id, provider_id, file_path
    FROM TrackFiles
    ORDER BY id
  `).all() as Array<{ id: number; provider_id: string; file_path: string }>;

  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.id, id);
  assert.equal(rows[0]?.provider_id, "100");
  assert.equal(rows[0]?.file_path, targetPath);
  assert.equal(rows[1]?.provider_id, "100");
  assert.equal(rows[1]?.file_path, stalePath);
  assert.equal(fs.readFileSync(stalePath, "utf8"), "audio");
  assert.equal(libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "1", libraryId: library.id,
    provider: "tidal", providerEntityType: "track", providerId: "100",
    filePath: targetPath, libraryRoot: root, fileType: "track", quality: "LOSSLESS",
  }), id);
  assert.equal((dbModule.db.prepare("SELECT COUNT(*) AS count FROM TrackFiles").get() as { count: number }).count, 2);
});

test("provider copies and their linked lyrics survive across edition folders", () => {
  seedCatalogArtist({ mbid: "edition-copies", name: "Edition Copies" });
  const root = configModule.Config.getMusicPath();
  const linked: Array<{ audioId: number; lyricId: number; lyricPath: string }> = [];
  for (const edition of ["original", "deluxe"]) {
    const audioPath = path.join(root, "Edition Copies", edition, "song.flac");
    const lyricPath = path.join(root, "Edition Copies", edition, "song.lrc");
    fs.mkdirSync(path.dirname(audioPath), { recursive: true });
    fs.writeFileSync(audioPath, edition);
    fs.writeFileSync(lyricPath, edition);
    const common = { artistId: "edition-copies", provider: "tidal", providerEntityType: "track",
      providerId: "shared-provider-track", mediaId: "shared-provider-track", libraryRoot: root };
    const audioId = libraryFilesModule.LibraryFilesService.upsertLibraryFile({
      fileStat: null,
      ...common, fileType: "track", filePath: audioPath,
    });
    const lyricId = libraryFilesModule.LibraryFilesService.upsertLibraryFile({
      fileStat: null,
      ...common, fileType: "lyrics", filePath: lyricPath, trackFileId: audioId,
    });
    linked.push({ audioId, lyricId, lyricPath });
  }
  assert.notEqual(linked[0].audioId, linked[1].audioId);
  for (const file of linked) {
    const row = dbModule.db.prepare("SELECT track_file_id FROM LyricFiles WHERE id = ?")
      .get(file.lyricId) as { track_file_id: number } | undefined;
    assert.equal(row?.track_file_id, file.audioId);
    assert.ok(fs.existsSync(file.lyricPath));
  }
  assert.equal((dbModule.db.prepare("SELECT COUNT(*) AS count FROM TrackFiles").get() as { count: number }).count, 2);
});
test("an exact physical path cannot silently change its owning library", () => {
  seedCatalogArtist({ mbid: "path-owner", name: "Path Owner" });
  const root = path.join(tempDir, "shared-owner-root");
  const firstLibrary = seedTestLibrary(dbModule.db, { name: "Path owner A", rootPath: root });
  const secondLibrary = seedTestLibrary(dbModule.db, { name: "Path owner B", rootPath: root });
  const filePath = path.join(root, "song.flac");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(filePath, "audio");
  const common = { artistId: "path-owner", filePath, libraryRoot: root, fileType: "track" };
  const id = libraryFilesModule.LibraryFilesService.upsertLibraryFile({ ...common, libraryId: firstLibrary, fileStat: null });
  assert.throws(() => libraryFilesModule.LibraryFilesService.upsertLibraryFile({ ...common, libraryId: secondLibrary, fileStat: null }), /already belongs to library/);
  assert.equal((dbModule.db.prepare("SELECT library_id FROM TrackFiles WHERE id = ?").get(id) as { library_id: number }).library_id, firstLibrary);
});
test("a provider-free path upsert returns the exact existing TrackFiles row", () => {
  const { db } = dbModule;
  seedCatalogArtist({ mbid: "exact-row-artist", name: "Exact Row Artist", path: "Exact Row Artist" });
  const root = configModule.Config.getMusicPath();
  const libraryId = seedTestLibrary(db, {
    name: "Exact row identity",
    rootPath: root,
  });
  const firstPath = path.join(root, "Exact Row Artist", "first.flac");
  const unrelatedPath = path.join(root, "Exact Row Artist", "unrelated.flac");
  fs.mkdirSync(path.dirname(firstPath), { recursive: true });
  fs.writeFileSync(firstPath, "first");
  fs.writeFileSync(unrelatedPath, "unrelated");

  const firstId = libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "exact-row-artist",
    libraryId,
    filePath: firstPath,
    libraryRoot: root,
    fileType: "track",
  });
  const unrelatedId = libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "exact-row-artist",
    libraryId,
    filePath: unrelatedPath,
    libraryRoot: root,
    fileType: "track",
  });
  assert.notEqual(firstId, unrelatedId);

  const repeatedId = libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "exact-row-artist",
    libraryId,
    filePath: firstPath,
    libraryRoot: root,
    fileType: "track",
    quality: "LOSSLESS",
  });

  assert.equal(repeatedId, firstId);
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS count FROM TrackFiles WHERE file_path = ?")
      .get(firstPath) as { count: number }).count,
    1,
  );
});

test("upsertLibraryFile keeps stereo and spatial track rows separate for the same canonical track", async () => {
  writeTestConfig({ includeSpatial: true });
  seedCatalogArtist({ mbid: "artist-mbid-1", name: "Queen", path: "Queen" });
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type)
    VALUES (?, ?, ?, ?)
  `).run("rg-mbid-1", "artist-mbid-1", "A Night at the Opera", "Album");
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, track_count)
    VALUES (?, ?, ?, ?, ?)
  `).run("release-mbid-1", "rg-mbid-1", "artist-mbid-1", "A Night at the Opera", 1);
  dbModule.db.prepare(`
    INSERT INTO Recordings (mbid, title)
    VALUES (?, ?)
  `).run("recording-mbid-1", "Bohemian Rhapsody");
  dbModule.db.prepare(`
    INSERT INTO Tracks (
      mbid, release_mbid, recording_mbid, medium_position, position, number, title
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run("track-mbid-1", "release-mbid-1", "recording-mbid-1", 1, 1, "1", "Bohemian Rhapsody");
  // Provider availability rows supply the streaming identity for both slots.
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'release', '10', 'A Night at the Opera')
  `).run();
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'track', '100', 'Bohemian Rhapsody')
  `).run();
  seedAcceptedProviderTrackMatch(dbModule.db, {
    provider: "tidal",
    providerEditionId: "10",
    providerTrackId: "100",
    releaseMbid: "release-mbid-1",
    trackMbid: "track-mbid-1",
  });

  const stereoRoot = configModule.Config.getMusicPath();
  const spatialRoot = configModule.Config.getSpatialPath();
  const stereoLibraryId = seedLibraryReleaseSelection({
    key: "dual-stereo",
    releaseGroupMbid: "rg-mbid-1",
    releaseMbid: "release-mbid-1",
    monitored: true,
    rootPath: stereoRoot,
  });
  const spatialLibraryId = seedLibraryReleaseSelection({
    key: "dual-spatial",
    releaseGroupMbid: "rg-mbid-1",
    releaseMbid: "release-mbid-1",
    monitored: true,
    spatial: true,
    rootPath: spatialRoot,
  });
  const stereoPath = path.join(stereoRoot, "Queen", "A Night at the Opera", "01 - Bohemian Rhapsody.flac");
  const spatialPath = path.join(spatialRoot, "Queen", "A Night at the Opera", "01 - Bohemian Rhapsody.flac");
  fs.mkdirSync(path.dirname(stereoPath), { recursive: true });
  fs.mkdirSync(path.dirname(spatialPath), { recursive: true });
  fs.writeFileSync(stereoPath, "stereo-audio");
  fs.writeFileSync(spatialPath, "spatial-audio");

  const stereoId = libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "artist-mbid-1",
    libraryId: stereoLibraryId,
    albumId: "10",
    mediaId: "100",
    filePath: stereoPath,
    libraryRoot: stereoRoot,
    fileType: "track",
    quality: "LOSSLESS",
    librarySlot: "stereo",
  });
  const spatialId = libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "artist-mbid-1",
    libraryId: spatialLibraryId,
    albumId: "10",
    mediaId: "100",
    filePath: spatialPath,
    libraryRoot: spatialRoot,
    fileType: "track",
    quality: "DOLBY_ATMOS",
    librarySlot: "spatial",
  });

  const rows = dbModule.db.prepare(`
    SELECT id, provider_id, library_slot, file_path
    FROM TrackFiles
    WHERE provider_id = ?
    ORDER BY library_slot
  `).all("100") as Array<{ id: number; provider_id: string; library_slot: string; file_path: string }>;

  assert.notEqual(stereoId, spatialId);
  assert.deepEqual(rows.map((row) => row.library_slot), ["spatial", "stereo"]);
  assert.deepEqual(new Set(rows.map((row) => row.file_path)).size, 2);

  // Statistics are precomputed off the request path now, so refresh the cache
  // before reading the library snapshot (which no longer recomputes on demand).
  artistStatisticsModule.ArtistStatisticsService.refresh();
  libraryStatsModule.LibraryStatsQueryService.clearCache();
  const snapshot = await libraryStatsModule.LibraryStatsQueryService.getSnapshot();
  assert.equal(snapshot.albums.monitored, 1);
  assert.equal(snapshot.albums.downloaded, 1);
  // Dashboard statistics count canonical entities once. Stereo and Spatial
  // create two independent completion requirements for this one Track, not two
  // Tracks in the catalogue.
  assert.equal(snapshot.tracks.monitored, 1);
  assert.equal(snapshot.tracks.downloaded, 1);
  assert.equal(snapshot.files?.total, 2);
});

test("upsertLibraryFile updates exact path identity while preserving distinct sidecars for verified cleanup", () => {
  seedCatalogArtist({ mbid: "1", name: "Queen", path: "Queen" });
const root = configModule.Config.getMusicPath();
  const targetPath = path.join(root, "Queen", "A Night at the Opera", "cover.jpg");
  const stalePath = path.join(root, "Queen", "old-cover.jpg");
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, "cover");
  fs.writeFileSync(stalePath, "cover");

  dbModule.db.prepare(`
    INSERT INTO MetadataFiles (
      artist_id, canonical_release_group_mbid, relative_path, file_path, library_root, extension, type, file_type
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    "1", "11", path.relative(root, targetPath), targetPath, root, "jpg", "AlbumImage", "cover",
    "1", "10", path.relative(root, stalePath), stalePath, root, "jpg", "AlbumImage", "cover"
  );

  const id = libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "1",
    albumId: "10",
    mediaId: null,
    filePath: targetPath,
    libraryRoot: root,
    fileType: "cover",
    quality: null,
    canonicalReleaseGroupMbid: "10",
  });

  const rows = dbModule.db.prepare(`
    SELECT id AS id, canonical_release_group_mbid AS releaseGroupMbid, file_type AS file_type, file_path AS file_path
    FROM MetadataFiles
    ORDER BY id
  `).all() as Array<{ id: number; releaseGroupMbid: string; file_type: string; file_path: string }>;

  assert.equal(rows.length, 2);
  const target = rows.find(row => row.file_path === targetPath);
  assert.equal(target?.id, id);
  assert.equal(target?.releaseGroupMbid, "10");
  assert.equal(target?.file_type, "cover");
  assert.equal(fs.readFileSync(stalePath,"utf8"),"cover");

  const metadataFile = dbModule.db.prepare(`
    SELECT artist_id, canonical_release_group_mbid AS releaseGroupMbid, file_path, file_type, type
    FROM MetadataFiles
    WHERE file_path = ?
  `).get(targetPath) as { artist_id?: string; releaseGroupMbid?: string; file_path?: string; file_type?: string; type?: string } | undefined;

  assert.equal(metadataFile?.artist_id, "1"); // MetadataFiles.artist_id is TEXT key
  assert.equal(metadataFile?.releaseGroupMbid, "10");
  assert.equal(metadataFile?.file_type, "cover");
  assert.equal(metadataFile?.type, "AlbumImage");

  const staleMetadataFile = dbModule.db.prepare(`
    SELECT id
    FROM MetadataFiles
    WHERE file_path = ?
  `).get(stalePath);
  assert.ok(staleMetadataFile);
});

test("tracked sidecars do not collide when providers reuse the same external ID", () => {
  seedCatalogArtist({ mbid: "sidecar-artist", name: "Bastille", path: "Bastille" });

  const root = configModule.Config.getMusicPath();
  const tidalPath = path.join(root, "Bastille", "tidal-shared-id.lrc");
  const spotifyPath = path.join(root, "Bastille", "spotify-shared-id.lrc");
  fs.mkdirSync(path.dirname(tidalPath), { recursive: true });
  fs.writeFileSync(tidalPath, "tidal lyrics");
  fs.writeFileSync(spotifyPath, "spotify lyrics");

  // Each lyric sidecar belongs to a real playable file, the way every
  // production writer supplies one. Ownership of a track-scoped extra is
  // resolved from that file, not from root equality.
  const insertOwner = dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, file_type, library_slot, library_root, library_id,
      file_path, relative_path, filename, extension,
      provider, provider_entity_type, provider_id
    ) VALUES (?, 'track', 'stereo', ?, ?, ?, ?, ?, 'flac', ?, 'track', 'shared-track-id')
    RETURNING id
  `);
  const ownerLibraryId = (dbModule.db.prepare(
    "SELECT id FROM Libraries WHERE root_path = ? ORDER BY id LIMIT 1",
  ).get(root) as { id?: number } | undefined)?.id ?? null;

  for (const [provider, filePath] of [["tidal", tidalPath], ["spotify", spotifyPath]] as const) {
    const audioPath = filePath.replace(/\.lrc$/, ".flac");
    const owner = insertOwner.get(
      requireCatalogArtistId("sidecar-artist"),
      root,
      ownerLibraryId,
      audioPath,
      path.relative(root, audioPath),
      path.basename(audioPath),
      provider,
    ) as { id: number };
    libraryFilesModule.LibraryFilesService.upsertLibraryFile({
      fileStat: null,
      artistId: "sidecar-artist",
      mediaId: "shared-track-id",
      trackFileId: owner.id,
      provider,
      providerEntityType: "track",
      providerId: "shared-track-id",
      filePath,
      libraryRoot: root,
      fileType: "lyrics",
      librarySlot: "stereo",
    });
  }

  const rows = dbModule.db.prepare(`
    SELECT provider, provider_id, file_path
    FROM LyricFiles
    WHERE provider_id = 'shared-track-id'
    ORDER BY provider
  `).all() as Array<{ provider: string; provider_id: string; file_path: string }>;
  assert.deepEqual(rows, [
    { provider: "spotify", provider_id: "shared-track-id", file_path: spotifyPath },
    { provider: "tidal", provider_id: "shared-track-id", file_path: tidalPath },
  ]);
});

/**
 * The inline placement curation would have written for this video.
 *
 * Expected-path no longer derives a destination from relations; it reads the
 * one curation stored. A fixture that wants an inline path has to say so.
 */
function placeVideoInline(input: {
  videoRecordingId: number;
  audioRecordingId: number;
  placementLibraryId: number;
  slot?: "video" | "lyrics";
}): void {
  const trackId = (dbModule.db.prepare(`
    SELECT track.id
    FROM Tracks track
    JOIN Recordings audio ON audio.id = track.recording_id
      OR (audio.mbid IS NOT NULL AND track.recording_mbid = audio.mbid)
    WHERE audio.id = ?
    ORDER BY track.id LIMIT 1
  `).get(input.audioRecordingId) as { id: number } | undefined)?.id;
  if (trackId == null) throw new Error("fixture: no canonical track for the audio recording");
  const videoLibraryId = (dbModule.db.prepare(
    "SELECT id FROM Libraries ORDER BY id LIMIT 1",
  ).get() as { id: number }).id;
  dbModule.db.prepare(`
    INSERT INTO LibraryVideos (
      library_id, video_recording_id, selection_mode, placement_mode,
      placement_library_id, inline_track_id, inline_slot, reason
    ) VALUES (?, ?, 'auto', 'inline', ?, ?, ?, 'test')
    ON CONFLICT(library_id, video_recording_id) DO UPDATE SET
      placement_mode = 'inline',
      placement_library_id = excluded.placement_library_id,
      inline_track_id = excluded.inline_track_id,
      inline_slot = excluded.inline_slot
  `).run(videoLibraryId, input.videoRecordingId, input.placementLibraryId, trackId, input.slot ?? "video");
}

test("computeExpectedPath inline vs separated layouts for video files", () => {
  seedCatalogArtist({ mbid: "artist-mbid-bastille", name: "Bastille", path: "Bastille" });

  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type)
    VALUES (?, ?, ?, ?)
  `).run(
    "rg-mbid-pompeii", "artist-mbid-bastille", "Bad Blood", "Album");

  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, track_count)
    VALUES (?, ?, ?, ?, ?)
  `).run("release-mbid-pompeii", "rg-mbid-pompeii", "artist-mbid-bastille", "Bad Blood", 1);

  dbModule.db.prepare(`
    INSERT INTO Recordings (mbid, title, artist_mbid)
    VALUES (?, ?, ?)
  `).run("recording-mbid-pompeii", "Pompeii", "artist-mbid-bastille");
  const audioRecId = (dbModule.db.prepare("SELECT id FROM Recordings WHERE mbid = ?")
    .get("recording-mbid-pompeii") as { id: number }).id;

  dbModule.db.prepare(`
    INSERT INTO Tracks (
      mbid, release_mbid, recording_mbid, medium_position, position, number, title
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run("track-mbid-pompeii", "release-mbid-pompeii", "recording-mbid-pompeii", 1, 1, "1", "Pompeii");

  const nonspatialLibraryId = seedLibraryReleaseSelection({
    key: "inline-main",
    releaseGroupMbid: "rg-mbid-pompeii",
    releaseMbid: "release-mbid-pompeii",
    monitored: true,
  });

  // The music video is its own canonical recording (is_video=1) surfaced via a
  // video ProviderItem; naming + inline matching resolve from these, not ProviderMedia.
  dbModule.db.prepare(`
    INSERT INTO Recordings (mbid, title, artist_mbid, is_video)
    VALUES (?, ?, ?, 1)
  `).run("video-rec-pompeii", "Pompeii Video", "artist-mbid-bastille");
  const videoRecId = (dbModule.db.prepare("SELECT id FROM Recordings WHERE mbid = ?").get("video-rec-pompeii") as { id: number }).id;
  const videoItem = dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'video', 'video-inline-test', 'Pompeii Video')
    RETURNING id
  `).get() as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ProviderVideoMatches (
      provider_video_item_id, recording_id, match_state, decision_source,
      confidence, method, matcher_version
    ) VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(videoItem.id, videoRecId);
  dbModule.db.prepare(`
    INSERT INTO RecordingRelations (source_recording_id, target_recording_id, relation_type, confidence)
    VALUES (?, ?, 'provider_video_for', 0.98)
  `).run(videoRecId, audioRecId);
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'track', 'track-inline-test', 'Pompeii')
  `).run();

  const config = configModule.readConfig();
  config.path.video_folder_layout = "separated";
  configModule.writeConfig(config);

  const rowVideoSeparated: any = {
    id: 1000,
    artist_metadata_id: requireCatalogArtistId("artist-mbid-bastille"),
    album_id: "album-inline-test",
    media_id: "video-inline-test",
    provider: "tidal",
    provider_entity_type: "video",
    provider_id: "video-inline-test",
    file_path: path.join(tempDir, "library", "videos", "Bastille", "Pompeii Video.mp4"),
    relative_path: null,
    library_root: "videos",
    file_type: "video",
    extension: "mp4",
  };

  const expectedSeparated = libraryFilesModule.LibraryFilesService.computeExpectedPath(rowVideoSeparated);
  // Separated layout: {Video Type} comes from the naming template (no post-render append).
  const expectedSeparatedPath = path.join(tempDir, "library", "videos", "Bastille", "Pompeii Video-video {TIDAL-video-inline-test}.mp4");
  assert.equal(expectedSeparated.expectedPath, expectedSeparatedPath);

  const rowVideoCurrentlyInline = {
    ...rowVideoSeparated,
    file_path: path.join(tempDir, "library", "music", "Bastille", "Bad Blood", "01 - Pompeii-video.mp4"),
    library_root: "music",
  };
  const expectedFromInlineLocation = libraryFilesModule.LibraryFilesService.computeExpectedPath(rowVideoCurrentlyInline);
  assert.equal(
    expectedFromInlineLocation.expectedPath,
    expectedSeparatedPath,
    "separated layout must move an inline file into the video library, not rename it under stereo-music",
  );

  const inlineNfo = {
    ...rowVideoCurrentlyInline,
    file_type: "nfo",
    extension: "nfo",
    file_path: path.join(tempDir, "library", "music", "Bastille", "Bad Blood", "01 - Pompeii-video.nfo"),
  };
  assert.equal(
    libraryFilesModule.LibraryFilesService.computeExpectedPath(inlineNfo).expectedPath,
    expectedSeparatedPath.replace(/mp4$/, "nfo"),
    "the nfo goes back to the video library together with its video",
  );

  const expectedSeparatedThumbnail = libraryFilesModule.LibraryFilesService.computeExpectedPath({
    ...rowVideoSeparated,
    id: 1001,
    file_type: "video_thumbnail",
    extension: "jpg",
  });
  assert.equal(
    expectedSeparatedThumbnail.expectedPath,
    path.join(tempDir, "library", "videos", "Bastille", "Pompeii Video-video {TIDAL-video-inline-test}.jpg"),
  );

  const expectedSeparatedNfo = libraryFilesModule.LibraryFilesService.computeExpectedPath({
    ...rowVideoSeparated,
    id: 1002,
    file_type: "nfo",
    extension: "nfo",
  });
  assert.equal(
    expectedSeparatedNfo.expectedPath,
    path.join(tempDir, "library", "videos", "Bastille", "Pompeii Video-video {TIDAL-video-inline-test}.nfo"),
  );

  config.path.video_folder_layout = "inline";
  configModule.writeConfig(config);
  placeVideoInline({
    videoRecordingId: videoRecId,
    audioRecordingId: audioRecId,
    placementLibraryId: nonspatialLibraryId,
  });

  // The song is wanted but not on disk yet: the video waits in the video library.
  assert.equal(libraryFilesModule.LibraryFilesService.computeExpectedPath(rowVideoSeparated).expectedPath, expectedSeparatedPath);
  assert.equal(libraryFilesModule.LibraryFilesService.computeExpectedPath(rowVideoCurrentlyInline).expectedPath, expectedSeparatedPath);

  dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      id, artist_metadata_id, provider, provider_entity_type, provider_id, library_slot,
      file_path, relative_path, library_root, filename, extension, file_size,
      file_type, quality, library_id, release_group_id, album_edition_id,
      recording_id, canonical_recording_mbid, canonical_release_group_mbid
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    2000, requireCatalogArtistId("artist-mbid-bastille"), "tidal", "track", "track-inline-test", "stereo",
    path.join(tempDir, "library", "music", "Bastille", "Bad Blood", "01 - Pompeii.flac"),
    path.join("Bastille", "Bad Blood", "01 - Pompeii.flac"),
    "music", "01 - Pompeii.flac", "flac", 100, "track", "LOSSLESS",
    nonspatialLibraryId,
    (dbModule.db.prepare("SELECT id FROM Albums WHERE mbid = 'rg-mbid-pompeii'").get() as { id: number }).id,
    (dbModule.db.prepare("SELECT id FROM AlbumEditions WHERE mbid = 'release-mbid-pompeii'").get() as { id: number }).id,
    audioRecId, "recording-mbid-pompeii", "rg-mbid-pompeii",
  );
  dbModule.db.prepare("UPDATE TrackFiles SET track_id = (SELECT id FROM Tracks WHERE mbid = 'track-mbid-pompeii'), canonical_release_mbid = 'release-mbid-pompeii' WHERE id = 2000").run();

  const expectedInlinePath = path.join(tempDir, "library", "music", "Bastille", "Bad Blood", "01 - Pompeii-video.mp4");
  assert.equal(libraryFilesModule.LibraryFilesService.computeExpectedPath(rowVideoSeparated).expectedPath, expectedInlinePath);

  const rowThumbnail: any = {
    id: 1001,
    artist_metadata_id: requireCatalogArtistId("artist-mbid-bastille"),
    album_id: "album-inline-test",
    media_id: "video-inline-test",
    provider: "tidal",
    provider_entity_type: "video",
    provider_id: "video-inline-test",
    file_path: "",
    relative_path: null,
    library_root: "videos",
    file_type: "video_thumbnail",
    extension: "jpg",
  };
  const expectedThumbnail = libraryFilesModule.LibraryFilesService.computeExpectedPath(rowThumbnail);
  const expectedThumbnailPath = path.join(tempDir, "library", "music", "Bastille", "Bad Blood", "01 - Pompeii-video.jpg");
  assert.equal(expectedThumbnail.expectedPath, expectedThumbnailPath);

  const rowNfo: any = {
    id: 1002,
    artist_metadata_id: requireCatalogArtistId("artist-mbid-bastille"),
    album_id: "album-inline-test",
    media_id: "video-inline-test",
    provider: "tidal",
    provider_entity_type: "video",
    provider_id: "video-inline-test",
    file_path: "",
    relative_path: null,
    library_root: "videos",
    file_type: "nfo",
    extension: "nfo",
  };
  const expectedNfo = libraryFilesModule.LibraryFilesService.computeExpectedPath(rowNfo);
  const expectedNfoPath = path.join(tempDir, "library", "music", "Bastille", "Bad Blood", "01 - Pompeii-video.nfo");
  assert.equal(expectedNfo.expectedPath, expectedNfoPath);

  dbModule.db.prepare("INSERT INTO Recordings (mbid, title, artist_mbid, is_video) VALUES (?, ?, ?, 1)")
    .run("video-rec-dup", "Pompeii (Official Video)", "artist-mbid-bastille");
  const dupVideoRecId = (dbModule.db.prepare("SELECT id FROM Recordings WHERE mbid = ?")
    .get("video-rec-dup") as { id: number }).id;
  const dupVideoItem = dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'video', 'video-inline-duplicate', 'Pompeii (Official Video)')
    RETURNING id
  `).get() as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ProviderVideoMatches (
      provider_video_item_id, recording_id, match_state, decision_source,
      confidence, method, matcher_version
    ) VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(dupVideoItem.id, dupVideoRecId);
  dbModule.db.prepare(`
    INSERT INTO RecordingRelations (source_recording_id, target_recording_id, relation_type, confidence)
    VALUES (?, ?, 'provider_video_for', 0.9)
  `).run(dupVideoRecId, audioRecId);

  dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      id, artist_metadata_id, provider, provider_entity_type, provider_id, library_slot,
      file_path, relative_path, library_root, filename, extension, file_size, file_type, quality
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    2001, requireCatalogArtistId("artist-mbid-bastille"), "tidal", "video", "video-inline-test", "video",
    expectedInlinePath,
    path.relative(configModule.Config.getMusicPath(), expectedInlinePath),
    "music", path.basename(expectedInlinePath), "mp4", 100, "video", "MP4_1080P",
  );

  const expectedDuplicate = libraryFilesModule.LibraryFilesService.computeExpectedPath({
    ...rowVideoSeparated,
    id: 1003,
    media_id: "video-inline-duplicate",
    provider_id: "video-inline-duplicate",
  });
  // A second video of the same recording contends for the same `-video` slot
  // beside the same track, and only one occupant can have that filename. It
  // loses the slot, so it has no inline placement and belongs in the separated
  // video library — resolving it to the winner's path would be two files
  // claiming one name.
  assert.notEqual(expectedDuplicate.expectedPath, expectedInlinePath);
  assert.ok(
    String(expectedDuplicate.expectedPath).includes(path.join("library", "videos")),
    `the losing candidate stays separated, got ${expectedDuplicate.expectedPath}`,
  );

  dbModule.db.prepare("INSERT INTO Recordings (mbid, title, artist_mbid, is_video) VALUES (?, ?, ?, 1)")
    .run("video-rec-unlinked", "Pompeii (Official Video)", "artist-mbid-bastille");
  const unlinkedVideoRecId = (dbModule.db.prepare("SELECT id FROM Recordings WHERE mbid = ?")
    .get("video-rec-unlinked") as { id: number }).id;
  const unlinkedVideoItem = dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'video', 'video-inline-unlinked', 'Pompeii (Official Video)')
    RETURNING id
  `).get() as { id: number };
  // Matched to its own recording, but deliberately NO provider_video_for
  // relation — the inline gate must fall back to the separated video library.
  dbModule.db.prepare(`
    INSERT INTO ProviderVideoMatches (
      provider_video_item_id, recording_id, match_state, decision_source,
      confidence, method, matcher_version
    ) VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(unlinkedVideoItem.id, unlinkedVideoRecId);

  const expectedUnlinked = libraryFilesModule.LibraryFilesService.computeExpectedPath({
    ...rowVideoSeparated,
    id: 1004,
    album_id: null,
    media_id: "video-inline-unlinked",
    provider_id: "video-inline-unlinked",
  });
  // No provider_video_for association → separated video library even when layout is inline.
  assert.equal(
    expectedUnlinked.expectedPath,
    path.join(tempDir, "library", "videos", "Bastille", "Pompeii (Official Video)-video {TIDAL-video-inline-unlinked}.mp4"),
  );
});

test("computeExpectedPath inline requires a monitored nonspatial library release group", () => {
  seedCatalogArtist({ mbid: "artist-mbid-inline-gate", name: "Bastille", path: "Bastille" });
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type)
    VALUES (?, ?, ?, ?)
  `).run("rg-mbid-inline-gate", "artist-mbid-inline-gate", "Bad Blood", "Album");
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, track_count)
    VALUES (?, ?, ?, ?, ?)
  `).run("release-mbid-inline-gate", "rg-mbid-inline-gate", "artist-mbid-inline-gate", "Bad Blood", 1);
  dbModule.db.prepare(`INSERT INTO Recordings (mbid, title, artist_mbid) VALUES (?, ?, ?)`)
    .run("recording-mbid-inline-gate", "Pompeii", "artist-mbid-inline-gate");
  const audioRecId = (dbModule.db.prepare("SELECT id FROM Recordings WHERE mbid = ?")
    .get("recording-mbid-inline-gate") as { id: number }).id;
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, number, title)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run("track-mbid-inline-gate", "release-mbid-inline-gate", "recording-mbid-inline-gate", 1, 1, "1", "Pompeii");
  seedLibraryReleaseSelection({
    key: "inline-gate",
    releaseGroupMbid: "rg-mbid-inline-gate",
    releaseMbid: "release-mbid-inline-gate",
    monitored: false,
  });
  dbModule.db.prepare(`
    INSERT INTO Recordings (mbid, title, artist_mbid, is_video, video_variant)
    VALUES (?, ?, ?, 1, 'video')
  `).run("video-rec-inline-gate", "Pompeii", "artist-mbid-inline-gate");
  const videoRecId = (dbModule.db.prepare("SELECT id FROM Recordings WHERE mbid = ?")
    .get("video-rec-inline-gate") as { id: number }).id;
  const videoItem = dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'video', 'video-inline-gate', 'Pompeii')
    RETURNING id
  `).get() as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ProviderVideoMatches (
      provider_video_item_id, recording_id, match_state, decision_source,
      confidence, method, matcher_version
    ) VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(videoItem.id, videoRecId);
  dbModule.db.prepare(`
    INSERT INTO RecordingRelations (source_recording_id, target_recording_id, relation_type, confidence)
    VALUES (?, ?, 'provider_video_for', 0.98)
  `).run(videoRecId, audioRecId);

  const config = configModule.readConfig();
  config.path.video_folder_layout = "inline";
  configModule.writeConfig(config);

  const expected = libraryFilesModule.LibraryFilesService.computeExpectedPath({
    id: 5000,
    artist_metadata_id: requireCatalogArtistId("artist-mbid-inline-gate"),
    album_id: null,
    media_id: "video-inline-gate",
    provider: "tidal",
    provider_entity_type: "video",
    provider_id: "video-inline-gate",
    file_path: path.join(tempDir, "library", "videos", "Bastille", "Pompeii.mp4"),
    relative_path: null,
    library_root: "videos",
    file_type: "video",
    extension: "mp4",
  } as any);

  assert.equal(
    expected.expectedPath,
    path.join(tempDir, "library", "videos", "Bastille", "Pompeii-video {TIDAL-video-inline-gate}.mp4"),
  );
});

test("computeExpectedPath prefers stereo over spatial for inline videos", () => {
  seedCatalogArtist({ mbid: "artist-mbid-stereo-pref", name: "Bastille", path: "Bastille" });
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type)
    VALUES (?, ?, ?, ?)
  `).run("rg-mbid-stereo-pref", "artist-mbid-stereo-pref", "Bad Blood", "Album");
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, track_count, date)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("release-mbid-stereo-pref", "rg-mbid-stereo-pref", "artist-mbid-stereo-pref", "Bad Blood", 1, "2013-01-01");
  dbModule.db.prepare(`
    INSERT INTO Recordings (mbid, title, artist_mbid) VALUES (?, ?, ?)
  `).run("recording-mbid-stereo-pref", "Pompeii", "artist-mbid-stereo-pref");
  const audioRecId = (dbModule.db.prepare("SELECT id FROM Recordings WHERE mbid = ?")
    .get("recording-mbid-stereo-pref") as { id: number }).id;
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, number, title)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run("track-mbid-stereo-pref", "release-mbid-stereo-pref", "recording-mbid-stereo-pref", 1, 1, "1", "Pompeii");
  const nonspatialLibraryId = seedLibraryReleaseSelection({
    key: "inline-nonspatial-pref",
    releaseGroupMbid: "rg-mbid-stereo-pref",
    releaseMbid: "release-mbid-stereo-pref",
    monitored: true,
  });
  const spatialLibraryId = seedLibraryReleaseSelection({
    key: "inline-spatial-pref",
    releaseGroupMbid: "rg-mbid-stereo-pref",
    releaseMbid: "release-mbid-stereo-pref",
    monitored: true,
    spatial: true,
  });

  dbModule.db.prepare(`
    INSERT INTO Recordings (mbid, title, artist_mbid, is_video, video_variant)
    VALUES (?, ?, ?, 1, 'video')
  `).run("video-rec-stereo-pref", "Pompeii", "artist-mbid-stereo-pref");
  const videoRecId = (dbModule.db.prepare("SELECT id FROM Recordings WHERE mbid = ?")
    .get("video-rec-stereo-pref") as { id: number }).id;
  const videoItem = dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'video', 'video-stereo-pref', 'Pompeii')
    RETURNING id
  `).get() as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ProviderVideoMatches (
      provider_video_item_id, recording_id, match_state, decision_source,
      confidence, method, matcher_version
    ) VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(videoItem.id, videoRecId);
  dbModule.db.prepare(`
    INSERT INTO RecordingRelations (source_recording_id, target_recording_id, relation_type, confidence)
    VALUES (?, ?, 'provider_video_for', 0.98)
  `).run(videoRecId, audioRecId);

  // Curation places the video inline against the STEREO library; the resolver
  // then reads that, so the spatial copy can never become its home.
  placeVideoInline({
    videoRecordingId: videoRecId,
    audioRecordingId: audioRecId,
    placementLibraryId: nonspatialLibraryId,
  });

  const stereoPath = path.join(tempDir, "library", "music", "Bastille", "Bad Blood (2013)", "01 - Pompeii.flac");
  const spatialPath = path.join(tempDir, "library", "spatial", "Bastille", "Bad Blood (2015)", "01 - Pompeii.m4a");
  // Spatial imported first (lower id) — old ORDER BY tf.id ASC would pick it.
  dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      id, artist_metadata_id, provider, provider_entity_type, provider_id, library_slot,
      file_path, relative_path, library_root, filename, extension, file_size,
      file_type, quality, library_id, release_group_id, album_edition_id,
      recording_id, canonical_recording_mbid, canonical_release_group_mbid, canonical_release_mbid
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    3001, requireCatalogArtistId("artist-mbid-stereo-pref"), "apple-music", "track", "spatial-track-1", "spatial",
    spatialPath, path.relative(configModule.Config.getSpatialPath(), spatialPath),
    "spatial", "01 - Pompeii.m4a", "m4a", 100, "track", "DOLBY_ATMOS",
    spatialLibraryId,
    (dbModule.db.prepare("SELECT id FROM Albums WHERE mbid = 'rg-mbid-stereo-pref'").get() as { id: number }).id,
    (dbModule.db.prepare("SELECT id FROM AlbumEditions WHERE mbid = 'release-mbid-stereo-pref'").get() as { id: number }).id,
    audioRecId, "recording-mbid-stereo-pref", "rg-mbid-stereo-pref", "release-mbid-stereo-pref",
  );
  dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      id, artist_metadata_id, provider, provider_entity_type, provider_id, library_slot,
      file_path, relative_path, library_root, filename, extension, file_size,
      file_type, quality, library_id, release_group_id, album_edition_id,
      recording_id, canonical_recording_mbid, canonical_release_group_mbid, canonical_release_mbid
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    3002, requireCatalogArtistId("artist-mbid-stereo-pref"), "tidal", "track", "stereo-track-1", "stereo",
    stereoPath, path.relative(configModule.Config.getMusicPath(), stereoPath),
    "music", "01 - Pompeii.flac", "flac", 100, "track", "LOSSLESS",
    nonspatialLibraryId,
    (dbModule.db.prepare("SELECT id FROM Albums WHERE mbid = 'rg-mbid-stereo-pref'").get() as { id: number }).id,
    (dbModule.db.prepare("SELECT id FROM AlbumEditions WHERE mbid = 'release-mbid-stereo-pref'").get() as { id: number }).id,
    audioRecId, "recording-mbid-stereo-pref", "rg-mbid-stereo-pref", "release-mbid-stereo-pref",
  );
  dbModule.db.prepare("UPDATE TrackFiles SET track_id = (SELECT id FROM Tracks WHERE mbid = 'track-mbid-stereo-pref') WHERE id IN (3001, 3002)").run();

  const config = configModule.readConfig();
  config.path.video_folder_layout = "inline";
  configModule.writeConfig(config);

  const expected = libraryFilesModule.LibraryFilesService.computeExpectedPath({
    id: 4000,
    artist_metadata_id: requireCatalogArtistId("artist-mbid-stereo-pref"),
    album_id: null,
    media_id: "video-stereo-pref",
    file_path: path.join(tempDir, "library", "videos", "Bastille", "Pompeii.mp4"),
    relative_path: null,
    library_root: "videos",
    file_type: "video",
    extension: "mp4",
  } as any);

  assert.equal(
    expected.expectedPath,
    path.join(tempDir, "library", "music", "Bastille", "Bad Blood", "01 - Pompeii-video.mp4"),
  );
  assert.ok(!String(expected.expectedPath || "").includes(`${path.sep}spatial${path.sep}`));
});

test("upsertLibraryFile persists video_codec and frame size for music videos", () => {
  seedCatalogArtist({ mbid: "artist-mbid-video-codec", name: "Bastille", path: "Bastille" });
  dbModule.db.prepare(`
    INSERT INTO Recordings (mbid, title, artist_mbid, is_video)
    VALUES (?, ?, ?, 1)
  `).run("video-recording-codec", "Pompeii", "artist-mbid-video-codec");
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'video', 'video-provider-codec', 'Pompeii')
  `).run();

  const videoRoot = configModule.Config.getVideoPath();
  const videoLibrary = dbModule.db.prepare(`
    UPDATE Libraries
    SET root_path = ?, enabled = 1
    WHERE name = 'Video'
    RETURNING id
  `).get(videoRoot) as { id: number };
  const filePath = path.join(videoRoot, "Bastille", "Pompeii.mp4");
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, "fake-video");

  const id = libraryFilesModule.LibraryFilesService.upsertLibraryFile({
    fileStat: null,
    artistId: "artist-mbid-video-codec",
    libraryId: videoLibrary.id,
    mediaId: "video-provider-codec",
    filePath,
    libraryRoot: videoRoot,
    fileType: "video",
    quality: "MP4_1080P",
    codec: "aac",
    videoCodec: "h264",
    bitrate: 320000,
    channels: 2,
    width: 1920,
    height: 1080,
    provider: "tidal",
    providerEntityType: "video",
    providerId: "video-provider-codec",
    librarySlot: "video",
    canonicalArtistMbid: "artist-mbid-video-codec",
    canonicalRecordingMbid: "video-recording-codec",
  });

  const row = dbModule.db.prepare(`
    SELECT codec, video_codec, width, height, bitrate, quality
    FROM TrackFiles
    WHERE id = ?
  `).get(id) as {
    codec: string | null;
    video_codec: string | null;
    width: number | null;
    height: number | null;
    bitrate: number | null;
    quality: string | null;
  };

  assert.equal(row.codec, "aac");
  assert.equal(row.video_codec, "h264");
  assert.equal(row.width, 1920);
  assert.equal(row.height, 1080);
  assert.equal(row.bitrate, 320000);
  assert.equal(row.quality, "MP4_1080P");
});

test("computeExpectedPath caps inline video filenames to 255 bytes while preserving -video suffix", () => {
  const longTitle = "L".repeat(260);
  seedCatalogArtist({ mbid: "artist-mbid-inline-cap", name: "Bastille", path: "Bastille" });
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type)
    VALUES (?, ?, ?, ?)
  `).run("rg-mbid-inline-cap", "artist-mbid-inline-cap", "Bad Blood", "Album");
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, track_count)
    VALUES (?, ?, ?, ?, ?)
  `).run("release-mbid-inline-cap", "rg-mbid-inline-cap", "artist-mbid-inline-cap", "Bad Blood", 1);
  dbModule.db.prepare(`
    INSERT INTO Recordings (mbid, title, artist_mbid, is_video) VALUES (?, ?, ?, 0)
  `).run("recording-mbid-inline-cap", longTitle, "artist-mbid-inline-cap");
  const audioRecId = (dbModule.db.prepare("SELECT id FROM Recordings WHERE mbid = 'recording-mbid-inline-cap'").get() as { id: number }).id;
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, number, title)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run("track-mbid-inline-cap", "release-mbid-inline-cap", "recording-mbid-inline-cap", 1, 1, "1", longTitle);
  const stereoLibraryId = seedLibraryReleaseSelection({
    key: "inline-cap",
    releaseGroupMbid: "rg-mbid-inline-cap",
    releaseMbid: "release-mbid-inline-cap",
    monitored: true,
    spatial: false,
  });
  dbModule.db.prepare(`
    INSERT INTO Recordings (mbid, title, artist_mbid, is_video) VALUES (?, ?, ?, 1)
  `).run("video-rec-inline-cap", longTitle, "artist-mbid-inline-cap");
  const videoRecId = (dbModule.db.prepare("SELECT id FROM Recordings WHERE mbid = 'video-rec-inline-cap'").get() as { id: number }).id;
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title)
    VALUES ('tidal', 'video', 'video-inline-cap', ?)
  `).run(longTitle);
  const videoItemId = (dbModule.db.prepare("SELECT id FROM ProviderItems WHERE provider = 'tidal' AND entity_type = 'video' AND provider_id = 'video-inline-cap'").get() as { id: number }).id;
  dbModule.db.prepare(`
    INSERT INTO ProviderVideoMatches (
      provider_video_item_id, recording_id, match_state, decision_source,
      confidence, method, matcher_version
    ) VALUES (?, ?, 'accepted', 'manual', 1.0, 'test', 1)
  `).run(videoItemId, videoRecId);
  dbModule.db.prepare(`
    INSERT INTO RecordingRelations (source_recording_id, target_recording_id, relation_type, confidence)
    VALUES (?, ?, 'provider_video_for', 0.99)
  `).run(videoRecId, audioRecId);
  placeVideoInline({
    videoRecordingId: videoRecId,
    audioRecordingId: audioRecId,
    placementLibraryId: stereoLibraryId,
  });
  const stereoPath = path.join(configModule.Config.getMusicPath(), "Bastille", "Bad Blood", "01 - long.flac");
  dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      id, artist_metadata_id, provider, provider_entity_type, provider_id, library_slot,
      file_path, relative_path, library_root, filename, extension, file_size,
      file_type, quality, library_id, release_group_id, album_edition_id,
      recording_id, track_id, canonical_recording_mbid, canonical_release_group_mbid, canonical_release_mbid, canonical_track_mbid
    ) VALUES (
      5001, ?, 'tidal', 'track', 'stereo-cap-1', 'stereo',
      ?, ?, 'music', '01 - long.flac', 'flac', 100,
      'track', 'LOSSLESS', ?,
      (SELECT id FROM Albums WHERE mbid = 'rg-mbid-inline-cap'),
      (SELECT id FROM AlbumEditions WHERE mbid = 'release-mbid-inline-cap'),
      ?, (SELECT id FROM Tracks WHERE mbid = 'track-mbid-inline-cap'),
      'recording-mbid-inline-cap', 'rg-mbid-inline-cap', 'release-mbid-inline-cap', 'track-mbid-inline-cap'
    )
  `).run(
    requireCatalogArtistId("artist-mbid-inline-cap"),
    stereoPath,
    path.relative(configModule.Config.getMusicPath(), stereoPath),
    stereoLibraryId,
    audioRecId,
  );
  const config = configModule.readConfig();
  config.path.video_folder_layout = "inline";
  configModule.writeConfig(config);

  const expected = libraryFilesModule.LibraryFilesService.computeExpectedPath({
    id: 5002,
    artist_metadata_id: requireCatalogArtistId("artist-mbid-inline-cap"),
    album_id: null,
    media_id: "video-inline-cap",
    provider: "tidal",
    provider_entity_type: "video",
    provider_id: "video-inline-cap",
    file_path: path.join(tempDir, "library", "videos", "Bastille", "long.mp4"),
    relative_path: null,
    library_root: "videos",
    file_type: "video",
    extension: "mp4",
  } as any);

  assert.ok(expected.expectedPath);
  const baseName = path.basename(expected.expectedPath);
  assert.ok(Buffer.byteLength(baseName, "utf8") <= 255, `Expected <= 255 bytes, got ${Buffer.byteLength(baseName, "utf8")}`);
  assert.ok(baseName.endsWith("-video.mp4"), `Expected -video.mp4 suffix, got ${baseName}`);
});

test("rebindFilesToMonitoredEditions isolates recording follows, computes rebinds outside the write gate, and chunks TrackFiles updates", async () => {
  const { holdsSqliteWriteMutex, resetSqliteWriteMutexStatsForTests, sqliteWriteMutexDiagnostics } = await import("../../database/sqlite-write-mutex.js");
  const { db } = dbModule;

  const artistMbid = "11111111-1111-4111-8111-111111111111";
  const rgMbid = "22222222-2222-4222-8222-222222222222";
  const relWrongMbid = "33333333-3333-4333-8333-333333333333";
  const relPathMbid = "44444444-4444-4444-8444-444444444444";
  const rec1Mbid = "55555555-5555-4555-8555-555555555551";
  const rec2Mbid = "55555555-5555-4555-8555-555555555552";
  const rec3Mbid = "55555555-5555-4555-8555-555555555553";
  const rec3NewMbid = "55555555-5555-4555-8555-555555555554";
  const trk1Wrong = "66666666-6666-4666-8666-666666666661";
  const trk2Wrong = "66666666-6666-4666-8666-666666666662";
  const trk1Path = "66666666-6666-4666-8666-666666666663";
  const trk2Path = "66666666-6666-4666-8666-666666666664";
  const trk3Path = "66666666-6666-4666-8666-666666666665";

  const { metadataId: artistMetadataId } = seedCatalogArtist({ mbid: artistMbid, name: "Rebind Gate Artist" });

  db.prepare("INSERT INTO Albums (mbid, artist_mbid, artist_metadata_id, title) VALUES (?, ?, ?, ?)")
    .run(rgMbid, artistMbid, artistMetadataId, "Rebind Gate Album");
  const rgId = (db.prepare("SELECT id FROM Albums WHERE mbid = ?").get(rgMbid) as { id: number }).id;

  db.prepare("INSERT INTO AlbumEditions (mbid, release_group_mbid, release_group_id, artist_mbid, artist_metadata_id, title, media_count, track_count) VALUES (?, ?, ?, ?, ?, ?, 1, 3)")
    .run(relWrongMbid, rgMbid, rgId, artistMbid, artistMetadataId, "Wrong Edition");
  db.prepare("INSERT INTO AlbumEditions (mbid, release_group_mbid, release_group_id, artist_mbid, artist_metadata_id, title, media_count, track_count) VALUES (?, ?, ?, ?, ?, ?, 1, 3)")
    .run(relPathMbid, rgMbid, rgId, artistMbid, artistMetadataId, "Path Edition");
  const relWrongId = (db.prepare("SELECT id FROM AlbumEditions WHERE mbid = ?").get(relWrongMbid) as { id: number }).id;
  const relPathId = (db.prepare("SELECT id FROM AlbumEditions WHERE mbid = ?").get(relPathMbid) as { id: number }).id;

  const libraryId = seedLibraryReleaseSelection({
    key: "rebind-gate",
    releaseGroupMbid: rgMbid,
    releaseMbid: relWrongMbid,
    monitored: true,
    spatial: false,
  });

  const insertRec = db.prepare("INSERT INTO Recordings (mbid, title, artist_mbid, is_video) VALUES (?, ?, ?, 0)");
  insertRec.run(rec1Mbid, "Track One", artistMbid);
  insertRec.run(rec2Mbid, "Track Two", artistMbid);
  insertRec.run(rec3Mbid, "Track Three", artistMbid);
  insertRec.run(rec3NewMbid, "Track Three Relinked", artistMbid);
  const recId = (mbid: string) => (db.prepare("SELECT id FROM Recordings WHERE mbid = ?").get(mbid) as { id: number }).id;

  const insertTrack = db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, album_edition_id, recording_mbid, recording_id, title, medium_position, position)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?)
  `);
  insertTrack.run(trk1Wrong, relWrongMbid, relWrongId, rec1Mbid, recId(rec1Mbid), "Track One", 1);
  insertTrack.run(trk2Wrong, relWrongMbid, relWrongId, rec2Mbid, recId(rec2Mbid), "Track Two", 2);
  insertTrack.run(trk1Path, relPathMbid, relPathId, rec1Mbid, recId(rec1Mbid), "Track One", 1);
  insertTrack.run(trk2Path, relPathMbid, relPathId, rec2Mbid, recId(rec2Mbid), "Track Two", 2);
  insertTrack.run(trk3Path, relPathMbid, relPathId, rec3Mbid, recId(rec3Mbid), "Track Three", 3);
  const trackId = (mbid: string) => (db.prepare("SELECT id FROM Tracks WHERE mbid = ?").get(mbid) as { id: number }).id;

  const folder = path.join(configModule.Config.getMusicPath(), "Rebind Gate Artist", `Rebind Gate Album {mbid-${relPathMbid}}`);
  const insertFile = db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, library_id, release_group_id, album_edition_id, track_id, recording_id,
      file_type, library_slot, library_root, file_path, relative_path, filename, extension,
      canonical_release_group_mbid, canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid
    ) VALUES (?, ?, ?, ?, ?, ?, 'track', 'stereo', 'music', ?, ?, ?, 'flac', ?, ?, ?, ?)
  `);
  const file1 = path.join(folder, "01 - Track One.flac");
  const file2 = path.join(folder, "02 - Track Two.flac");
  const file3 = path.join(folder, "03 - Track Three.flac");
  insertFile.run(artistMetadataId, libraryId, rgId, relWrongId, trackId(trk1Wrong), recId(rec1Mbid), file1, path.relative(configModule.Config.getMusicPath(), file1), "01 - Track One.flac", rgMbid, relWrongMbid, trk1Wrong, rec1Mbid);
  insertFile.run(artistMetadataId, libraryId, rgId, relWrongId, trackId(trk2Wrong), recId(rec2Mbid), file2, path.relative(configModule.Config.getMusicPath(), file2), "02 - Track Two.flac", rgMbid, relWrongMbid, trk2Wrong, rec2Mbid);
  insertFile.run(artistMetadataId, libraryId, rgId, relPathId, trackId(trk3Path), recId(rec3Mbid), file3, path.relative(configModule.Config.getMusicPath(), file3), "03 - Track Three.flac", rgMbid, relPathMbid, trk3Path, rec3Mbid);

  // Case 1: two files rebound from wrong edition to the path's edition in ONE labeled grant.
  resetSqliteWriteMutexStatsForTests();
  const rebindResult = await libraryFilesModule.LibraryFilesService.rebindFilesToMonitoredEditions(artistMbid);
  assert.equal(rebindResult.rebound, 2);

  const diag1 = Object.fromEntries(sqliteWriteMutexDiagnostics().byLabel.map((entry) => [entry.label, entry.grants]));
  assert.equal(diag1["scan:rebind-monitored-editions"], 1, `expected 1 scan:rebind-monitored-editions grant, got ${JSON.stringify(diag1)}`);
  assert.equal(diag1["scan:follow-recordings"] ?? 0, 0, `expected 0 scan:follow-recordings grants, got ${JSON.stringify(diag1)}`);
  assert.equal(diag1["sql:UPDATE TrackFiles"] ?? 0, 0, `expected 0 sql:UPDATE TrackFiles grants, got ${JSON.stringify(diag1)}`);

  const bound = db.prepare("SELECT album_edition_id, track_id, canonical_release_mbid, canonical_track_mbid FROM TrackFiles WHERE file_path IN (?, ?) ORDER BY file_path")
    .all(file1, file2) as Array<{ album_edition_id: number; track_id: number; canonical_release_mbid: string; canonical_track_mbid: string }>;
  assert.deepEqual(bound, [
    { album_edition_id: relPathId, track_id: trackId(trk1Path), canonical_release_mbid: relPathMbid, canonical_track_mbid: trk1Path },
    { album_edition_id: relPathId, track_id: trackId(trk2Path), canonical_release_mbid: relPathMbid, canonical_track_mbid: trk2Path },
  ]);

  // Case 2: clean rerun acquires 0 write-gate grants.
  resetSqliteWriteMutexStatsForTests();
  const noopResult = await libraryFilesModule.LibraryFilesService.rebindFilesToMonitoredEditions(artistMbid);
  assert.equal(noopResult.rebound, 0);
  assert.equal(sqliteWriteMutexDiagnostics().grants, 0);

  // Case 3: track recording relink runs in its own scan:follow-recordings grant,
  // and collectEditionLinkageRebinds runs read-only outside the write gate.
  db.prepare("UPDATE Tracks SET recording_id = ?, recording_mbid = ? WHERE id = ?")
    .run(recId(rec3NewMbid), rec3NewMbid, trackId(trk3Path));
  const originalCollect = (libraryFilesModule.LibraryFilesService as any).collectEditionLinkageRebinds;
  let collectMutexState: boolean | null = null;
  (libraryFilesModule.LibraryFilesService as any).collectEditionLinkageRebinds = function (...args: unknown[]) {
    collectMutexState = holdsSqliteWriteMutex();
    return originalCollect.apply(this, args);
  };
  try {
    resetSqliteWriteMutexStatsForTests();
    await libraryFilesModule.LibraryFilesService.rebindFilesToMonitoredEditions(artistMbid);
  } finally {
    (libraryFilesModule.LibraryFilesService as any).collectEditionLinkageRebinds = originalCollect;
  }
  assert.equal(collectMutexState, false, "collectEditionLinkageRebinds must run read-only outside the write gate");
  const diag3 = Object.fromEntries(sqliteWriteMutexDiagnostics().byLabel.map((entry) => [entry.label, entry.grants]));
  assert.equal(diag3["scan:follow-recordings"], 1, `expected 1 scan:follow-recordings grant, got ${JSON.stringify(diag3)}`);
  assert.equal(diag3["scan:rebind-monitored-editions"] ?? 0, 0, `expected 0 scan:rebind-monitored-editions grants when follow leaves no rebinds, got ${JSON.stringify(diag3)}`);
  assert.equal(diag3["sql:UPDATE TrackFiles"] ?? 0, 0, `expected 0 sql:UPDATE TrackFiles grants for follow, got ${JSON.stringify(diag3)}`);
  assert.deepEqual(
    db.prepare("SELECT recording_id, canonical_recording_mbid FROM TrackFiles WHERE file_path = ?").get(file3),
    { recording_id: recId(rec3NewMbid), canonical_recording_mbid: rec3NewMbid },
  );

  // Case 4: >50 rebinds chunk into bounded <=50-row scan:rebind-monitored-editions grants.
  for (let i = 4; i <= 68; i += 1) {
    const suffix = String(i).padStart(4, "0");
    const recMbid = `55555555-5555-4555-8555-55555555${suffix}`;
    const trkWrong = `66666666-6666-4666-8666-66666661${suffix}`;
    const trkRight = `66666666-6666-4666-8666-66666662${suffix}`;
    insertRec.run(recMbid, `Track ${i}`, artistMbid);
    insertTrack.run(trkWrong, relWrongMbid, relWrongId, recMbid, recId(recMbid), `Track ${i}`, i);
    insertTrack.run(trkRight, relPathMbid, relPathId, recMbid, recId(recMbid), `Track ${i}`, i);
    const fileName = `${String(i).padStart(2, "0")} - Track ${i}.flac`;
    const filePath = path.join(folder, fileName);
    insertFile.run(artistMetadataId, libraryId, rgId, relWrongId, trackId(trkWrong), recId(recMbid), filePath, path.relative(configModule.Config.getMusicPath(), filePath), fileName, rgMbid, relWrongMbid, trkWrong, recMbid);
  }
  resetSqliteWriteMutexStatsForTests();
  const chunkedResult = await libraryFilesModule.LibraryFilesService.rebindFilesToMonitoredEditions(artistMbid);
  assert.equal(chunkedResult.rebound, 65);
  const diag4 = Object.fromEntries(sqliteWriteMutexDiagnostics().byLabel.map((entry) => [entry.label, entry.grants]));
  assert.ok(diag4["scan:rebind-monitored-editions"] >= 2, `expected chunked scan:rebind-monitored-editions grants for 65 rows, got ${JSON.stringify(diag4)}`);
  assert.equal(diag4["sql:UPDATE TrackFiles"] ?? 0, 0, `expected 0 sql:UPDATE TrackFiles grants, got ${JSON.stringify(diag4)}`);

  // Case 5: rows that wait for a cold disk do not keep the other writers out.
  db.prepare("UPDATE TrackFiles SET canonical_release_mbid = ? WHERE id IN (SELECT id FROM TrackFiles WHERE file_path LIKE ? ORDER BY id DESC LIMIT 12)")
    .run(relWrongMbid, `${folder}%`);
  db.function("wait_for_disk", () => {
    const until = performance.now() + 40;
    while (performance.now() < until) { /* reading an index page */ }
    return 1;
  });
  db.exec("CREATE TEMP TRIGGER cold_disk AFTER UPDATE ON main.TrackFiles BEGIN SELECT wait_for_disk(); END");
  resetSqliteWriteMutexStatsForTests();
  try {
    assert.equal((await libraryFilesModule.LibraryFilesService.rebindFilesToMonitoredEditions(artistMbid)).rebound, 12);
  } finally {
    db.exec("DROP TRIGGER cold_disk");
  }
  const slow = sqliteWriteMutexDiagnostics().byLabel.find((entry) => entry.label === "scan:rebind-monitored-editions");
  assert.ok(slow && slow.maxHoldMs < 250, `held the writer for ${slow?.maxHoldMs}ms`);
});

test("pruneDuplicateTrackedAssetsAsync chunks duplicate removal into bounded scan:prune-duplicates grants with zero fs.*Sync inside the write gate", async () => {
  const { holdsSqliteWriteMutex, resetSqliteWriteMutexStatsForTests, sqliteWriteMutexDiagnostics } = await import("../../database/sqlite-write-mutex.js");
  const { db } = dbModule;

  const artistMbid = "77777777-7777-4777-8777-777777777777";
  seedCatalogArtist({ mbid: artistMbid, name: "Prune Gate Artist" });

  // No duplicates -> 0 grants.
  resetSqliteWriteMutexStatsForTests();
  const cleanResult = await libraryFilesModule.LibraryFilesService.pruneDuplicateTrackedAssetsAsync(artistMbid);
  assert.equal(cleanResult.removed, 0);
  assert.equal(sqliteWriteMutexDiagnostics().grants, 0);

  const insertMeta = db.prepare(`
    INSERT INTO MetadataFiles (
      artist_id, canonical_release_group_mbid, type, file_type, library_root, library_slot,
      file_path, relative_path, extension
    ) VALUES (?, ?, 'AlbumImage', 'cover', 'music', 'stereo', ?, ?, 'jpg')
  `);
  // Seed 30 duplicate groups (> 25 chunk size) mixing existing and missing physical covers.
  for (let i = 1; i <= 30; i += 1) {
    const rgMbid = `88888888-7777-4777-8777-77777777${String(i).padStart(4, "0")}`;
    const coverDir = path.join(configModule.Config.getMusicPath(), "Prune Gate Artist", `Album ${i}`);
    const coverPath = path.join(coverDir, "cover.jpg");
    const coverAliasPath = `${coverDir}${path.sep}.${path.sep}cover.jpg`;
    if (i % 2 === 0) {
      fs.mkdirSync(coverDir, { recursive: true });
      fs.writeFileSync(coverPath, "cover-bytes");
    }
    insertMeta.run(artistMbid, rgMbid, coverPath, `Prune Gate Artist/Album ${i}/cover.jpg`);
    insertMeta.run(artistMbid, rgMbid, coverAliasPath, `Prune Gate Artist/Album ${i}/cover.jpg`);
  }

  const syncCallsInWriteGate: string[] = [];
  const watched = ["existsSync", "statSync", "lstatSync", "readFileSync"] as const;
  const originals = Object.fromEntries(watched.map((name) => [name, fs[name]])) as Record<(typeof watched)[number], any>;
  for (const name of watched) {
    (fs as any)[name] = (...args: any[]) => {
      if (holdsSqliteWriteMutex() && sqliteWriteMutexDiagnostics().heldByLabel === "scan:prune-duplicates") {
        syncCallsInWriteGate.push(`${name}(${String(args[0])})`);
      }
      return originals[name].apply(fs, args);
    };
  }

  try {
    resetSqliteWriteMutexStatsForTests();
    const pruneResult = await libraryFilesModule.LibraryFilesService.pruneDuplicateTrackedAssetsAsync(artistMbid);
    assert.equal(pruneResult.removed, 30);
    assert.deepEqual(syncCallsInWriteGate, [], `Unexpected fs.*Sync inside scan:prune-duplicates: ${syncCallsInWriteGate.join(", ")}`);
    const diag = Object.fromEntries(sqliteWriteMutexDiagnostics().byLabel.map((entry) => [entry.label, entry.grants]));
    assert.equal(diag["scan:prune-duplicates"], 2, `expected 2 chunked scan:prune-duplicates grants for 30 groups, got ${JSON.stringify(diag)}`);
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS n FROM MetadataFiles WHERE artist_id = ?").get(artistMbid) as { n: number }).n,
      30,
    );
  } finally {
    for (const name of watched) {
      (fs as any)[name] = originals[name];
    }
  }
});
