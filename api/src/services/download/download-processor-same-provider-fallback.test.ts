import assert from "node:assert/strict";
import { PhaseTimer } from "../commands/phase-timer.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ProviderUnavailableError } from "./provider-unavailable-error.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-same-provider-fallback-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.same-provider-fallback.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;
process.env.MUSIC_PATH = path.join(tempDir, "music");
process.env.DISCOGENIUS_DOWNLOAD_SAME_OFFER_ATTEMPTS = "1";
process.env.DISCOGENIUS_DOWNLOAD_SAME_OFFER_BACKOFF_MS = "0";

const databaseModule = await import("../../database.js");
databaseModule.initDatabase();
const { db } = databaseModule;
const { DownloadProcessor } = await import("./download-processor.js");
const { downloadBackendRegistry } = await import("./download-backend.js");
const { streamingProviderManager } = await import("../providers/index.js");
const { CommandQueueManager } = await import("../commands/command-queue-manager.js");

function registerProvider(id: string): void {
  if ([...streamingProviderManager.getAllStreamingProviders()].some((provider) => provider.id === id)) return;
  streamingProviderManager.registerStreamingProvider({
    id,
    name: id,
    capabilities: {},
  } as never);
}

streamingProviderManager.getStreamingProvider("apple-music").isAuthenticated = () => true;

function seedOffer(input: {
  recordingId: number;
  recordingMbid: string;
  trackId: number;
  trackMbid: string;
  itemId: number;
  provider: string;
  providerTrackId: string;
  qualityClass: string;
}): void {
  const existing = db.prepare(`
    SELECT id FROM ProviderItems WHERE provider = ? AND entity_type = 'track' AND provider_id = ?
  `).get(input.provider, input.providerTrackId) as { id: number } | undefined;
  const itemId = existing?.id ?? input.itemId;
  if (!existing) {
    db.prepare(`
      INSERT INTO ProviderItems (id, provider, entity_type, provider_id, title, availability)
      VALUES (?, ?, 'track', ?, ?, 'available')
    `).run(itemId, input.provider, input.providerTrackId, input.providerTrackId);
  } else {
    db.prepare(`
      UPDATE ProviderItems SET availability = 'available', availability_reason = NULL WHERE id = ?
    `).run(itemId);
  }
  db.prepare(`
    INSERT OR REPLACE INTO ProviderTrackMatches (
      id, provider_track_item_id, recording_id, track_id, match_state,
      decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, ?, ?, 'accepted', 'automatic', 1, 'fixture', 5)
  `).run(input.itemId, itemId, input.recordingId, input.trackId);
  db.prepare(`
    INSERT OR REPLACE INTO ProviderItemAudioVariants (
      id, provider_item_id, variant_key, quality_class, availability
    ) VALUES (?, ?, ?, ?, 'available')
  `).run(input.itemId, itemId, input.qualityClass, input.qualityClass);
}

function entryFor(provider: string) {
  return {
    provider,
    type: "album" as const,
    providerId: "album-1",
    workerId: "same-provider-test",
    abortController: new AbortController(),
    cancelRequested: false,
    timer: new PhaseTimer(),
  };
}

test("a per-track album fallback stays on the command provider", async () => {
  registerProvider("label-a");
  registerProvider("label-b");
  db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-fb', 'Fallback')").run();
  db.prepare("INSERT INTO Albums (id, mbid, title, artist_mbid, primary_type) VALUES (1, 'group-fb', 'Album', 'artist-fb', 'Album')").run();
  db.prepare(`
    INSERT INTO AlbumEditions (id, mbid, release_group_id, title, release_group_mbid, artist_mbid)
    VALUES (1, 'release-fb', 1, 'Album', 'group-fb', 'artist-fb')
  `).run();
  db.prepare("INSERT INTO Recordings (id, mbid, title, length_ms, is_video) VALUES (1, 'rec-fb', 'Song', 180000, 0)").run();
  db.prepare("INSERT INTO Recordings (id, mbid, title, length_ms, is_video) VALUES (2, 'rec-fb-2', 'Other', 180000, 0)").run();
  db.prepare(`
    INSERT INTO Tracks (id, mbid, album_edition_id, recording_id, medium_position, position, title, release_mbid, recording_mbid)
    VALUES (1, 'track-fb', 1, 1, 1, 1, 'Song', 'release-fb', 'rec-fb')
  `).run();
  db.prepare(`
    INSERT INTO Tracks (id, mbid, album_edition_id, recording_id, medium_position, position, title, release_mbid, recording_mbid)
    VALUES (2, 'track-fb-2', 1, 2, 1, 2, 'Other', 'release-fb', 'rec-fb-2')
  `).run();
  seedOffer({
    recordingId: 1, recordingMbid: "rec-fb", trackId: 1, trackMbid: "track-fb",
    itemId: 11, provider: "label-a", providerTrackId: "track-a", qualityClass: "lossless",
  });
  seedOffer({
    recordingId: 1, recordingMbid: "rec-fb", trackId: 1, trackMbid: "track-fb",
    itemId: 12, provider: "label-b", providerTrackId: "track-b", qualityClass: "hires-lossless",
  });
  seedOffer({
    recordingId: 2, recordingMbid: "rec-fb-2", trackId: 2, trackMbid: "track-fb-2",
    itemId: 21, provider: "label-a", providerTrackId: "track-a-primary", qualityClass: "lossless",
  });
  seedOffer({
    recordingId: 2, recordingMbid: "rec-fb-2", trackId: 2, trackMbid: "track-fb-2",
    itemId: 22, provider: "label-a", providerTrackId: "track-a-alt", qualityClass: "lossless",
  });
  seedOffer({
    recordingId: 2, recordingMbid: "rec-fb-2", trackId: 2, trackMbid: "track-fb-2",
    itemId: 23, provider: "label-b", providerTrackId: "track-b-hires", qualityClass: "hires-lossless",
  });

  let foreignCalls = 0;
  downloadBackendRegistry.register({
    id: "label-a-same-provider-test",
    supportedProviders: ["label-a"],
    capabilities: ["stereo"],
    async preflight(request) {
      if (request.providerId === "track-a-alt") throw new Error("same-provider-selected");
      throw new ProviderUnavailableError("label-a", "track", request.providerId, "gone");
    },
    async download() {
      throw new Error("label-a download must not run");
    },
  });
  downloadBackendRegistry.register({
    id: "label-b-same-provider-test",
    supportedProviders: ["label-b"],
    capabilities: ["stereo"],
    async preflight() { foreignCalls += 1; },
    async download() { foreignCalls += 1; },
  });

  const processor = new DownloadProcessor() as any;
  try {
    await assert.rejects(
      () => processor.downloadAlbumTrackOffers(91001, {
        provider: "label-a",
        providerId: "album-1",
        type: "album",
        acquisitionMode: "trackOffers",
        title: "Album",
        artist: "Fallback",
        trackOffers: [{
          provider: "label-a",
          providerTrackId: "track-a",
          canonicalTrackMbid: "track-fb",
          canonicalRecordingMbid: "rec-fb",
          title: "Song",
        }],
      }, entryFor("label-a")),
      (error: unknown) => error instanceof ProviderUnavailableError,
    );
    assert.equal(foreignCalls, 0);

    db.prepare(`
      INSERT INTO commands (id, name, payload, status, worker_id)
      VALUES (91002, 'DownloadAlbum', ?, 'started', 'same-provider-test')
    `).run(JSON.stringify({
      provider: "label-a",
      providerId: "album-1",
      type: "album",
      acquisitionMode: "trackOffers",
      title: "Album",
      artist: "Fallback",
      trackOffers: [{
        provider: "label-a",
        providerTrackId: "track-a-primary",
        canonicalTrackMbid: "track-fb-2",
        canonicalRecordingMbid: "rec-fb-2",
        title: "Other",
      }],
    }));
    await assert.rejects(
      () => processor.downloadAlbumTrackOffers(91002, {
        provider: "label-a",
        providerId: "album-1",
        type: "album",
        acquisitionMode: "trackOffers",
        title: "Album",
        artist: "Fallback",
        trackOffers: [{
          provider: "label-a",
          providerTrackId: "track-a-primary",
          canonicalTrackMbid: "track-fb-2",
          canonicalRecordingMbid: "rec-fb-2",
          title: "Other",
        }],
      }, entryFor("label-a")),
      /same-provider-selected/,
    );
    assert.equal(foreignCalls, 0);
  } finally {
    clearInterval(processor.progressFlushTimer);
    processor.progressBuffer?.clear();
  }
});

test("downloadAlbumTrackOffers downloads available tracks and completes with warning when a track fails with shorter Failed to dl aac-lc: Unavailable (#98)", async () => {
  registerProvider("apple-music");
  db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (2, 'artist-apple', 'Massive Attack')").run();
  db.prepare("INSERT INTO Albums (id, mbid, title, artist_mbid, primary_type) VALUES (2, 'group-apple', 'Collected', 'artist-apple', 'Album')").run();
  db.prepare(`
    INSERT INTO AlbumEditions (id, mbid, release_group_id, title, release_group_mbid, artist_mbid)
    VALUES (2, 'release-apple', 2, 'Collected', 'group-apple', 'artist-apple')
  `).run();
  db.prepare("INSERT INTO Recordings (id, mbid, title, length_ms, is_video) VALUES (3, 'rec-apple-1', 'Safe from Harm', 180000, 0)").run();
  db.prepare("INSERT INTO Recordings (id, mbid, title, length_ms, is_video) VALUES (4, 'rec-apple-2', 'Karmacoma', 180000, 0)").run();
  db.prepare(`
    INSERT INTO Tracks (id, mbid, album_edition_id, recording_id, medium_position, position, title, release_mbid, recording_mbid)
    VALUES (3, 'track-apple-1', 2, 3, 1, 1, 'Safe from Harm', 'release-apple', 'rec-apple-1')
  `).run();
  db.prepare(`
    INSERT INTO Tracks (id, mbid, album_edition_id, recording_id, medium_position, position, title, release_mbid, recording_mbid)
    VALUES (4, 'track-apple-2', 2, 4, 1, 2, 'Karmacoma', 'release-apple', 'rec-apple-2')
  `).run();
  seedOffer({
    recordingId: 3, recordingMbid: "rec-apple-1", trackId: 3, trackMbid: "track-apple-1",
    itemId: 31, provider: "apple-music", providerTrackId: "apple-track-1", qualityClass: "lossless",
  });
  seedOffer({
    recordingId: 4, recordingMbid: "rec-apple-2", trackId: 4, trackMbid: "track-apple-2",
    itemId: 32, provider: "apple-music", providerTrackId: "apple-track-2", qualityClass: "lossless",
  });

  const downloadedTracks: string[] = [];
  downloadBackendRegistry.register({
    id: "apple-music-downloader",
    supportedProviders: ["apple-music"],
    capabilities: ["stereo"],
    async preflight() {},
    async download(request) {
      if (request.providerId === "apple-track-1") {
        throw new ProviderUnavailableError("apple-music", "track", "apple-track-1", "Failed to dl aac-lc: Unavailable");
      }
      downloadedTracks.push(request.providerId);
      fs.writeFileSync(path.join(request.downloadPath, `${request.providerId}.m4a`), "mock-audio-data");
    },
  });

  const processor = new DownloadProcessor() as any;
  const progressEmissions: any[] = [];
  processor.persistDownloadState = (commandId: number, state: any) => {
    progressEmissions.push(state);
  };

  db.prepare(`
    INSERT INTO commands (id, name, payload, status, worker_id)
    VALUES (92001, 'DownloadAlbum', ?, 'started', 'same-provider-test')
  `).run(JSON.stringify({
    provider: "apple-music",
    providerId: "apple-album-1",
    type: "album",
    acquisitionMode: "trackOffers",
    title: "Collected",
    artist: "Massive Attack",
    trackOffers: [
      {
        provider: "apple-music",
        providerTrackId: "apple-track-1",
        canonicalTrackMbid: "track-apple-1",
        canonicalRecordingMbid: "rec-apple-1",
        title: "Safe from Harm",
      },
      {
        provider: "apple-music",
        providerTrackId: "apple-track-2",
        canonicalTrackMbid: "track-apple-2",
        canonicalRecordingMbid: "rec-apple-2",
        title: "Karmacoma",
      },
    ],
  }));

  try {
    await processor.downloadAlbumTrackOffers(92001, {
      provider: "apple-music",
      providerId: "apple-album-1",
      type: "album",
      acquisitionMode: "trackOffers",
      title: "Collected",
      artist: "Massive Attack",
      trackOffers: [
        {
          provider: "apple-music",
          providerTrackId: "apple-track-1",
          canonicalTrackMbid: "track-apple-1",
          canonicalRecordingMbid: "rec-apple-1",
          title: "Safe from Harm",
        },
        {
          provider: "apple-music",
          providerTrackId: "apple-track-2",
          canonicalTrackMbid: "track-apple-2",
          canonicalRecordingMbid: "rec-apple-2",
          title: "Karmacoma",
        },
      ],
    }, entryFor("apple-music"));

    // Track 2 was downloaded despite Track 1 being unavailable
    assert.deepEqual(downloadedTracks, ["apple-track-2"]);

    // One ripper Unavailable line is not a catalogue fact. The offer stays
    // retryable until a preview check confirms it.
    const row = db.prepare(`
      SELECT availability, availability_reason FROM ProviderItems
      WHERE provider = 'apple-music' AND entity_type = 'track' AND provider_id = 'apple-track-1'
    `).get() as { availability: string; availability_reason: string | null };
    assert.equal(row.availability, "available");
    assert.equal(row.availability_reason, null);

    // Finished with outcome completedWithWarning
    const finishState = progressEmissions.find((p) => p.outcome === "completedWithWarning");
    assert.ok(finishState, "Expected finished state to have outcome completedWithWarning");
    assert.match(finishState.warningMessage, /Completed with 1 unavailable track\(s\)/);
    assert.match(finishState.warningMessage, /apple-track-1: Failed to dl aac-lc: Unavailable/);
  } finally {
    clearInterval(processor.progressFlushTimer);
    processor.progressBuffer?.clear();
  }
});

test("downloadAlbumTrackOffers fails clearly when all tracks are unavailable (#98)", async () => {
  const processor = new DownloadProcessor() as any;

  db.prepare(`
    INSERT INTO commands (id, name, payload, status, worker_id)
    VALUES (92002, 'DownloadAlbum', ?, 'started', 'same-provider-test')
  `).run(JSON.stringify({
    provider: "apple-music",
    providerId: "apple-album-2",
    type: "album",
    acquisitionMode: "trackOffers",
    title: "Collected",
    artist: "Massive Attack",
    trackOffers: [
      {
        provider: "apple-music",
        providerTrackId: "apple-track-1",
        canonicalTrackMbid: "track-apple-1",
        canonicalRecordingMbid: "rec-apple-1",
        title: "Safe from Harm",
      },
    ],
  }));

  try {
    await assert.rejects(
      () => processor.downloadAlbumTrackOffers(92002, {
        provider: "apple-music",
        providerId: "apple-album-2",
        type: "album",
        acquisitionMode: "trackOffers",
        title: "Collected",
        artist: "Massive Attack",
        trackOffers: [
          {
            provider: "apple-music",
            providerTrackId: "apple-track-1",
            canonicalTrackMbid: "track-apple-1",
            canonicalRecordingMbid: "rec-apple-1",
            title: "Safe from Harm",
          },
        ],
      }, entryFor("apple-music")),
      (err: any) => {
        assert.ok(err instanceof ProviderUnavailableError);
        assert.match(err.message, /All tracks unavailable: Failed to dl aac-lc: Unavailable/);
        return true;
      },
    );
  } finally {
    clearInterval(processor.progressFlushTimer);
    processor.progressBuffer?.clear();
  }
});

test("an interrupted album goes on where it stopped, without a file from a source it no longer uses", async () => {
  const offers = [["apple-track-1", 1], ["apple-track-2", 2]].map(([providerTrackId, n]) => ({
    provider: "apple-music", providerTrackId: String(providerTrackId), title: `Track ${n}`,
    canonicalTrackMbid: `track-apple-${n}`, canonicalRecordingMbid: `rec-apple-${n}`,
  }));
  const payload = {
    provider: "apple-music", providerId: "apple-album-1", type: "album", acquisitionMode: "trackOffers",
    title: "Collected", artist: "Massive Attack", trackOffers: offers,
  };
  const asked: string[] = [];
  let folder = "";
  downloadBackendRegistry.register({
    id: "apple-music-downloader",
    supportedProviders: ["apple-music"],
    capabilities: ["stereo"],
    async preflight() {},
    async download(request) {
      asked.push(request.providerId);
      folder = path.dirname(request.downloadPath);
      if (asked.length === 2) throw Object.assign(new Error("Download cancelled"), { name: "AbortError" });
      fs.writeFileSync(path.join(request.downloadPath, "Song.m4a"), request.providerId);
    },
  });
  const processor = new DownloadProcessor() as any;
  processor.persistDownloadState = () => undefined;
  db.prepare("INSERT INTO commands (id, name, payload, status, worker_id) VALUES (92003, 'DownloadAlbum', ?, 'started', 'same-provider-test')")
    .run(JSON.stringify(payload));
  try {
    await assert.rejects(processor.downloadAlbumTrackOffers(92003, payload, entryFor("apple-music")), /cancelled/);
    fs.writeFileSync(path.join(folder, "apple-track-old.m4a"), "from another source");
    await processor.downloadAlbumTrackOffers(92003, payload, entryFor("apple-music"));
    assert.deepEqual(asked, ["apple-track-1", "apple-track-2", "apple-track-2"]);
    assert.deepEqual(fs.readdirSync(folder).sort(), ["apple-track-1.m4a", "apple-track-2.m4a"]);
  } finally {
    clearInterval(processor.progressFlushTimer);
    processor.progressBuffer?.clear();
  }
});

test("a track that fails after it wrote a file leaves nothing for the import", async () => {
  const payload = {
    provider: "apple-music", providerId: "apple-album-1", type: "album", acquisitionMode: "trackOffers",
    title: "Collected", artist: "Massive Attack",
    trackOffers: [1, 2].map((n) => ({
      provider: "apple-music", providerTrackId: `apple-track-${n}`, title: `Track ${n}`,
      canonicalTrackMbid: `track-apple-${n}`, canonicalRecordingMbid: `rec-apple-${n}`,
    })),
  };
  let folder = "";
  downloadBackendRegistry.register({
    id: "apple-music-downloader",
    supportedProviders: ["apple-music"],
    capabilities: ["stereo"],
    async preflight() {},
    async download(request) {
      folder = path.dirname(request.downloadPath);
      fs.writeFileSync(path.join(request.downloadPath, "Song.m4a"), request.providerId);
      if (request.providerId === "apple-track-1") {
        throw new ProviderUnavailableError("apple-music", "track", request.providerId, "refused");
      }
    },
  });
  const processor = new DownloadProcessor() as any;
  processor.persistDownloadState = () => undefined;
  db.prepare("INSERT INTO commands (id, name, payload, status, worker_id) VALUES (92004, 'DownloadAlbum', ?, 'started', 'same-provider-test')")
    .run(JSON.stringify(payload));
  try {
    await processor.downloadAlbumTrackOffers(92004, payload, entryFor("apple-music"));
    assert.deepEqual(fs.readdirSync(folder), ["apple-track-2.m4a"]);
  } finally {
    clearInterval(processor.progressFlushTimer);
    processor.progressBuffer?.clear();
  }
});

test("downloadAlbumTrackOffers leaves ProviderItems.availability unchanged when track download fails with transient error (#98)", async () => {
  db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (4, 'artist-transient', 'Transient Artist')").run();
  db.prepare("INSERT INTO Albums (id, mbid, title, artist_mbid, primary_type) VALUES (4, 'group-transient', 'Transient Album', 'artist-transient', 'Album')").run();
  db.prepare(`
    INSERT INTO AlbumEditions (id, mbid, release_group_id, title, release_group_mbid, artist_mbid)
    VALUES (4, 'release-transient', 4, 'Transient Album', 'group-transient', 'artist-transient')
  `).run();
  db.prepare("INSERT INTO Recordings (id, mbid, title, length_ms, is_video) VALUES (7, 'rec-transient-1', 'Track 1', 180000, 0)").run();
  db.prepare("INSERT INTO Recordings (id, mbid, title, length_ms, is_video) VALUES (8, 'rec-transient-2', 'Track 2', 180000, 0)").run();
  db.prepare(`
    INSERT INTO Tracks (id, mbid, album_edition_id, recording_id, medium_position, position, title, release_mbid, recording_mbid)
    VALUES (7, 'track-transient-1', 4, 7, 1, 1, 'Track 1', 'release-transient', 'rec-transient-1')
  `).run();
  db.prepare(`
    INSERT INTO Tracks (id, mbid, album_edition_id, recording_id, medium_position, position, title, release_mbid, recording_mbid)
    VALUES (8, 'track-transient-2', 4, 8, 1, 2, 'Track 2', 'release-transient', 'rec-transient-2')
  `).run();
  seedOffer({
    recordingId: 7, recordingMbid: "rec-transient-1", trackId: 7, trackMbid: "track-transient-1",
    itemId: 41, provider: "apple-music", providerTrackId: "apple-track-transient-1", qualityClass: "lossless",
  });
  seedOffer({
    recordingId: 8, recordingMbid: "rec-transient-2", trackId: 8, trackMbid: "track-transient-2",
    itemId: 42, provider: "apple-music", providerTrackId: "apple-track-transient-2-primary", qualityClass: "lossless",
  });
  seedOffer({
    recordingId: 8, recordingMbid: "rec-transient-2", trackId: 8, trackMbid: "track-transient-2",
    itemId: 43, provider: "apple-music", providerTrackId: "apple-track-transient-2-fallback", qualityClass: "lossless",
  });

  const downloadedTracks: string[] = [];
  downloadBackendRegistry.register({
    id: "apple-music-downloader",
    supportedProviders: ["apple-music"],
    capabilities: ["stereo"],
    async preflight() {},
    async download(request) {
      if (request.providerId === "apple-track-transient-1" || request.providerId === "apple-track-transient-2-primary") {
        throw new Error("ETIMEDOUT");
      }
      downloadedTracks.push(request.providerId);
      fs.writeFileSync(path.join(request.downloadPath, `${request.providerId}.m4a`), "mock-audio-data");
    },
  });

  const processor = new DownloadProcessor() as any;

  // 1. Without fallback: fails the job and leaves ProviderItems.availability unchanged
  db.prepare(`
    INSERT INTO commands (id, name, payload, status, worker_id)
    VALUES (94001, 'DownloadAlbum', ?, 'started', 'same-provider-test')
  `).run(JSON.stringify({
    provider: "apple-music",
    providerId: "apple-album-transient-1",
    type: "album",
    acquisitionMode: "trackOffers",
    title: "Transient Album",
    artist: "Transient Artist",
    trackOffers: [
      {
        provider: "apple-music",
        providerTrackId: "apple-track-transient-1",
        canonicalTrackMbid: "track-transient-1",
        canonicalRecordingMbid: "rec-transient-1",
        title: "Track 1",
      },
    ],
  }));

  try {
    await assert.rejects(
      () => processor.downloadAlbumTrackOffers(94001, {
        provider: "apple-music",
        providerId: "apple-album-transient-1",
        type: "album",
        acquisitionMode: "trackOffers",
        title: "Transient Album",
        artist: "Transient Artist",
        trackOffers: [
          {
            provider: "apple-music",
            providerTrackId: "apple-track-transient-1",
            canonicalTrackMbid: "track-transient-1",
            canonicalRecordingMbid: "rec-transient-1",
            title: "Track 1",
          },
        ],
      }, entryFor("apple-music")),
      /ETIMEDOUT/,
    );

    const row1 = db.prepare(`
      SELECT availability, availability_reason FROM ProviderItems
      WHERE provider = 'apple-music' AND entity_type = 'track' AND provider_id = 'apple-track-transient-1'
    `).get() as { availability: string; availability_reason: string | null };
    assert.equal(row1.availability, "available", "Transient error must not mark track unavailable in DB");
    assert.equal(row1.availability_reason, null);

    // 2. With fallback: primary fails with ETIMEDOUT, falls back to alternate offer, succeeds,
    // and leaves primary ProviderItems.availability unchanged
    db.prepare(`
      INSERT INTO commands (id, name, payload, status, worker_id)
      VALUES (94002, 'DownloadAlbum', ?, 'started', 'same-provider-test')
    `).run(JSON.stringify({
      provider: "apple-music",
      providerId: "apple-album-transient-2",
      type: "album",
      acquisitionMode: "trackOffers",
      title: "Transient Album",
      artist: "Transient Artist",
      trackOffers: [
        {
          provider: "apple-music",
          providerTrackId: "apple-track-transient-2-primary",
          canonicalTrackMbid: "track-transient-2",
          canonicalRecordingMbid: "rec-transient-2",
          title: "Track 2",
        },
      ],
    }));

    await processor.downloadAlbumTrackOffers(94002, {
      provider: "apple-music",
      providerId: "apple-album-transient-2",
      type: "album",
      acquisitionMode: "trackOffers",
      title: "Transient Album",
      artist: "Transient Artist",
      trackOffers: [
        {
          provider: "apple-music",
          providerTrackId: "apple-track-transient-2-primary",
          canonicalTrackMbid: "track-transient-2",
          canonicalRecordingMbid: "rec-transient-2",
          title: "Track 2",
        },
      ],
    }, entryFor("apple-music"));

    assert.ok(downloadedTracks.includes("apple-track-transient-2-fallback"), "Fallback track must be downloaded");

    const row2Primary = db.prepare(`
      SELECT availability, availability_reason FROM ProviderItems
      WHERE provider = 'apple-music' AND entity_type = 'track' AND provider_id = 'apple-track-transient-2-primary'
    `).get() as { availability: string; availability_reason: string | null };
    assert.equal(row2Primary.availability, "available", "Primary track failing with transient error must stay available");
    assert.equal(row2Primary.availability_reason, null);
  } finally {
    clearInterval(processor.progressFlushTimer);
    processor.progressBuffer?.clear();
  }
});

function seedAlbumCatalog(input: {
  artistId: number;
  artistMbid: string;
  artistName: string;
  albumId: number;
  groupMbid: string;
  albumTitle: string;
  editionId: number;
  releaseMbid: string;
}): void {
  db.prepare("INSERT OR IGNORE INTO ArtistMetadata (id, mbid, name) VALUES (?, ?, ?)").run(input.artistId, input.artistMbid, input.artistName);
  db.prepare("INSERT OR IGNORE INTO Albums (id, mbid, title, artist_mbid, primary_type) VALUES (?, ?, ?, ?, 'Album')").run(input.albumId, input.groupMbid, input.albumTitle, input.artistMbid);
  db.prepare(`
    INSERT OR IGNORE INTO AlbumEditions (id, mbid, release_group_id, title, release_group_mbid, artist_mbid)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(input.editionId, input.releaseMbid, input.albumId, input.albumTitle, input.groupMbid, input.artistMbid);
}

function seedAlbumTrack(input: {
  editionId: number;
  trackId: number;
  recordingId: number;
  trackMbid: string;
  recordingMbid: string;
  title: string;
  position: number;
  releaseMbid: string;
}): void {
  db.prepare(`
    INSERT OR IGNORE INTO Recordings (id, mbid, title, length_ms, is_video)
    VALUES (?, ?, ?, 180000, 0)
  `).run(input.recordingId, input.recordingMbid, input.title);
  db.prepare(`
    INSERT OR IGNORE INTO Tracks (id, mbid, album_edition_id, recording_id, medium_position, position, title, release_mbid, recording_mbid)
    VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)
  `).run(
    input.trackId, input.trackMbid, input.editionId, input.recordingId,
    input.position, input.title, input.releaseMbid, input.recordingMbid,
  );
}

test("replaying named albums (Herman Brood and Van Dik Hout) with remaining unavailable tracks completes with warning (#105)", async () => {
  registerProvider("apple-music");

  const namedCases = [
    {
      caseName: "Herman Brood — My Way: The Hits",
      artistName: "Herman Brood",
      commandId: 95001,
      artistId: 101,
      albumId: 101,
      editionId: 101,
      providerAlbumId: "herman-brood-my-way",
      totalTracks: 24,
      inLibraryCount: 23,
      unavailableTrackIds: ["1440897165"],
    },
    {
      caseName: "Van Dik Hout — Van Dik Hout 15 jaar",
      artistName: "Van Dik Hout",
      commandId: 95002,
      artistId: 102,
      albumId: 102,
      editionId: 102,
      providerAlbumId: "van-dik-hout-15-jaar",
      totalTracks: 17,
      inLibraryCount: 15,
      unavailableTrackIds: ["1440897170", "1440897171"],
    },
  ];

  for (const tc of namedCases) {
    seedAlbumCatalog({
      artistId: tc.artistId,
      artistMbid: `artist-${tc.commandId}`,
      artistName: tc.artistName,
      albumId: tc.albumId,
      groupMbid: `group-${tc.commandId}`,
      albumTitle: tc.caseName,
      editionId: tc.editionId,
      releaseMbid: `release-${tc.commandId}`,
    });

    const tracks = [];
    const offers = [];
    for (let i = 1; i <= tc.totalTracks; i++) {
      const inLibrary = i <= tc.inLibraryCount;
      const trackIdStr = !inLibrary
        ? tc.unavailableTrackIds[i - tc.inLibraryCount - 1]
        : String(1440897000 + i);
      const trackId = tc.commandId * 100 + i;
      const recordingId = tc.commandId * 100 + i;
      const trackMbid = `track-${tc.commandId}-${i}`;
      const recordingMbid = `rec-${tc.commandId}-${i}`;

      seedAlbumTrack({
        editionId: tc.editionId,
        trackId,
        recordingId,
        trackMbid,
        recordingMbid,
        title: `Track ${i}`,
        position: i,
        releaseMbid: `release-${tc.commandId}`,
      });

      tracks.push({
        title: `Track ${i}`,
        trackNum: i,
        status: inLibrary ? ("skipped" as const) : ("queued" as const),
        providerTrackId: trackIdStr,
        provider: "apple-music",
        canonicalTrackMbid: trackMbid,
        canonicalRecordingMbid: recordingMbid,
      });

      if (!inLibrary) {
        offers.push({
          provider: "apple-music",
          providerTrackId: trackIdStr,
          canonicalTrackMbid: trackMbid,
          canonicalRecordingMbid: recordingMbid,
          title: `Track ${i}`,
        });
        seedOffer({
          recordingId,
          recordingMbid,
          trackId,
          trackMbid,
          itemId: tc.commandId * 100 + i,
          provider: "apple-music",
          providerTrackId: trackIdStr,
          qualityClass: "lossless",
        });
      }
    }

    downloadBackendRegistry.register({
      id: "apple-music-downloader",
      supportedProviders: ["apple-music"],
      capabilities: ["stereo"],
      async preflight() {},
      async download(request) {
        if (tc.unavailableTrackIds.includes(request.providerId)) {
          throw new ProviderUnavailableError("apple-music", "track", request.providerId, "Failed to dl aac-lc: Unavailable");
        }
      },
    });

    const processor = new DownloadProcessor() as any;
    const progressEmissions: any[] = [];
    processor.persistDownloadState = (commandId: number, state: any) => {
      progressEmissions.push(state);
    };

    db.prepare(`
      INSERT INTO commands (id, name, payload, status, worker_id)
      VALUES (?, 'DownloadAlbum', ?, 'started', 'same-provider-test')
    `).run(tc.commandId, JSON.stringify({
      provider: "apple-music",
      providerId: tc.providerAlbumId,
      type: "album",
      acquisitionMode: "trackOffers",
      title: tc.caseName,
      artist: tc.artistName,
      trackOffers: offers,
      downloadState: {
        totalFiles: tc.totalTracks,
        currentFileNum: tc.inLibraryCount,
        progress: Math.round((tc.inLibraryCount / tc.totalTracks) * 100),
        tracks,
      },
    }));

    try {
      await processor.downloadAlbumTrackOffers(tc.commandId, {
        provider: "apple-music",
        providerId: tc.providerAlbumId,
        type: "album",
        acquisitionMode: "trackOffers",
        title: tc.caseName,
        artist: tc.artistName,
        trackOffers: offers,
        downloadState: {
          totalFiles: tc.totalTracks,
          currentFileNum: tc.inLibraryCount,
          progress: Math.round((tc.inLibraryCount / tc.totalTracks) * 100),
          tracks,
        },
      }, entryFor("apple-music"));

      const finishState = progressEmissions[progressEmissions.length - 1];
      assert.ok(finishState, `Expected finishState for ${tc.caseName}`);
      assert.equal(finishState.outcome, "completedWithWarning", `Expected completedWithWarning outcome for ${tc.caseName}`);
      assert.ok(finishState.warningMessage, `Expected warningMessage for ${tc.caseName}`);
      assert.match(
        finishState.warningMessage,
        new RegExp(`Completed with ${tc.unavailableTrackIds.length} unavailable track\\(s\\)`),
      );
      for (const trackId of tc.unavailableTrackIds) {
        assert.match(finishState.warningMessage, new RegExp(`${trackId}: Failed to dl aac-lc: Unavailable`));
      }
    } finally {
      clearInterval(processor.progressFlushTimer);
      processor.progressBuffer?.clear();
    }
  }
});

test("dispatchDownloadPhase completes with warning when download workspace produces no files because remaining tracks are unavailable (#105)", async () => {
  registerProvider("apple-music");
  const commandId = 95010;
  const albumId = 201;
  const editionId = 201;
  const artistId = 201;
  const providerAlbumId = "brood-full-dispatch";
  const totalTracks = 24;
  const inLibraryCount = 23;
  const unavailableTrackId = "1440897165";

  seedAlbumCatalog({
    artistId,
    artistMbid: "artist-brood-dispatch",
    artistName: "Herman Brood",
    albumId,
    groupMbid: "group-brood-dispatch",
    albumTitle: "Herman Brood — My Way: The Hits",
    editionId,
    releaseMbid: "release-brood-dispatch",
  });

  const tracks = [];
  for (let i = 1; i <= totalTracks; i++) {
    const isUnavailable = i === 24;
    const trackIdStr = isUnavailable ? unavailableTrackId : String(1440897000 + i);
    const trackId = 70000 + i;
    const recordingId = 70000 + i;
    const trackMbid = `track-brood-${i}`;
    const recordingMbid = `rec-brood-${i}`;

    seedAlbumTrack({
      editionId,
      trackId,
      recordingId,
      trackMbid,
      recordingMbid,
      title: `Track ${i}`,
      position: i,
      releaseMbid: "release-brood-dispatch",
    });

    tracks.push({
      title: `Track ${i}`,
      trackNum: i,
      status: isUnavailable ? ("queued" as const) : ("skipped" as const),
      providerTrackId: trackIdStr,
      provider: "apple-music",
      canonicalTrackMbid: trackMbid,
      canonicalRecordingMbid: recordingMbid,
    });
  }

  const offers = [{
    provider: "apple-music",
    providerTrackId: unavailableTrackId,
    canonicalTrackMbid: "track-brood-24",
    canonicalRecordingMbid: "rec-brood-24",
    title: "Track 24",
  }];

  seedOffer({
    recordingId: 70024,
    recordingMbid: "rec-brood-24",
    trackId: 70024,
    trackMbid: "track-brood-24",
    itemId: 70024,
    provider: "apple-music",
    providerTrackId: unavailableTrackId,
    qualityClass: "lossless",
  });

  downloadBackendRegistry.register({
    id: "apple-music-downloader",
    supportedProviders: ["apple-music"],
    capabilities: ["stereo"],
    async preflight() {},
    async download(request) {
      if (request.providerId === unavailableTrackId) {
        throw new ProviderUnavailableError("apple-music", "track", request.providerId, "Failed to dl aac-lc: Unavailable");
      }
    },
  });

  const processor = new DownloadProcessor() as any;
  processor.scheduleNext = () => {};
  processor.ensureMetadataReady = async () => {};
  processor.resolveDownloadMetadata = () => ({
    title: "Herman Brood — My Way: The Hits",
    artist: "Herman Brood",
    cover: null,
  });

  db.prepare(`
    INSERT INTO commands (id, name, payload, status)
    VALUES (?, 'DownloadAlbum', ?, 'queued')
  `).run(
    commandId,
    JSON.stringify({
      provider: "apple-music",
      providerId: providerAlbumId,
      type: "album",
      slot: "stereo",
      title: "Herman Brood — My Way: The Hits",
      artist: "Herman Brood",
      acquisitionMode: "trackOffers",
      trackOffers: offers,
      downloadState: {
        totalFiles: totalTracks,
        currentFileNum: inLibraryCount,
        progress: Math.round((inLibraryCount / totalTracks) * 100),
        tracks,
      },
    }),
  );

  const command = CommandQueueManager.get(commandId)!;

  try {
    await processor.dispatchDownloadPhase(command);
    processor.flushProgressBuffer();

    const finalJob = CommandQueueManager.get(commandId);
    assert.equal(finalJob?.status, "completed", "Job must be marked completed");
    assert.equal(finalJob?.payload?.downloadState?.state, "completed");
    assert.equal(finalJob?.payload?.downloadState?.outcome, "completedWithWarning");
    const warningMessage = finalJob?.payload?.downloadState?.warningMessage;
    assert.ok(warningMessage, "Expected warningMessage to be present");
    assert.match(warningMessage, /Completed with 1 unavailable track\(s\)/);
    assert.match(warningMessage, /1440897165: Failed to dl aac-lc: Unavailable/);
  } finally {
    clearInterval(processor.progressFlushTimer);
    processor.progressBuffer?.clear();
  }
});

test("a fallback that also fails names its provider and leaves no partial files of the first one", async () => {
  registerProvider("label-p");
  registerProvider("label-q");
  db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (9, 'artist-fp', 'Bakermat')").run();
  db.prepare("INSERT INTO Albums (id, mbid, title, artist_mbid, primary_type) VALUES (9, 'group-fp', 'Ultra', 'artist-fp', 'Album')").run();
  db.prepare(`
    INSERT INTO AlbumEditions (id, mbid, release_group_id, title, release_group_mbid, artist_mbid)
    VALUES (9, 'release-fp', 9, 'Ultra', 'group-fp', 'artist-fp')
  `).run();
  db.prepare("INSERT INTO Recordings (id, mbid, title, length_ms, is_video) VALUES (90, 'rec-fp', 'Teach Me', 180000, 0)").run();
  db.prepare(`
    INSERT INTO Tracks (id, mbid, album_edition_id, recording_id, medium_position, position, title, release_mbid, recording_mbid)
    VALUES (90, 'track-fp', 9, 90, 1, 1, 'Teach Me', 'release-fp', 'rec-fp')
  `).run();
  seedOffer({
    recordingId: 90, recordingMbid: "rec-fp", trackId: 90, trackMbid: "track-fp",
    itemId: 901, provider: "label-p", providerTrackId: "track-p", qualityClass: "hires-lossless",
  });
  seedOffer({
    recordingId: 90, recordingMbid: "rec-fp", trackId: 90, trackMbid: "track-fp",
    itemId: 902, provider: "label-q", providerTrackId: "track-q", qualityClass: "lossless",
  });
  let failedProviderPath = "";
  downloadBackendRegistry.register({
    id: "label-p-fallback-label-test",
    supportedProviders: ["label-p"],
    capabilities: ["stereo"],
    async download(request) {
      failedProviderPath = request.downloadPath;
      fs.mkdirSync(request.downloadPath, { recursive: true });
      fs.writeFileSync(path.join(request.downloadPath, "partial.flac"), "partial");
      throw new ProviderUnavailableError("label-p", "track", request.providerId, "gone");
    },
  });
  downloadBackendRegistry.register({
    id: "label-q-fallback-label-test",
    supportedProviders: ["label-q"],
    capabilities: ["stereo"],
    async download() {
      throw new Error("Failed to get album response.");
    },
  });
  const payload = {
    provider: "label-p",
    providerId: "track-p",
    type: "track",
    title: "Teach Me",
    artist: "Bakermat",
    slot: "stereo",
    canonicalTrackMbid: "track-fp",
    canonicalRecordingMbid: "rec-fp",
  };
  db.prepare(`
    INSERT INTO commands (id, name, payload, status, worker_id)
    VALUES (91100, 'DownloadTrack', ?, 'started', 'same-provider-test')
  `).run(JSON.stringify(payload));

  const processor = new DownloadProcessor() as any;
  processor.attemptOwners.set(91100, "same-provider-test");
  try {
    await assert.rejects(
      () => processor.downloadItem(91100, "track-p", "track", payload, { ...entryFor("label-p"), type: "track", providerId: "track-p" }),
      /Failed to get album response/,
    );
    processor.flushProgressBuffer();
    const stored = JSON.parse((db.prepare("SELECT payload FROM commands WHERE id = 91100").get() as { payload: string }).payload);
    assert.equal(stored.provider, "label-p", "a retry still starts from the planned provider");
    assert.equal(stored.downloadState?.primaryProvider, "label-p");
    assert.equal(stored.downloadState?.fallbackProvider, "label-q");
    assert.notEqual(failedProviderPath, "");
    assert.equal(fs.existsSync(failedProviderPath), false);
  } finally {
    clearInterval(processor.progressFlushTimer);
    processor.progressBuffer?.clear();
  }
});

test("only a switch to another provider is reported as a fallback", async () => {
  registerProvider("label-r");
  registerProvider("label-s");
  db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (10, 'artist-sw', 'Bastille')").run();
  db.prepare("INSERT INTO Albums (id, mbid, title, artist_mbid, primary_type) VALUES (10, 'group-sw', 'Pompeii', 'artist-sw', 'Album')").run();
  db.prepare(`
    INSERT INTO AlbumEditions (id, mbid, release_group_id, title, release_group_mbid, artist_mbid)
    VALUES (10, 'release-sw', 10, 'Pompeii', 'group-sw', 'artist-sw')
  `).run();
  for (const [id, key, others] of [[100, "same", ["label-r"]], [101, "other", ["label-s"]]] as const) {
    db.prepare("INSERT INTO Recordings (id, mbid, title, length_ms, is_video) VALUES (?, ?, ?, 180000, 0)").run(id, `rec-${key}`, key);
    db.prepare(`
      INSERT INTO Tracks (id, mbid, album_edition_id, recording_id, medium_position, position, title, release_mbid, recording_mbid)
      VALUES (?, ?, 10, ?, 1, ?, ?, 'release-sw', ?)
    `).run(id, `track-${key}`, id, id, key, `rec-${key}`);
    ["label-r", ...others].forEach((provider, index) => seedOffer({
      recordingId: id, recordingMbid: `rec-${key}`, trackId: id, trackMbid: `track-${key}`,
      itemId: id * 10 + index, provider, providerTrackId: `${key}-${index}`, qualityClass: index === 0 ? "hires-lossless" : "lossless",
    }));
  }
  for (const provider of ["label-r", "label-s"]) {
    downloadBackendRegistry.register({
      id: `${provider}-switch-test`,
      supportedProviders: [provider],
      capabilities: ["stereo"],
      async download(request) {
        if (request.providerId.endsWith("-0")) throw new ProviderUnavailableError(provider, "track", request.providerId, "gone");
      },
    });
  }

  const processor = new DownloadProcessor() as any;
  const downloadState = async (commandId: number, key: string) => {
    const payload = {
      provider: "label-r", providerId: `${key}-0`, type: "track", title: key, artist: "Bastille", slot: "stereo",
      canonicalTrackMbid: `track-${key}`, canonicalRecordingMbid: `rec-${key}`,
    };
    db.prepare("INSERT INTO commands (id, name, payload, status, worker_id) VALUES (?, 'DownloadTrack', ?, 'started', 'same-provider-test')")
      .run(commandId, JSON.stringify(payload));
    processor.attemptOwners.set(commandId, "same-provider-test");
    await processor.downloadItem(commandId, `${key}-0`, "track", payload, { ...entryFor("label-r"), type: "track", providerId: `${key}-0` });
    processor.flushProgressBuffer();
    return JSON.parse((db.prepare("SELECT payload FROM commands WHERE id = ?").get(commandId) as { payload: string }).payload);
  };
  try {
    const same = await downloadState(91201, "same");
    assert.equal(same.providerId, "same-1");
    assert.equal(same.downloadState?.outcome, undefined);
    assert.equal(same.downloadState?.warningMessage, undefined);

    const other = await downloadState(91202, "other");
    assert.equal(other.provider, "label-s");
    assert.equal(other.downloadState?.outcome, "completedWithWarning");
    assert.match(other.downloadState?.warningMessage, /label-s after label-r failed/);
  } finally {
    clearInterval(processor.progressFlushTimer);
    processor.progressBuffer?.clear();
  }
});

test("a failed video never falls back to a service that is not signed in", async () => {
  registerProvider("video-a");
  streamingProviderManager.registerStreamingProvider({
    id: "video-b", name: "video-b", capabilities: {}, isAuthenticated: () => false,
  } as never);
  const recording = db.prepare(`
    INSERT INTO Recordings (mbid, title, length_ms, is_video) VALUES ('rec-video-fb', 'Clip', 180000, 1)
  `).run().lastInsertRowid;
  for (const provider of ["video-a", "video-b"]) {
    const item = db.prepare(`
      INSERT INTO ProviderItems (provider, entity_type, provider_id, title, availability)
      VALUES (?, 'video', ?, 'Clip', 'available')
    `).run(provider, `${provider}-clip`).lastInsertRowid;
    db.prepare(`
      INSERT INTO ProviderVideoMatches (
        provider_video_item_id, recording_id, match_state, decision_source, confidence, method, matcher_version
      ) VALUES (?, ?, 'accepted', 'automatic', 1, 'fixture', 5)
    `).run(item, recording);
  }
  const calls: string[] = [];
  for (const provider of ["video-a", "video-b"]) {
    downloadBackendRegistry.register({
      id: `${provider}-backend`,
      supportedProviders: [provider],
      capabilities: ["video"],
      async download() {
        calls.push(provider);
        throw new Error(`${provider} refused the video`);
      },
    });
  }
  const payload = {
    type: "video", provider: "video-a", providerId: "video-a-clip", canonicalRecordingId: String(recording),
  };
  db.prepare(`
    INSERT INTO commands (id, name, payload, status, worker_id)
    VALUES (93001, 'DownloadVideo', ?, 'started', 'same-provider-test')
  `).run(JSON.stringify(payload));

  const processor = new DownloadProcessor() as any;
  try {
    await assert.rejects(
      () => processor.downloadItem(93001, "video-a-clip", "video", payload, { ...entryFor("video-a"), type: "video" }),
      /video-a refused the video/,
    );
    assert.deepEqual(calls, ["video-a"]);
  } finally {
    clearInterval(processor.progressFlushTimer);
    processor.progressBuffer?.clear();
  }
});
