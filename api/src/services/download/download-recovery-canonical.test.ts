import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-download-recovery-canonical-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

const dbModule = await import("../../database.js");
dbModule.initDatabase();
const { db } = dbModule;
const {
  getExistingLibraryFiles,
  getExistingLibraryMediaIds,
  isMissingImportFilesError,
  shouldQueueRedownloadForFailedImport,
} = await import("./download-recovery.js");
const { DownloadProcessor } = await import("./download-processor.js");

function resetRows() {
  db.prepare("DELETE FROM TrackFiles").run();
  // Release the deferred plan reference before its rows go.
  db.prepare("UPDATE LibraryEditions SET preferred_plan_key = NULL").run();
  db.prepare("DELETE FROM AcquisitionPlans").run();
  db.prepare("DELETE FROM LibraryEditions").run();
  db.prepare("DELETE FROM LibraryAlbums").run();
  db.prepare("DELETE FROM ProviderItems").run();
  db.prepare("DELETE FROM Tracks").run();
  db.prepare("DELETE FROM Recordings").run();
  db.prepare("DELETE FROM AlbumEditions").run();
  db.prepare("DELETE FROM Albums").run();
  db.prepare("DELETE FROM LibraryArtists").run();
  db.prepare("DELETE FROM ArtistMetadata").run();
  fs.rmSync(path.join(tempDir, "library"), { recursive: true, force: true });
}

beforeEach(resetRows);
afterEach(resetRows);

test("download recovery resolves existing album files through canonical provider offers", () => {
  const filePath = path.join(tempDir, "library", "music", "Artist", "Album", "01 - Track.flac");
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, "audio");

  const artist = db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)
    RETURNING id
  `).get("artist-mbid", "Artist") as { id: number };
  const releaseGroup = db.prepare(`
    INSERT INTO Albums (mbid, artist_metadata_id, artist_mbid, title, primary_type)
    VALUES (?, ?, ?, ?, ?)
    RETURNING id
  `).get("rg-mbid", artist.id, "artist-mbid", "Album", "album") as { id: number };
  const release = db.prepare(`
    INSERT INTO AlbumEditions (
      mbid, release_group_id, release_group_mbid, artist_metadata_id,
      artist_mbid, title, track_count, media_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING id
  `).get(
    "release-mbid",
    releaseGroup.id,
    "rg-mbid",
    artist.id,
    "artist-mbid",
    "Album",
    1,
    1,
  ) as { id: number };
  const recording = db.prepare(`
    INSERT INTO Recordings (
      mbid, artist_metadata_id, artist_mbid, title, is_video
    ) VALUES (?, ?, ?, ?, ?)
    RETURNING id
  `).get("recording-mbid", artist.id, "artist-mbid", "Track", 0) as { id: number };
  const track = db.prepare(`
    INSERT INTO Tracks (
      mbid, album_edition_id, release_mbid, recording_id, recording_mbid,
      title, medium_position, position
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING id
  `).get(
    "track-mbid",
    release.id,
    "release-mbid",
    recording.id,
    "recording-mbid",
    "Track",
    1,
    1,
  ) as { id: number };
  const providerRelease = db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES (?, ?, ?, ?)
    RETURNING id
  `).get("tidal", "release", "provider-album", "Album") as { id: number };
  db.prepare(`
    INSERT INTO ProviderEditionMatches (
      provider_edition_item_id, edition_id, relation, match_state,
      decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, 'exact', 'accepted', 'automatic', 1, 'test', 1)
  `).run(providerRelease.id, release.id);
  const library = db.prepare(`
    SELECT id, root_path FROM Libraries WHERE name = 'Stereo'
  `).get() as { id: number; root_path: string };
  db.prepare(`
    INSERT INTO LibraryAlbums (
      library_id, release_group_id, selection_mode, locked, reason, curation_version
    ) VALUES (?, ?, 'auto', 0, 'test', 1)
  `).run(library.id, releaseGroup.id);
  db.prepare(`
    INSERT INTO LibraryEditions (
      library_id, edition_id, selection_mode, reason, curation_version
    ) VALUES (?, ?, 'auto', 'test', 1)
  `).run(library.id, release.id);
  db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid,
      canonical_track_mbid, canonical_recording_mbid, provider, provider_entity_type,
      provider_id, release_group_id, album_edition_id, track_id, recording_id,
      library_slot, library_id, file_path, relative_path, library_root, filename,
      extension, file_type, file_class
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    artist.id,
    "artist-mbid",
    "rg-mbid",
    "release-mbid",
    "track-mbid",
    "recording-mbid",
    "tidal",
    "track",
    "provider-track",
    releaseGroup.id,
    release.id,
    track.id,
    recording.id,
    "stereo",
    library.id,
    filePath,
    path.relative(library.root_path, filePath),
    library.root_path,
    "01 - Track.flac",
    "flac",
    "track",
    "audio",
  );

  const spatialPath = path.join(tempDir, "library", "spatial", "Artist", "Album", "01 - Track.m4a");
  fs.mkdirSync(path.dirname(spatialPath), { recursive: true });
  fs.writeFileSync(spatialPath, "spatial-audio");
  const spatialLibrary = db.prepare(`
    SELECT id, root_path FROM Libraries WHERE name = 'Spatial'
  `).get() as { id: number; root_path: string };
  db.prepare(`
    INSERT INTO LibraryAlbums (
      library_id, release_group_id, selection_mode, locked, reason, curation_version
    ) VALUES (?, ?, 'auto', 0, 'test', 1)
  `).run(spatialLibrary.id, releaseGroup.id);
  db.prepare(`
    INSERT INTO LibraryEditions (
      library_id, edition_id, selection_mode, reason, curation_version
    ) VALUES (?, ?, 'auto', 'test', 1)
  `).run(spatialLibrary.id, release.id);
  db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid,
      canonical_track_mbid, canonical_recording_mbid, provider, provider_entity_type,
      provider_id, release_group_id, album_edition_id, track_id, recording_id,
      library_slot, library_id, file_path, relative_path, library_root, filename,
      extension, file_type, file_class
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    artist.id,
    "artist-mbid",
    "rg-mbid",
    "release-mbid",
    "track-mbid",
    "recording-mbid",
    "tidal",
    "track",
    "provider-track-spatial",
    releaseGroup.id,
    release.id,
    track.id,
    recording.id,
    "spatial",
    spatialLibrary.id,
    spatialPath,
    path.relative(spatialLibrary.root_path, spatialPath),
    spatialLibrary.root_path,
    "01 - Track.m4a",
    "m4a",
    "track",
    "audio",
  );

  const recovered = getExistingLibraryMediaIds("album", "provider-album", "tidal", library.id);

  assert.deepEqual(recovered, [String(track.id)]);
  const stereoFiles = getExistingLibraryFiles("album", "provider-album", "tidal", library.id);
  const spatialFiles = getExistingLibraryFiles("album", "provider-album", "tidal", spatialLibrary.id);
  assert.equal(stereoFiles.length, 1);
  assert.equal(spatialFiles.length, 1);
  assert.notEqual(stereoFiles[0]?.trackFileId, spatialFiles[0]?.trackFileId);

  fs.rmSync(filePath);
  const failedImport = {
    id: 2,
    name: "ImportDownload",
    status: "failed",
    error: "Import failed",
    payload: {
      type: "album",
      providerId: "provider-album",
      provider: "tidal",
      libraryId: library.id,
    },
  } as any;
  assert.equal(
    shouldQueueRedownloadForFailedImport(failedImport),
    true,
    "files in Spatial must not satisfy a failed Stereo import",
  );
  assert.equal(
    shouldQueueRedownloadForFailedImport({
      ...failedImport,
      payload: { ...failedImport.payload, libraryId: spatialLibrary.id },
    }),
    false,
    "same-library files still recover an import",
  );
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ProviderMedia'").get(), undefined);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ProviderAlbums'").get(), undefined);
});

test("failed imports with re-download hint queue a fresh download even when workspace exists", () => {
  const downloadPath = path.join(tempDir, "downloads", "albums", "provider-album", "job_1");
  fs.mkdirSync(downloadPath, { recursive: true });

  const shouldRedownload = shouldQueueRedownloadForFailedImport({
    id: 1,
    name: "ImportDownload",
    status: "failed",
    error: "Import files for album provider-album are no longer available. Re-download the item to retry import.",
    payload: {
      type: "album",
      providerId: "provider-album",
      path: downloadPath,
    },
  } as any);

  assert.equal(shouldRedownload, true);
});

test("download recovery scopes equal video IDs to the command provider", () => {
  const tidalPath = path.join(tempDir, "library", "videos", "tidal.mp4");
  const applePath = path.join(tempDir, "library", "videos", "apple.mp4");
  fs.mkdirSync(path.dirname(tidalPath), { recursive: true });
  fs.writeFileSync(tidalPath, "tidal-video");
  fs.writeFileSync(applePath, "apple-video");

  const artist = db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)
    RETURNING id
  `).get("artist-mbid", "Artist") as { id: number };
  const recordings = db.prepare(`
    INSERT INTO Recordings (mbid, artist_metadata_id, artist_mbid, title, is_video)
    VALUES
      ('tidal-recording', ?, 'artist-mbid', 'Tidal video', 1),
      ('apple-recording', ?, 'artist-mbid', 'Apple video', 1)
    RETURNING id, mbid
  `).all(artist.id, artist.id) as Array<{ id: number; mbid: string }>;
  const recordingByMbid = new Map(recordings.map((recording) => [recording.mbid, recording.id]));
  const providerVideos = db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'video', '99', 'Tidal video'),
    ('apple-music', 'video', '99', 'Apple video')
    RETURNING id, provider
  `).all() as Array<{ id: number; provider: string }>;
  const providerVideoByProvider = new Map(
    providerVideos.map((item) => [item.provider, item.id]),
  );
  db.prepare(`
    INSERT INTO ProviderVideoMatches (
      provider_video_item_id, recording_id, match_state, decision_source,
      confidence, method, matcher_version
    ) VALUES
      (?, ?, 'accepted', 'automatic', 1, 'test', 1),
      (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(
    providerVideoByProvider.get("tidal"),
    recordingByMbid.get("tidal-recording"),
    providerVideoByProvider.get("apple-music"),
    recordingByMbid.get("apple-recording"),
  );
  db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, canonical_artist_mbid, canonical_recording_mbid, recording_id,
      provider, provider_entity_type, provider_id, library_slot,
      file_path, relative_path, library_root, filename, extension, file_type,
      file_class
    ) VALUES
      (?, 'artist-mbid', 'tidal-recording', ?, 'tidal', 'video', '99', 'video', ?, 'tidal.mp4', ?, 'tidal.mp4', 'mp4', 'video', 'video'),
      (?, 'artist-mbid', 'apple-recording', ?, 'apple-music', 'video', '99', 'video', ?, 'apple.mp4', ?, 'apple.mp4', 'mp4', 'video', 'video')
  `).run(
    artist.id,
    recordingByMbid.get("tidal-recording"),
    tidalPath,
    path.dirname(tidalPath),
    artist.id,
    recordingByMbid.get("apple-recording"),
    applePath,
    path.dirname(applePath),
  );

  assert.deepEqual(
    getExistingLibraryMediaIds("video", "99", "tidal"),
    [String(recordingByMbid.get("tidal-recording"))],
  );
  assert.deepEqual(
    getExistingLibraryMediaIds("video", "99", "apple-music"),
    [String(recordingByMbid.get("apple-recording"))],
  );
});

test("isMissingImportFilesError matches typed, serialized, and hint errors only", () => {
  const err = new Error("Import files for album 693606394 are no longer available. Re-download the item to retry import.");
  assert.equal(isMissingImportFilesError(err), true);
  assert.equal(isMissingImportFilesError({ name: "MissingImportFilesError", message: "missing" }), true);
  assert.equal(isMissingImportFilesError(new Error("SQLITE_BUSY")), false);
  assert.equal(isMissingImportFilesError(null), false);
});

test("missing import files before library mutation requeue a fresh download up to max attempts", async () => {
  const processor = new DownloadProcessor() as any;
  const missingErr = Object.assign(
    new Error("Import files for album 693606394 are no longer available. Re-download the item to retry import."),
    { name: "MissingImportFilesError" },
  );

  // Case 1: untouched import (libraryMutationStartedAt = null), attempt 1, wait row attached -> requeue
  db.prepare(`
    INSERT INTO commands (id, name, ref_id, status, worker_id, attempt, payload)
    VALUES (88001, 'DownloadAlbum', '693606394', 'started', 'worker-a', 1, ?)
  `).run(JSON.stringify({
    provider: "deezer",
    providerId: "693606394",
    type: "album",
    downloadState: { state: "importing" },
    downloadImportHandoff: {
      readyAt: "2026-12-28T00:00:00.000Z",
      executionStartedAt: "2026-12-28T00:00:01.000Z",
      libraryMutationStartedAt: null,
      importPayload: { type: "album", provider: "deezer", providerId: "693606394" },
      resolved: { title: "Album", artist: "Artist", cover: null },
    },
  }));
  db.prepare(`
    INSERT INTO DownloadQueue (ref_key, media_kind, command_name, provider, provider_id, queue_order, command_id)
    VALUES ('693606394', 'album', 'DownloadAlbum', 'deezer', '693606394', 1, 88001)
  `).run();

  const requeued = await processor.tryRequeueMissingImportFiles(88001, "worker-a", missingErr);
  assert.equal(requeued, true);
  const row1 = db.prepare("SELECT status, worker_id, progress, payload FROM commands WHERE id = 88001").get() as {
    status: string;
    worker_id: string | null;
    progress: number;
    payload: string;
  };
  assert.equal(row1.status, "queued");
  assert.equal(row1.worker_id, null);
  assert.equal(row1.progress, 0);
  const payload1 = JSON.parse(row1.payload) as Record<string, unknown>;
  assert.equal(payload1.downloadImportHandoff, undefined);
  assert.equal(payload1.downloadState, undefined);

  // Case 2: libraryMutationStartedAt already set -> must NOT auto-redownload
  db.prepare(`
    INSERT INTO commands (id, name, ref_id, status, worker_id, attempt, payload)
    VALUES (88002, 'DownloadAlbum', '72081042', 'started', 'worker-b', 1, ?)
  `).run(JSON.stringify({
    provider: "deezer",
    providerId: "72081042",
    type: "album",
    downloadImportHandoff: {
      libraryMutationStartedAt: "2026-12-28T00:00:02.000Z",
      importPayload: { type: "album", provider: "deezer", providerId: "72081042" },
      resolved: { title: "Album", artist: "Artist", cover: null },
    },
  }));
  db.prepare(`
    INSERT INTO DownloadQueue (ref_key, media_kind, command_name, provider, provider_id, queue_order, command_id)
    VALUES ('72081042', 'album', 'DownloadAlbum', 'deezer', '72081042', 2, 88002)
  `).run();
  assert.equal(await processor.tryRequeueMissingImportFiles(88002, "worker-b", missingErr), false);

  // Case 3: attempt already at retry cap -> must fail visibly instead of looping
  db.prepare(`
    INSERT INTO commands (id, name, ref_id, status, worker_id, attempt, payload)
    VALUES (88003, 'DownloadAlbum', '164591122', 'started', 'worker-c', 3, ?)
  `).run(JSON.stringify({
    provider: "deezer",
    providerId: "164591122",
    type: "album",
    downloadImportHandoff: {
      libraryMutationStartedAt: null,
      importPayload: { type: "album", provider: "deezer", providerId: "164591122" },
      resolved: { title: "Album", artist: "Artist", cover: null },
    },
  }));
  db.prepare(`
    INSERT INTO DownloadQueue (ref_key, media_kind, command_name, provider, provider_id, queue_order, command_id)
    VALUES ('164591122', 'album', 'DownloadAlbum', 'deezer', '164591122', 3, 88003)
  `).run();
  assert.equal(await processor.tryRequeueMissingImportFiles(88003, "worker-c", missingErr), false);

  db.prepare("DELETE FROM DownloadQueue WHERE command_id IN (88001, 88002, 88003)").run();
  db.prepare("DELETE FROM commands WHERE id IN (88001, 88002, 88003)").run();
});

test("dispatchDownloadPhase clears entry.downloadPath before emitProgress so a late event error cannot delete staged files", async () => {
  const { downloadEvents } = await import("./download-events.js");
  const { CommandQueueManager } = await import("../commands/command-queue-manager.js");
  const { Config } = await import("../config/config.js");

  const stagingDir = path.join(tempDir, "downloads", "albums", "deezer", "handoff-guard", "job_88010");
  fs.mkdirSync(stagingDir, { recursive: true });
  const stagedFile = path.join(stagingDir, "01.flac");
  fs.writeFileSync(stagedFile, "audio-bytes");

  const origGetDownloadPath = Config.getDownloadPath.bind(Config);
  Config.getDownloadPath = () => path.join(tempDir, "downloads");

  const jobId = CommandQueueManager.push("DownloadAlbum", {
    provider: "deezer",
    providerId: "handoff-guard",
    type: "album",
    title: "Handoff Album",
    artist: "Artist",
  });
  db.prepare("UPDATE commands SET attempts = 3 WHERE id = ?").run(jobId);

  const processor = new DownloadProcessor() as any;
  const origEnsure = processor.ensureMetadataReady;
  const origDownloadItem = processor.downloadItem;
  const origEmitProgress = downloadEvents.emitProgress.bind(downloadEvents);
  const origEmitFailed = downloadEvents.emitFailed.bind(downloadEvents);
  const origEmitStarted = downloadEvents.emitStarted.bind(downloadEvents);

  processor.ensureMetadataReady = async () => {};
  processor.downloadItem = async (_id: number, _pid: string, _type: string, _payload: unknown, entry: any) => {
    entry.downloadPath = stagingDir;
  };
  downloadEvents.emitStarted = () => {};
  downloadEvents.emitFailed = () => {};
  downloadEvents.emitProgress = (_id: number, payload: { state?: string }) => {
    if (payload.state === "importPending") {
      throw new Error("SSE listener boom after handoff commit");
    }
  };

  try {
    const job = CommandQueueManager.get(jobId)!;
    await processor.dispatchDownloadPhase(job);
    assert.equal(fs.existsSync(stagedFile), true, "staged media must survive an error thrown after downloadImportHandoff commits");
  } finally {
    processor.ensureMetadataReady = origEnsure;
    processor.downloadItem = origDownloadItem;
    downloadEvents.emitProgress = origEmitProgress;
    downloadEvents.emitFailed = origEmitFailed;
    downloadEvents.emitStarted = origEmitStarted;
    Config.getDownloadPath = origGetDownloadPath;
    clearInterval(processor.progressFlushTimer);
    processor.progressBuffer?.clear();
    db.prepare("DELETE FROM commands WHERE id = ?").run(jobId);
  }
});
