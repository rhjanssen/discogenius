import assert from "node:assert/strict";
import { after, test } from "node:test";
import {
  closeActiveSchemaDb,
  openActiveSchemaDb,
  prepareActiveSchemaEnv,
  seedLibraryArtistMonitoring,
} from "../../test-support/active-schema-fixture.js";
import { seedArtistWithTidalEditions } from "../../test-support/tidal-editions-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("curation-service-locks");
const { db, dbModule } = await openActiveSchemaDb();
after(() => closeActiveSchemaDb(dbModule, tempDir));

const { CurationService } = await import("./curation-service.js");
const { LibraryCurationService } = await import("./library-curation-service.js");
const { AcquisitionPlanningService } = await import("./acquisition-planning-service.js");
const { LibraryCurationRepository } = await import("./library-curation-repository.js");
const {
  isSqliteWriteMutexHeld,
  sqliteWriteMutexDiagnostics,
} = await import("../../database/sqlite-write-mutex.js");

const ARTIST_MBID = "bastille-curation-locks";
const EDITIONS = [201, 202, 203];

function stereoScope(): { libraryId: number; libraryArtistId: number } {
  return db.prepare(`
    SELECT library_artist.library_id AS libraryId, library_artist.id AS libraryArtistId
    FROM LibraryArtists library_artist
    JOIN Libraries library ON library.id = library_artist.library_id
    JOIN ArtistMetadata artist ON artist.id = library_artist.artist_metadata_id
    WHERE library.name = 'Stereo' AND artist.mbid = ?
  `).get(ARTIST_MBID) as { libraryId: number; libraryArtistId: number };
}

function totalChanges(): number {
  return db.prepare("SELECT total_changes()").pluck().get() as number;
}

seedArtistWithTidalEditions(db, ARTIST_MBID, EDITIONS);
seedLibraryArtistMonitoring(db, ARTIST_MBID);

test("curateLibraryArtists never invokes decideCuration inside curation:audio-library across retries", async () => {
  const { libraryId, libraryArtistId } = stereoScope();

  const origDecide = LibraryCurationService.prototype.decideCuration;
  const origIsCurrent = LibraryCurationService.prototype.isCurrent;
  const decideObservations: Array<{ held: boolean; label: string | null }> = [];
  let isCurrentCalls = 0;

  LibraryCurationService.prototype.decideCuration = function (input) {
    decideObservations.push({
      held: isSqliteWriteMutexHeld(),
      label: sqliteWriteMutexDiagnostics().heldByLabel,
    });
    return origDecide.call(this, input);
  };
  LibraryCurationService.prototype.isCurrent = function (pass) {
    isCurrentCalls += 1;
    // Force attempts 1..3 to see a stale snapshot; attempt 4 succeeds.
    if (isCurrentCalls <= 3) return false;
    return origIsCurrent.call(this, pass);
  };

  try {
    await CurationService.curateLibraryArtists(libraryId, [libraryArtistId]);
  } finally {
    LibraryCurationService.prototype.decideCuration = origDecide;
    LibraryCurationService.prototype.isCurrent = origIsCurrent;
  }

  assert.ok(decideObservations.length >= 4, `expected at least 4 decideCuration attempts, got ${decideObservations.length}`);
  assert.deepEqual(
    decideObservations.filter((obs) => obs.held),
    [],
    "decideCuration must never run while holding the SQLite write mutex",
  );
  const monitoredCount = db.prepare(`
    SELECT COUNT(*) FROM LibraryEditions WHERE library_id = ?
  `).pluck().get(libraryId) as number;
  assert.ok(monitoredCount > 0, "curation still persisted once snapshot stabilized");
});

test("curating works out the plans of the chosen editions while others can write", async () => {
  const { libraryId, libraryArtistId } = stereoScope();
  db.prepare("UPDATE LibraryEditions SET preferred_plan_key = NULL WHERE library_id = ?").run(libraryId);
  db.prepare("DELETE FROM AcquisitionPlans WHERE library_id = ?").run(libraryId);
  const originalPrepare = AcquisitionPlanningService.prototype.preparePlan;
  const heldWhilePlanning: boolean[] = [];
  AcquisitionPlanningService.prototype.preparePlan = function (input) {
    heldWhilePlanning.push(isSqliteWriteMutexHeld());
    return originalPrepare.call(this, input);
  };
  try {
    await CurationService.curateLibraryArtists(libraryId, [libraryArtistId]);
  } finally {
    AcquisitionPlanningService.prototype.preparePlan = originalPrepare;
  }

  assert.ok(heldWhilePlanning.length > 0);
  assert.ok(heldWhilePlanning.every((held) => !held), "reading a plan's sources must not keep the writer");
  const editionsWithoutPlan = db.prepare(`
    SELECT COUNT(*) FROM LibraryEditions monitored
    WHERE monitored.library_id = ? AND NOT EXISTS (
      SELECT 1 FROM AcquisitionPlans plan
      WHERE plan.library_id = monitored.library_id AND plan.edition_id = monitored.edition_id
    )
  `).pluck().get(libraryId);
  assert.equal(editionsWithoutPlan, 0);
});

test("curateLibraryArtists never invokes decideCuration inside curation:audio-library when retries exhaust", async () => {
  const row = stereoScope();

  const origDecide = LibraryCurationService.prototype.decideCuration;
  const origIsCurrent = LibraryCurationService.prototype.isCurrent;
  const decideObservations: Array<{ held: boolean; label: string | null }> = [];

  LibraryCurationService.prototype.decideCuration = function (input) {
    decideObservations.push({
      held: isSqliteWriteMutexHeld(),
      label: sqliteWriteMutexDiagnostics().heldByLabel,
    });
    return origDecide.call(this, input);
  };
  LibraryCurationService.prototype.isCurrent = function () {
    return false;
  };

  try {
    await assert.rejects(CurationService.curateLibraryArtists(row.libraryId, [row.libraryArtistId]), /kept changing/);
  } finally {
    LibraryCurationService.prototype.decideCuration = origDecide;
    LibraryCurationService.prototype.isCurrent = origIsCurrent;
  }

  assert.ok(decideObservations.length >= 3, "retried multiple times outside the gate");
  assert.deepEqual(
    decideObservations.filter((obs) => obs.held),
    [],
    "exhausting retries must never fall back to deciding inside curation:audio-library",
  );
});

test("replaceAutomaticCuration and applyCuration perform 0 writes when monitored state is unchanged", async () => {
  const row = stereoScope();

  const curation = new LibraryCurationService(db);
  const repository = new LibraryCurationRepository(db);
  const pass = curation.decideCuration({
    libraryId: row.libraryId,
    curationVersion: 1,
    providerPriority: ["tidal"],
    scope: { libraryArtistIds: [row.libraryArtistId] },
  });
  assert.ok(pass);
  curation.applyCuration(pass);

  // Re-running with identical state must execute zero writes.
  const passAgain = curation.decideCuration({
    libraryId: row.libraryId,
    curationVersion: 1,
    providerPriority: ["tidal"],
    scope: { libraryArtistIds: [row.libraryArtistId] },
  });
  assert.ok(passAgain);

  const beforeRepo = totalChanges();
  db.pragma("query_only = ON");
  try {
    repository.replaceAutomaticCuration(passAgain);
    assert.equal(totalChanges() - beforeRepo, 0, "replaceAutomaticCuration should skip writes when unchanged");

    const beforeApply = totalChanges();
    curation.applyCuration(passAgain);
    assert.equal(totalChanges() - beforeApply, 0, "applyCuration should skip writes when unchanged");
  } finally {
    db.pragma("query_only = OFF");
  }
});

test("curation asks Deezer once what it really has, and then takes a compressed album from a lower ranked service", async () => {
  const { streamingProviderManager } = await import("../providers/index.js");
  const { ProviderCatalogRepository } = await import("../providers/provider-catalog-repository.js");
  const { providerAudioVariants } = await import("./refresh-album-service.js");
  const { updateConfig } = await import("../config/config.js");
  updateConfig("streaming", { provider_priority: ["deezer", "tidal"] });
  const catalog = new ProviderCatalogRepository(db);

  // Every edition is on TIDAL (the seeded rows) and on Deezer, whose catalogue assumes FLAC.
  for (const editionId of EDITIONS) {
    const item = db.prepare(`
      INSERT INTO ProviderItems (provider, entity_type, provider_id, availability)
      VALUES ('deezer', ?, ?, 'available') RETURNING id
    `).pluck();
    const album = item.get("release", `album-${editionId}`) as number;
    const track = item.get("track", `song-${editionId}`) as number;
    const member = db.prepare(`
      INSERT INTO ProviderEditionMembers (provider_edition_item_id, member_item_id, medium_position, position)
      VALUES (?, ?, 1, 1) RETURNING id
    `).pluck().get(album, track) as number;
    const match = db.prepare(`
      INSERT INTO ProviderEditionMatches (
        provider_edition_item_id, edition_id, relation, match_state, decision_source, confidence,
        method, matcher_version, matched_track_count, source_track_count, target_track_count,
        source_coverage, target_coverage
      ) VALUES (?, ?, 'exact', 'accepted', 'automatic', 1, 'fixture', 1, 1, 1, 1, 1, 1) RETURNING id
    `).pluck().get(album, editionId) as number;
    db.prepare(`
      INSERT INTO ProviderTrackMatches (
        provider_track_item_id, provider_edition_member_id, provider_edition_match_id, track_id,
        recording_id, match_state, decision_source, confidence, method, matcher_version
      ) SELECT ?, ?, ?, track_id, recording_id, match_state, decision_source, confidence, method, matcher_version
        FROM ProviderTrackMatches WHERE track_id = ?
    `).run(track, member, match, editionId);
    catalog.replaceAudioVariants(track, providerAudioVariants("deezer", ["FLAC", "MP3_320"]), { provider: "deezer" });
  }

  const deezer = streamingProviderManager.getStreamingProvider("deezer");
  const original = { ask: deezer.getAlbumTrackQualities, signedIn: deezer.isAuthenticated };
  const asked: string[] = [];
  let away = true;
  deezer.isAuthenticated = () => true;
  deezer.getAlbumTrackQualities = async (id) => {
    if (away) return null;
    asked.push(String(id));
    return new Map(id === "album-201" ? [["song-201", "MP3_128"]] : id === "album-202" ? [["song-202", "FLAC"]] : []);
  };
  const chosen = () => Object.fromEntries(db.prepare(`
    SELECT edition_id, provider FROM SelectedAcquisitionPlans ORDER BY edition_id
  `).raw().all() as Array<[number, string]>);
  try {
    await CurationService.processAll(ARTIST_MBID);
    assert.deepEqual(chosen(), { 201: "deezer", 202: "deezer", 203: "deezer" }, "while Deezer is away its catalogue counts");

    away = false;
    await CurationService.processAll(ARTIST_MBID);
    assert.deepEqual(chosen(), { 201: "tidal", 202: "deezer", 203: "deezer" });
    assert.deepEqual(asked.sort(), ["album-201", "album-202", "album-203"]);

    updateConfig("streaming", { provider_priority: ["tidal", "deezer"] });
    await CurationService.processAll(ARTIST_MBID);
    assert.deepEqual(
      chosen(), { 201: "tidal", 202: "tidal", 203: "tidal" },
      "an offer that was stored with more detail does not win from an equal one of a preferred service",
    );

    await CurationService.processAll(ARTIST_MBID);
    assert.equal(asked.length, 3, "an answered album is not asked again");
  } finally {
    deezer.getAlbumTrackQualities = original.ask;
    deezer.isAuthenticated = original.signedIn;
  }
});
