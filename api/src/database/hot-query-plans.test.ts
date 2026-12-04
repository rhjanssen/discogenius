import assert from "node:assert/strict";
import { after, test } from "node:test";
import {
  closeActiveSchemaDb,
  openActiveSchemaDb,
  prepareActiveSchemaEnv,
} from "../test-support/active-schema-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("hot-query-plans");
const { db, dbModule } = await openActiveSchemaDb();
after(() => closeActiveSchemaDb(dbModule, tempDir));

interface HotQueryCase {
  name: string;
  sql: string;
  params: unknown[];
  /** Optional index/primary-key substring expected in the EXPLAIN plan. */
  expectIndex?: RegExp;
}

function explainQueryPlan(sql: string, params: unknown[]): string {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
  return rows.map((row) => row.detail).join("\n");
}

function assertNoFullTableScan(plan: string, label: string, expectIndex?: RegExp): void {
  assert.doesNotMatch(
    plan,
    /\bSCAN\b/i,
    `${label} regressed to a full table scan:\n${plan}`,
  );
  assert.match(
    plan,
    /\bSEARCH\b/i,
    `${label} did not use an indexed SEARCH:\n${plan}`,
  );
  if (expectIndex) {
    assert.match(
      plan,
      expectIndex,
      `${label} did not use expected index ${expectIndex}:\n${plan}`,
    );
  }
}

test("EXPLAIN-plan guard rejects a full table scan (negative control)", () => {
  // Querying an unindexed column forces a SCAN; verify the assertion catches it.
  const scanPlan = explainQueryPlan("SELECT id FROM TrackFiles WHERE bitrate = ?", [320]);
  assert.throws(
    () => assertNoFullTableScan(scanPlan, "unindexed bitrate scan"),
    /full table scan/i,
  );
});

const SCAN_HOT_QUERIES: HotQueryCase[] = [
  {
    name: "TrackFiles by file_path (linkedLibraryPathExists / indexNewFiles)",
    sql: "SELECT id FROM TrackFiles WHERE file_path = ? LIMIT 1",
    params: ["/music/Artist/Album/01.flac"],
    expectIndex: /idx_track_files_path/i,
  },
  {
    name: "TrackFiles by canonical_artist_mbid",
    sql: "SELECT id, file_path, file_size FROM TrackFiles WHERE canonical_artist_mbid = ?",
    params: ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"],
    expectIndex: /idx_track_files_canonical_artist/i,
  },
  {
    name: "TrackFiles by recording_id",
    sql: "SELECT id, file_path FROM TrackFiles WHERE recording_id = ?",
    params: [1],
    expectIndex: /idx_track_files_recording_id/i,
  },
  {
    name: "TrackFiles by track_id",
    sql: "SELECT id, file_path FROM TrackFiles WHERE track_id = ?",
    params: [1],
    expectIndex: /idx_track_files_track_id/i,
  },
  {
    name: "UnmappedFiles by file_path (scan:clear-unmapped)",
    sql: "SELECT id FROM UnmappedFiles WHERE file_path = ?",
    params: ["/music/Artist/Album/01.flac"],
  },
  {
    name: "UnmappedFiles paginated cursor scan (pruneUnmappedFiles)",
    sql: "SELECT id, file_path, relative_path, library_root FROM UnmappedFiles WHERE id > ? ORDER BY id LIMIT 100",
    params: [0],
  },
  {
    name: "ExtraFiles by artist_id",
    sql: "SELECT id, file_path FROM ExtraFiles WHERE artist_id = ?",
    params: ["1"],
    expectIndex: /idx_extra_files_artist/i,
  },
  {
    name: "ExtraFiles by file_path",
    sql: "SELECT id FROM ExtraFiles WHERE file_path = ? LIMIT 1",
    params: ["/music/Artist/Album/cover.jpg"],
  },
  {
    name: "LibraryArtists by artist_metadata_id",
    sql: "SELECT id, library_id, path FROM LibraryArtists WHERE artist_metadata_id = ?",
    params: [1],
  },
  {
    name: "LibraryArtists by path (root inventory / artist lookup)",
    sql: "SELECT library_id FROM LibraryArtists WHERE path = ?",
    params: ["Artist"],
  },
];

const CREDIT_AND_TAG_HOT_QUERIES: HotQueryCase[] = [
  {
    name: "TrackArtistCredits by track_id",
    sql: "SELECT artist_id, credited_name, join_phrase FROM TrackArtistCredits WHERE track_id = ? ORDER BY ordinal",
    params: [1],
  },
  {
    name: "RecordingArtistCredits by recording_id",
    sql: "SELECT artist_id, credited_name, join_phrase FROM RecordingArtistCredits WHERE recording_id = ? ORDER BY ordinal",
    params: [1],
  },
  {
    name: "Tracks by album_edition_id",
    sql: "SELECT id, recording_id, medium_position, position, title FROM Tracks WHERE album_edition_id = ?",
    params: [1],
  },
  {
    name: "Tracks by recording_id",
    sql: "SELECT id, album_edition_id FROM Tracks WHERE recording_id = ?",
    params: [1],
    expectIndex: /idx_tracks_recording_release/i,
  },
  {
    name: "Tracks by mbid",
    sql: "SELECT id, album_edition_id, recording_id FROM Tracks WHERE mbid = ?",
    params: ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"],
  },
  {
    name: "Recordings by mbid",
    sql: "SELECT id, title FROM Recordings WHERE mbid = ?",
    params: ["bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"],
  },
  {
    name: "AlbumEditions by release_group_id",
    sql: "SELECT id, mbid, title FROM AlbumEditions WHERE release_group_id = ?",
    params: [1],
    expectIndex: /idx_album_releases_release_group_id/i,
  },
  {
    name: "AlbumEditions by mbid",
    sql: "SELECT id, release_group_id FROM AlbumEditions WHERE mbid = ?",
    params: ["cccccccc-cccc-4ccc-8ccc-cccccccccccc"],
  },
  {
    name: "Albums by artist_metadata_id",
    sql: "SELECT id, mbid, title FROM Albums WHERE artist_metadata_id = ?",
    params: [1],
    expectIndex: /idx_albums_artist_metadata_id/i,
  },
  {
    name: "Albums by mbid",
    sql: "SELECT id, artist_metadata_id, title FROM Albums WHERE mbid = ?",
    params: ["dddddddd-dddd-4ddd-8ddd-dddddddddddd"],
  },
];

const REFRESH_HOT_QUERIES: HotQueryCase[] = [
  {
    name: "ProviderItems by (provider, entity_type, provider_id)",
    sql: "SELECT id, title FROM ProviderItems WHERE provider = ? AND entity_type = ? AND provider_id = ?",
    params: ["tidal", "album", "123456"],
    expectIndex: /idx_provider_items_type|sqlite_autoindex_ProviderItems/i,
  },
  {
    name: "ProviderItems by (provider_id, entity_type)",
    sql: "SELECT id, provider FROM ProviderItems WHERE provider_id = ? AND entity_type = ?",
    params: ["123456", "album"],
    expectIndex: /idx_provider_items_provider_id/i,
  },
  {
    name: "ProviderEditionMatches by edition_id",
    sql: "SELECT id, provider_edition_item_id, match_state FROM ProviderEditionMatches WHERE edition_id = ?",
    params: [1],
  },
  {
    name: "ProviderEditionMatches by provider_edition_item_id",
    sql: "SELECT id, edition_id, match_state FROM ProviderEditionMatches WHERE provider_edition_item_id = ?",
    params: [1],
  },
  {
    name: "ProviderTrackMatches by recording_id",
    sql: "SELECT id, provider_track_item_id, match_state FROM ProviderTrackMatches WHERE recording_id = ?",
    params: [1],
  },
  {
    name: "ProviderTrackMatches by provider_track_item_id",
    sql: "SELECT id, recording_id, match_state FROM ProviderTrackMatches WHERE provider_track_item_id = ?",
    params: [1],
  },
  {
    name: "ProviderEditionMembers by provider_edition_item_id",
    sql: "SELECT member_item_id, medium_position, position FROM ProviderEditionMembers WHERE provider_edition_item_id = ?",
    params: [1],
  },
  {
    name: "ProviderEditionMembers by member_item_id",
    sql: "SELECT provider_edition_item_id FROM ProviderEditionMembers WHERE member_item_id = ?",
    params: [1],
  },
  {
    name: "LibraryAlbums by (library_id, release_group_id)",
    sql: "SELECT library_id, release_group_id FROM LibraryAlbums WHERE library_id = ? AND release_group_id = ?",
    params: [1, 1],
  },
  {
    name: "LibraryEditions by (library_id, edition_id)",
    sql: "SELECT library_id, edition_id FROM LibraryEditions WHERE library_id = ? AND edition_id = ?",
    params: [1, 1],
  },
  {
    name: "ArtistStatistics by artist_metadata_id",
    sql: "SELECT artist_metadata_id, library_id FROM ArtistStatistics WHERE artist_metadata_id = ?",
    params: [1],
    expectIndex: /idx_artist_statistics_metadata/i,
  },
];

const QUEUE_HOT_QUERIES: HotQueryCase[] = [
  {
    name: "commands live status lookup (queued/started)",
    sql: "SELECT id, name, status FROM commands WHERE status IN ('queued', 'started')",
    params: [],
  },
  {
    name: "commands by (name, status)",
    sql: "SELECT id, status FROM commands WHERE name = ? AND status = ?",
    params: ["RefreshArtist", "queued"],
  },
  {
    name: "DownloadQueue by command_id",
    sql: "SELECT id, plan_id FROM DownloadQueue WHERE command_id = ?",
    params: [1],
  },
  {
    name: "DownloadQueue by plan_id",
    sql: "SELECT id, command_id FROM DownloadQueue WHERE plan_id = ?",
    params: [1],
  },
  {
    name: "DownloadQueue unclaimed order",
    sql: "SELECT id FROM DownloadQueue INDEXED BY idx_download_queue_unclaimed_order WHERE command_id IS NULL AND (queue_order, id) > (?, ?) ORDER BY queue_order, id LIMIT 40",
    params: [0, 0],
    expectIndex: /idx_download_queue_unclaimed_order/i,
  },
  {
    name: "AcquisitionPlans by (library_id, edition_id)",
    sql: "SELECT id, provider FROM AcquisitionPlans WHERE library_id = ? AND edition_id = ?",
    params: [1, 1],
  },
  {
    name: "AcquisitionPlanTracks by plan_id",
    sql: "SELECT id, track_id, provider_track_match_id FROM AcquisitionPlanTracks WHERE plan_id = ?",
    params: [1],
  },
];

test("scan hot queries use indexes and avoid full table scans", () => {
  for (const query of SCAN_HOT_QUERIES) {
    const plan = explainQueryPlan(query.sql, query.params);
    assertNoFullTableScan(plan, query.name, query.expectIndex);
  }
});

test("credit and tag lookup hot queries use indexes and avoid full table scans", () => {
  for (const query of CREDIT_AND_TAG_HOT_QUERIES) {
    const plan = explainQueryPlan(query.sql, query.params);
    assertNoFullTableScan(plan, query.name, query.expectIndex);
  }
});

test("refresh hot queries use indexes and avoid full table scans", () => {
  for (const query of REFRESH_HOT_QUERIES) {
    const plan = explainQueryPlan(query.sql, query.params);
    assertNoFullTableScan(plan, query.name, query.expectIndex);
  }
});

test("queue hot queries use indexes and avoid full table scans", () => {
  for (const query of QUEUE_HOT_QUERIES) {
    const plan = explainQueryPlan(query.sql, query.params);
    assertNoFullTableScan(plan, query.name, query.expectIndex);
  }
});
