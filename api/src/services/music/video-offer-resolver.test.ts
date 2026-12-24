import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-video-offer-resolver-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let resolver: typeof import("./video-offer-resolver.js");
let updateConfig: typeof import("../config/config.js").updateConfig;

before(async () => {
  dbModule = await import("../../database.js");
  dbModule.initDatabase();
  resolver = await import("./video-offer-resolver.js");
  ({ updateConfig } = await import("../config/config.js"));
});

beforeEach(() => {
  dbModule.db.prepare("DELETE FROM ProviderItems").run();
  dbModule.db.prepare("DELETE FROM Recordings").run();
});

function seedVideoOffer(input: {
  provider: string;
  providerId: string;
  recordingId: number;
  quality: string;
  availability?: string;
  matchState?: "accepted" | "rejected";
}) {
  const item = dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title, availability, video_quality
    ) VALUES (?, 'video', ?, 'Provider video', ?, ?)
    RETURNING id
  `).get(
    input.provider,
    input.providerId,
    input.availability ?? "available",
    input.quality,
  ) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ProviderVideoMatches (
      provider_video_item_id, recording_id, match_state, decision_source,
      confidence, method, matcher_version
    ) VALUES (?, ?, ?, 'automatic', 1, 'test', 1)
  `).run(item.id, input.recordingId, input.matchState ?? "accepted");
}

after(() => {
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("an explicit provider offer wins over a colliding canonical recording id", () => {
  dbModule.db.prepare(`
    INSERT INTO Recordings (id, mbid, title, is_video, metadata_status)
    VALUES
      (7, 'apple-recording', 'Apple asset', 1, 'musicbrainz'),
      (42, 'canonical-recording', 'Canonical asset', 1, 'musicbrainz')
  `).run();
  seedVideoOffer({
    provider: "apple-music", providerId: "42", recordingId: 7, quality: "MP4_2160P",
  });
  seedVideoOffer({
    provider: "tidal", providerId: "tidal-canonical-offer", recordingId: 42, quality: "MP4_1080P",
  });

  assert.deepEqual(resolver.resolveRequestedVideoOffer("apple-music", "42"), {
    provider: "apple-music",
    providerId: "42",
    quality: "MP4_2160P",
    recordingId: "7",
    recordingMbid: "apple-recording",
  });
});

test("canonical resolution prefers higher resolution within a provider", () => {
  dbModule.db.prepare(`
    INSERT INTO Recordings (id, mbid, title, is_video, metadata_status)
    VALUES (11, 'canonical-recording', 'Canonical asset', 1, 'musicbrainz')
  `).run();
  seedVideoOffer({
    provider: "tidal", providerId: "z-unavailable", recordingId: 11,
    quality: "MP4_2160P", availability: "unavailable",
  });
  seedVideoOffer({
    provider: "tidal", providerId: "rejected-4k", recordingId: 11,
    quality: "MP4_2160P", matchState: "rejected",
  });
  seedVideoOffer({
    provider: "tidal", providerId: "b-available", recordingId: 11, quality: "MP4_1080P",
  });
  seedVideoOffer({
    provider: "tidal", providerId: "a-available", recordingId: 11, quality: "MP4_720P",
  });

  assert.deepEqual(resolver.resolveVideoOfferForProvider("tidal", "11"), {
    provider: "tidal",
    providerId: "b-available",
    quality: "MP4_1080P",
    recordingId: "11",
    recordingMbid: "canonical-recording",
  });
  assert.equal(resolver.isKnownProviderVideoOffer("tidal", "rejected-4k"), false);
  assert.equal(resolver.resolveRequestedVideoOffer("tidal", "rejected-4k"), null);
});

test("preferred offer chooses Apple 4K over a preferred-provider TIDAL 1080p offer", () => {
  dbModule.db.prepare(`
    INSERT INTO Recordings (id, mbid, title, is_video, metadata_status)
    VALUES (21, 'shared-recording', 'Shared asset', 1, 'musicbrainz')
  `).run();
  seedVideoOffer({
    provider: "tidal", providerId: "tidal-1080", recordingId: 21, quality: "MP4_1080P",
  });
  seedVideoOffer({
    provider: "apple-music", providerId: "apple-4k", recordingId: 21, quality: "MP4_2160P",
  });

  assert.deepEqual(resolver.resolvePreferredVideoOffer("21"), {
    provider: "apple-music",
    providerId: "apple-4k",
    quality: "MP4_2160P",
    recordingId: "21",
    recordingMbid: "shared-recording",
  });
});

test("at the same resolution the preferred codec decides, then the order of services", () => {
  const first = (codec: "h264" | "vp9" | "av1", quality: string, ...providers: string[]) => {
    updateConfig("quality", { video_codec: codec });
    return providers.map((provider) => ({ provider, quality })).sort(resolver.compareVideoOffersByQualityThenProvider)[0].provider;
  };
  updateConfig("streaming", { provider_priority: ["tidal", "apple-music", "youtube-music"] });
  try {
    // Every service has 1080p in H.264; only YouTube Music has it in VP9 and AV1.
    assert.equal(first("h264", "FHD", "youtube-music", "apple-music", "tidal"), "tidal");
    assert.equal(first("vp9", "FHD", "tidal", "youtube-music"), "youtube-music");
    assert.equal(first("av1", "FHD", "tidal", "youtube-music"), "youtube-music");
    // Above 1080p nobody has H.264: AV1 goes before HEVC.
    assert.equal(first("h264", "UHD", "apple-music", "youtube-music"), "youtube-music");
    // The codec never wins from the resolution.
    updateConfig("quality", { video_codec: "av1" });
    assert.ok(resolver.compareVideoOffersByQualityThenProvider(
      { provider: "apple-music", quality: "UHD" }, { provider: "youtube-music", quality: "FHD" },
    ) < 0);
  } finally {
    updateConfig("quality", { video_codec: "h264" });
    updateConfig("streaming", { provider_priority: [] });
  }
});
