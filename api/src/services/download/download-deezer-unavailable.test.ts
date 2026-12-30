import assert from "node:assert/strict";
import { PhaseTimer } from "../commands/phase-timer.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-deezer-unavailable-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.deezer-unavailable.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;
process.env.DISCOGENIUS_DOWNLOAD_SAME_OFFER_ATTEMPTS = "3";
process.env.DISCOGENIUS_DOWNLOAD_SAME_OFFER_BACKOFF_MS = "0";
process.env.DISCOGENIUS_DEEZER_JITTER_MAX_MS = "0";

const databaseModule = await import("../../database.js");
databaseModule.initDatabase();
const { db } = databaseModule;
await import("../providers/index.js");
const { DownloadProcessor } = await import("./download-processor.js");
const { downloadBackendRegistry } = await import("./download-backend.js");
const { ProviderUnavailableError } = await import("./provider-unavailable-error.js");
const { StreamripDeezerBackend, classifyStreamripOutput } = await import("../providers/deezer/streamrip-backend.js");
const { saveDeezerCredentials } = await import("../providers/deezer/deezer-auth.js");
const { getPendingAcquisitionPlanningRevision } = await import("../music/acquisition-planning-control.js");

test.after(() => {
  databaseModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("a delisted Deezer album is tried once per job and marked unavailable after repeated failures", async () => {
  saveDeezerCredentials({ arl: "a".repeat(192) });
  db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, availability)
    VALUES ('deezer', 'release', '113031', 'Just Say Ozzy', 'available')
  `).run();
  const outputTail = "Traceback (most recent call last)\nDataException: DataException: album/113031 no data";
  let runs = 0;
  downloadBackendRegistry.register(new StreamripDeezerBackend(async () => {
    runs += 1;
    return { exitCode: 1, outputTail, classifiedErrors: classifyStreamripOutput(outputTail), producedFiles: [] };
  }));
  assert.equal(getPendingAcquisitionPlanningRevision(), null);

  const processor = new DownloadProcessor() as any;
  const run = (commandId: number) => processor.downloadItem(commandId, "113031", "album", {
    provider: "deezer",
    providerId: "113031",
    type: "album",
    title: "Just Say Ozzy",
    artist: "Ozzy Osbourne",
  }, {
    provider: "deezer",
    type: "album",
    providerId: "113031",
    workerId: "deezer-unavailable-test",
    abortController: new AbortController(),
    cancelRequested: false,
    timer: new PhaseTimer(),
  });

  await assert.rejects(run(93001), (error: unknown) => error instanceof ProviderUnavailableError);
  assert.equal(runs, 1, "an unavailable offer gets no same-offer retries");
  const availability = () => (db.prepare(`
    SELECT availability FROM ProviderItems
    WHERE provider = 'deezer' AND entity_type = 'release' AND provider_id = '113031'
  `).get() as { availability: string }).availability;
  assert.equal(availability(), "available");
  assert.equal(getPendingAcquisitionPlanningRevision(), null);

  await assert.rejects(run(93002), (error: unknown) => error instanceof ProviderUnavailableError);
  assert.equal(availability(), "available");
  await assert.rejects(run(93003), (error: unknown) => error instanceof ProviderUnavailableError);
  assert.equal(runs, 3, "each job tries the delisted album once");
  assert.equal(availability(), "unavailable");
  assert.notEqual(getPendingAcquisitionPlanningRevision(), null, "the next missing pass replans instead of requeueing this offer");
});

test("an album that Deezer has as MP3 only stays available, in that quality", async () => {
  saveDeezerCredentials({ arl: "c".repeat(192) });
  const { streamingProviderManager } = await import("../providers/index.js");
  const insert = db.prepare("INSERT INTO ProviderItems (provider, entity_type, provider_id, title, availability) VALUES ('deezer', ?, ?, 'What''d I Say', 'available') RETURNING id").pluck();
  const album = insert.get("release", "373706");
  const track = insert.get("track", "4006540");
  db.prepare("INSERT INTO ProviderEditionMembers (provider_edition_item_id, member_item_id, medium_position, position) VALUES (?, ?, 1, 1)").run(album, track);
  db.prepare("INSERT INTO ProviderItemAudioVariants (provider_item_id, variant_key, quality_class, lossless, availability) VALUES (?, 'stereo:lossless', 'lossless', 1, 'available')").run(track);

  const outputTail = "ERROR    Error getting downloadable data for track 1 [4006540]: Deezer requested quality unavailable: no media URL for this track; legacy 128 kbps fallback disabled.";
  downloadBackendRegistry.register(new StreamripDeezerBackend(async () => (
    { exitCode: 0, outputTail, classifiedErrors: classifyStreamripOutput(outputTail), producedFiles: [] })));
  const deezer = streamingProviderManager.getStreamingProvider("deezer");
  const getAlbumTracks = deezer.getAlbumTracks;
  deezer.getAlbumTracks = (async () => [{ providerId: "4006540", quality: "MP3_320", qualityTags: ["MP3_320"] }]) as unknown as typeof getAlbumTracks;
  const processor = new DownloadProcessor() as any;
  const request = { provider: "deezer", providerId: "373706", type: "album" };
  try {
    for (const commandId of [93004, 93005, 93006]) {
      await assert.rejects(processor.downloadItem(commandId, "373706", "album", request, {
        ...request, workerId: "deezer-mp3-test", abortController: new AbortController(), cancelRequested: false, timer: new PhaseTimer(),
      }), ProviderUnavailableError);
    }
  } finally {
    deezer.getAlbumTracks = getAlbumTracks;
  }
  assert.equal(db.prepare("SELECT availability FROM ProviderItems WHERE id = ?").pluck().get(album), "available");
  assert.deepEqual(
    db.prepare("SELECT quality_class FROM ProviderItemAudioVariants WHERE provider_item_id = ? AND availability = 'available'").pluck().all(track),
    ["lossy"],
  );
});

test("Deezer _NoMediaUrl falls back immediately to another connected provider", async () => {
  saveDeezerCredentials({ arl: "b".repeat(192) });
  const { streamingProviderManager } = await import("../providers/index.js");
  if (![...streamingProviderManager.getAllStreamingProviders()].some((provider) => provider.id === "alt-stereo")) {
    streamingProviderManager.registerStreamingProvider({
      id: "alt-stereo",
      name: "Alt Stereo",
      capabilities: {},
      isAuthenticated: () => true,
    } as never);
  }
  const origCanAccess = streamingProviderManager.canAccessMedia.bind(streamingProviderManager);
  streamingProviderManager.canAccessMedia = (id: string) => id === "deezer" || id === "alt-stereo" || origCanAccess(id);

  db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (901, 'artist-dz-fb', 'Fallback Artist')").run();
  db.prepare("INSERT INTO Albums (id, mbid, artist_metadata_id, artist_mbid, title, primary_type) VALUES (901, 'rg-dz-fb', 901, 'artist-dz-fb', 'Fallback Album', 'album')").run();
  db.prepare("INSERT INTO AlbumEditions (id, mbid, release_group_id, release_group_mbid, artist_metadata_id, artist_mbid, title, track_count, media_count) VALUES (901, 'rel-dz-fb', 901, 'rg-dz-fb', 901, 'artist-dz-fb', 'Fallback Album', 1, 1)").run();
  db.prepare("INSERT INTO Recordings (id, mbid, artist_metadata_id, artist_mbid, title, is_video) VALUES (901, 'rec-dz-fb', 901, 'artist-dz-fb', 'Track One', 0)").run();
  db.prepare("INSERT INTO Tracks (id, mbid, album_edition_id, release_mbid, recording_id, recording_mbid, title, medium_position, position) VALUES (901, 'trk-dz-fb', 901, 'rel-dz-fb', 901, 'rec-dz-fb', 'Track One', 1, 1)").run();

  const dzItem = db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, availability)
    VALUES ('deezer', 'track', 'dz-nomedia-1', 'Track One', 'available')
    RETURNING id
  `).get() as { id: number };
  const altItem = db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, availability)
    VALUES ('alt-stereo', 'track', 'alt-1', 'Track One', 'available')
    RETURNING id
  `).get() as { id: number };

  db.prepare(`
    INSERT INTO ProviderTrackMatches (provider_track_item_id, recording_id, track_id, match_state, decision_source, confidence, method, matcher_version)
    VALUES (?, 901, 901, 'accepted', 'automatic', 1, 'test', 5),
           (?, 901, 901, 'accepted', 'automatic', 1, 'test', 5)
  `).run(dzItem.id, altItem.id);
  db.prepare(`
    INSERT INTO ProviderItemAudioVariants (provider_item_id, variant_key, quality_class, availability)
    VALUES (?, 'lossless', 'lossless', 'available'),
           (?, 'lossless', 'lossless', 'available')
  `).run(dzItem.id, altItem.id);

  const outputTail = "NonStreamableError: Deezer requested quality unavailable: no media URL for this track; legacy 128 kbps fallback disabled.";
  let deezerRuns = 0;
  let altRuns = 0;
  downloadBackendRegistry.register(new StreamripDeezerBackend(async () => {
    deezerRuns += 1;
    return { exitCode: 1, outputTail, classifiedErrors: classifyStreamripOutput(outputTail), producedFiles: [] };
  }));
  downloadBackendRegistry.register({
    id: "alt-stereo-dz-fallback-test",
    supportedProviders: ["alt-stereo"],
    capabilities: ["stereo"],
    async download(request) {
      altRuns += 1;
      fs.mkdirSync(request.downloadPath, { recursive: true });
      fs.writeFileSync(path.join(request.downloadPath, `${request.providerId}.flac`), "audio");
    },
  });

  db.prepare(`
    INSERT INTO commands (id, name, payload, status, worker_id)
    VALUES (93010, 'DownloadTrack', ?, 'started', 'deezer-fallback-test')
  `).run(JSON.stringify({
    provider: "deezer",
    providerId: "dz-nomedia-1",
    type: "track",
    canonicalTrackMbid: "trk-dz-fb",
    canonicalRecordingMbid: "rec-dz-fb",
    slot: "stereo",
  }));

  const processor = new DownloadProcessor() as any;
  const entry = {
    provider: "deezer",
    type: "track" as const,
    providerId: "dz-nomedia-1",
    workerId: "deezer-fallback-test",
    abortController: new AbortController(),
    cancelRequested: false,
    timer: new PhaseTimer(),
  };

  try {
    await processor.downloadItem(93010, "dz-nomedia-1", "track", {
      provider: "deezer",
      providerId: "dz-nomedia-1",
      type: "track",
      canonicalTrackMbid: "trk-dz-fb",
      canonicalRecordingMbid: "rec-dz-fb",
      slot: "stereo",
    }, entry);

    assert.equal(deezerRuns, 1, "Deezer _NoMediaUrl must not retry on the same offer");
    assert.equal(altRuns, 1, "Deezer _NoMediaUrl must fall back to the other connected provider");
    assert.equal(entry.provider, "alt-stereo");
    assert.equal(entry.providerId, "alt-1");
  } finally {
    streamingProviderManager.canAccessMedia = origCanAccess;
    clearInterval(processor.progressFlushTimer);
    processor.progressBuffer?.clear();
  }
});
