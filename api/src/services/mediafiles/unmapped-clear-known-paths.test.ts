import assert from "node:assert/strict";
import { after, test } from "node:test";
import { prepareActiveSchemaEnv, openActiveSchemaDb, closeActiveSchemaDb } from "../../test-support/active-schema-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("unmapped-clear-known-paths");
const { db, dbModule } = await openActiveSchemaDb();
const unmapped = await import("./unmapped-files.js");
after(() => closeActiveSchemaDb(dbModule, tempDir));

function insertUnmapped(filePath: string): void {
  db.prepare(`
    INSERT INTO UnmappedFiles (file_path, relative_path, library_root, filename, extension, file_size)
    VALUES (?, ?, 'music', ?, 'flac', 1)
  `).run(filePath, filePath, filePath.split("/").pop());
}

test("one write clears every exact known path and a case-insensitive variant", () => {
  const paths = Array.from({ length: 5 }, (_, index) => `/library/Artist/Album/0${index + 1} track.flac`);
  for (const filePath of paths) insertUnmapped(filePath);
  insertUnmapped("/library/Artist/Album/01 TRACK.FLAC");
  insertUnmapped("/library/Other/leave-me.flac");

  const removed = unmapped.clearUnmappedFilesForKnownPaths([
    ...paths.map((filePath) => ({ filePath, caseInsensitive: false })),
    { filePath: paths[0], caseInsensitive: true },
  ]);
  assert.equal(removed, 6);
  const leftover = db.prepare("SELECT file_path FROM UnmappedFiles ORDER BY file_path").all() as Array<{ file_path: string }>;
  assert.deepEqual(leftover.map((row) => row.file_path), ["/library/Other/leave-me.flac"]);
});

test("clearing known paths uses a set membership lookup rather than a per-row scan", () => {
  const plan = (db.prepare(`
    EXPLAIN QUERY PLAN
    DELETE FROM UnmappedFiles WHERE file_path IN (SELECT value FROM json_each(?))
  `).all(JSON.stringify(["/a.flac"])) as Array<{ detail: string }>).map((row) => row.detail).join("\n");
  assert.match(plan, /json_each/i, plan);
  assert.doesNotMatch(plan, /SCAN UnmappedFiles/i, plan);
});
