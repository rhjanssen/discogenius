import { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { prepareActiveSchemaEnv, closeActiveSchemaDb } from "../../test-support/active-schema-fixture.js";
const { tempDir: activeTempDir } = prepareActiveSchemaEnv("acquisition-active");
const activeDbModule = await import("../../database.js");
const { createBaselineSchemaV41 } = activeDbModule;
after(() => closeActiveSchemaDb(activeDbModule, activeTempDir));
import { AcquisitionPlanRepository } from "./acquisition-plan-repository.js";

test("plan replacement is atomic and partial completion counts only imported assigned tracks", () => {
  const folder = mkdtempSync(path.join(tmpdir(), "discogenius-acquisition-plan-"));
  const db = new Database(path.join(folder, "test.db"));
  try {
    db.pragma("foreign_keys = ON");
    createBaselineSchemaV41(db);
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist', 'Artist');
      WITH fixture(id,mbid,artist_metadata_id,title) AS (VALUES (1, 'group', 1, 'Group'))
      INSERT INTO Albums (id,mbid,artist_metadata_id,title,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.artist_metadata_id,fixture.title,(SELECT mbid FROM ArtistMetadata WHERE id=fixture.artist_metadata_id) FROM fixture;
      WITH fixture(id,mbid,release_group_id,title) AS (VALUES (1, 'release', 1, 'Release'))
      INSERT INTO AlbumEditions (id,mbid,release_group_id,title,release_group_mbid,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.release_group_id,fixture.title,(SELECT mbid FROM Albums WHERE id=fixture.release_group_id),(SELECT artist_mbid FROM Albums WHERE id=fixture.release_group_id) FROM fixture;
      INSERT INTO Recordings (id, mbid, title) VALUES (1, 'recording-1', 'One'), (2, 'recording-2', 'Two');
      WITH fixture(id,mbid,album_edition_id,recording_id,medium_position,position,title) AS (VALUES (1, 'track-1', 1, 1, 1, 1, 'One'), (2, 'track-2', 1, 2, 1, 2, 'Two'))
      INSERT INTO Tracks (id,mbid,album_edition_id,recording_id,medium_position,position,title,release_mbid,recording_mbid)
      SELECT fixture.id,fixture.mbid,fixture.album_edition_id,fixture.recording_id,fixture.medium_position,fixture.position,fixture.title,(SELECT mbid FROM AlbumEditions WHERE id=fixture.album_edition_id),(SELECT mbid FROM Recordings WHERE id=fixture.recording_id) FROM fixture;
      INSERT INTO MetadataProfiles (id, name, release_type_policy) VALUES (1, 'Default', '{}');
      INSERT INTO quality_profiles (
        id, name, allowed_source_formats, preference_order, cutoff,
        fallback_policy, output_format, transcode_policy
      ) VALUES (1, 'High', '[]', '[]', 'lossless', 'best', '{}', 'preserve');
      INSERT INTO Libraries (id, name, root_path, metadata_profile_id, quality_profile_id)
        VALUES (1, 'Stereo', '/library/stereo', 1, 1);
      INSERT INTO LibraryEditions (
        id, library_id, edition_id, selection_mode, curation_version
      ) VALUES (1, 1, 1, 'auto', 1);
      INSERT INTO ProviderItems (
      id, provider, entity_type, provider_id
    ) VALUES (1, 'tidal', 'release', 'provider-release'),
    (2, 'tidal', 'track', 'provider-track-1'),
    (3, 'tidal', 'track', 'provider-track-2');
      INSERT INTO ProviderEditionMembers (
        id, provider_edition_item_id, member_item_id, medium_position, position
      ) VALUES (1, 1, 2, 1, 1), (2, 1, 3, 1, 2);
      INSERT INTO ProviderEditionMatches (
        id, provider_edition_item_id, edition_id, relation, match_state,
        decision_source, confidence, method, matcher_version,
        matched_track_count, source_track_count, target_track_count,
        source_coverage, target_coverage
      ) VALUES (1, 1, 1, 'exact', 'accepted', 'automatic', 1, 'external_id', 1, 2, 2, 2, 1, 1);
      INSERT INTO ProviderTrackMatches (
        id, provider_track_item_id, provider_edition_member_id, provider_edition_match_id, track_id,
        recording_id, match_state, decision_source, confidence, method, matcher_version
      ) VALUES (1, 2, 1, 1, 1, 1, 'accepted', 'automatic', 1, 'external_id', 1),
               (2, 3, 2, 1, 2, 2, 'accepted', 'automatic', 1, 'external_id', 1);
      INSERT INTO ProviderItemAudioVariants (
        id, provider_item_id, variant_key, quality_class, availability
      ) VALUES (1, 2, 'lossless', 'lossless', 'available'),
               (2, 3, 'lossless', 'lossless', 'available');
    `);
    const repository = new AcquisitionPlanRepository(db);
    repository.storeChosenPlan({
      libraryId: 1,
      editionId: 1,
      targetTrackCount: 2,
      plannerVersion: 1,
      policyHash: "policy",
      computedAt: "2026-07-29T00:00:00.000Z",
      plans: [{
        provider: "tidal",
        composition: "single_source",
        downloadMode: "album",
        sourceIds: [1],
        preferredSourceId: null,
        coverage: 2,
        qualityTier: "lossless",
        explicitContent: "clean",
        explicitnessCounts: {
          explicitTrackCount: 0,
          cleanTrackCount: 2,
          unknownExplicitnessCount: 0,
        },
        planKey: "tidal|lossless|clean|single_source|1|lossless",
        tracks: [
          {
            trackId: 1,
            providerEditionMatchId: 1,
            providerTrackMatchId: 1,
            providerEditionMemberId: 1,
            providerAudioVariantId: 1,
            sourceQuality: "lossless",
          },
          {
            trackId: 2,
            providerEditionMatchId: 1,
            providerTrackMatchId: 2,
            providerEditionMemberId: 2,
            providerAudioVariantId: 2,
            sourceQuality: "lossless",
          },
        ],
      }],
    });
    db.prepare(`
      INSERT INTO TrackFiles (
        library_id, album_edition_id, track_id, recording_id, file_path, relative_path,
        filename, extension, file_class, source_quality, imported_quality, library_root, file_type
      ) VALUES (1, 1, 1, 1, '/library/stereo/one.flac', 'one.flac', 'one.flac',
                'flac', 'audio', 'lossless', 'lossless', 'music', 'track')
    `).run();
    assert.deepEqual(repository.getCompletion(1, 1), {
      trackCount: 2,
      assignedCount: 2,
      completeCount: 1,
    });
  } finally {
    db.close();
    rmSync(folder, { recursive: true, force: true });
  }
});


test("a manual plan choice is compared by exact track set, not by count", () => {
  const folder = mkdtempSync(path.join(tmpdir(), "discogenius-plan-trackset-"));
  const db = new Database(path.join(folder, "test.db"));
  try {
    db.pragma("foreign_keys = ON");
    createBaselineSchemaV41(db);
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist', 'Artist');
      WITH fixture(id,mbid,artist_metadata_id,title) AS (VALUES (1, 'group', 1, 'Group'))
      INSERT INTO Albums (id,mbid,artist_metadata_id,title,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.artist_metadata_id,fixture.title,(SELECT mbid FROM ArtistMetadata WHERE id=fixture.artist_metadata_id) FROM fixture;
      WITH fixture(id,mbid,release_group_id,title) AS (VALUES (1, 'release', 1, 'Release'))
      INSERT INTO AlbumEditions (id,mbid,release_group_id,title,release_group_mbid,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.release_group_id,fixture.title,(SELECT mbid FROM Albums WHERE id=fixture.release_group_id),(SELECT artist_mbid FROM Albums WHERE id=fixture.release_group_id) FROM fixture;
      INSERT INTO Recordings (id, mbid, title)
        VALUES (1, 'rec-1', 'One'), (2, 'rec-2', 'Two'), (3, 'rec-3', 'Three');
      WITH fixture(id,mbid,album_edition_id,recording_id,medium_position,position,title) AS (VALUES (1, 'track-1', 1, 1, 1, 1, 'One'),
               (2, 'track-2', 1, 2, 1, 2, 'Two'),
               (3, 'track-3', 1, 3, 1, 3, 'Three'))
      INSERT INTO Tracks (id,mbid,album_edition_id,recording_id,medium_position,position,title,release_mbid,recording_mbid)
      SELECT fixture.id,fixture.mbid,fixture.album_edition_id,fixture.recording_id,fixture.medium_position,fixture.position,fixture.title,(SELECT mbid FROM AlbumEditions WHERE id=fixture.album_edition_id),(SELECT mbid FROM Recordings WHERE id=fixture.recording_id) FROM fixture;
      INSERT INTO MetadataProfiles (id, name, release_type_policy) VALUES (1, 'Default', '{}');
      INSERT INTO quality_profiles (
        id, name, allowed_source_formats, preference_order, cutoff,
        fallback_policy, output_format, transcode_policy
      ) VALUES (1, 'High', '[]', '[]', 'lossless', 'best', '{}', 'preserve');
      INSERT INTO Libraries (id, name, root_path, metadata_profile_id, quality_profile_id)
        VALUES (1, 'Stereo', '/library/stereo', 1, 1);
      INSERT INTO LibraryEditions (id, library_id, edition_id, selection_mode, curation_version)
        VALUES (1, 1, 1, 'auto', 1);
      INSERT INTO ProviderItems (id, provider, entity_type, provider_id)
        VALUES (1, 'tidal', 'release', 'provider-release'),
               (2, 'tidal', 'track', 'pt-1'),
               (3, 'tidal', 'track', 'pt-2'),
               (4, 'tidal', 'track', 'pt-3');
      INSERT INTO ProviderEditionMembers (
        id, provider_edition_item_id, member_item_id, medium_position, position
      ) VALUES (1, 1, 2, 1, 1), (2, 1, 3, 1, 2), (3, 1, 4, 1, 3);
      INSERT INTO ProviderEditionMatches (
        id, provider_edition_item_id, edition_id, relation, match_state,
        decision_source, confidence, method, matcher_version,
        matched_track_count, source_track_count, target_track_count,
        source_coverage, target_coverage
      ) VALUES (1, 1, 1, 'exact', 'accepted', 'automatic', 1, 'external_id', 1, 3, 3, 3, 1, 1);
      INSERT INTO ProviderTrackMatches (
        id, provider_track_item_id, provider_edition_member_id, provider_edition_match_id,
        track_id, recording_id, match_state, decision_source, confidence, method, matcher_version
      ) VALUES (1, 2, 1, 1, 1, 1, 'accepted', 'automatic', 1, 'external_id', 1),
               (2, 3, 2, 1, 2, 2, 'accepted', 'automatic', 1, 'external_id', 1),
               (3, 4, 3, 1, 3, 3, 'accepted', 'automatic', 1, 'external_id', 1);
      INSERT INTO ProviderItemAudioVariants (
        id, provider_item_id, variant_key, quality_class, availability
      ) VALUES (1, 2, 'lossless', 'lossless', 'available'),
               (2, 3, 'lossless', 'lossless', 'available'),
               (3, 4, 'lossless', 'lossless', 'available');
    `);

    const repository = new AcquisitionPlanRepository(db);
    const base = {
      provider: "tidal",
      composition: "single_source" as const,
      downloadMode: "tracks" as const,
      sourceIds: [1],
      preferredSourceId: null,
      coverage: 2,
      qualityTier: "lossless" as const,
      explicitContent: "clean" as const,
      explicitnessCounts: {
        explicitTrackCount: 0,
        cleanTrackCount: 2,
        unknownExplicitnessCount: 0,
      },
    };
    const track = (trackId: number) => ({
      trackId,
      providerEditionMatchId: 1,
      providerTrackMatchId: trackId,
      providerEditionMemberId: trackId,
      providerAudioVariantId: trackId,
      sourceQuality: "lossless" as const,
    });

    // Both plans carry two tracks. The best covers {1,2}; the user's covers
    // {1,3} and therefore misses a track the best plan delivers.
    const best = { ...base, planKey: "best", tracks: [track(1), track(2)] };
    const preferred = { ...base, planKey: "preferred", tracks: [track(1), track(3)] };

    const result = repository.storeChosenPlan({
      libraryId: 1,
      editionId: 1,
      targetTrackCount: 3,
      plans: [best, preferred],
      preferredPlanKey: "preferred",
      plannerVersion: 1,
      policyHash: "policy",
    });
    assert.ok(result);
    assert.equal(result.preferenceHonored, false, "an equal count is not equivalent coverage");
    assert.equal(result.selectedPlanKey, "best");

    // A lock preserves the user's intent regardless of the coverage gap.
    const locked = repository.storeChosenPlan({
      libraryId: 1,
      editionId: 1,
      targetTrackCount: 3,
      plans: [best, preferred],
      preferredPlanKey: "preferred",
      lockPreference: true,
      plannerVersion: 1,
      policyHash: "policy",
    });
    assert.ok(locked);
    assert.equal(locked.preferenceHonored, true);
    assert.equal(locked.selectedPlanKey, "preferred");
  } finally {
    db.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
