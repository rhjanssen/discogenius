import { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { ensureEditionBarcodeIndex } from "../../database/schema/edition-barcode-index.js";
import { prepareActiveSchemaEnv, closeActiveSchemaDb } from "../../test-support/active-schema-fixture.js";
const { tempDir: activeTempDir } = prepareActiveSchemaEnv("acquisition-active");
const { ProviderReleaseIngestionService } = await import("./provider-release-ingestion-service.js");
const { PROVIDER_TRACK_MATCHER_VERSION } = await import("../music/provider-track-matcher.js");
const activeDbModule = await import("../../database.js");
const { createBaselineSchemaV41 } = activeDbModule;
after(() => closeActiveSchemaDb(activeDbModule, activeTempDir));


function withDb(run: (db: Database.Database) => void): void {
  const folder = mkdtempSync(path.join(tmpdir(), "discogenius-provider-release-ingestion-"));
  const db = new Database(path.join(folder, "test.db"));
  try {
    db.pragma("foreign_keys = ON");
    createBaselineSchemaV41(db);
    ensureEditionBarcodeIndex(db);
    run(db);
  } finally {
    db.close();
    rmSync(folder, { recursive: true, force: true });
  }
}

function trackMember(over: {
  providerId: string;
  title: string;
  mediumPosition: number;
  position: number;
  durationMs: number;
  isrc?: string;
  version?: string | null;
  contextualTitle?: string | null;
  contextualDurationMs?: number | null;
}) {
  return {
    item: {
      provider: "tidal",
      entityType: "track" as const,
      providerId: over.providerId,
      title: over.title,
      version: over.version ?? null,
      isrc: over.isrc,
      durationMs: over.durationMs,
      availability: "available" as const,
    },
    mediumPosition: over.mediumPosition,
    position: over.position,
    contextualTitle: over.contextualTitle ?? null,
    contextualDurationMs: over.contextualDurationMs ?? null,
  };
}

// The provider edition member — not the provider item — carries this release's
// structure. Ingestion used to feed the matcher nulls for medium/position, so a
// track whose only distinguishing evidence was its slot could not be matched.
// Bastille's "Give Me the Future + Dreams of the Past" is the real case: TIDAL
// flattens the disc-2 reprise to the plain base title, and the disc-1 original
// carries that exact title for real.
test("provider edition member structure decides the Bastille reprise", () => {
  withDb((db) => {
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-bastille', 'Bastille');
      WITH fixture(id,mbid,artist_metadata_id,title) AS (VALUES (1, 'group-gmtf', 1, 'Give Me the Future + Dreams of the Past'))
      INSERT INTO Albums (id,mbid,artist_metadata_id,title,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.artist_metadata_id,fixture.title,(SELECT mbid FROM ArtistMetadata WHERE id=fixture.artist_metadata_id) FROM fixture;
      WITH fixture(id,mbid,release_group_id,title) AS (VALUES (1, '18d7cf25-d2fa-448a-ae11-72aa6b474a42', 1, 'Give Me the Future + Dreams of the Past'))
      INSERT INTO AlbumEditions (id,mbid,release_group_id,title,release_group_mbid,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.release_group_id,fixture.title,(SELECT mbid FROM Albums WHERE id=fixture.release_group_id),(SELECT artist_mbid FROM Albums WHERE id=fixture.release_group_id) FROM fixture;
      INSERT INTO Recordings (id, mbid, title, length_ms) VALUES
        (1, 'rec-dlb',          'Distorted Light Beam',           177000),
        (2, 'rec-thelma',       'Thelma + Louise',                138000),
        (3, 'rec-family-ties',  'Family Ties',                    167000),
        (4, 'rec-dlb-reprise',  'Distorted Light Beam (reprise)',  204000),
        (5, 'rec-revolution',   'Revolution',                     183000);
      WITH fixture(id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms) AS (VALUES (1, 't-dlb',         1, 1, 1, 1, 'Distorted Light Beam',           177000),
        (2, 't-thelma',      1, 2, 1, 2, 'Thelma + Louise',                138000),
        (3, 't-family',      1, 3, 2, 3, 'Family Ties',                    167000),
        (4, 't-dlb-reprise', 1, 4, 2, 4, 'Distorted Light Beam (reprise)', 204000),
        (5, 't-revolution',  1, 5, 2, 5, 'Revolution',                     183000))
      INSERT INTO Tracks (id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms,release_mbid,recording_mbid)
      SELECT fixture.id,fixture.mbid,fixture.album_edition_id,fixture.recording_id,fixture.medium_position,fixture.position,fixture.title,fixture.length_ms,(SELECT mbid FROM AlbumEditions WHERE id=fixture.album_edition_id),(SELECT mbid FROM Recordings WHERE id=fixture.recording_id) FROM fixture;
    `);

    const result = new ProviderReleaseIngestionService(db).ingest({
      canonicalReleaseId: 1,
      matcherVersion: 1,
      release: {
        provider: "tidal",
        entityType: "release",
        providerId: "243860257",
        title: "Give Me The Future + Dreams Of The Past",
        availability: "available",
      },
      members: [
        trackMember({ providerId: "p-dlb", title: "Distorted Light Beam", mediumPosition: 1, position: 1, durationMs: 177000 }),
        trackMember({ providerId: "p-thelma", title: "Thelma + Louise", mediumPosition: 1, position: 2, durationMs: 138000 }),
        trackMember({ providerId: "p-family", title: "Family Ties", mediumPosition: 2, position: 3, durationMs: 167000 }),
        // TIDAL shows this as the plain base title; only the slot and runtime
        // distinguish it from the disc-1 original.
        trackMember({ providerId: "p-dlb-reprise", title: "Distorted Light Beam", mediumPosition: 2, position: 4, durationMs: 204000 }),
        trackMember({ providerId: "p-revolution", title: "Revolution", mediumPosition: 2, position: 5, durationMs: 183000 }),
      ],
    });

    assert.equal(result.acceptedTrackCount, 5, "every canonical track must be assigned once");

    const assignments = db.prepare(`
      SELECT t.title AS canonical_title, pi.provider_id AS provider_track, ptm.match_state, ptm.method
      FROM ProviderTrackMatches ptm
      JOIN Tracks t ON t.id = ptm.track_id
      JOIN ProviderEditionMembers mem ON mem.id = ptm.provider_edition_member_id
      JOIN ProviderItems pi ON pi.id = mem.member_item_id
      ORDER BY t.medium_position, t.position
    `).all() as Array<{ canonical_title: string; provider_track: string; match_state: string; method: string }>;

    assert.deepEqual(
      assignments.map((row) => [row.canonical_title, row.provider_track]),
      [
        ["Distorted Light Beam", "p-dlb"],
        ["Thelma + Louise", "p-thelma"],
        ["Family Ties", "p-family"],
        ["Distorted Light Beam (reprise)", "p-dlb-reprise"],
        ["Revolution", "p-revolution"],
      ],
      "The disc-2 reprise must take the disc-2 provider track, not consume the disc-1 original",
    );
    assert.ok(
      assignments.every((row) => row.match_state === "accepted"),
      "no canonical track may be left ambiguous when the slot proves the match",
    );

    const relation = db.prepare(
      "SELECT relation, matched_track_count, target_track_count FROM ProviderEditionMatches",
    ).get() as { relation: string; matched_track_count: number; target_track_count: number };
    assert.equal(relation.relation, "exact");
    assert.equal(relation.matched_track_count, 5);
    assert.equal(relation.target_track_count, 5);
  });
});

// Restoring structure must not let a track combined in from elsewhere claim a
// variant title. A one-sided qualifier is only credible at the SAME slot; live
// cuts routinely share the studio runtime, so duration alone proves nothing.
// This is the Amy Winehouse "Rehab (live at Kalkscheune, Berlin)" shape.
test("structure does not let a cross-slot studio track cover a live variant", () => {
  withDb((db) => {
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-amy', 'Amy Winehouse');
      WITH fixture(id,mbid,artist_metadata_id,title) AS (VALUES (1, 'group-btb', 1, 'Back to Black'))
      INSERT INTO Albums (id,mbid,artist_metadata_id,title,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.artist_metadata_id,fixture.title,(SELECT mbid FROM ArtistMetadata WHERE id=fixture.artist_metadata_id) FROM fixture;
      WITH fixture(id,mbid,release_group_id,title) AS (VALUES (1, 'release-btb-de', 1, 'Back to Black (German edition)'))
      INSERT INTO AlbumEditions (id,mbid,release_group_id,title,release_group_mbid,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.release_group_id,fixture.title,(SELECT mbid FROM Albums WHERE id=fixture.release_group_id),(SELECT artist_mbid FROM Albums WHERE id=fixture.release_group_id) FROM fixture;
      INSERT INTO Recordings (id, mbid, title, length_ms) VALUES
        (1, 'rec-rehab-live', 'Rehab (live at Kalkscheune, Berlin)', 213000);
      -- The live session is its own medium; the provider has no Kalkscheune cut.
      WITH fixture(id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms) AS (VALUES (1, 't-rehab-live', 1, 1, 3, 1, 'Rehab (live at Kalkscheune, Berlin)', 213000))
      INSERT INTO Tracks (id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms,release_mbid,recording_mbid)
      SELECT fixture.id,fixture.mbid,fixture.album_edition_id,fixture.recording_id,fixture.medium_position,fixture.position,fixture.title,fixture.length_ms,(SELECT mbid FROM AlbumEditions WHERE id=fixture.album_edition_id),(SELECT mbid FROM Recordings WHERE id=fixture.recording_id) FROM fixture;
    `);

    const result = new ProviderReleaseIngestionService(db).ingest({
      canonicalReleaseId: 1,
      matcherVersion: 1,
      release: {
        provider: "tidal",
        entityType: "release",
        providerId: "back-to-black-standard",
        title: "Back to Black",
        availability: "available",
      },
      members: [
        // The studio cut on medium 1, sharing the live runtime exactly.
        trackMember({ providerId: "p-rehab-studio", title: "Rehab", mediumPosition: 1, position: 1, durationMs: 213000 }),
      ],
    });

    assert.equal(
      result.acceptedTrackCount,
      0,
      "a studio cut on another medium must not cover the live recording on runtime alone",
    );
  });
});

// A release can retitle or re-edit a track relative to the standalone item.
test("contextual member title and duration outrank the standalone item facts", () => {
  withDb((db) => {
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-a', 'Artist A');
      WITH fixture(id,mbid,artist_metadata_id,title) AS (VALUES (1, 'group-a', 1, 'Group A'))
      INSERT INTO Albums (id,mbid,artist_metadata_id,title,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.artist_metadata_id,fixture.title,(SELECT mbid FROM ArtistMetadata WHERE id=fixture.artist_metadata_id) FROM fixture;
      WITH fixture(id,mbid,release_group_id,title) AS (VALUES (1, 'release-a', 1, 'Release A'))
      INSERT INTO AlbumEditions (id,mbid,release_group_id,title,release_group_mbid,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.release_group_id,fixture.title,(SELECT mbid FROM Albums WHERE id=fixture.release_group_id),(SELECT artist_mbid FROM Albums WHERE id=fixture.release_group_id) FROM fixture;
      INSERT INTO Recordings (id, mbid, title, length_ms) VALUES (1, 'rec-edit', 'Nightcall (radio edit)', 190000);
      WITH fixture(id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms) AS (VALUES (1, 't-edit', 1, 1, 1, 4, 'Nightcall (radio edit)', 190000))
      INSERT INTO Tracks (id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms,release_mbid,recording_mbid)
      SELECT fixture.id,fixture.mbid,fixture.album_edition_id,fixture.recording_id,fixture.medium_position,fixture.position,fixture.title,fixture.length_ms,(SELECT mbid FROM AlbumEditions WHERE id=fixture.album_edition_id),(SELECT mbid FROM Recordings WHERE id=fixture.recording_id) FROM fixture;
    `);

    const result = new ProviderReleaseIngestionService(db).ingest({
      canonicalReleaseId: 1,
      matcherVersion: 1,
      release: {
        provider: "tidal",
        entityType: "release",
        providerId: "release-with-edit",
        title: "Release A",
        availability: "available",
      },
      members: [trackMember({
        providerId: "p-nightcall",
        // The standalone item is the 300s album cut...
        title: "Nightcall",
        durationMs: 300000,
        // ...but on this release it is the 190s radio edit.
        contextualTitle: "Nightcall (radio edit)",
        contextualDurationMs: 190000,
        mediumPosition: 1,
        position: 4,
      })],
    });

    assert.equal(result.acceptedTrackCount, 1);
    const match = db.prepare(
      "SELECT track_id, duration_delta_ms FROM ProviderTrackMatches WHERE match_state = 'accepted'",
    ).get() as { track_id: number; duration_delta_ms: number };
    assert.equal(match.track_id, 1);
    assert.equal(match.duration_delta_ms, 0, "duration delta must use the contextual runtime");
  });
});

// Acquisition plans reference the individual track matches they deliver. With
// no ON DELETE clause on that reference, a planned release used to make its own
// matches undeletable, so re-matching died on a foreign-key error and matching
// was frozen for every release that had ever been planned.
test("re-matching a planned release replaces its matches instead of failing", () => {
  withDb((db) => {
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-a', 'Artist A');
      WITH fixture(id,mbid,artist_metadata_id,title) AS (VALUES (1, 'group-a', 1, 'Group A'))
      INSERT INTO Albums (id,mbid,artist_metadata_id,title,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.artist_metadata_id,fixture.title,(SELECT mbid FROM ArtistMetadata WHERE id=fixture.artist_metadata_id) FROM fixture;
      WITH fixture(id,mbid,release_group_id,title) AS (VALUES (1, 'release-a', 1, 'Release A'))
      INSERT INTO AlbumEditions (id,mbid,release_group_id,title,release_group_mbid,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.release_group_id,fixture.title,(SELECT mbid FROM Albums WHERE id=fixture.release_group_id),(SELECT artist_mbid FROM Albums WHERE id=fixture.release_group_id) FROM fixture;
      INSERT INTO Recordings (id, mbid, title, length_ms) VALUES (1, 'rec-a', 'Alpha', 200000);
      WITH fixture(id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms) AS (VALUES (1, 't-a', 1, 1, 1, 1, 'Alpha', 200000))
      INSERT INTO Tracks (id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms,release_mbid,recording_mbid)
      SELECT fixture.id,fixture.mbid,fixture.album_edition_id,fixture.recording_id,fixture.medium_position,fixture.position,fixture.title,fixture.length_ms,(SELECT mbid FROM AlbumEditions WHERE id=fixture.album_edition_id),(SELECT mbid FROM Recordings WHERE id=fixture.recording_id) FROM fixture;
      INSERT INTO MetadataProfiles (id, name, release_type_policy) VALUES (1, 'Standard', '{}');
      INSERT INTO quality_profiles (
        id, name, allowed_source_formats, preference_order, cutoff,
        fallback_policy, output_format, transcode_policy
      ) VALUES (1, 'Lossless', '[]', '[]', 'lossless', 'none', 'source', 'never');
      INSERT INTO Libraries (id, name, root_path, metadata_profile_id, quality_profile_id)
        VALUES (1, 'Stereo', '/library/stereo', 1, 1);
    `);

    const service = new ProviderReleaseIngestionService(db);
    const ingestOnce = () => service.ingest({
      canonicalReleaseId: 1,
      matcherVersion: 1,
      release: {
        provider: "tidal",
        entityType: "release",
        providerId: "release-planned",
        title: "Release A",
        availability: "available",
      },
      members: [{
        ...trackMember({
          providerId: "p-a",
          title: "Alpha",
          mediumPosition: 1,
          position: 1,
          durationMs: 200000,
        }),
        audioVariants: [{
          variantKey: "lossless",
          qualityClass: "lossless",
          availability: "available",
        }],
      }],
    });

    const first = ingestOnce();
    assert.equal(first.acceptedTrackCount, 1);

    // Plan the release, so its track match is referenced.
    const trackMatchId = (db.prepare(
      "SELECT id FROM ProviderTrackMatches WHERE match_state = 'accepted'",
    ).get() as { id: number }).id;
    db.prepare(`
      INSERT INTO AcquisitionPlans (
        id, library_id, edition_id, provider, composition, download_mode, state,
        plan_key, rank, coverage, target_track_count, quality_tier,
        explicit_content, planner_version, policy_hash, computed_at
      ) VALUES (1, 1, 1, 'tidal', 'single_source', 'album', 'current',
                'tidal|lossless|clean|single_source|1', 0, 1, 1, 'lossless', 'clean', 1, 'hash',
                CURRENT_TIMESTAMP)
    `).run();
    const editionMatchId = (db.prepare(
      "SELECT id FROM ProviderEditionMatches",
    ).get() as { id: number }).id;
    db.prepare(`
      INSERT INTO AcquisitionPlanSources (id, plan_id, provider_edition_match_id, role, sort_order)
      VALUES (1, 1, ?, 'primary', 0)
    `).run(editionMatchId);
    const variantId = (db.prepare(
      "SELECT id FROM ProviderItemAudioVariants LIMIT 1",
    ).get() as { id: number }).id;
    db.prepare(`
      INSERT INTO AcquisitionPlanTracks (
        plan_id, track_id, source_id, provider_track_match_id, provider_audio_variant_id
      ) VALUES (1, 1, 1, ?, ?)
    `).run(trackMatchId, variantId);

    // The whole point: this must not throw.
    const second = ingestOnce();
    assert.equal(second.acceptedTrackCount, 1, "re-matching a planned release must succeed");

    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM AcquisitionPlans").get() as { count: number }).count,
      1,
      "plan identity survives while derived coverage is invalidated",
    );
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM AcquisitionPlanTracks").get() as { count: number }).count,
      0,
      "stale assignments are released before rematching",
    );
    assert.equal((db.prepare("SELECT state FROM AcquisitionPlans WHERE id=1").get() as {state:string}).state, "stale");
    assert.equal((db.prepare("SELECT id FROM ProviderTrackMatches WHERE match_state='accepted'").get() as {id:number}).id, trackMatchId);
  });
});

// Structure resolves most repeated titles, but when two provider tracks are
// genuinely indistinguishable — same title, same runtime, and neither slot
// matches the canonical track — the match must stay ambiguous rather than pick
// one arbitrarily.
test("genuinely indistinguishable candidates stay ambiguous", () => {
  withDb((db) => {
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-a', 'Artist A');
      WITH fixture(id,mbid,artist_metadata_id,title) AS (VALUES (1, 'group-a', 1, 'Group A'))
      INSERT INTO Albums (id,mbid,artist_metadata_id,title,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.artist_metadata_id,fixture.title,(SELECT mbid FROM ArtistMetadata WHERE id=fixture.artist_metadata_id) FROM fixture;
      WITH fixture(id,mbid,release_group_id,title) AS (VALUES (1, 'release-a', 1, 'Release A'))
      INSERT INTO AlbumEditions (id,mbid,release_group_id,title,release_group_mbid,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.release_group_id,fixture.title,(SELECT mbid FROM Albums WHERE id=fixture.release_group_id),(SELECT artist_mbid FROM Albums WHERE id=fixture.release_group_id) FROM fixture;
      INSERT INTO Recordings (id, mbid, title, length_ms) VALUES (1, 'rec-interlude', 'Interlude', 60000);
      -- The canonical track sits at disc 1 position 5; neither provider track does.
      WITH fixture(id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms) AS (VALUES (1, 't-interlude', 1, 1, 1, 5, 'Interlude', 60000))
      INSERT INTO Tracks (id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms,release_mbid,recording_mbid)
      SELECT fixture.id,fixture.mbid,fixture.album_edition_id,fixture.recording_id,fixture.medium_position,fixture.position,fixture.title,fixture.length_ms,(SELECT mbid FROM AlbumEditions WHERE id=fixture.album_edition_id),(SELECT mbid FROM Recordings WHERE id=fixture.recording_id) FROM fixture;
    `);

    const result = new ProviderReleaseIngestionService(db).ingest({
      canonicalReleaseId: 1,
      matcherVersion: 1,
      release: {
        provider: "tidal",
        entityType: "release",
        providerId: "release-two-interludes",
        title: "Release A",
        availability: "available",
      },
      members: [
        trackMember({ providerId: "p-interlude-1", title: "Interlude", mediumPosition: 1, position: 2, durationMs: 60000 }),
        trackMember({ providerId: "p-interlude-2", title: "Interlude", mediumPosition: 1, position: 9, durationMs: 60000 }),
      ],
    });

    assert.equal(result.acceptedTrackCount, 0, "neither candidate may be picked arbitrarily");
    // With no accepted overlap there is nothing to anchor a release match on, so
    // ingestion persists neither the relation nor the ambiguous rows rather than
    // inventing a link.
    assert.equal(result.releaseMatchId, null);
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM ProviderEditionMatches").get() as { count: number }).count,
      0,
    );
  });
});

// Maximum cardinality must dominate confidence: taking the highest-scoring edge
// for one target can strand another target that had only that one candidate.
test("assignment maximises coverage before confidence", () => {
  withDb((db) => {
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-a', 'Artist A');
      WITH fixture(id,mbid,artist_metadata_id,title) AS (VALUES (1, 'group-a', 1, 'Group A'))
      INSERT INTO Albums (id,mbid,artist_metadata_id,title,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.artist_metadata_id,fixture.title,(SELECT mbid FROM ArtistMetadata WHERE id=fixture.artist_metadata_id) FROM fixture;
      WITH fixture(id,mbid,release_group_id,title) AS (VALUES (1, 'release-a', 1, 'Release A'))
      INSERT INTO AlbumEditions (id,mbid,release_group_id,title,release_group_mbid,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.release_group_id,fixture.title,(SELECT mbid FROM Albums WHERE id=fixture.release_group_id),(SELECT artist_mbid FROM Albums WHERE id=fixture.release_group_id) FROM fixture;
      INSERT INTO Recordings (id, mbid, title, length_ms, isrcs) VALUES
        (1, 'rec-one', 'Landslide',        200000, '["GBAAA0000001"]'),
        (2, 'rec-two', 'Landslide (edit)', 200000, NULL);
      WITH fixture(id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms) AS (VALUES (1, 't-one', 1, 1, 1, 1, 'Landslide',        200000),
        (2, 't-two', 1, 2, 1, 2, 'Landslide (edit)', 200000))
      INSERT INTO Tracks (id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms,release_mbid,recording_mbid)
      SELECT fixture.id,fixture.mbid,fixture.album_edition_id,fixture.recording_id,fixture.medium_position,fixture.position,fixture.title,fixture.length_ms,(SELECT mbid FROM AlbumEditions WHERE id=fixture.album_edition_id),(SELECT mbid FROM Recordings WHERE id=fixture.recording_id) FROM fixture;
    `);

    const result = new ProviderReleaseIngestionService(db).ingest({
      canonicalReleaseId: 1,
      matcherVersion: 1,
      release: {
        provider: "tidal",
        entityType: "release",
        providerId: "release-landslide",
        title: "Release A",
        availability: "available",
      },
      members: [
        // Carries the ISRC of canonical track 1, so it is a perfect 1.0 for it —
        // but it also scores well against track 2. Track 2's only other
        // candidate is the second member, so the solver must not let the ISRC
        // track take slot 2.
        trackMember({ providerId: "p-one", title: "Landslide", mediumPosition: 1, position: 1, durationMs: 200000, isrc: "GBAAA0000001" }),
        trackMember({ providerId: "p-two", title: "Landslide", mediumPosition: 1, position: 2, durationMs: 200000 }),
      ],
    });

    assert.equal(result.acceptedTrackCount, 2, "both canonical tracks must be covered");
    assert.deepEqual(
      db.prepare(`
        SELECT ptm.track_id, pi.provider_id, ptm.method
        FROM ProviderTrackMatches ptm
        JOIN ProviderEditionMembers mem ON mem.id = ptm.provider_edition_member_id
        JOIN ProviderItems pi ON pi.id = mem.member_item_id
        WHERE ptm.match_state = 'accepted'
        ORDER BY ptm.track_id
      `).all(),
      [
        { track_id: 1, provider_id: "p-one", method: "external_id" },
        { track_id: 2, provider_id: "p-two", method: "medium_position_duration" },
      ],
    );
  });
});

// Callers collect edges in whatever order the provider returned members; the
// assignment must not depend on it.
test("assignment is deterministic when member order changes", () => {
  const ingestOrder = (reversed: boolean) => {
    let assignments: Array<{ track_id: number; provider_id: string }> = [];
    withDb((db) => {
      db.exec(`
        INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-a', 'Artist A');
        WITH fixture(id,mbid,artist_metadata_id,title) AS (VALUES (1, 'group-a', 1, 'Group A'))
      INSERT INTO Albums (id,mbid,artist_metadata_id,title,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.artist_metadata_id,fixture.title,(SELECT mbid FROM ArtistMetadata WHERE id=fixture.artist_metadata_id) FROM fixture;
        WITH fixture(id,mbid,release_group_id,title) AS (VALUES (1, 'release-a', 1, 'Release A'))
      INSERT INTO AlbumEditions (id,mbid,release_group_id,title,release_group_mbid,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.release_group_id,fixture.title,(SELECT mbid FROM Albums WHERE id=fixture.release_group_id),(SELECT artist_mbid FROM Albums WHERE id=fixture.release_group_id) FROM fixture;
        INSERT INTO Recordings (id, mbid, title, length_ms) VALUES
          (1, 'rec-a', 'Alpha', 200000),
          (2, 'rec-b', 'Beta',  210000),
          (3, 'rec-c', 'Gamma', 220000);
        WITH fixture(id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms) AS (VALUES (1, 't-a', 1, 1, 1, 1, 'Alpha', 200000),
          (2, 't-b', 1, 2, 1, 2, 'Beta',  210000),
          (3, 't-c', 1, 3, 1, 3, 'Gamma', 220000))
      INSERT INTO Tracks (id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms,release_mbid,recording_mbid)
      SELECT fixture.id,fixture.mbid,fixture.album_edition_id,fixture.recording_id,fixture.medium_position,fixture.position,fixture.title,fixture.length_ms,(SELECT mbid FROM AlbumEditions WHERE id=fixture.album_edition_id),(SELECT mbid FROM Recordings WHERE id=fixture.recording_id) FROM fixture;
      `);
      const members = [
        trackMember({ providerId: "p-a", title: "Alpha", mediumPosition: 1, position: 1, durationMs: 200000 }),
        trackMember({ providerId: "p-b", title: "Beta", mediumPosition: 1, position: 2, durationMs: 210000 }),
        trackMember({ providerId: "p-c", title: "Gamma", mediumPosition: 1, position: 3, durationMs: 220000 }),
      ];
      new ProviderReleaseIngestionService(db).ingest({
        canonicalReleaseId: 1,
        matcherVersion: 1,
        release: {
          provider: "tidal",
          entityType: "release",
          providerId: "release-abc",
          title: "Release A",
          availability: "available",
        },
        members: reversed ? [...members].reverse() : members,
      });
      assignments = db.prepare(`
        SELECT ptm.track_id, pi.provider_id
        FROM ProviderTrackMatches ptm
        JOIN ProviderEditionMembers mem ON mem.id = ptm.provider_edition_member_id
        JOIN ProviderItems pi ON pi.id = mem.member_item_id
        WHERE ptm.match_state = 'accepted'
        ORDER BY ptm.track_id
      `).all() as Array<{ track_id: number; provider_id: string }>;
    });
    return assignments;
  };

  assert.deepEqual(ingestOrder(false), ingestOrder(true));
  assert.deepEqual(ingestOrder(false), [
    { track_id: 1, provider_id: "p-a" },
    { track_id: 2, provider_id: "p-b" },
    { track_id: 3, provider_id: "p-c" },
  ]);
});

test("normalized provider ingestion preserves membership reuse, credits, and ambiguous repeated titles", () => {
  const folder = mkdtempSync(path.join(tmpdir(), "discogenius-provider-release-ingestion-"));
  const db = new Database(path.join(folder, "test.db"));
  try {
    db.pragma("foreign_keys = ON");
    createBaselineSchemaV41(db);
    ensureEditionBarcodeIndex(db);
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-a', 'Artist A');
      WITH fixture(id,mbid,artist_metadata_id,title) AS (VALUES (1, 'group-a', 1, 'Release Group A'), (2, 'group-b', 1, 'Release Group B'))
      INSERT INTO Albums (id,mbid,artist_metadata_id,title,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.artist_metadata_id,fixture.title,(SELECT mbid FROM ArtistMetadata WHERE id=fixture.artist_metadata_id) FROM fixture;
      WITH fixture(id,mbid,release_group_id,title) AS (VALUES (1, 'release-a', 1, 'Release A'), (2, 'release-b', 2, 'Release B'))
      INSERT INTO AlbumEditions (id,mbid,release_group_id,title,release_group_mbid,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.release_group_id,fixture.title,(SELECT mbid FROM Albums WHERE id=fixture.release_group_id),(SELECT artist_mbid FROM Albums WHERE id=fixture.release_group_id) FROM fixture;
      INSERT INTO Recordings (id, mbid, title, length_ms, isrcs)
        VALUES
          (1, 'recording-exact', 'Opening', 180000, '["USAAA2600001"]'),
          (2, 'recording-original', 'Theme', 200000, NULL),
          (3, 'recording-instrumental', 'Theme', 200000, NULL);
      WITH fixture(id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms) AS (VALUES (1, 'track-exact', 1, 1, 1, 1, 'Opening', 180000),
        (2, 'track-original', 1, 2, 1, 2, 'Theme', 200000),
        (3, 'track-instrumental', 1, 3, 2, 2, 'Theme', 200000),
        (4, 'track-reused', 2, 1, 1, 1, 'Opening', 180000))
      INSERT INTO Tracks (id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms,release_mbid,recording_mbid)
      SELECT fixture.id,fixture.mbid,fixture.album_edition_id,fixture.recording_id,fixture.medium_position,fixture.position,fixture.title,fixture.length_ms,(SELECT mbid FROM AlbumEditions WHERE id=fixture.album_edition_id),(SELECT mbid FROM Recordings WHERE id=fixture.recording_id) FROM fixture;
    `);
    const service = new ProviderReleaseIngestionService(db);
    const first = service.ingest({
      canonicalReleaseId: 1,
      matcherVersion: 1,
      release: {
        provider: "tidal",
        entityType: "release",
        providerId: "provider-release-a",
        title: "Release A",
        availability: "available",
      },
      releaseCredits: [
        {
          providerId: "artist-primary",
          name: "Artist A",
          ordinal: 0,
          normalizedRole: "primary",
          providerRole: "MAIN",
        },
        {
          providerId: "artist-featured",
          name: "Featured Artist",
          ordinal: 1,
          joinPhrase: " feat. ",
          normalizedRole: "featured",
          providerRole: "FEATURED",
        },
      ],
      members: [
        {
          item: {
            provider: "tidal",
            entityType: "track",
            providerId: "shared-track",
            title: "Opening",
            isrc: "US-AAA-26-00001",
            durationMs: 180000,
            availability: "available",
          },
          mediumPosition: 1,
          position: 1,
          audioVariants: [{
            variantKey: "lossless",
            qualityClass: "lossless",
            availability: "available",
          }],
        },
        {
          item: {
            provider: "tidal",
            entityType: "track",
            providerId: "ambiguous-theme",
            title: "Theme",
            durationMs: 200000,
            availability: "available",
          },
          mediumPosition: 1,
          position: 2,
          audioVariants: [{
            variantKey: "lossless",
            qualityClass: "lossless",
            availability: "available",
          }],
        },
      ],
    });
    assert.equal(first.acceptedTrackCount, 2);
    assert.ok(first.releaseMatchId);
    assert.deepEqual(
      db.prepare(`
        SELECT match_state, track_id, recording_id, method
        FROM ProviderTrackMatches
        ORDER BY match_state, recording_id
      `).all(),
      [
        {
          match_state: "accepted",
          track_id: 1,
          recording_id: 1,
          method: "external_id",
        },
        {
          match_state: "accepted",
          track_id: 2,
          recording_id: 2,
          method: "medium_position_duration",
        },
      ],
      "The disc-1 provider track belongs to the disc-1 canonical track; the disc-2"
      + " instrumental of the same name and runtime is a weaker title-only rival"
      + " and must not cast doubt on a proven slot",
    );
    assert.deepEqual(
      db.prepare(`
        SELECT credit.ordinal, credit.credited_name, credit.join_phrase,
               credit.normalized_role, credit.provider_role, artist.provider_id
        FROM ProviderItemCredits credit
        JOIN ProviderItems artist ON artist.id = credit.artist_item_id
        WHERE credit.item_id = ?
        ORDER BY credit.ordinal
      `).all(first.providerEditionItemId),
      [
        {
          ordinal: 0,
          credited_name: "Artist A",
          join_phrase: "",
          normalized_role: "primary",
          provider_role: "MAIN",
          provider_id: "artist-primary",
        },
        {
          ordinal: 1,
          credited_name: "Featured Artist",
          join_phrase: " feat. ",
          normalized_role: "featured",
          provider_role: "FEATURED",
          provider_id: "artist-featured",
        },
      ],
    );

    service.ingest({
      canonicalReleaseId: 2,
      matcherVersion: 1,
      release: {
        provider: "tidal",
        entityType: "release",
        providerId: "provider-release-b",
        title: "Release B",
        availability: "available",
      },
      members: [{
        item: {
          provider: "tidal",
          entityType: "track",
          providerId: "shared-track",
          title: "Opening",
          isrc: "USAAA2600001",
          durationMs: 180000,
          availability: "available",
        },
        mediumPosition: 1,
        position: 1,
        audioVariants: [{
          variantKey: "lossless",
          qualityClass: "lossless",
          availability: "available",
        }],
      }],
    });
    assert.equal(
      (db.prepare(`
        SELECT COUNT(*) AS count
        FROM ProviderItems
        WHERE provider = 'tidal' AND entity_type = 'track' AND provider_id = 'shared-track'
      `).get() as { count: number }).count,
      1,
    );
    assert.deepEqual(
      db.prepare(`
        SELECT release.provider_id AS edition_id, member.position
        FROM ProviderEditionMembers member
        JOIN ProviderItems release ON release.id = member.provider_edition_item_id
        JOIN ProviderItems track ON track.id = member.member_item_id
        WHERE track.provider_id = 'shared-track'
        ORDER BY release.provider_id
      `).all(),
      [
        { edition_id: "provider-release-a", position: 1 },
        { edition_id: "provider-release-b", position: 1 },
      ],
      "One provider track identity must retain distinct membership occurrences",
    );
  } finally {
    db.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

// Soft path (no UPC): siblings that share the tracklist still get fan-out so
// region/layout variants without barcodes can plan.
// One provider release is one canonical Edition. The matcher used to fan a
// match out to every sibling that shared the tracklist, which persisted an
// availability statement ("this release can supply those tracks") as an
// identity one ("this release *is* that Edition"). Composites still work,
// because acquisition anchors on Recordings — proven by the case below.
test("a provider release matches the one Edition it is, not its siblings", () => {
  withDb((db) => {
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-bastille', 'Bastille');
      WITH fixture(id,mbid,artist_metadata_id,title) AS (VALUES (1, 'group-gmtf', 1, 'Give Me the Future + Dreams of the Past'))
      INSERT INTO Albums (id,mbid,artist_metadata_id,title,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.artist_metadata_id,fixture.title,(SELECT mbid FROM ArtistMetadata WHERE id=fixture.artist_metadata_id) FROM fixture;
      WITH fixture(id,mbid,release_group_id,title,barcode) AS (VALUES (1, '18d7cf25-d2fa-448a-ae11-72aa6b474a42', 1, 'GMTF AF', '00602445489176'),
        (2, '60d849a0-cd90-418f-8ff3-651d138c11de', 1, 'GMTF DZ', '602445489220'),
        (3, '0a0bd5a8-6635-48df-980e-1f9b4d22c722', 1, 'GMTF CD', '0602445499946'))
      INSERT INTO AlbumEditions (id,mbid,release_group_id,title,barcode,release_group_mbid,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.release_group_id,fixture.title,fixture.barcode,(SELECT mbid FROM Albums WHERE id=fixture.release_group_id),(SELECT artist_mbid FROM Albums WHERE id=fixture.release_group_id) FROM fixture;
      INSERT INTO Recordings (id, mbid, title, length_ms, isrcs) VALUES
        (1, 'rec-a', 'Distorted Light Beam', 177000, '["GBUM72103268"]'),
        (2, 'rec-b', 'Thelma + Louise', 138000, '["GBUM72104380"]');
      WITH fixture(id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms) AS (VALUES (1, 't1a', 1, 1, 1, 1, 'Distorted Light Beam', 177000),
        (2, 't1b', 1, 2, 1, 2, 'Thelma + Louise', 138000),
        (3, 't2a', 2, 1, 1, 1, 'Distorted Light Beam', 177000),
        (4, 't2b', 2, 2, 1, 2, 'Thelma + Louise', 138000),
        (5, 't3a', 3, 1, 1, 1, 'Distorted Light Beam', 177000),
        (6, 't3b', 3, 2, 1, 2, 'Thelma + Louise', 138000))
      INSERT INTO Tracks (id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms,release_mbid,recording_mbid)
      SELECT fixture.id,fixture.mbid,fixture.album_edition_id,fixture.recording_id,fixture.medium_position,fixture.position,fixture.title,fixture.length_ms,(SELECT mbid FROM AlbumEditions WHERE id=fixture.album_edition_id),(SELECT mbid FROM Recordings WHERE id=fixture.recording_id) FROM fixture;
    `);

    const result = new ProviderReleaseIngestionService(db).ingest({
      canonicalReleaseId: 1,
      matcherVersion: 1,
      release: {
        provider: "tidal",
        entityType: "release",
        providerId: "243864035",
        title: "Give Me The Future + Dreams Of The Past",
        availability: "available",
      },
      members: [
        trackMember({
          providerId: "p-a", title: "Distorted Light Beam",
          mediumPosition: 1, position: 1, durationMs: 177000, isrc: "GBUM72103268",
        }),
        trackMember({
          providerId: "p-b", title: "Thelma + Louise",
          mediumPosition: 1, position: 2, durationMs: 138000, isrc: "GBUM72104380",
        }),
      ],
    });

    assert.equal(result.acceptedTrackCount, 2, "the matched edition reports its coverage");
    const editionMatches = db.prepare(`
      SELECT edition_id, relation, matched_track_count, match_state
      FROM ProviderEditionMatches
      WHERE match_state = 'accepted'
      ORDER BY edition_id
    `).all() as Array<{
      edition_id: number; relation: string; matched_track_count: number; match_state: string;
    }>;
    assert.deepEqual(
      editionMatches.map((row) => [row.edition_id, row.relation, row.matched_track_count]),
      [[1, "exact", 2]],
      "the AF, DZ and CD issues are three Editions; this release is one of them",
    );
    // The siblings are still reachable: they carry the same Recordings, which
    // is what acquisition sources on.
    const reachable = db.prepare(`
      SELECT DISTINCT target_track.album_edition_id AS edition_id
      FROM ProviderTrackMatches track_match
      JOIN Tracks source_track ON source_track.id = track_match.track_id
      JOIN Tracks target_track ON target_track.recording_id = source_track.recording_id
      WHERE track_match.match_state = 'accepted'
      ORDER BY edition_id
    `).all() as Array<{ edition_id: number }>;
    assert.deepEqual(
      reachable.map((row) => row.edition_id),
      [1, 2, 3],
      "every sibling is still sourceable through its Recordings",
    );
  });
});

// UPC identity: no soft sibling fan-out. Editions that share the *same*
// ISRC-linked recordings still get matches (provider track valid wherever that
// recording appears). Orphan region MBIDs with different recordings do not.
test("UPC identity blocks soft fan-out to region orphans without shared recordings", () => {
  withDb((db) => {
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-amy', 'Amy');
      WITH fixture(id,mbid,artist_metadata_id,title) AS (VALUES (1, 'group-frank', 1, 'Frank'))
      INSERT INTO Albums (id,mbid,artist_metadata_id,title,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.artist_metadata_id,fixture.title,(SELECT mbid FROM ArtistMetadata WHERE id=fixture.artist_metadata_id) FROM fixture;
      WITH fixture(id,mbid,release_group_id,title,barcode) AS (VALUES (1, 'deluxe-mb', 1, 'Frank Deluxe', '602445489220'),
        (2, 'japan-mb', 1, 'Frank Japan', '4988005541130'))
      INSERT INTO AlbumEditions (id,mbid,release_group_id,title,barcode,release_group_mbid,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.release_group_id,fixture.title,fixture.barcode,(SELECT mbid FROM Albums WHERE id=fixture.release_group_id),(SELECT artist_mbid FROM Albums WHERE id=fixture.release_group_id) FROM fixture;
      -- Deluxe and Japan use distinct recording MBIDs (MB orphans).
      INSERT INTO Recordings (id, mbid, title, length_ms, isrcs) VALUES
        (1, 'rec-deluxe-kyn', 'Know You Now', 184000, '["GBAAN0300470"]'),
        (2, 'rec-japan-kyn', 'Know You Now', 183000, NULL),
        (3, 'rec-mylo', 'Fuck Me Pumps - Mylo Remix', 292000, NULL);
      WITH fixture(id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms) AS (VALUES (1, 't-d1', 1, 1, 1, 1, 'Know You Now', 184000),
        (2, 't-j1', 2, 2, 1, 1, 'Know You Now', 183000),
        (3, 't-j2', 2, 3, 1, 2, 'Fuck Me Pumps - Mylo Remix', 292000))
      INSERT INTO Tracks (id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms,release_mbid,recording_mbid)
      SELECT fixture.id,fixture.mbid,fixture.album_edition_id,fixture.recording_id,fixture.medium_position,fixture.position,fixture.title,fixture.length_ms,(SELECT mbid FROM AlbumEditions WHERE id=fixture.album_edition_id),(SELECT mbid FROM Recordings WHERE id=fixture.recording_id) FROM fixture;
    `);

    new ProviderReleaseIngestionService(db).ingest({
      canonicalReleaseId: 1,
      matcherVersion: 1,
      release: {
        provider: "tidal",
        entityType: "release",
        providerId: "frank-digital",
        title: "Frank",
        upc: "602445489220",
        availability: "available",
      },
      members: [
        trackMember({
          providerId: "p-kyn", title: "Know You Now",
          mediumPosition: 1, position: 1, durationMs: 184000, isrc: "GBAAN0300470",
        }),
      ],
    });

    const editionIds = (db.prepare(`
      SELECT edition_id FROM ProviderEditionMatches
      WHERE match_state = 'accepted' ORDER BY edition_id
    `).all() as Array<{ edition_id: number }>).map((row) => row.edition_id);
    assert.deepEqual(
      editionIds,
      [1],
      "UPC deluxe only — Japan orphan MBIDs must not soft-match the digital product",
    );
  });
});

// Two MB editions share the same barcode → both keep UPC matches.
test("UPC identity keeps every edition that shares the provider barcode", () => {
  withDb((db) => {
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-a', 'Artist');
      WITH fixture(id,mbid,artist_metadata_id,title) AS (VALUES (1, 'group-a', 1, 'Album'))
      INSERT INTO Albums (id,mbid,artist_metadata_id,title,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.artist_metadata_id,fixture.title,(SELECT mbid FROM ArtistMetadata WHERE id=fixture.artist_metadata_id) FROM fixture;
      WITH fixture(id,mbid,release_group_id,title,barcode) AS (VALUES (1, 'rel-a', 1, 'Digital A', '602445489220'),
        (2, 'rel-b', 1, 'Digital B', '00602445489220'),
        (3, 'rel-c', 1, 'CD', '9999999999999'))
      INSERT INTO AlbumEditions (id,mbid,release_group_id,title,barcode,release_group_mbid,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.release_group_id,fixture.title,fixture.barcode,(SELECT mbid FROM Albums WHERE id=fixture.release_group_id),(SELECT artist_mbid FROM Albums WHERE id=fixture.release_group_id) FROM fixture;
      INSERT INTO Recordings (id, mbid, title, length_ms, isrcs) VALUES
        (1, 'rec-a', 'Song', 180000, '["ISRC00000001"]'),
        (2, 'rec-cd-only', 'Song', 181000, NULL);
      WITH fixture(id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms) AS (VALUES (1, 't1', 1, 1, 1, 1, 'Song', 180000),
        (2, 't2', 2, 1, 1, 1, 'Song', 180000),
        (3, 't3', 3, 2, 1, 1, 'Song', 181000))
      INSERT INTO Tracks (id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms,release_mbid,recording_mbid)
      SELECT fixture.id,fixture.mbid,fixture.album_edition_id,fixture.recording_id,fixture.medium_position,fixture.position,fixture.title,fixture.length_ms,(SELECT mbid FROM AlbumEditions WHERE id=fixture.album_edition_id),(SELECT mbid FROM Recordings WHERE id=fixture.recording_id) FROM fixture;
    `);

    new ProviderReleaseIngestionService(db).ingest({
      canonicalReleaseId: 1,
      matcherVersion: 1,
      release: {
        provider: "tidal",
        entityType: "release",
        providerId: "rel-p",
        title: "Album",
        upc: "602445489220",
        availability: "available",
      },
      members: [
        trackMember({
          providerId: "p-song", title: "Song",
          mediumPosition: 1, position: 1, durationMs: 180000, isrc: "ISRC00000001",
        }),
      ],
    });

    const editionIds = (db.prepare(`
      SELECT edition_id FROM ProviderEditionMatches
      WHERE match_state = 'accepted' ORDER BY edition_id
    `).all() as Array<{ edition_id: number }>).map((row) => row.edition_id);
    assert.deepEqual(editionIds, [1, 2], "both UPC-tied editions; CD orphan excluded");
  });
});

// ISRC locks a provider track: soft title match must not also attach it to a
// different recording on the same edition.
test("ISRC identity blocks soft title match to a different recording", () => {
  withDb((db) => {
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-a', 'Artist');
      WITH fixture(id,mbid,artist_metadata_id,title) AS (VALUES (1, 'group-a', 1, 'Album'))
      INSERT INTO Albums (id,mbid,artist_metadata_id,title,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.artist_metadata_id,fixture.title,(SELECT mbid FROM ArtistMetadata WHERE id=fixture.artist_metadata_id) FROM fixture;
      WITH fixture(id,mbid,release_group_id,title) AS (VALUES (1, 'rel-a', 1, 'Album'))
      INSERT INTO AlbumEditions (id,mbid,release_group_id,title,release_group_mbid,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.release_group_id,fixture.title,(SELECT mbid FROM Albums WHERE id=fixture.release_group_id),(SELECT artist_mbid FROM Albums WHERE id=fixture.release_group_id) FROM fixture;
      INSERT INTO Recordings (id, mbid, title, length_ms, isrcs) VALUES
        (1, 'rec-commentary', 'The Spirit (commentary)', 47000, '["ISRCCOMMENT01"]'),
        (2, 'rec-song', 'The Spirit', 136000, '["ISRCSONG00001"]');
      WITH fixture(id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms) AS (VALUES (1, 't1', 1, 1, 1, 1, 'The Spirit (commentary)', 47000),
        (2, 't2', 1, 2, 1, 2, 'The Spirit', 136000))
      INSERT INTO Tracks (id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms,release_mbid,recording_mbid)
      SELECT fixture.id,fixture.mbid,fixture.album_edition_id,fixture.recording_id,fixture.medium_position,fixture.position,fixture.title,fixture.length_ms,(SELECT mbid FROM AlbumEditions WHERE id=fixture.album_edition_id),(SELECT mbid FROM Recordings WHERE id=fixture.recording_id) FROM fixture;
    `);

    new ProviderReleaseIngestionService(db).ingest({
      canonicalReleaseId: 1,
      matcherVersion: 1,
      release: {
        provider: "tidal",
        entityType: "release",
        providerId: "rel-spirit",
        title: "The Spirit",
        availability: "available",
      },
      members: [
        // Provider song with ISRC of the song recording — must not soft-match
        // position 1 commentary even if titles are similar and slots tempt.
        trackMember({
          providerId: "p-song", title: "The Spirit",
          mediumPosition: 1, position: 1, durationMs: 136000, isrc: "ISRCSONG00001",
        }),
      ],
    });

    const matches = db.prepare(`
      SELECT track_id, recording_id, method, match_state
      FROM ProviderTrackMatches
      WHERE match_state = 'accepted'
    `).all() as Array<{ track_id: number; recording_id: number; method: string }>;
    assert.equal(matches.length, 1);
    assert.equal(matches[0].recording_id, 2, "ISRC claims the song recording");
    assert.equal(matches[0].track_id, 2);
    assert.equal(matches[0].method, "external_id");
  });
});

// The composite case, and the reason fan-out could be deleted safely. A
// three-track Edition is sourced from two provider singles that each match a
// *different* Edition — one in another Release Group. No edition match points
// at the three-track Edition at all; MusicBrainz reuses one Recording across
// releases, so the planner reaches its tracks through `recording_id`.
test("a composite target is reachable through Recordings, not through edition matches", () => {
  withDb((db) => {
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-bastille', 'Bastille');
      WITH fixture(id,mbid,artist_metadata_id,title) AS (VALUES (1, 'group-kms', 1, 'Killing Me Softly With His Song (MTV Unplugged)'),
        (2, 'group-pompeii', 1, 'Pompeii / Come as You Are (MTV Unplugged)'))
      INSERT INTO Albums (id,mbid,artist_metadata_id,title,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.artist_metadata_id,fixture.title,(SELECT mbid FROM ArtistMetadata WHERE id=fixture.artist_metadata_id) FROM fixture;
      WITH fixture(id,mbid,release_group_id,title) AS (VALUES (1, '36f2b40f-b46d-4f37-8931-02c487a7ad3e', 1, 'KMS 1-track'),
        (2, 'fab7ff68-52e8-45e4-9218-c4eb369c4bc2', 1, 'KMS 3-track'),
        (3, '03358ffb-95aa-4b21-b506-fd79cb0c838b', 2, 'Pompeii 2-track'))
      INSERT INTO AlbumEditions (id,mbid,release_group_id,title,release_group_mbid,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.release_group_id,fixture.title,(SELECT mbid FROM Albums WHERE id=fixture.release_group_id),(SELECT artist_mbid FROM Albums WHERE id=fixture.release_group_id) FROM fixture;
      INSERT INTO Recordings (id, mbid, title, length_ms, isrcs) VALUES
        (1, 'rec-kms', 'Killing Me Softly With His Song (edit)', 298000, '["GBUM72302334"]'),
        (2, 'rec-pompeii', 'Pompeii (edit)', 268000, '["GBUM72302279"]'),
        (3, 'rec-cay', 'Come as You Are (edit)', 231000, '["GBUM72302277"]');
      WITH fixture(id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms) AS (VALUES (1, 't-kms-1', 1, 1, 1, 1, 'Killing Me Softly With His Song (edit)', 298000),
        (2, 't-kms-3a', 2, 1, 1, 1, 'Killing Me Softly With His Song (edit)', 298000),
        (3, 't-kms-3b', 2, 2, 1, 2, 'Pompeii (edit)', 268000),
        (4, 't-kms-3c', 2, 3, 1, 3, 'Come as You Are (edit)', 231000),
        (5, 't-pom-a', 3, 2, 1, 1, 'Pompeii (edit)', 268000),
        (6, 't-pom-b', 3, 3, 1, 2, 'Come as You Are (edit)', 231000))
      INSERT INTO Tracks (id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms,release_mbid,recording_mbid)
      SELECT fixture.id,fixture.mbid,fixture.album_edition_id,fixture.recording_id,fixture.medium_position,fixture.position,fixture.title,fixture.length_ms,(SELECT mbid FROM AlbumEditions WHERE id=fixture.album_edition_id),(SELECT mbid FROM Recordings WHERE id=fixture.recording_id) FROM fixture;
    `);

    // Ingest the KMS one-track single against its primary edition.
    new ProviderReleaseIngestionService(db).ingest({
      canonicalReleaseId: 1,
      matcherVersion: 1,
      release: {
        provider: "tidal",
        entityType: "release",
        providerId: "290132977",
        title: "Killing Me Softly With His Song (MTV Unplugged / Edit)",
        availability: "available",
      },
      members: [
        trackMember({
          providerId: "p-kms", title: "Killing Me Softly With His Song (edit)",
          mediumPosition: 1, position: 1, durationMs: 298000, isrc: "GBUM72302334",
        }),
      ],
    });

    // Ingest the Pompeii two-track single against its primary edition.
    new ProviderReleaseIngestionService(db).ingest({
      canonicalReleaseId: 3,
      matcherVersion: 1,
      release: {
        provider: "tidal",
        entityType: "release",
        providerId: "287367980",
        title: "Pompeii / Come As You Are (MTV Unplugged)",
        availability: "available",
      },
      members: [
        trackMember({
          providerId: "p-pompeii", title: "Pompeii (edit)",
          mediumPosition: 1, position: 1, durationMs: 268000, isrc: "GBUM72302279",
        }),
        trackMember({
          providerId: "p-cay", title: "Come as You Are (edit)",
          mediumPosition: 1, position: 2, durationMs: 231000, isrc: "GBUM72302277",
        }),
      ],
    });

    // Each provider single is its own Edition and nothing else.
    assert.deepEqual(
      (db.prepare(`
        SELECT pi.provider_id, pem.edition_id, pem.relation
        FROM ProviderEditionMatches pem
        JOIN ProviderItems pi ON pi.id = pem.provider_edition_item_id
        WHERE pem.match_state = 'accepted'
        ORDER BY pi.provider_id
      `).all() as Array<{ provider_id: string; edition_id: number; relation: string }>),
      [
        { provider_id: "287367980", edition_id: 3, relation: "exact" },
        { provider_id: "290132977", edition_id: 1, relation: "exact" },
      ],
      "no edition match points at the 3-track Edition",
    );

    // Yet all three of its tracks are sourceable, from two providers in two
    // Release Groups. This is what makes the fan-out redundant.
    assert.deepEqual(
      (db.prepare(`
        SELECT DISTINCT target_track.position, pi.provider_id
        FROM Tracks target_track
        JOIN Tracks source_track ON source_track.recording_id = target_track.recording_id
        JOIN ProviderTrackMatches track_match
          ON track_match.track_id = source_track.id AND track_match.match_state = 'accepted'
        JOIN ProviderItems pi ON pi.id = track_match.provider_track_item_id
        JOIN ProviderEditionMembers member ON member.member_item_id = pi.id
        JOIN ProviderItems album ON album.id = member.provider_edition_item_id
        WHERE target_track.album_edition_id = 2
        ORDER BY target_track.position
      `).all() as Array<{ position: number; provider_id: string }>).length,
      3,
      "every track of the composite target has a source",
    );
  });
});

// Bad Blood X disc 2: Apple has both bonus tracks (ISRCs and all) but the
// canonical edition titles them differently than Apple, and the recording
// ISRCs are stripped in online-catalog mode. Matching still has to succeed
// from the recording title / a sibling edition's title.
test("Bad Blood X Apple titles cover the canonical edition's renamed disc-2 tracks", () => {
  withDb((db) => {
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-bastille', 'Bastille');
      WITH fixture(id,mbid,artist_metadata_id,title) AS (VALUES (1, 'bf37b1a0-d94f-4230-b2c7-09b17f9f8a68', 1, 'Bad Blood'))
      INSERT INTO Albums (id,mbid,artist_metadata_id,title,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.artist_metadata_id,fixture.title,(SELECT mbid FROM ArtistMetadata WHERE id=fixture.artist_metadata_id) FROM fixture;
      WITH fixture(id,mbid,release_group_id,title,disambiguation) AS (VALUES (1, '2ae85560-0c6b-48f2-8d37-4e717e97e73c', 1, 'Bad Blood X', '10th Anniversary Edition'),
        (2, '20d01ccb-f796-4916-861c-49535a6d7b46', 1, 'Bad Blood X', '10th anniversary edition'))
      INSERT INTO AlbumEditions (id,mbid,release_group_id,title,disambiguation,release_group_mbid,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.release_group_id,fixture.title,fixture.disambiguation,(SELECT mbid FROM Albums WHERE id=fixture.release_group_id),(SELECT artist_mbid FROM Albums WHERE id=fixture.release_group_id) FROM fixture;
      INSERT INTO Recordings (id, mbid, title, length_ms) VALUES
        (1, '08e28858-425c-4136-b8a8-2b203885105c', 'Pompeii (live at Studio Brussel) (acoustic)', 199800),
        (2, '4819e198-b732-4e16-adf9-96af5ed9d3d7', 'Laura Palmer (Dan’s Bedroom demo)', 179880);
      WITH fixture(id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms) AS (VALUES (1, 't-pompeii-x', 1, 1, 2, 6, 'Pompeii (live from Studio Brussel)', 199800),
        (2, 't-laura-x', 1, 2, 2, 8, 'Laura Palmer (Dan’s Bedroom demo)', 179880),
        (3, 't-pompeii-sib', 2, 1, 2, 6, 'Pompeii (live at Studio Brussel / acoustic)', 199800),
        (4, 't-laura-sib', 2, 2, 2, 8, 'Laura Palmer (Racing Heart demo)', 179880))
      INSERT INTO Tracks (id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms,release_mbid,recording_mbid)
      SELECT fixture.id,fixture.mbid,fixture.album_edition_id,fixture.recording_id,fixture.medium_position,fixture.position,fixture.title,fixture.length_ms,(SELECT mbid FROM AlbumEditions WHERE id=fixture.album_edition_id),(SELECT mbid FROM Recordings WHERE id=fixture.recording_id) FROM fixture;
    `);

    const result = new ProviderReleaseIngestionService(db).ingest({
      canonicalReleaseId: 1,
      matcherVersion: 3,
      release: {
        provider: "apple-music",
        entityType: "release",
        providerId: "1710633308",
        title: "Bad Blood X (10th Anniversary Edition)",
        availability: "available",
      },
      members: [
        trackMember({
          providerId: "1710633656",
          title: "Pompeii (Live At Studio Brussel / Acoustic)",
          mediumPosition: 2,
          position: 7,
          durationMs: 200000,
          isrc: "GBUM71405601",
        }),
        trackMember({
          providerId: "1710633661",
          title: "Laura Palmer (Racing Heart Demo)",
          mediumPosition: 2,
          position: 9,
          durationMs: 180000,
          isrc: "GBUM72301351",
        }),
      ],
    });

    assert.equal(result.acceptedTrackCount, 2);
    const accepted = db.prepare(`
      SELECT track.title AS canonical_title, item.title AS provider_title
      FROM ProviderTrackMatches match
      JOIN Tracks track ON track.id = match.track_id
      JOIN ProviderItems item ON item.id = match.provider_track_item_id
      WHERE match.match_state = 'accepted'
      ORDER BY track.position
    `).all() as Array<{ canonical_title: string; provider_title: string }>;
    assert.deepEqual(
      accepted.map((row) => [row.canonical_title, row.provider_title]),
      [
        ["Pompeii (live from Studio Brussel)", "Pompeii (Live At Studio Brussel / Acoustic)"],
        ["Laura Palmer (Dan’s Bedroom demo)", "Laura Palmer (Racing Heart Demo)"],
      ],
    );
  });
});

// YouTube Music lists one official music video in every slot it has no audio
// track for. The real "Everlasting" single (MPREb_3dpMXXfeY0w) shows
// xBbOVxfFuMc as both the 2:38 original and the 4:25 extended mix; matching
// each slot on its own facts promised two recordings from one download and the
// import failed with "2 exact offer contexts; refusing ambiguous provenance".
test("one provider item standing in for two different slots is accepted for neither", () => {
  withDb((db) => {
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-e', 'Artist E');
      WITH fixture(id,mbid,artist_metadata_id,title) AS (VALUES (1, 'group-e', 1, 'Everlasting'))
      INSERT INTO Albums (id,mbid,artist_metadata_id,title,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.artist_metadata_id,fixture.title,(SELECT mbid FROM ArtistMetadata WHERE id=fixture.artist_metadata_id) FROM fixture;
      WITH fixture(id,mbid,release_group_id,title) AS (VALUES (1, 'release-e', 1, 'Everlasting'))
      INSERT INTO AlbumEditions (id,mbid,release_group_id,title,release_group_mbid,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.release_group_id,fixture.title,(SELECT mbid FROM Albums WHERE id=fixture.release_group_id),(SELECT artist_mbid FROM Albums WHERE id=fixture.release_group_id) FROM fixture;
      INSERT INTO Recordings (id, mbid, title, length_ms) VALUES
        (1, 'rec-original', 'Everlasting', 157594),
        (2, 'rec-extended', 'Everlasting (extended mix)', 264986);
      WITH fixture(id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms) AS (VALUES
        (1, 't-original', 1, 1, 1, 1, 'Everlasting', 157594),
        (2, 't-extended', 1, 2, 1, 2, 'Everlasting (extended mix)', 264986))
      INSERT INTO Tracks (id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms,release_mbid,recording_mbid)
      SELECT fixture.id,fixture.mbid,fixture.album_edition_id,fixture.recording_id,fixture.medium_position,fixture.position,fixture.title,fixture.length_ms,(SELECT mbid FROM AlbumEditions WHERE id=fixture.album_edition_id),(SELECT mbid FROM Recordings WHERE id=fixture.recording_id) FROM fixture;
    `);

    const result = new ProviderReleaseIngestionService(db).ingest({
      canonicalReleaseId: 1,
      matcherVersion: 4,
      release: {
        provider: "tidal",
        entityType: "release",
        providerId: "MPREb_3dpMXXfeY0w",
        title: "Everlasting",
        availability: "available",
      },
      members: [
        trackMember({
          providerId: "xBbOVxfFuMc", title: "Everlasting (Extended Mix)", durationMs: 265000,
          contextualTitle: "Everlasting", contextualDurationMs: 158000, mediumPosition: 1, position: 1,
        }),
        trackMember({
          providerId: "xBbOVxfFuMc", title: "Everlasting (Extended Mix)", durationMs: 265000,
          contextualTitle: "Everlasting (Extended Mix)", contextualDurationMs: 265000, mediumPosition: 1, position: 2,
        }),
      ],
    });

    assert.equal(result.acceptedTrackCount, 0, "one piece of audio cannot be proven to be either slot");
    const accepted = db.prepare(
      "SELECT COUNT(*) AS n FROM ProviderTrackMatches WHERE match_state = 'accepted'",
    ).get() as { n: number };
    assert.equal(accepted.n, 0);
  });
});

test("one provider item listed twice with the same title and runtime still matches", () => {
  withDb((db) => {
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-r', 'Artist R');
      WITH fixture(id,mbid,artist_metadata_id,title) AS (VALUES (1, 'group-r', 1, 'Repeat'))
      INSERT INTO Albums (id,mbid,artist_metadata_id,title,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.artist_metadata_id,fixture.title,(SELECT mbid FROM ArtistMetadata WHERE id=fixture.artist_metadata_id) FROM fixture;
      WITH fixture(id,mbid,release_group_id,title) AS (VALUES (1, 'release-r', 1, 'Repeat'))
      INSERT INTO AlbumEditions (id,mbid,release_group_id,title,release_group_mbid,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.release_group_id,fixture.title,(SELECT mbid FROM Albums WHERE id=fixture.release_group_id),(SELECT artist_mbid FROM Albums WHERE id=fixture.release_group_id) FROM fixture;
      INSERT INTO Recordings (id, mbid, title, length_ms) VALUES (1, 'rec-song', 'Song', 200000);
      WITH fixture(id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms) AS (VALUES
        (1, 't-song', 1, 1, 1, 1, 'Song', 200000))
      INSERT INTO Tracks (id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms,release_mbid,recording_mbid)
      SELECT fixture.id,fixture.mbid,fixture.album_edition_id,fixture.recording_id,fixture.medium_position,fixture.position,fixture.title,fixture.length_ms,(SELECT mbid FROM AlbumEditions WHERE id=fixture.album_edition_id),(SELECT mbid FROM Recordings WHERE id=fixture.recording_id) FROM fixture;
    `);

    const result = new ProviderReleaseIngestionService(db).ingest({
      canonicalReleaseId: 1,
      matcherVersion: 4,
      release: {
        provider: "tidal",
        entityType: "release",
        providerId: "repeat-release",
        title: "Repeat",
        availability: "available",
      },
      members: [
        trackMember({ providerId: "p-song", title: "Song", durationMs: 200000, mediumPosition: 1, position: 1 }),
        trackMember({ providerId: "p-song", title: "Song", durationMs: 200000, mediumPosition: 1, position: 2 }),
      ],
    });

    assert.equal(result.acceptedTrackCount, 1, "the same audio listed twice is not a conflict");
  });
});

// Matcher v4 compared only the provider's own slot titles and runtimes, so two
// listings of one item with the same title and the same runtime were both
// accepted. A multi-disc "Intro" is two canonical tracks and one download.
test("one provider item viable for two identical-title slots is accepted for neither", () => {
  withDb((db) => {
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-intro', 'Artist Intro');
      WITH fixture(id,mbid,artist_metadata_id,title) AS (VALUES (1, 'group-intro', 1, 'Twins'))
      INSERT INTO Albums (id,mbid,artist_metadata_id,title,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.artist_metadata_id,fixture.title,(SELECT mbid FROM ArtistMetadata WHERE id=fixture.artist_metadata_id) FROM fixture;
      WITH fixture(id,mbid,release_group_id,title) AS (VALUES (1, 'release-intro', 1, 'Twins'))
      INSERT INTO AlbumEditions (id,mbid,release_group_id,title,release_group_mbid,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.release_group_id,fixture.title,(SELECT mbid FROM Albums WHERE id=fixture.release_group_id),(SELECT artist_mbid FROM Albums WHERE id=fixture.release_group_id) FROM fixture;
      INSERT INTO Recordings (id, mbid, title, length_ms) VALUES
        (1, 'rec-intro-1', 'Intro', 90000),
        (2, 'rec-intro-2', 'Intro', 90000);
      WITH fixture(id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms) AS (VALUES
        (1, 't-intro-1', 1, 1, 1, 1, 'Intro', 90000),
        (2, 't-intro-2', 1, 2, 2, 1, 'Intro', 90000))
      INSERT INTO Tracks (id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms,release_mbid,recording_mbid)
      SELECT fixture.id,fixture.mbid,fixture.album_edition_id,fixture.recording_id,fixture.medium_position,fixture.position,fixture.title,fixture.length_ms,(SELECT mbid FROM AlbumEditions WHERE id=fixture.album_edition_id),(SELECT mbid FROM Recordings WHERE id=fixture.recording_id) FROM fixture;
    `);

    const result = new ProviderReleaseIngestionService(db).ingest({
      canonicalReleaseId: 1,
      matcherVersion: 5,
      release: {
        provider: "tidal",
        entityType: "release",
        providerId: "twins-release",
        title: "Twins",
        availability: "available",
      },
      members: [
        trackMember({ providerId: "p-intro", title: "Intro", durationMs: 90000, mediumPosition: 1, position: 1 }),
        trackMember({ providerId: "p-intro", title: "Intro", durationMs: 90000, mediumPosition: 2, position: 1 }),
      ],
    });

    assert.equal(result.acceptedTrackCount, 0, "one audio file cannot fill two identical intros");
    const accepted = db.prepare(
      "SELECT COUNT(*) AS n FROM ProviderTrackMatches WHERE match_state = 'accepted'",
    ).get() as { n: number };
    assert.equal(accepted.n, 0);
  });
});

// Five seconds is inside the matcher's duration grace and inside v4's shared-item
// spread, so v4 still accepted both slots. The item is still one recording.
test("one provider item viable for two slots within the duration grace is accepted for neither", () => {
  withDb((db) => {
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-grace', 'Artist Grace');
      WITH fixture(id,mbid,artist_metadata_id,title) AS (VALUES (1, 'group-grace', 1, 'Grace'))
      INSERT INTO Albums (id,mbid,artist_metadata_id,title,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.artist_metadata_id,fixture.title,(SELECT mbid FROM ArtistMetadata WHERE id=fixture.artist_metadata_id) FROM fixture;
      WITH fixture(id,mbid,release_group_id,title) AS (VALUES (1, 'release-grace', 1, 'Grace'))
      INSERT INTO AlbumEditions (id,mbid,release_group_id,title,release_group_mbid,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.release_group_id,fixture.title,(SELECT mbid FROM Albums WHERE id=fixture.release_group_id),(SELECT artist_mbid FROM Albums WHERE id=fixture.release_group_id) FROM fixture;
      INSERT INTO Recordings (id, mbid, title, length_ms) VALUES
        (1, 'rec-song-a', 'Song', 200000),
        (2, 'rec-song-b', 'Song', 205000);
      WITH fixture(id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms) AS (VALUES
        (1, 't-song-a', 1, 1, 1, 1, 'Song', 200000),
        (2, 't-song-b', 1, 2, 1, 2, 'Song', 205000))
      INSERT INTO Tracks (id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms,release_mbid,recording_mbid)
      SELECT fixture.id,fixture.mbid,fixture.album_edition_id,fixture.recording_id,fixture.medium_position,fixture.position,fixture.title,fixture.length_ms,(SELECT mbid FROM AlbumEditions WHERE id=fixture.album_edition_id),(SELECT mbid FROM Recordings WHERE id=fixture.recording_id) FROM fixture;
    `);

    const result = new ProviderReleaseIngestionService(db).ingest({
      canonicalReleaseId: 1,
      matcherVersion: 5,
      release: {
        provider: "deezer",
        entityType: "release",
        providerId: "grace-release",
        title: "Grace",
        availability: "available",
      },
      members: [
        trackMember({ providerId: "dz-song", title: "Song", durationMs: 200000, mediumPosition: 1, position: 1 }),
        trackMember({ providerId: "dz-song", title: "Song", durationMs: 205000, mediumPosition: 1, position: 2 }),
      ],
    });

    assert.equal(result.acceptedTrackCount, 0, "a 5s twin is still one provider item");
  });
});

// Distinct provider items may share a title and a runtime. They are different
// downloads, so each slot keeps its own match.
test("two provider items with the same title and runtime still match both slots", () => {
  withDb((db) => {
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-pair', 'Artist Pair');
      WITH fixture(id,mbid,artist_metadata_id,title) AS (VALUES (1, 'group-pair', 1, 'Pair'))
      INSERT INTO Albums (id,mbid,artist_metadata_id,title,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.artist_metadata_id,fixture.title,(SELECT mbid FROM ArtistMetadata WHERE id=fixture.artist_metadata_id) FROM fixture;
      WITH fixture(id,mbid,release_group_id,title) AS (VALUES (1, 'release-pair', 1, 'Pair'))
      INSERT INTO AlbumEditions (id,mbid,release_group_id,title,release_group_mbid,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.release_group_id,fixture.title,(SELECT mbid FROM Albums WHERE id=fixture.release_group_id),(SELECT artist_mbid FROM Albums WHERE id=fixture.release_group_id) FROM fixture;
      INSERT INTO Recordings (id, mbid, title, length_ms, isrcs) VALUES
        (1, 'rec-pair-a', 'Intro', 90000, '["GBPAIR000001"]'),
        (2, 'rec-pair-b', 'Intro', 90000, '["GBPAIR000002"]');
      WITH fixture(id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms) AS (VALUES
        (1, 't-pair-a', 1, 1, 1, 1, 'Intro', 90000),
        (2, 't-pair-b', 1, 2, 2, 1, 'Intro', 90000))
      INSERT INTO Tracks (id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms,release_mbid,recording_mbid)
      SELECT fixture.id,fixture.mbid,fixture.album_edition_id,fixture.recording_id,fixture.medium_position,fixture.position,fixture.title,fixture.length_ms,(SELECT mbid FROM AlbumEditions WHERE id=fixture.album_edition_id),(SELECT mbid FROM Recordings WHERE id=fixture.recording_id) FROM fixture;
    `);

    const result = new ProviderReleaseIngestionService(db).ingest({
      canonicalReleaseId: 1,
      matcherVersion: 5,
      release: {
        provider: "tidal",
        entityType: "release",
        providerId: "pair-release",
        title: "Pair",
        availability: "available",
      },
      members: [
        trackMember({
          providerId: "p-intro-a", title: "Intro", durationMs: 90000,
          mediumPosition: 1, position: 1, isrc: "GBPAIR000001",
        }),
        trackMember({
          providerId: "p-intro-b", title: "Intro", durationMs: 90000,
          mediumPosition: 2, position: 1, isrc: "GBPAIR000002",
        }),
      ],
    });

    assert.equal(result.acceptedTrackCount, 2, "distinct provider items stay distinct downloads");
  });
});

test("automatic karaoke ingest does not accept the release", () => {
  withDb((db) => {
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-k', 'Bastille');
      WITH fixture(id,mbid,artist_metadata_id,title) AS (VALUES (1, 'group-k', 1, 'Song'))
      INSERT INTO Albums (id,mbid,artist_metadata_id,title,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.artist_metadata_id,fixture.title,(SELECT mbid FROM ArtistMetadata WHERE id=fixture.artist_metadata_id) FROM fixture;
      WITH fixture(id,mbid,release_group_id,title) AS (VALUES (1, 'release-k', 1, 'Song'))
      INSERT INTO AlbumEditions (id,mbid,release_group_id,title,release_group_mbid,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.release_group_id,fixture.title,(SELECT mbid FROM Albums WHERE id=fixture.release_group_id),(SELECT artist_mbid FROM Albums WHERE id=fixture.release_group_id) FROM fixture;
      INSERT INTO Recordings (id, mbid, title, length_ms) VALUES (1, 'rec-song-k', 'Song', 200000);
      WITH fixture(id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms) AS (VALUES
        (1, 't-song-k', 1, 1, 1, 1, 'Song', 200000))
      INSERT INTO Tracks (id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms,release_mbid,recording_mbid)
      SELECT fixture.id,fixture.mbid,fixture.album_edition_id,fixture.recording_id,fixture.medium_position,fixture.position,fixture.title,fixture.length_ms,(SELECT mbid FROM AlbumEditions WHERE id=fixture.album_edition_id),(SELECT mbid FROM Recordings WHERE id=fixture.recording_id) FROM fixture;
    `);
    const item = db.prepare(`
      INSERT INTO ProviderItems (provider, entity_type, provider_id, title)
      VALUES ('tidal', 'release', 'karaoke-song', 'Song [Karaoke Version]')
      RETURNING id
    `).get() as { id: number };
    db.prepare(`
      INSERT INTO ProviderEditionMatches (
        provider_edition_item_id, edition_id, relation, match_state,
        decision_source, confidence, method, matcher_version
      ) VALUES (?, 1, 'exact', 'accepted', 'automatic', 1, 'prior', 5)
    `).run(item.id);

    const result = new ProviderReleaseIngestionService(db).ingest({
      canonicalReleaseId: 1,
      matcherVersion: 5,
      release: {
        provider: "tidal",
        entityType: "release",
        providerId: "karaoke-song",
        title: "Song (Originally Performed by Bastille) [Karaoke Version]",
        availability: "available",
      },
      releaseCredits: [{ providerId: "credit-karaoke", name: "Originally Performed by Bastille", ordinal: 0 }],
      members: [trackMember({ providerId: "p-song-k", title: "Song", durationMs: 200000, mediumPosition: 1, position: 1 })],
    });

    assert.equal(result.acceptedTrackCount, 0);
    assert.equal(result.releaseMatchId, null);
    const match = db.prepare(`
      SELECT match_state, method FROM ProviderEditionMatches
    `).get() as { match_state: string; method: string };
    assert.equal(match.match_state, "accepted");
    assert.equal(match.method, "prior");
  });
});

test("a manual karaoke decision is still stored", () => {
  withDb((db) => {
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-m', 'Bastille');
      WITH fixture(id,mbid,artist_metadata_id,title) AS (VALUES (1, 'group-m', 1, 'Song'))
      INSERT INTO Albums (id,mbid,artist_metadata_id,title,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.artist_metadata_id,fixture.title,(SELECT mbid FROM ArtistMetadata WHERE id=fixture.artist_metadata_id) FROM fixture;
      WITH fixture(id,mbid,release_group_id,title) AS (VALUES (1, 'release-m', 1, 'Song'))
      INSERT INTO AlbumEditions (id,mbid,release_group_id,title,release_group_mbid,artist_mbid)
      SELECT fixture.id,fixture.mbid,fixture.release_group_id,fixture.title,(SELECT mbid FROM Albums WHERE id=fixture.release_group_id),(SELECT artist_mbid FROM Albums WHERE id=fixture.release_group_id) FROM fixture;
      INSERT INTO Recordings (id, mbid, title, length_ms) VALUES (1, 'rec-song-m', 'Song', 200000);
      WITH fixture(id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms) AS (VALUES
        (1, 't-song-m', 1, 1, 1, 1, 'Song', 200000))
      INSERT INTO Tracks (id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms,release_mbid,recording_mbid)
      SELECT fixture.id,fixture.mbid,fixture.album_edition_id,fixture.recording_id,fixture.medium_position,fixture.position,fixture.title,fixture.length_ms,(SELECT mbid FROM AlbumEditions WHERE id=fixture.album_edition_id),(SELECT mbid FROM Recordings WHERE id=fixture.recording_id) FROM fixture;
    `);
    const result = new ProviderReleaseIngestionService(db).ingest({
      canonicalReleaseId: 1,
      matcherVersion: 5,
      decisionSource: "manual",
      release: {
        provider: "tidal",
        entityType: "release",
        providerId: "manual-karaoke",
        title: "Song [Karaoke Version]",
        availability: "available",
      },
      members: [trackMember({ providerId: "p-song-m", title: "Song", durationMs: 200000, mediumPosition: 1, position: 1 })],
    });
    assert.equal(result.acceptedTrackCount, 1);
  });
});

test("a single that is a remix or another performance is not the plain song", () => {
  const editions: Array<{ title: string; track: string; seconds: number; disambiguation?: string }> = [
    { title: "Runaway", track: "Runaway", seconds: 194 },
    { title: "Faith (acoustic)", track: "Faith", seconds: 173 },
    { title: "Billy's Got a Gun / Paper Sun", track: "Paper Sun", seconds: 327, disambiguation: "live, 2019-09-06: Zappos Theater, Las Vegas" },
    { title: "Skinny Love", track: "Skinny Love (demo)", seconds: 200 },
    { title: "Misery Business", track: "Misery Business (single version)", seconds: 198 },
    { title: "Pattern of My Life", track: "Pattern of My Life (edit)", seconds: 233 },
  ];
  // The service's release title, its track title, the length, the edition it is offered to, and whether it is that music.
  const singles: Array<[string, string, number, number, boolean]> = [
    ["Runaway (Weird Genius Remix)", "Runaway", 196, 1, false],
    ["Runaway (Quarterhead Remix)", "Runaway (Quarterhead Remix)", 187, 1, false],
    ["Runaway (Live from Studio 1)", "Runaway", 194, 1, false],
    ["Runaway - Single", "Runaway", 197, 1, true],
    ["Runaway (Deluxe Edition)", "Runaway", 194, 1, true],
    ["Runaway (Radio Edit)", "Runaway", 193, 1, true],
    ["Faith (Acoustic)", "Faith", 173, 2, true],
    ["Faith (Joel Corry Remix)", "Faith", 173, 2, false],
    ["Paper Sun (Live)", "Paper Sun", 326, 3, true],
    ["Skinny Love", "Skinny Love", 201, 4, true],
    ["Skinny Love", "Skinny Love", 207, 4, false],
    ["Misery Business", "Misery Business", 204, 5, true],
    ["Pattern Of My Life (Edited Version)", "Pattern Of My Life", 233, 6, true],
  ];
  withDb((db) => {
    db.exec("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-s', 'Artist S')");
    editions.forEach(({ title, track, seconds, disambiguation }, index) => {
      const id = index + 1;
      db.prepare("INSERT INTO Albums (id,mbid,artist_metadata_id,title,artist_mbid) VALUES (?,?,1,?,'artist-s')").run(id, `group-${id}`, title);
      db.prepare("INSERT INTO AlbumEditions (id,mbid,release_group_id,title,release_group_mbid,artist_mbid) VALUES (?,?,?,?,?,'artist-s')")
        .run(id, `release-${id}`, id, title, `group-${id}`);
      db.prepare("INSERT INTO Recordings (id,mbid,title,length_ms,disambiguation) VALUES (?,?,?,?,?)")
        .run(id, `recording-${id}`, track, seconds * 1000, disambiguation ?? null);
      db.prepare(`
        INSERT INTO Tracks (id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms,release_mbid,recording_mbid)
        VALUES (?,?,?,?,1,1,?,?,?,?)
      `).run(id, `track-${id}`, id, id, track, seconds * 1000, `release-${id}`, `recording-${id}`);
    });
    const service = new ProviderReleaseIngestionService(db);
    singles.forEach(([title, track, seconds, editionId, same], index) => {
      const result = service.ingest({
        canonicalReleaseId: editionId,
        matcherVersion: 6,
        release: { provider: "deezer", entityType: "release", providerId: `single-${index}`, title, availability: "available" },
        members: [trackMember({ providerId: `song-${index}`, title: track, durationMs: seconds * 1000, mediumPosition: 1, position: 1 })],
      });
      assert.equal(result.acceptedTrackCount, same ? 1 : 0, `${title}, ${seconds} s, for ${editions[editionId - 1].title}`);
    });
  });
});

test("the barcode says which edition a remix single is, whatever the titles say", () => {
  withDb((db) => {
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-b', 'Artist B');
      INSERT INTO Albums (id,mbid,artist_metadata_id,title,artist_mbid) VALUES (1,'group-b',1,'Runaway','artist-b');
      INSERT INTO AlbumEditions (id,mbid,release_group_id,title,barcode,release_group_mbid,artist_mbid)
      VALUES (1,'release-b',1,'Runaway','0602445000012','group-b','artist-b');
      INSERT INTO Recordings (id,mbid,title,length_ms) VALUES (1,'recording-b','Runaway',194000);
      INSERT INTO Tracks (id,mbid,album_edition_id,recording_id,medium_position,position,title,length_ms,release_mbid,recording_mbid)
      VALUES (1,'track-b',1,1,1,1,'Runaway',194000,'release-b','recording-b');
    `);
    const result = new ProviderReleaseIngestionService(db).ingest({
      canonicalReleaseId: 1,
      matcherVersion: 6,
      release: {
        provider: "deezer", entityType: "release", providerId: "single-b", title: "Runaway (Weird Genius Remix)",
        upc: "602445000012", availability: "available",
      },
      members: [trackMember({ providerId: "song-b", title: "Runaway", durationMs: 196000, mediumPosition: 1, position: 1 })],
    });
    assert.equal(result.acceptedTrackCount, 1);
  });
});

test("a code that belongs to the next track does not beat the track the provider names", () => {
  withDb((db) => {
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-l', 'The Prodigy');
      INSERT INTO Albums (id, mbid, artist_metadata_id, title, artist_mbid) VALUES (1, 'group-l', 1, 'Their Law', 'artist-l');
      INSERT INTO AlbumEditions (id, mbid, release_group_id, title, release_group_mbid, artist_mbid)
      VALUES (1, 'release-l', 1, 'Their Law', 'group-l', 'artist-l');
      INSERT INTO Recordings (id, mbid, title, length_ms, isrcs) VALUES
        (1, 'rec-l1', 'Serial Thrilla (live)', 315000, '["GBBKS0500209"]'),
        (2, 'rec-l2', 'Firestarter (live)', 321000, '[]'),
        (3, 'rec-l3', 'やっつけろ!', 207000, '["JPAB00000001"]');
      INSERT INTO Tracks (id, mbid, album_edition_id, recording_id, medium_position, position, title, length_ms, release_mbid, recording_mbid) VALUES
        (1, 'trk-l1', 1, 1, 1, 1, 'Serial Thrilla (live)', 315000, 'release-l', 'rec-l1'),
        (2, 'trk-l2', 1, 2, 1, 2, 'Firestarter (live)', 321000, 'release-l', 'rec-l2'),
        (3, 'trk-l3', 1, 3, 1, 3, 'やっつけろ!', 207000, 'release-l', 'rec-l3');
    `);
    new ProviderReleaseIngestionService(db).ingest({
      canonicalReleaseId: 1,
      matcherVersion: PROVIDER_TRACK_MATCHER_VERSION,
      release: { provider: "apple-music", entityType: "release", providerId: "rel-l", title: "Their Law", availability: "available" },
      members: [
        trackMember({ providerId: "p-serial", title: "Serial Thrilla (Live)", isrc: "GBBKS0500208", durationMs: 315000, mediumPosition: 1, position: 1 }),
        trackMember({ providerId: "p-fire", title: "Firestarter (Live)", isrc: "GBBKS0500209", durationMs: 321000, mediumPosition: 1, position: 2 }),
        trackMember({ providerId: "p-yatt", title: "Yattsukero!", isrc: "JPAB00000001", durationMs: 210000, mediumPosition: 1, position: 3 }),
      ],
    });
    const matches = db.prepare(`
      SELECT item.provider_id, track.title FROM ProviderTrackMatches match
      JOIN ProviderItems item ON item.id = match.provider_track_item_id
      JOIN Tracks track ON track.id = match.track_id
      WHERE match.match_state = 'accepted' ORDER BY track.position
    `).raw().all();
    assert.deepEqual(matches, [
      ["p-serial", "Serial Thrilla (live)"],
      ["p-fire", "Firestarter (live)"],
      ["p-yatt", "やっつけろ!"],
    ]);
  });
});

test("the same barcode in another order: titles without their version are told apart by length", () => {
  withDb((db) => {
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-k', 'Tiësto');
      INSERT INTO Albums (id, mbid, artist_metadata_id, title, artist_mbid) VALUES (1, 'group-k', 1, 'Kaleidoscope', 'artist-k');
      INSERT INTO AlbumEditions (id, mbid, release_group_id, title, release_group_mbid, artist_mbid, barcode)
      VALUES (1, 'release-k', 1, 'Kaleidoscope Extended Versions', 'group-k', 'artist-k', '0617465235054');
      INSERT INTO Recordings (id, mbid, title, length_ms) VALUES
        (1, 'rec-k1', 'LA Ride (extended version)', 364000), (2, 'rec-k2', 'Century (extended version)', 373000),
        (3, 'rec-k3', 'Escape Me (extended version)', 420000), (4, 'rec-k4', 'Escape Me (dub)', 372000);
      INSERT INTO Tracks (id, mbid, album_edition_id, recording_id, medium_position, position, title, length_ms, release_mbid, recording_mbid)
      SELECT id, 'trk-k' || id, 1, id, 1, id, title, length_ms, 'release-k', mbid FROM Recordings;
    `);
    ensureEditionBarcodeIndex(db);
    const ingest = (upc: string) => {
      new ProviderReleaseIngestionService(db).ingest({
        canonicalReleaseId: 1,
        matcherVersion: PROVIDER_TRACK_MATCHER_VERSION,
        release: { provider: "tidal", entityType: "release", providerId: `rel-${upc}`, title: "Kaleidoscope", upc, availability: "available" },
        members: [["Century", 373], ["Escape Me", 372], ["LA Ride", 364], ["Escape Me", 420]].map(([title, seconds], index) =>
          trackMember({ providerId: `${upc}-${index}`, title: String(title), durationMs: Number(seconds) * 1000, mediumPosition: 1, position: index + 1 })),
      });
      return db.prepare(`
        SELECT track.title FROM ProviderTrackMatches match
        JOIN ProviderItems item ON item.id = match.provider_track_item_id
        JOIN Tracks track ON track.id = match.track_id
        WHERE match.match_state = 'accepted' AND item.provider_id LIKE ? ORDER BY item.provider_id
      `).pluck().all(`${upc}-%`);
    };
    assert.deepEqual(ingest("617465235054"), [
      "Century (extended version)", "Escape Me (dub)", "LA Ride (extended version)", "Escape Me (extended version)",
    ]);
    assert.deepEqual(ingest("5099902765853"), [], "another product with these titles is the ordinary album");
  });
});

test("prepareIngest is read-only and skips unchanged re-ingestion matches while commitIngestMatch matches ingest parity", () => {
  withDb((db) => {
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-p', 'Bastille');
      INSERT INTO Albums (id, mbid, artist_metadata_id, title, artist_mbid) VALUES (1, 'group-p', 1, 'Wild World', 'artist-p');
      INSERT INTO AlbumEditions (id, mbid, release_group_id, title, release_group_mbid, artist_mbid)
      VALUES (1, 'release-p', 1, 'Wild World', 'group-p', 'artist-p');
      INSERT INTO Recordings (id, mbid, title, length_ms, isrcs) VALUES (1, 'rec-p1', 'Good Grief', 206000, '["GBUM71602700"]');
      INSERT INTO Tracks (id, mbid, album_edition_id, recording_id, medium_position, position, title, length_ms, release_mbid, recording_mbid)
      VALUES (1, 'trk-p1', 1, 1, 1, 1, 'Good Grief', 206000, 'release-p', 'rec-p1');
    `);
    const service = new ProviderReleaseIngestionService(db);
    const input = {
      canonicalReleaseId: 1,
      matcherVersion: PROVIDER_TRACK_MATCHER_VERSION,
      release: { provider: "tidal", entityType: "release" as const, providerId: "rel-p", title: "Wild World", availability: "available" as const },
      members: [trackMember({ providerId: "song-p1", title: "Good Grief", isrc: "GBUM71602700", durationMs: 206000, mediumPosition: 1, position: 1 })],
    };

    const before = JSON.stringify(db.prepare("SELECT * FROM ProviderItems").all());
    const prepared = service.prepareIngest(input);
    const after = JSON.stringify(db.prepare("SELECT * FROM ProviderItems").all());
    assert.equal(after, before, "prepareIngest must not mutate ProviderItems");
    assert.equal(prepared.skipMatchCommit, false);
    assert.equal(prepared.writes.releaseItemNeedsUpsert, true);
    assert.equal(prepared.writes.memberWritesToPersist.length, 1);

    const releaseItemId = Number(db.prepare(
      "INSERT INTO ProviderItems (provider, entity_type, provider_id, title, availability) VALUES ('tidal', 'release', 'rel-p', 'Wild World', 'available') RETURNING id",
    ).pluck().get());
    const trackItemId = Number(db.prepare(
      "INSERT INTO ProviderItems (provider, entity_type, provider_id, title, isrc, duration_ms, availability) VALUES ('tidal', 'track', 'song-p1', 'Good Grief', 'GBUM71602700', 206000, 'available') RETURNING id",
    ).pluck().get());
    const committed = service.commitIngestMatch(prepared, releaseItemId, new Map([["track:song-p1", trackItemId]]));
    assert.equal(committed.acceptedTrackCount, 1);
    assert.ok(committed.releaseMatchId != null);

    const replay = service.prepareIngest(input);
    assert.equal(replay.skipMatchCommit, true);
    assert.equal(replay.writes.releaseItemNeedsUpsert, false);
    assert.equal(replay.writes.memberWritesToPersist.length, 0);
    assert.equal(replay.writes.membersChanged, false);
    assert.equal(replay.storedResult?.releaseMatchId, committed.releaseMatchId);
    assert.equal(replay.storedResult?.acceptedTrackCount, 1);

    const changed = service.prepareIngest({
      ...input,
      members: [trackMember({ providerId: "song-p1", title: "Good Grief", isrc: "GBUM71602700", durationMs: 215000, mediumPosition: 1, position: 1 })],
    });
    assert.equal(changed.skipMatchCommit, false);
    assert.equal(changed.writes.matchFactsChanged, true);
  });
});

test("commitIngestMatch re-syncs when a peer alters members or facts after prepareIngest", () => {
  withDb((db) => {
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-d', 'Bastille');
      INSERT INTO Albums (id, mbid, artist_metadata_id, title, artist_mbid) VALUES (1, 'group-d', 1, 'Bad Blood', 'artist-d');
      INSERT INTO AlbumEditions (id, mbid, release_group_id, title, release_group_mbid, artist_mbid)
      VALUES (1, 'release-d', 1, 'Bad Blood', 'group-d', 'artist-d');
      INSERT INTO Recordings (id, mbid, title, length_ms, isrcs) VALUES
        (1, 'rec-d1', 'Pompeii', 214000, '["GBUM71207980"]'),
        (2, 'rec-d2', 'Laura Palmer', 186000, '["GBUM71207981"]');
      INSERT INTO Tracks (id, mbid, album_edition_id, recording_id, medium_position, position, title, length_ms, release_mbid, recording_mbid)
      VALUES
        (1, 'trk-d1', 1, 1, 1, 1, 'Pompeii', 214000, 'release-d', 'rec-d1'),
        (2, 'trk-d2', 1, 2, 1, 2, 'Laura Palmer', 186000, 'release-d', 'rec-d2');
    `);
    const service = new ProviderReleaseIngestionService(db);
    const input = {
      canonicalReleaseId: 1,
      matcherVersion: 6,
      release: { provider: "tidal", entityType: "release" as const, providerId: "rel-d", title: "Bad Blood", availability: "available" as const },
      members: [trackMember({ providerId: "song-d1", title: "Pompeii", isrc: "GBUM71207980", durationMs: 214000, mediumPosition: 1, position: 1 })],
    };
    service.ingest(input);
    const releaseItemId = Number(db.prepare("SELECT id FROM ProviderItems WHERE provider = 'tidal' AND entity_type = 'release' AND provider_id = 'rel-d'").pluck().get());
    const song1Id = Number(db.prepare("SELECT id FROM ProviderItems WHERE provider = 'tidal' AND entity_type = 'track' AND provider_id = 'song-d1'").pluck().get());
    const song2Id = Number(db.prepare("INSERT INTO ProviderItems (provider, entity_type, provider_id, title, isrc, duration_ms, availability) VALUES ('tidal', 'track', 'song-d2', 'Laura Palmer', 'GBUM71207981', 186000, 'available') RETURNING id").pluck().get());

    // Force precomputedMatches path via a stale stored matcher version.
    db.prepare("UPDATE ProviderTrackMatches SET matcher_version = 1").run();
    const prepared = service.prepareIngest(input);
    assert.ok(prepared.precomputedMatches != null);

    // Simulate a concurrent RefreshArtist moving the stored member to another track.
    db.prepare("UPDATE ProviderEditionMembers SET member_item_id = ? WHERE provider_edition_item_id = ?").run(song2Id, releaseItemId);
    const committed = service.commitIngestMatch(prepared, releaseItemId, new Map([["track:song-d1", song1Id]]));
    assert.equal(committed.acceptedTrackCount, 1);
    assert.equal(
      db.prepare("SELECT member_item_id FROM ProviderEditionMembers WHERE provider_edition_item_id = ?").pluck().get(releaseItemId),
      song1Id,
      "drift fallback must restore input membership instead of committing stale member ids",
    );
    assert.equal(
      db.prepare("SELECT track_id FROM ProviderTrackMatches WHERE provider_edition_match_id = ? AND match_state = 'accepted'").pluck().get(committed.releaseMatchId),
      1,
    );
  });
});

test("prepareProviderReleaseWrites merges dirty flags when a release lists the same item twice", () => {
  withDb((db) => {
    db.exec(`
      INSERT INTO ProviderItems (id, provider, entity_type, provider_id, title, duration_ms, availability)
      VALUES (1, 'tidal', 'release', 'dup-rel', 'Dup', 180000, 'available'),
             (2, 'tidal', 'track', 'dup-trk', 'Dup Song', 180000, 'available'),
             (3, 'tidal', 'artist', 'dup-art', 'Bastille', NULL, 'unknown');
      INSERT INTO ProviderItemCredits (item_id, artist_item_id, ordinal, credited_name, join_phrase, normalized_role)
      VALUES (2, 3, 0, 'Bastille', '', 'other');
    `);
    const service = new ProviderReleaseIngestionService(db);
    const prepared = service.prepareIngest({
      canonicalReleaseId: 999,
      matcherVersion: 6,
      release: { provider: "tidal", entityType: "release", providerId: "dup-rel", title: "Dup", availability: "available" },
      members: [
        {
          ...trackMember({ providerId: "dup-trk", title: "Dup Song", durationMs: 180000, mediumPosition: 1, position: 1 }),
          credits: [{ providerId: "dup-art", name: "Bastille", ordinal: 0, joinPhrase: "", normalizedRole: "other" }],
        },
        {
          ...trackMember({ providerId: "dup-trk", title: "Dup Song", durationMs: 180000, mediumPosition: 1, position: 2 }),
          credits: [{ providerId: "dup-art", name: "Bastille (Updated)", ordinal: 0, joinPhrase: "", normalizedRole: "other" }],
          audioVariants: [{ variantKey: "stereo:lossless", qualityClass: "lossless", availability: "available" }],
        },
      ],
    });
    assert.equal(prepared.writes.memberWritesToPersist.length, 1);
    assert.equal(prepared.writes.memberWritesToPersist[0].creditsChanged, true);
    assert.equal(prepared.writes.memberWritesToPersist[0].variantsChanged, true);
    assert.equal(prepared.writes.memberWritesToPersist[0].member.credits?.[0].name, "Bastille (Updated)");
    assert.equal(prepared.writes.memberWritesToPersist[0].member.audioVariants?.[0].variantKey, "stereo:lossless");
  });
});

test("prepareIngest reuses preservesStoredProviderAvailability for relisted and restricted rows", () => {
  withDb((db) => {
    db.exec(`
      INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-relist', 'Bastille');
      INSERT INTO Albums (id, mbid, artist_metadata_id, title, artist_mbid)
        VALUES (1, 'group-relist', 1, 'Relisted', 'artist-relist');
      INSERT INTO AlbumEditions (id, mbid, release_group_id, title, release_group_mbid, artist_mbid)
        VALUES (1, 'ed-relist', 1, 'Relisted', 'group-relist', 'artist-relist');
      INSERT INTO ProviderItems (id, provider, entity_type, provider_id, title, availability, availability_reason, checked_at)
      VALUES
        (1, 'tidal', 'release', 'relist-rel', 'Relisted', 'unavailable', 'Confirmed unavailable: no longer on TIDAL', '2026-01-01T00:00:00Z'),
        (2, 'tidal', 'release', 'geo-rel', 'Geo Blocked', 'unavailable', 'Confirmed unavailable: geo blocked', '2026-01-01T00:00:00Z');
    `);
    const service = new ProviderReleaseIngestionService(db);

    const relistedAvailable = service.prepareIngest({
      canonicalReleaseId: 1,
      matcherVersion: 6,
      release: { provider: "tidal", entityType: "release", providerId: "relist-rel", title: "Relisted", availability: "available" },
      members: [],
    });
    assert.equal(relistedAvailable.writes.releaseItemNeedsUpsert, true);

    const relistedUnknown = service.prepareIngest({
      canonicalReleaseId: 1,
      matcherVersion: 6,
      release: { provider: "tidal", entityType: "release", providerId: "relist-rel", title: "Relisted", availability: "unknown" },
      members: [],
    });
    assert.equal(relistedUnknown.writes.releaseItemNeedsUpsert, false);

    const geoAvailable = service.prepareIngest({
      canonicalReleaseId: 1,
      matcherVersion: 6,
      release: { provider: "tidal", entityType: "release", providerId: "geo-rel", title: "Geo Blocked", availability: "available" },
      members: [],
    });
    assert.equal(geoAvailable.writes.releaseItemNeedsUpsert, false);

    const geoPlayable = service.prepareIngest({
      canonicalReleaseId: 1,
      matcherVersion: 6,
      release: { provider: "tidal", entityType: "release", providerId: "geo-rel", title: "Geo Blocked", availability: "available", playable: true },
      members: [],
    });
    assert.equal(geoPlayable.writes.releaseItemNeedsUpsert, true);

    const geoSameRefusal = service.prepareIngest({
      canonicalReleaseId: 1,
      matcherVersion: 6,
      release: {
        provider: "tidal",
        entityType: "release",
        providerId: "geo-rel",
        title: "Geo Blocked",
        availability: "unavailable",
        availabilityReason: "Confirmed unavailable: geo blocked",
      },
      members: [],
    });
    assert.equal(geoSameRefusal.writes.releaseItemNeedsUpsert, false);

    service.ingest(relistedAvailable.input);
    const updated = db.prepare("SELECT availability, availability_reason FROM ProviderItems WHERE id = 1").get() as {
      availability: string;
      availability_reason: string | null;
    };
    assert.equal(updated.availability, "available");
    assert.equal(updated.availability_reason, null);
  });
});
