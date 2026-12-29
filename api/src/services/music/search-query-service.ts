import { db } from "../../database.js";
import { toFtsPrefixQuery } from "../../utils/fts.js";
import { planHeadlineQualitySql } from "../../utils/display-quality-sql.js";
import {
  albumCoverLocalUrl,
  imageContainerFromImagesColumn,
  mapArtistArtworkToLocalUrl,
  videoCoverLocalUrl,
} from "../metadata/media-cover-service.js";
import {
  buildLibraryArtistMonitoredExistsSql,
  isArtistFollowed,
  isArtistLibraryMonitored,
  libraryArtistMonitoredSelectSql,
} from "./managed-artists.js";
import type { SearchResultContract } from "../../contracts/catalog.js";

export const SEARCH_TYPES = ["artists", "albums", "tracks", "videos"] as const;
export type SearchType = (typeof SEARCH_TYPES)[number];

export interface LocalSearchParams {
  query: string;
  limit: number;
  types: SearchType[];
  artist?: string;
}

export interface LocalSearchResult {
  artists: SearchResultContract[];
  albums: SearchResultContract[];
  tracks: SearchResultContract[];
  videos: SearchResultContract[];
  addedArtistMbids: string[];
  addedAlbumMbids: string[];
}

export interface RemoteSearchLocalStatusResult {
  artists: Array<{
    id: number;
    mbid: string;
    picture: string | null;
    cover_image_url: string | null;
    monitored: boolean;
    in_library: boolean;
  }>;
  albums: Array<{
    mbid: string;
    monitored: boolean;
  }>;
}

export function formatSearchResult(
  item: any,
  type: "artist" | "album" | "track" | "video",
): SearchResultContract {
  const result: SearchResultContract = {
    id: item.id?.toString(),
    name: item.name || item.title,
    type,
    monitored: item.monitored || false,
    in_library: item.in_library || false,
    quality: item.quality,
    explicit: item.explicit,
    duration: item.duration,
    release_date: item.release_date || item.releaseDate || null,
  };

  result.subtitle = item.subtitle || (type !== "artist" ? item.artist_name || item.artist?.name : null) || null;

  if (type === "artist") {
    result.imageId = item.picture || null;
  } else if (type === "video") {
    result.imageId = item.image_id || item.imageId || item.image || null;
  } else {
    result.imageId = item.cover_id || item.cover || item.image || item.imageId || null;
  }

  return result;
}

function loadRowsByMbid<T>(selectPrefix: string, mbids: Array<string | null | undefined>): T[] {
  const unique = [...new Set(mbids.filter((mbid): mbid is string => Boolean(mbid)))];
  if (unique.length === 0) return [];
  return db.prepare(`${selectPrefix} (${unique.map(() => "?").join(", ")})`).all(...unique) as T[];
}

export function runLocalSearch(params: LocalSearchParams): LocalSearchResult {
  const { query, limit, types } = params;
  const artistParam = String(params.artist ?? "").trim();
  const requestedTypeSet = new Set(types);

  const artists: SearchResultContract[] = [];
  const albums: SearchResultContract[] = [];
  const tracks: SearchResultContract[] = [];
  const videos: SearchResultContract[] = [];
  const addedArtistMbids: string[] = [];
  const addedAlbumMbids: string[] = [];

  if (requestedTypeSet.has("artists")) {
    const ftsQuery = toFtsPrefixQuery(query);
    let matchedArtistIds = ftsQuery
      ? (db.prepare(`
          SELECT entity_id AS id
          FROM CatalogSearch
          WHERE CatalogSearch MATCH ? AND entity_type = 'artist'
          LIMIT ?
        `).all(ftsQuery, limit * 2) as Array<{ id: string }>).map((row) => row.id)
      : [];
    if (matchedArtistIds.length === 0 && query.trim().length > 0) {
      const fallbackArtists = db.prepare(`
        SELECT id
        FROM ArtistMetadata
        WHERE name LIKE ?
        LIMIT ?
      `).all(`%${query}%`, limit * 2) as Array<{ id: string }>;
      matchedArtistIds = fallbackArtists.map((row) => row.id);
    }
    const artistMarks = matchedArtistIds.map(() => "?").join(", ");
    // Prefer MB-linked rows over provider-only duplicates with the same
    // name (COLLATE NOCASE uses idx_artists_name; avoid lower() scans).
    // Two MusicBrainz artists may share a name (Bastille the UK band vs
    // Bastille the electronic alias). Dropping every row that has *any*
    // same-name sibling hid both of them from global search.
    const localArtists = matchedArtistIds.length === 0 ? [] : db
      .prepare(
        `SELECT current_artist.id, current_artist.mbid, current_artist.name,
                current_artist.disambiguation,
                current_artist.picture, current_artist.cover_image_url,
                current_artist.images,
                ${libraryArtistMonitoredSelectSql("current_artist")} AS monitor
         FROM ArtistMetadata current_artist
         WHERE current_artist.id IN (${artistMarks})
           AND (
             current_artist.mbid IS NOT NULL
             OR NOT EXISTS (
               SELECT 1
               FROM ArtistMetadata canonical_artist
               WHERE canonical_artist.mbid IS NOT NULL
                 AND canonical_artist.name = current_artist.name COLLATE NOCASE
             )
           )
         ORDER BY
           CASE WHEN ${buildLibraryArtistMonitoredExistsSql("current_artist")} THEN 0 ELSE 1 END,
           CASE WHEN current_artist.mbid IS NOT NULL THEN 0 ELSE 1 END,
           current_artist.popularity DESC
         LIMIT ?`,
      )
      .all(...matchedArtistIds, limit) as any[];

    for (const row of localArtists) {
      if (row.mbid) addedArtistMbids.push(row.mbid);
      artists.push(formatSearchResult({
        id: row.mbid || String(row.id),
        name: row.name,
        subtitle: row.disambiguation || null,
        picture: mapArtistArtworkToLocalUrl({
          artistMbid: row.mbid,
          servarrMetadataData: imageContainerFromImagesColumn(row.images),
          providerCandidates: [
            { imageId: row.picture },
            { imageId: row.cover_image_url },
          ],
        }) || row.cover_image_url || row.picture,
        monitored: isArtistFollowed(row.id),
        in_library: !!row.monitor,
      }, "artist"));
    }
  }

  if (requestedTypeSet.has("albums")) {
    let matchedAlbumMbids: string[] = [];

    if (artistParam) {
      const titleQuery = query.replace(new RegExp(artistParam.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "ig"), " ").replace(/\s+/g, " ").trim() || query;
      const titleTokens = (titleQuery.normalize("NFKC").match(/[\p{L}\p{N}]+/gu) || [])
        .filter((token) => token.length >= 2)
        .slice(0, 8);
      const ftsQuery = titleTokens.length > 0
        ? titleTokens.map((token) => `"${token.replace(/"/g, '""')}"*`).join(" AND ")
        : null;
      if (ftsQuery) {
        matchedAlbumMbids = (db.prepare(`
          SELECT cs.entity_id AS mbid
          FROM CatalogSearch cs
          JOIN Albums rg ON rg.mbid = cs.entity_id
          JOIN ArtistMetadata a ON a.mbid = rg.artist_mbid
          WHERE cs.entity_type = 'album'
            AND CatalogSearch MATCH ?
            AND a.name LIKE ?
          LIMIT ?
        `).all(ftsQuery, `%${artistParam}%`, limit) as Array<{ mbid: string }>).map((row) => row.mbid);
      }
      if (matchedAlbumMbids.length === 0 && titleTokens.length > 0) {
        const titleConditions = titleTokens.map(() => "(rg.title LIKE ? OR e.title LIKE ?)").join(" AND ");
        const titleParams = titleTokens.flatMap((token) => [`%${token}%`, `%${token}%`]);
        matchedAlbumMbids = (db.prepare(`
          SELECT DISTINCT rg.mbid
          FROM Albums rg
          LEFT JOIN AlbumEditions e ON e.release_group_id = rg.id
          WHERE rg.artist_mbid IN (SELECT mbid FROM ArtistMetadata WHERE name LIKE ?)
            AND ${titleConditions}
          LIMIT ?
        `).all(`%${artistParam}%`, ...titleParams, limit) as Array<{ mbid: string }>).map((row) => row.mbid);
      }
    } else {
      const exactArtistMbids = (db.prepare(`
        SELECT mbid
        FROM ArtistMetadata
        WHERE name = ? COLLATE NOCASE AND mbid IS NOT NULL
        LIMIT 8
      `).all(query.trim()) as Array<{ mbid: string }>).map((row) => row.mbid);
      if (exactArtistMbids.length > 0) {
        const artistMarks = exactArtistMbids.map(() => "?").join(", ");
        matchedAlbumMbids = (db.prepare(`
          SELECT rg.mbid
          FROM Albums rg
          WHERE rg.artist_mbid IN (${artistMarks})
          ORDER BY (rg.first_release_date IS NULL) ASC, rg.first_release_date DESC, rg.title ASC
          LIMIT ?
        `).all(...exactArtistMbids, limit) as Array<{ mbid: string }>).map((row) => row.mbid);
      }
      const ftsQuery = toFtsPrefixQuery(query);
      if (matchedAlbumMbids.length < limit && ftsQuery) {
        const already = new Set(matchedAlbumMbids);
        const ftsHits = (db.prepare(`
          SELECT entity_id AS mbid
          FROM CatalogSearch
          WHERE CatalogSearch MATCH ? AND entity_type = 'album'
          LIMIT ?
        `).all(ftsQuery, limit) as Array<{ mbid: string }>)
          .map((row) => row.mbid)
          .filter((mbid) => !already.has(mbid));
        matchedAlbumMbids = [...matchedAlbumMbids, ...ftsHits].slice(0, limit);
      }

      const tokens = query.trim().split(/\s+/).filter(Boolean).slice(0, 8);
      const indexedTokens = tokens.filter((token) => token.length >= 3);
      if (matchedAlbumMbids.length === 0 && indexedTokens.length > 0) {
        const candidates = indexedTokens.map(() => "title LIKE ?").join(" OR ");
        const likeConditions = tokens.map(() => "(rg.title LIKE ? OR e.title LIKE ? OR a.name LIKE ?)").join(" AND ");
        const indexedParams = indexedTokens.map((token) => `%${token}%`);
        const tokenParams = tokens.flatMap((t) => [`%${t}%`, `%${t}%`, `%${t}%`]);
        const fallbackMbids = db.prepare(`
          WITH matched AS MATERIALIZED (
            SELECT rowid / 4 AS id, entity_type FROM CatalogSubstringSearch WHERE ${candidates}
          ), candidate AS MATERIALIZED (
            SELECT id FROM matched WHERE entity_type = 'album'
            UNION
            SELECT album.id
            FROM matched
            CROSS JOIN ArtistMetadata artist ON artist.id = matched.id
            CROSS JOIN Albums album ON album.artist_mbid = artist.mbid
            WHERE matched.entity_type = 'artist'
          )
          SELECT DISTINCT rg.mbid
          FROM candidate
          CROSS JOIN Albums rg ON rg.id = candidate.id
          LEFT JOIN ArtistMetadata a ON a.mbid = rg.artist_mbid
          LEFT JOIN AlbumEditions e ON e.release_group_id = rg.id
          WHERE ${likeConditions}
          LIMIT ?
        `).all(...indexedParams, ...tokenParams, limit) as Array<{ mbid: string }>;
        matchedAlbumMbids = fallbackMbids.map((r) => r.mbid);
      }
    }
    const albumMarks = matchedAlbumMbids.map(() => "?").join(", ");
    const localReleaseGroups = matchedAlbumMbids.length === 0 ? [] : db
      .prepare(
        `SELECT
          rg.mbid AS id,
          rg.title,
          rg.first_release_date AS release_date,
          rg.primary_type,
          a.name AS artist_name,
          rg.images,
          (
            SELECT ${planHeadlineQualitySql("plan.id")}
            FROM LibraryEditions library_release
            JOIN Libraries library
              ON library.id = library_release.library_id
             AND library.enabled = 1
            JOIN quality_profiles quality_profile
              ON quality_profile.id = library.quality_profile_id
            JOIN AlbumEditions selected_release
              ON selected_release.id = library_release.edition_id
             AND selected_release.release_group_id = rg.id
            JOIN SelectedAcquisitionPlans plan
              ON plan.library_edition_id = library_release.id
             AND plan.state = 'current'
            JOIN AcquisitionPlanSources source
              ON source.plan_id = plan.id
             AND source.id = (
               SELECT preferred_source.id
               FROM AcquisitionPlanSources preferred_source
               WHERE preferred_source.plan_id = plan.id
               ORDER BY
                 CASE preferred_source.role WHEN 'primary' THEN 0 ELSE 1 END,
                 preferred_source.sort_order,
                 preferred_source.id
               LIMIT 1
             )
            JOIN ProviderEditionMatches release_match
              ON release_match.id = source.provider_edition_match_id
             AND release_match.match_state = 'accepted'
            JOIN ProviderItems provider_release
              ON provider_release.id = release_match.provider_edition_item_id
            ORDER BY
              CASE WHEN EXISTS (
                SELECT 1
                FROM json_each(COALESCE(quality_profile.allowed_source_formats, '[]')) allowed
                WHERE allowed.value = 'spatial'
              ) THEN 1 ELSE 0 END,
              library_release.updated_at DESC,
              library_release.id DESC
            LIMIT 1
          ) AS quality,
          CASE WHEN EXISTS (
            SELECT 1
            FROM LibraryAlbums library_group
            JOIN Libraries library
              ON library.id = library_group.library_id
             AND library.enabled = 1
            WHERE library_group.release_group_id = rg.id
          ) THEN 1 ELSE 0 END AS monitored
        FROM Albums rg
        LEFT JOIN ArtistMetadata a ON a.mbid = rg.artist_mbid
        WHERE rg.mbid IN (${albumMarks})
        ORDER BY (rg.first_release_date IS NULL) ASC, rg.first_release_date DESC, rg.title ASC`,
      )
      .all(...matchedAlbumMbids) as any[];

    for (const row of localReleaseGroups) {
      addedAlbumMbids.push(row.id);
      albums.push(formatSearchResult({
        id: row.id,
        name: row.title,
        cover_id: albumCoverLocalUrl({
          albumMbid: row.id,
          images: imageContainerFromImagesColumn(row.images),
        }),
        artist_name: row.artist_name,
        release_date: row.release_date,
        quality: row.quality,
        monitored: !!row.monitored,
        in_library: true,
      }, "album"));
    }
  }

  if (requestedTypeSet.has("tracks")) {
    const ftsQuery = toFtsPrefixQuery(query);
    const matchedTrackMbids = ftsQuery
      ? (db.prepare(
        `SELECT track_mbid AS mbid
         FROM TrackSearch
         WHERE TrackSearch MATCH ?
         GROUP BY COALESCE(recording_mbid, track_mbid)
         LIMIT ?`,
      ).all(ftsQuery, limit) as Array<{ mbid: string }>).map((row) => row.mbid)
      : [];
    const trackMarks = matchedTrackMbids.map(() => "?").join(", ");
    const localTracks = matchedTrackMbids.length === 0 ? [] : db
      .prepare(
        `SELECT
          t.mbid AS id,
          t.title,
          artist.name AS artist_name,
          COALESCE(
            file_quality.imported_quality,
            file_quality.source_quality,
            file_quality.quality,
            NULLIF(TRIM(CASE
              WHEN json_valid(selected_plan_track.source_quality_snapshot)
              THEN json_extract(selected_plan_track.source_quality_snapshot, '$.quality')
              ELSE selected_plan_track.source_quality_snapshot
            END), ''),
            selected_variant.provider_quality_label,
            selected_variant.quality_class
          ) AS quality,
          COALESCE(provider_track.explicit, 0) AS explicit,
          COALESCE(ROUND(COALESCE(t.length_ms, recording.length_ms, 0) / 1000.0), 0) AS duration,
          COALESCE(release.date, rg.first_release_date) AS release_date,
          rg.mbid AS release_group_mbid,
          rg.images AS rg_images,
          CASE WHEN EXISTS (
            SELECT 1
            FROM LibraryAlbums library_group
            JOIN Libraries monitored_library
              ON monitored_library.id = library_group.library_id
             AND monitored_library.enabled = 1
            WHERE library_group.release_group_id = rg.id
          ) THEN 1 ELSE 0 END AS monitored
        FROM Tracks t
        JOIN AlbumEditions release ON release.id = t.album_edition_id
        JOIN Albums rg ON rg.id = release.release_group_id
        JOIN ArtistMetadata artist ON artist.id = rg.artist_metadata_id
        JOIN ArtistMetadata managed_artist ON managed_artist.mbid = artist.mbid
        LEFT JOIN Recordings recording ON recording.id = t.recording_id
        LEFT JOIN AcquisitionPlanTracks selected_plan_track
          ON selected_plan_track.id = (
            SELECT candidate_plan_track.id
            FROM AcquisitionPlanTracks candidate_plan_track
            JOIN SelectedAcquisitionPlans plan
              ON plan.id = candidate_plan_track.plan_id
             AND plan.state = 'current'
            JOIN LibraryEditions library_release
              ON library_release.id = plan.library_edition_id
             AND library_release.edition_id = t.album_edition_id
            JOIN Libraries library
              ON library.id = library_release.library_id
             AND library.enabled = 1
            JOIN quality_profiles quality_profile
              ON quality_profile.id = library.quality_profile_id
            WHERE candidate_plan_track.track_id = t.id
            ORDER BY
              CASE WHEN EXISTS (
                SELECT 1
                FROM json_each(COALESCE(quality_profile.allowed_source_formats, '[]')) allowed
                WHERE allowed.value = 'spatial'
              ) THEN 1 ELSE 0 END,
              library_release.updated_at DESC,
              candidate_plan_track.id DESC
            LIMIT 1
          )
        LEFT JOIN ProviderItemAudioVariants selected_variant
          ON selected_variant.id = selected_plan_track.provider_audio_variant_id
        LEFT JOIN ProviderTrackMatches selected_track_match
          ON selected_track_match.id = selected_plan_track.provider_track_match_id
         AND selected_track_match.match_state = 'accepted'
        LEFT JOIN ProviderEditionMembers selected_member
          ON selected_member.id = selected_track_match.provider_edition_member_id
        LEFT JOIN ProviderItems provider_track
          ON provider_track.id = selected_member.member_item_id
        LEFT JOIN TrackFiles file_quality
          ON file_quality.id = (
            SELECT preferred_file.id
            FROM TrackFiles preferred_file
            JOIN Libraries file_library
              ON file_library.id = preferred_file.library_id
             AND file_library.enabled = 1
            JOIN quality_profiles file_quality_profile
              ON file_quality_profile.id = file_library.quality_profile_id
            WHERE preferred_file.track_id = t.id
              AND (preferred_file.file_class = 'audio' OR preferred_file.file_type = 'track')
            ORDER BY
              CASE WHEN EXISTS (
                SELECT 1
                FROM json_each(COALESCE(file_quality_profile.allowed_source_formats, '[]')) allowed
                WHERE allowed.value = 'spatial'
              ) THEN 1 ELSE 0 END,
              preferred_file.id ASC
            LIMIT 1
          )
        WHERE t.mbid IN (${trackMarks})
        ORDER BY t.title ASC, t.mbid ASC`,
      )
      .all(...matchedTrackMbids) as any[];

    tracks.push(...localTracks.map((row: any) => formatSearchResult({
      id: row.id,
      name: row.title,
      artist_name: row.artist_name,
      cover: albumCoverLocalUrl({
        albumMbid: row.release_group_mbid,
        images: imageContainerFromImagesColumn(row.rg_images),
      }),
      quality: row.quality,
      explicit: !!row.explicit,
      duration: row.duration,
      release_date: row.release_date,
      monitored: !!row.monitored,
      in_library: true,
    }, "track")));
  }

  if (requestedTypeSet.has("videos")) {
    const ftsQuery = toFtsPrefixQuery(query);
    const matchedVideoIds = ftsQuery
      ? (db.prepare(`
          SELECT CAST(entity_id AS INTEGER) AS id
          FROM CatalogSearch
          WHERE CatalogSearch MATCH ? AND entity_type = 'video'
          LIMIT ?
        `).all(ftsQuery, limit * 4) as Array<{ id: number }>).map((row) => row.id)
      : [];
    const videoMarks = matchedVideoIds.map(() => "?").join(", ");
    const localVideos = matchedVideoIds.length === 0 ? [] : db
      .prepare(
        `SELECT
          recording.id AS id,
          recording.title,
          artist.name AS artist_name,
          EXISTS (SELECT 1 FROM LibraryVideos selected_video JOIN Libraries selected_video_library ON selected_video_library.id = selected_video.library_id AND selected_video_library.enabled = 1 WHERE selected_video.video_recording_id = recording.id) AS monitored,
          COALESCE(recording.cover_image_id, provider_video.cover_id) AS cover,
          recording.cover_image_url AS cover_url,
          CAST(
            CASE
              WHEN recording.mbid IS NULL AND recording.metadata_status = 'provider_catalog'
              THEN COALESCE(recording.release_date, provider_video.release_date)
              ELSE recording.release_date
            END AS TEXT
          ) AS release_date,
          COALESCE((
            SELECT lf.quality
            FROM TrackFiles lf
            WHERE lf.file_type = 'video'
              AND lf.recording_id = recording.id
            ORDER BY lf.verified_at DESC, lf.id DESC
            LIMIT 1
          ), provider_video.video_quality) AS current_quality
        FROM Recordings recording
        LEFT JOIN ArtistMetadata artist ON artist.id = recording.artist_metadata_id
        LEFT JOIN ArtistMetadata managed_artist ON managed_artist.mbid = artist.mbid
        LEFT JOIN ProviderVideoMatches video_match
          ON video_match.id = (
            SELECT preferred_match.id
            FROM ProviderVideoMatches preferred_match
            WHERE preferred_match.recording_id = recording.id
              AND preferred_match.match_state = 'accepted'
            ORDER BY preferred_match.updated_at DESC, preferred_match.id DESC
            LIMIT 1
          )
        LEFT JOIN ProviderItems provider_video
          ON provider_video.id = video_match.provider_video_item_id
         AND (
           provider_video.availability IS NULL
           OR LOWER(CAST(provider_video.availability AS TEXT))
              NOT IN ('0', 'false', 'unavailable', 'no', '')
          )
        WHERE recording.id IN (${videoMarks})
          AND (managed_artist.id IS NOT NULL OR provider_video.provider_id IS NOT NULL)
        ORDER BY (recording.release_date IS NULL) ASC, recording.release_date DESC, recording.title ASC, recording.id ASC
        LIMIT ?`,
      )
      .all(...matchedVideoIds, limit) as any[];

    for (const row of localVideos) {
      videos.push(formatSearchResult({
        id: row.id,
        name: row.title,
        artist_name: row.artist_name,
        image_id: videoCoverLocalUrl(row.id, row.cover_url),
        quality: row.current_quality,
        release_date: row.release_date,
        monitored: !!row.monitored,
        in_library: true,
      }, "video"));
    }
  }

  return {
    artists,
    albums,
    tracks,
    videos,
    addedArtistMbids,
    addedAlbumMbids,
  };
}

export function resolveRemoteSearchLocalStatus(params: {
  artistMbids: string[];
  albumMbids: string[];
}): RemoteSearchLocalStatusResult {
  const localArtists = loadRowsByMbid<{ id: number; mbid: string; picture: string | null; cover_image_url: string | null }>(
    "SELECT id, mbid, picture, cover_image_url FROM ArtistMetadata WHERE mbid IN",
    params.artistMbids,
  ).map((row) => ({
    ...row,
    monitored: isArtistFollowed(row.id),
    in_library: isArtistLibraryMonitored(String(row.id)),
  }));

  const localAlbums = loadRowsByMbid<{ mbid: string; monitored: number }>(
    `SELECT rg.mbid, CASE WHEN EXISTS (
       SELECT 1
       FROM LibraryAlbums library_group
       JOIN Libraries library
         ON library.id = library_group.library_id
        AND library.enabled = 1
       WHERE library_group.release_group_id = rg.id
     ) THEN 1 ELSE 0 END AS monitored
     FROM Albums rg
     WHERE rg.mbid IN`,
    params.albumMbids,
  ).map((row) => ({
    mbid: row.mbid,
    monitored: Boolean(row.monitored),
  }));

  return {
    artists: localArtists,
    albums: localAlbums,
  };
}
