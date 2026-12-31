/**
 * Job 16. These assertions fail on 95475504:
 * - curation off unmonitors a second monitored edition (the planner keeps one);
 * - user unmonitor leaves no marker, so the next pass monitors the album again;
 * - prune deletes an unmonitored file that no monitored edition covers;
 * - a stale file-owning edition is the one curation keeps, and the current
 *   edition of the same recording is dropped.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { after, beforeEach, test } from "node:test";
import {
  closeActiveSchemaDb,
  openActiveSchemaDb,
  prepareActiveSchemaEnv,
  resetActiveSchemaRows,
  seedLibraryArtistMonitoring,
} from "../../test-support/active-schema-fixture.js";
import { PROVIDER_TRACK_MATCHER_VERSION } from "./provider-track-matcher.js";

const { tempDir } = prepareActiveSchemaEnv("library-curation-decisions");
const { db, dbModule } = await openActiveSchemaDb();
const { loadCoverageUnitsForRecordings, loadDeliveredRecordings } = await import("./coverage-identity-repository.js");
const { curateLibrary } = await import("../../test-support/curate-library.js");
const { LibraryFilesService } = await import("../mediafiles/library-files.js");
const { unmonitorAlbumInLibraries } = await import("./library-album-monitoring.js");
const { LibraryReleaseSelectionService } = await import("./library-release-selection-service.js");
const { updateConfig } = await import("../config/config.js");
const { albumDecisionView } = await import("./library-user-decisions.js");
const { ACQUISITION_PLANNER_VERSION } = await import("./acquisition-planning-service.js");

after(() => closeActiveSchemaDb(dbModule, tempDir));

function libraryId(): number {
  return (db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo' AND enabled = 1").get() as { id: number }).id;
}

function reset() {
  resetActiveSchemaRows(db);
  for (const table of ["TrackFiles", "LibraryUserExclusions", "LibraryCurationOutcomes", "ProviderTrackMatches"]) {
    try { db.prepare(`DELETE FROM ${table}`).run(); } catch { /* optional */ }
  }
  updateConfig("filtering", { enable_redundancy_filter: true, skip_single_versions: false });
  updateConfig("monitoring", { remove_unmonitored_files: false });
}

function seedArtist(mbid: string, name: string): number {
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)").run(mbid, name);
  seedLibraryArtistMonitoring(db, mbid);
  return (db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = ?").get(mbid) as { id: number }).id;
}

function seedAlbum(input: {
  id: number;
  mbid: string;
  artistId: number;
  artistMbid: string;
  title: string;
  secondary?: string;
}): void {
  db.prepare(`
    INSERT INTO Albums (id, mbid, artist_metadata_id, title, artist_mbid, primary_type, secondary_types)
    VALUES (?, ?, ?, ?, ?, 'Album', ?)
  `).run(input.id, input.mbid, input.artistId, input.title, input.artistMbid, input.secondary ?? null);
}

function seedEdition(input: {
  id: number;
  mbid: string;
  albumId: number;
  albumMbid: string;
  artistMbid: string;
  title: string;
  monitored?: boolean;
  representative?: boolean;
}): void {
  db.prepare(`
    INSERT INTO AlbumEditions (id, mbid, release_group_id, title, release_group_mbid, artist_mbid, status)
    VALUES (?, ?, ?, ?, ?, ?, 'Official')
  `).run(input.id, input.mbid, input.albumId, input.title, input.albumMbid, input.artistMbid);
  if (input.monitored) {
    db.prepare(`
      INSERT INTO LibraryAlbums (library_id, release_group_id, selection_mode, locked, curation_version)
      VALUES (?, ?, 'auto', 0, 1)
      ON CONFLICT(library_id, release_group_id) DO NOTHING
    `).run(libraryId(), input.albumId);
    db.prepare(`
      INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, representative, reason, curation_version)
      VALUES (?, ?, 'auto', ?, 'fixture', 1)
    `).run(libraryId(), input.id, input.representative ? 1 : 0);
  }
}

function seedTrack(editionId: number, trackId: number, recordingId: number, title: string, position = 1): void {
  const edition = db.prepare("SELECT mbid FROM AlbumEditions WHERE id = ?").get(editionId) as { mbid: string };
  db.prepare(`
    INSERT INTO Recordings (id, mbid, title, length_ms) VALUES (?, ?, ?, 180000)
    ON CONFLICT(id) DO NOTHING
  `).run(recordingId, `rec-${recordingId}`, title);
  db.prepare(`
    INSERT INTO Tracks (
      id, mbid, album_edition_id, recording_id, medium_position, position, title, length_ms,
      release_mbid, recording_mbid
    ) VALUES (?, ?, ?, ?, 1, ?, ?, 180000, ?, ?)
  `).run(trackId, `track-${trackId}`, editionId, recordingId, position, title, edition.mbid, `rec-${recordingId}`);
}

function seedMatch(editionId: number, trackId: number, recordingId: number, matcherVersion: number): void {
  const itemId = 100000 + trackId;
  const releaseItemId = 200000 + editionId;
  db.prepare(`
    INSERT INTO ProviderItems (id, provider, entity_type, provider_id, title, availability)
    VALUES (?, 'tidal', 'release', ?, 'Release', 'available')
    ON CONFLICT(id) DO NOTHING
  `).run(releaseItemId, `release-${editionId}`);
  db.prepare(`
    INSERT INTO ProviderEditionMatches (
      id, provider_edition_item_id, edition_id, relation, match_state,
      decision_source, confidence, method, matcher_version,
      matched_track_count, source_track_count, target_track_count,
      source_coverage, target_coverage
    ) VALUES (?, ?, ?, 'exact', 'accepted', 'automatic', 1, 'fixture', ?, 1, 1, 1, 1, 1)
    ON CONFLICT(id) DO NOTHING
  `).run(releaseItemId, releaseItemId, editionId, matcherVersion);
  db.prepare(`
    INSERT INTO ProviderItems (id, provider, entity_type, provider_id, title, duration_ms, availability)
    VALUES (?, 'tidal', 'track', ?, 'Track', 180000, 'available')
    ON CONFLICT(id) DO NOTHING
  `).run(itemId, `track-item-${trackId}`);
  db.prepare(`
    INSERT INTO ProviderEditionMembers (id, provider_edition_item_id, member_item_id, medium_position, position)
    SELECT ?, ?, ?, medium_position, position FROM Tracks WHERE id = ?
    ON CONFLICT(id) DO NOTHING
  `).run(itemId, releaseItemId, itemId, trackId);
  db.prepare(`
    INSERT INTO ProviderItemAudioVariants (id, provider_item_id, variant_key, quality_class, availability)
    VALUES (?, ?, 'lossless', 'lossless', 'available')
    ON CONFLICT(id) DO NOTHING
  `).run(itemId, itemId);
  db.prepare(`
    INSERT INTO ProviderTrackMatches (
      id, provider_track_item_id, provider_edition_member_id, provider_edition_match_id,
      track_id, recording_id, match_state, decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, ?, ?, ?, ?, 'accepted', 'automatic', 1, 'fixture', ?)
  `).run(itemId, itemId, itemId, releaseItemId, trackId, recordingId, matcherVersion);
}

function seedFile(input: {
  artistId: number;
  albumId: number;
  editionId: number;
  recordingId: number;
  name: string;
}): string {
  const filePath = `${tempDir}/${input.name}.flac`;
  fs.writeFileSync(filePath, input.name);
  db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, release_group_id, album_edition_id, recording_id,
      library_id, library_slot, library_root, file_path, relative_path, filename, extension,
      file_type, file_class
    ) VALUES (?, ?, ?, ?, ?, 'stereo', ?, ?, ?, ?, 'flac', 'track', 'audio')
  `).run(
    input.artistId, input.albumId, input.editionId, input.recordingId, libraryId(),
    tempDir, filePath, `${input.name}.flac`, `${input.name}.flac`,
  );
  return filePath;
}

function monitoredEditions(): number[] {
  return (db.prepare("SELECT edition_id FROM LibraryEditions WHERE library_id = ? ORDER BY edition_id")
    .all(libraryId()) as Array<{ edition_id: number }>).map((row) => row.edition_id);
}

function curate(): void {
  curateLibrary(db, {
    libraryId: libraryId(),
    providerPriority: ["tidal"],
    acquisitionPlannerVersion: ACQUISITION_PLANNER_VERSION,
    curationVersion: 2,
  });
}

beforeEach(reset);

test("automatic curation off keeps every edition the library already monitors", () => {
  updateConfig("filtering", { enable_redundancy_filter: false });
  const artistId = seedArtist("artist-plain", "Plain");
  seedAlbum({ id: 1, mbid: "rg-plain", artistId, artistMbid: "artist-plain", title: "Plain" });
  seedEdition({ id: 11, mbid: "ed-a", albumId: 1, albumMbid: "rg-plain", artistMbid: "artist-plain", title: "A", monitored: true, representative: true });
  seedEdition({ id: 12, mbid: "ed-b", albumId: 1, albumMbid: "rg-plain", artistMbid: "artist-plain", title: "B", monitored: true });
  seedTrack(11, 111, 501, "Song");
  seedTrack(12, 112, 501, "Song");
  seedMatch(11, 111, 501, PROVIDER_TRACK_MATCHER_VERSION);
  seedMatch(12, 112, 501, PROVIDER_TRACK_MATCHER_VERSION);

  curate();

  assert.deepEqual(monitoredEditions(), [11, 12]);
});

test("a user unmonitor is skipped by the next curation pass", () => {
  const artistId = seedArtist("artist-exclude", "Exclude");
  seedAlbum({ id: 2, mbid: "rg-exclude", artistId, artistMbid: "artist-exclude", title: "Exclude" });
  seedEdition({ id: 21, mbid: "ed-exclude", albumId: 2, albumMbid: "rg-exclude", artistMbid: "artist-exclude", title: "Exclude", monitored: true, representative: true });
  seedTrack(21, 211, 502, "Song");
  seedMatch(21, 211, 502, PROVIDER_TRACK_MATCHER_VERSION);
  curate();
  assert.deepEqual(monitoredEditions(), [21]);

  unmonitorAlbumInLibraries(db, 2, [libraryId()], { actor: "user" });
  curate();

  assert.deepEqual(monitoredEditions(), []);
  assert.equal((db.prepare(`
    SELECT COUNT(*) AS n FROM LibraryUserExclusions
    WHERE release_group_id = 2 AND edition_id IS NULL
  `).get() as { n: number }).n, 1);
});

test("coverage deletes only a file whose recording is already on a monitored edition", async () => {
  updateConfig("monitoring", { remove_unmonitored_files: true });
  const artistId = seedArtist("artist-files", "Files");
  seedAlbum({ id: 3, mbid: "rg-files", artistId, artistMbid: "artist-files", title: "Files" });
  seedEdition({ id: 31, mbid: "ed-kept", albumId: 3, albumMbid: "rg-files", artistMbid: "artist-files", title: "Kept", monitored: true, representative: true });
  seedEdition({ id: 32, mbid: "ed-extra", albumId: 3, albumMbid: "rg-files", artistMbid: "artist-files", title: "Extra" });
  db.prepare("INSERT INTO Recordings (id, mbid, title) VALUES (601, 'rec-601', 'Same'), (602, 'rec-602', 'Other')").run();
  const covered = seedFile({ artistId, albumId: 3, editionId: 31, recordingId: 601, name: "covered-kept" });
  const same = seedFile({ artistId, albumId: 3, editionId: 32, recordingId: 601, name: "covered-extra" });
  const other = seedFile({ artistId, albumId: 3, editionId: 32, recordingId: 602, name: "other-extra" });

  const pruned = await LibraryFilesService.pruneUnmonitoredFiles("artist-files");
  assert.equal(fs.existsSync(covered), true);
  assert.equal(fs.existsSync(same), false);
  assert.equal(fs.existsSync(other), true);
  assert.equal(pruned.deleted, 1);

  await LibraryFilesService.removeFilesUserUnmonitored("rg-files", { libraryIds: [999], editionIds: [32] });
  assert.equal(fs.existsSync(other), true, "an unmonitor in another library leaves it alone");
  await LibraryFilesService.removeFilesUserUnmonitored("rg-files", { libraryIds: [1], editionIds: [32] });
  assert.equal(fs.existsSync(other), false, "a user unmonitor deletes that edition without waiting for coverage");
  assert.equal(fs.existsSync(covered), true);
});

test("switching off one edition says how many files that removed", async () => {
  updateConfig("monitoring", { remove_unmonitored_files: true, recycle_bin_days: 14 });
  const artistId = seedArtist("artist-count", "Count");
  seedAlbum({ id: 5, mbid: "rg-count", artistId, artistMbid: "artist-count", title: "Count" });
  seedEdition({ id: 51, mbid: "ed-stays", albumId: 5, albumMbid: "rg-count", artistMbid: "artist-count", title: "Stays", monitored: true, representative: true });
  seedEdition({ id: 52, mbid: "ed-goes", albumId: 5, albumMbid: "rg-count", artistMbid: "artist-count", title: "Goes", monitored: true });
  db.prepare("INSERT INTO Recordings (id, mbid, title) VALUES (701, 'rec-701', 'One'), (702, 'rec-702', 'Two'), (703, 'rec-703', 'Three')").run();
  const stays = seedFile({ artistId, albumId: 5, editionId: 51, recordingId: 701, name: "count-stays" });
  seedFile({ artistId, albumId: 5, editionId: 52, recordingId: 702, name: "count-goes-1" });
  seedFile({ artistId, albumId: 5, editionId: 52, recordingId: 703, name: "count-goes-2" });

  const { removedFiles, recycleBinDays } = await new LibraryReleaseSelectionService(db)
    .removeEdition({ releaseGroupMbid: "rg-count", libraryId: libraryId(), editionId: 52 });

  assert.deepEqual({ removedFiles, recycleBinDays }, { removedFiles: 2, recycleBinDays: 14 });
  assert.equal(fs.existsSync(stays), true);
});

test("Private Investigations keeps a stale edition and drops a current redundant one", async () => {
  updateConfig("monitoring", { remove_unmonitored_files: true });
  const artistId = seedArtist("artist-pi", "Dire Straits");
  seedAlbum({
    id: 4,
    mbid: "220dac35-0000-4000-8000-000000000001",
    artistId,
    artistMbid: "artist-pi",
    title: "Private Investigations",
    secondary: JSON.stringify(["Compilation"]),
  });
  seedEdition({
    id: 41, mbid: "ff43340e-0000-4000-8000-000000000001", albumId: 4,
    albumMbid: "220dac35-0000-4000-8000-000000000001", artistMbid: "artist-pi",
    title: "Stale", monitored: true,
  });
  seedEdition({
    id: 42, mbid: "bbb594a7-0000-4000-8000-000000000001", albumId: 4,
    albumMbid: "220dac35-0000-4000-8000-000000000001", artistMbid: "artist-pi",
    title: "Selected", monitored: true, representative: true,
  });
  seedEdition({
    id: 43, mbid: "fe7f3a34-0000-4000-8000-000000000001", albumId: 4,
    albumMbid: "220dac35-0000-4000-8000-000000000001", artistMbid: "artist-pi",
    title: "Redundant", monitored: true,
  });
  seedTrack(41, 411, 701, "Private Investigations");
  seedTrack(42, 412, 701, "Private Investigations");
  seedTrack(43, 413, 701, "Private Investigations");
  seedMatch(41, 411, 701, PROVIDER_TRACK_MATCHER_VERSION - 1);
  seedMatch(42, 412, 701, PROVIDER_TRACK_MATCHER_VERSION);
  seedMatch(43, 413, 701, PROVIDER_TRACK_MATCHER_VERSION);
  const staleFile = seedFile({ artistId, albumId: 4, editionId: 41, recordingId: 701, name: "pi-stale" });
  const keptFile = seedFile({ artistId, albumId: 4, editionId: 42, recordingId: 701, name: "pi-kept" });
  const redundantFile = seedFile({ artistId, albumId: 4, editionId: 43, recordingId: 701, name: "pi-redundant" });

  curate();
  const after = monitoredEditions();
  assert.ok(after.includes(41), "a stale automatic match keeps the edition monitored");
  assert.ok(after.includes(42) || after.includes(43));
  assert.equal(after.includes(42) && after.includes(43), false, "one current edition covers the recording");

  await LibraryFilesService.pruneUnmonitoredFiles("artist-pi");
  assert.equal(fs.existsSync(staleFile), true, "stale-match files are not deleted");
  assert.equal(fs.existsSync(keptFile) || fs.existsSync(redundantFile), true);
  const dropped = after.includes(42) ? redundantFile : keptFile;
  assert.equal(fs.existsSync(dropped), false, "the current redundant file goes once the recording is covered");
});

/** Two editions whose "Skateaway" is a 6:40 album version and a 6:19 edit. */
function seedMakingMovies(input: { editItemId: number }): void {
  const artistId = seedArtist("artist-mm", "Dire Straits");
  seedAlbum({ id: 5, mbid: "rg-mm", artistId, artistMbid: "artist-mm", title: "Making Movies" });
  for (const [editionId, mbid] of [[51, "ed-2018"], [52, "ed-2008"]] as const) {
    seedEdition({ id: editionId, mbid, albumId: 5, albumMbid: "rg-mm", artistMbid: "artist-mm", title: "Making Movies" });
  }
  seedTrack(51, 511, 801, "Skateaway");
  seedTrack(52, 512, 802, "Skateaway");
  db.prepare("UPDATE Recordings SET length_ms = 400426, disambiguation = 'original album version' WHERE id = 801").run();
  db.prepare("UPDATE Recordings SET length_ms = 378800, disambiguation = 'shortened album version' WHERE id = 802").run();
  db.prepare("UPDATE Tracks SET length_ms = 400426 WHERE id = 511").run();
  db.prepare("UPDATE Tracks SET length_ms = 378800 WHERE id = 512").run();
  seedMatch(51, 511, 801, PROVIDER_TRACK_MATCHER_VERSION);
  seedMatch(52, 512, 802, PROVIDER_TRACK_MATCHER_VERSION);
  db.prepare("UPDATE ProviderItems SET duration_ms = 397533 WHERE id = 100511").run();
  db.prepare("UPDATE ProviderItems SET duration_ms = 379000 WHERE id = 100512").run();
  db.prepare("UPDATE ProviderEditionMembers SET member_item_id = ? WHERE id = 100512").run(input.editItemId);
  db.prepare("UPDATE ProviderTrackMatches SET provider_track_item_id = ? WHERE id = 100512").run(input.editItemId);
}

test("an edition that would only download the same provider track again is not monitored (#302)", () => {
  seedMakingMovies({ editItemId: 100511 });
  curate();
  assert.deepEqual(monitoredEditions().length, 1);
});

test("one album is kept once, also when the provider has both the long and the short version of a track", () => {
  seedMakingMovies({ editItemId: 100512 });
  curate();
  assert.equal(monitoredEditions().length, 1);
});

test("an edit that is much shorter is other music", () => {
  seedMakingMovies({ editItemId: 100512 });
  db.prepare("UPDATE Recordings SET length_ms = 240000 WHERE id = 802").run();
  db.prepare("UPDATE Tracks SET length_ms = 240000 WHERE id = 512").run();
  curate();
  assert.deepEqual(monitoredEditions(), [51, 52]);
});

test("a single with only a shorter version is kept, unless those are skipped", () => {
  seedMakingMovies({ editItemId: 100512 });
  db.prepare("UPDATE Recordings SET length_ms = 290000 WHERE id = 802").run();
  db.prepare("UPDATE Tracks SET length_ms = 290000 WHERE id = 512").run();
  const artistId = db.prepare("SELECT artist_metadata_id FROM Albums WHERE id = 5").pluck().get() as number;
  seedAlbum({ id: 7, mbid: "rg-skate", artistId, artistMbid: "artist-mm", title: "Skateaway" });
  db.prepare("UPDATE Albums SET primary_type = 'Single' WHERE id = 7").run();
  db.prepare("UPDATE AlbumEditions SET release_group_id = 7, release_group_mbid = 'rg-skate' WHERE id = 52").run();
  curate();
  assert.deepEqual(monitoredEditions(), [51, 52]);

  updateConfig("filtering", { skip_single_versions: true });
  curate();
  assert.deepEqual(monitoredEditions(), [51]);
});

test("without a service to ask, a stereo library does not want an Atmos edition", () => {
  const artistId = seedArtist("artist-un", "Bastille");
  seedAlbum({ id: 6, mbid: "rg-un", artistId, artistMbid: "artist-un", title: "MTV Unplugged" });
  for (const [editionId, mbid] of [[61, "ed-stereo"], [62, "ed-atmos"]] as const) {
    seedEdition({ id: editionId, mbid, albumId: 6, albumMbid: "rg-un", artistMbid: "artist-un", title: "MTV Unplugged" });
  }
  seedTrack(61, 611, 811, "Blame");
  seedTrack(62, 612, 812, "Other Song");
  db.prepare("UPDATE AlbumEditions SET disambiguation = 'Dolby Atmos mix' WHERE id = 62").run();
  curate();
  assert.deepEqual(monitoredEditions(), [61]);
});

// MusicBrainz keeps titles clean and puts "live" in the comment: 34,154 of its
// recordings say it only there and have a sibling of the same title and length.
test("a version named only in the comment keeps recordings apart", () => {
  db.prepare("INSERT INTO Recordings (id, mbid, title, length_ms, disambiguation) VALUES (901, 'c-1', 'Pompeii', 214148, NULL), (902, 'c-2', 'Pompeii', 214148, 'live'), (903, 'c-3', 'Pompeii', 214148, 'dolby atmos mix')").run();
  const { unitByRecording } = loadCoverageUnitsForRecordings(db, [901, 902, 903]);
  assert.notEqual(unitByRecording.get(901), unitByRecording.get(902));
  assert.equal(unitByRecording.get(901), unitByRecording.get(903));
});

test("a version named only on the tracks keeps recordings apart, if every track names it", () => {
  const artistId = seedArtist("artist-t", "Bryan Adams");
  for (const id of [71, 72, 73]) {
    seedAlbum({ id, mbid: `rg-${id}`, artistId, artistMbid: "artist-t", title: `Album ${id}` });
    seedEdition({ id, mbid: `ed-${id}`, albumId: id, albumMbid: `rg-${id}`, artistMbid: "artist-t", title: `Album ${id}` });
  }
  seedTrack(71, 711, 911, "Heaven");
  seedTrack(72, 721, 912, "Heaven");
  const nameTrack = (title: string) => db.prepare("UPDATE Tracks SET title = ? WHERE id = 721").run(title);
  const isOneSong = () => {
    const { unitByRecording } = loadCoverageUnitsForRecordings(db, [911, 912]);
    return unitByRecording.get(911) === unitByRecording.get(912);
  };

  nameTrack("Heaven (live at the Royal Albert Hall 2024)");
  assert.equal(isOneSong(), false);
  nameTrack("Heaven (radio edit)");
  assert.equal(isOneSong(), true, "one release calls an edit what the next calls the song");
  nameTrack("Heaven (live)");
  db.prepare("INSERT INTO Tracks (id, mbid, album_edition_id, release_mbid, recording_id, recording_mbid, medium_position, position, title, length_ms) SELECT 731, 'track-731', 73, 'ed-73', recording_id, recording_mbid, 1, 1, 'Heaven', length_ms FROM Tracks WHERE id = 721").run();
  assert.equal(isOneSong(), true, "the tracks do not agree");
});

test("the recording a shared provider track delivers is found through its track length", () => {
  seedMakingMovies({ editItemId: 100511 });
  db.prepare("UPDATE Recordings SET length_ms = 370000 WHERE id = 801").run();
  const delivered = loadDeliveredRecordings(db, [new Map([[801, 100511]]), new Map([[802, 100511]])]);
  assert.equal(delivered.get(100511), 801);
});

test("a provider track accepted for a much longer recording is the shorter one it also matches", () => {
  seedMakingMovies({ editItemId: 100512 });
  db.prepare("UPDATE ProviderEditionMembers SET member_item_id = 100512 WHERE id = 100511").run();
  db.prepare("UPDATE ProviderTrackMatches SET provider_track_item_id = 100512 WHERE id = 100511").run();
  const delivered = () => loadDeliveredRecordings(db, [new Map([[801, 100512]])]).get(100512);
  assert.equal(delivered(), 802);
  db.prepare("UPDATE ProviderItems SET duration_ms = 330000 WHERE id = 100512").run();
  assert.equal(delivered(), undefined, "the other one does not fit either");
  db.prepare("UPDATE ProviderItems SET duration_ms = 379000 WHERE id = 100512").run();
  db.prepare("UPDATE Recordings SET length_ms = 385000 WHERE id = 801").run();
  db.prepare("UPDATE Tracks SET length_ms = 385000 WHERE recording_id = 801").run();
  assert.equal(delivered(), undefined, "a few seconds do not make it the other one");
});

test("where a recording is found decides whether a few seconds make it another song", () => {
  reset();
  const artistMbid = "33333333-3333-4333-8333-333333333333";
  const artistId = seedArtist(artistMbid, "Cliff Richard");
  const albums = [
    { title: "Cliff", secondary: "[]", length: 120000 },
    { title: "20 Original Greats", secondary: '["Compilation"]', length: 124000 },
    { title: "The Lost Sessions", secondary: '["Compilation"]', length: 124100 },
    { title: "The Final Reunion", secondary: '["Live"]', length: 124200 },
  ];
  albums.forEach(({ title, secondary, length }, index) => {
    const id = 7001 + index;
    seedAlbum({ id, mbid: `rg-${id}`, artistId, artistMbid, title, secondary });
    seedEdition({ id, mbid: `rel-${id}`, albumId: id, albumMbid: `rg-${id}`, artistMbid, title });
    seedTrack(id, id, id, "Mean Streak");
    db.prepare("UPDATE Recordings SET length_ms = ? WHERE id = ?").run(length, id);
    db.prepare("UPDATE Tracks SET length_ms = ? WHERE id = ?").run(length, id);
  });
  const unitsWith = (other: number) => loadCoverageUnitsForRecordings(db, [7001, other]).unitByRecording;
  assert.equal(unitsWith(7002).get(7002), 7001);
  assert.equal(unitsWith(7003).get(7003), 7003);
  assert.equal(unitsWith(7004).get(7004), 7004);
});

test("a compilation or single is not kept for a live song when live is off", () => {
  updateConfig("filtering", { include_live: true });
  const artistMbid = "artist-live";
  const artistId = seedArtist(artistMbid, "Live");
  const seed = (id: number, title: string, songs: Array<[number, string]>, secondary?: string) => {
    seedAlbum({ id, mbid: `rg-${id}`, artistId, artistMbid, title, secondary });
    seedEdition({ id, mbid: `rel-${id}`, albumId: id, albumMbid: `rg-${id}`, artistMbid, title });
    songs.forEach(([recordingId, song], index) => {
      const trackId = id * 10 + index;
      seedTrack(id, trackId, recordingId, song, index + 1);
      seedMatch(id, trackId, recordingId, PROVIDER_TRACK_MATCHER_VERSION);
    });
  };
  seed(8001, "Album", [[8101, "Song"]]);
  seed(8002, "Best Of", [[8101, "Song"], [8102, "Song (live)"]], '["Compilation"]');
  seed(8003, "Rarities", [[8101, "Song"], [8103, "Another"]], '["Compilation"]');

  curate();
  assert.deepEqual(monitoredEditions(), [8001, 8002, 8003]);

  updateConfig("filtering", { include_live: false });
  curate();
  updateConfig("filtering", { include_live: true });
  assert.deepEqual(monitoredEditions(), [8001, 8003]);
});

test("two artists on an album share the edition that has everything", () => {
  const [tony, gaga] = ["artist-tony", "artist-gaga"].map((mbid) => ({ mbid, id: seedArtist(mbid, mbid) }));
  const songs = { cheek: [8501, "Cheek to Cheek"], bang: [8502, "Bang Bang"] } as const;
  const seed = (editionId: number, albumId: number, title: string, on: ReadonlyArray<readonly [number, string]>, artists: ReadonlyArray<{ id: number }>) => {
    seedEdition({ id: editionId, mbid: `rel-${editionId}`, albumId, albumMbid: `rg-${albumId}`, artistMbid: tony.mbid, title });
    on.forEach(([recordingId, song], index) => {
      seedTrack(editionId, editionId * 10 + index, recordingId, song, index + 1);
      seedMatch(editionId, editionId * 10 + index, recordingId, PROVIDER_TRACK_MATCHER_VERSION);
    });
    artists.forEach(({ id }, ordinal) => db.prepare(
      "INSERT INTO ReleaseArtistCredits (edition_id, artist_id, ordinal, credited_name, join_phrase) VALUES (?, ?, ?, 'x', '')",
    ).run(editionId, id, ordinal));
  };
  seedAlbum({ id: 8401, mbid: "rg-8401", artistId: tony.id, artistMbid: tony.mbid, title: "Cheek to Cheek" });
  seedAlbum({ id: 8402, mbid: "rg-8402", artistId: tony.id, artistMbid: tony.mbid, title: "Duets" });
  seed(8411, 8401, "Cheek to Cheek", [songs.cheek], [tony, gaga]);
  seed(8412, 8401, "チーク・トゥ・チーク", [songs.cheek, songs.bang], [tony, gaga]);
  seed(8421, 8402, "Duets", [songs.bang, [8503, "Body and Soul"]], [tony]);

  curate();
  assert.deepEqual(monitoredEditions(), [8412, 8421]);
});

test("a compilation that leaves says on which albums its songs are", () => {
  const leaving = (albums: Array<{ title: string; songs: number[] }>): string | null => {
    reset();
    const artistId = seedArtist("artist-hits", "Hits");
    let trackId = 1;
    const seed = (id: number, title: string, songs: number[], hits: boolean) => {
      seedAlbum({ id, mbid: `group-${id}`, artistId, artistMbid: "artist-hits", title, secondary: hits ? '["Compilation"]' : undefined });
      seedEdition({ id: id * 10, mbid: `edition-${id}`, albumId: id, albumMbid: `group-${id}`, artistMbid: "artist-hits", title, monitored: hits, representative: hits });
      songs.forEach((song, index) => {
        seedTrack(id * 10, trackId, song, `Song ${song}`, index + 1);
        seedMatch(id * 10, trackId, song, PROVIDER_TRACK_MATCHER_VERSION);
        trackId += 1;
      });
    };
    seed(1, "Greatest Hits", albums.flatMap((album) => album.songs), true);
    albums.forEach((album, index) => seed(index + 2, album.title, album.songs, false));
    curate();
    assert.deepEqual(monitoredEditions(), albums.map((_, index) => (index + 2) * 10));
    return albumDecisionView(db, "group-1").label;
  };
  const debut = { title: "Debut", songs: [1, 2, 3] };
  const second = { title: "Second", songs: [4, 5] };
  const third = { title: "Third", songs: [6] };
  assert.equal(leaving([debut]), "Unmonitored by curation: its songs are on Debut");
  assert.equal(leaving([second, debut]), "Unmonitored by curation: its songs are on Debut and Second");
  assert.equal(leaving([third, second, debut]), "Unmonitored by curation: its songs are on Debut and 2 other albums");
});

test("a single that was never monitored is marked too, until its album is gone", () => {
  const artistId = seedArtist("artist-single", "Single");
  const seed = (id: number, title: string, songs: number[], type: string) => {
    seedAlbum({ id, mbid: `group-${id}`, artistId, artistMbid: "artist-single", title });
    db.prepare("UPDATE Albums SET primary_type = ? WHERE id = ?").run(type, id);
    seedEdition({ id: id * 10, mbid: `edition-${id}`, albumId: id, albumMbid: `group-${id}`, artistMbid: "artist-single", title });
    songs.forEach((song, index) => {
      seedTrack(id * 10, id * 100 + index, song, `Song ${song}`, index + 1);
      seedMatch(id * 10, id * 100 + index, song, PROVIDER_TRACK_MATCHER_VERSION);
    });
  };
  seed(1, "First Taste", [1], "Single");
  seed(2, "The Album", [1, 2], "Album");
  curate();
  assert.deepEqual(monitoredEditions(), [20]);
  assert.equal(albumDecisionView(db, "group-1").label, "Unmonitored by curation: its songs are on The Album");

  db.prepare("INSERT INTO LibraryUserExclusions (library_id, release_group_id, edition_id) SELECT library_id, 2, NULL FROM LibraryEditions").run();
  curate();
  assert.notEqual(albumDecisionView(db, "group-1").label, "Unmonitored by curation: its songs are on The Album");
});

test("on a compilation only the artist's own songs count", () => {
  const curatedWith = (input: { secondary: string; mixer?: "guest"; onTheCover?: boolean; guestSongs: number[]; otherSongs?: number[]; album: number[] }): number[] => {
    reset();
    const other = { mbid: "artist-other", id: Number(db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('artist-other', 'Other')").run().lastInsertRowid) };
    const guest = { mbid: "artist-guest", id: seedArtist("artist-guest", "Guest") };
    const seed = (id: number, owner: { id: number; mbid: string }, songs: number[], secondary?: string) => {
      seedAlbum({ id, mbid: `group-${id}`, artistId: owner.id, artistMbid: owner.mbid, title: `Album ${id}`, secondary });
      seedEdition({ id: id * 10, mbid: `edition-${id}`, albumId: id, albumMbid: `group-${id}`, artistMbid: owner.mbid, title: `Album ${id}` });
      songs.forEach((song, index) => {
        const trackId = id * 100 + index;
        seedTrack(id * 10, trackId, song, `Song ${song}`, index + 1);
        seedMatch(id * 10, trackId, song, PROVIDER_TRACK_MATCHER_VERSION);
        for (const [artist, theirs] of [[guest, input.guestSongs], [other, input.otherSongs ?? []]] as const) {
          if (!theirs.includes(song)) continue;
          db.prepare("INSERT INTO TrackArtistCredits (track_id, artist_id, ordinal, credited_name, join_phrase) VALUES (?, ?, 0, 'x', '')").run(trackId, artist.id);
        }
      });
    };
    seed(1, input.mixer ? guest : other, [1, 2, 3], input.secondary);
    if (input.onTheCover) {
      [other, guest].forEach(({ id }, ordinal) => db.prepare(
        "INSERT INTO ReleaseArtistCredits (edition_id, artist_id, ordinal, credited_name, join_phrase) VALUES (10, ?, ?, 'x', '')",
      ).run(id, ordinal));
    }
    seed(2, guest, input.album);
    curate();
    return monitoredEditions();
  };
  const compilation = '["Compilation"]';
  assert.deepEqual(curatedWith({ secondary: compilation, guestSongs: [1], album: [1] }), [20], "the duet is on their own album too");
  assert.deepEqual(curatedWith({ secondary: compilation, guestSongs: [1], album: [4] }), [10, 20], "the duet is nowhere else");
  assert.deepEqual(curatedWith({ secondary: compilation, onTheCover: true, guestSongs: [1], otherSongs: [2, 3], album: [1] }), [20], "a split album, with the songs of the other half");
  assert.deepEqual(curatedWith({ secondary: compilation, onTheCover: true, guestSongs: [1], album: [1] }), [10, 20], "an orchestra that is named on one track plays on all of them");
  assert.deepEqual(curatedWith({ secondary: compilation, onTheCover: true, guestSongs: [], otherSongs: [1, 2, 3], album: [4] }), [10, 20], "an orchestra named on the cover only");
  assert.deepEqual(curatedWith({ secondary: '["DJ-mix"]', mixer: "guest", guestSongs: [1], album: [1] }), [10, 20], "their own mix");
});

test("an album is not kept for a song of another artist that the library already has", () => {
  const curatedWith = (input: { solo: number[]; collection: number[]; creditedOnRecording?: boolean }): number[] => {
    reset();
    const solo = { mbid: "artist-solo", id: seedArtist("artist-solo", "Solo") };
    const band = { mbid: "artist-band", id: seedArtist("artist-band", "Band") };
    const seed = (id: number, owner: { id: number; mbid: string }, songs: number[]) => {
      seedAlbum({ id, mbid: `group-${id}`, artistId: owner.id, artistMbid: owner.mbid, title: `Album ${id}` });
      seedEdition({ id: id * 10, mbid: `edition-${id}`, albumId: id, albumMbid: `group-${id}`, artistMbid: owner.mbid, title: `Album ${id}` });
      songs.forEach((song, index) => {
        seedTrack(id * 10, id * 100 + index, song, `Song ${song}`, index + 1);
        seedMatch(id * 10, id * 100 + index, song, PROVIDER_TRACK_MATCHER_VERSION);
        if (song >= 90) return; // a song of somebody nobody follows
        const artist = song < 10 ? band : solo;
        if (input.creditedOnRecording) {
          db.prepare("UPDATE Recordings SET artist_metadata_id = ? WHERE id = ?").run(artist.id, song);
          return;
        }
        db.prepare("INSERT INTO TrackArtistCredits (track_id, artist_id, ordinal, credited_name, join_phrase) VALUES (?, ?, 0, 'x', '')")
          .run(id * 100 + index, artist.id);
      });
    };
    seed(1, solo, input.solo);
    seed(2, band, [1, 2, 3, 5]);
    seed(3, band, input.collection);
    curate();
    const together = monitoredEditions();
    // The live server curates one artist at a time, so the other artist's albums then come from the library.
    const bandInLibrary = db.prepare("SELECT id FROM LibraryArtists WHERE library_id = ? AND artist_metadata_id = ?").pluck().get(libraryId(), band.id) as number;
    curateLibrary(db, {
      libraryId: libraryId(), curationVersion: 1, acquisitionPlannerVersion: ACQUISITION_PLANNER_VERSION,
      providerPriority: ["tidal"], scope: { libraryArtistIds: [bandInLibrary] },
    });
    assert.deepEqual(monitoredEditions(), together);
    return together;
  };
  assert.deepEqual(curatedWith({ solo: [10, 11], collection: [1, 2, 10] }), [10, 20], "the solo song is on the solo album");
  assert.deepEqual(curatedWith({ solo: [10, 11], collection: [1, 2, 10], creditedOnRecording: true }), [10, 20], "MusicBrainz names the artist on the recording only");
  assert.deepEqual(curatedWith({ solo: [11], collection: [1, 2, 10] }), [10, 20, 30], "the solo song is nowhere else");
  assert.deepEqual(curatedWith({ solo: [10, 11], collection: [1, 2, 4, 10] }), [10, 20, 30], "a song of the band is nowhere else");
  assert.deepEqual(curatedWith({ solo: [10, 90], collection: [1, 2, 90] }), [10, 20, 30], "the other album could go for this one too");
  assert.deepEqual(curatedWith({ solo: [10, 11], collection: [10, 11] }), [10, 20, 30], "an album with no song of the band by name");
});

test("isCurrent skips staleFileEditions when evaluatedEditionIds is empty and detects newly stale monitored editions", async () => {
  const { LibraryCurationService } = await import("./library-curation-service.js");
  const artistWithStale = seedArtist("artist-stale-check", "Stale Artist");
  seedAlbum({ id: 901, mbid: "rg-stale-check", artistId: artistWithStale, artistMbid: "artist-stale-check", title: "Stale Album" });
  seedEdition({
    id: 9011, mbid: "ed-stale-check", albumId: 901, albumMbid: "rg-stale-check",
    artistMbid: "artist-stale-check", title: "Stale Edition", monitored: true, representative: true,
  });
  seedTrack(9011, 90111, 9501, "Stale Track");
  seedMatch(9011, 90111, 9501, PROVIDER_TRACK_MATCHER_VERSION - 1);

  const emptyArtistId = seedArtist("artist-empty-scope", "Empty Artist");
  const emptyLibArtistId = db.prepare(`
    SELECT id FROM LibraryArtists WHERE library_id = ? AND artist_metadata_id = ?
  `).pluck().get(libraryId(), emptyArtistId) as number;
  const staleLibArtistId = db.prepare(`
    SELECT id FROM LibraryArtists WHERE library_id = ? AND artist_metadata_id = ?
  `).pluck().get(libraryId(), artistWithStale) as number;

  const curation = new LibraryCurationService(db);
  // Empty artist scope has evaluatedEditionIds = [].
  const emptyPass = curation.decideCuration({
    libraryId: libraryId(),
    curationVersion: 1,
    providerPriority: ["tidal"],
    scope: { libraryArtistIds: [emptyLibArtistId] },
  });
  assert.ok(emptyPass);
  assert.deepEqual(emptyPass.evaluatedEditionIds, []);
  assert.equal(curation.isCurrent(emptyPass), true);

  // Scoped artist without a TrackFile yet: pass is current before file lands, invalid once stale file lands.
  const stalePass = curation.decideCuration({
    libraryId: libraryId(),
    curationVersion: 1,
    providerPriority: ["tidal"],
    scope: { libraryArtistIds: [staleLibArtistId] },
  });
  assert.ok(stalePass);
  assert.equal(stalePass.staleFileEditionIds.size, 0);
  assert.equal(curation.isCurrent(stalePass), true);

  seedFile({ artistId: artistWithStale, albumId: 901, editionId: 9011, recordingId: 9501, name: "stale-arrived" });
  assert.equal(curation.isCurrent(stalePass), false, "newly landed TrackFile on stale edition invalidates pass");
  assert.equal(curation.isCurrent(emptyPass), true, "unrelated empty scope remains current without scanning stale files");
});
