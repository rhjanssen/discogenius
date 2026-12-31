import assert from "node:assert/strict";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import Database from "better-sqlite3";
import { prepareActiveSchemaEnv, openActiveSchemaDb, closeActiveSchemaDb } from "../../test-support/active-schema-fixture.js";
import { PROVIDER_TRACK_MATCHER_VERSION } from "./provider-track-matcher.js";

const { tempDir } = prepareActiveSchemaEnv("matcher-replay");
const { db, dbModule } = await openActiveSchemaDb();
const { dropImitatingReleases, replayReleases, runStoredMatcherReplay, staleReleaseIds } = await import("./matcher-replay-service.js");
after(() => closeActiveSchemaDb(dbModule, tempDir));

db.prepare(
  "INSERT OR IGNORE INTO ArtistMetadata (id, mbid, name) VALUES (1, 'artist-replay', 'Replay')",
).run();

function seedRelease(input: {
  editionId: number;
  releaseItemId: number;
  tracks: Array<{ trackId: number; title: string; position: number; itemId: number; providerTrackId: string }>;
}): void {
  const mbid = `rel-${input.editionId}`;
  db.prepare(`
    INSERT INTO Albums (id, mbid, title, artist_mbid, primary_type)
    VALUES (?, ?, ?, 'artist-replay', 'Album')
  `).run(input.editionId, `group-${input.editionId}`, `Album ${input.editionId}`);
  db.prepare(`
    INSERT INTO AlbumEditions (id, mbid, release_group_id, title, release_group_mbid, artist_mbid)
    VALUES (?, ?, ?, ?, ?, 'artist-replay')
  `).run(input.editionId, mbid, input.editionId, `Album ${input.editionId}`, `group-${input.editionId}`);
  db.prepare(`
    INSERT INTO ProviderItems (id, provider, entity_type, provider_id, title, availability)
    VALUES (?, 'tidal', 'release', ?, ?, 'available')
  `).run(input.releaseItemId, `release-${input.releaseItemId}`, `Album ${input.editionId}`);
  db.prepare(`
    INSERT INTO ProviderEditionMatches (
      id, provider_edition_item_id, edition_id, relation, match_state,
      decision_source, confidence, method, matcher_version,
      matched_track_count, source_track_count, target_track_count,
      source_coverage, target_coverage
    ) VALUES (?, ?, ?, 'exact', 'accepted', 'automatic', 1, 'fixture', 4, ?, ?, ?, 1, 1)
  `).run(
    input.releaseItemId,
    input.releaseItemId,
    input.editionId,
    input.tracks.length,
    input.tracks.length,
    input.tracks.length,
  );
  for (const track of input.tracks) {
    db.prepare(`
      INSERT INTO Recordings (id, mbid, title, length_ms, is_video)
      VALUES (?, ?, ?, 180000, 0)
    `).run(track.trackId, `rec-${track.trackId}`, track.title);
    db.prepare(`
      INSERT INTO Tracks (
        id, mbid, album_edition_id, recording_id, medium_position, position, title,
        length_ms, release_mbid, recording_mbid
      ) VALUES (?, ?, ?, ?, 1, ?, ?, 180000, ?, ?)
    `).run(
      track.trackId,
      `track-${track.trackId}`,
      input.editionId,
      track.trackId,
      track.position,
      track.title,
      mbid,
      `rec-${track.trackId}`,
    );
    db.prepare(`
      INSERT INTO ProviderItems (
        id, provider, entity_type, provider_id, title, duration_ms, availability
      ) VALUES (?, 'tidal', 'track', ?, ?, 180000, 'available')
    `).run(track.itemId, track.providerTrackId, track.title);
    db.prepare(`
      INSERT INTO ProviderEditionMembers (
        id, provider_edition_item_id, member_item_id, medium_position, position,
        contextual_title, contextual_duration_ms
      ) VALUES (?, ?, ?, 1, ?, ?, 180000)
    `).run(track.trackId, input.releaseItemId, track.itemId, track.position, track.title);
    db.prepare(`
      INSERT INTO ProviderTrackMatches (
        id, provider_track_item_id, provider_edition_member_id, provider_edition_match_id,
        track_id, recording_id, match_state, decision_source, confidence, method, matcher_version
      ) VALUES (?, ?, ?, ?, ?, ?, 'accepted', 'automatic', 1, 'fixture', 4)
    `).run(
      track.trackId,
      track.itemId,
      track.trackId,
      input.releaseItemId,
      track.trackId,
      track.trackId,
    );
  }
}

async function collectStaleReleaseIds(): Promise<number[]> {
  const ids: number[] = [];
  for await (const id of staleReleaseIds()) ids.push(id);
  return ids;
}

test("replay brings every stale release up to date and leaves nothing to replay", async () => {
  seedRelease({
    editionId: 1,
    releaseItemId: 10,
    tracks: [
      { trackId: 1, title: "One", position: 1, itemId: 101, providerTrackId: "t-1" },
      { trackId: 2, title: "Two", position: 2, itemId: 102, providerTrackId: "t-2" },
    ],
  });
  seedRelease({
    editionId: 2,
    releaseItemId: 20,
    tracks: [
      { trackId: 3, title: "Three", position: 1, itemId: 103, providerTrackId: "t-3" },
    ],
  });

  assert.deepEqual(await replayReleases(staleReleaseIds()), { replayed: 2, inUse: [] });

  assert.deepEqual([1, 2, 3].map(matcherVersion), Array(3).fill(PROVIDER_TRACK_MATCHER_VERSION));
  assert.deepEqual(await collectStaleReleaseIds(), []);
});

test("replay drops a shared item and keeps a duplicate listing of one track", async () => {
  seedRelease({
    editionId: 3,
    releaseItemId: 30,
    tracks: [
      { trackId: 31, title: "Intro", position: 1, itemId: 301, providerTrackId: "intro" },
      { trackId: 32, title: "Intro", position: 2, itemId: 302, providerTrackId: "intro-b" },
    ],
  });
  db.prepare(`
    UPDATE ProviderEditionMembers
    SET member_item_id = 301, contextual_title = 'Intro', contextual_duration_ms = 180000
    WHERE id = 32
  `).run();
  db.prepare(`
    UPDATE ProviderTrackMatches
    SET provider_track_item_id = 301, matcher_version = 4
    WHERE id = 32
  `).run();

  seedRelease({
    editionId: 4,
    releaseItemId: 40,
    tracks: [
      { trackId: 41, title: "Loop", position: 1, itemId: 401, providerTrackId: "loop" },
    ],
  });
  db.prepare(`
    INSERT INTO ProviderEditionMembers (
      id, provider_edition_item_id, member_item_id, medium_position, position,
      contextual_title, contextual_duration_ms
    ) VALUES (42, 40, 401, 1, 2, 'Loop', 180000)
  `).run();
  db.prepare(`
    INSERT INTO ProviderTrackMatches (
      id, provider_track_item_id, provider_edition_member_id, provider_edition_match_id,
      track_id, recording_id, match_state, decision_source, confidence, method, matcher_version
    ) VALUES (42, 401, 42, 40, 41, 41, 'accepted', 'automatic', 1, 'fixture', 4)
  `).run();

  assert.equal((await replayReleases(staleReleaseIds())).replayed, 2);

  const sharedAccepted = db.prepare(`
    SELECT COUNT(*) AS n FROM ProviderTrackMatches
    WHERE provider_edition_match_id = 30 AND match_state = 'accepted'
  `).get() as { n: number };
  assert.equal(sharedAccepted.n, 0, "one item viable for two tracks is accepted for neither");

  const duplicateAccepted = db.prepare(`
    SELECT COUNT(*) AS n FROM ProviderTrackMatches
    WHERE provider_track_item_id = 401 AND match_state = 'accepted' AND matcher_version = ?
  `).get(PROVIDER_TRACK_MATCHER_VERSION) as { n: number };
  assert.equal(duplicateAccepted.n, 1, "a duplicate listing of one track stays accepted");
  assert.deepEqual(await collectStaleReleaseIds(), []);
});

test("a monitored edition is replayed before an earlier stale row", async () => {
  seedRelease({
    editionId: 5,
    releaseItemId: 50,
    tracks: [
      { trackId: 51, title: "Early", position: 1, itemId: 501, providerTrackId: "early" },
    ],
  });
  seedRelease({
    editionId: 6,
    releaseItemId: 60,
    tracks: [
      { trackId: 61, title: "Needed", position: 1, itemId: 601, providerTrackId: "needed" },
    ],
  });
  const library = db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number };
  db.prepare(`
    INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, reason, curation_version)
    VALUES (?, 6, 'auto', 'fixture', 1)
  `).run(library.id);
  assert.deepEqual(await collectStaleReleaseIds(), [60, 50]);
  await replayReleases([50, 60]);
});

function matcherVersion(trackMatchId: number): number {
  return (db.prepare(
    "SELECT matcher_version FROM ProviderTrackMatches WHERE id = ?",
  ).get(trackMatchId) as { matcher_version: number }).matcher_version;
}

test("an in-use plan defers only its release and the replay continues", async () => {
  seedRelease({
    editionId: 70,
    releaseItemId: 700,
    tracks: [
      { trackId: 700, title: "Owned", position: 1, itemId: 1700, providerTrackId: "owned" },
    ],
  });
  seedRelease({
    editionId: 71,
    releaseItemId: 710,
    tracks: [
      { trackId: 710, title: "Free", position: 1, itemId: 1710, providerTrackId: "free" },
    ],
  });
  seedRelease({
    editionId: 72,
    releaseItemId: 720,
    tracks: [
      { trackId: 720, title: "Later", position: 1, itemId: 1720, providerTrackId: "later" },
    ],
  });
  const library = db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number };
  const monitor = db.prepare(`
    INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, reason, curation_version)
    VALUES (?, ?, 'auto', 'fixture', 1)
  `);
  monitor.run(library.id, 70);
  monitor.run(library.id, 71);
  db.prepare(`
    INSERT INTO AcquisitionPlans (
      id, library_id, edition_id, provider, composition, download_mode, state,
      plan_key, coverage, target_track_count, planner_version, policy_hash, computed_at
    ) VALUES (?, ?, 70, 'tidal', 'single_source', 'album', 'current', 'owned-70', 1, 1, 3, 'owned', CURRENT_TIMESTAMP)
  `).run(7001, library.id);
  db.prepare(`
    INSERT INTO commands (name, payload, status)
    VALUES ('DownloadAlbum', ?, 'started')
  `).run(JSON.stringify({ acquisitionPlanId: 7001 }));

  const running = runStoredMatcherReplay(20);
  while (matcherVersion(720) !== PROVIDER_TRACK_MATCHER_VERSION) await sleep(5);
  assert.equal(matcherVersion(710), PROVIDER_TRACK_MATCHER_VERSION);
  assert.equal(matcherVersion(700), 4);

  db.prepare("DELETE FROM commands WHERE json_extract(payload, '$.acquisitionPlanId') = 7001").run();
  await running;
  assert.equal(matcherVersion(700), PROVIDER_TRACK_MATCHER_VERSION);
});

test("a karaoke release matched long ago no longer stands in for the album, and the artist's own one stays", async () => {
  const track = (n: number) => [{ trackId: n, title: "Song", position: 1, itemId: n + 1, providerTrackId: `k-${n}` }];
  seedRelease({ editionId: 801, releaseItemId: 8010, tracks: track(8100) });
  seedRelease({ editionId: 802, releaseItemId: 8020, tracks: track(8200) });
  db.prepare("UPDATE ProviderItems SET title = 'Album 801 (Originally Performed by Replay) [Karaoke Version]' WHERE id = 8010").run();
  db.prepare("UPDATE ProviderItems SET title = 'Karaoke 802' WHERE id = 8020").run();
  db.prepare("UPDATE AlbumEditions SET title = 'Karaoke 802' WHERE id = 802").run();
  db.prepare("UPDATE ProviderTrackMatches SET matcher_version = ? WHERE provider_edition_match_id IN (8010, 8020)").run(PROVIDER_TRACK_MATCHER_VERSION);
  db.prepare("INSERT INTO Recordings (id, mbid, title) VALUES (8101, 'rec-relinked', 'Song')").run();
  db.prepare("UPDATE Tracks SET recording_mbid = 'rec-relinked' WHERE id = 8100").run();

  await dropImitatingReleases("somebody-else");
  assert.equal(db.prepare("SELECT match_state FROM ProviderEditionMatches WHERE edition_id = 801").pluck().get(), "accepted");

  await dropImitatingReleases("artist-replay");

  assert.deepEqual(db.prepare(`
    SELECT edition_id, match_state, (SELECT COUNT(*) FROM ProviderTrackMatches t WHERE t.provider_edition_match_id = m.id) AS tracks
    FROM ProviderEditionMatches m WHERE edition_id IN (801, 802) ORDER BY edition_id
  `).all(), [
    { edition_id: 801, match_state: "rejected", tracks: 0 },
    { edition_id: 802, match_state: "accepted", tracks: 1 },
  ]);
});

test("a finished replay is remembered: the next start reads no matches", async (t) => {
  const prepared: string[] = [];
  const prepare = Database.prototype.prepare;
  t.mock.method(Database.prototype, "prepare", function (this: Database.Database, sql: string) {
    prepared.push(sql);
    return prepare.call(this, sql);
  });
  await runStoredMatcherReplay();
  assert.ok(prepared.length > 0);
  assert.deepEqual(prepared.filter((sql) => sql.includes("Matches")), []);
});

test("a version-only replay bumps the plan hash without rebuilding it", async () => {
  seedRelease({
    editionId: 80,
    releaseItemId: 800,
    tracks: [
      { trackId: 800, title: "Steady", position: 1, itemId: 1800, providerTrackId: "steady" },
    ],
  });
  db.prepare(`
    INSERT INTO ProviderItemAudioVariants (id, provider_item_id, variant_key, quality_class, availability)
    VALUES (1800, 1800, 'lossless', 'lossless', 'available')
  `).run();
  const library = db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number };
  db.prepare(`
    INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, reason, curation_version)
    VALUES (?, 80, 'auto', 'fixture', 1)
  `).run(library.id);
  const { AcquisitionPlanningService, ACQUISITION_PLANNER_VERSION, getAcquisitionProviderPriority } = await import("./acquisition-planning-service.js");
  const planner = new AcquisitionPlanningService(db);
  const planId = planner.compute({
    libraryId: library.id,
    editionId: 80,
    providerPriority: getAcquisitionProviderPriority(),
    plannerVersion: ACQUISITION_PLANNER_VERSION,
  });
  assert.ok(planId);
  const before = db.prepare(`
    SELECT id, policy_hash, computed_at FROM AcquisitionPlans WHERE id = ?
  `).get(planId) as { id: number; policy_hash: string; computed_at: string };
  const tracksBefore = db.prepare(`
    SELECT id FROM AcquisitionPlanTracks WHERE plan_id = ? ORDER BY id
  `).all(planId);

  await replayReleases(staleReleaseIds());
  assert.equal(matcherVersion(800), PROVIDER_TRACK_MATCHER_VERSION);
  const after = db.prepare(`
    SELECT id, policy_hash, computed_at, state FROM AcquisitionPlans WHERE id = ?
  `).get(planId) as { id: number; policy_hash: string; computed_at: string; state: string };
  assert.equal(after.id, before.id);
  assert.equal(after.state, "current");
  assert.equal(after.computed_at, before.computed_at);
  assert.notEqual(after.policy_hash, before.policy_hash);
  assert.deepEqual(
    db.prepare("SELECT id FROM AcquisitionPlanTracks WHERE plan_id = ? ORDER BY id").all(planId),
    tracksBefore,
  );

  planner.compute({
    libraryId: library.id,
    editionId: 80,
    providerPriority: getAcquisitionProviderPriority(),
    plannerVersion: ACQUISITION_PLANNER_VERSION,
  });
  assert.equal(
    (db.prepare("SELECT computed_at FROM AcquisitionPlans WHERE id = ?").get(planId) as { computed_at: string }).computed_at,
    before.computed_at,
  );

  db.prepare(`
    UPDATE ProviderItemAudioVariants
    SET quality_class = 'hires-lossless', variant_key = 'hires'
    WHERE id = 1800
  `).run();
  planner.compute({
    libraryId: library.id,
    editionId: 80,
    providerPriority: getAcquisitionProviderPriority(),
    plannerVersion: ACQUISITION_PLANNER_VERSION,
  });
  const rebuilt = db.prepare(`
    SELECT computed_at FROM AcquisitionPlans WHERE library_id = ? AND edition_id = 80 ORDER BY rank LIMIT 1
  `).get(library.id) as { computed_at: string } | undefined;
  assert.ok(rebuilt);
  assert.notEqual(rebuilt.computed_at, before.computed_at);
});

test("a replay renews the plan of another edition that takes its songs from the release", async () => {
  seedRelease({
    editionId: 2991,
    releaseItemId: 29910,
    tracks: [
      { trackId: 29911, title: "Shared", position: 1, itemId: 291911, providerTrackId: "shared" },
      { trackId: 29912, title: "Gone", position: 2, itemId: 291912, providerTrackId: "gone" },
    ],
  });
  db.exec(`
    INSERT INTO AlbumEditions (id, mbid, release_group_id, title, release_group_mbid, artist_mbid)
    SELECT 2990, 'edition-2990', release_group_id, 'Best of', release_group_mbid, artist_mbid FROM AlbumEditions WHERE id = 2991;
    INSERT INTO Tracks (id, mbid, album_edition_id, recording_id, medium_position, position, title, length_ms, release_mbid, recording_mbid)
    VALUES (29901, 'track-29901', 2990, 29911, 1, 1, 'Shared', 180000, 'edition-2990', 'rec-29911');
    INSERT INTO ProviderItemAudioVariants (provider_item_id, variant_key, quality_class, availability)
    VALUES (291911, 'lossless', 'lossless', 'available');
    INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, reason, curation_version)
    SELECT id, 2990, 'auto', 'fixture', 1 FROM Libraries WHERE name = 'Stereo';
  `);
  const { AcquisitionPlanningService, ACQUISITION_PLANNER_VERSION, getAcquisitionProviderPriority } = await import("./acquisition-planning-service.js");
  const libraryId = db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").pluck().get() as number;
  assert.ok(new AcquisitionPlanningService(db).compute({
    libraryId, editionId: 2990, providerPriority: getAcquisitionProviderPriority(), plannerVersion: ACQUISITION_PLANNER_VERSION,
  }));
  db.exec(`
    UPDATE ProviderItems SET title = 'Something else', duration_ms = 400000 WHERE id = 291912;
    UPDATE ProviderEditionMembers SET contextual_title = 'Something else', contextual_duration_ms = 400000 WHERE id = 29912;
  `);

  await replayReleases(staleReleaseIds());

  assert.deepEqual(db.prepare(`
    SELECT plan.state, item.provider_id FROM AcquisitionPlans plan
    JOIN AcquisitionPlanTracks planned ON planned.plan_id = plan.id
    JOIN ProviderTrackMatches match ON match.id = planned.provider_track_match_id
    JOIN ProviderItems item ON item.id = match.provider_track_item_id
    WHERE plan.edition_id = 2990
  `).all(), [{ state: "current", provider_id: "shared" }]);
});

test("artist rematch defers an in-use release and commits its neighbour", async () => {
  seedRelease({
    editionId: 90,
    releaseItemId: 900,
    tracks: [
      { trackId: 900, title: "Held", position: 1, itemId: 1900, providerTrackId: "held" },
    ],
  });
  seedRelease({
    editionId: 91,
    releaseItemId: 910,
    tracks: [
      { trackId: 910, title: "Open", position: 1, itemId: 1910, providerTrackId: "open" },
    ],
  });
  const library = db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number };
  const monitor = db.prepare(`
    INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, reason, curation_version)
    VALUES (?, ?, 'auto', 'fixture', 1)
  `);
  monitor.run(library.id, 90);
  monitor.run(library.id, 91);
  db.prepare(`
    INSERT INTO AcquisitionPlans (
      id, library_id, edition_id, provider, composition, download_mode, state,
      plan_key, coverage, target_track_count, planner_version, policy_hash, computed_at
    ) VALUES (9001, ?, 90, 'tidal', 'single_source', 'album', 'current', 'held-90', 1, 1, 3, 'held', CURRENT_TIMESTAMP)
  `).run(library.id);
  db.prepare(`
    INSERT INTO commands (name, payload, status)
    VALUES ('DownloadAlbum', ?, 'started')
  `).run(JSON.stringify({ acquisitionPlanId: 9001 }));
  const { RefreshAlbumService } = await import("./refresh-album-service.js");

  assert.equal(await RefreshAlbumService.rematchStoredProviderRelease("tidal", "release-900"), false);
  assert.equal(matcherVersion(900), 4);
  assert.ok(await RefreshAlbumService.rematchStoredProviderRelease("tidal", "release-910"));
  assert.equal(matcherVersion(910), PROVIDER_TRACK_MATCHER_VERSION);
  assert.equal(matcherVersion(900), 4);

  db.prepare("DELETE FROM commands WHERE json_extract(payload, '$.acquisitionPlanId') = 9001").run();
  assert.ok(await RefreshAlbumService.rematchStoredProviderRelease("tidal", "release-900"));
  assert.equal(matcherVersion(900), PROVIDER_TRACK_MATCHER_VERSION);
});

test("a refresh writes nothing for a release that still matches the same, and notices a new track on the edition", async () => {
  seedRelease({
    editionId: 95,
    releaseItemId: 950,
    tracks: [{ trackId: 950, title: "Same", position: 1, itemId: 1950, providerTrackId: "same" }],
  });
  const { RefreshAlbumService } = await import("./refresh-album-service.js");
  const rematch = () => RefreshAlbumService.rematchStoredProviderRelease("tidal", "release-950");
  const changes = () => db.prepare("SELECT total_changes()").pluck().get();
  assert.equal(await rematch(), true, "an old matcher version is brought up to date");

  const before = changes();
  assert.equal(await rematch(), false);
  assert.equal(changes(), before);

  db.prepare("INSERT INTO Recordings (id, mbid, title, length_ms, is_video) VALUES (951, 'rec-951', 'Bonus', 90000, 0)").run();
  db.prepare(`
    INSERT INTO Tracks (id, mbid, album_edition_id, recording_id, medium_position, position, title, length_ms, release_mbid, recording_mbid)
    VALUES (951, 'track-951', 95, 951, 1, 2, 'Bonus', 90000, 'rel-95', 'rec-951')
  `).run();
  assert.equal(await rematch(), true);
  assert.deepEqual(
    db.prepare("SELECT relation, target_track_count FROM ProviderEditionMatches WHERE id = 950").get(),
    { relation: "source_subset", target_track_count: 2 },
  );
});
