import type Database from "better-sqlite3";

import { rewriteWithout } from "../../database/rewrite-without.js";
import { db, runGatedChunkedWrite } from "../../database.js";
import { getConfigSection } from "../config/config.js";
import { getMusicBrainzReleaseGroupIncludeDecision } from "../metadata/musicbrainz-release-group-filter.js";
import { VARIOUS_ARTISTS_MBID } from "../metadata/various-artists.js";
import { withGlobalSqliteWriteLock } from "../commands/worker/sqlite-write-lock.js";

export interface CatalogPruningSummary {
  acquisitionPlansPruned: number;
  albumsPruned: number;
  editionsPruned: number;
  recordingsPruned: number;
  artistsPruned: number;
  timedOut: boolean;
  /** More rows are unused than a pass deletes. `compactWithoutUnusedCatalog` handles those. */
  backlog: boolean;
}

export interface CatalogPruningOptions {
  /** Rows of one kind a pass deletes one by one. */
  maxRowsPerStage?: number;
  isCancelled?: () => boolean;
  isTimedOut?: () => boolean;
  yieldToEventLoop?: () => Promise<void>;
}

const MAX_PLANS_PER_PASS = 25_000;
const MAX_ROWS_PER_STAGE = 5_000;
const PLAN_BATCH_SIZE = 500;
const DELETE_BATCH_SIZE = 20;
/** Ids looked at per read, so no read holds its snapshot for long. */
const SCAN_WINDOW = 2_000;

/**
 * What must stay, as lists of ids. The library is small and the catalog is not,
 * so a scan reads these lists once instead of asking about every album. To check
 * one row under the write lock the same list is asked for that id only.
 */
const USED_EDITIONS = [
  "SELECT edition_id AS id FROM LibraryEditions",
  "SELECT edition_id AS id FROM LibraryUserExclusions WHERE edition_id IS NOT NULL",
  "SELECT edition_id AS id FROM AcquisitionPlans",
  `SELECT match.edition_id AS id FROM AcquisitionPlanSources source
    JOIN ProviderEditionMatches match ON match.id = source.provider_edition_match_id`,
  "SELECT track.album_edition_id AS id FROM AcquisitionPlanTracks planned JOIN Tracks track ON track.id = planned.track_id",
  `SELECT track.album_edition_id AS id FROM AcquisitionPlanTracks planned
    JOIN ProviderTrackMatches match ON match.id = planned.provider_track_match_id
    JOIN Tracks track ON track.id = match.track_id`,
  "SELECT track.album_edition_id AS id FROM LibraryVideos video JOIN Tracks track ON track.id = video.inline_track_id",
  "SELECT track.album_edition_id AS id FROM TrackFiles file JOIN Tracks track ON track.id = file.track_id",
  "SELECT album_edition_id AS id FROM TrackFiles WHERE album_edition_id IS NOT NULL",
  "SELECT edition.id FROM TrackFiles file JOIN AlbumEditions edition ON edition.mbid = file.canonical_release_mbid",
  "SELECT id FROM AlbumEditions WHERE prune_sidecar_edition(mbid)",
  // A track that is downloaded by itself, of an artist nobody follows, until it is imported.
  `SELECT edition.id FROM (
      SELECT payload FROM DownloadQueue WHERE plan_id IS NULL
      UNION ALL
      SELECT payload FROM commands WHERE status IN ('queued', 'started') AND name IN ('DownloadTrack', 'ImportDownload')
    ) waiting JOIN AlbumEditions edition ON edition.release_group_mbid = json_extract(waiting.payload, '$.releaseGroupMbid')`,
];

/**
 * Albums of artists in the library stay, except those of Various Artists: of
 * those only the ones in use. A collaboration with an artist in the library
 * stays while its type is one the filters include.
 */
const USED_ALBUMS = [
  "SELECT release_group_id AS id FROM LibraryAlbums",
  "SELECT release_group_id AS id FROM LibraryUserExclusions",
  ...USED_EDITIONS.map((editions) =>
    `SELECT edition.release_group_id AS id FROM (${editions}) used JOIN AlbumEditions edition ON edition.id = used.id`),
  "SELECT release_group_id AS id FROM TrackFiles WHERE release_group_id IS NOT NULL",
  "SELECT album.id FROM TrackFiles file JOIN Albums album ON album.mbid = file.canonical_release_group_mbid",
  "SELECT id FROM Albums WHERE prune_sidecar_album(mbid)",
  `SELECT album.id FROM LibraryArtists followed JOIN Albums album ON album.artist_metadata_id = followed.artist_metadata_id
    WHERE album.artist_mbid IS NOT '${VARIOUS_ARTISTS_MBID}'`,
  `SELECT album.id FROM LibraryArtists followed
    JOIN Libraries library ON library.id = followed.library_id AND library.enabled = 1
    JOIN ReleaseGroupArtistCredits credit ON credit.artist_id = followed.artist_metadata_id
    JOIN Albums album ON album.id = credit.release_group_id
    WHERE followed.credited_scope IN ('release_credit', 'release_and_track_credit')
      AND LOWER(TRIM(COALESCE(album.artist_mbid, ''))) <> '${VARIOUS_ARTISTS_MBID}'
      AND prune_included_type(album.primary_type, album.secondary_types)`,
];

/** Albums whose type the filters leave out stay listed, without editions: those are fetched again when needed. */
const EXCLUDED_ALBUM_SQL = `
  (Albums.primary_type IS NOT NULL OR Albums.secondary_types IS NOT NULL)
  AND NOT prune_included_type(Albums.primary_type, Albums.secondary_types)
  AND NOT EXISTS (SELECT 1 FROM LibraryAlbums la WHERE la.release_group_id = Albums.id)
`;

const RECORDING_SAFETY_PREDICATE_SQL = `
  is_video = 0
  AND NOT EXISTS (SELECT 1 FROM Tracks t WHERE t.recording_id = Recordings.id)
  AND NOT EXISTS (SELECT 1 FROM TrackFiles tf WHERE tf.recording_id = Recordings.id OR tf.canonical_recording_mbid = Recordings.mbid)
  AND NOT EXISTS (SELECT 1 FROM LibraryVideos lv WHERE lv.video_recording_id = Recordings.id)
  AND NOT EXISTS (SELECT 1 FROM ProviderTrackMatches ptm WHERE ptm.recording_id = Recordings.id)
  AND NOT EXISTS (SELECT 1 FROM ProviderVideoMatches pvm WHERE pvm.recording_id = Recordings.id)
  AND NOT EXISTS (SELECT 1 FROM ArtistTopTracks att WHERE att.recording_id = Recordings.id)
  AND NOT EXISTS (SELECT 1 FROM PlaylistTracks pt WHERE pt.recording_id = Recordings.id)
  AND NOT prune_queued_recording(Recordings.id, Recordings.mbid)
`;

const ARTIST_SAFETY_PREDICATE_SQL = `
  NOT EXISTS (SELECT 1 FROM LibraryArtists la WHERE la.artist_metadata_id = ArtistMetadata.id)
  AND NOT EXISTS (SELECT 1 FROM Albums al WHERE al.artist_metadata_id = ArtistMetadata.id OR al.artist_mbid = ArtistMetadata.mbid)
  AND NOT EXISTS (SELECT 1 FROM AlbumEditions ae WHERE ae.artist_metadata_id = ArtistMetadata.id OR ae.artist_mbid = ArtistMetadata.mbid)
  AND NOT EXISTS (SELECT 1 FROM ReleaseGroupArtistCredits c WHERE c.artist_id = ArtistMetadata.id)
  AND NOT EXISTS (SELECT 1 FROM ReleaseArtistCredits c WHERE c.artist_id = ArtistMetadata.id)
  AND NOT EXISTS (SELECT 1 FROM TrackArtistCredits c WHERE c.artist_id = ArtistMetadata.id)
  AND NOT EXISTS (SELECT 1 FROM RecordingArtistCredits c WHERE c.artist_id = ArtistMetadata.id)
  AND NOT EXISTS (SELECT 1 FROM Recordings r WHERE r.artist_metadata_id = ArtistMetadata.id OR r.artist_mbid = ArtistMetadata.mbid)
  AND NOT EXISTS (SELECT 1 FROM TrackFiles tf WHERE tf.artist_metadata_id = ArtistMetadata.id OR tf.canonical_artist_mbid = ArtistMetadata.mbid)
  AND NOT EXISTS (SELECT 1 FROM ProviderArtistMatches pam WHERE pam.artist_id = ArtistMetadata.id AND pam.decision_source = 'manual')
  AND NOT prune_sidecar_artist(ArtistMetadata.id, ArtistMetadata.mbid)
`;

function loadSidecarReleaseGroupMbids(): Set<string> {
  const rows = db.prepare(`
    SELECT DISTINCT canonical_release_group_mbid AS mbid FROM MetadataFiles WHERE canonical_release_group_mbid IS NOT NULL
    UNION
    SELECT DISTINCT canonical_release_group_mbid AS mbid FROM ExtraFiles WHERE canonical_release_group_mbid IS NOT NULL
    UNION
    SELECT DISTINCT canonical_release_group_mbid AS mbid FROM LyricFiles WHERE canonical_release_group_mbid IS NOT NULL
  `).all() as Array<{ mbid: string }>;
  return new Set(rows.map((r) => r.mbid));
}

function loadSidecarReleaseMbids(): Set<string> {
  const rows = db.prepare(`
    SELECT DISTINCT canonical_release_mbid AS mbid FROM MetadataFiles WHERE canonical_release_mbid IS NOT NULL
    UNION
    SELECT DISTINCT canonical_release_mbid AS mbid FROM ExtraFiles WHERE canonical_release_mbid IS NOT NULL
    UNION
    SELECT DISTINCT canonical_release_mbid AS mbid FROM LyricFiles WHERE canonical_release_mbid IS NOT NULL
  `).all() as Array<{ mbid: string }>;
  return new Set(rows.map((r) => r.mbid));
}

function loadSidecarArtistIds(): Set<string> {
  const rows = db.prepare(`
    SELECT DISTINCT artist_id FROM MetadataFiles WHERE artist_id IS NOT NULL
    UNION
    SELECT DISTINCT artist_id FROM ExtraFiles WHERE artist_id IS NOT NULL
    UNION
    SELECT DISTINCT artist_id FROM LyricFiles WHERE artist_id IS NOT NULL
  `).all() as Array<{ artist_id: string }>;
  return new Set(rows.map((r) => String(r.artist_id)));
}

function loadStandaloneDownloadQueueRecordingRefs(): { mbids: Set<string>; ids: Set<number> } {
  const rows = db.prepare(`
    SELECT
      json_extract(payload, '$.canonicalRecordingMbid') AS mbid,
      CAST(json_extract(payload, '$.canonicalRecordingId') AS INTEGER) AS id
    FROM DownloadQueue
    WHERE plan_id IS NULL
  `).all() as Array<{ mbid: string | null; id: number | null }>;
  const mbids = new Set<string>();
  const ids = new Set<number>();
  for (const row of rows) {
    if (row.mbid) mbids.add(String(row.mbid));
    if (row.id != null && Number.isFinite(row.id)) ids.add(Number(row.id));
  }
  return { mbids, ids };
}

let queuedRecordings: ReturnType<typeof loadStandaloneDownloadQueueRecordingRefs> = { mbids: new Set(), ids: new Set() };

/** Makes what SQL cannot look up by index available to the conditions above. */
function registerPruningFunctions(target: Database.Database = db): void {
  const albumSidecars = loadSidecarReleaseGroupMbids();
  const editionSidecars = loadSidecarReleaseMbids();
  const artistSidecars = loadSidecarArtistIds();
  const filtering = getConfigSection("filtering");
  const included = new Map<string, number>();
  const flag = (value: boolean) => (value ? 1 : 0);
  queuedRecordings = loadStandaloneDownloadQueueRecordingRefs();

  target.function("prune_sidecar_album", (mbid) => flag(albumSidecars.has(String(mbid))));
  target.function("prune_sidecar_edition", (mbid) => flag(editionSidecars.has(String(mbid))));
  target.function("prune_sidecar_artist", (id, mbid) => flag(artistSidecars.has(String(id)) || artistSidecars.has(String(mbid))));
  target.function("prune_queued_recording", (id, mbid) =>
    flag(queuedRecordings.ids.has(Number(id)) || queuedRecordings.mbids.has(String(mbid))));
  target.function("prune_included_type", (primaryType, secondaryTypes) => {
    const key = JSON.stringify([primaryType, secondaryTypes]);
    const answer = included.get(key) ?? flag(getMusicBrainzReleaseGroupIncludeDecision({
      primary_type: primaryType as string | null,
      secondary_types: secondaryTypes as string | null,
    }, filtering).include);
    included.set(key, answer);
    return answer;
  });
}

interface UnusedRows {
  table: "Albums" | "AlbumEditions" | "Recordings" | "ArtistMetadata";
  where: string;
  /** Ids to keep although `where` selects them. */
  used?: string[];
}

const UNUSED_ALBUMS: UnusedRows = { table: "Albums", where: "TRUE", used: USED_ALBUMS };
const UNUSED_EDITIONS: UnusedRows = {
  table: "AlbumEditions",
  where: `EXISTS (SELECT 1 FROM Albums WHERE Albums.id = AlbumEditions.release_group_id AND ${EXCLUDED_ALBUM_SQL})`,
  used: USED_EDITIONS,
};
const UNUSED_RECORDINGS: UnusedRows = { table: "Recordings", where: RECORDING_SAFETY_PREDICATE_SQL };
const UNUSED_ARTISTS: UnusedRows = { table: "ArtistMetadata", where: ARTIST_SAFETY_PREDICATE_SQL };

const oneUnusedSql = ({ where, used }: UnusedRows) =>
  `id = @id AND ${where}${used ? ` AND NOT EXISTS (SELECT 1 FROM (${used.join(" UNION ALL ")}) WHERE id = @id)` : ""}`;

/** Ids of unused rows. Stops as soon as there are more than `limit`. */
async function findUnused(rows: UnusedRows, limit: number, beforeRead: () => Promise<boolean>): Promise<number[]> {
  const ids: number[] = [];
  const used = new Set<number>();
  for (const part of rows.used ?? []) {
    if (!await beforeRead()) return ids;
    for (const id of db.prepare(part).pluck().iterate() as IterableIterator<number>) used.add(id);
  }
  const last = db.prepare(`SELECT MAX(id) FROM ${rows.table}`).pluck().get() as number | null;
  const window = db.prepare(`SELECT id FROM ${rows.table} WHERE id > ? AND id <= ? AND ${rows.where}`).pluck();
  for (let from = 0; from < (last ?? 0) && ids.length <= limit; from += SCAN_WINDOW) {
    if (!await beforeRead()) break;
    ids.push(...(window.all(from, from + SCAN_WINDOW) as number[]).filter((id) => !used.has(id)));
  }
  return ids;
}

/**
 * Deletes plans that no monitored edition runs. Must run first: a plan keeps
 * its edition, and `AcquisitionPlanTracks` holds on to the tracks.
 */
async function pruneUnselectedPlans(max: number, beforeRead: () => Promise<boolean>): Promise<number> {
  const unselected = `
    NOT EXISTS (
      SELECT 1 FROM LibraryEditions le
      WHERE le.library_id = AcquisitionPlans.library_id AND le.edition_id = AcquisitionPlans.edition_id
        AND le.preferred_plan_key = AcquisitionPlans.plan_key
    )
    AND NOT EXISTS (SELECT 1 FROM DownloadQueue dq WHERE dq.plan_id = AcquisitionPlans.id)
    AND NOT EXISTS (
      SELECT 1 FROM commands cmd
      WHERE cmd.status IN ('queued', 'started')
        AND CAST(json_extract(cmd.payload, '$.acquisitionPlanId') AS INTEGER) = AcquisitionPlans.id
    )
  `;
  const next = db.prepare(`SELECT id FROM AcquisitionPlans WHERE id > ? AND ${unselected} ORDER BY id LIMIT ?`).pluck();
  const remove = db.prepare(`DELETE FROM AcquisitionPlans WHERE id = ? AND ${unselected}`);
  let removed = 0;
  let cursor = 0;
  while (removed < max && await beforeRead()) {
    const ids = next.all(cursor, Math.min(PLAN_BATCH_SIZE, max - removed)) as number[];
    if (ids.length === 0) break;
    cursor = ids[ids.length - 1];
    // One at a time: the tracks of a plan go with it, and on a hard disk those add up.
    await runGatedChunkedWrite(ids, (id) => {
      removed += remove.run(id).changes;
    }, PLAN_BATCH_SIZE, "housekeeping:prune-plans");
  }
  return removed;
}

/**
 * Deletes catalog rows nothing in the library needs, a few at a time. A large
 * backlog is left alone: row by row it would keep a hard disk busy for days.
 */
export async function pruneUnreferencedCatalog(
  options: CatalogPruningOptions = {},
): Promise<CatalogPruningSummary> {
  const summary: CatalogPruningSummary = {
    acquisitionPlansPruned: 0,
    albumsPruned: 0,
    editionsPruned: 0,
    recordingsPruned: 0,
    artistsPruned: 0,
    timedOut: false,
    backlog: false,
  };

  const maxRows = options.maxRowsPerStage ?? MAX_ROWS_PER_STAGE;
  const yieldFn = options.yieldToEventLoop ?? (() => new Promise<void>((resolve) => setImmediate(resolve)));
  const checkCancelled = () => {
    if (options.isCancelled?.()) throw new Error("Housekeeping cancellation requested");
  };
  const checkTimedOut = () => {
    if (options.isTimedOut?.()) {
      summary.timedOut = true;
      return true;
    }
    return false;
  };
  const beforeRead = async () => {
    checkCancelled();
    await yieldFn();
    return !checkTimedOut();
  };

  summary.acquisitionPlansPruned = await pruneUnselectedPlans(MAX_PLANS_PER_PASS, beforeRead);
  if (summary.timedOut) return summary;

  registerPruningFunctions();

  // An album without its editions must be fetched in full the next time it is opened.
  const forgetTracks = db.prepare(`
    UPDATE Albums SET content_hash = NULL
    WHERE id = (SELECT release_group_id FROM AlbumEditions WHERE ${oneUnusedSql(UNUSED_EDITIONS)})
      AND content_hash IS NOT NULL
  `);
  for (const [rows, counter] of [
    [UNUSED_ALBUMS, "albumsPruned"],
    [UNUSED_EDITIONS, "editionsPruned"],
    [UNUSED_RECORDINGS, "recordingsPruned"],
    [UNUSED_ARTISTS, "artistsPruned"],
  ] as const) {
    const ids = await findUnused(rows, maxRows, beforeRead);
    if (summary.timedOut) return summary;
    if (ids.length > maxRows) {
      summary.backlog = true;
      return summary;
    }
    // Checked again under the write lock: an import may have started to use the row.
    const remove = db.prepare(`DELETE FROM ${rows.table} WHERE ${oneUnusedSql(rows)}`);
    for (let next = 0; next < ids.length; next += DELETE_BATCH_SIZE) {
      checkCancelled();
      if (checkTimedOut()) return summary;
      await runGatedChunkedWrite(ids.slice(next, next + DELETE_BATCH_SIZE), (id, index) => {
        if (index === 0) queuedRecordings = loadStandaloneDownloadQueueRecordingRefs();
        if (rows === UNUSED_EDITIONS) forgetTracks.run({ id });
        summary[counter] += remove.run({ id }).changes;
      }, DELETE_BATCH_SIZE, `housekeeping:prune-${rows.table}`);
      await yieldFn();
    }
  }
  return summary;
}

/**
 * Rewrites the database without its unused catalog rows, when there are more
 * than a housekeeping pass removes. Holds the write lock until it is done, so it
 * belongs in `CompactDatabase`. Everything it leaves out is fetched from
 * MusicBrainz again when someone opens it. Returns the number of albums, or null
 * when nothing was done.
 */
export async function compactWithoutUnusedCatalog(threshold = MAX_ROWS_PER_STAGE): Promise<number | null> {
  const pause = async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    return true;
  };
  await pruneUnselectedPlans(Infinity, pause);
  registerPruningFunctions();
  let backlog = false;
  for (const rows of [UNUSED_ALBUMS, UNUSED_EDITIONS, UNUSED_RECORDINGS, UNUSED_ARTISTS]) {
    backlog ||= (await findUnused(rows, threshold, pause)).length > threshold;
  }
  if (!backlog) return null;

  return withGlobalSqliteWriteLock(async () => {
    registerPruningFunctions();
    const albums = await findUnused(UNUSED_ALBUMS, Infinity, pause);
    const editions = await findUnused(UNUSED_EDITIONS, Infinity, pause);
    await rewriteWithout(db.name, [
      { table: "Albums", where: "id IN (SELECT id FROM temp.unused_albums)", after: [] },
      { table: "AlbumEditions", where: "id IN (SELECT id FROM temp.unused_editions)", after: [] },
      {
        table: "Recordings",
        where: RECORDING_SAFETY_PREDICATE_SQL,
        after: ["Tracks", "TrackFiles", "LibraryVideos", "ProviderTrackMatches", "ProviderVideoMatches", "ArtistTopTracks", "PlaylistTracks"],
      },
      {
        table: "ArtistMetadata",
        where: ARTIST_SAFETY_PREDICATE_SQL,
        after: [
          "LibraryArtists", "Albums", "AlbumEditions", "Recordings", "TrackFiles", "ProviderArtistMatches",
          "ReleaseGroupArtistCredits", "ReleaseArtistCredits", "TrackArtistCredits", "RecordingArtistCredits",
        ],
      },
    ], {
      prepare: (target) => {
        registerPruningFunctions(target);
        for (const [name, ids] of [["unused_albums", albums], ["unused_editions", editions]] as const) {
          target.exec(`CREATE TEMP TABLE ${name} (id INTEGER PRIMARY KEY)`);
          const insert = target.prepare(`INSERT INTO temp.${name} VALUES (?)`);
          target.transaction(() => { for (const id of ids) insert.run(id); })();
        }
      },
      finish: (target) => {
        target.exec(`UPDATE Albums SET content_hash = NULL WHERE content_hash IS NOT NULL AND ${EXCLUDED_ALBUM_SQL}`);
      },
    });
    return albums.length;
  }, undefined, "compact:catalog");
}
