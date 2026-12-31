import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import Database from "better-sqlite3";
import { closeActiveSchemaDb, openActiveSchemaDb, prepareActiveSchemaEnv } from "../test-support/active-schema-fixture.js";
import { seedSelectedAcquisitionPlan } from "../test-support/acquisition-plan-fixture.js";
import { seedAcceptedProviderTrackMatch, seedCanonicalAlbum } from "../test-support/normalized-provider-fixtures.js";

// The planner statistics are the fixed rows of ensurePlannerStatistics, so these
// are the plans of every installation.
const { tempDir } = prepareActiveSchemaEnv("hot-query-plans");
const musicRoot = path.join(tempDir, "music");
fs.mkdirSync(musicRoot, { recursive: true });
process.env.DISCOGENIUS_MUSIC_PATH = musicRoot;
const { db, dbModule } = await openActiveSchemaDb();
after(() => closeActiveSchemaDb(dbModule, tempDir));

const { DiskScanService } = await import("../services/mediafiles/library-scan.js");
const { RefreshArtistService } = await import("../services/music/refresh-artist-service.js");
const { ArtistStatisticsService } = await import("../services/music/artist-statistics-service.js");
const { CurationService } = await import("../services/music/curation-service.js");
const { LibraryCurationService } = await import("../services/music/library-curation-service.js");
const { UpgraderService } = await import("../services/mediafiles/upgrader.js");
const { DownloadMissingService } = await import("../services/music/download-missing-service.js");
const { AudioTagService, readTrackArtistCreditNames, readRecordingArtistCreditNames } = await import("../services/mediafiles/audio-tag-service.js");
const { CommandQueueManager } = await import("../services/commands/command-queue-manager.js");
const { CommandNames } = await import("../services/commands/command-names.js");
const { servarrMetadata } = await import("../services/metadata/servarr-metadata.js");
const { catalogProviderRegistry } = await import("../services/catalog/index.js");
const { getTrackDetail } = await import("../services/music/track-query-service.js");
const { listAlbums, listTracks } = await import("../test-support/library-lists.js");
const { listVideos, getVideoDetail, getAlbumAssociatedVideos } = await import("../services/music/video-query-service.js");
const { ProviderArtistIdentityService } = await import("../services/metadata/provider-artist-identity-service.js");
const { replayReleases, staleReleaseIds } = await import("../services/music/matcher-replay-service.js");
const { readLibraryStats } = await import("../services/music/library-stats-reader.js");
const { DownloadQueueQueryService } = await import("../services/download/download-queue-query-service.js");
const { AlbumQueryService } = await import("../services/music/album-query-service.js");
const { ArtistQueryService } = await import("../services/music/artist-query-service.js");
const { collectHealthDiagnosticsSnapshot } = await import("../services/commands/health.js");
const { listReleaseGroupAlbumOfferCandidates } = await import("../services/providers/provider-editorial-text.js");
const {
  listRankedAlbumOffers, listRankedAlbumTrackOffers, listRankedTrackOffers, listRankedVideoOffers,
} = await import("../services/download/download-offer-fallback.js");
const { resolveProviderPreviewTrackForCanonicalTrack } = await import("../services/metadata/provider-track-resolver.js");
const { countReleaseTracks } = await import("../services/mediafiles/organizer.js");
const { listMissingEditions } = await import("../services/music/missing-editions-service.js");
const { recordProviderAuthFailure, recordProviderAuthOk } = await import("../services/providers/provider-auth-state.js");
const { ArtworkMutationJournal } = await import("../services/metadata/artwork-mutation-journal.js");
const { getLyricsForProviderMedia } = await import("../services/extras/lyrics/lyric-service.js");
const { DownloadWaitQueue } = await import("../services/download/download-wait-queue.js");
const { getExistingLibraryFiles } = await import("../services/download/download-recovery.js");
const { classifyUnmonitoredFiles } = await import("../services/mediafiles/unmonitored-file-policy.js");

seedCanonicalAlbum(db, {
  artistMbid: "plan-artist", artistName: "Plan Artist", releaseGroupMbid: "plan-rg-unmonitored", releaseMbid: "plan-release-unmonitored",
  tracks: [{ trackMbid: "plan-track-2", recordingMbid: "plan-recording-2", position: 1 }],
});
seedCanonicalAlbum(db, {
  artistMbid: "plan-artist", artistName: "Plan Artist", releaseGroupMbid: "plan-rg", releaseMbid: "plan-release",
  tracks: [{ trackMbid: "plan-track", recordingMbid: "plan-recording", position: 1 }],
});
seedAcceptedProviderTrackMatch(db, {
  provider: "tidal", providerEditionId: "plan-provider-album", providerTrackId: "plan-provider-track", releaseMbid: "plan-release", trackMbid: "plan-track",
});
const artistId = String((db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = 'plan-artist'").get() as { id: number }).id);
const libraryId = (db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number }).id;
const edition = db.prepare("SELECT id, release_group_id FROM AlbumEditions WHERE mbid = 'plan-release'").get() as { id: number; release_group_id: number };
db.prepare("INSERT INTO LibraryArtists (library_id, artist_metadata_id, policy, path) VALUES (?, ?, 'all', 'Plan Artist')").run(libraryId, artistId);
db.prepare("INSERT INTO LibraryAlbums (library_id, release_group_id, selection_mode, curation_version) VALUES (?, ?, 'auto', 1)").run(libraryId, edition.release_group_id);
db.prepare("INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, curation_version) VALUES (?, ?, 'auto', 1)").run(libraryId, edition.id);

db.prepare(`INSERT INTO DownloadQueue (ref_key, media_kind, command_name, provider, title, queue_order)
  VALUES ('plan-waiting', 'album', 'DownloadAlbum', 'tidal', 'Waiting', 1)`).run();

/** Per-library configuration, singleton state rows and changes in progress; scanning them is cheaper than an index. */
const SMALL_TABLES = new Set([
  "Libraries",
  "config",
  "quality_profiles",
  "scheduled_tasks",
  "ProviderAuthState",
  "LibraryFileCounters",
  "FileMutationJournal",
  "LibraryCleanupJournal",
  "ArtworkMutationJournal",
  "sqlite_master",
  "sqlite_stat1",
]);

/**
 * Full scans these hot paths do today, measured for issue #208. Each is a
 * finding for the Phase 1 fixes. A fix must delete its entry: the test fails
 * when a listed scan no longer happens, and when an unlisted one appears.
 */
const KNOWN_FULL_SCANS: Array<{ path: string; table: string; sql: RegExp; why: string }> = [
  ...([
    ["start", "LibraryVideos", "Libraries"],
    ["start", "LibraryUserExclusions", "Libraries"],
    ["refresh", "LibraryCurationOutcomes", "Albums"],
    ["refresh", "LibraryUserExclusions", "AlbumEditions"],
  ] as const).map(([path, table, parent]) => ({
    path, table, sql: new RegExp(`^INSERT INTO ${parent} \\(`),
    why: `The ${parent} upsert compiles the ${table} foreign-key child check, and that child column has no leading index. `
      + "SQLite runs a parent-insert child check only while deferred FK violations are outstanding, so this one is in the plan but not run today.",
  })),
  { path: "queue", table: "commands", sql: /GROUP BY name, status/,
    why: "Queue stats count every command row, history included." },
  { path: "download queue", table: "commands", sql: /FROM commands jq INDEXED BY idx_commands_download_history/,
    why: "Ordered walk over the finished downloads, newest first, that stops at a full page." },
  { path: "finished commands", table: "commands", sql: /INDEXED BY idx_commands_finished/,
    why: "Ordered walk over the finished commands, newest first, that stops at a full page." },
  { path: "track list", table: "Albums", sql: /FROM Albums release_group INDEXED BY idx_albums_release_date.*LIMIT \? OFFSET \?/,
    why: "Ordered top-K index walk over idx_albums_release_date stops as soon as LIMIT rows are produced." },
  { path: "track list", table: "LibraryAlbums", sql: /SELECT release_group_id FROM LibraryAlbums/,
    why: "A list beyond the library adds the library's own albums to those of the monitored artists." },
  { path: "library stats", table: "LibraryArtists", sql: /FROM LibraryArtists library_artist/,
    why: "Counts every followed artist, one index row each." },
  { path: "library stats", table: "LibraryAlbums", sql: /FROM LibraryAlbums library_album/,
    why: "Counts every monitored album, one index row each." },
  { path: "library stats", table: "LibraryVideos", sql: /FROM LibraryVideos selected/,
    why: "Counts every monitored video." },
  { path: "missing editions", table: "Albums", sql: /FROM Albums album INDEXED BY idx_albums_release_date/,
    why: "Ordered walk over idx_albums_release_date that stops at a full page." },
  ...(["idx_albums_popularity", "idx_albums_release_date"] as const).map((index) => ({
    path: "album list", table: "Albums", sql: new RegExp(`FROM Albums rg INDEXED BY ${index}`),
    why: `Ordered walk over ${index} that stops at a full page.`,
  })),
  { path: "video list", table: "Recordings", sql: /FROM Recordings recording INDEXED BY idx_recordings_video_/,
    why: "Ordered walk over the videos that stops at a full page." },
  { path: "album list", table: "LibraryAlbums", sql: /FROM LibraryAlbums library_group/,
    why: "The album ids of the library, read once from an index." },
  { path: "unmatched artists", table: "ProviderItems", sql: /entity_type = 'artist' AND \(item\.checked_at IS NOT NULL/,
    why: "idx_provider_items_checked_artists only holds the artists that were checked." },
  { path: "download queue", table: "DownloadQueue", sql: /command_id IS NULL/,
    why: "The partial indexes on waiting downloads: counted without their rows, and listed in order until a full page." },
  { path: "artist list", table: "LibraryArtists", sql: /FROM LibraryArtists membership/,
    why: "Library artist list drives from LibraryArtists (not ArtistMetadata) via covering index." },
  { path: "system status", table: "TrackFiles", sql: /FROM TrackFiles INDEXED BY idx_track_files_damaged WHERE damage_reason IS NOT NULL/,
    why: "idx_track_files_damaged is a partial covering index holding only damaged files." },
];

/** Refresh writes the catalogue it fetched; the stub stands in for the network fetch only. */
async function refreshCatalog(): Promise<void> {
  const original = catalogProviderRegistry.getActive;
  catalogProviderRegistry.getActive = () => ({
    getArtist: async (mbid: string) => ({
      id: mbid, artistname: "Plan Artist", sortname: "Artist, Plan", type: "Group",
      images: [{ CoverType: "Poster", Url: "https://example.invalid/a.jpg" }],
      Albums: [{ Id: "plan-rg-2", Title: "Second", Type: "Album", SecondaryTypes: [], ReleaseDate: "2020-01-01" }],
    }),
    getReleaseGroupDetails: async (batch: string[]) => batch.map((id) => ({ releaseGroupMbid: id, detail: {
      id, title: "Second", artistid: "plan-artist", type: "Album", secondarytypes: [], releasedate: "2020-01-01", images: [],
      Releases: [{ Id: `${id}-release`, Title: "Second", Status: "Official", Country: ["GB"], ReleaseDate: "2020-01-01", TrackCount: 1,
        Media: [{ Position: 1, Format: "Digital", Name: "" }],
        Tracks: [{ Id: `${id}-track`, RecordingId: `${id}-recording`, TrackName: "One", TrackNumber: "1", TrackPosition: 1,
          MediumNumber: 1, DurationMs: 200_000 }] }],
    } })),
  }) as unknown as ReturnType<typeof original>;
  try {
    await servarrMetadata.syncArtist("plan-artist");
    await servarrMetadata.syncArtistReleaseGroups("plan-artist", ["plan-rg", "plan-rg-2"]);
  } finally {
    catalogProviderRegistry.getActive = original;
  }
}

const HOT_PATHS: Array<{ path: string; run: () => unknown }> = [
  { path: "start", run: () => dbModule.initDatabase() },
  { path: "refresh", run: refreshCatalog },
  { path: "search a provider for missing albums", run: () => {
    const nothing = { id: "tidal", searchReleaseGroup: async () => [] } as never;
    return RefreshArtistService["searchCanonicalCollaborationOffers"](nothing, "plan-artist", false);
  } },
  { path: "scan", run: () => DiskScanService.scan({ artistIds: [artistId], filter: "matched" }) },
  { path: "artist statistics", run: () => ArtistStatisticsService.refreshAsync([artistId]) },
  { path: "tags and credits", run: () => {
    readTrackArtistCreditNames("plan-track");
    readRecordingArtistCreditNames("plan-recording");
    AudioTagService.desiredManagedFingerprints([1]);
    AudioTagService.getRetagWorkIds({ artistId });
  } },
  { path: "curation", run: () => CurationService.processAll(artistId) },
  { path: "download missing", run: () => DownloadMissingService.queueMonitoredItems(artistId) },
  { path: "finished commands", run: () => CommandQueueManager.getHistory(50, 0) },
  { path: "queue", run: () => {
    const id = CommandQueueManager.push(CommandNames.RescanFolders, {});
    CommandQueueManager.getNextJobByTypes([CommandNames.RescanFolders]);
    CommandQueueManager.getTopPendingJobsByTypes([CommandNames.RescanFolders], 5);
    CommandQueueManager.claimForExecution(id, "plan-worker", 60_000);
    CommandQueueManager.listLive();
    CommandQueueManager.getStats();
    CommandQueueManager.complete(id, "plan-worker");
  } },
  { path: "track list", run: () => {
    for (const monitored of [undefined, true, false]) {
      listTracks({ limit: 50, offset: 0, monitored });
      listTracks({ limit: 50, offset: 0, monitored, search: "plan", downloaded: false, libraryFilter: "spatial" });
    }
  } },
  { path: "video list", run: () => {
    for (const sort of ["releaseDate", "name", "popularity", "scannedAt"]) listVideos({ limit: 50, offset: 0, sort, monitored: true });
    listVideos({ limit: 50, offset: 0, search: "plan", downloaded: true });
  } },
  { path: "unmatched artists", run: () => {
    ProviderArtistIdentityService.countUnmatched();
    ProviderArtistIdentityService.listUnmatched({ limit: 50, offset: 0 });
  } },
  { path: "matcher replay", run: () => replayReleases(staleReleaseIds()) },
  { path: "library stats", run: () => {
    readLibraryStats(db);
  } },
  { path: "missing editions", run: () => {
    listMissingEditions({ limit: 50, offset: 0 });
  } },
  { path: "download queue", run: () => {
    DownloadQueueQueryService.invalidateSnapshots();
    DownloadQueueQueryService.getQueue({ limit: 50, offset: 0 });
    DownloadQueueQueryService.getQueueHistory({ limit: 50, offset: 0 });
    DownloadQueueQueryService.getQueueHistory({ limit: 50, offset: 0, outcomes: ["failed"] });
  } },
  { path: "provider sign-in", run: async () => {
    await recordProviderAuthOk("tidal");
    await recordProviderAuthOk("tidal");
    await recordProviderAuthFailure("tidal", "expired");
    await recordProviderAuthFailure("tidal", "expired");
  } },
  { path: "lyrics of a track", run: async () => {
    await getLyricsForProviderMedia("plan-provider-track", "tidal", { network: false });
  } },
  { path: "artist list", run: () => {
    ArtistQueryService.listArtists({ limit: 50, offset: 0, sort: "name", dir: "asc" });
    ArtistQueryService.listArtists({ limit: 50, offset: 0, sort: "addedAt", dir: "desc" });
  } },
  { path: "album list", run: () => {
    listAlbums({ limit: 50, offset: 0, monitored: true, sort: "popularity" });
    listAlbums({ limit: 50, offset: 0, monitored: true, libraryFilter: "spatial", locked: false });
    listAlbums({ limit: 50, offset: 0, monitored: false });
  } },
  { path: "album page", run: async () => {
    await AlbumQueryService.getAlbumPage("plan-rg");
    await AlbumQueryService.getAlbumPage("plan-rg-unmonitored");
    listReleaseGroupAlbumOfferCandidates("plan-rg");
  } },
  { path: "download fallback and preview", run: async () => {
    const track = { trackMbid: "plan-track", recordingMbid: "plan-recording" };
    listRankedTrackOffers(track);
    listRankedAlbumOffers("plan-rg");
    listRankedAlbumTrackOffers({ ...track, provider: "tidal", providerAlbumId: "1" });
    listRankedVideoOffers("plan-recording");
    await resolveProviderPreviewTrackForCanonicalTrack({
      releaseGroupMbid: "plan-rg", canonicalTrackMbid: "plan-track", canonicalRecordingMbid: "plan-recording", provider: "tidal",
    });
  } },
  { path: "cover beside the music", run: () => {
    const staged = path.join(musicRoot, ".cover.staged");
    fs.writeFileSync(staged, "cover");
    ArtworkMutationJournal.prepare({ coverEntity: "Album", entityId: "plan-rg", coverType: "cover" }, path.join(musicRoot, "cover.jpg"), staged);
  } },
  { path: "album import", run: () => {
    countReleaseTracks("tidal", ["1", "2"]);
    for (const type of ["album", "track", "video"] as const) getExistingLibraryFiles(type, "1", "tidal", libraryId);
  } },
  { path: "songs that other artists already bring in", run: () => {
    const suspect = { libraryArtistId: 1, editionId: 1, releaseGroupId: 1, contributedUnitIds: [1] };
    new LibraryCurationService(db)["dropAlbumsForSongsOfOthers"](
      libraryId, [suspect] as never, [{ editionId: 1, attainableUnitIds: new Set([1, 2]) }] as never,
      new Map([[1, 1]]), new Map([[1, new Set([2])]]), new Set(), [1],
    );
  } },
  { path: "clean-up of unmonitored files", run: () => classifyUnmonitoredFiles(db, [1], { mode: "coverage", recordingIds: [1] }) },
  { path: "system status", run: () => {
    collectHealthDiagnosticsSnapshot();
  } },
];

async function captureStatements(run: () => unknown): Promise<Set<string>> {
  const statements = new Set<string>();
  const prepare = Database.prototype.prepare;
  const exec = Database.prototype.exec;
  Database.prototype.prepare = function (this: Database.Database, source: string) {
    statements.add(source);
    return prepare.call(this, source);
  } as typeof prepare;
  Database.prototype.exec = function (this: Database.Database, source: string) {
    if (!/\b(CREATE|DROP)\b/i.test(source)) {
      for (const sql of source.replace(/--.*$/gm, "").split(";")) if (sql.trim()) statements.add(sql);
    }
    return exec.call(this, source);
  } as typeof exec;
  try {
    await run();
  } finally {
    Database.prototype.prepare = prepare;
    Database.prototype.exec = exec;
  }
  return statements;
}

function explain(sql: string): string[] {
  const named = [...new Set([...sql.matchAll(/[@:$](\w+)/g)].map((match) => match[1]))];
  const statement = db.prepare(`EXPLAIN QUERY PLAN ${sql}`);
  for (let positional = 0; positional <= 400; positional += 1) {
    try {
      const args = named.length > 0 ? [Object.fromEntries(named.map((name) => [name, null]))] : Array(positional).fill(null);
      return (statement.all(...args) as Array<{ detail: string }>).map((row) => row.detail);
    } catch (error) {
      if (!(error instanceof RangeError) || named.length > 0) throw error;
    }
  }
  throw new Error(`Could not bind parameters for: ${sql}`);
}

/** The real table behind a plan alias, or null for a CTE or subquery (planned separately). */
function realTable(sql: string, plan: string[], alias: string): string | null {
  if (plan.some((step) => step === `CO-ROUTINE ${alias}` || step === `MATERIALIZE ${alias}`)) return null;
  const table = new RegExp(`(?:FROM|JOIN)\\s+(\\w+)\\s+(?:AS\\s+)?${alias}\\b`, "i").exec(sql)?.[1] ?? alias;
  const isCte = new RegExp(`\\b${table}\\s*(\\([^)]*\\))?\\s+AS\\s+(NOT\\s+)?(MATERIALIZED\\s+)?\\(`, "i").test(sql);
  return isCte ? null : table;
}

/** Real tables that a plan reads in full. Virtual tables are skipped. */
function fullScans(sql: string, plan: string[]): string[] {
  const tables: string[] = [];
  for (const detail of plan) {
    const target = /^SCAN (\w+)/.exec(detail)?.[1];
    if (!target || /VIRTUAL TABLE|CONSTANT ROW/.test(detail)) continue;
    const table = realTable(sql, plan, target);
    if (table && !SMALL_TABLES.has(table)) tables.push(table);
  }
  return tables;
}

/**
 * An index search that still reads most of the table: all files, editions or plans of a library,
 * all provider items of a type, or every waiting download. A plain list of the
 * library's own albums or editions is exempt.
 */
function wholeTableSearches(sql: string, plan: string[]): string[] {
  // The foreign-key checks of an insert only run while a violation is open.
  if (/^\s*INSERT/i.test(sql)) return [];
  return plan.filter((detail) => {
    if (/command_id IS NULL/.test(sql) && /^SEARCH .*\(command_id=\?\)/.test(detail)) return true;
    const [, target, columns] = /^SEARCH (\w+) USING .*\((library_id|entity_type|match_state|file_type|is_video|provider=\? AND entity_type)=\?\)/.exec(detail) ?? [];
    return columns && ["TrackFiles", ...(/\bJOIN\b/i.test(sql) ? ["LibraryAlbums", "LibraryEditions", "AcquisitionPlans", "SelectedAcquisitionPlans"] : []), "ProviderItems", "ProviderEditionMatches", "ProviderTrackMatches", "Recordings"]
      .includes(realTable(sql, plan, target) ?? "");
  });
}

/** Real tables SQLite indexes on the fly because no stored index fits the join. */
function automaticIndexes(sql: string, plan: string[]): string[] {
  return plan.flatMap((detail) => {
    const target = /^SEARCH (\w+) USING AUTOMATIC/.exec(detail)?.[1];
    const table = target ? realTable(sql, plan, target) : null;
    return table ? [table] : [];
  });
}

for (const { path: hotPath, run } of HOT_PATHS) {
  test(`${hotPath} hot queries read only through indexes, apart from the measured full scans`, async () => {
    const statements = await captureStatements(run);
    assert.ok(statements.size > 0, `${hotPath} prepared no SQL`);
    const known = KNOWN_FULL_SCANS.filter((entry) => entry.path === hotPath);
    const seen = new Set<(typeof known)[number]>();
    for (const sql of statements) {
      if (/^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|PRAGMA)\b/i.test(sql)) continue;
      const flat = sql.replace(/\s+/g, " ").trim();
      // An unfiltered existence probe stops at the first row.
      if (/^SELECT 1 FROM \w+ LIMIT 1$/i.test(flat)) continue;
      const plan = explain(sql);
      assert.deepEqual(automaticIndexes(sql, plan), [], `${hotPath}: automatic index\n${plan.join("\n")}\n${flat}`);
      assert.deepEqual(wholeTableSearches(sql, plan), [], `${hotPath}: index search over most of a table\n${plan.join("\n")}\n${flat}`);
      if (hotPath === "track list" || hotPath === "download queue") {
        assert.ok(
          !plan.some((step) => step.startsWith("MATERIALIZE ")),
          `${hotPath}: unexpected MATERIALIZE\n${plan.join("\n")}\n${flat}`,
        );
      }
      for (const table of fullScans(sql, plan)) {
        const entry = known.find((candidate) => candidate.table === table && candidate.sql.test(flat));
        assert.ok(entry, `${hotPath}: new full scan of ${table}\n${plan.join("\n")}\n${flat}`);
        seen.add(entry);
      }
    }
    for (const entry of known) {
      assert.ok(seen.has(entry), `${hotPath}: ${entry.table} is no longer fully scanned. Delete its KNOWN_FULL_SCANS entry.`);
    }
  });
}

test("the status of the active commands, read on the main thread, does not open their rows", async () => {
  const statements = await captureStatements(() => {
    CommandQueueManager.getLeaseMetrics({ types: [CommandNames.RefreshArtist, CommandNames.CurateArtist], noProgressMs: 60_000 });
  });
  const reads = [...statements].filter((sql) => /FROM commands/.test(sql) && /'queued'/.test(sql));
  assert.ok(reads.length > 0);
  for (const sql of reads) assert.match(explain(sql).join("\n"), /USING COVERING INDEX/);
});

test("a curation reads the user's own choices, not every monitored album", async () => {
  const statements = await captureStatements(() => CurationService.processAll(artistId));
  for (const [choice, index] of [
    [/decision = 'user'\) ORDER BY/, /idx_library_albums_user_decisions/],
    [/selection_mode = 'manual' ORDER BY/, /idx_library_editions_manual/],
  ]) {
    const reads = [...statements].filter((sql) => choice.test(sql));
    assert.equal(reads.length, 1);
    assert.match(explain(reads[0]).join("\n"), index);
  }
});

test("the check for better versions finds the plan of a track through that track", async () => {
  const statements = await captureStatements(() => UpgraderService.checkUpgrades(true));
  const lookups = [...statements].filter((sql) => /plan_track\.track_id = \?/.test(sql));
  assert.ok(lookups.length > 0);
  for (const sql of lookups) assert.deepEqual(wholeTableSearches(sql, explain(sql)), []);
});

test("queueing an album looks for its waiting row by plan, not through the whole queue", async () => {
  const libraryEditionId = db.prepare("SELECT id FROM LibraryEditions LIMIT 1").pluck().get() as number;
  const { id: planId } = seedSelectedAcquisitionPlan(db, { libraryEditionId, provider: "tidal", planKey: "plan-queue" });
  const statements = await captureStatements(() => DownloadWaitQueue.enqueue({
    mediaKind: "album", commandName: CommandNames.DownloadAlbum, planId, refKey: "plan-queue", payload: {},
  } as never));
  const lookups = [...statements].filter((sql) => /FROM AcquisitionPlans plan\s+CROSS JOIN DownloadQueue/.test(sql));
  assert.equal(lookups.length, 1);
  assert.match(explain(lookups[0]).join("\n"), /SEARCH plan [\s\S]*SEARCH queue USING INDEX idx_download_queue_plan/);
});

test("the side files of a deleted album are read by folder, not from every folder", async () => {
  const { LibraryFilesService } = await import("../services/mediafiles/library-files.js");
  const statements = await captureStatements(() => LibraryFilesService["releaseExtrasForDeletedTrackFiles"]({
    deletedTrackFileIds: [], storedFilePaths: ["/library/music/Gone/Album/1.flac"], linkedExtras: [],
  }));
  const reads = [...statements].filter((sql) => /FROM (MetadataFiles|LyricFiles|ExtraFiles)/.test(sql));
  assert.equal(reads.length, 3);
  for (const sql of reads) assert.match(explain(sql).join("\n"), /\(file_path>\? AND file_path<\?\)/);
});

test("whether a song is on a live album is read from one index of the tracks", async () => {
  const { liveAlbumOnlyRecordingSql } = await import("../services/music/live-performance-markers.js");
  const steps = explain(`SELECT ${liveAlbumOnlyRecordingSql("rec.id")} FROM Recordings rec WHERE rec.id = 1`)
    .filter((step) => / _t /.test(step));
  assert.equal(steps.length, 2);
  for (const step of steps) assert.match(step, /COVERING INDEX idx_tracks_recording_release/);
});

test("the size of an artist on disk is added up without opening every file row", async () => {
  const statements = await captureStatements(() => ArtistStatisticsService.refreshAsync([artistId]));
  const sizes = [...statements].filter((sql) => /SUM\(COALESCE\(file_size/.test(sql));
  assert.equal(sizes.length, 1);
  assert.match(explain(sizes[0]).join("\n"), /SEARCH TrackFiles USING COVERING INDEX/);
});

test("the albums and folders of an artist are read without opening every file row", async () => {
  const { libraryMetadataBackfillService } = await import("../services/mediafiles/library-metadata-backfill.js");
  const file = db.prepare(`
    INSERT INTO TrackFiles (library_id, artist_metadata_id, file_path, relative_path, filename, library_root, file_type, library_slot, extension)
    VALUES (?, ?, ?, 'folders.flac', 'folders.flac', 'music', 'track', 'stereo', 'flac')
  `).run(libraryId, artistId, path.join(musicRoot, "folders.flac")).lastInsertRowid;
  const statements = await captureStatements(() =>
    libraryMetadataBackfillService.fillMissingMetadataFiles(artistId, { repairMissingOnly: true }));
  db.prepare("DELETE FROM TrackFiles WHERE id = ?").run(file);
  const reads = [...statements].filter((sql) => /DISTINCT library_root|GROUP BY lf\.release_group_id/.test(sql));
  assert.equal(reads.length, 2);
  for (const sql of reads) assert.match(explain(sql).join("\n"), /USING COVERING INDEX idx_track_files_artist_metadata/);
});

test("the album that is labelled next is read by its folder, not from the whole library", async () => {
  const insert = db.prepare(`
    INSERT INTO TrackFiles (library_id, artist_metadata_id, file_path, relative_path, filename, library_root, file_type, library_slot, extension)
    VALUES (?, ?, ?, ?, ?, 'music', 'track', 'stereo', 'flac')
  `);
  for (const name of ["100%_Album/1.flac", "100%_Album/2.flac", "100%_Album/CD 2/1.flac", "Other/1.flac"]) {
    insert.run(libraryId, artistId, path.join(musicRoot, name), name, path.basename(name));
  }
  let next: ReturnType<typeof AudioTagService.nextScopeAlbum> = null;
  const statements = await captureStatements(() => { next = AudioTagService.nextScopeAlbum(1, 1, {}, true); });
  assert.equal(next!.ids.length, 2);
  const byFolder = [...statements].filter((sql) => /SELECT lf\.id AS id, lf\.file_path/.test(sql));
  assert.equal(byFolder.length, 1);
  assert.match(explain(byFolder[0]).join("\n"), /SEARCH lf USING INDEX idx_track_files_normalized_path/);
});

test("ArtistTopTracks recording_id lookups use idx_artist_top_tracks_recording in fresh and runtime schemas", async () => {
  const { createArtistTopTrackProjectionSchema } = await import("./schema/projections.js");
  assert.match(
    explain("SELECT DISTINCT recording_id FROM ArtistTopTracks WHERE recording_id IN (1, 2)").join("\n"),
    /SEARCH ArtistTopTracks USING COVERING INDEX idx_artist_top_tracks_recording/,
  );
  const isolated = new Database(":memory:");
  try {
    isolated.exec(`
      CREATE TABLE ArtistMetadata (id INTEGER PRIMARY KEY);
      CREATE TABLE Tracks (id INTEGER PRIMARY KEY);
      CREATE TABLE Recordings (id INTEGER PRIMARY KEY);
    `);
    createArtistTopTrackProjectionSchema(isolated);
    const plan = (isolated.prepare("EXPLAIN QUERY PLAN SELECT DISTINCT recording_id FROM ArtistTopTracks WHERE recording_id IN (1, 2)").all() as Array<{ detail: string }>)
      .map((row) => row.detail)
      .join("\n");
    assert.match(plan, /idx_artist_top_tracks_recording/);
  } finally {
    isolated.close();
  }
});

test("library stats stays on covering indexes without reading AlbumEditions or TrackFiles table heaps", async () => {
  const statements = await captureStatements(() => {
    readLibraryStats(db);
  });
  const statsSql = [...statements].find((sql) => /monitored_tracks/.test(sql));
  assert.ok(statsSql);
  const plan = explain(statsSql);
  const planText = plan.join("\n");
  assert.equal(plan.filter((line) => /MATERIALIZE audio_libraries/.test(line)).length, 1);
  assert.equal(plan.filter((line) => /MATERIALIZE monitored_albums/.test(line)).length, 1);
  assert.doesNotMatch(planText, /MATERIALIZE monitored_tracks/);
  assert.equal(plan.filter((line) => /SCAN monitored_tracks/.test(line)).length, 1);
  assert.equal(
    plan.filter((line) => /USE TEMP B-TREE FOR count\(DISTINCT\)/.test(line)).length,
    2,
    "monitored_tracks must not run 4 redundant COUNT(DISTINCT) temp B-tree sorts (only the 2 monitored_videos counts remain)",
  );
  assert.equal(
    plan.filter((line) => /USE TEMP B-TREE FOR GROUP BY/.test(line)).length,
    1,
    "monitored_tracks must sort once for GROUP BY and stream album aggregation without a second sort",
  );
  assert.match(planText, /SEARCH edition USING COVERING INDEX idx_album_releases_release_group_id/);
  assert.match(planText, /SEARCH library_edition USING COVERING INDEX sqlite_autoindex_LibraryEditions_1/);
  assert.match(planText, /SEARCH entry USING COVERING INDEX idx_track_library_edition/);
  assert.match(planText, /SEARCH track_file USING COVERING INDEX idx_track_files_audio_completion/);
  assert.match(planText, /SEARCH file EXISTS USING INDEX idx_track_files_artist_audio/);
  assert.doesNotMatch(planText, /SEARCH edition USING INTEGER PRIMARY KEY/);

  // Verify SQLite never opens any TrackFiles table-heap column when using partial index idx_track_files_artist_audio.
  const tfRoot = (db.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'TrackFiles'").get() as { rootpage: number }).rootpage;
  const ops = db.prepare(`EXPLAIN ${statsSql}`).all() as Array<{ opcode: string; p1: number; p2: number }>;
  const tfCursors = new Set(ops.filter((op) => op.opcode === "OpenRead" && op.p2 === tfRoot).map((op) => op.p1));
  assert.deepEqual(ops.filter((op) => op.opcode === "Column" && tfCursors.has(op.p1)), []);
});

test("artist page release-group and top-track queries avoid duplicate plan scans and alternate-plan fanout", async () => {
  const statements = await captureStatements(() => {
    ArtistQueryService.getArtistPage(artistId, { includeVideos: false, includeStatistics: false });
  });
  const wantedGroupsSql = [...statements].find((sql) => /wanted_groups AS MATERIALIZED/.test(sql));
  assert.ok(wantedGroupsSql);
  const wantedPlan = explain(wantedGroupsSql).join("\n");
  assert.equal((wantedPlan.match(/SEARCH headline_track USING INDEX/g) ?? []).length, 2);
  assert.match(wantedPlan, /MATERIALIZE library_classes/);
  assert.equal((wantedPlan.match(/SCAN allowed VIRTUAL TABLE/g) ?? []).length, 1);
  assert.match(wantedGroupsSql, /LEFT JOIN AlbumEditions matched_release\s+ON matched_release\.id = CASE\s+WHEN release_match\.edition_id != library_release\.edition_id/);

  const topTracksSql = [...statements].find((sql) => /FROM ArtistTopTracks projection/.test(sql));
  assert.ok(topTracksSql);
  const topTracksPlan = explain(topTracksSql).join("\n");
  assert.match(topTracksPlan, /MATERIALIZE selected_editions/);
  assert.match(topTracksPlan, /SEARCH plan_track USING INDEX sqlite_autoindex_AcquisitionPlanTracks_1 \(plan_id=\? AND track_id=\?\)/);
  assert.doesNotMatch(topTracksPlan, /idx_acquisition_tracks_track/);
  assert.doesNotMatch(topTracksPlan, /SEARCH monitored_edition/);
  assert.equal((topTracksPlan.match(/idx_track_files_track_id/g) ?? []).length, 1);
  assert.match(
    topTracksPlan,
    /CORRELATED SCALAR SUBQUERY[\s\S]*track_files[\s\S]*SEARCH file USING INDEX idx_track_files_library_recording \(library_id=\? AND recording_id=\?\)/,
  );
  assert.doesNotMatch(topTracksPlan, /idx_track_files_recording_id/);
  assert.match(topTracksSql, /library\.enabled\s*=\s*1[\s\S]*file\.file_class\s*=\s*'audio'/i);
});

test("artist page avoids MetadataFiles IS NULL scan, TrackFiles heap reads, N+1 album image lookups, and dead video/album joins", async () => {
  const statements = await captureStatements(() => {
    ArtistQueryService.getArtistPage(artistId);
  });

  // 1. Artist sidecar files must use idx_metadata_files_artist and idx_extra_files_artist,
  // never idx_metadata_files_canonical_recording (where canonical_recording_mbid IS NULL is 99% of rows).
  const artistFilesSql = [...statements].find((sql) => /FROM MetadataFiles/i.test(sql) && /FROM ExtraFiles/i.test(sql));
  assert.ok(artistFilesSql, "expected artistFiles UNION ALL query");
  const artistFilesPlan = explain(artistFilesSql).join("\n");
  assert.match(artistFilesPlan, /SEARCH MetadataFiles USING INDEX idx_metadata_files_artist/);
  assert.match(artistFilesPlan, /SEARCH ExtraFiles USING INDEX idx_extra_files_artist/);
  assert.doesNotMatch(artistFilesPlan, /idx_metadata_files_canonical_recording/);

  // 2. Release-group wanted_groups must use UNION via integer release_group_id (no MULTI-INDEX OR).
  const wantedGroupsSql = [...statements].find((sql) => /wanted_groups AS MATERIALIZED/.test(sql));
  assert.ok(wantedGroupsSql, "expected releaseGroups query");
  const wantedPlan = explain(wantedGroupsSql).join("\n");
  assert.doesNotMatch(wantedPlan, /MULTI-INDEX OR/);
  assert.match(wantedPlan, /SEARCH Albums USING COVERING INDEX idx_mb_release_groups_artist/);

  // 3. Top tracks must not run the dead provider_albums CTE (AcquisitionPlanSources) or N+1 Albums image lookups,
  // and getArtistPage must not re-query ArtistMetadata via resolveArtistProjectionIdentity.
  const topTracksSql = [...statements].find((sql) => /FROM ArtistTopTracks projection/.test(sql));
  assert.ok(topTracksSql, "expected topTracks query");
  const topTracksPlan = explain(topTracksSql).join("\n");
  assert.doesNotMatch(topTracksPlan, /idx_acquisition_sources_plan/, "dead provider_albums CTE must be removed from topTracks");
  assert.equal(
    [...statements].filter((sql) => /SELECT images FROM Albums WHERE mbid = \?/i.test(sql)).length,
    0,
    "getArtistPage must not execute per-album/per-track SELECT images FROM Albums N+1 queries",
  );
  assert.equal(
    [...statements].filter((sql) => /FROM ArtistMetadata metadata[\s\S]*metadata\.mbid = @artistMbid/i.test(sql)).length,
    0,
    "getArtistPage must not redundantly re-query ArtistMetadata for projection identity",
  );

  // 4. Release-group download completion must drive from integer release_group_id without re-joining Albums
  // and must probe TrackFiles via covering index idx_track_files_audio_completion with zero table-heap reads.
  const dlStatsSql = [...statements].find((sql) => /TrackLibraryIndex/.test(sql));
  assert.ok(dlStatsSql, "expected TrackLibraryIndex completion query");
  const dlStatsPlan = explain(dlStatsSql).join("\n");
  assert.doesNotMatch(dlStatsPlan, /sqlite_autoindex_Albums_2/, "download stats must not re-lookup Albums by mbid");
  assert.match(dlStatsPlan, /SEARCH release_group_file USING COVERING INDEX idx_track_files_audio_completion/);
  assert.deepEqual(tableHeapReads("TrackFiles", dlStatsSql), []);

  // 5. Videos must join LibraryVideos once via enabled_libraries + UNIQUE(library_id, video_recording_id)
  // instead of two correlated subqueries, and must skip TrackFiles video probes when no video files exist.
  const videosSql = [...statements].find((sql) => /artist_videos\(id\)/.test(sql));
  assert.ok(videosSql, "expected artist videos query");
  const videosPlan = explain(videosSql).join("\n");
  assert.match(videosPlan, /SEARCH selected_video USING INDEX sqlite_autoindex_LibraryVideos_1 \(library_id=\? AND video_recording_id=\?\)/);
  assert.doesNotMatch(videosPlan, /idx_library_videos_recording/);
  assert.doesNotMatch(videosPlan, /idx_track_files_recording_id/);
  assert.doesNotMatch(videosPlan, /idx_track_files_canonical_recording_type/);

  // And when video files DO exist, Branch 1 must use covering partial index idx_track_files_videos, not idx_track_files_recording_id.
  const videoRec = db.prepare(`
    INSERT INTO Recordings (mbid, artist_metadata_id, artist_mbid, title, is_video)
    VALUES ('plan-video-rec', ?, 'plan-artist', 'Plan Video', 1)
    RETURNING id
  `).get(artistId) as { id: number };
  db.prepare(`
    INSERT INTO TrackFiles (library_id, artist_metadata_id, recording_id, file_path, relative_path, filename, library_root, file_type, file_class, library_slot, extension)
    VALUES (?, ?, ?, ?, 'plan-video.mp4', 'plan-video.mp4', 'videos', 'video', 'video', 'video', 'mp4')
  `).run(libraryId, artistId, videoRec.id, path.join(musicRoot, "plan-video.mp4"));
  try {
    const withVideosStatements = await captureStatements(() => {
      ArtistQueryService.getArtistPage(artistId, { includeReleaseGroups: false, includeTracks: false, includeStatistics: false });
    });
    const videosWithFilesSql = [...withVideosStatements].find((sql) => /artist_videos\(id\)/.test(sql));
    assert.ok(videosWithFilesSql, "expected artist videos query when video files exist");
    const videosWithFilesPlan = explain(videosWithFilesSql).join("\n");
    assert.match(videosWithFilesPlan, /SEARCH file USING COVERING INDEX idx_track_files_videos/);
    assert.doesNotMatch(videosWithFilesPlan, /idx_track_files_recording_id/);
  } finally {
    db.prepare("DELETE FROM TrackFiles WHERE relative_path = 'plan-video.mp4'").run();
    db.prepare("DELETE FROM Recordings WHERE id = ?").run(videoRec.id);
  }
});

test("DownloadQueue upgrade count and missing-rank placement use idx_download_queue_upgrades without scanning payloads", async () => {
  const { UpgraderService } = await import("../services/mediafiles/upgrader.js");
  db.exec("DELETE FROM DownloadQueue");
  const insert = db.prepare(`
    INSERT INTO DownloadQueue (ref_key, media_kind, command_name, provider, title, queue_order, command_id, payload)
    VALUES (?, 'album', 'DownloadAlbum', 'tidal', 't', ?, ?, ?)
  `);
  insert.run("u-wait", 10, null, JSON.stringify({ reason: "upgrade" }));
  insert.run("u-claimed", 20, 999, JSON.stringify({ reason: "upgrade" }));
  insert.run("m-wait", 30, null, JSON.stringify({ reason: "missing" }));
  insert.run("m-other", 40, null, JSON.stringify({ reason: "other" }));
  insert.run("m-empty", 50, null, "{}");

  const statements = await captureStatements(() => {
    assert.deepEqual(UpgraderService.pendingDownloadCounts(), { upgrades: 2, missing: 3 });
  });
  const countSql = [...statements].find((sql) => /AS upgrades/.test(sql));
  assert.ok(countSql);
  const countPlan = explain(countSql).join("\n");
  assert.match(countPlan, /USING INDEX idx_download_queue_upgrades/);
  assert.match(countPlan, /USING COVERING INDEX/);
  assert.doesNotMatch(countPlan, /\bSCAN DownloadQueue\b(?! USING)/);

  const rankPlan = explain(
    "SELECT MIN(queue_order) AS queue_order FROM DownloadQueue WHERE command_id IS NULL AND json_valid(payload) AND json_extract(payload, '$.reason') = 'upgrade'",
  ).join("\n");
  assert.match(rankPlan, /SEARCH DownloadQueue USING INDEX idx_download_queue_upgrades \(command_id=\?\)/);
});

function tableHeapReads(table: string, sql: string): string[] {
  const tableRoot = (db.prepare("SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { rootpage: number }).rootpage;
  const named = [...new Set([...sql.matchAll(/[@:$](\w+)/g)].map((match) => match[1]))];
  const stmt = db.prepare(`EXPLAIN ${sql}`);
  let ops: Array<{ opcode: string; p1: number; p2: number }> = [];
  for (let positional = 0; positional <= 60; positional += 1) {
    try {
      const args = named.length > 0 ? [Object.fromEntries(named.map((name) => [name, null]))] : Array(positional).fill(null);
      ops = stmt.all(...args) as Array<{ opcode: string; p1: number; p2: number }>;
      break;
    } catch (error) {
      if (!(error instanceof RangeError) || named.length > 0) throw error;
    }
  }
  const cursors = new Set(ops.filter((op) => (op.opcode === "OpenRead" || op.opcode === "OpenWrite") && op.p2 === tableRoot).map((op) => op.p1));
  return ops
    .filter((op) => (op.opcode === "Column" || op.opcode === "Rowid" || op.opcode === "DeferredSeek" || op.opcode === "SeekRowid") && cursors.has(op.p1))
    .map((op) => `${op.opcode}(p1=${op.p1},p2=${op.p2})`);
}

test("choosing the next download reads the order from an index, not every waiting row with its payload", async () => {
  db.exec("DELETE FROM DownloadQueue");
  db.prepare(`
    INSERT INTO DownloadQueue (ref_key, media_kind, command_name, provider, title, queue_order, command_id, payload)
    VALUES ('order-running', 'track', 'DownloadTrack', 'tidal', 'Running', 1, 999, '{}'),
           ('order-later', 'track', 'DownloadTrack', 'tidal', 'Later', 3, NULL, '{}'),
           ('order-next', 'track', 'DownloadTrack', 'Deezer', 'Next', 2, NULL, '{}')
  `).run();
  const statements = await captureStatements(() => {
    assert.equal(DownloadWaitQueue.planNextPage().winner?.wait.title, "Next");
  });
  const orderSql = [...statements].find((sql) => /FROM DownloadQueue INDEXED BY idx_download_queue_provider_order\s+WHERE LOWER\(provider\) IS/.test(sql));
  assert.ok(orderSql, "expected the query that reads the order");
  const plan = explain(orderSql).join("\n");
  assert.doesNotMatch(plan, /TEMP B-TREE/);
  assert.deepEqual(tableHeapReads("DownloadQueue", orderSql), [], plan);
  db.exec("DELETE FROM DownloadQueue");
});

test("a queue page works out the positions without opening the waiting rows ahead of it", async () => {
  const { readQueuePage } = await import("../services/download/download-queue-reader.js");
  db.exec("DELETE FROM DownloadQueue");
  const insert = db.prepare(`
    INSERT INTO DownloadQueue (ref_key, media_kind, command_name, provider, title, queue_order, payload)
    VALUES (?, 'track', 'DownloadTrack', 'tidal', ?, ?, '{}')
  `);
  [1, 2, 2, 2, 3].forEach((order, index) => insert.run(`page-${index}`, `Song ${index}`, order));
  const statements = await captureStatements(() => {
    const first = readQueuePage(db, { limit: 2, offset: 0 });
    const second = readQueuePage(db, { limit: 2, offset: 2 });
    assert.deepEqual(second.queuePositionEntries.map(([, position]) => position), [3, 4]);
    const next = readQueuePage(db, { limit: 2, cursor: first.nextCursor ?? undefined });
    assert.deepEqual(next.rows.map((row) => row.id), second.rows.map((row) => row.id));
    assert.deepEqual(
      readQueuePage(db, { limit: 5, offset: 0, provider: "tidal" }).queuePositionEntries.map(([, position]) => position),
      [1, 2, 3, 4, 5],
    );
  });
  const positionSql = [...statements].find((sql) => /SELECT COUNT\(\*\) AS pos/.test(sql));
  assert.ok(positionSql, "expected the query that counts the rows ahead");
  assert.deepEqual(tableHeapReads("DownloadQueue", positionSql), []);
  db.exec("DELETE FROM DownloadQueue");
});

test("provider auth heldCount uses idx_download_queue_unclaimed_provider without opening the DownloadQueue heap", async () => {
  db.exec("DELETE FROM ProviderAuthState");
  db.exec("DELETE FROM DownloadQueue");
  db.prepare(`
    INSERT INTO DownloadQueue (ref_key, media_kind, command_name, provider, title, queue_order, command_id, payload)
    VALUES ('auth-null', 'album', 'DownloadAlbum', NULL, 'Null', 1, NULL, '{}'),
           ('auth-tidal-wait', 'album', 'DownloadAlbum', 'Tidal', 'Tidal wait', 2, NULL, '{}'),
           ('auth-tidal-claimed', 'album', 'DownloadAlbum', 'tidal', 'Tidal claimed', 3, 999, '{}')
  `).run();

  const { readProviderAuthPublic } = await import("../services/providers/provider-auth-state.js");
  const statements = await captureStatements(async () => {
    await recordProviderAuthFailure("tidal", "expired");
    assert.equal(readProviderAuthPublic("tidal")?.held, 1, "counts only matching unclaimed non-null provider rows");
    await recordProviderAuthOk("tidal");
  });
  const countSql = [...statements].find((sql) => /COUNT\(\*\) AS count\s+FROM DownloadQueue/i.test(sql));
  assert.ok(countSql, "expected heldCount query");
  assert.match(explain(countSql).join("\n"), /idx_download_queue_unclaimed_provider/);
  assert.deepEqual(tableHeapReads("DownloadQueue", countSql), []);
});

test("health offer-bugs check seeks config primary key range instead of scanning config", () => {
  db.prepare("DELETE FROM config WHERE key >= 'download.offer_bug.' AND key < 'download.offer_bug/'").run();
  db.prepare("INSERT INTO config (key, value, description) VALUES ('download.offer_bug.tidal.track.1', '{}', 'bug')").run();
  return captureStatements(() => collectHealthDiagnosticsSnapshot()).then((statements) => {
    const bugSql = [...statements].find((sql) => /download\.offer_bug\./.test(sql));
    assert.ok(bugSql, "expected offer bug config count query");
    const plan = explain(bugSql).join("\n");
    assert.match(plan, /SEARCH bug USING INDEX sqlite_autoindex_config_1 \(key>\? AND key<\?\)/);
    assert.match(plan, /SEARCH item USING INDEX \S+ \(provider=\? AND entity_type=\? AND provider_id=\?\)/);
  });
});

test("commands queue stats and taskQueueStats use covering index idx_commands_status_name_started without heap reads", async () => {
  const { CommandManager } = await import("../services/commands/command.js");
  const statements = await captureStatements(() => {
    CommandQueueManager.getStats();
    CommandManager.getTaskQueueStats();
    CommandQueueManager.countJobsByTypesAndStatuses([CommandNames.DownloadAlbum], ["completed", "failed", "cancelled"]);
  });
  const statsSql = [...statements].find((sql) => /GROUP BY name, status/.test(sql) && !/WHERE status IN/.test(sql));
  const taskStatsSql = [...statements].find((sql) => /WHERE status IN \('queued', 'started', 'failed'\)/.test(sql));
  const activitySql = [...statements].find((sql) => /COUNT\(\*\)/.test(sql) && /FROM commands/i.test(sql) && /status IN/i.test(sql) && !/GROUP BY/.test(sql));
  assert.ok(statsSql, "expected CommandQueueManager.getStats query");
  assert.ok(taskStatsSql, "expected CommandManager.getTaskQueueStats query");
  assert.ok(activitySql, "expected countJobsByTypesAndStatuses query");
  assert.match(explain(statsSql).join("\n"), /USING COVERING INDEX idx_commands_status_name_started\b/);
  assert.match(explain(taskStatsSql).join("\n"), /USING COVERING INDEX idx_commands_status_name_started\b/);
  assert.match(explain(activitySql).join("\n"), /USING COVERING INDEX idx_commands_(?:queue_view|status_name_started)\b/);
  assert.deepEqual(tableHeapReads("commands", statsSql), []);
  assert.deepEqual(tableHeapReads("commands", taskStatsSql), []);
  assert.deepEqual(tableHeapReads("commands", activitySql), []);
});

test("pending lyrics paging uses idx_track_files_lyrics_state covering index without heap reads or sorting", async () => {
  const { listPendingLyricsFilePage } = await import("../services/mediafiles/lyrics-reconcile.js");
  const statements = await captureStatements(() => {
    listPendingLyricsFilePage(null, 25, "save=1;embed=0");
    listPendingLyricsFilePage({ phase: "lt", lyricsState: "a", id: 1 }, 25, "save=1;embed=0");
    listPendingLyricsFilePage({ phase: "gt", lyricsState: "z", id: 1 }, 25, "save=1;embed=0");
  });
  const pageQueries = [...statements].filter((sql) => /FROM TrackFiles/i.test(sql));
  assert.ok(pageQueries.length >= 4, `expected all covering-index cursor branches, got ${pageQueries.length}`);
  for (const sql of pageQueries) {
    const plan = explain(sql).join("\n");
    assert.match(plan, /USING COVERING INDEX idx_track_files_lyrics_state/);
    assert.doesNotMatch(plan, /TEMP B-TREE/);
    assert.deepEqual(tableHeapReads("TrackFiles", sql), []);
  }
});

test("AudioTagService.getAffectedArtistIds drives from json_each via TrackFiles integer PK seeks and avoids AlbumEditions scans", async () => {
  const idStatements = await captureStatements(() => {
    AudioTagService.getAffectedArtistIds({ ids: [1, 2, 3] });
  });
  const idSql = [...idStatements].find((sql) => /FROM json_each\(\?\) je/i.test(sql));
  assert.ok(idSql, "expected json_each-driven query in getAffectedArtistIds");
  const idPlan = explain(idSql).join("\n");
  assert.match(idPlan, /SCAN je VIRTUAL TABLE/);
  assert.match(idPlan, /SEARCH lf USING INTEGER PRIMARY KEY \(rowid=\?\)/);
  assert.match(idPlan, /SEARCH artist USING INTEGER PRIMARY KEY \(rowid=\?\)/);
  assert.doesNotMatch(idPlan, /\bSCAN lf\b/);
  assert.doesNotMatch(idPlan, /LIST SUBQUERY/);

  const albumStatements = await captureStatements(() => {
    AudioTagService.getAffectedArtistIds({ albumId: "plan-rg" });
  });
  const albumSql = [...albumStatements].find((sql) => /FROM TrackFiles lf/i.test(sql));
  assert.ok(albumSql, "expected album-scoped query in getAffectedArtistIds");
  const albumPlan = explain(albumSql).join("\n");
  assert.doesNotMatch(albumPlan, /\bSCAN ed\b/);
  assert.doesNotMatch(albumPlan, /\bSCAN lf\b/);
});

test("sidecar identity queries use targeted covering indexes instead of file_type or IS NULL scans", async () => {
  const { LibraryFilesService } = await import("../services/mediafiles/library-files.js");
  const statements = await captureStatements(() => {
    LibraryFilesService.findTrackedAssetRecordId({
      artistId: "plan-artist",
      albumId: "plan-rg",
      fileType: "cover",
      libraryRoot: musicRoot,
      librarySlot: "stereo",
      provider: "tidal",
      providerEntityType: "album",
      providerId: "plan-provider-album",
    });
    LibraryFilesService.findTrackedAssetRecordId({
      artistId: "plan-artist",
      mediaId: "plan-track",
      fileType: "video_thumbnail",
      libraryRoot: musicRoot,
      librarySlot: "video",
      provider: "tidal",
      providerEntityType: "video",
      providerId: "plan-provider-video",
    });
    LibraryFilesService.findTrackedAssetRecordId({
      artistId: "plan-artist",
      fileType: "nfo",
      libraryRoot: musicRoot,
      librarySlot: "stereo",
    });
    LibraryFilesService.findTrackedAssetRecordId({
      artistId: "plan-artist",
      mediaId: "plan-track",
      fileType: "lyrics",
      libraryRoot: musicRoot,
      librarySlot: "stereo",
      provider: "tidal",
      providerEntityType: "track",
      providerId: "plan-provider-track",
    });
    LibraryFilesService.findTrackedAssetRecordId({
      artistId: "plan-artist",
      albumId: "plan-rg",
      fileType: "duplicate",
      libraryRoot: musicRoot,
      librarySlot: "stereo",
      provider: "tidal",
      providerEntityType: "album",
      providerId: "plan-provider-album",
    });
  });
  const sidecarQueries = [...statements].filter((sql) => /FROM (MetadataFiles|LyricFiles|ExtraFiles)/i.test(sql));
  assert.equal(sidecarQueries.length, 5, `expected 5 sidecar identity queries, got ${sidecarQueries.length}`);
  for (const sql of sidecarQueries) {
    const plan = explain(sql).join("\n");
    assert.deepEqual(fullScans(sql, explain(sql)), [], `full scan in sidecar identity query:\n${plan}\n${sql}`);
    assert.doesNotMatch(plan, /idx_metadata_files_file_type/, `must not scan idx_metadata_files_file_type:\n${plan}\n${sql}`);
    if (/canonical_release_group_mbid/.test(sql)) {
      assert.doesNotMatch(plan, /idx_(?:metadata|extra)_files_canonical_recording/, `album sidecar lookup must not scan canonical_recording IS NULL:\n${plan}\n${sql}`);
    }
  }
});

test("Config reads settings rows via the config primary-key range instead of a case-insensitive LIKE scan", async () => {
  const { Config } = await import("../services/config/config.js");
  const statements = await captureStatements(() => {
    Config.getMetadataConfig();
  });
  const configQueries = [...statements].filter((sql) => /FROM config\b/i.test(sql));
  assert.ok(configQueries.length > 0, "expected Config.getMetadataConfig() to query config");
  for (const sql of configQueries) {
    const plan = explain(sql).join("\n");
    assert.deepEqual(fullScans(sql, explain(sql)), [], `full scan in config query:\n${plan}\n${sql}`);
    assert.match(plan, /SEARCH config USING INDEX sqlite_autoindex_config_1/i, `expected PK range seek:\n${plan}\n${sql}`);
  }
});

test("health commands outcome and failed checks use covering indexes with zero SeekRowid and safe malformed-JSON inserts", async () => {
  db.exec("DELETE FROM commands");
  try {
    db.prepare(`
      INSERT INTO commands (name, ref_id, payload, status, priority, created_at, completed_at, updated_at)
      VALUES
        ('DownloadAlbum', 'cov-1', '{"releaseGroupMbid":"rg-cov-1","albumId":"1","libraryId":1,"downloadState":{"state":"importFailed"}}', 'failed', 0, datetime('now', '-2 hours'), datetime('now', '-2 hours'), datetime('now', '-2 hours')),
        ('DownloadAlbum', 'cov-2', '{"releaseGroupMbid":"rg-cov-1","albumId":"1","libraryId":1,"downloadState":{"state":"completed"}}', 'completed', 0, datetime('now', '-1 hour'), datetime('now', '-1 hour'), datetime('now', '-1 hour')),
        ('DownloadAlbum', 'cov-3', '{"releaseGroupMbid":"rg-cov-2","albumId":"2","libraryId":1,"downloadState":{"state":"importFailed"}}', 'failed', 0, datetime('now', '-30 minutes'), datetime('now', '-30 minutes'), datetime('now', '-30 minutes')),
        -- Malformed JSON must insert without raising a json_extract error on partial indexes.
        ('DownloadAlbum', 'cov-bad-fail', '{not-valid-json', 'failed', 0, datetime('now', '-10 minutes'), datetime('now', '-10 minutes'), datetime('now', '-10 minutes')),
        ('DownloadAlbum', 'cov-bad-done', '<<<bad>>>', 'completed', 0, datetime('now', '-5 minutes'), datetime('now', '-5 minutes'), datetime('now', '-5 minutes'))
    `).run();

    const preparedOutcomeSql: string[] = [];
    const preparedFailedSql: string[] = [];
    const origPrepare = Database.prototype.prepare;
    Database.prototype.prepare = function (this: Database.Database, source: string) {
      if (/INDEXED BY idx_commands_album_outcome\b/.test(source)) preparedOutcomeSql.push(source);
      if (/INDEXED BY idx_commands_failed\b/.test(source)) preparedFailedSql.push(source);
      return origPrepare.call(this, source);
    } as typeof origPrepare;
    try {
      const snapshot = collectHealthDiagnosticsSnapshot();
      assert.equal(snapshot.subsystems.commandQueue.details?.failedLast24h, 1);
      assert.equal(snapshot.subsystems.imports.details?.failedLast7Days, 1);
    } finally {
      Database.prototype.prepare = origPrepare;
    }

    assert.equal(
      preparedOutcomeSql.length,
      2,
      `expected one 7-day pair (2 queries) against idx_commands_album_outcome per health poll, got ${preparedOutcomeSql.length}`,
    );
    for (const sql of preparedOutcomeSql) {
      const plan = explain(sql).join("\n");
      assert.match(plan, /SEARCH commands USING COVERING INDEX idx_commands_album_outcome\b/, `expected covering index plan:\n${plan}\n${sql}`);
      assert.deepEqual(tableHeapReads("commands", sql), [], `expected zero SeekRowid/heap reads on commands:\n${plan}\n${sql}`);
      const ops = db.prepare(`EXPLAIN ${sql}`).all(
        ...Array((sql.match(/\?/g) ?? []).length).fill(null),
      ) as Array<{ opcode: string }>;
      assert.equal(
        ops.filter((op) => op.opcode === "SeekRowid").length,
        0,
        `expected zero SeekRowid bytecode opcodes:\n${plan}\n${sql}`,
      );
    }

    assert.equal(preparedFailedSql.length, 2, `expected 2 queries against idx_commands_failed, got ${preparedFailedSql.length}`);
    for (const sql of preparedFailedSql) {
      const plan = explain(sql).join("\n");
      assert.match(plan, /SEARCH f USING COVERING INDEX idx_commands_failed\b/, `expected covering index plan for f:\n${plan}\n${sql}`);
    }
    const directFailedSql = `
      SELECT COUNT(*) AS count, MAX(f.completed_at) AS latest
      FROM commands f INDEXED BY idx_commands_failed
      WHERE f.status = 'failed'
        AND json_valid(f.payload)
        AND f.name IN ('ImportDownload', 'DownloadAlbum')
        AND f.completed_at >= datetime('now', '-7 days')
        AND (
          f.name IN ('ImportDownload', 'ImportUnmappedFiles')
          OR json_extract(f.payload, '$.downloadState.state') = 'importFailed'
        )
        AND (f.ref_id IS NULL OR f.updated_at IS NOT NULL)
    `;
    assert.match(explain(directFailedSql).join("\n"), /SEARCH f USING COVERING INDEX idx_commands_failed\b/);
    assert.deepEqual(tableHeapReads("commands", directFailedSql), []);
  } finally {
    db.exec("DELETE FROM commands");
  }
});

test("initDatabase upgrades stale idx_commands_album_outcome and idx_commands_failed definitions and drops idx_track_files_root_labels", () => {
  db.exec(`
    DROP INDEX IF EXISTS idx_commands_failed;
    DROP INDEX IF EXISTS idx_commands_album_outcome;
    CREATE INDEX idx_commands_failed
      ON commands(name, completed_at, updated_at, ref_id, json_extract(payload, '$.downloadState.state'))
      WHERE status = 'failed' AND json_valid(payload);
    CREATE INDEX idx_commands_album_outcome
      ON commands(status, completed_at, updated_at,
        json_extract(payload, '$.releaseGroupMbid'), json_extract(payload, '$.albumId'), json_extract(payload, '$.libraryId'))
      WHERE name = 'DownloadAlbum' AND json_valid(payload);
    CREATE INDEX IF NOT EXISTS idx_track_files_root_labels
      ON TrackFiles(id) WHERE library_root IN ('music', 'spatial', 'videos');
  `);

  dbModule.initDatabase();

  const indexRow = (name: string) => db.prepare(
    "SELECT sql, rootpage FROM sqlite_master WHERE type = 'index' AND name = ?",
  ).get(name) as { sql: string; rootpage: number } | undefined;

  const outcome = indexRow("idx_commands_album_outcome");
  const failed = indexRow("idx_commands_failed");
  assert.ok(outcome?.sql, "idx_commands_album_outcome must exist");
  assert.ok(failed?.sql, "idx_commands_failed must exist");
  assert.match(outcome.sql, /ON commands\(\s*name,\s*status,\s*completed_at,\s*updated_at,\s*json_valid\(payload\)/i);
  assert.match(failed.sql, /ON commands\(\s*status,\s*name,\s*completed_at,\s*updated_at,\s*json_valid\(payload\)/i);
  assert.equal(indexRow("idx_track_files_root_labels"), undefined, "retired idx_track_files_root_labels must be dropped on boot");

  const outcomeRoot = outcome.rootpage;
  const failedRoot = failed.rootpage;
  dbModule.initDatabase();
  assert.equal(indexRow("idx_commands_album_outcome")?.rootpage, outcomeRoot, "matching index must not be rebuilt on subsequent boots");
  assert.equal(indexRow("idx_commands_failed")?.rootpage, failedRoot, "matching index must not be rebuilt on subsequent boots");
});

test("download-state completion queries use covering index idx_track_files_audio_completion with zero TrackFiles heap reads and getAlbumLocalQualitiesMap uses idx_track_files_release_group_id", async () => {
  const {
    downloadedAlbumIdsQuery,
    getReleaseGroupDownloadStatsMap,
    getArtistDownloadStats,
    getAlbumLocalQualitiesMap,
  } = await import("../services/download/download-state.js");

  const downloadedQuery = downloadedAlbumIdsQuery();
  const downloadedPlan = explain(downloadedQuery.sql).join("\n");
  assert.match(downloadedPlan, /USING COVERING INDEX idx_track_files_audio_completion\b/, `expected covering index on downloadedAlbumIdsQuery:\n${downloadedPlan}`);
  assert.deepEqual(tableHeapReads("TrackFiles", downloadedQuery.sql), [], "downloadedAlbumIdsQuery must not open TrackFiles heap");

  const rgStatements = await captureStatements(() => {
    getReleaseGroupDownloadStatsMap(["plan-rg"]);
  });
  const rgCompletionSql = [...rgStatements].find((sql) => /TrackLibraryIndex/.test(sql));
  assert.ok(rgCompletionSql, "expected TrackLibraryIndex query in getReleaseGroupDownloadStatsMap");
  const rgPlan = explain(rgCompletionSql).join("\n");
  assert.match(rgPlan, /USING COVERING INDEX idx_track_files_audio_completion\b/, `expected covering index on getReleaseGroupDownloadStatsMap:\n${rgPlan}`);
  assert.deepEqual(tableHeapReads("TrackFiles", rgCompletionSql), [], "getReleaseGroupDownloadStatsMap must not open TrackFiles heap");

  const artistStatements = await captureStatements(() => {
    getArtistDownloadStats(artistId);
  });
  const artistCompletionSql = [...artistStatements].find((sql) => /TrackLibraryIndex/.test(sql));
  assert.ok(artistCompletionSql, "expected TrackLibraryIndex query in getArtistDownloadStats");
  const artistPlan = explain(artistCompletionSql).join("\n");
  assert.match(artistPlan, /USING COVERING INDEX idx_track_files_audio_completion\b/, `expected covering index on getArtistDownloadStats:\n${artistPlan}`);
  assert.deepEqual(tableHeapReads("TrackFiles", artistCompletionSql), [], "getArtistDownloadStats must not open TrackFiles heap");

  const listStatements = await captureStatements(() => {
    listAlbums({ limit: 50, offset: 0, monitored: true });
  });
  const qualitiesSql = [...listStatements].find((sql) => /AS file_count/i.test(sql) && /FROM[\s\S]*TrackFiles/i.test(sql));
  assert.ok(qualitiesSql, "expected getAlbumLocalQualitiesMap query in AlbumQueryService.listAlbums");
  const qualitiesPlan = explain(qualitiesSql).join("\n");
  assert.match(qualitiesPlan, /SEARCH tf USING INDEX idx_track_files_release_group_id\b/, `expected integer release_group_id index:\n${qualitiesPlan}`);
  assert.doesNotMatch(qualitiesPlan, /idx_track_files_canonical_release_group/, "must not use text canonical_release_group_mbid index");
  assert.match(qualitiesSql, /tf\.file_class\s*=\s*'audio'/i, "must filter by file_class = 'audio'");

  // Verify observable quality aggregation with audio + non-audio rows (both integer-ID and MBID fallback paths).
  const insertTf = db.prepare(`
    INSERT INTO TrackFiles (
      library_id, artist_metadata_id, release_group_id, album_edition_id,
      canonical_release_group_mbid, file_path, relative_path, filename,
      library_root, file_type, file_class, library_slot, extension, quality
    ) VALUES (?, ?, ?, ?, 'plan-rg', ?, ?, ?, 'music', ?, ?, 'stereo', ?, ?)
  `);
  const insertedPaths = ["q1.flac", "q2.flac", "q3.mp3", "q4.mp4"].map((name) => path.join(musicRoot, name));
  insertTf.run(libraryId, artistId, edition.release_group_id, edition.id, insertedPaths[0], "q1.flac", "q1.flac", "track", "audio", "flac", "LOSSLESS");
  insertTf.run(libraryId, artistId, edition.release_group_id, edition.id, insertedPaths[1], "q2.flac", "q2.flac", "track", "audio", "flac", "LOSSLESS");
  insertTf.run(libraryId, artistId, edition.release_group_id, edition.id, insertedPaths[2], "q3.mp3", "q3.mp3", "track", "audio", "mp3", "HIGH");
  insertTf.run(libraryId, artistId, edition.release_group_id, edition.id, insertedPaths[3], "q4.mp4", "q4.mp4", "video", "video", "mp4", "VIDEO_1080P");
  try {
    const byId = getAlbumLocalQualitiesMap(["plan-rg"], new Map([["plan-rg", edition.release_group_id]])).get("plan-rg");
    assert.deepEqual(byId, { majorityQuality: "LOSSLESS", localQualities: ["LOSSLESS", "HIGH"] });

    const byMbid = getAlbumLocalQualitiesMap(["plan-rg"]).get("plan-rg");
    assert.deepEqual(byMbid, { majorityQuality: "LOSSLESS", localQualities: ["LOSSLESS", "HIGH"] });
  } finally {
    db.prepare("DELETE FROM TrackFiles WHERE relative_path IN ('q1.flac', 'q2.flac', 'q3.mp3', 'q4.mp4')").run();
  }
});

test("artist statistics scopes library_state to the artist and probes videoRows via covering index idx_track_files_videos", async () => {
  const statements = await captureStatements(() => ArtistStatisticsService.refreshAsync([artistId]));
  const scopeSql = [...statements].find((sql) => /FROM ArtistReleaseGroups/.test(sql) && /LibraryAlbums/.test(sql));
  assert.ok(scopeSql, "expected artist statistics scope query");
  const scopePlan = explain(scopeSql);
  assert.deepEqual(
    fullScans(scopeSql, scopePlan),
    [],
    `unexpected full scan in artist statistics scope:\n${scopePlan.join("\n")}\n${scopeSql}`,
  );

  const videoSql = [...statements].find((sql) => /AS video_count/.test(sql));
  assert.ok(videoSql, "expected artist statistics videoRows query");
  const videoPlan = explain(videoSql).join("\n");
  assert.match(videoPlan, /USING COVERING INDEX idx_track_files_videos\b/, `expected covering index idx_track_files_videos:\n${videoPlan}\n${videoSql}`);
  assert.equal(
    videoPlan.match(/SEARCH Recordings USING COVERING INDEX/g)?.length, 2,
    `the videos of an artist without files must not be read one by one:\n${videoPlan}\n${videoSql}`,
  );

  const trackSql = [...statements].find((sql) => /AS downloaded_tracks/.test(sql));
  assert.ok(trackSql, "expected the query that counts the tracks of monitored albums");
  const trackPlan = explain(trackSql).join("\n");
  assert.match(trackPlan, /USING COVERING INDEX idx_track_library_edition\b/, `expected the compact track index:\n${trackPlan}`);
  assert.deepEqual(tableHeapReads("TrackFiles", trackSql), [], `expected zero TrackFiles heap reads:\n${trackPlan}`);
});

test("listTracks and getTrackDetail downloaded and slot probes use covering index idx_track_files_audio_completion with zero TrackFiles heap reads", async () => {
  const listStatements = await captureStatements(() => {
    listTracks({ limit: 50, offset: 0, monitored: true, downloaded: true, libraryFilter: "spatial" });
    listTracks({ limit: 50, offset: 0, monitored: true, downloaded: false, libraryFilter: "stereo" });
  });
  const candidateQueries = [...listStatements].filter((sql) => /SELECT track\.id\b/i.test(sql));
  assert.equal(candidateQueries.length, 2, `expected spatial + stereo listTracks candidate queries, got ${candidateQueries.length}`);
  for (const sql of candidateQueries) {
    const plan = explain(sql).join("\n");
    const coveringMatches = plan.match(/USING COVERING INDEX idx_track_files_audio_completion\b/g) ?? [];
    assert.ok(
      coveringMatches.length >= 2,
      `expected downloaded + slot covering index probes on idx_track_files_audio_completion, got ${coveringMatches.length}:\n${plan}\n${sql}`,
    );
    assert.deepEqual(tableHeapReads("TrackFiles", sql), [], `expected zero TrackFiles heap reads in listTracks filter query:\n${plan}\n${sql}`);
  }

  const detailStatements = await captureStatements(() => {
    getTrackDetail("plan-track");
  });
  const detailSql = [...detailStatements].find((sql) => /AS is_downloaded\b/i.test(sql));
  assert.ok(detailSql, "expected getTrackDetail query");
  assert.doesNotMatch(detailSql, /detail_downloaded_file/, "getTrackDetail must reuse canonicalTrackDownloadedPredicate instead of duplicating detail_downloaded_file");
  const detailPlan = explain(detailSql).join("\n");
  assert.match(detailPlan, /SEARCH downloaded_file USING COVERING INDEX idx_track_files_audio_completion\b/, `expected covering index for is_downloaded in getTrackDetail:\n${detailPlan}\n${detailSql}`);
});

test("listVideos and getVideoDetail probe video completion via covering index idx_track_files_video_completion with indexed fallbacks", async () => {
  const videoRec = db.prepare(`
    INSERT INTO Recordings (mbid, artist_metadata_id, artist_mbid, title, is_video)
    VALUES ('plan-video-cov', ?, 'plan-artist', 'Plan Video Cov', 1)
    RETURNING id
  `).get(artistId) as { id: number };
  try {
    const listStatements = await captureStatements(() => {
      listVideos({ limit: 50, offset: 0, downloaded: true });
      listVideos({ limit: 50, offset: 0, downloaded: false });
    });
    const candidateQueries = [...listStatements].filter((sql) => /SELECT recording\.id\s+FROM Recordings recording/i.test(sql));
    assert.equal(candidateQueries.length, 2, `expected downloaded=true and downloaded=false listVideos candidate queries, got ${candidateQueries.length}`);
    for (const sql of candidateQueries) {
      const plan = explain(sql).join("\n");
      assert.match(plan, /USING COVERING INDEX idx_track_files_video_completion\b/, `expected covering index idx_track_files_video_completion:\n${plan}\n${sql}`);
      assert.match(plan, /USING INDEX idx_track_files_canonical_recording_type\b/, `expected indexed MBID fallback:\n${plan}\n${sql}`);
      assert.doesNotMatch(plan, /MULTI-INDEX OR/, `unexpected MULTI-INDEX OR:\n${plan}\n${sql}`);
    }

    const detailStatements = await captureStatements(() => {
      getVideoDetail(String(videoRec.id));
    });
    const detailSql = [...detailStatements].find((sql) => /AS downloaded\s+FROM Recordings recording/i.test(sql));
    assert.ok(detailSql, "expected getVideoDetail canonical video select query");
    const detailPlan = explain(detailSql).join("\n");
    assert.match(detailPlan, /USING COVERING INDEX idx_track_files_video_completion\b/, `expected covering index in getVideoDetail:\n${detailPlan}\n${detailSql}`);
    assert.match(detailPlan, /USING INDEX idx_track_files_canonical_recording_type\b/, `expected MBID fallback index in getVideoDetail:\n${detailPlan}\n${detailSql}`);
    assert.match(detailPlan, /USING INDEX idx_track_files_provider_resource\b/, `expected provider fallback index in getVideoDetail:\n${detailPlan}\n${detailSql}`);
    assert.doesNotMatch(detailPlan, /AUTOMATIC/, `unexpected automatic index in getVideoDetail:\n${detailPlan}\n${detailSql}`);

    const assocStatements = await captureStatements(() => {
      getAlbumAssociatedVideos("plan-rg");
    });
    const assocQueries = [...assocStatements].filter((sql) => /AS downloaded,/i.test(sql) && /idx_track_files_video_completion/.test(sql));
    assert.equal(assocQueries.length, 2, `expected both direct and related_audio associated-video queries, got ${assocQueries.length}`);
    for (const sql of assocQueries) {
      const plan = explain(sql).join("\n");
      assert.match(plan, /USING COVERING INDEX idx_track_files_video_completion\b/, `expected covering index in getAlbumAssociatedVideos:\n${plan}\n${sql}`);
      assert.match(plan, /USING INDEX idx_track_files_canonical_recording_type\b/, `expected MBID fallback index in getAlbumAssociatedVideos:\n${plan}\n${sql}`);
      assert.match(plan, /USING INDEX idx_track_files_provider_resource\b/, `expected provider fallback index in getAlbumAssociatedVideos:\n${plan}\n${sql}`);
    }
  } finally {
    db.prepare("DELETE FROM Recordings WHERE id = ?").run(videoRec.id);
  }
});

test("listMissingEditions uses a single grouped covering pass on TrackLibraryIndex/TrackFiles and batches commands via idx_commands_name_status_ref_id", async () => {
  const monitoredEdition = db.prepare(
    "SELECT id FROM LibraryEditions WHERE library_id = ? AND edition_id = ?",
  ).get(libraryId, edition.id) as { id: number };
  const seededPlan = seedSelectedAcquisitionPlan(db, {
    libraryEditionId: monitoredEdition.id,
    provider: "tidal",
    coverage: 1,
    targetTrackCount: 1,
  });
  db.prepare(`
    INSERT INTO commands (name, ref_id, payload, status, error)
    VALUES ('DownloadAlbum', ?, '{}', 'failed', 'Plan error')
  `).run(`acquisition-plan:${seededPlan.id}`);
  try {
    const statements = await captureStatements(() => {
      listMissingEditions({ limit: 50, offset: 0 });
    });

    const loadSql = [...statements].find((sql) => /FROM json_each\(\?\)\s+wanted/i.test(sql) && /TrackLibraryIndex/.test(sql));
    assert.ok(loadSql, "expected loadMissingRows query in listMissingEditions");
    const loadPlan = explain(loadSql);
    const loadPlanText = loadPlan.join("\n");
    assert.deepEqual(fullScans(loadSql, loadPlan), [], `unexpected full scan in loadMissingRows:\n${loadPlanText}\n${loadSql}`);
    assert.deepEqual(automaticIndexes(loadSql, loadPlan), [], `unexpected automatic index in loadMissingRows:\n${loadPlanText}\n${loadSql}`);
    assert.equal(
      (loadPlanText.match(/USING COVERING INDEX idx_track_library_edition\b/g) ?? []).length,
      1,
      `expected 1 grouped TrackLibraryIndex pass (not 3 correlated subqueries):\n${loadPlanText}\n${loadSql}`,
    );
    assert.equal(
      (loadPlanText.match(/USING COVERING INDEX idx_track_files_audio_completion\b/g) ?? []).length,
      1,
      `expected 1 covering idx_track_files_audio_completion probe per track:\n${loadPlanText}\n${loadSql}`,
    );
    assert.deepEqual(tableHeapReads("TrackFiles", loadSql), [], `expected zero TrackFiles heap reads in loadMissingRows:\n${loadPlanText}\n${loadSql}`);

    const commandsQueries = [...statements].filter((sql) => /\b(?:FROM|JOIN)\s+commands\b/i.test(sql));
    assert.equal(commandsQueries.length, 1, `expected 1 batched commands query in listMissingEditions, got ${commandsQueries.length}`);
    const commandsPlan = explain(commandsQueries[0]);
    const commandsPlanText = commandsPlan.join("\n");
    assert.deepEqual(fullScans(commandsQueries[0], commandsPlan), [], `unexpected full scan in loadLastDownloadErrors:\n${commandsPlanText}\n${commandsQueries[0]}`);
    assert.match(commandsPlanText, /VIRTUAL TABLE/i, `expected json_each-driven batched lookup:\n${commandsPlanText}\n${commandsQueries[0]}`);
    assert.match(
      commandsPlanText,
      /USING COVERING INDEX idx_commands_name_status_ref_id\b/,
      `expected idx_commands_name_status_ref_id in loadLastDownloadErrors:\n${commandsPlanText}\n${commandsQueries[0]}`,
    );
  } finally {
    db.prepare("DELETE FROM commands WHERE ref_id = ?").run(`acquisition-plan:${seededPlan.id}`);
    db.prepare("UPDATE LibraryEditions SET preferred_plan_key = NULL WHERE id = ?").run(monitoredEdition.id);
    db.prepare("DELETE FROM AcquisitionPlans WHERE id = ?").run(seededPlan.id);
  }
});

test("AlbumPage attachCanonicalFilesToTracks uses an indexed UNION instead of an OR scan on TrackFiles", async () => {
  const statements = await captureStatements(async () => {
    await AlbumQueryService.getAlbumPage("plan-rg");
  });
  const attachSql = [...statements].find(
    (sql) => /FROM TrackFiles\s+lf\b/i.test(sql) && /canonical_track_mbid/.test(sql) && /canonical_recording_mbid/.test(sql),
  );
  assert.ok(attachSql, "expected attachCanonicalFilesToTracks query in AlbumPage");
  const attachPlan = explain(attachSql);
  const attachPlanText = attachPlan.join("\n");
  assert.deepEqual(fullScans(attachSql, attachPlan), [], `unexpected full scan of TrackFiles in attachCanonicalFilesToTracks:\n${attachPlanText}\n${attachSql}`);
  assert.deepEqual(automaticIndexes(attachSql, attachPlan), [], `unexpected automatic index in attachCanonicalFilesToTracks:\n${attachPlanText}\n${attachSql}`);
  assert.deepEqual(wholeTableSearches(attachSql, attachPlan), [], `unexpected whole-table search in attachCanonicalFilesToTracks:\n${attachPlanText}\n${attachSql}`);
  assert.doesNotMatch(attachPlanText, /MULTI-INDEX OR/, `expected UNION instead of MULTI-INDEX OR:\n${attachPlanText}\n${attachSql}`);
  assert.match(attachPlanText, /\bUNION\b/, `expected UNION query plan:\n${attachPlanText}\n${attachSql}`);
  assert.match(attachPlanText, /idx_track_files_canonical_track_type\b/, `expected track MBID index lookup:\n${attachPlanText}\n${attachSql}`);
  assert.match(
    attachPlanText,
    /idx_track_files_canonical_(?:release_group|recording_type)\b/,
    `expected release_group/recording MBID index lookup:\n${attachPlanText}\n${attachSql}`,
  );
});

test("playlist same-artist resolution batches via idx_artist_metadata_name and loadDownloadedAndMonitored enforces enabled libraries via idx_track_files_library_recording", async () => {
  const { relinkUnresolvedPlaylistTracks } = await import("../services/music/playlist-service.js");
  const artists = [
    { mbid: "pl-plan-artist-1", name: "Plan Batch Alpha", rg: "pl-plan-rg-1", ed: "pl-plan-ed-1", trk: "pl-plan-trk-1", rec: "pl-plan-rec-1", title: "Batch One" },
    { mbid: "pl-plan-artist-2", name: "Plan Batch Beta", rg: "pl-plan-rg-2", ed: "pl-plan-ed-2", trk: "pl-plan-trk-2", rec: "pl-plan-rec-2", title: "Batch Two" },
    { mbid: "pl-plan-artist-3", name: "Plan Batch Gamma", rg: "pl-plan-rg-3", ed: "pl-plan-ed-3", trk: "pl-plan-trk-3", rec: "pl-plan-rec-3", title: "Batch Three" },
  ];
  for (const item of artists) {
    seedCanonicalAlbum(db, {
      artistMbid: item.mbid, artistName: item.name, releaseGroupMbid: item.rg, releaseMbid: item.ed, title: `${item.name} Album`,
      tracks: [{ trackMbid: item.trk, recordingMbid: item.rec, title: item.title, position: 1 }],
    });
    db.prepare("UPDATE Recordings SET length_ms = 200000 WHERE mbid = ?").run(item.rec);
    db.prepare(`
      INSERT OR IGNORE INTO RecordingArtistCredits (recording_id, artist_id, ordinal, credited_name)
      SELECT recording.id, artist.id, 0, artist.name
      FROM Recordings recording, ArtistMetadata artist
      WHERE recording.mbid = ? AND artist.mbid = ?
    `).run(item.rec, item.mbid);
  }
  const pl = db.prepare(`
    INSERT INTO Playlists (provider, category, list_id, title, download_mode)
    VALUES ('tidal', 'playlist', 'hot-plan-batch', 'Hot Plan Batch', 'off')
    RETURNING id
  `).get() as { id: number };
  for (let i = 0; i < artists.length; i += 1) {
    const item = artists[i];
    db.prepare(`
      INSERT INTO PlaylistTracks
        (playlist_id, position, provider_track_id, title, artist_name, artist_provider_id, album_title, isrc, duration, recording_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 200, NULL)
    `).run(pl.id, i + 1, `p-hot-batch-${i + 1}`, item.title, item.name, `pa-${i + 1}`, `${item.name} Album`);
  }

  let sameArtistExecutions = 0;
  const originalPrepare = Database.prototype.prepare;
  try {
    const statements = new Set<string>();
    Database.prototype.prepare = function (this: Database.Database, source: string) {
      statements.add(source);
      const stmt = originalPrepare.call(this, source);
      if (/(?:FROM|JOIN)\s+ArtistMetadata\b[\s\S]*RecordingArtistCredits/i.test(source)) {
        const origAll = stmt.all as (...params: unknown[]) => unknown[];
        stmt.all = ((...args: unknown[]) => {
          sameArtistExecutions += 1;
          return origAll.apply(stmt, args);
        }) as typeof stmt.all;
      }
      return stmt;
    } as typeof originalPrepare;

    let linked = 0;
    try {
      linked = await relinkUnresolvedPlaylistTracks();
    } finally {
      Database.prototype.prepare = originalPrepare;
    }
    assert.equal(linked, 3);
    assert.equal(sameArtistExecutions, 1, `expected 1 batched same-artist query execution for 3 artists, got ${sameArtistExecutions}`);

    const sameArtistSql = [...statements].find((sql) => /(?:FROM|JOIN)\s+ArtistMetadata\b[\s\S]*RecordingArtistCredits/i.test(sql));
    assert.ok(sameArtistSql, "expected batched same-artist query");
    const sameArtistPlan = explain(sameArtistSql);
    const sameArtistPlanText = sameArtistPlan.join("\n");
    assert.deepEqual(fullScans(sameArtistSql, sameArtistPlan), [], `unexpected full scan in playlist same-artist query:\n${sameArtistPlanText}\n${sameArtistSql}`);
    assert.deepEqual(automaticIndexes(sameArtistSql, sameArtistPlan), [], `unexpected automatic index in playlist same-artist query:\n${sameArtistPlanText}\n${sameArtistSql}`);
    assert.deepEqual(wholeTableSearches(sameArtistSql, sameArtistPlan), [], `unexpected whole-table search in playlist same-artist query:\n${sameArtistPlanText}\n${sameArtistSql}`);
    assert.match(sameArtistPlanText, /SCAN wanted VIRTUAL TABLE/i, `expected json_each driver:\n${sameArtistPlanText}\n${sameArtistSql}`);
    assert.match(sameArtistPlanText, /SEARCH artist USING COVERING INDEX idx_artist_metadata_name\b/, `expected covering idx_artist_metadata_name:\n${sameArtistPlanText}\n${sameArtistSql}`);
    assert.match(sameArtistPlanText, /SEARCH credit USING COVERING INDEX idx_recording_credits_artist\b/, `expected idx_recording_credits_artist:\n${sameArtistPlanText}\n${sameArtistSql}`);

    const downloadedSql = [...statements].find((sql) => /FROM[\s\S]*TrackFiles\b/i.test(sql) && /missing_since IS NULL/i.test(sql));
    assert.ok(downloadedSql, "expected loadDownloadedAndMonitored TrackFiles query");
    const downloadedPlan = explain(downloadedSql);
    const downloadedPlanText = downloadedPlan.join("\n");
    assert.deepEqual(fullScans(downloadedSql, downloadedPlan), [], `unexpected full scan in loadDownloadedAndMonitored TrackFiles:\n${downloadedPlanText}\n${downloadedSql}`);
    assert.deepEqual(automaticIndexes(downloadedSql, downloadedPlan), [], `unexpected automatic index in loadDownloadedAndMonitored TrackFiles:\n${downloadedPlanText}\n${downloadedSql}`);
    assert.deepEqual(wholeTableSearches(downloadedSql, downloadedPlan), [], `unexpected whole-table search in loadDownloadedAndMonitored TrackFiles:\n${downloadedPlanText}\n${downloadedSql}`);
    assert.match(downloadedSql, /Libraries\s+library[\s\S]*enabled\s*=\s*1/i, `expected enabled Libraries join:\n${downloadedSql}`);
    assert.match(
      downloadedPlanText,
      /SEARCH file USING INDEX idx_track_files_library_recording \(library_id=\? AND recording_id=\?\)/,
      `expected idx_track_files_library_recording probe:\n${downloadedPlanText}\n${downloadedSql}`,
    );

    const monitoredSql = [...statements].find((sql) => /FROM Tracks\s+track\b/i.test(sql) && /LibraryEditions\s+monitored_edition/i.test(sql));
    assert.ok(monitoredSql, "expected loadDownloadedAndMonitored LibraryEditions query");
    const monitoredPlan = explain(monitoredSql);
    const monitoredPlanText = monitoredPlan.join("\n");
    assert.deepEqual(fullScans(monitoredSql, monitoredPlan), [], `unexpected full scan in loadDownloadedAndMonitored LibraryEditions:\n${monitoredPlanText}\n${monitoredSql}`);
    assert.deepEqual(automaticIndexes(monitoredSql, monitoredPlan), [], `unexpected automatic index in loadDownloadedAndMonitored LibraryEditions:\n${monitoredPlanText}\n${monitoredSql}`);
    assert.deepEqual(wholeTableSearches(monitoredSql, monitoredPlan), [], `unexpected whole-table search in loadDownloadedAndMonitored LibraryEditions:\n${monitoredPlanText}\n${monitoredSql}`);
    assert.match(monitoredSql, /Libraries\s+library[\s\S]*enabled\s*=\s*1/i, `expected enabled Libraries join:\n${monitoredSql}`);
  } finally {
    db.prepare("DELETE FROM Playlists WHERE id = ?").run(pl.id);
    for (const item of artists) {
      db.prepare("DELETE FROM RecordingArtistCredits WHERE recording_id IN (SELECT id FROM Recordings WHERE mbid = ?)").run(item.rec);
      db.prepare("DELETE FROM Tracks WHERE recording_mbid = ?").run(item.rec);
      db.prepare("DELETE FROM Recordings WHERE mbid = ?").run(item.rec);
      db.prepare("DELETE FROM AlbumEditions WHERE mbid = ?").run(item.ed);
      db.prepare("DELETE FROM Albums WHERE mbid = ?").run(item.rg);
      db.prepare("DELETE FROM ArtistMetadata WHERE mbid = ?").run(item.mbid);
    }
  }
});

test("an update clears what is left of the artwork clean-up and never runs a waiting preview as a real rename", () => {
  db.exec(`
    CREATE TABLE ArtworkCacheRetirement (command_id INTEGER, phase TEXT);
    CREATE TRIGGER preserve_prepared_artwork_cache_retirement BEFORE DELETE ON commands
      WHEN EXISTS (SELECT 1 FROM ArtworkCacheRetirement WHERE command_id = OLD.id)
      BEGIN SELECT RAISE(ABORT, 'Recover prepared artwork cache retirement'); END;
    INSERT INTO commands (id, name, payload, status) VALUES
      (9001, 'CleanupArtworkCache', '{}', 'completed'),
      (9002, 'RenameFiles', '{"library":true,"dryRun":true}', 'queued'),
      (9003, 'RetagFiles', '{"library":true,"dryRun":true}', 'started'),
      (9004, 'RenameFiles', '{"library":true}', 'queued');
    INSERT INTO ArtworkCacheRetirement VALUES (9001, 'prepared');
  `);

  dbModule.initDatabase();

  assert.deepEqual(db.prepare("SELECT id, status FROM commands WHERE id > 9001 ORDER BY id").all(), [
    { id: 9002, status: "cancelled" }, { id: 9003, status: "cancelled" }, { id: 9004, status: "queued" },
  ]);
  db.exec("DELETE FROM commands");
});
