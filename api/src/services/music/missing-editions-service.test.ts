import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import Database from "better-sqlite3";
import { seedSelectedAcquisitionPlan } from "../../test-support/acquisition-plan-fixture.js";
import { closeActiveSchemaDb, openActiveSchemaDb, prepareActiveSchemaEnv } from "../../test-support/active-schema-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("missing-editions");
const { db, dbModule } = await openActiveSchemaDb();
const { downloadMissingEdition } = await import("./missing-editions-service.js");
const { listMissingEditions } = await import("../../test-support/library-lists.js");
after(() => closeActiveSchemaDb(dbModule, tempDir));

const insertId = (sql: string, ...values: unknown[]) => Number(db.prepare(sql).run(...values).lastInsertRowid);
const library = (name: string) => (db.prepare("SELECT id FROM Libraries WHERE name = ?").get(name) as { id: number }).id;

/** An album of three tracks, monitored in `libraryId`, of which `files` tracks are on disk and `planned` can be downloaded. */
function seedEdition(name: string, date: string | null, state: { files?: number; planned?: number; libraryId?: number } = {}) {
  const libraryId = state.libraryId ?? library("Stereo");
  const artist = db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = 'artist'").get() as { id: number };
  const album = insertId("INSERT INTO Albums (mbid, artist_metadata_id, artist_mbid, title, first_release_date) VALUES (?, ?, 'artist', ?, ?)", name, artist.id, name, date);
  const edition = insertId("INSERT INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_metadata_id, artist_mbid, title) VALUES (?, ?, ?, ?, 'artist', ?)", `${name}-edition`, album, name, artist.id, name);
  db.prepare("INSERT INTO LibraryAlbums (library_id, release_group_id, selection_mode, curation_version) VALUES (?, ?, 'auto', 1)").run(libraryId, album);
  const monitored = insertId("INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, curation_version) VALUES (?, ?, 'auto', 1)", libraryId, edition);
  const plan = state.planned ? seedSelectedAcquisitionPlan(db, { libraryEditionId: monitored, provider: "tidal", coverage: state.planned, targetTrackCount: 3 }).id : null;
  const release = insertId("INSERT INTO ProviderItems (provider, entity_type, provider_id, title) VALUES ('tidal', 'release', ?, ?)", `${name}-release`, name);
  const releaseMatch = insertId("INSERT INTO ProviderEditionMatches (provider_edition_item_id, edition_id, relation, match_state, decision_source, confidence, method, matcher_version) VALUES (?, ?, 'exact', 'accepted', 'automatic', 1, 'test', 1)", release, edition);
  const source = plan && insertId("INSERT INTO AcquisitionPlanSources (plan_id, provider_edition_match_id, role, sort_order) VALUES (?, ?, 'primary', 0)", plan, releaseMatch);
  for (let position = 1; position <= 3; position += 1) {
    const recording = insertId("INSERT INTO Recordings (mbid, artist_mbid, title, is_video, metadata_status) VALUES (?, 'artist', ?, 0, 'musicbrainz')", `${name}-r${position}`, `${name} ${position}`);
    const track = insertId("INSERT INTO Tracks (mbid, album_edition_id, release_mbid, recording_id, recording_mbid, title, medium_position, position) VALUES (?, ?, ?, ?, ?, ?, 1, ?)", `${name}-t${position}`, edition, `${name}-edition`, recording, `${name}-r${position}`, `${name} ${position}`, position);
    if (position <= (state.files ?? 0)) {
      db.prepare(`INSERT INTO TrackFiles (artist_metadata_id, library_id, album_edition_id, track_id, recording_id, file_path, relative_path, library_root, filename, extension, file_type, file_class, library_slot)
        VALUES (?, ?, ?, ?, ?, ?, ?, '/music', ?, 'flac', 'track', 'audio', 'stereo')`).run(artist.id, libraryId, edition, track, recording, `/music/${name}/${position}.flac`, `${name}/${position}.flac`, `${position}.flac`);
    }
    // The last tracks are the ones the provider has.
    if (plan && position > 3 - state.planned!) {
      const item = insertId("INSERT INTO ProviderItems (provider, entity_type, provider_id, title) VALUES ('tidal', 'track', ?, ?)", `${name}-t${position}`, name);
      const member = insertId("INSERT INTO ProviderEditionMembers (provider_edition_item_id, member_item_id, medium_position, position) VALUES (?, ?, 1, ?)", release, item, position);
      const match = insertId("INSERT INTO ProviderTrackMatches (provider_track_item_id, provider_edition_member_id, provider_edition_match_id, track_id, recording_id, match_state, decision_source, confidence, method, matcher_version) VALUES (?, ?, ?, ?, ?, 'accepted', 'automatic', 1, 'test', 1)", item, member, releaseMatch, track, recording);
      const variant = insertId("INSERT INTO ProviderItemAudioVariants (provider_item_id, variant_key, quality_class) VALUES (?, 'lossless', 'lossless')", item);
      db.prepare("INSERT INTO AcquisitionPlanTracks (plan_id, track_id, source_id, provider_track_match_id, provider_audio_variant_id) VALUES (?, ?, ?, ?, ?)").run(plan, track, source, match, variant);
    }
  }
  return { edition, plan, libraryId };
}

before(() => {
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('artist', 'Bastille')").run();
  db.prepare("UPDATE Libraries SET enabled = 0 WHERE name = 'Spatial'").run();

  seedEdition("complete", "2024-01-01", { files: 3, planned: 3 });
  seedEdition("nowhere", null);
  seedEdition("not-out-yet", new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10));
  seedEdition("part-elsewhere", "2023-01-01", { files: 1, planned: 1 });
  const queued = seedEdition("queued", "2022-01-01", { planned: 3 });
  const downloading = seedEdition("downloading", "2021-01-01", { planned: 3 });
  const failed = seedEdition("failed", "2020-01-01", { planned: 3 });
  seedEdition("library-off", "2025-01-01", { libraryId: library("Spatial") });

  const wait = (item: typeof queued, commandId: number | null) => db.prepare(`
    INSERT INTO DownloadQueue (ref_key, media_kind, command_name, plan_id, library_id, edition_id, queue_order, command_id)
    VALUES (?, 'album', 'DownloadAlbum', ?, ?, ?, ?, ?)
  `).run(`acquisition-plan:${item.plan}`, item.plan, item.libraryId, item.edition, item.plan, commandId);
  wait(queued, null);
  wait(downloading, 7);
  db.prepare("INSERT INTO commands (name, ref_id, payload, status, error) VALUES ('DownloadAlbum', ?, '{}', 'failed', 'Rate limited')")
    .run(`acquisition-plan:${failed.plan}`);
  const retried = seedEdition("retried-in-part", "2019-01-01", { files: 1, planned: 2 });
  for (const status of ["failed", "completed"]) {
    db.prepare("INSERT INTO commands (name, ref_id, payload, status, error) VALUES ('DownloadAlbum', ?, '{}', ?, 'Old error')")
      .run(`acquisition-plan:${retried.plan}`, status);
  }
});

test("lists every incomplete monitored edition, newest first, with the reason it is missing", async () => {
  const { items, hasMore } = listMissingEditions({ limit: 50, offset: 0 });
  assert.deepEqual(
    items.map(({ albumId, missingTracks, availableTracks, reason, error }) => ({ albumId, missingTracks, availableTracks, reason, error })),
    [
      { albumId: "part-elsewhere", missingTracks: 2, availableTracks: 1, reason: "available", error: null },
      { albumId: "queued", missingTracks: 3, availableTracks: 3, reason: "queued", error: null },
      { albumId: "downloading", missingTracks: 3, availableTracks: 3, reason: "downloading", error: null },
      { albumId: "failed", missingTracks: 3, availableTracks: 3, reason: "failed", error: "Rate limited" },
      { albumId: "retried-in-part", missingTracks: 2, availableTracks: 2, reason: "available", error: null },
      { albumId: "nowhere", missingTracks: 3, availableTracks: 0, reason: "unavailable", error: null },
    ],
  );
  assert.equal(hasMore, false);
  assert.deepEqual(items[0].provider, "tidal");
  assert.equal(items[0].slot, "stereo");
});

test("leaves out what is already on its way when asked", () => {
  const { items } = listMissingEditions({ limit: 50, offset: 0, includeQueued: false });
  assert.deepEqual(items.map((item) => item.albumId), ["part-elsewhere", "failed", "retried-in-part", "nowhere"]);
});

test("pages through the list without skipping or repeating an edition", async () => {
  const seen: string[] = [];
  let offset = 0;
  for (let more = true; more;) {
    const page = listMissingEditions({ limit: 2, offset });
    seen.push(...page.items.map((item) => item.albumId));
    offset = page.nextOffset;
    more = page.hasMore;
  }
  assert.deepEqual(seen, ["part-elsewhere", "queued", "downloading", "failed", "retried-in-part", "nowhere"]);
});

test("batches download-error lookup into at most one commands query per page regardless of row count", () => {
  const countCommandsQueries = (run: () => void): number => {
    let count = 0;
    const origPrepare = Database.prototype.prepare;
    Database.prototype.prepare = function (this: Database.Database, source: string) {
      const stmt = origPrepare.call(this, source);
      if (/\b(?:FROM|JOIN)\s+commands\b/i.test(source)) {
        const origGet = stmt.get;
        const origAll = stmt.all;
        const origIterate = stmt.iterate;
        stmt.get = ((...args: unknown[]) => {
          count += 1;
          return Reflect.apply(origGet, stmt, args);
        }) as typeof stmt.get;
        stmt.all = ((...args: unknown[]) => {
          count += 1;
          return Reflect.apply(origAll, stmt, args);
        }) as typeof stmt.all;
        stmt.iterate = ((...args: unknown[]) => {
          count += 1;
          return Reflect.apply(origIterate, stmt, args);
        }) as typeof stmt.iterate;
      }
      return stmt;
    } as typeof origPrepare;
    try {
      run();
    } finally {
      Database.prototype.prepare = origPrepare;
    }
    return count;
  };

  // Fixture has 3 non-queued editions with plans (part-elsewhere, failed, retried-in-part).
  let items: ReturnType<typeof listMissingEditions>["items"] = [];
  const fullPageCommandsQueries = countCommandsQueries(() => {
    items = listMissingEditions({ limit: 50, offset: 0 }).items;
  });
  assert.ok(
    fullPageCommandsQueries <= 1,
    `expected <= 1 commands query for page with 3 non-queued planned editions, got ${fullPageCommandsQueries}`,
  );
  assert.equal(items.find((item) => item.albumId === "failed")?.error, "Rate limited");
  assert.equal(items.find((item) => item.albumId === "retried-in-part")?.error, null);
  assert.equal(items.find((item) => item.albumId === "part-elsewhere")?.error, null);

  // Also check fallback default error text when a failed command has NULL error, and cancelled clearing an older failure.
  const blankFail = seedEdition("failed-no-message", "2018-01-01", { planned: 3 });
  const cancelledAfterFail = seedEdition("cancelled-after-fail", "2017-01-01", { planned: 3 });
  db.prepare("INSERT INTO commands (name, ref_id, payload, status, error) VALUES ('DownloadAlbum', ?, '{}', 'failed', NULL)")
    .run(`acquisition-plan:${blankFail.plan}`);
  db.prepare("INSERT INTO commands (name, ref_id, payload, status, error) VALUES ('DownloadAlbum', ?, '{}', 'failed', 'Boom')")
    .run(`acquisition-plan:${cancelledAfterFail.plan}`);
  db.prepare("INSERT INTO commands (name, ref_id, payload, status, error) VALUES ('DownloadAlbum', ?, '{}', 'cancelled', NULL)")
    .run(`acquisition-plan:${cancelledAfterFail.plan}`);
  try {
    let expandedItems: ReturnType<typeof listMissingEditions>["items"] = [];
    const expandedCommandsQueries = countCommandsQueries(() => {
      expandedItems = listMissingEditions({ limit: 50, offset: 0 }).items;
    });
    assert.ok(
      expandedCommandsQueries <= 1,
      `expected <= 1 commands query for page with 5 non-queued planned editions, got ${expandedCommandsQueries}`,
    );
    assert.equal(expandedItems.find((item) => item.albumId === "failed-no-message")?.reason, "failed");
    assert.equal(expandedItems.find((item) => item.albumId === "failed-no-message")?.error, "The download failed");
    assert.equal(expandedItems.find((item) => item.albumId === "cancelled-after-fail")?.reason, "available");
    assert.equal(expandedItems.find((item) => item.albumId === "cancelled-after-fail")?.error, null);
  } finally {
    db.prepare("DELETE FROM commands WHERE ref_id IN (?, ?)").run(
      `acquisition-plan:${blankFail.plan}`,
      `acquisition-plan:${cancelledAfterFail.plan}`,
    );
    db.prepare("DELETE FROM LibraryEditions WHERE edition_id IN (?, ?)").run(blankFail.edition, cancelledAfterFail.edition);
    db.prepare("DELETE FROM Albums WHERE mbid IN ('failed-no-message', 'cancelled-after-fail')").run();
  }
});

test("downloads one edition in its own library and leaves what is monitored alone", async () => {
  const monitoring = () => ["LibraryAlbums", "LibraryEditions"].map((table) => db.prepare(`SELECT * FROM ${table}`).all());
  const before = monitoring();
  const { items } = listMissingEditions({ limit: 50, offset: 0 });
  const idOf = (albumId: string) => items.find((item) => item.albumId === albumId)!.id;

  assert.equal(await downloadMissingEdition(idOf("failed")), true);
  assert.equal(await downloadMissingEdition(idOf("nowhere")), false);

  const after = listMissingEditions({ limit: 50, offset: 0 });
  assert.equal(after.items.find((item) => item.albumId === "failed")?.reason, "queued");
  assert.deepEqual(monitoring(), before);
});
