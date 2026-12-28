import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import Database from "better-sqlite3";
import { prepareActiveSchemaEnv, createActiveSchema, closeActiveSchemaDb } from "../../test-support/active-schema-fixture.js";
import { PROVIDER_TRACK_MATCHER_VERSION } from "./provider-track-matcher.js";
const { tempDir: activeTempDir } = prepareActiveSchemaEnv("planning-active");
const activeDbModule = await import("../../database.js");
after(() => closeActiveSchemaDb(activeDbModule, activeTempDir));
const { buildAcquisitionDownloadCommand } = await import("./acquisition-plan-executor.js");
const { evaluateAcquisitionDownload } = await import("./acquisition-download-command.js");
const { resolveEnabledAudioLibraryTarget } = await import("./acquisition-download-command.js");
const { LibraryCurationService } = await import("./library-curation-service.js");
const { AcquisitionPlanningService, listStrandedMonitoredEditions, replanMonitoredEditions } = await import("./acquisition-planning-service.js");

function seedStandardDeluxeFixture(db: Database.Database): number {
  db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-a', 'Artist A')").run();
db.prepare("INSERT INTO Albums (id, mbid, artist_metadata_id, title, artist_mbid) VALUES (1, 'group-a', 1, 'Album A', (SELECT mbid FROM ArtistMetadata WHERE id = 1))").run();
  db.prepare("INSERT INTO AlbumEditions (id, mbid, release_group_id, title, release_group_mbid, artist_mbid) VALUES (1, 'release-a', 1, 'Album A', (SELECT mbid FROM Albums WHERE id = 1), (SELECT artist_mbid FROM Albums WHERE id = 1))").run();
  db.prepare(`
    INSERT INTO Recordings (id, mbid, title) VALUES
      (1, 'recording-1', 'One'),
      (2, 'recording-2', 'Two'),
      (3, 'recording-3', 'Three'),
      (4, 'recording-4', 'Four')
  `).run();
  const insertTrackStatement = db.prepare(`
    INSERT INTO Tracks (id, mbid, album_edition_id, recording_id, medium_position, position, title, release_mbid, recording_mbid) VALUES (@p1, @p2, 1, @p3, 1, @p4, @p5, (SELECT mbid FROM AlbumEditions WHERE id = 1), (SELECT mbid FROM Recordings WHERE id = @p3))
  `);
  const insertTrack = { run: (...values: unknown[]) => insertTrackStatement.run(Object.fromEntries(values.map((value, i) => [`p${i + 1}`, value]))) };
  ["One", "Two", "Three", "Four"].forEach((title, index) =>
    insertTrack.run(index + 1, `track-${index + 1}`, index + 1, index + 1, title));

  db.prepare(`
    INSERT INTO MetadataProfiles (
      id, name, release_type_policy, explicit_policy, require_provider_availability, redundancy_enabled
    ) VALUES (1, 'Default', '{}', 'allow', 1, 0)
  `).run();
  db.prepare(`
    INSERT INTO quality_profiles (
      id, name, allowed_source_formats, preference_order, cutoff,
      continue_upgrades, fallback_policy, output_format, transcode_policy
    ) VALUES (
      1, 'Test', '["lossless","hires-lossless"]',
      '["hires-lossless","lossless","lossy","spatial"]',
      'lossless', 0, 'best_allowed', '{"codec":"flac"}', 'preserve'
    )
  `).run();
  db.prepare(`
    INSERT INTO Libraries (id, name, root_path, metadata_profile_id, quality_profile_id)
    VALUES (1, 'Stereo', '/library/stereo', 1, 1)
  `).run();
  db.prepare(`
    INSERT INTO LibraryArtists (id, library_id, artist_metadata_id, policy) VALUES (1, 1, 1, 'all')
  `).run();
  db.prepare(`
    INSERT INTO LibraryEditions (
      id, library_id, edition_id, selection_mode, reason, curation_version
    ) VALUES (1, 1, 1, 'auto', 'fixture', 1)
  `).run();

  db.prepare(`
    INSERT INTO ProviderItems (
      id, provider, entity_type, provider_id, title, availability
    ) VALUES (10, 'tidal', 'release', 'standard', 'Album A', 'available'),
    (20, 'tidal', 'release', 'deluxe', 'Album A Deluxe', 'available')
  `).run();
  for (let trackId = 1; trackId <= 4; trackId += 1) {
    db.prepare(`
      INSERT INTO ProviderItems (
      id, provider, entity_type, provider_id, title, availability
    ) VALUES (?, 'tidal', 'track', ?, ?, 'available')
    `).run(100 + trackId, `standard-${trackId}`, `Standard ${trackId}`);
    db.prepare(`
      INSERT INTO ProviderEditionMembers (
        id, provider_edition_item_id, member_item_id, medium_position, position
      ) VALUES (?, 10, ?, 1, ?)
    `).run(1000 + trackId, 100 + trackId, trackId);
    db.prepare(`
      INSERT INTO ProviderItemAudioVariants (
        id, provider_item_id, variant_key, quality_class, availability
      ) VALUES (?, ?, 'lossless', 'lossless', 'available')
    `).run(2000 + trackId, 100 + trackId);
  }
  for (let trackId = 1; trackId <= 3; trackId += 1) {
    db.prepare(`
      INSERT INTO ProviderItems (
      id, provider, entity_type, provider_id, title, availability
    ) VALUES (?, 'tidal', 'track', ?, ?, 'available')
    `).run(200 + trackId, `deluxe-${trackId}`, `Deluxe ${trackId}`);
    db.prepare(`
      INSERT INTO ProviderEditionMembers (
        id, provider_edition_item_id, member_item_id, medium_position, position
      ) VALUES (?, 20, ?, 1, ?)
    `).run(3000 + trackId, 200 + trackId, trackId);
    db.prepare(`
      INSERT INTO ProviderItemAudioVariants (
        id, provider_item_id, variant_key, quality_class, availability
      ) VALUES (?, ?, 'hires', 'hires-lossless', 'available')
    `).run(4000 + trackId, 200 + trackId);
  }

  db.prepare(`
    INSERT INTO ProviderEditionMatches (
      id, provider_edition_item_id, edition_id, relation, match_state,
      decision_source, confidence, method, matcher_version,
      matched_track_count, source_track_count, target_track_count,
      source_coverage, target_coverage
    ) VALUES
      (10, 10, 1, 'exact', 'accepted', 'automatic', 1, 'fixture', 1, 4, 4, 4, 1, 1),
      (20, 20, 1, 'source_subset', 'accepted', 'automatic', 0.95, 'fixture', 1, 3, 3, 4, 1, 0.75)
  `).run();
  for (let trackId = 1; trackId <= 4; trackId += 1) {
    db.prepare(`
      INSERT INTO ProviderTrackMatches (
        id, provider_track_item_id, provider_edition_member_id, provider_edition_match_id, track_id,
        recording_id, match_state, decision_source, confidence, method, matcher_version
      ) VALUES (?, ?, ?, 10, ?, ?, 'accepted', 'automatic', 1, 'fixture', ${PROVIDER_TRACK_MATCHER_VERSION})
    `).run(5000 + trackId, 100 + trackId, 1000 + trackId, trackId, trackId);
  }
  for (let trackId = 1; trackId <= 3; trackId += 1) {
    db.prepare(`
      INSERT INTO ProviderTrackMatches (
        id, provider_track_item_id, provider_edition_member_id, provider_edition_match_id, track_id,
        recording_id, match_state, decision_source, confidence, method, matcher_version
      ) VALUES (?, ?, ?, 20, ?, ?, 'accepted', 'automatic', 0.95, 'fixture', ${PROVIDER_TRACK_MATCHER_VERSION})
    `).run(6000 + trackId, 200 + trackId, 3000 + trackId, trackId, trackId);
  }
  return 1;
}

test("planning service materializes HIGH coherent and MAX justified composite plans", async () => {
  const folder = mkdtempSync(path.join(tmpdir(), "discogenius-acquisition-planning-"));
  const db = new Database(path.join(folder, "test.db"));
  try {
    db.pragma("foreign_keys = ON");
    await createActiveSchema(db);
    seedStandardDeluxeFixture(db);
    const service = new AcquisitionPlanningService(db);

    const highPlanId = service.compute({
      libraryId: 1,
      editionId: 1,
      providerPriority: ["tidal"],
      plannerVersion: 1,
    });
    assert.ok(highPlanId);
    assert.deepEqual(db.prepare(`
      SELECT composition, download_mode FROM AcquisitionPlans WHERE id = ?
    `).get(highPlanId), { composition: "single_source", download_mode: "album" });
    assert.deepEqual(
      db.prepare(`
        SELECT provider_edition_match_id, role
        FROM AcquisitionPlanSources WHERE plan_id = ? ORDER BY sort_order
      `).all(highPlanId),
      [{ provider_edition_match_id: 10, role: "primary" }],
    );
    const highCommand = buildAcquisitionDownloadCommand(db, highPlanId!);
    assert.equal(highCommand?.body.acquisitionMode, "album");
    assert.equal(highCommand?.body.providerId, "standard");
    assert.equal(highCommand?.body.libraryId, 1);
    assert.equal(highCommand?.body.acquisitionPlanId, highPlanId);
    assert.equal(highCommand?.body.slot, "stereo");
    assert.equal(highCommand?.body.libraryRoot, "music");
    assert.deepEqual(
      highCommand?.body.trackOffers?.map((offer) => [
        offer.providerTrackItemId,
        offer.providerEditionItemId,
        offer.providerAudioVariantId,
        offer.acquisitionPlanSourceId,
      ]),
      [
        [101, 10, 2001, 1],
        [102, 10, 2002, 1],
        [103, 10, 2003, 1],
        [104, 10, 2004, 1],
      ],
      "Album-mode commands still carry exact per-track provenance for import",
    );

    db.prepare("UPDATE Libraries SET name = 'Spatial-looking stereo library' WHERE id = 1").run();
    assert.equal(
      buildAcquisitionDownloadCommand(db, highPlanId!)?.body.slot,
      "stereo",
      "the quality profile, not the display name, owns the destination slot",
    );
    db.prepare(`
      UPDATE quality_profiles SET allowed_source_formats = '["spatial"]' WHERE id = 1
    `).run();
    const spatialCommand = buildAcquisitionDownloadCommand(db, highPlanId!);
    assert.equal(spatialCommand?.body.slot, "spatial");
    assert.equal(spatialCommand?.body.libraryRoot, "spatial");
    assert.deepEqual(resolveEnabledAudioLibraryTarget(db, 1), {
      libraryId: 1,
      rootPath: "/library/stereo",
      slot: "spatial",
    });
    db.prepare(`
      UPDATE quality_profiles
      SET allowed_source_formats = '["lossless","hires-lossless"]'
      WHERE id = 1
    `).run();
    db.prepare("UPDATE Libraries SET enabled = 0 WHERE id = 1").run();
    assert.equal(
      buildAcquisitionDownloadCommand(db, highPlanId!),
      null,
      "a stale plan for a disabled library must not become a download command",
    );
    assert.equal(resolveEnabledAudioLibraryTarget(db, 1), null);
    db.prepare("UPDATE Libraries SET enabled = 1 WHERE id = 1").run();

    db.prepare(`
      UPDATE quality_profiles
      SET cutoff = 'hires-lossless', continue_upgrades = 1
      WHERE id = 1
    `).run();
    const maxPlanId = service.compute({
      libraryId: 1,
      editionId: 1,
      providerPriority: ["tidal"],
      plannerVersion: 2,
    });
    assert.ok(maxPlanId);
    assert.deepEqual(db.prepare(`
      SELECT composition, download_mode FROM AcquisitionPlans WHERE id = ?
    `).get(maxPlanId), { composition: "composite", download_mode: "tracks" });
    assert.deepEqual(
      db.prepare(`
        SELECT track_id, provider_edition_match_id
        FROM AcquisitionPlanTracks track
        JOIN AcquisitionPlanSources source ON source.id = track.source_id
        WHERE track.plan_id = ?
        ORDER BY track.track_id
      `).all(maxPlanId),
      [
        { track_id: 1, provider_edition_match_id: 20 },
        { track_id: 2, provider_edition_match_id: 20 },
        { track_id: 3, provider_edition_match_id: 20 },
        { track_id: 4, provider_edition_match_id: 10 },
      ],
    );
    const maxCommand = buildAcquisitionDownloadCommand(db, maxPlanId!);
    assert.equal(maxCommand?.body.acquisitionMode, "trackOffers");
    assert.deepEqual(
      maxCommand?.body.trackOffers?.map((offer) => [
        offer.canonicalTrackMbid,
        offer.providerAlbumId,
        offer.providerTrackId,
      ]),
      [
        ["track-1", "deluxe", "deluxe-1"],
        ["track-2", "deluxe", "deluxe-2"],
        ["track-3", "deluxe", "deluxe-3"],
        ["track-4", "standard", "standard-4"],
      ],
      "Composite execution must use normalized source rows rather than a packed provider id",
    );

    db.prepare(`
      INSERT INTO TrackFiles (
        library_id, album_edition_id, track_id, recording_id, file_path,
        relative_path, filename, extension, file_class, library_root, file_type
      ) VALUES (1, 1, 1, 1, '/library/stereo/one.flac', 'one.flac', 'one.flac', 'flac', 'audio', '/library/stereo', 'track')
    `).run();
    const partialCommand = buildAcquisitionDownloadCommand(db, maxPlanId!);
    assert.deepEqual(evaluateAcquisitionDownload(db, maxPlanId!, { trackIds: [1] }),
      { status: "blocked", reason: "imported_files_need_verification" },
      "an imported row whose file has not been inspected cannot retire a request");
    assert.deepEqual(evaluateAcquisitionDownload(db, maxPlanId!, { trackIds: [2, 999999] }),
      { status: "blocked", reason: "missing_requested_tracks" });
    assert.equal(buildAcquisitionDownloadCommand(db, maxPlanId!, { trackIds: [2, 999999] }), null,
      "A partial-track request must not silently discard an obsolete requested identity");
    assert.deepEqual(
      partialCommand?.body.trackOffers?.map((offer) => offer.canonicalTrackMbid),
      ["track-1", "track-2", "track-3", "track-4"],
      "Unverified imported rows must not suppress a download",
    );
    const verified = evaluateAcquisitionDownload(db,maxPlanId!,{verifiedTrackIds:new Set([1])});
    assert.equal(verified.status,'ready');
    if (verified.status === 'ready') assert.deepEqual(verified.command.body.trackOffers?.map(offer => offer.canonicalTrackMbid),['track-2','track-3','track-4']);
    assert.equal(evaluateAcquisitionDownload(db,maxPlanId!,{verifiedTrackIds:new Set([1,2,3,4])}).status,'satisfied');
    assert.equal(evaluateAcquisitionDownload(db,maxPlanId!,{trackIds:[1],verifiedTrackIds:new Set([1])}).status,'satisfied');
    db.prepare('UPDATE AcquisitionPlans SET target_track_count=5 WHERE id=?').run(maxPlanId);
    assert.deepEqual(evaluateAcquisitionDownload(db,maxPlanId!,{verifiedTrackIds:new Set([1,2,3,4])}),{status:'blocked',reason:'missing_assignments'});
    db.prepare('UPDATE AcquisitionPlans SET target_track_count=4,coverage=4 WHERE id=?').run(maxPlanId);
    db.prepare('DELETE FROM AcquisitionPlanTracks WHERE plan_id=? AND track_id=4').run(maxPlanId);
    assert.deepEqual(evaluateAcquisitionDownload(db,maxPlanId!,{verifiedTrackIds:new Set([1,2,3,4])}),{status:'blocked',reason:'missing_assignments'},
      'cached coverage cannot conceal a missing assignment');
  } finally {
    db.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

/**
 * Two Editions of one Release Group whose Recordings MusicBrainz never joined:
 * the target Edition's Tracks point at recordings 1-2, a sibling Edition's at
 * recordings 11-12, and nothing canonical connects them. The provider does:
 * both provider releases carry the same two ISRCs, and only the sibling's
 * tracks are Hi-Res.
 *
 * This is Amy Winehouse's Frank in miniature. Its UK Super Deluxe and Japanese
 * CD editions share zero Recordings, and the Japanese Recordings carry no
 * canonical ISRC at all, yet 12 of 13 core tracks share a TIDAL ISRC and agree
 * on duration to the second. Without the provider-ISRC tier the target is stuck
 * at the lossless tier while identical audio sits unusable in the sibling.
 */
function seedSplitRecordingIsrcFixture(db: Database.Database): void {
  db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-a', 'Artist A')").run();
db.prepare("INSERT INTO Albums (id, mbid, artist_metadata_id, title, artist_mbid) VALUES (1, 'group-a', 1, 'Album A', (SELECT mbid FROM ArtistMetadata WHERE id = 1))").run();
  db.prepare(`
    INSERT INTO AlbumEditions (id, mbid, release_group_id, title, release_group_mbid, artist_mbid) VALUES (1, 'release-target', 1, 'Album A', (SELECT mbid FROM Albums WHERE id = 1), (SELECT artist_mbid FROM Albums WHERE id = 1)),
      (2, 'release-sibling', 1, 'Album A (Japan)', (SELECT mbid FROM Albums WHERE id = 1), (SELECT artist_mbid FROM Albums WHERE id = 1))
  `).run();
  db.prepare(`
    INSERT INTO Recordings (id, mbid, title) VALUES
      (1, 'recording-1', 'One'), (2, 'recording-2', 'Two'),
      (11, 'recording-11', 'One'), (12, 'recording-12', 'Two')
  `).run();
  const insertTrackStatement = db.prepare(`
    INSERT INTO Tracks (id, mbid, album_edition_id, recording_id, medium_position, position, title, release_mbid, recording_mbid) VALUES (@p1, @p2, @p3, @p4, 1, @p5, @p6, (SELECT mbid FROM AlbumEditions WHERE id = @p3), (SELECT mbid FROM Recordings WHERE id = @p4))
  `);
  const insertTrack = { run: (...values: unknown[]) => insertTrackStatement.run(Object.fromEntries(values.map((value, i) => [`p${i + 1}`, value]))) };
  insertTrack.run(1, "track-1", 1, 1, 1, "One");
  insertTrack.run(2, "track-2", 1, 2, 2, "Two");
  insertTrack.run(11, "track-11", 2, 11, 1, "One");
  insertTrack.run(12, "track-12", 2, 12, 2, "Two");

  db.prepare(`
    INSERT INTO MetadataProfiles (id, name, release_type_policy, explicit_policy, require_provider_availability, redundancy_enabled)
    VALUES (1, 'Default', '{}', 'allow', 1, 0)
  `).run();
  db.prepare(`
    INSERT INTO quality_profiles (
      id, name, allowed_source_formats, preference_order, cutoff,
      continue_upgrades, fallback_policy, output_format, transcode_policy
    ) VALUES (
      1, 'Test', '["lossless","hires-lossless"]',
      '["hires-lossless","lossless","lossy","spatial"]',
      'hires-lossless', 1, 'best_allowed', '{"codec":"flac"}', 'preserve'
    )
  `).run();
  db.prepare(`
    INSERT INTO Libraries (id, name, root_path, metadata_profile_id, quality_profile_id)
    VALUES (1, 'Stereo', '/library/stereo', 1, 1)
  `).run();
  db.prepare("INSERT INTO LibraryArtists (id, library_id, artist_metadata_id, policy) VALUES (1, 1, 1, 'all')").run();
  db.prepare(`
    INSERT INTO LibraryEditions (id, library_id, edition_id, selection_mode, reason, curation_version)
    VALUES (1, 1, 1, 'auto', 'fixture', 1)
  `).run();

  db.prepare(`
    INSERT INTO ProviderItems (id, provider, entity_type, provider_id, title, availability) VALUES
      (10, 'tidal', 'release', 'target-release', 'Album A', 'available'),
      (20, 'tidal', 'release', 'sibling-release', 'Album A (Japan)', 'available')
  `).run();

  // Same two ISRCs on both sides; only the sibling's tracks are Hi-Res.
  ["GBAAA0000001", "GBAAA0000002"].forEach((isrc, index) => {
    const position = index + 1;
    db.prepare(`
      INSERT INTO ProviderItems (id, provider, entity_type, provider_id, title, isrc, availability)
      VALUES (?, 'tidal', 'track', ?, ?, ?, 'available')
    `).run(100 + position, `target-${position}`, `Track ${position}`, isrc);
    db.prepare(`
      INSERT INTO ProviderEditionMembers (id, provider_edition_item_id, member_item_id, medium_position, position)
      VALUES (?, 10, ?, 1, ?)
    `).run(1000 + position, 100 + position, position);
    db.prepare(`
      INSERT INTO ProviderItemAudioVariants (id, provider_item_id, variant_key, quality_class, availability)
      VALUES (?, ?, 'lossless', 'lossless', 'available')
    `).run(2000 + position, 100 + position);

    db.prepare(`
      INSERT INTO ProviderItems (id, provider, entity_type, provider_id, title, isrc, availability)
      VALUES (?, 'tidal', 'track', ?, ?, ?, 'available')
    `).run(200 + position, `sibling-${position}`, `Track ${position}`, isrc);
    db.prepare(`
      INSERT INTO ProviderEditionMembers (id, provider_edition_item_id, member_item_id, medium_position, position)
      VALUES (?, 20, ?, 1, ?)
    `).run(3000 + position, 200 + position, position);
    db.prepare(`
      INSERT INTO ProviderItemAudioVariants (id, provider_item_id, variant_key, quality_class, availability)
      VALUES (?, ?, 'hires', 'hires-lossless', 'available')
    `).run(4000 + position, 200 + position);
  });

  db.prepare(`
    INSERT INTO ProviderEditionMatches (
      id, provider_edition_item_id, edition_id, relation, match_state,
      decision_source, confidence, method, matcher_version,
      matched_track_count, source_track_count, target_track_count, source_coverage, target_coverage
    ) VALUES
      (10, 10, 1, 'exact', 'accepted', 'automatic', 1, 'fixture', 1, 2, 2, 2, 1, 1),
      (20, 20, 2, 'exact', 'accepted', 'automatic', 1, 'fixture', 1, 2, 2, 2, 1, 1)
  `).run();
  for (const position of [1, 2]) {
    db.prepare(`
      INSERT INTO ProviderTrackMatches (
        id, provider_track_item_id, provider_edition_member_id, provider_edition_match_id,
        track_id, recording_id, match_state, decision_source, confidence, method, matcher_version
      ) VALUES (?, ?, ?, 10, ?, ?, 'accepted', 'automatic', 1, 'fixture', ${PROVIDER_TRACK_MATCHER_VERSION})
    `).run(5000 + position, 100 + position, 1000 + position, position, position);
    db.prepare(`
      INSERT INTO ProviderTrackMatches (
        id, provider_track_item_id, provider_edition_member_id, provider_edition_match_id,
        track_id, recording_id, match_state, decision_source, confidence, method, matcher_version
      ) VALUES (?, ?, ?, 20, ?, ?, 'accepted', 'automatic', 1, 'fixture', ${PROVIDER_TRACK_MATCHER_VERSION})
    `).run(6000 + position, 200 + position, 3000 + position, 10 + position, 10 + position);
  }
}

test("a sibling edition's provider tracks source this one when they share an ISRC", async () => {
  const folder = mkdtempSync(path.join(tmpdir(), "discogenius-isrc-source-"));
  const db = new Database(path.join(folder, "test.db"));
  try {
    db.pragma("foreign_keys = ON");
    await createActiveSchema(db);
    seedSplitRecordingIsrcFixture(db);

    const planId = new AcquisitionPlanningService(db).compute({
      libraryId: 1,
      editionId: 1,
      providerPriority: ["tidal"],
      plannerVersion: 1,
    });
    assert.ok(planId, "the target edition must still get a plan");

    assert.equal(
      (db.prepare("SELECT quality_tier FROM AcquisitionPlans WHERE id = ?").get(planId) as any).quality_tier,
      "hires-lossless",
      "the Hi-Res sibling sources must be reachable across the Recording split",
    );
    assert.deepEqual(
      db.prepare(`
        SELECT plan_track.track_id, source.provider_edition_match_id
        FROM AcquisitionPlanTracks plan_track
        JOIN AcquisitionPlanSources source ON source.id = plan_track.source_id
        WHERE plan_track.plan_id = ?
        ORDER BY plan_track.track_id
      `).all(planId),
      [
        { track_id: 1, provider_edition_match_id: 20 },
        { track_id: 2, provider_edition_match_id: 20 },
      ],
      "both target tracks source from the sibling provider release",
    );
  } finally {
    db.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a track without a source uses the same performance under another recording, and only that", async () => {
  const sourcesOf = async (sibling: { lengthMs?: number; fileMs?: number; comment?: string }) => {
    const { lengthMs = 200_500, fileMs = 200_500, comment = "" } = sibling;
    const folder = mkdtempSync(path.join(tmpdir(), "discogenius-equal-recording-"));
    const db = new Database(path.join(folder, "test.db"));
    try {
      db.pragma("foreign_keys = ON");
      await createActiveSchema(db);
      seedSplitRecordingIsrcFixture(db);
      // The service was matched to the recording on "Greatest Hits" only.
      db.exec(`
        INSERT INTO Albums (id, mbid, artist_metadata_id, title, artist_mbid) VALUES (2, 'group-b', 1, 'Greatest Hits', 'artist-a');
        UPDATE AlbumEditions SET release_group_id = 2 WHERE id = 2;
        UPDATE ProviderItems SET isrc = NULL;
        DELETE FROM ProviderTrackMatches WHERE id = 5002;
        UPDATE Recordings SET artist_mbid = 'artist-a';
        UPDATE Recordings SET title = 'Let’s Go (Live)', length_ms = 200000 WHERE id = 2;
        UPDATE Recordings SET title = 'Let''s go [live]', length_ms = ${lengthMs} WHERE id = 12;
        UPDATE Recordings SET disambiguation = '${comment}' WHERE id = 2;
        UPDATE Tracks SET length_ms = 200000 WHERE id = 2;
        UPDATE ProviderItems SET duration_ms = ${fileMs} WHERE id = 202;
      `);
      const input = { libraryId: 1, providerPriority: ["tidal"] };
      const curated = new LibraryCurationService(db).evaluateCandidatePlans({ ...input, editionIds: [1] }).get(1);
      assert.equal(curated?.viable, false, "a filled hole is no reason to choose an edition");
      const planId = new AcquisitionPlanningService(db).compute({ ...input, editionId: 1, plannerVersion: 1 });
      return db.prepare(`
        SELECT plan_track.track_id, source.provider_edition_match_id AS source
        FROM AcquisitionPlanTracks plan_track
        JOIN AcquisitionPlanSources source ON source.id = plan_track.source_id
        WHERE plan_track.plan_id = ?
        ORDER BY plan_track.track_id
      `).all(planId);
    } finally {
      db.close();
      rmSync(folder, { recursive: true, force: true });
    }
  };

  assert.deepEqual(await sourcesOf({}), [{ track_id: 1, source: 10 }, { track_id: 2, source: 20 }]);
  const unfilled = [{ track_id: 1, source: 10 }];
  assert.deepEqual(await sourcesOf({ lengthMs: 290_000 }), unfilled, "another performance of the song");
  assert.deepEqual(await sourcesOf({ fileMs: 230_000 }), unfilled, "the service has a longer version");
  assert.deepEqual(await sourcesOf({ comment: "mono" }), unfilled, "the service does not say that it is mono");
});

test("a shared ISRC outside the release group is not a source", async () => {
  const folder = mkdtempSync(path.join(tmpdir(), "discogenius-isrc-scope-"));
  const db = new Database(path.join(folder, "test.db"));
  try {
    db.pragma("foreign_keys = ON");
    await createActiveSchema(db);
    seedSplitRecordingIsrcFixture(db);
    // Move the sibling edition into a different release group. Same ISRCs, same
    // provider, same everything else - a compilation appearance is a different
    // product decision, so it must stop being a source.
    db.prepare("INSERT INTO Albums (id, mbid, artist_metadata_id, title, artist_mbid) VALUES (2, 'group-b', 1, 'Greatest Hits', (SELECT mbid FROM ArtistMetadata WHERE id = 1))").run();
    db.prepare("UPDATE AlbumEditions SET release_group_id = 2 WHERE id = 2").run();

    const planId = new AcquisitionPlanningService(db).compute({
      libraryId: 1,
      editionId: 1,
      providerPriority: ["tidal"],
      plannerVersion: 1,
    });
    assert.ok(planId);
    assert.equal(
      (db.prepare("SELECT quality_tier FROM AcquisitionPlans WHERE id = ?").get(planId) as any).quality_tier,
      "lossless",
      "out-of-release-group ISRC matches must not raise the attainable tier",
    );
  } finally {
    db.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a plan is rebuilt when its inputs change, and reused when they do not", async () => {
  const folder = mkdtempSync(path.join(tmpdir(), "discogenius-plan-fingerprint-"));
  const db = new Database(path.join(folder, "test.db"));
  try {
    db.pragma("foreign_keys = ON");
    await createActiveSchema(db);
    seedStandardDeluxeFixture(db);
    const service = new AcquisitionPlanningService(db);
    const args = {
      libraryId: 1,
      editionId: 1,
      providerPriority: ["tidal"],
      plannerVersion: 1,
    } as const;

    assert.ok(service.compute({ ...args }));
    const firstComputedAt = db.prepare(
      "SELECT computed_at, policy_hash FROM AcquisitionPlans WHERE library_id = 1 AND edition_id = 1 ORDER BY rank LIMIT 1",
    ).get() as { computed_at: string; policy_hash: string };

    // Nothing changed, so the stored plans are exactly what a rebuild would
    // produce. They must be reused rather than rewritten.
    db.prepare("UPDATE AcquisitionPlans SET computed_at = '1999-01-01 00:00:00'").run();
    service.compute({ ...args });
    assert.equal(
      (db.prepare("SELECT computed_at FROM AcquisitionPlans WHERE library_id = 1 AND edition_id = 1 ORDER BY rank LIMIT 1")
        .get() as { computed_at: string }).computed_at,
      "1999-01-01 00:00:00",
      "an unchanged edition must not be replanned",
    );

    // Provider evidence changes: the deluxe release loses a track's Hi-Res
    // variant. That is reachable input, so the plan has to be rebuilt.
    db.prepare("UPDATE ProviderItemAudioVariants SET availability = 'unavailable' WHERE id = 4001").run();
    service.compute({ ...args });
    const afterChange = db.prepare(
      "SELECT computed_at, policy_hash FROM AcquisitionPlans WHERE library_id = 1 AND edition_id = 1 ORDER BY rank LIMIT 1",
    ).get() as { computed_at: string; policy_hash: string };
    assert.notEqual(afterChange.computed_at, "1999-01-01 00:00:00", "changed evidence must replan");
    assert.notEqual(
      afterChange.policy_hash,
      firstComputedAt.policy_hash,
      "the fingerprint must move when the evidence does",
    );

    // A monitored Edition whose selection was released - which is what
    // re-ingesting a provider release does before deleting the plans built on
    // it - must be replanned even when the surviving plans still fingerprint
    // clean. Reusing them there strands the Edition with no selected plan, and
    // the album page then shows no provider and no offers at all.
    db.prepare("UPDATE AcquisitionPlans SET computed_at = '1999-01-01 00:00:00'").run();
    db.prepare("UPDATE LibraryEditions SET preferred_plan_key = NULL WHERE library_id = 1 AND edition_id = 1").run();
    assert.ok(service.compute({ ...args }), "a released selection must be rebuilt");
    assert.ok(
      (db.prepare("SELECT preferred_plan_key FROM LibraryEditions WHERE library_id = 1 AND edition_id = 1")
        .get() as { preferred_plan_key: string | null }).preferred_plan_key,
      "and the Edition must end up pointing at a plan again",
    );

    // Policy changes are equally reachable.
    db.prepare("UPDATE AcquisitionPlans SET computed_at = '1999-01-01 00:00:00'").run();
    db.prepare("UPDATE quality_profiles SET cutoff = 'hires-lossless' WHERE id = 1").run();
    service.compute({ ...args });
    assert.notEqual(
      (db.prepare("SELECT computed_at FROM AcquisitionPlans WHERE library_id = 1 AND edition_id = 1 ORDER BY rank LIMIT 1")
        .get() as { computed_at: string }).computed_at,
      "1999-01-01 00:00:00",
      "a changed quality profile must replan",
    );
  } finally {
    db.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("of two releases with the same music, the plan takes this edition's own, then the less flattened master", async () => {
  const folder = mkdtempSync(path.join(tmpdir(), "discogenius-acquisition-planning-"));
  const db = new Database(path.join(folder, "test.db"));
  try {
    db.pragma("foreign_keys = ON");
    await createActiveSchema(db);
    seedStandardDeluxeFixture(db);
    db.exec(`
      INSERT INTO AlbumEditions (id, mbid, release_group_id, title, release_group_mbid, artist_mbid)
        VALUES (2, 'release-b', 1, 'Album A', 'group-a', 'artist-a');
      INSERT INTO ProviderItems (id, provider, entity_type, provider_id, title, availability)
        VALUES (30, 'tidal', 'release', 'earlier-master', 'Album A', 'available');
      INSERT INTO ProviderItems (id, provider, entity_type, provider_id, title, availability)
        SELECT id + 200, 'tidal', 'track', 'earlier-' || id, title, 'available' FROM ProviderItems WHERE id BETWEEN 101 AND 104;
      INSERT INTO ProviderEditionMembers (id, provider_edition_item_id, member_item_id, medium_position, position)
        SELECT id + 6000, 30, member_item_id + 200, 1, position FROM ProviderEditionMembers WHERE provider_edition_item_id = 10;
      INSERT INTO ProviderItemAudioVariants (id, provider_item_id, variant_key, quality_class, availability)
        SELECT id + 6000, provider_item_id + 200, 'lossless', 'lossless', 'available' FROM ProviderItemAudioVariants WHERE provider_item_id BETWEEN 101 AND 104;
      INSERT INTO ProviderEditionMatches (
        id, provider_edition_item_id, edition_id, relation, match_state, decision_source, confidence, method, matcher_version,
        matched_track_count, source_track_count, target_track_count, source_coverage, target_coverage
      ) VALUES (30, 30, 1, 'exact', 'accepted', 'automatic', 1, 'fixture', 1, 4, 4, 4, 1, 1);
      INSERT INTO ProviderTrackMatches (
        id, provider_track_item_id, provider_edition_member_id, provider_edition_match_id, track_id,
        recording_id, match_state, decision_source, confidence, method, matcher_version
      ) SELECT id + 6000, provider_track_item_id + 200, provider_edition_member_id + 6000, 30, track_id,
          recording_id, match_state, decision_source, confidence, method, matcher_version
        FROM ProviderTrackMatches WHERE provider_edition_match_id = 10;
      DELETE FROM ProviderEditionMatches WHERE id = 20;
    `);
    const setLoudness = db.prepare("UPDATE ProviderItems SET replay_gain = ?, peak = ? WHERE id BETWEEN ? AND ?");
    const best = () => {
      const { plans, bestPlan } = new AcquisitionPlanningService(db).evaluate({ libraryId: 1, editionId: 1, providerPriority: ["tidal"] });
      return { sources: plans[0].sourceIds, dynamics: bestPlan!.dynamics_db };
    };
    assert.deepEqual(best(), { sources: [10], dynamics: null }, "without measurements nothing changes");

    setLoudness.run(-10, 1, 101, 104);
    setLoudness.run(-4, 1, 301, 304);
    assert.deepEqual(best(), { sources: [30], dynamics: 14 });

    // A quieter copy of the same flat master is not more dynamic.
    setLoudness.run(-4, 0.5, 301, 304);
    assert.deepEqual(best(), { sources: [10], dynamics: 8 });

    setLoudness.run(-4, 1, 301, 304);
    db.exec("UPDATE ProviderEditionMatches SET edition_id = 2 WHERE id = 30");
    assert.deepEqual(best().sources, [10], "the release of another edition only fills in");
  } finally {
    db.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("replanMonitoredEditions restores a selected plan after rematch deleted it", async () => {
  const folder = mkdtempSync(path.join(tmpdir(), "discogenius-replan-stranded-"));
  const db = new Database(path.join(folder, "test.db"));
  try {
    db.pragma("foreign_keys = ON");
    await createActiveSchema(db);
    seedStandardDeluxeFixture(db);
    db.prepare(`
      INSERT INTO LibraryAlbums (library_id, release_group_id, selection_mode, curation_version)
      VALUES (1, 1, 'auto', 1)
    `).run();

    const service = new AcquisitionPlanningService(db);
    const planId = service.compute({
      libraryId: 1,
      editionId: 1,
      providerPriority: ["tidal"],
      plannerVersion: 1,
    });
    assert.ok(planId);

    db.prepare("UPDATE LibraryEditions SET preferred_plan_key = NULL WHERE id = 1").run();
    db.prepare("DELETE FROM AcquisitionPlans").run();
    assert.equal(listStrandedMonitoredEditions(db).length, 1);

    const rebuilt = replanMonitoredEditions(db, [{ libraryId: 1, editionId: 1 }]);
    assert.equal(rebuilt, 1);
    const selected = db.prepare(`
      SELECT COUNT(*) AS n FROM SelectedAcquisitionPlans WHERE library_edition_id = 1
    `).get() as { n: number };
    assert.equal(selected.n, 1);
    assert.equal(listStrandedMonitoredEditions(db).length, 0);
  } finally {
    db.close();
    rmSync(folder, { recursive: true, force: true });
  }
});


test("planning one edition uses an indexed selected-plan lookup instead of materializing the library", async () => {
  const folder = mkdtempSync(path.join(tmpdir(), "discogenius-planning-query-"));
  const db = new Database(path.join(folder, "test.db"));
  try {
    await createActiveSchema(db);
    seedStandardDeluxeFixture(db);
    const prepare = db.prepare.bind(db);
    let queryPlan: string[] = [];
    db.prepare = ((sql: string) => {
      const statement = prepare(sql);
      if (sql.includes("AS current_primary_provider_edition_match_id")) {
        const get = statement.get.bind(statement);
        statement.get = (...args: unknown[]) => {
          queryPlan = (prepare("EXPLAIN QUERY PLAN " + sql).all(...args) as Array<{ detail: string }>).map(row => row.detail);
          return get(...args);
        };
      }
      return statement;
    }) as typeof db.prepare;
    new AcquisitionPlanningService(db).compute({ libraryId: 1, editionId: 1, providerPriority: ["tidal"], plannerVersion: 1 });
    assert.ok(queryPlan.length > 0);
    assert.ok(queryPlan.some(detail => /SEARCH current_plan USING (?:COVERING )?INDEX/.test(detail)), queryPlan.join("\n"));
    assert.ok(queryPlan.every(detail => !/MATERIALIZE|SCAN current_plan/.test(detail)), queryPlan.join("\n"));
  } finally {
    db.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a removed provider track cannot remain in a composite acquisition plan", async () => {
  const folder = mkdtempSync(path.join(tmpdir(), "discogenius-plan-unavailable-item-"));
  const db = new Database(path.join(folder, "test.db"));
  try {
    db.pragma("foreign_keys = ON");
    await createActiveSchema(db);
    seedStandardDeluxeFixture(db);
    const service = new AcquisitionPlanningService(db);
    const args = { libraryId: 1, editionId: 1, providerPriority: ["tidal"], plannerVersion: 1 };
    service.compute(args);
    db.prepare("UPDATE ProviderItems SET availability = 'unavailable' WHERE provider = 'tidal' AND entity_type = 'track' AND provider_id = 'deluxe-1'").run();
    service.compute(args);
    const chosen = db.prepare(`
      SELECT item.provider_id FROM AcquisitionPlanTracks pt
      JOIN ProviderTrackMatches match ON match.id = pt.provider_track_match_id
      JOIN ProviderEditionMembers member ON member.id = match.provider_edition_member_id
      JOIN ProviderItems item ON item.id = member.member_item_id
      WHERE item.provider_id = 'deluxe-1'
    `).all();
    assert.equal(chosen.length, 0, "a positive variant cannot override an unavailable resource");
  } finally {
    db.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("an older automatic match still downloads, and one shared item is planned for neither track", async () => {
  const folder = mkdtempSync(path.join(tmpdir(), "discogenius-plan-shared-item-"));
  const db = new Database(path.join(folder, "test.db"));
  try {
    db.pragma("foreign_keys = ON");
    await createActiveSchema(db);
    seedStandardDeluxeFixture(db);
    db.prepare("UPDATE ProviderTrackMatches SET matcher_version = 3, decision_source = 'automatic'").run();
    const service = new AcquisitionPlanningService(db);
    const args = { libraryId: 1, editionId: 1, providerPriority: ["tidal"], plannerVersion: 1 };
    const stalePlanId = service.compute(args);
    assert.ok(stalePlanId, "matcher version is not a candidate veto");
    const staleEvaluation = evaluateAcquisitionDownload(db, stalePlanId!, { allowUnverifiedProjection: true });
    assert.equal(staleEvaluation.status, "ready");
    assert.ok(buildAcquisitionDownloadCommand(db, stalePlanId!));

    // The stored plan's assignment identity must not be rebuilt against a
    // member we are about to retarget. Clear it, then share the item.
    db.prepare("UPDATE LibraryEditions SET preferred_plan_key = NULL WHERE id = 1").run();
    db.exec("DELETE FROM AcquisitionPlans");
    db.prepare("UPDATE ProviderEditionMembers SET member_item_id = 101 WHERE id = 1002").run();
    db.prepare(`
      UPDATE ProviderTrackMatches SET provider_track_item_id = 101
      WHERE provider_edition_member_id = 1002
    `).run();
    const planId = service.compute(args);
    assert.ok(planId, "unique siblings still cover the edition");
    const identities = db.prepare(`
      SELECT item.provider || ':' || item.provider_id AS identity
      FROM AcquisitionPlanTracks plan_track
      JOIN ProviderTrackMatches track_match ON track_match.id = plan_track.provider_track_match_id
      JOIN ProviderEditionMembers member ON member.id = track_match.provider_edition_member_id
      JOIN ProviderItems item ON item.id = member.member_item_id
      WHERE plan_track.plan_id = ?
    `).all(planId) as Array<{ identity: string }>;
    assert.equal(identities.some((row) => row.identity === "tidal:standard-1"), false);
    assert.equal(new Set(identities.map((row) => row.identity)).size, identities.length);
    const offers = buildAcquisitionDownloadCommand(db, planId!)?.body.trackOffers ?? [];
    assert.equal(offers.some((offer) => offer.providerTrackId === "standard-1"), false);
    assert.equal(new Set(offers.map((offer) => offer.providerTrackId)).size, offers.length);

    db.prepare(`
      UPDATE ProviderTrackMatches SET decision_source = 'manual'
      WHERE provider_edition_match_id = 10
    `).run();
    db.prepare(`
      UPDATE ProviderTrackMatches SET match_state = 'rejected'
      WHERE provider_edition_match_id = 20
    `).run();
    const manualPlanId = service.compute(args);
    assert.ok(manualPlanId, "a manual match stays usable at any matcher version");
    const manualIdentities = db.prepare(`
      SELECT item.provider_id AS provider_id
      FROM AcquisitionPlanTracks plan_track
      JOIN ProviderTrackMatches track_match ON track_match.id = plan_track.provider_track_match_id
      JOIN ProviderEditionMembers member ON member.id = track_match.provider_edition_member_id
      JOIN ProviderItems item ON item.id = member.member_item_id
      WHERE plan_track.plan_id = ?
    `).all(manualPlanId) as Array<{ provider_id: string }>;
    assert.equal(manualIdentities.filter((row) => row.provider_id === "standard-1").length, 1);
  } finally {
    db.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a plan that reuses a sibling edition's track matches by recording_id is ready to download", async () => {
  const folder = mkdtempSync(path.join(tmpdir(), "discogenius-plan-sibling-recording-reuse-"));
  const db = new Database(path.join(folder, "test.db"));
  try {
    db.pragma("foreign_keys = ON");
    await createActiveSchema(db);
    seedStandardDeluxeFixture(db);
    db.prepare(`
      INSERT INTO AlbumEditions (id, mbid, release_group_id, title, release_group_mbid, artist_mbid)
      VALUES (2, 'release-b', 1, 'Album A (Sibling Edition)', 'group-a', 'artist-a')
    `).run();
    for (let index = 1; index <= 4; index += 1) {
      db.prepare(`
        INSERT INTO Tracks (
          id, mbid, album_edition_id, recording_id, medium_position, position, title,
          release_mbid, recording_mbid
        ) VALUES (?, ?, 2, ?, 1, ?, ?, 'release-b', ?)
      `).run(10 + index, `track-b-${index}`, index, index, `Track ${index}`, `recording-${index}`);
    }
    db.prepare(`
      UPDATE LibraryEditions SET edition_id = 2, preferred_plan_key = NULL WHERE id = 1
    `).run();
    const planId = new AcquisitionPlanningService(db).compute({
      libraryId: 1, editionId: 2, providerPriority: ["tidal"], plannerVersion: 3,
    });
    assert.ok(planId);
    const mismatchCount = (db.prepare(`
      SELECT COUNT(*) AS n
      FROM AcquisitionPlanTracks plan_track
      JOIN ProviderTrackMatches track_match ON track_match.id = plan_track.provider_track_match_id
      WHERE plan_track.plan_id = ?
        AND track_match.track_id != plan_track.track_id
    `).get(planId) as { n: number }).n;
    assert.equal(mismatchCount, 4);
    assert.equal(
      evaluateAcquisitionDownload(db, planId!, { allowUnverifiedProjection: true }).status,
      "ready",
    );
    assert.ok(buildAcquisitionDownloadCommand(db, planId!));
  } finally {
    db.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a stored plan that names one provider track for two slots is not downloaded", async () => {
  const folder = mkdtempSync(path.join(tmpdir(), "discogenius-plan-ambiguous-offer-"));
  const db = new Database(path.join(folder, "test.db"));
  try {
    db.pragma("foreign_keys = ON");
    await createActiveSchema(db);
    seedStandardDeluxeFixture(db);
    const planId = new AcquisitionPlanningService(db).compute({
      libraryId: 1, editionId: 1, providerPriority: ["tidal"], plannerVersion: 1,
    });
    assert.ok(planId);
    db.prepare(`
      UPDATE ProviderEditionMembers
      SET member_item_id = (
        SELECT member.member_item_id
        FROM AcquisitionPlanTracks plan_track
        JOIN ProviderTrackMatches track_match ON track_match.id = plan_track.provider_track_match_id
        JOIN ProviderEditionMembers member ON member.id = track_match.provider_edition_member_id
        WHERE plan_track.plan_id = ?
        ORDER BY plan_track.track_id
        LIMIT 1
      )
    `).run(planId);
    assert.deepEqual(
      evaluateAcquisitionDownload(db, planId!, { allowUnverifiedProjection: true }),
      { status: "blocked", reason: "ambiguous_offer" },
    );
    assert.equal(buildAcquisitionDownloadCommand(db, planId!), null);
  } finally {
    db.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("an older automatic provider stays ahead of a current lower-priority provider", async () => {
  const folder = mkdtempSync(path.join(tmpdir(), "discogenius-plan-stale-fallback-"));
  const db = new Database(path.join(folder, "test.db"));
  try {
    db.pragma("foreign_keys = ON");
    await createActiveSchema(db);
    seedStandardDeluxeFixture(db);
    db.prepare("UPDATE ProviderTrackMatches SET matcher_version = 3").run();
    db.prepare(`
      INSERT INTO ProviderItems (id, provider, entity_type, provider_id, title, availability)
      VALUES (30, 'qobuz', 'release', 'qobuz-album', 'Album A', 'available')
    `).run();
    db.prepare(`
      INSERT INTO ProviderEditionMatches (
        id, provider_edition_item_id, edition_id, relation, match_state,
        decision_source, confidence, method, matcher_version,
        matched_track_count, source_track_count, target_track_count,
        source_coverage, target_coverage
      ) VALUES (30, 30, 1, 'exact', 'accepted', 'automatic', 1, 'fixture', ?, 4, 4, 4, 1, 1)
    `).run(PROVIDER_TRACK_MATCHER_VERSION);
    for (let trackId = 1; trackId <= 4; trackId += 1) {
      db.prepare(`
        INSERT INTO ProviderItems (id, provider, entity_type, provider_id, title, availability)
        VALUES (?, 'qobuz', 'track', ?, ?, 'available')
      `).run(300 + trackId, `qobuz-${trackId}`, `Qobuz ${trackId}`);
      db.prepare(`
        INSERT INTO ProviderEditionMembers (
          id, provider_edition_item_id, member_item_id, medium_position, position
        ) VALUES (?, 30, ?, 1, ?)
      `).run(8000 + trackId, 300 + trackId, trackId);
      db.prepare(`
        INSERT INTO ProviderItemAudioVariants (
          id, provider_item_id, variant_key, quality_class, availability
        ) VALUES (?, ?, 'lossless', 'lossless', 'available')
      `).run(5000 + trackId, 300 + trackId);
      db.prepare(`
        INSERT INTO ProviderTrackMatches (
          id, provider_track_item_id, provider_edition_member_id, provider_edition_match_id, track_id,
          recording_id, match_state, decision_source, confidence, method, matcher_version
        ) VALUES (?, ?, ?, 30, ?, ?, 'accepted', 'automatic', 1, 'fixture', ?)
      `).run(
        7000 + trackId, 300 + trackId, 8000 + trackId, trackId, trackId,
        PROVIDER_TRACK_MATCHER_VERSION,
      );
    }
    const planId = new AcquisitionPlanningService(db).compute({
      libraryId: 1, editionId: 1, providerPriority: ["tidal", "qobuz"], plannerVersion: 1,
    });
    assert.ok(planId);
    assert.equal(
      (db.prepare("SELECT provider FROM AcquisitionPlans WHERE id = ?").get(planId) as { provider: string }).provider,
      "tidal",
    );
  } finally {
    db.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("preparePlan runs outside withSqliteWriteGate, skips locks when unchanged, and defers only busy editions", async () => {
  const {
    captureSqliteWriteLockLabels,
    takeSqliteWriteLockLabels,
    writeLockDiagnostics,
  } = await import("../commands/worker/sqlite-write-lock.js");
  const { replanMonitoredEditionsAsync } = await import("./acquisition-planning-service.js");

  const folder = mkdtempSync(path.join(tmpdir(), "discogenius-plan-split-gate-"));
  const db = new Database(path.join(folder, "test.db"));
  try {
    db.pragma("foreign_keys = ON");
    await createActiveSchema(db);
    seedStandardDeluxeFixture(db);
    db.prepare(`
      INSERT INTO AlbumEditions (id, mbid, release_group_id, title, release_group_mbid, artist_mbid)
      VALUES (2, 'release-b', 1, 'Album A (Second Edition)', 'group-a', 'artist-a')
    `).run();
    for (let index = 1; index <= 4; index += 1) {
      db.prepare(`
        INSERT INTO Tracks (
          id, mbid, album_edition_id, recording_id, medium_position, position, title,
          release_mbid, recording_mbid
        ) VALUES (?, ?, 2, ?, 1, ?, ?, 'release-b', ?)
      `).run(20 + index, `track-b-${index}`, index, index, `Track ${index}`, `recording-${index}`);
    }
    db.prepare(`
      INSERT INTO LibraryAlbums (library_id, release_group_id, selection_mode, curation_version)
      VALUES (1, 1, 'auto', 1)
    `).run();
    db.prepare(`
      INSERT INTO LibraryEditions (id, library_id, edition_id, selection_mode, plan_selection_mode, curation_version)
      VALUES (2, 1, 2, 'auto', 'auto', 1)
    `).run();

    // Observe whether the global SQLite write lock is held when candidate SQL runs inside preparePlan().
    const lockHeldDuringPrepare: boolean[] = [];
    const originalPrepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => {
      if (sql.includes("WITH target_track AS MATERIALIZED")) {
        lockHeldDuringPrepare.push(writeLockDiagnostics().held);
      }
      return originalPrepare(sql);
    }) as typeof db.prepare;

    const editions = [
      { libraryId: 1, editionId: 1 },
      { libraryId: 1, editionId: 2 },
    ];

    captureSqliteWriteLockLabels(true);
    takeSqliteWriteLockLabels();
    const first = await replanMonitoredEditionsAsync(db, editions, {
      writeGate: activeDbModule.withSqliteWriteGate,
      label: "provider-release-replan:tidal",
      plannerVersion: 1,
    });
    const firstLabels = takeSqliteWriteLockLabels();

    assert.equal(first.rebuilt, 2);
    assert.equal(first.unchanged, 0);
    assert.deepEqual(first.deferred, []);
    assert.deepEqual(firstLabels, ["provider-release-replan:tidal", "provider-release-replan:tidal"]);
    assert.ok(lockHeldDuringPrepare.length >= 2, "expected preparePlan candidate SQL to run for both editions");
    assert.ok(lockHeldDuringPrepare.every((held) => held === false), "preparePlan must run outside withSqliteWriteGate");

    // Re-running with nothing changed must acquire ZERO write gates.
    lockHeldDuringPrepare.length = 0;
    takeSqliteWriteLockLabels();
    const second = await replanMonitoredEditionsAsync(db, editions, {
      writeGate: activeDbModule.withSqliteWriteGate,
      label: "provider-release-replan:tidal",
      plannerVersion: 1,
    });
    const secondLabels = takeSqliteWriteLockLabels();
    assert.equal(second.rebuilt, 0);
    assert.equal(second.unchanged, 2);
    assert.deepEqual(second.deferred, []);
    assert.deepEqual(secondLabels, [], `unchanged replan must acquire 0 write gates, got: ${secondLabels.join(", ")}`);
    assert.ok(lockHeldDuringPrepare.every((held) => held === false));

    // Mark edition 2's active plan as owned by a started DownloadAlbum command,
    // and invalidate both plans so both want to rebuild. Edition 2 must be deferred
    // while edition 1 still commits cleanly.
    const plan1Before = (db.prepare("SELECT id FROM AcquisitionPlans WHERE library_id = 1 AND edition_id = 1").get() as { id: number }).id;
    const plan2Before = (db.prepare("SELECT id FROM AcquisitionPlans WHERE library_id = 1 AND edition_id = 2").get() as { id: number }).id;
    db.prepare(`
      INSERT INTO commands (name, status, payload)
      VALUES ('DownloadAlbum', 'started', json_object('acquisitionPlanId', ?))
    `).run(plan2Before);
    db.prepare("UPDATE AcquisitionPlans SET state = 'stale' WHERE library_id = 1 AND edition_id IN (1, 2)").run();

    takeSqliteWriteLockLabels();
    const third = await replanMonitoredEditionsAsync(
      db,
      [{ libraryId: 1, editionId: 2 }, { libraryId: 1, editionId: 1 }],
      {
        writeGate: activeDbModule.withSqliteWriteGate,
        label: "provider-release-replan:tidal",
        plannerVersion: 1,
      },
    );
    const thirdLabels = takeSqliteWriteLockLabels();
    captureSqliteWriteLockLabels(false);

    assert.equal(third.rebuilt, 1);
    assert.equal(third.unchanged, 0);
    assert.deepEqual(third.deferred, [{ libraryId: 1, editionId: 2 }]);
    assert.deepEqual(thirdLabels, ["provider-release-replan:tidal", "provider-release-replan:tidal"]);
    const plan1After = db.prepare("SELECT id, state FROM AcquisitionPlans WHERE library_id = 1 AND edition_id = 1").get() as { id: number; state: string };
    const plan2After = db.prepare("SELECT id, state FROM AcquisitionPlans WHERE library_id = 1 AND edition_id = 2").get() as { id: number; state: string };
    assert.equal(plan1After.state, "current");
    assert.notEqual(plan1After.id, plan1Before);
    assert.equal(plan2After.id, plan2Before, "busy edition's plan must stay untouched");
  } finally {
    captureSqliteWriteLockLabels(false);
    db.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
