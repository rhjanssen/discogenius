/**
 * End-to-end import through the real pipeline on a temporary library:
 * staged download -> disk admission (album-folder lock + HDD permit) ->
 * organize -> SQLite write -> tag write -> embedded cover -> TrackFiles rows.
 *
 * The import is started the way the download processor starts it in
 * production: from a queue wake scheduled by a command-status event that was
 * emitted inside a SQLite write section. Deploy d2ae132a failed every import
 * on that path ("album folder lock requested while the SQLite write gate is
 * held") because the gate's async context leaked into the wake.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { seedAcceptedProviderTrackMatch, seedCanonicalAlbum } from "../../test-support/normalized-provider-fixtures.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-import-pipeline-"));
const musicRoot = path.join(tempDir, "stereo");
const downloadRoot = path.join(tempDir, "downloads");
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;
process.env.MUSIC_PATH = musicRoot;
process.env.SPATIAL_PATH = path.join(tempDir, "spatial");
process.env.VIDEO_PATH = path.join(tempDir, "video");
process.env.DOWNLOAD_PATH = downloadRoot;
// Offline: catalogue refresh, artwork and lyric lookups must fail fast.
process.env.HTTP_PROXY = "http://127.0.0.1:9";
process.env.HTTPS_PROXY = "http://127.0.0.1:9";
process.env.NO_PROXY = "";

const ARTIST_MBID = "artist-pipeline";

let dbModule: typeof import("../../database.js");
let importModule: typeof import("./downloaded-tracks-import-service.js");
let queueModule: typeof import("../commands/command-queue-manager.js");
let configModule: typeof import("../config/config.js");
let coversModule: typeof import("../metadata/media-cover-service.js");
let eventsModule: typeof import("../commands/app-events.js");
let mm: typeof import("music-metadata");

type AlbumFixture = {
  providerId: string;
  releaseGroupMbid: string;
  releaseMbid: string;
  title: string;
  tracks: Array<{ providerTrackId: string; trackMbid: string; recordingMbid: string; title: string; position: number }>;
};

function album(key: string, title: string): AlbumFixture {
  return {
    providerId: `${key}-release`,
    releaseGroupMbid: `rg-${key}`,
    releaseMbid: `rel-${key}`,
    title,
    tracks: [1, 2].map((position) => ({
      providerTrackId: `${key}track${position}`,
      trackMbid: `track-${key}-${position}`,
      recordingMbid: `recording-${key}-${position}`,
      title: `${title} Song ${position}`,
      position,
    })),
  };
}

const FIRST = album("first", "First Album");
const SECOND = album("second", "Second Album");
const THIRD = album("third", "Third Album");
const INTERRUPTED = album("interrupted", "Interrupted Album");
const DAMAGED = album("damaged", "Damaged Album");
const PARALLEL = album("parallel", "Parallel Album");

before(async () => {
  for (const dir of [musicRoot, process.env.SPATIAL_PATH!, process.env.VIDEO_PATH!, downloadRoot]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  dbModule = await import("../../database.js");
  dbModule.initDatabase();
  importModule = await import("./downloaded-tracks-import-service.js");
  queueModule = await import("../commands/command-queue-manager.js");
  configModule = await import("../config/config.js");
  coversModule = await import("../metadata/media-cover-service.js");
  eventsModule = await import("../commands/app-events.js");
  mm = await import("music-metadata");
  const config = configModule.readConfig();
  config.metadata.save_album_cover = false;
  config.metadata.save_artist_picture = false;
  config.metadata.save_video_thumbnail = false;
  config.metadata.embed_video_thumbnail = false;
  config.metadata.save_nfo = false;
  config.metadata.save_lyrics = false;
  config.metadata.write_audio_tags_policy = "all_files";
  config.quality.embed_cover = true;
  configModule.writeConfig(config);
  const refresh = await import("../music/refresh-album-service.js");
  refresh.RefreshAlbumService.refreshMetadata = async () => {};
  refresh.RefreshAlbumService.refreshTracks = async () => {};
});

after(() => {
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function run(command: string, args: string[]): void {
  const result = spawnSync(command, args, { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || `${command} failed`);
}

function seed(fixture: AlbumFixture): void {
  seedCanonicalAlbum(dbModule.db, {
    artistMbid: ARTIST_MBID,
    artistName: "Pipeline Artist",
    releaseGroupMbid: fixture.releaseGroupMbid,
    releaseMbid: fixture.releaseMbid,
    title: fixture.title,
    tracks: fixture.tracks.map(({ trackMbid, recordingMbid, title, position }) => ({ trackMbid, recordingMbid, title, position })),
  });
  dbModule.db.prepare(`
    UPDATE AlbumEditions SET release_group_id = (SELECT id FROM Albums WHERE mbid = AlbumEditions.release_group_mbid)
  `).run();
  dbModule.db.prepare(`
    UPDATE Tracks SET album_edition_id = (SELECT id FROM AlbumEditions WHERE mbid = Tracks.release_mbid)
  `).run();
  for (const track of fixture.tracks) {
    seedAcceptedProviderTrackMatch(dbModule.db, {
      provider: "tidal",
      providerEditionId: fixture.providerId,
      providerTrackId: track.providerTrackId,
      releaseMbid: fixture.releaseMbid,
      trackMbid: track.trackMbid,
      quality: "LOSSLESS",
    });
  }
  // Cached album art: the import embeds it without a network fetch.
  const cover = coversModule.getMediaCoverPath(fixture.releaseGroupMbid, "Album", "cover", ".jpg");
  fs.mkdirSync(path.dirname(cover), { recursive: true });
  run("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=600x600", "-frames:v", "1", cover]);
}

/** A finished provider download: real FLAC files carrying provider-style tags. */
function stage(fixture: AlbumFixture): string {
  const staging = path.join(downloadRoot, "albums", "tidal", fixture.providerId);
  fs.mkdirSync(staging, { recursive: true });
  for (const track of fixture.tracks) {
    run("ffmpeg", [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", `sine=frequency=${400 + track.position * 40}:sample_rate=44100:duration=0.3`,
      "-metadata", `title=provider title ${track.position}`,
      "-metadata", "album=provider album (Deluxe)",
      "-c:a", "flac",
      path.join(staging, `${track.providerTrackId}.flac`),
    ]);
  }
  return staging;
}

function stereoLibraryId(): number {
  return (dbModule.db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number }).id;
}

function importJob(fixture: AlbumFixture, staging: string) {
  const id = queueModule.CommandQueueManager.push(queueModule.CommandNames.DownloadAlbum, {
    providerId: fixture.providerId, provider: "tidal", type: "album",
  } as any);
  return {
    id,
    name: queueModule.CommandNames.ImportDownload,
    payload: {
      type: "album",
      title: fixture.title,
      artist: "Import Artist",
      providerId: fixture.providerId,
      provider: "tidal",
      path: staging,
      libraryId: stereoLibraryId(),
      releaseGroupMbid: fixture.releaseGroupMbid,
      releaseMbid: fixture.releaseMbid,
      slot: "stereo",
    },
    status: "started",
    progress: 0,
    priority: 0,
    attempts: 0,
    created_at: new Date().toISOString(),
  } as any;
}

/**
 * Start `work` the way DownloadProcessor.scheduleNext does after a
 * command-status event emitted inside a SQLite write section: a setImmediate
 * created while the gate is held, run after the gate is released.
 */
async function startFromQueueWake<T>(work: () => Promise<T>): Promise<T> {
  let woken!: Promise<T>;
  const wake = () => {
    woken = new Promise<T>((resolve, reject) => setImmediate(() => { void work().then(resolve, reject); }));
  };
  eventsModule.appEvents.once(eventsModule.AppEvent.COMMAND_UPDATED, wake);
  await dbModule.withSqliteWriteGate(() => {
    eventsModule.appEvents.emit(eventsModule.AppEvent.COMMAND_UPDATED, { id: 0, type: "DownloadAlbum", status: "completed", progress: 100 } as any);
  }, "test:status-event");
  assert.ok(woken, "the status event did not schedule the wake");
  return woken;
}

async function importAlbum(fixture: AlbumFixture, staging = stage(fixture)): Promise<void> {
  const job = importJob(fixture, staging);
  const states: Array<{ state?: string; statusMessage?: string }> = [];
  await importModule.DownloadedTracksImportService.process(job, { updateState: (state) => states.push(state) });
  assert.equal(states.some((state) => state.state === "failed" || state.state === "importFailed"), false,
    JSON.stringify(states.filter((state) => state.state === "failed" || state.state === "importFailed")));
}

type FileRow = { id: number; file_path: string; canonical_track_mbid: string | null; canonical_release_mbid: string | null };

function trackFiles(fixture: AlbumFixture): FileRow[] {
  return dbModule.db.prepare(`
    SELECT id, file_path, canonical_track_mbid, canonical_release_mbid
    FROM TrackFiles
    WHERE file_type = 'track' AND canonical_release_mbid = ?
    ORDER BY canonical_track_mbid
  `).all(fixture.releaseMbid) as FileRow[];
}

async function assertImported(fixture: AlbumFixture, albumTitle = fixture.title): Promise<FileRow[]> {
  const rows = trackFiles(fixture);
  assert.deepEqual(rows.map((row) => row.canonical_track_mbid), fixture.tracks.map((track) => track.trackMbid).sort());
  for (const row of rows) {
    assert.ok(row.file_path.startsWith(musicRoot), `${row.file_path} is outside the library`);
    assert.equal(fs.existsSync(row.file_path), true, `${row.file_path} is missing`);
    const metadata = await mm.parseFile(row.file_path);
    const vorbis = Object.fromEntries((metadata.native.vorbis ?? []).map((tag) => [tag.id.toUpperCase(), String(tag.value)]));
    const track = fixture.tracks.find((candidate) => candidate.trackMbid === row.canonical_track_mbid)!;
    // Picard convention: TRACKID is the recording, RELEASETRACKID the release track.
    assert.equal(vorbis.MUSICBRAINZ_TRACKID, track.recordingMbid, "recording MBID was not written");
    assert.equal(vorbis.MUSICBRAINZ_RELEASETRACKID, track.trackMbid, "release track MBID was not written");
    assert.equal(vorbis.MUSICBRAINZ_ALBUMID, fixture.releaseMbid, "release MBID was not written");
    assert.equal(metadata.common.album, albumTitle, "provider album tag survived the import");
    assert.ok((metadata.common.picture?.length ?? 0) > 0, "album cover was not embedded");
  }
  assert.equal(fs.existsSync(path.join(path.dirname(rows[0].file_path), "cover.jpg")), false, "saving covers is off");
  const staged = path.join(downloadRoot, "albums", "tidal", fixture.providerId);
  const leftovers = fs.existsSync(staged) ? fs.readdirSync(staged).filter((name) => name.endsWith(".flac")) : [];
  assert.deepEqual(leftovers, [], "staged media was not moved into the library");
  return rows;
}

test("a download import started from a queue wake completes the whole pipeline", async () => {
  seed(FIRST);
  await startFromQueueWake(() => importAlbum(FIRST));
  await assertImported(FIRST);
});

test("an import resumed after a restart ignores the tag copy the killed process was writing", async () => {
  seed(INTERRUPTED);
  const staging = stage(INTERRUPTED);
  const [track] = fs.readdirSync(staging);
  const halfWritten = fs.readFileSync(path.join(staging, track)).subarray(0, 30);
  fs.writeFileSync(path.join(staging, ".discogenius-tags-12345678-1234-1234-1234-123456789abc.flac"), halfWritten);
  await importAlbum(INTERRUPTED, staging);
  await assertImported(INTERRUPTED);
});

test("a file that was cut off stays out of the library while the rest of the album is imported", async () => {
  seed(DAMAGED);
  const staging = stage(DAMAGED);
  const [cutOff, ...whole] = DAMAGED.tracks;
  const file = path.join(staging, `${cutOff.providerTrackId}.flac`);
  fs.truncateSync(file, Math.floor(fs.statSync(file).size * 0.8));

  await importAlbum(DAMAGED, staging);

  assert.deepEqual(trackFiles(DAMAGED).map((row) => row.canonical_track_mbid), whole.map((track) => track.trackMbid).sort());
  const incomplete = dbModule.db.prepare("SELECT data FROM history_events WHERE event_type = 'AlbumImportIncomplete'").all();
  assert.equal(incomplete.length, 1, "History does not say that a track is missing");
});

test("an import checks as many files at once as the file workers setting allows", { skip: process.platform === "win32" }, async () => {
  seed(PARALLEL);
  const staging = stage(PARALLEL);
  const log = path.join(tempDir, "decodes.log");
  const wrapper = path.join(tempDir, "ffmpeg-wrapper");
  fs.writeFileSync(wrapper, [
    "#!/bin/sh",
    'case "$*" in *"-f null"*) echo start >> "$DECODE_LOG"; sleep 0.4; ffmpeg "$@"; code=$?; echo end >> "$DECODE_LOG"; exit $code;; esac',
    'case "$*" in *-show_*) exec ffprobe "$@";; esac',
    'exec ffmpeg "$@"',
  ].join("\n"), { mode: 0o755 });
  const config = configModule.readConfig();
  const previousWorkers = config.quality.file_pass_workers;
  config.quality.file_pass_workers = 2;
  configModule.writeConfig(config);
  const previousBinary = process.env.FFMPEG_PATH;
  process.env.FFMPEG_PATH = wrapper;
  process.env.DECODE_LOG = log;
  try {
    await importAlbum(PARALLEL, staging);
  } finally {
    if (previousBinary === undefined) delete process.env.FFMPEG_PATH;
    else process.env.FFMPEG_PATH = previousBinary;
    delete process.env.DECODE_LOG;
    config.quality.file_pass_workers = previousWorkers;
    configModule.writeConfig(config);
  }

  await assertImported(PARALLEL);
  let running = 0;
  let most = 0;
  for (const line of fs.readFileSync(log, "utf8").trim().split("\n")) {
    running += line === "start" ? 1 : -1;
    most = Math.max(most, running);
  }
  assert.equal(most, 2);
});

test("an import completes while a retag of another album runs", async () => {
  seed(SECOND);
  seed(THIRD);
  await importAlbum(SECOND);
  const second = await assertImported(SECOND);
  // Give the retag real writes: the catalogue title changed since import.
  dbModule.db.prepare("UPDATE Albums SET title = 'Second Album (Retitled)' WHERE mbid = ?").run(SECOND.releaseGroupMbid);
  dbModule.db.prepare("UPDATE AlbumEditions SET title = 'Second Album (Retitled)' WHERE mbid = ?").run(SECOND.releaseMbid);

  const work = await import("../commands/retag-work.js");
  const context = await import("../commands/command-context.js");
  const ids = second.map((row) => row.id);
  const retagId = queueModule.CommandQueueManager.push(queueModule.CommandNames.RetagFiles, { ids });
  const retagJob = queueModule.CommandQueueManager.claimForExecution(retagId, "pipeline-retag", 60_000)!;
  assert.ok(retagJob);

  const [retag] = await Promise.all([
    work.runRetagWorkUnit(retagJob, context.buildHandlerContext(), () => ids),
    startFromQueueWake(() => importAlbum(THIRD)),
  ]);
  assert.deepEqual(retag.errors, []);
  assert.equal(retag.retagged, ids.length);
  await assertImported(SECOND, "Second Album (Retitled)");
  await assertImported(THIRD);
});

test("a track upgrade import with explicit slot succeeds end to end and replaces the library file", async () => {
  const originalFile = dbModule.db.prepare(
    "SELECT id, file_path, canonical_track_mbid FROM TrackFiles WHERE canonical_track_mbid = 'track-first-1'",
  ).get() as { id: number; file_path: string; canonical_track_mbid: string };
  assert.ok(originalFile, "firsttrack1 was not imported during test 1");

  const staging = path.join(downloadRoot, "tracks", "tidal", "firsttrack1");
  fs.mkdirSync(staging, { recursive: true });
  const stagedFile = path.join(staging, "firsttrack1.flac");
  run("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000:duration=0.3",
    "-metadata", "title=First Album Song 1 (Remastered)",
    "-c:a", "flac",
    stagedFile,
  ]);

  const organizerService = (await import("./organizer.js")).OrganizerService;
  const originalFetch = (organizerService as any).fetchProviderTrack;
  (organizerService as any).fetchProviderTrack = async () => ({
    id: "firsttrack1",
    title: "First Album Song 1",
    album_id: FIRST.providerId,
  });

  try {
    const upgradeJobId = queueModule.CommandQueueManager.push(queueModule.CommandNames.DownloadTrack, {
      providerId: "firsttrack1",
      provider: "tidal",
      type: "track",
      slot: "stereo",
      reason: "upgrade",
    } as any);

    const upgradeJob = {
      id: upgradeJobId,
      name: queueModule.CommandNames.ImportDownload,
      payload: {
        type: "track",
        providerId: "firsttrack1",
        provider: "tidal",
        path: staging,
        slot: "stereo",
        libraryId: stereoLibraryId(),
        reason: "upgrade",
      },
      status: "started",
      progress: 0,
      priority: 0,
      attempts: 0,
      created_at: new Date().toISOString(),
    } as any;

    const states: Array<{ state?: string }> = [];
    await importModule.DownloadedTracksImportService.process(upgradeJob, {
      updateState: (state) => states.push(state),
    });

    assert.equal(
      states.some((state) => state.state === "failed" || state.state === "importFailed"),
      false,
      JSON.stringify(states.filter((state) => state.state === "failed" || state.state === "importFailed")),
    );
    assert.equal(fs.existsSync(stagedFile), false, "staged track was not moved into the library");

    const updatedFile = dbModule.db.prepare(
      "SELECT id, file_path, canonical_track_mbid, library_slot FROM TrackFiles WHERE canonical_track_mbid = 'track-first-1'",
    ).get() as { id: number; file_path: string; canonical_track_mbid: string; library_slot: string };
    assert.ok(updatedFile, "updated track file missing in database");
    assert.equal(updatedFile.library_slot, "stereo");
    assert.equal(fs.existsSync(updatedFile.file_path), true, "updated file missing on disk");
  } finally {
    (organizerService as any).fetchProviderTrack = originalFetch;
  }
});

test("a track upgrade import falls back to existing TrackFile slot when slot is omitted in payload", async () => {
  const originalFile = dbModule.db.prepare(
    "SELECT id, file_path, canonical_track_mbid, library_slot FROM TrackFiles WHERE canonical_track_mbid = 'track-first-2'",
  ).get() as { id: number; file_path: string; canonical_track_mbid: string; library_slot: string };
  assert.ok(originalFile, "firsttrack2 was not imported during test 1");
  assert.equal(originalFile.library_slot, "stereo");

  const staging = path.join(downloadRoot, "tracks", "tidal", "firsttrack2");
  fs.mkdirSync(staging, { recursive: true });
  const stagedFile = path.join(staging, "firsttrack2.flac");
  run("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", "sine=frequency=960:sample_rate=48000:duration=0.3",
    "-metadata", "title=First Album Song 2 (Upgraded)",
    "-c:a", "flac",
    stagedFile,
  ]);

  const organizerService = (await import("./organizer.js")).OrganizerService;
  const originalFetch = (organizerService as any).fetchProviderTrack;
  (organizerService as any).fetchProviderTrack = async () => ({
    id: "firsttrack2",
    title: "First Album Song 2",
    album_id: FIRST.providerId,
  });

  try {
    const fallbackJobId = queueModule.CommandQueueManager.push(queueModule.CommandNames.DownloadTrack, {
      providerId: "firsttrack2",
      provider: "tidal",
      type: "track",
      reason: "upgrade",
    } as any);

    // Intentionally omit slot to verify fallback from existing TrackFile row
    const fallbackJob = {
      id: fallbackJobId,
      name: queueModule.CommandNames.ImportDownload,
      payload: {
        type: "track",
        providerId: "firsttrack2",
        provider: "tidal",
        path: staging,
        reason: "upgrade",
      },
      status: "started",
      progress: 0,
      priority: 0,
      attempts: 0,
      created_at: new Date().toISOString(),
    } as any;

    const states: Array<{ state?: string }> = [];
    await importModule.DownloadedTracksImportService.process(fallbackJob, {
      updateState: (state) => states.push(state),
    });

    assert.equal(
      states.some((state) => state.state === "failed" || state.state === "importFailed"),
      false,
      JSON.stringify(states.filter((state) => state.state === "failed" || state.state === "importFailed")),
    );
    assert.equal(fs.existsSync(stagedFile), false, "staged track was not moved into the library");

    const updatedFile = dbModule.db.prepare(
      "SELECT id, file_path, canonical_track_mbid, library_slot FROM TrackFiles WHERE canonical_track_mbid = 'track-first-2'",
    ).get() as { id: number; file_path: string; canonical_track_mbid: string; library_slot: string };
    assert.ok(updatedFile, "updated track file missing in database");
    assert.equal(updatedFile.library_slot, "stereo");
    assert.equal(fs.existsSync(updatedFile.file_path), true, "updated file missing on disk");
  } finally {
    (organizerService as any).fetchProviderTrack = originalFetch;
  }
});

test("one track of an album nobody monitors is filed, and its artist joins the library without being followed", async () => {
  const LONE = album("lone", "Lone Album");
  seed(LONE);
  dbModule.db.prepare("DELETE FROM LibraryArtists").run();
  const [track, other] = LONE.tracks;
  const staging = stage(LONE);
  fs.rmSync(path.join(staging, `${other.providerTrackId}.flac`));
  const job = importJob(LONE, staging);
  Object.assign(job.payload, {
    type: "track", providerId: track.providerTrackId, releaseMbid: undefined,
    canonicalTrackMbid: track.trackMbid, canonicalRecordingMbid: track.recordingMbid,
  });
  const organizer = (await import("./organizer.js")).OrganizerService as any;
  const originalFetch = organizer.fetchProviderTrack;
  organizer.fetchProviderTrack = async () => ({ title: track.title, track_number: 1, volume_number: 1 });
  try {
    await importModule.DownloadedTracksImportService.process(job, { updateState: () => undefined });
  } finally {
    organizer.fetchProviderTrack = originalFetch;
  }

  const [file, ...rest] = trackFiles(LONE);
  assert.deepEqual(rest, []);
  assert.equal(file.canonical_track_mbid, track.trackMbid);
  assert.equal(fs.existsSync(file.file_path), true);
  const artists = () => dbModule.db.prepare("SELECT policy FROM LibraryArtists").pluck().all();
  assert.deepEqual(artists(), ["none"]);
  const albumId = dbModule.db.prepare("SELECT id FROM Albums WHERE mbid = ?").pluck().get(LONE.releaseGroupMbid) as number;
  assert.equal(dbModule.db.prepare("SELECT COUNT(*) FROM LibraryAlbums WHERE release_group_id = ?").pluck().get(albumId), 0);

  const { removeArtistWithoutChosenAlbum } = await import("../music/library-album-monitoring.js");
  removeArtistWithoutChosenAlbum(dbModule.db, [stereoLibraryId()], albumId);
  assert.deepEqual(artists(), ["none"], "an artist with a file stays");
});

test("an import files audio without lyric or supplement lookups and queues them for the files it placed", async () => {
  // Prior tidal imports in this file should have coalesced into a single queued
  // EnrichImportedFiles row; clear it before FOURTH so this test inspects only FOURTH.
  const priorQueued = dbModule.db.prepare("SELECT payload FROM commands WHERE name = 'EnrichImportedFiles' AND status = 'queued'")
    .all() as Array<{ payload: string }>;
  assert.equal(priorQueued.length, 1, "prior same-provider imports should coalesce into one queued EnrichImportedFiles row");
  dbModule.db.prepare("DELETE FROM commands WHERE name = 'EnrichImportedFiles' AND status = 'queued'").run();

  const FOURTH = album("fourth", "Fourth Album");
  seed(FOURTH);
  const config = configModule.readConfig();
  config.metadata.save_lyrics = true;
  config.quality.embed_lyrics = true;
  configModule.writeConfig(config);
  const providers = await import("../providers/index.js");
  const tidal = providers.streamingProviderManager.getStreamingProvider("tidal") as any;
  const supplements = await import("./provider-track-tag-supplement-service.js");
  const lyricCalls: string[] = [];
  const supplementCalls: unknown[] = [];
  const originalLyrics = tidal.getLyrics;
  const originalRefresh = supplements.ProviderTrackTagSupplementService.refresh;
  tidal.getLyrics = async (id: string) => {
    lyricCalls.push(String(id));
    return { text: `Lyric line for ${id}`, subtitles: null, provider: "tidal" };
  };
  supplements.ProviderTrackTagSupplementService.refresh = async (request) => {
    supplementCalls.push(request);
    return 0;
  };
  try {
    await importAlbum(FOURTH);
    const rows = await assertImported(FOURTH);
    assert.deepEqual(lyricCalls, []);
    assert.deepEqual(supplementCalls, []);

    const queued = dbModule.db.prepare("SELECT payload FROM commands WHERE name = 'EnrichImportedFiles' AND status = 'queued'")
      .all() as Array<{ payload: string }>;
    const payloads = queued.map((row) => JSON.parse(row.payload))
      .filter((payload) => payload.albumProviderIds?.includes(FOURTH.providerId));
    assert.equal(payloads.length, 1);
    assert.equal(payloads[0].title, `${FOURTH.title} by Import Artist`);
    assert.deepEqual([...payloads[0].fileIds].sort((a: number, b: number) => a - b), rows.map((row) => row.id).sort((a, b) => a - b));

    await importModule.enrichImportedFiles(payloads[0]);
    assert.deepEqual(supplementCalls, [{ providerId: "tidal", albumProviderIds: [FOURTH.providerId], trackProviderIds: [] }]);
    assert.deepEqual([...lyricCalls].sort(), FOURTH.tracks.map((track) => track.providerTrackId).sort());
    for (const row of rows) {
      const sidecar = row.file_path.replace(/\.flac$/, ".txt");
      assert.equal(fs.existsSync(sidecar), true, `${sidecar} was not written`);
      const metadata = await mm.parseFile(row.file_path);
      const lyrics = (metadata.native.vorbis ?? []).find((tag) => tag.id.toUpperCase() === "LYRICS");
      assert.match(String(lyrics?.value ?? ""), /^Lyric line for /);
    }
  } finally {
    tidal.getLyrics = originalLyrics;
    supplements.ProviderTrackTagSupplementService.refresh = originalRefresh;
    config.metadata.save_lyrics = false;
    config.quality.embed_lyrics = false;
    configModule.writeConfig(config);
  }
});

test("one track of an album is filed there when the service delivers it from a single", async () => {
  const WANTED = album("wanted", "Wanted Album");
  const SINGLE = album("single", "The Single");
  seed(WANTED);
  seed(SINGLE);
  const db = dbModule.db;
  db.prepare("DELETE FROM ProviderEditionMembers WHERE provider_edition_item_id = (SELECT id FROM ProviderItems WHERE provider_id = ? AND entity_type = 'release')").run(WANTED.providerId);
  db.prepare("DELETE FROM ProviderItems WHERE provider_id IN (?, ?)").run(WANTED.providerId, WANTED.tracks[0].providerTrackId);
  const [wanted] = WANTED.tracks;
  const [delivered, other] = SINGLE.tracks;
  const staging = stage(SINGLE);
  fs.rmSync(path.join(staging, `${other.providerTrackId}.flac`));
  const job = importJob(WANTED, staging);
  Object.assign(job.payload, {
    type: "track", providerId: delivered.providerTrackId, releaseMbid: undefined,
    canonicalTrackMbid: wanted.trackMbid, canonicalRecordingMbid: wanted.recordingMbid,
  });
  const organizer = (await import("./organizer.js")).OrganizerService as any;
  const originalFetch = organizer.fetchProviderTrack;
  organizer.fetchProviderTrack = async () => ({ title: delivered.title, album_id: SINGLE.providerId, track_number: 1, volume_number: 1 });
  try {
    await importModule.DownloadedTracksImportService.process(job, { updateState: () => undefined });
  } finally {
    organizer.fetchProviderTrack = originalFetch;
  }

  assert.deepEqual(trackFiles(SINGLE), []);
  const files = trackFiles(WANTED);
  assert.deepEqual(files.map((file) => file.canonical_track_mbid), [wanted.trackMbid]);
  assert.match(files[0].file_path, /Wanted Album/);
  const { common } = await mm.parseFile(files[0].file_path);
  assert.equal(common.album, "Wanted Album");
  assert.equal(common.title, wanted.title);
});
