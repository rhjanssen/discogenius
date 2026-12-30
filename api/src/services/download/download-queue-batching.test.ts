import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import Database from "better-sqlite3";
import {
  closeActiveSchemaDb,
  openActiveSchemaDb,
  prepareActiveSchemaEnv,
} from "../../test-support/active-schema-fixture.js";
import { seedSelectedAcquisitionPlan } from "../../test-support/acquisition-plan-fixture.js";
import { WAIT_QUEUE_LIST_SQL } from "./download-queue-reader.js";

const { tempDir } = prepareActiveSchemaEnv("download-queue-batching");
const { db, dbModule } = await openActiveSchemaDb();
const { DownloadQueueQueryService } = await import("./download-queue-query-service.js");

after(() => closeActiveSchemaDb(dbModule, tempDir));

let stereoLibraryId = 0;

function countQueries<T>(fn: () => T): { result: T; count: number; sqls: string[] } {
  const originalPrepare = Database.prototype.prepare;
  let count = 0;
  const sqls: string[] = [];
  Database.prototype.prepare = function (this: Database.Database, sql: string) {
    count += 1;
    sqls.push(sql);
    return originalPrepare.call(this, sql);
  } as typeof Database.prototype.prepare;
  try {
    return { result: fn(), count, sqls };
  } finally {
    Database.prototype.prepare = originalPrepare;
  }
}

before(() => {
  stereoLibraryId = (db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number }).id;
  const artist = db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('artist-q-1', 'Batch Artist') RETURNING id")
    .get() as { id: number };

  const insertAlbum = db.prepare(
    "INSERT INTO Albums (mbid, artist_mbid, artist_metadata_id, title, primary_type) VALUES (?, 'artist-q-1', ?, ?, 'Album') RETURNING id",
  );
  const insertEdition = db.prepare(
    "INSERT INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_metadata_id, artist_mbid, title, track_count, media_count) VALUES (?, ?, ?, ?, 'artist-q-1', ?, 2, 1) RETURNING id",
  );
  const insertRec = db.prepare(
    "INSERT INTO Recordings (mbid, artist_metadata_id, artist_mbid, title, is_video, length_ms) VALUES (?, ?, 'artist-q-1', ?, ?, 180000) RETURNING id",
  );
  const insertTrack = db.prepare(
    "INSERT INTO Tracks (mbid, album_edition_id, release_mbid, recording_id, recording_mbid, title, medium_position, position) VALUES (?, ?, ?, ?, ?, ?, 1, ?) RETURNING id",
  );
  const insertProviderItem = db.prepare(
    "INSERT INTO ProviderItems (provider, entity_type, provider_id, title, cover_id, video_quality, availability) VALUES (?, ?, ?, ?, ?, ?, 'available') RETURNING id",
  );
  const insertVariant = db.prepare(
    "INSERT INTO ProviderItemAudioVariants (provider_item_id, variant_key, quality_class, provider_quality_label, availability) VALUES (?, ?, ?, ?, 'available') RETURNING id",
  );
  const insertMember = db.prepare(
    "INSERT INTO ProviderEditionMembers (provider_edition_item_id, member_item_id, medium_position, position) VALUES (?, ?, 1, ?) RETURNING id",
  );
  const insertEditionMatch = db.prepare(
    "INSERT INTO ProviderEditionMatches (provider_edition_item_id, edition_id, relation, match_state, decision_source, confidence, method, matcher_version) VALUES (?, ?, 'exact', 'accepted', 'automatic', 1, 'test', 1) RETURNING id",
  );
  const insertTrackMatch = db.prepare(
    "INSERT INTO ProviderTrackMatches (provider_track_item_id, provider_edition_member_id, provider_edition_match_id, track_id, recording_id, match_state, decision_source, confidence, method, matcher_version) VALUES (?, ?, ?, ?, ?, 'accepted', 'automatic', 1, 'test', 1) RETURNING id",
  );
  const insertVideoMatch = db.prepare(
    "INSERT INTO ProviderVideoMatches (provider_video_item_id, recording_id, match_state, decision_source, confidence, method, matcher_version) VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)",
  );
  const insertPlanSource = db.prepare(
    "INSERT INTO AcquisitionPlanSources (plan_id, provider_edition_match_id, role, sort_order) VALUES (?, ?, 'primary', 0) RETURNING id",
  );
  const insertPlanTrack = db.prepare(
    "INSERT INTO AcquisitionPlanTracks (plan_id, track_id, source_id, provider_track_match_id, provider_audio_variant_id, source_quality_snapshot) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const insertLibAlbum = db.prepare(
    "INSERT INTO LibraryAlbums (library_id, release_group_id, selection_mode, locked, reason, curation_version) VALUES (?, ?, 'auto', 0, 'test', 1)",
  );
  const insertLibEdition = db.prepare(
    "INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, reason, curation_version) VALUES (?, ?, 'auto', 'test', 1) RETURNING id",
  );
  const insertQueue = db.prepare(`
    INSERT INTO DownloadQueue (
      ref_key, media_kind, command_name, plan_id, library_id, edition_id,
      provider, provider_id, artist_id, album_id, title, artist, cover, quality, payload, queue_order
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertHistory = db.prepare(`
    INSERT INTO commands (name, ref_id, payload, status, completed_at)
    VALUES (?, ?, ?, 'completed', CURRENT_TIMESTAMP)
  `);

  db.transaction(() => {
    for (let i = 0; i < 100; i += 1) {
      const rgMbid = `rg-batch-${i}`;
      const relMbid = `rel-batch-${i}`;
      const album = insertAlbum.get(rgMbid, artist.id, `Batch Album ${i}`) as { id: number };
      const edition = insertEdition.get(relMbid, album.id, rgMbid, artist.id, `Batch Album ${i}`) as { id: number };
      insertLibAlbum.run(stereoLibraryId, album.id);
      const libEdition = insertLibEdition.get(stereoLibraryId, edition.id) as { id: number };

      const provRelease = insertProviderItem.get("tidal", "release", `pr-${i}`, `Provider Album ${i}`, `cov-${i}`, null) as { id: number };
      const edMatch = insertEditionMatch.get(provRelease.id, edition.id) as { id: number };
      const stalePlan = db.prepare(`
        INSERT INTO AcquisitionPlans (library_id, edition_id, provider, composition, download_mode, state, plan_key, coverage, target_track_count, planner_version, policy_hash, computed_at)
        VALUES (?, ?, 'tidal', 'single_source', 'album', 'stale', ?, 2, 2, 1, 'h', CURRENT_TIMESTAMP)
        RETURNING id
      `).get(stereoLibraryId, edition.id, `stale-${i}`) as { id: number };
      const selectedPlan = seedSelectedAcquisitionPlan(db, {
        libraryEditionId: libEdition.id,
        provider: "tidal",
        planKey: `selected-${i}`,
      }) as { id: number };
      const source = insertPlanSource.get(selectedPlan.id, edMatch.id) as { id: number };

      // Track 1 is LOSSLESS, track 2 is HI_RES_LOSSLESS so headline must pick HI_RES_LOSSLESS.
      for (const pos of [1, 2]) {
        const rec = insertRec.get(`rec-batch-${i}-${pos}`, artist.id, `Track ${i}-${pos}`, 0) as { id: number };
        const track = insertTrack.get(`tr-batch-${i}-${pos}`, edition.id, relMbid, rec.id, `rec-batch-${i}-${pos}`, `Track ${i}-${pos}`, pos) as { id: number };
        const provTrack = insertProviderItem.get("tidal", "track", `pt-${i}-${pos}`, `Track ${i}-${pos}`, null, null) as { id: number };
        const member = insertMember.get(provRelease.id, provTrack.id, pos) as { id: number };
        const trMatch = insertTrackMatch.get(provTrack.id, member.id, edMatch.id, track.id, rec.id) as { id: number };
        const isHiRes = pos === 2;
        const variant = insertVariant.get(
          provTrack.id,
          isHiRes ? "hires-lossless" : "lossless",
          isHiRes ? "hires-lossless" : "lossless",
          isHiRes ? "HI_RES_LOSSLESS" : "LOSSLESS",
        ) as { id: number };
        insertPlanTrack.run(
          selectedPlan.id,
          track.id,
          source.id,
          trMatch.id,
          variant.id,
          JSON.stringify({ quality: isHiRes ? "HI_RES_LOSSLESS" : "LOSSLESS" }),
        );
      }

      const mode = i % 3;
      if (mode === 0) {
        // Missing title, artist, cover, quality -> exercises canonical + provider batch + selected plan join.
        insertQueue.run(
          `album:${rgMbid}:stereo`,
          "album",
          "DownloadAlbum",
          stalePlan.id,
          stereoLibraryId,
          edition.id,
          "tidal",
          `pr-${i}`,
          null,
          rgMbid,
          null,
          null,
          null,
          null,
          "{}",
          i,
        );
      } else if (mode === 1) {
        // Has title/artist/cover, missing quality -> exercises batched plan headline quality.
        insertQueue.run(
          `album:${rgMbid}:stereo:q`,
          "album",
          "DownloadAlbum",
          stalePlan.id,
          stereoLibraryId,
          edition.id,
          "tidal",
          `pr-${i}`,
          "artist-q-1",
          rgMbid,
          `Batch Album ${i}`,
          "Batch Artist",
          `cov-${i}`,
          null,
          "{}",
          i,
        );
      } else {
        // Video row without canonicalRecordingId -> exercises batched video offer lookup.
        const vRec = insertRec.get(`vrec-batch-${i}`, artist.id, `Video ${i}`, 1) as { id: number };
        const provVideo = insertProviderItem.get("tidal", "video", `pv-${i}`, `Video ${i}`, `vcov-${i}`, "1080p") as { id: number };
        insertVideoMatch.run(provVideo.id, vRec.id);
        insertQueue.run(
          `video:${vRec.id}:video`,
          "video",
          "DownloadVideo",
          null,
          null,
          null,
          "tidal",
          `pv-${i}`,
          "artist-q-1",
          null,
          null,
          null,
          null,
          null,
          "{}",
          i,
        );
      }

      insertHistory.run(
        "DownloadAlbum",
        `pr-${i}`,
        JSON.stringify({ provider: "tidal", providerId: `pr-${i}`, acquisitionPlanId: selectedPlan.id }),
      );
    }
  })();
});

test("WAIT_QUEUE_LIST_SQL joins SelectedAcquisitionPlans instead of running a correlated subquery", () => {
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${WAIT_QUEUE_LIST_SQL} WHERE dq.id IN (1, 2, 3)`).all() as Array<{ detail: string }>;
  const text = plan.map((row) => row.detail).join("\n");
  assert.doesNotMatch(text, /CORRELATED SCALAR SUBQUERY/i);
});

test("queue page executes a constant number of SQL queries for 10 vs 100 items and resolves batched fields", () => {
  DownloadQueueQueryService.invalidateSnapshots();
  // The first read also looks which tables there are.
  DownloadQueueQueryService.getQueue({ limit: 1, offset: 0 });
  const page10 = countQueries(() => DownloadQueueQueryService.getQueue({ limit: 10, offset: 0 }));
  DownloadQueueQueryService.invalidateSnapshots();
  const page100 = countQueries(() => DownloadQueueQueryService.getQueue({ limit: 100, offset: 0 }));

  assert.equal(page10.result.items.length, 10);
  assert.equal(page100.result.items.length, 100);
  assert.ok(page10.count > 0, `Expected spy to observe SQL queries, got ${page10.count}`);
  assert.equal(
    page100.count,
    page10.count,
    `Expected constant SQL query count for 10 vs 100 queue items, got ${page10.count} vs ${page100.count}`,
  );

  // Mode 0: stale queued plan upgraded to selected plan, canonical title/artist & HI_RES_LOSSLESS headline resolved.
  const albumRow0 = page100.result.items[0];
  assert.equal(albumRow0.title, "Batch Album 0");
  assert.equal(albumRow0.artist, "Batch Artist");
  assert.equal(albumRow0.quality, "HI_RES_LOSSLESS");
  assert.match(String(albumRow0.cover), /^\/media-cover\/Albums\/rg-batch-0\/cover\.jpg/);
  const selectedPlanId0 = (db.prepare(
    "SELECT id FROM AcquisitionPlans WHERE plan_key = 'selected-0'",
  ).get() as { id: number }).id;
  assert.equal(albumRow0.plan_id, selectedPlanId0);

  // Mode 1: missing payload quality resolved from the selected plan headline.
  const albumRow1 = page100.result.items[1];
  assert.equal(albumRow1.quality, "HI_RES_LOSSLESS");

  // Mode 2: video missing title/artist/canonicalRecordingId/quality resolved in batch.
  const videoRow2 = page100.result.items[2];
  assert.equal(videoRow2.type, "video");
  assert.equal(videoRow2.title, "Video 2");
  assert.equal(videoRow2.artist, "Batch Artist");
  assert.equal(videoRow2.quality, "1080p");
  assert.ok(videoRow2.media_id, "Expected batched video media_id to resolve");
  assert.match(String(videoRow2.cover), /^\/media-cover\/Videos\//);
});

test("queue history executes a constant number of SQL queries for 10 vs 100 items", () => {
  const hist10 = countQueries(() => DownloadQueueQueryService.getQueueHistory({ limit: 10, offset: 0 }));
  const hist100 = countQueries(() => DownloadQueueQueryService.getQueueHistory({ limit: 100, offset: 0 }));

  assert.equal(hist10.result.items.length, 10);
  assert.equal(hist100.result.items.length, 100);
  assert.ok(hist10.count > 0, `Expected spy to observe SQL queries, got ${hist10.count}`);
  assert.equal(
    hist100.count,
    hist10.count,
    `Expected constant SQL query count for 10 vs 100 history items, got ${hist10.count} vs ${hist100.count}`,
  );
  assert.ok(hist100.result.items.every((item) => item.quality === "HI_RES_LOSSLESS"));
  assert.ok(hist100.result.items.every((item) => String(item.title ?? "").startsWith("Batch Album ")));
});

test("album queue item falls back to provider cover when albumCoverLocalUrl returns null", () => {
  const providerReleaseId = "pr-cover-fallback";
  db.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title, artwork_url, availability)
    VALUES ('tidal', 'release', ?, 'Fallback Cover Album', 'https://resources.tidal.com/images/fallback.jpg', 'available')
  `).run(providerReleaseId);
  db.prepare(`
    INSERT INTO DownloadQueue (
      ref_key, media_kind, command_name, provider, provider_id, album_id,
      title, artist, cover, quality, payload, queue_order
    ) VALUES (
      'album:cover-fallback:stereo', 'album', 'DownloadAlbum', 'tidal', ?, '..',
      'Fallback Cover Album', 'Fallback Artist', NULL, 'LOSSLESS', '{}', -1
    )
  `).run(providerReleaseId);

  try {
    DownloadQueueQueryService.invalidateSnapshots();
    const page = DownloadQueueQueryService.getQueue({ limit: 5, offset: 0 });
    const row = page.items.find((item) => item.ref_key === "album:cover-fallback:stereo");
    assert.ok(row, "Expected fallback cover queue item in page");
    assert.equal(row.cover, "https://resources.tidal.com/images/fallback.jpg");
  } finally {
    db.prepare("DELETE FROM DownloadQueue WHERE ref_key = 'album:cover-fallback:stereo'").run();
    db.prepare("DELETE FROM ProviderItems WHERE provider = 'tidal' AND entity_type = 'release' AND provider_id = ?").run(providerReleaseId);
  }
});
