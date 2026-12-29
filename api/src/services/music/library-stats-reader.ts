import type Database from "better-sqlite3";
import type { LibraryStatsContract } from "../../contracts/catalog.js";
import { audioLibraryPredicate } from "./library-album-monitoring.js";

type LibraryStatsRow = {
  artist_monitored: number;
  artist_downloaded: number;
  album_monitored: number;
  album_with_tracks: number;
  album_incomplete: number;
  track_monitored: number;
  track_incomplete: number;
  video_monitored: number;
  video_incomplete: number;
};

/**
 * What the enabled libraries monitor and hold. Nothing here reads the
 * catalogue: tracks come from TrackLibraryIndex and files from the completion
 * indexes, so the cost follows the size of the library.
 *
 * - Every monitored (library, track) pair needs its own audio file, and every
 *   video placement its own video file, before it counts as downloaded.
 * - Each artist, album, track and video is counted once.
 */
export function readLibraryStats(db: Database.Database): LibraryStatsContract {
  const row = db.prepare(`
    WITH
    audio_libraries AS MATERIALIZED (
      SELECT library.id
      FROM Libraries library
      WHERE library.enabled = 1
        AND ${audioLibraryPredicate("library")}
    ),
    monitored_artists AS (
      SELECT DISTINCT library_artist.artist_metadata_id AS id
      FROM LibraryArtists library_artist
      JOIN Libraries library ON library.id = library_artist.library_id AND library.enabled = 1
      WHERE library_artist.policy <> 'none'
    ),
    monitored_albums AS MATERIALIZED (
      SELECT library_album.library_id, library_album.release_group_id AS album_id
      FROM LibraryAlbums library_album
      WHERE library_album.library_id + 0 IN (SELECT id FROM audio_libraries)
      ORDER BY library_album.release_group_id
    ),
    monitored_tracks AS (
      -- Drive from monitored_albums ordered by release_group_id so AlbumEditions
      -- stays on covering index idx_album_releases_release_group_id instead of
      -- randomly seeking the AlbumEditions table heap for every monitored edition.
      -- Grouping and ordering by (album_id, track_id) collapses multi-library
      -- occurrences in one sort and feeds the outer album roll-up already
      -- ordered by album_id, avoiding 4 separate COUNT(DISTINCT) temp B-trees.
      SELECT
        album.album_id,
        entry.track_id,
        MAX(NOT EXISTS (
          SELECT 1
          FROM TrackFiles track_file INDEXED BY idx_track_files_audio_completion
          WHERE track_file.library_id = album.library_id
            AND track_file.track_id = entry.track_id
            AND track_file.file_class = 'audio'
        )) AS missing
      FROM monitored_albums album
      CROSS JOIN AlbumEditions edition
        ON edition.release_group_id = album.album_id
      CROSS JOIN LibraryEditions library_edition
        ON library_edition.library_id = album.library_id
       AND library_edition.edition_id = edition.id
      CROSS JOIN TrackLibraryIndex entry
        ON entry.album_edition_id = edition.id
      GROUP BY album.album_id, entry.track_id
      ORDER BY album.album_id, entry.track_id
    ),
    monitored_videos AS (
      SELECT DISTINCT
        selected.video_recording_id AS recording_id,
        CASE
          WHEN selected.placement_mode = 'inline' THEN selected.placement_library_id
          ELSE selected.library_id
        END AS library_id
      FROM LibraryVideos selected
      JOIN Libraries selection_library
        ON selection_library.id = selected.library_id
       AND selection_library.enabled = 1
      LEFT JOIN Libraries placement_library ON placement_library.id = selected.placement_library_id
      WHERE selected.placement_mode = 'separated' OR placement_library.enabled = 1
    )
    SELECT
      (SELECT COUNT(*) FROM monitored_artists) AS artist_monitored,
      (
        SELECT COUNT(*)
        FROM monitored_artists artist
        WHERE EXISTS (
          SELECT 1
          FROM TrackFiles file INDEXED BY idx_track_files_artist_audio
          WHERE file.artist_metadata_id = artist.id
            AND (file.file_class = 'audio' OR file.file_type = 'track')
        )
      ) AS artist_downloaded,
      (SELECT COUNT(DISTINCT album_id) FROM monitored_albums) AS album_monitored,
      track_stats.album_with_tracks,
      track_stats.album_incomplete,
      track_stats.track_monitored,
      track_stats.track_incomplete,
      (SELECT COUNT(DISTINCT recording_id) FROM monitored_videos) AS video_monitored,
      (
        SELECT COUNT(DISTINCT video.recording_id)
        FROM monitored_videos video
        WHERE NOT EXISTS (
          SELECT 1
          FROM TrackFiles video_file INDEXED BY idx_track_files_video_completion
          WHERE video_file.library_id = video.library_id
            AND video_file.recording_id = video.recording_id
            AND video_file.file_class = 'video'
        )
      ) AS video_incomplete
    FROM (
      SELECT
        COUNT(*) AS album_with_tracks,
        COALESCE(SUM(album_missing), 0) AS album_incomplete,
        COALESCE(SUM(track_count), 0) AS track_monitored,
        COALESCE(SUM(missing_tracks), 0) AS track_incomplete
      FROM (
        SELECT
          album_id,
          COUNT(*) AS track_count,
          SUM(missing) AS missing_tracks,
          MAX(missing) AS album_missing
        FROM monitored_tracks
        GROUP BY album_id
      )
    ) track_stats
  `).get() as LibraryStatsRow;

  const files = db.prepare("SELECT file_count, total_size_bytes FROM LibraryFileCounters")
    .get() as { file_count: number; total_size_bytes: number };
  return {
    artists: { monitored: row.artist_monitored, downloaded: row.artist_downloaded },
    albums: { monitored: row.album_monitored, downloaded: row.album_with_tracks - row.album_incomplete },
    tracks: { monitored: row.track_monitored, downloaded: row.track_monitored - row.track_incomplete },
    videos: { monitored: row.video_monitored, downloaded: row.video_monitored - row.video_incomplete },
    files: { total: files.file_count, totalSizeBytes: files.total_size_bytes },
  };
}
