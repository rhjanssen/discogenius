import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { AlbumRefreshLevel } from "./scan-types.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-refresh-album-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let refreshServiceModule: typeof import("./refresh-album-service.js");

before(async () => {
  dbModule = await import("../../database.js");
  dbModule.initDatabase();
  refreshServiceModule = await import("./refresh-album-service.js");
});

beforeEach(() => {
  dbModule.db.prepare("DELETE FROM ProviderItems").run();
  dbModule.db.prepare("DELETE FROM Tracks").run();
  dbModule.db.prepare("DELETE FROM Recordings").run();
  dbModule.db.prepare("DELETE FROM AlbumEditions").run();
  dbModule.db.prepare("DELETE FROM LibraryArtists").run();
  dbModule.db.prepare("DELETE FROM Albums").run();
  dbModule.db.prepare("DELETE FROM ArtistMetadata").run();
});

after(() => {
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("artist album upsert stores allowed provider supplements on catalog album and release rows", async () => {
  const artistMbid = "7808accb-6395-4b25-858c-678bbb73896b";
  const releaseGroupMbid = "11111111-1111-4111-8111-111111111111";
  const releaseMbid = "22222222-2222-4222-8222-222222222222";

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)").run(artistMbid, "Bastille");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title, primary_type) VALUES (?, ?, ?, ?)").run(releaseGroupMbid, artistMbid, "Canonical Album", "album");
  dbModule.db.prepare("INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, status) VALUES (?, ?, ?, ?, ?)").run(releaseMbid, releaseGroupMbid, artistMbid, "Canonical Album", "Official");

  await refreshServiceModule.RefreshAlbumService.upsertArtistAlbum(
    {
      provider_id: "provider-album-supplements",
      artist_id: "provider-artist",
      artist_name: "Bastille",
      title: "Canonical Album",
      version: null,
      release_date: "2024-02-03",
      type: "ALBUM",
      explicit: false,
      quality: "LOSSLESS",
      cover: "provider-cover-id",
      vibrant_color: "#112233",
      video_cover: "provider-video-cover-id",
      num_tracks: 1,
      num_volumes: 1,
      num_videos: 1,
      duration: 180,
      copyright: "(P) 2024 Example",
      upc: "123456789012",
      _mb_artist_mbid: artistMbid,
      _mb_release_group_match: {
        providerId: "provider-album-supplements",
        status: "verified",
        confidence: 1,
        method: "test",
        releaseMbid,
        releaseGroup: {
          mbid: releaseGroupMbid,
          title: "Canonical Album",
          primaryType: "Album",
          releases: [{ mbid: releaseMbid, title: "Canonical Album" }],
        },
        evidence: {
          providerTitle: "Canonical Album",
          matchedReleaseMbid: releaseMbid,
        },
      },
    },
    artistMbid,
    new Map(),
    { resolveMusicBrainz: false },
  );

  const album = dbModule.db.prepare(`
    SELECT cover_image_id, vibrant_color, video_cover
    FROM Albums
    WHERE mbid = ?
  `).get(releaseGroupMbid) as {
    cover_image_id: string | null;
    vibrant_color: string | null;
    video_cover: string | null;
  };
  assert.equal(album.cover_image_id, "provider-cover-id");
  assert.equal(album.vibrant_color, "#112233");
  assert.equal(album.video_cover, "provider-video-cover-id");

  const release = dbModule.db.prepare("SELECT barcode, copyright FROM AlbumEditions WHERE mbid = ?").get(releaseMbid) as {
    barcode: string | null;
    copyright: string | null;
  };
  assert.equal(release.barcode, null);
  assert.equal(release.copyright, "(P) 2024 Example");

  const item = dbModule.db.prepare("SELECT upc FROM ProviderItems WHERE provider = 'tidal' AND entity_type = 'release' AND provider_id = ?")
    .get("provider-album-supplements") as { upc: string | null };
  assert.equal(item.upc, "123456789012");
  
  const albumRow = dbModule.db.prepare("SELECT video_cover FROM Albums WHERE mbid = ?").get(releaseGroupMbid) as { video_cover: string | null };
  assert.equal(albumRow.video_cover, "provider-video-cover-id");
});

test("providerAlbumToAlbumMetadataRow keeps animated videoCover for catalog supplements", () => {
  const mapped = refreshServiceModule.providerAlbumToAlbumMetadataRow({
    providerId: "1440904699",
    title: "Motion Art Album",
    artist: { providerId: "1", name: "Artist" },
    cover: "still-cover-id",
    videoCover: "https://example.test/editorial-motion.m3u8",
    trackCount: 10,
  });

  assert.equal(mapped.cover, "still-cover-id");
  assert.equal(mapped.video_cover, "https://example.test/editorial-motion.m3u8");
  assert.equal(mapped.videoCover, "https://example.test/editorial-motion.m3u8");
});

test("providerAlbumToAlbumMetadataRow preserves tri-state explicitness and qualityTags", () => {
  const dummyArtist = { providerId: "artist-1", name: "Test Artist" };

  const nullExplicit = refreshServiceModule.providerAlbumToAlbumMetadataRow({
    providerId: "1", title: "Null Explicit Album", artist: dummyArtist, explicit: null,
  });
  assert.equal(nullExplicit.explicit, null);

  const undefinedExplicitNoRaw = refreshServiceModule.providerAlbumToAlbumMetadataRow({
    providerId: "2", title: "Undefined Explicit Album", artist: dummyArtist,
  });
  assert.equal(undefinedExplicitNoRaw.explicit, null);

  const undefinedExplicitWithRawFalse = refreshServiceModule.providerAlbumToAlbumMetadataRow({
    providerId: "3", title: "Raw Clean Album", artist: dummyArtist, raw: { provider_id: "3", explicit: false },
  });
  assert.equal(undefinedExplicitWithRawFalse.explicit, false);

  const falseExplicit = refreshServiceModule.providerAlbumToAlbumMetadataRow({
    providerId: "4", title: "Clean Album", artist: dummyArtist, explicit: false,
  });
  assert.equal(falseExplicit.explicit, false);

  const trueExplicit = refreshServiceModule.providerAlbumToAlbumMetadataRow({
    providerId: "5", title: "Explicit Album", artist: dummyArtist, explicit: true,
  });
  assert.equal(trueExplicit.explicit, true);

  const appleQualityTags = refreshServiceModule.providerAlbumToAlbumMetadataRow({
    providerId: "6", title: "Apple Album", artist: dummyArtist, qualityTags: ["LOSSLESS", "DOLBY_ATMOS"],
  });
  assert.deepEqual(appleQualityTags.qualityTags, ["LOSSLESS", "DOLBY_ATMOS"]);
});

test("album track scan stores provider track offers linked to the selected canonical release tracks", async () => {
  const { streamingProviderManager } = await import("../providers/index.js");
  const artistMbid = "7808accb-6395-4b25-858c-678bbb73896b";
  const releaseGroupMbid = "11111111-1111-4111-8111-111111111111";
  const releaseMbid = "22222222-2222-4222-8222-222222222222";
  const recordingMbid = "33333333-3333-4333-8333-333333333333";
  const trackMbid = "44444444-4444-4444-8444-444444444444";

  streamingProviderManager.registerStreamingProvider({
    id: "fake",
    name: "Fake provider",
    capabilities: {
      catalogSearch: true,
      artistCatalog: true,
      followedArtists: false,
      audioPreviews: false,
      audioDownloads: true,
      lossyStereo: true,
      losslessStereo: true,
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
    async search() { return { artists: [], albums: [], tracks: [], videos: [] }; },
    async getArtist() { throw new Error("not used"); },
    async getArtistAlbums() { return []; },
    async getAlbum() { throw new Error("not used"); },
    async getTrack() { throw new Error("not used"); },
    async getAlbumTracks() {
      return [{
        providerId: "provider-track-1",
        title: "Track One",
        duration: 180,
        trackNumber: 1,
        volumeNumber: 1,
        isrc: "USABC240001",
        copyright: "(P) 2024 Track",
        replayGain: -8.4,
        peak: 0.97,
        popularity: 56,
        quality: "LOSSLESS",
        url: "https://example.test/tracks/provider-track-1",
        artist: { providerId: "fake-artist", name: "Bastille" },
        // Raw provider payloads can use their own field casing. The normalized
        // provider DTO above remains authoritative for loudness supplements.
        raw: {
          provider_id: "provider-track-1",
          title: "Track One",
          duration: 180,
          track_number: 1,
          volume_number: 1,
          isrc: "USABC240001",
          copyright: "(P) 2024 Track",
          popularity: 56,
          quality: "LOSSLESS",
          artist_id: "fake-artist",
          artist_name: "Bastille",
        },
      } as any];
    },
    async getAuthStatus() {
      return {
        connected: true,
        tokenExpired: false,
        refreshTokenExpired: false,
        hoursUntilExpiry: 24,
        canAccessShell: true,
        canAccessLocalLibrary: true,
        remoteCatalogAvailable: true,
        canAuthenticate: false,
      };
    },
  });

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)").run(artistMbid, "Bastille");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title, primary_type) VALUES (?, ?, ?, ?)").run(releaseGroupMbid, artistMbid, "Canonical Album", "album");
  dbModule.db.prepare("INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, status, media) VALUES (?, ?, ?, ?, ?, ?)").run(
    releaseMbid,
    releaseGroupMbid,
    artistMbid,
    "Canonical Album",
    "Official",
    JSON.stringify([{ Position: 1, Format: "Digital Media", TrackCount: 1 }]),
  );
  dbModule.db.prepare("INSERT INTO Recordings (mbid, artist_mbid, title) VALUES (?, ?, ?)").run(recordingMbid, artistMbid, "Track One");
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, number, title)
    VALUES (?, ?, ?, 1, 1, '1', ?)
  `).run(trackMbid, releaseMbid, recordingMbid, "Track One");
  const providerEditionItemId = (dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title, provider_type, availability
    ) VALUES ('fake', 'release', ?, ?, 'ALBUM', 'available')
    RETURNING id
  `).get("provider-album-1", "Provider Album") as { id: number }).id;
  const canonicalReleaseId = (dbModule.db.prepare(`
    SELECT id FROM AlbumEditions WHERE mbid = ?
  `).get(releaseMbid) as { id: number }).id;
  dbModule.db.prepare(`
    INSERT INTO ProviderEditionMatches (
      provider_edition_item_id, edition_id, relation, match_state, decision_source,
      confidence, method, matcher_version
    ) VALUES (?, ?, 'exact', 'accepted', 'manual', 1, 'test', 1)
  `).run(providerEditionItemId, canonicalReleaseId);

  await refreshServiceModule.RefreshAlbumService.refreshTracks("provider-album-1", {
    provider: "fake",
    resolveMusicBrainz: false,
  });

  const offer = dbModule.db.prepare(`
    SELECT provider, entity_type, provider_id, isrc, copyright,
           replay_gain, peak, provider_url
    FROM ProviderItems
    WHERE provider = 'fake' AND entity_type = 'track' AND provider_id = 'provider-track-1'
  `).get() as any;

  assert.equal(offer.isrc, "USABC240001");
  assert.equal(offer.copyright, "(P) 2024 Track");
  // replay_gain/peak are provider-only facts and live on the ProviderItems
  // track offer, not the canonical MusicBrainz Recording.
  assert.equal(offer.replay_gain, -8.4);
  assert.equal(offer.peak, 0.97);
  assert.equal(offer.provider_url, "https://example.test/tracks/provider-track-1");

  const recording = dbModule.db.prepare("SELECT copyright, isrcs FROM Recordings WHERE mbid = ?")
    .get(recordingMbid) as { copyright: string | null; isrcs: string | null };
  assert.equal(recording.copyright, "(P) 2024 Track");
  assert.equal(recording.isrcs, null);

  assert.deepEqual(
    dbModule.db.prepare(`
      SELECT
        release_item.provider_id AS provider_release_id,
        release_match.relation,
        release_match.match_state,
        track_item.provider_id AS provider_track_id,
        track_match.track_id,
        track_match.recording_id
      FROM ProviderEditionMatches release_match
      JOIN ProviderItems release_item
        ON release_item.id = release_match.provider_edition_item_id
      JOIN ProviderTrackMatches track_match
        ON track_match.provider_edition_match_id = release_match.id
       AND track_match.match_state = 'accepted'
      JOIN ProviderEditionMembers member
        ON member.id = track_match.provider_edition_member_id
      JOIN ProviderItems track_item ON track_item.id = member.member_item_id
      WHERE release_item.provider = 'fake'
        AND release_item.entity_type = 'release'
        AND release_item.provider_id = 'provider-album-1'
    `).get(),
    {
      provider_release_id: "provider-album-1",
      relation: "exact",
      match_state: "accepted",
      provider_track_id: "provider-track-1",
      track_id: (dbModule.db.prepare("SELECT id FROM Tracks WHERE mbid = ?").get(trackMbid) as { id: number }).id,
      recording_id: (dbModule.db.prepare("SELECT id FROM Recordings WHERE mbid = ?").get(recordingMbid) as { id: number }).id,
    },
    "Live refresh must materialize normalized membership and typed match edges",
  );
});

test("a track that the service does not play is no source, until it plays again", async () => {
  const { providerTrackToTrackMetadataRow, RefreshAlbumService } = refreshServiceModule;
  const store = (playable: boolean) => RefreshAlbumService.storeProviderTrackOffers("apple-music", "greyed-album", [
    providerTrackToTrackMetadataRow({
      providerId: "greyed-track", title: "Shadrack", duration: 160, trackNumber: 1, playable,
      artist: { providerId: "a", name: "Louis Armstrong" },
      album: { providerId: "greyed-album", title: "Essential", artist: { providerId: "a", name: "Louis Armstrong" } },
    }),
  ], null, null);
  const track = () => dbModule.db.prepare(`
    SELECT availability, availability_reason FROM ProviderItems WHERE provider = 'apple-music' AND provider_id = 'greyed-track'
  `).get();

  await store(false);
  assert.deepEqual(track(), { availability: "unavailable", availability_reason: null });
  dbModule.db.prepare(
    "UPDATE ProviderItems SET availability_reason = 'Confirmed unavailable: ripper' WHERE provider_id = 'greyed-track'",
  ).run();
  await store(true);
  assert.deepEqual(track(), { availability: "available", availability_reason: null });
});

test("an album whose track numbers occur twice keeps all its tracks, in the listed order", async () => {
  const { RefreshAlbumService } = refreshServiceModule;
  await RefreshAlbumService.storeProviderTrackOffers("tidal", "flattened-double-album", [
    { provider_id: "disc-1-track-1", title: "Kasno Je Za Nas", duration: 269, volume_number: 1, track_number: 1 },
    { provider_id: "disc-2-track-1", title: "Ona Nikog Nema", duration: 160, volume_number: 1, track_number: 1 },
    { provider_id: "disc-1-track-2", title: "Zaboravi", duration: 215, volume_number: 1, track_number: 2 },
  ], null, null);

  assert.deepEqual(dbModule.db.prepare(`
    SELECT track.provider_id, member.medium_position, member.position
    FROM ProviderEditionMembers member
    JOIN ProviderItems album ON album.id = member.provider_edition_item_id
    JOIN ProviderItems track ON track.id = member.member_item_id
    WHERE album.provider_id = 'flattened-double-album' ORDER BY member.position
  `).all(), [
    { provider_id: "disc-1-track-1", medium_position: 1, position: 1 },
    { provider_id: "disc-2-track-1", medium_position: 1, position: 2 },
    { provider_id: "disc-1-track-2", medium_position: 1, position: 3 },
  ]);
});

test("SoundCloud playlist tracks map to canonical identity by title and duration, not playlist order", async () => {
  const artistMbid = "7808accb-6395-4b25-858c-678bbb73896b";
  const releaseGroupMbid = "71111111-1111-4111-8111-111111111111";
  const releaseMbid = "72222222-2222-4222-8222-222222222222";
  const firstRecordingMbid = "73333333-3333-4333-8333-333333333333";
  const secondRecordingMbid = "74444444-4444-4444-8444-444444444444";
  const firstTrackMbid = "75555555-5555-4555-8555-555555555555";
  const secondTrackMbid = "76666666-6666-4666-8666-666666666666";

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)").run(artistMbid, "Bastille");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title, primary_type) VALUES (?, ?, ?, 'album')")
    .run(releaseGroupMbid, artistMbid, "Other People's Heartache");
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, status)
    VALUES (?, ?, ?, ?, 'Official')
  `).run(releaseMbid, releaseGroupMbid, artistMbid, "Other People's Heartache");
  dbModule.db.prepare("INSERT INTO Recordings (mbid, artist_mbid, title) VALUES (?, ?, ?)")
    .run(firstRecordingMbid, artistMbid, "First Song");
  dbModule.db.prepare("INSERT INTO Recordings (mbid, artist_mbid, title) VALUES (?, ?, ?)")
    .run(secondRecordingMbid, artistMbid, "Second Song");
  dbModule.db.prepare(`
    INSERT INTO Tracks (
      mbid, release_mbid, recording_mbid, medium_position, position, number, title, length_ms
    ) VALUES (?, ?, ?, 1, ?, ?, ?, ?)
  `).run(firstTrackMbid, releaseMbid, firstRecordingMbid, 1, "1", "First Song", 180000);
  dbModule.db.prepare(`
    INSERT INTO Tracks (
      mbid, release_mbid, recording_mbid, medium_position, position, number, title, length_ms
    ) VALUES (?, ?, ?, 1, ?, ?, ?, ?)
  `).run(secondTrackMbid, releaseMbid, secondRecordingMbid, 2, "2", "Second Song", 200000);
  await refreshServiceModule.RefreshAlbumService.storeProviderTrackOffers(
    "soundcloud",
    "sc-playlist",
    [
      {
        provider_id: "sc-second",
        title: "Second Song",
        duration: 200,
        track_number: 1,
        volume_number: 1,
        url: "https://soundcloud.com/example/second-song",
      },
      {
        provider_id: "sc-first",
        title: "First Song",
        duration: 180,
        track_number: 2,
        volume_number: 1,
        url: "https://soundcloud.com/example/first-song",
      },
    ],
    null,
    releaseMbid,
  );

  const offers = dbModule.db.prepare(`
    SELECT
      item.provider_id,
      track.mbid AS track_mbid,
      recording.mbid AS recording_mbid,
      track_match.match_state,
      track_match.method AS match_method,
      item.availability
    FROM ProviderItems release_item
    JOIN ProviderEditionMatches release_match
      ON release_match.provider_edition_item_id = release_item.id
    JOIN ProviderEditionMembers member
      ON member.provider_edition_item_id = release_item.id
    JOIN ProviderItems item ON item.id = member.member_item_id
    LEFT JOIN ProviderTrackMatches track_match
      ON track_match.provider_edition_match_id = release_match.id
     AND track_match.provider_edition_member_id = member.id
    LEFT JOIN Tracks track ON track.id = track_match.track_id
    LEFT JOIN Recordings recording ON recording.id = track_match.recording_id
    WHERE release_item.provider = 'soundcloud'
      AND release_item.entity_type = 'release'
      AND release_item.provider_id = 'sc-playlist'
    ORDER BY item.provider_id
  `).all() as Array<Record<string, string | null>>;
  assert.deepEqual(offers, [
    {
      provider_id: "sc-first",
      track_mbid: firstTrackMbid,
      recording_mbid: firstRecordingMbid,
      match_state: "accepted",
      match_method: "title_duration",
      availability: "available",
    },
    {
      provider_id: "sc-second",
      track_mbid: secondTrackMbid,
      recording_mbid: secondRecordingMbid,
      match_state: "accepted",
      match_method: "title_duration",
      availability: "available",
    },
  ]);
});

test("SoundCloud storeProviderTrackOffers keeps 6 progressive offers and drops the DRM track", async () => {
  const artistMbid = "7808accb-6395-4b25-858c-678bbb73896b";
  const releaseGroupMbid = "91111111-1111-4111-8111-111111111119";
  const releaseMbid = "92222222-2222-4222-8222-222222222229";
  const titles = [
    "Adagio for Strings",
    "What Would You Do?",
    "Requiem for Blue Jeans",
    "Of the Night",
    "Titanium",
    "Love Don't Live Here",
    "Falling",
  ];

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)").run(artistMbid, "Bastille");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title, primary_type) VALUES (?, ?, ?, 'album')")
    .run(releaseGroupMbid, artistMbid, "Other People's Heartache");
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, status)
    VALUES (?, ?, ?, ?, 'Official')
  `).run(releaseMbid, releaseGroupMbid, artistMbid, "Other People's Heartache");

  const insertRecording = dbModule.db.prepare("INSERT INTO Recordings (mbid, artist_mbid, title) VALUES (?, ?, ?)");
  const insertTrack = dbModule.db.prepare(`
    INSERT INTO Tracks (
      mbid, release_mbid, recording_mbid, medium_position, position, number, title, length_ms
    ) VALUES (?, ?, ?, 1, ?, ?, ?, ?)
  `);
  const canonical = titles.map((title, index) => {
    const n = index + 1;
    const recordingMbid = `93333333-3333-4333-8333-33333333333${n}`;
    const trackMbid = `95555555-5555-4555-8555-55555555555${n}`;
    insertRecording.run(recordingMbid, artistMbid, title);
    insertTrack.run(trackMbid, releaseMbid, recordingMbid, n, String(n), title, (180 + index) * 1000);
    return { title, trackMbid, providerId: n === 2 ? "sc-drm" : `sc-progressive-${n}` };
  });

  await refreshServiceModule.RefreshAlbumService.storeProviderTrackOffers(
    "soundcloud",
    "sc-mixed-drm",
    canonical.map((row, index) => {
      const isDrm = row.providerId === "sc-drm";
      return {
        provider_id: row.providerId,
        title: row.title,
        duration: 180 + index,
        track_number: index + 1,
        volume_number: 1,
        policy: "ALLOW",
        media: {
          transcodings: [{
            url: `https://api-v2.soundcloud.com/media/soundcloud:tracks:${index + 1}/${isDrm ? "enc" : "progressive"}`,
            snipped: false,
            format: {
              protocol: isDrm ? "ctr-encrypted-hls" : "progressive",
              mime_type: isDrm ? "audio/mp4" : "audio/mpeg",
            },
          }],
        },
      };
    }),
    null,
    releaseMbid,
  );

  const members = dbModule.db.prepare(`
    SELECT item.provider_id, item.availability, track_match.match_state, track.mbid AS track_mbid
    FROM ProviderItems release_item
    JOIN ProviderEditionMembers member
      ON member.provider_edition_item_id = release_item.id
    JOIN ProviderItems item ON item.id = member.member_item_id
    LEFT JOIN ProviderTrackMatches track_match
      ON track_match.provider_edition_member_id = member.id
     AND track_match.match_state = 'accepted'
    LEFT JOIN Tracks track ON track.id = track_match.track_id
    WHERE release_item.provider = 'soundcloud'
      AND release_item.provider_id = 'sc-mixed-drm'
    ORDER BY member.position
  `).all() as Array<{
    provider_id: string;
    availability: string;
    match_state: string | null;
    track_mbid: string | null;
  }>;

  assert.deepEqual(
    members.map((row) => row.provider_id),
    canonical.filter((row) => row.providerId !== "sc-drm").map((row) => row.providerId),
  );
  assert.equal(members.length, 6);
  assert.ok(members.every((row) => row.availability === "available"));
  assert.ok(members.every((row) => row.match_state === "accepted"));
  assert.ok(!members.some((row) => row.provider_id === "sc-drm"));
  assert.equal(
    (dbModule.db.prepare(`
      SELECT COUNT(*) AS n FROM ProviderItems
      WHERE provider = 'soundcloud' AND entity_type = 'track' AND provider_id = 'sc-drm'
    `).get() as { n: number }).n,
    0,
  );
});

test("same-release provider superset maps exact-duration version tracks and clears stale positional links", async () => {
  const artistMbid = "7808accb-6395-4b25-858c-678bbb73896b";
  const releaseGroupMbid = "81111111-1111-4111-8111-111111111111";
  const releaseMbid = "82222222-2222-4222-8222-222222222222";
  const versions = [
    ["Dave Winnel remix", 245],
    ["Jack Wins remix", 278],
    ["Deluxe mix", 304],
  ] as const;

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)").run(artistMbid, "Lost Frequencies");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title, primary_type) VALUES (?, ?, ?, 'album')")
    .run(releaseGroupMbid, artistMbid, "Reality");
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, status)
    VALUES (?, ?, ?, 'Reality (Remixes)', 'Official')
  `).run(releaseMbid, releaseGroupMbid, artistMbid);

  const insertRecording = dbModule.db.prepare(`
    INSERT INTO Recordings (mbid, artist_mbid, title)
    VALUES (?, ?, ?)
  `);
  const insertTrack = dbModule.db.prepare(`
    INSERT INTO Tracks (
      mbid, release_mbid, recording_mbid, medium_position, position, number, title, length_ms
    ) VALUES (?, ?, ?, 1, ?, ?, ?, ?)
  `);
  const canonical = versions.map(([version, duration], index) => {
    const recordingMbid = `83333333-3333-4333-8333-33333333333${index}`;
    const trackMbid = `84444444-4444-4444-8444-44444444444${index}`;
    const title = `Reality (${version})`;
    insertRecording.run(recordingMbid, artistMbid, title);
    insertTrack.run(trackMbid, releaseMbid, recordingMbid, index + 1, String(index + 1), title, duration * 1000);
    return { recordingMbid, trackMbid };
  });

  await refreshServiceModule.RefreshAlbumService.storeProviderTrackOffers(
    "tidal",
    "52412070",
    [
      { provider_id: "tidal-reality-1", title: "Reality", duration: 180, track_number: 1, volume_number: 1 },
      { provider_id: "tidal-reality-2", title: "Reality", duration: 200, track_number: 2, volume_number: 1 },
      { provider_id: "tidal-reality-3", title: "Reality", duration: 220, track_number: 3, volume_number: 1 },
      ...versions.map(([, duration], index) => ({
        provider_id: `tidal-reality-${index + 4}`,
        title: `Reality (${versions[index][0]})`,
        duration,
        track_number: index + 4,
        volume_number: 1,
      })),
    ],
    null,
    releaseMbid,
  );

  const offers = dbModule.db.prepare(`
    SELECT
      item.provider_id,
      track.mbid AS track_mbid,
      recording.mbid AS recording_mbid,
      track_match.match_state,
      track_match.method AS match_method,
      item.availability
    FROM ProviderItems release_item
    JOIN ProviderEditionMembers member
      ON member.provider_edition_item_id = release_item.id
    JOIN ProviderItems item ON item.id = member.member_item_id
    LEFT JOIN ProviderEditionMatches release_match
      ON release_match.provider_edition_item_id = release_item.id
     AND release_match.match_state = 'accepted'
    LEFT JOIN ProviderTrackMatches track_match
      ON track_match.provider_edition_match_id = release_match.id
     AND track_match.provider_edition_member_id = member.id
    LEFT JOIN Tracks track ON track.id = track_match.track_id
    LEFT JOIN Recordings recording ON recording.id = track_match.recording_id
    WHERE release_item.provider = 'tidal'
      AND release_item.entity_type = 'release'
      AND release_item.provider_id = '52412070'
    ORDER BY item.provider_id
  `).all() as Array<Record<string, string | null>>;

  assert.deepEqual(offers.slice(0, 3), [
    {
      provider_id: "tidal-reality-1",
      track_mbid: null,
      recording_mbid: null,
      match_state: null,
      match_method: null,
      availability: "available",
    },
    {
      provider_id: "tidal-reality-2",
      track_mbid: null,
      recording_mbid: null,
      match_state: null,
      match_method: null,
      availability: "available",
    },
    {
      provider_id: "tidal-reality-3",
      track_mbid: null,
      recording_mbid: null,
      match_state: null,
      match_method: null,
      availability: "available",
    },
  ]);
  assert.deepEqual(
    offers.slice(3).map((offer) => ({
      provider_id: offer.provider_id,
      track_mbid: offer.track_mbid,
      match_state: offer.match_state,
      match_method: offer.match_method,
    })),
    canonical.map((identity, index) => ({
      provider_id: `tidal-reality-${index + 4}`,
      track_mbid: identity.trackMbid,
      match_state: "accepted",
      match_method: "title_duration",
    })),
  );
});

test("album refresh level does not borrow tracks from a colliding provider ID", () => {
  const artistMbid = "7808accb-6395-4b25-858c-678bbb73896b";
  const releaseGroupMbid = "55555555-5555-4555-8555-555555555555";
  const releaseMbid = "66666666-6666-4666-8666-666666666666";

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)").run(artistMbid, "Bastille");
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type, review_text)
    VALUES (?, ?, 'Canonical Album', 'album', 'Stored review')
  `).run(releaseGroupMbid, artistMbid);
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, status)
    VALUES (?, ?, ?, 'Canonical Album', 'Official')
  `).run(releaseMbid, releaseGroupMbid, artistMbid);
  const tidalReleaseId = (dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title, availability
    ) VALUES ('tidal', 'release', '42', 'Tidal Album', 'available')
    RETURNING id
  `).get() as { id: number }).id;
  const appleReleaseId = (dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title, availability
    ) VALUES ('apple-music', 'release', '42', 'Apple Album', 'available')
    RETURNING id
  `).get() as { id: number }).id;
  const tidalTrackId = (dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title, availability
    ) VALUES ('tidal', 'track', 'tidal-track', 'Tidal Track', 'available')
    RETURNING id
  `).get() as { id: number }).id;
  dbModule.db.prepare(`
    INSERT INTO ProviderEditionMembers (
      provider_edition_item_id, member_item_id, medium_position, position
    ) VALUES (?, ?, 1, 1)
  `).run(tidalReleaseId, tidalTrackId);
  const canonicalReleaseId = (dbModule.db.prepare(`
    SELECT id FROM AlbumEditions WHERE mbid = ?
  `).get(releaseMbid) as { id: number }).id;
  dbModule.db.prepare(`
    INSERT INTO ProviderEditionMatches (
      provider_edition_item_id, edition_id, relation, match_state, decision_source,
      confidence, method, matcher_version
    ) VALUES
      (?, ?, 'exact', 'accepted', 'manual', 1, 'test', 1),
      (?, ?, 'exact', 'accepted', 'manual', 1, 'test', 1)
  `).run(
    tidalReleaseId,
    canonicalReleaseId,
    appleReleaseId,
    canonicalReleaseId,
  );

  assert.equal(
    refreshServiceModule.RefreshAlbumService.getRefreshLevel("42", "tidal"),
    AlbumRefreshLevel.METADATA,
  );
  assert.equal(
    refreshServiceModule.RefreshAlbumService.getRefreshLevel("42", "apple-music"),
    AlbumRefreshLevel.OFFER,
  );
});

test("refreshCanonicalAlbumReview stores provider text and watermarks empty attempts", async () => {
  const artistMbid = "7808accb-6395-4b25-858c-678bbb73896b";
  const releaseGroupMbid = "77777777-7777-4777-8777-777777777777";
  const releaseMbid = "88888888-8888-4888-8888-888888888888";

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)").run(artistMbid, "Bastille");
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type)
    VALUES (?, ?, 'Give Me the Future', 'album')
  `).run(releaseGroupMbid, artistMbid);
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, status)
    VALUES (?, ?, ?, 'Give Me the Future', 'Official')
  `).run(releaseMbid, releaseGroupMbid, artistMbid);
  const editionId = (dbModule.db.prepare("SELECT id FROM AlbumEditions WHERE mbid = ?")
    .get(releaseMbid) as { id: number }).id;
  const tidalReleaseId = (dbModule.db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, availability)
    VALUES ('tidal', 'release', '214357460', 'Give Me the Future', 'available')
    RETURNING id
  `).get() as { id: number }).id;
  dbModule.db.prepare(`
    INSERT INTO ProviderEditionMatches (
      provider_edition_item_id, edition_id, relation, match_state, decision_source,
      confidence, method, matcher_version
    ) VALUES (?, ?, 'exact', 'accepted', 'automatic', 1, 'test', 1)
  `).run(tidalReleaseId, editionId);

  const { streamingProviderManager } = await import("../providers/index.js");
  const originalPriority = streamingProviderManager.getProviderPriority.bind(streamingProviderManager);
  const originalGet = streamingProviderManager.getStreamingProvider.bind(streamingProviderManager);
  let reviewCalls = 0;

  (streamingProviderManager as any).getProviderPriority = () => ["tidal"];
  (streamingProviderManager as any).getStreamingProvider = () => ({
    id: "tidal",
    isAuthenticated: () => true,
    capabilities: { editorialMetadata: true },
    getAlbumReview: async (providerId: string) => {
      reviewCalls += 1;
      assert.equal(providerId, "214357460");
      return "The fourth studio album from Bastille.";
    },
  });

  try {
    const stored = await refreshServiceModule.RefreshAlbumService.refreshCanonicalAlbumReview(releaseGroupMbid);
    assert.equal(stored?.text, "The fourth studio album from Bastille.");
    assert.equal(stored?.source, "tidal");
    assert.equal(reviewCalls, 1);

    const row = dbModule.db.prepare(`
      SELECT review_text, review_source, review_last_updated
      FROM Albums WHERE mbid = ?
    `).get(releaseGroupMbid) as {
      review_text: string;
      review_source: string;
      review_last_updated: string | null;
    };
    assert.equal(row.review_text, "The fourth studio album from Bastille.");
    assert.equal(row.review_source, "tidal");
    assert.ok(row.review_last_updated);

    await refreshServiceModule.RefreshAlbumService.refreshCanonicalAlbumReview(releaseGroupMbid);
    assert.equal(reviewCalls, 1, "stored review must not refetch");
  } finally {
    (streamingProviderManager as any).getProviderPriority = originalPriority;
    (streamingProviderManager as any).getStreamingProvider = originalGet;
  }
});

test("refreshCanonicalAlbumReview timestamps a failed attempt so page reads stop retrying", async () => {
  const artistMbid = "7808accb-6395-4b25-858c-678bbb73896b";
  const releaseGroupMbid = "99999999-9999-4999-8999-999999999999";
  const releaseMbid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)").run(artistMbid, "Bastille");
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type)
    VALUES (?, ?, 'No Review Album', 'album')
  `).run(releaseGroupMbid, artistMbid);
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, status)
    VALUES (?, ?, ?, 'No Review Album', 'Official')
  `).run(releaseMbid, releaseGroupMbid, artistMbid);
  const editionId = (dbModule.db.prepare("SELECT id FROM AlbumEditions WHERE mbid = ?")
    .get(releaseMbid) as { id: number }).id;
  const tidalReleaseId = (dbModule.db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, availability)
    VALUES ('tidal', 'release', 'no-review-id', 'No Review Album', 'available')
    RETURNING id
  `).get() as { id: number }).id;
  dbModule.db.prepare(`
    INSERT INTO ProviderEditionMatches (
      provider_edition_item_id, edition_id, relation, match_state, decision_source,
      confidence, method, matcher_version
    ) VALUES (?, ?, 'exact', 'accepted', 'automatic', 1, 'test', 1)
  `).run(tidalReleaseId, editionId);

  const { streamingProviderManager } = await import("../providers/index.js");
  const originalPriority = streamingProviderManager.getProviderPriority.bind(streamingProviderManager);
  const originalGet = streamingProviderManager.getStreamingProvider.bind(streamingProviderManager);
  let reviewCalls = 0;

  (streamingProviderManager as any).getProviderPriority = () => ["tidal"];
  (streamingProviderManager as any).getStreamingProvider = () => ({
    id: "tidal",
    isAuthenticated: () => true,
    capabilities: { editorialMetadata: true },
    getAlbumReview: async () => {
      reviewCalls += 1;
      return null;
    },
  });

  try {
    const first = await refreshServiceModule.RefreshAlbumService.refreshCanonicalAlbumReview(releaseGroupMbid);
    assert.equal(first, null);
    assert.equal(reviewCalls, 1);
    const row = dbModule.db.prepare(`
      SELECT review_text, review_last_updated FROM Albums WHERE mbid = ?
    `).get(releaseGroupMbid) as { review_text: string | null; review_last_updated: string | null };
    assert.equal(row.review_text, null);
    assert.ok(row.review_last_updated);

    const second = await refreshServiceModule.RefreshAlbumService.refreshCanonicalAlbumReview(releaseGroupMbid);
    assert.equal(second, null);
    assert.equal(reviewCalls, 1, "empty watermark must not refetch");
  } finally {
    (streamingProviderManager as any).getProviderPriority = originalPriority;
    (streamingProviderManager as any).getStreamingProvider = originalGet;
  }
});

test("refreshCanonicalAlbumReview gates review and empty-attempt writes against concurrent writers", async () => {
  const artistMbid = "7808accb-6395-4b25-858c-678bbb73896b";
  const reviewMbid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const emptyMbid = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)").run(artistMbid, "Bastille");
  for (const [rgMbid, relMbid, offerId] of [
    [reviewMbid, "dddddddd-dddd-4ddd-8ddd-dddddddddddd", "offer-with-review"],
    [emptyMbid, "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", "offer-empty-review"],
  ] as const) {
    dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title, primary_type) VALUES (?, ?, 'Gated Album', 'album')").run(rgMbid, artistMbid);
    const editionId = (dbModule.db.prepare(
      "INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, status) VALUES (?, ?, ?, 'Gated Album', 'Official') RETURNING id",
    ).get(relMbid, rgMbid, artistMbid) as { id: number }).id;
    const itemId = (dbModule.db.prepare(
      "INSERT INTO ProviderItems (provider, entity_type, provider_id, title, availability) VALUES ('tidal', 'release', ?, 'Gated Album', 'available') RETURNING id",
    ).get(offerId) as { id: number }).id;
    dbModule.db.prepare(`
      INSERT INTO ProviderEditionMatches (
        provider_edition_item_id, edition_id, relation, match_state, decision_source, confidence, method, matcher_version
      ) VALUES (?, ?, 'exact', 'accepted', 'automatic', 1, 'test', 1)
    `).run(itemId, editionId);
  }

  const { streamingProviderManager } = await import("../providers/index.js");
  const originalPriority = streamingProviderManager.getProviderPriority.bind(streamingProviderManager);
  const originalGet = streamingProviderManager.getStreamingProvider.bind(streamingProviderManager);
  let releaseGate!: () => void;
  let gateAcquired!: () => void;
  const gateReady = new Promise<void>((resolve) => { gateAcquired = resolve; });
  const holdGate = dbModule.withSqliteWriteGateAsyncForTests(async () => {
    gateAcquired();
    await new Promise<void>((resolve) => { releaseGate = resolve; });
  }, "test:competing-writer");
  await gateReady;

  (streamingProviderManager as any).getProviderPriority = () => ["tidal"];
  (streamingProviderManager as any).getStreamingProvider = () => ({
    id: "tidal",
    isAuthenticated: () => true,
    capabilities: { editorialMetadata: true },
    getAlbumReview: async (providerId: string) =>
      providerId === "offer-with-review" ? "Gated editorial review." : null,
  });

  try {
    const storePromise = refreshServiceModule.RefreshAlbumService.refreshCanonicalAlbumReview(reviewMbid);
    const emptyPromise = refreshServiceModule.RefreshAlbumService.refreshCanonicalAlbumReview(emptyMbid);
    await new Promise((resolve) => setTimeout(resolve, 25));
    releaseGate();
    await holdGate;

    const [stored, empty] = await Promise.all([storePromise, emptyPromise]);
    assert.equal(stored?.text, "Gated editorial review.");
    assert.equal(empty, null);

    const reviewRow = dbModule.db.prepare("SELECT review_text, review_source, review_last_updated FROM Albums WHERE mbid = ?")
      .get(reviewMbid) as { review_text: string | null; review_source: string | null; review_last_updated: string | null };
    const emptyRow = dbModule.db.prepare("SELECT review_text, review_last_updated FROM Albums WHERE mbid = ?")
      .get(emptyMbid) as { review_text: string | null; review_last_updated: string | null };
    assert.equal(reviewRow.review_text, "Gated editorial review.");
    assert.equal(reviewRow.review_source, "tidal");
    assert.ok(reviewRow.review_last_updated);
    assert.equal(emptyRow.review_text, null);
    assert.ok(emptyRow.review_last_updated);
  } finally {
    releaseGate?.();
    await holdGate;
    (streamingProviderManager as any).getProviderPriority = originalPriority;
    (streamingProviderManager as any).getStreamingProvider = originalGet;
  }
});



// Regression: explicit was hardcoded false here, and the hardcode also overrode
// the raw payload spread above it. Every provider track therefore stored
// explicit=0, so acquisition plans computed explicitContent="clean" even for an
// explicit release and prefer-explicit had nothing to act on.
test("provider track rows carry through explicitness", () => {
  const { providerTrackToTrackMetadataRow } = refreshServiceModule;
  const base = {
    providerId: "1",
    title: "Track",
    artist: { providerId: "a", name: "Artist" },
    album: { providerId: "b", title: "Album", artist: { providerId: "a", name: "Artist" } },
    duration: 100,
    trackNumber: 1,
  };

  assert.equal(providerTrackToTrackMetadataRow({ ...base, explicit: true } as never).explicit, true);
  assert.equal(providerTrackToTrackMetadataRow({ ...base, explicit: false } as never).explicit, false);
  // Unknown stays unknown rather than silently becoming clean.
  assert.equal(providerTrackToTrackMetadataRow(base as never).explicit, null);
  // A provider that only exposes it on the raw payload still works.
  assert.equal(
    providerTrackToTrackMetadataRow({ ...base, raw: { explicit: true } } as never).explicit,
    true,
  );
});

// Apple songs advertise dolby-atmos on qualityTags; without passthrough,
// storeProviderTrackOffers only saw quality="LOSSLESS" and never wrote spatial
// ProviderItemAudioVariants — so Spatial library plans never offered Apple Atmos.
test("provider track rows carry through qualityTags for audio variants", () => {
  const { providerTrackToTrackMetadataRow } = refreshServiceModule;
  const base = {
    providerId: "1590841387",
    title: "Distorted Light Beam",
    artist: { providerId: "a", name: "Bastille" },
    album: { providerId: "1590841197", title: "Give Me The Future", artist: { providerId: "a", name: "Bastille" } },
    duration: 180,
    trackNumber: 1,
    quality: "LOSSLESS",
    qualityTags: ["dolby-atmos", "lossless", "lossy-stereo"],
  };

  const row = providerTrackToTrackMetadataRow(base as never);
  assert.deepEqual(row.qualityTags, ["dolby-atmos", "lossless", "lossy-stereo"]);
  assert.equal(row.quality, "LOSSLESS");
});

test("re-ingesting unchanged matched provider offers skips ingest and supplement write gates", async () => {
  const { captureSqliteWriteLockLabels, takeSqliteWriteLockLabels } = await import("../commands/worker/sqlite-write-lock.js");
  const { db } = dbModule;
  const artistMbid = "7808accb-6395-4b25-858c-678bbb73896b";
  const rgMbid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const relMbid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const recMbid = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const trkMbid = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, 'Bastille')").run(artistMbid);
  db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, 'Bad Blood')").run(rgMbid, artistMbid);
  db.prepare("INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title) VALUES (?, ?, ?, 'Bad Blood')").run(relMbid, rgMbid, artistMbid);
  db.prepare("INSERT INTO Recordings (mbid, title, length_ms, isrcs) VALUES (?, 'Pompeii', 214000, '[\"GBUM71207980\"]')").run(recMbid);
  db.prepare("INSERT INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, title, length_ms) VALUES (?, ?, ?, 1, 1, 'Pompeii', 214000)").run(trkMbid, relMbid, recMbid);

  const track = (copyright: string) => ({
    provider_id: "tidal-pompeii",
    title: "Pompeii",
    duration: 214,
    volume_number: 1,
    track_number: 1,
    isrc: "GBUM71207980",
    copyright,
    quality: "LOSSLESS",
    artists: [{ id: "artist-1", name: "Bastille" }],
  });

  await refreshServiceModule.RefreshAlbumService.storeProviderTrackOffers("tidal", "tidal-bad-blood", [track("(P) 2013 Virgin")], null, relMbid);
  assert.equal(db.prepare("SELECT copyright FROM Recordings WHERE mbid = ?").pluck().get(recMbid), "(P) 2013 Virgin");

  captureSqliteWriteLockLabels(true);
  takeSqliteWriteLockLabels();
  await refreshServiceModule.RefreshAlbumService.storeProviderTrackOffers("tidal", "tidal-bad-blood", [track("(P) 2013 Virgin")], null, relMbid);
  const unchangedLabels = takeSqliteWriteLockLabels();
  captureSqliteWriteLockLabels(false);

  assert.equal(unchangedLabels.filter((label) => label.startsWith("provider-release-ingest:")).length, 0, `unexpected ingest locks: ${unchangedLabels.join(", ")}`);
  assert.equal(unchangedLabels.filter((label) => label.startsWith("provider-release-supplements:")).length, 0, `unexpected supplement locks: ${unchangedLabels.join(", ")}`);

  captureSqliteWriteLockLabels(true);
  takeSqliteWriteLockLabels();
  await refreshServiceModule.RefreshAlbumService.storeProviderTrackOffers("tidal", "tidal-bad-blood", [track("(P) 2024 Virgin")], null, relMbid);
  const copyrightLabels = takeSqliteWriteLockLabels();
  captureSqliteWriteLockLabels(false);

  assert.equal(copyrightLabels.filter((label) => label.startsWith("provider-release-supplements:")).length, 1);
  assert.equal(db.prepare("SELECT copyright FROM Recordings WHERE mbid = ?").pluck().get(recMbid), "(P) 2024 Virgin");
});

test("unmatched provider offers chunk large writes and skip write gates when unchanged", async () => {
  const { captureSqliteWriteLockLabels, takeSqliteWriteLockLabels } = await import("../commands/worker/sqlite-write-lock.js");
  const tracks = Array.from({ length: 60 }, (_, index) => ({
    provider_id: `unmatched-trk-${index + 1}`,
    title: `Track ${index + 1}`,
    duration: 180,
    volume_number: 1,
    track_number: index + 1,
    quality: "LOSSLESS",
    artists: [{ id: "unmatched-artist-1", name: "Bakermat" }],
  }));

  captureSqliteWriteLockLabels(true);
  takeSqliteWriteLockLabels();
  await refreshServiceModule.RefreshAlbumService.storeProviderTrackOffers("tidal", "unmatched-boxset", tracks, null, null);
  const firstLabels = takeSqliteWriteLockLabels();

  const chunkedWrites = firstLabels.filter((label) => label === "provider-release-unmatched:tidal");
  assert.ok(chunkedWrites.length >= 4, `expected chunked unmatched writes for 60 tracks, got ${chunkedWrites.length}: ${firstLabels.join(", ")}`);
  assert.equal(
    Number(dbModule.db.prepare(`
      SELECT COUNT(*) FROM ProviderEditionMembers member
      JOIN ProviderItems release ON release.id = member.provider_edition_item_id
      WHERE release.provider = 'tidal' AND release.provider_id = 'unmatched-boxset'
    `).pluck().get()),
    60,
  );

  takeSqliteWriteLockLabels();
  await refreshServiceModule.RefreshAlbumService.storeProviderTrackOffers("tidal", "unmatched-boxset", tracks, null, null);
  const secondLabels = takeSqliteWriteLockLabels();
  captureSqliteWriteLockLabels(false);

  assert.equal(secondLabels.filter((label) => label.startsWith("provider-release-unmatched:")).length, 0, `unexpected unmatched locks on replay: ${secondLabels.join(", ")}`);
});

test("rematchStoredProviderRelease uses a bounded provider-only write lock label", async () => {
  const { captureSqliteWriteLockLabels, takeSqliteWriteLockLabels } = await import("../commands/worker/sqlite-write-lock.js");
  const { db } = dbModule;
  const artistMbid = "7808accb-6395-4b25-858c-678bbb73896b";
  const rgMbid = "12121212-1212-4121-8121-121212121212";
  const relMbid = "34343434-3434-4343-8343-343434343434";
  const recMbid = "56565656-5656-4565-8565-565656565656";
  const trkMbid = "78787878-7878-4787-8787-787878787878";

  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, 'Bastille')").run(artistMbid);
  db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, 'Wild World')").run(rgMbid, artistMbid);
  db.prepare("INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title) VALUES (?, ?, ?, 'Wild World')").run(relMbid, rgMbid, artistMbid);
  db.prepare("INSERT INTO Recordings (mbid, title, length_ms, isrcs) VALUES (?, 'Good Grief', 206000, '[\"GBUM71602700\"]')").run(recMbid);
  db.prepare("INSERT INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, title, length_ms) VALUES (?, ?, ?, 1, 1, 'Good Grief', 206000)").run(trkMbid, relMbid, recMbid);

  await refreshServiceModule.RefreshAlbumService.storeProviderTrackOffers("tidal", "987654321", [
    {
      provider_id: "tidal-good-grief",
      title: "Good Grief",
      duration: 206,
      volume_number: 1,
      track_number: 1,
      isrc: "GBUM71602700",
      quality: "LOSSLESS",
      artists: [{ id: "artist-1", name: "Bastille" }],
    },
  ], null, relMbid);

  // Force the stored match out of date so rematchStoredProviderRelease commits under the write lock.
  db.prepare(`
    UPDATE ProviderTrackMatches
    SET matcher_version = 0
    WHERE provider_edition_match_id IN (
      SELECT id FROM ProviderEditionMatches
      WHERE provider_edition_item_id = (
        SELECT id FROM ProviderItems WHERE provider = 'tidal' AND entity_type = 'release' AND provider_id = '987654321'
      )
    )
  `).run();

  captureSqliteWriteLockLabels(true);
  takeSqliteWriteLockLabels();
  const changed = await refreshServiceModule.RefreshAlbumService.rematchStoredProviderRelease("tidal", "987654321", relMbid);
  const labels = takeSqliteWriteLockLabels();
  captureSqliteWriteLockLabels(false);

  assert.equal(changed, true);
  assert.deepEqual(
    labels.filter((label) => label.startsWith("rematch-stored-release:")),
    ["rematch-stored-release:tidal"],
  );
});

test("rematchStoredProviderRelease runs acquisition planning outside withSqliteWriteGate and replans per monitored edition", async () => {
  const {
    captureSqliteWriteLockLabels,
    takeSqliteWriteLockLabels,
    writeLockDiagnostics,
  } = await import("../commands/worker/sqlite-write-lock.js");
  const { AcquisitionPlanningService, ACQUISITION_PLANNER_VERSION } = await import("./acquisition-planning-service.js");
  const { db } = dbModule;
  const artistMbid = "7808accb-6395-4b25-858c-678bbb73896b";
  const rgMbid = "21212121-1212-4121-8121-212121212121";
  const relMbid = "43434343-3434-4343-8343-434343434343";
  const recMbid = "65656565-5656-4565-8565-656565656565";
  const trkMbid = "87878787-7878-4787-8787-878787878787";

  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, 'Bastille')").run(artistMbid);
  const albumId = Number(db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, 'Wild World')").run(rgMbid, artistMbid).lastInsertRowid);
  const editionId = Number(db.prepare("INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title) VALUES (?, ?, ?, 'Wild World')").run(relMbid, rgMbid, artistMbid).lastInsertRowid);
  db.prepare("INSERT INTO Recordings (mbid, title, length_ms, isrcs) VALUES (?, 'Good Grief', 206000, '[\"GBUM71602700\"]')").run(recMbid);
  db.prepare("INSERT INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, title, length_ms) VALUES (?, ?, ?, 1, 1, 'Good Grief', 206000)").run(trkMbid, relMbid, recMbid);
  const libraryId = Number((db.prepare("SELECT id FROM Libraries WHERE enabled = 1 ORDER BY id LIMIT 1").get() as { id: number }).id);
  db.prepare("INSERT OR IGNORE INTO LibraryAlbums (library_id, release_group_id, selection_mode, curation_version) VALUES (?, ?, 'auto', 1)").run(libraryId, albumId);
  db.prepare("INSERT OR IGNORE INTO LibraryEditions (library_id, edition_id, selection_mode, plan_selection_mode, curation_version) VALUES (?, ?, 'auto', 'auto', 1)").run(libraryId, editionId);

  try {
    await refreshServiceModule.RefreshAlbumService.storeProviderTrackOffers("tidal", "987654322", [
      {
        provider_id: "tidal-good-grief-2",
        title: "Good Grief",
        duration: 206,
        volume_number: 1,
        track_number: 1,
        isrc: "GBUM71602700",
        quality: "LOSSLESS",
        artists: [{ id: "artist-1", name: "Bastille" }],
      },
    ], null, relMbid);

    const initialPlanId = new AcquisitionPlanningService(db).compute({
      libraryId,
      editionId,
      providerPriority: ["tidal"],
      plannerVersion: ACQUISITION_PLANNER_VERSION,
    });
    assert.ok(initialPlanId);

    // Force the stored match out of date so rematchStoredProviderRelease commits and replans.
    db.prepare(`
      UPDATE ProviderTrackMatches
      SET matcher_version = 0
      WHERE provider_edition_match_id IN (
        SELECT id FROM ProviderEditionMatches
        WHERE provider_edition_item_id = (
          SELECT id FROM ProviderItems WHERE provider = 'tidal' AND entity_type = 'release' AND provider_id = '987654322'
        )
      )
    `).run();

    const Database = (await import("better-sqlite3")).default;
    const lockHeldDuringPlanning: boolean[] = [];
    const originalPrepare = Database.prototype.prepare;
    Database.prototype.prepare = function (this: typeof db, source: string) {
      if (source.includes("WITH target_track AS MATERIALIZED")) {
        lockHeldDuringPlanning.push(writeLockDiagnostics().held);
      }
      return originalPrepare.call(this, source);
    } as typeof originalPrepare;

    captureSqliteWriteLockLabels(true);
    takeSqliteWriteLockLabels();
    let changed: boolean;
    try {
      changed = await refreshServiceModule.RefreshAlbumService.rematchStoredProviderRelease("tidal", "987654322", relMbid);
    } finally {
      Database.prototype.prepare = originalPrepare;
    }
    const labels = takeSqliteWriteLockLabels();
    captureSqliteWriteLockLabels(false);

    assert.equal(changed, true);
    assert.ok(lockHeldDuringPlanning.length >= 1, "expected acquisition planning candidate SQL to run during rematch replan");
    assert.ok(
      lockHeldDuringPlanning.every((held) => held === false),
      `acquisition planning must run outside withSqliteWriteGate, observed held=${JSON.stringify(lockHeldDuringPlanning)}`,
    );
    assert.deepEqual(
      labels.filter((label) => label.startsWith("rematch-stored-release:")),
      ["rematch-stored-release:tidal"],
    );
    assert.deepEqual(
      labels.filter((label) => label.startsWith("provider-release-replan:")),
      ["provider-release-replan:tidal"],
    );
    const planAfter = db.prepare(`
      SELECT state FROM AcquisitionPlans WHERE library_id = ? AND edition_id = ?
    `).get(libraryId, editionId) as { state: string } | undefined;
    assert.equal(planAfter?.state, "current");
  } finally {
    captureSqliteWriteLockLabels(false);
    db.prepare("DELETE FROM LibraryEditions WHERE library_id = ? AND edition_id = ?").run(libraryId, editionId);
    db.prepare("DELETE FROM LibraryAlbums WHERE library_id = ? AND release_group_id = ?").run(libraryId, albumId);
    db.prepare("DELETE FROM AcquisitionPlans WHERE library_id = ? AND edition_id = ?").run(libraryId, editionId);
  }
});

test("a refused FLAC makes the app read which quality the service has of each track", async () => {
  const { db } = dbModule;
  const { streamingProviderManager } = await import("../providers/index.js");
  const { ProviderCatalogRepository } = await import("../providers/provider-catalog-repository.js");
  const deezer = streamingProviderManager.getStreamingProvider("deezer");
  const insert = db.prepare("INSERT INTO ProviderItems (provider, entity_type, provider_id, title, availability) VALUES ('deezer', ?, ?, ?, 'available') RETURNING id").pluck();
  const album = insert.get("release", "373706", "What'd I Say") as number;
  const tracks = ["4006540", "4006542"].map((id, index) => {
    const track = insert.get("track", id, `Track ${index + 1}`) as number;
    db.prepare("INSERT INTO ProviderEditionMembers (provider_edition_item_id, member_item_id, medium_position, position) VALUES (?, ?, 1, ?)").run(album, track, index + 1);
    new ProviderCatalogRepository(db).replaceAudioVariants(track, refreshServiceModule.providerAudioVariants("deezer", ["FLAC", "MP3_320"]), { provider: "deezer" });
    return track;
  });
  const qualities = () => tracks.map((track) => db.prepare(
    "SELECT quality_class FROM ProviderItemAudioVariants WHERE provider_item_id = ? AND availability = 'available'",
  ).pluck().all(track));
  const listed = { "4006540": "MP3_320", "4006542": "FLAC" } as Record<string, string>;
  let reads = 0;
  const original = deezer.getAlbumTracks;
  deezer.getAlbumTracks = (async () => {
    reads += 1;
    return Object.entries(listed).map(([providerId, quality]) => ({ providerId, quality, qualityTags: [quality] }));
  }) as unknown as typeof original;
  try {
    const refused = (entityType: string, providerId: string) =>
      refreshServiceModule.RefreshAlbumService.refreshRefusedQuality({ provider: "deezer", entityType, providerId });
    assert.deepEqual(qualities(), [["lossless"], ["lossless"]]);

    assert.equal(await refused("track", "4006540"), true);
    assert.deepEqual(qualities(), [["lossy"], ["lossless"]]);
    assert.equal(await refused("track", "4006542"), false, "Deezer still lists it as FLAC, so the refusal has another cause");

    listed["4006542"] = "MP3_128";
    assert.equal(await refused("album", "373706"), true);
    assert.deepEqual(qualities(), [["lossy"], ["lossy"]]);
    assert.equal(await refused("track", "4006542"), true, "a plan from before the correction does not count against the offer");
    assert.equal(reads, 3, "what is already known is not asked again");
  } finally {
    deezer.getAlbumTracks = original;
  }
});
