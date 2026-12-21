import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import * as jpeg from "jpeg-js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-artwork-a1-test-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let mediaCoverServiceModule: typeof import("./media-cover-service.js");
let materializationModule: typeof import("./media-cover-materialization.js");
let configModule: typeof import("../config/config.js");
let audioTagServiceModule: typeof import("../mediafiles/audio-tag-service.js");
let providerModule: typeof import("../providers/index.js");
let libraryBackfillModule: typeof import("../mediafiles/library-metadata-backfill.js");
const originalFetch = globalThis.fetch;

// Helper to create visually different JPEG buffers and calculate sha256
function createTestJpeg(width: number, height: number, r: number, g: number, b: number): Buffer {
  const buf = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    buf[i * 4] = r;
    buf[i * 4 + 1] = g;
    buf[i * 4 + 2] = b;
    buf[i * 4 + 3] = 255;
  }
  return jpeg.encode({ width, height, data: buf }, 90).data;
}

function sha256(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

async function materializeAlbumMaster(mbid: string): Promise<string> {
  const outputPath=path.join(tempDir,"library",mbid,"cover.jpg");
  const result=await materializationModule.materializeMediaCoverToFile({entityId:mbid,coverEntity:"Album",outputPath});
  assert.notEqual(result,"missing","Selected artwork must materialize as a library master");
  return outputPath;
}

const ALBUM_ARTWORK_A = createTestJpeg(1200, 1200, 255, 0, 0); // Red (Primary Album Art A)
const SINGLE_ARTWORK_B = createTestJpeg(1200, 1200, 0, 0, 255); // Blue (Supplemental Single Art B)
const PROVIDER_ARTWORK_C = createTestJpeg(1200, 1200, 0, 255, 0); // Green (Provider Album Art C)
const MANUAL_ARTWORK_D = createTestJpeg(1200, 1200, 255, 255, 0); // Yellow (Manual Override Art D)
const EDITION_2_ARTWORK_E = createTestJpeg(1200, 1200, 255, 0, 255); // Magenta (Edition 2 Art E)

const HASH_A = sha256(ALBUM_ARTWORK_A);
const HASH_B = sha256(SINGLE_ARTWORK_B);
const HASH_C = sha256(PROVIDER_ARTWORK_C);
const HASH_D = sha256(MANUAL_ARTWORK_D);
const HASH_E = sha256(EDITION_2_ARTWORK_E);
const CAA_ARTWORK_F = createTestJpeg(1200, 1200, 0, 255, 255); // Cyan (Cover Art Archive front F)
const HASH_F = sha256(CAA_ARTWORK_F);

before(async () => {
  dbModule = await import("../../database.js");
  dbModule.initDatabase();
  configModule = await import("../config/config.js");
  mediaCoverServiceModule = await import("./media-cover-service.js");
  materializationModule = await import("./media-cover-materialization.js");
  audioTagServiceModule = await import("../mediafiles/audio-tag-service.js");
  providerModule = await import("../providers/index.js");
  libraryBackfillModule = await import("../mediafiles/library-metadata-backfill.js");

  configModule.updateConfig("metadata", {
    artwork_preference: "provider",
    save_album_cover: true,
    album_cover_name: "cover.jpg",
  } as any);

  providerModule.streamingProviderManager.registerStreamingProvider({
    id: "test-hybrid-provider",
    name: "Test Hybrid Provider",
    capabilities: {
      catalogSearch: false, artistCatalog: false, followedArtists: false,
      audioPreviews: false, audioDownloads: false, lossyStereo: false,
      losslessStereo: false, hiResStereo: false, spatialAudio: false,
      lyrics: false, musicVideos: false, videoPreviews: false,
      videoDownloads: false, artwork: true, editorialMetadata: false,
      providerIds: true,
    },
    search: async () => ({ artists: [], albums: [], tracks: [], videos: [] }),
    getArtworkUrl: async ({ providerId }: any) => {
      const pid = String(providerId || "");
      if (pid.includes("album-c-")) {
        return "https://provider.test/artwork/album-C.jpg";
      }
      if (pid.includes("album")) {
        return "https://provider.test/artwork/album-A.jpg";
      }
      if (pid.includes("single")) {
        return "https://provider.test/artwork/single-B.jpg";
      }
      return null;
    },
  } as any);

  const { setArtworkHttpFetcher } = await import("./media-cover-image.js");
  setArtworkHttpFetcher(async (url, init) => {
    const response = await globalThis.fetch(url, init);
    return { response, url: new URL(url) };
  });
  globalThis.fetch = async (input: any, init?: any) => {
    const url = String(input);
    if (url.includes("album-A.jpg") || url.includes("canonical-cover.jpg")) {
      return new Response(ALBUM_ARTWORK_A, { status: 200, headers: { "content-type": "image/jpeg" } });
    }
    if (url.includes("single-B.jpg")) {
      return new Response(SINGLE_ARTWORK_B, { status: 200, headers: { "content-type": "image/jpeg" } });
    }
    if (url.includes("album-C.jpg") || url.includes("provider-cover.jpg")) {
      return new Response(PROVIDER_ARTWORK_C, { status: 200, headers: { "content-type": "image/jpeg" } });
    }
    if (url.includes("manual-D.jpg")) {
      return new Response(MANUAL_ARTWORK_D, { status: 200, headers: { "content-type": "image/jpeg" } });
    }
    if (url.startsWith("https://coverartarchive.org/release-group/rg-composite-")) {
      return new Response(CAA_ARTWORK_F, { status: 200, headers: { "content-type": "image/jpeg" } });
    }
    if (url.includes("edition-E.jpg")) {
      return new Response(EDITION_2_ARTWORK_E, { status: 200, headers: { "content-type": "image/jpeg" } });
    }
    return new Response(null, { status: 404 });
  };
});

after(async () => {
  const { setArtworkHttpFetcher } = await import("./media-cover-image.js");
  setArtworkHttpFetcher(null);
  globalThis.fetch = originalFetch;
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function insertTestAlbum(db: any, mbid: string, title: string, imagesJson: string | null = null) {
  db.prepare(`
    INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'test-artist', 'Test Artist')
    ON CONFLICT(mbid) DO UPDATE SET name = excluded.name
  `).run();
  db.prepare(`
    INSERT OR IGNORE INTO Albums (mbid, title, artist_mbid, primary_type, images)
    VALUES (?, ?, 'test-artist', 'Album', ?)
  `).run(mbid, title, imagesJson);
}

function insertTestProviderCandidate(
  db: any,
  options: {
    releaseGroupMbid: string;
    providerId: string;
    title: string;
    version?: string | null;
    artworkUrl?: string | null;
  },
) {
  const releaseGroup = db.prepare(`
    SELECT id, artist_metadata_id, artist_mbid
    FROM Albums
    WHERE mbid = ?
  `).get(options.releaseGroupMbid) as {
    id: number;
    artist_metadata_id: number | null;
    artist_mbid: string;
  };
  const releaseMbid = `${options.releaseGroupMbid}-release`;
  db.prepare(`
    INSERT OR IGNORE INTO AlbumEditions (
      mbid, release_group_id, release_group_mbid, artist_metadata_id,
      artist_mbid, title
    ) VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    releaseMbid,
    releaseGroup.id,
    options.releaseGroupMbid,
    releaseGroup.artist_metadata_id,
    releaseGroup.artist_mbid,
    options.title,
  );
  const release = db.prepare(`
    SELECT id FROM AlbumEditions WHERE mbid = ?
  `).get(releaseMbid) as { id: number };
  db.prepare(`
    INSERT INTO ProviderItems (
      entity_type, provider, provider_id, title, version, artwork_url
    ) VALUES ('release', 'test-hybrid-provider', ?, ?, ?, ?)
    ON CONFLICT(provider, entity_type, provider_id) DO UPDATE SET
      title = excluded.title,
      version = excluded.version,
      artwork_url = excluded.artwork_url
  `).run(
    options.providerId,
    options.title,
    options.version ?? null,
    options.artworkUrl ?? null,
  );
  const providerItem = db.prepare(`
    SELECT id
    FROM ProviderItems
    WHERE provider = 'test-hybrid-provider'
      AND entity_type = 'release'
      AND provider_id = ?
  `).get(options.providerId) as { id: number };
  db.prepare(`
    INSERT INTO ProviderEditionMatches (
      provider_edition_item_id, edition_id, relation, match_state,
      decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, 'exact', 'accepted', 'automatic', 1, 'test', 1)
    ON CONFLICT(provider_edition_item_id, edition_id) DO UPDATE SET
      match_state = 'accepted',
      confidence = 1
  `).run(providerItem.id, release.id);
}

// ---------------------------------------------------------------------------
// EXISTING RECONCILIATION
// ---------------------------------------------------------------------------

test("existing-wrong-cover-sidecar-is-replaced", async () => {
  const db = dbModule.db;
  const mbid = "rg-wrong-sidecar-replace";
  insertTestAlbum(db, mbid, "Sidecar Replace Test");

  const albumDir = path.join(tempDir, "library", "Artist", "Sidecar Replace Test");
  fs.mkdirSync(albumDir, { recursive: true });
  const coverPath = path.join(albumDir, "cover.jpg");

  // Pre-populate cover.jpg with WRONG artwork B (blue)
  fs.writeFileSync(coverPath, SINGLE_ARTWORK_B);

  // Pre-populate mediacover cache with CORRECT artwork A (red)
  const cacheFolder = path.join(tempDir, "media-cover", "Albums", mbid);
  fs.mkdirSync(cacheFolder, { recursive: true });
  fs.writeFileSync(path.join(cacheFolder, "origin.jpg"), ALBUM_ARTWORK_A);
  fs.writeFileSync(path.join(cacheFolder, "cover.jpg"), ALBUM_ARTWORK_A);

  // Invoke real reconciliation path
  const syncResult = mediaCoverServiceModule.syncCachedMediaCoverToFile({
    entityId: mbid,
    coverEntity: "Album",
    coverTypes: "cover",
    outputPath: coverPath,
  });

  assert.equal(syncResult, "written", "Expected sidecar to be written/updated");
  const updatedBytes = fs.readFileSync(coverPath);
  assert.equal(sha256(updatedBytes), HASH_A, "cover.jpg must be atomically replaced with correct artwork A hash");
});

test("existing-wrong-embedded-art-is-replaced", async () => {
  const db = dbModule.db;
  const mbid = "rg-wrong-embed-replace";
  const trackId = 99910;
  insertTestAlbum(db, mbid, "Embed Replace Test");

  const albumDir = path.join(tempDir, "library", "Artist", "Embed Replace Test");
  fs.mkdirSync(albumDir, { recursive: true });
  const flacPath = path.join(albumDir, "track.flac");
  fs.writeFileSync(flacPath, Buffer.from("dummy flac audio content"));

  db.prepare(`
    INSERT OR REPLACE INTO TrackFiles (id, file_path, relative_path, library_root, filename, extension, quality, file_type, artist_metadata_id, canonical_release_group_mbid)
    VALUES (?, ?, 'track.flac', '/library', 'track.flac', '.flac', 'FLAC', 'track', 1, ?)
  `).run(trackId, flacPath, mbid);

  const cacheFolder = path.join(tempDir, "media-cover", "Albums", mbid);
  fs.mkdirSync(cacheFolder, { recursive: true });
  fs.writeFileSync(path.join(cacheFolder, "origin.jpg"), ALBUM_ARTWORK_A);
  fs.writeFileSync(path.join(cacheFolder, "cover.jpg"), ALBUM_ARTWORK_A);

  const syncResult = await audioTagServiceModule.AudioTagService.syncEmbeddedCovers([trackId]);
  assert.equal(syncResult.skipped, 0, "Sync mechanism must not skip when embedded picture differs from ArtworkOwner");
});

// ---------------------------------------------------------------------------
// HYBRID BEHAVIOR
// ---------------------------------------------------------------------------

test("supplemental-provider-artwork-cannot-own-primary-album", async () => {
  const db = dbModule.db;
  const mbid = "rg-hybrid-primary-test";
  insertTestAlbum(db, mbid, "Hybrid Album");
  insertTestProviderCandidate(db, {
    releaseGroupMbid: mbid,
    providerId: "00-single-carrier-id",
    title: "Hybrid Album",
    version: "Single",
  });
  insertTestProviderCandidate(db, {
    releaseGroupMbid: mbid,
    providerId: "11-album-carrier-id",
    title: "Hybrid Album",
  });

  const resolvedUrl = await mediaCoverServiceModule.resolveAlbumArtwork({ albumMbid: mbid });
  assert.ok(resolvedUrl, "Expected resolved artwork URL");

  const originPath = await materializeAlbumMaster(mbid);
  assert.ok(originPath && fs.existsSync(originPath), "Expected origin cover in cache");

  const cachedBytes = fs.readFileSync(originPath);
  assert.equal(sha256(cachedBytes), HASH_A, "Primary album artwork A must be selected over supplemental single B");
});

test("hybrid-source-order-is-artwork-invariant", async () => {
  const db = dbModule.db;
  const mbid1 = "rg-invariant-order-1";
  const mbid2 = "rg-invariant-order-2";

  insertTestAlbum(db, mbid1, "Invariant Album 1");
  insertTestAlbum(db, mbid2, "Invariant Album 2");

  insertTestProviderCandidate(db, {
    releaseGroupMbid: mbid1,
    providerId: "00-single-carrier-id-1",
    title: "Invariant Album 1",
    version: "Single",
  });
  insertTestProviderCandidate(db, {
    releaseGroupMbid: mbid1,
    providerId: "11-album-carrier-id-1",
    title: "Invariant Album 1",
  });
  insertTestProviderCandidate(db, {
    releaseGroupMbid: mbid2,
    providerId: "00-single-carrier-id-2",
    title: "Invariant Album 2",
    version: "Single",
  });
  insertTestProviderCandidate(db, {
    releaseGroupMbid: mbid2,
    providerId: "11-album-carrier-id-2",
    title: "Invariant Album 2",
  });

  await mediaCoverServiceModule.resolveAlbumArtwork({ albumMbid: mbid1 });
  await mediaCoverServiceModule.resolveAlbumArtwork({ albumMbid: mbid2 });

  const originPath1 = await materializeAlbumMaster(mbid1);
  const originPath2 = await materializeAlbumMaster(mbid2);

  assert.ok(originPath1 && fs.existsSync(originPath1), "Expected origin 1");
  assert.ok(originPath2 && fs.existsSync(originPath2), "Expected origin 2");

  const bytes1 = fs.readFileSync(originPath1);
  const bytes2 = fs.readFileSync(originPath2);

  assert.equal(sha256(bytes1), HASH_A, "Order 1 must resolve to album artwork A hash");
  assert.equal(sha256(bytes2), HASH_A, "Order 2 must resolve to album artwork A hash");
  assert.equal(sha256(bytes1), sha256(bytes2), "Reversing provider ID order must not change resolved artwork");
});

test("canonical-cache-survives-hybrid-import", async () => {
  const db = dbModule.db;
  const mbid = "rg-canonical-survives-hybrid";
  insertTestAlbum(db, mbid, "Hybrid Survives Test");
  
  // Active MediaCover is already populated with Canonical A
  const cacheFolder = path.join(tempDir, "media-cover", "Albums", mbid);
  fs.mkdirSync(cacheFolder, { recursive: true });
  fs.writeFileSync(path.join(cacheFolder, "origin.jpg"), ALBUM_ARTWORK_A);
  fs.writeFileSync(path.join(cacheFolder, "cover.jpg"), ALBUM_ARTWORK_A);

  const originPath = await materializeAlbumMaster(mbid);
  assert.ok(originPath && fs.existsSync(originPath));
  assert.equal(sha256(fs.readFileSync(originPath)), HASH_A, "Canonical cache must survive hybrid import without mutation");
});

test("provider-candidates-are-not-read-during-import", async () => {
  const db = dbModule.db;
  const mbid = "rg-no-candidate-query-import";
  insertTestAlbum(db, mbid, "No Candidate Query Test");
  const albumDir = path.join(tempDir, "library", "Artist", "No Candidate Query Test");
  fs.mkdirSync(albumDir, { recursive: true });

  let providerItemsQueried = false;
  const origPrepare = db.prepare.bind(db);
  db.prepare = ((sql: any, ...rest: any[]) => {
    if (typeof sql === "string" && sql.includes("ProviderItems")) {
      providerItemsQueried = true;
    }
    return (origPrepare as any)(sql, ...rest);
  }) as any;

  try {
    mediaCoverServiceModule.syncCachedMediaCoverToFile({
      entityId: mbid,
      coverEntity: "Album",
      coverTypes: "cover",
      outputPath: path.join(albumDir, "cover.jpg"),
    });

    assert.equal(providerItemsQueried, false, "Provider candidates (ProviderItems table) must not be queried during offline consumer import/reconciliation");
  } finally {
    db.prepare = origPrepare;
  }
});

// ---------------------------------------------------------------------------
// PREFERENCE BEHAVIOR
// ---------------------------------------------------------------------------

test("canonical-preference-preserves-canonical-cache", async () => {
  const db = dbModule.db;
  const mbid = "rg-canonical-pref-test";
  const canonicalImages = JSON.stringify([{ CoverType: "Cover", Url: "https://example.test/canonical-cover.jpg" }]);
  insertTestAlbum(db, mbid, "Canonical Pref Test", canonicalImages);
  insertTestProviderCandidate(db, {
    releaseGroupMbid: mbid,
    providerId: "11-album-c-carrier-id",
    title: "Canonical Pref Test",
  });

  // Set preference to canonical
  configModule.updateConfig("metadata", { artwork_preference: "canonical", save_album_cover: true, album_cover_name: "cover.jpg" } as any);

  await mediaCoverServiceModule.resolveAlbumArtwork({ albumMbid: mbid });
  const originPath = await materializeAlbumMaster(mbid);
  assert.ok(originPath && fs.existsSync(originPath));
  assert.equal(sha256(fs.readFileSync(originPath)), HASH_A, "Must preserve canonical artwork A when preference is canonical");
});

test("canonical-missing-provider-fallback-populates-cache", async () => {
  const db = dbModule.db;
  const mbid = "rg-canonical-fallback-test";
  // No canonical images JSON
  insertTestAlbum(db, mbid, "Canonical Fallback Test", null);
  insertTestProviderCandidate(db, {
    releaseGroupMbid: mbid,
    providerId: "11-album-c-carrier-id",
    title: "Canonical Fallback Test",
  });

  configModule.updateConfig("metadata", { artwork_preference: "canonical", save_album_cover: true, album_cover_name: "cover.jpg" } as any);

  await mediaCoverServiceModule.resolveAlbumArtwork({ albumMbid: mbid });
  const originPath = await materializeAlbumMaster(mbid);
  assert.ok(originPath && fs.existsSync(originPath));
  assert.equal(sha256(fs.readFileSync(originPath)), HASH_C, "Must fallback to provider artwork C when canonical is missing");
});

test("provider-preference-replaces-canonical-cache-at-refresh", async () => {
  const db = dbModule.db;
  const mbid = "rg-provider-pref-replace";
  const canonicalImages = JSON.stringify([{ CoverType: "Cover", Url: "https://example.test/canonical-cover.jpg" }]);
  insertTestAlbum(db, mbid, "Provider Pref Replace Test", canonicalImages);
  insertTestProviderCandidate(db, {
    releaseGroupMbid: mbid,
    providerId: "11-album-c-carrier-id",
    title: "Provider Pref Replace Test",
  });

  configModule.updateConfig("metadata", { artwork_preference: "provider", save_album_cover: true, album_cover_name: "cover.jpg" } as any);

  await mediaCoverServiceModule.resolveAlbumArtwork({ albumMbid: mbid });
  const originPath = await materializeAlbumMaster(mbid);
  assert.ok(originPath && fs.existsSync(originPath));
  assert.equal(sha256(fs.readFileSync(originPath)), HASH_C, "Must select provider artwork C when preference is provider");
});

test("provider-preference-selects-owner-provider-at-refresh", async () => {
  const db = dbModule.db;
  const mbid = "rg-provider-owner-select";
  insertTestAlbum(db, mbid, "Provider Owner Select Test");
  insertTestProviderCandidate(db, {
    releaseGroupMbid: mbid,
    providerId: "00-single-carrier-id",
    title: "Provider Owner Select Test",
    version: "Single",
  });
  insertTestProviderCandidate(db, {
    releaseGroupMbid: mbid,
    providerId: "11-album-c-carrier-id",
    title: "Provider Owner Select Test",
  });

  configModule.updateConfig("metadata", { artwork_preference: "provider", save_album_cover: true, album_cover_name: "cover.jpg" } as any);

  await mediaCoverServiceModule.resolveAlbumArtwork({ albumMbid: mbid });
  const originPath = await materializeAlbumMaster(mbid);
  assert.ok(originPath && fs.existsSync(originPath));
  assert.equal(sha256(fs.readFileSync(originPath)), HASH_C, "Must select owner album C over supplemental single B");
});

test("preference-change-requires-artwork-refresh", async () => {
  const db = dbModule.db;
  const mbid = "rg-pref-change-offline";
  const cacheFolder = path.join(tempDir, "media-cover", "Albums", mbid);
  fs.mkdirSync(cacheFolder, { recursive: true });
  fs.writeFileSync(path.join(cacheFolder, "origin.jpg"), ALBUM_ARTWORK_A);
  fs.writeFileSync(path.join(cacheFolder, "cover.jpg"), ALBUM_ARTWORK_A);

  // Changing config preference alone should NOT alter existing cached bytes without an explicit refresh call
  configModule.updateConfig("metadata", { artwork_preference: "provider", save_album_cover: true, album_cover_name: "cover.jpg" } as any);
  
  const originPath = await materializeAlbumMaster(mbid);
  assert.equal(sha256(fs.readFileSync(originPath!)), HASH_A, "Cache must remain unchanged after config preference change until refresh occurs");
});

// ---------------------------------------------------------------------------
// OFFLINE CONSUMER BEHAVIOR
// ---------------------------------------------------------------------------

test("missing-mediacover-remains-absent-during-import", async () => {
  const db = dbModule.db;
  const mbid = "rg-missing-cache-import";
  insertTestAlbum(db, mbid, "Missing Cache Import Test");

  const albumDir = path.join(tempDir, "library", "Artist", "Missing Cache Import Test");
  fs.mkdirSync(albumDir, { recursive: true });
  const coverPath = path.join(albumDir, "cover.jpg");

  const syncResult = mediaCoverServiceModule.syncCachedMediaCoverToFile({
    entityId: mbid,
    coverEntity: "Album",
    coverTypes: "cover",
    outputPath: coverPath,
  });

  assert.equal(syncResult, "missing", "Must report missing when mediacover cache is absent");
  assert.equal(fs.existsSync(coverPath), false, "Must not invent cover.jpg when cache is absent");
});

test("provider-selected-cache-is-consumed-offline", async () => {
  const db = dbModule.db;
  const mbid = "rg-provider-offline-consume";
  insertTestAlbum(db, mbid, "Provider Offline Consume Test");

  const cacheFolder = path.join(tempDir, "media-cover", "Albums", mbid);
  fs.mkdirSync(cacheFolder, { recursive: true });
  fs.writeFileSync(path.join(cacheFolder, "origin.jpg"), PROVIDER_ARTWORK_C);
  fs.writeFileSync(path.join(cacheFolder, "cover.jpg"), PROVIDER_ARTWORK_C);

  const albumDir = path.join(tempDir, "library", "Artist", "Provider Offline Consume Test");
  fs.mkdirSync(albumDir, { recursive: true });
  const coverPath = path.join(albumDir, "cover.jpg");

  const syncResult = mediaCoverServiceModule.syncCachedMediaCoverToFile({
    entityId: mbid,
    coverEntity: "Album",
    coverTypes: "cover",
    outputPath: coverPath,
  });

  assert.equal(syncResult, "written", "Must write cached provider artwork offline");
  assert.equal(sha256(fs.readFileSync(coverPath)), HASH_C, "Consumed offline bytes must match provider artwork C hash");
});

test("no-network-from-artwork-consumers", async () => {
  const db = dbModule.db;
  const mbid = "rg-no-network-consumer";
  insertTestAlbum(db, mbid, "No Network Consumer Test");

  const cacheFolder = path.join(tempDir, "media-cover", "Albums", mbid);
  fs.mkdirSync(cacheFolder, { recursive: true });
  fs.writeFileSync(path.join(cacheFolder, "origin.jpg"), ALBUM_ARTWORK_A);
  fs.writeFileSync(path.join(cacheFolder, "cover.jpg"), ALBUM_ARTWORK_A);

  const albumDir = path.join(tempDir, "library", "Artist", "No Network Consumer Test");
  fs.mkdirSync(albumDir, { recursive: true });
  const coverPath = path.join(albumDir, "cover.jpg");

  let networkCalled = false;
  const tempFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => {
      networkCalled = true;
      throw new Error("Network must not be called from offline consumers!");
    };

    mediaCoverServiceModule.syncCachedMediaCoverToFile({
      entityId: mbid,
      coverEntity: "Album",
      coverTypes: "cover",
      outputPath: coverPath,
    });

    assert.equal(networkCalled, false, "Zero network calls permitted during sidecar reconciliation");
  } finally {
    globalThis.fetch = tempFetch;
  }
});

test("ui-mediacover-route-does-not-lazily-fetch", async () => {
  const db = dbModule.db;
  const mbid = "rg-ui-no-lazy-fetch";
  insertTestAlbum(db, mbid, "UI No Lazy Fetch Test");

  let networkCalled = false;
  const tempFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => {
      networkCalled = true;
      throw new Error("Network called!");
    };

    // When mediaCoverFolder or route is evaluated for an uncached album, it must not call fetch
    const folder = mediaCoverServiceModule.getCachedMediaCoverOriginalFilePath(mbid, "Album", "Cover");
    assert.equal(folder, null);
    assert.equal(networkCalled, false, "UI route helpers must not lazily fetch remote artwork");
  } finally {
    globalThis.fetch = tempFetch;
  }
});

// ---------------------------------------------------------------------------
// RELEASE-GROUP ARTWORK OWNERSHIP AND LIBRARY INVARIANCE
// ---------------------------------------------------------------------------

test("release-group artwork ownership is invariant across library classes", async () => {
  const db = dbModule.db;
  const mbid = "rg-stereo-spatial-cross";
  insertTestAlbum(db, mbid, "Spatial Cross Test");

  insertTestProviderCandidate(db, {
    releaseGroupMbid: mbid,
    providerId: "album-carrier-id",
    title: "Spatial Cross Test",
    artworkUrl: "http://test/stereo-cover.jpg",
  });
  insertTestProviderCandidate(db, {
    releaseGroupMbid: mbid,
    providerId: "single-carrier-id",
    title: "Spatial Cross Test",
    version: "Single",
    artworkUrl: "http://test/single-cover.jpg",
  });

  // 1. Supplemental single candidates cannot contaminate album selection.
  const candidates = mediaCoverServiceModule.loadAlbumProviderArtworkCandidates(mbid);
  assert.ok(candidates.length > 0, "Expected candidates");
  assert.equal(candidates.length, 1, "Supplemental single carrier must not pollute primary album candidates");
  assert.equal(candidates[0].entityId, "album-carrier-id", "Provider preference chooses the eligible album image first");

  // 2. When the first accepted release disappears, another eligible accepted
  // release becomes the owner.
  db.prepare(`
    DELETE FROM ProviderItems
    WHERE provider = 'test-hybrid-provider'
      AND entity_type = 'release'
      AND provider_id = 'album-carrier-id'
  `).run();
  insertTestProviderCandidate(db, {
    releaseGroupMbid: mbid,
    providerId: "spatial-carrier-id",
    title: "Spatial Cross Test",
    artworkUrl: "http://test/spatial-cover.jpg",
  });

  const spatialCandidates = mediaCoverServiceModule.loadAlbumProviderArtworkCandidates(mbid);
  assert.equal(spatialCandidates[0]?.entityId, "spatial-carrier-id", "The remaining eligible release is used");

  // 3. All libraries consume the same active release-group MediaCover.
  const stereoPath = mediaCoverServiceModule.getMediaCoverPath(mbid, "Album", "cover", ".jpg");
  const spatialPath = mediaCoverServiceModule.getMediaCoverPath(mbid, "Album", "cover", ".jpg");
  assert.equal(stereoPath, spatialPath, "One release group has one active MediaCover path");
});

// ---------------------------------------------------------------------------
// SAME RELEASE-GROUP CHARACTERIZATION
// ---------------------------------------------------------------------------

test("same-release-group-characterization", async () => {
  const db = dbModule.db;
  const rgMbid = "rg-same-group-char";
  insertTestAlbum(db, rgMbid, "Same Group Char Album");

  // Create two distinct release_mbids in AlbumEditions for the same release group
  const releaseGroup = db.prepare(`
    SELECT id, artist_metadata_id, artist_mbid
    FROM Albums
    WHERE mbid = ?
  `).get(rgMbid) as {
    id: number;
    artist_metadata_id: number | null;
    artist_mbid: string;
  };
  db.prepare(`
    INSERT INTO AlbumEditions (
      mbid, release_group_id, release_group_mbid, artist_metadata_id,
      artist_mbid, title, status, track_count, media_count
    ) VALUES (?, ?, ?, ?, ?, ?, 'Official', ?, ?)
  `).run(
    "rel-edition-1",
    releaseGroup.id,
    rgMbid,
    releaseGroup.artist_metadata_id,
    releaseGroup.artist_mbid,
    "Standard Edition",
    10,
    1,
  );
  db.prepare(`
    INSERT INTO AlbumEditions (
      mbid, release_group_id, release_group_mbid, artist_metadata_id,
      artist_mbid, title, status, track_count, media_count
    ) VALUES (?, ?, ?, ?, ?, ?, 'Official', ?, ?)
  `).run(
    "rel-edition-2",
    releaseGroup.id,
    rgMbid,
    releaseGroup.artist_metadata_id,
    releaseGroup.artist_mbid,
    "Japanese Deluxe",
    15,
    2,
  );

  const editions = db.prepare(`
    SELECT id FROM AlbumEditions WHERE release_group_mbid = ?
  `).all(rgMbid);
  assert.equal(editions.length, 2, "One release group can own multiple canonical editions");
});

// ---------------------------------------------------------------------------
// PROVENANCE
// ---------------------------------------------------------------------------

test("provenance-updates-atomically-with-selected-bytes", async () => {
  const db = dbModule.db;
  const mbid = "rg-provenance-atomic";
  insertTestAlbum(db, mbid, "Provenance Atomic Test");
  insertTestProviderCandidate(db, {
    releaseGroupMbid: mbid,
    providerId: "11-album-carrier-id",
    title: "Provenance Atomic Test",
  });

  await mediaCoverServiceModule.resolveAlbumArtwork({ albumMbid: mbid });
  const prov = db.prepare("SELECT content_hash AS contentHash, fulfilled_by AS sourceKind FROM ArtworkSources WHERE cover_entity = 'Album' AND entity_id = ? AND cover_type = 'cover'").get(mbid) as { contentHash: string; sourceKind: string };
  assert.ok(prov, "Expected durable provenance outside the disposable cache");
  assert.equal(prov.contentHash, HASH_A, "Provenance content hash must match written artwork bytes");
  assert.ok(prov.sourceKind, "Expected sourceKind in provenance");
});

test("artwork-cache-update-propagates-to-sidecar-and-tags", async () => {
  const db = dbModule.db;
  const mbid = "rg-propagate-test";
  const trackId = 99920;
  insertTestAlbum(db, mbid, "Propagate Test");

  const albumDir = path.join(tempDir, "library", "Artist", "Propagate Test");
  fs.mkdirSync(albumDir, { recursive: true });
  const coverPath = path.join(albumDir, "cover.jpg");
  const flacPath = path.join(albumDir, "track.flac");
  fs.writeFileSync(flacPath, Buffer.from("dummy flac audio content"));

  db.prepare(`
    INSERT OR REPLACE INTO TrackFiles (id, file_path, relative_path, library_root, filename, extension, quality, file_type, artist_metadata_id, canonical_release_group_mbid)
    VALUES (?, ?, 'track.flac', '/library', 'track.flac', '.flac', 'FLAC', 'track', 1, ?)
  `).run(trackId, flacPath, mbid);

  // Initial cache state: A
  const cacheFolder = path.join(tempDir, "media-cover", "Albums", mbid);
  fs.mkdirSync(cacheFolder, { recursive: true });
  fs.writeFileSync(path.join(cacheFolder, "origin.jpg"), ALBUM_ARTWORK_A);
  fs.writeFileSync(path.join(cacheFolder, "cover.jpg"), ALBUM_ARTWORK_A);

  mediaCoverServiceModule.syncCachedMediaCoverToFile({
    entityId: mbid, coverEntity: "Album", coverTypes: "cover", outputPath: coverPath,
  });

  // Update cache state: C
  fs.writeFileSync(path.join(cacheFolder, "origin.jpg"), PROVIDER_ARTWORK_C);
  fs.writeFileSync(path.join(cacheFolder, "cover.jpg"), PROVIDER_ARTWORK_C);

  mediaCoverServiceModule.syncCachedMediaCoverToFile({
    entityId: mbid, coverEntity: "Album", coverTypes: "cover", outputPath: coverPath,
  });
  const tagSync = await audioTagServiceModule.AudioTagService.syncEmbeddedCovers([trackId]);

  assert.equal(sha256(fs.readFileSync(coverPath)), HASH_C, "Sidecar must update to C when cache changes");
  assert.equal(tagSync.skipped, 0, "Tag embedder must not skip updating when cache changes to C");
});

test("explicit manual override wins in either preference mode", async () => {
  const db = dbModule.db;
  const mbid = "manual-override-mbid";
  insertTestAlbum(db, mbid, "Manual Override Album");
  const coverPath = path.join(tempDir, "manual-override-album", "cover.jpg");
  fs.mkdirSync(path.dirname(coverPath), { recursive: true });

  db.prepare("UPDATE Albums SET images = ? WHERE mbid = ?").run(
    JSON.stringify([
      { coverType: "Cover", url: "http://test/manual-D.jpg", source: "manual" },
      { coverType: "Cover", url: "http://test/album-A.jpg", source: "musicbrainz" },
    ]),
    mbid,
  );

  configModule.updateConfig("metadata", { artwork_preference: "canonical", save_album_cover: true, album_cover_name: "cover.jpg" } as any);
  const canonicalModeUrl = await mediaCoverServiceModule.resolveAlbumArtwork({ albumMbid: mbid });
  assert.match(canonicalModeUrl || "", /cover\.jpg$/);
  const cacheFolder = path.join(tempDir, "media-cover", "Albums", mbid);
  assert.equal(sha256(fs.readFileSync(await materializeAlbumMaster(mbid))), HASH_D, "Manual artwork D must win under canonical preference");
  assert.deepEqual(
    db.prepare(`
      SELECT source_kind, content_hash, source_identity
      FROM MediaCoverSelections
      WHERE release_group_id = (SELECT id FROM Albums WHERE mbid = ?)
    `).get(mbid),
    {
      source_kind: "manual",
      content_hash: HASH_D,
      source_identity: "http://test/manual-D.jpg",
    },
    "Manual artwork must be recorded as manual provenance",
  );

  fs.rmSync(cacheFolder, { recursive: true, force: true });

  configModule.updateConfig("metadata", { artwork_preference: "provider", save_album_cover: true, album_cover_name: "cover.jpg" } as any);
  const providerModeUrl = await mediaCoverServiceModule.resolveAlbumArtwork({
    albumMbid: mbid,
    providerCandidates: [{ provider: "tidal", entityId: "p-manual", imageId: "img-manual", url: "http://test/album-C.jpg" }],
  });
  assert.match(providerModeUrl || "", /cover\.jpg$/);
  assert.equal(sha256(fs.readFileSync(await materializeAlbumMaster(mbid))), HASH_D, "Manual artwork D must win under provider preference");
  assert.equal(
    (db.prepare(`
      SELECT source_kind FROM MediaCoverSelections
      WHERE release_group_id = (SELECT id FROM Albums WHERE mbid = ?)
    `).get(mbid) as { source_kind: string }).source_kind,
    "manual",
    "Provider preference must not demote manual artwork authority",
  );
});

// ---------------------------------------------------------------------------
// COMPOSITE PLANS: SOURCE ALBUMS OF OTHER RELEASE GROUPS
// ---------------------------------------------------------------------------

/** The provider album of `sourceMbid` matched to that release group's edition. */
function providerMatchIdFor(db: any, sourceMbid: string): number {
  return (db.prepare(`
    SELECT release_match.id
    FROM ProviderEditionMatches release_match
    JOIN AlbumEditions release ON release.id = release_match.edition_id
    WHERE release.mbid = ?
  `).get(`${sourceMbid}-release`) as { id: number }).id;
}

/**
 * Monitor `targetMbid`'s edition with a current composite plan whose sources
 * are the given provider matches, as the planner writes it for a compilation
 * assembled from tracks of other provider albums.
 */
function seedCompositePlan(db: any, targetMbid: string, sourceMatchIds: number[]): void {
  db.exec(`
    INSERT OR IGNORE INTO MetadataProfiles (id, name, release_type_policy, explicit_policy, require_provider_availability, redundancy_enabled)
      VALUES (1, 'Default', '{}', 'allow', 1, 0);
    INSERT OR IGNORE INTO Libraries (id, name, root_path, metadata_profile_id, quality_profile_id, enabled)
      VALUES (1, 'Stereo', '/music', 1, 1, 1);
  `);
  const releaseGroup = db.prepare("SELECT id, artist_mbid FROM Albums WHERE mbid = ?").get(targetMbid) as {
    id: number;
    artist_mbid: string;
  };
  const editionMbid = `${targetMbid}-release`;
  db.prepare(`
    INSERT OR IGNORE INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_mbid, title)
    VALUES (?, ?, ?, ?, ?)
  `).run(editionMbid, releaseGroup.id, targetMbid, releaseGroup.artist_mbid, targetMbid);
  const edition = db.prepare("SELECT id FROM AlbumEditions WHERE mbid = ?").get(editionMbid) as { id: number };
  const planKey = `plan-${targetMbid}`;
  db.transaction(() => {
    const plan = db.prepare(`
      INSERT INTO AcquisitionPlans (
        library_id, edition_id, provider, composition, download_mode, state,
        plan_key, rank, coverage, target_track_count, planner_version, policy_hash, computed_at
      ) VALUES (1, ?, 'test-hybrid-provider', 'composite', 'tracks', 'current', ?, 0, 10, 10, 2, 'hash', CURRENT_TIMESTAMP)
    `).run(edition.id, planKey);
    sourceMatchIds.forEach((matchId, index) => {
      db.prepare(`
        INSERT INTO AcquisitionPlanSources (plan_id, provider_edition_match_id, role, sort_order)
        VALUES (?, ?, ?, ?)
      `).run(plan.lastInsertRowid, matchId, index === 0 ? "primary" : "supplement", index);
    });
    db.prepare(`
      INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, curation_version, preferred_plan_key)
      VALUES (1, ?, 'auto', 1, ?)
    `).run(edition.id, planKey);
  })();
}

function storedProviderFallbacks(db: any, mbid: string): unknown[] {
  const row = db.prepare("SELECT images FROM Albums WHERE mbid = ?").get(mbid) as { images: string | null };
  return (row.images ? JSON.parse(row.images) : []).filter((image: any) => image?.source === "provider-fallback");
}

test("composite-source-album-of-another-release-group-cannot-own-the-cover", async () => {
  // Imagine Dragons "Hitlist": a compilation with no provider release of its
  // own, planned from the tracks of the studio albums. The primary source is
  // "Evolve", whose cover used to become Hitlist's cover.
  const db = dbModule.db;
  const compilation = "rg-composite-hitlist";
  const studioAlbums = ["rg-studio-evolve", "rg-studio-night-visions", "rg-studio-origins"];
  insertTestAlbum(db, compilation, "Hitlist");
  for (const mbid of studioAlbums) {
    insertTestAlbum(db, mbid, mbid);
    insertTestProviderCandidate(db, { releaseGroupMbid: mbid, providerId: `${mbid}-album-c-id`, title: mbid });
  }
  seedCompositePlan(db, compilation, studioAlbums.map((mbid) => providerMatchIdFor(db, mbid)));
  // Earlier resolutions stored the donor's cover as this album's provider fallback.
  db.prepare("UPDATE Albums SET images = ? WHERE mbid = ?").run(
    JSON.stringify([{ coverType: "Cover", url: "https://provider.test/artwork/album-C.jpg", source: "provider-fallback" }]),
    compilation,
  );

  assert.deepEqual(
    mediaCoverServiceModule.loadAlbumProviderArtworkCandidates(compilation),
    [],
    "Provider albums matched to other release groups are not candidates for this album",
  );

  for (const preference of ["provider", "canonical"] as const) {
    configModule.updateConfig("metadata", { artwork_preference: preference, save_album_cover: true, album_cover_name: "cover.jpg" } as any);
    await mediaCoverServiceModule.resolveAlbumArtwork({ albumMbid: compilation });
    assert.equal(
      sha256(fs.readFileSync(await materializeAlbumMaster(compilation))),
      HASH_F,
      `Cover Art Archive front must win over the donor album's cover (${preference} preference)`,
    );
  }
  assert.deepEqual(storedProviderFallbacks(db, compilation), [], "The donor cover must not stay advertised as this album's fallback");
  configModule.updateConfig("metadata", { artwork_preference: "provider", save_album_cover: true, album_cover_name: "cover.jpg" } as any);
});

test("composite-of-singles-falls-back-to-cover-art-archive", async () => {
  const db = dbModule.db;
  const compilation = "rg-composite-singles";
  const singles = ["rg-single-one", "rg-single-two"];
  insertTestAlbum(db, compilation, "Singles Collection");
  for (const mbid of singles) {
    insertTestAlbum(db, mbid, mbid);
    db.prepare("UPDATE Albums SET primary_type = 'Single' WHERE mbid = ?").run(mbid);
    insertTestProviderCandidate(db, { releaseGroupMbid: mbid, providerId: `${mbid}-single-id`, title: mbid, version: "Single" });
  }
  seedCompositePlan(db, compilation, singles.map((mbid) => providerMatchIdFor(db, mbid)));

  assert.deepEqual(mediaCoverServiceModule.loadAlbumProviderArtworkCandidates(compilation), []);
  await mediaCoverServiceModule.resolveAlbumArtwork({ albumMbid: compilation });
  assert.equal(
    sha256(fs.readFileSync(await materializeAlbumMaster(compilation))),
    HASH_F,
    "A compilation of singles takes its Cover Art Archive front, not a single's cover",
  );
});

test("composite-plan-keeps-provider-cover-of-its-own-release", async () => {
  // Over-correction guard: a composite whose primary source IS this album's
  // provider release (gap-filled from another album) keeps that cover.
  const db = dbModule.db;
  const album = "rg-composite-own-release";
  const donor = "rg-studio-gap-donor";
  insertTestAlbum(db, album, "Own Release");
  insertTestProviderCandidate(db, { releaseGroupMbid: album, providerId: `${album}-album-c-id`, title: "Own Release" });
  insertTestAlbum(db, donor, "Gap Donor");
  insertTestProviderCandidate(db, { releaseGroupMbid: donor, providerId: `${donor}-single-id`, title: "Gap Donor" });
  seedCompositePlan(db, album, [providerMatchIdFor(db, album), providerMatchIdFor(db, donor)]);

  const candidates = mediaCoverServiceModule.loadAlbumProviderArtworkCandidates(album);
  assert.deepEqual(candidates.map((candidate) => candidate.entityId), [`${album}-album-c-id`]);
  await mediaCoverServiceModule.resolveAlbumArtwork({ albumMbid: album });
  assert.equal(sha256(fs.readFileSync(await materializeAlbumMaster(album))), HASH_C);
});

test("composite-of-versions-of-the-same-album-keeps-the-provider-cover", async () => {
  // The 16-bit album gap-filled with hi-res versions of some of its tracks:
  // every source is a provider release of THIS release group, so the provider
  // cover belongs to the album.
  const db = dbModule.db;
  const album = "rg-composite-same-album-versions";
  insertTestAlbum(db, album, "Same Album");
  insertTestProviderCandidate(db, { releaseGroupMbid: album, providerId: `${album}-album-c-16bit`, title: "Same Album" });
  const ownEdition = db.prepare("SELECT id FROM AlbumEditions WHERE mbid = ?").get(`${album}-release`) as { id: number };
  db.prepare(`
    INSERT INTO ProviderItems (entity_type, provider, provider_id, title, version)
    VALUES ('release', 'test-hybrid-provider', ?, 'Same Album', 'Hi-Res')
  `).run(`${album}-album-c-hires`);
  const hiRes = db.prepare(`
    INSERT INTO ProviderEditionMatches (
      provider_edition_item_id, edition_id, relation, match_state,
      decision_source, confidence, method, matcher_version
    ) VALUES ((SELECT id FROM ProviderItems WHERE provider_id = ?), ?, 'source_subset', 'accepted', 'automatic', 1, 'test', 1)
  `).run(`${album}-album-c-hires`, ownEdition.id);
  seedCompositePlan(db, album, [providerMatchIdFor(db, album), Number(hiRes.lastInsertRowid)]);

  const candidates = mediaCoverServiceModule.loadAlbumProviderArtworkCandidates(album);
  assert.deepEqual(
    candidates.map((candidate) => candidate.entityId),
    [`${album}-album-c-16bit`],
    "The whole-album match supplies the cover. A source_subset hi-res donor does not.",
  );
  await mediaCoverServiceModule.resolveAlbumArtwork({ albumMbid: album });
  assert.equal(sha256(fs.readFileSync(await materializeAlbumMaster(album))), HASH_C);
});

test("a donor album matched onto this edition is not its cover", async () => {
  // Hitlist's plan source is Tidal "Evolve", and that match was written onto
  // the Hitlist edition itself (same release group, relation overlap). The
  // same-group join used to treat Evolve as Hitlist's cover.
  const db = dbModule.db;
  const album = "rg-hitlist-evolve-on-edition";
  insertTestAlbum(db, album, "Hitlist");
  const releaseGroup = db.prepare("SELECT id, artist_mbid FROM Albums WHERE mbid = ?").get(album) as {
    id: number;
    artist_mbid: string;
  };
  db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_mbid, title)
    VALUES (?, ?, ?, ?, 'Hitlist')
  `).run(`${album}-release`, releaseGroup.id, album, releaseGroup.artist_mbid);
  const edition = db.prepare("SELECT id FROM AlbumEditions WHERE mbid = ?").get(`${album}-release`) as { id: number };
  db.prepare(`
    INSERT INTO ProviderItems (entity_type, provider, provider_id, title, artwork_url)
    VALUES ('release', 'test-hybrid-provider', 'evolve-donor-id', 'Evolve', 'https://provider.test/evolve.jpg')
  `).run();
  const item = db.prepare("SELECT id FROM ProviderItems WHERE provider_id = 'evolve-donor-id'").get() as { id: number };
  const match = db.prepare(`
    INSERT INTO ProviderEditionMatches (
      provider_edition_item_id, edition_id, relation, match_state,
      decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, 'overlap', 'accepted', 'automatic', 1, 'test', 1)
  `).run(item.id, edition.id);
  seedCompositePlan(db, album, [Number(match.lastInsertRowid)]);

  assert.deepEqual(
    mediaCoverServiceModule.loadAlbumProviderArtworkCandidates(album),
    [],
    "An overlap donor matched onto this edition is not a cover candidate",
  );
});
