import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { after, before, test } from "node:test";
import * as jpeg from "jpeg-js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-audio-tag-canonical-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let configModule: typeof import("../config/config.js");
let audioTagServiceModule: typeof import("./audio-tag-service.js");
let compareEmbeddedAudioCover: typeof import("./audioUtils.js").compareEmbeddedAudioCover;
let prepareEmbeddedAudioCover: typeof import("./audioUtils.js").prepareEmbeddedAudioCover;

before(async () => {
  dbModule = await import("../../database.js");
  dbModule.initDatabase();
  configModule = await import("../config/config.js");
  audioTagServiceModule = await import("./audio-tag-service.js");
  ({ compareEmbeddedAudioCover, prepareEmbeddedAudioCover } = await import("./audioUtils.js"));
});

after(() => {
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("audio tag context derives canonical MusicBrainz tags without provider catalog rows", () => {
  const audioPath = path.join(tempDir, "library", "Artist One", "Canonical Album", "01 - Canonical Song.flac");
  fs.mkdirSync(path.dirname(audioPath), { recursive: true });
  fs.writeFileSync(audioPath, "not-a-real-audio-file");

  dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)`).run("artist-mbid-1", "Artist One");
  dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)`).run("album-artist-mbid-1", "Album Artist One");


dbModule.db.prepare(`
    INSERT INTO Albums (foreign_album_id, mbid, artist_mbid, title, primary_type, secondary_types, first_release_date, review_text, genres)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    "release-group-mbid-1",
    "release-group-mbid-1",
    "artist-mbid-1",
    "Canonical Album",
    "Album",
    "[\"Compilation\"]",
    "2024-03-01",
    '[wimpLink artistId="1"]Canonical[/wimpLink] review<br/>text',
    JSON.stringify(["Indie Rock", "Alternative"]),
  );

  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (foreign_release_id, mbid, release_group_mbid, artist_mbid, title, status, country, date, barcode, copyright, media_count, track_count, label)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run("release-mbid-1", "release-mbid-1", "release-group-mbid-1", "artist-mbid-1", "Canonical Album", "Official", "[\"[Worldwide]\"]", "2024-03-01", null, "(P) 2024 Canonical Release", 1, 1, JSON.stringify(["Canonical Label"]));

  dbModule.db.prepare(`
    INSERT INTO AlbumArtists (release_group_mbid, artist_mbid, ord, credited_name, is_primary)
    VALUES (?, ?, ?, ?, ?)
  `).run("release-group-mbid-1", "album-artist-mbid-1", 0, "Album Artist One", 1);

  const releaseGroupId = (dbModule.db.prepare("SELECT id FROM Albums WHERE mbid = ?")
    .get("release-group-mbid-1") as { id: number }).id;
  const albumArtistId = (dbModule.db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = ?")
    .get("album-artist-mbid-1") as { id: number }).id;
  dbModule.db.prepare(`
    INSERT INTO ReleaseGroupArtistCredits (release_group_id, artist_id, ordinal, credited_name, join_phrase)
    VALUES (?, ?, ?, ?, ?)
  `).run(releaseGroupId, albumArtistId, 0, "Album Artist One", "");

  dbModule.db.prepare(`
    INSERT INTO Recordings (foreign_recording_id, mbid, artist_mbid, title, artist_credit, length_ms, copyright, credits)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    "recording-mbid-1",
    "recording-mbid-1",
    "artist-mbid-1",
    "Canonical Song",
    "Artist One",
    181000,
    "(P) 2024 Canonical Recording",
    JSON.stringify({
      "artist-credit": [
        { name: "Artist One", artist: { id: "artist-mbid-1", name: "Artist One" } },
        { name: "Guest One", artist: { id: "guest-mbid-1", name: "Guest One" } },
      ],
    }),
  );

  dbModule.db.prepare(`
    INSERT INTO Tracks (foreign_track_id, mbid, release_mbid, recording_mbid, medium_position, position, number, title, length_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run("track-mbid-1", "track-mbid-1", "release-mbid-1", "recording-mbid-1", 1, 1, "1", "Canonical Song", 181000);

  const providerRelease = dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title, upc, release_date
    ) VALUES (?, ?, ?, ?, ?, ?)
    RETURNING id
  `).get(
    "tidal",
    "release",
    "provider-album-1",
    "Soundtrack Album From Wrong Provider",
    "987654321000",
    "2024-03-01",
  ) as { id: number };

  const providerTrack = dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title, explicit, isrc, duration_ms, replay_gain, peak
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING id
  `).get(
    "tidal",
    "track",
    "provider-track-1",
    "Canonical Song",
    1,
    "TESTISRC1234",
    181,
    -7.31,
    0.967717,
  ) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ProviderEditionMembers (
      provider_edition_item_id, member_item_id, medium_position, position
    ) VALUES (?, ?, 1, 1)
  `).run(providerRelease.id, providerTrack.id);
  dbModule.db.prepare(`
    INSERT INTO ProviderEditionMatches (
      provider_edition_item_id, edition_id, relation, match_state,
      decision_source, confidence, method, matcher_version
    )
    SELECT ?, id, 'exact', 'accepted', 'automatic', 1, 'test', 1
    FROM AlbumEditions
    WHERE mbid = 'release-mbid-1'
  `).run(providerRelease.id);

  const inserted = dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id,
      canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid,
      canonical_track_mbid, canonical_recording_mbid,
      provider_item_id,
      provider, provider_entity_type, provider_id, library_slot,
      file_path, relative_path, library_root, filename, extension,
      file_type, quality
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'tidal', 'track', 'provider-track-1', 'stereo', ?, ?, ?, ?, ?, 'track', ?)
  `).run(
    (dbModule.db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = 'artist-mbid-1'").get() as { id: number }).id,
    "artist-mbid-1",
    "release-group-mbid-1",
    "release-mbid-1",
    "track-mbid-1",
    "recording-mbid-1",
    providerTrack.id,
    audioPath,
    path.relative(tempDir, audioPath),
    tempDir,
    path.basename(audioPath),
    "flac",
    "LOSSLESS",
  );

  const tags = audioTagServiceModule.AudioTagService.buildDesiredTagsForTrackFileIdsForTest(
    [Number(inserted.lastInsertRowid)],
    { write_tidal_url: true, embed_album_review: true, embed_replaygain: true },
  );
  const byKey = new Map(tags.map((tag) => [tag.key, tag.targetValue]));

  assert.equal(byKey.get("title"), "Canonical Song");
  assert.equal(byKey.get("artist"), "Artist One, Guest One");
  assert.equal(byKey.get("album_artist"), "Album Artist One");
  assert.equal(byKey.get("album"), "Canonical Album");
  // Provider album title must not leak into tags when canonical release is set
  // (hybrid downloads can source audio from a differently named provider album).
  assert.notEqual(byKey.get("album"), "Soundtrack Album From Wrong Provider");
  assert.equal(byKey.get("track"), "1/1");
  assert.equal(byKey.get("disc"), "1/1");
  assert.equal(byKey.get("date"), "2024-03-01");
  assert.equal(byKey.get("genre"), "Indie Rock; Alternative");
  assert.equal(byKey.get("label"), "Canonical Label");
  assert.equal(byKey.get("barcode"), undefined, "provider UPC must not leak into tags when canonical barcode is missing");
  assert.equal(byKey.get("isrc"), undefined, "provider ISRC must not leak into tags when canonical ISRCs are missing");
  assert.equal(byKey.get("copyright"), "(P) 2024 Canonical Recording");
  assert.equal(byKey.get("comment"), "Canonical review\ntext");
  assert.equal(byKey.get("provider_url"), undefined);
  assert.equal(byKey.has("album_artist_mbids"), false);
  assert.equal(byKey.get("musicbrainz_recordingid"), "recording-mbid-1");
  assert.equal(byKey.get("musicbrainz_albumid"), "release-mbid-1");
  assert.equal(byKey.get("musicbrainz_releasegroupid"), "release-group-mbid-1");
  assert.equal(byKey.get("musicbrainz_releasetrackid"), "track-mbid-1");
  assert.equal(byKey.get("release_status"), "official");
  assert.equal(byKey.get("release_type"), "album;compilation");
  assert.equal(byKey.get("itunesadvisory"), undefined);
  const advisory = (explicit: number) => {
    dbModule.db.prepare("UPDATE TrackFiles SET extension = 'm4a' WHERE id = ?").run(inserted.lastInsertRowid);
    dbModule.db.prepare("UPDATE ProviderItems SET explicit = ? WHERE id = ?").run(explicit, providerTrack.id);
    return audioTagServiceModule.AudioTagService.buildDesiredTagsForTrackFileIdsForTest([Number(inserted.lastInsertRowid)], {})
      .find((tag) => tag.key === "itunesadvisory")?.targetValue;
  };
  assert.equal(advisory(1), "1");
  assert.equal(advisory(0), "0", "2 would label an ordinary track as a censored version");
  dbModule.db.prepare("UPDATE TrackFiles SET extension = 'flac' WHERE id = ?").run(inserted.lastInsertRowid);
  assert.equal(byKey.get("replaygain_track_gain"), "-7.31 dB");
  assert.equal(byKey.get("replaygain_track_peak"), "0.967717");

  assert.equal(dbModule.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ProviderAlbums'").get(), undefined);
  assert.equal(dbModule.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ProviderMedia'").get(), undefined);
});

test("tag supplements use the file edition and omit ambiguous provider edition context", () => {
  const file = dbModule.db.prepare("SELECT id FROM TrackFiles WHERE provider_id = 'provider-track-1'").get() as { id: number };
  const track = dbModule.db.prepare("SELECT id FROM ProviderItems WHERE provider = 'tidal' AND entity_type = 'track' AND provider_id = 'provider-track-1'").get() as { id: number };
  const edition = dbModule.db.prepare(`INSERT INTO ProviderItems (provider, entity_type, provider_id, title, upc)
    VALUES ('tidal', 'release', 'other-edition', 'Other edition', '111111111111') RETURNING id`).get() as { id: number };
  dbModule.db.prepare(`INSERT INTO ProviderEditionMembers (provider_edition_item_id, member_item_id, medium_position, position)
    VALUES (?, ?, 1, 1)`).run(edition.id, track.id);
  const barcode = () => audioTagServiceModule.AudioTagService.buildDesiredTagsForTrackFileIdsForTest([file.id])
    .find(tag => tag.key === "barcode")?.targetValue;
  const copyright = () => audioTagServiceModule.AudioTagService.buildDesiredTagsForTrackFileIdsForTest([file.id])
    .find(tag => tag.key === "copyright")?.targetValue;
  try {
    dbModule.db.prepare("UPDATE Recordings SET copyright = NULL WHERE mbid = 'recording-mbid-1'").run();
    dbModule.db.prepare("UPDATE ProviderItems SET copyright = '(P) 2024 Provider Supplement' WHERE id = ?").run(track.id);
    assert.equal(copyright(), "(P) 2024 Provider Supplement", "provider copyright remains an allowed supplement");
    assert.equal(barcode(), undefined, "provider UPC must not leak into barcode tags");
    dbModule.db.prepare(`INSERT INTO ProviderEditionMatches
      (provider_edition_item_id, edition_id, relation, match_state, decision_source, confidence, method, matcher_version)
      SELECT ?, id, 'exact', 'accepted', 'automatic', 1, 'test', 1 FROM AlbumEditions WHERE mbid = 'release-mbid-1'`)
      .run(edition.id);
    assert.equal(barcode(), undefined, "two plausible provider editions cannot supply an arbitrary barcode");
    assert.equal(copyright(), "(P) 2024 Provider Supplement");
  } finally {
    dbModule.db.prepare("UPDATE Recordings SET copyright = '(P) 2024 Canonical Recording' WHERE mbid = 'recording-mbid-1'").run();
    dbModule.db.prepare("UPDATE ProviderItems SET copyright = NULL WHERE id = ?").run(track.id);
    dbModule.db.prepare("DELETE FROM ProviderItems WHERE id = ?").run(edition.id);
  }
});

test("solo canonical TrackArtistCredits beats stale Recordings.credits JSON without leaking provider title, ISRC, UPC, or duration", () => {
  const { db } = dbModule;
  const owner = db.prepare("INSERT INTO ArtistMetadata (mbid, name, sort_name) VALUES ('solo-owner-mbid', 'Bastille', 'Bastille') RETURNING id").get() as { id: number };
  const wrong = db.prepare("INSERT INTO ArtistMetadata (mbid, name, sort_name) VALUES ('solo-wrong-mbid', 'Wrong Guest', 'Guest, Wrong') RETURNING id").get() as { id: number };
  const rg = db.prepare("INSERT INTO Albums (mbid, artist_mbid, artist_metadata_id, title, primary_type) VALUES ('solo-rg', 'solo-owner-mbid', ?, 'Solo Album', 'Album') RETURNING id")
    .get(owner.id) as { id: number };
  const rel = db.prepare("INSERT INTO AlbumEditions (mbid, release_group_mbid, release_group_id, artist_mbid, artist_metadata_id, title, barcode) VALUES ('solo-rel', 'solo-rg', ?, 'solo-owner-mbid', ?, 'Solo Album', NULL) RETURNING id")
    .get(rg.id, owner.id) as { id: number };
  const staleCredits = JSON.stringify([
    { id: "solo-owner-mbid", name: "Bastille", join_phrase: " feat. " },
    { id: "solo-wrong-mbid", name: "Wrong Guest", join_phrase: "" },
  ]);
  const rec = db.prepare(`INSERT INTO Recordings (mbid, artist_mbid, artist_metadata_id, title, length_ms, isrcs, copyright, credits)
    VALUES ('solo-rec', 'solo-owner-mbid', ?, 'Canonical Solo Track', NULL, NULL, NULL, ?) RETURNING id`)
    .get(owner.id, staleCredits) as { id: number };
  const trk = db.prepare(`INSERT INTO Tracks (mbid, release_mbid, album_edition_id, recording_mbid, recording_id, medium_position, position, title, length_ms)
    VALUES ('solo-trk', 'solo-rel', ?, 'solo-rec', ?, 1, 1, 'Canonical Solo Track', NULL) RETURNING id`)
    .get(rel.id, rec.id) as { id: number };
  db.prepare("INSERT INTO TrackArtistCredits (track_id, artist_id, ordinal, credited_name, join_phrase) VALUES (?, ?, 0, 'Bastille', '')")
    .run(trk.id, owner.id);
  db.prepare("INSERT INTO ReleaseGroupArtistCredits (release_group_id, artist_id, ordinal, credited_name, join_phrase) VALUES (?, ?, 0, 'Bastille', '')")
    .run(rg.id, owner.id);
  void wrong;

  const pRel = db.prepare("INSERT INTO ProviderItems (provider, entity_type, provider_id, title, upc, copyright) VALUES ('tidal', 'release', 'solo-p-rel', 'Wrong Provider Album', '999999999999', '(P) Album Supplement') RETURNING id")
    .get() as { id: number };
  const pTrk = db.prepare("INSERT INTO ProviderItems (provider, entity_type, provider_id, title, isrc, duration_ms, replay_gain, peak) VALUES ('tidal', 'track', 'solo-p-trk', 'Wrong Provider Track', 'BADISRC00001', 999000, -4.5, 0.91) RETURNING id")
    .get() as { id: number };
  db.prepare("INSERT INTO ProviderEditionMembers (provider_edition_item_id, member_item_id, medium_position, position) VALUES (?, ?, 1, 1)").run(pRel.id, pTrk.id);
  db.prepare("INSERT INTO ProviderEditionMatches (provider_edition_item_id, edition_id, relation, match_state, decision_source, confidence, method, matcher_version) VALUES (?, ?, 'exact', 'accepted', 'automatic', 1, 'test', 1)").run(pRel.id, rel.id);

  const filePath = path.join(tempDir, "library", "Bastille", "Solo Album", "01.flac");
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, "audio");
  const inserted = db.prepare(`INSERT INTO TrackFiles (
    artist_metadata_id, release_group_id, album_edition_id, track_id, recording_id, provider_item_id,
    canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid,
    provider, provider_entity_type, provider_id, library_slot, file_path, relative_path, library_root, filename, extension, file_type, quality
  ) VALUES (?, ?, ?, ?, ?, ?, 'solo-owner-mbid', 'solo-rg', 'solo-rel', 'solo-trk', 'solo-rec', 'tidal', 'track', 'solo-p-trk', 'stereo', ?, '01.flac', ?, '01.flac', 'flac', 'track', 'LOSSLESS')`)
    .run(owner.id, rg.id, rel.id, trk.id, rec.id, pTrk.id, filePath, tempDir);

  const tags = audioTagServiceModule.AudioTagService.buildDesiredTagsForTrackFileIdsForTest(
    [Number(inserted.lastInsertRowid)],
    { embed_replaygain: true },
  );
  const byKey = new Map(tags.map((tag) => [tag.key, tag.targetValue]));

  assert.equal(byKey.get("artist"), "Bastille", "solo canonical credit must beat stale provider guest JSON");
  assert.equal(byKey.get("artists"), "Bastille");
  assert.equal(byKey.get("title"), "Canonical Solo Track", "provider title must not leak into tags");
  assert.equal(byKey.get("isrc"), undefined, "provider ISRC must not leak into tags");
  assert.equal(byKey.get("barcode"), undefined, "provider UPC must not leak into tags");
  assert.equal(byKey.get("copyright"), "(P) Album Supplement", "provider copyright supplement still applies");
  assert.equal(byKey.get("replaygain_track_gain"), "-4.50 dB", "provider replay gain supplement still applies");
  assert.equal(byKey.get("replaygain_track_peak"), "0.910000", "provider peak supplement still applies");
});

test("retag reads the canonical medium format from active catalog payload casing", () => {
  const file = dbModule.db.prepare("SELECT id FROM TrackFiles WHERE provider_id = 'provider-track-1'").get() as { id: number };
  try {
    for (const media of [[{ Position: 1, Format: "Cassette" }], [{ position: 1, format: "CD" }]]) {
      dbModule.db.prepare("UPDATE AlbumEditions SET media = ? WHERE mbid = 'release-mbid-1'").run(JSON.stringify(media));
      const format = audioTagServiceModule.AudioTagService.buildDesiredTagsForTrackFileIdsForTest([file.id])
        .find(tag => tag.key === "media_format")?.targetValue;
      assert.equal(format, "Format" in media[0] ? media[0].Format : media[0].format);
    }
    dbModule.db.prepare("UPDATE AlbumEditions SET media = ? WHERE mbid = 'release-mbid-1'")
      .run(JSON.stringify([{ Position: 2, Format: "CD" }, { Position: 1, Format: "Cassette" }]));
    const formatForFile = () => audioTagServiceModule.AudioTagService.buildDesiredTagsForTrackFileIdsForTest([file.id])
      .find(tag => tag.key === "media_format")?.targetValue;
    assert.equal(formatForFile(), "Cassette", "medium number, rather than array order, determines the format");
    dbModule.db.prepare("UPDATE Tracks SET medium_position = 2 WHERE mbid = 'track-mbid-1'").run();
    assert.equal(formatForFile(), "CD");
  } finally {
    dbModule.db.prepare("UPDATE Tracks SET medium_position = 1 WHERE mbid = 'track-mbid-1'").run();
    dbModule.db.prepare("UPDATE AlbumEditions SET media = NULL WHERE mbid = 'release-mbid-1'").run();
  }
});

test("artist retag scope resolves both public MBIDs and internal metadata ids", async () => {
  const file = dbModule.db.prepare(`
    SELECT id, artist_metadata_id
    FROM TrackFiles
    WHERE canonical_recording_mbid = ?
  `).get("recording-mbid-1") as { id: number; artist_metadata_id: number };

  const byMbid = await audioTagServiceModule.AudioTagService.preview({
    artistId: "artist-mbid-1",
  });
  const byInternalId = await audioTagServiceModule.AudioTagService.preview({
    artistId: String(file.artist_metadata_id),
  });
  const byBulkMbid = await audioTagServiceModule.AudioTagService.preview({
    artistIds: ["artist-mbid-1"],
  });

  assert.deepEqual(byMbid.map((item) => item.id), [file.id]);
  assert.deepEqual(byInternalId.map((item) => item.id), [file.id]);
  assert.deepEqual(byBulkMbid.map((item) => item.id), [file.id]);
});

test("embedded cover resolution reads the exact edition cache", async () => {
  const firstCover = Buffer.from(jpeg.encode({ width: 5, height: 5, data: Buffer.alloc(100, 100) }, 90).data);
  const secondCover = Buffer.from(jpeg.encode({ width: 5, height: 5, data: Buffer.alloc(100, 180) }, 90).data);
  const firstCache = path.join(tempDir, "media-cover", "AlbumEditions", "release-mbid-1");
  const secondCache = path.join(tempDir, "media-cover", "AlbumEditions", "release-mbid-2");
  fs.mkdirSync(firstCache, { recursive: true });
  fs.mkdirSync(secondCache, { recursive: true });
  const firstPath = path.join(firstCache, "cover.jpg");
  const secondPath = path.join(secondCache, "cover.jpg");
  fs.writeFileSync(firstPath, firstCover);
  fs.writeFileSync(secondPath, secondCover);

  const tempDirs: string[] = [];
  try {
    const expectedFirst = fs.readFileSync(await prepareEmbeddedAudioCover("track.flac", firstPath, tempDirs, 1200));
    const expectedSecond = fs.readFileSync(await prepareEmbeddedAudioCover("track.flac", secondPath, tempDirs, 1200));
    const resolvedFirst = await audioTagServiceModule.AudioTagService.readPreferredEmbeddedCoverForTest("release-mbid-1");
    const resolvedSecond = await audioTagServiceModule.AudioTagService.readPreferredEmbeddedCoverForTest("release-mbid-2");
    assert.deepEqual(resolvedFirst, expectedFirst);
    assert.deepEqual(resolvedSecond, expectedSecond);
    assert.notDeepEqual(resolvedFirst, resolvedSecond);
    assert.deepEqual(fs.readFileSync(firstPath), firstCover);
    assert.deepEqual(fs.readFileSync(secondPath), secondCover);
  } finally {
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("embedded cover respects 1200 pixels while preserving the full-resolution original", {
  skip: spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status !== 0,
}, async () => {
  const bytes = Buffer.from(jpeg.encode({ width: 1500, height: 1500, data: Buffer.alloc(1500 * 1500 * 4, 160) }, 95).data);
  const folder = path.join(tempDir, "media-cover", "AlbumEditions", "full-res-edition");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "cover.jpg"), bytes);
  const embedded = await audioTagServiceModule.AudioTagService.readPreferredEmbeddedCoverForTest("full-res-edition");
  assert.ok(embedded);
  const decoded = jpeg.decode(embedded);
  assert.equal(decoded.width, 1200);
  assert.equal(decoded.height, 1200);
  assert.deepEqual(fs.readFileSync(path.join(folder, "cover.jpg")), bytes);
});

test("bulk artist retag waits for a catalog writer, verifies tags and cover, and is idempotent", {
  skip: spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status !== 0,
}, async () => {
  const row = dbModule.db.prepare(`
    SELECT id, file_path
    FROM TrackFiles
    WHERE canonical_recording_mbid = ?
  `).get("recording-mbid-1") as { id: number; file_path: string };

  const generated = spawnSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
    "-t", "1", "-c:a", "flac",
    "-metadata", "TITLE=Wrong title",
    "-metadata", "ARTIST=Wrong artist",
    row.file_path,
  ], { windowsHide: true, encoding: "utf-8" });
  assert.equal(generated.status, 0, generated.stderr);

  const coverPath = path.join(
    tempDir,
    "media-cover",
    "AlbumEditions",
    "release-mbid-1",
    "cover.jpg",
  );
  const generatedCover = spawnSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "color=c=blue:s=64x64",
    "-frames:v", "1", coverPath,
  ], { windowsHide: true, encoding: "utf-8" });
  assert.equal(generatedCover.status, 0, generatedCover.stderr);

  configModule.updateConfig("metadata", {
    ...configModule.getConfigSection("metadata"),
    write_audio_tags_policy: "all_files",
    scrub_audio_tags: false,
  });
  configModule.updateConfig("quality", {
    ...configModule.getConfigSection("quality"),
    embed_cover: true,
    embed_lyrics: false,
  });

  const before = await audioTagServiceModule.AudioTagService.preview({
    artistIds: ["artist-mbid-1"],
  });
  const preview = before.find((item) => item.id === row.id);
  assert.ok(preview);
  assert.equal(preview.missing, false);
  const album = dbModule.db.prepare(`SELECT id FROM Albums WHERE mbid = ?`).get("release-group-mbid-1") as { id: number };
  assert.equal(preview.albumId, album.id);
  assert.ok(preview.changes.some((change) => change.field === "Title"));
  assert.ok(preview.changes.some((change) => change.field === "Artist"));
  assert.ok(preview.changes.some((change) => change.field === "Cover Art"));

  let release!: () => void;
  let acquired!: () => void;
  const ready = new Promise<void>(resolve => { acquired = resolve; });
  const blocker = dbModule.withSqliteWriteGateAsyncForTests(() => {
    acquired();
    return new Promise<void>(resolve => { release = resolve; });
  }, "test:catalog-writer");
  await ready;
  let applied;
  try {
    applied = await audioTagServiceModule.AudioTagService.applyByQuery({
      artistIds: ["artist-mbid-1"],
      onProgress: (completed) => {
        if (completed === 1) setTimeout(release, 30);
      },
    });
  } finally {
    release();
    await blocker;
  }
  assert.deepEqual(applied, {
    retagged: 1,
    skipped: 0,
    missing: 0,
    errors: [],
  });

  assert.equal((await compareEmbeddedAudioCover(row.file_path, coverPath)).matches, true);

  const after = await audioTagServiceModule.AudioTagService.preview({
    artistIds: ["artist-mbid-1"],
  });
  assert.equal(after.some((item) => item.id === row.id), false);
});

for (const extension of ["flac", "m4a", "mp3"]) {
  test(`local ${extension} retag embeds sidecar lyrics without a provider and remains idempotent after scrubbing`, {
    skip: spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status !== 0,
  }, async () => {
    const row = dbModule.db.prepare("SELECT id FROM TrackFiles WHERE canonical_recording_mbid = ?")
      .get("recording-mbid-1") as { id: number };
    const mediaPath = path.join(tempDir, `local-lyrics.${extension}`);
    dbModule.db.prepare("UPDATE Recordings SET isrcs = ? WHERE mbid = ?")
      .run(JSON.stringify(["USUM70722793", "USUM70809583"]), "recording-mbid-1");
    const generated = spawnSync("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440",
      "-t", "0.1", "-c:a", extension === "flac" ? "flac" : extension === "mp3" ? "libmp3lame" : "aac", mediaPath,
    ], { windowsHide: true, encoding: "utf8" });
    assert.equal(generated.status, 0, generated.stderr);
    if (extension === "mp3") {
      const { writeMediaTagsWithTagLib } = await import("./media-tag-io.js");
      assert.equal((await writeMediaTagsWithTagLib(mediaPath, {
        "TXXX:MusicBrainz Track Id": "recording-mbid-1",
      })).success, true);
    }
    dbModule.db.prepare(`UPDATE TrackFiles SET file_path = ?, relative_path = ?, extension = ?,
      provider_item_id = NULL, provider = NULL, provider_id = NULL, managed_tag_fingerprint = NULL WHERE id = ?`)
      .run(mediaPath, path.basename(mediaPath), extension, row.id);
    configModule.updateConfig("metadata", {
      ...configModule.getConfigSection("metadata"), write_audio_tags_policy: "all_files", scrub_audio_tags: true,
    });
    configModule.updateConfig("quality", {
      ...configModule.getConfigSection("quality"), embed_cover: false, embed_lyrics: true,
    });
    const sidecarPath = path.join(tempDir, "local-lyrics.lrc");
    const lyrics = "[00:00.00] A test melody\n[00:00.05] Another test line";
    fs.writeFileSync(sidecarPath, lyrics);
    const preview = await audioTagServiceModule.AudioTagService.preview({ artistId: "artist-mbid-1" });
    assert.ok(preview.find(item => item.id === row.id)?.changes.some(change => change.field === "Lyrics"));
    assert.equal(fs.readFileSync(sidecarPath, "utf8"), lyrics);
    const applied = await audioTagServiceModule.AudioTagService.apply([row.id]);
    assert.deepEqual(applied, {
      retagged: 1, skipped: 0, missing: 0, errors: [],
    });
    const { parseFile } = await import("music-metadata");
    const metadata = await parseFile(mediaPath);
    assert.deepEqual(metadata.common.musicbrainz_artistid, ["artist-mbid-1", "guest-mbid-1"]);
    assert.deepEqual(metadata.common.musicbrainz_albumartistid, ["album-artist-mbid-1"]);
    if (extension === "mp3") {
      assert.equal(metadata.common.musicbrainz_recordingid, "recording-mbid-1");
      assert.ok(Object.values(metadata.native).flat().some(tag => tag.id === "UFID"));
      assert.equal(Object.values(metadata.native).flat().some(tag => tag.id === "TXXX:MusicBrainz Track Id"), false);
    }
    assert.deepEqual(metadata.common.isrc?.flatMap(value => value.split(/\s*\/\s*|;\s*/)).sort(),
      ["USUM70722793", "USUM70809583"]);
    const embedded = Object.values(metadata.native).flat().find(tag => ["LYRICS", "©lyr", "USLT"].includes(tag.id));
    const plainLyrics = "A test melody\nAnother test line";
    assert.equal(extension === "mp3" ? (embedded?.value as { text?: string } | undefined)?.text : embedded?.value, plainLyrics);
    assert.equal(fs.readFileSync(sidecarPath, "utf8"), lyrics);
    assert.deepEqual(await audioTagServiceModule.AudioTagService.apply([row.id]), {
      retagged: 0, skipped: 1, missing: 0, errors: [],
    });
    assert.equal((await audioTagServiceModule.AudioTagService.preview({ artistId: "artist-mbid-1" })).length, 0);
    const { writeMediaTagsWithTagLib } = await import("./media-tag-io.js");
    const customKey = extension === "flac" ? "MY_CUSTOM_TAG" : extension === "mp3" ? "TXXX:MY_CUSTOM_TAG" : "----:com.apple.iTunes:MY_CUSTOM_TAG";
    assert.equal((await writeMediaTagsWithTagLib(mediaPath, { [customKey]: "Keep my note" })).success, true);
    configModule.updateConfig("metadata", { ...configModule.getConfigSection("metadata"), scrub_audio_tags: false });
    assert.deepEqual(await audioTagServiceModule.AudioTagService.apply([row.id]), { retagged: 0, skipped: 1, missing: 0, errors: [] });
    assert.ok(Object.values((await parseFile(mediaPath)).native).flat().some(tag => tag.id.includes("MY_CUSTOM_TAG")));
    configModule.updateConfig("metadata", { ...configModule.getConfigSection("metadata"), scrub_audio_tags: true });
    assert.ok((await audioTagServiceModule.AudioTagService.preview({ artistId: "artist-mbid-1" }))[0].changes.some(change => change.field === "Unmanaged tags"));
    assert.deepEqual(await audioTagServiceModule.AudioTagService.apply([row.id]), { retagged: 1, skipped: 0, missing: 0, errors: [] });
    assert.equal(Object.values((await parseFile(mediaPath)).native).flat().some(tag => tag.id.includes("MY_CUSTOM_TAG")), false);
    assert.equal((await audioTagServiceModule.AudioTagService.preview({ artistId: "artist-mbid-1" })).length, 0);
  });
}

test("retag verifies its written track-count snapshot while catalogue hydration changes the edition", {
  skip: spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status !== 0,
}, async () => {
  const row = dbModule.db.prepare("SELECT id FROM TrackFiles WHERE canonical_recording_mbid = ?")
    .get("recording-mbid-1") as { id: number };
  const mediaPath = path.join(tempDir, "concurrent-catalog.flac");
  const generated = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440", "-t", "0.1", mediaPath], { windowsHide: true, encoding: "utf8" });
  assert.equal(generated.status, 0, generated.stderr);
  dbModule.db.prepare("UPDATE TrackFiles SET file_path = ?, relative_path = ?, extension = 'flac', managed_tag_fingerprint = NULL WHERE id = ?")
    .run(mediaPath, path.basename(mediaPath), row.id);
  configModule.updateConfig("metadata", { ...configModule.getConfigSection("metadata"), write_audio_tags_policy: "all_files" });
  configModule.updateConfig("quality", { ...configModule.getConfigSection("quality"), embed_cover: false, embed_lyrics: false });
  const service = audioTagServiceModule.AudioTagService;
  const evaluate = service.evaluateFileTags;
  let hydrated = false;
  service.evaluateFileTags = async (...args) => {
    const result = await evaluate.apply(service, args);
    if (!hydrated) {
      hydrated = true;
      dbModule.db.prepare(`INSERT INTO Tracks (foreign_track_id, mbid, release_mbid, recording_mbid, medium_position, position, number, title)
        VALUES ('concurrent-track', 'concurrent-track', 'release-mbid-1', 'recording-mbid-1', 1, 2, '2', 'Added during hydration')`).run();
    }
    return result;
  };
  try {
    assert.deepEqual(await service.apply([row.id]), { retagged: 1, skipped: 0, missing: 0, errors: [] });
    const { parseFile } = await import("music-metadata");
    assert.equal((await parseFile(mediaPath)).common.track.of, 1, "the completed write verified the original snapshot");
    const next = await service.preview({ artistId: "artist-mbid-1" });
    assert.ok(next.some(item => item.changes.some(change => change.field === "Track")), "the next pass sees the new catalogue count");
  } finally {
    service.evaluateFileTags = evaluate;
    dbModule.db.prepare("DELETE FROM Tracks WHERE mbid = 'concurrent-track'").run();
  }
});

for (const extension of ["flac", "m4a", "mp3"]) {
  test(`retag preserves ${extension} positions when the file has no canonical track occurrence`, {
    skip: spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status !== 0,
  }, async () => {
    const row = dbModule.db.prepare("SELECT id, track_id, canonical_track_mbid FROM TrackFiles WHERE canonical_recording_mbid = ?")
      .get("recording-mbid-1") as { id: number; track_id: number | null; canonical_track_mbid: string | null };
    const mediaPath = path.join(tempDir, `unresolved-position.${extension}`);
    const codec = extension === "flac" ? "flac" : extension === "m4a" ? "aac" : "libmp3lame";
    const generated = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440", "-t", "0.1",
      "-c:a", codec, "-metadata", "track=7/12", "-metadata", "disc=2/3", "-metadata", "title=Wrong title", mediaPath], { windowsHide: true, encoding: "utf8" });
    assert.equal(generated.status, 0, generated.stderr);
    dbModule.db.prepare("UPDATE TrackFiles SET file_path=?, relative_path=?, extension=?, track_id=NULL, canonical_track_mbid=NULL, managed_tag_fingerprint=NULL WHERE id=?")
      .run(mediaPath, path.basename(mediaPath), extension, row.id);
    configModule.updateConfig("metadata", { ...configModule.getConfigSection("metadata"), write_audio_tags_policy: "all_files", scrub_audio_tags: true });
    configModule.updateConfig("quality", { ...configModule.getConfigSection("quality"), embed_cover: false, embed_lyrics: false });
    const { parseFile } = await import("music-metadata");
    const before = (await parseFile(mediaPath)).common;
    try {
      const desired = audioTagServiceModule.AudioTagService.buildDesiredTagsForTrackFileIdsForTest([row.id]);
      assert.equal(desired.some(tag => /^(track|disc)(_|$)/.test(tag.key)), false);
      const applied = await audioTagServiceModule.AudioTagService.apply([row.id]);
      assert.deepEqual(applied, { retagged: 1, skipped: 0, missing: 0, errors: [] }, JSON.stringify((await parseFile(mediaPath)).native));
      const after = (await parseFile(mediaPath)).common;
      assert.deepEqual(after.track, before.track);
      assert.deepEqual(after.disk, before.disk);
      assert.equal(after.title, "Canonical Song");
      assert.deepEqual(await audioTagServiceModule.AudioTagService.apply([row.id]), { retagged: 0, skipped: 1, missing: 0, errors: [] });
    } finally {
      dbModule.db.prepare("UPDATE TrackFiles SET track_id=?, canonical_track_mbid=? WHERE id=?").run(row.track_id, row.canonical_track_mbid, row.id);
    }
  });
}

test("scrub_audio_tags generically removes unmanaged container brand and tool tags on flac while keeping canonical tags, lyrics, ReplayGain, and cover", {
  skip: spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status !== 0,
}, async () => {
  const metadataConfig = configModule.getConfigSection("metadata");
  const removals = audioTagServiceModule.AudioTagService.buildManagedTagRemovals(metadataConfig)
    .flatMap((tag) => [tag.ffmpegKey, ...(tag.aliases || [])].map((key) => key.toUpperCase()));
  assert.equal(removals.includes("MAJOR_BRAND"), false);
  assert.equal(removals.includes("MINOR_VERSION"), false);
  assert.equal(removals.includes("COMPATIBLE_BRANDS"), false);

  const row = dbModule.db.prepare("SELECT id, provider_item_id FROM TrackFiles WHERE canonical_recording_mbid = ?")
    .get("recording-mbid-1") as { id: number; provider_item_id: number | null };
  const mediaPath = path.join(tempDir, "scrub-foreign-tags.flac");
  const coverPath = path.join(tempDir, "media-cover", "AlbumEditions", "release-mbid-1", "cover.jpg");
  const sidecarPath = path.join(tempDir, "scrub-foreign-tags.lrc");
  const generated = spawnSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440",
    "-t", "0.1", "-c:a", "flac", mediaPath,
  ], { windowsHide: true, encoding: "utf8" });
  assert.equal(generated.status, 0, generated.stderr);
  fs.mkdirSync(path.dirname(coverPath), { recursive: true });
  const generatedCover = spawnSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=64x64",
    "-frames:v", "1", coverPath,
  ], { windowsHide: true, encoding: "utf8" });
  assert.equal(generatedCover.status, 0, generatedCover.stderr);
  fs.writeFileSync(sidecarPath, "[00:00.00] Keep these lyrics");

  const providerTrack = dbModule.db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, replay_gain, peak)
    VALUES ('tidal', 'track', 'scrub-rg-track', 'Canonical Song', -6.5, 0.95)
    RETURNING id
  `).get() as { id: number };
  dbModule.db.prepare(`
    UPDATE TrackFiles
    SET file_path = ?, relative_path = ?, extension = 'flac', provider_item_id = ?,
        provider = 'tidal', provider_id = 'scrub-rg-track', managed_tag_fingerprint = NULL
    WHERE id = ?
  `).run(mediaPath, path.basename(mediaPath), providerTrack.id, row.id);

  const { writeMediaTagsWithTagLib } = await import("./media-tag-io.js");
  assert.equal((await writeMediaTagsWithTagLib(mediaPath, {
    MAJOR_BRAND: "M4A ",
    MINOR_VERSION: "0",
    COMPATIBLE_BRANDS: "M4A mp42isom",
    ARBITRARY_TOOL_TAG: "SomeRipper v1.0",
  })).success, true);

  configModule.updateConfig("metadata", {
    ...metadataConfig,
    write_audio_tags_policy: "all_files",
    embed_replaygain: true,
    scrub_audio_tags: false,
  });
  configModule.updateConfig("quality", {
    ...configModule.getConfigSection("quality"),
    embed_cover: true,
    embed_lyrics: true,
  });

  const { parseFile } = await import("music-metadata");
  const foreignKeys = ["MAJOR_BRAND", "MINOR_VERSION", "COMPATIBLE_BRANDS", "ARBITRARY_TOOL_TAG"];
  const nativeKeys = async () => new Set(
    Object.values((await parseFile(mediaPath)).native).flat().map((tag) => tag.id.toUpperCase()),
  );

  // With scrub off, unmanaged foreign tags remain intact.
  await audioTagServiceModule.AudioTagService.apply([row.id]);
  const keptBefore = await nativeKeys();
  for (const key of foreignKeys) assert.equal(keptBefore.has(key), true, `${key} should remain when scrub is off`);

  // With scrub on, all foreign tags are detected generically and removed.
  configModule.updateConfig("metadata", {
    ...configModule.getConfigSection("metadata"),
    scrub_audio_tags: true,
  });
  const preview = await audioTagServiceModule.AudioTagService.preview({ artistId: "artist-mbid-1" });
  const unmanagedChange = preview.find((item) => item.id === row.id)?.changes.find((change) => change.field === "Unmanaged tags");
  assert.ok(unmanagedChange, "preview must report Unmanaged tags");
  for (const key of foreignKeys) assert.match(String(unmanagedChange.oldValue || ""), new RegExp(key, "i"));

  assert.deepEqual(await audioTagServiceModule.AudioTagService.apply([row.id]), {
    retagged: 1, skipped: 0, missing: 0, errors: [],
  });
  const parsedAfter = await parseFile(mediaPath);
  const afterKeys = new Set(Object.values(parsedAfter.native).flat().map((tag) => tag.id.toUpperCase()));
  for (const key of foreignKeys) assert.equal(afterKeys.has(key), false, `${key} should be scrubbed`);
  assert.equal(parsedAfter.common.title, "Canonical Song");
  assert.equal(parsedAfter.common.musicbrainz_recordingid, "recording-mbid-1");
  assert.equal(afterKeys.has("LYRICS"), true);
  assert.equal(afterKeys.has("REPLAYGAIN_TRACK_GAIN"), true);
  assert.equal(afterKeys.has("REPLAYGAIN_TRACK_PEAK"), true);
  assert.equal((await compareEmbeddedAudioCover(mediaPath, coverPath)).matches, true);
  assert.equal((await audioTagServiceModule.AudioTagService.preview({ artistId: "artist-mbid-1" })).length, 0);
});

test("applyToStagedFiles prepares oversized item.coverPath to configured resolution and byte budget and is idempotent", {
  skip: spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status !== 0,
}, async () => {
  const { randomFillSync, createHash } = await import("node:crypto");
  const { PNG } = await import("pngjs");
  const { EMBEDDED_AUDIO_COVER_MAX_BYTES } = await import("./audioUtils.js");
  const stageDir = path.join(tempDir, "staged-cover-budget");
  fs.mkdirSync(stageDir, { recursive: true });
  const stagedPath = path.join(stageDir, "01 Canonical Song.flac");
  const coverPath = path.join(stageDir, "cover.png");
  const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

  const generated = spawnSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
    "-t", "0.5", "-c:a", "flac", stagedPath,
  ], { windowsHide: true, encoding: "utf8" });
  assert.equal(generated.status, 0, generated.stderr);

  const audioHash = () => {
    const decoded = spawnSync("ffmpeg", [
      "-v", "error", "-i", stagedPath, "-map", "0:a:0", "-f", "hash", "-hash", "sha256", "-",
    ], { windowsHide: true, encoding: "utf8" });
    assert.equal(decoded.status, 0, decoded.stderr);
    return decoded.stdout;
  };
  const beforeAudio = audioHash();

  const png = new PNG({ width: 2000, height: 2000 });
  randomFillSync(png.data);
  for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255;
  const original = PNG.sync.write(png, { deflateLevel: 0 });
  assert.ok(original.length > EMBEDDED_AUDIO_COVER_MAX_BYTES);
  fs.writeFileSync(coverPath, original);
  const originalHash = sha256(original);

  const previousMetadata = configModule.getConfigSection("metadata");
  const previousQuality = configModule.getConfigSection("quality");
  const artistMeta = dbModule.db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = ?").get("artist-mbid-1") as { id: number };
  try {
    configModule.updateConfig("metadata", {
      ...previousMetadata,
      write_audio_tags_policy: "all_files",
      album_cover_resolution: 800,
      scrub_audio_tags: false,
    });
    configModule.updateConfig("quality", {
      ...previousQuality,
      embed_cover: true,
      embed_lyrics: false,
    });

    const input = [{
      stagedPath,
      destPath: stagedPath,
      libraryRoot: stageDir,
      artistMetadataId: artistMeta.id,
      artistMbid: "artist-mbid-1",
      releaseGroupMbid: "release-group-mbid-1",
      releaseMbid: "release-mbid-1",
      trackMbid: "track-mbid-1",
      recordingMbid: "recording-mbid-1",
      librarySlot: "stereo",
      coverPath,
    }];

    const first = await audioTagServiceModule.AudioTagService.applyToStagedFiles(input);
    assert.equal(first.get(stagedPath)?.retagged, true, first.get(stagedPath)?.error);
    assert.equal(first.get(stagedPath)?.skipped, false);

    const compared = await compareEmbeddedAudioCover(stagedPath, coverPath);
    assert.equal(compared.matches, true);
    assert.deepEqual({ width: compared.current?.width, height: compared.current?.height }, { width: 800, height: 800 });
    assert.ok((compared.current?.bytes ?? 0) > 0 && (compared.current?.bytes ?? 0) <= EMBEDDED_AUDIO_COVER_MAX_BYTES);
    assert.equal(audioHash(), beforeAudio, "decoded audio must remain intact");
    assert.equal(sha256(fs.readFileSync(coverPath)), originalHash, "original sidecar must remain byte-identical");

    const settledBytes = fs.readFileSync(stagedPath);
    const second = await audioTagServiceModule.AudioTagService.applyToStagedFiles(input);
    assert.equal(second.get(stagedPath)?.skipped, true, "repeat staged apply must be a no-op");
    assert.equal(second.get(stagedPath)?.retagged, false);
    assert.deepEqual(fs.readFileSync(stagedPath), settledBytes, "repeat staged apply must not rewrite the file");
  } finally {
    configModule.updateConfig("metadata", previousMetadata);
    configModule.updateConfig("quality", previousQuality);
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
});

for (const extension of ["flac", "m4a", "mp3"]) {
  test(`a downloaded ${extension} keeps no labels of the edition the provider took it from`, {
    skip: spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status !== 0,
  }, async () => {
    const stageDir = path.join(tempDir, `staged-provider-labels-${extension}`);
    fs.mkdirSync(stageDir, { recursive: true });
    const stagedPath = path.join(stageDir, `01 Canonical Song.${extension}`);
    const foreign = {
      YEAR: "2011", ALBUMSORT: "Another Album", DISCSUBTITLE: "Another Album", ASIN: "B000000000",
      CONTACT: "http://label.example/", ORGANIZATION: "Another Label", BPM: "120",
    };
    const generated = spawnSync("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "0.5",
      ...Object.entries({ ...foreign, comment: "A review of another album" }).flatMap(([key, value]) => ["-metadata", `${key}=${value}`]),
      stagedPath,
    ], { windowsHide: true, encoding: "utf8" });
    assert.equal(generated.status, 0, generated.stderr);
    if (extension === "m4a") {
      const { writeMediaTagsWithTagLib } = await import("./media-tag-io.js");
      const atoms = Object.entries(foreign).map(([key, value]) => [`----:com.apple.iTunes:${key}`, value]);
      const written = await writeMediaTagsWithTagLib(stagedPath, Object.fromEntries(atoms));
      assert.equal(written.success, true, written.error);
    }

    const previousMetadata = configModule.getConfigSection("metadata");
    const previousQuality = configModule.getConfigSection("quality");
    const artistMeta = dbModule.db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = ?").get("artist-mbid-1") as { id: number };
    const apply = (provider: string | null) => audioTagServiceModule.AudioTagService.applyToStagedFiles([{
      stagedPath, destPath: stagedPath, libraryRoot: stageDir, artistMetadataId: artistMeta.id,
      artistMbid: "artist-mbid-1", releaseGroupMbid: "release-group-mbid-1", releaseMbid: "release-mbid-1",
      trackMbid: "track-mbid-1", recordingMbid: "recording-mbid-1", librarySlot: "stereo",
      provider, providerEntityType: "track", providerId: "provider-track-1",
    }]);
    const labels = () => {
      const probe = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format_tags", "-of", "json", stagedPath], { windowsHide: true, encoding: "utf8" });
      const stored = JSON.parse(probe.stdout).format.tags as Record<string, string>;
      return Object.fromEntries(Object.entries(stored).map(([key, value]) => [key.toUpperCase(), value]));
    };
    try {
      configModule.updateConfig("metadata", { ...previousMetadata, write_audio_tags_policy: "all_files", scrub_audio_tags: false });
      configModule.updateConfig("quality", { ...previousQuality, embed_cover: false, embed_lyrics: false });

      await apply(null);
      const own = labels();
      assert.equal(own.ALBUMSORT ?? own.SORT_ALBUM ?? own["ALBUM-SORT"], foreign.ALBUMSORT, "a file of the user's own keeps what the user wrote");

      const result = (await apply("tidal")).get(stagedPath);
      assert.equal(result?.error, undefined);
      const downloaded = labels();
      for (const key of ["YEAR", "ALBUMSORT", "DISCSUBTITLE", "ASIN", "CONTACT", "ORGANIZATION"]) {
        assert.equal(downloaded[key], undefined, key);
      }
      assert.equal(downloaded.TITLE, "Canonical Song");
      assert.equal(downloaded.COMMENT, "Canonical review text");
      assert.equal(downloaded.BPM, "120", "a fact about the recording itself stays");
      assert.equal((await apply("tidal")).get(stagedPath)?.skipped, true);
    } finally {
      configModule.updateConfig("metadata", previousMetadata);
      configModule.updateConfig("quality", previousQuality);
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
  });
}
