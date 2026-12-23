import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-download-phase-timings-test-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.download-phase-timings.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

const databaseModule = await import("../../database.js");
databaseModule.initDatabase();
const { db } = databaseModule;
const { DownloadProcessor } = await import("./download-processor.js");
const { downloadBackendRegistry } = await import("./download-backend.js");
const { streamingProviderManager } = await import("../../providers/index.js");
const { CommandQueueManager } = await import("../commands/command-queue-manager.js");
const { mapJob } = await import("../commands/command-history.js");
const organizerModule = await import("../mediafiles/organizer.js");
const tagServiceModule = await import("../mediafiles/audio-tag-service.js");

/** Each stubbed phase sleeps this long, so its time must land in its own bucket. */
const STUB_MS = 40;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a download records transfer, import wait and import time on the command", async () => {
  const provider = "phase-timing-provider";
  const commandId = 208001;
  streamingProviderManager.registerStreamingProvider({
    id: provider,
    name: provider,
    capabilities: {},
    async getAlbumTracks() { return []; },
    async getAlbum() { return null; },
  } as never);
  downloadBackendRegistry.register({
    id: "phase-timing-backend",
    supportedProviders: [provider],
    capabilities: ["stereo"],
    async preflight() {},
    async download(request) {
      await sleep(STUB_MS * 2);
      fs.mkdirSync(request.downloadPath, { recursive: true });
      fs.writeFileSync(path.join(request.downloadPath, "01.m4a"), "mock audio");
    },
  });

  const originalOrganizeDownload = organizerModule.OrganizerService.organizeDownload;
  const originalAudioTagApply = tagServiceModule.AudioTagService.apply;
  (organizerModule.OrganizerService as any).organizeDownload = async () => {
    await sleep(STUB_MS);
    return { processedTrackIds: ["t1"], expectedTracks: 1, totalTracksInStaging: 1, importedTrackFileIds: { t1: 1001 }, trackGaps: [] };
  };
  (tagServiceModule.AudioTagService as any).apply = async () => ({ missing: 0, errors: [], applied: 1, skipped: 0 });

  const processor = new DownloadProcessor() as any;
  processor.scheduleNext = () => {};
  processor.ensureMetadataReady = async () => {};
  processor.resolveDownloadMetadata = () => ({ title: "Timing Album", artist: "Timing Artist", cover: null });

  db.prepare(`INSERT INTO commands (id, name, payload, status) VALUES (?, 'DownloadAlbum', ?, 'queued')`).run(
    commandId,
    JSON.stringify({
      provider, providerId: "timing-album", type: "album", slot: "stereo", title: "Timing Album", artist: "Timing Artist",
      downloadState: { tracks: [{ title: "Track 1", status: "queued", providerTrackId: "p1" }] },
    }),
  );

  try {
    await processor.dispatchDownloadPhase(CommandQueueManager.get(commandId)!);
    const downloadSlot = CommandQueueManager.get(commandId)?.payload.phaseTimings;
    assert.ok(downloadSlot, "the download slot records its phases at the import handoff");
    assert.ok(downloadSlot.transferMs >= STUB_MS * 2 - 1, `transferMs ${downloadSlot.transferMs}`);
    assert.ok(downloadSlot.totalMs >= downloadSlot.transferMs, "download-slot total covers the transfer");

    await sleep(STUB_MS);
    const importStarted = performance.now();
    processor.dispatchImportPhase(processor.pendingImports.find((entry: any) => entry.commandId === commandId));
    await processor.activeImports.get(commandId)?.promise;
    const importElapsed = performance.now() - importStarted;

    const finalJob = CommandQueueManager.get(commandId)!;
    assert.equal(finalJob.status, "completed");
    const timings = mapJob(finalJob).phaseTimings!;
    assert.equal(timings.transferMs, downloadSlot.transferMs, "import keeps the download-slot phases");
    assert.ok(timings.importWaitMs >= STUB_MS - 1, `importWaitMs ${timings.importWaitMs}`);
    assert.ok(timings.importMs >= STUB_MS - 1, `importMs ${timings.importMs}`);
    assert.ok(timings.importMs <= importElapsed + 1, "the transfer is not attributed to the import");
    assert.ok(Math.abs(timings.totalMs - (downloadSlot.totalMs + timings.importWaitMs + timings.importMs)) < 0.05,
      "totalMs is download slot + import wait + import");
  } finally {
    (organizerModule.OrganizerService as any).organizeDownload = originalOrganizeDownload;
    (tagServiceModule.AudioTagService as any).apply = originalAudioTagApply;
    if (processor.progressFlushTimer) clearInterval(processor.progressFlushTimer);
    processor.progressBuffer?.clear();
  }
});
