import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { seedSelectedAcquisitionPlan } from "../../test-support/acquisition-plan-fixture.js";
import { parseAlbumContract } from "../../contracts/catalog.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-mb-release-group-read-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let readServiceModule: typeof import("./musicbrainz-release-group-read-service.js");

before(async () => {
  dbModule = await import("../../database.js");
  dbModule.initDatabase();
  readServiceModule = await import("./musicbrainz-release-group-read-service.js");
});

beforeEach(() => {
  dbModule.db.prepare("DELETE FROM TrackFiles").run();
  dbModule.db.prepare("DELETE FROM AcquisitionPlanTracks").run();
  dbModule.db.prepare("DELETE FROM AcquisitionPlanSources").run();
  // Release the deferred plan reference before its rows go.
  dbModule.db.prepare("UPDATE LibraryEditions SET preferred_plan_key = NULL").run();
  dbModule.db.prepare("DELETE FROM AcquisitionPlans").run();
  dbModule.db.prepare("DELETE FROM LibraryCurationOutcomes").run();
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
  dbModule.db.prepare("DELETE FROM ArtistReleaseGroups").run();
  dbModule.db.prepare("DELETE FROM LibraryArtists").run();
  dbModule.db.prepare("DELETE FROM Albums").run();  dbModule.db.prepare("DELETE FROM ArtistMetadata").run();
});

function hydrateCanonicalForeignKeys(releaseGroupMbid: string): void {
  const { db } = dbModule;
  db.prepare(`
    UPDATE Albums
    SET artist_metadata_id = (
      SELECT id FROM ArtistMetadata WHERE mbid = Albums.artist_mbid
    )
    WHERE mbid = ?
  `).run(releaseGroupMbid);
  db.prepare(`
    UPDATE AlbumEditions
    SET
      release_group_id = (
        SELECT id FROM Albums WHERE mbid = AlbumEditions.release_group_mbid
      ),
      artist_metadata_id = (
        SELECT id FROM ArtistMetadata WHERE mbid = AlbumEditions.artist_mbid
      )
    WHERE release_group_mbid = ?
  `).run(releaseGroupMbid);
  db.prepare(`
    UPDATE Tracks
    SET
      album_edition_id = (
        SELECT id FROM AlbumEditions WHERE mbid = Tracks.release_mbid
      ),
      recording_id = (
        SELECT id FROM Recordings WHERE mbid = Tracks.recording_mbid
      )
    WHERE release_mbid IN (
      SELECT mbid FROM AlbumEditions WHERE release_group_mbid = ?
    )
  `).run(releaseGroupMbid);
}

function selectLibraryRelease(
  releaseGroupMbid: string,
  releaseMbid: string,
  libraryClass: "stereo" | "spatial" = "stereo",
): number {
  const { db } = dbModule;
  db.prepare(`
    INSERT OR IGNORE INTO MetadataProfiles (name, release_type_policy)
    VALUES ('Read Service Test', '{}')
  `).run();
  if (libraryClass === "spatial") {
    db.prepare(`
      INSERT OR IGNORE INTO quality_profiles (
        name, cutoff, items, allowed_source_formats, preference_order
      ) VALUES ('Read Service Spatial', 'DOLBY_ATMOS', '["DOLBY_ATMOS"]', '["spatial"]', '["spatial"]')
    `).run();
  }
  const metadataProfile = db.prepare(`
    SELECT id FROM MetadataProfiles WHERE name = 'Read Service Test'
  `).get() as { id: number };
  const qualityProfile = db.prepare(`
    SELECT id
    FROM quality_profiles
    WHERE ${libraryClass === "spatial"
      ? "name = 'Read Service Spatial'"
      : "COALESCE(allowed_source_formats, '[]') NOT LIKE '%spatial%'"}
    ORDER BY id
    LIMIT 1
  `).get() as { id: number };
  const libraryName = `Read ${libraryClass} ${releaseGroupMbid}`;
  db.prepare(`
    INSERT OR IGNORE INTO Libraries (
      name, root_path, metadata_profile_id, quality_profile_id
    ) VALUES (?, ?, ?, ?)
  `).run(
    libraryName,
    path.join(tempDir, "libraries", libraryClass, releaseGroupMbid),
    metadataProfile.id,
    qualityProfile.id,
  );
  const library = db.prepare("SELECT id FROM Libraries WHERE name = ?")
    .get(libraryName) as { id: number };
  const releaseGroup = db.prepare("SELECT id FROM Albums WHERE mbid = ?")
    .get(releaseGroupMbid) as { id: number };
  const release = db.prepare("SELECT id FROM AlbumEditions WHERE mbid = ?")
    .get(releaseMbid) as { id: number };
  db.prepare(`
    INSERT INTO LibraryAlbums (
      library_id, release_group_id, selection_mode, locked, reason, curation_version
    ) VALUES (?, ?, 'auto', 0, 'test', 1)
  `).run(library.id, releaseGroup.id);
  return (db.prepare(`
    INSERT INTO LibraryEditions (
      library_id, edition_id, selection_mode, reason, curation_version
    ) VALUES (?, ?, 'auto', 'test', 1)
    RETURNING id
  `).get(library.id, release.id) as { id: number }).id;
}

function insertAcceptedReleaseMatch(
  releaseMbid: string,
  provider: string,
  providerId: string,
  title: string,
  providerUrl: string | null = null,
): { providerItemId: number; releaseMatchId: number } {
  const { db } = dbModule;
  const providerItem = db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title, provider_url
    ) VALUES (?, 'release', ?, ?, ?)
    RETURNING id
  `).get(provider, providerId, title, providerUrl) as { id: number };
  const release = db.prepare("SELECT id FROM AlbumEditions WHERE mbid = ?")
    .get(releaseMbid) as { id: number };
  const releaseMatch = db.prepare(`
    INSERT INTO ProviderEditionMatches (
      provider_edition_item_id, edition_id, relation, match_state,
      decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, 'exact', 'accepted', 'automatic', 1, 'test', 1)
    RETURNING id
  `).get(providerItem.id, release.id) as { id: number };
  return {
    providerItemId: providerItem.id,
    releaseMatchId: releaseMatch.id,
  };
}

after(() => {
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("album versions expose provider offers for all compatible MusicBrainz releases", async () => {
  const artistMbid = "artist-mbid-bastille";
  const releaseGroupMbid = "release-group-gmtf";
  const standardReleaseMbid = "release-gmtf-standard";
  const deluxeReleaseMbid = "release-gmtf-deluxe";
  const expandedReleaseMbid = "release-gmtf-expanded";

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run(artistMbid, "Bastille");
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type, first_release_date)
    VALUES (?, ?, ?, ?, ?)
  `).run(
    releaseGroupMbid,
    artistMbid,
    "Give Me the Future",
    "Album",
    "2022-02-04",
  );
  const insertRelease = dbModule.db.prepare(`
    INSERT INTO AlbumEditions (
      mbid, release_group_mbid, artist_mbid, title, status, country, date, media_count, track_count, disambiguation
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertRelease.run(
    standardReleaseMbid,
    releaseGroupMbid,
    artistMbid,
    "Give Me the Future",
    "Official",
    JSON.stringify(["XW"]),
    "2022-02-04",
    1,
    13,
    "explicit",
  );
  insertRelease.run(
    deluxeReleaseMbid,
    releaseGroupMbid,
    artistMbid,
    "Give Me the Future",
    "Official",
    JSON.stringify(["XW"]),
    "2022-02-07",
    2,
    17,
    "deluxe edition - explicit",
  );
  insertRelease.run(
    expandedReleaseMbid,
    releaseGroupMbid,
    artistMbid,
    "Give Me the Future + Dreams of the Past",
    "Official",
    JSON.stringify(["XW"]),
    "2022-08-26",
    3,
    27,
    "explicit",
  );
  hydrateCanonicalForeignKeys(releaseGroupMbid);
  insertAcceptedReleaseMatch(
    standardReleaseMbid,
    "tidal",
    "tidal-standard",
    "Give Me The Future",
  );
  insertAcceptedReleaseMatch(
    deluxeReleaseMbid,
    "tidal",
    "tidal-deluxe",
    "Give Me The Future (Deluxe Edition)",
  );
  insertAcceptedReleaseMatch(
    expandedReleaseMbid,
    "tidal",
    "tidal-expanded",
    "Give Me The Future + Dreams Of The Past",
  );
  const versions = await readServiceModule.MusicBrainzReleaseGroupReadService.getVersions(releaseGroupMbid);
  const providersByRelease = new Map(versions.map((version) => [version.id, version.stereo_provider_id]));

  assert.equal(providersByRelease.get(standardReleaseMbid), "tidal-standard");
  assert.equal(providersByRelease.get(deluxeReleaseMbid), "tidal-deluxe");
  assert.equal(providersByRelease.get(expandedReleaseMbid), "tidal-expanded");

  selectLibraryRelease(releaseGroupMbid, deluxeReleaseMbid);
  const selectedVersions = await readServiceModule.MusicBrainzReleaseGroupReadService.getVersions(releaseGroupMbid);
  const monitoredByRelease = new Map(selectedVersions.map((version) => [version.id, version.is_monitored]));
  assert.equal(monitoredByRelease.get(standardReleaseMbid), false);
  assert.equal(monitoredByRelease.get(deluxeReleaseMbid), true);
  assert.equal(monitoredByRelease.get(expandedReleaseMbid), false);
});

test("album tracks attach library files by recording MBID when track MBIDs differ across releases", async () => {
  const artistMbid = "artist-mbid-frank";
  const releaseGroupMbid = "release-group-frank";
  const stereoReleaseMbid = "release-frank-deluxe";
  const spatialReleaseMbid = "release-frank-atmos";
  const stereoTrackMbid = "track-frank-stereo-rehab";
  const spatialTrackMbid = "track-frank-spatial-rehab";
  const recordingMbid = "recording-frank-rehab";

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run(artistMbid, "Amy Winehouse");
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type, first_release_date)
    VALUES (?, ?, ?, ?, ?)
  `).run(releaseGroupMbid, artistMbid, "Frank", "Album", "2006-10-20");

  const insertRelease = dbModule.db.prepare(`
    INSERT INTO AlbumEditions (
      mbid, release_group_mbid, artist_mbid, title, status, date, media_count, track_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertRelease.run(
    stereoReleaseMbid,
    releaseGroupMbid,
    artistMbid,
    "Frank (Deluxe Edition)",
    "Official",
    "2008-05-12",
    2,
    31,
  );
  insertRelease.run(
    spatialReleaseMbid,
    releaseGroupMbid,
    artistMbid,
    "Frank (Apple Digital Master)",
    "Official",
    "2021-10-29",
    1,
    16,
  );

  dbModule.db.prepare(`
    INSERT INTO Recordings (mbid, title, length_ms)
    VALUES (?, ?, ?)
  `).run(recordingMbid, "Rehab", 214000);

  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, number, title, length_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(stereoTrackMbid, stereoReleaseMbid, recordingMbid, 1, 1, "1", "Rehab", 214000);

  dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid,
      canonical_track_mbid, canonical_recording_mbid, library_slot, file_path, relative_path,
      library_root, filename, extension, file_type, quality
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    (dbModule.db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = ?").get(artistMbid) as { id: number }).id,
    artistMbid,
    releaseGroupMbid,
    spatialReleaseMbid,
    spatialTrackMbid,
    recordingMbid,
    "spatial",
    "/library/spatial/Amy Winehouse/Rehab.m4a",
    "Amy Winehouse/Rehab.m4a",
    "/library/spatial",
    "Rehab.m4a",
    ".m4a",
    "track",
    "DOLBY_ATMOS",
  );
  hydrateCanonicalForeignKeys(releaseGroupMbid);
  selectLibraryRelease(releaseGroupMbid, stereoReleaseMbid);

  const tracks = await readServiceModule.MusicBrainzReleaseGroupReadService.getTracks(releaseGroupMbid);

  assert.equal(tracks.length, 1);
  assert.equal(tracks[0].musicbrainz_track_id, stereoTrackMbid);
  assert.equal(tracks[0].musicbrainz_recording_id, recordingMbid);
  assert.equal(tracks[0].files.length, 1);
  assert.equal(tracks[0].files[0]?.library_slot, "spatial");
  assert.equal(tracks[0].files[0]?.canonical_track_mbid, spatialTrackMbid);
  assert.equal(tracks[0].files[0]?.canonical_recording_mbid, recordingMbid);
  assert.equal(tracks[0].downloaded, true);
});

test("album tracks show one stereo file per recording, not every sibling edition copy", async () => {
  const artistMbid = "artist-mbid-bad-blood-files";
  const releaseGroupMbid = "release-group-bad-blood-files";
  const dutchReleaseMbid = "release-bad-blood-dutch";
  const anniversaryReleaseMbid = "release-bad-blood-x";
  const hiresReleaseMbid = "release-bad-blood-2014";
  const dutchTrackMbid = "track-oblivion-dutch";
  const anniversaryTrackMbid = "track-oblivion-x";
  const hiresTrackMbid = "track-oblivion-2014";
  const recordingMbid = "recording-oblivion";

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run(artistMbid, "Bastille");
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type, first_release_date)
    VALUES (?, ?, ?, ?, ?)
  `).run(releaseGroupMbid, artistMbid, "Bad Blood", "Album", "2013-03-04");

  const insertRelease = dbModule.db.prepare(`
    INSERT INTO AlbumEditions (
      mbid, release_group_mbid, artist_mbid, title, status, date, media_count, track_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertRelease.run(dutchReleaseMbid, releaseGroupMbid, artistMbid, "All This Bad Blood", "Official", "2012-04-27", 1, 1);
  insertRelease.run(anniversaryReleaseMbid, releaseGroupMbid, artistMbid, "Bad Blood X", "Official", "2023-07-14", 1, 1);
  insertRelease.run(hiresReleaseMbid, releaseGroupMbid, artistMbid, "All This Bad Blood (2014)", "Official", "2014-06-06", 1, 1);

  dbModule.db.prepare("INSERT INTO Recordings (mbid, title, length_ms) VALUES (?, ?, ?)")
    .run(recordingMbid, "Oblivion", 196000);

  const insertTrack = dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, number, title, length_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertTrack.run(dutchTrackMbid, dutchReleaseMbid, recordingMbid, 1, 8, "8", "Oblivion", 196000);
  insertTrack.run(anniversaryTrackMbid, anniversaryReleaseMbid, recordingMbid, 1, 9, "9", "Oblivion", 196000);
  insertTrack.run(hiresTrackMbid, hiresReleaseMbid, recordingMbid, 1, 8, "8", "Oblivion", 196000);

  const insertFile = dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid,
      canonical_track_mbid, canonical_recording_mbid, library_slot, file_path, relative_path,
      library_root, filename, extension, file_type, quality
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertFile.run(
    (dbModule.db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = ?").get(artistMbid) as { id: number }).id, artistMbid, releaseGroupMbid, anniversaryReleaseMbid, anniversaryTrackMbid, recordingMbid,
    "stereo", "/library/stereo/Bad Blood X/Oblivion.m4a", "Bad Blood X/Oblivion.m4a",
    "/library/stereo", "Oblivion.m4a", ".m4a", "track", "LOSSLESS",
  );
  insertFile.run(
    (dbModule.db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = ?").get(artistMbid) as { id: number }).id, artistMbid, releaseGroupMbid, hiresReleaseMbid, hiresTrackMbid, recordingMbid,
    "stereo", "/library/stereo/All This Bad Blood/Oblivion.flac", "All This Bad Blood/Oblivion.flac",
    "/library/stereo", "Oblivion.flac", ".flac", "track", "HIRES_LOSSLESS",
  );
  hydrateCanonicalForeignKeys(releaseGroupMbid);
  selectLibraryRelease(releaseGroupMbid, dutchReleaseMbid);

  const dutchTracks = await readServiceModule.MusicBrainzReleaseGroupReadService.getTracks(releaseGroupMbid);
  assert.equal(dutchTracks.length, 1);
  assert.equal(dutchTracks[0].files.filter((file) => file.file_type === "track").length, 1);
  assert.equal(dutchTracks[0].files[0]?.quality, "HIRES_LOSSLESS");

  const anniversaryEditionId = (
    dbModule.db.prepare("SELECT id FROM AlbumEditions WHERE mbid = ?").get(anniversaryReleaseMbid) as { id: number }
  ).id;
  const anniversaryTracks = await readServiceModule.MusicBrainzReleaseGroupReadService.getEditionTracks(
    releaseGroupMbid,
    anniversaryEditionId,
  );
  assert.equal(anniversaryTracks[0].files.filter((file) => file.file_type === "track").length, 1);
  assert.equal(anniversaryTracks[0].files[0]?.quality, "LOSSLESS");
  assert.equal(anniversaryTracks[0].files[0]?.canonical_release_mbid, anniversaryReleaseMbid);
});

/**
 * The track-list tab strip asks for one edition at a time, so the read has to
 * answer for the edition named — not for whichever one the library prefers.
 */
test("edition-scoped tracks answer for the edition asked for, complete", async () => {
  const artistMbid = "artist-mbid-tabs";
  const releaseGroupMbid = "release-group-tabs";
  const standardMbid = "release-tabs-standard";
  const deluxeMbid = "release-tabs-deluxe";

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run(artistMbid, "Dire Straits");
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type, first_release_date)
    VALUES (?, ?, ?, ?, ?)
  `).run(releaseGroupMbid, artistMbid, "Making Movies", "Album", "1980-10-17");

  const insertRelease = dbModule.db.prepare(`
    INSERT INTO AlbumEditions (
      mbid, release_group_mbid, artist_mbid, title, status, date, media_count, track_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertRelease.run(standardMbid, releaseGroupMbid, artistMbid, "Making Movies",
    "Official", "1980-10-17", 1, 2);
  insertRelease.run(deluxeMbid, releaseGroupMbid, artistMbid, "Making Movies (Deluxe)",
    "Official", "1996-01-01", 1, 3);

  const insertRecording = dbModule.db.prepare(
    "INSERT INTO Recordings (mbid, title, length_ms) VALUES (?, ?, ?)",
  );
  const insertTrack = dbModule.db.prepare(`
    INSERT INTO Tracks (
      mbid, release_mbid, recording_mbid, medium_position, position, number, title, length_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const [index, title] of ["Tunnel of Love", "Romeo and Juliet"].entries()) {
    insertRecording.run(`recording-tabs-${index}`, title, 200000);
    insertTrack.run(`track-tabs-standard-${index}`, standardMbid, `recording-tabs-${index}`,
      1, index + 1, String(index + 1), title, 200000);
    insertTrack.run(`track-tabs-deluxe-${index}`, deluxeMbid, `recording-tabs-${index}`,
      1, index + 1, String(index + 1), title, 200000);
  }
  // A recording only the deluxe carries, and which no provider offers.
  insertRecording.run("recording-tabs-exclusive", "Les Boys", 250000);
  insertTrack.run("track-tabs-deluxe-2", deluxeMbid, "recording-tabs-exclusive",
    1, 3, "3", "Les Boys", 250000);

  hydrateCanonicalForeignKeys(releaseGroupMbid);
  // The library prefers the standard edition; the deluxe tab must not inherit
  // that preference.
  selectLibraryRelease(releaseGroupMbid, standardMbid);

  const editionId = (dbModule.db.prepare("SELECT id FROM AlbumEditions WHERE mbid = ?")
    .get(deluxeMbid) as { id: number }).id;
  const deluxeTracks = await readServiceModule.MusicBrainzReleaseGroupReadService
    .getEditionTracks(releaseGroupMbid, editionId);

  assert.deepEqual(
    deluxeTracks.map((track) => track.title),
    ["Tunnel of Love", "Romeo and Juliet", "Les Boys"],
    "the deluxe list is the deluxe edition's, complete and in canonical order",
  );

  const standardEditionId = (dbModule.db.prepare("SELECT id FROM AlbumEditions WHERE mbid = ?")
    .get(standardMbid) as { id: number }).id;
  const standardTracks = await readServiceModule.MusicBrainzReleaseGroupReadService
    .getEditionTracks(releaseGroupMbid, standardEditionId);
  assert.deepEqual(standardTracks.map((track) => track.title),
    ["Tunnel of Love", "Romeo and Juliet"]);

  // An edition id belonging to a different album is not this album's business.
  assert.deepEqual(
    await readServiceModule.MusicBrainzReleaseGroupReadService
      .getEditionTracks(releaseGroupMbid, 99999),
    [],
  );
});

test("single release group does not inherit album files by shared recording MBID", async () => {
  const artistMbid = "artist-mbid-amy";
  const albumReleaseGroupMbid = "release-group-back-to-black";
  const singleReleaseGroupMbid = "release-group-rehab-single";
  const albumReleaseMbid = "release-back-to-black";
  const singleReleaseMbid = "release-rehab-single";
  const albumTrackMbid = "track-btb-rehab";
  const singleTrackMbid = "track-rehab-single";
  const recordingMbid = "recording-rehab-shared";

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run(artistMbid, "Amy Winehouse");

  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type, first_release_date)
    VALUES (?, ?, ?, ?, ?)
  `).run(albumReleaseGroupMbid, artistMbid, "Back to Black", "Album", "2006-10-27");

  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type, first_release_date)
    VALUES (?, ?, ?, ?, ?)
  `).run(singleReleaseGroupMbid, artistMbid, "Rehab", "Single", "2006-10-23");

  const insertRelease = dbModule.db.prepare(`
    INSERT INTO AlbumEditions (
      mbid, release_group_mbid, artist_mbid, title, status, date, media_count, track_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertRelease.run(
    albumReleaseMbid,
    albumReleaseGroupMbid,
    artistMbid,
    "Back to Black",
    "Official",
    "2006-10-27",
    1,
    11,
  );
  insertRelease.run(
    singleReleaseMbid,
    singleReleaseGroupMbid,
    artistMbid,
    "Rehab",
    "Official",
    "2006-10-23",
    1,
    1,
  );

  dbModule.db.prepare(`
    INSERT INTO Recordings (mbid, title, length_ms)
    VALUES (?, ?, ?)
  `).run(recordingMbid, "Rehab", 214000);

  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, number, title, length_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(albumTrackMbid, albumReleaseMbid, recordingMbid, 1, 1, "1", "Rehab", 214000);

  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, number, title, length_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(singleTrackMbid, singleReleaseMbid, recordingMbid, 1, 1, "1", "Rehab", 214000);
  hydrateCanonicalForeignKeys(albumReleaseGroupMbid);
  hydrateCanonicalForeignKeys(singleReleaseGroupMbid);
  selectLibraryRelease(albumReleaseGroupMbid, albumReleaseMbid);
  selectLibraryRelease(singleReleaseGroupMbid, singleReleaseMbid);

  dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid,
      canonical_track_mbid, canonical_recording_mbid, library_slot, file_path, relative_path,
      library_root, filename, extension, file_type, quality
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    (dbModule.db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = ?").get(artistMbid) as { id: number }).id,
    artistMbid,
    albumReleaseGroupMbid,
    albumReleaseMbid,
    albumTrackMbid,
    recordingMbid,
    "stereo",
    "/library/stereo/Amy Winehouse/Back to Black/Rehab.flac",
    "Amy Winehouse/Back to Black/Rehab.flac",
    "/library/stereo",
    "Rehab.flac",
    ".flac",
    "track",
    "LOSSLESS",
  );

  const albumTracks = await readServiceModule.MusicBrainzReleaseGroupReadService.getTracks(albumReleaseGroupMbid);
  assert.equal(albumTracks.length, 1);
  assert.equal(albumTracks[0].downloaded, true);
  assert.equal(albumTracks[0].files.length, 1);

  const singleTracks = await readServiceModule.MusicBrainzReleaseGroupReadService.getTracks(singleReleaseGroupMbid);
  assert.equal(singleTracks.length, 1);
  assert.equal(singleTracks[0].musicbrainz_track_id, singleTrackMbid);
  assert.equal(singleTracks[0].musicbrainz_recording_id, recordingMbid);
  assert.equal(singleTracks[0].files.length, 0);
  assert.notEqual(singleTracks[0].downloaded, true);
  assert.notEqual(singleTracks[0].is_downloaded, true);
});

test("exact acquisition-plan track wins without positional or ISRC rematching", async () => {
  const artistMbid = "artist-mbid-amy-ost";
  const releaseGroupMbid = "rg-amy-ost";
  const releaseMbid = "release-amy-ost";
  const trackMbid = "track-tears-ost";
  const recordingMbid = "recording-tears";
  const isrc = "GBUM70603494";

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run(artistMbid, "Amy Winehouse");
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type, first_release_date)
    VALUES (?, ?, ?, ?, ?)
  `).run(releaseGroupMbid, artistMbid, "Amy", "Album", "2015-10-30");
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (
      mbid, release_group_mbid, artist_mbid, title, status, date, media_count, track_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(releaseMbid, releaseGroupMbid, artistMbid, "Amy", "Official", "2015-10-30", 1, 1);
  dbModule.db.prepare(`
    INSERT INTO Recordings (mbid, title, length_ms, isrcs)
    VALUES (?, ?, ?, ?)
  `).run(recordingMbid, "Tears Dry on Their Own", 187000, JSON.stringify([isrc]));
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, number, title, length_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(trackMbid, releaseMbid, recordingMbid, 1, 10, "10", "Tears Dry on Their Own", 187000);
  hydrateCanonicalForeignKeys(releaseGroupMbid);
  const libraryEditionId = selectLibraryRelease(releaseGroupMbid, releaseMbid);
  const releaseMatch = insertAcceptedReleaseMatch(
    releaseMbid,
    "apple-music",
    "1422677780",
    "Amy",
    "https://music.apple.com/album/1422677780",
  );
  const providerTrack = dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title, isrc, duration_ms, provider_url
    ) VALUES ('apple-music', 'track', '1422677787', 'Tears Dry On Their Own', ?, 186, 'https://music.apple.com/song/1422677787')
    RETURNING id
  `).get(isrc) as { id: number };
  const distractorTrack = dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title, isrc, duration_ms
    ) VALUES ('apple-music', 'track', '1440827414', 'Tears Dry on Their Own', ?, 187)
    RETURNING id
  `).get(isrc) as { id: number };
  const member = dbModule.db.prepare(`
    INSERT INTO ProviderEditionMembers (
      provider_edition_item_id, member_item_id, medium_position, position
    ) VALUES (?, ?, 1, 7)
    RETURNING id
  `).get(releaseMatch.providerItemId, providerTrack.id) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ProviderEditionMembers (
      provider_edition_item_id, member_item_id, medium_position, position
    ) VALUES (?, ?, 1, 10)
  `).run(releaseMatch.providerItemId, distractorTrack.id);
  const canonicalTrack = dbModule.db.prepare(`
    SELECT id, recording_id FROM Tracks WHERE mbid = ?
  `).get(trackMbid) as { id: number; recording_id: number };
  const trackMatch = dbModule.db.prepare(`
    INSERT INTO ProviderTrackMatches (
      provider_track_item_id, provider_edition_member_id, provider_edition_match_id, track_id,
      recording_id, match_state, decision_source, confidence, method,
      matcher_version
    ) VALUES (?, ?, ?, ?, ?, 'accepted', 'automatic', 1, 'test', 1)
    RETURNING id
  `).get(
    providerTrack.id,
    member.id,
    releaseMatch.releaseMatchId,
    canonicalTrack.id,
    canonicalTrack.recording_id,
  ) as { id: number };
  const variant = dbModule.db.prepare(`
    INSERT INTO ProviderItemAudioVariants (
      provider_item_id, variant_key, quality_class, provider_quality_label,
      availability
    ) VALUES (?, 'hires', 'hires-lossless', 'HIRES_LOSSLESS', 'available')
    RETURNING id
  `).get(providerTrack.id) as { id: number };
  const plan = seedSelectedAcquisitionPlan(dbModule.db, { libraryEditionId: libraryEditionId, provider: 'apple-music', downloadMode: 'tracks' }) as { id: number };
  const source = dbModule.db.prepare(`
    INSERT INTO AcquisitionPlanSources (
      plan_id, provider_edition_match_id, role, sort_order
    ) VALUES (?, ?, 'primary', 0)
    RETURNING id
  `).get(plan.id, releaseMatch.releaseMatchId) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO AcquisitionPlanTracks (
      plan_id, track_id, source_id, provider_track_match_id,
      provider_audio_variant_id
    ) VALUES (?, ?, ?, ?, ?)
  `).run(plan.id, canonicalTrack.id, source.id, trackMatch.id, variant.id);

  const tracks = await readServiceModule.MusicBrainzReleaseGroupReadService.getTracks(releaseGroupMbid);
  assert.equal(tracks.length, 1);
  assert.equal(tracks[0].quality, "HIRES_LOSSLESS");
  assert.equal(tracks[0].preview_provider_track_id, "1422677787");
  assert.deepEqual(tracks[0].remoteOffers, [{
    slot: "stereo",
    provider: "apple-music",
    providerAlbumId: "1422677780",
    providerUrl: "https://music.apple.com/album/1422677780",
    quality: "HIRES_LOSSLESS",
    matchStatus: "verified",
    selectedReleaseMbid: releaseMbid,
    providerTrackId: "1422677787",
    providerTrackUrl: "https://music.apple.com/song/1422677787",
  }]);

  dbModule.db.prepare(`
    UPDATE ProviderItems
    SET availability = 'unavailable', availability_reason = 'Confirmed unavailable: no preview'
    WHERE provider = 'apple-music' AND entity_type = 'track' AND provider_id = '1422677787'
  `).run();
  const hidden = await readServiceModule.MusicBrainzReleaseGroupReadService.getTracks(releaseGroupMbid);
  assert.deepEqual(hidden[0].remoteOffers, []);
  assert.equal(hidden[0].preview_provider_track_id ?? null, null);
  assert.equal(hidden[0].preview_provider ?? null, null);
});


test("a planned offer surfaces when the provider match was bound to another edition's track", async () => {
  // The planner anchors on Recordings: a provider album matched to edition A may
  // supply a Track of edition B. `ProviderTrackMatches.track_id` then names A's
  // Track while `AcquisitionPlanTracks.track_id` names B's. Requiring the two to
  // be equal silently dropped every such offer — a full-coverage plan read as a
  // tracklist with no offers at all.
  const artistMbid = "artist-mbid-cross-edition";
  const releaseGroupMbid = "rg-cross-edition";
  const targetReleaseMbid = "release-cross-target";
  const sourceReleaseMbid = "release-cross-source";
  const recordingMbid = "recording-cross-edition";

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run(artistMbid, "Cross Edition");
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type, first_release_date)
    VALUES (?, ?, ?, ?, ?)
  `).run(releaseGroupMbid, artistMbid, "Cross Edition", "Album", "2020-01-01");
  for (const [mbid, title] of [[targetReleaseMbid, "Cross Edition"], [sourceReleaseMbid, "Cross Edition (deluxe)"]]) {
    dbModule.db.prepare(`
      INSERT INTO AlbumEditions (
        mbid, release_group_mbid, artist_mbid, title, status, date, media_count, track_count
      ) VALUES (?, ?, ?, ?, 'Official', '2020-01-01', 1, 1)
    `).run(mbid, releaseGroupMbid, artistMbid, title);
  }
  dbModule.db.prepare("INSERT INTO Recordings (mbid, title, length_ms) VALUES (?, ?, ?)")
    .run(recordingMbid, "Shared Recording", 200000);
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, number, title, length_ms)
    VALUES ('track-cross-target', ?, ?, 1, 1, '1', 'Shared Recording', 200000)
  `).run(targetReleaseMbid, recordingMbid);
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, number, title, length_ms)
    VALUES ('track-cross-source', ?, ?, 1, 1, '1', 'Shared Recording', 200000)
  `).run(sourceReleaseMbid, recordingMbid);
  hydrateCanonicalForeignKeys(releaseGroupMbid);

  const libraryEditionId = selectLibraryRelease(releaseGroupMbid, targetReleaseMbid);
  // The provider album is matched to the OTHER edition, as it is in production.
  const releaseMatch = insertAcceptedReleaseMatch(
    sourceReleaseMbid,
    "tidal",
    "555",
    "Cross Edition (deluxe)",
    "https://tidal.com/browse/album/555",
  );
  const providerTrack = dbModule.db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, duration_ms)
    VALUES ('tidal', 'track', '556', 'Shared Recording', 200)
    RETURNING id
  `).get() as { id: number };
  const member = dbModule.db.prepare(`
    INSERT INTO ProviderEditionMembers (provider_edition_item_id, member_item_id, medium_position, position)
    VALUES (?, ?, 1, 1)
    RETURNING id
  `).get(releaseMatch.providerItemId, providerTrack.id) as { id: number };
  const targetTrack = dbModule.db.prepare("SELECT id, recording_id FROM Tracks WHERE mbid = 'track-cross-target'")
    .get() as { id: number; recording_id: number };
  const sourceTrack = dbModule.db.prepare("SELECT id FROM Tracks WHERE mbid = 'track-cross-source'")
    .get() as { id: number };
  const trackMatch = dbModule.db.prepare(`
    INSERT INTO ProviderTrackMatches (
      provider_track_item_id, provider_edition_member_id, provider_edition_match_id, track_id,
      recording_id, match_state, decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, ?, ?, ?, 'accepted', 'automatic', 1, 'test', 1)
    RETURNING id
  `).get(
    providerTrack.id,
    member.id,
    releaseMatch.releaseMatchId,
    sourceTrack.id,
    targetTrack.recording_id,
  ) as { id: number };
  const variant = dbModule.db.prepare(`
    INSERT INTO ProviderItemAudioVariants (
      provider_item_id, variant_key, quality_class, provider_quality_label, availability
    ) VALUES (?, 'lossless', 'lossless', 'LOSSLESS', 'available')
    RETURNING id
  `).get(providerTrack.id) as { id: number };
  const plan = seedSelectedAcquisitionPlan(dbModule.db, {
    libraryEditionId,
    provider: "tidal",
    downloadMode: "tracks",
  }) as { id: number };
  const source = dbModule.db.prepare(`
    INSERT INTO AcquisitionPlanSources (plan_id, provider_edition_match_id, role, sort_order)
    VALUES (?, ?, 'primary', 0)
    RETURNING id
  `).get(plan.id, releaseMatch.releaseMatchId) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO AcquisitionPlanTracks (
      plan_id, track_id, source_id, provider_track_match_id, provider_audio_variant_id
    ) VALUES (?, ?, ?, ?, ?)
  `).run(plan.id, targetTrack.id, source.id, trackMatch.id, variant.id);

  const tracks = await readServiceModule.MusicBrainzReleaseGroupReadService.getTracks(releaseGroupMbid);
  assert.equal(tracks.length, 1);
  assert.equal(tracks[0].remoteOffers?.length, 1, "the planned offer must reach the tracklist");
  assert.equal(tracks[0].remoteOffers?.[0].providerTrackId, "556");
  assert.equal(tracks[0].quality, "LOSSLESS");
});

test("an edition's tracklist shows its own plan's offers, not a sibling edition's", async () => {
  // Editions of one album share most of their recordings. Planned offers used
  // to be loaded for the whole release group and then attached by recording, so
  // every edition tab displayed every edition's offers - a standard edition
  // showing the deluxe edition's provider track, and an edition with no plan at
  // all showing offers it cannot acquire.
  const artistMbid = "artist-mbid-edition-scope";
  const releaseGroupMbid = "rg-edition-scope";
  const editionA = "release-scope-a";
  const editionB = "release-scope-b";
  const recordingMbid = "recording-edition-scope";

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run(artistMbid, "Edition Scope");
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type, first_release_date)
    VALUES (?, ?, ?, ?, ?)
  `).run(releaseGroupMbid, artistMbid, "Edition Scope", "Album", "2020-01-01");
  for (const [mbid, title] of [[editionA, "Edition Scope"], [editionB, "Edition Scope (deluxe)"]]) {
    dbModule.db.prepare(`
      INSERT INTO AlbumEditions (
        mbid, release_group_mbid, artist_mbid, title, status, date, media_count, track_count
      ) VALUES (?, ?, ?, ?, 'Official', '2020-01-01', 1, 1)
    `).run(mbid, releaseGroupMbid, artistMbid, title);
  }
  dbModule.db.prepare("INSERT INTO Recordings (mbid, title, length_ms) VALUES (?, ?, ?)")
    .run(recordingMbid, "Shared Recording", 200000);
  for (const [trackMbid, editionMbid] of [["track-scope-a", editionA], ["track-scope-b", editionB]]) {
    dbModule.db.prepare(`
      INSERT INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, number, title, length_ms)
      VALUES (?, ?, ?, 1, 1, '1', 'Shared Recording', 200000)
    `).run(trackMbid, editionMbid, recordingMbid);
  }
  hydrateCanonicalForeignKeys(releaseGroupMbid);

  // Only the DELUXE edition is monitored and planned.
  const deluxeLibraryEditionId = selectLibraryRelease(releaseGroupMbid, editionB);
  const releaseMatch = insertAcceptedReleaseMatch(
    editionB,
    "tidal",
    "9001",
    "Edition Scope (deluxe)",
    "https://tidal.com/browse/album/9001",
  );
  const providerTrack = dbModule.db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, duration_ms)
    VALUES ('tidal', 'track', '9002', 'Shared Recording', 200)
    RETURNING id
  `).get() as { id: number };
  const member = dbModule.db.prepare(`
    INSERT INTO ProviderEditionMembers (provider_edition_item_id, member_item_id, medium_position, position)
    VALUES (?, ?, 1, 1)
    RETURNING id
  `).get(releaseMatch.providerItemId, providerTrack.id) as { id: number };
  const deluxeTrack = dbModule.db.prepare("SELECT id, recording_id FROM Tracks WHERE mbid = 'track-scope-b'")
    .get() as { id: number; recording_id: number };
  const trackMatch = dbModule.db.prepare(`
    INSERT INTO ProviderTrackMatches (
      provider_track_item_id, provider_edition_member_id, provider_edition_match_id, track_id,
      recording_id, match_state, decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, ?, ?, ?, 'accepted', 'automatic', 1, 'test', 1)
    RETURNING id
  `).get(
    providerTrack.id,
    member.id,
    releaseMatch.releaseMatchId,
    deluxeTrack.id,
    deluxeTrack.recording_id,
  ) as { id: number };
  const variant = dbModule.db.prepare(`
    INSERT INTO ProviderItemAudioVariants (
      provider_item_id, variant_key, quality_class, provider_quality_label, availability
    ) VALUES (?, 'lossless', 'lossless', 'LOSSLESS', 'available')
    RETURNING id
  `).get(providerTrack.id) as { id: number };
  const plan = seedSelectedAcquisitionPlan(dbModule.db, {
    libraryEditionId: deluxeLibraryEditionId,
    provider: "tidal",
    downloadMode: "tracks",
  }) as { id: number };
  const source = dbModule.db.prepare(`
    INSERT INTO AcquisitionPlanSources (plan_id, provider_edition_match_id, role, sort_order)
    VALUES (?, ?, 'primary', 0)
    RETURNING id
  `).get(plan.id, releaseMatch.releaseMatchId) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO AcquisitionPlanTracks (
      plan_id, track_id, source_id, provider_track_match_id, provider_audio_variant_id
    ) VALUES (?, ?, ?, ?, ?)
  `).run(plan.id, deluxeTrack.id, source.id, trackMatch.id, variant.id);

  const editionRow = dbModule.db.prepare("SELECT id FROM AlbumEditions WHERE mbid = ?");
  const deluxeEditionId = (editionRow.get(editionB) as { id: number }).id;
  const standardEditionId = (editionRow.get(editionA) as { id: number }).id;

  const deluxeTracks = await readServiceModule.MusicBrainzReleaseGroupReadService
    .getEditionTracks(releaseGroupMbid, deluxeEditionId);
  assert.equal(deluxeTracks.length, 1);
  assert.equal(
    deluxeTracks[0].remoteOffers?.[0]?.providerTrackId,
    "9002",
    "the planned edition still shows its own offer",
  );

  const standardTracks = await readServiceModule.MusicBrainzReleaseGroupReadService
    .getEditionTracks(releaseGroupMbid, standardEditionId);
  assert.equal(standardTracks.length, 1);
  assert.deepEqual(
    standardTracks[0].remoteOffers,
    [],
    "an edition with no plan of its own must not borrow a sibling edition's offers",
  );
});

test("album page reports downloaded when the selected edition has audio files", async () => {
  const artistMbid = "artist-mbid-basket-page";
  const releaseGroupMbid = "release-group-basket-page";
  const releaseMbid = "release-basket-page";
  const trackMbid = "track-basket-page";
  const recordingMbid = "recording-basket-page";

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run(artistMbid, "Bastille");
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type, first_release_date)
    VALUES (?, ?, ?, ?, ?)
  `).run(releaseGroupMbid, artistMbid, "Basket Case", "Single", "2017-01-01");
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (
      mbid, release_group_mbid, artist_mbid, title, status, date, media_count, track_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(releaseMbid, releaseGroupMbid, artistMbid, "Basket Case", "Official", "2017-01-01", 1, 1);
  dbModule.db.prepare(`
    INSERT INTO Recordings (mbid, title, length_ms, is_video) VALUES (?, ?, ?, 0)
  `).run(recordingMbid, "Basket Case", 180000);
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, number, title, length_ms)
    VALUES (?, ?, ?, 1, 1, '1', ?, ?)
  `).run(trackMbid, releaseMbid, recordingMbid, "Basket Case", 180000);
  hydrateCanonicalForeignKeys(releaseGroupMbid);
  const libraryEditionId = selectLibraryRelease(releaseGroupMbid, releaseMbid);
  const library = dbModule.db.prepare(`
    SELECT library.id AS library_id, library.root_path
    FROM LibraryEditions library_edition
    JOIN Libraries library ON library.id = library_edition.library_id
    WHERE library_edition.id = ?
  `).get(libraryEditionId) as { library_id: number; root_path: string };
  const identities = dbModule.db.prepare(`
    SELECT
      track.id AS track_id,
      track.recording_id,
      track.album_edition_id,
      album.id AS release_group_id
    FROM Tracks track
    JOIN AlbumEditions edition ON edition.id = track.album_edition_id
    JOIN Albums album ON album.id = edition.release_group_id
    WHERE track.mbid = ?
  `).get(trackMbid) as {
    track_id: number;
    recording_id: number;
    album_edition_id: number;
    release_group_id: number;
  };

  const pageBefore = await readServiceModule.MusicBrainzReleaseGroupReadService.getPage(releaseGroupMbid);
  assert.equal(pageBefore?.album.is_downloaded, false);
  assert.equal(pageBefore?.album.downloaded, 0);

  dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid,
      canonical_track_mbid, canonical_recording_mbid, release_group_id, album_edition_id,
      track_id, recording_id, library_slot, library_id, file_path, relative_path,
      library_root, filename, extension, file_type, file_class
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    (dbModule.db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = ?").get(artistMbid) as { id: number }).id,
    artistMbid,
    releaseGroupMbid,
    releaseMbid,
    trackMbid,
    recordingMbid,
    identities.release_group_id,
    identities.album_edition_id,
    identities.track_id,
    identities.recording_id,
    "stereo",
    library.library_id,
    "/library/stereo-music/Basket Case.flac",
    "Basket Case.flac",
    library.root_path,
    "Basket Case.flac",
    ".flac",
    "track",
    "audio",
  );

  const page = await readServiceModule.MusicBrainzReleaseGroupReadService.getPage(releaseGroupMbid);
  assert.equal(page?.album.is_downloaded, true);
  assert.equal(page?.album.downloaded, 100);
  assert.equal(page?.album.track_file_count, 1);
  assert.equal(page?.album.track_count, 1);
});

test("release tracks prefer canonical TrackArtistCredits and RecordingArtistCredits over stale Recordings.credits JSON", () => {
  const { db } = dbModule;
  const bastille = db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('rg-cred-bastille', 'Bastille') RETURNING id").get() as { id: number };
  const bakermat = db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('rg-cred-bakermat', 'Bakermat') RETURNING id").get() as { id: number };
  db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, artist_metadata_id, title, primary_type)
    VALUES ('rg-cred-album', 'rg-cred-bastille', ?, 'Credit Album', 'Album')
  `).run(bastille.id);
  const rg = db.prepare("SELECT id FROM Albums WHERE mbid = 'rg-cred-album'").get() as { id: number };
  db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, release_group_id, artist_mbid, artist_metadata_id, title, status, media_count, track_count)
    VALUES ('rel-cred-album', 'rg-cred-album', ?, 'rg-cred-bastille', ?, 'Credit Album', 'Official', 1, 3)
  `).run(rg.id, bastille.id);
  const rel = db.prepare("SELECT id FROM AlbumEditions WHERE mbid = 'rel-cred-album'").get() as { id: number };
  const staleJson = JSON.stringify([{ id: "stale-id", name: "Stale Provider Name", join_phrase: "" }]);
  const legacyJson = JSON.stringify([{ id: "legacy-id", name: "Legacy Artist", join_phrase: "" }]);

  const insertRec = db.prepare("INSERT INTO Recordings (mbid, artist_mbid, artist_metadata_id, title, is_video, credits) VALUES (?, 'rg-cred-bastille', ?, ?, 0, ?) RETURNING id");
  const insertTrk = db.prepare("INSERT INTO Tracks (mbid, release_mbid, album_edition_id, recording_mbid, recording_id, medium_position, position, title) VALUES (?, 'rel-cred-album', ?, ?, ?, 1, ?, ?) RETURNING id");

  const rec1 = insertRec.get("rec-cred-1", bastille.id, "Track One", staleJson) as { id: number };
  const trk1 = insertTrk.get("trk-cred-1", rel.id, "rec-cred-1", rec1.id, 1, "Track One") as { id: number };
  db.prepare("INSERT INTO TrackArtistCredits (track_id, artist_id, ordinal, credited_name, join_phrase) VALUES (?, ?, 0, 'Bastille', ' feat. '), (?, ?, 1, 'Bakermat', '')")
    .run(trk1.id, bastille.id, trk1.id, bakermat.id);

  const rec2 = insertRec.get("rec-cred-2", bastille.id, "Track Two", staleJson) as { id: number };
  insertTrk.get("trk-cred-2", rel.id, "rec-cred-2", rec2.id, 2, "Track Two");
  db.prepare("INSERT INTO RecordingArtistCredits (recording_id, artist_id, ordinal, credited_name, join_phrase) VALUES (?, ?, 0, 'Bastille', '')")
    .run(rec2.id, bastille.id);

  const rec3 = insertRec.get("rec-cred-3", bastille.id, "Track Three", legacyJson) as { id: number };
  insertTrk.get("trk-cred-3", rel.id, "rec-cred-3", rec3.id, 3, "Track Three");

  const tracks = readServiceModule.MusicBrainzReleaseGroupReadService.getTracks("rg-cred-album");
  assert.deepEqual(tracks.map((track) => ({ title: track.title, artist_credits: track.artist_credits })), [
    {
      title: "Track One",
      artist_credits: [
        { id: "rg-cred-bastille", name: "Bastille", join_phrase: " feat. " },
        { id: "rg-cred-bakermat", name: "Bakermat", join_phrase: "" },
      ],
    },
    {
      title: "Track Two",
      artist_credits: [
        { id: "rg-cred-bastille", name: "Bastille", join_phrase: "" },
      ],
    },
    {
      title: "Track Three",
      artist_credits: [
        { id: "legacy-id", name: "Legacy Artist", join_phrase: "" },
      ],
    },
  ]);
});

test("getAlbum and getPage expose structured rejectedOffers and curationOutcomes from active schema", async () => {
  const { db } = dbModule;
  const { updateConfig } = await import("../config/config.js");
  updateConfig("filtering", { enable_redundancy_filter: true });

  const artist = db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('rg-rej-artist', 'Bastille') RETURNING id").get() as { id: number };
  const rg = db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, artist_metadata_id, title, primary_type)
    VALUES ('rg-rej-album', 'rg-rej-artist', ?, 'Doom Days', 'Album') RETURNING id
  `).get(artist.id) as { id: number };
  const ed = db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, release_group_id, artist_mbid, artist_metadata_id, title, status, media_count, track_count)
    VALUES ('rel-rej-edition', 'rg-rej-album', ?, 'rg-rej-artist', ?, 'Doom Days (Deluxe)', 'Official', 1, 11) RETURNING id
  `).get(rg.id, artist.id) as { id: number };

  const tidalAccepted = db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, availability)
    VALUES ('tidal', 'release', 't-acc-1', 'Doom Days', 'available') RETURNING id
  `).get() as { id: number };
  const tidalKaraoke = db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, version, provider_url, availability)
    VALUES ('tidal', 'release', 't-rej-1', 'Doom Days (Karaoke)', 'Karaoke', 'https://tidal.com/album/t-rej-1', 'available') RETURNING id
  `).get() as { id: number };
  const appleRegion = db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, availability)
    VALUES ('apple_music', 'release', 'a-rej-1', 'Doom Days', 'geography_restricted') RETURNING id
  `).get() as { id: number };
  const deezerMismatch = db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, availability)
    VALUES ('deezer', 'release', 'd-rej-1', 'Doom Days (Short)', 'available') RETURNING id
  `).get() as { id: number };

  const insertMatch = db.prepare(`
    INSERT INTO ProviderEditionMatches (
      provider_edition_item_id, edition_id, relation, match_state, decision_source,
      confidence, method, evidence, matcher_version,
      matched_track_count, source_track_count, target_track_count, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
  `);
  insertMatch.run(tidalAccepted.id, ed.id, "exact", "accepted", "automatic", 1, "upc", null, 11, 11, 11, "2026-12-26 10:00:00");
  insertMatch.run(
    tidalKaraoke.id, ed.id, "overlap", "rejected", "automatic", 0.2, "derivative_release",
    JSON.stringify({ reason: "Karaoke version by another artist" }),
    0, 11, 11, "2026-12-26 10:03:00",
  );
  insertMatch.run(
    appleRegion.id, ed.id, "exact", "rejected", "automatic", 0.9, "upc",
    "{bad-json",
    11, 11, 11, "2026-12-26 10:02:00",
  );
  insertMatch.run(
    deezerMismatch.id, ed.id, "source_subset", "rejected", "automatic", 0.3, "tracklist",
    null,
    0, 6, 11, "2026-12-26 10:01:00",
  );

  db.prepare("INSERT OR IGNORE INTO MetadataProfiles (name, release_type_policy) VALUES ('Rej Test', '{}')").run();
  const mp = db.prepare("SELECT id FROM MetadataProfiles WHERE name = 'Rej Test'").get() as { id: number };
  const qp = db.prepare("SELECT id FROM quality_profiles ORDER BY id LIMIT 1").get() as { id: number };
  const enabledLib = db.prepare(`
    INSERT INTO Libraries (name, root_path, metadata_profile_id, quality_profile_id, enabled)
    VALUES ('Stereo Rej', ?, ?, ?, 1) RETURNING id
  `).get(path.join(tempDir, "lib-rej-on"), mp.id, qp.id) as { id: number };
  const disabledLib = db.prepare(`
    INSERT INTO Libraries (name, root_path, metadata_profile_id, quality_profile_id, enabled)
    VALUES ('Stereo Off', ?, ?, ?, 0) RETURNING id
  `).get(path.join(tempDir, "lib-rej-off"), mp.id, qp.id) as { id: number };
  db.prepare(`
    INSERT INTO LibraryCurationOutcomes (library_id, release_group_id, outcome, replacement_title, covered, total)
    VALUES (?, ?, 'waiting', 'Doom Days (This Got Out of Hand)', 4, 11),
           (?, ?, 'replaced', 'Should Be Hidden', NULL, NULL)
  `).run(enabledLib.id, rg.id, disabledLib.id, rg.id);

  const album = readServiceModule.MusicBrainzReleaseGroupReadService.getAlbum("rg-rej-album");
  assert.ok(album);
  assert.equal(album.rejectedOffers?.length, 3);
  assert.deepEqual(
    album.rejectedOffers?.map((offer) => ({
      provider: offer.provider,
      providerId: offer.providerId,
      editionTitle: offer.editionTitle,
      reason: offer.reason,
      evidence: offer.evidence,
    })),
    [
      {
        provider: "tidal",
        providerId: "t-rej-1",
        editionTitle: "Doom Days (Deluxe)",
        reason: "Karaoke version by another artist",
        evidence: { reason: "Karaoke version by another artist" },
      },
      {
        provider: "apple_music",
        providerId: "a-rej-1",
        editionTitle: "Doom Days (Deluxe)",
        reason: "Not available in your region",
        evidence: null,
      },
      {
        provider: "deezer",
        providerId: "d-rej-1",
        editionTitle: "Doom Days (Deluxe)",
        reason: "Tracklist did not match (6 vs 11 tracks)",
        evidence: null,
      },
    ],
  );
  assert.deepEqual(
    album.curationOutcomes?.map((o) => ({ libraryName: o.libraryName, outcome: o.outcome, covered: o.covered, total: o.total })),
    [{ libraryName: "Stereo Rej", outcome: "waiting", covered: 4, total: 11 }],
  );

  const page = readServiceModule.MusicBrainzReleaseGroupReadService.getPage("rg-rej-album");
  assert.ok(page);
  assert.equal(page.album.rejectedOffers?.length, 3);
  const parsed = parseAlbumContract(page.album, 0);
  assert.equal(parsed.rejectedOffers?.length, 3);
  assert.equal(parsed.rejectedOffers?.[0].reason, "Karaoke version by another artist");
  assert.equal(parsed.curationOutcomes?.length, 1);

  updateConfig("filtering", { enable_redundancy_filter: false });
  const albumCurationOff = readServiceModule.MusicBrainzReleaseGroupReadService.getAlbum("rg-rej-album");
  assert.deepEqual(albumCurationOff?.curationOutcomes, []);
  updateConfig("filtering", { enable_redundancy_filter: true });
});
