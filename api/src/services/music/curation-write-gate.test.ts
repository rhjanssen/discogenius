import assert from "node:assert/strict";
import { after, test } from "node:test";
import {
  closeActiveSchemaDb,
  openActiveSchemaDb,
  prepareActiveSchemaEnv,
  seedLibraryArtistMonitoring,
} from "../../test-support/active-schema-fixture.js";
import { seedArtistWithTidalEditions } from "../../test-support/tidal-editions-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("curation-write-gate");
const { db, dbModule } = await openActiveSchemaDb();
after(() => closeActiveSchemaDb(dbModule, tempDir));
const { CurationService } = await import("./curation-service.js");
const { LibraryCurationService } = await import("./library-curation-service.js");
const { resolveScopedLibraryIds, unmonitorAlbumInLibraries } = await import("./library-album-monitoring.js");
const { isSqliteWriteMutexHeld, withSqliteWriteMutexAsync } = await import("../../database/sqlite-write-mutex.js");

const ARTIST_MBID = "bastille-gate";
const EDITIONS = [101, 102, 103, 104];

function monitoredEditionCount(): number {
  return (db.prepare(`
    SELECT COUNT(*) AS count FROM LibraryEditions WHERE edition_id IN (${EDITIONS.join(",")})
  `).get() as { count: number }).count;
}

test("an artist is curated without the writer until there is something to store", async () => {
  seedArtistWithTidalEditions(db, ARTIST_MBID, EDITIONS);
  seedLibraryArtistMonitoring(db, ARTIST_MBID);
  const decide = LibraryCurationService.prototype.decideCuration;
  const decided = new Promise<void>((resolve) => {
    LibraryCurationService.prototype.decideCuration = function (input) {
      const pass = decide.call(this, input);
      resolve();
      return pass;
    };
  });
  // Lets go only once the decision is made, which must not need the writer.
  const otherWriter = withSqliteWriteMutexAsync(async () => {
    await decided;
    assert.equal(monitoredEditionCount(), 0);
  }, "test:other-writer");
  const curating = CurationService.processAll(ARTIST_MBID);
  await otherWriter;
  LibraryCurationService.prototype.decideCuration = decide;
  await curating;
  assert.ok(monitoredEditionCount() > 0, "curation still selected the artist's editions");
});

const monitored = () => db.prepare(`
  SELECT library_id, id, edition_id, preferred_plan_key FROM LibraryEditions ORDER BY library_id, edition_id
`).all() as Array<{ library_id: number; id: number; edition_id: number; preferred_plan_key: string | null }>;

test("curating again without news keeps every monitored edition and its chosen plan", async () => {
  const before = monitored();
  assert.ok(before.length > 0 && before.every((row) => row.preferred_plan_key));
  await CurationService.processAll(ARTIST_MBID);
  assert.deepEqual(monitored(), before);
});

test("an album the user removes while its artist is curated stays removed, and deciding again needs no writer", async () => {
  const albumId = monitored()[0].edition_id - 100;
  const userWrite = withSqliteWriteMutexAsync(async () => {
    // Long enough for the decision to be made and wait for the writer.
    await new Promise((resolve) => setTimeout(resolve, 100));
    unmonitorAlbumInLibraries(db, albumId, resolveScopedLibraryIds(db, { kind: "all-audio-libraries" }), { actor: "user" });
  }, "test:user-unmonitor");
  let userDone = false;
  void userWrite.then(() => { userDone = true; });
  const decidedWithWriter: boolean[] = [];
  const decide = LibraryCurationService.prototype.decideCuration;
  LibraryCurationService.prototype.decideCuration = function (input) {
    if (userDone) decidedWithWriter.push(isSqliteWriteMutexHeld());
    return decide.call(this, input);
  };
  const curating = CurationService.processAll(ARTIST_MBID);
  await Promise.all([userWrite, curating]);
  LibraryCurationService.prototype.decideCuration = decide;
  assert.ok(decidedWithWriter.length > 0 && !decidedWithWriter.includes(true));

  assert.ok(monitored().length > 0);
  assert.ok(!monitored().some((row) => row.edition_id === albumId + 100));
});
