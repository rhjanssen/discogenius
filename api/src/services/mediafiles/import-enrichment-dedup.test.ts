import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
const downloadRoot = path.join(tempDir, "downloads");
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;
process.env.MUSIC_PATH = musicRoot;
process.env.SPATIAL_PATH = spatialRoot;
process.env.VIDEO_PATH = videoRoot;
process.env.DOWNLOAD_PATH = downloadRoot;

let dbModule: typeof import("../../database.js");
let configModule: typeof import("../config/config.js");
let libraryFilesModule: typeof import("./library-files.js");
let importModule: typeof import("./downloaded-tracks-import-service.js");
let supplementsModule: typeof import("./provider-track-tag-supplement-service.js");
let lyricsModule: typeof import("./track-lyrics-materializer.js");
let audioTagModule: typeof import("./audio-tag-service.js");
let organizerModule: typeof import("./organizer.js");
let providersModule: typeof import("../providers/index.js");
let commandQueueModule: typeof import("../commands/command-queue-manager.js");
let refreshAlbumModule: typeof import("../music/refresh-album-service.js");
let downloadRoutingModule: typeof import("../download/download-routing.js");

let stereoLibraryId = 0;
let secondaryStereoLibraryId = 0;

function writeConfig(overrides: {
  writeAudioTagsPolicy?: "no" | "new_files" | "all_files" | "sync";
  embedReplaygain?: boolean;
  saveLyrics?: boolean;
  embedLyrics?: boolean;
  embedCover?: boolean;
  saveAlbumCover?: boolean;
  saveArtistPicture?: boolean;
  saveNfo?: boolean;
}) {
  const config = configModule.readConfig();
  config.path.music_path = musicRoot;
  config.path.spatial_path = spatialRoot;
  config.path.video_path = videoRoot;
  config.metadata.write_audio_tags_policy = overrides.writeAudioTagsPolicy ?? "all_files";
  config.metadata.embed_replaygain = overrides.embedReplaygain ?? true;
  config.metadata.save_lyrics = overrides.saveLyrics ?? false;
  config.metadata.save_album_cover = overrides.saveAlbumCover ?? false;
  config.metadata.save_artist_picture = overrides.saveArtistPicture ?? false;
  config.metadata.save_nfo = overrides.saveNfo ?? false;
  config.quality.embed_lyrics = overrides.embedLyrics ?? false;
  config.quality.embed_cover = overrides.embedCover ?? false;
  configModule.writeConfig(config);
}

before(async () => {
  fs.mkdirSync(musicRoot, { recursive: true });
  fs.mkdirSync(spatialRoot, { recursive: true });
  fs.mkdirSync(videoRoot, { recursive: true });
  fs.mkdirSync(downloadRoot, { recursive: true });
  dbModule = await import("../../database.js");
  dbModule.initDatabase();
  configModule = await import("../config/config.js");
  libraryFilesModule = await import("./library-files.js");
  importModule = await import("./downloaded-tracks-import-service.js");
  supplementsModule = await import("./provider-track-tag-supplement-service.js");
  lyricsModule = await import("./track-lyrics-materializer.js");
  audioTagModule = await import("./audio-tag-service.js");
  organizerModule = await import("./organizer.js");
  providersModule = await import("../providers/index.js");
  commandQueueModule = await import("../commands/command-queue-manager.js");
  refreshAlbumModule = await import("../music/refresh-album-service.js");
  downloadRoutingModule = await import("../download/download-routing.js");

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

test("a file that left the library before its extras were added is no failure", async () => {
  const originalRefresh = supplementsModule.ProviderTrackTagSupplementService.refresh;
  const originalApply = audioTagModule.AudioTagService.apply;
  supplementsModule.ProviderTrackTagSupplementService.refresh = async () => 1;
  writeConfig({ writeAudioTagsPolicy: "all_files", embedReplaygain: true, saveLyrics: false, embedLyrics: false });
  try {
    await importModule.enrichImportedFiles(baseEnrichPayload([990_001]));

    const artistId = Number(dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('artist-extras', 'Artist')").run().lastInsertRowid);
    const fileId = Number(dbModule.db.prepare(`
      INSERT INTO TrackFiles (artist_metadata_id, file_type, library_slot, library_root, file_path, relative_path, filename, extension)
      VALUES (?, 'track', 'stereo', 'music', '/music/extras.flac', 'extras.flac', 'extras.flac', 'flac')
    `).run(artistId).lastInsertRowid);
    audioTagModule.AudioTagService.apply = async () => (
      { retagged: 0, skipped: 0, missing: 0, errors: [{ id: fileId, error: "Metadata write failed" }] }
    );
    await assert.rejects(importModule.enrichImportedFiles(baseEnrichPayload([fileId])), /Metadata write failed/);
  } finally {
    supplementsModule.ProviderTrackTagSupplementService.refresh = originalRefresh;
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

test("shouldQueueImportEnrichment queues the clean-up of replaced copies when that is all there is to do", async () => {
  const { updateConfig } = await import("../config/config.js");
  updateConfig("monitoring", { remove_unmonitored_files: true });
  try {
    assert.equal(
      importModule.shouldQueueImportEnrichment({
        metadataConfig: { write_audio_tags_policy: "no", embed_replaygain: false, save_lyrics: false } as any,
        qualityConfig: { embed_lyrics: false, embed_cover: false } as any,
        provider: "tidal",
        type: "album",
        albumVideoCover: null,
      }),
      true,
    );
  } finally {
    updateConfig("monitoring", { remove_unmonitored_files: false });
  }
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

function createTinyFlac(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const generated = spawnSync("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=0.1",
    "-c:a", "flac",
    filePath,
  ], { encoding: "utf8" });
  assert.equal(generated.status, 0, generated.stderr || "ffmpeg failed to generate tiny flac fixture");
}

function seedAlbumForVideoCoverTest(options: {
  suffix: string;
  provider: string;
  providerAlbumId: string;
  providerTrackId: string;
  storedVideoCover?: string | null;
}): { releaseGroupMbid: string; releaseMbid: string } {
  const artistMbid = `vc-artist-${options.suffix}`;
  const releaseGroupMbid = `vc-rg-${options.suffix}`;
  const releaseMbid = `vc-rel-${options.suffix}`;
  const trackMbid = `vc-trk-${options.suffix}`;
  const recordingMbid = `vc-rec-${options.suffix}`;
  seedCanonicalAlbum(dbModule.db, {
    artistMbid,
    artistName: `VC Artist ${options.suffix}`,
    releaseGroupMbid,
    releaseMbid,
    title: `VC Album ${options.suffix}`,
    tracks: [{ trackMbid, recordingMbid, title: `VC Track ${options.suffix}`, position: 1 }],
  });
  dbModule.db.prepare("UPDATE AlbumEditions SET release_group_id = (SELECT id FROM Albums WHERE mbid = AlbumEditions.release_group_mbid) WHERE mbid = ?").run(releaseMbid);
  dbModule.db.prepare("UPDATE Tracks SET album_edition_id = (SELECT id FROM AlbumEditions WHERE mbid = Tracks.release_mbid) WHERE mbid = ?").run(trackMbid);
  if (options.storedVideoCover !== undefined) {
    dbModule.db.prepare("UPDATE Albums SET video_cover = ? WHERE mbid = ?").run(options.storedVideoCover, releaseGroupMbid);
  }
  seedAcceptedProviderTrackMatch(dbModule.db, {
    provider: options.provider,
    providerEditionId: options.providerAlbumId,
    providerTrackId: options.providerTrackId,
    releaseMbid,
    trackMbid,
    quality: "LOSSLESS",
  });
  return { releaseGroupMbid, releaseMbid };
}

test("provider capabilities declare albumVideoCovers accurately and helper gates unknown providers", () => {
  const expected: Record<string, boolean> = {
    tidal: true,
    "apple-music": true,
    deezer: false,
    "youtube-music": false,
    soundcloud: false,
  };
  for (const [providerId, supports] of Object.entries(expected)) {
    const provider = providersModule.streamingProviderManager.getStreamingProvider(providerId);
    assert.equal(provider.capabilities.albumVideoCovers, supports, `capabilities.albumVideoCovers mismatch for ${providerId}`);
    assert.equal(organizerModule.providerSupportsAlbumVideoCovers(providerId), supports, `helper mismatch for ${providerId}`);
  }
  assert.equal(organizerModule.providerSupportsAlbumVideoCovers("nonexistent-provider"), false);
  assert.equal(organizerModule.providerSupportsAlbumVideoCovers(""), false);
  assert.equal(organizerModule.providerSupportsAlbumVideoCovers(null), false);
});

test("resolveAlbumVideoCoverForLibrary skips getAlbum on non-video-cover providers when stored cover is absent", async () => {
  const cases: Array<{ providerId: string; shouldCallGetAlbum: boolean; returnedCover: string }> = [
    { providerId: "deezer", shouldCallGetAlbum: false, returnedCover: "should-never-be-called" },
    { providerId: "youtube-music", shouldCallGetAlbum: false, returnedCover: "should-never-be-called" },
    { providerId: "soundcloud", shouldCallGetAlbum: false, returnedCover: "should-never-be-called" },
    { providerId: "tidal", shouldCallGetAlbum: true, returnedCover: "tidal-vc-uuid" },
    { providerId: "apple-music", shouldCallGetAlbum: true, returnedCover: "https://mzstatic.com/editorial/motion.m3u8" },
  ];

  for (const entry of cases) {
    const provider = providersModule.streamingProviderManager.getStreamingProvider(entry.providerId);
    const originalGetAlbum = provider.getAlbum;
    let getAlbumCalls = 0;
    const rgMbid = `vc-resolve-rg-${entry.providerId}`;
    dbModule.db.prepare("INSERT OR IGNORE INTO ArtistMetadata (mbid, name) VALUES (?, ?)").run(`vc-resolve-artist-${entry.providerId}`, "Resolve Artist");
    dbModule.db.prepare("INSERT OR REPLACE INTO Albums (mbid, artist_mbid, title, video_cover) VALUES (?, ?, ?, NULL)").run(
      rgMbid,
      `vc-resolve-artist-${entry.providerId}`,
      `Resolve Album ${entry.providerId}`,
    );

    provider.getAlbum = async (id: string | number) => {
      getAlbumCalls += 1;
      return {
        providerId: String(id),
        title: `Album ${id}`,
        artist: { providerId: "a1", name: "Resolve Artist" },
        videoCover: entry.returnedCover,
        trackCount: 1,
      };
    };
    try {
      const resolved = await organizerModule.resolveAlbumVideoCoverForLibrary({
        storedVideoCover: null,
        provider: entry.providerId,
        providerAlbumId: `alb-${entry.providerId}`,
        releaseGroupMbid: rgMbid,
      });
      if (entry.shouldCallGetAlbum) {
        assert.equal(getAlbumCalls, 1, `${entry.providerId} should call getAlbum when storedVideoCover is absent`);
        assert.equal(resolved, entry.returnedCover);
        const persisted = dbModule.db.prepare("SELECT video_cover FROM Albums WHERE mbid = ?").pluck().get(rgMbid);
        assert.equal(persisted, entry.returnedCover);
      } else {
        assert.equal(getAlbumCalls, 0, `${entry.providerId} must skip getAlbum when albumVideoCovers is false`);
        assert.equal(resolved, null);
      }

      // When storedVideoCover is already populated, return it without calling getAlbum regardless of provider.
      getAlbumCalls = 0;
      const stored = `stored-vc-${entry.providerId}`;
      const fromStored = await organizerModule.resolveAlbumVideoCoverForLibrary({
        storedVideoCover: stored,
        provider: entry.providerId,
        providerAlbumId: `alb-${entry.providerId}`,
        releaseGroupMbid: rgMbid,
      });
      assert.equal(fromStored, stored);
      assert.equal(getAlbumCalls, 0, `${entry.providerId} should reuse storedVideoCover without calling getAlbum`);
    } finally {
      provider.getAlbum = originalGetAlbum;
    }
  }
});

test("organizeDownload gates albumVideoCover by provider capability and storedVideoCover for album and track imports", async () => {
  writeConfig({
    writeAudioTagsPolicy: "no",
    embedReplaygain: false,
    saveLyrics: false,
    embedLyrics: false,
    embedCover: false,
    saveAlbumCover: true,
    saveArtistPicture: false,
    saveNfo: false,
  });
  const metadataConfig = configModule.Config.getMetadataConfig();
  const qualityConfig = configModule.Config.getQualityConfig();

  const originalRefreshMetadata = refreshAlbumModule.RefreshAlbumService.refreshMetadata;
  const originalRefreshTracks = refreshAlbumModule.RefreshAlbumService.refreshTracks;
  refreshAlbumModule.RefreshAlbumService.refreshMetadata = async () => {};
  refreshAlbumModule.RefreshAlbumService.refreshTracks = async () => {};

  const providerRestores: Array<() => void> = [];
  const getAlbumCounts = new Map<string, number>();

  const stubProvider = (providerId: string) => {
    const provider = providersModule.streamingProviderManager.getStreamingProvider(providerId);
    const origGetAlbum = provider.getAlbum;
    const origGetTrack = provider.getTrack;
    const origGetAlbumTracks = provider.getAlbumTracks;
    const origGetArtworkUrl = provider.getArtworkUrl;
    getAlbumCounts.set(providerId, 0);
    provider.getAlbum = async (id: string | number) => {
      getAlbumCounts.set(providerId, (getAlbumCounts.get(providerId) ?? 0) + 1);
      return {
        providerId: String(id),
        title: `Stub Album ${id}`,
        artist: { providerId: `artist-${providerId}`, name: `Stub Artist ${providerId}` },
        trackCount: 1,
      };
    };
    provider.getAlbumTracks = async () => [];
    // The still cover may ask the provider for the album; this test counts the calls for the animated one.
    provider.getArtworkUrl = async () => null;
    provider.getTrack = async (id: string | number) => ({
      providerId: String(id),
      title: `Stub Track ${id}`,
      artist: { providerId: `artist-${providerId}`, name: `Stub Artist ${providerId}` },
      album: {
        providerId: `alb-${id}`,
        title: `Stub Album ${id}`,
        artist: { providerId: `artist-${providerId}`, name: `Stub Artist ${providerId}` },
      },
      duration: 180,
      trackNumber: 1,
    });
    providerRestores.push(() => {
      provider.getAlbum = origGetAlbum;
      provider.getTrack = origGetTrack;
      provider.getAlbumTracks = origGetAlbumTracks;
      provider.getArtworkUrl = origGetArtworkUrl;
    });
  };

  try {
    for (const id of ["deezer", "youtube-music", "soundcloud", "tidal", "apple-music"]) {
      stubProvider(id);
    }

    // (a) Non-supporting providers (album import, no storedVideoCover) -> undefined albumVideoCover, skip queueing, skip getAlbum.
    for (const providerId of ["deezer", "youtube-music", "soundcloud"]) {
      const suffix = `alb-no-${providerId}`;
      const providerAlbumId = `pa-${suffix}`;
      const providerTrackId = `pt-${suffix}`;
      const { releaseGroupMbid, releaseMbid } = seedAlbumForVideoCoverTest({
        suffix,
        provider: providerId,
        providerAlbumId,
        providerTrackId,
        storedVideoCover: null,
      });
      const staging = downloadRoutingModule.getDownloadWorkspacePath("album", providerAlbumId, providerId);
      createTinyFlac(path.join(staging, `${providerTrackId}.flac`));

      const result = await organizerModule.OrganizerService.organizeDownload({
        type: "album",
        provider: providerId,
        providerId: providerAlbumId,
        libraryId: stereoLibraryId,
        slot: "stereo",
        downloadPath: staging,
        releaseGroupMbid,
        releaseMbid,
      });
      assert.equal(result.albumVideoCover, undefined, `${providerId} album import must leave albumVideoCover undefined`);
      assert.equal(
        importModule.shouldQueueImportEnrichment({
          metadataConfig,
          qualityConfig,
          provider: providerId,
          type: "album",
          albumVideoCover: result.albumVideoCover,
        }),
        false,
        `${providerId} album import must skip queueing enrichment when supplements/lyrics are disabled`,
      );
      const resolved = await organizerModule.resolveAlbumVideoCoverForLibrary({
        storedVideoCover: null,
        provider: providerId,
        providerAlbumId,
        releaseGroupMbid,
      });
      assert.equal(resolved, null);
      assert.equal(getAlbumCounts.get(providerId), 0, `${providerId} must not call getAlbum during import/resolve`);
    }

    // Non-supporting provider track import (no storedVideoCover) -> undefined albumVideoCover.
    {
      const suffix = "trk-no-deezer";
      const providerAlbumId = `pa-${suffix}`;
      const providerTrackId = `pt-${suffix}`;
      const { releaseGroupMbid, releaseMbid } = seedAlbumForVideoCoverTest({
        suffix,
        provider: "deezer",
        providerAlbumId,
        providerTrackId,
        storedVideoCover: null,
      });
      const staging = downloadRoutingModule.getDownloadWorkspacePath("track", providerTrackId, "deezer");
      createTinyFlac(path.join(staging, `${providerTrackId}.flac`));
      const result = await organizerModule.OrganizerService.organizeDownload({
        type: "track",
        provider: "deezer",
        providerId: providerTrackId,
        libraryId: stereoLibraryId,
        slot: "stereo",
        downloadPath: staging,
        releaseGroupMbid,
        releaseMbid,
      });
      assert.equal(result.albumVideoCover, undefined, "deezer track import must leave albumVideoCover undefined");
    }

    // Coalescing check: two deezer imports with undefined albumVideoCover coalesce into one queued row.
    dbModule.db.prepare("DELETE FROM commands WHERE name = ?").run(commandQueueModule.CommandNames.EnrichImportedFiles);
    const firstCmdId = commandQueueModule.CommandQueueManager.enqueueOrCoalesceEnrichImportedFiles({
      title: "Deezer Import 1",
      fileIds: [9001],
      provider: "deezer",
      albumProviderIds: ["pa-alb-no-deezer"],
      trackProviderIds: [],
      albumVideoCover: undefined,
    }, "import-enrichment:dz-1");
    const secondCmdId = commandQueueModule.CommandQueueManager.enqueueOrCoalesceEnrichImportedFiles({
      title: "Deezer Import 2",
      fileIds: [9002],
      provider: "deezer",
      albumProviderIds: ["pa-alb-no-deezer-2"],
      trackProviderIds: [],
      albumVideoCover: undefined,
    }, "import-enrichment:dz-2");
    assert.equal(secondCmdId, firstCmdId, "Deezer enrichment payloads without albumVideoCover must coalesce");
    const queuedDeezer = dbModule.db.prepare("SELECT payload FROM commands WHERE id = ?").get(firstCmdId) as { payload: string };
    assert.deepEqual(JSON.parse(queuedDeezer.payload).fileIds, [9001, 9002]);

    // (b) Supporting providers (album import, no storedVideoCover) -> still build albumVideoCover.
    for (const providerId of ["tidal", "apple-music"]) {
      const suffix = `alb-yes-${providerId}`;
      const providerAlbumId = `pa-${suffix}`;
      const providerTrackId = `pt-${suffix}`;
      const { releaseGroupMbid, releaseMbid } = seedAlbumForVideoCoverTest({
        suffix,
        provider: providerId,
        providerAlbumId,
        providerTrackId,
        storedVideoCover: null,
      });
      const staging = downloadRoutingModule.getDownloadWorkspacePath("album", providerAlbumId, providerId);
      createTinyFlac(path.join(staging, `${providerTrackId}.flac`));
      const result = await organizerModule.OrganizerService.organizeDownload({
        type: "album",
        provider: providerId,
        providerId: providerAlbumId,
        libraryId: stereoLibraryId,
        slot: "stereo",
        downloadPath: staging,
        releaseGroupMbid,
        releaseMbid,
      });
      assert.ok(result.albumVideoCover, `${providerId} album import must construct albumVideoCover`);
      assert.equal(result.albumVideoCover?.provider, providerId);
      assert.equal(
        importModule.shouldQueueImportEnrichment({
          metadataConfig,
          qualityConfig,
          provider: providerId,
          type: "album",
          albumVideoCover: result.albumVideoCover,
        }),
        true,
      );
    }

    // (c) Album with storedVideoCover already populated still builds albumVideoCover on Deezer (album & track imports).
    {
      const suffix = "alb-stored-deezer";
      const providerAlbumId = `pa-${suffix}`;
      const providerTrackId = `pt-${suffix}`;
      const storedCover = "tidal-preexisting-video-cover-uuid";
      const { releaseGroupMbid, releaseMbid } = seedAlbumForVideoCoverTest({
        suffix,
        provider: "deezer",
        providerAlbumId,
        providerTrackId,
        storedVideoCover: storedCover,
      });
      const staging = downloadRoutingModule.getDownloadWorkspacePath("album", providerAlbumId, "deezer");
      createTinyFlac(path.join(staging, `${providerTrackId}.flac`));
      const albumResult = await organizerModule.OrganizerService.organizeDownload({
        type: "album",
        provider: "deezer",
        providerId: providerAlbumId,
        libraryId: stereoLibraryId,
        slot: "stereo",
        downloadPath: staging,
        releaseGroupMbid,
        releaseMbid,
      });
      assert.ok(albumResult.albumVideoCover, "deezer album import must preserve albumVideoCover when storedVideoCover is populated");
      assert.equal(albumResult.albumVideoCover?.storedVideoCover, storedCover);
    }
    {
      const suffix = "trk-stored-deezer";
      const providerAlbumId = `pa-${suffix}`;
      const providerTrackId = `pt-${suffix}`;
      const storedCover = "apple-preexisting-motion-url.m3u8";
      const { releaseGroupMbid, releaseMbid } = seedAlbumForVideoCoverTest({
        suffix,
        provider: "deezer",
        providerAlbumId,
        providerTrackId,
        storedVideoCover: storedCover,
      });
      const staging = downloadRoutingModule.getDownloadWorkspacePath("track", providerTrackId, "deezer");
      createTinyFlac(path.join(staging, `${providerTrackId}.flac`));
      const trackResult = await organizerModule.OrganizerService.organizeDownload({
        type: "track",
        provider: "deezer",
        providerId: providerTrackId,
        libraryId: stereoLibraryId,
        slot: "stereo",
        downloadPath: staging,
        releaseGroupMbid,
        releaseMbid,
      });
      assert.ok(trackResult.albumVideoCover, "deezer track import must preserve albumVideoCover when storedVideoCover is populated");
      assert.equal(trackResult.albumVideoCover?.storedVideoCover, storedCover);
    }
  } finally {
    for (const restore of providerRestores) restore();
    refreshAlbumModule.RefreshAlbumService.refreshMetadata = originalRefreshMetadata;
    refreshAlbumModule.RefreshAlbumService.refreshTracks = originalRefreshTracks;
  }
});

test("enrichImportedFiles processes legacy singular albumVideoCover and coalesced albumVideoCovers[], deduplicates, and isolates per-album failures", async () => {
  const originalRefresh = supplementsModule.ProviderTrackTagSupplementService.refresh;
  const originalMaterialize = lyricsModule.TrackLyricsMaterializer.materializeForFileIds;
  const originalApply = audioTagModule.AudioTagService.apply;
  const originalSaveVideoCover = organizerModule.OrganizerService.saveAlbumVideoCover;

  const savedCovers: string[] = [];
  let materializeCalls = 0;

  writeConfig({ writeAudioTagsPolicy: "all_files", embedReplaygain: true, saveLyrics: true, embedLyrics: false });
  supplementsModule.ProviderTrackTagSupplementService.refresh = async () => 0;
  lyricsModule.TrackLyricsMaterializer.materializeForFileIds = async () => {
    materializeCalls += 1;
    return {
      lyricsByFileId: new Map(),
      unanswered: new Set(),
      discovered: 0,
      saved: 0,
      missing: 0,
      removed: 0,
    };
  };
  audioTagModule.AudioTagService.apply = async () => ({ retagged: 0, skipped: 0, missing: 0, errors: [] });
  organizerModule.OrganizerService.saveAlbumVideoCover = async (request) => {
    savedCovers.push(`${request.provider}:${request.providerAlbumId}:${request.albumDir}`);
    if (request.providerAlbumId === "vc-fail") {
      throw new Error("simulated animated cover download failure");
    }
  };

  const makeCover = (providerAlbumId: string, albumDir = `/music/Artist/${providerAlbumId}`) => ({
    artistId: "artist-1",
    libraryId: stereoLibraryId,
    albumId: `alb-${providerAlbumId}`,
    albumDir,
    libraryRoot: musicRoot,
    storedVideoCover: null,
    provider: "tidal",
    providerAlbumId,
    releaseGroupMbid: `rg-${providerAlbumId}`,
    releaseMbid: `rel-${providerAlbumId}`,
  });

  try {
    // Legacy singular albumVideoCover still works.
    await importModule.enrichImportedFiles({
      ...baseEnrichPayload([201]),
      albumVideoCover: makeCover("vc-legacy"),
    });
    assert.deepEqual(savedCovers, ["tidal:vc-legacy:/music/Artist/vc-legacy"]);
    assert.equal(materializeCalls, 1);

    // Coalesced batch with both legacy singular + array, duplicate entry, and failing middle entry.
    savedCovers.length = 0;
    materializeCalls = 0;
    await importModule.enrichImportedFiles({
      ...baseEnrichPayload([202, 203, 204]),
      albumVideoCover: makeCover("vc-first"),
      albumVideoCovers: [
        makeCover("vc-first"),
        makeCover("vc-fail"),
        makeCover("vc-last"),
      ],
    });
    assert.deepEqual(savedCovers, [
      "tidal:vc-first:/music/Artist/vc-first",
      "tidal:vc-fail:/music/Artist/vc-fail",
      "tidal:vc-last:/music/Artist/vc-last",
    ]);
    assert.equal(materializeCalls, 1, "a failing album video cover must not abort the remaining covers or lyrics phase");
  } finally {
    supplementsModule.ProviderTrackTagSupplementService.refresh = originalRefresh;
    lyricsModule.TrackLyricsMaterializer.materializeForFileIds = originalMaterialize;
    audioTagModule.AudioTagService.apply = originalApply;
    organizerModule.OrganizerService.saveAlbumVideoCover = originalSaveVideoCover;
  }
});
