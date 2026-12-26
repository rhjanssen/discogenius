import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-scan-meta-match-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let matchModule: typeof import("./library-scan-metadata-match.js");
let providerScope: typeof import("../providers/provider-item-artist-scope.js");

before(async () => {
  dbModule = await import("../../database.js");
  dbModule.initDatabase();
  matchModule = await import("./library-scan-metadata-match.js");
  providerScope = await import("../providers/provider-item-artist-scope.js");
});

beforeEach(() => {
  const { db } = dbModule;
  db.prepare("DELETE FROM TrackFiles").run();
  // Candidate plans outlive the monitored rows now, so the reset has to
  // drop them explicitly instead of relying on a cascade.
  db.prepare("DELETE FROM AcquisitionPlanTracks").run();
  db.prepare("DELETE FROM AcquisitionPlanSources").run();
  db.prepare("DELETE FROM AcquisitionPlans").run();
  db.prepare("DELETE FROM LibraryEditions").run();
  db.prepare("DELETE FROM LibraryAlbums").run();
  db.prepare("DELETE FROM Libraries").run();
  db.prepare("DELETE FROM ProviderItems").run();
  db.prepare("DELETE FROM Tracks").run();
  db.prepare("DELETE FROM AlbumEditions").run();
  db.prepare("DELETE FROM Albums").run();
  db.prepare("DELETE FROM LibraryArtists").run();
  db.prepare("DELETE FROM Recordings").run();
  db.prepare("DELETE FROM ArtistMetadata").run();
});

after(() => {
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function seedArtist(): number {
  const { db } = dbModule;
  db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name) VALUES ('artist-mbid', 'Bastille')
    ON CONFLICT(mbid) DO UPDATE SET name = excluded.name
  `).run();
  return (db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = ?").get("artist-mbid") as { id: number }).id;
}

/**
 * Seed a provider track offer with its typed linkage: the parent provider
 * release (ProviderEditionMembers) and the credit chain to the managed artist
 * (ProviderItemCredits → accepted ProviderArtistMatches → ArtistMetadata) —
 * the same rows real ingestion writes.
 */
function seedOffer(params: {
  providerId: string;
  title: string;
  albumId: string;
  duration: number;
  recordingMbid?: string;
}) {
  const { db } = dbModule;
  const track = db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title, duration_ms
    ) VALUES ('tidal', 'track', ?, ?, ?)
    RETURNING id
  `).get(params.providerId, params.title, params.duration * 1000) as { id: number };

  let release = db.prepare(`
    SELECT id FROM ProviderItems
    WHERE provider = 'tidal' AND entity_type = 'release' AND provider_id = ?
  `).get(params.albumId) as { id: number } | undefined;
  if (!release) {
    release = db.prepare(`
      INSERT INTO ProviderItems (provider, entity_type, provider_id, title)
      VALUES ('tidal', 'release', ?, ?)
      RETURNING id
    `).get(params.albumId, `Album ${params.albumId}`) as { id: number };
  }
  const position = (db.prepare(`
    SELECT COUNT(*) AS count FROM ProviderEditionMembers WHERE provider_edition_item_id = ?
  `).get(release.id) as { count: number }).count + 1;
  const member = db.prepare(`
    INSERT INTO ProviderEditionMembers (
      provider_edition_item_id, member_item_id, medium_position, position
    ) VALUES (?, ?, 1, ?)
    RETURNING id
  `).get(release.id, track.id, position) as { id: number };

  let artistItem = db.prepare(`
    SELECT id FROM ProviderItems
    WHERE provider = 'tidal' AND entity_type = 'artist' AND provider_id = 'artist-provider-1'
  `).get() as { id: number } | undefined;
  if (!artistItem) {
    artistItem = db.prepare(`
      INSERT INTO ProviderItems (provider, entity_type, provider_id, title)
      VALUES ('tidal', 'artist', 'artist-provider-1', 'Bastille')
      RETURNING id
    `).get() as { id: number };
    const artistMeta = db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = 'artist-mbid'")
      .get() as { id: number };
    db.prepare(`
      INSERT INTO ProviderArtistMatches (
        provider_artist_item_id, artist_id, match_state, decision_source,
        confidence, method, matcher_version
      ) VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
    `).run(artistItem.id, artistMeta.id);
  }
  db.prepare(`
    INSERT OR IGNORE INTO ProviderItemCredits (item_id, artist_item_id, ordinal, credited_name)
    VALUES (?, ?, 0, 'Bastille')
  `).run(track.id, artistItem.id);

  if (params.recordingMbid) {
    const recording = db.prepare("SELECT id FROM Recordings WHERE mbid = ?")
      .get(params.recordingMbid) as { id: number } | undefined;
    if (recording) {
      const canonicalRelease = db.prepare(`
        SELECT track.album_edition_id AS edition_id
        FROM Tracks track
        WHERE track.recording_id = ?
        ORDER BY track.id
        LIMIT 1
      `).get(recording.id) as { edition_id: number } | undefined;
      let releaseMatchId: number | null = null;
      if (canonicalRelease?.edition_id) {
        const releaseMatch = db.prepare(`
          INSERT OR IGNORE INTO ProviderEditionMatches (
            provider_edition_item_id, edition_id, relation, match_state,
            decision_source, confidence, method, matcher_version
          ) VALUES (?, ?, 'exact', 'accepted', 'automatic', 1, 'test', 1)
        `).run(release.id, canonicalRelease.edition_id);
        releaseMatchId = releaseMatch.lastInsertRowid
          ? Number(releaseMatch.lastInsertRowid)
          : (db.prepare(`
              SELECT id FROM ProviderEditionMatches
              WHERE provider_edition_item_id = ? AND edition_id = ?
            `).get(release.id, canonicalRelease.edition_id) as { id: number }).id;
        const canonicalTrack = db.prepare(`
          SELECT id FROM Tracks WHERE recording_id = ? AND album_edition_id = ? LIMIT 1
        `).get(recording.id, canonicalRelease.edition_id) as { id: number } | undefined;
        db.prepare(`
          INSERT INTO ProviderTrackMatches (
            provider_track_item_id, provider_edition_member_id, provider_edition_match_id, track_id,
            recording_id, match_state, decision_source, confidence, method, matcher_version
          ) VALUES (?, ?, ?, ?, ?, 'accepted', 'automatic', 1, 'test', 1)
        `).run(track.id, member.id, releaseMatchId, canonicalTrack?.id ?? null, recording.id);
      }
    }
  }
}

/**
 * Seed a minimal canonical catalog: a release group with one selected release
 * and one track (recording + release-track MBIDs), so embedded-MBID linking has
 * something to resolve against.
 */
function seedCatalogTrack(params: {
  releaseGroupMbid: string;
  releaseMbid: string;
  trackMbid: string;
  recordingMbid: string;
  title: string;
  albumTitle?: string;
  editionTitle?: string;
  editionDisambiguation?: string;
  position?: number;
  mediumPosition?: number;
  lengthMs?: number;
  slot?: string;
}) {
  const { db } = dbModule;
  const slot = params.slot || "stereo";
  const albumTitle = params.albumTitle ?? params.title;
  const editionTitle = params.editionTitle ?? albumTitle;
  const position = params.position ?? 1;
  const mediumPosition = params.mediumPosition ?? 1;
  db.prepare(`INSERT OR IGNORE INTO Albums (mbid, artist_mbid, title) VALUES (?, 'artist-mbid', ?)`)
    .run(params.releaseGroupMbid, albumTitle);
  db.prepare(`
    INSERT OR IGNORE INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title)
    VALUES (?, ?, 'artist-mbid', ?)
  `).run(params.releaseMbid, params.releaseGroupMbid, editionTitle);
  if (params.editionDisambiguation) {
    db.prepare("UPDATE AlbumEditions SET disambiguation = ? WHERE mbid = ?")
      .run(params.editionDisambiguation, params.releaseMbid);
  }
  db.prepare(`INSERT OR IGNORE INTO Recordings (mbid, title, length_ms) VALUES (?, ?, ?)`)
    .run(params.recordingMbid, params.title, params.lengthMs ?? null);
  db.prepare(`
    INSERT OR IGNORE INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, title)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(params.trackMbid, params.releaseMbid, params.recordingMbid, mediumPosition, position, params.title);
  const artist = db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = 'artist-mbid'")
    .get() as { id: number };
  const releaseGroup = db.prepare("SELECT id FROM Albums WHERE mbid = ?")
    .get(params.releaseGroupMbid) as { id: number };
  const release = db.prepare("SELECT id FROM AlbumEditions WHERE mbid = ?")
    .get(params.releaseMbid) as { id: number };
  const recording = db.prepare("SELECT id FROM Recordings WHERE mbid = ?")
    .get(params.recordingMbid) as { id: number };
  const track = db.prepare("SELECT id FROM Tracks WHERE mbid = ?")
    .get(params.trackMbid) as { id: number };
  db.prepare(`
    UPDATE Albums SET artist_metadata_id = ? WHERE id = ?
  `).run(artist.id, releaseGroup.id);
  db.prepare(`
    UPDATE AlbumEditions
    SET release_group_id = ?, artist_metadata_id = ?
    WHERE id = ?
  `).run(releaseGroup.id, artist.id, release.id);
  db.prepare(`
    UPDATE Tracks SET album_edition_id = ?, recording_id = ? WHERE id = ?
  `).run(release.id, recording.id, track.id);
  db.prepare(`
    INSERT OR IGNORE INTO MetadataProfiles (name, release_type_policy)
    VALUES ('Scan Metadata Test', '{}')
  `).run();
  if (slot === "spatial") {
    db.prepare(`
      INSERT OR IGNORE INTO quality_profiles (
        name, cutoff, items, allowed_source_formats, preference_order
      ) VALUES ('Scan Metadata Spatial', 'DOLBY_ATMOS', '["DOLBY_ATMOS"]', '["spatial"]', '["spatial"]')
    `).run();
  }
  const metadataProfile = db.prepare(`
    SELECT id FROM MetadataProfiles WHERE name = 'Scan Metadata Test'
  `).get() as { id: number };
  const qualityProfile = db.prepare(`
    SELECT id
    FROM quality_profiles
    WHERE ${slot === "spatial"
      ? "name = 'Scan Metadata Spatial'"
      : "COALESCE(allowed_source_formats, '[]') NOT LIKE '%spatial%'"}
    ORDER BY id
    LIMIT 1
  `).get() as { id: number };
  // One library per (slot, release group) so a group whose releases are seeded
  // twice keeps BOTH selections inside the same library.
  const libraryName = `Scan ${slot} ${params.releaseGroupMbid}`;
  db.prepare(`
    INSERT OR IGNORE INTO Libraries (
      name, root_path, metadata_profile_id, quality_profile_id
    ) VALUES (?, ?, ?, ?)
  `).run(
    libraryName,
    path.join(tempDir, "libraries", slot, params.releaseGroupMbid),
    metadataProfile.id,
    qualityProfile.id,
  );
  const library = db.prepare("SELECT id FROM Libraries WHERE name = ?")
    .get(libraryName) as { id: number };
  db.prepare(`
    INSERT OR IGNORE INTO LibraryAlbums (
      library_id, release_group_id, selection_mode, locked,
      reason, curation_version
    ) VALUES (?, ?, 'auto', 0, 'test', 1)
  `).run(library.id, releaseGroup.id);
  db.prepare(`
    INSERT OR IGNORE INTO LibraryEditions (
      library_id, edition_id, selection_mode, reason, curation_version
    ) VALUES (?, ?, 'auto', 'test', 1)
  `).run(library.id, release.id);
}

test("catalog-direct link resolves from embedded release-track MBID with no provider offer", () => {
  seedArtist();
  seedCatalogTrack({
    releaseGroupMbid: "rg-itunes",
    releaseMbid: "rel-itunes",
    trackMbid: "track-bad-blood",
    recordingMbid: "rec-bad-blood",
    title: "Bad Blood (live)",
  });

  const link = matchModule.resolveCatalogTrackFromEmbeddedMbids(
    { musicbrainzTrackId: "track-bad-blood" },
    "stereo",
  );

  assert.ok(link);
  assert.equal(link!.trackMbid, "track-bad-blood");
  assert.equal(link!.recordingMbid, "rec-bad-blood");
  assert.equal(link!.releaseMbid, "rel-itunes");
  assert.equal(link!.releaseGroupMbid, "rg-itunes");
});

test("metadata rematch links a provider-free file straight to the catalog via embedded MBIDs", () => {
  const artistMetaId = seedArtist();
  seedCatalogTrack({
    releaseGroupMbid: "rg-itunes",
    releaseMbid: "rel-itunes",
    trackMbid: "track-pompeii",
    recordingMbid: "rec-pompeii",
    title: "Pompeii (live)",
  });

  const match = matchModule.matchAudioFileByMetadata(
    "/library/stereo-music/Bastille/iTunes Festival - London 2013 (2013)/02 - Pompeii (live).m4a",
    String(artistMetaId),
    "music",
    {
      title: "Pompeii (live)",
      musicbrainzTrackId: "track-pompeii",
      musicbrainzRecordingId: "rec-pompeii",
      musicbrainzAlbumId: "rel-itunes",
      durationSeconds: 210,
    },
  );

  assert.ok(match);
  // No provider offer exists, but the file still links to the catalog.
  assert.equal(match!.mediaId, "");
  assert.equal(match!.canonicalTrackMbid, "track-pompeii");
  assert.equal(match!.canonicalRecordingMbid, "rec-pompeii");
  assert.equal(match!.canonicalReleaseMbid, "rel-itunes");
  assert.equal(match!.canonicalReleaseGroupMbid, "rg-itunes");
  assert.equal(match!.duplicateOfExisting, false);
});

test("metadata rematch enriches a provider-offer match with canonical MBIDs", () => {
  const artistMetaId = seedArtist();
  seedCatalogTrack({
    releaseGroupMbid: "rg-wild",
    releaseMbid: "rel-wild",
    trackMbid: "track-good-grief",
    recordingMbid: "rec-good-grief",
    title: "Good Grief",
  });
  seedOffer({ providerId: "5001", title: "Good Grief", albumId: "album-wild", duration: 206 });

  const match = matchModule.matchAudioFileByMetadata(
    "/library/stereo-music/Bastille/Wild World (2016)/01 - Good Grief.flac",
    String(artistMetaId),
    "music",
    {
      title: "Good Grief",
      musicbrainzTrackId: "track-good-grief",
      musicbrainzRecordingId: "rec-good-grief",
      musicbrainzAlbumId: "rel-wild",
      durationSeconds: 206,
    },
  );

  assert.ok(match);
  assert.equal(match!.mediaId, "5001");
  assert.equal(match!.canonicalTrackMbid, "track-good-grief");
  assert.equal(match!.canonicalRecordingMbid, "rec-good-grief");
});

test("metadata rematch links missing album tracks via sibling folder offers", () => {
  const { db } = dbModule;
  const artistMetaId = seedArtist();
  seedOffer({ providerId: "1001", title: "Million Pieces", albumId: "album-1", duration: 284 });
  seedOffer({ providerId: "1002", title: "Another Place", albumId: "album-1", duration: 258 });
  seedOffer({ providerId: "1003", title: "Glory", albumId: "album-1", duration: 200 });

  const folder = "/library/stereo-music/Bastille/Roots of ReOrchestrated (2021)";
  db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, provider, provider_entity_type, provider_id, file_type, library_slot,
      library_root, file_path, relative_path, filename, extension
    ) VALUES (
      ${artistMetaId}, 'tidal', 'track', '1003', 'track', 'stereo',
      'music', ?, 'Bastille/Roots/03 - Glory.flac', '03 - Glory.flac', 'flac'
    )
  `).run(`${folder}/03 - Glory.flac`);

  const match = matchModule.matchAudioFileByMetadata(
    `${folder}/01 - Million Pieces.flac`,
    String(artistMetaId),
    "music",
    { title: "Million Pieces", durationSeconds: 284 },
  );

  assert.ok(match);
  assert.equal(match!.mediaId, "1001");
  assert.equal(match!.albumId, "album-1");
  assert.equal(match!.duplicateOfExisting, false);
});

test("metadata rematch marks rename leftovers as duplicates of an existing TrackFile", () => {
  const { db } = dbModule;
  const artistMetaId = seedArtist();
  seedOffer({ providerId: "2001", title: "Good Grief", albumId: "album-2", duration: 206 });
  // Alternate edition of the same recording — must not win over the folder sibling.
  seedOffer({ providerId: "2002", title: "Good Grief", albumId: "album-2-complete", duration: 206 });

  const folder = "/library/stereo-music/Bastille/Wild World (2016)";
  db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, provider, provider_entity_type, provider_id, file_type, library_slot,
      library_root, file_path, relative_path, filename, extension, duration
    ) VALUES (
      ${artistMetaId}, 'tidal', 'track', '2001', 'track', 'stereo',
      'music', ?, 'Bastille/Wild World/101 - Good Grief.flac', '101 - Good Grief.flac', 'flac', 206
    )
  `).run(`${folder}/101 - Good Grief.flac`);

  const match = matchModule.matchAudioFileByMetadata(
    `${folder}/201 - Good Grief.flac`,
    String(artistMetaId),
    "music",
    { title: "Good Grief", durationSeconds: 206 },
  );

  assert.ok(match);
  assert.equal(match!.mediaId, "2001");
  assert.equal(match!.duplicateOfExisting, true);
  assert.equal(match!.existingFilePath, `${folder}/101 - Good Grief.flac`);
  const fromScanArtistMbid = matchModule.matchAudioFileByMetadata(
    `${folder}/201 - Good Grief.flac`,
    "artist-mbid",
    "music",
    { title: "Good Grief", durationSeconds: 206 },
  );
  assert.deepEqual(fromScanArtistMbid, match,
    "folder scans pass the artist MBID; it must retain the same exact duplicate owner");
});

test("metadata rematch does not equate studio tracks with remix variants", () => {
  const artistMetaId = seedArtist();
  seedOffer({ providerId: "3001", title: "Blame", albumId: "album-3", duration: 176 });
  seedOffer({ providerId: "3002", title: "Blame (Bunker Sessions)", albumId: "album-3", duration: 183 });

  const folder = "/library/stereo-music/Bastille/Blame (2017)";
  const { db } = dbModule;
  db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, provider, provider_entity_type, provider_id, file_type, library_slot,
      library_root, file_path, relative_path, filename, extension
    ) VALUES (
      ${artistMetaId}, 'tidal', 'track', '3002', 'track', 'stereo',
      'music', ?, 'Bastille/Blame/02 - Blame (Bunker Sessions).flac', '02 - Blame (Bunker Sessions).flac', 'flac'
    )
  `).run(`${folder}/02 - Blame (Bunker Sessions).flac`);

  const match = matchModule.matchAudioFileByMetadata(
    `${folder}/01 - Blame.flac`,
    String(artistMetaId),
    "music",
    { title: "Blame", durationSeconds: 176 },
  );

  assert.ok(match);
  assert.equal(match!.mediaId, "3001");
  assert.equal(match!.duplicateOfExisting, false);
});

test("a provider track on several releases yields no invented album context", () => {
  const { db } = dbModule;
  seedArtist();
  seedOffer({ providerId: "4001", title: "Pompeii", albumId: "album-standard", duration: 214 });
  // The SAME provider track also appears on a deluxe edition (Apple/TIDAL model).
  const trackItem = db.prepare(`
    SELECT id FROM ProviderItems
    WHERE provider = 'tidal' AND entity_type = 'track' AND provider_id = '4001'
  `).get() as { id: number };
  const deluxe = db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title)
    VALUES ('tidal', 'release', 'album-deluxe', 'Bad Blood (Deluxe)')
    RETURNING id
  `).get() as { id: number };
  db.prepare(`
    INSERT INTO ProviderEditionMembers (
      provider_edition_item_id, member_item_id, medium_position, position
    ) VALUES (?, ?, 1, 5)
  `).run(deluxe.id, trackItem.id);

  const resolved = db.prepare(`
    SELECT ${providerScope.PROVIDER_RESOLVED_ALBUM_ID_SQL} AS album_id
    FROM ProviderItems pi
    WHERE pi.id = ?
  `).get(trackItem.id) as { album_id: string | null };

  // No acquisition plan chose a release and membership is ambiguous, so the
  // release context must be NULL rather than the lowest member id.
  assert.equal(resolved.album_id, null);
});

test("embedded release identity survives when it is itself selected in the library", () => {
  seedArtist();
  seedCatalogTrack({
    releaseGroupMbid: "rg-multi",
    releaseMbid: "rel-standard",
    trackMbid: "trk-standard",
    recordingMbid: "rec-shared",
    title: "Pompeii",
  });
  // A second release of the same group is ALSO selected into the same library.
  seedCatalogTrack({
    releaseGroupMbid: "rg-multi",
    releaseMbid: "rel-deluxe",
    trackMbid: "trk-deluxe",
    recordingMbid: "rec-shared",
    title: "Pompeii",
  });

  const link = matchModule.resolveCatalogTrackFromEmbeddedMbids(
    { musicbrainzTrackId: "trk-deluxe" },
    "stereo",
  );

  assert.ok(link);
  // The file's own embedded release is selected, so it is never relocated onto
  // the other selected release of the group.
  assert.equal(link!.releaseMbid, "rel-deluxe");
  assert.equal(link!.trackMbid, "trk-deluxe");
});

test("tagged files match a catalog mixtape without a provider offer", () => {
  const { db } = dbModule;
  const artistMetaId = seedArtist();
  seedCatalogTrack({
    releaseGroupMbid: "rg-oph2",
    releaseMbid: "rel-oph2",
    trackMbid: "trk-dreams",
    recordingMbid: "rec-dreams",
    title: "Other People’s Heartache, Pt. 2",
  });
  db.prepare("UPDATE Tracks SET title = ? WHERE mbid = ?").run("Dreams", "trk-dreams");
  db.prepare("UPDATE Recordings SET title = ? WHERE mbid = ?").run("Dreams", "rec-dreams");

  const match = matchModule.matchAudioFileByMetadata(
    path.join(tempDir, "06 - Dreams.mp3"),
    String(artistMetaId),
    "music",
    {
      title: "Dreams [ft. Gabrielle Aplin]",
      album: "Other People's Heartache, Pt. 2",
      artist: "Bastille",
      durationSeconds: 259,
    },
  );

  assert.ok(match, "ASCII-apostrophe tags should still hit the curly-apostrophe catalog album");
  assert.equal(match!.canonicalTrackMbid, "trk-dreams");
  assert.equal(match!.canonicalReleaseGroupMbid, "rg-oph2");
  assert.deepEqual(matchModule.matchAudioFileByMetadata(
    path.join(tempDir, "06 - Dreams.mp3"), "artist-mbid", "music",
    { title: "Dreams [ft. Gabrielle Aplin]", album: "Other People's Heartache, Pt. 2",
      artist: "Bastille", durationSeconds: 259 },
  ), match, "catalog title matching accepts the scan's MBID artist key");
  assert.equal(matchModule.matchAudioFileByMetadata(
    path.join(tempDir, "06 - Dreams.mp3"), "missing-artist", "music",
    { musicbrainzTrackId: "trk-dreams", title: "Dreams" },
  ), null, "an unresolved artist cannot adopt another artist's catalog file");
  assert.equal(match!.provider, "");
  assert.equal(match!.duplicateOfExisting, false);
});

test("an ampersand-only album title remains matchable", () => {
  const artistMetaId = seedArtist();
  seedCatalogTrack({
    releaseGroupMbid: "rg-ampersand",
    releaseMbid: "rel-ampersand",
    trackMbid: "trk-intros-narrators",
    recordingMbid: "rec-intros-narrators",
    albumTitle: "&",
    editionTitle: "&",
    title: "Intros & Narrators",
    lengthMs: 192_000,
  });

  const match = matchModule.matchAudioFileByMetadata(
    path.join(tempDir, "01 - Intros & Narrators.flac"),
    String(artistMetaId),
    "music",
    {
      title: "Intros and Narrators",
      album: "&",
      artist: "Bastille",
      durationSeconds: 192,
    },
  );

  assert.ok(match, "the punctuation-only album name must not normalize to an empty title");
  assert.equal(match!.canonicalTrackMbid, "trk-intros-narrators");
  assert.equal(match!.canonicalReleaseGroupMbid, "rg-ampersand");
});

test("leading track numbers in tags do not block a catalog title match", () => {
  const { db } = dbModule;
  const artistMetaId = seedArtist();
  seedCatalogTrack({
    releaseGroupMbid: "rg-oph1",
    releaseMbid: "rel-oph1",
    trackMbid: "trk-adagio",
    recordingMbid: "rec-adagio",
    title: "Other People’s Heartache",
  });
  db.prepare("UPDATE Tracks SET title = ? WHERE mbid = ?").run("Adagio for Strings", "trk-adagio");

  const match = matchModule.matchAudioFileByMetadata(
    path.join(tempDir, "01 - Adagio for Strings.mp3"),
    String(artistMetaId),
    "music",
    {
      title: "01. ADAGIO FOR STRINGS (ft. Maiday)",
      album: "Other People's Heartache",
      artist: "BASTILLE",
      durationSeconds: 239,
    },
  );

  assert.ok(match);
  assert.equal(match!.canonicalTrackMbid, "trk-adagio");
});

test("edition-titled tags match a catalog track when the release-group title differs", () => {
  const artistMetaId = seedArtist();
  seedCatalogTrack({
    releaseGroupMbid: "rg-bad-blood",
    releaseMbid: "rel-bbx",
    trackMbid: "trk-mmxxiii",
    recordingMbid: "rec-mmxxiii",
    title: "Pompeii MMXXIII",
    albumTitle: "Bad Blood",
    editionTitle: "Bad Blood X",
    editionDisambiguation: "10th Anniversary Edition",
    lengthMs: 336000,
  });

  const match = matchModule.matchAudioFileByMetadata(
    "/library/stereo-music/Bastille/Bad Blood X (2023)/101 - Pompeii MMXXIII.m4a",
    String(artistMetaId),
    "music",
    {
      title: "Pompeii MMXXIII",
      album: "Bad Blood X (10th Anniversary Edition)",
      artist: "Bastille & Hans Zimmer",
      durationSeconds: 337,
    },
  );

  assert.ok(match, "Apple's anniversary album tag should hit the Bad Blood X edition, not require RG title Bad Blood");
  assert.equal(match!.canonicalTrackMbid, "trk-mmxxiii");
  assert.equal(match!.canonicalReleaseMbid, "rel-bbx");
  assert.equal(match!.canonicalReleaseGroupMbid, "rg-bad-blood");
  assert.equal(match!.duplicateOfExisting, false);
});

test("album-folder siblings pin catalog matching to that edition", () => {
  const { db } = dbModule;
  const artistMetaId = seedArtist();
  seedCatalogTrack({
    releaseGroupMbid: "rg-bad-blood",
    releaseMbid: "rel-bbx",
    trackMbid: "trk-pompeii",
    recordingMbid: "rec-pompeii",
    title: "Pompeii",
    albumTitle: "Bad Blood",
    editionTitle: "Bad Blood X",
    position: 2,
    lengthMs: 214000,
  });
  seedCatalogTrack({
    releaseGroupMbid: "rg-bad-blood",
    releaseMbid: "rel-bbx",
    trackMbid: "trk-mmxxiii",
    recordingMbid: "rec-mmxxiii",
    title: "Pompeii MMXXIII",
    albumTitle: "Bad Blood",
    editionTitle: "Bad Blood X",
    position: 1,
    lengthMs: 336000,
  });

  const folder = "/library/stereo-music/Bastille/Bad Blood X (2023)";
  db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, provider, provider_entity_type, provider_id, file_type, library_slot,
      library_root, file_path, relative_path, filename, extension,
      canonical_release_mbid, canonical_release_group_mbid, canonical_track_mbid, canonical_recording_mbid
    ) VALUES (
      ${artistMetaId}, 'apple-music', 'track', '1443355207', 'track', 'stereo',
      'music', ?, 'Bastille/Bad Blood X/102 - Pompeii.m4a', '102 - Pompeii.m4a', 'm4a',
      'rel-bbx', 'rg-bad-blood', 'trk-pompeii', 'rec-pompeii'
    )
  `).run(`${folder}/102 - Pompeii.m4a`);

  const match = matchModule.matchAudioFileByMetadata(
    `${folder}/101 - Pompeii MMXXIII.m4a`,
    String(artistMetaId),
    "music",
    {
      title: "Pompeii MMXXIII",
      album: "Bad Blood X (10th Anniversary Edition)",
      artist: "Bastille & Hans Zimmer",
      isrc: "GBUM72307839",
      durationSeconds: 337,
    },
  );

  assert.ok(match);
  assert.equal(match!.canonicalTrackMbid, "trk-mmxxiii");
  assert.equal(match!.canonicalReleaseMbid, "rel-bbx");
  assert.equal(match!.duplicateOfExisting, false);
});

test("a title absent from the folder's catalog edition stays unmapped even if a single exists", () => {
  const { db } = dbModule;
  const artistMetaId = seedArtist();
  seedCatalogTrack({
    releaseGroupMbid: "rg-bad-blood",
    releaseMbid: "rel-bbx",
    trackMbid: "trk-pompeii",
    recordingMbid: "rec-pompeii",
    title: "Pompeii",
    albumTitle: "Bad Blood",
    editionTitle: "Bad Blood X",
    lengthMs: 214000,
  });
  seedCatalogTrack({
    releaseGroupMbid: "rg-mmxxiii-single",
    releaseMbid: "rel-mmxxiii-single",
    trackMbid: "trk-mmxxiii-single",
    recordingMbid: "rec-mmxxiii-single",
    title: "Pompeii MMXXIII",
    albumTitle: "Pompeii MMXXIII",
    lengthMs: 337000,
  });

  const folder = "/library/stereo-music/Bastille/Bad Blood X (2023)";
  db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, provider, provider_entity_type, provider_id, file_type, library_slot,
      library_root, file_path, relative_path, filename, extension,
      canonical_release_mbid, canonical_release_group_mbid
    ) VALUES (
      ${artistMetaId}, 'apple-music', 'track', '1443355207', 'track', 'stereo',
      'music', ?, 'Bastille/Bad Blood X/102 - Pompeii.m4a', '102 - Pompeii.m4a', 'm4a',
      'rel-bbx', 'rg-bad-blood'
    )
  `).run(`${folder}/102 - Pompeii.m4a`);

  const match = matchModule.matchAudioFileByMetadata(
    `${folder}/101 - Pompeii MMXXIII.m4a`,
    String(artistMetaId),
    "music",
    {
      title: "Pompeii MMXXIII",
      album: "Pompeii MMXXIII",
      durationSeconds: 337,
    },
  );

  assert.equal(match, null, "bonus sitting in a known album folder must not attach to a different release group");
});

test("the same recording on a different album is not a duplicate leftover", () => {
  const { db } = dbModule;
  const artistMetaId = seedArtist();
  seedCatalogTrack({
    releaseGroupMbid: "rg-heartache",
    releaseMbid: "rel-heartache",
    trackMbid: "trk-night-oph",
    recordingMbid: "rec-night",
    title: "Of the Night",
    albumTitle: "Other People’s Heartache",
    lengthMs: 214000,
  });
  seedCatalogTrack({
    releaseGroupMbid: "rg-atbb",
    releaseMbid: "rel-atbb",
    trackMbid: "trk-night-atbb",
    recordingMbid: "rec-night",
    title: "Of the Night",
    albumTitle: "All This Bad Blood",
    lengthMs: 214000,
  });

  const heartacheFolder = "/library/stereo-music/Bastille/Other People's Heartache (2012)";
  db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, file_type, library_slot, library_root, file_path, relative_path, filename, extension,
      canonical_release_mbid, canonical_release_group_mbid, canonical_track_mbid, canonical_recording_mbid
    ) VALUES (
      ${artistMetaId}, 'track', 'stereo', 'music', ?, 'Bastille/Heartache/04 - Of the Night.mp3',
      '04 - Of the Night.mp3', 'mp3',
      'rel-heartache', 'rg-heartache', 'trk-night-oph', 'rec-night'
    )
  `).run(`${heartacheFolder}/04 - Of the Night.mp3`);

  const match = matchModule.matchAudioFileByMetadata(
    "/library/stereo-music/Bastille/All This Bad Blood (2012)/209 - Of the Night.m4a",
    String(artistMetaId),
    "music",
    {
      title: "Of the Night",
      album: "All This Bad Blood",
      durationSeconds: 214,
    },
  );

  assert.ok(match, "All This Bad Blood's own copy must import even if Heartache already has the recording");
  assert.equal(match!.canonicalTrackMbid, "trk-night-atbb");
  assert.equal(match!.canonicalReleaseMbid, "rel-atbb");
  assert.equal(match!.duplicateOfExisting, false);
});

test("filename disc/track plus edition folder pins Things We Lost onto Bad Blood X", () => {
  const artistMetaId = seedArtist();
  seedCatalogTrack({
    releaseGroupMbid: "rg-bad-blood",
    releaseMbid: "rel-atbb",
    trackMbid: "trk-twlitf-atbb",
    recordingMbid: "rec-twlitf-studio",
    title: "Things We Lost in the Fire",
    albumTitle: "Bad Blood",
    editionTitle: "All This Bad Blood",
    position: 2,
    lengthMs: 241000,
  });
  seedCatalogTrack({
    releaseGroupMbid: "rg-bad-blood",
    releaseMbid: "rel-bbx",
    trackMbid: "trk-pompeii-mmxxiii",
    recordingMbid: "rec-pompeii-mmxxiii",
    title: "Pompeii MMXXIII",
    albumTitle: "Bad Blood",
    editionTitle: "Bad Blood X",
    position: 1,
    lengthMs: 337000,
  });
  seedCatalogTrack({
    releaseGroupMbid: "rg-bad-blood",
    releaseMbid: "rel-bbx",
    trackMbid: "trk-pompeii-bbx",
    recordingMbid: "rec-pompeii",
    title: "Pompeii",
    albumTitle: "Bad Blood",
    editionTitle: "Bad Blood X",
    position: 2,
    lengthMs: 214000,
  });
  seedCatalogTrack({
    releaseGroupMbid: "rg-bad-blood",
    releaseMbid: "rel-bbx",
    trackMbid: "trk-twlitf-bbx",
    recordingMbid: "rec-twlitf-anniversary",
    title: "Things We Lost in the Fire",
    albumTitle: "Bad Blood",
    editionTitle: "Bad Blood X",
    position: 3,
    lengthMs: 241000,
  });
  seedCatalogTrack({
    releaseGroupMbid: "rg-bad-blood",
    releaseMbid: "rel-bbx",
    trackMbid: "trk-twlitf-abbey",
    recordingMbid: "rec-twlitf-abbey",
    title: "Things We Lost in the Fire (Abbey Road sessions)",
    albumTitle: "Bad Blood",
    editionTitle: "Bad Blood X",
    mediumPosition: 2,
    position: 2,
    lengthMs: 230000,
  });

  const folder = "/library/stereo-music/Bastille/Bad Blood X (2023)";
  const studio = matchModule.matchAudioFileByMetadata(
    `${folder}/103 - Things We Lost in the Fire.m4a`,
    String(artistMetaId),
    "music",
    {
      title: "Things We Lost in the Fire",
      album: "Bad Blood",
      durationSeconds: 241,
    },
  );
  assert.ok(studio, "103 must import onto the anniversary edition even when Apple tags the group title");
  assert.equal(studio!.canonicalTrackMbid, "trk-twlitf-bbx");
  assert.equal(studio!.canonicalReleaseMbid, "rel-bbx");
  assert.equal(studio!.duplicateOfExisting, false);

  const abbey = matchModule.matchAudioFileByMetadata(
    `${folder}/202 - Things We Lost in the Fire (Abbey Road sessions).m4a`,
    String(artistMetaId),
    "music",
    {
      title: "Things We Lost in the Fire (Abbey Road sessions)",
      album: "Bad Blood",
      durationSeconds: 230,
    },
  );
  assert.ok(abbey, "202 Abbey Road sessions must import onto disc 2 of Bad Blood X");
  assert.equal(abbey!.canonicalTrackMbid, "trk-twlitf-abbey");
  assert.equal(abbey!.canonicalReleaseMbid, "rel-bbx");
});

test("Abbey Road sessions is not a duplicate of an already-imported studio cut", () => {
  const artistMetaId = seedArtist();
  seedCatalogTrack({
    releaseGroupMbid: "rg-bad-blood",
    releaseMbid: "rel-atbb",
    trackMbid: "trk-twlitf-atbb",
    recordingMbid: "rec-twlitf-studio",
    title: "Things We Lost in the Fire",
    albumTitle: "Bad Blood",
    editionTitle: "All This Bad Blood",
    position: 2,
    lengthMs: 241000,
  });
  seedCatalogTrack({
    releaseGroupMbid: "rg-bad-blood",
    releaseMbid: "rel-bbx",
    trackMbid: "trk-twlitf-bbx",
    recordingMbid: "rec-twlitf-anniversary",
    title: "Things We Lost in the Fire",
    albumTitle: "Bad Blood",
    editionTitle: "Bad Blood X",
    position: 3,
    lengthMs: 241000,
  });
  seedCatalogTrack({
    releaseGroupMbid: "rg-bad-blood",
    releaseMbid: "rel-bbx",
    trackMbid: "trk-twlitf-abbey",
    recordingMbid: "rec-twlitf-abbey",
    title: "Things We Lost in the Fire (Abbey Road sessions)",
    albumTitle: "Bad Blood",
    editionTitle: "Bad Blood X",
    mediumPosition: 2,
    position: 2,
    lengthMs: 230000,
  });

  const { db } = dbModule;
  const folder = "/library/stereo-music/Bastille/Bad Blood X (2023)";
  db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, provider, provider_entity_type, provider_id, file_type, library_slot,
      library_root, file_path, relative_path, filename, extension, duration,
      canonical_track_mbid, canonical_recording_mbid,
      canonical_release_mbid, canonical_release_group_mbid
    ) VALUES (
      ${artistMetaId}, 'apple-music', 'track', 'twlitf-103', 'track', 'stereo',
      'music', ?, 'Bastille/Bad Blood X/103 - Things We Lost in the Fire.m4a',
      '103 - Things We Lost in the Fire.m4a', 'm4a', 241,
      'trk-twlitf-bbx', 'rec-twlitf-anniversary',
      'rel-bbx', 'rg-bad-blood'
    )
  `).run(`${folder}/103 - Things We Lost in the Fire.m4a`);

  const abbey = matchModule.matchAudioFileByMetadata(
    `${folder}/202 - Things We Lost in the Fire (Abbey Road sessions).m4a`,
    String(artistMetaId),
    "music",
    {
      title: "Things We Lost in the Fire (Abbey Road sessions)",
      album: "Bad Blood",
      durationSeconds: 241,
    },
  );
  assert.ok(abbey, "202 must import as its own Abbey Road track, not as a leftover of 103");
  assert.equal(abbey!.canonicalTrackMbid, "trk-twlitf-abbey");
  assert.equal(abbey!.canonicalRecordingMbid, "rec-twlitf-abbey");
  assert.equal(abbey!.duplicateOfExisting, false);
});

test("inline video without a provider filename token matches the catalog recording", () => {
  const artistMetaId = seedArtist();
  const { db } = dbModule;
  db.prepare(`
    INSERT INTO Recordings (mbid, title, length_ms, is_video, artist_mbid, video_variant)
    VALUES ('rec-living-video', 'Living', 188000, 1, 'artist-mbid', 'official')
  `).run();

  const match = matchModule.matchVideoFileByMetadata(
    "/library/stereo-music/Bakermat/Living (2016)/01 - Living-video.mp4",
    String(artistMetaId),
    "music",
    {
      title: "Living",
      album: "Living",
      durationSeconds: 188,
    },
  );
  assert.ok(match, "Living-video.mp4 must match without a {TIDAL-id} token");
  assert.equal(match!.fileType, "video");
  assert.equal(match!.canonicalRecordingMbid, "rec-living-video");
  assert.deepEqual(matchModule.matchVideoFileByMetadata(
    "/library/stereo-music/Bakermat/Living (2016)/01 - Living-video.mp4",
    "artist-mbid", "music", { title: "Living", album: "Living", durationSeconds: 188 },
  ), match, "video scanning resolves the same MBID artist boundary");
  assert.equal(match!.mediaId, "");
  assert.equal(match!.duplicateOfExisting, false);
});

test("a file tagged for its own edition is not a duplicate of the same recording elsewhere", () => {
  const artistMetaId = seedArtist();
  seedCatalogTrack({
    releaseGroupMbid: "rg-talkin",
    releaseMbid: "rel-1991",
    trackMbid: "trk-1991",
    recordingMbid: "rec-gus",
    title: "Get Up, Stand Up",
    albumTitle: "Talkin' Blues",
    editionTitle: "Talkin' Blues",
    position: 7,
    lengthMs: 200000,
  });
  seedCatalogTrack({
    releaseGroupMbid: "rg-talkin",
    releaseMbid: "rel-2002",
    trackMbid: "trk-2002",
    recordingMbid: "rec-gus",
    title: "Get Up, Stand Up",
    albumTitle: "Talkin' Blues",
    editionTitle: "Talkin' Blues",
    position: 7,
    lengthMs: 200000,
  });
  seedOffer({
    providerId: "tidal-gus",
    title: "Get Up, Stand Up",
    albumId: "album-2002",
    duration: 200,
    recordingMbid: "rec-gus",
  });
  const { db } = dbModule;
  db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, provider, provider_entity_type, provider_id, file_type, library_slot,
      library_root, file_path, relative_path, filename, extension,
      canonical_release_mbid, canonical_recording_mbid, canonical_track_mbid
    ) VALUES (
      ?, 'tidal', 'track', 'tidal-gus', 'track', 'stereo',
      'music', ?, 'Bob Marley/2002/07.flac', '07 - Get Up, Stand Up.flac', 'flac',
      'rel-2002', 'rec-gus', 'trk-2002'
    )
  `).run(
    artistMetaId,
    "/library/stereo-music/Bob Marley/Talkin Blues (2002)/07 - Get Up, Stand Up.flac",
  );

  const match = matchModule.matchAudioFileByMetadata(
    "/library/stereo-music/Bob Marley/Talkin Blues (1991)/07 - Get Up Stand Up.flac",
    String(artistMetaId),
    "music",
    {
      title: "Get Up Stand Up",
      album: "Talkin' Blues",
      musicbrainzRecordingId: "rec-gus",
      musicbrainzTrackId: "trk-1991",
      musicbrainzAlbumId: "rel-1991",
      durationSeconds: 200,
    },
  );

  assert.ok(match);
  assert.equal(match!.duplicateOfExisting, false);
  assert.equal(match!.canonicalReleaseMbid, "rel-1991");
  assert.equal(match!.canonicalTrackMbid, "trk-1991");
  assert.equal(match!.canonicalRecordingMbid, "rec-gus");
});

test("an interview titled like its siblings stays on the embedded release track", () => {
  const artistMetaId = seedArtist();
  const talks = [
    { trackMbid: "trk-talk-1", recordingMbid: "rec-talk-1", position: 1, lengthMs: 50000 },
    { trackMbid: "trk-talk-5", recordingMbid: "rec-talk-5", position: 5, lengthMs: 52000 },
    { trackMbid: "trk-talk-12", recordingMbid: "rec-talk-12", position: 12, lengthMs: 51173 },
  ];
  for (const talk of talks) {
    seedCatalogTrack({
      releaseGroupMbid: "rg-talkin",
      releaseMbid: "rel-1991",
      trackMbid: talk.trackMbid,
      recordingMbid: talk.recordingMbid,
      title: "Talkin'",
      albumTitle: "Talkin' Blues",
      editionTitle: "Talkin' Blues",
      position: talk.position,
      lengthMs: talk.lengthMs,
    });
  }
  seedCatalogTrack({
    releaseGroupMbid: "rg-talkin",
    releaseMbid: "rel-2002",
    trackMbid: "trk-talk-2002",
    recordingMbid: "rec-talk-12",
    title: "Talkin'",
    albumTitle: "Talkin' Blues",
    editionTitle: "Talkin' Blues",
    position: 13,
    lengthMs: 51173,
  });
  seedOffer({
    providerId: "tidal-talk-12",
    title: "Talkin'",
    albumId: "album-2002",
    duration: 51,
    recordingMbid: "rec-talk-12",
  });
  const { db } = dbModule;
  const folder = "/library/stereo-music/Bob Marley/Talkin Blues (1991)";
  db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, provider, provider_entity_type, provider_id, file_type, library_slot,
      library_root, file_path, relative_path, filename, extension, duration,
      canonical_track_mbid, canonical_recording_mbid, canonical_release_mbid, canonical_release_group_mbid
    ) VALUES (
      ?, 'tidal', 'track', 'tidal-talk-1', 'track', 'stereo',
      'music', ?, 'Bob Marley/1991/01.flac', '01 - Talkin''.flac', 'flac', 50,
      'trk-talk-1', 'rec-talk-1', 'rel-1991', 'rg-talkin'
    )
  `).run(artistMetaId, `${folder}/01 - Talkin'.flac`);
  db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, provider, provider_entity_type, provider_id, file_type, library_slot,
      library_root, file_path, relative_path, filename, extension, duration,
      canonical_track_mbid, canonical_recording_mbid, canonical_release_mbid, canonical_release_group_mbid
    ) VALUES (
      ?, 'tidal', 'track', 'tidal-talk-12', 'track', 'stereo',
      'music', ?, 'Bob Marley/2002/13.flac', '13 - Talkin''.flac', 'flac', 51,
      'trk-talk-2002', 'rec-talk-12', 'rel-2002', 'rg-talkin'
    )
  `).run(artistMetaId, "/library/stereo-music/Bob Marley/Talkin Blues (2002)/13 - Talkin'.flac");

  const match = matchModule.matchAudioFileByMetadata(
    `${folder}/12 - Talkin'.flac`,
    String(artistMetaId),
    "music",
    {
      title: "Talkin'",
      album: "Talkin' Blues",
      musicbrainzRecordingId: "rec-talk-12",
      musicbrainzTrackId: "trk-talk-12",
      musicbrainzAlbumId: "rel-1991",
      durationSeconds: 51,
    },
  );

  assert.ok(match);
  assert.equal(match!.duplicateOfExisting, false);
  assert.equal(match!.canonicalReleaseMbid, "rel-1991");
  assert.equal(match!.canonicalTrackMbid, "trk-talk-12");
  assert.equal(match!.canonicalRecordingMbid, "rec-talk-12");
});

test("a pinned folder still accepts an embedded track id when the title misses", () => {
  const artistMetaId = seedArtist();
  seedCatalogTrack({
    releaseGroupMbid: "rg-talkin",
    releaseMbid: "rel-1991",
    trackMbid: "trk-talk-12",
    recordingMbid: "rec-talk-12",
    title: "Talkin'",
    albumTitle: "Talkin' Blues",
    editionTitle: "Talkin' Blues",
    position: 12,
    lengthMs: 51173,
  });
  const { db } = dbModule;
  const folder = "/library/stereo-music/Bob Marley/Talkin Blues (1991)";
  db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, provider, provider_entity_type, provider_id, file_type, library_slot,
      library_root, file_path, relative_path, filename, extension,
      canonical_track_mbid, canonical_recording_mbid, canonical_release_mbid, canonical_release_group_mbid
    ) VALUES (
      ?, 'tidal', 'track', 'tidal-other', 'track', 'stereo',
      'music', ?, 'Bob Marley/1991/01.flac', '01 - Other.flac', 'flac',
      'trk-other', 'rec-other', 'rel-1991', 'rg-talkin'
    )
  `).run(artistMetaId, `${folder}/01 - Other.flac`);

  const match = matchModule.matchAudioFileByMetadata(
    `${folder}/Spoken intro.flac`,
    String(artistMetaId),
    "music",
    {
      title: "Spoken intro",
      album: "Talkin' Blues",
      musicbrainzRecordingId: "rec-talk-12",
      musicbrainzTrackId: "trk-talk-12",
      musicbrainzAlbumId: "rel-1991",
      durationSeconds: 51,
    },
  );

  assert.ok(match);
  assert.equal(match!.duplicateOfExisting, false);
  assert.equal(match!.canonicalTrackMbid, "trk-talk-12");
  assert.equal(match!.canonicalReleaseMbid, "rel-1991");
});

test("matchVideoFileByMetadata prefers canonical title/duration over provider item on MusicBrainz videos while allowing provider_catalog fallback", () => {
  const artistMetaId = seedArtist();
  const { db } = dbModule;

  const artistItem = db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title)
    VALUES ('tidal', 'artist', 'artist-provider-vid', 'Bastille')
    RETURNING id
  `).get() as { id: number };
  db.prepare(`
    INSERT INTO ProviderArtistMatches (
      provider_artist_item_id, artist_id, match_state, decision_source,
      confidence, method, matcher_version
    ) VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(artistItem.id, artistMetaId);

  const canonicalVideo = db.prepare(`
    INSERT INTO Recordings (
      mbid, artist_metadata_id, artist_mbid, title, length_ms, is_video, metadata_status
    ) VALUES ('vid-mbid-1', ?, 'artist-mbid', 'Canonical Video Title', 200000, 1, 'musicbrainz')
    RETURNING id
  `).get(artistMetaId) as { id: number };
  const canonicalOffer = db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, duration_ms)
    VALUES ('tidal', 'video', 'pv-canonical', 'Provider Renamed Video', 999000)
    RETURNING id
  `).get() as { id: number };
  db.prepare(`
    INSERT INTO ProviderItemCredits (item_id, artist_item_id, ordinal, credited_name)
    VALUES (?, ?, 0, 'Bastille')
  `).run(canonicalOffer.id, artistItem.id);
  db.prepare(`
    INSERT INTO ProviderVideoMatches (
      provider_video_item_id, recording_id, match_state, decision_source,
      confidence, method, matcher_version
    ) VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(canonicalOffer.id, canonicalVideo.id);

  // Provider title must NOT match a canonical MB video whose canonical title differs.
  assert.equal(
    matchModule.matchVideoFileByMetadata(
      "/library/videos/Bastille/Provider Renamed Video.mp4",
      String(artistMetaId),
      "videos",
      { title: "Provider Renamed Video", durationSeconds: 999 },
    ),
    null,
  );

  // Canonical title + duration matches the MB video and prefers the provider match row's recording.
  const canonicalHit = matchModule.matchVideoFileByMetadata(
    "/library/videos/Bastille/Canonical Video Title.mp4",
    String(artistMetaId),
    "videos",
    { title: "Canonical Video Title", durationSeconds: 200 },
  );
  assert.ok(canonicalHit);
  assert.equal(canonicalHit!.canonicalRecordingMbid, "vid-mbid-1");

  // Duration mismatch on canonical video must not resolve via provider duration_ms.
  const canonicalMissingTitle = db.prepare(`
    INSERT INTO Recordings (
      mbid, artist_metadata_id, artist_mbid, title, length_ms, is_video, metadata_status
    ) VALUES ('vid-mbid-2', ?, 'artist-mbid', 'Unknown Video', 210000, 1, 'musicbrainz')
    RETURNING id
  `).get(artistMetaId) as { id: number };
  const missingTitleOffer = db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, duration_ms)
    VALUES ('tidal', 'video', 'pv-no-leak', 'Leaked Provider Title', 210000)
    RETURNING id
  `).get() as { id: number };
  db.prepare(`
    INSERT INTO ProviderItemCredits (item_id, artist_item_id, ordinal, credited_name)
    VALUES (?, ?, 0, 'Bastille')
  `).run(missingTitleOffer.id, artistItem.id);
  db.prepare(`
    INSERT INTO ProviderVideoMatches (
      provider_video_item_id, recording_id, match_state, decision_source,
      confidence, method, matcher_version
    ) VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(missingTitleOffer.id, canonicalMissingTitle.id);

  assert.equal(
    matchModule.matchVideoFileByMetadata(
      "/library/videos/Bastille/Leaked Provider Title.mp4",
      String(artistMetaId),
      "videos",
      { title: "Leaked Provider Title", durationSeconds: 210 },
    ),
    null,
  );
});
