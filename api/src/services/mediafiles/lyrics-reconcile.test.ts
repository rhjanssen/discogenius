import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import * as mm from "music-metadata";
import { prepareActiveSchemaEnv, openActiveSchemaDb, closeActiveSchemaDb } from "../../test-support/active-schema-fixture.js";
import { seedCanonicalAlbum } from "../../test-support/normalized-provider-fixtures.js";

const { tempDir } = prepareActiveSchemaEnv("lyrics-reconcile");
process.env.MUSIC_PATH = path.join(tempDir, "stereo");
process.env.SPATIAL_PATH = path.join(tempDir, "spatial");
process.env.VIDEO_PATH = path.join(tempDir, "video");
process.env.DOWNLOAD_PATH = path.join(tempDir, "downloads");
fs.mkdirSync(process.env.MUSIC_PATH, { recursive: true });

const { db, dbModule } = await openActiveSchemaDb();
const config = await import("../config/config.js");
const reconcile = await import("./lyrics-reconcile.js");
after(() => closeActiveSchemaDb(dbModule, tempDir));

const meta = { role: "other" as const, commandId: 0 };

function settings(saveLyrics: boolean, embedLyrics: boolean): void {
  config.updateConfig("metadata", { ...config.getConfigSection("metadata"), save_lyrics: saveLyrics });
  config.updateConfig("quality", { ...config.getConfigSection("quality"), embed_lyrics: embedLyrics, embed_cover: false });
}

/** An Apple-style ALAC: lyrics only in the file's own ©lyr tag, no sidecar, no provider row. */
function appleAlac(file: string, lyrics: string | null): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  execFileSync("ffmpeg", ["-nostdin", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=d=1", "-c:a", "alac",
    ...(lyrics ? ["-metadata", `lyrics=${lyrics}`] : []), file]);
}

function seedTrackFile(filePath: string, editionId: number, n: number): number {
  const artistId = (db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = ?").get("artist-lyr") as { id: number }).id;
  return Number(db.prepare(`
    INSERT INTO TrackFiles (library_id, artist_metadata_id, album_edition_id, file_path, filename, relative_path, library_root,
      extension, codec, file_size, duration, file_type, library_slot, quality, canonical_track_mbid,
      canonical_recording_mbid, canonical_release_mbid, canonical_release_group_mbid, canonical_artist_mbid)
    VALUES ((SELECT MIN(id) FROM Libraries), ?, ?, ?, ?, ?, ?, 'm4a', 'ALAC', ?, 1, 'track', 'stereo', 'LOSSLESS', ?, ?, 'rel-lyr', 'rg-lyr', 'artist-lyr')
  `).run(artistId, editionId, filePath, path.basename(filePath), path.relative(process.env.MUSIC_PATH!, filePath),
    process.env.MUSIC_PATH, fs.statSync(filePath).size, `track-lyr-${n}`, `rec-lyr-${n}`).lastInsertRowid);
}

async function runPass(): Promise<{ written: number; removed: number; embedded: number }> {
  const totals = { written: 0, removed: 0, embedded: 0 };
  let cursor: import("./lyrics-reconcile.js").PendingLyricsCursor | null = null;
  for (;;) {
    const page = reconcile.listPendingLyricsFilePage(cursor, 100);
    if (page.ids.length === 0) break;
    const counts = await reconcile.reconcileLyricsBatch(page.ids, meta);
    totals.written += counts.written;
    totals.removed += counts.removed;
    totals.embedded += counts.embedded;
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  return totals;
}

function indexedLyrics(): string[] {
  return (db.prepare("SELECT file_path FROM LyricFiles ORDER BY file_path").all() as Array<{ file_path: string }>)
    .map((row) => row.file_path);
}

test("lyrics sidecars follow save-lyrics: written from the embedded tag, removed with orphans when off, idempotent", async () => {
  const { editionId } = seedCanonicalAlbum(db, {
    artistMbid: "artist-lyr", artistName: "Lyric Artist", releaseGroupMbid: "rg-lyr", releaseMbid: "rel-lyr",
    title: "Lyric Album",
    tracks: [1, 2, 3].map((n) => ({ trackMbid: `track-lyr-${n}`, recordingMbid: `rec-lyr-${n}`, title: `Song ${n}`, position: n })),
  });
  const album = path.join(process.env.MUSIC_PATH!, "Lyric Artist", "Lyric Album");
  const plain = path.join(album, "01 - Song 1.m4a");
  const synced = path.join(album, "02 - Song 2.m4a");
  const none = path.join(album, "03 - Song 3.m4a");
  appleAlac(plain, "First line\nSecond line");
  appleAlac(synced, "[00:01.00]Timed line\n[00:02.50]Next line");
  appleAlac(none, null);
  [plain, synced, none].forEach((file, index) => seedTrackFile(file, editionId, index + 1));

  settings(true, false);
  const on = await runPass();
  const plainSidecar = plain.replace(/\.m4a$/, ".txt");
  const syncedSidecar = synced.replace(/\.m4a$/, ".lrc");
  assert.equal(fs.readFileSync(plainSidecar, "utf8"), "First line\nSecond line\n", "plain tag lyrics become <stem>.txt");
  assert.equal(fs.readFileSync(syncedSidecar, "utf8"), "[00:01.00]Timed line\n[00:02.50]Next line\n", "synced tag lyrics become <stem>.lrc");
  assert.equal(fs.existsSync(none.replace(/\.m4a$/, ".txt")) || fs.existsSync(none.replace(/\.m4a$/, ".lrc")), false);
  assert.equal(on.written, 2);
  assert.deepEqual(indexedLyrics(), [plainSidecar, syncedSidecar]);
  assert.deepEqual(reconcile.listPendingLyricsFilePage(null, 100).ids, [], "every file is stamped");

  db.prepare("UPDATE TrackFiles SET lyrics_state = NULL").run();
  const again = await runPass();
  assert.equal(again.written, 0, "a second pass writes nothing");
  assert.deepEqual(indexedLyrics(), [plainSidecar, syncedSidecar]);

  const { libraryMetadataBackfillService } = await import("./library-metadata-backfill.js");
  const artistId = (db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = ?").get("artist-lyr") as { id: number }).id;
  fs.unlinkSync(plainSidecar);
  await libraryMetadataBackfillService.fillMissingMetadataFiles(String(artistId), { repairMissingOnly: true, writeEmbeddedMediaMetadata: false });
  assert.equal(fs.readFileSync(plainSidecar, "utf8"), "First line\nSecond line\n", "a scan puts back a lyric file that is gone");
  db.prepare("DELETE FROM LyricFiles WHERE file_path = ?").run(syncedSidecar);
  fs.unlinkSync(syncedSidecar);
  await libraryMetadataBackfillService.fillMissingMetadataFiles(String(artistId), { repairMissingOnly: true, writeEmbeddedMediaMetadata: false });
  assert.equal(fs.existsSync(syncedSidecar), false, "a scan does not open tracks to look for lyrics");
  db.prepare("UPDATE TrackFiles SET lyrics_state = NULL").run();
  await runPass();
  assert.deepEqual(indexedLyrics(), [plainSidecar, syncedSidecar], "the lyrics pass does");

  const orphan = none.replace(/\.m4a$/, ".lrc");
  fs.writeFileSync(orphan, "[00:01.00]Stray sidecar\n");
  settings(false, false);
  const off = await runPass();
  assert.equal(off.removed, 3, "both indexed sidecars and the unindexed orphan are removed");
  for (const file of [plainSidecar, syncedSidecar, orphan]) assert.equal(fs.existsSync(file), false, file);
  assert.deepEqual(indexedLyrics(), []);

  db.prepare("UPDATE TrackFiles SET lyrics_state = NULL").run();
  const offAgain = await runPass();
  assert.deepEqual(offAgain, { written: 0, removed: 0, embedded: 0 }, "off stays off: nothing recreated");
  assert.equal(fs.readdirSync(album).filter((name) => /\.(lrc|txt)$/.test(name)).length, 0);
});

test("embed-lyrics embeds sidecar lyrics into a file whose tag has none", async () => {
  const album = path.join(process.env.MUSIC_PATH!, "Lyric Artist", "Lyric Album");
  const none = path.join(album, "03 - Song 3.m4a");
  fs.writeFileSync(none.replace(/\.m4a$/, ".txt"), "Sidecar only\n");
  settings(true, true);
  db.prepare("UPDATE TrackFiles SET lyrics_state = NULL").run();

  const result = await runPass();

  assert.ok(result.embedded >= 1);
  const { common } = await mm.parseFile(none);
  assert.equal(common.lyrics?.map((entry) => entry.text).find(Boolean)?.trim(), "Sidecar only");
});

test("a reconcile batch never asks a provider: database-indexed lyrics are used, a miss stays a miss", async () => {
  const { streamingProviderManager } = await import("../providers/index.js");
  const tidal = streamingProviderManager.getStreamingProvider("tidal") as any;
  const originalGetLyrics = tidal.getLyrics;
  const calls: string[] = [];
  tidal.getLyrics = async (id: string) => {
    calls.push(String(id));
    return { text: "Network lyrics", subtitles: "[00:01.00]Network lyrics", provider: "tidal" };
  };
  try {
    const editionId = (db.prepare("SELECT id FROM AlbumEditions WHERE mbid = ?").get("rel-lyr") as { id: number }).id;
    const album = path.join(process.env.MUSIC_PATH!, "Lyric Artist", "Provider Album");
    const cachedFile = path.join(album, "01 - Cached.m4a");
    const uncachedFile = path.join(album, "02 - Uncached.m4a");
    appleAlac(cachedFile, null);
    appleAlac(uncachedFile, null);
    const setProvider = db.prepare("UPDATE TrackFiles SET provider = 'tidal', provider_entity_type = 'track', provider_id = ? WHERE id = ?");
    setProvider.run("p-cached", seedTrackFile(cachedFile, editionId, 4));
    setProvider.run("p-uncached", seedTrackFile(uncachedFile, editionId, 5));
    const insertItem = db.prepare("INSERT INTO ProviderItems(provider, entity_type, provider_id, title, duration_ms) VALUES ('tidal', 'track', ?, ?, 1000)");
    insertItem.run("p-cached", "Cached");
    insertItem.run("p-uncached", "Uncached");

    // Lyrics the database already holds for this provider track (an indexed sidecar of its spatial copy).
    const spatialLyrics = path.join(process.env.SPATIAL_PATH!, "Lyric Artist", "Provider Album", "01 - Cached.lrc");
    fs.mkdirSync(path.dirname(spatialLyrics), { recursive: true });
    fs.writeFileSync(spatialLyrics, "[00:03.00]Cached line\n");
    db.prepare(`INSERT INTO LyricFiles (artist_id, relative_path, file_path, library_root, extension, provider,
      provider_entity_type, provider_id, library_slot) VALUES ('1', ?, ?, ?, 'lrc', 'tidal', 'track', 'p-cached', 'spatial')`)
      .run(path.relative(process.env.SPATIAL_PATH!, spatialLyrics), spatialLyrics, process.env.SPATIAL_PATH);

    settings(true, false);
    const result = await runPass();

    assert.deepEqual(calls, [], "no provider lyrics request");
    assert.equal(fs.readFileSync(cachedFile.replace(/\.m4a$/, ".lrc"), "utf8"), "[00:03.00]Cached line\n");
    assert.equal(fs.existsSync(uncachedFile.replace(/\.m4a$/, ".lrc")) || fs.existsSync(uncachedFile.replace(/\.m4a$/, ".txt")), false);
    assert.equal(result.written, 1);
  } finally {
    tidal.getLyrics = originalGetLyrics;
  }
});

test("reconcileLyricsBatch stops between files on cancel and invokes onBeforeFile before each file", async () => {
  const editionId = (db.prepare("SELECT id FROM AlbumEditions WHERE mbid = ?").get("rel-lyr") as { id: number }).id;
  const album = path.join(process.env.MUSIC_PATH!, "Lyric Artist", "Cancel Batch Album");
  const ids = [1, 2, 3].map((n) => {
    const file = path.join(album, `0${n} - Cancel ${n}.m4a`);
    appleAlac(file, `Lyrics ${n}`);
    return seedTrackFile(file, editionId, 10 + n);
  });
  settings(true, false);

  let cancelled = false;
  let beforeCount = 0;
  const counts = await reconcile.reconcileLyricsBatch(ids, meta, {
    isCancelled: () => cancelled,
    onBeforeFile: async () => {
      beforeCount += 1;
      if (beforeCount === 2) cancelled = true;
    },
  });

  assert.equal(beforeCount, 2, "checks before each file and stops as soon as cancel is raised");
  assert.equal(counts.written, 1, "only the first file is processed before cancel");
  const sidecars = [1, 2, 3].map((n) => fs.existsSync(path.join(album, `0${n} - Cancel ${n}.txt`)));
  assert.deepEqual(sidecars, [true, false, false], "remaining files are untouched after cancel");
  const stamped = (db.prepare(
    `SELECT COUNT(*) AS count FROM TrackFiles WHERE id IN (${ids.map(() => "?").join(",")}) AND lyrics_state IS NOT NULL`,
  ).get(...ids) as { count: number }).count;
  assert.equal(stamped, 0, "an interrupted batch does not stamp unprocessed rows as reconciled");
});

test("reconcileLyricsBatch uses chunked lyrics:reconciled writes", async () => {
  const { captureSqliteWriteLockLabels, takeSqliteWriteLockLabels } = await import("../commands/worker/sqlite-write-lock.js");
  const editionId = (db.prepare("SELECT id FROM AlbumEditions WHERE mbid = ?").get("rel-lyr") as { id: number }).id;
  const album = path.join(process.env.MUSIC_PATH!, "Lyric Artist", "Chunk Album");
  const ids: number[] = [];
  for (let i = 1; i <= 30; i += 1) {
    const file = path.join(album, `${String(i).padStart(2, "0")} - Track ${i}.m4a`);
    appleAlac(file, "Line");
    ids.push(seedTrackFile(file, editionId, 100 + i));
  }

  settings(true, false);
  captureSqliteWriteLockLabels(true);
  try {
    await reconcile.reconcileLyricsBatch(ids, meta);
    const labels = takeSqliteWriteLockLabels();
    const chunkedLabels = labels.filter((label) => label === "lyrics:reconciled");
    assert.ok(chunkedLabels.length >= 2, `expected chunked lyrics:reconciled writes (chunk size 25 for 30 rows), got ${chunkedLabels.length} (all: ${labels.join(", ")})`);
  } finally {
    captureSqliteWriteLockLabels(false);
  }
});

test("listPendingLyricsFilePage pages across NULL, < state, and > state rows without looping or returning stamped rows", () => {
  const rows = db.prepare("SELECT id FROM TrackFiles WHERE file_type = 'track' ORDER BY id LIMIT 6").all() as Array<{ id: number }>;
  assert.ok(rows.length >= 6);
  const [nullA, nullB, ltA, currentRow, gtA, gtB] = rows.map((row) => row.id);
  const state = "save=1;embed=0";
  const update = db.prepare("UPDATE TrackFiles SET lyrics_state = ? WHERE id = ?");
  db.prepare("UPDATE TrackFiles SET lyrics_state = ? WHERE file_type = 'track'").run(state);
  update.run(null, nullA);
  update.run(null, nullB);
  update.run("save=0;embed=0", ltA);
  update.run(state, currentRow);
  update.run("save=1;embed=1", gtA);
  update.run("save=1;embed=1;lrclib", gtB);

  const visited: number[] = [];
  let cursor: import("./lyrics-reconcile.js").PendingLyricsCursor | null = null;
  for (let steps = 0; steps < 10; steps += 1) {
    const page = reconcile.listPendingLyricsFilePage(cursor, 2, state);
    visited.push(...page.ids);
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  assert.deepEqual(visited, [nullA, nullB, ltA, gtA, gtB]);
  assert.equal(cursor, null);
});
