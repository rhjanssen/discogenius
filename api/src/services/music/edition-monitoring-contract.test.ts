/**
 * The contract between canonical Editions, Acquisition Plans and monitoring.
 *
 * Three separate things are deliberately kept separate here, and this suite
 * exists because collapsing any two of them has broken the product before:
 *
 *   canonical contents   — what the Edition IS, always complete
 *   provider coverage    — what a provider can deliver of it
 *   monitoring           — what this Library has chosen to keep
 *
 * Scenario throughout (a shrunk version of the standard/deluxe case):
 *
 *   Standard edition: tracks 1-2
 *   Deluxe edition:   tracks 1-4
 *   TIDAL deluxe      — exact match to deluxe, 4/4, lossless
 *   Apple standard    — exact match to standard, and a SUBSET match to deluxe
 */
import assert from "node:assert/strict";
import { PROVIDER_TRACK_MATCHER_VERSION } from "./provider-track-matcher.js";
import test, { after } from "node:test";
import {
  closeActiveSchemaDb,
  openActiveSchemaDb,
  prepareActiveSchemaEnv,
  resetActiveSchemaRows,
} from "../../test-support/active-schema-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("edition-monitoring-contract");

const { ProviderReleaseIngestionService } = await import("../providers/provider-release-ingestion-service.js");
const { AcquisitionPlanningService } = await import("./acquisition-planning-service.js");
const { AlbumCommandService } = await import("./album-command-service.js");
const { DownloadMissingService } = await import("./download-missing-service.js");
const { curateLibrary } = await import("../../test-support/curate-library.js");
const { LibraryReleaseSelectionService } = await import("./library-release-selection-service.js");

const { db, dbModule } = await openActiveSchemaDb();

after(() => closeActiveSchemaDb(dbModule, tempDir));

const ARTIST_MBID = "e1000000-0000-4000-8000-000000000001";
const ALBUM_MBID = "e1000000-0000-4000-8000-000000000002";
const STANDARD_MBID = "e1000000-0000-4000-8000-000000000003";
const DELUXE_MBID = "e1000000-0000-4000-8000-000000000004";
const STANDARD_EDITION_ID = 1;
const DELUXE_EDITION_ID = 2;
const LIBRARY_ID = 1;

/** Canonical catalogue + one Library. Nothing monitored, no plans. */
function seedCatalog(options: { requireProviderAvailability?: boolean } = {}): void {
  resetActiveSchemaRows(db, ["Libraries", "MetadataProfiles", "quality_profiles"]);
  db.exec(`
    INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, '${ARTIST_MBID}', 'Bastille');
    INSERT INTO Albums (id, mbid, artist_metadata_id, artist_mbid, title, primary_type)
    VALUES (1, '${ALBUM_MBID}', 1, '${ARTIST_MBID}', 'Doom Days', 'Album');
    INSERT INTO AlbumEditions (
      id, mbid, release_group_id, release_group_mbid, artist_metadata_id, artist_mbid,
      title, status, country, date, media_count, track_count
    ) VALUES
      (${STANDARD_EDITION_ID}, '${STANDARD_MBID}', 1, '${ALBUM_MBID}', 1, '${ARTIST_MBID}',
       'Doom Days', 'Official', 'XW', '2019-06-14', 1, 2),
      (${DELUXE_EDITION_ID}, '${DELUXE_MBID}', 1, '${ALBUM_MBID}', 1, '${ARTIST_MBID}',
       'Doom Days (Deluxe)', 'Official', 'XW', '2019-11-01', 1, 4);
    INSERT INTO Recordings (id, mbid, artist_metadata_id, artist_mbid, title, length_ms, isrcs) VALUES
      (1, 'e1000000-0000-4000-8000-000000000011', 1, '${ARTIST_MBID}', 'Quarter Past Midnight', 199000, '["GBUM71801770"]'),
      (2, 'e1000000-0000-4000-8000-000000000012', 1, '${ARTIST_MBID}', 'Bad Decisions', 190000, '["GBUM71901234"]'),
      (3, 'e1000000-0000-4000-8000-000000000013', 1, '${ARTIST_MBID}', 'Another Place', 205000, '["GBUM71901235"]'),
      (4, 'e1000000-0000-4000-8000-000000000014', 1, '${ARTIST_MBID}', 'Joy', 210000, '["GBUM71901236"]');
    INSERT INTO Tracks (
      id, mbid, album_edition_id, release_mbid, recording_id, recording_mbid,
      medium_position, position, title, length_ms
    ) VALUES
      (1, 'e-track-std-1', ${STANDARD_EDITION_ID}, '${STANDARD_MBID}', 1, 'e1000000-0000-4000-8000-000000000011', 1, 1, 'Quarter Past Midnight', 199000),
      (2, 'e-track-std-2', ${STANDARD_EDITION_ID}, '${STANDARD_MBID}', 2, 'e1000000-0000-4000-8000-000000000012', 1, 2, 'Bad Decisions', 190000),
      (3, 'e-track-dlx-1', ${DELUXE_EDITION_ID}, '${DELUXE_MBID}', 1, 'e1000000-0000-4000-8000-000000000011', 1, 1, 'Quarter Past Midnight', 199000),
      (4, 'e-track-dlx-2', ${DELUXE_EDITION_ID}, '${DELUXE_MBID}', 2, 'e1000000-0000-4000-8000-000000000012', 1, 2, 'Bad Decisions', 190000),
      (5, 'e-track-dlx-3', ${DELUXE_EDITION_ID}, '${DELUXE_MBID}', 3, 'e1000000-0000-4000-8000-000000000013', 1, 3, 'Another Place', 205000),
      (6, 'e-track-dlx-4', ${DELUXE_EDITION_ID}, '${DELUXE_MBID}', 4, 'e1000000-0000-4000-8000-000000000014', 1, 4, 'Joy', 210000);
    INSERT INTO MetadataProfiles (
      id, name, release_type_policy, explicit_policy, require_provider_availability, redundancy_enabled
    ) VALUES (1, 'Default', '{}', 'allow', ${options.requireProviderAvailability === false ? 0 : 1}, 0);
    INSERT INTO quality_profiles (
      id, name, allowed_source_formats, preference_order, cutoff,
      continue_upgrades, fallback_policy, output_format, transcode_policy
    ) VALUES (
      1, 'High Quality', '["lossless","hires-lossless"]', '["hires-lossless","lossless"]',
      'lossless', 0, 'best_allowed', '{"codec":"flac"}', 'preserve'
    );
    INSERT INTO Libraries (id, name, root_path, metadata_profile_id, quality_profile_id, enabled)
    VALUES (${LIBRARY_ID}, 'Stereo', '/library/stereo', 1, 1, 1);
    INSERT INTO LibraryArtists (id, library_id, artist_metadata_id, policy) VALUES (1, ${LIBRARY_ID}, 1, 'all');
  `);
}

function ingestProviderEdition(input: {
  provider: string;
  providerId: string;
  canonicalReleaseId: number;
  quality: "lossless" | "hires-lossless";
  recordings: ReadonlyArray<{ isrc: string; title: string; durationMs: number }>;
}): void {
  new ProviderReleaseIngestionService(db).ingest({
    release: {
      provider: input.provider,
      entityType: "release",
      providerId: input.providerId,
      title: "Doom Days",
      availability: "available",
    },
    canonicalReleaseId: input.canonicalReleaseId,
    matcherVersion: PROVIDER_TRACK_MATCHER_VERSION,
    releaseAudioVariants: [{
      variantKey: input.quality,
      qualityClass: input.quality,
      codec: "flac",
      availability: "available",
    }],
    members: input.recordings.map((recording, index) => ({
      item: {
        provider: input.provider,
        entityType: "track" as const,
        providerId: `${input.providerId}-${index + 1}`,
        title: recording.title,
        isrc: recording.isrc,
        durationMs: recording.durationMs,
        availability: "available",
      },
      mediumPosition: 1,
      position: index + 1,
    })),
  });
}

const STANDARD_TRACKS = [
  { isrc: "GBUM71801770", title: "Quarter Past Midnight", durationMs: 199000 },
  { isrc: "GBUM71901234", title: "Bad Decisions", durationMs: 190000 },
];
const DELUXE_TRACKS = [
  ...STANDARD_TRACKS,
  { isrc: "GBUM71901235", title: "Another Place", durationMs: 205000 },
  { isrc: "GBUM71901236", title: "Joy", durationMs: 210000 },
];

/** TIDAL covers the deluxe fully; Apple's standard release covers only 1-2. */
function ingestProviders(): void {
  ingestProviderEdition({
    provider: "tidal",
    providerId: "tidal-deluxe",
    canonicalReleaseId: DELUXE_EDITION_ID,
    quality: "lossless",
    recordings: DELUXE_TRACKS,
  });
  // One Provider Edition, two different canonical relations: exact to the
  // standard Edition and a subset of the deluxe one.
  ingestProviderEdition({
    provider: "apple-music",
    providerId: "apple-standard",
    canonicalReleaseId: STANDARD_EDITION_ID,
    quality: "hires-lossless",
    recordings: STANDARD_TRACKS,
  });
  ingestProviderEdition({
    provider: "apple-music",
    providerId: "apple-standard",
    canonicalReleaseId: DELUXE_EDITION_ID,
    quality: "hires-lossless",
    recordings: STANDARD_TRACKS,
  });
}

function planEverything(): void {
  const planning = new AcquisitionPlanningService(db);
  for (const editionId of [STANDARD_EDITION_ID, DELUXE_EDITION_ID]) {
    planning.compute({
      libraryId: LIBRARY_ID,
      editionId,
      providerPriority: ["tidal", "apple-music"],
      plannerVersion: 1,
    });
  }
}

function monitoredEditionIds(): number[] {
  return (db.prepare(`
    SELECT edition_id FROM LibraryEditions WHERE library_id = ? ORDER BY edition_id
  `).all(LIBRARY_ID) as Array<{ edition_id: number }>).map(({ edition_id }) => edition_id);
}

function planCount(editionId: number): number {
  return (db.prepare(`
    SELECT COUNT(*) AS count FROM AcquisitionPlans WHERE library_id = ? AND edition_id = ?
  `).get(LIBRARY_ID, editionId) as { count: number }).count;
}

function curate(): void {
  curateLibrary(db, {
    libraryId: LIBRARY_ID,
    curationVersion: 1,
    acquisitionPlannerVersion: 1,
    providerPriority: ["tidal", "apple-music"],
  });
}

// ---------------------------------------------------------------------------
// Canonical contents are never redefined by what a provider happens to offer
// ---------------------------------------------------------------------------

test("planning needs no monitored row, and leaves monitoring alone", () => {
  seedCatalog();
  ingestProviders();

  planEverything();

  assert.deepEqual(monitoredEditionIds(), [],
    "ingestion and planning must not monitor anything");
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS count FROM LibraryAlbums").get() as { count: number }).count,
    0,
    "no Album became monitored either",
  );
  assert.equal(planCount(STANDARD_EDITION_ID), 1, "one plan is stored for the standard edition");
  assert.equal(planCount(DELUXE_EDITION_ID), 1, "and one for the deluxe edition, though two offers fit it");
});

test("a plan reports the canonical tracks it cannot deliver", () => {
  seedCatalog();
  ingestProviders();

  // Apple's standard release covers 2 of the deluxe Edition's 4 tracks.
  const evaluated = new AcquisitionPlanningService(db).evaluate({
    libraryId: LIBRARY_ID, editionId: DELUXE_EDITION_ID, providerPriority: ["tidal", "apple-music"],
  });
  const partial = evaluated.plans.find((plan) => plan.provider === "apple-music");
  assert.ok(partial, "a partial plan is still a plan");
  assert.equal(evaluated.targetTrackCount, 4, "the denominator is the canonical track count");
  assert.equal(partial.coverage, 2);

  const covered = new Set(partial.tracks.map((track) => track.trackId));
  const missing = (db.prepare(`
    SELECT id, position FROM Tracks WHERE album_edition_id = ? ORDER BY position
  `).all(DELUXE_EDITION_ID) as Array<{ id: number; position: number }>)
    .filter((track) => !covered.has(track.id)).map((track) => track.position);
  assert.deepEqual(missing, [3, 4], "uncovered canonical tracks are named, not dropped");
});

test("the canonical track list is never trimmed to what a provider offers", () => {
  seedCatalog();
  ingestProviders();
  planEverything();
  curate();

  assert.equal(
    (db.prepare("SELECT COUNT(*) AS count FROM Tracks WHERE album_edition_id = ?")
      .get(DELUXE_EDITION_ID) as { count: number }).count,
    4,
    "all four canonical tracks survive planning and curation",
  );
});

// ---------------------------------------------------------------------------
// Curation is the only step that decides what is monitored
// ---------------------------------------------------------------------------

test("curation inserts the library rows, and row existence is the monitored state", () => {
  seedCatalog();
  ingestProviders();
  curate();

  assert.ok(monitoredEditionIds().length > 0, "curation monitored something");
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS count FROM LibraryAlbums WHERE library_id = ?")
      .get(LIBRARY_ID) as { count: number }).count,
    1,
    "the album is monitored because its row exists",
  );
  assert.deepEqual(
    db.prepare("SELECT name FROM pragma_table_info('LibraryEditions') WHERE name = 'monitored'").all(),
    [],
    "there is no second way to say an edition is monitored",
  );
});

test("an edition curation passed over is not persisted in AcquisitionPlans but still surfaces on-demand plans as alternatives", () => {
  seedCatalog();
  ingestProviders();
  curate();

  const monitored = monitoredEditionIds();
  const unmonitored = [STANDARD_EDITION_ID, DELUXE_EDITION_ID]
    .filter((editionId) => !monitored.includes(editionId));
  assert.ok(unmonitored.length > 0, "curation picked a subset, which is the point");
  for (const editionId of unmonitored) {
    assert.equal(planCount(editionId), 0,
      `unselected edition ${editionId} does not bloat AcquisitionPlans`);
  }

  // ...and the Album page still computes and shows them on demand.
  const availability = new LibraryReleaseSelectionService(db).getAvailability(ALBUM_MBID);
  const unmonitoredViews = availability.libraries[0].selections
    .filter((selection) => !selection.monitored);
  assert.ok(unmonitoredViews.length > 0);
  assert.ok(unmonitoredViews.every((selection) => selection.plans.length > 0),
    "availability exposes on-demand plans beneath unmonitored editions");
  assert.ok(unmonitoredViews.every((selection) => selection.plan === null),
    "but none of them is the plan that executes");
});

test("selected-only readers exclude unmonitored editions for free", () => {
  seedCatalog();
  ingestProviders();
  planEverything();

  // Plans exist for both editions, but nothing is monitored.
  assert.ok(planCount(STANDARD_EDITION_ID) > 0 && planCount(DELUXE_EDITION_ID) > 0);
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS count FROM SelectedAcquisitionPlans")
      .get() as { count: number }).count,
    0,
    "no monitored edition means no plan executes",
  );

  new LibraryReleaseSelectionService(db).selectRelease({
    releaseGroupMbid: ALBUM_MBID,
    libraryId: LIBRARY_ID,
    editionId: DELUXE_EDITION_ID,
  });
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS count FROM SelectedAcquisitionPlans")
      .get() as { count: number }).count,
    1,
    "exactly one plan executes once one edition is monitored",
  );
});

// ---------------------------------------------------------------------------
// Standard versus deluxe: the offers a user is actually shown
// ---------------------------------------------------------------------------

test("each canonical edition is offered the plans that target it", () => {
  seedCatalog();
  ingestProviders();
  planEverything();

  const availability = new LibraryReleaseSelectionService(db).getAvailability(ALBUM_MBID);
  const byEdition = new Map(availability.libraries[0].selections
    .map((selection) => [selection.editionId, selection]));

  const standard = byEdition.get(STANDARD_EDITION_ID)!;
  // Apple is exact for the standard product; TIDAL deluxe also fan-outs as a
  // source_superset that covers the standard tracklist (2/2). Both are valid plans.
  assert.deepEqual(
    [...new Set(standard.plans.map((plan) => plan.provider))].sort(),
    ["apple-music", "tidal"],
    "Apple exact + TIDAL deluxe superset both plan the standard edition",
  );
  assert.ok(standard.plans.every((plan) => plan.coverage === 2 && plan.targetTrackCount === 2));

  const deluxe = byEdition.get(DELUXE_EDITION_ID)!;
  assert.ok(deluxe.plans.some((plan) => plan.provider === "tidal" && plan.coverage === 4),
    "TIDAL covers the deluxe edition completely");
  assert.ok(deluxe.plans.every((plan) => plan.targetTrackCount === 4),
    "every deluxe plan is measured against the deluxe edition");
  // The Apple offer that is exact for the standard edition targets the deluxe
  // edition only as a partial alternative. It never monitors the standard one.
  assert.ok(deluxe.plans.some((plan) => plan.provider === "apple-music" && plan.coverage === 2));
  assert.equal(monitoredEditionIds().length, 0, "listing offers monitors nothing");
});

// ---------------------------------------------------------------------------
// Selecting: exclusive by default, additive on request
// ---------------------------------------------------------------------------

test("a normal plan click monitors that edition alone and runs that exact plan", () => {
  seedCatalog();
  ingestProviders();
  planEverything();
  const service = new LibraryReleaseSelectionService(db);

  // Start from the standard edition monitored, to prove replacement.
  service.selectRelease({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: STANDARD_EDITION_ID,
  });
  assert.deepEqual(monitoredEditionIds(), [STANDARD_EDITION_ID]);

  const deluxePlans = service.getAvailability(ALBUM_MBID).libraries[0].selections
    .find((selection) => selection.editionId === DELUXE_EDITION_ID)!.plans;
  const tidal = deluxePlans.find((plan) => plan.provider === "tidal" && plan.coverage === 4)!;

  const after = service.choosePlan({
    releaseGroupMbid: ALBUM_MBID,
    libraryId: LIBRARY_ID,
    editionId: DELUXE_EDITION_ID,
    planKey: tidal.planKey,
  });

  assert.deepEqual(monitoredEditionIds(), [DELUXE_EDITION_ID],
    "use only this: the standard edition is no longer monitored");
  const selection = after.libraries[0].selections
    .find((entry) => entry.editionId === DELUXE_EDITION_ID)!;
  assert.equal(selection.representative, true, "the clicked edition becomes Primary");
  assert.equal(selection.plan?.planKey, tidal.planKey, "the exact clicked plan executes");
  assert.equal(selection.planSelectionMode, "manual");
  assert.equal(
    (db.prepare("SELECT locked FROM LibraryAlbums WHERE library_id = ? AND release_group_id = 1")
      .get(LIBRARY_ID) as { locked: number }).locked,
    1,
    "choosing an edition is a user decision",
  );
});

test("an additive click keeps the current editions and the current Primary", () => {
  seedCatalog();
  ingestProviders();
  planEverything();
  const service = new LibraryReleaseSelectionService(db);

  service.selectRelease({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: DELUXE_EDITION_ID,
  });
  const standardPlan = service.getAvailability(ALBUM_MBID).libraries[0].selections
    .find((selection) => selection.editionId === STANDARD_EDITION_ID)!.plans[0];

  const after = service.choosePlan({
    releaseGroupMbid: ALBUM_MBID,
    libraryId: LIBRARY_ID,
    editionId: STANDARD_EDITION_ID,
    planKey: standardPlan.planKey,
    mode: "additive",
  });

  assert.deepEqual(monitoredEditionIds(), [STANDARD_EDITION_ID, DELUXE_EDITION_ID],
    "both editions stay monitored");
  const byEdition = new Map(after.libraries[0].selections
    .map((selection) => [selection.editionId, selection]));
  assert.equal(byEdition.get(DELUXE_EDITION_ID)!.representative, true,
    "the existing Primary is preserved");
  assert.equal(byEdition.get(STANDARD_EDITION_ID)!.representative, false,
    "the added edition is supplemental");
  assert.equal(byEdition.get(STANDARD_EDITION_ID)!.plan?.planKey, standardPlan.planKey);
});

test("manual album download queues every monitored edition", async () => {
  seedCatalog();
  ingestProviders();
  planEverything();
  const service = new LibraryReleaseSelectionService(db);

  service.selectRelease({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: DELUXE_EDITION_ID,
  });
  service.selectRelease({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: STANDARD_EDITION_ID,
    mode: "additive",
  });

  db.exec(`CREATE TRIGGER reject_second_album_enqueue BEFORE INSERT ON DownloadQueue
    WHEN (SELECT COUNT(*) FROM DownloadQueue) = 1
    BEGIN SELECT RAISE(ABORT, 'second edition enqueue failed'); END`);
  try {
    await assert.rejects(AlbumCommandService.addAlbum(ALBUM_MBID, true, "stereo"), /second edition enqueue failed/);
    assert.deepEqual(db.prepare('SELECT id FROM DownloadQueue').all(), [],
      'a failed multi-edition request must not leave the first edition queued');
  } finally {
    db.exec('DROP TRIGGER reject_second_album_enqueue');
  }
  const result = await AlbumCommandService.addAlbum(ALBUM_MBID, true, "stereo");
  assert.equal(result.success, true);
  assert.equal(result.commandIds?.length, 2,
    "the album-level action covers both monitored editions, not only the Primary");
  assert.deepEqual(
    db.prepare(`
      SELECT plan.edition_id
      FROM DownloadQueue wait
      JOIN SelectedAcquisitionPlans plan ON plan.id = wait.plan_id
      ORDER BY plan.edition_id
    `).all(),
    [{ edition_id: STANDARD_EDITION_ID }, { edition_id: DELUXE_EDITION_ID }],
  );
});

test("Download Missing queues every monitored edition", async () => {
  seedCatalog();
  ingestProviders();
  planEverything();
  const service = new LibraryReleaseSelectionService(db);

  service.selectRelease({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: DELUXE_EDITION_ID,
  });
  service.selectRelease({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: STANDARD_EDITION_ID,
    mode: "additive",
  });

  // Queue rows carry their own library+edition identity and outlive the
  // reseeded plans, so start from an empty queue.
  db.prepare("DELETE FROM DownloadQueue").run();
  const result = await DownloadMissingService.queueMonitoredItems();
  assert.equal(result.albums, 2);
  assert.deepEqual(
    db.prepare(`
      SELECT plan.edition_id
      FROM DownloadQueue wait
      JOIN SelectedAcquisitionPlans plan ON plan.id = wait.plan_id
      ORDER BY plan.edition_id
    `).all(),
    [{ edition_id: STANDARD_EDITION_ID }, { edition_id: DELUXE_EDITION_ID }],
    "scheduled acquisition must not collapse an album to its Primary edition",
  );
});

test("re-running Download Missing after a re-plan keeps one queue row per edition", async () => {
  seedCatalog();
  ingestProviders();
  planEverything();
  const service = new LibraryReleaseSelectionService(db);
  service.selectRelease({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: DELUXE_EDITION_ID,
  });
  service.selectRelease({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: STANDARD_EDITION_ID,
    mode: "additive",
  });
  db.prepare("DELETE FROM DownloadQueue").run();
  await DownloadMissingService.queueMonitoredItems();
  const before = db.prepare(`SELECT id, plan_id FROM DownloadQueue ORDER BY id`).all() as Array<{ id: number; plan_id: number }>;
  assert.equal(before.length, 2);

  // A refresh/curation pass re-plans every edition (new planner version),
  // which replaces each edition's plan row with a new plan id.
  const planning = new AcquisitionPlanningService(db);
  for (const editionId of [STANDARD_EDITION_ID, DELUXE_EDITION_ID]) {
    planning.compute({ libraryId: LIBRARY_ID, editionId, providerPriority: ["tidal", "apple-music"], plannerVersion: 2 });
  }
  const currentPlanIds = (db.prepare(`SELECT id FROM SelectedAcquisitionPlans WHERE library_id = ? ORDER BY id`).all(LIBRARY_ID) as Array<{ id: number }>).map((r) => r.id);
  await DownloadMissingService.queueMonitoredItems();
  await DownloadMissingService.queueMonitoredItems();

  const rows = db.prepare(`
    SELECT wait.id, wait.provider, plan.edition_id
    FROM DownloadQueue wait JOIN AcquisitionPlans plan ON plan.id = wait.plan_id
    ORDER BY plan.edition_id
  `).all() as Array<{ id: number; provider: string; edition_id: number }>;
  assert.equal(rows.length, 2, "a replacement plan must not append a second row for the same edition");
  assert.deepEqual(rows.map((row) => row.id).sort(), before.map((row) => row.id).sort(),
    "the replacement plan takes over the existing row and its queue position");
  assert.deepEqual(
    (db.prepare(`SELECT plan_id FROM DownloadQueue ORDER BY plan_id`).all() as Array<{ plan_id: number }>).map((r) => r.plan_id),
    currentPlanIds,
    "waiting rows follow the current plan",
  );
});

test("switching a plan beneath one of several editions leaves the others alone", () => {
  seedCatalog();
  ingestProviders();
  planEverything();
  const service = new LibraryReleaseSelectionService(db);
  service.selectRelease({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: DELUXE_EDITION_ID,
  });
  service.selectRelease({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: STANDARD_EDITION_ID,
    mode: "additive",
  });

  const deluxePlans = service.getAvailability(ALBUM_MBID).libraries[0].selections
    .find((selection) => selection.editionId === DELUXE_EDITION_ID)!.plans;
  const alternative = deluxePlans.find((plan) => plan.provider === "apple-music")!;

  const after = service.choosePlan({
    releaseGroupMbid: ALBUM_MBID,
    libraryId: LIBRARY_ID,
    editionId: DELUXE_EDITION_ID,
    planKey: alternative.planKey,
    mode: "additive",
  });

  assert.deepEqual(monitoredEditionIds(), [STANDARD_EDITION_ID, DELUXE_EDITION_ID]);
  assert.equal(
    after.libraries[0].selections.find((s) => s.editionId === DELUXE_EDITION_ID)!.plan?.planKey,
    alternative.planKey,
  );
  assert.equal(
    after.libraries[0].selections.find((s) => s.editionId === DELUXE_EDITION_ID)!.representative,
    true,
    "an additive plan switch does not reshuffle the Primary",
  );
});

// ---------------------------------------------------------------------------
// Removing editions
// ---------------------------------------------------------------------------

test("removing one edition keeps the others; removing the Primary promotes deterministically", async () => {
  seedCatalog();
  ingestProviders();
  planEverything();
  const service = new LibraryReleaseSelectionService(db);
  service.selectRelease({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: DELUXE_EDITION_ID,
  });
  service.selectRelease({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: STANDARD_EDITION_ID,
    mode: "additive",
  });

  const afterRemoval = await service.removeEdition({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: DELUXE_EDITION_ID,
  });
  assert.deepEqual(monitoredEditionIds(), [STANDARD_EDITION_ID]);
  assert.equal(
    afterRemoval.availability.libraries[0].selections
      .find((selection) => selection.editionId === STANDARD_EDITION_ID)!.representative,
    true,
    "the remaining edition is promoted rather than left with no Primary",
  );
});

test("an edition that leaves the library takes its waiting download along, and only that one", async () => {
  seedCatalog();
  ingestProviders();
  planEverything();
  db.prepare("DELETE FROM DownloadQueue").run();
  const service = new LibraryReleaseSelectionService(db);
  service.selectRelease({ releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: DELUXE_EDITION_ID });
  service.selectRelease({ releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: STANDARD_EDITION_ID, mode: "additive" });
  await DownloadMissingService.queueMonitoredItems();
  const waiting = () => db.prepare("SELECT edition_id FROM DownloadQueue ORDER BY edition_id").pluck().all();
  assert.deepEqual(waiting(), [STANDARD_EDITION_ID, DELUXE_EDITION_ID]);

  await service.removeEdition({ releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: DELUXE_EDITION_ID });
  assert.deepEqual(waiting(), [STANDARD_EDITION_ID]);
});

test("the most played missing album waits first, and one that just came out goes before all", async () => {
  seedCatalog();
  ingestProviders();
  planEverything();
  const service = new LibraryReleaseSelectionService(db);
  service.selectRelease({ releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: DELUXE_EDITION_ID });
  service.selectRelease({ releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: STANDARD_EDITION_ID, mode: "additive" });
  db.exec(`
    INSERT INTO Albums (id, mbid, artist_metadata_id, artist_mbid, title, primary_type, first_release_date, popularity)
    VALUES (2, 'e1000000-0000-4000-8000-0000000000a2', 1, '${ARTIST_MBID}', 'Other', 'Album', '2010-01-01', 500);
    UPDATE Albums SET first_release_date = '2019-06-14', popularity = 10 WHERE id = 1;
    UPDATE AlbumEditions SET release_group_id = 2, release_group_mbid = 'e1000000-0000-4000-8000-0000000000a2' WHERE id = ${DELUXE_EDITION_ID};
    INSERT INTO LibraryAlbums (library_id, release_group_id, selection_mode, curation_version) VALUES (${LIBRARY_ID}, 2, 'auto', 1);
  `);
  const waiting = () => db.prepare("SELECT edition_id FROM DownloadQueue ORDER BY queue_order").pluck().all();

  db.prepare("DELETE FROM DownloadQueue").run();
  await DownloadMissingService.queueMonitoredItems();
  assert.deepEqual(waiting(), [DELUXE_EDITION_ID, STANDARD_EDITION_ID]);

  db.prepare("DELETE FROM DownloadQueue WHERE edition_id = ?").run(STANDARD_EDITION_ID);
  db.prepare("UPDATE Albums SET first_release_date = date('now', '-3 days') WHERE id = 1").run();
  await DownloadMissingService.queueMonitoredItems();
  assert.deepEqual(waiting(), [STANDARD_EDITION_ID, DELUXE_EDITION_ID]);
});

test("removing the last edition unmonitors the album but keeps its plans and files", async () => {
  seedCatalog();
  ingestProviders();
  planEverything();
  const service = new LibraryReleaseSelectionService(db);
  service.selectRelease({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: DELUXE_EDITION_ID,
  });

  await service.removeEdition({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: DELUXE_EDITION_ID,
  });

  assert.deepEqual(monitoredEditionIds(), []);
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS count FROM LibraryAlbums WHERE library_id = ?")
      .get(LIBRARY_ID) as { count: number }).count,
    0,
    "no monitored edition means the album is no longer monitored here",
  );
  assert.ok(planCount(DELUXE_EDITION_ID) > 0,
    "candidate plans survive unmonitoring, so the album can be offered again");
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS count FROM Tracks").get() as { count: number }).count,
    6,
    "canonical metadata survives unmonitoring",
  );
});

// ---------------------------------------------------------------------------
// Lock
// ---------------------------------------------------------------------------

function albumLocked(): boolean {
  return Boolean((db.prepare(`
    SELECT locked FROM LibraryAlbums WHERE library_id = ? AND release_group_id = 1
  `).get(LIBRARY_ID) as { locked: number } | undefined)?.locked);
}

async function lockAlbum(locked: boolean): Promise<void> {
  await AlbumCommandService.updateAlbum(
    ALBUM_MBID, undefined, locked, { kind: "library", libraryId: LIBRARY_ID },
  );
}

function deluxeSelection(
  service: InstanceType<typeof LibraryReleaseSelectionService>,
) {
  return service.getAvailability(ALBUM_MBID).libraries[0].selections
    .find((selection) => selection.editionId === DELUXE_EDITION_ID)!;
}

/**
 * A lock is aimed at automation, not at the person who pressed it. Every method
 * on LibraryReleaseSelectionService is a user action, so all of them work while
 * locked — and none of them clears the lock.
 */
test("a locked album still answers to its owner, and stays locked", async () => {
  seedCatalog();
  ingestProviders();
  planEverything();
  const service = new LibraryReleaseSelectionService(db);
  service.selectRelease({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: DELUXE_EDITION_ID,
  });
  await lockAlbum(true);

  const standardPlanKey = service.getAvailability(ALBUM_MBID).libraries[0].selections
    .find((selection) => selection.editionId === STANDARD_EDITION_ID)!.plans[0].planKey;

  // Add an Edition alongside the locked one.
  service.choosePlan({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: STANDARD_EDITION_ID,
    planKey: standardPlanKey, mode: "additive",
  });
  assert.deepEqual(monitoredEditionIds(), [STANDARD_EDITION_ID, DELUXE_EDITION_ID]);
  assert.equal(albumLocked(), true, "an additive selection preserves the lock");

  // Promote the added Edition.
  service.makeRepresentative({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: STANDARD_EDITION_ID,
  });
  assert.equal(albumLocked(), true, "promoting preserves the lock");

  // Remove one of them.
  await service.removeEdition({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: DELUXE_EDITION_ID,
  });
  assert.deepEqual(monitoredEditionIds(), [STANDARD_EDITION_ID]);
  assert.equal(albumLocked(), true, "removing an Edition preserves the lock");

  // Replace the Edition outright.
  service.selectRelease({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: DELUXE_EDITION_ID,
  });
  assert.deepEqual(monitoredEditionIds(), [DELUXE_EDITION_ID],
    "an exclusive selection replaces the set even while locked");
  assert.equal(albumLocked(), true, "replacing the Edition preserves the lock");
});

test("unmonitoring a locked album takes the lock with the row", async () => {
  seedCatalog();
  ingestProviders();
  planEverything();
  const service = new LibraryReleaseSelectionService(db);
  service.selectRelease({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: DELUXE_EDITION_ID,
  });
  await lockAlbum(true);

  await service.removeEdition({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: DELUXE_EDITION_ID,
  });

  // The lock lives on the LibraryAlbums row. Losing the last monitored Edition
  // removes that row, so there is no orphaned lock protecting nothing.
  assert.deepEqual(monitoredEditionIds(), []);
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS n FROM LibraryAlbums WHERE library_id = ?")
      .get(LIBRARY_ID) as { n: number }).n,
    0,
  );
  assert.equal(albumLocked(), false);
});

test("a user may choose another plan while locked, and the lock survives", async () => {
  seedCatalog();
  ingestProviders();
  planEverything();
  const service = new LibraryReleaseSelectionService(db);
  service.selectRelease({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: DELUXE_EDITION_ID,
  });
  await lockAlbum(true);

  const alternatives = deluxeSelection(service).plans.filter((plan) => !plan.chosen);
  assert.ok(alternatives.length > 0, "the scenario needs a second plan to switch to");

  service.choosePlan({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: DELUXE_EDITION_ID,
    planKey: alternatives[0].planKey,
  });

  assert.equal(deluxeSelection(service).plan?.planKey, alternatives[0].planKey);
  assert.equal(albumLocked(), true);
});

test("automated planning may not replace a locked album's selected plan", async () => {
  seedCatalog();
  ingestProviders();
  planEverything();
  const service = new LibraryReleaseSelectionService(db);
  service.selectRelease({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: DELUXE_EDITION_ID,
  });
  const alternatives = deluxeSelection(service).plans.filter((plan) => !plan.chosen);
  assert.ok(alternatives.length > 0, "the scenario needs a second plan to pin");
  service.choosePlan({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: DELUXE_EDITION_ID,
    planKey: alternatives[0].planKey,
  });
  await lockAlbum(true);
  const pinned = deluxeSelection(service).plan!.planKey;

  planEverything();

  assert.equal(deluxeSelection(service).plan?.planKey, pinned,
    "replanning re-ranks the alternatives but does not reclaim the choice");
});

test("a locked plan the provider withdrew stays selected, marked unavailable", async () => {
  seedCatalog();
  ingestProviders();
  planEverything();
  const service = new LibraryReleaseSelectionService(db);
  service.selectRelease({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: DELUXE_EDITION_ID,
  });
  const tidalPlan = deluxeSelection(service).plans.find((plan) => plan.provider === "tidal")!;
  service.choosePlan({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: DELUXE_EDITION_ID,
    planKey: tidalPlan.planKey,
  });
  await lockAlbum(true);

  // TIDAL stops offering the deluxe edition entirely.
  db.prepare(`
    UPDATE ProviderEditionMatches SET match_state = 'rejected'
    WHERE provider_edition_item_id IN (
      SELECT id FROM ProviderItems WHERE provider = 'tidal' AND entity_type = 'release'
    )
  `).run();
  planEverything();

  const selected = deluxeSelection(service).plan;
  assert.equal(selected?.planKey, tidalPlan.planKey,
    "the locked choice is not silently swapped for whatever is left");
  assert.equal(selected?.state, "unavailable",
    "it says it cannot be delivered rather than pretending it can");
});

test("curation may not drop a locked album's editions", async () => {
  seedCatalog();
  ingestProviders();
  planEverything();
  new LibraryReleaseSelectionService(db).selectRelease({
    releaseGroupMbid: ALBUM_MBID, libraryId: LIBRARY_ID, editionId: STANDARD_EDITION_ID,
  });
  await AlbumCommandService.updateAlbum(ALBUM_MBID, true, true, { kind: "library", libraryId: LIBRARY_ID });

  curate();

  assert.ok(monitoredEditionIds().includes(STANDARD_EDITION_ID),
    "the locked choice survives a curation cycle");
});

// ---------------------------------------------------------------------------
// Provider availability policy
// ---------------------------------------------------------------------------

test("require_provider_availability decides eligibility without inventing a plan", async () => {
  // Settings → Filters owns this toggle (not MetadataProfiles columns).
  const { readConfig, writeConfig } = await import("../config/config.js");
  const setRequireAvailability = (required: boolean) => {
    const full = readConfig();
    full.filtering.require_provider_availability = required;
    writeConfig(full);
  };

  setRequireAvailability(true);
  seedCatalog({ requireProviderAvailability: true });
  curate();
  assert.equal(monitoredEditionIds().length, 1, "without a service, following an artist still means wanting the albums");

  // A service was looked up and has only two of the four deluxe tracks: the
  // edition it cannot complete is no longer wanted by itself.
  ingestProviderEdition({
    provider: "tidal", providerId: "tidal-half", canonicalReleaseId: DELUXE_EDITION_ID,
    quality: "lossless", recordings: STANDARD_TRACKS,
  });
  db.prepare("UPDATE ProviderItems SET availability = 'unavailable'").run();
  curate();
  assert.deepEqual(monitoredEditionIds(), [],
    "no viable plan means no automatic monitoring");

  // With it disabled, the same catalogue is monitored and simply has no plan.
  setRequireAvailability(false);
  seedCatalog({ requireProviderAvailability: false });
  curate();
  const monitored = monitoredEditionIds();
  assert.ok(monitored.length > 0, "availability is optional, so an edition is still monitored");
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS count FROM AcquisitionPlans").get() as { count: number }).count,
    0,
    "and no plan was fabricated to justify it",
  );
  const availability = new LibraryReleaseSelectionService(db).getAvailability(ALBUM_MBID);
  assert.ok(availability.libraries[0].selections
    .some((selection) => selection.monitored && selection.plan === null),
    "the UI can say: monitored, no provider offer currently available");
});
