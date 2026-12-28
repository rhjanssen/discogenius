import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-provider-tag-supplements-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

after(async () => {
  try {
    const { db } = await import("../../database.js");
    if (db.open) db.close();
  } catch { /* database may not have been loaded */ }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("provider tag supplements retain negative ReplayGain, zero values, peak, and copyright", async () => {
  const { providerTrackTagSupplements } = await import("./provider-track-tag-supplement-service.js");
  assert.deepEqual(providerTrackTagSupplements({
    providerId: "track-1",
    title: "Track",
    artist: { providerId: "artist", name: "Artist" },
    album: { providerId: "album", title: "Album", artist: { providerId: "artist", name: "Artist" } },
    duration: 180,
    trackNumber: 1,
    raw: {
      replay_gain: -7.42,
      peak: 0.982341,
      copyright: "(P) 2026 Label",
    },
  }), {
    providerId: "track-1",
    replayGain: -7.42,
    peak: 0.982341,
    copyright: "(P) 2026 Label",
  });

  const zero = providerTrackTagSupplements({
    providerId: "track-2",
    title: "Silence",
    artist: { providerId: "artist", name: "Artist" },
    album: { providerId: "album", title: "Album", artist: { providerId: "artist", name: "Artist" } },
    duration: 1,
    trackNumber: 2,
    replayGain: 0,
    peak: 0,
  });
  assert.equal(zero.replayGain, 0);
  assert.equal(zero.peak, 0);
});

test("refresh returns only rows whose replay_gain, peak, or copyright actually changed", async () => {
  const { db, initDatabase } = await import("../../database.js");
  initDatabase();
  const { streamingProviderManager } = await import("../providers/index.js");
  const { ProviderTrackTagSupplementService } = await import("./provider-track-tag-supplement-service.js");

  db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, replay_gain, peak, copyright, updated_at)
    VALUES ('tidal', 'track', 'supp-track-1', 'Track One', NULL, NULL, NULL, '2020-01-01 00:00:00')
  `).run();

  const originalGetProvider = streamingProviderManager.getStreamingProvider.bind(streamingProviderManager);
  let nextTrack = {
    providerId: "supp-track-1",
    title: "Track One",
    artist: { providerId: "artist-1", name: "Artist" },
    album: { providerId: "album-1", title: "Album", artist: { providerId: "artist-1", name: "Artist" } },
    duration: 180,
    trackNumber: 1,
    replayGain: -6.5,
    peak: 0.91,
    copyright: null as string | null,
  };
  streamingProviderManager.getStreamingProvider = (() => ({
    id: "tidal",
    getTrack: async () => nextTrack,
    getAlbumTracks: async () => [nextTrack],
  })) as unknown as typeof streamingProviderManager.getStreamingProvider;

  try {
    const firstChanged = await ProviderTrackTagSupplementService.refresh({
      providerId: "tidal",
      trackProviderIds: ["supp-track-1"],
    });
    assert.equal(firstChanged, 1);

    db.prepare(`
      UPDATE ProviderItems SET updated_at = '2020-01-01 00:00:00'
      WHERE provider = 'tidal' AND entity_type = 'track' AND provider_id = 'supp-track-1'
    `).run();

    // copyright is still NULL so getTrack runs again, but returned values match existing DB columns.
    const unchanged = await ProviderTrackTagSupplementService.refresh({
      providerId: "tidal",
      trackProviderIds: ["supp-track-1"],
    });
    assert.equal(unchanged, 0);
    const unchangedRow = db.prepare(`
      SELECT replay_gain, peak, copyright, updated_at FROM ProviderItems
      WHERE provider = 'tidal' AND entity_type = 'track' AND provider_id = 'supp-track-1'
    `).get() as { replay_gain: number | null; peak: number | null; copyright: string | null; updated_at: string };
    assert.equal(unchangedRow.replay_gain, -6.5);
    assert.equal(unchangedRow.peak, 0.91);
    assert.equal(unchangedRow.copyright, null);
    assert.equal(unchangedRow.updated_at, "2020-01-01 00:00:00");

    nextTrack = { ...nextTrack, copyright: "(P) 2026 New Label" };
    const secondChanged = await ProviderTrackTagSupplementService.refresh({
      providerId: "tidal",
      trackProviderIds: ["supp-track-1"],
    });
    assert.equal(secondChanged, 1);
    const updatedRow = db.prepare(`
      SELECT copyright FROM ProviderItems
      WHERE provider = 'tidal' AND entity_type = 'track' AND provider_id = 'supp-track-1'
    `).get() as { copyright: string | null };
    assert.equal(updatedRow.copyright, "(P) 2026 New Label");
  } finally {
    streamingProviderManager.getStreamingProvider = originalGetProvider;
  }
});
