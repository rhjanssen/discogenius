import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-track-selected-release-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let trackQueryModule: typeof import("./track-query-service.js");
let lists: typeof import("../../test-support/library-lists.js");

before(async () => {
  dbModule = await import("../../database.js");
  dbModule.initDatabase();
  trackQueryModule = await import("./track-query-service.js");
  lists = await import("../../test-support/library-lists.js");
});

beforeEach(() => {
  const { db } = dbModule;
  db.prepare("DELETE FROM TrackLibraryIndex").run();
  db.prepare("DELETE FROM TrackFiles").run();
  db.prepare("DELETE FROM AcquisitionPlanTracks").run();
  db.prepare("DELETE FROM AcquisitionPlanSources").run();
  // Release the deferred plan reference before its rows go.
  db.prepare("UPDATE LibraryEditions SET preferred_plan_key = NULL").run();
  db.prepare("DELETE FROM AcquisitionPlans").run();
  db.prepare("DELETE FROM LibraryEditions").run();
  db.prepare("DELETE FROM LibraryAlbums").run();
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

/**
 * A monitored release group whose canonical release is selected into a library,
 * but with NO acquisition plan and NO imported files yet — the ordinary state
 * right after curation selects a release and before planning/downloading.
 */
function seedSelectedReleaseWithoutPlanOrFiles(): { trackIds: number[] } {
  const { db } = dbModule;
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('bastille-mbid', 'Bastille')").run();
  const artistMeta = db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = 'bastille-mbid'").get() as { id: number };
  const library = db.prepare("SELECT id FROM Libraries ORDER BY id LIMIT 1").get() as { id: number };
  db.prepare(`
    INSERT INTO LibraryArtists (
      library_id, artist_metadata_id, policy, credited_scope,
      library_origin, metadata_status, metadata_last_checked_at
    ) VALUES (?, ?, 'all', 'release_and_track_credit', 'test', 'verified', CURRENT_TIMESTAMP)
  `).run(library.id, artistMeta.id);
  db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, artist_metadata_id, title, primary_type, first_release_date)
    VALUES ('rg-bad-blood', 'bastille-mbid', ?, 'Bad Blood', 'Album', '2013-03-04')
  `).run(artistMeta.id);
  const releaseGroup = db.prepare("SELECT id FROM Albums WHERE mbid = 'rg-bad-blood'").get() as { id: number };
  db.prepare(`
    INSERT INTO AlbumEditions (
      mbid, release_group_mbid, release_group_id, artist_mbid, artist_metadata_id,
      title, status, date, media_count, track_count
    ) VALUES ('rel-bad-blood', 'rg-bad-blood', ?, 'bastille-mbid', ?, 'Bad Blood', 'Official', '2013-03-04', 1, 2)
  `).run(releaseGroup.id, artistMeta.id);
  const release = db.prepare("SELECT id FROM AlbumEditions WHERE mbid = 'rel-bad-blood'").get() as { id: number };

  const trackIds: number[] = [];
  [["rec-pompeii", "Pompeii"], ["rec-things", "Things We Lost in the Fire"]].forEach(([recMbid, title], index) => {
    db.prepare(`
      INSERT INTO Recordings (mbid, artist_mbid, artist_metadata_id, title, length_ms)
      VALUES (?, 'bastille-mbid', ?, ?, 214000)
    `).run(recMbid, artistMeta.id, title);
    const recording = db.prepare("SELECT id FROM Recordings WHERE mbid = ?").get(recMbid) as { id: number };
    const track = db.prepare(`
      INSERT INTO Tracks (
        mbid, release_mbid, album_edition_id, recording_mbid, recording_id,
        medium_position, position, number, title, length_ms
      ) VALUES (?, 'rel-bad-blood', ?, ?, ?, 1, ?, ?, ?, 214000)
      RETURNING id
    `).get(`trk-${recMbid}`, release.id, recMbid, recording.id, index + 1, String(index + 1), title) as { id: number };
    trackIds.push(track.id);
  });

  db.prepare(`
    INSERT INTO LibraryAlbums (
      library_id, release_group_id, selection_mode, locked, reason, curation_version
    ) VALUES (?, ?, 'auto', 0, 'test', 1)
  `).run(library.id, releaseGroup.id);
  db.prepare(`
    INSERT INTO LibraryEditions (
      library_id, edition_id, selection_mode, reason, curation_version
    ) VALUES (?, ?, 'auto', 'test', 1)
  `).run(library.id, release.id);

  return { trackIds };
}

test("a selected release's canonical tracks are listed before any plan or file exists", () => {
  const { db } = dbModule;
  const { trackIds } = seedSelectedReleaseWithoutPlanOrFiles();

  // The projection that backs the fast COUNT path sees both tracks...
  const indexedIds = (db.prepare("SELECT track_id FROM TrackLibraryIndex ORDER BY track_id").all() as Array<{ track_id: number }>)
    .map((row) => Number(row.track_id));
  assert.deepEqual(indexedIds, trackIds, "TrackLibraryIndex should hold the selected release's tracks");

  // ...and every indexed id is a real canonical track row.
  for (const id of indexedIds) {
    const row = db.prepare("SELECT id, title FROM Tracks WHERE id = ?").get(id) as { id: number; title: string } | undefined;
    assert.ok(row, `indexed track ${id} must exist in Tracks`);
  }

  // There is deliberately no acquisition plan and no imported file.
  assert.equal((db.prepare("SELECT COUNT(*) c FROM AcquisitionPlanTracks").get() as { c: number }).c, 0);
  assert.equal((db.prepare("SELECT COUNT(*) c FROM TrackFiles").get() as { c: number }).c, 0);

  const result = lists.listTracks({
    monitored: true,
    libraryFilter: "all",
    limit: 100,
    offset: 0,
  } as any);

  // total and items must describe the same set: an unacquired canonical track on
  // a selected release stays visible (unavailable), it does not vanish.
  assert.equal(result.items.length, trackIds.length);
  assert.deepEqual(
    result.items.map((item: any) => item.title).sort(),
    ["Pompeii", "Things We Lost in the Fire"],
  );
  for (const item of result.items as any[]) {
    assert.equal(item.is_downloaded, false, "no files imported yet");
  }
});

test("tracks of an unmonitored release group stay out of the monitored listing", () => {
  const { db } = dbModule;
  seedSelectedReleaseWithoutPlanOrFiles();
  // Unmonitoring is the row going away, not a flag flipping.
  db.prepare("DELETE FROM LibraryEditions").run();
  db.prepare("DELETE FROM LibraryAlbums").run();

  const result = lists.listTracks({
    monitored: true,
    libraryFilter: "all",
    limit: 100,
    offset: 0,
  } as any);

  assert.equal(result.items.length, 0);
});

test("unmonitored catalog tracks of a stored artist are listed when the filter asks for them", () => {
  const { db } = dbModule;
  seedSelectedReleaseWithoutPlanOrFiles();
  db.prepare("DELETE FROM LibraryEditions").run();
  db.prepare("DELETE FROM LibraryAlbums").run();

  const hidden = lists.listTracks({
    monitored: true,
    libraryFilter: "all",
    limit: 100,
    offset: 0,
  } as any);
  assert.equal(hidden.items.length, 0);

  const visible = lists.listTracks({
    monitored: false,
    libraryFilter: "all",
    limit: 100,
    offset: 0,
  } as any);
  assert.equal(visible.items.length, 2);
  assert.deepEqual(
    visible.items.map((item: any) => item.title).sort(),
    ["Pompeii", "Things We Lost in the Fire"],
  );
});

test("searching the library finds a track by its title, its album and its artist", () => {
  seedSelectedReleaseWithoutPlanOrFiles();
  const titles = (search: string) => lists.listTracks({ monitored: true, search, limit: 100, offset: 0 } as any)
    .items.map((item: any) => item.title).sort();
  const both = ["Pompeii", "Things We Lost in the Fire"];

  assert.deepEqual(titles("pompei"), ["Pompeii"]);
  assert.deepEqual(titles("lost fire"), ["Things We Lost in the Fire"]);
  assert.deepEqual(titles("Bad Bl"), both);
  assert.deepEqual(titles("Bastille"), both);
  assert.deepEqual(titles("Bakermat"), []);
});

test("track list and detail prefer canonical TrackArtistCredits and RecordingArtistCredits over stale Recordings.credits JSON", () => {
  const { db } = dbModule;
  const { trackIds } = seedSelectedReleaseWithoutPlanOrFiles();
  const [track1Id] = trackIds;
  const bastille = db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = 'bastille-mbid'").get() as { id: number };
  const marshmello = db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('marshmello-mbid', 'Marshmello') RETURNING id").get() as { id: number };

  const staleCredits = JSON.stringify([
    { id: "wrong-id", name: "Wrong Provider Artist", join_phrase: " feat. " },
    { id: "ghost-id", name: "Ghost Guest", join_phrase: "" },
  ]);
  db.prepare("UPDATE Recordings SET credits = ? WHERE mbid IN ('rec-pompeii', 'rec-things')").run(staleCredits);

  // Track 1 has canonical TrackArtistCredits (single artist, contradicting stale guest JSON).
  db.prepare("INSERT INTO TrackArtistCredits (track_id, artist_id, ordinal, credited_name, join_phrase) VALUES (?, ?, 0, 'Bastille', '')")
    .run(track1Id, bastille.id);

  // Track 2 has no TrackArtistCredits yet, only canonical RecordingArtistCredits.
  const rec2 = db.prepare("SELECT id FROM Recordings WHERE mbid = 'rec-things'").get() as { id: number };
  db.prepare(`
    INSERT INTO RecordingArtistCredits (recording_id, artist_id, ordinal, credited_name, join_phrase)
    VALUES (?, ?, 0, 'Bastille', ' & '), (?, ?, 1, 'Marshmello', '')
  `).run(rec2.id, bastille.id, rec2.id, marshmello.id);

  const listResult = lists.listTracks({ monitored: true, libraryFilter: "all", limit: 10, offset: 0 } as any);
  const byTitle = new Map(listResult.items.map((item) => [item.title, item.artist_credits]));

  assert.deepEqual(byTitle.get("Pompeii"), [
    { id: "bastille-mbid", name: "Bastille", join_phrase: "" },
  ]);
  assert.deepEqual(byTitle.get("Things We Lost in the Fire"), [
    { id: "bastille-mbid", name: "Bastille", join_phrase: " & " },
    { id: "marshmello-mbid", name: "Marshmello", join_phrase: "" },
  ]);

  const detail = trackQueryModule.getTrackDetail("trk-rec-things");
  assert.deepEqual(detail?.artist_credits, [
    { id: "bastille-mbid", name: "Bastille", join_phrase: " & " },
    { id: "marshmello-mbid", name: "Marshmello", join_phrase: "" },
  ]);

  // Removing canonical rows falls back to Recordings.credits JSON for unrefreshed artists.
  db.prepare("DELETE FROM RecordingArtistCredits WHERE recording_id = ?").run(rec2.id);
  const legacyDetail = trackQueryModule.getTrackDetail("trk-rec-things");
  assert.deepEqual(legacyDetail?.artist_credits, [
    { id: "wrong-id", name: "Wrong Provider Artist", join_phrase: " feat. " },
    { id: "ghost-id", name: "Ghost Guest", join_phrase: "" },
  ]);
});

test("track list and detail do not fall back to provider duration_ms when canonical length_ms is null", async () => {
  const { db } = dbModule;
  const { trackIds } = seedSelectedReleaseWithoutPlanOrFiles();
  const [trackId] = trackIds;
  db.prepare("UPDATE Tracks SET length_ms = NULL WHERE id = ?").run(trackId);
  db.prepare("UPDATE Recordings SET length_ms = NULL WHERE id = (SELECT recording_id FROM Tracks WHERE id = ?)").run(trackId);

  const { seedSelectedAcquisitionPlan } = await import("../../test-support/acquisition-plan-fixture.js");
  const libraryEdition = db.prepare("SELECT id FROM LibraryEditions LIMIT 1").get() as { id: number };
  const edition = db.prepare("SELECT id FROM AlbumEditions LIMIT 1").get() as { id: number };
  const recId = db.prepare("SELECT recording_id FROM Tracks WHERE id = ?").pluck().get(trackId) as number;
  const providerRelease = db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title)
    VALUES ('tidal', 'release', 'p-rel-dur', 'Bad Blood')
    RETURNING id
  `).get() as { id: number };
  const providerTrack = db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, duration_ms)
    VALUES ('tidal', 'track', 'p-trk-dur', 'Pompeii', 245000)
    RETURNING id
  `).get() as { id: number };
  const member = db.prepare(`
    INSERT INTO ProviderEditionMembers (provider_edition_item_id, member_item_id, medium_position, position)
    VALUES (?, ?, 1, 1) RETURNING id
  `).get(providerRelease.id, providerTrack.id) as { id: number };
  const editionMatch = db.prepare(`
    INSERT INTO ProviderEditionMatches (provider_edition_item_id, edition_id, relation, match_state, decision_source, confidence, method, matcher_version)
    VALUES (?, ?, 'exact', 'accepted', 'automatic', 1, 'test', 1) RETURNING id
  `).get(providerRelease.id, edition.id) as { id: number };
  const trackMatch = db.prepare(`
    INSERT INTO ProviderTrackMatches (provider_track_item_id, provider_edition_member_id, provider_edition_match_id, track_id, recording_id, match_state, decision_source, confidence, method, matcher_version)
    VALUES (?, ?, ?, ?, ?, 'accepted', 'automatic', 1, 'test', 1) RETURNING id
  `).get(providerTrack.id, member.id, editionMatch.id, trackId, recId) as { id: number };
  const variant = db.prepare(`
    INSERT INTO ProviderItemAudioVariants (provider_item_id, variant_key, quality_class, provider_quality_label, availability)
    VALUES (?, 'lossless', 'lossless', 'LOSSLESS', 'available') RETURNING id
  `).get(providerTrack.id) as { id: number };
  const plan = seedSelectedAcquisitionPlan(db, { libraryEditionId: libraryEdition.id, provider: "tidal" }) as { id: number };
  const source = db.prepare(`
    INSERT INTO AcquisitionPlanSources (plan_id, provider_edition_match_id, role, sort_order)
    VALUES (?, ?, 'primary', 0) RETURNING id
  `).get(plan.id, editionMatch.id) as { id: number };
  db.prepare(`
    INSERT INTO AcquisitionPlanTracks (plan_id, track_id, source_id, provider_track_match_id, provider_audio_variant_id, source_quality_snapshot)
    VALUES (?, ?, ?, ?, ?, '{"quality":"LOSSLESS"}')
  `).run(plan.id, trackId, source.id, trackMatch.id, variant.id);

  const listed = lists.listTracks({ monitored: true, libraryFilter: "all", limit: 10, offset: 0 });
  const item = listed.items.find((row) => row.id === "trk-rec-pompeii");
  assert.equal(item?.duration, 0);
  assert.equal(trackQueryModule.getTrackDetail("trk-rec-pompeii")?.duration, 0);
});

test("track downloaded and library-slot filters follow TrackFiles audio completion across enabled libraries", () => {
  const { db } = dbModule;
  const { trackIds } = seedSelectedReleaseWithoutPlanOrFiles();
  const [downloadedTrackId] = trackIds;
  const artistMeta = db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = 'bastille-mbid'").get() as { id: number };
  const releaseGroup = db.prepare("SELECT id FROM Albums WHERE mbid = 'rg-bad-blood'").get() as { id: number };
  const edition = db.prepare("SELECT id FROM AlbumEditions WHERE mbid = 'rel-bad-blood'").get() as { id: number };
  const rec = db.prepare("SELECT recording_id FROM Tracks WHERE id = ?").get(downloadedTrackId) as { recording_id: number };
  const stereoLib = db.prepare("SELECT id, root_path FROM Libraries WHERE name = 'Stereo'").get() as { id: number; root_path: string };

  db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, library_id, release_group_id, album_edition_id, track_id, recording_id,
      file_path, relative_path, library_root, filename, extension, file_type, file_class, library_slot, quality
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'Pompeii.flac', ?, 'Pompeii.flac', 'flac', 'track', 'audio', 'stereo', 'LOSSLESS')
  `).run(
    artistMeta.id,
    stereoLib.id,
    releaseGroup.id,
    edition.id,
    downloadedTrackId,
    rec.recording_id,
    path.join(stereoLib.root_path, "Pompeii.flac"),
    stereoLib.root_path,
  );

  const downloaded = lists.listTracks({ monitored: true, downloaded: true, libraryFilter: "stereo", limit: 10, offset: 0 });
  assert.deepEqual(downloaded.items.map((row) => row.id), ["trk-rec-pompeii"]);
  assert.equal(downloaded.items[0]?.is_downloaded, true);

  const missing = lists.listTracks({ monitored: true, downloaded: false, limit: 10, offset: 0 });
  assert.deepEqual(missing.items.map((row) => row.id), ["trk-rec-things"]);
  assert.equal(missing.items[0]?.is_downloaded, false);

  const spatial = lists.listTracks({ monitored: true, libraryFilter: "spatial", limit: 10, offset: 0 });
  assert.deepEqual(spatial.items, []);

  assert.equal(trackQueryModule.getTrackDetail("trk-rec-pompeii")?.is_downloaded, true);
  assert.equal(trackQueryModule.getTrackDetail("trk-rec-things")?.is_downloaded, false);
});
