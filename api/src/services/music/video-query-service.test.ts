import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { enableVideoLibraryForTests, selectVideoInVideoLibraries } from "../../test-support/active-schema-fixture.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-video-query-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let videoQueryModule: typeof import("./video-query-service.js");

before(async () => {
  dbModule = await import("../../database.js");
  dbModule.initDatabase();
  enableVideoLibraryForTests(dbModule.db);
  videoQueryModule = await import("./video-query-service.js");
});

beforeEach(() => {
  dbModule.db.prepare("DELETE FROM TrackFiles").run();
  dbModule.db.prepare("DELETE FROM ProviderVideoMatches").run();
  dbModule.db.prepare("DELETE FROM ProviderItems").run();
  dbModule.db.prepare("DELETE FROM RecordingRelations").run();
  // Candidate plans outlive the monitored rows now, so the reset has to
  // drop them explicitly instead of relying on a cascade.
  dbModule.db.prepare("DELETE FROM AcquisitionPlanTracks").run();
  dbModule.db.prepare("DELETE FROM AcquisitionPlanSources").run();
  dbModule.db.prepare("DELETE FROM AcquisitionPlans").run();
  dbModule.db.prepare("DELETE FROM LibraryEditions").run();
  dbModule.db.prepare("DELETE FROM LibraryAlbums").run();
  dbModule.db.prepare("DELETE FROM Tracks").run();
  dbModule.db.prepare("DELETE FROM AlbumEditions").run();
  dbModule.db.prepare("DELETE FROM Albums").run();
  dbModule.db.prepare("DELETE FROM LibraryArtists").run();
  dbModule.db.prepare("DELETE FROM Recordings").run();
  dbModule.db.prepare("DELETE FROM ArtistMetadata").run();
});

after(() => {
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function seedLibrarySelection(
  releaseGroupMbid: string,
  releaseMbid: string,
  monitored: boolean,
): void {
  const library = dbModule.db.prepare(`
    SELECT id FROM Libraries WHERE name = 'Stereo'
  `).get() as { id: number };
  const releaseGroup = dbModule.db.prepare(`
    SELECT id FROM Albums WHERE mbid = ?
  `).get(releaseGroupMbid) as { id: number };
  const release = dbModule.db.prepare(`
    SELECT id FROM AlbumEditions WHERE mbid = ?
  `).get(releaseMbid) as { id: number };
  // Unmonitored means no row at all — there is no monitored column to set to 0.
  if (monitored) {
    dbModule.db.prepare(`
      INSERT INTO LibraryAlbums (
        library_id, release_group_id, selection_mode, locked, curation_version
      ) VALUES (?, ?, 'auto', 0, 1)
    `).run(library.id, releaseGroup.id);
  }
  dbModule.db.prepare(`
    INSERT INTO LibraryEditions (
      library_id, edition_id, selection_mode, curation_version
    ) VALUES (?, ?, 'auto', 1)
  `).run(library.id, release.id);
}

/**
 * A provider video offer plus its typed edge to a canonical recording.
 *
 * Under schema 41 `ProviderVideoMatches` is the ONLY link between a provider
 * video and a Recording — there is no `ProviderItems.recording_id` to stamp — so
 * an offer without a match row is invisible to every reader. `matchState` also
 * replaces the old `match_status` column: a rejected edge is a rejected match
 * row, not a rejected item.
 */
function seedVideoOffer(fixture: {
  provider: string;
  providerId: string;
  recordingId: number;
  title?: string | null;
  videoQuality?: string | null;
  durationMs?: number | null;
  releaseDate?: string | null;
  providerUrl?: string | null;
  availability?: string;
  matchState?: "accepted" | "rejected" | "candidate" | "ambiguous";
}): number {
  const item = dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title, video_quality, duration_ms,
      release_date, provider_url, availability
    ) VALUES (?, 'video', ?, ?, ?, ?, ?, ?, ?)
    RETURNING id
  `).get(
    fixture.provider,
    fixture.providerId,
    fixture.title ?? null,
    fixture.videoQuality ?? null,
    fixture.durationMs ?? null,
    fixture.releaseDate ?? null,
    fixture.providerUrl ?? null,
    fixture.availability ?? "available",
  ) as { id: number };

  dbModule.db.prepare(`
    INSERT INTO ProviderVideoMatches (
      provider_video_item_id, recording_id, match_state, decision_source,
      confidence, method, matcher_version
    ) VALUES (?, ?, ?, 'automatic', 0.99, 'test_fixture', 1)
  `).run(item.id, fixture.recordingId, fixture.matchState ?? "accepted");

  return item.id;
}

test("video list and detail use canonical video recordings with provider offers", () => {
  const artist = dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name)
    VALUES ('artist-mbid', 'Video Artist')
    RETURNING id
  `).get() as { id: number };

  const recording = dbModule.db.prepare(`
    INSERT INTO Recordings (
      foreign_recording_id, mbid, artist_metadata_id, artist_mbid, title, length_ms, is_video, metadata_status, release_date, cover_image_id
    ) VALUES ('mb-video-1', 'mb-video-1', ?, 'artist-mbid', 'Canonical Video', 215000, 1, 'musicbrainz', '2024-01-02', 'canonical-cover')
    RETURNING id
  `).get(artist.id) as { id: number };
  selectVideoInVideoLibraries(dbModule.db, recording.id);

  seedVideoOffer({
    provider: "tidal",
    providerId: "provider-video-1",
    recordingId: recording.id,
    title: "Canonical Video",
    videoQuality: "FHD",
    durationMs: 215_000,
    releaseDate: "2024-01-02",
    providerUrl: "https://tidal.com/browse/video/provider-video-1",
  });
  seedVideoOffer({
    provider: "youtube-music",
    providerId: "yt-video-01",
    recordingId: recording.id,
    title: "Canonical Video",
    durationMs: 215_000,
  });
  seedVideoOffer({
    provider: "apple-music",
    providerId: "apple-video-4k",
    recordingId: recording.id,
    title: "Canonical Video",
    videoQuality: "MP4_2160P",
    durationMs: 215_000,
  });
  // Accepted but unavailable — readers must drop it on availability, not on match.
  seedVideoOffer({
    provider: "apple-music",
    providerId: "unavailable-video",
    recordingId: recording.id,
    title: "Canonical Video",
    videoQuality: "4K",
    durationMs: 215_000,
    availability: "unavailable",
  });
  // A rejected typed edge, which is how schema 41 expresses the old
  // match_status = 'rejected'.
  seedVideoOffer({
    provider: "deezer",
    providerId: "rejected-video",
    recordingId: recording.id,
    title: "Canonical Video",
    videoQuality: "8K",
    durationMs: 215_000,
    matchState: "rejected",
  });

  dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, recording_id, provider, provider_entity_type, provider_id,
      library_slot, library_id, file_path, relative_path, library_root, filename, extension, file_type, file_class
    ) VALUES (
      ?, ?, 'apple-music', 'video', 'apple-video-4k',
      'video', (SELECT id FROM Libraries WHERE name = 'Video'), 'C:/library/Canonical Video.mp4', 'Canonical Video.mp4', 'C:/library',
      'Canonical Video.mp4', '.mp4', 'video', 'video'
    )
  `).run(artist.id, recording.id);

  const list = videoQueryModule.listVideos({ limit: 10, offset: 0 });

  assert.equal(list.items.length, 1);
  assert.equal(list.items[0]?.id, String(recording.id));
  assert.equal(list.items[0]?.title, "Canonical Video");
  assert.equal(list.items[0]?.artist_id, "artist-mbid");
  assert.equal(list.items[0]?.artist_name, "Video Artist");
  assert.equal(list.items[0]?.quality, "MP4_2160P");
  assert.equal(list.items[0]?.provider, "apple-music");
  assert.equal(list.items[0]?.provider_id, "apple-video-4k");
  assert.deepEqual(list.items[0]?.providers, ["apple-music", "tidal", "youtube-music"]);
  assert.deepEqual(list.items[0]?.provider_offers, [{
    provider: "apple-music",
    provider_id: "apple-video-4k",
    quality: "MP4_2160P",
    url: null,
  }, {
    provider: "tidal",
    provider_id: "provider-video-1",
    quality: "FHD",
    url: "https://tidal.com/browse/video/provider-video-1",
  }, {
    provider: "youtube-music",
    provider_id: "yt-video-01",
    quality: null,
    url: null,
  }]);
  assert.equal(list.items[0]?.cover, `/media-cover/Videos/${recording.id}/cover.jpg`);
  assert.equal(list.items[0]?.cover_art_url, `/media-cover/Videos/${recording.id}/cover.jpg`);
  assert.equal(list.items[0]?.is_monitored, true);
  assert.equal(list.items[0]?.is_downloaded, true);

  const detail = videoQueryModule.getVideoDetail(String(recording.id));

  assert.equal(detail?.id, String(recording.id));
  assert.equal(detail?.title, "Canonical Video");
  assert.equal(detail?.artist_id, "artist-mbid");
  assert.equal(detail?.duration, 215);
  assert.equal(detail?.video_variant, "video");
  assert.equal(detail?.cover_art_url, `/media-cover/Videos/${recording.id}/cover.jpg`);
  assert.deepEqual(detail?.offers, [{
    provider: "apple-music",
    provider_id: "apple-video-4k",
    quality: "MP4_2160P",
    url: null,
    available: false,
    can_preview: false,
    can_download: false,
  }, {
    provider: "tidal",
    provider_id: "provider-video-1",
    quality: "FHD",
    url: "https://tidal.com/browse/video/provider-video-1",
    available: false,
    can_preview: false,
    can_download: false,
  }, {
    provider: "youtube-music",
    provider_id: "yt-video-01",
    quality: null,
    url: null,
    available: true,
    can_preview: false,
    can_download: true,
  }]);

  const youtubeOnly = videoQueryModule.listVideos({ limit: 10, offset: 0, provider: "youtube-music" });
  assert.equal(youtubeOnly.items.length, 1);
  assert.equal(youtubeOnly.items[0]?.id, String(recording.id));
  assert.equal(youtubeOnly.items[0]?.provider, "youtube-music");
  assert.equal(youtubeOnly.items[0]?.provider_id, "yt-video-01");

  const appleOnly = videoQueryModule.listVideos({ limit: 10, offset: 0, provider: "apple-music" });
  assert.equal(appleOnly.items.length, 1);
  assert.equal(appleOnly.items[0]?.provider, "apple-music");
  assert.equal(appleOnly.items[0]?.provider_id, "apple-video-4k");
  assert.equal(appleOnly.items[0]?.quality, "MP4_2160P");

  const unavailableProvider = videoQueryModule.listVideos({ limit: 10, offset: 0, provider: "deezer" });
  assert.equal(unavailableProvider.items.length, 0);
  assert.equal(videoQueryModule.getVideoDetail("rejected-video"), null);
  assert.equal(
    videoQueryModule.getVideoDetail("apple-video-4k")?.id,
    String(recording.id),
    "accepted provider video ids resolve to the canonical recording",
  );
});

test("video detail fails closed when two accepted matches share a provider id", () => {
  const artist = dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name)
    VALUES ('ambiguous-artist', 'Ambiguous Artist')
    RETURNING id
  `).get() as { id: number };
  const first = dbModule.db.prepare(`
    INSERT INTO Recordings (
      mbid, artist_metadata_id, artist_mbid, title, is_video, metadata_status
    ) VALUES ('rec-a', ?, 'ambiguous-artist', 'Video A', 1, 'musicbrainz')
    RETURNING id
  `).get(artist.id) as { id: number };
  const second = dbModule.db.prepare(`
    INSERT INTO Recordings (
      mbid, artist_metadata_id, artist_mbid, title, is_video, metadata_status
    ) VALUES ('rec-b', ?, 'ambiguous-artist', 'Video B', 1, 'musicbrainz')
    RETURNING id
  `).get(artist.id) as { id: number };
  seedVideoOffer({
    provider: "apple-music",
    providerId: "shared-provider-id",
    recordingId: first.id,
    title: "Video A",
  });
  seedVideoOffer({
    provider: "tidal",
    providerId: "shared-provider-id",
    recordingId: second.id,
    title: "Video B",
  });
  assert.equal(videoQueryModule.getVideoDetail("shared-provider-id"), null);
});

test("video detail backfills null offer quality from TrackFiles", () => {
  const artist = dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name)
    VALUES ('file-quality-artist', 'File Quality Artist')
    RETURNING id
  `).get() as { id: number };

  const recording = dbModule.db.prepare(`
    INSERT INTO Recordings (
      foreign_recording_id, mbid, artist_metadata_id, artist_mbid, title, length_ms, is_video, metadata_status
    ) VALUES ('mb-file-quality-video', 'mb-file-quality-video', ?, 'file-quality-artist', 'Pompeii', 233000, 1, 'musicbrainz')
    RETURNING id
  `).get(artist.id) as { id: number };

  seedVideoOffer({
    provider: "tidal",
    providerId: "25704375",
    recordingId: recording.id,
    title: "Pompeii",
    durationMs: 233_000,
  });

  dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, recording_id, provider, provider_entity_type, provider_id,
      library_slot, file_path, relative_path, library_root, filename, extension,
      file_type, quality, width, height
    ) VALUES (
      ?, ?, 'tidal', 'video', '25704375',
      'video', 'C:/library/Pompeii.mp4', 'Pompeii.mp4', 'C:/library',
      'Pompeii.mp4', '.mp4', 'video', 'FHD', 1920, 1080
    )
  `).run(artist.id, recording.id);

  const detail = videoQueryModule.getVideoDetail(String(recording.id));
  assert.equal(detail?.offers?.length, 1);
  assert.equal(detail?.offers?.[0]?.provider, "tidal");
  assert.equal(detail?.offers?.[0]?.quality, "FHD");
});

test("video list and detail ignore legacy provider-media-only video rows", () => {
  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run("legacy-artist", "Legacy Artist");
  const list = videoQueryModule.listVideos({ limit: 10, offset: 0 });

  assert.equal(list.items.length, 0);
  assert.equal(videoQueryModule.getVideoDetail("legacy-video-1"), null);
});

test("video downloaded state treats provider ids as provider-scoped", () => {
  const artist = dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name)
    VALUES ('collision-artist', 'Collision Artist')
    RETURNING id
  `).get() as { id: number };
  const recording = dbModule.db.prepare(`
    INSERT INTO Recordings (
      foreign_recording_id, mbid, artist_metadata_id, artist_mbid, title, is_video, metadata_status
    ) VALUES ('mb-apple-video-42', 'mb-apple-video-42', ?, 'collision-artist', 'Apple Video', 1, 'musicbrainz')
    RETURNING id
  `).get(artist.id) as { id: number };
  seedVideoOffer({
    provider: "apple-music",
    providerId: "42",
    recordingId: recording.id,
    title: "Apple Video",
  });

  // A legacy TIDAL file with the same service-local numeric id must not mark
  // Apple's canonical video as downloaded.
  dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, provider, provider_entity_type, provider_id, library_slot,
      file_path, relative_path, library_root, filename, extension, file_type
    ) VALUES (
      ?, 'tidal', 'video', '42', 'video',
      'C:/library/Tidal 42.mp4', 'Tidal 42.mp4', 'C:/library',
      'Tidal 42.mp4', '.mp4', 'video'
    )
  `).run(artist.id);

  const list = videoQueryModule.listVideos({ limit: 10, offset: 0 });
  assert.equal(list.items[0]?.provider, 'apple-music');
  assert.equal(list.items[0]?.is_downloaded, false);
});

test("a video file in a disabled library does not read as downloaded", () => {
  const artist = dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name)
    VALUES ('disabled-video-artist', 'Bakermat')
    RETURNING id
  `).get() as { id: number };
  const recording = dbModule.db.prepare(`
    INSERT INTO Recordings (
      foreign_recording_id, mbid, artist_metadata_id, artist_mbid, title, is_video, metadata_status
    ) VALUES ('mb-disabled-video', 'mb-disabled-video', ?, 'disabled-video-artist', 'Vandaag', 1, 'musicbrainz')
    RETURNING id
  `).get(artist.id) as { id: number };
  const videoLibrary = dbModule.db.prepare("SELECT id, root_path FROM Libraries WHERE name = 'Video'")
    .get() as { id: number; root_path: string };
  dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, recording_id, library_slot, library_id,
      file_path, relative_path, library_root, filename, extension, file_type, file_class
    ) VALUES (?, ?, 'video', ?, ?, 'Vandaag.mp4', ?, 'Vandaag.mp4', '.mp4', 'video', 'video')
  `).run(artist.id, recording.id, videoLibrary.id, `${videoLibrary.root_path}/Vandaag.mp4`, videoLibrary.root_path);

  assert.equal(videoQueryModule.listVideos({ limit: 10, offset: 0 }).items[0]?.is_downloaded, true);

  dbModule.db.prepare("UPDATE Libraries SET enabled = 0 WHERE id = ?").run(videoLibrary.id);
  try {
    assert.equal(videoQueryModule.listVideos({ limit: 10, offset: 0 }).items[0]?.is_downloaded, false);
    assert.equal(videoQueryModule.listVideos({ limit: 10, offset: 0, downloaded: true }).items.length, 0);
    assert.equal(videoQueryModule.getVideoDetail(String(recording.id))?.is_downloaded, false);
  } finally {
    enableVideoLibraryForTests(dbModule.db);
  }
});

test("video detail appears-on follows related audio via provider_video_for, not provider album id stamps", () => {
  const artist = dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name)
    VALUES ('artist-mbid', 'Video Artist')
    RETURNING id
  `).get() as { id: number };
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type)
    VALUES
      ('rg-apple', 'artist-mbid', 'Apple Album', 'album'),
      ('rg-tidal', 'artist-mbid', 'TIDAL Album', 'album')
  `).run();
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, date, track_count)
    VALUES
      ('rel-apple', 'rg-apple', 'artist-mbid', 'Apple Album', '2024-01-01', 1),
      ('rel-tidal', 'rg-tidal', 'artist-mbid', 'TIDAL Album', '2024-01-01', 1)
  `).run();

  // Provider resource IDs are only stable within a provider. Both services can
  // legitimately expose album "42"; membership comes from the related audio
  // track on Apple's release, not from stamping provider_album_id on the video.
  const audio = dbModule.db.prepare(`
    INSERT INTO Recordings (
      mbid, artist_metadata_id, artist_mbid, title, is_video, metadata_status
    ) VALUES ('rec-audio-99', ?, 'artist-mbid', 'Canonical Song', 0, 'complete')
    RETURNING id
  `).get(artist.id) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO Tracks (
      mbid, release_mbid, recording_mbid, recording_id,
      medium_position, position, number, title
    ) VALUES ('track-apple-1', 'rel-apple', 'rec-audio-99', ?, 1, 1, '1', 'Canonical Song')
  `).run(audio.id);

  const recording = dbModule.db.prepare(`
    INSERT INTO Recordings (
      foreign_recording_id, artist_metadata_id, artist_mbid, title, is_video, metadata_status
    ) VALUES ('apple-video-99', ?, 'artist-mbid', 'Canonical Video', 1, 'provider_catalog')
    RETURNING id
  `).get(artist.id) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('apple-music', 'video', '99', 'Canonical Video')
  `).run();
  dbModule.db.prepare(`
    INSERT INTO RecordingRelations (
      source_recording_id, target_recording_id, relation_type, source, confidence
    ) VALUES (?, ?, 'provider_video_for', 'apple-music', 0.9)
  `).run(recording.id, audio.id);

  const detail = videoQueryModule.getVideoDetail(String(recording.id));

  assert.deepEqual(detail?.albums, [{
      id: "rg-apple",
      title: "Apple Album",
      is_monitored: false,
      cover_id: "/media-cover/Albums/rg-apple/cover.jpg?source=canonical",
    cover_art_url: "/media-cover/Albums/rg-apple/cover.jpg?source=canonical",
    track_mbid: "track-apple-1",
    track_number: 1,
    volume_number: 1,
    track_count: 1,
    media_count: 1,
  }]);
});

test("video detail surfaces album track position when the video is on a release tracklist", () => {
  const artist = dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name)
    VALUES ('artist-track-pos', 'Track Pos Artist')
    RETURNING id
  `).get() as { id: number };
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type, cover_image_id)
    VALUES ('rg-track-pos', 'artist-track-pos', 'Video Album', 'album', 'cover-42')
  `).run();
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, date, track_count)
    VALUES ('rel-track-pos', 'rg-track-pos', 'artist-track-pos', 'Video Album', '2024-01-01', 2)
  `).run();

  const recording = dbModule.db.prepare(`
    INSERT INTO Recordings (
      mbid, artist_metadata_id, artist_mbid, title, is_video, metadata_status
    ) VALUES ('rec-video-track', ?, 'artist-track-pos', 'Official Video', 1, 'complete')
    RETURNING id
  `).get(artist.id) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO Tracks (
      mbid, release_mbid, recording_mbid, recording_id,
      medium_position, position, number, title
    ) VALUES (
      'track-video-3', 'rel-track-pos', 'rec-video-track', ?,
      2, 3, '3', 'Official Video'
    )
  `).run(recording.id);

  const detail = videoQueryModule.getVideoDetail(String(recording.id));
  const expectedCover = `/media-cover/Albums/rg-track-pos/cover.jpg`;
  assert.equal(detail?.albums?.[0]?.id, "rg-track-pos");
  assert.equal(detail?.albums?.[0]?.title, "Video Album");
  assert.equal(detail?.albums?.[0]?.track_mbid, "track-video-3");
  assert.equal(detail?.albums?.[0]?.track_number, 3);
  assert.equal(detail?.albums?.[0]?.volume_number, 2);
  assert.equal(detail?.albums?.[0]?.track_count, 2);
  assert.equal(detail?.albums?.[0]?.media_count, 1);
  // Affiliation covers are local /media-cover URLs, not raw asset ids.
  assert.ok(
    detail?.albums?.[0]?.cover_id === expectedCover
      || detail?.albums?.[0]?.cover_art_url === expectedCover
      || String(detail?.albums?.[0]?.cover_id || "").startsWith("/media-cover/Albums/"),
    `expected local album cover URL, got ${detail?.albums?.[0]?.cover_id}`,
  );
});

test("video detail appears-on follows related audio recordings and prefers monitored albums", () => {
  const artist = dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name)
    VALUES ('artist-affil', 'Affil Artist')
    RETURNING id
  `).get() as { id: number };
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type)
    VALUES
      ('rg-affil-single', 'artist-affil', 'Part Two', 'single'),
      ('rg-affil-album', 'artist-affil', 'Ampersand', 'album')
  `).run();
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, date, track_count, media_count)
    VALUES
      ('rel-affil-single', 'rg-affil-single', 'artist-affil', 'Part Two', '2024-01-01', 3, 1),
      ('rel-affil-album', 'rg-affil-album', 'artist-affil', 'Ampersand', '2024-06-01', 12, 1)
  `).run();
  // Wanted state lives on library release-group selections, not Albums.monitored.
  seedLibrarySelection("rg-affil-album", "rel-affil-album", true);
  seedLibrarySelection("rg-affil-single", "rel-affil-single", false);

  const audio = dbModule.db.prepare(`
    INSERT INTO Recordings (
      mbid, artist_metadata_id, artist_mbid, title, is_video, metadata_status
    ) VALUES ('rec-affil-audio', ?, 'artist-affil', 'Song', 0, 'complete')
    RETURNING id
  `).get(artist.id) as { id: number };
  const video = dbModule.db.prepare(`
    INSERT INTO Recordings (
      artist_metadata_id, artist_mbid, title, is_video, metadata_status
    ) VALUES (?, 'artist-affil', 'Song', 1, 'provider_catalog')
    RETURNING id
  `).get(artist.id) as { id: number };

  dbModule.db.prepare(`
    INSERT INTO Tracks (
      mbid, release_mbid, recording_mbid, recording_id,
      medium_position, position, number, title
    ) VALUES
      ('track-affil-2', 'rel-affil-single', 'rec-affil-audio', ?, 1, 2, '2', 'Song'),
      ('track-affil-5', 'rel-affil-album', 'rec-affil-audio', ?, 1, 5, '5', 'Song')
  `).run(audio.id, audio.id);

  dbModule.db.prepare(`
    INSERT INTO RecordingRelations (
      source_recording_id, target_recording_id, relation_type, source, confidence
    ) VALUES (?, ?, 'provider_video_for', 'youtube-music', 0.98)
  `).run(video.id, audio.id);

  // Relation alone surfaces both albums; stamped release_group_mbid on the
  // video offer is not consulted for Appears On.
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('youtube-music', 'video', 'yt-affil-omv', 'Song')
  `).run();

  const detail = videoQueryModule.getVideoDetail(String(video.id));
  assert.equal(detail?.albums?.length, 2);
  assert.equal(detail?.albums?.[0]?.id, "rg-affil-album", "slot-monitored album sorts first");
  assert.equal(detail?.albums?.[0]?.track_number, 5);
  assert.equal(detail?.albums?.[0]?.track_count, 12);
  assert.equal(detail?.albums?.[1]?.id, "rg-affil-single");
  assert.equal(detail?.albums?.[1]?.track_number, 2);
});

test("video detail appears-on prefers studio album over larger monitored live compilation", () => {
  const artist = dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name)
    VALUES ('artist-studio-pref', 'Studio Pref Artist')
    RETURNING id
  `).get() as { id: number };
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type, secondary_types)
    VALUES
      ('rg-studio-pref', 'artist-studio-pref', 'Back to Black', 'Album', '[]'),
      ('rg-live-comp', 'artist-studio-pref', 'At the BBC', 'Album', '["Compilation","Live"]')
  `).run();
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, date, track_count, media_count)
    VALUES
      ('rel-studio-pref', 'rg-studio-pref', 'artist-studio-pref', 'Back to Black', '2006-01-01', 11, 1),
      ('rel-live-comp', 'rg-live-comp', 'artist-studio-pref', 'At the BBC', '2012-01-01', 52, 4)
  `).run();
  seedLibrarySelection("rg-studio-pref", "rel-studio-pref", false);
  seedLibrarySelection("rg-live-comp", "rel-live-comp", true);

  const audio = dbModule.db.prepare(`
    INSERT INTO Recordings (
      mbid, artist_metadata_id, artist_mbid, title, is_video, metadata_status
    ) VALUES ('rec-studio-pref-audio', ?, 'artist-studio-pref', 'Back to Black', 0, 'complete')
    RETURNING id
  `).get(artist.id) as { id: number };
  const video = dbModule.db.prepare(`
    INSERT INTO Recordings (
      mbid, artist_metadata_id, artist_mbid, title, is_video, video_variant, metadata_status
    ) VALUES ('rec-studio-pref-video', ?, 'artist-studio-pref', 'Back to Black', 1, 'video', 'complete')
    RETURNING id
  `).get(artist.id) as { id: number };

  selectVideoInVideoLibraries(dbModule.db, video.id);
  dbModule.db.prepare(`
    INSERT INTO Tracks (
      mbid, release_mbid, recording_mbid, recording_id,
      medium_position, position, number, title
    ) VALUES
      ('track-studio-pref', 'rel-studio-pref', 'rec-studio-pref-audio', ?, 1, 5, '5', 'Back to Black'),
      ('track-live-comp-video', 'rel-live-comp', 'rec-studio-pref-video', ?, 4, 8, '8', 'Back to Black')
  `).run(audio.id, video.id);

  dbModule.db.prepare(`
    INSERT INTO RecordingRelations (
      source_recording_id, target_recording_id, relation_type, source, confidence
    ) VALUES (?, ?, 'provider_video_for', 'tidal', 0.84)
  `).run(video.id, audio.id);

  const detail = videoQueryModule.getVideoDetail(String(video.id));
  assert.equal(detail?.albums?.length, 2);
  assert.equal(detail?.albums?.[0]?.id, "rg-studio-pref", "studio album outranks larger monitored live compilation");
  assert.equal(detail?.albums?.[1]?.id, "rg-live-comp");

  // Appears On is an ORDERED list, and ordering is where the studio preference
  // belongs. It is not a filter: the video is a track of the live compilation
  // too, so the compilation page shows it as well. Deciding display by "which
  // album would host the file" is a placement question wearing a display hat,
  // and it made the video vanish from every page but one.
  const onStudio = videoQueryModule.getAlbumAssociatedVideos("rg-studio-pref");
  assert.equal(onStudio.length, 1);
  assert.equal(onStudio[0]?.id, String(video.id));

  const onLiveComp = videoQueryModule.getAlbumAssociatedVideos("rg-live-comp");
  assert.deepEqual(
    onLiveComp.map((entry) => entry.id),
    [String(video.id)],
    "the compilation carries this video as a canonical track, so it is shown there too",
  );
  assert.equal(onLiveComp[0]?.association, "direct");
});

test("video detail appears-on prefers selected multi-disc release over earliest single", () => {
  const artist = dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name)
    VALUES ('artist-multivol', 'Multivol Artist')
    RETURNING id
  `).get() as { id: number };
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type)
    VALUES ('rg-multivol', 'artist-multivol', 'Give Me The Future', 'album')
  `).run();
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (
      mbid, release_group_mbid, artist_mbid, title, date, track_count, media_count
    ) VALUES
      ('rel-multivol-single', 'rg-multivol', 'artist-multivol', 'GMTF Single', '2021-01-01', 13, 1),
      ('rel-multivol-full', 'rg-multivol', 'artist-multivol', 'GMTF 3CD', '2022-06-01', 27, 3)
  `).run();
  seedLibrarySelection("rg-multivol", "rel-multivol-full", true);

  const recording = dbModule.db.prepare(`
    INSERT INTO Recordings (
      mbid, artist_metadata_id, artist_mbid, title, is_video, metadata_status
    ) VALUES ('rec-multivol-video', ?, 'artist-multivol', 'Pompeii', 1, 'complete')
    RETURNING id
  `).get(artist.id) as { id: number };

  dbModule.db.prepare(`
    INSERT INTO Tracks (
      mbid, release_mbid, recording_mbid, recording_id,
      medium_position, position, number, title
    ) VALUES
      ('track-multivol-early', 'rel-multivol-single', 'rec-multivol-video', ?, 1, 1, '1', 'Pompeii'),
      ('track-multivol-full', 'rel-multivol-full', 'rec-multivol-video', ?, 1, 1, '1', 'Pompeii')
  `).run(recording.id, recording.id);

  const detail = videoQueryModule.getVideoDetail(String(recording.id));
  assert.equal(detail?.albums?.[0]?.id, "rg-multivol");
  assert.equal(detail?.albums?.[0]?.track_mbid, "track-multivol-full");
  assert.equal(detail?.albums?.[0]?.track_number, 1);
  assert.equal(detail?.albums?.[0]?.volume_number, 1);
  assert.equal(detail?.albums?.[0]?.track_count, 27);
  assert.equal(detail?.albums?.[0]?.media_count, 3);
});

test("provider-catalog videos keep provider title, duration, and release date fallbacks", () => {
  const artist = dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name)
    VALUES ('artist-mbid', 'Video Artist')
    RETURNING id
  `).get() as { id: number };

  const recording = dbModule.db.prepare(`
    INSERT INTO Recordings (
      artist_metadata_id, artist_mbid, title, length_ms, is_video, metadata_status, release_date
    ) VALUES (?, 'artist-mbid', 'Unknown Video', NULL, 1, 'provider_catalog', NULL)
    RETURNING id
  `).get(artist.id) as { id: number };

  seedVideoOffer({
    provider: "tidal",
    providerId: "prov-title-1",
    recordingId: recording.id,
    title: "Happy Endings",
    durationMs: 307_000,
    releaseDate: "2024-05-01",
  });

  const detail = videoQueryModule.getVideoDetail(String(recording.id));
  assert.equal(detail?.title, "Happy Endings");
  assert.equal(detail?.duration, 307);
  assert.equal(detail?.release_date, "2024-05-01");

  const list = videoQueryModule.listVideos({ limit: 10, offset: 0 });
  assert.equal(list.items[0]?.title, "Happy Endings");
  assert.equal(list.items[0]?.duration, 307);
  assert.equal(list.items[0]?.release_date, "2024-05-01");
});

test("canonical MusicBrainz videos do not fall back to provider title, duration, or release date", () => {
  const artist = dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name)
    VALUES ('artist-mbid', 'Video Artist')
    RETURNING id
  `).get() as { id: number };

  const recording = dbModule.db.prepare(`
    INSERT INTO Recordings (
      mbid, artist_metadata_id, artist_mbid, title, length_ms, is_video, metadata_status, release_date
    ) VALUES ('mb-video-canonical-empty', ?, 'artist-mbid', 'Unknown Video', NULL, 1, 'musicbrainz', NULL)
    RETURNING id
  `).get(artist.id) as { id: number };

  seedVideoOffer({
    provider: "tidal",
    providerId: "prov-mb-shadow",
    recordingId: recording.id,
    title: "Provider Shadow Title",
    durationMs: 307_000,
    releaseDate: "2024-05-01",
  });

  const detail = videoQueryModule.getVideoDetail(String(recording.id));
  assert.equal(detail?.title, "Unknown Video");
  assert.equal(detail?.duration, 0);
  assert.equal(detail?.release_date, null);

  const list = videoQueryModule.listVideos({ limit: 10, offset: 0 });
  assert.equal(list.items[0]?.title, "Unknown Video");
  assert.equal(list.items[0]?.duration, 0);
  assert.equal(list.items[0]?.release_date, null);
});

test("album associated videos follow provider_video_for audio tracks on the RG", () => {
  const artist = dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name)
    VALUES ('artist-mbid', 'Video Artist')
    RETURNING id
  `).get() as { id: number };
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type)
    VALUES ('rg-assoc', 'artist-mbid', 'Associated Album', 'album')
  `).run();
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, date, track_count, media_count)
    VALUES ('rel-assoc', 'rg-assoc', 'artist-mbid', 'Associated Album', '2024-01-01', 2, 1)
  `).run();
  seedLibrarySelection("rg-assoc", "rel-assoc", true);

  const audio = dbModule.db.prepare(`
    INSERT INTO Recordings (
      mbid, artist_metadata_id, artist_mbid, title, is_video, metadata_status
    ) VALUES ('rec-audio-assoc', ?, 'artist-mbid', 'Oblivion', 0, 'complete')
    RETURNING id
  `).get(artist.id) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO Tracks (
      mbid, release_mbid, recording_mbid, recording_id,
      medium_position, position, number, title
    ) VALUES ('track-assoc-1', 'rel-assoc', 'rec-audio-assoc', ?, 1, 4, '4', 'Oblivion')
  `).run(audio.id);

  const video = dbModule.db.prepare(`
    INSERT INTO Recordings (
      mbid, artist_metadata_id, artist_mbid, title, is_video, video_variant, metadata_status
    ) VALUES ('mb-video-assoc', ?, 'artist-mbid', 'Oblivion', 1, 'official', 'musicbrainz')
    RETURNING id
  `).get(artist.id) as { id: number };
  selectVideoInVideoLibraries(dbModule.db, video.id);
  seedVideoOffer({
    provider: "tidal",
    providerId: "assoc-video-1",
    recordingId: video.id,
    title: "Oblivion",
    providerUrl: "https://tidal.com/browse/video/assoc-video-1",
  });
  dbModule.db.prepare(`
    INSERT INTO RecordingRelations (
      source_recording_id, target_recording_id, relation_type, source, confidence
    ) VALUES (?, ?, 'provider_video_for', 'tidal', 0.95)
  `).run(video.id, audio.id);

  // Orphan video for another album — must not appear on this RG.
  const otherAudio = dbModule.db.prepare(`
    INSERT INTO Recordings (
      mbid, artist_metadata_id, artist_mbid, title, is_video, metadata_status
    ) VALUES ('rec-other-audio', ?, 'artist-mbid', 'Other Song', 0, 'complete')
    RETURNING id
  `).get(artist.id) as { id: number };
  const orphanVideo = dbModule.db.prepare(`
    INSERT INTO Recordings (
      artist_metadata_id, artist_mbid, title, is_video, metadata_status
    ) VALUES (?, 'artist-mbid', 'Orphan Video', 1, 'provider_catalog')
    RETURNING id
  `).get(artist.id) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO RecordingRelations (
      source_recording_id, target_recording_id, relation_type, source, confidence
    ) VALUES (?, ?, 'provider_video_for', 'tidal', 0.9)
  `).run(orphanVideo.id, otherAudio.id);

  const associated = videoQueryModule.getAlbumAssociatedVideos("rg-assoc");
  assert.equal(associated.length, 1);
  assert.equal(associated[0]?.id, String(video.id));
  assert.equal(associated[0]?.title, "Oblivion");
  assert.equal(associated[0]?.track_mbid, "track-assoc-1");
  assert.equal(associated[0]?.track_title, "Oblivion");
  assert.equal(associated[0]?.track_number, 4);
  assert.equal(associated[0]?.volume_number, 1);
  assert.equal(associated[0]?.audio_recording_mbid, "rec-audio-assoc");
  assert.equal(associated[0]?.provider_url, "https://tidal.com/browse/video/assoc-video-1");
  assert.equal(associated[0]?.is_monitored, true);
});

test("album associated video badges use the persisted acquisition offer atomically", () => {
  const artist = dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name)
    VALUES ('artist-video-offer', 'Video Offer Artist')
    RETURNING id
  `).get() as { id: number };
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type)
    VALUES ('rg-video-offer', 'artist-video-offer', 'Video Offer Album', 'album')
  `).run();
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, track_count, media_count)
    VALUES ('rel-video-offer', 'rg-video-offer', 'artist-video-offer', 'Video Offer Album', 1, 1)
  `).run();
  const video = dbModule.db.prepare(`
    INSERT INTO Recordings (
      mbid, artist_metadata_id, artist_mbid, title, is_video, metadata_status
    ) VALUES ('rec-video-offer', ?, 'artist-video-offer', 'Chosen Video', 1, 'complete')
    RETURNING id
  `).get(artist.id) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO Tracks (
      mbid, release_mbid, recording_mbid, recording_id,
      medium_position, position, number, title
    ) VALUES ('track-video-offer', 'rel-video-offer', 'rec-video-offer', ?, 1, 1, '1', 'Chosen Video')
  `).run(video.id);
  selectVideoInVideoLibraries(dbModule.db, video.id);
  seedVideoOffer({
    provider: "tidal",
    providerId: "tidal-video-offer",
    recordingId: video.id,
    title: "Chosen Video",
    videoQuality: "FHD",
    providerUrl: "https://tidal.com/browse/video/tidal-video-offer",
  });
  seedVideoOffer({
    provider: "apple-music",
    providerId: "apple-video-offer",
    recordingId: video.id,
    title: "Chosen Video",
    // TIDAL is objectively higher quality here; the persisted Apple choice is
    // still the acquisition authority the album card must report.
    videoQuality: "SD",
    providerUrl: "https://music.apple.com/video/apple-video-offer",
  });
  dbModule.db.prepare(`
    UPDATE LibraryVideos
    SET preferred_offer_key = ?
    WHERE video_recording_id = ?
  `).run(JSON.stringify(["apple-music", "apple-video-offer"]), video.id);

  const [associated] = videoQueryModule.getAlbumAssociatedVideos("rg-video-offer");
  assert.equal(associated?.provider, "apple-music");
  assert.equal(associated?.provider_id, "apple-video-offer");
  assert.equal(associated?.quality, "SD");
  assert.equal(associated?.provider_url, "https://music.apple.com/video/apple-video-offer");

  dbModule.db.prepare(`
    UPDATE LibraryVideos
    SET preferred_offer_key = ?
    WHERE video_recording_id = ?
  `).run(JSON.stringify(["apple-music", "missing-offer"]), video.id);
  const [stale] = videoQueryModule.getAlbumAssociatedVideos("rg-video-offer");
  assert.equal(stale?.provider, null);
  assert.equal(stale?.provider_id, null);
  assert.equal(stale?.quality, null);
  assert.equal(stale?.provider_url, null);
});

test("album associated videos honor monitored state and music-video type filters", async () => {
  const configModule = await import("../config/config.js");
  const config = configModule.readConfig();
  config.filtering = { ...config.filtering, include_video_lyric: false };
  configModule.writeConfig(config);

  const artist = dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name)
    VALUES ('artist-mbid', 'Video Artist')
    RETURNING id
  `).get() as { id: number };
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type)
    VALUES ('rg-filter', 'artist-mbid', 'Filter Album', 'album')
  `).run();
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, date, track_count, media_count)
    VALUES ('rel-filter', 'rg-filter', 'artist-mbid', 'Filter Album', '2024-01-01', 1, 1)
  `).run();
  seedLibrarySelection("rg-filter", "rel-filter", true);
  const audio = dbModule.db.prepare(`
    INSERT INTO Recordings (mbid, artist_metadata_id, artist_mbid, title, is_video, metadata_status)
    VALUES ('rec-audio-filter', ?, 'artist-mbid', 'Anchor', 0, 'complete')
    RETURNING id
  `).get(artist.id) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, recording_id, medium_position, position, number, title)
    VALUES ('track-filter-1', 'rel-filter', 'rec-audio-filter', ?, 1, 1, '1', 'Anchor')
  `).run(audio.id);

  const makeVideo = (title: string, variant: string, monitored: number): number => {
    const row = dbModule.db.prepare(`
      INSERT INTO Recordings (artist_metadata_id, artist_mbid, title, is_video, video_variant, metadata_status)
      VALUES (?, 'artist-mbid', ?, 1, ?, 'provider_catalog')
      RETURNING id
    `).get(artist.id, title, variant) as { id: number };
    // Monitoring is a LibraryVideos row, not a column on the recording.
    if (monitored) selectVideoInVideoLibraries(dbModule.db, row.id);
    dbModule.db.prepare(`
      INSERT INTO RecordingRelations (source_recording_id, target_recording_id, relation_type, source, confidence)
      VALUES (?, ?, 'provider_video_for', 'tidal', 0.95)
    `).run(row.id, audio.id);
    return row.id;
  };

  const monitoredOfficial = makeVideo("Monitored Official", "official", 1);
  makeVideo("Unmonitored Official", "official", 0); // hidden: unmonitored
  makeVideo("Monitored Lyric", "lyric", 1); // hidden: lyric type disabled
  const downloadedUnmonitored = makeVideo("Downloaded Lyric", "lyric", 0); // visible: on disk

  // A downloaded file keeps its video visible even when unmonitored / type-off.
  dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, library_slot, library_id, file_path, relative_path, library_root, filename, extension, file_type, file_class, recording_id
    ) VALUES (
      ?, 'video', (SELECT id FROM Libraries WHERE name = 'Video'), '/library/music-videos/Downloaded Lyric.mp4', 'Downloaded Lyric.mp4',
      '/library/music-videos', 'Downloaded Lyric', '.mp4', 'video', 'video', ?
    )
  `).run(artist.id, downloadedUnmonitored);

  const associated = videoQueryModule.getAlbumAssociatedVideos("rg-filter");
  const ids = associated.map((video) => video.id).sort();
  assert.deepEqual(
    ids,
    [String(monitoredOfficial), String(downloadedUnmonitored)].sort(),
    "only the monitored official video and the downloaded (on-disk) video should appear",
  );
});

test("video detail appends MusicBrainz recording disambiguation", () => {
  const artist = dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name)
    VALUES ('artist-mbid', 'Bastille')
    RETURNING id
  `).get() as { id: number };
  const recording = dbModule.db.prepare(`
    INSERT INTO Recordings (
      foreign_recording_id, mbid, artist_metadata_id, artist_mbid, title,
      disambiguation, length_ms, is_video, metadata_status
    ) VALUES (
      'mb-wlt', 'mb-wlt', ?, 'artist-mbid', 'Overjoyed',
      'Watch Listen Tell session', 195000, 1, 'musicbrainz'
    )
    RETURNING id
  `).get(artist.id) as { id: number };
  selectVideoInVideoLibraries(dbModule.db, recording.id);
  seedVideoOffer({
    provider: "youtube-music",
    providerId: "hm92KOlB7NE",
    recordingId: recording.id,
    title: "Overjoyed",
    durationMs: 195_000,
  });

  const detail = videoQueryModule.getVideoDetail(String(recording.id));
  assert.equal(detail?.title, "Overjoyed (Watch Listen Tell session)");
});

test("video files are the video itself, found by row id, without its sidecars or another video", () => {
  dbModule.db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'bastille', 'Bastille')").run();
  for (const id of [501, 502]) {
    dbModule.db.prepare(`
      INSERT INTO Recordings (id, artist_metadata_id, artist_mbid, title, is_video, metadata_status)
      VALUES (?, 1, 'bastille', 'Pompeii', 1, 'provider_catalog')
    `).run(id);
    for (const type of ["video", "nfo"]) {
      dbModule.db.prepare(`
        INSERT INTO TrackFiles (artist_metadata_id, recording_id, library_slot, file_path, relative_path, library_root,
          filename, extension, file_type, quality, codec, video_codec, width, height)
        VALUES (1, ?, 'video', ?, ?, '/videos', ?, 'mp4', ?, 'FHD', 'aac', 'h264', 1920, 1080)
      `).run(id, `/videos/${id}.${type}`, `${id}.${type}`, `${id}.${type}`, type);
    }
  }

  dbModule.db.prepare("INSERT INTO ProviderItems (id, provider, entity_type, provider_id, title) VALUES (7, 'tidal', 'video', '77', 'Pompeii')").run();
  dbModule.db.prepare("UPDATE TrackFiles SET recording_id = NULL, provider = 'tidal', provider_entity_type = 'video', provider_id = '77' WHERE recording_id = 502").run();
  dbModule.db.prepare("INSERT INTO ProviderVideoMatches (provider_video_item_id, recording_id, match_state, decision_source, matcher_version, confidence, method) VALUES (7, 502, 'accepted', 'manual', 1, 1, 'manual')").run();
  assert.deepEqual(videoQueryModule.getVideoFiles("502").map((file) => file.file_path), ["/videos/502.video"]);

  const files = videoQueryModule.getVideoFiles("501");
  assert.deepEqual(files.map((file) => file.file_path), ["/videos/501.video"]);
  assert.equal(files[0].quality, "FHD");
  assert.equal(files[0].video_codec, "h264");
  assert.equal(files[0].height, 1080);
  assert.deepEqual(videoQueryModule.getVideoFiles("999"), []);
});

test("a video MusicBrainz dates by year only lists with that year as text", () => {
  const artist = dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('ds-artist', 'Dire Straits') RETURNING id")
    .get() as { id: number };
  const recording = dbModule.db.prepare(`
    INSERT INTO Recordings (mbid, artist_metadata_id, artist_mbid, title, is_video, metadata_status, release_date)
    VALUES ('ds-video', ?, 'ds-artist', 'Skateaway', 1, 'musicbrainz', '1981')
    RETURNING id
  `).get(artist.id) as { id: number };

  assert.equal(videoQueryModule.listVideos({ limit: 10, offset: 0 }).items[0]?.release_date, "1981");
  assert.equal(videoQueryModule.getVideoDetail(String(recording.id))?.release_date, "1981");
});

test("video downloaded detection covers primary recording_id, legacy canonical_recording_mbid, and provider fallback branches", () => {
  const { db } = dbModule;
  const artist = db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('fallback-artist', 'Bastille') RETURNING id")
    .get() as { id: number };
  const videoLibrary = db.prepare("SELECT id, root_path FROM Libraries WHERE name = 'Video'")
    .get() as { id: number; root_path: string };

  const primary = db.prepare(`
    INSERT INTO Recordings (mbid, artist_metadata_id, artist_mbid, title, is_video, metadata_status)
    VALUES ('rec-primary-vid', ?, 'fallback-artist', 'Primary Video', 1, 'musicbrainz')
    RETURNING id
  `).get(artist.id) as { id: number };
  const mbidLegacy = db.prepare(`
    INSERT INTO Recordings (mbid, artist_metadata_id, artist_mbid, title, is_video, metadata_status)
    VALUES ('rec-mbid-vid', ?, 'fallback-artist', 'Legacy MBID Video', 1, 'musicbrainz')
    RETURNING id
  `).get(artist.id) as { id: number };
  const providerLegacy = db.prepare(`
    INSERT INTO Recordings (artist_metadata_id, artist_mbid, title, is_video, metadata_status)
    VALUES (?, 'fallback-artist', 'Legacy Provider Video', 1, 'provider_catalog')
    RETURNING id
  `).get(artist.id) as { id: number };
  const undownloaded = db.prepare(`
    INSERT INTO Recordings (mbid, artist_metadata_id, artist_mbid, title, is_video, metadata_status)
    VALUES ('rec-missing-vid', ?, 'fallback-artist', 'Missing Video', 1, 'musicbrainz')
    RETURNING id
  `).get(artist.id) as { id: number };

  seedVideoOffer({
    provider: "tidal",
    providerId: "tidal-legacy-vid",
    recordingId: providerLegacy.id,
    title: "Legacy Provider Video",
  });

  db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, library_id, recording_id, library_slot,
      file_path, relative_path, library_root, filename, extension, file_type, file_class
    ) VALUES (?, ?, ?, 'video', '/videos/primary.mp4', 'primary.mp4', ?, 'primary.mp4', '.mp4', 'video', 'video')
  `).run(artist.id, videoLibrary.id, primary.id, videoLibrary.root_path);

  const mbidFile = db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, library_id, canonical_recording_mbid, library_slot,
      file_path, relative_path, library_root, filename, extension, file_type
    ) VALUES (?, ?, 'rec-mbid-vid', 'video', '/videos/mbid.mp4', 'mbid.mp4', ?, 'mbid.mp4', '.mp4', 'video')
    RETURNING id
  `).get(artist.id, videoLibrary.id, videoLibrary.root_path) as { id: number };
  db.prepare("UPDATE TrackFiles SET recording_id = NULL WHERE id = ?").run(mbidFile.id);

  const providerFile = db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, library_id, provider, provider_entity_type, provider_id, library_slot,
      file_path, relative_path, library_root, filename, extension, file_type
    ) VALUES (?, ?, 'tidal', 'video', 'tidal-legacy-vid', 'video', '/videos/provider.mp4', 'provider.mp4', ?, 'provider.mp4', '.mp4', 'video')
    RETURNING id
  `).get(artist.id, videoLibrary.id, videoLibrary.root_path) as { id: number };
  db.prepare("UPDATE TrackFiles SET recording_id = NULL WHERE id = ?").run(providerFile.id);

  const downloadedList = videoQueryModule.listVideos({ limit: 10, offset: 0, downloaded: true });
  assert.deepEqual(
    downloadedList.items.map((item) => item.id).sort(),
    [String(primary.id), String(mbidLegacy.id)].sort(),
  );

  const missingList = videoQueryModule.listVideos({ limit: 10, offset: 0, downloaded: false });
  assert.deepEqual(
    missingList.items.map((item) => item.id).sort(),
    [String(providerLegacy.id), String(undownloaded.id)].sort(),
  );

  assert.equal(videoQueryModule.getVideoDetail(String(primary.id))?.is_downloaded, true);
  assert.equal(videoQueryModule.getVideoDetail(String(mbidLegacy.id))?.is_downloaded, true);
  assert.equal(videoQueryModule.getVideoDetail(String(providerLegacy.id))?.is_downloaded, true);
  assert.equal(videoQueryModule.getVideoDetail(String(undownloaded.id))?.is_downloaded, false);
});
