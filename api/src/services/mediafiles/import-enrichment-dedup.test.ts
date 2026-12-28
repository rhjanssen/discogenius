import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { seedTestLibrary } from "../../test-support/library-fixtures.js";
import { seedAcceptedProviderTrackMatch, seedCanonicalAlbum } from "../../test-support/normalized-provider-fixtures.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-wave16-import-enrich-"));
const musicRoot = path.join(tempDir, "library", "music");
const spatialRoot = path.join(tempDir, "library", "spatial");
const videoRoot = path.join(tempDir, "library", "videos");
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;
process.env.MUSIC_PATH = musicRoot;
process.env.SPATIAL_PATH = spatialRoot;
process.env.VIDEO_PATH = videoRoot;

let dbModule: typeof import("../../database.js");
let configModule: typeof import("../config/config.js");
let libraryFilesModule: typeof import("./library-files.js");
let importModule: typeof import("./downloaded-tracks-import-service.js");
let supplementsModule: typeof import("./provider-track-tag-supplement-service.js");
let lyricsModule: typeof import("./track-lyrics-materializer.js");
let audioTagModule: typeof import("./audio-tag-service.js");

let stereoLibraryId = 0;
let secondaryStereoLibraryId = 0;

function writeConfig(overrides: {
  writeAudioTagsPolicy?: "no" | "new_files" | "all_files" | "sync";
  embedReplaygain?: boolean;
  saveLyrics?: boolean;
  embedLyrics?: boolean;
  embedCover?: boolean;
}) {
  const config = configModule.readConfig();
  config.path.music_path = musicRoot;
  config.path.spatial_path = spatialRoot;
  config.path.video_path = videoRoot;
  config.metadata.write_audio_tags_policy = overrides.writeAudioTagsPolicy ?? "all_files";
  config.metadata.embed_replaygain = overrides.embedReplaygain ?? true;
  config.metadata.save_lyrics = overrides.saveLyrics ?? false;
  config.quality.embed_lyrics = overrides.embedLyrics ?? false;
  config.quality.embed_cover = overrides.embedCover ?? false;
  configModule.writeConfig(config);
}

before(async () => {
  fs.mkdirSync(musicRoot, { recursive: true });
  fs.mkdirSync(spatialRoot, { recursive: true });
  fs.mkdirSync(videoRoot, { recursive: true });
  dbModule = await import("../../database.js");
  dbModule.initDatabase();
  configModule = await import("../config/config.js");
  libraryFilesModule = await import("./library-files.js");
  importModule = await import("./downloaded-tracks-import-service.js");
  supplementsModule = await import("./provider-track-tag-supplement-service.js");
  lyricsModule = await import("./track-lyrics-materializer.js");
  audioTagModule = await import("./audio-tag-service.js");

  writeConfig({});
  stereoLibraryId = seedTestLibrary(dbModule.db, { name: "Stereo Music", rootPath: musicRoot });
  secondaryStereoLibraryId = seedTestLibrary(dbModule.db, { name: "Secondary Stereo", rootPath: path.join(tempDir, "library", "secondary") });
});

after(() => {
  try {
    if (dbModule?.db.open) dbModule.db.close();
  } catch { /* ignore */ }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function baseEnrichPayload(fileIds = [101, 102]) {
  return {
    title: "Test Album by Test Artist",
    fileIds,
    provider: "tidal",
    albumProviderIds: ["alb-1"],
    trackProviderIds: [],
  };
}

test("enrichImportedFiles skips AudioTagService.apply when supplements changed 0 rows and no embeddable lyrics exist", async () => {
  const originalRefresh = supplementsModule.ProviderTrackTagSupplementService.refresh;
  const originalMaterialize = lyricsModule.TrackLyricsMaterializer.materializeForFileIds;
  const originalApply = audioTagModule.AudioTagService.apply;
  const applyCalls: Array<{ fileIds: number[]; lyricsSize: number }> = [];
  let materializeCalls = 0;

  supplementsModule.ProviderTrackTagSupplementService.refresh = async () => 0;
  lyricsModule.TrackLyricsMaterializer.materializeForFileIds = async () => {
    materializeCalls += 1;
    return {
      lyricsByFileId: new Map([[101, null], [102, null]]),
      unanswered: new Set(),
      discovered: 0,
      saved: 0,
      missing: 2,
      removed: 0,
    };
  };
  audioTagModule.AudioTagService.apply = async (fileIds, options) => {
    applyCalls.push({ fileIds: [...fileIds], lyricsSize: options?.lyricsByFileId?.size ?? 0 });
    return { retagged: 0, skipped: fileIds.length, missing: 0, errors: [] };
  };

  try {
    // Both lyric options off: no materialize call and no retag call.
    writeConfig({ writeAudioTagsPolicy: "all_files", embedReplaygain: true, saveLyrics: false, embedLyrics: false });
    await importModule.enrichImportedFiles(baseEnrichPayload());
    assert.equal(materializeCalls, 0);
    assert.equal(applyCalls.length, 0);

    // embed_lyrics on, but no lyrics found: still 0 retag calls.
    writeConfig({ writeAudioTagsPolicy: "all_files", embedReplaygain: true, saveLyrics: true, embedLyrics: true });
    await importModule.enrichImportedFiles(baseEnrichPayload());
    assert.equal(materializeCalls, 1);
    assert.equal(applyCalls.length, 0);
  } finally {
    supplementsModule.ProviderTrackTagSupplementService.refresh = originalRefresh;
    lyricsModule.TrackLyricsMaterializer.materializeForFileIds = originalMaterialize;
    audioTagModule.AudioTagService.apply = originalApply;
  }
});

test("enrichImportedFiles calls AudioTagService.apply when supplements changed DB rows or embeddable lyrics arrived", async () => {
  const originalRefresh = supplementsModule.ProviderTrackTagSupplementService.refresh;
  const originalMaterialize = lyricsModule.TrackLyricsMaterializer.materializeForFileIds;
  const originalApply = audioTagModule.AudioTagService.apply;
  const applyCalls: Array<{ fileIds: number[] }> = [];

  audioTagModule.AudioTagService.apply = async (fileIds) => {
    applyCalls.push({ fileIds: [...fileIds] });
    return { retagged: fileIds.length, skipped: 0, missing: 0, errors: [] };
  };

  try {
    // Case A: replaygain/copyright changed -> retag all imported fileIds.
    writeConfig({ writeAudioTagsPolicy: "all_files", embedReplaygain: true, saveLyrics: false, embedLyrics: false });
    supplementsModule.ProviderTrackTagSupplementService.refresh = async () => 2;
    await importModule.enrichImportedFiles(baseEnrichPayload([101, 102]));
    assert.deepEqual(applyCalls, [{ fileIds: [101, 102] }]);

    // Case B: supplements changed 0 rows, save_lyrics=true but embed_lyrics=false -> no retag.
    applyCalls.length = 0;
    writeConfig({ writeAudioTagsPolicy: "all_files", embedReplaygain: true, saveLyrics: true, embedLyrics: false });
    supplementsModule.ProviderTrackTagSupplementService.refresh = async () => 0;
    lyricsModule.TrackLyricsMaterializer.materializeForFileIds = async () => ({
      lyricsByFileId: new Map([[101, { text: "line", subtitles: "[00:01.00] line", provider: "tidal", matchType: "exact", sourceProviderId: "p1" }], [102, null]]),
      unanswered: new Set(),
      discovered: 1,
      saved: 1,
      missing: 1,
      removed: 0,
    });
    await importModule.enrichImportedFiles(baseEnrichPayload([101, 102]));
    assert.equal(applyCalls.length, 0);

    // Case C: supplements changed 0 rows, embed_lyrics=true and synced lyrics arrived for 101 only -> retag [101].
    writeConfig({ writeAudioTagsPolicy: "all_files", embedReplaygain: true, saveLyrics: true, embedLyrics: true });
    await importModule.enrichImportedFiles(baseEnrichPayload([101, 102]));
    assert.deepEqual(applyCalls, [{ fileIds: [101] }]);
  } finally {
    supplementsModule.ProviderTrackTagSupplementService.refresh = originalRefresh;
    lyricsModule.TrackLyricsMaterializer.materializeForFileIds = originalMaterialize;
    audioTagModule.AudioTagService.apply = originalApply;
  }
});

test("shouldQueueImportEnrichment skips queueing when no supplements, lyrics, or animated cover are enabled", () => {
  assert.equal(
    importModule.shouldQueueImportEnrichment({
      metadataConfig: { write_audio_tags_policy: "no", embed_replaygain: false, save_lyrics: false } as any,
      qualityConfig: { embed_lyrics: false, embed_cover: true } as any,
      provider: "tidal",
      type: "album",
      albumVideoCover: null,
    }),
    false,
  );
  assert.equal(
    importModule.shouldQueueImportEnrichment({
      metadataConfig: { write_audio_tags_policy: "no", embed_replaygain: true, save_lyrics: false } as any,
      qualityConfig: { embed_lyrics: false, embed_cover: false } as any,
      provider: "tidal",
      type: "album",
      albumVideoCover: null,
    }),
    true,
  );
  assert.equal(
    importModule.shouldQueueImportEnrichment({
      metadataConfig: { write_audio_tags_policy: "no", embed_replaygain: false, save_lyrics: false } as any,
      qualityConfig: { embed_lyrics: false, embed_cover: false } as any,
      provider: null,
      type: "album",
      albumVideoCover: null,
    }),
    false,
  );
  assert.equal(
    importModule.shouldQueueImportEnrichment({
      metadataConfig: { write_audio_tags_policy: "no", embed_replaygain: false, save_lyrics: false } as any,
      qualityConfig: { embed_lyrics: true, embed_cover: false } as any,
      provider: null,
      type: "album",
      albumVideoCover: null,
    }),
    true,
  );
});

test("prepareLibraryFileUpsert moves catalog, library, and existing-row SELECTs outside the write gate", async () => {
  seedCanonicalAlbum(dbModule.db, {
    artistMbid: "artist-prep-1",
    artistName: "Prep Artist",
    releaseGroupMbid: "rg-prep-1",
    releaseMbid: "rel-prep-1",
    title: "Prep Album",
    tracks: [{ trackMbid: "trk-prep-1", recordingMbid: "rec-prep-1", title: "Prep Track", position: 1 }],
  });
  dbModule.db.prepare("UPDATE AlbumEditions SET release_group_id = (SELECT id FROM Albums WHERE mbid = AlbumEditions.release_group_mbid)").run();
  dbModule.db.prepare("UPDATE Tracks SET album_edition_id = (SELECT id FROM AlbumEditions WHERE mbid = Tracks.release_mbid)").run();
  const matched = seedAcceptedProviderTrackMatch(dbModule.db, {
    provider: "tidal",
    providerEditionId: "tidal-prep-rel",
    providerTrackId: "tidal-prep-trk",
    releaseMbid: "rel-prep-1",
    trackMbid: "trk-prep-1",
    quality: "LOSSLESS",
  });

  const filePath = path.join(musicRoot, "Prep Artist", "Prep Album", "01 - Prep Track.flac");
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, "fake-flac");
  const fileStat = await libraryFilesModule.readLibraryFileStat(filePath);

  const params = {
    artistId: "artist-prep-1",
    libraryId: stereoLibraryId,
    albumId: "rg-prep-1",
    mediaId: String(matched.trackId),
    filePath,
    libraryRoot: musicRoot,
    fileType: "track" as const,
    quality: "LOSSLESS",
    expectedPath: filePath,
    provider: "tidal",
    providerEntityType: "track",
    providerId: "tidal-prep-trk",
    sourceProvider: "tidal",
    librarySlot: "stereo" as const,
    canonicalArtistMbid: "artist-prep-1",
    canonicalReleaseGroupMbid: "rg-prep-1",
    canonicalReleaseMbid: "rel-prep-1",
    canonicalTrackMbid: "trk-prep-1",
    canonicalRecordingMbid: "rec-prep-1",
    removeFromUnmapped: true,
  };

  const preResolved = libraryFilesModule.LibraryFilesService.prepareLibraryFileUpsert(params);
  const originalPrepare = dbModule.db.prepare.bind(dbModule.db);
  const selectsInsideGate: string[] = [];

  dbModule.db.prepare = ((sql: string) => {
    if (/^\s*SELECT\b/i.test(sql)) {
      selectsInsideGate.push(sql.replace(/\s+/g, " ").trim());
    }
    return originalPrepare(sql);
  }) as typeof dbModule.db.prepare;

  let insertedId = 0;
  try {
    await dbModule.withSqliteWriteGate(() => dbModule.db.transaction(() => {
      insertedId = libraryFilesModule.LibraryFilesService.upsertLibraryFile({
        ...params,
        fileStat,
        preResolved,
      });
    })(), "import:media-commit");
  } finally {
    dbModule.db.prepare = originalPrepare;
  }

  assert.ok(insertedId > 0);
  assert.deepEqual(selectsInsideGate, [], `Expected 0 SELECTs inside write gate, saw: ${selectsInsideGate.join(" | ")}`);

  const row = dbModule.db.prepare(`
    SELECT artist_metadata_id, library_id, release_group_id, album_edition_id, track_id, recording_id, provider_item_id, file_path
    FROM TrackFiles WHERE id = ?
  `).get(insertedId) as {
    artist_metadata_id: number;
    library_id: number;
    release_group_id: number;
    album_edition_id: number;
    track_id: number;
    recording_id: number;
    provider_item_id: number;
    file_path: string;
  };
  const artistMetadataId = dbModule.db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = 'artist-prep-1'").pluck().get() as number;
  assert.equal(row.artist_metadata_id, artistMetadataId);
  assert.equal(row.library_id, stereoLibraryId);
  assert.equal(row.release_group_id, matched.releaseGroupId);
  assert.equal(row.album_edition_id, matched.editionId);
  assert.equal(row.track_id, matched.trackId);
  assert.equal(row.recording_id, matched.recordingId);
  assert.equal(row.provider_item_id, matched.providerTrackItemId);
  assert.equal(row.file_path, filePath);

  // Stale-row conflict safety: if another library inserts the same file_path
  // after prepareLibraryFileUpsert ran, upsertLibraryFile refuses to overwrite it.
  const racePath = path.join(musicRoot, "Prep Artist", "Prep Album", "02 - Race Track.flac");
  const raceParams = { ...params, filePath: racePath, expectedPath: racePath };
  const racePrepared = libraryFilesModule.LibraryFilesService.prepareLibraryFileUpsert(raceParams);
  dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, library_id, file_path, relative_path, library_root,
      filename, extension, file_type, quality
    ) VALUES (?, ?, ?, '02 - Race Track.flac', ?, '02 - Race Track.flac', 'flac', 'track', 'LOSSLESS')
  `).run(artistMetadataId, secondaryStereoLibraryId, racePath, musicRoot);

  assert.throws(
    () => libraryFilesModule.LibraryFilesService.upsertLibraryFile({
      ...raceParams,
      fileStat,
      preResolved: racePrepared,
    }),
    new RegExp(`already belongs to library ${secondaryStereoLibraryId}`),
  );
  const raceOwner = dbModule.db.prepare("SELECT library_id FROM TrackFiles WHERE file_path = ?").pluck().get(racePath);
  assert.equal(raceOwner, secondaryStereoLibraryId);
});
