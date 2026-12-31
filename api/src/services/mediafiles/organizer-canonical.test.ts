import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import {
  seedAcceptedProviderTrackMatch,
  seedAcceptedProviderVideoMatch,
} from "../../test-support/normalized-provider-fixtures.js";
import { seedLibraryArtistMonitoring } from "../../test-support/active-schema-fixture.js";
import { seedTestLibrary } from "../../test-support/library-fixtures.js";
import { seedSelectedAcquisitionPlan } from "../../test-support/acquisition-plan-fixture.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-organizer-canonical-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let organizerModule: typeof import("./organizer.js");
let configModule: typeof import("../config/config.js");
let identityModule: typeof import("./library-file-identity.js");

before(async () => {
  dbModule = await import("../../database.js");
  dbModule.initDatabase();
  organizerModule = await import("./organizer.js");
  identityModule = await import("./library-file-identity.js");
  configModule = await import("../config/config.js");
});

beforeEach(() => {
  dbModule.db.prepare("DELETE FROM MetadataFiles").run();
  dbModule.db.prepare("DELETE FROM AcquisitionPlanTracks").run();
  dbModule.db.prepare("DELETE FROM AcquisitionPlanSources").run();
  // Release the deferred plan reference before its rows go.
  dbModule.db.prepare("UPDATE LibraryEditions SET preferred_plan_key = NULL").run();
  dbModule.db.prepare("DELETE FROM AcquisitionPlans").run();
  dbModule.db.prepare("DELETE FROM LibraryEditions").run();
  dbModule.db.prepare("DELETE FROM LibraryAlbums").run();
  dbModule.db.prepare("DELETE FROM Libraries").run();
  dbModule.db.prepare("DELETE FROM ProviderTrackMatches").run();
  dbModule.db.prepare("DELETE FROM ProviderEditionMatches").run();
  dbModule.db.prepare("DELETE FROM ProviderEditionMembers").run();
  dbModule.db.prepare("DELETE FROM ProviderItemAudioVariants").run();
  dbModule.db.prepare("DELETE FROM ProviderItems").run();
  dbModule.db.prepare("DELETE FROM Tracks").run();
  dbModule.db.prepare("DELETE FROM Recordings").run();
  dbModule.db.prepare("DELETE FROM AlbumEditions").run();
  dbModule.db.prepare("DELETE FROM Albums").run();
  dbModule.db.prepare("DELETE FROM LibraryArtists").run();
  dbModule.db.prepare("DELETE FROM ArtistMetadata").run();
  const config = configModule.readConfig();
  config.metadata.save_album_cover = true;
  config.metadata.save_artist_picture = true;
  config.metadata.save_video_thumbnail = true;
  config.metadata.save_nfo = true;
  config.metadata.save_lyrics = true;
  configModule.writeConfig(config);
  seedTestLibrary(dbModule.db, { name: "Organizer Scratch", rootPath: tempDir });
});

after(() => {
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("organizer resolves exact provider track ids to their linked canonical track", () => {
  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run("artist-mbid", "Canonical Artist");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, ?)")
    .run("release-group-1", "artist-mbid", "Canonical Album");
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, media_count, track_count)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("release-1", "release-group-1", "artist-mbid", "Canonical Album", 1, 2);
  dbModule.db.prepare("INSERT INTO Recordings (mbid, title, artist_mbid, is_video) VALUES (?, ?, ?, ?)")
    .run("recording-1", "Track One", "artist-mbid", 0);
  dbModule.db.prepare("INSERT INTO Recordings (mbid, title, artist_mbid, is_video) VALUES (?, ?, ?, ?)")
    .run("recording-2", "Track Two", "artist-mbid", 0);
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, title, medium_position, position)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("track-1", "release-1", "recording-1", "Track One", 1, 1);
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, title, medium_position, position)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("track-2", "release-1", "recording-2", "Track Two", 1, 2);
  seedAcceptedProviderTrackMatch(dbModule.db, {
    provider: "tidal",
    providerEditionId: "provider-album-1",
    providerTrackId: "provider-track-2",
    releaseMbid: "release-1",
    trackMbid: "track-2",
  });

  const row = (organizerModule.OrganizerService as any).resolveMatchedCanonicalAlbumTrackRow({
    provider: "tidal",
    trackId: "provider-track-2",
    releaseMbid: "release-1",
    fallbackAlbumId: "provider-album-1",
    fallbackArtistId: "artist-mbid",
    fallbackQuality: "LOSSLESS",
  });

  assert.equal(row?.canonical_track_mbid, "track-2");
  assert.equal(row?.canonical_recording_mbid, "recording-2");
  assert.equal(row?.title, "Track Two");
  assert.equal(row?.id, "provider-track-2");
  assert.equal(row?.album_id, "provider-album-1");
  assert.equal(row?.track_number, 2);
  assert.equal(row?.volume_number, 1);
  assert.equal(dbModule.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ProviderMedia'").get(), undefined);
});

test("resolveMatchedCanonicalAlbumTrackRow fails closed when catalog track is missing", () => {
  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run("artist-mbid", "Canonical Artist");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, ?)")
    .run("release-group-1", "artist-mbid", "Canonical Album");
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, media_count, track_count)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("release-1", "release-group-1", "artist-mbid", "Canonical Album", 1, 1);
  // Offer exists but points at MBIDs that are not on the selected release.
  // Provider-native positions must not rematch a different Tracks row.
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES (?, ?, ?, ?)
  `).run( "tidal", "track", "provider-orphan", "Provider Native Title" );

  const row = (organizerModule.OrganizerService as any).resolveMatchedCanonicalAlbumTrackRow({
    provider: "tidal",
    trackId: "provider-orphan",
    releaseMbid: "release-1",
    fallbackAlbumId: "provider-album-1",
    fallbackArtistId: "artist-mbid",
    fallbackQuality: "LOSSLESS",
  });

  assert.equal(row, null);
});

test("resolveMatchedCanonicalAlbumTrackRow matches trailing-disc offers by ISRC when MBIDs are missing", () => {
  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run("artist-mbid", "Bastille");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, ?)")
    .run("rg-gmtf", "artist-mbid", "Give Me the Future");
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, media_count, track_count)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("rel-3vol", "rg-gmtf", "artist-mbid", "Give Me the Future + Dreams of the Past", 3, 2);
  dbModule.db.prepare("INSERT INTO Recordings (mbid, title, artist_mbid, is_video, isrcs) VALUES (?, ?, ?, ?, ?)")
    .run("rec-vol3", "Running Away", "artist-mbid", 0, JSON.stringify(["GBUM72202390"]));
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, title, medium_position, position)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("track-vol3", "rel-3vol", "rec-vol3", "Running Away", 3, 6);
  // The matcher already accepted this offer onto the trailing-disc track using
  // its ISRC evidence. The organizer CONSUMES that decision — it does not
  // re-match — and must bind to the vol-3 occurrence, not disc 1.
  seedAcceptedProviderTrackMatch(dbModule.db, {
    provider: "tidal",
    providerEditionId: "243864035",
    providerTrackId: "243864079",
    releaseMbid: "rel-3vol",
    trackMbid: "track-vol3",
  });
  dbModule.db.prepare(`
    UPDATE ProviderItems SET isrc = 'GBUM72202390', title = 'Running Away'
    WHERE provider = 'tidal' AND entity_type = 'track' AND provider_id = '243864079'
  `).run();

  const row = (organizerModule.OrganizerService as any).resolveMatchedCanonicalAlbumTrackRow({
    provider: "tidal",
    trackId: "243864079",
    releaseMbid: "rel-3vol",
    fallbackAlbumId: "243864035",
    fallbackArtistId: "artist-mbid",
    fallbackQuality: "HIRES_LOSSLESS",
  });

  assert.equal(row?.canonical_track_mbid, "track-vol3");
  assert.equal(row?.canonical_recording_mbid, "rec-vol3");
  assert.equal(row?.title, "Running Away");
  assert.equal(row?.track_number, 6);
  assert.equal(row?.volume_number, 3);
});

test("organizer matches provider-id staging filenames to materialized provider track rows", async () => {
  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run("artist-mbid", "Canonical Artist");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, ?)")
    .run("release-group-1", "artist-mbid", "Canonical Album");
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, media_count, track_count)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("release-1", "release-group-1", "artist-mbid", "Canonical Album", 1, 1);
  dbModule.db.prepare("INSERT INTO Recordings (mbid, title, artist_mbid, is_video) VALUES (?, ?, ?, ?)")
    .run("recording-1", "Feeling Good", "artist-mbid", 0);
  dbModule.db.prepare(`
    INSERT INTO Tracks (id, mbid, release_mbid, recording_mbid, title, medium_position, position)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(101, "track-1", "release-1", "recording-1", "Feeling Good", 1, 1);
  // Materialized provider track offer with its accepted typed match (the single
  // source of truth). tiddl stages the file as {provider_id}.flac; the importer
  // matches by provider id only — no title/metadata/position fuzzing.
  seedAcceptedProviderTrackMatch(dbModule.db, {
    provider: "tidal",
    providerEditionId: "provider-album-1",
    providerTrackId: "provider-track-1",
    releaseMbid: "release-1",
    trackMbid: "track-1",
  });

  const stagedFile = path.join(tempDir, "provider-album-1", "provider-track-1.flac");
  const matches = await (organizerModule.OrganizerService as any).matchAlbumFilesToTracks(
    "provider-album-1",
    [stagedFile],
    {
      provider: "tidal",
      releaseGroupMbid: "release-group-1",
      releaseMbid: "release-1",
      artistMbid: "artist-mbid",
      slot: "stereo",
      quality: "LOSSLESS",
    },
  );
  const row = (organizerModule.OrganizerService as any).resolveMatchedCanonicalAlbumTrackRow({
    provider: "tidal",
    trackId: matches.get(stagedFile),
    releaseMbid: "release-1",
    fallbackAlbumId: "provider-album-1",
    fallbackAlbumIds: ["provider-album-1"],
    fallbackArtistId: "artist-mbid",
    fallbackQuality: "LOSSLESS",
  });

  assert.equal(matches.get(stagedFile), "provider-track-1");
  assert.equal(row?.id, "provider-track-1");
  assert.equal(row?.album_id, "provider-album-1");
  assert.equal(row?.canonical_track_mbid, "track-1");
  assert.equal(row?.canonical_recording_mbid, "recording-1");
});

test("organizer deterministically maps Apple album-bundled video filenames to provider ids", async () => {
  // A bundled video's album context is a release OCCURRENCE (ProviderEditionMembers),
  // not a scalar column; its position comes from that occurrence.
  const insertOffer = (provider: string, providerId: string, albumProviderId: string, title: string, position: number) => {
    const item = dbModule.db.prepare(`
      INSERT INTO ProviderItems (provider, entity_type, provider_id, title)
      VALUES (?, 'track', ?, ?) RETURNING id
    `).get(provider, providerId, title) as { id: number };
    let release = dbModule.db.prepare(`
      SELECT id FROM ProviderItems
      WHERE provider = ? AND entity_type = 'release' AND provider_id = ?
    `).get(provider, albumProviderId) as { id: number } | undefined;
    if (!release) {
      release = dbModule.db.prepare(`
        INSERT INTO ProviderItems (provider, entity_type, provider_id, title)
        VALUES (?, 'release', ?, ?) RETURNING id
      `).get(provider, albumProviderId, "Bundled Album") as { id: number };
    }
    dbModule.db.prepare(`
      INSERT INTO ProviderEditionMembers (
        provider_edition_item_id, member_item_id, medium_position, position, contextual_title
      ) VALUES (?, ?, 1, ?, ?)
    `).run(release.id, item.id, position, title);
  };
  insertOffer("apple-music", "1445311105", "1445311094", "Bad Blood (Live)", 6);
  insertOffer("apple-music", "1445311108", "1445311094", "Pompeii (Live)", 7);
  // The same provider album id in another provider must not enter Apple's
  // fallback candidate set.
  insertOffer("tidal", "tidal-video-collision", "1445311094", "Bad Blood (Live)", 6);

  const badBlood = path.join(tempDir, "1445311094", "06. Bad Blood (Live).mp4");
  const pompeii = path.join(tempDir, "1445311094", "07. Pompeii (Live).mp4");
  const matches = await (organizerModule.OrganizerService as any).matchAlbumFilesToTracks(
    "1445311094",
    [badBlood, pompeii],
    { provider: "apple-music", slot: "stereo" },
  );

  assert.equal(matches.get(badBlood), "1445311105");
  assert.equal(matches.get(pompeii), "1445311108");
});

test("organizer leaves ambiguous Apple bundled-video titles staged", async () => {
  const insertOffer = dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('apple-music', 'track', ?, 'Intro')
  `);
  insertOffer.run("apple-intro-a");
  insertOffer.run("apple-intro-b");

  const stagedFile = path.join(tempDir, "apple-ambiguous-album", "08. Intro.mp4");
  const matches = await (organizerModule.OrganizerService as any).matchAlbumFilesToTracks(
    "apple-ambiguous-album",
    [stagedFile],
    { provider: "apple-music", slot: "stereo" },
  );

  assert.equal(matches.has(stagedFile), false);
});

test("organizer returns no match when a staged provider id has no offer row", async () => {
  // No materialized track row and no live provider in the unit env → the
  // force-refresh path fails softly and matching returns empty (recoverable),
  // never a title/position guess.
  const stagedFile = path.join(tempDir, "provider-album-x", "unknown-track.flac");
  const matches = await (organizerModule.OrganizerService as any).matchAlbumFilesToTracks(
    "provider-album-x",
    [stagedFile],
    null,
  );
  assert.equal(matches.size, 0);
});

test("video imports prefer the managed MusicBrainz artist over a provider-only artist", async () => {
  const artist = dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)
    RETURNING id
  `).get("artist-mbid", "Canonical Artist") as { id: number };
  dbModule.db.prepare(`
    INSERT INTO Recordings (mbid, artist_metadata_id, artist_mbid, title, is_video)
    VALUES (?, ?, ?, ?, 1)
  `).run("video-recording-mbid", artist.id, "artist-mbid", "Canonical Video");
  const recordingId = (dbModule.db.prepare("SELECT id FROM Recordings WHERE mbid = ?")
    .get("video-recording-mbid") as { id: number }).id;
  seedAcceptedProviderVideoMatch(dbModule.db, {
    provider: "tidal",
    providerVideoId: "provider-video-1",
    recordingId,
    title: "Canonical Video",
  });

  const { resolveCanonicalVideoArtistId } = await import("./video-organize.js");
  const artistId = resolveCanonicalVideoArtistId("tidal", "provider-video-1");

  assert.equal(artistId, String(artist.id));
});

test("a displaced video keeps its file and row when one of its sidecars cannot be removed", () => {
  const video = path.join(tempDir, "displaced", "Video.mp4");
  fs.mkdirSync(path.join(tempDir, "displaced", "Video.nfo", "not-a-file"), { recursive: true });
  fs.writeFileSync(video, "video");
  const artistId = dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('artist-mbid', 'Artist')")
    .run().lastInsertRowid;
  dbModule.db.prepare(`
    INSERT INTO TrackFiles (artist_metadata_id, provider, provider_id, file_path, relative_path, library_root, filename, extension, file_type, quality)
    VALUES (?, 'tidal', 'old', ?, 'displaced/Video.mp4', 'video', 'Video.mp4', 'mp4', 'video', 'MP4_480P')
  `).run(artistId, video);

  assert.throws(() => (organizerModule.OrganizerService as unknown as {
    resolvePrimaryVideoDestinationConflict(params: object): string;
  }).resolvePrimaryVideoDestinationConflict({
    destPath: video, incomingProvider: "tidal", incomingProviderId: "new", incomingQuality: "MP4_1080P",
  }));

  assert.equal(fs.existsSync(video), true);
  assert.equal(dbModule.db.prepare("SELECT COUNT(*) FROM TrackFiles WHERE file_path = ?").pluck().get(video), 1);
  dbModule.db.prepare("DELETE FROM TrackFiles WHERE file_path = ?").run(video);
});

test("video file identity inherits canonical recording and artist from the recording FK", () => {
  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run("artist-mbid", "Canonical Artist");
  const recording = dbModule.db.prepare(`
    INSERT INTO Recordings (mbid, artist_mbid, title, is_video)
    VALUES (?, ?, ?, 1)
  `).run("video-recording-mbid", "artist-mbid", "Canonical Video");
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'video', ?, ?)
  `).run( "provider-video-1", "Canonical Video" );
  const providerVideo = dbModule.db.prepare(`
    SELECT id
    FROM ProviderItems
    WHERE provider = 'tidal'
      AND entity_type = 'video'
      AND provider_id = 'provider-video-1'
  `).get() as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ProviderVideoMatches (
      provider_video_item_id, recording_id, match_state, decision_source,
      confidence, method, matcher_version
    ) VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(providerVideo.id, Number(recording.lastInsertRowid));

  const identity = identityModule.resolveLibraryFileIdentity({
    provider: "tidal",
    providerEntityType: "video",
    providerId: "provider-video-1",
    mediaId: "provider-video-1",
    fileType: "video",
  });

  assert.equal(identity.canonicalArtistMbid, "artist-mbid");
  assert.equal(identity.canonicalRecordingMbid, "video-recording-mbid");
  assert.equal(identity.librarySlot, "video");
});

test("metadata pruning removes artist pictures without legacy media_id column", async () => {
  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run("artist-mbid", "Canonical Artist");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, ?)")
    .run("release-group-1", "artist-mbid", "Canonical Album");

  dbModule.db.prepare(`
    INSERT INTO MetadataFiles (
      artist_id, relative_path, file_path, library_root, extension,
      type, file_type, provider_entity_type, canonical_artist_mbid
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    "artist-mbid",
    "Canonical Artist/folder.jpg",
    path.join(tempDir, "Canonical Artist", "folder.jpg"),
    tempDir,
    "jpg",
    "cover",
    "cover",
    "artist",
    "artist-mbid",
  );
  dbModule.db.prepare(`
    INSERT INTO MetadataFiles (
      artist_id, relative_path, file_path, library_root, extension,
      type, file_type, canonical_artist_mbid, canonical_release_group_mbid
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    "artist-mbid",
    "Canonical Artist/Canonical Album/cover.jpg",
    path.join(tempDir, "Canonical Artist", "Canonical Album", "cover.jpg"),
    tempDir,
    "jpg",
    "cover",
    "cover",
    "artist-mbid",
    "release-group-1",
  );

  const config = configModule.readConfig();
  config.metadata.save_artist_picture = false;
  configModule.writeConfig(config);

  await organizerModule.OrganizerService.pruneDisabledMetadata();

  const remaining = dbModule.db.prepare(`
    SELECT file_path
    FROM MetadataFiles
    ORDER BY file_path ASC
  `).all() as Array<{ file_path: string }>;

  assert.equal(remaining.length, 1);
  assert.match(remaining[0].file_path, /cover\.jpg$/);
});

test("metadata pruning removes NFO files when save_nfo is disabled", async () => {
  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run("artist-mbid", "Canonical Artist");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, ?)")
    .run("release-group-1", "artist-mbid", "Canonical Album");

  const nfoDir = path.join(tempDir, "Canonical Artist", "Canonical Album");
  fs.mkdirSync(nfoDir, { recursive: true });
  const nfoPath = path.join(nfoDir, "album.nfo");
  const coverPath = path.join(nfoDir, "cover.jpg");
  fs.writeFileSync(nfoPath, "<?xml version=\"1.0\"?><album />");
  fs.writeFileSync(coverPath, "cover");

  dbModule.db.prepare(`
    INSERT INTO MetadataFiles (
      artist_id, relative_path, file_path, library_root, extension,
      type, file_type, canonical_artist_mbid, canonical_release_group_mbid
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    "artist-mbid",
    "Canonical Artist/Canonical Album/album.nfo",
    nfoPath,
    tempDir,
    "nfo",
    "nfo",
    "nfo",
    "artist-mbid",
    "release-group-1",
  );
  dbModule.db.prepare(`
    INSERT INTO MetadataFiles (
      artist_id, relative_path, file_path, library_root, extension,
      type, file_type, canonical_artist_mbid, canonical_release_group_mbid
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    "artist-mbid",
    "Canonical Artist/Canonical Album/cover.jpg",
    coverPath,
    tempDir,
    "jpg",
    "cover",
    "cover",
    "artist-mbid",
    "release-group-1",
  );

  const config = configModule.readConfig();
  config.metadata.save_nfo = false;
  configModule.writeConfig(config);

  await organizerModule.OrganizerService.pruneDisabledMetadata();

  assert.equal(fs.existsSync(nfoPath), false);
  assert.equal(fs.existsSync(coverPath), true);
  const remaining = dbModule.db.prepare(`
    SELECT file_type FROM MetadataFiles ORDER BY file_type ASC
  `).all() as Array<{ file_type: string }>;
  assert.deepEqual(remaining.map((row) => row.file_type), ["cover"]);
});

test("the artist picture goes when nobody follows the artist and their last file is gone", async () => {
  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('artist-gone', 'Brahms'), ('artist-kept', 'Followed')").run();
  seedLibraryArtistMonitoring(dbModule.db, "artist-kept");
  const pictures = ["artist-gone", "artist-kept"].map((artist) => {
    const picture = path.join(tempDir, `picture-${artist}`, "folder.jpg");
    fs.mkdirSync(path.dirname(picture), { recursive: true });
    fs.writeFileSync(picture, "picture");
    dbModule.db.prepare(`
      INSERT INTO MetadataFiles (artist_id, relative_path, file_path, library_root, extension, type, file_type, canonical_artist_mbid)
      VALUES (?, ?, ?, ?, 'jpg', 'cover', 'cover', ?)
    `).run(artist, path.relative(tempDir, picture), picture, tempDir, artist);
    return picture;
  });

  await organizerModule.OrganizerService.pruneDisabledMetadata();

  assert.deepEqual(pictures.map((picture) => fs.existsSync(path.dirname(picture))), [false, true]);
});

test("singleton sidecar relocation uses clean metadata identity columns", async () => {
  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run("artist-mbid", "Canonical Artist");
  const relocateAlbum = Number(dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES ('rg-relocate-1', 'artist-mbid', 'Relocated')").run().lastInsertRowid);
  dbModule.db.prepare(`INSERT INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_mbid, title)
    VALUES ('release-relocate-1', ?, 'rg-relocate-1', 'artist-mbid', 'Relocated')`).run(relocateAlbum);

  const oldDir = path.join(tempDir, "old");
  const newDir = path.join(tempDir, "new");
  fs.mkdirSync(oldDir, { recursive: true });
  fs.mkdirSync(newDir, { recursive: true });
  const oldPath = path.join(oldDir, "cover.jpg");
  const newPath = path.join(newDir, "cover.jpg");
  fs.writeFileSync(oldPath, "cover");

  dbModule.db.prepare(`
    INSERT INTO MetadataFiles (
      artist_id, relative_path, file_path, library_root, extension,
      type, file_type, provider, provider_entity_type, provider_id, library_slot, canonical_release_mbid
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'release-relocate-1')
  `).run(
    "artist-mbid",
    "old/cover.jpg",
    oldPath,
    tempDir,
    "jpg",
    "cover",
    "cover",
    "tidal",
    "album",
    "provider-album-1",
    "stereo",
  );

  await (organizerModule.OrganizerService as any).relocateSingletonSidecar({
    artistId: "artist-mbid",
    albumId: "provider-album-1",
    expectedPath: newPath,
    libraryRoot: tempDir,
    fileType: "cover",
    releaseMbid: "release-relocate-1",
  });

  assert.equal(fs.existsSync(newPath), true);
  assert.equal(fs.existsSync(oldPath), false);
  const rows = dbModule.db.prepare(`
    SELECT provider_id, canonical_release_group_mbid, canonical_release_mbid, file_path
    FROM MetadataFiles
    WHERE file_type = 'cover'
  `).all() as Array<{
    provider_id: string | null;
    canonical_release_group_mbid: string | null;
    canonical_release_mbid: string | null;
    file_path: string;
  }>;

  assert.equal(rows.length, 1);
  assert.equal(rows[0].provider_id, "provider-album-1");
  assert.equal(rows[0].canonical_release_mbid, "release-relocate-1");
  assert.equal(rows[0].file_path, newPath);
});

test("sidecar relocate never copies artwork into a sibling edition folder", async () => {
  const artist = dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)
    RETURNING id
  `).get("artist-mbid-sibling", "Canonical Artist") as { id: number };

  const deluxeDir = path.join(tempDir, "All This Bad Blood (2012)");
  const anniversaryDir = path.join(tempDir, "Bad Blood X (2023)");
  fs.mkdirSync(deluxeDir, { recursive: true });
  fs.mkdirSync(anniversaryDir, { recursive: true });
  const deluxeCover = path.join(deluxeDir, "cover.jpg");
  const anniversaryCover = path.join(anniversaryDir, "cover.jpg");
  fs.writeFileSync(deluxeCover, "canonical-cover");
  const deluxeAudio = path.join(deluxeDir, "201 - Poet.flac");
  fs.writeFileSync(deluxeAudio, "audio");

  dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, file_path, relative_path, library_root, filename, extension, file_type
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(artist.id, deluxeAudio, "All This Bad Blood (2012)/201 - Poet.flac", tempDir, "201 - Poet.flac", "flac", "track");

  dbModule.db.prepare(`
    INSERT INTO MetadataFiles (
      artist_id, relative_path, file_path, library_root, extension,
      type, file_type, provider, provider_entity_type, provider_id, library_slot,
      canonical_release_group_mbid
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    "artist-mbid-sibling",
    "All This Bad Blood (2012)/cover.jpg",
    deluxeCover,
    tempDir,
    "jpg",
    "AlbumImage",
    "cover",
    "tidal",
    "album",
    "provider-album-deluxe",
    "stereo",
    "rg-bad-blood",
  );

  await (organizerModule.OrganizerService as any).relocateSingletonSidecar({
    artistId: "artist-mbid-sibling",
    albumId: "rg-bad-blood",
    expectedPath: anniversaryCover,
    libraryRoot: tempDir,
    fileType: "cover",
  });

  assert.equal(fs.existsSync(anniversaryCover), false, "sibling edition must resolve its own cover");
  assert.equal(fs.existsSync(deluxeCover), true, "sibling edition cover must stay");
  assert.equal(fs.readFileSync(deluxeCover, "utf8"), "canonical-cover");
});

function seedReleaseCoverFixture(key: string) {
  const rg = `aaaaaaaa-0000-4000-8000-${key.padStart(12, "0")}`;
  const releaseA = `bbbbbbbb-0000-4000-8000-${key.padStart(12, "0")}`;
  const releaseB = `cccccccc-0000-4000-8000-${key.padStart(12, "0")}`;
  const artistMbid = `artist-${key}`;
  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)").run(artistMbid, "Release Artist");
  const album = Number(dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, 'Acoustic')").run(rg, artistMbid).lastInsertRowid);
  for (const mbid of [releaseA, releaseB]) {
    dbModule.db.prepare(`INSERT INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_mbid, title)
      VALUES (?, ?, ?, ?, 'Acoustic')`).run(mbid, album, rg, artistMbid);
  }
  const dirA = path.join(tempDir, key, `Acoustic (2004) {mbid-${releaseA}}`);
  const dirB = path.join(tempDir, key, `Acoustic (2007) {mbid-${releaseB}}`);
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  const coverA = path.join(dirA, "cover.jpg");
  fs.writeFileSync(coverA, "release-a-cover");
  const insertCover = (filePath: string, release: string, providerId: string) => dbModule.db.prepare(`
    INSERT INTO MetadataFiles (artist_id, relative_path, file_path, library_root, extension, type, file_type,
      provider, provider_entity_type, provider_id, library_slot, canonical_release_group_mbid, canonical_release_mbid)
    VALUES (?, ?, ?, ?, 'jpg', 'cover', 'cover', 'deezer', 'album', ?, 'stereo', ?, ?)
  `).run(artistMbid, path.relative(tempDir, filePath), filePath, tempDir, providerId, rg, release);
  return { rg, releaseA, releaseB, artistMbid, dirA, dirB, coverA, coverB: path.join(dirB, "cover.jpg"), insertCover };
}

test("cover relocation never moves or re-owns another release's cover of the same album", async () => {
  const f = seedReleaseCoverFixture("1");
  // Release A's folder has no tracked audio, so the sibling-folder guard
  // alone would not protect it. Same release group, same provider album.
  f.insertCover(f.coverA, f.releaseA, "provider-shared");

  await (organizerModule.OrganizerService as any).relocateSingletonSidecar({
    artistId: f.artistMbid, albumId: "provider-shared", expectedPath: f.coverB, libraryRoot: tempDir,
    fileType: "cover", releaseMbid: f.releaseB, releaseGroupMbid: f.rg,
  });

  assert.equal(fs.readFileSync(f.coverA, "utf8"), "release-a-cover");
  assert.equal(fs.existsSync(f.coverB), false, "release B resolves its own cover");
  const rows = dbModule.db.prepare("SELECT file_path, canonical_release_mbid FROM MetadataFiles WHERE file_type='cover'").all();
  assert.deepEqual(rows.map((row) => ({ ...(row as object) })), [{ file_path: f.coverA, canonical_release_mbid: f.releaseA }]);
});

test("composite plan import keeps source-edition covers and owns its folder cover by the target release", async () => {
  const f = seedReleaseCoverFixture("2");
  // Release A is a composite plan's source edition, reached through the
  // provider album the plan downloads. Release B is the plan's target; its
  // own cover still sits in a folder from before a rename.
  f.insertCover(f.coverA, f.releaseA, "provider-composite-source");
  const renamedFrom = path.join(tempDir, "2", "Acoustic (old name)");
  fs.mkdirSync(renamedFrom, { recursive: true });
  const oldCoverB = path.join(renamedFrom, "cover.jpg");
  fs.writeFileSync(oldCoverB, "release-b-cover");
  f.insertCover(oldCoverB, f.releaseB, "provider-composite-source");

  await (organizerModule.OrganizerService as any).relocateSingletonSidecar({
    artistId: f.artistMbid, albumId: "provider-composite-source", expectedPath: f.coverB, libraryRoot: tempDir,
    fileType: "cover", releaseMbid: f.releaseB, releaseGroupMbid: f.rg,
  });

  assert.equal(fs.readFileSync(f.coverA, "utf8"), "release-a-cover", "source edition cover stays in its own folder");
  assert.equal(fs.readFileSync(f.coverB, "utf8"), "release-b-cover", "target release cover follows its rename");
  assert.equal(fs.existsSync(oldCoverB), false);
  const rows = dbModule.db.prepare(`SELECT file_path, canonical_release_group_mbid AS rg, canonical_release_mbid AS rel
    FROM MetadataFiles WHERE file_type='cover' ORDER BY file_path`).all().map((row) => ({ ...(row as object) }));
  assert.deepEqual(rows, [
    { file_path: f.coverA, rg: f.rg, rel: f.releaseA },
    { file_path: f.coverB, rg: f.rg, rel: f.releaseB },
  ].sort((a, b) => a.file_path.localeCompare(b.file_path)));
});

test("the folder's release decides a cover's owner when the caller names another release", async () => {
  const f = seedReleaseCoverFixture("3");
  fs.writeFileSync(f.coverB, "release-b-cover");
  await (organizerModule.OrganizerService as any).relocateSingletonSidecar({
    artistId: f.artistMbid, albumId: "provider-mismatch", expectedPath: f.coverB, libraryRoot: tempDir,
    fileType: "cover", releaseMbid: f.releaseA, releaseGroupMbid: f.rg,
  });
  const row = dbModule.db.prepare("SELECT canonical_release_mbid AS rel FROM MetadataFiles WHERE file_path=?").get(f.coverB) as { rel: string };
  assert.equal(row.rel, f.releaseB);
});

test("artist sidecar relocation resolves numeric ArtistMetadata id to MetadataFiles.artist_id", async () => {
  const artist = dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)
    RETURNING id
  `).get("artist-sidecar-mbid", "Sidecar Artist") as { id: number };
  const oldDir = path.join(tempDir, "old-artist-sidecar");
  const newDir = path.join(tempDir, "new-artist-sidecar");
  fs.mkdirSync(oldDir, { recursive: true });
  fs.mkdirSync(newDir, { recursive: true });
  const oldPath = path.join(oldDir, "folder.jpg");
  const newPath = path.join(newDir, "folder.jpg");
  fs.writeFileSync(oldPath, "artist-cover");

  dbModule.db.prepare(`
    INSERT INTO MetadataFiles (
      artist_id, relative_path, file_path, library_root, extension,
      type, file_type, library_slot
    ) VALUES (?, ?, ?, ?, 'jpg', 'cover', 'cover', 'stereo')
  `).run("artist-sidecar-mbid", "old-artist-sidecar/folder.jpg", oldPath, tempDir);

  await (organizerModule.OrganizerService as any).relocateSingletonSidecar({
    artistId: String(artist.id),
    expectedPath: newPath,
    libraryRoot: tempDir,
    fileType: "cover",
  });

  assert.equal(fs.existsSync(oldPath), false);
  assert.equal(fs.readFileSync(newPath, "utf8"), "artist-cover");
  const row = dbModule.db.prepare(`
    SELECT artist_id, file_path FROM MetadataFiles WHERE file_type = 'cover'
  `).get() as { artist_id: string; file_path: string };
  assert.deepEqual(row, { artist_id: "artist-sidecar-mbid", file_path: newPath });
});

test("typed plan identity maps a provider source track onto the selected canonical release", async () => {
  const { getCanonicalTrackPosition, resolveCanonicalTrackPosition } = await import("../metadata/canonical-track-position.js");
  const { getCanonicalAlbumMetadata } = await import("../metadata/canonical-album-metadata.js");

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run("artist-mbid", "Bastille");

  // Native source albums remain canonical catalog entities, but provider
  // availability is linked to the selected target release through typed edges.
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, ?)")
    .run("rg-pompeii", "artist-mbid", "Pompeii");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, ?)")
    .run("rg-come", "artist-mbid", "Come as You Are");
  // Selected compilation release.
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, ?)")
    .run("rg-hybrid", "artist-mbid", "Killing Me Softly");

  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, media_count, track_count)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("rel-pompeii", "rg-pompeii", "artist-mbid", "Pompeii", 1, 1);
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, media_count, track_count)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("rel-come", "rg-come", "artist-mbid", "Come as You Are", 1, 1);
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, media_count, track_count)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("rel-hybrid", "rg-hybrid", "artist-mbid", "Killing Me Softly", 1, 3);

  dbModule.db.prepare("INSERT INTO Recordings (mbid, title, artist_mbid, is_video) VALUES (?, ?, ?, ?)")
    .run("rec-softly", "Killing Me Softly", "artist-mbid", 0);
  dbModule.db.prepare("INSERT INTO Recordings (mbid, title, artist_mbid, is_video) VALUES (?, ?, ?, ?)")
    .run("rec-pompeii", "Pompeii", "artist-mbid", 0);
  dbModule.db.prepare("INSERT INTO Recordings (mbid, title, artist_mbid, is_video) VALUES (?, ?, ?, ?)")
    .run("rec-come", "Come as You Are", "artist-mbid", 0);

  // Native positions (1 on each native release).
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, title, medium_position, position)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("t-pompeii-native", "rel-pompeii", "rec-pompeii", "Pompeii", 1, 1);
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, title, medium_position, position)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("t-come-native", "rel-come", "rec-come", "Come as You Are", 1, 1);
  // Hybrid positions (2 and 3).
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, title, medium_position, position)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("t-softly-hybrid", "rel-hybrid", "rec-softly", "Killing Me Softly", 1, 1);
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, title, medium_position, position)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("t-pompeii-hybrid", "rel-hybrid", "rec-pompeii", "Pompeii", 1, 2);
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, title, medium_position, position)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("t-come-hybrid", "rel-hybrid", "rec-come", "Come as You Are", 1, 3);

  const artistMetadata = dbModule.db.prepare(`
    SELECT id FROM ArtistMetadata WHERE mbid = 'artist-mbid'
  `).get() as { id: number };
  dbModule.db.prepare(`
    UPDATE Albums SET artist_metadata_id = ? WHERE artist_mbid = 'artist-mbid'
  `).run(artistMetadata.id);
  dbModule.db.prepare(`
    UPDATE AlbumEditions
    SET
      release_group_id = (
        SELECT id FROM Albums WHERE mbid = AlbumEditions.release_group_mbid
      ),
      artist_metadata_id = ?
    WHERE artist_mbid = 'artist-mbid'
  `).run(artistMetadata.id);
  dbModule.db.prepare(`
    UPDATE Tracks
    SET
      album_edition_id = (
        SELECT id FROM AlbumEditions WHERE mbid = Tracks.release_mbid
      ),
      recording_id = (
        SELECT id FROM Recordings WHERE mbid = Tracks.recording_mbid
      )
  `).run();
  const hybridGroup = dbModule.db.prepare("SELECT id FROM Albums WHERE mbid = 'rg-hybrid'")
    .get() as { id: number };
  const hybridRelease = dbModule.db.prepare("SELECT id FROM AlbumEditions WHERE mbid = 'rel-hybrid'")
    .get() as { id: number };
  const hybridTrack = dbModule.db.prepare("SELECT id, recording_id FROM Tracks WHERE mbid = 't-pompeii-hybrid'")
    .get() as { id: number; recording_id: number };
  const providerRelease = dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'release', 'album-pompeii', 'Pompeii')
    RETURNING id
  `).get() as { id: number };
  const providerTrack = dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'track', 'provider-pompeii', 'Pompeii')
    RETURNING id
  `).get() as { id: number };
  const member = dbModule.db.prepare(`
    INSERT INTO ProviderEditionMembers (
      provider_edition_item_id, member_item_id, medium_position, position
    ) VALUES (?, ?, 1, 1)
    RETURNING id
  `).get(providerRelease.id, providerTrack.id) as { id: number };
  const releaseMatch = dbModule.db.prepare(`
    INSERT INTO ProviderEditionMatches (
      provider_edition_item_id, edition_id, relation, match_state,
      decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, 'source_subset', 'accepted', 'automatic', 1, 'test', 1)
    RETURNING id
  `).get(providerRelease.id, hybridRelease.id) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ProviderTrackMatches (
      provider_track_item_id, provider_edition_member_id, provider_edition_match_id, track_id,
      recording_id, match_state, decision_source, confidence, method,
      matcher_version
    ) VALUES (?, ?, ?, ?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(providerTrack.id, member.id, releaseMatch.id, hybridTrack.id, hybridTrack.recording_id);
  dbModule.db.prepare(`
    INSERT OR IGNORE INTO MetadataProfiles (name, release_type_policy)
    VALUES ('Identity Test', '{}')
  `).run();
  dbModule.db.prepare(`
    INSERT INTO Libraries (
      name, root_path, metadata_profile_id, quality_profile_id
    )
    SELECT
      'Identity Stereo',
      ?,
      metadata_profile.id,
      quality_profile.id
    FROM MetadataProfiles metadata_profile
    JOIN quality_profiles quality_profile
      ON COALESCE(quality_profile.allowed_source_formats, '[]') NOT LIKE '%spatial%'
    WHERE metadata_profile.name = 'Identity Test'
    ORDER BY quality_profile.id
    LIMIT 1
  `).run(path.join(tempDir, "identity-stereo"));
  const library = dbModule.db.prepare("SELECT id FROM Libraries WHERE name = 'Identity Stereo'")
    .get() as { id: number };
  dbModule.db.prepare(`
    INSERT INTO LibraryAlbums (
      library_id, release_group_id, selection_mode, locked, reason, curation_version
    ) VALUES (?, ?, 'auto', 0, 'test', 1)
  `).run(library.id, hybridGroup.id);
  const libraryRelease = dbModule.db.prepare(`
    INSERT INTO LibraryEditions (
      library_id, edition_id, selection_mode, reason, curation_version
    ) VALUES (?, ?, 'auto', 'test', 1)
    RETURNING id
  `).get(library.id, hybridRelease.id) as { id: number };
  const plan = seedSelectedAcquisitionPlan(dbModule.db, { libraryEditionId: libraryRelease.id, provider: 'tidal', downloadMode: 'tracks' }) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO AcquisitionPlanSources (
      plan_id, provider_edition_match_id, role, sort_order
    ) VALUES (?, ?, 'primary', 0)
  `).run(plan.id, releaseMatch.id);

  // Without explicit job fields, typed track and release matches resolve the
  // selected canonical target.
  const fromSlot = identityModule.resolveLibraryFileIdentity({
    provider: "tidal",
    providerEntityType: "track",
    providerId: "provider-pompeii",
    mediaId: "provider-pompeii",
    albumId: "album-pompeii",
    fileType: "track",
    librarySlot: "stereo",
  });
  assert.equal(fromSlot.canonicalReleaseGroupMbid, "rg-hybrid");
  assert.equal(fromSlot.canonicalReleaseMbid, "rel-hybrid");
  assert.equal(fromSlot.canonicalTrackMbid, "t-pompeii-hybrid");
  assert.equal(getCanonicalTrackPosition(fromSlot.canonicalTrackMbid)?.trackNumber, 2);
  assert.equal(getCanonicalAlbumMetadata({
    canonicalReleaseGroupMbid: fromSlot.canonicalReleaseGroupMbid,
    canonicalReleaseMbid: fromSlot.canonicalReleaseMbid,
  })?.title, "Killing Me Softly");

  // Explicit DownloadTrack job fields (as acquisition plan emits them) are highest priority.
  const fromJob = resolveCanonicalTrackPosition({
    provider: "tidal",
    providerEntityType: "track",
    providerId: "provider-come",
    mediaId: "provider-come",
    albumId: "album-come",
    fileType: "track",
    librarySlot: "stereo",
    canonicalReleaseGroupMbid: "rg-hybrid",
    canonicalReleaseMbid: "rel-hybrid",
    canonicalTrackMbid: "t-come-hybrid",
    canonicalRecordingMbid: "rec-come",
  });
  assert.equal(fromJob?.trackNumber, 3);
  assert.equal(fromJob?.title, "Come as You Are");

  // A native catalog track MBID must not override the explicitly selected
  // release when the same recording has a target track there.
  const fromNativeTrackOnHybrid = identityModule.resolveLibraryFileIdentity({
    provider: "tidal",
    providerEntityType: "track",
    providerId: "provider-pompeii",
    mediaId: "provider-pompeii",
    albumId: "album-pompeii",
    fileType: "track",
    librarySlot: "stereo",
    canonicalReleaseGroupMbid: "rg-hybrid",
    canonicalReleaseMbid: "rel-hybrid",
    canonicalTrackMbid: "t-pompeii-native",
    canonicalRecordingMbid: "rec-pompeii",
  });
  assert.equal(fromNativeTrackOnHybrid.canonicalTrackMbid, "t-pompeii-hybrid");
  assert.equal(getCanonicalTrackPosition(fromNativeTrackOnHybrid.canonicalTrackMbid)?.trackNumber, 2);
});

test("unmonitored sibling job release remaps onto the unique monitored edition", async () => {
  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run("artist-mbid", "Bastille");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, ?)")
    .run("rg-basket", "artist-mbid", "Basket Case");
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, media_count, track_count)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("rel-basket-selected", "rg-basket", "artist-mbid", "Basket Case", 1, 1);
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, media_count, track_count)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("rel-basket-sibling", "rg-basket", "artist-mbid", "Basket Case", 1, 1);
  dbModule.db.prepare("INSERT INTO Recordings (mbid, title, artist_mbid, is_video) VALUES (?, ?, ?, 0)")
    .run("rec-basket", "Basket Case", "artist-mbid");
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, title, medium_position, position)
    VALUES (?, ?, ?, ?, 1, 1)
  `).run("t-basket-selected", "rel-basket-selected", "rec-basket", "Basket Case");
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, title, medium_position, position)
    VALUES (?, ?, ?, ?, 1, 1)
  `).run("t-basket-sibling", "rel-basket-sibling", "rec-basket", "Basket Case");
  dbModule.db.prepare(`
    UPDATE Albums SET artist_metadata_id = (SELECT id FROM ArtistMetadata WHERE mbid = 'artist-mbid')
  `).run();
  dbModule.db.prepare(`
    UPDATE AlbumEditions SET
      release_group_id = (SELECT id FROM Albums WHERE mbid = AlbumEditions.release_group_mbid),
      artist_metadata_id = (SELECT id FROM ArtistMetadata WHERE mbid = 'artist-mbid')
  `).run();
  dbModule.db.prepare(`
    UPDATE Tracks SET
      album_edition_id = (SELECT id FROM AlbumEditions WHERE mbid = Tracks.release_mbid),
      recording_id = (SELECT id FROM Recordings WHERE mbid = Tracks.recording_mbid)
  `).run();

  const group = dbModule.db.prepare("SELECT id FROM Albums WHERE mbid = 'rg-basket'")
    .get() as { id: number };
  const selectedEdition = dbModule.db.prepare("SELECT id FROM AlbumEditions WHERE mbid = 'rel-basket-selected'")
    .get() as { id: number };
  dbModule.db.prepare(`
    INSERT OR IGNORE INTO MetadataProfiles (name, release_type_policy)
    VALUES ('Identity Test', '{}')
  `).run();
  dbModule.db.prepare(`
    INSERT INTO Libraries (name, root_path, metadata_profile_id, quality_profile_id)
    SELECT 'Basket Stereo', ?, metadata_profile.id, quality_profile.id
    FROM MetadataProfiles metadata_profile
    JOIN quality_profiles quality_profile
      ON COALESCE(quality_profile.allowed_source_formats, '[]') NOT LIKE '%spatial%'
    WHERE metadata_profile.name = 'Identity Test'
    ORDER BY quality_profile.id
    LIMIT 1
  `).run(path.join(tempDir, "basket-stereo"));
  const library = dbModule.db.prepare("SELECT id FROM Libraries WHERE name = 'Basket Stereo'")
    .get() as { id: number };
  dbModule.db.prepare(`
    INSERT INTO LibraryAlbums (
      library_id, release_group_id, selection_mode, locked, reason, curation_version
    ) VALUES (?, ?, 'auto', 0, 'test', 1)
  `).run(library.id, group.id);
  dbModule.db.prepare(`
    INSERT INTO LibraryEditions (
      library_id, edition_id, selection_mode, reason, curation_version
    ) VALUES (?, ?, 'auto', 'test', 1)
  `).run(library.id, selectedEdition.id);

  const remapped = identityModule.resolveLibraryFileIdentity({
    provider: "deezer",
    providerEntityType: "track",
    providerId: "deezer-basket",
    fileType: "track",
    librarySlot: "stereo",
    canonicalReleaseGroupMbid: "rg-basket",
    canonicalReleaseMbid: "rel-basket-sibling",
    canonicalTrackMbid: "t-basket-sibling",
    canonicalRecordingMbid: "rec-basket",
  });
  assert.equal(remapped.canonicalReleaseMbid, "rel-basket-selected");
  assert.equal(remapped.canonicalTrackMbid, "t-basket-selected");

  const stored = identityModule.resolveLibraryFileIdentity({
    editionContext: "stored-file",
    fileType: "track", librarySlot: "stereo",
    canonicalReleaseGroupMbid: "rg-basket",
    canonicalReleaseMbid: "rel-basket-sibling",
    canonicalTrackMbid: "t-basket-sibling",
    canonicalRecordingMbid: "rec-basket",
  });
  assert.equal(stored.canonicalReleaseMbid, "rel-basket-sibling", "curation cannot reinterpret an existing file's edition");
  assert.equal(stored.canonicalTrackMbid, "t-basket-sibling");
  const { LibraryFilesService, createExpectedPathCache, preloadExpectedPathIdentities } = await import("./library-files.js");
  const file = {
    id: 1, artist_metadata_id: "artist-mbid", album_id: "rg-basket", media_id: "t-basket-sibling",
    file_type: "track", extension: "flac", library_slot: "stereo", library_root: path.join(tempDir, "basket-stereo"),
    file_path: path.join(tempDir, "old.flac"), relative_path: "old.flac",
    canonical_release_group_mbid: "rg-basket", canonical_release_mbid: "rel-basket-sibling",
    canonical_track_mbid: "t-basket-sibling", canonical_recording_mbid: "rec-basket",
  };
  const uncached = LibraryFilesService.computeExpectedPath(file);
  assert.ok(uncached.expectedPath?.includes("rel-basket-sibling"), JSON.stringify(uncached));
  const cache = createExpectedPathCache();
  preloadExpectedPathIdentities([file], cache);
  assert.deepEqual(LibraryFilesService.computeExpectedPath(file, cache), uncached);

  const siblingEdition = dbModule.db.prepare("SELECT id FROM AlbumEditions WHERE mbid = 'rel-basket-sibling'")
    .get() as { id: number };
  dbModule.db.prepare(`
    INSERT INTO LibraryEditions (
      library_id, edition_id, selection_mode, reason, curation_version
    ) VALUES (?, ?, 'auto', 'test', 1)
  `).run(library.id, siblingEdition.id);
  seedAcceptedProviderTrackMatch(dbModule.db, {
    provider: "deezer",
    providerEditionId: "deezer-basket-album",
    providerTrackId: "deezer-basket",
    releaseMbid: "rel-basket-selected",
    trackMbid: "t-basket-selected",
  });

  const kept = identityModule.resolveLibraryFileIdentity({
    provider: "deezer",
    providerEntityType: "track",
    providerId: "deezer-basket",
    fileType: "track",
    librarySlot: "stereo",
    canonicalReleaseGroupMbid: "rg-basket",
    canonicalReleaseMbid: "rel-basket-sibling",
    canonicalTrackMbid: "t-basket-sibling",
    canonicalRecordingMbid: "rec-basket",
  });
  assert.equal(kept.canonicalReleaseMbid, "rel-basket-sibling");
  assert.equal(kept.canonicalTrackMbid, "t-basket-sibling");
});

test("hybrid tips with providerAlbumId on secondary albums match organize scope", async () => {
  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run("artist-mbid", "Bastille");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, ?)")
    .run("rg-hybrid-tips", "artist-mbid", "Hybrid Tips");
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, media_count, track_count)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("rel-hybrid-tips", "rg-hybrid-tips", "artist-mbid", "Hybrid Tips", 1, 2);
  dbModule.db.prepare("INSERT INTO Recordings (mbid, title, artist_mbid, is_video) VALUES (?, ?, ?, ?)")
    .run("rec-primary", "Primary Tip", "artist-mbid", 0);
  dbModule.db.prepare("INSERT INTO Recordings (mbid, title, artist_mbid, is_video) VALUES (?, ?, ?, ?)")
    .run("rec-secondary", "Secondary Tip", "artist-mbid", 0);
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, title, medium_position, position)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("t-primary", "rel-hybrid-tips", "rec-primary", "Primary Tip", 1, 1);
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, title, medium_position, position)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("t-secondary", "rel-hybrid-tips", "rec-secondary", "Secondary Tip", 1, 2);

  // Each track occurs on a DIFFERENT provider album, both accepted-matched onto
  // the one canonical release — the hybrid case membership must express.
  seedAcceptedProviderTrackMatch(dbModule.db, {
    provider: "tidal", providerEditionId: "album-primary", providerTrackId: "trk-primary",
    releaseMbid: "rel-hybrid-tips", trackMbid: "t-primary",
  });
  seedAcceptedProviderTrackMatch(dbModule.db, {
    provider: "tidal", providerEditionId: "album-secondary", providerTrackId: "trk-secondary",
    releaseMbid: "rel-hybrid-tips", trackMbid: "t-secondary",
  });

  const stagedPrimary = path.join(tempDir, "hybrid-tips", "trk-primary.flac");
  const stagedSecondary = path.join(tempDir, "hybrid-tips", "trk-secondary.flac");
  const trackOffers = [
    {
      providerTrackId: "trk-primary",
      providerAlbumId: "album-primary",
      quality: "HIRES_LOSSLESS",
      canonicalTrackMbid: "t-primary",
      canonicalRecordingMbid: "rec-primary",
    },
    {
      providerTrackId: "trk-secondary",
      providerAlbumId: "album-secondary",
      quality: "HIRES_LOSSLESS",
      canonicalTrackMbid: "t-secondary",
      canonicalRecordingMbid: "rec-secondary",
    },
  ];

  // Job tip album ids must expand match scope even when the hybrid providerId
  // string only lists the primary album.
  const matches = await (organizerModule.OrganizerService as any).matchAlbumFilesToTracks(
    "album-primary",
    [stagedPrimary, stagedSecondary],
    {
      provider: "tidal",
      releaseGroupMbid: "rg-hybrid-tips",
      releaseMbid: "rel-hybrid-tips",
      artistMbid: "artist-mbid",
      slot: "stereo",
      quality: "HIRES_LOSSLESS",
    },
    trackOffers,
  );

  assert.equal(matches.get(stagedPrimary), "trk-primary");
  assert.equal(matches.get(stagedSecondary), "trk-secondary");

  const secondaryRow = (organizerModule.OrganizerService as any).resolveMatchedCanonicalAlbumTrackRow({
    provider: "tidal",
    trackId: "trk-secondary",
    releaseMbid: "rel-hybrid-tips",
    fallbackAlbumId: "album-primary",
    fallbackAlbumIds: ["album-primary", "album-secondary"],
    fallbackArtistId: "artist-mbid",
    fallbackQuality: "HIRES_LOSSLESS",
  });
  assert.equal(secondaryRow?.id, "trk-secondary");
  assert.equal(secondaryRow?.canonical_track_mbid, "t-secondary");
  assert.equal(secondaryRow?.canonical_recording_mbid, "rec-secondary");
  assert.equal(secondaryRow?.track_number, 2);
});

test("an exact plan source organizes under the job release, not a same-recording single", async () => {
  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run("artist-amy", "Amy Winehouse");

  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, ?)")
    .run("rg-btb", "artist-amy", "Back to Black");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, ?)")
    .run("rg-rehab-single", "artist-amy", "Rehab");

  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, media_count, track_count)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("rel-btb-deluxe", "rg-btb", "artist-amy", "Back to Black", 1, 2);
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, media_count, track_count)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("rel-rehab-single", "rg-rehab-single", "artist-amy", "Rehab", 1, 1);

  dbModule.db.prepare("INSERT INTO Recordings (mbid, title, artist_mbid, is_video) VALUES (?, ?, ?, ?)")
    .run("rec-rehab", "Rehab", "artist-amy", 0);
  dbModule.db.prepare("INSERT INTO Recordings (mbid, title, artist_mbid, is_video) VALUES (?, ?, ?, ?)")
    .run("rec-you-know", "You Know I'm No Good", "artist-amy", 0);

  // Deluxe BTB positions.
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, title, medium_position, position)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("t-rehab-btb", "rel-btb-deluxe", "rec-rehab", "Rehab", 1, 7);
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, title, medium_position, position)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("t-you-know-btb", "rel-btb-deluxe", "rec-you-know", "You Know I'm No Good", 1, 2);
  // Competing single position (same recording).
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, title, medium_position, position)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("t-rehab-single", "rel-rehab-single", "rec-rehab", "Rehab", 1, 1);

  const artistMetadata = dbModule.db.prepare(`
    SELECT id FROM ArtistMetadata WHERE mbid = 'artist-amy'
  `).get() as { id: number };
  const btbGroup = dbModule.db.prepare("SELECT id FROM Albums WHERE mbid = 'rg-btb'")
    .get() as { id: number };
  const singleGroup = dbModule.db.prepare("SELECT id FROM Albums WHERE mbid = 'rg-rehab-single'")
    .get() as { id: number };
  const btbRelease = dbModule.db.prepare("SELECT id FROM AlbumEditions WHERE mbid = 'rel-btb-deluxe'")
    .get() as { id: number };
  const singleRelease = dbModule.db.prepare("SELECT id FROM AlbumEditions WHERE mbid = 'rel-rehab-single'")
    .get() as { id: number };
  dbModule.db.prepare("UPDATE Albums SET artist_metadata_id = ? WHERE id IN (?, ?)")
    .run(artistMetadata.id, btbGroup.id, singleGroup.id);
  dbModule.db.prepare(`
    UPDATE AlbumEditions
    SET
      release_group_id = CASE mbid
        WHEN 'rel-btb-deluxe' THEN ?
        ELSE ?
      END,
      artist_metadata_id = ?
    WHERE id IN (?, ?)
  `).run(
    btbGroup.id,
    singleGroup.id,
    artistMetadata.id,
    btbRelease.id,
    singleRelease.id,
  );
  dbModule.db.prepare(`
    UPDATE Tracks
    SET
      album_edition_id = (
        SELECT id FROM AlbumEditions WHERE mbid = Tracks.release_mbid
      ),
      recording_id = (
        SELECT id FROM Recordings WHERE mbid = Tracks.recording_mbid
      )
    WHERE release_mbid IN ('rel-btb-deluxe', 'rel-rehab-single')
  `).run();

  dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES (?, 'release', ?, ?)
  `).run( "tidal", "77661290", "Back to Black" );
  const providerRelease = dbModule.db.prepare(`
    SELECT id
    FROM ProviderItems
    WHERE provider = 'tidal' AND entity_type = 'release' AND provider_id = '77661290'
  `).get() as { id: number };
  const releaseMatch = dbModule.db.prepare(`
    INSERT INTO ProviderEditionMatches (
      provider_edition_item_id, edition_id, relation, match_state,
      decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, 'exact', 'accepted', 'automatic', 1, 'test', 1)
    RETURNING id
  `).get(providerRelease.id, btbRelease.id) as { id: number };
  dbModule.db.prepare(`
    INSERT OR IGNORE INTO MetadataProfiles (name, release_type_policy)
    VALUES ('Organizer Test', '{}')
  `).run();
  dbModule.db.prepare(`
    INSERT INTO Libraries (
      name, root_path, metadata_profile_id, quality_profile_id
    )
    SELECT
      'Organizer Stereo',
      ?,
      metadata_profile.id,
      quality_profile.id
    FROM MetadataProfiles metadata_profile
    JOIN quality_profiles quality_profile
      ON COALESCE(quality_profile.allowed_source_formats, '[]') NOT LIKE '%spatial%'
    WHERE metadata_profile.name = 'Organizer Test'
    ORDER BY quality_profile.id
    LIMIT 1
  `).run(path.join(tempDir, "organizer-stereo"));
  const library = dbModule.db.prepare("SELECT id FROM Libraries WHERE name = 'Organizer Stereo'")
    .get() as { id: number };
  dbModule.db.prepare(`
    INSERT INTO LibraryAlbums (
      library_id, release_group_id, selection_mode, locked, reason, curation_version
    ) VALUES (?, ?, 'auto', 0, 'test', 1)
  `).run(library.id, btbGroup.id);
  const libraryRelease = dbModule.db.prepare(`
    INSERT INTO LibraryEditions (
      library_id, edition_id, selection_mode, reason, curation_version
    ) VALUES (?, ?, 'auto', 'test', 1)
    RETURNING id
  `).get(library.id, btbRelease.id) as { id: number };
  const plan = seedSelectedAcquisitionPlan(dbModule.db, { libraryEditionId: libraryRelease.id, provider: 'tidal', downloadMode: 'tracks' }) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO AcquisitionPlanSources (
      plan_id, provider_edition_match_id, role, sort_order
    ) VALUES (?, ?, 'primary', 0)
  `).run(plan.id, releaseMatch.id);

  dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES (?, 'track', ?, ?)
  `).run( "tidal", "77661291", "Rehab" );

  const context = (organizerModule.OrganizerService as any).resolveCanonicalAlbumImportContext(
    {
      type: "album",
      provider: "tidal",
      providerId: "77661290",
      releaseGroupMbid: "rg-btb",
      releaseMbid: "rel-btb-deluxe",
      slot: "stereo",
      trackOffers: [
        {
          providerTrackId: "77661291",
          providerAlbumId: "77661290",
          canonicalTrackMbid: "t-rehab-btb",
          canonicalRecordingMbid: "rec-rehab",
          quality: "HIRES_LOSSLESS",
        },
      ],
    },
    "77661290",
  );

  assert.equal(context?.releaseGroupMbid, "rg-btb");
  assert.equal(context?.releaseMbid, "rel-btb-deluxe");
  assert.notEqual(context?.releaseGroupMbid, "rg-rehab-single");

  // Job RG hint must keep identity on BTB even when albumId is the colliding tip.
  const identity = identityModule.resolveLibraryFileIdentity({
    provider: "tidal",
    providerEntityType: "track",
    providerId: "77661291",
    mediaId: "77661291",
    albumId: "77661290",
    fileType: "track",
    librarySlot: "stereo",
    canonicalReleaseGroupMbid: "rg-btb",
    canonicalReleaseMbid: "rel-btb-deluxe",
    canonicalTrackMbid: "t-rehab-btb",
    canonicalRecordingMbid: "rec-rehab",
  });
  assert.equal(identity.canonicalReleaseGroupMbid, "rg-btb");
  assert.equal(identity.canonicalReleaseMbid, "rel-btb-deluxe");
  assert.equal(identity.canonicalTrackMbid, "t-rehab-btb");

  const { getCanonicalTrackPosition } = await import("../metadata/canonical-track-position.js");
  assert.equal(getCanonicalTrackPosition("t-rehab-btb")?.trackNumber, 7);
  assert.equal(getCanonicalTrackPosition("t-rehab-single")?.trackNumber, 1);

  // Without an explicit job RG, the current plan still provides the authority.
  const contextNoJobRg = (organizerModule.OrganizerService as any).resolveCanonicalAlbumImportContext(
    {
      type: "album",
      provider: "tidal",
      providerId: "77661290",
      slot: "stereo",
    },
    "77661290",
  );
  assert.equal(contextNoJobRg?.releaseGroupMbid, "rg-btb");
  assert.equal(contextNoJobRg?.releaseMbid, "rel-btb-deluxe");
});

test("the expected track count is that of the releases of the one service", () => {
  const { db } = dbModule;
  const item = (provider: string, type: string, id: string) => (db.prepare(
    "INSERT INTO ProviderItems (provider, entity_type, provider_id, title) VALUES (?, ?, ?, ?) RETURNING id",
  ).get(provider, type, id, id) as { id: number }).id;
  const member = (release: number, track: number, position: number) => db.prepare(
    "INSERT INTO ProviderEditionMembers (provider_edition_item_id, member_item_id, medium_position, position) VALUES (?, ?, 1, ?)",
  ).run(release, track, position);
  const [first, second, elsewhere] = [item("tidal", "release", "count-1"), item("tidal", "release", "count-2"), item("deezer", "release", "count-1")];
  const shared = item("tidal", "track", "count-shared");
  member(first, shared, 1);
  member(first, item("tidal", "track", "count-own"), 2);
  member(first, item("tidal", "video", "count-video"), 3);
  member(second, shared, 1);
  member(elsewhere, item("deezer", "track", "count-other"), 1);

  assert.equal(organizerModule.countReleaseTracks("tidal", ["count-1", "count-2"]), 2);
});

test("album artist resolution uses the job release group when provider matches disagree", () => {
  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run("artist-mbid", "Bakermat");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, ?)")
    .run("rg-joy-single", "artist-mbid", "Joy single");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, ?)")
    .run("rg-joy-album", "artist-mbid", "Joy");
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, media_count, track_count)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("rel-joy-single", "rg-joy-single", "artist-mbid", "Joy single", 1, 1);
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, media_count, track_count)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("rel-joy-album", "rg-joy-album", "artist-mbid", "Joy", 1, 2);

  const disagreedAlbum = {
    artist_id: null,
    mb_release_group_id: null,
    mbid: null,
  };
  const resolved = (organizerModule.OrganizerService as any).resolveCanonicalArtistForAlbum(
    disagreedAlbum,
    "rg-joy-album",
  );
  assert.equal(resolved.artistId, "artist-mbid");
  assert.equal(resolved.artistMbId, "artist-mbid");
  assert.equal(resolved.artistName, "Bakermat");

  assert.throws(
    () => (organizerModule.OrganizerService as any).resolveCanonicalArtistForAlbum(disagreedAlbum),
    /no managed artist/,
  );
});

test("importing a downloaded video reports which library file it became", async () => {
  const { streamingProviderManager } = await import("../providers/index.js");
  const artistMbid = "11111111-1111-4111-8111-111111111111";
  const artistId = dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, foreign_artist_id, name) VALUES (?, ?, 'Bastille')")
    .run(artistMbid, artistMbid).lastInsertRowid;
  const recordingId = dbModule.db.prepare(`
    INSERT INTO Recordings (mbid, artist_metadata_id, artist_mbid, title, is_video) VALUES ('video-mbid', ?, ?, 'Pompeii', 1)
  `).run(artistId, artistMbid).lastInsertRowid;
  streamingProviderManager.registerStreamingProvider({
    id: "video-import-test", name: "Video Import Test", capabilities: {},
    getVideo: async (id: string) => ({ providerId: id, title: "Pompeii", duration: 233, artist: { providerId: "a1", name: "Bastille" } }),
  } as any);
  seedAcceptedProviderVideoMatch(dbModule.db, {
    provider: "video-import-test", providerVideoId: "v1", recordingId: Number(recordingId), title: "Pompeii",
  });
  const config = configModule.readConfig();
  Object.assign(config.path, {
    music_path: path.join(tempDir, "stereo"), spatial_path: path.join(tempDir, "spatial"), video_path: path.join(tempDir, "videos"),
  });
  Object.assign(config.metadata, { save_video_thumbnail: false, save_nfo: false });
  configModule.writeConfig(config);
  const libraryId = seedTestLibrary(dbModule.db, { name: "Videos", rootPath: path.join(tempDir, "videos") });
  const { getDownloadWorkspacePath } = await import("../download/download-routing.js");
  const workspace = getDownloadWorkspacePath("video", "v1", "video-import-test");
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "v1.mp4"), "video");

  const result = await organizerModule.OrganizerService.organizeDownload({
    type: "video", providerId: "v1", provider: "video-import-test", libraryId, downloadPath: workspace,
  } as any);

  const files = dbModule.db.prepare("SELECT id, file_path FROM TrackFiles WHERE file_type = 'video'").all() as Array<{ id: number; file_path: string }>;
  assert.equal(files.length, 1);
  assert.equal(fs.existsSync(files[0].file_path), true);
  assert.deepEqual(result.importedTrackFileIds, { v1: files[0].id });
});

function withFsSyncSpyInWriteGate<T>(
  labels: ReadonlySet<string>,
  fn: (calls: string[]) => Promise<T>,
  holdsSqliteWriteMutex: () => boolean,
  getHeldLabel: () => string | null,
): Promise<T> {
  const watched = [
    "existsSync",
    "statSync",
    "lstatSync",
    "readdirSync",
    "readFileSync",
    "unlinkSync",
    "rmSync",
    "renameSync",
    "copyFileSync",
    "mkdirSync",
    "rmdirSync",
  ] as const;
  const originals = Object.fromEntries(watched.map((name) => [name, fs[name]])) as Record<(typeof watched)[number], any>;
  const calls: string[] = [];
  for (const name of watched) {
    (fs as any)[name] = (...args: any[]) => {
      if (holdsSqliteWriteMutex()) {
        const heldLabel = getHeldLabel();
        if (heldLabel && labels.has(heldLabel)) {
          calls.push(`${heldLabel}:${name}(${String(args[0])})`);
        }
      }
      return originals[name].apply(fs, args);
    };
  }
  return fn(calls).finally(() => {
    for (const name of watched) {
      (fs as any)[name] = originals[name];
    }
  });
}

test("prepareMediaFileWrite and prepareLibraryFileUpsert pre-stat sibling tracked-asset rows and precompute expectedPaths so import:media-commit executes zero fs.*Sync calls", async () => {
  const { LibraryFilesService, readLibraryFileStat } = await import("./library-files.js");
  const { holdsSqliteWriteMutex, resetSqliteWriteMutexStatsForTests, sqliteWriteMutexDiagnostics } = await import("../../database/sqlite-write-mutex.js");

  const musicRoot = path.join(tempDir, "wave26-media-commit-music");
  fs.mkdirSync(musicRoot, { recursive: true });
  const config = configModule.readConfig();
  Object.assign(config.path, {
    music_path: musicRoot,
    spatial_path: path.join(tempDir, "wave26-media-commit-spatial"),
    video_path: path.join(tempDir, "wave26-media-commit-videos"),
  });
  configModule.writeConfig(config);
  const libraryId = seedTestLibrary(dbModule.db, { name: "Wave26 Stereo", rootPath: musicRoot });

  const artistMbid = "26262626-1111-4111-8111-111111111111";
  const rgMbid = "26262626-2222-4222-8222-222222222222";
  const releaseMbid = "26262626-3333-4333-8333-333333333333";
  const trackMbid = "26262626-4444-4444-8444-444444444444";
  const recordingMbid = "26262626-5555-4555-8555-555555555555";
  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)").run(artistMbid, "Bastille");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, ?)").run(rgMbid, artistMbid, "Bad Blood");
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, media_count, track_count)
    VALUES (?, ?, ?, ?, 1, 1)
  `).run(releaseMbid, rgMbid, artistMbid, "Bad Blood");
  dbModule.db.prepare("INSERT INTO Recordings (mbid, title, artist_mbid, is_video) VALUES (?, ?, ?, 0)")
    .run(recordingMbid, "Pompeii", artistMbid);
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, title, medium_position, position)
    VALUES (?, ?, ?, ?, 1, 1)
  `).run(trackMbid, releaseMbid, recordingMbid, "Pompeii");

  const albumDir = path.join(musicRoot, "Bastille", "Bad Blood");
  fs.mkdirSync(albumDir, { recursive: true });
  const coverPath = path.join(albumDir, "cover.jpg");
  const coverAliasPath = `${albumDir}${path.sep}.${path.sep}cover.jpg`;
  fs.writeFileSync(coverPath, "cover-bytes");

  // Seed an existing duplicate alias row with expected_path = NULL so compareTrackedAssets
  // must resolve both the alias path and its expected path.
  const dupCoverRow = dbModule.db.prepare(`
    INSERT INTO MetadataFiles (
      artist_id, canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid,
      type, file_type, library_root, library_slot, file_path, relative_path, extension, expected_path
    ) VALUES (?, ?, ?, ?, 'AlbumImage', 'cover', ?, 'stereo', ?, ?, 'jpg', NULL)
    RETURNING id
  `).get(
    artistMbid,
    artistMbid,
    rgMbid,
    releaseMbid,
    musicRoot,
    coverAliasPath,
    path.relative(musicRoot, coverPath),
  ) as { id: number };
  dbModule.db.prepare("INSERT INTO MetadataFileLibraries (metadata_file_id, library_id) VALUES (?, ?)").run(dupCoverRow.id, libraryId);

  const coverWriteParams = {
    artistId: artistMbid,
    libraryId,
    albumId: rgMbid,
    filePath: coverPath,
    libraryRoot: musicRoot,
    fileType: "cover" as const,
    expectedPath: coverPath,
    librarySlot: "stereo" as const,
    canonicalArtistMbid: artistMbid,
    canonicalReleaseGroupMbid: rgMbid,
    canonicalReleaseMbid: releaseMbid,
  };

  // (a) OrganizerService.prepareMediaFileWrite -> import:media-commit with existing duplicate row
  await withFsSyncSpyInWriteGate(
    new Set(["import:media-commit"]),
    async (syncCalls) => {
      resetSqliteWriteMutexStatsForTests();
      const prepared = await (organizerModule.OrganizerService as any).prepareMediaFileWrite(coverWriteParams);
      const fileStat = prepared?.fileStat !== undefined ? prepared.fileStat : await readLibraryFileStat(coverPath);
      const persistInput = prepared && "preResolved" in prepared
        ? { ...coverWriteParams, ...prepared }
        : { ...coverWriteParams, fileStat, preResolved: prepared };
      await dbModule.withSqliteWriteGate(() => dbModule.db.transaction(() => {
        (organizerModule.OrganizerService as any).persistLibraryFile(persistInput);
      })(), "import:media-commit");
      assert.deepEqual(syncCalls, [], `Unexpected fs.*Sync inside import:media-commit (prepareMediaFileWrite): ${syncCalls.join(", ")}`);
    },
    holdsSqliteWriteMutex,
    () => sqliteWriteMutexDiagnostics().heldByLabel,
  );

  const remainingCovers = dbModule.db.prepare("SELECT file_path FROM MetadataFiles WHERE artist_id = ? AND file_type = 'cover'")
    .all(artistMbid) as Array<{ file_path: string }>;
  assert.equal(remainingCovers.length, 1, "duplicate alias cover row must be collapsed");
  assert.equal(remainingCovers[0].file_path, coverPath);

  // (b) Sync LibraryFilesService.prepareLibraryFileUpsert -> import:media-commit with a fresh duplicate alias row
  const secondAliasPath = `${albumDir}${path.sep}.${path.sep}.${path.sep}cover.jpg`;
  const secondDupRow = dbModule.db.prepare(`
    INSERT INTO MetadataFiles (
      artist_id, canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid,
      type, file_type, library_root, library_slot, file_path, relative_path, extension, expected_path
    ) VALUES (?, ?, ?, ?, 'AlbumImage', 'cover', ?, 'stereo', ?, ?, 'jpg', NULL)
    RETURNING id
  `).get(
    artistMbid,
    artistMbid,
    rgMbid,
    releaseMbid,
    musicRoot,
    secondAliasPath,
    path.relative(musicRoot, coverPath),
  ) as { id: number };
  dbModule.db.prepare("INSERT INTO MetadataFileLibraries (metadata_file_id, library_id) VALUES (?, ?)").run(secondDupRow.id, libraryId);

  const coverStat = await readLibraryFileStat(coverPath);
  await withFsSyncSpyInWriteGate(
    new Set(["import:media-commit"]),
    async (syncCalls) => {
      const preResolved = LibraryFilesService.prepareLibraryFileUpsert({ ...coverWriteParams, removeFromUnmapped: true });
      await dbModule.withSqliteWriteGate(() => dbModule.db.transaction(() => {
        LibraryFilesService.upsertLibraryFile({
          ...coverWriteParams,
          removeFromUnmapped: true,
          fileStat: coverStat,
          preResolved,
        });
      })(), "import:media-commit");
      assert.deepEqual(syncCalls, [], `Unexpected fs.*Sync inside import:media-commit (sync prepareLibraryFileUpsert): ${syncCalls.join(", ")}`);
    },
    holdsSqliteWriteMutex,
    () => sqliteWriteMutexDiagnostics().heldByLabel,
  );
  assert.equal(
    (dbModule.db.prepare("SELECT COUNT(*) AS n FROM MetadataFiles WHERE artist_id = ? AND file_type = 'cover'").get(artistMbid) as { n: number }).n,
    1,
  );
});

test("album track upgrade releases replaced-track extras outside SQLite write gate with zero fs.*Sync inside import:media-commit and import:replaced-track-extras", async () => {
  const { streamingProviderManager } = await import("../providers/index.js");
  const { getDownloadWorkspacePath } = await import("../download/download-routing.js");
  const { RefreshAlbumService } = await import("../music/refresh-album-service.js");
  const { holdsSqliteWriteMutex, resetSqliteWriteMutexStatsForTests, sqliteWriteMutexDiagnostics } = await import("../../database/sqlite-write-mutex.js");
  const { ioPermitIsHeld } = await import("../commands/disk-admission.js");

  const musicRoot = path.join(tempDir, "wave26-replaced-extras-music");
  const spatialRoot = path.join(tempDir, "wave26-replaced-extras-spatial");
  const videoRoot = path.join(tempDir, "wave26-replaced-extras-videos");
  fs.mkdirSync(musicRoot, { recursive: true });
  fs.mkdirSync(spatialRoot, { recursive: true });
  fs.mkdirSync(videoRoot, { recursive: true });

  const config = configModule.readConfig();
  Object.assign(config.path, {
    music_path: musicRoot,
    spatial_path: spatialRoot,
    video_path: videoRoot,
  });
  Object.assign(config.metadata, {
    save_album_cover: false,
    save_artist_picture: false,
    save_video_thumbnail: false,
    save_nfo: false,
    save_lyrics: false,
    write_audio_tags_policy: "no",
    embed_replaygain: false,
  });
  Object.assign(config.quality, {
    embed_lyrics: false,
    embed_cover: false,
  });
  configModule.writeConfig(config);

  const stereoLibraryId = seedTestLibrary(dbModule.db, { name: "Wave26 Stereo Upgrade", rootPath: musicRoot });
  const spatialLibraryId = seedTestLibrary(dbModule.db, { name: "Wave26 Spatial Upgrade", rootPath: spatialRoot });

  const artistMbid = "26262626-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const rgMbid = "26262626-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const releaseMbid = "26262626-cccc-4ccc-8ccc-cccccccccccc";
  const trackMbid = "26262626-dddd-4ddd-8ddd-dddddddddddd";
  const recordingMbid = "26262626-eeee-4eee-8eee-eeeeeeeeeeee";

  const artistMetaId = Number(dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run(artistMbid, "Bakermat").lastInsertRowid);
  const albumDbId = Number(dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, ?)")
    .run(rgMbid, artistMbid, "The Ringmaster").lastInsertRowid);
  const editionDbId = Number(dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_mbid, title, media_count, track_count)
    VALUES (?, ?, ?, ?, ?, 1, 1)
  `).run(releaseMbid, albumDbId, rgMbid, artistMbid, "The Ringmaster").lastInsertRowid);
  const recordingDbId = Number(dbModule.db.prepare("INSERT INTO Recordings (mbid, title, artist_mbid, is_video) VALUES (?, ?, ?, 0)")
    .run(recordingMbid, "Baiana", artistMbid).lastInsertRowid);
  const trackDbId = Number(dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, album_edition_id, release_mbid, recording_id, recording_mbid, title, medium_position, position)
    VALUES (?, ?, ?, ?, ?, ?, 1, 1)
  `).run(trackMbid, editionDbId, releaseMbid, recordingDbId, recordingMbid, "Baiana").lastInsertRowid);

  const providerAlbumId = "wave26-alb-1";
  const providerTrackId = "wave26-trk-1";
  seedAcceptedProviderTrackMatch(dbModule.db, {
    provider: "deezer",
    providerEditionId: providerAlbumId,
    providerTrackId,
    releaseMbid,
    trackMbid,
    quality: "LOSSLESS",
  });

  // Seed an older lower-quality track file for the same canonical release track,
  // plus two linked LyricFiles: one exclusively owned by Stereo (different stem -> must be deleted)
  // and one shared with Spatial (different stem -> must release Stereo association only and survive on disk).
  const albumFolder = path.join(musicRoot, "Bakermat", "The Ringmaster");
  fs.mkdirSync(albumFolder, { recursive: true });
  const oldTrackPath = path.join(albumFolder, "01 - Baiana [OLD].mp3");
  fs.writeFileSync(oldTrackPath, "old-audio");
  const oldTrackRowId = Number((dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, library_id, release_group_id, album_edition_id, track_id, recording_id,
      canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid,
      canonical_track_mbid, canonical_recording_mbid,
      library_slot, file_path, relative_path, library_root, filename, extension, file_type, quality
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'stereo', ?, ?, ?, ?, 'mp3', 'track', 'HIGH')
    RETURNING id
  `).get(
    artistMetaId,
    stereoLibraryId,
    albumDbId,
    editionDbId,
    trackDbId,
    recordingDbId,
    artistMbid,
    rgMbid,
    releaseMbid,
    trackMbid,
    recordingMbid,
    oldTrackPath,
    path.relative(musicRoot, oldTrackPath),
    musicRoot,
    path.basename(oldTrackPath),
  ) as { id: number }).id);

  const exclusiveOldLyric = path.join(albumFolder, "01 - Baiana [OLD].lrc");
  fs.writeFileSync(exclusiveOldLyric, "[00:01.00]old exclusive");
  const exclusiveLyricId = (dbModule.db.prepare(`
    INSERT INTO LyricFiles (artist_id, track_file_id, relative_path, file_path, library_root, extension)
    VALUES (?, ?, ?, ?, ?, 'lrc')
    RETURNING id
  `).get(artistMbid, oldTrackRowId, path.relative(musicRoot, exclusiveOldLyric), exclusiveOldLyric, musicRoot) as { id: number }).id;
  dbModule.db.prepare("INSERT INTO LyricFileLibraries (lyric_file_id, library_id) VALUES (?, ?)").run(exclusiveLyricId, stereoLibraryId);

  const sharedOldLyric = path.join(albumFolder, "01 - Baiana [OLD-SHARED].txt");
  fs.writeFileSync(sharedOldLyric, "old shared");
  const sharedLyricId = (dbModule.db.prepare(`
    INSERT INTO LyricFiles (artist_id, track_file_id, relative_path, file_path, library_root, extension)
    VALUES (?, ?, ?, ?, ?, 'txt')
    RETURNING id
  `).get(artistMbid, oldTrackRowId, path.relative(musicRoot, sharedOldLyric), sharedOldLyric, musicRoot) as { id: number }).id;
  dbModule.db.prepare("INSERT INTO LyricFileLibraries (lyric_file_id, library_id) VALUES (?, ?)").run(sharedLyricId, stereoLibraryId);
  dbModule.db.prepare("INSERT INTO LyricFileLibraries (lyric_file_id, library_id) VALUES (?, ?)").run(sharedLyricId, spatialLibraryId);

  const staging = getDownloadWorkspacePath("album", providerAlbumId, "deezer");
  fs.mkdirSync(staging, { recursive: true });
  const stagedFlac = path.join(staging, `${providerTrackId}.flac`);
  const generated = spawnSync("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=0.1",
    "-c:a", "flac",
    stagedFlac,
  ], { encoding: "utf8" });
  assert.equal(generated.status, 0, generated.stderr || "ffmpeg failed to create tiny flac");

  const provider = streamingProviderManager.getStreamingProvider("deezer");
  const origGetAlbum = provider.getAlbum;
  const origGetAlbumTracks = provider.getAlbumTracks;
  const origRefreshMetadata = RefreshAlbumService.refreshMetadata;
  const origRefreshTracks = RefreshAlbumService.refreshTracks;
  RefreshAlbumService.refreshMetadata = async () => {};
  RefreshAlbumService.refreshTracks = async () => {};
  provider.getAlbum = async (id: string | number) => ({
    providerId: String(id),
    title: "The Ringmaster",
    artist: { providerId: "bakermat-1", name: "Bakermat" },
    trackCount: 1,
  });
  provider.getAlbumTracks = async () => [];

  let unlinkPermitObserved: boolean | null = null;
  let unlinkWriteGateObserved: boolean | null = null;
  const origRmSync = fs.rmSync;
  const origUnlinkSync = fs.unlinkSync;
  const recordOldLyricDelete = (target: unknown) => {
    if (path.resolve(String(target)) === path.resolve(exclusiveOldLyric)) {
      unlinkPermitObserved = ioPermitIsHeld();
      unlinkWriteGateObserved = holdsSqliteWriteMutex();
    }
  };
  (fs as any).rmSync = (...args: any[]) => {
    recordOldLyricDelete(args[0]);
    return origRmSync.apply(fs, args as [fs.PathLike, fs.RmOptions?]);
  };
  (fs as any).unlinkSync = (...args: any[]) => {
    recordOldLyricDelete(args[0]);
    return origUnlinkSync.apply(fs, args as [fs.PathLike]);
  };

  try {
    await withFsSyncSpyInWriteGate(
      new Set(["import:media-commit", "import:replaced-track-extras"]),
      async (syncCalls) => {
        resetSqliteWriteMutexStatsForTests();
        await organizerModule.OrganizerService.organizeDownload({
          type: "album",
          provider: "deezer",
          providerId: providerAlbumId,
          libraryId: stereoLibraryId,
          slot: "stereo",
          downloadPath: staging,
          releaseGroupMbid: rgMbid,
          releaseMbid,
        });

        assert.deepEqual(
          syncCalls,
          [],
          `Unexpected fs.*Sync inside import write gates: ${syncCalls.join(", ")}`,
        );

        const diag = Object.fromEntries(sqliteWriteMutexDiagnostics().byLabel.map((entry) => [entry.label, entry.grants]));
        assert.ok((diag["import:media-commit"] ?? 0) >= 1, `expected import:media-commit grant, got ${JSON.stringify(diag)}`);
        assert.equal(diag["import:replaced-track-extras"], 1, `expected 1 import:replaced-track-extras grant, got ${JSON.stringify(diag)}`);
      },
      holdsSqliteWriteMutex,
      () => sqliteWriteMutexDiagnostics().heldByLabel,
    );

    assert.equal(fs.existsSync(exclusiveOldLyric), false, "exclusive replaced-track lyric must be removed from disk");
    assert.equal(
      dbModule.db.prepare("SELECT id FROM LyricFiles WHERE id = ?").get(exclusiveLyricId),
      undefined,
      "exclusive replaced-track lyric row must be deleted",
    );
    assert.equal(fs.existsSync(sharedOldLyric), true, "shared lyric owned by Spatial must stay on disk");
    assert.deepEqual(
      (dbModule.db.prepare("SELECT library_id FROM LyricFileLibraries WHERE lyric_file_id = ? ORDER BY library_id").all(sharedLyricId) as Array<{ library_id: number }>).map((r) => r.library_id),
      [spatialLibraryId],
      "shared lyric must retain Spatial association after Stereo release",
    );
    assert.equal(unlinkPermitObserved, true, "physical removal of replaced-track extra must hold HDD I/O permit");
    assert.equal(unlinkWriteGateObserved, false, "physical removal of replaced-track extra must run outside SQLite write gate");
  } finally {
    fs.rmSync = origRmSync;
    fs.unlinkSync = origUnlinkSync;
    provider.getAlbum = origGetAlbum;
    provider.getAlbumTracks = origGetAlbumTracks;
    RefreshAlbumService.refreshMetadata = origRefreshMetadata;
    RefreshAlbumService.refreshTracks = origRefreshTracks;
    fs.rmSync(staging, { recursive: true, force: true });
  }
});
