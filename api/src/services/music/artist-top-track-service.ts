import { db, withSqliteWriteGate } from "../../database.js";
import { normalizeTitle } from "../mediafiles/import-matching-utils.js";
import { loadCoverageUnitsForRecordings } from "./coverage-identity-repository.js";
import { buildLibraryArtistMonitoredExistsSql } from "./managed-artists.js";

export const ARTIST_TOP_TRACK_LIMIT = 100;

type ArtistProjectionIdentity = {
  artistMetadataId: number;
  artistMbid: string;
};

type RankedTrack = {
  track_id: number;
  popularity: number;
  release_date: string | null;
};

type RankedRecording = RankedTrack & { recording_id: number | null; title: string; has_file: 0 | 1 };

/**
 * One row per song, the most popular first. The recordings of a song on several
 * releases are one song, as in curation; a remix is another one. Of an album
 * version and an edit with the same title the most popular stays.
 */
function oncePerSong(recordings: readonly RankedRecording[]): RankedTrack[] {
  const { unitByRecording } = loadCoverageUnitsForRecordings(db, recordings.flatMap(({ recording_id }) => recording_id ?? []));
  const songs = new Map<string | number, RankedRecording>();
  const titles = new Set<string>();
  for (const recording of recordings) {
    const song = (recording.recording_id != null && unitByRecording.get(recording.recording_id)) || `track ${recording.track_id}`;
    const known = songs.get(song);
    if (known) {
      if (!known.has_file && recording.has_file) songs.set(song, { ...recording, popularity: known.popularity });
      continue;
    }
    const title = normalizeTitle(recording.title) || recording.title;
    if (titles.has(title)) continue;
    titles.add(title);
    songs.set(song, recording);
  }
  return [...songs.values()].slice(0, ARTIST_TOP_TRACK_LIMIT);
}

export function resolveArtistProjectionIdentity(artistId: string, artistMbid?: string | null): ArtistProjectionIdentity | null {
  const resolvedMbid = String(artistMbid || "").trim();
  const row = db.prepare(`
    SELECT metadata.id AS artistMetadataId, metadata.mbid AS artistMbid
    FROM ArtistMetadata metadata
    WHERE metadata.mbid = @artistMbid
       OR metadata.id = @artistId
       OR metadata.mbid = @artistId
    ORDER BY CASE WHEN metadata.mbid = @artistMbid THEN 0 ELSE 1 END
    LIMIT 1
  `).get({
    artistId,
    artistMbid: resolvedMbid || artistId,
  }) as ArtistProjectionIdentity | undefined;

  return row ?? null;
}

export class ArtistTopTrackService {
  static countMissingMonitoredArtists(): number {
    const row = db.prepare(`
      SELECT COUNT(*) AS count
      FROM ArtistMetadata metadata
      LEFT JOIN ArtistTopTrackProjectionState state ON state.artist_metadata_id = metadata.id
      WHERE ${buildLibraryArtistMonitoredExistsSql("metadata")}
        AND state.artist_metadata_id IS NULL
    `).get() as { count?: number } | undefined;
    return Number(row?.count || 0);
  }

  static async rebuildMissingMonitoredArtists(
    onProgress?: (progress: { index: number; total: number; artistName: string; rowCount: number }) => void,
  ): Promise<{ artists: number; rows: number }> {
    const artists = db.prepare(`
      SELECT metadata.mbid AS artistId, metadata.mbid AS artistMbid, metadata.name AS artistName,
             (
               SELECT MAX(membership.metadata_last_checked_at)
               FROM LibraryArtists membership
               WHERE membership.artist_metadata_id = metadata.id
             ) AS last_scanned
      FROM ArtistMetadata metadata
      LEFT JOIN ArtistTopTrackProjectionState state ON state.artist_metadata_id = metadata.id
      WHERE ${buildLibraryArtistMonitoredExistsSql("metadata")}
        AND state.artist_metadata_id IS NULL
      ORDER BY (last_scanned IS NULL) ASC, last_scanned DESC, metadata.name ASC
    `).all() as Array<{ artistId: string | number; artistMbid: string; artistName: string }>;

    let rows = 0;
    for (let index = 0; index < artists.length; index += 1) {
      const artist = artists[index];
      const rowCount = await this.rebuildForArtist(String(artist.artistId), artist.artistMbid, "library-index:top-tracks");
      rows += rowCount;
      onProgress?.({
        index: index + 1,
        total: artists.length,
        artistName: artist.artistName,
        rowCount,
      });
    }

    return { artists: artists.length, rows };
  }

  /** Rank outside the writer gate: for a large discography the ranking query runs for seconds. */
  static async rebuildForArtist(artistId: string, artistMbid: string | null, writeLabel: string): Promise<number> {
    const identity = resolveArtistProjectionIdentity(artistId, artistMbid);
    if (!identity) {
      return 0;
    }
    const ranking = this.rankTracks(identity);
    return withSqliteWriteGate(() => this.storeRanking(identity.artistMetadataId, ranking), writeLabel);
  }

  private static rankTracks(identity: ArtistProjectionIdentity): RankedTrack[] {
    return oncePerSong(db.prepare(`
      WITH artist_rgs(id) AS MATERIALIZED (
        SELECT album.id
        FROM Albums album
        WHERE album.artist_metadata_id = @artistMetadataId
           OR album.artist_mbid = @artistMbid

        UNION

        SELECT scope.release_group_id
        FROM ArtistReleaseGroups scope
        WHERE scope.artist_metadata_id = @artistMetadataId
          AND scope.release_group_id IS NOT NULL

        UNION

        SELECT album.id
        FROM ArtistReleaseGroups scope
        JOIN Albums album ON album.mbid = scope.release_group_mbid
        WHERE scope.artist_mbid = @artistMbid
      ),
      artist_releases(id) AS (
        SELECT DISTINCT library_release.edition_id
        FROM artist_rgs
        CROSS JOIN LibraryAlbums library_group
          ON library_group.release_group_id = artist_rgs.id
        CROSS JOIN LibraryEditions library_release
          ON library_release.library_id = library_group.library_id
         AND library_release.edition_id IN (
           SELECT id FROM AlbumEditions WHERE release_group_id = artist_rgs.id
         )
        CROSS JOIN AlbumEditions selected_release
          ON selected_release.id = library_release.edition_id
         AND selected_release.release_group_id = library_group.release_group_id
      ),
      edition_tracks AS (
        SELECT
          track.id AS track_id,
          track.mbid AS track_mbid,
          track.recording_id,
          track.title,
          COALESCE(release.date, release_group.first_release_date) AS release_date,
          MAX(entry.popularity, COALESCE(recording.popularity, 0)) AS popularity,
          EXISTS (SELECT 1 FROM TrackFiles file WHERE file.track_id = track.id AND file.file_type = 'track') AS has_file,
          ROW_NUMBER() OVER (
            PARTITION BY COALESCE(track.recording_id, track.id)
            ORDER BY
              EXISTS (SELECT 1 FROM TrackFiles file WHERE file.track_id = track.id AND file.file_type = 'track') DESC,
              COALESCE(release.date, release_group.first_release_date) ASC,
              track.id ASC
          ) AS recording_rank
        FROM artist_releases
        CROSS JOIN TrackLibraryIndex entry ON entry.album_edition_id = artist_releases.id
        JOIN Tracks track ON track.id = entry.track_id
        JOIN AlbumEditions release ON release.id = track.album_edition_id
        JOIN Albums release_group ON release_group.id = release.release_group_id
        LEFT JOIN Recordings recording ON recording.id = track.recording_id
        WHERE recording.artist_metadata_id = @artistMetadataId
           OR recording.artist_mbid = @artistMbid
           OR release_group.artist_metadata_id = @artistMetadataId
           OR release_group.artist_mbid = @artistMbid
      )
      SELECT track_id, recording_id, title, popularity, release_date, has_file
      FROM edition_tracks
      WHERE recording_rank = 1
      ORDER BY popularity DESC, release_date DESC, track_mbid ASC
      LIMIT @limit
    `).all({
      artistMetadataId: identity.artistMetadataId,
      artistMbid: identity.artistMbid,
      // Enough to have a full list after the same songs are taken together.
      limit: ARTIST_TOP_TRACK_LIMIT * 5,
    }) as RankedRecording[]);
  }

  private static storeRanking(artistMetadataId: number, ranking: RankedTrack[]): number {
    return db.transaction(() => {
      db.prepare("DELETE FROM ArtistTopTracks WHERE artist_metadata_id = ?").run(artistMetadataId);

      // The ranking was read before the gate: a track deleted in between has no row to index.
      const insert = db.prepare(`
        INSERT INTO ArtistTopTracks (
          artist_metadata_id, track_id, recording_id, popularity, release_date, rank, updated_at
        )
        SELECT ?, id, recording_id, ?, ?, ?, CURRENT_TIMESTAMP
        FROM Tracks
        WHERE id = ?
      `);
      let rowCount = 0;
      for (const [index, track] of ranking.entries()) {
        rowCount += insert.run(artistMetadataId, track.popularity, track.release_date, index + 1, track.track_id).changes;
      }

      db.prepare(`
        INSERT INTO ArtistTopTrackProjectionState (artist_metadata_id, row_count, updated_at)
        VALUES (?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(artist_metadata_id) DO UPDATE SET
          row_count = excluded.row_count,
          updated_at = CURRENT_TIMESTAMP
      `).run(artistMetadataId, rowCount);

      return rowCount;
    })();
  }
}
