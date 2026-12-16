import type Database from "better-sqlite3";
import type { LibraryStatsContract } from "../../contracts/catalog.js";
import { audioLibraryPredicate } from "./library-album-monitoring.js";

type CanonicalLibraryStatsRow = {
  artist_total: number;
  artist_monitored: number;
  artist_downloaded: number;
  album_total: number;
  album_monitored: number;
  album_with_tracks: number;
  track_total: number;
  track_monitored: number;
  video_total: number;
  video_monitored: number;
  video_incomplete: number;
};

type MissingAudioCountsRow = {
  album_incomplete: number;
  track_incomplete: number;
};

function readFileTotals(db: Database.Database): { count: number; totalSize: number } | null {
  try {
    const counter = db.prepare(`
      SELECT file_count AS count, total_size_bytes AS totalSize
      FROM LibraryFileCounters
      WHERE singleton_id = 1
    `).get() as { count: number; totalSize: number } | undefined;
    if (counter) {
      return counter;
    }
  } catch {
    // Legacy test database without LibraryFileCounters; fall back to TrackFiles.
  }

  try {
    return db.prepare(`
      SELECT COUNT(*) AS count, COALESCE(SUM(file_size), 0) AS totalSize
      FROM TrackFiles
    `).get() as { count: number; totalSize: number };
  } catch {
    return null;
  }
}

export function readLibraryStats(db: Database.Database): LibraryStatsContract {
  /*
   * Global canonical counters, using covering indexes and O(1) file counters:
   * - only row-existence monitoring in enabled Libraries contributes;
   * - every selected (Library, Track) occurrence must have its exact
   *   TrackFiles.library_id + track_id audio row;
   * - every selected video placement must have its exact
   *   TrackFiles.library_id + recording_id video row;
   * - each canonical Album/Track/Video is counted only once.
   */
  const audioPred = audioLibraryPredicate("library");

  const canonical = db.prepare(`
    WITH
    enabled_audio_libraries AS (
      SELECT library.id
      FROM Libraries library
      WHERE library.enabled = 1
        AND ${audioPred}
    ),
    video_recordings AS (
      SELECT id FROM Recordings WHERE is_video = 1
    ),
    distinct_monitored_editions AS (
      SELECT DISTINCT
        edition.id AS edition_id,
        library_album.release_group_id
      FROM LibraryAlbums library_album
      JOIN enabled_audio_libraries enabled_library
        ON enabled_library.id = library_album.library_id
      JOIN AlbumEditions edition
        ON edition.release_group_id = library_album.release_group_id
      JOIN LibraryEditions library_edition
        ON library_edition.library_id = library_album.library_id
       AND library_edition.edition_id = edition.id
    ),
    monitored_video_requirements AS (
      SELECT DISTINCT
        selected.video_recording_id AS recording_id,
        CASE
          WHEN selected.placement_mode = 'inline'
            THEN selected.placement_library_id
          ELSE selected.library_id
        END AS required_library_id
      FROM LibraryVideos selected
      JOIN Libraries selection_library
        ON selection_library.id = selected.library_id
       AND selection_library.enabled = 1
      JOIN Recordings recording
        ON recording.id = selected.video_recording_id
       AND recording.is_video = 1
      LEFT JOIN Libraries placement_library
        ON placement_library.id = selected.placement_library_id
      WHERE selected.placement_mode = 'separated'
         OR placement_library.enabled = 1
    )
    SELECT
      (SELECT COUNT(*) FROM ArtistMetadata) AS artist_total,
      (
        SELECT COUNT(DISTINCT library_artist.artist_metadata_id)
        FROM LibraryArtists library_artist
        JOIN Libraries library
          ON library.id = library_artist.library_id
         AND library.enabled = 1
      ) AS artist_monitored,
      (
        SELECT COUNT(*)
        FROM (
          SELECT DISTINCT library_artist.artist_metadata_id
          FROM LibraryArtists library_artist
          JOIN Libraries library
            ON library.id = library_artist.library_id
           AND library.enabled = 1
        ) monitored_artist
        WHERE EXISTS (
          SELECT 1
          FROM TrackFiles file INDEXED BY idx_track_files_artist_metadata
          WHERE file.artist_metadata_id = monitored_artist.artist_metadata_id
            AND (file.file_class = 'audio' OR file.file_type = 'track')
        )
      ) AS artist_downloaded,
      (SELECT COUNT(*) FROM Albums) AS album_total,
      (
        SELECT COUNT(DISTINCT library_album.release_group_id)
        FROM LibraryAlbums library_album
        JOIN enabled_audio_libraries enabled_library
          ON enabled_library.id = library_album.library_id
      ) AS album_monitored,
      (
        SELECT COUNT(DISTINCT dme.release_group_id)
        FROM distinct_monitored_editions dme
        WHERE EXISTS (
          SELECT 1
          FROM Tracks track INDEXED BY idx_tracks_edition_recording
          WHERE track.album_edition_id = dme.edition_id
            AND track.recording_id IS NOT NULL
            AND track.recording_id NOT IN (SELECT id FROM video_recordings)
        )
      ) AS album_with_tracks,
      (
        SELECT (SELECT COUNT(*) FROM Tracks)
          - (SELECT COUNT(*) FROM Tracks WHERE recording_id IS NULL)
          - (SELECT COUNT(*) FROM Recordings recording
             JOIN Tracks track ON track.recording_id = recording.id
             WHERE recording.is_video = 1)
      ) AS track_total,
      (
        SELECT COUNT(*)
        FROM distinct_monitored_editions dme
        JOIN Tracks track INDEXED BY idx_tracks_edition_recording
          ON track.album_edition_id = dme.edition_id
        WHERE track.recording_id IS NOT NULL
          AND track.recording_id NOT IN (SELECT id FROM video_recordings)
      ) AS track_monitored,
      (
        SELECT COUNT(*)
        FROM Recordings
        WHERE is_video = 1
      ) AS video_total,
      (
        SELECT COUNT(DISTINCT recording_id)
        FROM monitored_video_requirements
      ) AS video_monitored,
      (
        SELECT COUNT(DISTINCT requirement.recording_id)
        FROM monitored_video_requirements requirement
        WHERE NOT EXISTS (
          SELECT 1
          FROM TrackFiles video_file INDEXED BY idx_track_files_video_completion
          WHERE video_file.library_id = requirement.required_library_id
            AND video_file.recording_id = requirement.recording_id
            AND video_file.file_class = 'video'
        )
      ) AS video_incomplete
  `).get() as CanonicalLibraryStatsRow;

  // Single-pass missing-file scan across monitored editions so both
  // album_incomplete and track_incomplete are computed in one covering index pass.
  const missingAudio = db.prepare(`
    WITH
    enabled_audio_libraries AS (
      SELECT library.id
      FROM Libraries library
      WHERE library.enabled = 1
        AND ${audioPred}
    ),
    video_recordings AS (
      SELECT id FROM Recordings WHERE is_video = 1
    )
    SELECT
      COUNT(DISTINCT library_album.release_group_id) AS album_incomplete,
      COUNT(DISTINCT track.id) AS track_incomplete
    FROM LibraryAlbums library_album
    JOIN enabled_audio_libraries enabled_library
      ON enabled_library.id = library_album.library_id
    JOIN AlbumEditions edition
      ON edition.release_group_id = library_album.release_group_id
    JOIN LibraryEditions library_edition
      ON library_edition.library_id = library_album.library_id
     AND library_edition.edition_id = edition.id
    JOIN Tracks track INDEXED BY idx_tracks_edition_recording
      ON track.album_edition_id = edition.id
    WHERE track.recording_id IS NOT NULL
      AND track.recording_id NOT IN (SELECT id FROM video_recordings)
      AND NOT EXISTS (
        SELECT 1
        FROM TrackFiles track_file INDEXED BY idx_track_files_audio_completion
        WHERE track_file.library_id = library_album.library_id
          AND track_file.track_id = track.id
          AND track_file.file_class = 'audio'
      )
  `).get() as MissingAudioCountsRow;

  const albumWithTracks = Number(canonical.album_with_tracks || 0);
  const albumIncomplete = Number(missingAudio?.album_incomplete || 0);
  const trackMonitored = Number(canonical.track_monitored || 0);
  const trackIncomplete = Number(missingAudio?.track_incomplete || 0);
  const videoMonitored = Number(canonical.video_monitored || 0);
  const videoIncomplete = Number(canonical.video_incomplete || 0);

  const stats: LibraryStatsContract = {
    artists: {
      total: Number(canonical.artist_total || 0),
      monitored: Number(canonical.artist_monitored || 0),
      downloaded: Number(canonical.artist_downloaded || 0),
    },
    albums: {
      total: Number(canonical.album_total || 0),
      monitored: Number(canonical.album_monitored || 0),
      downloaded: Math.max(0, albumWithTracks - albumIncomplete),
    },
    tracks: {
      total: Number(canonical.track_total || 0),
      monitored: trackMonitored,
      downloaded: Math.max(0, trackMonitored - trackIncomplete),
    },
    videos: {
      total: Number(canonical.video_total || 0),
      monitored: videoMonitored,
      downloaded: Math.max(0, videoMonitored - videoIncomplete),
    },
  };

  const fileStats = readFileTotals(db);
  if (fileStats) {
    stats.files = {
      total: Number(fileStats.count || 0),
      totalSizeBytes: Number(fileStats.totalSize || 0),
    };
  }

  return stats;
}
