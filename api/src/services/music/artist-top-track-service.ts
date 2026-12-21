import { db, withSqliteWriteGate } from "../../database.js";
import { streamingProviderManager } from "../providers/index.js";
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
  rank: number;
};

function resolveArtistProjectionIdentity(artistId: string, artistMbid?: string | null): ArtistProjectionIdentity | null {
  const resolvedMbid = String(artistMbid || "").trim();
  const row = db.prepare(`
    SELECT metadata.id AS artistMetadataId, metadata.mbid AS artistMbid
    FROM ArtistMetadata metadata
    WHERE metadata.mbid = @artistMbid
       OR CAST(metadata.id AS TEXT) = @artistId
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

  static async rebuildForReleaseGroup(releaseGroupMbid: string, writeLabel: string): Promise<number> {
    const artist = db.prepare(`
      SELECT metadata.mbid AS artistId, metadata.mbid AS artistMbid
      FROM Albums album
      JOIN ArtistMetadata metadata
        ON metadata.id = album.artist_metadata_id OR metadata.mbid = album.artist_mbid
      WHERE album.mbid = ?
      LIMIT 1
    `).get(releaseGroupMbid) as { artistId?: string | number | null; artistMbid: string } | undefined;

    if (!artist) {
      return 0;
    }

    return this.rebuildForArtist(String(artist.artistId || artist.artistMbid), artist.artistMbid, writeLabel);
  }

  static ensureForArtist(artistId: string, artistMbid?: string | null): ArtistProjectionIdentity | null {
    const identity = resolveArtistProjectionIdentity(artistId, artistMbid);
    if (!identity) {
      return null;
    }

    const state = db.prepare(`
      SELECT 1
      FROM ArtistTopTrackProjectionState
      WHERE artist_metadata_id = ?
    `).get(identity.artistMetadataId);

    if (!state) {
      try {
        this.storeRanking(identity.artistMetadataId, this.rankTracks(identity));
      } catch (error: any) {
        if (error?.code !== "SQLITE_BUSY") {
          throw error;
        }
      }
    }

    return identity;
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
    return db.prepare(`
      WITH preferred_provider(id) AS (VALUES (@preferredProvider)),
      artist_rgs(id) AS MATERIALIZED (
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
          COALESCE(release.date, release_group.first_release_date) AS release_date,
          COALESCE(
            (
              SELECT provider_score.popularity
              FROM ProviderTrackMatches provider_match
              JOIN ProviderEditionMembers provider_member
                ON provider_member.id = provider_match.provider_edition_member_id
              JOIN ProviderItems provider_score
                ON provider_score.id = provider_member.member_item_id
              WHERE recording.id IS NOT NULL
                AND provider_match.recording_id = recording.id
                AND provider_match.match_state = 'accepted'
                AND provider_score.entity_type = 'track'
                AND provider_score.popularity IS NOT NULL
              ORDER BY
                CASE WHEN provider_score.provider = (SELECT id FROM preferred_provider) THEN 0 ELSE 1 END,
                provider_score.updated_at DESC,
                provider_score.provider ASC,
                provider_score.provider_id ASC
              LIMIT 1
            ),
            (
              SELECT provider_score.popularity
              FROM ProviderTrackMatches provider_match
              JOIN ProviderEditionMembers provider_member
                ON provider_member.id = provider_match.provider_edition_member_id
              JOIN ProviderItems provider_score
                ON provider_score.id = provider_member.member_item_id
              WHERE provider_match.track_id = track.id
                AND provider_match.match_state = 'accepted'
                AND provider_score.entity_type = 'track'
                AND provider_score.popularity IS NOT NULL
              ORDER BY
                CASE WHEN provider_score.provider = (SELECT id FROM preferred_provider) THEN 0 ELSE 1 END,
                provider_score.updated_at DESC,
                provider_score.provider ASC,
                provider_score.provider_id ASC
              LIMIT 1
            ),
            recording.popularity,
            0
          ) AS popularity,
          ROW_NUMBER() OVER (
            PARTITION BY COALESCE(track.recording_id, track.id)
            ORDER BY
              COALESCE(release.date, release_group.first_release_date) ASC,
              track.id ASC
          ) AS recording_rank
        FROM artist_releases
        CROSS JOIN Tracks track INDEXED BY idx_tracks_album_release_position
          ON track.album_edition_id = artist_releases.id
        JOIN AlbumEditions release ON release.id = track.album_edition_id
        JOIN Albums release_group ON release_group.id = release.release_group_id
        LEFT JOIN Recordings recording ON recording.id = track.recording_id
        WHERE recording.artist_metadata_id = @artistMetadataId
           OR recording.artist_mbid = @artistMbid
           OR release_group.artist_metadata_id = @artistMetadataId
           OR release_group.artist_mbid = @artistMbid
      ),
      deduplicated AS (
        SELECT track_id, track_mbid, recording_id, release_date, popularity
        FROM edition_tracks
        WHERE recording_rank = 1
      ),
      ranked AS (
        SELECT
          track_id,
          recording_id,
          popularity,
          release_date,
          ROW_NUMBER() OVER (
            ORDER BY popularity DESC, release_date DESC, track_mbid ASC
          ) AS rank
        FROM deduplicated
      )
      SELECT track_id, popularity, release_date, rank
      FROM ranked
      WHERE rank <= @limit
      ORDER BY rank
    `).all({
      artistMetadataId: identity.artistMetadataId,
      artistMbid: identity.artistMbid,
      preferredProvider: streamingProviderManager.getDefaultProviderId(),
      limit: ARTIST_TOP_TRACK_LIMIT,
    }) as RankedTrack[];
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
      for (const track of ranking) {
        rowCount += insert.run(artistMetadataId, track.popularity, track.release_date, track.rank, track.track_id).changes;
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
