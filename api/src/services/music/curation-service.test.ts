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
const { LibraryCurationRepository } = await import("./library-curation-repository.js");
const {
  isSqliteWriteMutexHeld,
  sqliteWriteMutexDiagnostics,
} = await import("../../database/sqlite-write-mutex.js");

const ARTIST_MBID = "bastille-curation-locks";
const EDITIONS = [201, 202, 203];

function seedAndResolveScope(): { libraryId: number; libraryArtistId: number } {
  seedArtistWithTidalEditions(db, ARTIST_MBID, EDITIONS);
  seedLibraryArtistMonitoring(db, ARTIST_MBID);
  const row = db.prepare(`
    SELECT library_artist.library_id AS libraryId, library_artist.id AS libraryArtistId
    FROM LibraryArtists library_artist
    JOIN Libraries library ON library.id = library_artist.library_id
    JOIN ArtistMetadata artist ON artist.id = library_artist.artist_metadata_id
    WHERE library.name = 'Stereo' AND artist.mbid = ?
  `).get(ARTIST_MBID) as { libraryId: number; libraryArtistId: number };
  return row;
}

function totalChanges(): number {
  return db.prepare("SELECT total_changes()").pluck().get() as number;
}

test("curateLibraryArtists never invokes decideCuration inside curation:audio-library across retries", async () => {
  const { libraryId, libraryArtistId } = seedAndResolveScope();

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

test("curateLibraryArtists never invokes decideCuration inside curation:audio-library when retries exhaust", async () => {
  const row = db.prepare(`
    SELECT library_artist.library_id AS libraryId, library_artist.id AS libraryArtistId
    FROM LibraryArtists library_artist
    JOIN Libraries library ON library.id = library_artist.library_id
    JOIN ArtistMetadata artist ON artist.id = library_artist.artist_metadata_id
    WHERE library.name = 'Stereo' AND artist.mbid = ?
  `).get(ARTIST_MBID) as { libraryId: number; libraryArtistId: number };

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
  const row = db.prepare(`
    SELECT library_artist.library_id AS libraryId, library_artist.id AS libraryArtistId
    FROM LibraryArtists library_artist
    JOIN Libraries library ON library.id = library_artist.library_id
    JOIN ArtistMetadata artist ON artist.id = library_artist.artist_metadata_id
    WHERE library.name = 'Stereo' AND artist.mbid = ?
  `).get(ARTIST_MBID) as { libraryId: number; libraryArtistId: number };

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
