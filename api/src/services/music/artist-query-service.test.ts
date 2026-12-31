import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import Database from "better-sqlite3";
import {
  enableVideoLibraryForTests,
  selectVideoInVideoLibraries,
  seedLibraryArtistMonitoring,
} from "../../test-support/active-schema-fixture.js";
import { seedSelectedAcquisitionPlan } from "../../test-support/acquisition-plan-fixture.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-artist-query-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;
process.env.JWT_SECRET = "artist-query-test";

let dbModule: typeof import("../../database.js");
let artistQueryModule: typeof import("./artist-query-service.js");
let servarrMetadataModule: typeof import("../metadata/servarr-metadata.js");
let artistStatisticsModule: typeof import("./artist-statistics-service.js");
let artistTopTrackModule: typeof import("./artist-top-track-service.js");

before(async () => {
  dbModule = await import("../../database.js");
  dbModule.initDatabase();
  enableVideoLibraryForTests(dbModule.db);
  artistQueryModule = await import("./artist-query-service.js");
  servarrMetadataModule = await import("../metadata/servarr-metadata.js");
  artistStatisticsModule = await import("./artist-statistics-service.js");
  artistTopTrackModule = await import("./artist-top-track-service.js");
});

beforeEach(() => {
  const { db } = dbModule;
  db.prepare("DELETE FROM TrackFiles").run();
  db.prepare("DELETE FROM AcquisitionPlanTracks").run();
  db.prepare("DELETE FROM AcquisitionPlanSources").run();
  // Release the deferred plan reference before its rows go.
  db.prepare("UPDATE LibraryEditions SET preferred_plan_key = NULL").run();
  db.prepare("DELETE FROM AcquisitionPlans").run();
  db.prepare("DELETE FROM LibraryEditions").run();
  db.prepare("DELETE FROM LibraryAlbums").run();
  db.prepare("DELETE FROM LibraryArtists").run();
  db.prepare("DELETE FROM ProviderTrackMatches").run();
  db.prepare("DELETE FROM ProviderVideoMatches").run();
  db.prepare("DELETE FROM ProviderEditionMatches").run();
  db.prepare("DELETE FROM ProviderEditionMembers").run();
  db.prepare("DELETE FROM ProviderItemAudioVariants").run();
  db.prepare("DELETE FROM ProviderItems").run();
  db.prepare("DELETE FROM Tracks").run();
  db.prepare("DELETE FROM Recordings").run();
  db.prepare("DELETE FROM AlbumEditions").run();
  db.prepare("DELETE FROM ArtistReleaseGroups").run();
  db.prepare("DELETE FROM Albums").run();
  db.prepare("DELETE FROM LibraryArtists").run();
  db.prepare("DELETE FROM ArtistMetadata").run();
});

/** The page of an artist whose tracks were ranked, as curation leaves them. */
async function readArtistPage(artistId: string, sections?: Parameters<typeof artistQueryModule.ArtistQueryService.getArtistPage>[1]) {
  await artistTopTrackModule.ArtistTopTrackService.rebuildForArtist(artistId, artistId, "test");
  return artistQueryModule.ArtistQueryService.getArtistPage(artistId, sections);
}

after(() => {
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function seedCanonicalArtistPage() {
  const { db } = dbModule;
  const artistMetadata = db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name, popularity)
    VALUES ('artist-mbid-1', 'Canonical Artist', 77)
    RETURNING id
  `).get() as { id: number };

  db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type, first_release_date, images)
    VALUES (
      'release-group-mbid-1', 'artist-mbid-1', 'Canonical Album', 'Album', '2024-01-01',
      '[{"coverType":"Cover","url":"https://images.lidarr.audio/cache/https://coverartarchive.org/release/release-mbid-1/seed.jpg"}]'
    )
  `).run();

  db.prepare(`
    INSERT INTO AlbumEditions (
      id, foreign_release_id, mbid, release_group_mbid, artist_mbid,
      title, status, country, date, media_count, track_count
    )
    VALUES (
      201, 'release-mbid-1', 'release-mbid-1', 'release-group-mbid-1', 'artist-mbid-1',
      'Canonical Album', 'Official', 'XW', '2024-01-01', 1, 1
    )
  `).run();

  const releaseGroup = db.prepare(`
    SELECT id FROM Albums WHERE mbid = 'release-group-mbid-1'
  `).get() as { id: number };
  const library = db.prepare(`
    SELECT id FROM Libraries WHERE name = 'Stereo'
  `).get() as { id: number };
  db.prepare(`
    INSERT INTO LibraryAlbums (
      library_id, release_group_id, selection_mode, locked, reason, curation_version
    ) VALUES (?, ?, 'manual', 1, 'test', 1)
  `).run(library.id, releaseGroup.id);
  seedLibraryArtistMonitoring(db, "artist-mbid-1");
  db.prepare(`
    UPDATE LibraryArtists
    SET metadata_last_checked_at = CURRENT_TIMESTAMP
    WHERE artist_metadata_id = ?
  `).run(artistMetadata.id);
  db.prepare(`
    INSERT INTO LibraryEditions (
      library_id, edition_id, selection_mode, reason, curation_version
    ) VALUES (?, 201, 'manual', 'test', 1)
  `).run(library.id);

  db.prepare(`
    INSERT INTO Recordings (
      id, foreign_recording_id, mbid, artist_metadata_id, artist_mbid,
      title, length_ms, is_video, metadata_status
    )
    VALUES (
      301, 'recording-mbid-1', 'recording-mbid-1', ?, 'artist-mbid-1',
      'Canonical Track', 180000, 0, 'musicbrainz'
    )
  `).run(artistMetadata.id);

  db.prepare(`
    INSERT INTO Tracks (
      id, foreign_track_id, foreign_recording_id, mbid, release_mbid, recording_mbid,
      medium_position, position, number, title, length_ms
    )
    VALUES (
      401, 'track-mbid-1', 'recording-mbid-1', 'track-mbid-1', 'release-mbid-1', 'recording-mbid-1',
      1, 1, '1', 'Canonical Track', 180000
    )
  `).run();

  db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title, cover_id, duration_ms
    ) VALUES ('tidal', 'track', 'provider-track-1', 'Canonical Track', '13bb32e2-e326-4ee5-be74-f3320ad3379c', 180)
  `).run();

  db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title, cover_id, provider_url
    ) VALUES ('tidal', 'release', 'provider-album-1', 'Canonical Album', '13bb32e2-e326-4ee5-be74-f3320ad3379c', 'https://soundcloud.com/example/sets/canonical-album')
  `).run();

  const providerTrack = db.prepare(`
    SELECT id FROM ProviderItems
    WHERE provider = 'tidal' AND entity_type = 'track' AND provider_id = 'provider-track-1'
  `).get() as { id: number };
  const providerRelease = db.prepare(`
    SELECT id FROM ProviderItems
    WHERE provider = 'tidal' AND entity_type = 'release' AND provider_id = 'provider-album-1'
  `).get() as { id: number };
  const releaseMember = db.prepare(`
    INSERT INTO ProviderEditionMembers (
      provider_edition_item_id, member_item_id, medium_position, position
    ) VALUES (?, ?, 1, 1)
    RETURNING id
  `).get(providerRelease.id, providerTrack.id) as { id: number };
  const releaseMatch = db.prepare(`
    INSERT INTO ProviderEditionMatches (
      provider_edition_item_id, edition_id, relation, match_state,
      decision_source, confidence, method, matcher_version
    ) VALUES (?, 201, 'exact', 'accepted', 'automatic', 1, 'test', 1)
    RETURNING id
  `).get(providerRelease.id) as { id: number };
  const trackMatch = db.prepare(`
    INSERT INTO ProviderTrackMatches (
      provider_track_item_id, provider_edition_member_id, provider_edition_match_id, track_id,
      recording_id, match_state, decision_source, confidence, method,
      matcher_version
    ) VALUES (?, ?, ?, 401, 301, 'accepted', 'automatic', 1, 'test', 1)
    RETURNING id
  `).get(providerTrack.id, releaseMember.id, releaseMatch.id) as { id: number };
  const variant = db.prepare(`
    INSERT INTO ProviderItemAudioVariants (
      provider_item_id, variant_key, quality_class, provider_quality_label,
      availability
    ) VALUES (?, 'lossless', 'lossless', 'LOSSLESS', 'available')
    RETURNING id
  `).get(providerTrack.id) as { id: number };
  const libraryRelease = db.prepare(`
    SELECT id FROM LibraryEditions WHERE library_id = ? AND edition_id = 201
  `).get(library.id) as { id: number };
  const plan = seedSelectedAcquisitionPlan(db, { libraryEditionId: libraryRelease.id, provider: 'tidal' }) as { id: number };
  const source = db.prepare(`
    INSERT INTO AcquisitionPlanSources (
      plan_id, provider_edition_match_id, role, sort_order
    ) VALUES (?, ?, 'primary', 0)
    RETURNING id
  `).get(plan.id, releaseMatch.id) as { id: number };
  db.prepare(`
    INSERT INTO AcquisitionPlanTracks (
      plan_id, track_id, source_id, provider_track_match_id,
      provider_audio_variant_id, source_quality_snapshot
    ) VALUES (?, 401, ?, ?, ?, '{"quality":"LOSSLESS"}')
  `).run(plan.id, source.id, trackMatch.id, variant.id);

  db.prepare(`
    INSERT INTO Recordings (
      id, foreign_recording_id, mbid, artist_metadata_id, artist_mbid, title, length_ms, is_video, metadata_status, release_date, cover_image_id
    ) VALUES (501, 'video-recording-mbid-1', 'video-recording-mbid-1', ?, 'artist-mbid-1', 'Canonical Video', 210000, 1, 'musicbrainz', '2024-02-01', 'video-cover')
  `).run(artistMetadata.id);
  selectVideoInVideoLibraries(db, 501);

  const providerVideo = db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title, duration_ms, release_date, cover_id, provider_url
    ) VALUES ('tidal', 'video', 'provider-video-1', 'Canonical Video', 210, '2024-02-01', 'video-offer-cover', 'https://tidal.com/browse/video/provider-video-1')
    RETURNING id
  `).get() as { id: number };
  db.prepare(`
    INSERT INTO ProviderVideoMatches (
      provider_video_item_id, recording_id, match_state, decision_source,
      confidence, method, matcher_version
    ) VALUES (?, 501, 'accepted', 'automatic', 1, 'test', 1)
  `).run(providerVideo.id);


  return { artistId: "artist-mbid-1", artistMetadataId: artistMetadata.id };
}

test("artist page uses canonical release groups, tracks, and video recordings", async () => {
  const { artistId } = seedCanonicalArtistPage();

  const page = await readArtistPage(artistId);
  assert.ok(page);

  const modules = (page?.rows || []).flatMap((row: any) => row.modules || []);
  const albums = modules.find((module: any) => module.title === "Albums")?.items || [];
  const topTracks = modules.find((module: any) => module.title === "Top Tracks")?.items || [];
  const videos = modules.find((module: any) => module.title === "Videos")?.items || [];

  assert.equal(page?.album_count, 1);
  assert.equal(page?.monitored_album_count, 1);
  assert.equal(page?.needs_scan, false);

  assert.equal(albums.length, 1);
  assert.equal(albums[0].id, "release-group-mbid-1");
  assert.equal(albums[0].title, "Canonical Album");
  assert.equal(albums[0].source, "musicbrainz");
  assert.equal(albums[0].monitored_lock, true);
  assert.equal(albums[0].selected_provider_id, "provider-album-1");
  assert.equal(albums[0].stereo_provider_url, "https://soundcloud.com/example/sets/canonical-album");
  assert.match(albums[0].cover_art_url, /^\/media-cover\/Albums\/release-group-mbid-1\/cover\.jpg\?source=canonical&rev=[a-f0-9]{16}$/);
  assert.equal(albums[0].stereo_provider_url, "https://soundcloud.com/example/sets/canonical-album");
  assert.equal(albums[0].provider_cover_id, "13bb32e2-e326-4ee5-be74-f3320ad3379c");
  assert.equal(albums.some((album: any) => album.title === "Stale provider Album"), false);

  assert.equal(topTracks.length, 1);
  assert.equal(topTracks[0].id, "track-mbid-1");
  assert.equal(topTracks[0].album?.id, "release-group-mbid-1");
  assert.equal(topTracks[0].album?.title, "Canonical Album");
  assert.equal(topTracks[0].is_monitored, true);
  assert.equal(topTracks[0].monitored_lock, true);

  assert.equal(videos.length, 1);
  assert.equal(videos[0].id, "501");
  assert.equal(videos[0].title, "Canonical Video");
  assert.equal(videos[0].provider, "tidal");
  assert.equal(String(videos[0].provider_id), "provider-video-1");
  assert.equal(videos[0].is_monitored, true);
  assert.equal(videos.some((video: any) => video.title === "Stale provider Video"), false);
});

test("a donor album matched onto this release group is not the album provider", async () => {
  const { artistId } = seedCanonicalArtistPage();
  const { db } = dbModule;
  db.prepare("UPDATE AcquisitionPlans SET composition = 'composite'").run();
  db.prepare("UPDATE ProviderEditionMatches SET relation = 'overlap' WHERE edition_id = 201").run();

  const page = await readArtistPage(artistId);
  const modules = (page?.rows || []).flatMap((row: any) => row.modules || []);
  const albums = modules.find((module: any) => module.title === "Albums")?.items || [];
  assert.equal(albums[0].selected_provider_id, null);
  assert.equal(albums[0].stereo_provider_url, null);
  assert.notEqual(albums[0].provider_cover_id, "13bb32e2-e326-4ee5-be74-f3320ad3379c");
});

test("artist page sections can be loaded independently", async () => {
  const { artistId } = seedCanonicalArtistPage();
  const identity = await readArtistPage(artistId, {
    includeReleaseGroups: false,
    includeTracks: false,
    includeVideos: false,
    includeStatistics: false,
  });
  const summary = await readArtistPage(artistId, {
    includeReleaseGroups: true,
    includeTracks: false,
    includeVideos: false,
  });
  const tracks = await readArtistPage(artistId, {
    includeReleaseGroups: false,
    includeTracks: true,
    includeVideos: false,
  });
  const videos = await readArtistPage(artistId, {
    includeReleaseGroups: false,
    includeTracks: false,
    includeVideos: true,
  });

  const moduleTypes = (page: any) => (page.rows || [])
    .flatMap((row: any) => row.modules || [])
    .map((module: any) => module.type);
  assert.equal(identity.artist.name, "Canonical Artist");
  assert.deepEqual(moduleTypes(identity), []);
  assert.deepEqual(moduleTypes(summary), ["ALBUM"]);
  assert.deepEqual(moduleTypes(tracks), ["TRACK_LIST"]);
  assert.deepEqual(moduleTypes(videos), ["VIDEO_LIST"]);
});

test("artist page top tracks ignore unselected alternate editions", async () => {
  const { artistId } = seedCanonicalArtistPage();
  const { db } = dbModule;
  const artistMetadata = db.prepare(`
    SELECT id FROM ArtistMetadata WHERE mbid = 'artist-mbid-1'
  `).get() as { id: number };

  db.prepare(`
    INSERT INTO AlbumEditions (
      id, foreign_release_id, mbid, release_group_mbid, artist_mbid,
      title, status, country, date, media_count, track_count
    )
    VALUES (
      202, 'release-mbid-atmos', 'release-mbid-atmos', 'release-group-mbid-1', 'artist-mbid-1',
      'Canonical Album', 'Official', 'XW', '2024-01-01', 1, 1
    )
  `).run();

  db.prepare(`
    INSERT INTO Recordings (
      id, foreign_recording_id, mbid, artist_metadata_id, artist_mbid,
      title, length_ms, is_video, metadata_status
    )
    VALUES (
      302, 'recording-mbid-atmos', 'recording-mbid-atmos', ?, 'artist-mbid-1',
      'Canonical Track', 180000, 0, 'musicbrainz'
    )
  `).run(artistMetadata.id);

  db.prepare(`
    INSERT INTO Tracks (
      id, foreign_track_id, foreign_recording_id, mbid, release_mbid, recording_mbid,
      medium_position, position, number, title, length_ms
    )
    VALUES (
      402, 'track-mbid-atmos', 'recording-mbid-atmos', 'track-mbid-atmos', 'release-mbid-atmos', 'recording-mbid-atmos',
      1, 1, '1', 'Canonical Track', 180000
    )
  `).run();

  db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title, cover_id, duration_ms
    ) VALUES ('tidal', 'track', 'provider-track-atmos', 'Canonical Track', '13bb32e2-e326-4ee5-be74-f3320ad3379c', 180)
  `).run();

  const page = await readArtistPage(artistId);
  const modules = (page?.rows || []).flatMap((row: any) => row.modules || []);
  const topTracks = modules.find((module: any) => module.title === "Top Tracks")?.items || [];

  assert.equal(topTracks.length, 1);
  assert.equal(topTracks[0].title, "Canonical Track");
  assert.equal(topTracks[0].preview_provider_track_id, "provider-track-1");
  assert.deepEqual(topTracks[0].qualityTags, ["LOSSLESS"]);
});

test("artist page top tracks resolve provider previews through typed plan matches", async () => {
  const { artistId } = seedCanonicalArtistPage();

  // Provider items never carry a direct canonical track/recording id anymore;
  // the preview resolves purely through the typed plan matches seeded above.
  const page = await readArtistPage(artistId, {
    includeReleaseGroups: false,
    includeTracks: true,
    includeVideos: false,
  });
  const modules = (page?.rows || []).flatMap((row: any) => row.modules || []);
  const topTracks = modules.find((module: any) => module.title === "Top Tracks")?.items || [];

  assert.equal(topTracks.length, 1);
  assert.equal(topTracks[0].preview_provider, "tidal");
  assert.equal(topTracks[0].preview_provider_track_id, "provider-track-1");
});

test("artist page top tracks prefer the selected plan provider over a newer alternate offer", async () => {
  const { artistId } = seedCanonicalArtistPage();
  const { db } = dbModule;

  // The tidal offer's release membership is already seeded; only the backdated
  // updated_at matters here (the newer apple alternate must not win the preview).
  db.prepare(`
    UPDATE ProviderItems
    SET updated_at = '2020-01-01T00:00:00.000Z'
    WHERE provider = 'tidal' AND provider_id = 'provider-track-1'
  `).run();
  db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title, updated_at
    ) VALUES ('apple-music', 'track', 'apple-track-newer', 'Canonical Track', '2026-01-01T00:00:00.000Z')
  `).run();

  const page = await readArtistPage(artistId, {
    includeReleaseGroups: false,
    includeTracks: true,
    includeVideos: false,
  });
  const topTracks = (page?.rows || [])
    .flatMap((row: any) => row.modules || [])
    .find((module: any) => module.title === "Top Tracks")?.items || [];

  assert.equal(topTracks.length, 1);
  assert.equal(topTracks[0].preview_provider, "tidal");
  assert.equal(topTracks[0].preview_provider_track_id, "provider-track-1");
});

test("popular tracks go by the popularity of their recording", async () => {
  const { artistId } = seedCanonicalArtistPage();
  const { db } = dbModule;
  db.prepare("UPDATE Recordings SET popularity = 30 WHERE id = 301").run();
  db.prepare(`
    INSERT INTO Recordings (
      id, foreign_recording_id, mbid, artist_mbid, title, length_ms, popularity, is_video, metadata_status
    ) VALUES (302, 'recording-mbid-2', 'recording-mbid-2', 'artist-mbid-1', 'Provider Favorite', 190000, 80, 0, 'musicbrainz')
  `).run();
  db.prepare(`
    INSERT INTO Tracks (
      id, foreign_track_id, foreign_recording_id, mbid, release_mbid, recording_mbid,
      medium_position, position, number, title, length_ms
    ) VALUES (402, 'track-mbid-2', 'recording-mbid-2', 'track-mbid-2', 'release-mbid-1', 'recording-mbid-2', 1, 2, '2', 'Provider Favorite', 190000)
  `).run();

  const page = await readArtistPage(artistId, { includeReleaseGroups: false, includeTracks: true, includeVideos: false });
  const tracks = (page?.rows || [])
    .flatMap((row: any) => row.modules || [])
    .find((module: any) => module.title === "Top Tracks")?.items || [];
  assert.deepEqual(tracks.map((track: any) => [track.title, track.popularity]), [["Provider Favorite", 80], ["Canonical Track", 30]]);
});

test("a popular song is one row with its own files, and a remix is another song", async () => {
  const { artistId } = seedCanonicalArtistPage();
  const { db } = dbModule;
  const artistMetadata = db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = 'artist-mbid-1'").get() as { id: number };
  const seed = (id: number, title: string, lengthMs: number, popularity: number, isrc: string, hasFile: boolean) => {
    db.prepare(`
      INSERT INTO Recordings (id, foreign_recording_id, mbid, artist_metadata_id, artist_mbid, title, length_ms, popularity, isrcs, is_video, metadata_status)
      VALUES (?, ?, ?, ?, 'artist-mbid-1', ?, ?, ?, ?, 0, 'musicbrainz')
    `).run(id, `rec-${id}`, `rec-${id}`, artistMetadata.id, title, lengthMs, popularity, JSON.stringify([isrc]));
    db.prepare(`
      INSERT INTO Tracks (id, foreign_track_id, foreign_recording_id, mbid, release_mbid, recording_mbid, medium_position, position, number, title, length_ms)
      VALUES (?, ?, ?, ?, 'release-mbid-1', ?, 1, ?, ?, ?, ?)
    `).run(id, `track-${id}`, `rec-${id}`, `track-${id}`, `rec-${id}`, id, String(id), title, lengthMs);
    if (hasFile) {
      db.prepare(`
        INSERT INTO TrackFiles (artist_metadata_id, album_edition_id, track_id, recording_id, file_path, relative_path, library_root, filename, extension, file_type, file_class, quality, library_slot, library_id)
        VALUES (?, (SELECT album_edition_id FROM Tracks WHERE id = ?), ?, ?, ?, ?, ?, ?, 'flac', 'track', 'audio', 'lossless', 'stereo', (SELECT id FROM Libraries WHERE name = 'Stereo'))
      `).run(artistMetadata.id, id, id, id, path.join(tempDir, `${id}.flac`), `${id}.flac`, tempDir, `${id}.flac`);
      fs.writeFileSync(path.join(tempDir, `${id}.flac`), "audio");
    }
  };
  seed(9501, "Titanium", 245_000, 90, "GB28K1100036", false);
  seed(9502, "Titanium", 246_000, 70, "GB28K1100036", true);
  seed(9503, "Titanium (Future Rave remix)", 211_000, 60, "GB28K2100001", true);
  seed(9504, "Titanium", 390_000, 50, "GB28K1100099", true);

  const page = await readArtistPage(artistId, { includeReleaseGroups: false, includeTracks: true, includeVideos: false });
  const tracks = (page?.rows || [])
    .flatMap((row: any) => row.modules || [])
    .find((module: any) => module.title === "Top Tracks")?.items || [];
  assert.deepEqual(
    tracks.filter((track: any) => track.title.startsWith("Titanium"))
      .map((track: any) => [track.title, track.duration, track.popularity, track.files.map((file: any) => path.basename(file.file_path))]),
    [["Titanium", 246, 90, ["9502.flac"]], ["Titanium (Future Rave remix)", 211, 60, ["9503.flac"]]],
  );
});

test("artist top-track projection returns the indexed top 100 recordings", async () => {
  const { artistId } = seedCanonicalArtistPage();
  const { db } = dbModule;
  const artistMetadata = db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = 'artist-mbid-1'")
    .get() as { id: number };

  db.transaction(() => {
    const insertRecording = db.prepare(`
      INSERT INTO Recordings (
        foreign_recording_id, mbid, artist_metadata_id, artist_mbid,
        title, length_ms, popularity, is_video, metadata_status
      ) VALUES (?, ?, ?, 'artist-mbid-1', ?, 180000, ?, 0, 'musicbrainz')
    `);
    const insertTrack = db.prepare(`
      INSERT INTO Tracks (
        foreign_track_id, foreign_recording_id, mbid, release_mbid, recording_mbid,
        medium_position, position, number, title, length_ms
      ) VALUES (?, ?, ?, 'release-mbid-1', ?, 1, ?, ?, ?, 180000)
    `);

    for (let index = 1; index <= 120; index += 1) {
      const recordingMbid = `ranked-recording-${index}`;
      const trackMbid = `ranked-track-${index}`;
      const title = `Ranked Track ${index}`;
      insertRecording.run(recordingMbid, recordingMbid, artistMetadata.id, title, index);
      insertTrack.run(trackMbid, recordingMbid, trackMbid, recordingMbid, index + 1, String(index + 1), title);
    }
  })();

  const page = await readArtistPage(artistId, {
    includeReleaseGroups: false,
    includeTracks: true,
    includeVideos: false,
  });
  const topTracks = (page?.rows || [])
    .flatMap((row: any) => row.modules || [])
    .find((module: any) => module.title === "Top Tracks")?.items || [];

  assert.equal(topTracks.length, 100);
  assert.equal(topTracks[0].title, "Ranked Track 120");
  assert.equal(topTracks[99].title, "Ranked Track 21");
  const projectionState = db.prepare(
    "SELECT row_count FROM ArtistTopTrackProjectionState WHERE artist_metadata_id = ?",
  ).get(artistMetadata.id) as { row_count: number } | undefined;
  assert.equal(
    projectionState?.row_count,
    100,
  );
});

test("artist list and album helper count canonical release groups and tracks", () => {
  const { artistId } = seedCanonicalArtistPage();

  // Credited-release rows are often written before the canonical Albums row is
  // assigned, so their integer FK may legitimately be null. They must still
  // collapse onto the same canonical release group instead of doubling stats.
  dbModule.db.prepare(`
    INSERT INTO ArtistReleaseGroups (
      artist_metadata_id, artist_mbid, release_group_id, release_group_mbid, relationship
    ) VALUES (
      (SELECT id FROM ArtistMetadata WHERE mbid = 'artist-mbid-1'),
      'artist-mbid-1', NULL, 'release-group-mbid-1', 'primary'
    )
  `).run();

  // Statistics are precomputed off the request path (command workers refresh
  // them on scan); the list reads the cached ArtistStatistics table rather than
  // recomputing synchronously, so refresh once here to populate it.
  artistStatisticsModule.ArtistStatisticsService.refresh();

  const list = artistQueryModule.ArtistQueryService.listArtists({
    limit: 10,
    offset: 0,
    includeDownloadStats: false,
  });

  const artist = list.items.find((item: any) => item.id === artistId) as any;
  assert.ok(artist);
  assert.equal(artist?.album_count, 1);
  assert.equal(artist?.monitored_album_count, 1);
  assert.equal(artist?.track_count, 1);
  assert.equal(artist?.monitored_track_count, 1);

  const albums = artistQueryModule.ArtistQueryService.getArtistAlbums(artistId);
  assert.equal(albums.length, 1);
  assert.equal(albums[0].id, "release-group-mbid-1");
  assert.equal(albums[0].title, "Canonical Album");
  assert.equal(albums[0].source, "musicbrainz");
  assert.match(albums[0].cover_art_url, /^\/media-cover\/Albums\/release-group-mbid-1\/cover\.jpg\?source=canonical&rev=[a-f0-9]{16}$/);
  assert.equal(albums.some((album: any) => album.title === "Stale provider Album"), false);
});

test("the artist list sorts by the space an artist takes, and tells it", () => {
  seedCanonicalArtistPage();
  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('artist-big', 'Zappa')").run();
  seedLibraryArtistMonitoring(dbModule.db, "artist-big");
  artistStatisticsModule.ArtistStatisticsService.refresh();
  dbModule.db.prepare(`
    INSERT INTO ArtistStatistics (library_id, artist_metadata_id, artist_mbid, size_on_disk)
    SELECT library_id, artist_metadata_id, 'artist-big', 5000 FROM LibraryArtists
    WHERE artist_metadata_id = (SELECT id FROM ArtistMetadata WHERE mbid = 'artist-big')
    ON CONFLICT(library_id, artist_metadata_id) DO UPDATE SET size_on_disk = 5000
  `).run();
  const list = (dir: string) => artistQueryModule.ArtistQueryService.listArtists({ limit: 10, offset: 0, sort: "size", dir })
    .items.map((artist: any) => [artist.name, artist.size_on_disk]);
  assert.deepEqual(list("desc")[0], ["Zappa", 5000]);
  assert.deepEqual(list("asc").at(-1), ["Zappa", 5000]);
});

test("artist page does not treat a due metadata refresh as needs_scan", async () => {
  const { artistId } = seedCanonicalArtistPage();
  dbModule.  db.prepare(`
    UPDATE LibraryArtists
    SET metadata_last_checked_at = datetime('now', '-10 days')
    WHERE artist_metadata_id = (SELECT id FROM ArtistMetadata WHERE mbid = ?)
  `).run(artistId);

  const page = await readArtistPage(artistId);
  assert.equal(page?.needs_scan, false);
  assert.ok(page?.artist?.last_scanned);
});

test("artist list excludes unhydrated mbid-named shells until they gain library presence", () => {
  seedCanonicalArtistPage();

  const shellMbid = "0a1b2c3d-1111-2222-3333-444455556666";
  dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)`).run(shellMbid, shellMbid);

  const list = artistQueryModule.ArtistQueryService.listArtists({
    limit: 50,
    offset: 0,
    includeDownloadStats: false,
    includeCounts: false,
  });
  assert.equal(list.items.some((item: any) => item.id === shellMbid), false);

  // Monitoring the shell makes it a managed artist again, so it must reappear
  // even while the display name is still the MBID placeholder.
  seedLibraryArtistMonitoring(dbModule.db, shellMbid);
  const monitoredList = artistQueryModule.ArtistQueryService.listArtists({
    limit: 50,
    offset: 0,
    includeDownloadStats: false,
    includeCounts: false,
  });
  assert.equal(monitoredList.items.some((item: any) => item.id === shellMbid), true);
});

test("artist page album cards prefer cached Servarr Metadata Server artwork over provider fallback", async () => {
  const { artistId } = seedCanonicalArtistPage();
  const { db } = dbModule;
  const servarrMetadataUrl = "https://images.lidarr.audio/cache/https://coverartarchive.org/release/release-mbid-1/cover.jpg";

  db.prepare(`UPDATE Albums SET images = ? WHERE mbid = ?`)
    .run(
      JSON.stringify([{ coverType: "Cover", url: servarrMetadataUrl, source: "Servarr Metadata Server" }]),
      "release-group-mbid-1",
    );

  const page = await readArtistPage(artistId);
  const albums = (page?.rows || [])
    .flatMap((row: any) => row.modules || [])
    .find((module: any) => module.title === "Albums")?.items || [];

  assert.equal(albums.length, 1);
  assert.match(albums[0].cover_art_url, /^\/media-cover\/Albums\/release-group-mbid-1\/cover\.jpg\?source=canonical&rev=[a-f0-9]{16}$/);
  assert.equal(albums[0].provider_cover_id, "13bb32e2-e326-4ee5-be74-f3320ad3379c");
});

test("artist page album cards resolve Servarr Metadata Server artwork before provider fallback on first load", async () => {
  const { artistId } = seedCanonicalArtistPage();
  const { db } = dbModule;
  const servarrMetadataUrl = "https://images.lidarr.audio/cache/https://coverartarchive.org/release/release-mbid-1/first-load.jpg";

  db.prepare(`UPDATE Albums SET images = ? WHERE mbid = ?`)
    .run(
      JSON.stringify([{ coverType: "Cover", url: servarrMetadataUrl, width: 1200, height: 1200 }]),
      "release-group-mbid-1",
    );

  const page = await readArtistPage(artistId);
  const albums = (page?.rows || [])
    .flatMap((row: any) => row.modules || [])
    .find((module: any) => module.title === "Albums")?.items || [];

  assert.equal(albums.length, 1);
  assert.match(albums[0].cover_art_url, /^\/media-cover\/Albums\/release-group-mbid-1\/cover\.jpg\?source=canonical&rev=[a-f0-9]{16}$/);
  assert.equal(albums[0].provider_cover_id, "13bb32e2-e326-4ee5-be74-f3320ad3379c");
});

test("artist page uses provider fallback without hydrating missing release-group artwork", async () => {
  const { artistId } = seedCanonicalArtistPage();
  const { db } = dbModule;
  const originalSync = servarrMetadataModule.servarrMetadata.syncReleaseGroup;
  let syncCalled = false;
  const providerFallbackUrl = "https://resources.tidal.com/images/13bb32e2/e326/4ee5/be74/f3320ad3379c/750x750.jpg";

  db.prepare(`UPDATE Albums SET images = ? WHERE mbid = ?`)
    .run(
      JSON.stringify([{
        coverType: "Cover",
        url: providerFallbackUrl,
        source: "provider-fallback",
      }]),
      "release-group-mbid-1",
    );

  servarrMetadataModule.servarrMetadata.syncReleaseGroup = (async () => {
    syncCalled = true;
  }) as typeof servarrMetadataModule.servarrMetadata.syncReleaseGroup;

  try {
    const page = await readArtistPage(artistId);
    const albums = (page?.rows || [])
      .flatMap((row: any) => row.modules || [])
      .find((module: any) => module.title === "Albums")?.items || [];

    assert.equal(albums.length, 1);
    assert.match(albums[0].cover_art_url, /^\/media-cover\/Albums\/release-group-mbid-1\/cover\.jpg\?source=canonical&rev=[a-f0-9]{16}$/);
    // provider_cover_id is the provider-native identifier (the plugin builds the
    // fetchable URL); core never renders it directly. The provider-fallback URL
    // stored in Albums.images surfaces only through the cached cover_art_url above.
    assert.equal(albums[0].provider_cover_id, "13bb32e2-e326-4ee5-be74-f3320ad3379c");
    assert.equal(syncCalled, false);
  } finally {
    servarrMetadataModule.servarrMetadata.syncReleaseGroup = originalSync;
  }
});

test("artist page uses selected provider artwork for blank release-group artwork without read-time hydration", async () => {
  const { artistId } = seedCanonicalArtistPage();
  const { db } = dbModule;
  const originalSync = servarrMetadataModule.servarrMetadata.syncReleaseGroup;
  let syncCalled = false;

  db.prepare(`UPDATE Albums SET images = NULL WHERE mbid = ?`)
    .run("release-group-mbid-1");

  servarrMetadataModule.servarrMetadata.syncReleaseGroup = (async () => {
    syncCalled = true;
  }) as typeof servarrMetadataModule.servarrMetadata.syncReleaseGroup;

  try {
    const page = await readArtistPage(artistId);
    const albums = (page?.rows || [])
      .flatMap((row: any) => row.modules || [])
      .find((module: any) => module.title === "Albums")?.items || [];

    assert.equal(albums.length, 1);
    // Local media-cover URL is always emitted for the album MBID (bytes fill
    // lazily). Blank Albums.images must not trigger read-time Servarr hydration.
    assert.match(
      albums[0].cover_art_url,
      /^\/media-cover\/Albums\/release-group-mbid-1\/cover\.jpg\?source=canonical&rev=[a-f0-9]{16}$/,
    );
    assert.equal(albums[0].provider_cover_id, "13bb32e2-e326-4ee5-be74-f3320ad3379c");
    assert.equal(syncCalled, false);
  } finally {
    servarrMetadataModule.servarrMetadata.syncReleaseGroup = originalSync;
  }
});

test("artist activity tracks canonical queued work and ignores provider catalog refs", () => {
  const { artistId } = seedCanonicalArtistPage();
  const { db } = dbModule;

  db.prepare(`
    INSERT INTO commands (name, ref_id, payload, status)
    VALUES
      ('DownloadAlbum', 'release-group-mbid-1', '{"releaseGroupMbid":"release-group-mbid-1"}', 'queued'),
      ('DownloadTrack', '401', '{"canonicalTrackId":"401","canonicalTrackMbid":"track-mbid-1"}', 'queued'),
      ('DownloadVideo', '501', '{"canonicalRecordingId":"501"}', 'started'),
      ('DownloadAlbum', 'stale-provider-album', '{"providerId":"stale-provider-album"}', 'queued'),
      ('DownloadVideo', 'stale-provider-video', '{"providerId":"stale-provider-video"}', 'queued')
  `).run();

  const activity = artistQueryModule.ArtistQueryService.getArtistActivity(artistId);

  assert.equal(activity.downloading, true);
  assert.equal(activity.totalActive, 3);
  assert.deepEqual(
    activity.jobs.map((job) => job.type).sort(),
    ["DownloadAlbum", "DownloadTrack", "DownloadVideo"],
  );
});

test("artist activity keeps Refresh & Scan busy through the refresh and its disk scan", () => {
  const { artistId } = seedCanonicalArtistPage();
  const { db } = dbModule;

  db.prepare(`
    INSERT INTO commands (name, ref_id, payload, status)
    VALUES
      ('RefreshArtist', ?, '{"workflow":"refresh-scan"}', 'started'),
      ('RescanFolders', ?, '{"artistIds":["artist-mbid-1"],"workflow":"refresh-scan"}', 'queued')
  `).run(artistId, artistId);

  const activity = artistQueryModule.ArtistQueryService.getArtistActivity(artistId);

  assert.equal(activity.scanning, true);
  assert.equal(activity.libraryScan, true);
  assert.deepEqual(
    activity.jobs
      .map((job) => job.type)
      .filter((type) => type === "RefreshArtist" || type === "RescanFolders")
      .sort(),
    ["RefreshArtist", "RescanFolders"],
  );
});

test("an artist's wide photo is the catalog's original, and only when there is one", async () => {
  const { openMediaCoverProxyToken } = await import("../metadata/media-cover-service.js");
  const photo = "https://images.example/wide.jpg";
  const images = (types: Record<string, string>) => JSON.stringify(Object.entries(types).map(([coverType, url]) => ({ coverType, url })));
  const insert = dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name, images) VALUES (?, ?, ?)");
  const withPhoto = "b0000000-0000-4000-8000-0000000000f1";
  const portraitOnly = "b0000000-0000-4000-8000-0000000000f2";
  insert.run(withPhoto, "With photo", images({ Poster: "https://images.example/p.jpg", Fanart: photo }));
  insert.run(portraitOnly, "Portrait only", images({ Poster: "https://images.example/p.jpg", Banner: "https://images.example/b.jpg" }));

  const url = artistQueryModule.ArtistQueryService.getArtistById(withPhoto)?.cover_image_url;
  assert.equal(openMediaCoverProxyToken(String(url).split("/")[2]), photo);
  assert.equal(artistQueryModule.ArtistQueryService.getArtistById(portraitOnly)?.cover_image_url, null);
});

test("artist page top tracks read canonical RecordingArtistCredits over stale Recordings.credits JSON", async () => {
  const { artistId, artistMetadataId } = seedCanonicalArtistPage();
  const { db } = dbModule;
  const guest = db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('artist-guest-1', 'Guest Artist') RETURNING id").get() as { id: number };
  const releaseGroup = db.prepare("SELECT id FROM Albums WHERE mbid = 'release-group-mbid-1'").get() as { id: number };
  db.prepare("UPDATE Albums SET artist_metadata_id = ? WHERE id = ?").run(artistMetadataId, releaseGroup.id);
  db.prepare("UPDATE AlbumEditions SET release_group_id = ?, artist_metadata_id = ? WHERE id = 201").run(releaseGroup.id, artistMetadataId);

  const rec = db.prepare(`
    INSERT INTO Recordings (mbid, artist_mbid, artist_metadata_id, title, length_ms, popularity, credits)
    VALUES ('rec-top-credit', 'artist-mbid-1', ?, 'Top Credit Track', 200000, 90, ?)
    RETURNING id
  `).get(artistMetadataId, JSON.stringify([{ id: "stale-id", name: "Stale Provider Artist", join_phrase: "" }])) as { id: number };
  db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, album_edition_id, recording_mbid, recording_id, medium_position, position, title, length_ms)
    VALUES ('trk-top-credit', 'release-mbid-1', 201, 'rec-top-credit', ?, 1, 2, 'Top Credit Track', 200000)
  `).run(rec.id);
  db.prepare(`
    INSERT INTO RecordingArtistCredits (recording_id, artist_id, ordinal, credited_name, join_phrase)
    VALUES (?, ?, 0, 'Canonical Artist', ' feat. '), (?, ?, 1, 'Guest Artist', '')
  `).run(rec.id, artistMetadataId, rec.id, guest.id);

  const page = await readArtistPage(artistId, {
    includeTracks: true,
    includeReleaseGroups: false,
    includeVideos: false,
    includeStatistics: false,
  });
  const topTrackModule = page?.rows?.flatMap((row: any) => row.modules ?? []).find((mod: any) => mod.type === "TRACK_LIST");
  const track = topTrackModule?.items?.find((item: any) => item.id === "trk-top-credit");
  assert.deepEqual(track?.artist_credits, [
    { id: "artist-mbid-1", name: "Canonical Artist", join_phrase: " feat. " },
    { id: "artist-guest-1", name: "Guest Artist", join_phrase: "" },
  ]);
});

test("getArtistPage eliminates redundant ArtistMetadata queries, duplicate album completion scans, and sync fs.existsSync", async () => {
  const { artistId, artistMetadataId } = seedCanonicalArtistPage();
  const { db } = dbModule;
  const fanartUrl = "https://images.example/artist-fanart.jpg";
  db.prepare("UPDATE ArtistMetadata SET images = ? WHERE id = ?").run(
    JSON.stringify([{ coverType: "Fanart", url: fanartUrl }]),
    artistMetadataId,
  );
  const stereoLibrary = db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number };
  const spatialLibrary = db.prepare("SELECT id FROM Libraries WHERE name = 'Spatial'").get() as { id: number };
  const releaseGroup = db.prepare("SELECT id FROM Albums WHERE mbid = 'release-group-mbid-1'").get() as { id: number };
  const configModule = await import("../config/config.js");
  const prevConfig = configModule.readConfig();
  configModule.writeConfig({ ...prevConfig, filtering: { ...prevConfig.filtering, include_spatial: true } });
  db.prepare("UPDATE Libraries SET enabled = 1 WHERE id = ?").run(spatialLibrary.id);
  db.prepare(`
    INSERT INTO LibraryAlbums (library_id, release_group_id, selection_mode, locked, reason, curation_version)
    VALUES (?, ?, 'manual', 1, 'test', 1)
  `).run(spatialLibrary.id, releaseGroup.id);
  db.prepare(`
    INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, reason, curation_version)
    VALUES (?, 201, 'manual', 'test', 1)
  `).run(spatialLibrary.id);
  // Complete Stereo only (Spatial stays missing) -> 1 of 2 audio library items complete = 50%.
  db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, album_edition_id, track_id, recording_id,
      file_path, relative_path, library_root, filename, extension,
      file_type, file_class, quality, library_slot, library_id
    ) VALUES (?, 201, 401, 301, '/music/canonical.flac', 'canonical.flac', '/music', 'canonical.flac', 'flac', 'track', 'audio', 'lossless', 'stereo', ?)
  `).run(artistMetadataId, stereoLibrary.id);

  // Add an artist-level metadata file row to prove getArtistPage no longer probes it with fs.existsSync.
  db.prepare(`
    INSERT INTO MetadataFiles (
      artist_id, file_path, relative_path, library_root, extension, type, file_type
    ) VALUES (?, '/music/artist/folder.jpg', 'artist/folder.jpg', '/music', 'jpg', 'artist-cover', 'cover')
  `).run(artistId);

  const { openMediaCoverProxyToken } = await import("../metadata/media-cover-service.js");
  await artistTopTrackModule.ArtistTopTrackService.rebuildForArtist(artistId, artistId, "test");

  const originalPrepare = Database.prototype.prepare;
  const originalExistsSync = fs.existsSync;
  const sqls: string[] = [];
  let existsSyncCalls = 0;
  Database.prototype.prepare = function (this: Database.Database, sql: string) {
    sqls.push(sql);
    return originalPrepare.call(this, sql);
  } as typeof Database.prototype.prepare;
  (fs as unknown as { existsSync: typeof fs.existsSync }).existsSync = ((...args: Parameters<typeof fs.existsSync>) => {
    existsSyncCalls += 1;
    return originalExistsSync(...args);
  }) as typeof fs.existsSync;

  let page: any;
  try {
    page = artistQueryModule.ArtistQueryService.getArtistPage(artistId);
  } finally {
    Database.prototype.prepare = originalPrepare;
    (fs as unknown as { existsSync: typeof fs.existsSync }).existsSync = originalExistsSync;
    configModule.writeConfig(prevConfig);
    db.prepare("UPDATE Libraries SET enabled = 0 WHERE id = ?").run(spatialLibrary.id);
    db.prepare("DELETE FROM MetadataFiles").run();
  }

  assert.ok(page);
  assert.ok(sqls.length > 0, "Expected spy to observe SQL queries during getArtistPage");
  assert.equal(existsSyncCalls, 0, "Expected zero synchronous fs.existsSync calls during getArtistPage");

  const redundantMetadataQueries = sqls.filter(
    (sql) => /SELECT\s+images\s+FROM\s+ArtistMetadata/i.test(sql)
      || /SELECT\s+id\s+FROM\s+ArtistMetadata\s+WHERE\s+mbid\s*=/i.test(sql),
  );
  assert.deepEqual(redundantMetadataQueries, [], `Found redundant ArtistMetadata queries: ${redundantMetadataQueries.join(" | ")}`);

  const trackLibraryIndexQueries = sqls.filter((sql) => /TrackLibraryIndex/i.test(sql));
  assert.equal(
    trackLibraryIndexQueries.length,
    1,
    `Expected exactly 1 TrackLibraryIndex completion scan, got ${trackLibraryIndexQueries.length}`,
  );

  // Fanart URL still resolves from the single identity read, without leaking raw images JSON.
  assert.equal(openMediaCoverProxyToken(String(page.artist.cover_image_url).split("/")[2]), fanartUrl);
  assert.equal("images" in page.artist, false);
  assert.equal(page.artist.files.length, 1);
  assert.equal(page.artist.files[0].file_type, "cover");
  assert.equal(page.artist.files[0].file_path, "/music/artist/folder.jpg");

  // Stereo complete + Spatial incomplete = 1/2 items (50%), matching per-library completion semantics.
  assert.equal(page.artist.downloaded, 50);
  assert.equal(page.artist.is_downloaded, false);

  const albumCard = (page.rows || [])
    .flatMap((row: any) => row.modules || [])
    .find((module: any) => module.title === "Albums")?.items?.[0];
  assert.equal(albumCard.track_count, 2);
  assert.equal(albumCard.track_file_count, 1);
  assert.equal(albumCard.downloaded, 50);
  assert.equal(albumCard.is_downloaded, false);

  // A song a playlist brought: its album is not monitored, and still shows what you have of it.
  db.exec(`
    DELETE FROM LibraryAlbums;
    UPDATE AlbumEditions SET track_count = 12;
    UPDATE TrackFiles SET release_group_id = (SELECT id FROM Albums LIMIT 1) WHERE file_type = 'track';
  `);
  const unmonitored = (artistQueryModule.ArtistQueryService.getArtistPage(artistId) as any).rows
    .flatMap((row: any) => row.modules || [])
    .find((module: any) => module.title === "Albums")?.items?.[0];
  assert.deepEqual(
    [unmonitored.is_monitored, unmonitored.track_file_count, unmonitored.track_count, unmonitored.is_downloaded],
    [false, 1, 12, false],
  );
});

test("artist page does not fall back to provider metadata for canonical videos or top tracks", async () => {
  const { artistId, artistMetadataId } = seedCanonicalArtistPage();
  const { db } = dbModule;

  // Canonical audio track with null length_ms must not adopt provider_track duration_ms.
  db.prepare("UPDATE Tracks SET length_ms = NULL WHERE id = 401").run();
  db.prepare("UPDATE Recordings SET length_ms = NULL WHERE id = 301").run();
  db.prepare("UPDATE ProviderItems SET duration_ms = 222000 WHERE provider = 'tidal' AND provider_id = 'provider-track-1'").run();

  // Canonical MB video with empty/placeholder metadata must not adopt provider fields.
  db.prepare(`
    UPDATE Recordings
    SET title = 'Unknown Video', length_ms = NULL, release_date = NULL
    WHERE id = 501
  `).run();
  db.prepare(`
    UPDATE ProviderItems
    SET title = 'Provider Shadow Video', duration_ms = 333000, release_date = '2025-07-01'
    WHERE provider = 'tidal' AND provider_id = 'provider-video-1'
  `).run();

  // Genuine provider_catalog video (no MBID) keeps provider fallbacks.
  const catalogVideo = db.prepare(`
    INSERT INTO Recordings (
      artist_metadata_id, artist_mbid, title, length_ms, is_video, metadata_status, release_date
    ) VALUES (?, 'artist-mbid-1', 'Unknown Video', NULL, 1, 'provider_catalog', NULL)
    RETURNING id
  `).get(artistMetadataId) as { id: number };
  const catalogOffer = db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title, duration_ms, release_date, provider_url
    ) VALUES ('tidal', 'video', 'provider-video-catalog-only', 'Catalog Fallback Video', 195000, '2024-03-04', 'https://tidal.com/browse/video/provider-video-catalog-only')
    RETURNING id
  `).get() as { id: number };
  db.prepare(`
    INSERT INTO ProviderVideoMatches (
      provider_video_item_id, recording_id, match_state, decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(catalogOffer.id, catalogVideo.id);

  const page = await readArtistPage(artistId, {
    includeReleaseGroups: false,
    includeTracks: true,
    includeVideos: true,
    includeStatistics: false,
  });
  const modules = (page?.rows || []).flatMap((row: any) => row.modules || []);
  const topTracks = modules.find((module: any) => module.title === "Top Tracks")?.items || [];
  const videos = modules.find((module: any) => module.title === "Videos")?.items || [];

  assert.equal(topTracks[0].duration, 0);

  const canonical = videos.find((video: any) => video.id === "501");
  assert.equal(canonical.title, "Unknown Video");
  assert.equal(canonical.duration, 0);
  assert.equal(canonical.release_date, null);

  const providerOnly = videos.find((video: any) => video.id === String(catalogVideo.id));
  assert.equal(providerOnly.title, "Catalog Fallback Video");
  assert.equal(providerOnly.duration, 195);
  assert.equal(providerOnly.release_date, "2024-03-04");
});

test("artist page top tracks report local TrackFiles quality before provider source capability", async () => {
  const { db } = dbModule;
  const { artistId } = seedCanonicalArtistPage();
  const stereoLibrary = db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number };
  const artistMeta = db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = 'artist-mbid-1'").get() as { id: number };

  db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, album_edition_id, track_id, recording_id,
      file_path, relative_path, library_root, filename, extension,
      file_type, file_class, quality, library_slot, library_id
    ) VALUES (?, 201, 401, 301, '/music/canonical-mp3.mp3', 'canonical-mp3.mp3', '/music', 'canonical-mp3.mp3', 'mp3', 'track', 'audio', 'MP3_320', 'stereo', ?)
  `).run(artistMeta.id, stereoLibrary.id);

  await artistTopTrackModule.ArtistTopTrackService.rebuildForArtist(artistId, artistId, "test");

  const page = await readArtistPage(artistId, {
    includeReleaseGroups: false,
    includeTracks: true,
    includeVideos: false,
    includeStatistics: false,
  });
  const modules = (page?.rows || []).flatMap((row: any) => row.modules || []);
  const topTracks = modules.find((module: any) => module.title === "Top Tracks")?.items || [];

  assert.equal(topTracks.length, 1);
  assert.equal(topTracks[0].quality, "MP3_320");
});

test("artist page top tracks ignore unselected alternate plans and disabled-library recording-only downloads while keeping enabled-library recording-only downloads", async () => {
  const { db } = dbModule;
  const { artistId } = seedCanonicalArtistPage();
  const stereoLibrary = db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number };
  const spatialLibrary = db.prepare("SELECT id FROM Libraries WHERE name = 'Spatial'").get() as { id: number };
  const artistMeta = db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = 'artist-mbid-1'").get() as { id: number };

  // Add a competing unselected/stale acquisition plan referencing the same canonical track 401.
  db.prepare(`
    INSERT INTO ProviderItems (id, provider, entity_type, provider_id, title, explicit)
    VALUES (9901, 'deezer', 'track', 'deezer-alt-track', 'Alt Track', 1)
  `).run();
  db.prepare(`
    INSERT INTO ProviderItems (id, provider, entity_type, provider_id, title)
    VALUES (9902, 'deezer', 'release', 'deezer-alt-album', 'Alt Album')
  `).run();
  db.prepare(`
    INSERT INTO ProviderEditionMembers (id, provider_edition_item_id, member_item_id, medium_position, position)
    VALUES (9901, 9902, 9901, 1, 1)
  `).run();
  db.prepare(`
    INSERT INTO ProviderItemAudioVariants (id, provider_item_id, variant_key, quality_class, provider_quality_label, availability)
    VALUES (9901, 9901, 'lossy', 'lossy', 'MP3_128', 'available')
  `).run();
  db.prepare(`
    INSERT INTO ProviderEditionMatches (
      id, provider_edition_item_id, edition_id, relation, match_state,
      decision_source, confidence, method, matcher_version
    ) VALUES (9901, 9902, 201, 'exact', 'accepted', 'automatic', 0.9, 'test', 1)
  `).run();
  db.prepare(`
    INSERT INTO ProviderTrackMatches (
      id, provider_track_item_id, provider_edition_member_id, provider_edition_match_id,
      track_id, recording_id, match_state, decision_source, confidence, method, matcher_version
    ) VALUES (9901, 9901, 9901, 9901, 401, 301, 'accepted', 'automatic', 0.9, 'test', 1)
  `).run();
  const altPlan = db.prepare(`
    INSERT INTO AcquisitionPlans (
      library_id, edition_id, provider, composition, download_mode, state,
      plan_key, rank, coverage, target_track_count, quality_tier,
      planner_version, policy_hash, computed_at
    ) VALUES (?, 201, 'deezer', 'single_source', 'album', 'current', 'alt-unselected-plan', 1, 1, 1, 'lossy', 1, 'hash-alt', CURRENT_TIMESTAMP)
    RETURNING id
  `).get(stereoLibrary.id) as { id: number };
  const altSource = db.prepare(`
    INSERT INTO AcquisitionPlanSources (plan_id, provider_edition_match_id, role, sort_order)
    VALUES (?, 9901, 'primary', 0)
    RETURNING id
  `).get(altPlan.id) as { id: number };
  db.prepare(`
    INSERT INTO AcquisitionPlanTracks (plan_id, track_id, source_id, provider_track_match_id, provider_audio_variant_id, source_quality_snapshot)
    VALUES (?, 401, ?, 9901, 9901, 'MP3_128')
  `).run(altPlan.id, altSource.id);

  // A recording-only file (track_id IS NULL) in the disabled Spatial library must NOT mark the top track downloaded.
  db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, album_edition_id, track_id, recording_id,
      file_path, relative_path, library_root, filename, extension,
      file_type, file_class, quality, library_slot, library_id
    ) VALUES (?, 201, NULL, 301, '/spatial/recording-only.m4a', 'recording-only.m4a', '/spatial', 'recording-only.m4a', 'm4a', 'track', 'audio', 'DOLBY_ATMOS', 'spatial', ?)
  `).run(artistMeta.id, spatialLibrary.id);

  await artistTopTrackModule.ArtistTopTrackService.rebuildForArtist(artistId, artistId, "test");

  const pageDisabledFallback = await readArtistPage(artistId, {
    includeReleaseGroups: true,
    includeTracks: true,
    includeVideos: false,
    includeStatistics: false,
  });
  const disabledFallbackModules = (pageDisabledFallback?.rows || []).flatMap((row: any) => row.modules || []);
  const disabledFallbackTopTracks = disabledFallbackModules.find((module: any) => module.title === "Top Tracks")?.items || [];
  const albumCard = disabledFallbackModules.find((module: any) => module.title === "Albums")?.items?.[0];

  assert.equal(disabledFallbackTopTracks.length, 1);
  assert.notEqual(disabledFallbackTopTracks[0].preview_provider, "deezer");
  assert.equal(disabledFallbackTopTracks[0].is_downloaded, false, "recording-only fallback must ignore disabled libraries");
  assert.equal(albumCard.stereo_provider, "tidal");
  assert.equal(albumCard.quality, albumCard.stereo_quality);

  // A non-audio recording-only file in an enabled library must also not mark the audio top track downloaded.
  db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, album_edition_id, track_id, recording_id,
      file_path, relative_path, library_root, filename, extension,
      file_type, file_class, quality, library_slot, library_id
    ) VALUES (?, 201, NULL, 301, '/music/recording-only.lrc', 'recording-only.lrc', '/music', 'recording-only.lrc', 'lrc', 'track', 'sidecar', NULL, 'stereo', ?)
  `).run(artistMeta.id, stereoLibrary.id);
  const pageSidecarFallback = await readArtistPage(artistId, {
    includeReleaseGroups: false,
    includeTracks: true,
    includeVideos: false,
    includeStatistics: false,
  });
  const sidecarTopTrack = (pageSidecarFallback?.rows || [])
    .flatMap((row: any) => row.modules || [])
    .find((module: any) => module.title === "Top Tracks")?.items?.[0];
  assert.equal(sidecarTopTrack.is_downloaded, false, "recording-only fallback must require file_class = 'audio'");

  // A recording-only audio file in an enabled library DOES mark the top track downloaded.
  db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, album_edition_id, track_id, recording_id,
      file_path, relative_path, library_root, filename, extension,
      file_type, file_class, quality, library_slot, library_id
    ) VALUES (?, 201, NULL, 301, '/music/recording-only.flac', 'recording-only.flac', '/music', 'recording-only.flac', 'flac', 'track', 'audio', 'LOSSLESS', 'stereo', ?)
  `).run(artistMeta.id, stereoLibrary.id);
  const pageEnabledFallback = await readArtistPage(artistId, {
    includeReleaseGroups: false,
    includeTracks: true,
    includeVideos: false,
    includeStatistics: false,
  });
  const enabledFallbackTopTrack = (pageEnabledFallback?.rows || [])
    .flatMap((row: any) => row.modules || [])
    .find((module: any) => module.title === "Top Tracks")?.items?.[0];
  assert.equal(enabledFallbackTopTrack.is_downloaded, true, "recording-only audio file in enabled library must mark top track downloaded");

  // Direct track_id attachment still populates quality and is_downloaded.
  db.prepare("DELETE FROM TrackFiles WHERE relative_path IN ('recording-only.m4a', 'recording-only.lrc', 'recording-only.flac')").run();
  db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, album_edition_id, track_id, recording_id,
      file_path, relative_path, library_root, filename, extension,
      file_type, file_class, quality, library_slot, library_id
    ) VALUES (?, 201, 401, 301, '/spatial/disabled-lib.flac', 'disabled-lib.flac', '/spatial', 'disabled-lib.flac', 'flac', 'track', 'audio', 'FLAC_24', 'spatial', ?)
  `).run(artistMeta.id, spatialLibrary.id);
  const pageWithDirectFile = await readArtistPage(artistId, {
    includeReleaseGroups: false,
    includeTracks: true,
    includeVideos: false,
    includeStatistics: false,
  });
  const directModules = (pageWithDirectFile?.rows || []).flatMap((row: any) => row.modules || []);
  const directTopTrack = directModules.find((module: any) => module.title === "Top Tracks")?.items?.[0];
  assert.equal(directTopTrack.quality, "FLAC_24");
  assert.equal(directTopTrack.is_downloaded, true);
});

test("artist page avoids N+1 album image lookups and preserves exact album, video, collaboration, and sidecar equivalence", async () => {
  const { db } = dbModule;
  const { artistId, artistMetadataId } = seedCanonicalArtistPage();
  const stereoLibrary = db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number };

  // Seed:
  // 1) A primary unmonitored album with NULL images (must not trigger SELECT images FROM Albums)
  db.prepare(`
    INSERT INTO Albums (mbid, artist_metadata_id, artist_mbid, title, primary_type, first_release_date, images)
    VALUES ('rg-null-images', ?, 'artist-mbid-1', 'Null Images Album', 'Album', '2023-01-01', NULL)
  `).run(artistMetadataId);

  // 2) Two collaboration albums: one with integer release_group_id populated, one legacy with release_group_id NULL
  const collabArtist = db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name) VALUES ('collab-artist-mbid', 'Collab Artist') RETURNING id
  `).get() as { id: number };
  const collabWithId = db.prepare(`
    INSERT INTO Albums (mbid, artist_metadata_id, artist_mbid, title, primary_type, first_release_date, images)
    VALUES ('rg-collab-id', ?, 'collab-artist-mbid', 'Collab With Id', 'Single', '2024-05-01', '[]')
    RETURNING id
  `).get(collabArtist.id) as { id: number };
  db.prepare(`
    INSERT INTO ArtistReleaseGroups (artist_metadata_id, artist_mbid, release_group_id, release_group_mbid, relationship)
    VALUES (?, 'artist-mbid-1', ?, 'rg-collab-id', 'featured')
  `).run(artistMetadataId, collabWithId.id);
  const collabEd = db.prepare(`
    INSERT INTO AlbumEditions (foreign_release_id, mbid, release_group_id, release_group_mbid, artist_mbid, title, status, track_count)
    VALUES ('rel-collab-id', 'rel-collab-id', ?, 'rg-collab-id', 'collab-artist-mbid', 'Collab With Id', 'Official', 1)
    RETURNING id
  `).get(collabWithId.id) as { id: number };
  const collabRec = db.prepare(`
    INSERT INTO Recordings (foreign_recording_id, mbid, artist_metadata_id, artist_mbid, title, length_ms, is_video)
    VALUES ('rec-collab-id', 'rec-collab-id', ?, 'collab-artist-mbid', 'Collab Track', 180000, 0)
    RETURNING id
  `).get(collabArtist.id) as { id: number };
  const collabTrack = db.prepare(`
    INSERT INTO Tracks (foreign_track_id, foreign_recording_id, mbid, album_edition_id, release_mbid, recording_id, recording_mbid, medium_position, position, title, length_ms)
    VALUES ('trk-collab-id', 'rec-collab-id', 'trk-collab-id', ?, 'rel-collab-id', ?, 'rec-collab-id', 1, 1, 'Collab Track', 180000)
    RETURNING id
  `).get(collabEd.id, collabRec.id) as { id: number };
  db.prepare("INSERT INTO LibraryAlbums (library_id, release_group_id, selection_mode, curation_version) VALUES (?, ?, 'auto', 1)").run(stereoLibrary.id, collabWithId.id);
  db.prepare("INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, curation_version) VALUES (?, ?, 'auto', 1)").run(stereoLibrary.id, collabEd.id);
  db.prepare("INSERT INTO TrackFiles (library_id, artist_metadata_id, album_edition_id, track_id, recording_id, file_path, relative_path, library_root, filename, extension, file_type, file_class, quality, library_slot) VALUES (?, ?, ?, ?, ?, '/music/collab.flac', 'collab.flac', '/music', 'collab.flac', 'flac', 'track', 'audio', 'LOSSLESS', 'stereo')")
    .run(stereoLibrary.id, collabArtist.id, collabEd.id, collabTrack.id, collabRec.id);

  db.prepare(`
    INSERT INTO Albums (mbid, artist_metadata_id, artist_mbid, title, primary_type, first_release_date, images)
    VALUES ('rg-collab-null-id', ?, 'collab-artist-mbid', 'Collab Null Id', 'Single', '2024-04-01', NULL)
  `).run(collabArtist.id);
  db.prepare(`
    INSERT INTO ArtistReleaseGroups (artist_metadata_id, artist_mbid, release_group_id, release_group_mbid, relationship)
    VALUES (?, 'artist-mbid-1', NULL, 'rg-collab-null-id', 'featured')
  `).run(artistMetadataId);

  // 3) Videos: one manual-monitored & downloaded via recording_id, one auto-monitored & downloaded via provider resource
  const videoLibrary = db.prepare("SELECT id FROM Libraries WHERE name = 'Video'").get() as { id: number };
  db.prepare("UPDATE LibraryVideos SET selection_mode = 'manual' WHERE video_recording_id = 501").run();
  const video2 = db.prepare(`
    INSERT INTO Recordings (foreign_recording_id, mbid, artist_metadata_id, artist_mbid, title, length_ms, is_video, metadata_status, release_date)
    VALUES ('video-rec-2', 'video-rec-2', ?, 'artist-mbid-1', 'Provider Downloaded Video', 200000, 1, 'musicbrainz', '2024-02-02')
    RETURNING id
  `).get(artistMetadataId) as { id: number };
  selectVideoInVideoLibraries(db, video2.id);
  const pv2 = db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, duration_ms, release_date)
    VALUES ('tidal', 'video', 'provider-video-2', 'Provider Downloaded Video', 200000, '2024-02-02')
    RETURNING id
  `).get() as { id: number };
  db.prepare(`
    INSERT INTO ProviderVideoMatches (provider_video_item_id, recording_id, match_state, decision_source, confidence, method, matcher_version)
    VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(pv2.id, video2.id);

  // 4) Sidecars: artist-level cover + bio in MetadataFiles/ExtraFiles, plus an album-level cover that must be excluded
  db.prepare(`
    INSERT INTO MetadataFiles (artist_id, file_path, relative_path, library_root, extension, type, file_type)
    VALUES
      (?, '/music/artist/folder.jpg', 'artist/folder.jpg', '/music', 'jpg', 'ArtistImage', 'cover'),
      (?, '/music/artist/album/cover.jpg', 'artist/album/cover.jpg', '/music', 'jpg', 'AlbumImage', 'cover')
  `).run(artistId, artistId);
  db.prepare(`
    UPDATE MetadataFiles SET canonical_release_group_mbid = 'release-group-mbid-1' WHERE file_path = '/music/artist/album/cover.jpg'
  `).run();
  db.prepare(`
    INSERT INTO ExtraFiles (artist_id, file_path, relative_path, library_root, extension, file_type)
    VALUES (?, '/music/artist/artist.nfo', 'artist/artist.nfo', '/music', 'nfo', 'bio')
  `).run(artistId);

  await artistTopTrackModule.ArtistTopTrackService.rebuildForArtist(artistId, artistId, "test");

  db.prepare(`
    INSERT INTO LibraryCurationOutcomes (library_id, release_group_id, outcome, replacement_title)
    SELECT library.id, album.id, 'replaced', 'Test Release Group'
    FROM Libraries library, Albums album WHERE library.name = 'Stereo' AND album.mbid = 'rg-null-images'
  `).run();

  // Capture SQL during getArtistPage (with NO video files yet)
  const originalPrepare = Database.prototype.prepare;
  const sqls: string[] = [];
  Database.prototype.prepare = function (this: Database.Database, sql: string) {
    sqls.push(sql);
    return originalPrepare.call(this, sql);
  } as typeof Database.prototype.prepare;

  let pageNoVideoFiles: any;
  try {
    pageNoVideoFiles = artistQueryModule.ArtistQueryService.getArtistPage(artistId);
  } finally {
    Database.prototype.prepare = originalPrepare;
  }

  assert.equal(
    sqls.filter((sql) => /SELECT images FROM Albums WHERE mbid = \?/i.test(sql)).length,
    0,
    "getArtistPage must not run N+1 SELECT images FROM Albums queries",
  );

  const modules = (pageNoVideoFiles.rows || []).flatMap((row: any) => row.modules || []);
  const allAlbums = modules
    .filter((mod: any) => mod.type !== "TRACK_LIST" && mod.type !== "VIDEO_LIST")
    .flatMap((mod: any) => mod.items || []);
  assert.deepEqual(
    allAlbums.map((a: any) => a.id).sort(),
    ["release-group-mbid-1", "rg-collab-id", "rg-collab-null-id", "rg-null-images"],
  );
  // Collaboration album reports its own downloaded stats (1/1 = 100%) but does not inflate primary artist downloaded %.
  const collabCard = allAlbums.find((a: any) => a.id === "rg-collab-id");
  assert.equal(collabCard.track_count, 1);
  assert.equal(collabCard.track_file_count, 1);
  assert.equal(collabCard.downloaded, 100);
  assert.equal(collabCard.is_downloaded, true);
  // Unmonitored album reports 0/0.
  const unmonCard = allAlbums.find((a: any) => a.id === "rg-null-images");
  assert.equal(unmonCard.track_count, 0);
  assert.equal(unmonCard.track_file_count, 0);
  assert.equal(unmonCard.is_monitored, false);
  assert.equal(unmonCard.redundant_of, "Test Release Group");
  assert.equal(collabCard.redundant_of, null);

  // Top track album.cover_id preserves the canonical rev hash without N+1 DB queries.
  const topTrack = modules.find((mod: any) => mod.type === "TRACK_LIST")?.items?.[0];
  assert.match(topTrack.album.cover_id, /^\/media-cover\/Albums\/release-group-mbid-1\/cover\.jpg\?source=canonical&rev=[a-f0-9]{16}$/);
  assert.equal(topTrack.album_cover, topTrack.album.cover_id);

  // Sidecar files include only artist-level bio + cover (sorted by file_type ASC, id ASC).
  assert.deepEqual(
    pageNoVideoFiles.artist.files.map((f: any) => [f.file_type, f.file_path]),
    [["bio", "/music/artist/artist.nfo"], ["cover", "/music/artist/folder.jpg"]],
  );

  // Videos before adding video files: monitored flags accurate, is_downloaded false.
  const vidsBefore = modules.find((mod: any) => mod.type === "VIDEO_LIST")?.items || [];
  assert.equal(vidsBefore.find((v: any) => v.id === "501")?.is_monitored, true);
  assert.equal(vidsBefore.find((v: any) => v.id === "501")?.monitored_lock, true);
  assert.equal(vidsBefore.find((v: any) => v.id === "501")?.is_downloaded, false);
  assert.equal(vidsBefore.find((v: any) => v.id === String(video2.id))?.is_monitored, true);
  assert.equal(vidsBefore.find((v: any) => v.id === String(video2.id))?.monitored_lock, false);
  assert.equal(vidsBefore.find((v: any) => v.id === String(video2.id))?.is_downloaded, false);

  // Now add video files (one by recording_id, one by provider resource) and verify is_downloaded flips to true.
  db.prepare(`
    INSERT INTO TrackFiles (library_id, artist_metadata_id, recording_id, file_path, relative_path, library_root, filename, extension, file_type, file_class, library_slot)
    VALUES (?, ?, 501, '/videos/v1.mp4', 'v1.mp4', '/videos', 'v1.mp4', 'mp4', 'video', 'video', 'video')
  `).run(videoLibrary.id, artistMetadataId);
  db.prepare(`
    INSERT INTO TrackFiles (library_id, artist_metadata_id, provider, provider_entity_type, provider_id, file_path, relative_path, library_root, filename, extension, file_type, file_class, library_slot)
    VALUES (?, ?, 'tidal', 'video', 'provider-video-2', '/videos/v2.mp4', 'v2.mp4', '/videos', 'v2.mp4', 'mp4', 'video', 'video', 'video')
  `).run(videoLibrary.id, artistMetadataId);

  try {
    const pageWithVideos = artistQueryModule.ArtistQueryService.getArtistPage(artistId, {
      includeReleaseGroups: false,
      includeTracks: false,
      includeVideos: true,
      includeStatistics: false,
    });
    const vidsAfter = (pageWithVideos.rows || []).flatMap((r: any) => r.modules || []).find((m: any) => m.type === "VIDEO_LIST")?.items || [];
    assert.equal(vidsAfter.find((v: any) => v.id === "501")?.is_downloaded, true);
    assert.equal(vidsAfter.find((v: any) => v.id === String(video2.id))?.is_downloaded, true);

    // Disabling the Video library makes monitored/monitored_lock false while keeping videos listed.
    db.prepare("UPDATE Libraries SET enabled = 0 WHERE id = ?").run(videoLibrary.id);
    const pageVideoDisabled = artistQueryModule.ArtistQueryService.getArtistPage(artistId, {
      includeReleaseGroups: false,
      includeTracks: false,
      includeVideos: true,
      includeStatistics: false,
    });
    const vidsDisabled = (pageVideoDisabled.rows || []).flatMap((r: any) => r.modules || []).find((m: any) => m.type === "VIDEO_LIST")?.items || [];
    assert.equal(vidsDisabled.find((v: any) => v.id === "501")?.is_monitored, false);
    assert.equal(vidsDisabled.find((v: any) => v.id === "501")?.monitored_lock, false);
  } finally {
    db.prepare("UPDATE Libraries SET enabled = 1 WHERE id = ?").run(videoLibrary.id);
    db.prepare("DELETE FROM MetadataFiles").run();
    db.prepare("DELETE FROM ExtraFiles").run();
  }
});
