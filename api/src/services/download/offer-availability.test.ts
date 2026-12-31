import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { yieldToEventLoop } from "../../utils/concurrent.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-offer-availability-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.offer-availability.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;
process.env.DISCOGENIUS_OFFER_FAILURE_THRESHOLD = "3";

const databaseModule = await import("../../database.js");
databaseModule.initDatabase();
const { db } = databaseModule;
const {
  assessOfferDownloadFailure,
  clearOfferBugs,
  offerBugsResolvedByImport,
  probeOfferStreamability,
  pruneStaleOfferBugs,
  rejectDeliveredOffer,
} = await import("./offer-availability.js");
const { seedSelectedAcquisitionPlan } = await import("../../test-support/acquisition-plan-fixture.js");
const { getPendingAcquisitionPlanningRevision } = await import("../music/acquisition-planning-control.js");

function insertTrack(providerId: string, availability = "available", reason: string | null = null): void {
  db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, availability, availability_reason)
    VALUES ('apple-music', 'track', ?, 'Song', ?, ?)
  `).run(providerId, availability, reason);
}

function availabilityOf(providerId: string): { availability: string; availability_reason: string | null } {
  return db.prepare(`
    SELECT availability, availability_reason FROM ProviderItems
    WHERE provider = 'apple-music' AND entity_type = 'track' AND provider_id = ?
  `).get(providerId) as { availability: string; availability_reason: string | null };
}

test("a ripper Unavailable line stays retryable until a preview check fails", async () => {
  insertTrack("confirmed");
  insertTrack("bug");
  const error = new Error("Failed to dl aac-lc: Unavailable");

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await assessOfferDownloadFailure(db, {
      provider: "apple-music",
      entityType: "track",
      providerId: "confirmed",
      error,
      probe: async () => "unavailable",
    });
    assert.equal(result.markedUnavailable, false);
    assert.equal(availabilityOf("confirmed").availability, "available");
  }

  const marked = await assessOfferDownloadFailure(db, {
    provider: "apple-music",
    entityType: "track",
    providerId: "confirmed",
    error,
    probe: async () => "unavailable",
  });
  assert.equal(marked.markedUnavailable, true);
  assert.match(availabilityOf("confirmed").availability_reason || "", /^Confirmed unavailable:/);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const result = await assessOfferDownloadFailure(db, {
      provider: "apple-music",
      entityType: "track",
      providerId: "bug",
      error,
      probe: async () => "playable",
    });
    assert.equal(result.markedUnavailable, false);
    assert.equal(result.downloadBug, attempt === 2);
  }
  assert.equal(availabilityOf("bug").availability, "available");
  assert.equal(
    db.prepare("SELECT COUNT(*) FROM config WHERE key LIKE 'download.offer_bug.%'").pluck().get(),
    1,
    "the status page counts it as a download bug",
  );
});

test("a source that fails is remembered, also when no artist refresh has stored it", async () => {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await assessOfferDownloadFailure(db, {
      provider: "apple-music", entityType: "track", providerId: "only-on-a-playlist",
      error: new Error("Failed to dl aac-lc: Unavailable"), probe: async () => "unavailable",
    });
  }
  assert.equal(availabilityOf("only-on-a-playlist")?.availability, "unavailable");
});

test("network failures never count toward an unavailable mark", async () => {
  insertTrack("net");
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const result = await assessOfferDownloadFailure(db, {
      provider: "apple-music",
      entityType: "track",
      providerId: "net",
      error: new Error("ECONNRESET"),
      probe: async () => "unavailable",
    });
    assert.equal(result.count, 0);
    assert.equal(result.markedUnavailable, false);
  }
  assert.equal(availabilityOf("net").availability, "available");
});

test("a track with a preview clip that the service does not play is not a download bug", async () => {
  const { streamingProviderManager } = await import("../providers/registry.js");
  const apple = streamingProviderManager.getStreamingProvider("apple-music");
  const { getTrack, getPlaybackInfo } = apple;
  let playable = false;
  Object.assign(apple, {
    getTrack: async () => ({ playable }),
    getPlaybackInfo: async () => ({ type: "bts", url: "https://example.test/preview.m4a" }),
  });
  try {
    const target = { provider: "apple-music", entityType: "track" as const, providerId: "greyed-out" };
    assert.equal(await probeOfferStreamability(target), "unavailable");
    playable = true;
    assert.equal(await probeOfferStreamability(target), "playable");
  } finally {
    Object.assign(apple, { getTrack, getPlaybackInfo });
  }
});

function clearResolved(...input: Parameters<typeof offerBugsResolvedByImport>): number {
  const keys = offerBugsResolvedByImport(...input);
  clearOfferBugs(input[0], keys);
  return keys.length;
}

test("an import clears cross-provider bugs in the same slot and preserves unrelated/other-slot bugs", () => {
  db.prepare("DELETE FROM config WHERE key >= 'download.offer_bug.' AND key < 'download.offer_bug/'").run();
  const stereoLib = db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number };
  const spatialLib = db.prepare("SELECT id FROM Libraries WHERE name = 'Spatial'").get() as { id: number };

  db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (501, 'art-bug-clear', 'Artist')").run();
  db.prepare("INSERT INTO Albums (id, mbid, artist_metadata_id, artist_mbid, title, primary_type) VALUES (501, 'rg-bug-clear', 501, 'art-bug-clear', 'Album', 'album')").run();
  db.prepare("INSERT INTO AlbumEditions (id, mbid, release_group_id, release_group_mbid, artist_metadata_id, artist_mbid, title, track_count, media_count) VALUES (501, 'rel-bug-clear', 501, 'rg-bug-clear', 501, 'art-bug-clear', 'Album', 1, 1)").run();
  db.prepare("INSERT INTO Recordings (id, mbid, artist_metadata_id, artist_mbid, title, is_video) VALUES (501, 'rec-bug-1', 501, 'art-bug-clear', 'Track 1', 0)").run();
  db.prepare("INSERT INTO Recordings (id, mbid, artist_metadata_id, artist_mbid, title, is_video) VALUES (502, 'rec-bug-2', 501, 'art-bug-clear', 'Track 2', 0)").run();
  db.prepare("INSERT INTO Recordings (id, mbid, artist_metadata_id, artist_mbid, title, is_video) VALUES (503, 'rec-vid-1', 501, 'art-bug-clear', 'Video 1', 1)").run();
  db.prepare("INSERT INTO Tracks (id, mbid, album_edition_id, release_mbid, recording_id, recording_mbid, title, medium_position, position) VALUES (501, 'trk-bug-1', 501, 'rel-bug-clear', 501, 'rec-bug-1', 'Track 1', 1, 1)").run();
  db.prepare("INSERT INTO Tracks (id, mbid, album_edition_id, release_mbid, recording_id, recording_mbid, title, medium_position, position) VALUES (502, 'trk-bug-2', 501, 'rel-bug-clear', 502, 'rec-bug-2', 'Track 2', 1, 2)").run();

  const dzTrack1 = db.prepare("INSERT INTO ProviderItems (provider, entity_type, provider_id, title, availability) VALUES ('deezer', 'track', 'dz-b1', 'Track 1', 'available') RETURNING id").get() as { id: number };
  const dzTrack2 = db.prepare("INSERT INTO ProviderItems (provider, entity_type, provider_id, title, availability) VALUES ('deezer', 'track', 'dz-b2', 'Track 2', 'available') RETURNING id").get() as { id: number };
  const appleSpatial1 = db.prepare("INSERT INTO ProviderItems (provider, entity_type, provider_id, title, availability) VALUES ('apple-music', 'track', 'am-sp-1', 'Track 1 Atmos', 'available') RETURNING id").get() as { id: number };
  const dzRelease = db.prepare("INSERT INTO ProviderItems (provider, entity_type, provider_id, title, availability) VALUES ('deezer', 'release', 'dz-rel-1', 'Album', 'available') RETURNING id").get() as { id: number };
  const tidalVideo = db.prepare("INSERT INTO ProviderItems (provider, entity_type, provider_id, title, availability) VALUES ('tidal', 'video', 'td-vid-1', 'Video 1', 'available') RETURNING id").get() as { id: number };

  db.prepare("INSERT INTO ProviderItemAudioVariants (provider_item_id, variant_key, quality_class, availability) VALUES (?, 'lossless', 'lossless', 'available'), (?, 'lossless', 'lossless', 'available'), (?, 'spatial', 'spatial', 'available'), (?, 'lossless', 'lossless', 'available')")
    .run(dzTrack1.id, dzTrack2.id, appleSpatial1.id, dzRelease.id);
  db.prepare("INSERT INTO ProviderTrackMatches (provider_track_item_id, recording_id, track_id, match_state, decision_source, confidence, method, matcher_version) VALUES (?, 501, 501, 'accepted', 'automatic', 1, 'test', 5), (?, 502, 502, 'accepted', 'automatic', 1, 'test', 5), (?, 501, 501, 'accepted', 'automatic', 1, 'test', 5)")
    .run(dzTrack1.id, dzTrack2.id, appleSpatial1.id);
  db.prepare("INSERT INTO ProviderEditionMatches (provider_edition_item_id, edition_id, relation, match_state, decision_source, confidence, method, matcher_version) VALUES (?, 501, 'exact', 'accepted', 'automatic', 1, 'test', 5)")
    .run(dzRelease.id);
  db.prepare("INSERT INTO ProviderVideoMatches (provider_video_item_id, recording_id, match_state, decision_source, confidence, method, matcher_version) VALUES (?, 503, 'accepted', 'automatic', 1, 'test', 5)")
    .run(tidalVideo.id);

  // Track 1 is already present in Stereo library; Track 2 is still missing.
  db.prepare(`
    INSERT INTO TrackFiles (artist_metadata_id, release_group_id, album_edition_id, track_id, recording_id, provider, provider_entity_type, provider_id, library_slot, library_id, file_path, relative_path, library_root, filename, extension, file_type, file_class)
    VALUES (501, 501, 501, 501, 501, 'tidal', 'track', 'td-1', 'stereo', ?, '/music/t1.flac', 't1.flac', '/music', 't1.flac', 'flac', 'track', 'audio')
  `).run(stereoLib.id);

  const insertBug = db.prepare("INSERT INTO config (key, value, description) VALUES (?, ?, 'bug')");
  insertBug.run("download.offer_bug.deezer.track.dz-b1", JSON.stringify({ provider: "deezer", entityType: "track", providerId: "dz-b1" }));
  insertBug.run("download.offer_bug.deezer.track.dz-b2", JSON.stringify({ provider: "deezer", entityType: "track", providerId: "dz-b2" }));
  insertBug.run("download.offer_bug.apple-music.track.am-sp-1", JSON.stringify({ provider: "apple-music", entityType: "track", providerId: "am-sp-1" }));
  insertBug.run("download.offer_bug.deezer.release.dz-rel-1", JSON.stringify({ provider: "deezer", entityType: "release", providerId: "dz-rel-1" }));
  insertBug.run("download.offer_bug.tidal.video.td-vid-1", JSON.stringify({ provider: "tidal", entityType: "video", providerId: "td-vid-1" }));

  const cleared = clearResolved(db, {
    trackIds: [501],
    recordingIds: [501, 503],
    editionIds: [501],
    libraryId: stereoLib.id,
  });
  assert.equal(cleared, 2, "stereo track 1 and video 1 offer bugs should clear");
  const remainingKeys = (db.prepare("SELECT key FROM config WHERE key >= 'download.offer_bug.' AND key < 'download.offer_bug/' ORDER BY key").pluck().all()) as string[];
  assert.deepEqual(remainingKeys, [
    "download.offer_bug.apple-music.track.am-sp-1",
    "download.offer_bug.deezer.release.dz-rel-1",
    "download.offer_bug.deezer.track.dz-b2",
  ]);

  // Now fulfill track 2 in Stereo -> both track 2 and release bugs clear; spatial stays.
  db.prepare(`
    INSERT INTO TrackFiles (artist_metadata_id, release_group_id, album_edition_id, track_id, recording_id, provider, provider_entity_type, provider_id, library_slot, library_id, file_path, relative_path, library_root, filename, extension, file_type, file_class)
    VALUES (501, 501, 501, 502, 502, 'tidal', 'track', 'td-2', 'stereo', ?, '/music/t2.flac', 't2.flac', '/music', 't2.flac', 'flac', 'track', 'audio')
  `).run(stereoLib.id);
  const cleared2 = clearResolved(db, {
    trackIds: [502],
    recordingIds: [502],
    editionIds: [501],
    libraryId: stereoLib.id,
  });
  assert.equal(cleared2, 2);
  assert.deepEqual(
    db.prepare("SELECT key FROM config WHERE key >= 'download.offer_bug.' AND key < 'download.offer_bug/' ORDER BY key").pluck().all(),
    ["download.offer_bug.apple-music.track.am-sp-1"],
  );

  // Importing Spatial clears the spatial offer bug.
  assert.equal(
    clearResolved(db, { trackIds: [501], recordingIds: [501], libraryId: spatialLib.id }),
    1,
  );
  assert.equal(
    db.prepare("SELECT COUNT(*) FROM config WHERE key >= 'download.offer_bug.' AND key < 'download.offer_bug/'").pluck().get(),
    0,
  );
});

test("pruneStaleOfferBugs removes resolved, unmonitored, unavailable, deleted, and unparseable offer bugs while keeping active ones", async () => {
  db.prepare("DELETE FROM config WHERE key >= 'download.offer_bug.' AND key < 'download.offer_bug/'").run();
  const stereoLib = db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number };
  const videoLib = db.prepare("SELECT id FROM Libraries WHERE name = 'Video'").get() as { id: number };

  db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (601, 'art-prune', 'Artist')").run();
  db.prepare("INSERT INTO Albums (id, mbid, artist_metadata_id, artist_mbid, title, primary_type) VALUES (601, 'rg-prune', 601, 'art-prune', 'Album', 'album')").run();
  db.prepare("INSERT INTO AlbumEditions (id, mbid, release_group_id, release_group_mbid, artist_metadata_id, artist_mbid, title, track_count, media_count) VALUES (601, 'rel-prune', 601, 'rg-prune', 601, 'art-prune', 'Album', 2, 1)").run();
  db.prepare("INSERT INTO AlbumEditions (id, mbid, release_group_id, release_group_mbid, artist_metadata_id, artist_mbid, title, track_count, media_count) VALUES (602, 'rel-unmon', 601, 'rg-prune', 601, 'art-prune', 'Unmonitored', 1, 1)").run();
  db.prepare("INSERT INTO LibraryAlbums (library_id, release_group_id, selection_mode, locked, reason, curation_version) VALUES (?, 601, 'auto', 0, 'test', 1)").run(stereoLib.id);
  db.prepare("INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, reason, curation_version) VALUES (?, 601, 'auto', 'test', 1)").run(stereoLib.id);

  db.prepare("INSERT INTO Recordings (id, mbid, artist_metadata_id, artist_mbid, title, is_video) VALUES (601, 'rec-p-missing', 601, 'art-prune', 'Missing', 0)").run();
  db.prepare("INSERT INTO Recordings (id, mbid, artist_metadata_id, artist_mbid, title, is_video) VALUES (602, 'rec-p-done', 601, 'art-prune', 'Done', 0)").run();
  db.prepare("INSERT INTO Recordings (id, mbid, artist_metadata_id, artist_mbid, title, is_video) VALUES (603, 'rec-p-unmon', 601, 'art-prune', 'Unmon', 0)").run();
  db.prepare("INSERT INTO Recordings (id, mbid, artist_metadata_id, artist_mbid, title, is_video) VALUES (604, 'rec-p-vid-mon', 601, 'art-prune', 'Vid Mon', 1)").run();
  db.prepare("INSERT INTO Recordings (id, mbid, artist_metadata_id, artist_mbid, title, is_video) VALUES (605, 'rec-p-vid-unmon', 601, 'art-prune', 'Vid Unmon', 1)").run();
  db.prepare("INSERT INTO Tracks (id, mbid, album_edition_id, release_mbid, recording_id, recording_mbid, title, medium_position, position) VALUES (601, 'trk-p-1', 601, 'rel-prune', 601, 'rec-p-missing', 'Missing', 1, 1)").run();
  db.prepare("INSERT INTO Tracks (id, mbid, album_edition_id, release_mbid, recording_id, recording_mbid, title, medium_position, position) VALUES (602, 'trk-p-2', 601, 'rel-prune', 602, 'rec-p-done', 'Done', 1, 2)").run();
  db.prepare("INSERT INTO Tracks (id, mbid, album_edition_id, release_mbid, recording_id, recording_mbid, title, medium_position, position) VALUES (603, 'trk-p-3', 602, 'rel-unmon', 603, 'rec-p-unmon', 'Unmon', 1, 1)").run();
  db.prepare("INSERT INTO LibraryVideos (library_id, video_recording_id, selection_mode, placement_mode, reason) VALUES (?, 604, 'auto', 'separated', 'test')").run(videoLib.id);

  // Track 602 is fulfilled by TIDAL (so Deezer's bug is stale).
  db.prepare(`
    INSERT INTO TrackFiles (artist_metadata_id, release_group_id, album_edition_id, track_id, recording_id, provider, provider_entity_type, provider_id, library_slot, library_id, file_path, relative_path, library_root, filename, extension, file_type, file_class)
    VALUES (601, 601, 601, 602, 602, 'tidal', 'track', 'td-done', 'stereo', ?, '/music/done.flac', 'done.flac', '/music', 'done.flac', 'flac', 'track', 'audio')
  `).run(stereoLib.id);

  const mkItem = (provider: string, type: string, id: string, avail = "available") =>
    (db.prepare("INSERT INTO ProviderItems (provider, entity_type, provider_id, title, availability) VALUES (?, ?, ?, ?, ?) RETURNING id").get(provider, type, id, id, avail) as { id: number }).id;

  const missingItem = mkItem("deezer", "track", "p-missing");
  const doneItem = mkItem("deezer", "track", "p-done");
  const unmonItem = mkItem("deezer", "track", "p-unmon");
  const unavailItem = mkItem("deezer", "track", "p-unavail", "unavailable");
  const unmatchedItem = mkItem("deezer", "track", "p-unmatched");
  const queuedItem = mkItem("deezer", "track", "p-queued");
  const vidMonItem = mkItem("tidal", "video", "p-vid-mon");
  const vidUnmonItem = mkItem("tidal", "video", "p-vid-unmon");

  db.prepare("INSERT INTO ProviderTrackMatches (provider_track_item_id, recording_id, track_id, match_state, decision_source, confidence, method, matcher_version) VALUES (?, 601, 601, 'accepted', 'automatic', 1, 'test', 5), (?, 602, 602, 'accepted', 'automatic', 1, 'test', 5), (?, 603, 603, 'accepted', 'automatic', 1, 'test', 5), (?, 601, 601, 'accepted', 'automatic', 1, 'test', 5)")
    .run(missingItem, doneItem, unmonItem, unavailItem);
  db.prepare("INSERT INTO ProviderVideoMatches (provider_video_item_id, recording_id, match_state, decision_source, confidence, method, matcher_version) VALUES (?, 604, 'accepted', 'automatic', 1, 'test', 5), (?, 605, 'accepted', 'automatic', 1, 'test', 5)")
    .run(vidMonItem, vidUnmonItem);
  assert.ok(unmatchedItem > 0 && queuedItem > 0);

  db.prepare(`
    INSERT INTO DownloadQueue (ref_key, media_kind, command_name, provider, provider_id, queue_order)
    VALUES ('ref-queued', 'track', 'DownloadTrack', 'deezer', 'p-queued', 1)
  `).run();

  const insertBug = db.prepare("INSERT INTO config (key, value, description) VALUES (?, ?, 'bug')");
  insertBug.run("download.offer_bug.deezer.track.p-missing", JSON.stringify({ provider: "deezer", entityType: "track", providerId: "p-missing" }));
  insertBug.run("download.offer_bug.deezer.track.p-done", JSON.stringify({ provider: "deezer", entityType: "track", providerId: "p-done" }));
  insertBug.run("download.offer_bug.deezer.track.p-unmon", JSON.stringify({ provider: "deezer", entityType: "track", providerId: "p-unmon" }));
  insertBug.run("download.offer_bug.deezer.track.p-unavail", JSON.stringify({ provider: "deezer", entityType: "track", providerId: "p-unavail" }));
  insertBug.run("download.offer_bug.deezer.track.p-unmatched", JSON.stringify({ provider: "deezer", entityType: "track", providerId: "p-unmatched" }));
  insertBug.run("download.offer_bug.deezer.track.p-deleted", JSON.stringify({ provider: "deezer", entityType: "track", providerId: "p-deleted" }));
  insertBug.run("download.offer_bug.deezer.track.p-queued", JSON.stringify({ provider: "deezer", entityType: "track", providerId: "p-queued" }));
  insertBug.run("download.offer_bug.tidal.video.p-vid-mon", JSON.stringify({ provider: "tidal", entityType: "video", providerId: "p-vid-mon" }));
  insertBug.run("download.offer_bug.tidal.video.p-vid-unmon", JSON.stringify({ provider: "tidal", entityType: "video", providerId: "p-vid-unmon" }));
  insertBug.run("download.offer_bug.invalid", "not-json");

  const pruned = await pruneStaleOfferBugs(db, yieldToEventLoop);
  assert.equal(pruned, 7, "done, unmon, unavail, unmatched, deleted, vid-unmon, and invalid keys must be pruned");
  assert.deepEqual(
    db.prepare("SELECT key FROM config WHERE key >= 'download.offer_bug.' AND key < 'download.offer_bug/' ORDER BY key").pluck().all(),
    [
      "download.offer_bug.deezer.track.p-missing",
      "download.offer_bug.deezer.track.p-queued",
      "download.offer_bug.tidal.video.p-vid-mon",
    ],
  );
});

/** One followed artist with one monitored album whose plan takes its only track from another edition at Apple Music. */
function seedPlannedAlbum(name: string): void {
  const id = (sql: string, ...values: unknown[]) => Number(db.prepare(`${sql} RETURNING id`).pluck().get(...values));
  const libraryId = Number(db.prepare("SELECT id FROM Libraries ORDER BY id LIMIT 1").pluck().get());
  const artistId = id("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)", `artist-${name}`, name);
  const libraryArtistId = id("INSERT INTO LibraryArtists (library_id, artist_metadata_id, policy) VALUES (?, ?, 'all')", libraryId, artistId);
  const albumId = id(
    "INSERT INTO Albums (mbid, artist_metadata_id, artist_mbid, title) VALUES (?, ?, ?, ?)",
    `rg-${name}`, artistId, `artist-${name}`, name,
  );
  const recordingId = id("INSERT INTO Recordings (mbid, title) VALUES (?, ?)", `rec-${name}`, name);
  const edition = (key: string) => {
    const editionId = id(
      "INSERT INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_metadata_id, artist_mbid, title) VALUES (?, ?, ?, ?, ?, ?)",
      `${key}-${name}`, albumId, `rg-${name}`, artistId, `artist-${name}`, name,
    );
    const trackId = id(
      "INSERT INTO Tracks (mbid, album_edition_id, release_mbid, recording_id, recording_mbid, medium_position, position, title) VALUES (?, ?, ?, ?, ?, 1, 1, ?)",
      `track-${key}-${name}`, editionId, `${key}-${name}`, recordingId, `rec-${name}`, name,
    );
    return { editionId, trackId };
  };
  const { editionId, trackId } = edition("rel");
  const source = edition("source");
  id("INSERT INTO LibraryAlbums (library_id, release_group_id, selection_mode, curation_version) VALUES (?, ?, 'auto', 1)", libraryId, albumId);
  const libraryEditionId = id(
    "INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, curation_version) VALUES (?, ?, 'auto', 1)",
    libraryId, editionId,
  );
  db.prepare("INSERT INTO LibraryEditionScopes (library_edition_id, library_artist_id, scope_type) VALUES (?, ?, 'primary')")
    .run(libraryEditionId, libraryArtistId);
  const item = (type: string, providerId: string) =>
    id("INSERT INTO ProviderItems (provider, entity_type, provider_id, title, availability) VALUES ('apple-music', ?, ?, ?, 'available')", type, providerId, name);
  const albumItemId = item("release", `album-${name}`);
  const trackItemId = item("track", `song-${name}`);
  const memberId = id(
    "INSERT INTO ProviderEditionMembers (provider_edition_item_id, member_item_id, position) VALUES (?, ?, 1)",
    albumItemId, trackItemId,
  );
  const variantId = id(
    "INSERT INTO ProviderItemAudioVariants (provider_item_id, variant_key, quality_class, availability) VALUES (?, 'lossless', 'lossless', 'available')",
    trackItemId,
  );
  const editionMatchId = id(
    `INSERT INTO ProviderEditionMatches (provider_edition_item_id, edition_id, match_state, decision_source, relation, confidence, method, matcher_version)
     VALUES (?, ?, 'accepted', 'automatic', 'exact', 1, 'test', 1)`,
    albumItemId, source.editionId,
  );
  const trackMatchId = id(
    `INSERT INTO ProviderTrackMatches (provider_track_item_id, provider_edition_member_id, provider_edition_match_id, track_id, recording_id,
       match_state, decision_source, confidence, method, matcher_version)
     VALUES (?, ?, ?, ?, ?, 'accepted', 'automatic', 1, 'test', 1)`,
    trackItemId, memberId, editionMatchId, source.trackId, recordingId,
  );
  const plan = seedSelectedAcquisitionPlan(db, { libraryEditionId, provider: "apple-music", coverage: 1, targetTrackCount: 1 });
  const sourceId = id(
    "INSERT INTO AcquisitionPlanSources (plan_id, provider_edition_match_id, role, sort_order) VALUES (?, ?, 'primary', 0)",
    plan.id, editionMatchId,
  );
  db.prepare(`
    INSERT INTO AcquisitionPlanTracks (plan_id, track_id, source_id, provider_track_match_id, provider_audio_variant_id)
    VALUES (?, ?, ?, ?, ?)
  `).run(plan.id, trackId, sourceId, trackMatchId, variantId);
}

test("a source that is gone gives a new choice to the artists who used it, not to the whole library", async () => {
  seedPlannedAlbum("Bastille");
  seedPlannedAlbum("Bakermat");
  const curated = () => db.prepare("SELECT ref_id FROM commands WHERE name = 'CurateArtist' AND status = 'queued' ORDER BY id").pluck().all();

  await rejectDeliveredOffer(db, { provider: "apple-music", entityType: "track", providerId: "song-Bastille" }, "other music");
  assert.deepEqual(curated(), ["artist-Bastille"]);

  // Another album with the same song: its plan takes the song from "album-Bakermat".
  db.exec(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, availability)
    VALUES ('apple-music', 'release', 'hits-Bakermat', 'Hits', 'available');
    INSERT INTO ProviderEditionMembers (provider_edition_item_id, member_item_id, position)
    SELECT hits.id, song.id, 1 FROM ProviderItems hits, ProviderItems song
    WHERE hits.provider_id = 'hits-Bakermat' AND song.provider_id = 'song-Bakermat';
  `);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await assessOfferDownloadFailure(db, {
      provider: "apple-music", entityType: "album", providerId: "hits-Bakermat", error: new Error("Failed to get album response."),
    });
  }
  assert.deepEqual(curated(), ["artist-Bastille", "artist-Bakermat"]);
  assert.equal(getPendingAcquisitionPlanningRevision(), null, "a source that is gone must not repeat the curation of every artist");
});
