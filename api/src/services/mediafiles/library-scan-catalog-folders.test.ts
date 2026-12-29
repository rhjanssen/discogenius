import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-catalog-folders-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

const dbModule = await import("../../database.js");
dbModule.initDatabase();
const { db } = dbModule;
const { registerUnmappedMedia } = await import("./library-scan-root-review.js");
const { resolveCatalogArtistFromFolderName } = await import("./library-scan.js");
const { isArtistLibraryMonitored } = await import("../music/managed-artists.js");

function resetRows() {
  db.prepare("DELETE FROM UnmappedFiles").run();
  db.prepare("DELETE FROM TrackFiles").run();
  db.prepare("DELETE FROM LibraryArtists").run();
  db.prepare("DELETE FROM ArtistMetadata").run();
}

beforeEach(resetRows);
afterEach(resetRows);

test("resolveCatalogArtistFromFolderName matches a catalog artist by naming MBID without LibraryArtists", () => {
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run("301b45a4-b8b9-410e-8344-4b4eaf96691a", "Marshmello");

  const match = resolveCatalogArtistFromFolderName(
    "Marshmello {mbid-301b45a4-b8b9-410e-8344-4b4eaf96691a}",
  );
  assert.ok(match);
  assert.equal(match?.mbid, "301b45a4-b8b9-410e-8344-4b4eaf96691a");
  assert.equal(match?.name, "Marshmello");
  assert.equal(isArtistLibraryMonitored(String(match?.id)), false);
});

test("resolveCatalogArtistFromFolderName returns null for an unknown folder", () => {
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run("301b45a4-b8b9-410e-8344-4b4eaf96691a", "Marshmello");
  assert.equal(resolveCatalogArtistFromFolderName("Some Random Folder"), null);
});

test("plain artist folders resolve only a unique catalogue name", () => {
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('plain-one', 'Bastille')").run();
  assert.equal(resolveCatalogArtistFromFolderName("bastille")?.mbid, "plain-one");
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('plain-two', 'Bastille')").run();
  assert.equal(resolveCatalogArtistFromFolderName("Bastille"), null);
});

test("child album folders pick the artist who owns them", () => {
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('band', 'Bastille')").run();
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('person', 'Bastille')").run();
  const band = (db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = 'band'").get() as { id: number }).id;
  db.prepare(`INSERT INTO Albums (mbid, artist_mbid, artist_metadata_id, title, primary_type)
    VALUES ('oph', 'band', ?, 'Other People''s Heartache', 'Album')`).run(band);
  db.prepare(`INSERT INTO Albums (mbid, artist_mbid, artist_metadata_id, title, primary_type)
    VALUES ('oph2', 'band', ?, 'Other People''s Heartache, Pt. 2', 'Album')`).run(band);

  assert.equal(resolveCatalogArtistFromFolderName("Bastille"), null);
  const match = resolveCatalogArtistFromFolderName("Bastille", [
    "Other People’s Heartache (2012)",
    "Other People’s Heartache, Pt. 2 (2012)",
  ]);
  assert.equal(match?.mbid, "band");
});

test("child albums owned by more than one same-named artist stay unresolved", () => {
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('band', 'Bastille')").run();
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('person', 'Bastille')").run();
  const band = (db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = 'band'").get() as { id: number }).id;
  const person = (db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = 'person'").get() as { id: number }).id;
  db.prepare(`INSERT INTO Albums (mbid, artist_mbid, artist_metadata_id, title, primary_type)
    VALUES ('oph-band', 'band', ?, 'Other People''s Heartache', 'Album')`).run(band);
  db.prepare(`INSERT INTO Albums (mbid, artist_mbid, artist_metadata_id, title, primary_type)
    VALUES ('oph-person', 'person', ?, 'Other People''s Heartache', 'Album')`).run(person);
  assert.equal(resolveCatalogArtistFromFolderName("Bastille", ["Other People's Heartache (2012)"]), null);
});

test("an unknown explicit folder MBID cannot fall back to its artist name", () => {
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('plain-one', 'Bastille')").run();
  assert.equal(resolveCatalogArtistFromFolderName("Bastille {mbid-301b45a4-b8b9-410e-8344-4b4eaf96691a}"), null);
});

test("root review persistence skips files already imported as TrackFiles", async () => {
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run("artist-mbid", "Bastille");
  const artistId = (db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = ?")
    .get("artist-mbid") as { id: number }).id;
  const importedPath = path.join(tempDir, "01 - Pompeii.flac");
  fs.writeFileSync(importedPath, "flac");
  const reviewPath = path.join(tempDir, "02 - Things We Lost.flac");
  fs.writeFileSync(reviewPath, "flac");

  db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, library_slot, file_path, relative_path, library_root,
      filename, extension, file_type
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    artistId,
    "stereo",
    importedPath,
    "01 - Pompeii.flac",
    tempDir,
    "01 - Pompeii.flac",
    "flac",
    "track",
  );

  const register = (file: string) => registerUnmappedMedia({ path: file, rootPath: tempDir, libraryRoot: "music" });
  assert.equal(await register(importedPath), false);
  assert.equal(await register(reviewPath), true);

  const rows = db.prepare("SELECT file_path FROM UnmappedFiles ORDER BY file_path").all() as Array<{
    file_path: string;
  }>;
  assert.deepEqual(rows.map((row) => row.file_path), [reviewPath]);
});

test("root review refresh preserves the user's ignore decision", async () => {
  const file = path.join(tempDir, "ignored.wav");
  fs.writeFileSync(file, "unreadable media remains reviewable");
  db.prepare(`INSERT INTO UnmappedFiles (file_path,relative_path,library_root,filename,extension,file_size,ignored)
    VALUES (?, 'ignored.wav', 'music', 'ignored.wav', 'wav', 1, 1)`).run(file);
  const added = await registerUnmappedMedia({ path: file, rootPath: tempDir, libraryRoot: "music" });
  assert.equal(added, false, "refreshing an ignored review row is not an addition");
  assert.equal((db.prepare("SELECT ignored FROM UnmappedFiles WHERE file_path=?").get(file) as { ignored: number }).ignored, 1);
});

test("root review waits for a competing importer and rechecks ownership before inserting", async () => {
  const file = path.join(tempDir, "imported-during-review.flac");
  fs.writeFileSync(file, "native probe may fail but ownership still wins");
  db.prepare("INSERT INTO ArtistMetadata (mbid,name) VALUES ('review-race', 'Bastille')").run();
  const artist = (db.prepare("SELECT id FROM ArtistMetadata WHERE mbid='review-race'").get() as { id: number }).id;
  let acquired!: () => void;
  const ready = new Promise<void>(resolve => { acquired = resolve; });
  let timerFired = false;
  const importer = dbModule.withSqliteWriteGateAsyncForTests(() => new Promise<void>(resolve => {
    acquired();
    setTimeout(() => {
      db.prepare(`INSERT INTO TrackFiles (artist_metadata_id,library_slot,file_path,relative_path,library_root,filename,extension,file_type)
        VALUES (?, 'stereo', ?, 'imported-during-review.flac', ?, 'imported-during-review.flac', 'flac', 'track')`).run(artist, file, tempDir);
      timerFired = true;
      resolve();
    }, 30);
  }), "test:review-import-race");
  await ready;
  await registerUnmappedMedia({ path: file, rootPath: tempDir, libraryRoot: "music" });
  await importer;
  assert.equal(timerFired, true);
  assert.equal(db.prepare("SELECT 1 FROM UnmappedFiles WHERE file_path=?").get(file), undefined);
});

test("root review ownership checks use indexes without full table scans across sidecar tables", async () => {
  const { OWNED_FILE_EXACT_SQL, OWNED_FILE_FOLDED_SQL } = await import("./library-scan-root-review.js");
  for (const [label, sql] of [
    ["exact", OWNED_FILE_EXACT_SQL],
    ["folded", OWNED_FILE_FOLDED_SQL],
  ] as const) {
    const paramCount = (sql.match(/\?/g) ?? []).length;
    const params = Array.from({ length: paramCount }, () => path.join(tempDir, "indexed-ownership.flac"));
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
    const fullScans = plan.filter((step) => /\bSCAN\b/.test(step.detail));
    assert.deepEqual(
      fullScans,
      [],
      `${label} ownership query must not full-scan tables:\n${plan.map((s) => s.detail).join("\n")}`,
    );
  }
});

test("root review skips files already tracked in MetadataFiles, LyricFiles, or ExtraFiles", async () => {
  const metaFile = path.join(tempDir, "cover.jpg");
  const lyricFile = path.join(tempDir, "01 - Song.lrc");
  const extraFile = path.join(tempDir, "booklet.pdf");
  for (const f of [metaFile, lyricFile, extraFile]) fs.writeFileSync(f, "data");
  db.prepare(`INSERT INTO MetadataFiles (artist_id, relative_path, file_path, library_root, extension, type, file_type)
    VALUES ('1', 'cover.jpg', ?, ?, 'jpg', 'artwork', 'cover')`).run(metaFile, tempDir);
  db.prepare(`INSERT INTO LyricFiles (artist_id, relative_path, file_path, library_root, extension)
    VALUES ('1', '01 - Song.lrc', ?, ?, 'lrc')`).run(lyricFile, tempDir);
  db.prepare(`INSERT INTO ExtraFiles (artist_id, relative_path, file_path, library_root, extension, file_type)
    VALUES ('1', 'booklet.pdf', ?, ?, 'pdf', 'booklet')`).run(extraFile, tempDir);

  for (const f of [metaFile, lyricFile, extraFile]) {
    assert.equal(await registerUnmappedMedia({ path: f, rootPath: tempDir, libraryRoot: "music" }), false, f);
  }
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM UnmappedFiles").get() as { n: number }).n, 0);
});
