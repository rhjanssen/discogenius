import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { seedSelectedAcquisitionPlan } from "../../test-support/acquisition-plan-fixture.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-album-query-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let albumQueryModule: typeof import("./album-query-service.js");

before(async () => {
  dbModule = await import("../../database.js");
  dbModule.initDatabase();
  albumQueryModule = await import("./album-query-service.js");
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
  db.prepare("DELETE FROM ProviderEditionMatches").run();
  db.prepare("DELETE FROM ProviderItems").run();
  db.prepare("DELETE FROM ArtistReleaseGroupCuration").run();
  db.prepare("DELETE FROM Tracks").run();
  db.prepare("DELETE FROM Recordings").run();
  db.prepare("DELETE FROM AlbumEditions").run();
  db.prepare("DELETE FROM LibraryArtists").run();
  db.prepare("DELETE FROM Albums").run();
  db.prepare("DELETE FROM ArtistMetadata").run();
});

after(() => {
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function seedAlbum(options: {
  mbid: string;
  title: string;
  stereoProvider: string;
  stereoQuality: string;
  spatialProvider: string;
  spatialQuality: string;
}): void {
  const { db } = dbModule;
  const artistMbid = "artist-mbid";
  db.prepare(`
    INSERT OR IGNORE INTO ArtistMetadata (mbid, name)
    VALUES (?, 'Filter Artist')
  `).run(artistMbid);

  const album = db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type, first_release_date)
    VALUES (?, ?, ?, 'Album', '2026-01-01')
    RETURNING id
  `).get(options.mbid, artistMbid, options.title) as { id: number };

  db.prepare(`
    INSERT INTO ArtistReleaseGroupCuration (
      source_artist_mbid, release_group_id, release_group_mbid, included
    ) VALUES (?, ?, ?, 1)
  `).run(artistMbid, album.id, options.mbid);

  const release = db.prepare(`
    INSERT INTO AlbumEditions (
      mbid, release_group_id, release_group_mbid, artist_mbid, title, track_count
    ) VALUES (?, ?, ?, ?, ?, 1)
    RETURNING id
  `).get(
    `${options.mbid}-release`,
    album.id,
    options.mbid,
    artistMbid,
    options.title,
  ) as { id: number };
  const recording = db.prepare(`
    INSERT INTO Recordings (
      mbid, artist_mbid, title, is_video, metadata_status
    ) VALUES (?, ?, ?, 0, 'canonical')
    RETURNING id
  `).get(`${options.mbid}-recording`, artistMbid, `${options.title} Track`) as { id: number };
  const track = db.prepare(`
    INSERT INTO Tracks (
      mbid, album_edition_id, release_mbid, recording_id, recording_mbid,
      medium_position, position, title
    ) VALUES (?, ?, ?, ?, ?, 1, 1, ?)
    RETURNING id
  `).get(
    `${options.mbid}-track`,
    release.id,
    `${options.mbid}-release`,
    recording.id,
    `${options.mbid}-recording`,
    `${options.title} Track`,
  ) as { id: number };

  const insertOffer = db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, provider_url
    ) VALUES (?, 'release', ?, ?)
    RETURNING id
  `);
  const stereoOffer = insertOffer.get(
    options.stereoProvider,
    `${options.mbid}-stereo`,
    `https://example.test/${options.stereoProvider}/albums/${options.mbid}-stereo`,
  ) as { id: number };
  const spatialOffer = insertOffer.get(
    options.spatialProvider,
    `${options.mbid}-spatial`,
    `https://example.test/${options.spatialProvider}/albums/${options.mbid}-spatial`,
  ) as { id: number };

  const insertMatch = db.prepare(`
    INSERT INTO ProviderEditionMatches (
      provider_edition_item_id, edition_id, relation, match_state,
      decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, 'exact', 'accepted', 'automatic', 1, 'test', 1)
    RETURNING id
  `);
  const stereoMatch = insertMatch.get(stereoOffer.id, release.id) as { id: number };
  const spatialMatch = insertMatch.get(spatialOffer.id, release.id) as { id: number };
  const insertTrackOffer = db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES (?, 'track', ?, ?)
    RETURNING id
  `);
  const insertMember = db.prepare(`
    INSERT INTO ProviderEditionMembers (
      provider_edition_item_id, member_item_id, medium_position, position
    ) VALUES (?, ?, 1, 1)
    RETURNING id
  `);
  const insertTrackMatch = db.prepare(`
    INSERT INTO ProviderTrackMatches (
      provider_track_item_id, provider_edition_member_id,
      provider_edition_match_id, track_id, recording_id, match_state,
      decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, ?, ?, ?, 'accepted', 'automatic', 1, 'test', 1)
    RETURNING id
  `);
  const insertVariant = db.prepare(`
    INSERT INTO ProviderItemAudioVariants (
      provider_item_id, variant_key, quality_class,
      provider_quality_label, spatial_format, availability
    ) VALUES (?, ?, ?, ?, ?, 'available')
    RETURNING id
  `);
  const createTrackSource = (
    provider: string,
    providerReleaseItemId: number,
    providerEditionMatchId: number,
    quality: string,
    suffix: string,
  ) => {
    const providerTrack = insertTrackOffer.get(
      provider,
      `${options.mbid}-${suffix}-track`,
      `${options.title} Track`,
    ) as { id: number };
    const member = insertMember.get(providerReleaseItemId, providerTrack.id) as { id: number };
    const trackMatch = insertTrackMatch.get(
      providerTrack.id,
      member.id,
      providerEditionMatchId,
      track.id,
      recording.id,
    ) as { id: number };
    const qualityClass = /ATMOS|SPATIAL|360/i.test(quality)
      ? "spatial"
      : /HIRES|HI_RES|MQA|MASTER/i.test(quality)
        ? "hires-lossless"
        : /LOSSLESS|FLAC|ALAC/i.test(quality)
          ? "lossless"
          : "lossy";
    const spatialFormat = /ATMOS/i.test(quality)
      ? "atmos"
      : /360/i.test(quality)
        ? "360ra"
        : null;
    const variant = insertVariant.get(
      providerTrack.id,
      suffix,
      qualityClass,
      quality,
      spatialFormat,
    ) as { id: number };
    return { trackMatchId: trackMatch.id, variantId: variant.id };
  };
  const stereoTrackSource = createTrackSource(
    options.stereoProvider,
    stereoOffer.id,
    stereoMatch.id,
    options.stereoQuality,
    "stereo",
  );
  const spatialTrackSource = createTrackSource(
    options.spatialProvider,
    spatialOffer.id,
    spatialMatch.id,
    options.spatialQuality,
    "spatial",
  );

  db.prepare(`
    INSERT OR IGNORE INTO MetadataProfiles (name, release_type_policy)
    VALUES ('Album Query Test', '{}')
  `).run();
  db.prepare(`
    INSERT OR IGNORE INTO quality_profiles (
      name, upgrade_allowed, cutoff, items, allowed_source_formats,
      preference_order, continue_upgrades, fallback_policy,
      output_format, transcode_policy
    ) VALUES (
      'Album Query Spatial', 0, 'DOLBY_ATMOS', '["DOLBY_ATMOS"]',
      '["spatial"]', '["spatial"]', 0, 'best_allowed',
      '{"codec":"preserve"}', 'preserve'
    )
  `).run();
  const metadataProfile = db.prepare(`
    SELECT id FROM MetadataProfiles WHERE name = 'Album Query Test'
  `).get() as { id: number };
  const nonspatialQualityProfile = db.prepare(`
    SELECT id
    FROM quality_profiles
    WHERE NOT EXISTS (
      SELECT 1
      FROM json_each(COALESCE(quality_profiles.allowed_source_formats, '[]')) allowed
      WHERE allowed.value = 'spatial'
    )
    ORDER BY id
    LIMIT 1
  `).get() as { id: number };
  const spatialQualityProfile = db.prepare(`
    SELECT id FROM quality_profiles WHERE name = 'Album Query Spatial'
  `).get() as { id: number };
  const insertLibrary = db.prepare(`
    INSERT OR IGNORE INTO Libraries (
      name, root_path, metadata_profile_id, quality_profile_id, enabled
    ) VALUES (?, ?, ?, ?, 1)
  `);
  insertLibrary.run(
    "Album Query Nonspatial",
    path.join(tempDir, "libraries", "nonspatial"),
    metadataProfile.id,
    nonspatialQualityProfile.id,
  );
  insertLibrary.run(
    "Album Query Spatial",
    path.join(tempDir, "libraries", "spatial"),
    metadataProfile.id,
    spatialQualityProfile.id,
  );

  const libraries = db.prepare(`
    SELECT id, name
    FROM Libraries
    WHERE name IN ('Album Query Nonspatial', 'Album Query Spatial')
  `).all() as Array<{ id: number; name: string }>;
  for (const library of libraries) {
    db.prepare(`
      INSERT INTO LibraryAlbums (
      library_id, release_group_id, selection_mode, locked, curation_version
    ) VALUES (?, ?, 'auto', 0, 1)
    `).run(library.id, album.id);
    const libraryRelease = db.prepare(`
      INSERT INTO LibraryEditions (
        library_id, edition_id, selection_mode, curation_version
      ) VALUES (?, ?, 'auto', 1)
      RETURNING id
    `).get(library.id, release.id) as { id: number };
    const spatial = library.name === "Album Query Spatial";
    const plan = seedSelectedAcquisitionPlan(db, { libraryEditionId: libraryRelease.id, provider: spatial ? options.spatialProvider : options.stereoProvider }) as { id: number };
    const source = db.prepare(`
      INSERT INTO AcquisitionPlanSources (
        plan_id, provider_edition_match_id, role, sort_order
      ) VALUES (?, ?, 'primary', 0)
      RETURNING id
    `).get(plan.id, spatial ? spatialMatch.id : stereoMatch.id) as { id: number };
    const trackSource = spatial ? spatialTrackSource : stereoTrackSource;
    // Snapshots store the ladder class (spatial/lossless); display tags like
    // DOLBY_ATMOS come from the variant's spatial_format at query time.
    const quality = spatial ? "spatial" : options.stereoQuality;
    db.prepare(`
      INSERT INTO AcquisitionPlanTracks (
        plan_id, track_id, source_id, provider_track_match_id,
        provider_audio_variant_id, source_quality_snapshot
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      plan.id,
      track.id,
      source.id,
      trackSource.trackMatchId,
      trackSource.variantId,
      JSON.stringify({ quality }),
    );
  }
}

test("spatial album quality surfaces DOLBY_ATMOS from variant spatial_format", async () => {
  const configModule = await import("../config/config.js");
  const config = configModule.readConfig();
  config.filtering.include_spatial = true;
  configModule.writeConfig(config);
  dbModule.db.prepare(`UPDATE Libraries SET enabled = 1 WHERE name = 'Album Query Spatial'`).run();

  seedAlbum({
    mbid: "atmos-badge-album",
    title: "Atmos Badge",
    stereoProvider: "tidal",
    stereoQuality: "HIRES_LOSSLESS",
    spatialProvider: "apple-music",
    spatialQuality: "DOLBY_ATMOS",
  });

  const result = albumQueryModule.AlbumQueryService.listAlbums({
    limit: 20,
    offset: 0,
  });
  const album = result.items.find((item) => item.id === "atmos-badge-album");
  assert.ok(album);
  assert.equal(album?.spatial_quality, "DOLBY_ATMOS");
  assert.equal(album?.spatial_provider, "apple-music");
});

test("album list carries selected provider permalinks through the indexed detail path", async () => {
  seedAlbum({
    mbid: "linked-album",
    title: "Linked Album",
    stereoProvider: "soundcloud",
    stereoQuality: "SOUNDCLOUD_LOSSY",
    spatialProvider: "apple-music",
    spatialQuality: "DOLBY_ATMOS",
  });

  const result = albumQueryModule.AlbumQueryService.listAlbums({
    limit: 20,
    offset: 0,
  });

  assert.equal(
    result.items[0]?.stereo_provider_url,
    "https://example.test/soundcloud/albums/linked-album-stereo",
  );
});

test("album list stays populated when ArtistReleaseGroupCuration is empty", () => {
  seedAlbum({
    mbid: "no-curation-album",
    title: "No Curation",
    stereoProvider: "tidal",
    stereoQuality: "HIRES_LOSSLESS",
    spatialProvider: "apple-music",
    spatialQuality: "DOLBY_ATMOS",
  });
  dbModule.db.prepare("DELETE FROM ArtistReleaseGroupCuration").run();

  const result = albumQueryModule.AlbumQueryService.listAlbums({
    limit: 20,
    offset: 0,
  });

  assert.equal(result.total, 1);
  assert.equal(result.items[0]?.id, "no-curation-album");
});

test("provider and quality filters must be satisfied by the same selected library", () => {
  seedAlbum({
    mbid: "cross-slot-album",
    title: "Cross Slot",
    stereoProvider: "tidal",
    stereoQuality: "HIRES_LOSSLESS",
    spatialProvider: "apple-music",
    spatialQuality: "DOLBY_ATMOS",
  });
  seedAlbum({
    mbid: "same-slot-album",
    title: "Same Slot",
    stereoProvider: "apple-music",
    stereoQuality: "HIRES_LOSSLESS",
    spatialProvider: "tidal",
    spatialQuality: "DOLBY_ATMOS",
  });

  const result = albumQueryModule.AlbumQueryService.listAlbums({
    limit: 20,
    offset: 0,
    provider: "apple-music",
    qualityTier: "MAX",
  });

  assert.equal(result.total, 1);
  assert.deepEqual(result.items.map((album) => album.id), ["same-slot-album"]);
});

test("album list pages from catalog so unmonitored albums of stored artists are visible", () => {
  seedAlbum({
    mbid: "monitored-visible",
    title: "Monitored Visible",
    stereoProvider: "tidal",
    stereoQuality: "HIRES_LOSSLESS",
    spatialProvider: "apple-music",
    spatialQuality: "DOLBY_ATMOS",
  });
  const { db } = dbModule;
  db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type, first_release_date)
    VALUES ('unmonitored-visible', 'artist-mbid', 'Unmonitored Visible', 'Album', '2020-01-01')
  `).run();

  const monitored = albumQueryModule.AlbumQueryService.listAlbums({
    limit: 20,
    offset: 0,
    monitored: true,
  });
  assert.equal(monitored.items.some((album) => album.id === "monitored-visible"), true);
  assert.equal(monitored.items.some((album) => album.id === "unmonitored-visible"), false);

  const unmonitored = albumQueryModule.AlbumQueryService.listAlbums({
    limit: 20,
    offset: 0,
    monitored: false,
  });
  assert.equal(unmonitored.items.some((album) => album.id === "unmonitored-visible"), true);
  assert.equal(unmonitored.items.some((album) => album.id === "monitored-visible"), false);
  assert.equal(unmonitored.items.find((album) => album.id === "unmonitored-visible")?.is_monitored, false);

  const all = albumQueryModule.AlbumQueryService.listAlbums({
    limit: 20,
    offset: 0,
  });
  assert.equal(all.items.some((album) => album.id === "monitored-visible"), true);
  assert.equal(all.items.some((album) => album.id === "unmonitored-visible"), true);
});


test("album substring search preserves title, artist, punctuation, short terms and pagination", () => {
  const { db } = dbModule;
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('bastille', 'Bastille'), ('bakermat', 'Bakermat')").run();
  const insert = db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, ?)");
  insert.run('bad-blood', 'bastille', 'Bad Blood');
  insert.run('blood-live', 'bastille', 'Bad Blood (Live)');
  insert.run('plus', 'bakermat', '+');
  insert.run('apostrophe', 'bakermat', "Don't Stop");
  for (const search of ['lood', 'BLOOD', 'astill', '+', "Don't", 'B', '%Blood%', 'missing-result']) {
    const expected = db.prepare(`SELECT album.mbid FROM Albums album
      JOIN ArtistMetadata artist ON artist.mbid = album.artist_mbid
      WHERE album.title LIKE ? OR artist.name LIKE ? ORDER BY album.mbid`)
      .all(`%${search}%`, `%${search}%`) as Array<{ mbid: string }>;
    const actual = albumQueryModule.AlbumQueryService.listAlbums({ search, limit: 20, offset: 0 });
    assert.deepEqual(actual.items.map(album => album.id).sort(), expected.map(album => album.mbid), search);
    assert.equal(actual.total, expected.length, search);
  }
  const page = albumQueryModule.AlbumQueryService.listAlbums({ search: 'lood', limit: 1, offset: 1 });
  assert.equal(page.items.length, 1);
  assert.equal(page.total, 2);
  assert.equal(page.hasMore, false);
  db.prepare("UPDATE Albums SET title = 'Changed' WHERE mbid = 'bad-blood'").run();
  assert.equal(albumQueryModule.AlbumQueryService.listAlbums({ search: 'lood', limit: 20, offset: 0 }).total, 1);
  db.prepare("DELETE FROM Albums WHERE mbid = 'blood-live'").run();
  assert.equal(albumQueryModule.AlbumQueryService.listAlbums({ search: 'lood', limit: 20, offset: 0 }).total, 0);
});

test("the downloaded filter wants a file for every track in every audio library", () => {
  const { db } = dbModule;
  const seed = (mbid: string) => seedAlbum({
    mbid, title: mbid, stereoProvider: "tidal", stereoQuality: "LOSSLESS", spatialProvider: "tidal", spatialQuality: "DOLBY_ATMOS",
  });
  seed("complete");
  seed("one-library");
  seed("no-files");
  const addFiles = db.prepare(`
    INSERT INTO TrackFiles (file_path, relative_path, library_root, filename, extension, file_type, file_class, library_id, album_edition_id, track_id)
    SELECT library.name || '/' || edition.release_group_mbid, 'x', 'music', 'x.flac', 'flac', 'track', 'audio', library.id, edition.id, track.id
    FROM LibraryEditions monitored
    JOIN Libraries library ON library.id = monitored.library_id
    JOIN AlbumEditions edition ON edition.id = monitored.edition_id
    JOIN Tracks track ON track.album_edition_id = edition.id
    WHERE edition.release_group_mbid = ? AND library.name LIKE ?
  `);
  assert.equal(addFiles.run("complete", "%").changes, 2);
  assert.equal(addFiles.run("one-library", "%Nonspatial").changes, 1);

  const list = (input: { downloaded: boolean; monitored?: boolean; libraryFilter?: "stereo" | "spatial" }) =>
    albumQueryModule.AlbumQueryService.listAlbums({ limit: 10, offset: 0, ...input }).items.map((album) => album.id).sort();
  for (const monitored of [true, undefined]) {
    assert.deepEqual(list({ monitored, downloaded: true }), ["complete"]);
    assert.deepEqual(list({ monitored, downloaded: false }), ["no-files", "one-library"]);
    assert.deepEqual(list({ monitored, downloaded: true, libraryFilter: "stereo" }), ["complete", "one-library"]);
  }
});
