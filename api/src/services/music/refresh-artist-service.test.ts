import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-refresh-artist-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let refreshServiceModule: typeof import("./refresh-artist-service.js");
let refreshMatchModule: typeof import("./refresh-artist-match.js");
let providersModule: typeof import("../providers/index.js");

before(async () => {
  dbModule = await import("../../database.js");
  dbModule.initDatabase();
  refreshServiceModule = await import("./refresh-artist-service.js");
  refreshMatchModule = await import("./refresh-artist-match.js");
  providersModule = await import("../providers/index.js");
});

beforeEach(() => {
  dbModule.db.prepare("DELETE FROM ProviderItems").run();
  dbModule.db.prepare("DELETE FROM Tracks").run();
  dbModule.db.prepare("DELETE FROM Recordings").run();
  dbModule.db.prepare("DELETE FROM AlbumEditions").run();
  dbModule.db.prepare("DELETE FROM ArtistReleaseGroups").run();
  dbModule.db.prepare("DELETE FROM LibraryArtists").run();
  dbModule.db.prepare("DELETE FROM Albums").run();
  dbModule.db.prepare("DELETE FROM ArtistMetadata").run();
  dbModule.db.prepare("UPDATE Libraries SET enabled = CASE WHEN name = 'Stereo' THEN 1 ELSE 0 END").run();
});

after(() => {
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function seedCanonicalArtistForRefresh(options: {
  artistId: string;
  artistMbid: string;
  lastScanned: string;
}): { metadataId: number } {
  const row = dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name)
    VALUES (?, 'Refresh Failure Artist')
    RETURNING id
  `).get(options.artistMbid) as { id: number };
  const libraries = dbModule.db.prepare(`
    SELECT id FROM Libraries WHERE enabled = 1
  `).all() as Array<{ id: number }>;
  for (const library of libraries) {
    dbModule.db.prepare(`
      INSERT INTO LibraryArtists (
        library_id, artist_metadata_id, policy, credited_scope,
        library_origin, metadata_status, metadata_last_checked_at
      ) VALUES (?, ?, 'all', 'release_and_track_credit', 'test', 'verified', ?)
    `).run(library.id, row.id, options.lastScanned);
  }
  return { metadataId: row.id };
}

function artistLastScanned(metadataId: number): string | null {
  const row = dbModule.db.prepare(`
    SELECT MAX(metadata_last_checked_at) AS last_scanned
    FROM LibraryArtists
    WHERE artist_metadata_id = ?
  `).get(metadataId) as { last_scanned: string | null } | undefined;
  return row?.last_scanned ?? null;
}

function seedSoundCloudMixtapeCatalog() {
  const artistMbid = "7808accb-6395-4b25-858c-678bbb73896b";
  const releaseGroupMbid = "375227dd-11c1-4fec-afc0-f4c37a6de604";
  const releaseMbid = "b8f50118-3d3c-4826-a4b3-cf6228a97515";
  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run(artistMbid, "Bastille");
  const releaseGroup = dbModule.db.prepare(`
    INSERT INTO Albums (
      mbid, artist_mbid, title, primary_type, secondary_types, first_release_date
    ) VALUES (?, ?, ?, 'EP', ?, '2012-02-17')
    RETURNING id
  `).get(
    releaseGroupMbid,
    artistMbid,
    "Other People's Heartache",
    JSON.stringify(["Mixtape/Street"]),
  ) as { id: number };
  const edition = dbModule.db.prepare(`
    INSERT INTO AlbumEditions (
      mbid, release_group_id, release_group_mbid, artist_mbid, title,
      status, date, media_count, track_count
    ) VALUES (?, ?, ?, ?, ?, 'Official', '2012-02-17', 1, 2)
    RETURNING id
  `).get(
    releaseMbid,
    releaseGroup.id,
    releaseGroupMbid,
    artistMbid,
    "Other People's Heartache",
  ) as { id: number };
  const canonicalTracks = [
    { id: "sc-track-mbid-1", recording: "sc-recording-mbid-1", title: "Adagio for Strings", duration: 239 },
    { id: "sc-track-mbid-2", recording: "sc-recording-mbid-2", title: "Falling", duration: 225 },
  ];
  canonicalTracks.forEach((track, index) => {
    const recording = dbModule.db.prepare(`
      INSERT INTO Recordings (mbid, artist_mbid, title, length_ms)
      VALUES (?, ?, ?, ?)
      RETURNING id
    `).get(track.recording, artistMbid, track.title, track.duration * 1000) as { id: number };
    dbModule.db.prepare(`
      INSERT INTO Tracks (
        mbid, album_edition_id, recording_id, recording_mbid, release_mbid,
        title, length_ms, medium_position, position, number
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `).run(
      track.id,
      edition.id,
      recording.id,
      track.recording,
      releaseMbid,
      track.title,
      track.duration * 1000,
      index + 1,
      String(index + 1),
    );
  });
  return {
    artistMbid,
    releaseGroupMbid,
    releaseMbid,
    editionId: edition.id,
    canonicalTracks,
  };
}

function linkSoundCloudPlaylistOffer(options: {
  providerAlbumId: string;
  editionId: number;
  matchState?: "candidate" | "accepted";
}): number {
  const item = dbModule.db.prepare(`
    SELECT id
    FROM ProviderItems
    WHERE provider = 'soundcloud'
      AND entity_type = 'release'
      AND provider_id = ?
  `).get(options.providerAlbumId) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ProviderEditionMatches (
      provider_edition_item_id, edition_id, relation, match_state,
      decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, 'overlap', ?, 'automatic', 0.85, ?, 1)
  `).run(
    item.id,
    options.editionId,
    options.matchState ?? "accepted",
    "playlist-tracklist-coverage",
  );
  return item.id;
}

test("bulk provider tracklists are accepted only when the album is complete", () => {
  const complete = Array.from({ length: 24 }, (_, index) => ({ id: index + 1 }));
  const truncated = complete.slice(0, 20);

  assert.equal(refreshServiceModule.completeBulkTrackList(24, truncated), null);
  assert.equal(refreshServiceModule.completeBulkTrackList(24, undefined), null);
  assert.equal(refreshServiceModule.completeBulkTrackList(24, complete), complete);
});

test("artist metadata seeding queries the explicitly requested provider", async () => {
  const providerId = "provider-choice-test";
  let fetchedArtistId: string | null = null;
  providersModule.streamingProviderManager.registerStreamingProvider({
    id: providerId,
    name: "Provider Choice Test",
    capabilities: {
      catalogSearch: true,
      artistCatalog: true,
      followedArtists: false,
      audioPreviews: false,
      audioDownloads: false,
      lossyStereo: false,
      losslessStereo: false,
      hiResStereo: false,
      spatialAudio: false,
      lyrics: false,
      musicVideos: false,
      videoPreviews: false,
      videoDownloads: false,
      artwork: false,
      editorialMetadata: false,
      providerIds: true,
    },
    search: async () => ({ artists: [], albums: [], tracks: [], videos: [] }),
    getArtist: async (id) => {
      fetchedArtistId = String(id);
      return { providerId: String(id), name: "Bastille" };
    },
    getArtistAlbums: async () => [],
    getAlbum: async () => { throw new Error("not used"); },
    getAlbumTracks: async () => [],
    getTrack: async () => { throw new Error("not used"); },
    getAuthStatus: async () => ({
      connected: false,
      tokenExpired: false,
      refreshTokenExpired: false,
      hoursUntilExpiry: 0,
      canAccessShell: false,
      canAccessLocalLibrary: false,
      remoteCatalogAvailable: true,
      canAuthenticate: false,
    }),
  });

  const identityModule = await import("../metadata/provider-artist-identity-service.js");
  const originalResolve = identityModule.ProviderArtistIdentityService.resolve;
  const originalStore = identityModule.ProviderArtistIdentityService.store;
  const originalUpsert = refreshServiceModule.RefreshArtistService.upsertMusicBrainzArtist;
  (identityModule.ProviderArtistIdentityService as any).resolve = async (selectedProvider: string) => ({
    providerId: "42",
    provider: selectedProvider,
    mbid: "7808accb-6395-4b25-858c-678bbb73896b",
    status: "verified",
    confidence: 1,
    method: "test",
    evidence: {},
  });
  (identityModule.ProviderArtistIdentityService as any).store = () => undefined;
  (refreshServiceModule.RefreshArtistService as any).upsertMusicBrainzArtist = async () => "42";

  try {
    await refreshServiceModule.RefreshArtistService.refreshArtistMetadata("42", {
      provider: providerId,
      forceUpdate: true,
    });
  } finally {
    (identityModule.ProviderArtistIdentityService as any).resolve = originalResolve;
    (identityModule.ProviderArtistIdentityService as any).store = originalStore;
    (refreshServiceModule.RefreshArtistService as any).upsertMusicBrainzArtist = originalUpsert;
  }

  assert.equal(fetchedArtistId, "42");
});

test("required canonical sync failure rejects without stamping success or matching providers", async () => {
  const artistMbid = "11111111-1111-4111-8111-111111111111";
  const initialLastScanned = "2001-02-03 04:05:06";
  const { metadataId } = seedCanonicalArtistForRefresh({
    artistId: artistMbid,
    artistMbid,
    lastScanned: initialLastScanned,
  });

  const { servarrMetadata } = await import("../metadata/servarr-metadata.js");
  const service = refreshServiceModule.RefreshArtistService as any;
  const providerManager = providersModule.streamingProviderManager as any;
  const originalRefreshArtistMetadata = service.refreshArtistMetadata;
  const originalMatchArtistProviders = service.matchArtistProviders;
  const originalSyncArtist = servarrMetadata.syncArtist;
  const originalGetProviderPriority = providerManager.getProviderPriority;
  let providerMatchCalls = 0;

  service.refreshArtistMetadata = async () => undefined;
  service.matchArtistProviders = async () => {
    providerMatchCalls += 1;
  };
  servarrMetadata.syncArtist = async () => {
    throw new Error("required canonical artist sync failed");
  };
  providerManager.getProviderPriority = () => [];

  try {
    await assert.rejects(
      () => refreshServiceModule.RefreshArtistService.refreshArtist(artistMbid, { forceUpdate: true }),
      /required canonical artist sync failed/,
    );
  } finally {
    service.refreshArtistMetadata = originalRefreshArtistMetadata;
    service.matchArtistProviders = originalMatchArtistProviders;
    servarrMetadata.syncArtist = originalSyncArtist;
    providerManager.getProviderPriority = originalGetProviderPriority;
  }

  assert.equal(artistLastScanned(metadataId), initialLastScanned);
  assert.equal(providerMatchCalls, 0);
});

test("a refresh the user asks for also covers an artist refreshed a moment ago", async (t) => {
  const { CommandTrigger } = await import("../commands/command-trigger.js");
  const { ArtistPipelineService } = await import("./artist-pipeline-service.js");
  const { servarrMetadata } = await import("../metadata/servarr-metadata.js");
  const artistMbid = "55555555-5555-4555-8555-555555555555";
  seedCanonicalArtistForRefresh({ artistId: artistMbid, artistMbid, lastScanned: new Date().toISOString() });
  t.mock.method(refreshServiceModule.RefreshArtistService as any, "refreshArtistMetadata", async () => undefined);
  t.mock.method(servarrMetadata, "syncArtist", async () => {
    throw new Error("asked MusicBrainz");
  });
  const refresh = (trigger: number) => ArtistPipelineService.executePipeline({
    artistId: artistMbid,
    workflow: "metadata-refresh",
    trigger,
  });

  await refresh(CommandTrigger.Scheduled);
  await assert.rejects(refresh(CommandTrigger.Manual), /asked MusicBrainz/);
});

test("MusicBrainz being busy with the videos does not stop the refresh of the albums", async () => {
  const artistMbid = "44444444-4444-4444-8444-444444444444";
  seedCanonicalArtistForRefresh({ artistId: artistMbid, artistMbid, lastScanned: "2001-02-03 04:05:06" });
  dbModule.db.prepare("UPDATE Libraries SET enabled = 1 WHERE name = 'Video'").run();
  const { servarrMetadata } = await import("../metadata/servarr-metadata.js");
  const originalSyncArtist = servarrMetadata.syncArtist;
  const originalFetch = globalThis.fetch;
  const originalPython = process.env.YTMUSICAPI_PYTHON_BIN;
  process.env.YTMUSICAPI_PYTHON_BIN = "/nonexistent-python";
  servarrMetadata.syncArtist = (async () => undefined) as any;
  let asked = 0;
  globalThis.fetch = (async () => {
    asked += 1;
    return new Response("no", { status: 500 });
  }) as typeof globalThis.fetch;
  try {
    assert.deepEqual(
      await (refreshServiceModule.RefreshArtistService as any).syncArtistMusicBrainzCatalog(artistMbid),
      { artistMbid },
    );
    assert.equal(asked, 1);
  } finally {
    servarrMetadata.syncArtist = originalSyncArtist;
    globalThis.fetch = originalFetch;
    if (originalPython === undefined) delete process.env.YTMUSICAPI_PYTHON_BIN;
    else process.env.YTMUSICAPI_PYTHON_BIN = originalPython;
  }
});

test("required scoped release hydration failure rejects before provider matching and preserves watermark", async () => {
  const artistMbid = "22222222-2222-4222-8222-222222222222";
  const releaseGroupMbid = "33333333-3333-4333-8333-333333333333";
  const initialLastScanned = "2002-03-04 05:06:07";
  const { metadataId } = seedCanonicalArtistForRefresh({
    artistId: artistMbid,
    artistMbid,
    lastScanned: initialLastScanned,
  });
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title)
    VALUES (?, ?, 'Release Hydration Failure Album')
  `).run(releaseGroupMbid, artistMbid);

  const { servarrMetadata } = await import("../metadata/servarr-metadata.js");
  const service = refreshServiceModule.RefreshArtistService as any;
  const providerManager = providersModule.streamingProviderManager as any;
  const originalRefreshArtistMetadata = service.refreshArtistMetadata;
  const originalSyncArtistMusicBrainzCatalog = service.syncArtistMusicBrainzCatalog;
  const originalMatchArtistProviders = service.matchArtistProviders;
  const originalSyncArtistReleaseGroups = servarrMetadata.syncArtistReleaseGroups;
  const originalGetProviderPriority = providerManager.getProviderPriority;
  let providerMatchCalls = 0;

  service.refreshArtistMetadata = async () => undefined;
  service.syncArtistMusicBrainzCatalog = async () => ({
    artistMbid,
  });
  service.matchArtistProviders = async () => {
    providerMatchCalls += 1;
  };
  servarrMetadata.syncArtistReleaseGroups = async () => {
    throw new Error("required scoped release hydration failed");
  };
  providerManager.getProviderPriority = () => [];

  try {
    await assert.rejects(
      () => refreshServiceModule.RefreshArtistService.refreshArtist(artistMbid, { forceUpdate: true }),
      /required scoped release hydration failed/,
    );
  } finally {
    service.refreshArtistMetadata = originalRefreshArtistMetadata;
    service.syncArtistMusicBrainzCatalog = originalSyncArtistMusicBrainzCatalog;
    service.matchArtistProviders = originalMatchArtistProviders;
    servarrMetadata.syncArtistReleaseGroups = originalSyncArtistReleaseGroups;
    providerManager.getProviderPriority = originalGetProviderPriority;
  }

  assert.equal(artistLastScanned(metadataId), initialLastScanned);
  assert.equal(providerMatchCalls, 0);
});

test("unmatched provider offers persist native facts without claiming canonical ownership", async () => {
  const artistMbid = "artist-mbid-bastille";
  const album = {
    provider_id: "314738795",
    title: "Happier",
    artist_name: "Marshmello & Bastille",
    quality: "LOSSLESS",
  };

  await (refreshServiceModule.RefreshArtistService as any).storeProviderAlbumOffers(
    "tidal",
    artistMbid,
    [album],
    new Map(),
  );

  const row = dbModule.db.prepare(`
    SELECT id, title, availability
    FROM ProviderItems
    WHERE provider = 'tidal' AND entity_type = 'release' AND provider_id = ?
  `).get(album.provider_id) as {
    id: number;
    title: string;
    availability: string;
  };
  const directMatchCount = dbModule.db.prepare(`
    SELECT COUNT(*) AS count
    FROM ProviderEditionMatches
    WHERE provider_edition_item_id = ?
  `).get(row.id) as { count: number };

  assert.deepEqual(
    { title: row.title, availability: row.availability },
    { title: "Happier", availability: "available" },
  );
  assert.equal(directMatchCount.count, 0);
});

test("hybrid candidates do not publish canonical ownership without a typed edition edge", async () => {
  const artistMbid = "artist-mbid-bastille";
  const album = {
    provider_id: "candidate-album-1",
    title: "Partial provider edition",
    artist_name: "Bastille",
    quality: "LOSSLESS",
  };

  await (refreshServiceModule.RefreshArtistService as any).storeProviderAlbumOffers(
    "tidal",
    artistMbid,
    [album],
    new Map([[album.provider_id, {
      providerId: album.provider_id,
      status: "candidate",
      confidence: 0.24,
      method: "musicbrainz-recording-isrc",
      releaseMbid: "release-mbid-candidate",
      releaseGroup: {
        mbid: "release-group-mbid-candidate",
        title: "Canonical album",
      },
      evidence: { isrcOverlap: 1 },
    }]]),
  );

  const offer = dbModule.db.prepare(`
    SELECT id, title, availability
    FROM ProviderItems
    WHERE provider = 'tidal' AND entity_type = 'release' AND provider_id = ?
  `).get(album.provider_id) as { id: number; title: string; availability: string };
  const directMatchCount = dbModule.db.prepare(`
    SELECT COUNT(*) AS count
    FROM ProviderEditionMatches match
    JOIN ProviderItems item ON item.id = match.provider_edition_item_id
    WHERE item.provider = 'tidal'
      AND item.entity_type = 'release'
      AND item.provider_id = ?
  `).get(album.provider_id) as { count: number };

  assert.equal(offer.title, "Partial provider edition");
  assert.equal(offer.availability, "available");
  assert.equal(directMatchCount.count, 0);
});

test("stored SoundCloud playlist coverage is revalidated and its permalink is backfilled", async () => {
  const { artistMbid, editionId, canonicalTracks } = seedSoundCloudMixtapeCatalog();
  const providerAlbumId = "220003151";
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('soundcloud', 'release', ?, ?)
  `).run( providerAlbumId, "Other People's Heartache part 1" );
  linkSoundCloudPlaylistOffer({ providerAlbumId, editionId });

  const artist = { providerId: "sc-user", name: "Nafissa_" };
  const album = {
    providerId: providerAlbumId,
    title: "Other People's Heartache part 1",
    artist,
    artists: [artist],
    releaseDate: "2012-02-17",
    trackCount: 2,
    volumeCount: 1,
    type: "PLAYLIST",
    quality: "SOUNDCLOUD_LOSSY",
    qualityTags: ["SOUNDCLOUD_LOSSY", "MP3"],
    url: "https://soundcloud.com/rumourhasit_nm/sets/other-peoples-heartache-part-1",
  };
  const tracks = canonicalTracks.map((track, index) => ({
    providerId: String(1000 + index),
    title: track.title,
    artist,
    artists: [artist],
    album,
    duration: track.duration,
    trackNumber: index + 1,
    volumeNumber: 1,
    quality: "SOUNDCLOUD_LOSSY",
  }));
  const provider = {
    id: "soundcloud",
    getAlbum: async () => album,
    getAlbumTracks: async () => tracks,
    searchReleaseGroup: async () => {
      throw new Error("valid stored offer should avoid a new wide search");
    },
  };

  const result = await (refreshServiceModule.RefreshArtistService as any)
    .searchSoundCloudMixtapePlaylistOffers(provider, artistMbid, new Set());
  assert.equal(result.albums.length, 1);
  assert.equal(result.albums[0].provider_id, providerAlbumId);

  await (refreshServiceModule.RefreshArtistService as any).storeProviderAlbumOffers(
    "soundcloud",
    artistMbid,
    result.albums,
    result.matches,
  );
  const stored = dbModule.db.prepare(`
    SELECT item.provider_url, item.availability, release_match.match_state
    FROM ProviderItems item
    JOIN ProviderEditionMatches release_match
      ON release_match.provider_edition_item_id = item.id
     AND release_match.edition_id = ?
    WHERE item.provider = 'soundcloud'
      AND item.entity_type = 'release'
      AND item.provider_id = ?
  `).get(editionId, providerAlbumId) as {
    provider_url: string | null;
    availability: string | null;
    match_state: string;
  };
  assert.equal(stored.provider_url, album.url);
  assert.equal(stored.availability, "available");
  assert.equal(stored.match_state, "accepted");
});

test("all durable SoundCloud playlist offers are revalidated after the first valid one", async () => {
  const { artistMbid, editionId, canonicalTracks } = seedSoundCloudMixtapeCatalog();
  const validId = "110003151";
  const staleId = "220003151";
  const insertOffer = dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title, availability, updated_at
    ) VALUES ('soundcloud', 'release', ?, ?, 'available', ?)
  `);
  insertOffer.run(
    validId,
    "Other People's Heartache",
    "2030-01-01 00:00:00",
  );
  insertOffer.run(
    staleId,
    "Other People's Heartache",
    "2020-01-01 00:00:00",
  );
  linkSoundCloudPlaylistOffer({ providerAlbumId: validId, editionId });
  linkSoundCloudPlaylistOffer({ providerAlbumId: staleId, editionId });

  const artist = { providerId: "sc-user", name: "Fan uploader" };
  const makeAlbum = (providerId: string) => ({
    providerId,
    title: "Other People's Heartache",
    artist,
    artists: [artist],
    releaseDate: "2012-02-17",
    trackCount: 2,
    volumeCount: 1,
    type: "PLAYLIST",
    quality: "SOUNDCLOUD_LOSSY",
    qualityTags: ["SOUNDCLOUD_LOSSY", "MP3"],
    url: `https://soundcloud.com/fan/sets/${providerId}`,
  });
  const validAlbum = makeAlbum(validId);
  const validTracks = canonicalTracks.map((track, index) => ({
    providerId: String(3000 + index),
    title: track.title,
    artist,
    artists: [artist],
    album: validAlbum,
    duration: track.duration,
    trackNumber: index + 1,
    volumeNumber: 1,
    quality: "SOUNDCLOUD_LOSSY",
  }));
  const checked: string[] = [];
  const provider = {
    id: "soundcloud",
    getAlbum: async (id: string) => makeAlbum(String(id)),
    getAlbumTracks: async (id: string) => {
      checked.push(String(id));
      return String(id) === validId ? validTracks : [];
    },
    searchReleaseGroup: async () => {
      throw new Error("a retained stored offer should avoid a new wide search");
    },
  };

  const result = await (refreshServiceModule.RefreshArtistService as any)
    .searchSoundCloudMixtapePlaylistOffers(provider, artistMbid, new Set());
  assert.deepEqual(checked, [validId, staleId]);
  assert.deepEqual(result.albums.map((row: any) => row.provider_id), [validId]);
  const stale = dbModule.db.prepare(`
    SELECT item.availability, release_match.match_state
    FROM ProviderItems item
    JOIN ProviderEditionMatches release_match
      ON release_match.provider_edition_item_id = item.id
     AND release_match.edition_id = ?
    WHERE item.provider = 'soundcloud'
      AND item.entity_type = 'release'
      AND item.provider_id = ?
  `).get(editionId, staleId);
  assert.deepEqual(stale, { availability: "unavailable", match_state: "rejected" });
});

test("empty stored SoundCloud playlist is rejected and a covering replacement is selected", async () => {
  const { artistMbid, editionId, canonicalTracks } = seedSoundCloudMixtapeCatalog();
  const staleId = "220003151";
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('soundcloud', 'release', ?, ?)
  `).run( staleId, "Other People's Heartache" );
  const staleReleaseItemId = linkSoundCloudPlaylistOffer({ providerAlbumId: staleId, editionId });
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title, availability
    ) VALUES ('soundcloud', 'track', 'stale-child-track', 'Stale Track', 'available')
  `).run();
  const staleTrackItem = dbModule.db.prepare(`
    SELECT id
    FROM ProviderItems
    WHERE provider = 'soundcloud'
      AND entity_type = 'track'
      AND provider_id = 'stale-child-track'
  `).get() as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ProviderEditionMembers (
      provider_edition_item_id, member_item_id, medium_position, position
    ) VALUES (?, ?, 1, 1)
  `).run(staleReleaseItemId, staleTrackItem.id);
  const artist = { providerId: "sc-user", name: "Fan uploader" };
  const makeAlbum = (providerId: string) => ({
    providerId,
    title: "Other People's Heartache",
    artist,
    artists: [artist],
    releaseDate: "2012-02-17",
    trackCount: 2,
    volumeCount: 1,
    type: "PLAYLIST",
    quality: "SOUNDCLOUD_LOSSY",
    qualityTags: ["SOUNDCLOUD_LOSSY", "MP3"],
    url: `https://soundcloud.com/fan/sets/${providerId}`,
  });
  const replacement = makeAlbum("330004252");
  const replacementTracks = canonicalTracks.map((track, index) => ({
    providerId: String(2000 + index),
    title: track.title,
    artist,
    artists: [artist],
    album: replacement,
    duration: track.duration,
    trackNumber: index + 1,
    volumeNumber: 1,
    quality: "SOUNDCLOUD_LOSSY",
  }));
  const provider = {
    id: "soundcloud",
    getAlbum: async (id: string) => makeAlbum(String(id)),
    getAlbumTracks: async (id: string) => String(id) === staleId ? [] : replacementTracks,
    searchReleaseGroup: async () => [replacement],
  };

  const result = await (refreshServiceModule.RefreshArtistService as any)
    .searchSoundCloudMixtapePlaylistOffers(provider, artistMbid, new Set());
  assert.equal(result.albums.length, 1);
  assert.equal(result.albums[0].provider_id, replacement.providerId);

  const stale = dbModule.db.prepare(`
    SELECT item.availability, release_match.match_state
    FROM ProviderItems item
    JOIN ProviderEditionMatches release_match
      ON release_match.provider_edition_item_id = item.id
     AND release_match.edition_id = ?
    WHERE item.provider = 'soundcloud'
      AND item.entity_type = 'release'
      AND item.provider_id = ?
  `).get(editionId, staleId) as { availability: string | null; match_state: string };
  const normalizedStale = dbModule.db.prepare(`
    SELECT availability, availability_reason AS availabilityReason
    FROM ProviderItems
    WHERE provider = 'soundcloud' AND entity_type = 'release' AND provider_id = ?
  `).get(staleId) as { availability: string; availabilityReason: string };
  const staleChild = dbModule.db.prepare(`
    SELECT availability, availability_reason AS availabilityReason
    FROM ProviderItems
    WHERE provider = 'soundcloud'
      AND entity_type = 'track'
      AND provider_id = 'stale-child-track'
  `).get() as { availability: string | null; availabilityReason: string };
  assert.deepEqual(stale, { availability: "unavailable", match_state: "rejected" });
  assert.deepEqual(staleChild, { availability: "unavailable", availabilityReason: "empty" });
  assert.deepEqual(normalizedStale, { availability: "unavailable", availabilityReason: "empty" });
});

test("provider release-group matching passes spatial quality and release disambiguation", () => {
  const artistMbid = "artist-mbid-bastille";
  const releaseGroupMbid = "release-group-mtv-unplugged";

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run(artistMbid, "Bastille");
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type, first_release_date)
    VALUES (?, ?, ?, ?, ?)
  `).run(releaseGroupMbid, artistMbid, "MTV Unplugged – Live in London", "Album", "2023-04-22");
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (
      mbid, release_group_mbid, artist_mbid, title, disambiguation, status, date, media_count, track_count
    ) VALUES
      (?, ?, ?, ?, NULL, 'Official', '2023-04-22', 1, 15),
      (?, ?, ?, ?, 'Dolby Atmos mix', 'Official', '2023-04-22', 1, 15)
  `).run(
    "normal-digital-release",
    releaseGroupMbid,
    artistMbid,
    "MTV Unplugged – Live in London",
    "dolby-atmos-release",
    releaseGroupMbid,
    artistMbid,
    "MTV Unplugged – Live in London",
  );

  const matches = refreshMatchModule.buildProviderReleaseGroupMatches(
    artistMbid,
    [{
      provider_id: "291445075",
      title: "MTV Unplugged",
      quality: "DOLBY_ATMOS",
      qualityTags: ["DOLBY_ATMOS"],
      release_date: "2023-04-22",
      type: "ALBUM",
      num_tracks: 15,
      num_volumes: 1,
    }],
  ) as Map<string, any>;

  const match = matches.get("291445075");
  assert.equal(match?.status, "verified");
  assert.equal(match?.releaseMbid, "dolby-atmos-release");
});

test("matched provider release discovery stores normalized facts without publishing a trackless typed edge", async () => {
  const artistMbid = "artist-mbid-bastille";
  const album = {
    provider_id: "provider-album-1",
    title: "Doom Days",
    artist_name: "Bastille",
    quality: "LOSSLESS",
  };

  await (refreshServiceModule.RefreshArtistService as any).storeProviderAlbumOffers(
    "tidal",
    artistMbid,
    [album],
    new Map([
      [album.provider_id, {
        providerId: album.provider_id,
        status: "verified",
        confidence: 1,
        method: "musicbrainz-release-upc",
        releaseMbid: "release-mbid-1",
        releaseGroup: {
          mbid: "release-group-mbid-1",
          title: "Doom Days",
        },
        evidence: {
          providerTitle: "Doom Days",
        },
      }],
    ]),
  );

  const row = dbModule.db.prepare(`
    SELECT id, title, availability
    FROM ProviderItems
    WHERE provider = 'tidal' AND entity_type = 'release' AND provider_id = ?
  `).get(album.provider_id) as {
    id: number;
    title: string;
    availability: string;
  };

  assert.deepEqual(
    { title: row.title, availability: row.availability },
    { title: "Doom Days", availability: "available" },
  );
  const typedMatchCount = dbModule.db.prepare(`
    SELECT COUNT(*) AS count
    FROM ProviderEditionMatches
    WHERE provider_edition_item_id = ?
  `).get(row.id) as { count: number };
  assert.equal(typedMatchCount.count, 0);
});

test("release-group-only provider evidence does not leak a guessed MusicBrainz edition onto native facts", async () => {
  const artistMbid = "artist-mbid-bastille";
  const releaseGroupMbid = "release-group-gmtf";
  const standardReleaseMbid = "release-gmtf-standard";
  const expandedReleaseMbid = "release-gmtf-expanded";
  const album = {
    provider_id: "tidal-expanded",
    title: "Give Me The Future + Dreams Of The Past",
    artist_name: "Bastille",
    quality: "HIRES_LOSSLESS",
  };

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run(artistMbid, "Bastille");
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type, first_release_date)
    VALUES (?, ?, ?, ?, ?)
  `).run(releaseGroupMbid, artistMbid, "Give Me the Future", "Album", "2022-02-04");
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (
      mbid, release_group_mbid, artist_mbid, title, status, country, date, media_count, track_count
    ) VALUES
      (?, ?, ?, ?, ?, ?, ?, ?, ?),
      (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    standardReleaseMbid,
    releaseGroupMbid,
    artistMbid,
    "Give Me the Future",
    "Official",
    JSON.stringify(["XW"]),
    "2022-02-04",
    1,
    13,
    expandedReleaseMbid,
    releaseGroupMbid,
    artistMbid,
    "Give Me the Future + Dreams of the Past",
    "Official",
    JSON.stringify(["XW"]),
    "2022-08-26",
    3,
    27,
  );

  await (refreshServiceModule.RefreshArtistService as any).storeProviderAlbumOffers(
    "tidal",
    artistMbid,
    [album],
    new Map([
      [album.provider_id, {
        providerId: album.provider_id,
        status: "verified",
        confidence: 1,
        method: "musicbrainz-release-group-title-year-type-track-count",
        releaseMbid: null,
        releaseGroup: {
          mbid: releaseGroupMbid,
          title: "Give Me the Future",
        },
        evidence: {
          providerTitle: "Give Me The Future + Dreams Of The Past",
          availableReleaseMbids: [standardReleaseMbid, expandedReleaseMbid],
        },
      }],
    ]),
  );

  const row = dbModule.db.prepare(`
    SELECT id, title, availability
    FROM ProviderItems
    WHERE provider = 'tidal' AND entity_type = 'release' AND provider_id = ?
  `).get(album.provider_id) as {
    id: number;
    title: string;
    availability: string;
  };
  const typedMatchCount = dbModule.db.prepare(`
    SELECT COUNT(*) AS count
    FROM ProviderEditionMatches
    WHERE provider_edition_item_id = ?
  `).get(row.id) as { count: number };
  assert.equal(row.title, "Give Me The Future + Dreams Of The Past");
  assert.equal(row.availability, "available");
  assert.equal(typedMatchCount.count, 0);
});

test("targeted collaboration search retries only unmatched releases unless forced", async () => {
  dbModule.db.prepare("UPDATE Libraries SET enabled = 1 WHERE name = 'Spatial'").run();
  const selectedArtistMbid = "11111111-1111-4111-8111-111111111111";
  const ownerArtistMbid = "22222222-2222-4222-8222-222222222222";
  const releaseGroupMbid = "33333333-3333-4333-8333-333333333333";
  const releaseMbid = "44444444-4444-4444-8444-444444444444";
  dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?), (?, ?)
  `).run(selectedArtistMbid, "Bastille", ownerArtistMbid, "New collaborator");
  const releaseGroup = dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type, first_release_date)
    VALUES (?, ?, 'Future collaboration', 'Single', '2026-08-29')
    RETURNING id
  `).get(releaseGroupMbid, ownerArtistMbid) as { id: number };
  const edition = dbModule.db.prepare(`
    INSERT INTO AlbumEditions (
      mbid, release_group_id, release_group_mbid, artist_mbid, title,
      status, date, media_count, track_count
    ) VALUES (?, ?, ?, ?, 'Future collaboration', 'Official', '2026-08-29', 1, 1)
    RETURNING id
  `).get(releaseMbid, releaseGroup.id, releaseGroupMbid, ownerArtistMbid) as { id: number };
  const selectedArtist = dbModule.db.prepare(
    "SELECT id FROM ArtistMetadata WHERE mbid = ?",
  ).get(selectedArtistMbid) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ArtistReleaseGroups (
      artist_metadata_id, artist_mbid, release_group_id, release_group_mbid, relationship
    ) VALUES (?, ?, ?, ?, 'credited')
  `).run(selectedArtist.id, selectedArtistMbid, releaseGroup.id, releaseGroupMbid);

  let searches = 0;
  const provider = {
    id: "collaboration-search-test",
    name: "Collaboration Search Test",
    searchReleaseGroup: async (query: Record<string, unknown>) => {
      searches += 1;
      assert.equal(query.artistName, "New collaborator");
      assert.equal(query.releaseGroupMbid, releaseGroupMbid);
      return [{
        providerId: "future-collaboration-offer",
        title: "Future collaboration",
        artist: { providerId: "owner-provider-id", name: "New collaborator" },
        releaseDate: "2026-08-29",
        trackCount: 1,
        volumeCount: 1,
        type: "SINGLE",
      }];
    },
  } as any;

  const first = await (refreshServiceModule.RefreshArtistService as any)
    .searchCanonicalCollaborationOffers(provider, selectedArtistMbid, false);
  assert.equal(searches, 1, "one search finds stereo and spatial editions");
  assert.equal(first.albums.length, 1);
  assert.equal(first.matches.get("future-collaboration-offer")?.releaseGroup?.mbid, releaseGroupMbid);

  const item = dbModule.db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title)
    VALUES (?, 'release', 'future-collaboration-offer', 'Future collaboration')
    RETURNING id
  `).get(provider.id) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ProviderEditionMatches (
      provider_edition_item_id, edition_id, relation, match_state,
      decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, 'exact', 'accepted', 'automatic', 1, 'test', 1)
  `).run(item.id, edition.id);

  const cached = await (refreshServiceModule.RefreshArtistService as any)
    .searchCanonicalCollaborationOffers(provider, selectedArtistMbid, false);
  assert.equal(searches, 1);
  assert.equal(cached.albums.length, 0);

  await (refreshServiceModule.RefreshArtistService as any)
    .searchCanonicalCollaborationOffers(provider, selectedArtistMbid, true);
  assert.equal(searches, 2, "force refresh searches again");

  const { ProviderRateLimitError } = await import("../providers/provider-request-state.js");
  provider.searchReleaseGroup = async () => {
    searches++;
    throw new ProviderRateLimitError(provider.id, Date.now() + 60_000);
  };
  const deferred = await (refreshServiceModule.RefreshArtistService as any)
    .searchCanonicalCollaborationOffers(provider, selectedArtistMbid, true);
  assert.equal(searches, 3, "a provider rate limit stops the rest of the search pass");
  assert.equal(deferred.albums.length, 0);
});

test("provider matching consumes targeted collaboration offers without a selected-artist provider identity", async () => {
  const provider = {
    id: "collaboration-loop-test",
    name: "Collaboration Loop Test",
    capabilities: { musicVideos: false },
    search: async () => ({ artists: [], albums: [], tracks: [], videos: [] }),
    getArtist: async () => { throw new Error("not used"); },
    getArtistAlbums: async () => { throw new Error("selected artist catalog must not be required"); },
    getAlbum: async () => { throw new Error("not used"); },
    getAlbumTracks: async () => [],
    getTrack: async () => { throw new Error("not used"); },
    getAuthStatus: async () => ({
      connected: true,
      tokenExpired: false,
      refreshTokenExpired: false,
      hoursUntilExpiry: 24,
      canAccessShell: true,
      canAccessLocalLibrary: false,
      remoteCatalogAvailable: true,
      canAuthenticate: true,
    }),
  } as any;
  const targetedAlbum = {
    provider: provider.id,
    provider_id: "targeted-offer",
    title: "New collaboration",
    artist_name: "Collaborator",
    num_tracks: 0,
    _provider_tracks: [],
  };
  const targetedMatch = {
    providerId: "targeted-offer",
    status: "verified",
    confidence: 1,
    method: "targeted-canonical-search",
    releaseMbid: null,
    releaseGroup: { mbid: "target-release-group", title: "New collaboration" },
    evidence: {},
  };

  const manager = providersModule.streamingProviderManager as any;
  const originalGetAll = manager.getAllStreamingProviders;
  const service = refreshServiceModule.RefreshArtistService as any;
  const originalSearchCollaborations = service.searchCanonicalCollaborationOffers;
  const originalStore = service.storeProviderAlbumOffers;
  const originalReplay = service.replayStaleTrackMatches;
  const originalReviews = service.refreshMissingAlbumReviews;
  const originalCovers = service.precacheArtistMediaCovers;
  let stored: { albums: any[]; matches: Map<string, unknown> } | null = null;

  manager.getAllStreamingProviders = () => [provider];
  service.searchCanonicalCollaborationOffers = async () => ({
    albums: [targetedAlbum],
    matches: new Map([["targeted-offer", targetedMatch]]),
  });
  service.storeProviderAlbumOffers = async (
    _providerId: string,
    _artistMbid: string | null,
    albums: any[],
    matches: Map<string, unknown>,
  ) => { stored = { albums, matches }; };
  service.replayStaleTrackMatches = async () => undefined;
  service.refreshMissingAlbumReviews = async () => undefined;
  service.precacheArtistMediaCovers = async () => undefined;

  try {
    await refreshServiceModule.RefreshArtistService.matchArtistProviders(
      "selected-artist",
      "11111111-1111-4111-8111-111111111111",
      {},
      true,
    );
  } finally {
    manager.getAllStreamingProviders = originalGetAll;
    service.searchCanonicalCollaborationOffers = originalSearchCollaborations;
    service.storeProviderAlbumOffers = originalStore;
    service.replayStaleTrackMatches = originalReplay;
    service.refreshMissingAlbumReviews = originalReviews;
    service.precacheArtistMediaCovers = originalCovers;
  }

  const storedResult = stored as { albums: any[]; matches: Map<string, unknown> } | null;
  assert.ok(storedResult);
  assert.deepEqual(storedResult.albums.map((album: any) => album.provider_id), ["targeted-offer"]);
  assert.equal(storedResult.matches.get("targeted-offer"), targetedMatch);
});

test("connected video provider mints a provider_catalog recording when no catalog twin exists", async () => {
  dbModule.db.prepare("UPDATE Libraries SET enabled = 1 WHERE name = 'Video'").run();
  const artistMbid = "11111111-1111-4111-8111-111111111111";
  const providerArtistId = "fake-video-artist";
  let videoFetches = 0;
  let fakeProviderEnabled = false;

  providersModule.streamingProviderManager.registerStreamingProvider({
    id: "fake-video-provider",
    name: "Fake Video Provider",
    capabilities: {
      catalogSearch: true,
      artistCatalog: true,
      followedArtists: false,
      audioPreviews: false,
      audioDownloads: false,
      lossyStereo: false,
      losslessStereo: false,
      hiResStereo: false,
      spatialAudio: false,
      lyrics: false,
      musicVideos: true,
      videoPreviews: true,
      videoDownloads: true,
      artwork: true,
      editorialMetadata: false,
      providerIds: true,
    },
    isAuthenticated: () => fakeProviderEnabled,
    search: async () => ({ artists: [], albums: [], tracks: [], videos: [] }),
    getArtist: async () => ({ providerId: providerArtistId, name: "Video Artist" }),
    getArtistAlbums: async () => [],
    getAlbum: async () => {
      throw new Error("not used");
    },
    getAlbumTracks: async () => [],
    getTrack: async () => {
      throw new Error("not used");
    },
    getArtistVideos: async (id) => {
      assert.equal(id, providerArtistId);
      videoFetches += 1;
      return [{
        providerId: "fake-video-1",
        title: "Fresh Path Video",
        artist: { providerId: providerArtistId, name: "Video Artist" },
        duration: 184,
        releaseDate: "2024-01-02",
        cover: "fake-video-cover",
        quality: "MP4_1080P",
        url: "https://example.test/video/fake-video-1",
      }];
    },
    getAuthStatus: async () => ({
      connected: true,
      tokenExpired: false,
      refreshTokenExpired: false,
      hoursUntilExpiry: 24,
      canAccessShell: true,
      canAccessLocalLibrary: false,
      remoteCatalogAvailable: true,
      canAuthenticate: true,
    }),
  });

  const canonicalArtist = dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name)
    VALUES (?, ?)
    RETURNING id
  `).get(artistMbid, "Video Artist") as { id: number };
  const providerArtist = dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES (?, 'artist', ?, ?)
    RETURNING id
  `).get( "fake-video-provider", providerArtistId, "Video Artist" ) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ProviderArtistMatches (
      provider_artist_item_id, artist_id, match_state, decision_source,
      confidence, method, matcher_version
    ) VALUES (?, ?, 'accepted', 'manual', 1, 'test', 1)
  `).run(providerArtist.id, canonicalArtist.id);

  try {
    await refreshServiceModule.RefreshArtistService.matchArtistProviders(
      artistMbid,
      artistMbid,
      {},
      false,
    );
  } finally {
    fakeProviderEnabled = false;
  }

  const row = dbModule.db.prepare(`
    SELECT
      item.provider,
      item.provider_id,
      item.entity_type,
      item.title
    FROM ProviderItems item
    WHERE item.provider = ? AND item.entity_type = 'video' AND item.provider_id = ?
  `).get("fake-video-provider", "fake-video-1") as {
    provider: string;
    provider_id: string;
    entity_type: string;
    title: string;
  } | undefined;

  assert.equal(videoFetches, 1);
  assert.ok(row);
  assert.equal(row.title, "Fresh Path Video");
  assert.equal(
    (dbModule.db.prepare(`
      SELECT COUNT(*) AS count
      FROM ProviderItems item
      JOIN ProviderVideoMatches video_match
        ON video_match.provider_video_item_id = item.id
       AND video_match.match_state = 'accepted'
      WHERE item.provider = ? AND item.entity_type = 'video' AND item.provider_id = ?
    `).get("fake-video-provider", "fake-video-1") as { count: number }).count,
    1,
  );
  const minted = dbModule.db.prepare(`
    SELECT youtube_video_id AS yt, metadata_status AS status
    FROM Recordings
    WHERE artist_mbid = ? AND is_video = 1
  `).get(artistMbid) as { yt: string | null; status: string };
  assert.equal(minted.yt, null);
  assert.equal(minted.status, "provider_catalog");
});

test("RefreshArtist TIDAL lookup that receives 429 + retry after eventually succeeds and is not excluded from retryOnRateLimit (#152)", async () => {
  const { ProviderRateLimitError } = await import("../providers/provider-request-state.js");
  const selectedArtistMbid = "aaaa1111-1111-4111-8111-111111111111";
  const ownerArtistMbid = "bbbb2222-2222-4222-8222-222222222222";
  const releaseGroupMbid = "cccc3333-3333-4333-8333-333333333333";
  const releaseMbid = "dddd4444-4444-4444-8444-444444444444";
  dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?), (?, ?)
  `).run(selectedArtistMbid, "Rate Limit Artist", ownerArtistMbid, "Owner Artist");
  const releaseGroup = dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type, first_release_date)
    VALUES (?, ?, 'Collab Rate Limit Test', 'Single', '2026-11-20')
    RETURNING id
  `).get(releaseGroupMbid, ownerArtistMbid) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (
      mbid, release_group_id, release_group_mbid, artist_mbid, title,
      status, date, media_count, track_count
    ) VALUES (?, ?, ?, ?, 'Collab Rate Limit Test', 'Official', '2026-11-20', 1, 1)
  `).run(releaseMbid, releaseGroup.id, releaseGroupMbid, ownerArtistMbid);
  const selectedArtist = dbModule.db.prepare(
    "SELECT id FROM ArtistMetadata WHERE mbid = ?",
  ).get(selectedArtistMbid) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ArtistReleaseGroups (
      artist_metadata_id, artist_mbid, release_group_id, release_group_mbid, relationship
    ) VALUES (?, ?, ?, ?, 'credited')
  `).run(selectedArtist.id, selectedArtistMbid, releaseGroup.id, releaseGroupMbid);

  let attempts = 0;
  const provider = {
    id: "tidal",
    name: "TIDAL",
    capabilities: { musicVideos: true },
    searchReleaseGroup: async () => {
      attempts++;
      if (attempts <= 3) {
        throw new ProviderRateLimitError(provider.id, Date.now() + 10);
      }
      return [{
        providerId: "rate-limited-offer-1",
        title: "Collab Rate Limit Test",
        artist: { providerId: "owner-provider-id", name: "Owner Artist" },
        releaseDate: "2026-11-20",
        trackCount: 1,
        volumeCount: 1,
        type: "SINGLE",
      }];
    },
  } as any;

  const result = await (refreshServiceModule.RefreshArtistService as any)
    .searchCanonicalCollaborationOffers(provider, selectedArtistMbid, true);

  assert.equal(attempts, 4, "TIDAL retried past 3 immediate 429s after backoff and succeeded");
  assert.equal(result.albums.length, 1);
  assert.equal(result.matches.get("rate-limited-offer-1")?.releaseGroup?.mbid, releaseGroupMbid);
});

test("RefreshArtist provider video lookup retries after 429 and succeeds when Video library is enabled (#152)", async () => {
  dbModule.db.prepare("UPDATE Libraries SET enabled = 1 WHERE name = 'Video'").run();
  const { ProviderRateLimitError } = await import("../providers/provider-request-state.js");
  const artistId = "test-video-artist-id";

  let videoAttempts = 0;
  const provider = {
    id: "retry-video-provider",
    name: "Retry Video Provider",
    capabilities: { musicVideos: true },
    getArtistVideos: async () => {
      videoAttempts++;
      if (videoAttempts <= 3) {
        throw new ProviderRateLimitError(provider.id, Date.now() + 10);
      }
      return [{
        id: "retried-video-1",
        providerId: "retried-video-1",
        title: "Retried Video",
        artistId,
        releaseDate: "2026-11-20",
        duration: 200,
        quality: "HD",
      }];
    },
  } as any;

  await (refreshServiceModule.RefreshArtistService as any)
    .refreshProviderVideosForMatchedArtist(provider, ["test-artist-id"], artistId, {});

  assert.equal(videoAttempts, 4, "video fetch retried past 3 immediate 429s and succeeded");

  const videoItem = dbModule.db.prepare(`
    SELECT provider_id FROM ProviderItems WHERE provider = ? AND entity_type = 'video'
  `).get(provider.id) as { provider_id: string } | undefined;
  assert.equal(videoItem?.provider_id, "retried-video-1");
});

test("RefreshArtist finds the artist and the albums on a service that first refuses both (#152)", async () => {
  const { ProviderRateLimitError } = await import("../providers/provider-request-state.js");
  const artistId = "test-album-retry-artist";
  const artistMbid = "eeee5555-5555-4555-8555-555555555555";
  dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)
  `).run(artistMbid, "Album Retry Artist");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, 'Retried Album')")
    .run("eeee6666-6666-4666-8666-666666666666", artistMbid);

  let searchAttempts = 0;
  let albumAttempts = 0;
  const provider = {
    id: "retry-album-provider",
    name: "Retry Album Provider",
    capabilities: { musicVideos: false },
    search: async () => {
      searchAttempts++;
      if (searchAttempts === 1) throw new ProviderRateLimitError(provider.id, Date.now() + 10);
      return { artists: [{ providerId: "provider-artist-1", name: "Album Retry Artist" }], albums: [], tracks: [], videos: [] };
    },
    getArtist: async () => ({ id: "provider-artist-1", name: "Album Retry Artist" }),
    getArtistAlbums: async () => {
      albumAttempts++;
      if (albumAttempts <= 3) {
        throw new ProviderRateLimitError(provider.id, Date.now() + 10);
      }
      return [{
        providerId: "retried-album-1",
        title: "Retried Album",
        artist: { providerId: "provider-artist-1", name: "Album Retry Artist" },
        releaseDate: "2026-11-20",
        trackCount: 1,
        volumeCount: 1,
        type: "ALBUM",
      }];
    },
    getAlbumTracks: async () => [],
    getAuthStatus: async () => ({
      connected: true,
      tokenExpired: false,
      refreshTokenExpired: false,
      hoursUntilExpiry: 24,
      canAccessShell: true,
      canAccessLocalLibrary: false,
      remoteCatalogAvailable: true,
      canAuthenticate: true,
    }),
  } as any;

  const manager = providersModule.streamingProviderManager as any;
  const originalGetAll = manager.getAllStreamingProviders;
  const service = refreshServiceModule.RefreshArtistService as any;
  const originalSearchCollaborations = service.searchCanonicalCollaborationOffers;
  const originalStore = service.storeProviderAlbumOffers;
  const originalReplay = service.replayStaleTrackMatches;
  const originalReviews = service.refreshMissingAlbumReviews;
  const originalCovers = service.precacheArtistMediaCovers;
  let storedAlbums: any[] = [];

  manager.getAllStreamingProviders = () => [provider];
  service.searchCanonicalCollaborationOffers = async () => ({ albums: [], matches: new Map() });
  service.storeProviderAlbumOffers = async (
    _providerId: string,
    _artistMbid: string | null,
    albums: any[],
  ) => { storedAlbums = albums; };
  service.replayStaleTrackMatches = async () => undefined;
  service.refreshMissingAlbumReviews = async () => undefined;
  service.precacheArtistMediaCovers = async () => undefined;

  try {
    await refreshServiceModule.RefreshArtistService.matchArtistProviders(
      artistId,
      artistMbid,
      {},
      true,
    );
  } finally {
    manager.getAllStreamingProviders = originalGetAll;
    service.searchCanonicalCollaborationOffers = originalSearchCollaborations;
    service.storeProviderAlbumOffers = originalStore;
    service.replayStaleTrackMatches = originalReplay;
    service.refreshMissingAlbumReviews = originalReviews;
    service.precacheArtistMediaCovers = originalCovers;
  }

  assert.equal(storedAlbums.length, 1);
  assert.equal(storedAlbums[0].provider_id, "retried-album-1");
});

test("RefreshArtist waits out realistic 60s rate-limit window using fake timers (#152)", async () => {
  const { mock } = await import("node:test");
  const { ProviderRateLimitError } = await import("../providers/provider-request-state.js");

  const artistId = "test-apple-wait-artist";
  const artistMbid = "ffff6666-6666-4666-8666-666666666666";
  dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name) VALUES (?, 'Apple Wait Artist')
  `).run(artistMbid);

  let attempts = 0;
  const provider = {
    id: "apple-music",
    name: "Apple Music",
    capabilities: { musicVideos: false },
    search: async () => ({ artists: [], albums: [], tracks: [], videos: [] }),
    getArtist: async () => ({ id: "apple-artist-1", name: "Apple Wait Artist" }),
    getArtistAlbums: async () => {
      attempts++;
      if (attempts === 1) {
        throw new ProviderRateLimitError("apple-music", Date.now() + 60_000);
      }
      return [{
        providerId: "apple-delayed-album-1",
        title: "Delayed Album",
        artist: { providerId: "apple-artist-1", name: "Apple Wait Artist" },
        releaseDate: "2026-11-20",
        trackCount: 1,
        volumeCount: 1,
        type: "ALBUM",
      }];
    },
    getAlbumTracks: async () => [],
    getAuthStatus: async () => ({
      connected: true,
      tokenExpired: false,
      refreshTokenExpired: false,
      hoursUntilExpiry: 24,
      canAccessShell: true,
      canAccessLocalLibrary: false,
      remoteCatalogAvailable: true,
      canAuthenticate: true,
    }),
  } as any;

  const artistRow = dbModule.db.prepare(
    "SELECT id FROM ArtistMetadata WHERE mbid = ?",
  ).get(artistMbid) as { id: number };
  const artistItem = dbModule.db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title)
    VALUES (?, 'artist', 'apple-artist-1', 'Apple Wait Artist')
    RETURNING id
  `).get(provider.id) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ProviderArtistMatches (
      provider_artist_item_id, artist_id, match_state, decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(artistItem.id, artistRow.id);

  const manager = providersModule.streamingProviderManager as any;
  const originalGetAll = manager.getAllStreamingProviders;
  const service = refreshServiceModule.RefreshArtistService as any;
  const originalSearchCollaborations = service.searchCanonicalCollaborationOffers;
  const originalStore = service.storeProviderAlbumOffers;
  const originalReplay = service.replayStaleTrackMatches;
  const originalReviews = service.refreshMissingAlbumReviews;
  const originalCovers = service.precacheArtistMediaCovers;
  let storedAlbums: any[] = [];
  let progressCalls = 0;

  manager.getAllStreamingProviders = () => [provider];
  service.searchCanonicalCollaborationOffers = async () => ({ albums: [], matches: new Map() });
  service.storeProviderAlbumOffers = async (
    _providerId: string,
    _artistMbid: string | null,
    albums: any[],
  ) => { storedAlbums = albums; };
  service.replayStaleTrackMatches = async () => undefined;
  service.refreshMissingAlbumReviews = async () => undefined;
  service.precacheArtistMediaCovers = async () => undefined;

  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const refreshPromise = refreshServiceModule.RefreshArtistService.matchArtistProviders(
      artistId,
      artistMbid,
      {
        progress: (event: any) => {
          if (event.kind === "status" && event.message.includes("waiting out rate limit on Apple Music")) {
            progressCalls++;
          }
        },
      },
      true,
    );

    await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(60_000);

    await refreshPromise;
    assert.equal(attempts, 2, "initial attempt failed with 60s rate limit, second attempt succeeded after timer advance");
    assert.equal(progressCalls, 1, "reported rate-limit wait progress");
    assert.equal(storedAlbums.length, 1);
    assert.equal(storedAlbums[0].provider_id, "apple-delayed-album-1");
  } finally {
    mock.timers.reset();
    manager.getAllStreamingProviders = originalGetAll;
    service.searchCanonicalCollaborationOffers = originalSearchCollaborations;
    service.storeProviderAlbumOffers = originalStore;
    service.replayStaleTrackMatches = originalReplay;
    service.refreshMissingAlbumReviews = originalReviews;
    service.precacheArtistMediaCovers = originalCovers;
  }
});

test("a disabled Video library is skipped during RefreshArtist, and an album is searched once (#152)", async () => {
  // Explicitly ensure Video and Spatial libraries are disabled, while artist still has a LibraryArtists row for Video
  dbModule.db.prepare("UPDATE Libraries SET enabled = 0 WHERE name IN ('Spatial', 'Video')").run();
  dbModule.db.prepare("UPDATE Libraries SET enabled = 1 WHERE name = 'Stereo'").run();

  const artistMbid = "10101010-1010-4010-8010-101010101010";
  const ownerMbid = "20202020-2020-4020-8020-202020202020";
  const rgMbid = "30303030-3030-4030-8030-303030303030";
  const releaseMbid = "40404040-4040-4040-8040-404040404040";

  const artistRow = dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name) VALUES (?, 'Disabled Lib Artist') RETURNING id
  `).get(artistMbid) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name) VALUES (?, 'Collaborator Artist')
  `).run(ownerMbid);

  const videoLib = dbModule.db.prepare("SELECT id FROM Libraries WHERE name = 'Video'").get() as { id: number };
  const stereoLib = dbModule.db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number };
  for (const libId of [stereoLib.id, videoLib.id]) {
    dbModule.db.prepare(`
      INSERT INTO LibraryArtists (library_id, artist_metadata_id, policy, credited_scope)
      VALUES (?, ?, 'all', 'release_and_track_credit')
    `).run(libId, artistRow.id);
  }

  const rg = dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type, first_release_date)
    VALUES (?, ?, 'Stereo Only Collab', 'Single', '2025-05-01') RETURNING id
  `).get(rgMbid, ownerMbid) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_mbid, title, status, date, media_count, track_count)
    VALUES (?, ?, ?, ?, 'Stereo Only Collab', 'Official', '2025-05-01', 1, 1)
  `).run(releaseMbid, rg.id, rgMbid, ownerMbid);
  dbModule.db.prepare(`
    INSERT INTO ArtistReleaseGroups (artist_metadata_id, artist_mbid, release_group_id, release_group_mbid, relationship)
    VALUES (?, ?, ?, ?, 'credited')
  `).run(artistRow.id, artistMbid, rg.id, rgMbid);

  let videoCalls = 0;
  const searchedTitles: string[] = [];
  const provider = {
    id: "disabled-lib-test-provider",
    name: "Disabled Lib Test Provider",
    capabilities: { musicVideos: true },
    getArtistAlbums: async () => [],
    getAlbumTracks: async () => [],
    getArtistVideos: async () => {
      videoCalls++;
      return [];
    },
    searchReleaseGroup: async (query: { releaseGroupTitle: string }) => {
      searchedTitles.push(query.releaseGroupTitle);
      return [];
    },
    getAuthStatus: async () => ({
      connected: true,
      tokenExpired: false,
      refreshTokenExpired: false,
      hoursUntilExpiry: 24,
      canAccessShell: true,
      canAccessLocalLibrary: false,
      remoteCatalogAvailable: true,
      canAuthenticate: true,
    }),
  } as any;

  const artistItem = dbModule.db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title)
    VALUES (?, 'artist', 'disabled-lib-artist-1', 'Disabled Lib Artist') RETURNING id
  `).get(provider.id) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ProviderArtistMatches (
      provider_artist_item_id, artist_id, match_state, decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(artistItem.id, artistRow.id);

  const manager = providersModule.streamingProviderManager as any;
  const originalGetAll = manager.getAllStreamingProviders;
  manager.getAllStreamingProviders = () => [provider];
  try {
    await refreshServiceModule.RefreshArtistService.matchArtistProviders(artistMbid, artistMbid, { forceUpdate: true }, true);
    await refreshServiceModule.RefreshArtistService.matchArtistProviders(artistMbid, artistMbid, { forceUpdate: true }, false);
  } finally {
    manager.getAllStreamingProviders = originalGetAll;
  }

  assert.equal(videoCalls, 0, "provider video fetch is completely skipped when Video library is disabled");
  assert.deepEqual(searchedTitles, ["Stereo Only Collab"], "stereo and spatial come from one search");
});

test("RefreshArtist fetches artist's own catalog before collaboration searches, emits collaboration progress heartbeats, and enforces negative-miss TTL (#152)", async () => {
  const artistMbid = "51515151-5151-4151-8151-515151515151";
  const ownerMbid = "61616161-6161-4161-8161-616161616161";
  const rgMbid = "71717171-7171-4171-8171-717171717171";
  const releaseMbid = "81818181-8181-4181-8181-818181818181";

  const artistRow = dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name) VALUES (?, 'Order And TTL Artist') RETURNING id
  `).get(artistMbid) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name) VALUES (?, 'Collab Owner')
  `).run(ownerMbid);

  const rg = dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type, first_release_date)
    VALUES (?, ?, 'Unmatched Credited Single', 'Single', '2026-11-01') RETURNING id
  `).get(rgMbid, ownerMbid) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_mbid, title, status, date, media_count, track_count)
    VALUES (?, ?, ?, ?, 'Unmatched Credited Single', 'Official', '2026-11-01', 1, 1)
  `).run(releaseMbid, rg.id, rgMbid, ownerMbid);
  dbModule.db.prepare(`
    INSERT INTO ArtistReleaseGroups (artist_metadata_id, artist_mbid, release_group_id, release_group_mbid, relationship)
    VALUES (?, ?, ?, ?, 'credited')
  `).run(artistRow.id, artistMbid, rg.id, rgMbid);

  const callOrder: string[] = [];
  let collabSearchCount = 0;
  const provider = {
    id: "order-ttl-provider",
    name: "Order TTL Provider",
    capabilities: { musicVideos: false },
    getArtistAlbums: async () => {
      callOrder.push("own-catalog");
      return [];
    },
    getAlbumTracks: async () => [],
    searchReleaseGroup: async () => {
      callOrder.push("collab-search");
      collabSearchCount++;
      return [];
    },
    getAuthStatus: async () => ({
      connected: true,
      tokenExpired: false,
      refreshTokenExpired: false,
      hoursUntilExpiry: 24,
      canAccessShell: true,
      canAccessLocalLibrary: false,
      remoteCatalogAvailable: true,
      canAuthenticate: true,
    }),
  } as any;

  const artistItem = dbModule.db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title)
    VALUES (?, 'artist', 'order-artist-1', 'Order And TTL Artist') RETURNING id
  `).get(provider.id) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ProviderArtistMatches (
      provider_artist_item_id, artist_id, match_state, decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(artistItem.id, artistRow.id);

  const manager = providersModule.streamingProviderManager as any;
  const originalGetAll = manager.getAllStreamingProviders;
  const statusMessages: string[] = [];
  manager.getAllStreamingProviders = () => [provider];

  try {
    await refreshServiceModule.RefreshArtistService.matchArtistProviders(
      artistMbid,
      artistMbid,
      {
        progress: (event: any) => {
          if (event.kind === "status") {
            statusMessages.push(event.message);
          }
        },
      },
      true,
    );

    assert.deepEqual(callOrder, ["own-catalog", "collab-search"], "artist's own catalog is fetched before collaboration searches");
    assert.equal(collabSearchCount, 1);
    assert.ok(
      statusMessages.some((msg) => msg.includes("Order TTL Provider: searching collaborations (1/1)")),
      "emits status progress heartbeat inside searchCanonicalCollaborationOffers",
    );

    // Second non-forced refresh within negative-miss TTL must not re-search the unmatched collaboration
    await refreshServiceModule.RefreshArtistService.matchArtistProviders(
      artistMbid,
      artistMbid,
      {},
      true,
    );
    assert.equal(collabSearchCount, 1, "unmatched collaboration is not re-searched within negative-miss TTL");

    const refreshAfterDays = async (days: number, releaseDate: string) => {
      dbModule.db.prepare("UPDATE Albums SET first_release_date = ? WHERE mbid = ?").run(releaseDate, rgMbid);
      dbModule.db.prepare("UPDATE ProviderSearchMisses SET searched_at = datetime('now', ?)").run(`-${days} days`);
      await refreshServiceModule.RefreshArtistService.matchArtistProviders(artistMbid, artistMbid, {}, true);
    };
    await refreshAfterDays(30, "2001-01-01");
    assert.equal(collabSearchCount, 1, "an old album is not searched again after a month");
    await refreshAfterDays(61, "2001-01-01");
    assert.equal(collabSearchCount, 2, "but it is after two months");
    await refreshAfterDays(8, new Date().toISOString().slice(0, 10));
    assert.equal(collabSearchCount, 3, "a new album is searched again after a week");
  } finally {
    manager.getAllStreamingProviders = originalGetAll;
  }
});

test("an artist that is up to date gets only the videos when those are turned on", async () => {
  const { catalogProviderRegistry } = await import("../catalog/index.js");
  const { RefreshArtistService } = refreshServiceModule;
  const artistMbid = "5a5a5a5a-5a5a-4a5a-8a5a-5a5a5a5a5a5a";
  dbModule.db.prepare("UPDATE Libraries SET enabled = 1 WHERE name = 'Video'").run();
  const artist = dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, 'Fresh Artist') RETURNING id")
    .get(artistMbid) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO LibraryArtists (library_id, artist_metadata_id, policy, metadata_last_checked_at)
    SELECT id, ?, 'all', CURRENT_TIMESTAMP FROM Libraries WHERE name = 'Stereo'
  `).run(artist.id);

  const asked: string[] = [];
  const provider = {
    id: "fresh-video-provider",
    name: "Fresh Video Provider",
    capabilities: { musicVideos: true },
    getArtistAlbums: async () => { asked.push("albums"); return []; },
    getArtistVideos: async () => { asked.push("videos"); return []; },
    getAuthStatus: async () => ({ connected: true, remoteCatalogAvailable: true }),
  } as any;
  const item = dbModule.db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title) VALUES (?, 'artist', 'page-1', 'Fresh Artist') RETURNING id
  `).get(provider.id) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ProviderArtistMatches (
      provider_artist_item_id, artist_id, match_state, decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(item.id, artist.id);

  const manager = providersModule.streamingProviderManager as any;
  const originalGetAll = manager.getAllStreamingProviders;
  const originalGetActive = catalogProviderRegistry.getActive;
  manager.getAllStreamingProviders = () => [provider];
  catalogProviderRegistry.getActive = () => ({
    getArtistVideoRecordings: async () => [{
      id: "6b6b6b6b-6b6b-4b6b-8b6b-6b6b6b6b6b6b", title: "Fresh Song", video: true, length: 200000,
      "artist-credit": [{ name: "Fresh Artist", artist: { id: artistMbid, name: "Fresh Artist" } }],
    }],
  }) as any;
  try {
    const refreshed = await RefreshArtistService.refreshArtist(artistMbid);
    await RefreshArtistService.matchArtistProviders(artistMbid, artistMbid, {}, refreshed.shouldHydrateCatalog);
  } finally {
    manager.getAllStreamingProviders = originalGetAll;
    catalogProviderRegistry.getActive = originalGetActive;
  }

  assert.deepEqual(asked, ["videos"]);
  assert.deepEqual(
    dbModule.db.prepare("SELECT title FROM Recordings WHERE artist_metadata_id = ? AND is_video = 1").pluck().all(artist.id),
    ["Fresh Song"],
  );
});

test("every refresh reads the artist's own albums at the service, but not the tracks it has, also when the list has no track count (Deezer) (#152)", async () => {
  const artistMbid = "91919191-9191-4191-8191-919191919191";
  const rgMbid = "a1a1a1a1-a1a1-41a1-81a1-a1a1a1a1a1a1";
  const editionMbid = "b1b1b1b1-b1b1-41b1-81b1-b1b1b1b1b1b1";

  const artistRow = dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name) VALUES (?, 'Catalog TTL Artist') RETURNING id
  `).get(artistMbid) as { id: number };
  const rg = dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type, first_release_date)
    VALUES (?, ?, 'Established Album', 'Album', '2021-06-15') RETURNING id
  `).get(rgMbid, artistMbid) as { id: number };
  const edition = dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_mbid, title, status, date, media_count, track_count)
    VALUES (?, ?, ?, ?, 'Established Album', 'Official', '2021-06-15', 1, 2) RETURNING id
  `).get(editionMbid, rg.id, rgMbid, artistMbid) as { id: number };

  const providerId = "deezer-ttl-test";
  const artistItem = dbModule.db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title)
    VALUES (?, 'artist', 'deezer-artist-1', 'Catalog TTL Artist') RETURNING id
  `).get(providerId) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ProviderArtistMatches (
      provider_artist_item_id, artist_id, match_state, decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(artistItem.id, artistRow.id);

  // Materialize the release and its 2 tracks as fresh (checked 2 days ago)
  const twoDaysAgoIso = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
  const releaseItem = dbModule.db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, checked_at, updated_at)
    VALUES (?, 'release', 'deezer-album-1', 'Established Album', ?, ?) RETURNING id
  `).get(providerId, twoDaysAgoIso, twoDaysAgoIso) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ProviderEditionMatches (
      provider_edition_item_id, edition_id, relation, match_state,
      decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, 'exact', 'accepted', 'automatic', 1, 'test', 1)
  `).run(releaseItem.id, edition.id);

  for (const pos of [1, 2]) {
    const trackItem = dbModule.db.prepare(`
      INSERT INTO ProviderItems (provider, entity_type, provider_id, title, duration_ms, updated_at)
      VALUES (?, 'track', ?, ?, 200000, ?) RETURNING id
    `).get(providerId, `deezer-track-${pos}`, `Track ${pos}`, twoDaysAgoIso) as { id: number };
    dbModule.db.prepare(`
      INSERT INTO ProviderEditionMembers (provider_edition_item_id, member_item_id, medium_position, position, contextual_title, contextual_duration_ms)
      VALUES (?, ?, 1, ?, ?, 200000)
    `).run(releaseItem.id, trackItem.id, pos, `Track ${pos}`);
  }

  let listAlbumsCalls = 0;
  let getAlbumTracksCalls = 0;
  const provider = {
    id: providerId,
    name: "Deezer TTL Test",
    capabilities: { musicVideos: false },
    getArtistAlbums: async () => {
      listAlbumsCalls++;
      // Like Deezer's /artist/{id}/albums, omit trackCount (null -> num_tracks = 0)
      return [{
        providerId: "deezer-album-1",
        title: "Established Album",
        artist: { providerId: "deezer-artist-1", name: "Catalog TTL Artist" },
        releaseDate: "2021-06-15",
        trackCount: null,
        type: "ALBUM",
      }];
    },
    getAlbumTracks: async () => {
      getAlbumTracksCalls++;
      return [];
    },
    getAuthStatus: async () => ({
      connected: true,
      tokenExpired: false,
      refreshTokenExpired: false,
      hoursUntilExpiry: 24,
      canAccessShell: true,
      canAccessLocalLibrary: false,
      remoteCatalogAvailable: true,
      canAuthenticate: true,
    }),
  } as any;

  const manager = providersModule.streamingProviderManager as any;
  const originalGetAll = manager.getAllStreamingProviders;
  manager.getAllStreamingProviders = () => [provider];

  try {
    await refreshServiceModule.RefreshArtistService.matchArtistProviders(artistMbid, artistMbid, {}, true);
    assert.equal(listAlbumsCalls, 1, "a match does not mean that the list was read: a barcode or another artist can bring one");
    assert.equal(getAlbumTracksCalls, 0, "the tracks were read two days ago");

    // A tracklist with a song that did not play is read again: it may play by now.
    const seventyDaysAgoIso = new Date(Date.now() - 70 * 24 * 60 * 60 * 1000).toISOString();
    dbModule.db.prepare("UPDATE ProviderItems SET checked_at = ?, updated_at = ? WHERE id = ?")
      .run(seventyDaysAgoIso, seventyDaysAgoIso, releaseItem.id);
    dbModule.db.prepare("UPDATE ProviderItems SET availability = 'unavailable' WHERE provider = ? AND provider_id = 'deezer-track-2'")
      .run(providerId);
    await refreshServiceModule.RefreshArtistService.matchArtistProviders(artistMbid, artistMbid, {}, true);
    assert.equal(getAlbumTracksCalls, 1);

    dbModule.db.prepare("UPDATE ProviderItems SET availability = 'available' WHERE provider = ?").run(providerId);
    dbModule.db.prepare("INSERT INTO ProviderItems (provider, entity_type, provider_id, title) VALUES (?, 'video', 'deezer-track-1', 'Track 1')")
      .run(providerId);
    await refreshServiceModule.RefreshArtistService.matchArtistProviders(artistMbid, artistMbid, {}, true);
    assert.equal(getAlbumTracksCalls, 2, "a track that is the music video is not the song, so the album is read again");
  } finally {
    manager.getAllStreamingProviders = originalGetAll;
  }
});

test("a barcode that comes with the tracks tells two albums of one name apart, and is read once", async () => {
  const { db } = dbModule;
  const artistMbid = "61616161-6161-4161-8161-616161616161";
  const artist = db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, 'Namesake') RETURNING id").get(artistMbid) as { id: number };
  const recording = db.prepare("INSERT INTO Recordings (mbid, title, length_ms, artist_metadata_id) VALUES ('namesake-recording', 'Song', 200000, ?) RETURNING id")
    .get(artist.id) as { id: number };
  for (const [name, barcode] of [["first", "886444593021"], ["second", "827969027226"]]) {
    const rg = db.prepare(`
      INSERT INTO Albums (mbid, artist_metadata_id, artist_mbid, title, primary_type, first_release_date)
      VALUES (?, ?, ?, 'Namesake', 'Album', '1997') RETURNING id
    `).get(`namesake-rg-${name}`, artist.id, artistMbid) as { id: number };
    const edition = db.prepare(`
      INSERT INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_mbid, title, status, date, media_count, track_count, barcode)
      VALUES (?, ?, ?, ?, 'Namesake', 'Official', '1997', 1, 1, ?) RETURNING id
    `).get(`namesake-edition-${name}`, rg.id, `namesake-rg-${name}`, artistMbid, barcode) as { id: number };
    db.prepare(`
      INSERT INTO Tracks (mbid, album_edition_id, release_mbid, recording_id, recording_mbid, title, medium_position, position, length_ms)
      VALUES (?, ?, ?, ?, 'namesake-recording', 'Song', 1, 1, 200000)
    `).run(`namesake-track-${name}`, edition.id, `namesake-edition-${name}`, recording.id);
  }
  const artistItem = db.prepare("INSERT INTO ProviderItems (provider, entity_type, provider_id, title) VALUES ('namesake-provider', 'artist', 'n-artist', 'Namesake') RETURNING id").get() as { id: number };
  db.prepare(`
    INSERT INTO ProviderArtistMatches (provider_artist_item_id, artist_id, match_state, decision_source, confidence, method, matcher_version)
    VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(artistItem.id, artist.id);
  // Stored by an earlier version, which did not keep the barcode.
  const release = db.prepare("INSERT INTO ProviderItems (provider, entity_type, provider_id, title) VALUES ('namesake-provider', 'release', 'n-album', 'Namesake') RETURNING id").get() as { id: number };
  const track = db.prepare("INSERT INTO ProviderItems (provider, entity_type, provider_id, title, duration_ms, availability) VALUES ('namesake-provider', 'track', 'n-track', 'Song', 200000, 'available') RETURNING id").get() as { id: number };
  db.prepare("INSERT INTO ProviderEditionMembers (provider_edition_item_id, member_item_id, medium_position, position, contextual_title, contextual_duration_ms) VALUES (?, ?, 1, 1, 'Song', 200000)")
    .run(release.id, track.id);

  let tracksRead = 0;
  const album = { providerId: "n-album", title: "Namesake", artist: { providerId: "n-artist", name: "Namesake" }, releaseDate: "1997", trackCount: 1, type: "ALBUM", upc: null };
  const provider = {
    id: "namesake-provider",
    name: "Namesake provider",
    capabilities: { musicVideos: false },
    getArtistAlbums: async () => [album],
    getAlbumsByBarcode: async () => [],
    getAlbumTracks: async () => {
      tracksRead += 1;
      return [{ providerId: "n-track", title: "Song", artist: album.artist, album: { ...album, upc: "827969027226" }, duration: 200, trackNumber: 1, volumeNumber: 1 }];
    },
    getAuthStatus: async () => ({ connected: true, tokenExpired: false, refreshTokenExpired: false, hoursUntilExpiry: 24,
      canAccessShell: true, canAccessLocalLibrary: false, remoteCatalogAvailable: true, canAuthenticate: true }),
  } as any;
  const manager = providersModule.streamingProviderManager as any;
  const originalGetAll = manager.getAllStreamingProviders;
  manager.getAllStreamingProviders = () => [provider];
  try {
    await refreshServiceModule.RefreshArtistService.matchArtistProviders(artistMbid, artistMbid, {}, true);
    await refreshServiceModule.RefreshArtistService.matchArtistProviders(artistMbid, artistMbid, {}, true);
  } finally {
    manager.getAllStreamingProviders = originalGetAll;
  }
  assert.deepEqual(db.prepare(`
    SELECT edition.mbid FROM ProviderEditionMatches match JOIN AlbumEditions edition ON edition.id = match.edition_id
    WHERE match.provider_edition_item_id = ? AND match.match_state = 'accepted'
  `).pluck().all(release.id), ["namesake-edition-second"]);
  assert.equal(tracksRead, 1);
});

test("a match that was stored without its artist is looked up once, and leaves when somebody else made it or the service took it down", async () => {
  const { db } = dbModule;
  const artistMbid = "71717171-7171-4171-8171-717171717171";
  const { PROVIDER_TRACK_MATCHER_VERSION } = await import("./provider-track-matcher.js");
  const artist = db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, 'Real Singer') RETURNING id").get(artistMbid) as { id: number };
  const rg = db.prepare(`
    INSERT INTO Albums (mbid, artist_metadata_id, artist_mbid, title, primary_type) VALUES ('nameless-rg', ?, ?, 'Hit', 'Single') RETURNING id
  `).get(artist.id, artistMbid) as { id: number };
  const edition = db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_mbid, title, status, media_count, track_count)
    VALUES ('nameless-edition', ?, 'nameless-rg', ?, 'Hit', 'Official', 1, 1) RETURNING id
  `).get(rg.id, artistMbid) as { id: number };
  const recording = db.prepare("INSERT INTO Recordings (mbid, title, length_ms, artist_metadata_id) VALUES ('nameless-recording', 'Hit', 200000, ?) RETURNING id")
    .get(artist.id) as { id: number };
  const canonicalTrack = db.prepare(`
    INSERT INTO Tracks (mbid, album_edition_id, release_mbid, recording_id, recording_mbid, title, medium_position, position, length_ms)
    VALUES ('nameless-track', ?, 'nameless-edition', ?, 'nameless-recording', 'Hit', 1, 1, 200000) RETURNING id
  `).get(edition.id, recording.id) as { id: number };
  const store = (id: string) => {
    const release = db.prepare("INSERT INTO ProviderItems (provider, entity_type, provider_id, title) VALUES ('nameless-provider', 'release', ?, 'Hit') RETURNING id").get(id) as { id: number };
    const track = db.prepare("INSERT INTO ProviderItems (provider, entity_type, provider_id, title, duration_ms, availability) VALUES ('nameless-provider', 'track', ?, 'Hit', 200000, 'available') RETURNING id").get(`${id}-track`) as { id: number };
    const member = db.prepare("INSERT INTO ProviderEditionMembers (provider_edition_item_id, member_item_id, medium_position, position, contextual_title, contextual_duration_ms) VALUES (?, ?, 1, 1, 'Hit', 200000) RETURNING id").get(release.id, track.id) as { id: number };
    const match = db.prepare(`
      INSERT INTO ProviderEditionMatches (provider_edition_item_id, edition_id, relation, match_state, decision_source, confidence, method, matcher_version)
      VALUES (?, ?, 'exact', 'accepted', 'automatic', 1, 'test', ?) RETURNING id
    `).get(release.id, edition.id, PROVIDER_TRACK_MATCHER_VERSION) as { id: number };
    db.prepare(`
      INSERT INTO ProviderTrackMatches (provider_edition_match_id, provider_edition_member_id, provider_track_item_id, track_id, recording_id, match_state, decision_source, confidence, method, matcher_version)
      VALUES (?, ?, ?, ?, ?, 'accepted', 'automatic', 1, 'test', ?)
    `).run(match.id, member.id, track.id, canonicalTrack.id, recording.id, PROVIDER_TRACK_MATCHER_VERSION);
  };
  store("real");
  store("cover");
  store("gone");
  const asked: string[] = [];
  const provider = {
    id: "nameless-provider",
    name: "Nameless",
    capabilities: { musicVideos: false },
    search: async () => ({ artists: [], albums: [], tracks: [], videos: [] }),
    getAlbum: async (id: string) => {
      asked.push(id);
      if (id === "gone") throw Object.assign(new Error("request failed (404)"), { status: 404 });
      const name = id === "real" ? "Real Singer" : "Somebody Else";
      return { providerId: id, title: "Hit", artist: { providerId: `artist-${id}`, name }, trackCount: 1, type: "SINGLE" };
    },
    getAlbumTracks: async () => { throw new Error("the tracks are stored"); },
    searchReleaseGroup: async () => [],
    getAuthStatus: async () => ({ connected: true, tokenExpired: false, refreshTokenExpired: false, hoursUntilExpiry: 24,
      canAccessShell: true, canAccessLocalLibrary: false, remoteCatalogAvailable: true, canAuthenticate: true }),
  } as any;
  const manager = providersModule.streamingProviderManager as any;
  const originalGetAll = manager.getAllStreamingProviders;
  manager.getAllStreamingProviders = () => [provider];
  try {
    await refreshServiceModule.RefreshArtistService.matchArtistProviders(artistMbid, artistMbid, {}, true);
    await refreshServiceModule.RefreshArtistService.matchArtistProviders(artistMbid, artistMbid, {}, true);
  } finally {
    manager.getAllStreamingProviders = originalGetAll;
  }
  assert.deepEqual(asked.sort(), ["cover", "gone", "real"]);
  assert.deepEqual(db.prepare(`
    SELECT item.provider_id FROM ProviderEditionMatches match JOIN ProviderItems item ON item.id = match.provider_edition_item_id
    WHERE match.edition_id = ? AND match.match_state = 'accepted' AND item.availability <> 'unavailable'
  `).pluck().all(edition.id), ["real"]);
  assert.equal(db.prepare("SELECT availability FROM ProviderItems WHERE provider = 'nameless-provider' AND provider_id = 'gone'").pluck().get(), "unavailable");
});

test("Various Artists guard blocks wholesale album ingestion in upsertMusicBrainzArtist and servarrMetadata.syncArtist (#179)", async () => {
  const { servarrMetadata } = await import("../metadata/servarr-metadata.js");
  const { catalogProviderRegistry } = await import("../catalog/index.js");
  const vaMbid = "89ad4ac3-39f7-470e-963a-56509c546377";

  const originalGetActive = catalogProviderRegistry.getActive.bind(catalogProviderRegistry);
  let providerGetArtistCalls = 0;
  catalogProviderRegistry.getActive = () => ({
    id: "test-catalog",
    getArtist: async () => {
      providerGetArtistCalls += 1;
      throw new Error("should not query catalog provider for Various Artists");
    },
  }) as any;

  try {
    await assert.rejects(
      () => refreshServiceModule.RefreshArtistService.upsertMusicBrainzArtist(vaMbid),
      /Cannot monitor 'Various Artists'/,
    );
    const stub = await servarrMetadata.syncArtist(vaMbid);
    assert.equal(stub.artistname, "Various Artists");
    assert.deepEqual(stub.Albums, []);
    assert.equal(providerGetArtistCalls, 0, "catalog provider must never be queried for 286k VA albums");
    const vaAlbums = dbModule.db.prepare("SELECT COUNT(*) AS n FROM Albums WHERE artist_mbid = ?").get(vaMbid) as { n: number };
    assert.equal(vaAlbums.n, 0);
  } finally {
    catalogProviderRegistry.getActive = originalGetActive;
  }
});

test("RefreshArtist respects primary_only credited_scope and skips hydrating excluded release types (#179)", async () => {
  const { servarrMetadata } = await import("../metadata/servarr-metadata.js");
  const { MusicBrainzArtistCreditService } = await import("../metadata/musicbrainz-artist-credit-service.js");
  const { updateConfig } = await import("../config/config.js");
  updateConfig("filtering", {
    include_album: true,
    include_single: true,
    include_compilation: false,
  });

  const artistMbid = "90909090-9090-4090-8090-909090909090";
  const collabOwnerMbid = "91919191-9191-4191-8191-919191919191";
  const artistRow = dbModule.db.prepare(
    "INSERT INTO ArtistMetadata (mbid, name) VALUES (?, 'Primary Only Artist') RETURNING id",
  ).get(artistMbid) as { id: number };
  dbModule.db.prepare(
    "INSERT INTO ArtistMetadata (mbid, name) VALUES (?, 'Collab Owner')",
  ).run(collabOwnerMbid);
  const stereoLib = dbModule.db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number };
  dbModule.db.prepare(`
    INSERT INTO LibraryArtists (library_id, artist_metadata_id, policy, credited_scope)
    VALUES (?, ?, 'all', 'primary_only')
  `).run(stereoLib.id, artistRow.id);

  // Seed one included studio album, one excluded compilation, and one credited collaboration.
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type, secondary_types) VALUES
      ('rg-studio-keep', ?, 'Studio Album', 'Album', '[]'),
      ('rg-comp-skip', ?, 'Excluded Comp', 'Album', '["Compilation"]'),
      ('rg-collab-skip', ?, 'Credited Collab', 'Single', '[]')
  `).run(artistMbid, artistMbid, collabOwnerMbid);
  const collabRg = dbModule.db.prepare("SELECT id FROM Albums WHERE mbid = 'rg-collab-skip'").get() as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ArtistReleaseGroups (artist_metadata_id, artist_mbid, release_group_id, release_group_mbid, relationship)
    VALUES (?, ?, ?, 'rg-collab-skip', 'credited')
  `).run(artistRow.id, artistMbid, collabRg.id);

  const originalSyncArtist = servarrMetadata.syncArtist;
  const originalSyncReleaseGroups = servarrMetadata.syncArtistReleaseGroups;
  const originalSyncCredited = MusicBrainzArtistCreditService.syncCreditedReleaseGroupsForArtist;
  const originalRefreshMeta = refreshServiceModule.RefreshArtistService.refreshArtistMetadata;
  let creditedSyncCalls = 0;
  let hydratedMbids: string[] = [];

  (refreshServiceModule.RefreshArtistService as any).refreshArtistMetadata = async () => undefined;
  servarrMetadata.syncArtist = async () => ({ id: artistMbid, artistname: "Primary Only Artist", sortname: "Primary Only Artist", images: [], Albums: [] });
  (MusicBrainzArtistCreditService as any).syncCreditedReleaseGroupsForArtist = async () => {
    creditedSyncCalls += 1;
    return { releaseGroups: 0, artists: 0, artistMbids: [] };
  };
  servarrMetadata.syncArtistReleaseGroups = async (_artistMbid: string, mbids: string[]) => {
    hydratedMbids = [...mbids];
  };

  try {
    await refreshServiceModule.RefreshArtistService.refreshArtist(artistMbid, { forceUpdate: true });
  } finally {
    (refreshServiceModule.RefreshArtistService as any).refreshArtistMetadata = originalRefreshMeta;
    servarrMetadata.syncArtist = originalSyncArtist;
    servarrMetadata.syncArtistReleaseGroups = originalSyncReleaseGroups;
    (MusicBrainzArtistCreditService as any).syncCreditedReleaseGroupsForArtist = originalSyncCredited;
  }

  assert.equal(creditedSyncCalls, 0, "primary_only artists must not run syncCreditedReleaseGroupsForArtist");
  assert.deepEqual(hydratedMbids, ["rg-studio-keep"], "only included primary release groups are hydrated");
});

test("a catalogue that answers per album is asked for new and due albums, unless the user asks for a refresh", async () => {
  const { CommandTrigger } = await import("../commands/command-trigger.js");
  const { servarrMetadata } = await import("../metadata/servarr-metadata.js");
  const { catalogProviderRegistry } = await import("../catalog/index.js");
  const { db } = dbModule;
  const artistMbid = "aaaa1111-1111-4111-8111-11111111a060";
  const service = refreshServiceModule.RefreshArtistService as any;
  const original = { active: catalogProviderRegistry.getActive, artist: servarrMetadata.syncArtist, albums: servarrMetadata.syncArtistReleaseGroups, meta: service.refreshArtistMetadata };
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, 'Sixty Albums')").run(artistMbid);
  db.prepare("INSERT INTO LibraryArtists (library_id, artist_metadata_id) SELECT (SELECT MIN(id) FROM Libraries), id FROM ArtistMetadata WHERE mbid = ?").run(artistMbid);
  const album = db.prepare("INSERT INTO Albums (mbid, artist_mbid, title, primary_type, secondary_types, first_release_date, content_hash) VALUES (?, ?, 'Album', 'Album', '[]', '1987-03-09', ?)");
  for (let index = 0; index < 60; index++) album.run(`rg-sixty-${index}`, artistMbid, "stored");
  album.run("rg-sixty-new", artistMbid, null);

  let asked: string[] = [];
  let answersInBatches = false;
  catalogProviderRegistry.getActive = () => (answersInBatches ? { getReleaseGroupDetails: async () => [] } : {}) as any;
  servarrMetadata.syncArtist = async () => ({ id: artistMbid, artistname: "Sixty Albums", sortname: "Sixty Albums", images: [], Albums: [] });
  servarrMetadata.syncArtistReleaseGroups = async (_artist: string, mbids: string[]) => { asked = [...mbids]; };
  service.refreshArtistMetadata = async () => undefined;
  const refresh = async (options: object) => {
    db.prepare("UPDATE LibraryArtists SET metadata_last_checked_at = datetime('now', '-40 days') WHERE artist_metadata_id = (SELECT id FROM ArtistMetadata WHERE mbid = ?)").run(artistMbid);
    await service.refreshArtist(artistMbid, options);
    return asked.length;
  };
  try {
    assert.equal(await refresh({}), 41, "forty of the sixty stored albums in forty days, and the new one");
    assert.ok(asked.includes("rg-sixty-new"));
    assert.equal(await refresh({ trigger: CommandTrigger.Manual }), 61);
    answersInBatches = true;
    assert.equal(await refresh({}), 61);
  } finally {
    catalogProviderRegistry.getActive = original.active;
    servarrMetadata.syncArtist = original.artist;
    servarrMetadata.syncArtistReleaseGroups = original.albums;
    service.refreshArtistMetadata = original.meta;
  }
});

test("the few searches a service allows go to the albums that no service has yet", async () => {
  const { ProviderRateLimitError } = await import("../providers/provider-request-state.js");
  const artistMbid = "aaaa1111-1111-4111-8111-11111111a001";
  const ownerMbid = "bbbb2222-2222-4222-8222-22222222a001";
  const { db } = dbModule;
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, 'Searcher'), (?, 'Owner')").run(artistMbid, ownerMbid);
  const artist = db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = ?").get(artistMbid) as { id: number };
  const addAlbum = (title: string, date: string, suffix: string, albumArtist = ownerMbid) => {
    const rgMbid = `cccc3333-3333-4333-8333-33333333${suffix}`;
    const rg = db.prepare(`
      INSERT INTO Albums (mbid, artist_mbid, title, primary_type, first_release_date)
      VALUES (?, ?, ?, 'Single', ?) RETURNING id
    `).get(rgMbid, albumArtist, title, date) as { id: number };
    const edition = db.prepare(`
      INSERT INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_mbid, title, status, date, media_count, track_count)
      VALUES (?, ?, ?, ?, ?, 'Official', ?, 1, 1) RETURNING id
    `).get(`dddd4444-4444-4444-8444-44444444${suffix}`, rg.id, rgMbid, albumArtist, title, date) as { id: number };
    db.prepare(`
      INSERT INTO ArtistReleaseGroups (artist_metadata_id, artist_mbid, release_group_id, release_group_mbid, relationship)
      VALUES (?, ?, ?, ?, 'credited')
    `).run(artist.id, artistMbid, rg.id, rgMbid);
    return edition.id;
  };
  const onDeezer = addAlbum("New, on Deezer", "2026-11-20", "a001");
  addAlbum("Old, nowhere", "1999-01-01", "a002");
  const withBarcode = addAlbum("Older, found by its barcode", "1998-01-01", "a003");
  db.prepare("UPDATE AlbumEditions SET barcode = '602445489220' WHERE id = ?").run(withBarcode);
  db.prepare("UPDATE AlbumEditions SET barcode = '602445489221' WHERE title = 'Old, nowhere'").run();
  const own = addAlbum("Their own, not on their page", "2001-01-01", "a004", artistMbid);
  db.prepare("UPDATE AlbumEditions SET barcode = '886448084877' WHERE id = ?").run(own);
  const item = db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title)
    VALUES ('deezer', 'release', 'search-order', 'New, on Deezer') RETURNING id
  `).get() as { id: number };
  db.prepare(`
    INSERT INTO ProviderEditionMatches (
      provider_edition_item_id, edition_id, relation, match_state, decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, 'exact', 'accepted', 'automatic', 1, 'test', 1)
  `).run(item.id, onDeezer);

  const searched: string[] = [];
  const lookedUp: string[] = [];
  let busy = true;
  const provider = {
    id: "tidal",
    name: "TIDAL",
    getAlbumsByBarcode: async (barcodes: string[]) => {
      if (busy) {
        busy = false;
        throw new ProviderRateLimitError("tidal", Date.now() + 100);
      }
      lookedUp.push(...barcodes);
      return [{
        providerId: "by-barcode", title: "Older, found by its barcode", artist: { providerId: "1", name: "Owner" },
        releaseDate: "1998-01-01", trackCount: 1, volumeCount: 1, type: "SINGLE", quality: "LOSSLESS", upc: "00602445489220",
      }];
    },
    searchReleaseGroup: async (query: { releaseGroupTitle: string }) => {
      searched.push(query.releaseGroupTitle);
      throw new ProviderRateLimitError("tidal", Date.now() + 20_000);
    },
  };
  const start = Date.now();
  const offers = await (refreshServiceModule.RefreshArtistService as any)
    .searchCanonicalCollaborationOffers(provider, artistMbid, false);
  assert.deepEqual(lookedUp.sort(), ["602445489220", "886448084877"], "a barcode with a typing error would make TIDAL refuse them all");
  assert.deepEqual(offers.albums.map((album: { provider_id: string }) => album.provider_id), ["by-barcode"]);
  assert.deepEqual(searched, ["Their own, not on their page"], "the rest is for the next refresh");
  assert.ok(Date.now() - start < 5_000, "the refresh does not wait before a search by title");
});

test("a release marked unavailable after a 404 becomes available again when the service lists it", async () => {
  const { db } = dbModule;
  const artistMbid = "72727272-7272-4272-8272-727272727272";
  const { PROVIDER_TRACK_MATCHER_VERSION } = await import("./provider-track-matcher.js");
  const artist = db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, 'Relist Singer') RETURNING id").get(artistMbid) as { id: number };
  const rg = db.prepare(`
    INSERT INTO Albums (mbid, artist_metadata_id, artist_mbid, title, primary_type) VALUES ('relist-rg', ?, ?, 'Comeback', 'Single') RETURNING id
  `).get(artist.id, artistMbid) as { id: number };
  const edition = db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_mbid, title, status, media_count, track_count)
    VALUES ('relist-edition', ?, 'relist-rg', ?, 'Comeback', 'Official', 1, 1) RETURNING id
  `).get(rg.id, artistMbid) as { id: number };
  const recording = db.prepare("INSERT INTO Recordings (mbid, title, length_ms, artist_metadata_id) VALUES ('relist-recording', 'Comeback', 200000, ?) RETURNING id")
    .get(artist.id) as { id: number };
  const canonicalTrack = db.prepare(`
    INSERT INTO Tracks (mbid, album_edition_id, release_mbid, recording_id, recording_mbid, title, medium_position, position, length_ms)
    VALUES ('relist-track', ?, 'relist-edition', ?, 'relist-recording', 'Comeback', 1, 1, 200000) RETURNING id
  `).get(edition.id, recording.id) as { id: number };

  const providerId = "relist-provider";
  const artistItem = db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title)
    VALUES (?, 'artist', 'relist-artist', 'Relist Singer') RETURNING id
  `).get(providerId) as { id: number };
  db.prepare(`
    INSERT INTO ProviderArtistMatches (
      provider_artist_item_id, artist_id, match_state, decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(artistItem.id, artist.id);

  const release = db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, availability)
    VALUES (?, 'release', 'gone-then-back', 'Comeback', 'available') RETURNING id
  `).get(providerId) as { id: number };
  const track = db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, duration_ms, availability)
    VALUES (?, 'track', 'gone-then-back-track', 'Comeback', 200000, 'available') RETURNING id
  `).get(providerId) as { id: number };
  const member = db.prepare(`
    INSERT INTO ProviderEditionMembers (provider_edition_item_id, member_item_id, medium_position, position, contextual_title, contextual_duration_ms)
    VALUES (?, ?, 1, 1, 'Comeback', 200000) RETURNING id
  `).get(release.id, track.id) as { id: number };
  const match = db.prepare(`
    INSERT INTO ProviderEditionMatches (provider_edition_item_id, edition_id, relation, match_state, decision_source, confidence, method, matcher_version)
    VALUES (?, ?, 'exact', 'accepted', 'automatic', 1, 'test', ?) RETURNING id
  `).get(release.id, edition.id, PROVIDER_TRACK_MATCHER_VERSION) as { id: number };
  db.prepare(`
    INSERT INTO ProviderTrackMatches (provider_edition_match_id, provider_edition_member_id, provider_track_item_id, track_id, recording_id, match_state, decision_source, confidence, method, matcher_version)
    VALUES (?, ?, ?, ?, ?, 'accepted', 'automatic', 1, 'test', ?)
  `).run(match.id, member.id, track.id, canonicalTrack.id, recording.id, PROVIDER_TRACK_MATCHER_VERSION);

  db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, availability, availability_reason)
    VALUES (?, 'release', 'download-blocked', 'Blocked Album', 'unavailable', 'Confirmed unavailable: Failed to dl')
  `).run(providerId);

  let relisted = false;
  const provider = {
    id: providerId,
    name: "Relist Provider",
    capabilities: { musicVideos: false },
    getArtistAlbums: async () => relisted
      ? [
          {
            providerId: "gone-then-back",
            title: "Comeback",
            artist: { providerId: "relist-artist", name: "Relist Singer" },
            trackCount: 1,
            type: "SINGLE",
          },
          {
            providerId: "download-blocked",
            title: "Blocked Album",
            artist: { providerId: "relist-artist", name: "Relist Singer" },
            trackCount: 1,
            type: "ALBUM",
          },
        ]
      : [],
    getAlbum: async (id: string) => {
      if (id === "gone-then-back") throw Object.assign(new Error("request failed (404)"), { status: 404 });
      throw new Error(`unexpected getAlbum(${id})`);
    },
    getAlbumTracks: async () => [],
    searchReleaseGroup: async () => [],
    getAuthStatus: async () => ({
      connected: true,
      tokenExpired: false,
      refreshTokenExpired: false,
      hoursUntilExpiry: 24,
      canAccessShell: true,
      canAccessLocalLibrary: false,
      remoteCatalogAvailable: true,
      canAuthenticate: true,
    }),
  } as any;

  const manager = providersModule.streamingProviderManager as any;
  const originalGetAll = manager.getAllStreamingProviders;
  manager.getAllStreamingProviders = () => [provider];
  try {
    await refreshServiceModule.RefreshArtistService.matchArtistProviders(artistMbid, artistMbid, {}, true);
    assert.deepEqual(
      db.prepare("SELECT availability, availability_reason FROM ProviderItems WHERE id = ?").get(release.id),
      { availability: "unavailable", availability_reason: "Confirmed unavailable: no longer on Relist Provider" },
    );

    relisted = true;
    await refreshServiceModule.RefreshArtistService.matchArtistProviders(artistMbid, artistMbid, {}, true);
    assert.deepEqual(
      db.prepare("SELECT availability, availability_reason FROM ProviderItems WHERE id = ?").get(release.id),
      { availability: "available", availability_reason: null },
    );
    assert.deepEqual(
      db.prepare(`
        SELECT item.provider_id FROM ProviderEditionMatches m
        JOIN ProviderItems item ON item.id = m.provider_edition_item_id
        WHERE m.edition_id = ? AND m.match_state = 'accepted' AND item.availability <> 'unavailable'
      `).pluck().all(edition.id),
      ["gone-then-back"],
    );
    assert.deepEqual(
      db.prepare("SELECT availability, availability_reason FROM ProviderItems WHERE provider = ? AND provider_id = 'download-blocked'").get(providerId),
      { availability: "unavailable", availability_reason: "Confirmed unavailable: Failed to dl" },
    );
  } finally {
    manager.getAllStreamingProviders = originalGetAll;
  }
});

test("storeProviderAlbumOffers skips SQLite write locks for unchanged albums and chunks only dirty writes", async () => {
  const { db } = dbModule;
  const locks = await import("../commands/worker/sqlite-write-lock.js");
  const artistMbid = "73737373-7373-4373-8373-737373737373";
  const artist = db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, 'Prolific Artist') RETURNING id").get(artistMbid) as { id: number };
  const providerId = "tidal";
  const artistItem = db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title)
    VALUES (?, 'artist', 'prolific-artist', 'Prolific Artist') RETURNING id
  `).get(providerId) as { id: number };
  db.prepare(`
    INSERT INTO ProviderArtistMatches (
      provider_artist_item_id, artist_id, match_state, decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(artistItem.id, artist.id);

  const makeAlbums = (overrides: Record<number, { title?: string; qualityTags?: string[]; artistName?: string; artistId?: string }> = {}) =>
    Array.from({ length: 60 }, (_, idx) => {
      const override = overrides[idx];
      return {
        providerId: `prolific-album-${idx}`,
        title: override?.title ?? `Album ${idx}`,
        artist: {
          providerId: override?.artistId ?? "prolific-artist",
          name: override?.artistName ?? "Prolific Artist",
        },
        releaseDate: "2022-01-01",
        trackCount: 10,
        volumeCount: 1,
        type: "ALBUM",
        quality: "LOSSLESS",
        qualityTags: override?.qualityTags ?? ["LOSSLESS"],
      };
    });

  let currentAlbums = makeAlbums();
  const provider = {
    id: providerId,
    name: "TIDAL",
    capabilities: { musicVideos: false },
    getArtistAlbums: async () => currentAlbums,
    getAlbumTracks: async () => [],
    searchReleaseGroup: async () => [],
    getAuthStatus: async () => ({
      connected: true,
      tokenExpired: false,
      refreshTokenExpired: false,
      hoursUntilExpiry: 24,
      canAccessShell: true,
      canAccessLocalLibrary: false,
      remoteCatalogAvailable: true,
      canAuthenticate: true,
    }),
  } as any;

  const manager = providersModule.streamingProviderManager as any;
  const originalGetAll = manager.getAllStreamingProviders;
  manager.getAllStreamingProviders = () => [provider];
  const offerLocks = () => locks.takeSqliteWriteLockLabels().filter((label) => label === `provider-album-offers:${providerId}`);

  try {
    locks.captureSqliteWriteLockLabels(true);
    locks.takeSqliteWriteLockLabels();

    // First pass: 60 new albums written in chunks of 25 (3 chunks; artist already stored with matching title).
    await refreshServiceModule.RefreshArtistService.matchArtistProviders(artistMbid, artistMbid, {}, true);
    const firstLocks = offerLocks();
    assert.equal(firstLocks.length, 3, `expected 3 chunks of 25 for 60 new albums, got ${firstLocks.length}`);
    assert.equal(
      db.prepare("SELECT COUNT(*) FROM ProviderItems WHERE provider = ? AND entity_type = 'release'").pluck().get(providerId),
      60,
    );

    // Second pass: identical 60 albums acquire zero write locks.
    await refreshServiceModule.RefreshArtistService.matchArtistProviders(artistMbid, artistMbid, {}, true);
    assert.deepEqual(offerLocks(), [], "unchanged album offers must not acquire the SQLite write gate");

    // Third pass: 3 albums change (title, audio variants, credited artist); only those dirty rows write.
    currentAlbums = makeAlbums({
      0: { title: "Album 0 (Remastered)" },
      1: { qualityTags: ["LOSSLESS", "HIRES_LOSSLESS"] },
      2: { artistId: "guest-artist", artistName: "Guest Artist" },
    });
    await refreshServiceModule.RefreshArtistService.matchArtistProviders(artistMbid, artistMbid, {}, true);
    const deltaLocks = offerLocks();
    assert.ok(deltaLocks.length >= 1 && deltaLocks.length <= 2, `expected 1-2 small writes for 3 changed albums + 1 new artist, got ${deltaLocks.length}`);

    assert.equal(
      db.prepare("SELECT title FROM ProviderItems WHERE provider = ? AND provider_id = 'prolific-album-0'").pluck().get(providerId),
      "Album 0 (Remastered)",
    );
    assert.deepEqual(
      db.prepare(`
        SELECT v.variant_key, v.availability FROM ProviderItemAudioVariants v
        JOIN ProviderItems item ON item.id = v.provider_item_id
        WHERE item.provider = ? AND item.provider_id = 'prolific-album-1'
        ORDER BY v.variant_key
      `).all(providerId),
      [
        { variant_key: "stereo:hires-lossless", availability: "available" },
        { variant_key: "stereo:lossless", availability: "unavailable" },
      ],
    );
    assert.deepEqual(
      db.prepare(`
        SELECT c.credited_name FROM ProviderItemCredits c
        JOIN ProviderItems item ON item.id = c.item_id
        WHERE item.provider = ? AND item.provider_id = 'prolific-album-2'
        ORDER BY c.ordinal
      `).pluck().all(providerId),
      ["Guest Artist"],
    );

    // Fourth pass with the same updated 60 albums: zero write locks again.
    await refreshServiceModule.RefreshArtistService.matchArtistProviders(artistMbid, artistMbid, {}, true);
    assert.deepEqual(offerLocks(), [], "re-reading the updated offers must acquire zero write locks");
  } finally {
    locks.captureSqliteWriteLockLabels(false);
    manager.getAllStreamingProviders = originalGetAll;
  }
});
