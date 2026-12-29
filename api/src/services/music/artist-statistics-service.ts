import { db, withSqliteWriteGate } from "../../database.js";
import { audioLibraryPredicate } from "./library-album-monitoring.js";

export interface ArtistStatisticsRow {
  artist_id: string;
  artist_metadata_id?: number;
  library_id?: number;
  artist_mbid: string | null;
  album_count: number;
  monitored_album_count: number;
  downloaded_album_count: number;
  track_count: number;
  monitored_track_count: number;
  track_file_count: number;
  video_count: number;
  size_on_disk: number;
  updated_at: string | null;
}

function normalizeArtistIds(artistIds?: Array<string | number | null | undefined>): string[] {
  return Array.from(new Set((artistIds ?? [])
    .map((artistId) => String(artistId ?? "").trim())
    .filter(Boolean)));
}

type ScopedArtist = {
  artistId: string;
  artistMbid: string | null;
  artistMetadataId: number | null;
};

/**
 * Port of Lidarr's ArtistStatistics rollup (NzbDrone.Core.ArtistStats):
 * compute per-album statistics, then sum them up to the artist. Lidarr rolls
 * Album → Artist; Discogenius rolls release-group → artist and adds a video
 * counter. The heavy per-release-group track/file counting (including the
 * stereo/spatial slot dedup) is delegated to download-state's
 * getReleaseGroupDownloadStatsMap — the single, already-tested source of truth —
 * rather than re-deriving it in a parallel query here.
 */
// Keeps every generated IN-list / VALUES clause well under SQLite's bound-
// parameter ceiling (SQLITE_MAX_VARIABLE_NUMBER). A full-library refresh
// enumerates all artists and processes them in chunks of this size.
const ARTIST_STATISTICS_CHUNK_SIZE = 200;
// SQL parameter bounds are not a latency budget. Commands release the event
// loop between smaller artist groups even when their parameter list would fit.
const ASYNC_ARTIST_STATISTICS_BATCH_SIZE = 5;

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

type ReleaseGroupProjectionStats = {
  totalTracks: number;
  downloadedTracks: number;
  isDownloaded: boolean;
};

/**
 * ArtistStatistics is a projection of persisted Library curation, not a
 * prediction of what the current filtering settings would curate next. Once an
 * enabled Library has selected an Edition, every exact (Library, Track)
 * occurrence remains a completion requirement until that row is withdrawn.
 *
 * The download-state helpers intentionally honour include_spatial/include_video
 * as acquisition-policy switches, so using them here made the projection
 * disagree with the canonical global dashboard whenever an existing Spatial
 * selection survived a later policy change.
 */
function getReleaseGroupProjectionStats(
  releaseGroupMbids: string[],
): Map<string, ReleaseGroupProjectionStats> {
  const result = new Map<string, ReleaseGroupProjectionStats>();
  for (const mbidChunk of chunk(releaseGroupMbids, 500)) {
    const rows = db.prepare(`
      WITH selected_requirements AS (
        SELECT DISTINCT
          album.mbid AS release_group_mbid,
          selected_album.library_id,
          track.id AS track_id
        FROM Albums album
        JOIN LibraryAlbums selected_album
          ON selected_album.release_group_id = album.id
        JOIN Libraries library
          ON library.id = selected_album.library_id
         AND library.enabled = 1
        JOIN LibraryEditions selected_edition
          ON selected_edition.library_id = selected_album.library_id
        JOIN AlbumEditions edition
          ON edition.id = selected_edition.edition_id
         AND edition.release_group_id = album.id
        JOIN Tracks track
          ON track.album_edition_id = edition.id
        JOIN Recordings recording
          ON recording.id = track.recording_id
         AND recording.is_video = 0
        WHERE album.mbid IN (${mbidChunk.map(() => "?").join(",")})
          AND ${audioLibraryPredicate("library")}
      )
      SELECT
        requirement.release_group_mbid,
        COUNT(*) AS total_tracks,
        SUM(CASE WHEN EXISTS (
          SELECT 1
          FROM TrackFiles file INDEXED BY idx_track_files_audio_completion
          WHERE file.library_id = requirement.library_id
            AND file.track_id = requirement.track_id
            AND file.file_class = 'audio'
        ) THEN 1 ELSE 0 END) AS downloaded_tracks
      FROM selected_requirements requirement
      GROUP BY requirement.release_group_mbid
    `).all(...mbidChunk) as Array<{
      release_group_mbid: string;
      total_tracks: number;
      downloaded_tracks: number;
    }>;
    for (const row of rows) {
      const totalTracks = Number(row.total_tracks || 0);
      const downloadedTracks = Number(row.downloaded_tracks || 0);
      result.set(String(row.release_group_mbid), {
        totalTracks,
        downloadedTracks,
        isDownloaded: totalTracks > 0 && downloadedTracks >= totalTracks,
      });
    }
  }
  for (const mbid of releaseGroupMbids) {
    if (!result.has(mbid)) {
      result.set(mbid, { totalTracks: 0, downloadedTracks: 0, isDownloaded: false });
    }
  }
  return result;
}

/** Compute statistics for an explicit, already-bounded set of artist ids. */
function calculateArtistStatisticsChunk(normalizedArtistIds: string[]): ArtistStatisticsRow[] {
  if (normalizedArtistIds.length === 0) {
    return [];
  }
  const numericIds = normalizedArtistIds
    .filter(value => Number.isSafeInteger(Number(value)) && String(Number(value)) === value)
    .map(Number);
  const artistFilter = ` WHERE (a.mbid IN (${normalizedArtistIds.map(() => "?").join(",")})${numericIds.length > 0
    ? ` OR a.id IN (${numericIds.map(() => "?").join(",")})` : ""})`;

  const scopedArtists = (db.prepare(`
    SELECT
           COALESCE(NULLIF(TRIM(CAST(a.mbid AS TEXT)), ''), CAST(a.id AS TEXT)) AS artist_id,
           NULLIF(TRIM(CAST(a.mbid AS TEXT)), '') AS artist_mbid,
           a.id AS artist_metadata_id
    FROM ArtistMetadata a
    ${artistFilter}
  `).all(...normalizedArtistIds, ...numericIds) as Array<{
    artist_id: string;
    artist_mbid: string | null;
    artist_metadata_id: number | null;
  }>).map<ScopedArtist>((row) => ({
    artistId: String(row.artist_id),
    artistMbid: row.artist_mbid ? String(row.artist_mbid) : null,
    artistMetadataId: row.artist_metadata_id == null ? null : Number(row.artist_metadata_id),
  }));

  if (scopedArtists.length === 0) {
    return [];
  }

  const scopedMbids = Array.from(new Set(
    scopedArtists.map((artist) => artist.artistMbid).filter((mbid): mbid is string => Boolean(mbid)),
  ));
  const scopedMetadataIds = Array.from(new Set(
    scopedArtists.map((artist) => artist.artistMetadataId).filter((id): id is number => id != null),
  ));
  // release-group scope + monitored flag, one row per (artist_mbid, release group)
  const scopeRows = scopedMbids.length === 0 ? [] : db.prepare(`
    WITH scope(artist_mbid, release_group_mbid) AS (
      SELECT artist_mbid, mbid FROM Albums WHERE artist_mbid IN (${scopedMbids.map(() => "?").join(",")})
      UNION
      SELECT artist_mbid, release_group_mbid FROM ArtistReleaseGroups WHERE artist_mbid IN (${scopedMbids.map(() => "?").join(",")})
    )
    SELECT scope.artist_mbid,
           scope.release_group_mbid,
           CASE WHEN scoped_group.id IS NOT NULL AND EXISTS (
             SELECT 1
             FROM Libraries library
             CROSS JOIN LibraryAlbums library_group
               ON library_group.library_id = library.id
              AND library_group.release_group_id = scoped_group.id
             WHERE library.enabled = 1
               AND ${audioLibraryPredicate("library")}
           ) THEN 1 ELSE 0 END AS monitored
    FROM scope
    LEFT JOIN Albums scoped_group ON scoped_group.mbid = scope.release_group_mbid
  `).all(...scopedMbids, ...scopedMbids) as Array<{
    artist_mbid: string;
    release_group_mbid: string;
    monitored: number;
  }>;

  const releaseGroupMbids = Array.from(new Set(scopeRows.map((row) => String(row.release_group_mbid))));
  const releaseGroupStats = getReleaseGroupProjectionStats(releaseGroupMbids);

  const scopeByMbid = new Map<string, Array<{ releaseGroupMbid: string; monitored: boolean }>>();
  for (const row of scopeRows) {
    const list = scopeByMbid.get(String(row.artist_mbid)) ?? [];
    list.push({ releaseGroupMbid: String(row.release_group_mbid), monitored: Number(row.monitored) === 1 });
    scopeByMbid.set(String(row.artist_mbid), list);
  }

  // Downloaded videos per artist link (mbid + metadata id). Keep the
  // recording_id and legacy canonical_recording_mbid probes in separate EXISTS
  // clauses so SQLite stays on covering indexes without OR-induced heap scans.
  const videoRows = (scopedMbids.length === 0 && scopedMetadataIds.length === 0) ? [] : db.prepare(`
    SELECT recording.artist_mbid AS artist_mbid,
           recording.artist_metadata_id AS artist_metadata_id,
           COUNT(*) AS video_count
    FROM Recordings recording
    WHERE recording.id IN (
      SELECT id FROM Recordings
      WHERE is_video = 1 AND artist_mbid IN (${scopedMbids.length > 0 ? scopedMbids.map(() => "?").join(",") : "NULL"})
      UNION
      SELECT id FROM Recordings
      WHERE is_video = 1 AND artist_metadata_id IN (${scopedMetadataIds.length > 0 ? scopedMetadataIds.map(() => "?").join(",") : "NULL"})
    )
      AND (
        EXISTS (
          SELECT 1
          FROM TrackFiles tf INDEXED BY idx_track_files_videos
          WHERE tf.file_type = 'video'
            AND tf.recording_id = recording.id
        )
        OR (
          recording.mbid IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM TrackFiles tf INDEXED BY idx_track_files_canonical_recording_type
            WHERE tf.canonical_recording_mbid = recording.mbid
              AND tf.file_type = 'video'
          )
        )
      )
    GROUP BY recording.artist_mbid, recording.artist_metadata_id
  `).all(...scopedMbids, ...scopedMetadataIds) as Array<{
    artist_mbid: string | null;
    artist_metadata_id: number | null;
    video_count: number;
  }>;

  const videoCountByMbid = new Map<string, number>();
  const videoCountByMetadataId = new Map<number, number>();
  for (const row of videoRows) {
    if (row.artist_mbid) {
      videoCountByMbid.set(String(row.artist_mbid), (videoCountByMbid.get(String(row.artist_mbid)) ?? 0) + Number(row.video_count || 0));
    } else if (row.artist_metadata_id != null) {
      videoCountByMetadataId.set(Number(row.artist_metadata_id), (videoCountByMetadataId.get(Number(row.artist_metadata_id)) ?? 0) + Number(row.video_count || 0));
    }
  }

  // size on disk per artist (tracks + videos), keyed by canonical artist mbid
  const sizeByMbid = new Map<string, number>();
  if (scopedMbids.length > 0) {
    const sizeRows = db.prepare(`
      SELECT canonical_artist_mbid AS artist_mbid, SUM(COALESCE(file_size, 0)) AS size_on_disk
      FROM TrackFiles
      WHERE file_type IN ('track', 'video')
        AND canonical_artist_mbid IN (${scopedMbids.map(() => "?").join(",")})
      GROUP BY canonical_artist_mbid
    `).all(...scopedMbids) as Array<{ artist_mbid: string; size_on_disk: number }>;
    for (const row of sizeRows) {
      sizeByMbid.set(String(row.artist_mbid), Number(row.size_on_disk || 0));
    }
  }

  return scopedArtists.map((artist) => {
    const releaseGroups = artist.artistMbid ? (scopeByMbid.get(artist.artistMbid) ?? []) : [];

    let albumCount = 0;
    let monitoredAlbumCount = 0;
    let downloadedAlbumCount = 0;
    let trackCount = 0;
    let monitoredTrackCount = 0;
    let trackFileCount = 0;

    for (const releaseGroup of releaseGroups) {
      const stats = releaseGroupStats.get(releaseGroup.releaseGroupMbid);
      const totalTracks = Number(stats?.totalTracks ?? 0);
      const downloadedTracks = Number(stats?.downloadedTracks ?? 0);

      albumCount += 1;
      trackCount += totalTracks;

      // Progress-bar numerator/denominator count monitored albums only, matching
      // Lidarr (unmonitored albums do not weigh on the artist's completion).
      if (releaseGroup.monitored) {
        monitoredAlbumCount += 1;
        monitoredTrackCount += totalTracks;
        trackFileCount += downloadedTracks;
        if (stats?.isDownloaded) {
          downloadedAlbumCount += 1;
        }
      }
    }

    const videoCount = (artist.artistMbid ? videoCountByMbid.get(artist.artistMbid) ?? 0 : 0)
      + (artist.artistMetadataId != null ? videoCountByMetadataId.get(artist.artistMetadataId) ?? 0 : 0);
    const sizeOnDisk = artist.artistMbid ? sizeByMbid.get(artist.artistMbid) ?? 0 : 0;

    return {
      artist_id: artist.artistId,
      artist_metadata_id: artist.artistMetadataId ?? undefined,
      artist_mbid: artist.artistMbid,
      album_count: albumCount,
      monitored_album_count: monitoredAlbumCount,
      downloaded_album_count: downloadedAlbumCount,
      track_count: trackCount,
      monitored_track_count: monitoredTrackCount,
      track_file_count: trackFileCount,
      video_count: videoCount,
      size_on_disk: sizeOnDisk,
      updated_at: null,
    };
  });
}

function readStoredStatistics(artistIds: readonly string[]): string {
  const ids = JSON.stringify(artistIds);
  return JSON.stringify(db.prepare(`
    SELECT * FROM ArtistStatistics WHERE artist_mbid IN (SELECT value FROM json_each(?))
    UNION
    SELECT * FROM ArtistStatistics WHERE artist_metadata_id IN (SELECT value FROM json_each(?))
  `).all(ids, ids));
}

export class ArtistStatisticsService {
  static getStatisticsMap(artistIds: string[]): Map<string, ArtistStatisticsRow> {
    const normalizedArtistIds = normalizeArtistIds(artistIds);
    if (normalizedArtistIds.length === 0) {
      return new Map();
    }

    const numericIds: number[] = [];
    const mbids: string[] = [];
    for (const id of normalizedArtistIds) {
      if (/^\d+$/.test(id)) {
        numericIds.push(Number(id));
      } else {
        mbids.push(id);
      }
    }

    const selectSql = `
      SELECT
        metadata.mbid AS artist_id,
        metadata.mbid AS artist_mbid,
        metadata.id AS artist_metadata_id,
        MAX(stats.album_count) AS album_count,
        MAX(stats.monitored_album_count) AS monitored_album_count,
        MAX(stats.downloaded_album_count) AS downloaded_album_count,
        MAX(stats.track_count) AS track_count,
        MAX(stats.monitored_track_count) AS monitored_track_count,
        MAX(stats.track_file_count) AS track_file_count,
        MAX(stats.video_count) AS video_count,
        MAX(stats.size_on_disk) AS size_on_disk,
        MAX(stats.updated_at) AS updated_at
      FROM ArtistMetadata metadata
      JOIN ArtistStatistics stats ON stats.artist_metadata_id = metadata.id
    `;

    // Per-library rows stamp the same artist-level totals; MAX collapses them.
    // SUM would multiply counts by LibraryArtists membership count.
    const rows: ArtistStatisticsRow[] = [];
    if (mbids.length > 0) {
      rows.push(...(db.prepare(`
        ${selectSql}
        WHERE metadata.mbid IN (${mbids.map(() => "?").join(",")})
        GROUP BY metadata.id, metadata.mbid
      `).all(...mbids) as ArtistStatisticsRow[]));
    }
    if (numericIds.length > 0) {
      rows.push(...(db.prepare(`
        ${selectSql}
        WHERE metadata.id IN (${numericIds.map(() => "?").join(",")})
        GROUP BY metadata.id, metadata.mbid
      `).all(...numericIds) as ArtistStatisticsRow[]));
    }

    const map = new Map<string, ArtistStatisticsRow>();
    for (const row of rows) {
      const key = String(row.artist_mbid || row.artist_id);
      map.set(key, { ...row, artist_id: key });
    }
    return map;
  }

  private static targetIds(artistIds?: Array<string | number | null | undefined>): string[] {
    const explicitIds = normalizeArtistIds(artistIds);
    const isFullRefresh = artistIds === undefined || (Array.isArray(artistIds) && artistIds.length === 0);

    const targetIds = isFullRefresh
      ? (db.prepare(`
          SELECT DISTINCT metadata.mbid AS artist_id
          FROM ArtistMetadata metadata
          JOIN LibraryArtists membership ON membership.artist_metadata_id = metadata.id
          WHERE metadata.mbid IS NOT NULL
        `).all() as Array<{ artist_id: string }>)
          .map((row) => String(row.artist_id))
      : explicitIds;

    return targetIds;
  }

  /** Synchronous writes for callers already inside a synchronous admitted unit. */
  static refresh(artistIds?: Array<string | number | null | undefined>): ArtistStatisticsRow[] {
    const rows = chunk(this.targetIds(artistIds), ARTIST_STATISTICS_CHUNK_SIZE)
      .flatMap(ids => calculateArtistStatisticsChunk(ids));
    this.persistRows(rows, artistIds === undefined || artistIds.length === 0);
    return rows;
  }

  /** Compute and persist artist statistics in bounded write-gated batches. */
  static async refreshAsync(
    artistIds?: Array<string | number | null | undefined>,
    options?: {
      isCancelled?: () => boolean;
      isTimedOut?: () => boolean;
      yieldToEventLoop?: () => Promise<void>;
      onProgress?: (completed: number, total: number) => void;
    },
  ): Promise<ArtistStatisticsRow[]> {
    const rows: ArtistStatisticsRow[] = [];
    const batches = chunk(this.targetIds(artistIds), ASYNC_ARTIST_STATISTICS_BATCH_SIZE);
    const yieldFn = options?.yieldToEventLoop ?? (() => new Promise<void>(resolve => setImmediate(resolve)));
    for (let i = 0; i < batches.length; i++) {
      const ids = batches[i];
      if (options?.isCancelled?.()) throw new Error("Housekeeping cancellation requested");
      if (options?.isTimedOut?.()) break;
      if (options?.yieldToEventLoop) {
        await options.yieldToEventLoop();
      }
      // The rollup reads for seconds on a slow disk, so it stays outside the
      // write gate. Somebody else may store newer numbers of the same artists
      // in the meantime; then these are counted again instead of put over them.
      let persisted: ArtistStatisticsRow[] | null = null;
      while (!persisted) {
        const storedBefore = readStoredStatistics(ids);
        const computed = calculateArtistStatisticsChunk(ids);
        if (options?.isCancelled?.()) throw new Error("Housekeeping cancellation requested");
        if (options?.isTimedOut?.()) return rows;
        persisted = await withSqliteWriteGate(
          () => readStoredStatistics(ids) === storedBefore ? this.persistRows(computed, false) : null,
          "statistics:projection-batch",
        );
      }
      rows.push(...persisted);
      options?.onProgress?.(i + 1, batches.length);
      await yieldFn();
    }
    if ((artistIds === undefined || artistIds.length === 0) && !options?.isTimedOut?.()) {
      await withSqliteWriteGate(() => this.persistRows([], true), "statistics:orphan-cleanup");
    }
    return rows;
  }

  private static persistRows(rows: ArtistStatisticsRow[], isFullRefresh: boolean): ArtistStatisticsRow[] {
    const upsert = db.prepare(`
      INSERT INTO ArtistStatistics (
        library_id, artist_metadata_id, artist_mbid, album_count, monitored_album_count, downloaded_album_count,
        track_count, monitored_track_count, track_file_count, video_count, size_on_disk, updated_at
      )
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP
      WHERE EXISTS (SELECT 1 FROM ArtistMetadata WHERE id = ?)
      ON CONFLICT(library_id, artist_metadata_id) DO UPDATE SET
        artist_mbid = excluded.artist_mbid,
        album_count = excluded.album_count,
        monitored_album_count = excluded.monitored_album_count,
        downloaded_album_count = excluded.downloaded_album_count,
        track_count = excluded.track_count,
        monitored_track_count = excluded.monitored_track_count,
        track_file_count = excluded.track_file_count,
        video_count = excluded.video_count,
        size_on_disk = excluded.size_on_disk,
        updated_at = CURRENT_TIMESTAMP
    `);

    const selectMemberships = db.prepare(`
      SELECT library_id FROM LibraryArtists WHERE artist_metadata_id = ?
    `);

    return db.transaction(() => {
      const persisted: ArtistStatisticsRow[] = [];
      const fallbackLibraries = (db.prepare(`SELECT id FROM Libraries WHERE enabled = 1 ORDER BY id LIMIT 1`).all() as Array<{ id: number }>)
        .map((m) => m.id);
      for (const row of rows) {
        const metadataId = row.artist_metadata_id;
        if (metadataId == null) continue;
        const memberships = selectMemberships.all(metadataId) as Array<{ library_id: number }>;
        const libraryIds = memberships.length > 0
          ? memberships.map((m) => m.library_id)
          : fallbackLibraries;
        let wrote = false;
        for (const libraryId of libraryIds) {
          const result = upsert.run(
            libraryId,
            metadataId,
            row.artist_mbid,
            Number(row.album_count || 0),
            Number(row.monitored_album_count || 0),
            Number(row.downloaded_album_count || 0),
            Number(row.track_count || 0),
            Number(row.monitored_track_count || 0),
            Number(row.track_file_count || 0),
            Number(row.video_count || 0),
            Number(row.size_on_disk || 0),
            metadataId,
          );
          if (result.changes > 0) wrote = true;
        }
        if (wrote) persisted.push(row);
      }

      if (isFullRefresh) {
        db.prepare(`
          DELETE FROM ArtistStatistics
          WHERE artist_metadata_id NOT IN (SELECT id FROM ArtistMetadata)
        `).run();
      }
      return persisted;
    })();
  }

  /**
   * Refresh every Artist projection whose canonical discography contains one
   * of these Albums. A release-group selection affects primary and credited
   * Artists alike, so refreshing only Albums.artist_mbid would leave
   * collaboration rows stale.
   */
  static refreshForReleaseGroupMbids(
    releaseGroupMbids: Array<string | number | null | undefined>,
  ): ArtistStatisticsRow[] {
    const normalizedMbids = normalizeArtistIds(releaseGroupMbids);
    if (normalizedMbids.length === 0) {
      return [];
    }

    const artistIds = new Set<string>();
    for (const mbidChunk of chunk(normalizedMbids, ARTIST_STATISTICS_CHUNK_SIZE)) {
      const placeholders = mbidChunk.map(() => "?").join(",");
      const rows = db.prepare(`
        WITH affected_artist_mbids(artist_mbid) AS (
          SELECT album.artist_mbid
          FROM Albums album
          WHERE album.mbid IN (${placeholders})

          UNION

          SELECT scope.artist_mbid
          FROM ArtistReleaseGroups scope
          WHERE scope.release_group_mbid IN (${placeholders})
        )
        SELECT COALESCE(NULLIF(TRIM(CAST(artist.mbid AS TEXT)), ''), CAST(artist.id AS TEXT)) AS artist_id
        FROM ArtistMetadata artist
        JOIN affected_artist_mbids affected
          ON affected.artist_mbid = artist.mbid
      `).all(...mbidChunk, ...mbidChunk) as Array<{ artist_id: string }>;
      for (const row of rows) {
        artistIds.add(String(row.artist_id));
      }
    }
    if (artistIds.size === 0) {
      return [];
    }
    return this.refresh([...artistIds]);
  }
}
