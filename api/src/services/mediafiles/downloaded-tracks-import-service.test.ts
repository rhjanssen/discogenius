import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { ImportDownloadState } from "./downloaded-tracks-import-service.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-import-cancellation-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;
process.env.DOWNLOAD_PATH = path.join(tempDir, "downloads");

const dbModule = await import("../../database.js");
dbModule.initDatabase();
const { db } = dbModule;
const queueModule = await import("../commands/command-queue-manager.js");
const routingModule = await import("../download/download-routing.js");
const organizerModule = await import("./organizer.js");
const tagServiceModule = await import("./audio-tag-service.js");
const configModule = await import("../config/config.js");
const importModule = await import("./downloaded-tracks-import-service.js");

beforeEach(() => {
  db.prepare("DELETE FROM commands").run();
});

test("import cancellation at a safe boundary cleans staging without reporting a failed state", async () => {
  const providerId = "cancel-before-organize";
  const downloadPath = routingModule.getDownloadWorkspacePath("track", providerId, "tidal");
  fs.mkdirSync(downloadPath, { recursive: true });
  fs.writeFileSync(path.join(downloadPath, `${providerId}.flac`), "staged media");
  const states: ImportDownloadState[] = [];

  const job = {
    id: 91,
    name: queueModule.CommandNames.ImportDownload,
    payload: {
      type: "track",
      providerId,
      provider: "tidal",
      path: downloadPath,
    },
    status: "started",
    progress: 0,
    priority: 0,
    attempts: 0,
    created_at: new Date().toISOString(),
  } as any;

  await assert.rejects(
    importModule.DownloadedTracksImportService.process(job, {
      updateState: (state) => states.push(state),
      isCancelled: () => true,
    }),
    (error) => {
      assert.equal(importModule.isImportDownloadCancelledError(error), true);
      assert.match((error as Error).message, /safe boundary/i);
      return true;
    },
  );

  assert.equal(states.some((state) => state.state === "completed" || state.state === "failed"), false);
  assert.equal(fs.existsSync(downloadPath), false);
});

test("persisted import cancellation marker crosses worker boundaries while status stays active", () => {
  const commandId = queueModule.CommandQueueManager.push(
    queueModule.CommandNames.DownloadTrack,
    { type: "track", providerId: "marker-test", provider: "tidal" },
    "marker-test",
  );
  queueModule.CommandQueueManager.markProcessing(commandId);

  assert.equal(importModule.isImportDownloadCancellationRequested(commandId), false);
  queueModule.CommandQueueManager.updateState(commandId, {
    payloadPatch: { importCancellationRequested: true },
  });

  assert.equal(queueModule.CommandQueueManager.get(commandId)?.status, "started");
  assert.equal(importModule.isImportDownloadCancellationRequested(commandId), true);
});

test("cancellation after an organizer boundary preserves media already moved into the library", async () => {
  const providerId = "cancel-after-move";
  const downloadPath = routingModule.getDownloadWorkspacePath("track", providerId, "tidal");
  const stagedFile = path.join(downloadPath, `${providerId}.flac`);
  const libraryFile = path.join(tempDir, "library", `${providerId}.flac`);
  fs.mkdirSync(downloadPath, { recursive: true });
  fs.writeFileSync(stagedFile, "organized media must survive cancellation");

  let cancellationRequested = false;
  const originalOrganizeDownload = organizerModule.OrganizerService.organizeDownload;
  (organizerModule.OrganizerService as any).organizeDownload = async (request: {
    onProgress?: (progress: {
      phase: "importing";
      currentFileNum: number;
      totalFiles: number;
    }) => void;
  }) => {
    fs.mkdirSync(path.dirname(libraryFile), { recursive: true });
    fs.renameSync(stagedFile, libraryFile);
    cancellationRequested = true;
    request.onProgress?.({ phase: "importing", currentFileNum: 1, totalFiles: 1 });
    throw new Error("cancellation checkpoint should have interrupted organizer progress");
  };

  const job = {
    id: 92,
    name: queueModule.CommandNames.ImportDownload,
    payload: {
      type: "track",
      providerId,
      provider: "tidal",
      path: downloadPath,
    },
    status: "started",
    progress: 0,
    priority: 0,
    attempts: 0,
    created_at: new Date().toISOString(),
  } as any;

  try {
    await assert.rejects(
      importModule.DownloadedTracksImportService.process(job, {
        updateState: () => {},
        isCancelled: () => cancellationRequested,
      }),
      (error) => importModule.isImportDownloadCancelledError(error),
    );

    assert.equal(fs.existsSync(downloadPath), false);
    assert.equal(fs.readFileSync(libraryFile, "utf8"), "organized media must survive cancellation");
  } finally {
    (organizerModule.OrganizerService as any).organizeDownload = originalOrganizeDownload;
    fs.rmSync(path.dirname(libraryFile), { recursive: true, force: true });
  }
});

test("a provenance offer list does not stand in for the full album count", () => {
  const trackOffers = Array.from({ length: 30 }, (_, index) => ({ provider: 'tidal', providerTrackId: String(index) }));
  assert.equal(importModule.expectedImportedTrackCount({ acquisitionMode: 'trackOffers', trackOffers }, 41), 30,
    'a complete selected subset is not reported as a partial provider album');
  assert.equal(importModule.expectedImportedTrackCount({ acquisitionMode: 'album', trackOffers }, 41), 41,
    'provenance offers must not hide a real full-album shortfall');
});

test("YouTube album imports reconcile the exact downloaded plan instead of provider album membership", () => {
  const trackOffers = Array.from({ length: 12 }, (_, index) => ({ provider: 'youtube-music', providerTrackId: String(index) }));
  assert.equal(importModule.expectedImportedTrackCount({ acquisitionMode: 'album', provider: 'youtube-music', trackOffers }, 22), 12);
  assert.equal(importModule.expectedImportedTrackCount({ acquisitionMode: 'album', provider: 'youtube-music' }, 22), 22);
});

test("post-import catalog helpers bind multi-file id lists as one JSON parameter", async () => {
  // Regression: 979ad8b2 spread the ids into a single-parameter json_each()
  // statement, failing every multi-track import with "Too many parameter values".
  const ids = Array.from({ length: 40 }, (_, index) => index + 1);
  await assert.doesNotReject(() => importModule.ensureAlbumCatalogGenresForFileIds(ids));
  await assert.doesNotReject(() => importModule.ensureDestAlbumArtworkForFileIds(ids));
});

test("hybrid import names each offered track the organizer did not place", async () => {
    const { describeUnorganizedTrackOffers } = await import("./downloaded-tracks-import-service.js");
    const missing = describeUnorganizedTrackOffers([
        { provider: "tidal", providerTrackId: "1", title: "Kept", trackNum: 1, volumeNum: 1 },
        { provider: "deezer", providerTrackId: "2", title: "Lost", trackNum: 7, volumeNum: 2 },
        { provider: "deezer", providerTrackId: "2", title: "Lost", trackNum: 7, volumeNum: 2 },
    ], ["1"]);
    assert.deepEqual(missing, ['2-7 "Lost" (deezer:2)']);
    const { listUnorganizedTrackGaps } = await import("./downloaded-tracks-import-service.js");
    assert.deepEqual(listUnorganizedTrackGaps([
        { provider: "tidal", providerTrackId: "1", title: "Kept", trackNum: 1, volumeNum: 1 },
        { provider: "deezer", providerTrackId: "2", title: "Lost", trackNum: 7, volumeNum: 2 },
    ], ["1"]), [{
        position: "2-7",
        title: "Lost",
        providerId: "deezer:2",
        cause: "not organized",
    }]);
});

test("import gaps keep the organizer cause for a path-too-long offered track", async () => {
    const { listUnorganizedTrackGaps } = await import("./downloaded-tracks-import-service.js");
    const missing = listUnorganizedTrackGaps([
        { provider: "tidal", providerTrackId: "108", title: "Firebird", trackNum: 108, volumeNum: 1 },
    ], [], "path component too long (276 bytes): 108 - Firebird.flac");
    assert.equal(missing[0].cause.startsWith("path component too long"), true);
    assert.equal(missing[0].providerId, "tidal:108");
    assert.equal(missing[0].position, "1-108");
});

test("DownloadedTracksImportService.process preserves warningMessage and sets outcome completedWithWarning on completion (#97)", async () => {
  const providerId = "apple-warning-import-test";
  const downloadPath = routingModule.getDownloadWorkspacePath("album", providerId, "apple-music");
  fs.mkdirSync(downloadPath, { recursive: true });
  fs.writeFileSync(path.join(downloadPath, "01.m4a"), "staged media");

  const originalOrganizeDownload = organizerModule.OrganizerService.organizeDownload;
  const originalAudioTagApply = tagServiceModule.AudioTagService.apply;
  (organizerModule.OrganizerService as any).organizeDownload = async () => ({
    processedTrackIds: ["t1"],
    expectedTracks: 1,
    totalTracksInStaging: 1,
    importedTrackFileIds: { t1: 1001 },
    trackGaps: [],
  });
  (tagServiceModule.AudioTagService as any).apply = async () => ({
    missing: 0,
    errors: [],
    applied: 1,
    skipped: 0,
  });

  const states: ImportDownloadState[] = [];
  const warningMessage = "Completed with 1 unavailable track(s) [1440904919: Failed to dl aac-lc: Unavailable]";
  const job = {
    id: 97100,
    name: queueModule.CommandNames.ImportDownload,
    payload: {
      type: "album",
      providerId,
      provider: "apple-music",
      path: downloadPath,
      downloadState: {
        warningMessage,
      },
    },
    status: "started",
    progress: 0,
    priority: 0,
    attempts: 0,
    created_at: new Date().toISOString(),
  } as any;

  try {
    await importModule.DownloadedTracksImportService.process(job, {
      updateState: (state) => states.push(state),
    });

    const completionState = states.find((s) => s.state === "completed");
    assert.ok(completionState, "Expected completion state to be emitted");
    assert.equal(completionState.outcome, "completedWithWarning");
    assert.equal(completionState.warningMessage, warningMessage);
    assert.equal(completionState.statusMessage, warningMessage);
  } finally {
    (organizerModule.OrganizerService as any).organizeDownload = originalOrganizeDownload;
    (tagServiceModule.AudioTagService as any).apply = originalAudioTagApply;
    if (fs.existsSync(downloadPath)) {
      fs.rmSync(downloadPath, { recursive: true, force: true });
    }
  }
});

test("DownloadedTracksImportService.process without warning completes cleanly without completedWithWarning outcome (#97)", async () => {
  const providerId = "apple-clean-import-test";
  const downloadPath = routingModule.getDownloadWorkspacePath("album", providerId, "apple-music");
  fs.mkdirSync(downloadPath, { recursive: true });
  fs.writeFileSync(path.join(downloadPath, "01.m4a"), "staged media");

  const originalOrganizeDownload = organizerModule.OrganizerService.organizeDownload;
  const originalAudioTagApply = tagServiceModule.AudioTagService.apply;
  (organizerModule.OrganizerService as any).organizeDownload = async () => ({
    processedTrackIds: ["t1"],
    expectedTracks: 1,
    totalTracksInStaging: 1,
    importedTrackFileIds: { t1: 1001 },
    trackGaps: [],
  });
  (tagServiceModule.AudioTagService as any).apply = async () => ({
    missing: 0,
    errors: [],
    applied: 1,
    skipped: 0,
  });

  const states: ImportDownloadState[] = [];
  const job = {
    id: 97101,
    name: queueModule.CommandNames.ImportDownload,
    payload: {
      type: "album",
      providerId,
      provider: "apple-music",
      path: downloadPath,
      downloadState: {},
    },
    status: "started",
    progress: 0,
    priority: 0,
    attempts: 0,
    created_at: new Date().toISOString(),
  } as any;

  try {
    await importModule.DownloadedTracksImportService.process(job, {
      updateState: (state) => states.push(state),
    });

    const completionState = states.find((s) => s.state === "completed");
    assert.ok(completionState, "Expected completion state to be emitted");
    assert.notEqual(completionState.outcome, "completedWithWarning");
    assert.equal(completionState.warningMessage, undefined);
    assert.equal(completionState.statusMessage, "Import completed");
  } finally {
    (organizerModule.OrganizerService as any).organizeDownload = originalOrganizeDownload;
    (tagServiceModule.AudioTagService as any).apply = originalAudioTagApply;
    if (fs.existsSync(downloadPath)) {
      fs.rmSync(downloadPath, { recursive: true, force: true });
    }
  }
});

test("buildImportTrackResults reports imported, missing, and failed tracks with reasons (#76)", () => {
  const results = importModule.buildImportTrackResults({
    processedTrackIds: ["t1"],
    trackGaps: [
      {
        position: "1-2",
        title: "Track Two",
        providerId: "apple-music:t2",
        cause: "Tagging failed: permission denied",
      },
    ],
    trackOffers: [
      { provider: "apple-music", providerTrackId: "t1", title: "Track One", trackNum: 1, volumeNum: 1 },
      { provider: "apple-music", providerTrackId: "t2", title: "Track Two", trackNum: 2, volumeNum: 1 },
      { provider: "apple-music", providerTrackId: "t3", title: "Track Three", trackNum: 3, volumeNum: 1 },
    ],
    existingTracks: [
      { providerTrackId: "t3", title: "Track Three", status: "error", reason: "Failed to dl aac-lc: Unavailable" },
    ],
  });

  assert.deepEqual(results, [
    {
      title: "Track One",
      trackNum: 1,
      volumeNum: 1,
      providerTrackId: "t1",
      status: "completed",
      importStatus: "imported",
    },
    {
      title: "Track Two",
      trackNum: 2,
      volumeNum: 1,
      providerTrackId: "t2",
      status: "error",
      importStatus: "failed",
      reason: "Tagging failed: permission denied",
    },
    {
      title: "Track Three",
      trackNum: 3,
      volumeNum: 1,
      providerTrackId: "t3",
      status: "skipped",
      importStatus: "missing",
      reason: "Failed to dl aac-lc: Unavailable",
    },
  ]);
});


test("an import cancelled while a file is converted to FLAC is cancelled, not failed", async () => {
  const providerId = "cancel-during-encode";
  const downloadPath = routingModule.getDownloadWorkspacePath("track", providerId, "tidal");
  fs.mkdirSync(downloadPath, { recursive: true });
  execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "sine=duration=2:sample_rate=44100", "-c:a", "alac", path.join(downloadPath, `${providerId}.m4a`)]);
  let cancelled = false;
  const { id: libraryId } = db.prepare("SELECT id FROM Libraries ORDER BY id LIMIT 1").get() as { id: number };

  await assert.rejects(
    importModule.DownloadedTracksImportService.process({
      id: 93,
      name: queueModule.CommandNames.ImportDownload,
      payload: { type: "track", providerId, provider: "tidal", path: downloadPath, libraryId },
      status: "started",
      progress: 0,
      priority: 0,
      attempts: 0,
      created_at: new Date().toISOString(),
    } as any, {
      updateState: () => {},
      isCancelled: () => (cancelled ||= fs.existsSync(downloadPath) && fs.readdirSync(downloadPath).some((name) => name.endsWith(".flac"))),
    }),
    (error) => importModule.isImportDownloadCancelledError(error),
  );
});

test("stereo-only library import rejects spatial Atmos files even when stereo tracks succeed", {
  skip: process.platform === "win32" ? "uses shell ffprobe shim to supply Dolby Atmos JOC stream profile" : false,
}, async () => {
  const providerId = "mixed-atmos-into-stereo";
  const soloProviderId = "solo-atmos-into-stereo";
  const downloadPath = routingModule.getDownloadWorkspacePath("album", providerId, "apple-music");
  const soloDownloadPath = routingModule.getDownloadWorkspacePath("album", soloProviderId, "apple-music");
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-atmos-bin-"));
  fs.mkdirSync(downloadPath, { recursive: true });
  fs.mkdirSync(soloDownloadPath, { recursive: true });
  const stereoFile = path.join(downloadPath, "01-stereo.flac");
  const atmosFile = path.join(downloadPath, "02-atmos.m4a");
  const soloAtmosFile = path.join(soloDownloadPath, "01-atmos.m4a");
  const realFfmpeg = execFileSync("which", ["ffmpeg"]).toString().trim();
  const realFfprobe = execFileSync("which", ["ffprobe"]).toString().trim();
  execFileSync(realFfmpeg, ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=f=440:d=2:r=44100", "-ac", "2", "-c:a", "flac", stereoFile]);
  execFileSync(realFfmpeg, ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=f=440:d=2:r=48000", "-ac", "6", "-c:a", "eac3", "-b:a", "448k", "-f", "mp4", atmosFile]);
  fs.copyFileSync(atmosFile, soloAtmosFile);

  const ffmpegShim = path.join(binDir, "ffmpeg");
  const ffprobeShim = path.join(binDir, "ffprobe");
  fs.writeFileSync(ffmpegShim, `#!/bin/sh\nexec "${realFfmpeg}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(ffprobeShim, [
    "#!/bin/sh",
    `out="$("${realFfprobe}" "$@")"`,
    'status=$?',
    'if [ $status -ne 0 ]; then exit $status; fi',
    'case "$*" in',
    '  *atmos.m4a*)',
    `    printf '%s' "$out" | "${process.execPath}" -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(0,"utf8"));if(d.streams&&d.streams[0])d.streams[0].profile="Dolby Digital Plus + Dolby Atmos";process.stdout.write(JSON.stringify(d));'`,
    '    ;;',
    '  *)',
    '    printf "%s" "$out"',
    '    ;;',
    'esac',
    "",
  ].join("\n"), { mode: 0o755 });

  const previousFfmpegPath = process.env.FFMPEG_PATH;
  process.env.FFMPEG_PATH = binDir;
  const { id: libraryId } = db.prepare("SELECT id FROM Libraries ORDER BY id LIMIT 1").get() as { id: number };
  const originalOrganizeDownload = organizerModule.OrganizerService.organizeDownload;
  const originalAudioTagApply = tagServiceModule.AudioTagService.apply;
  let stagedAtOrganize: string[] = [];
  (organizerModule.OrganizerService as any).organizeDownload = async (req: { downloadPath: string }) => {
    stagedAtOrganize = fs.readdirSync(req.downloadPath).sort();
    return {
      processedTrackIds: ["t1"],
      expectedTracks: 1,
      totalTracksInStaging: stagedAtOrganize.length,
      importedTrackFileIds: { t1: 1001 },
      trackGaps: [],
    };
  };
  (tagServiceModule.AudioTagService as any).apply = async () => ({ missing: 0, errors: [], applied: 0, skipped: 0 });
  try {
    await importModule.DownloadedTracksImportService.process({
      id: 94,
      name: queueModule.CommandNames.ImportDownload,
      payload: { type: "album", providerId, provider: "apple-music", path: downloadPath, libraryId },
      status: "started",
      progress: 0,
      priority: 0,
      attempts: 0,
      created_at: new Date().toISOString(),
    } as any, { updateState: () => {} });
    assert.deepEqual(stagedAtOrganize, ["01-stereo.flac"], "spatial file must be deleted before organize");
    assert.equal(fs.existsSync(atmosFile), false);

    await assert.rejects(
      importModule.DownloadedTracksImportService.process({
        id: 96,
        name: queueModule.CommandNames.ImportDownload,
        payload: { type: "album", providerId: soloProviderId, provider: "apple-music", path: soloDownloadPath, libraryId },
        status: "started",
        progress: 0,
        priority: 0,
        attempts: 0,
        created_at: new Date().toISOString(),
      } as any, { updateState: () => {} }),
      /spatial audio and cannot be imported/,
    );
    assert.equal(fs.existsSync(soloAtmosFile), false);
  } finally {
    if (previousFfmpegPath === undefined) delete process.env.FFMPEG_PATH; else process.env.FFMPEG_PATH = previousFfmpegPath;
    (organizerModule.OrganizerService as any).organizeDownload = originalOrganizeDownload;
    (tagServiceModule.AudioTagService as any).apply = originalAudioTagApply;
    fs.rmSync(downloadPath, { recursive: true, force: true });
    fs.rmSync(soloDownloadPath, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test("video import rejects truncated unreadable video files before organize", async () => {
  const providerId = "corrupt-video-import";
  const downloadPath = routingModule.getDownloadWorkspacePath("video", providerId, "youtube-music");
  fs.mkdirSync(downloadPath, { recursive: true });
  const badVideo = path.join(downloadPath, `${providerId}.mp4`);
  fs.writeFileSync(badVideo, Buffer.from("not-a-valid-mp4-container"));

  const previousIncludeVideos = configModule.Config.getFilteringConfig().include_videos;
  configModule.updateConfig("filtering", { include_videos: true });
  const originalOrganizeDownload = organizerModule.OrganizerService.organizeDownload;
  let organized = false;
  (organizerModule.OrganizerService as any).organizeDownload = async () => {
    organized = true;
    return { processedTrackIds: [], expectedTracks: 1, totalTracksInStaging: 0, importedTrackFileIds: {}, trackGaps: [] };
  };
  try {
    await assert.rejects(
      importModule.DownloadedTracksImportService.process({
        id: 95,
        name: queueModule.CommandNames.ImportDownload,
        payload: { type: "video", providerId, provider: "youtube-music", path: downloadPath },
        status: "started",
        progress: 0,
        priority: 0,
        attempts: 0,
        created_at: new Date().toISOString(),
      } as any, { updateState: () => {} }),
      /damaged and was not imported/,
    );
    assert.equal(organized, false);
    assert.equal(fs.existsSync(badVideo), false);
  } finally {
    configModule.updateConfig("filtering", { include_videos: previousIncludeVideos });
    (organizerModule.OrganizerService as any).organizeDownload = originalOrganizeDownload;
    fs.rmSync(downloadPath, { recursive: true, force: true });
  }
});
