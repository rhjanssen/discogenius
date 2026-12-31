import { db } from "../../database.js";
import {
    getArtistDownloadStats,
    getArtistVideoDownloadStats,
    type AlbumDownloadStats,
} from "../download/download-state.js";
import { getEnabledDownloadLibrarySlots } from "../download/download-library-slots.js";
import { hydrateTrackRows } from "./track-query-service.js";
import {
    loadArtistLibraryMembershipMap,
} from "./managed-artists.js";
import { loadArtistWithEffectiveMonitor } from "./artist-monitoring.js";
import { ArtistStatisticsService } from "./artist-statistics-service.js";
import type { ArtistContract, ArtistsListResponseContract } from "../../contracts/catalog.js";
import {
    albumCoverLocalUrl,
    albumProviderArtworkCandidatesFromRow,
    providerArtworkIdFromCandidates,
    imageContainerFromImagesColumn,
    getServarrMetadataArtistImageUrl,
    mapArtistArtworkToLocalUrl,
    mediaCoverProxyUrl,
    videoCoverLocalUrl,
} from "../metadata/media-cover-service.js";
import { getConfigSection } from "../config/config.js";
import { resolveArtistDisplayName } from "../metadata/artist-locale-names.js";
import { isSpatialAudioQuality } from "../../utils/spatial-audio.js";
import { parseJsonStringList } from "../../utils/json.js";
import { jsonList } from "../../utils/sql-id-list.js";
import {
    planQualityExpression,
    releaseGroupLibraryStateCte,
} from "./release-group-library-state-sql.js";
import { ARTIST_TOP_TRACK_LIMIT } from "./artist-top-track-service.js";
import { streamingProviderManager } from "../providers/index.js";


function sqlStringLiteral(value: string): string {
    return `'${String(value).replace(/'/g, "''")}'`;
}

/** Lower = more preferred. Used to break ties when ranking provider track offers. */
function buildProviderPreferenceOrderSql(providerColumn: string): string {
    const priority = streamingProviderManager.getProviderPriority();
    if (priority.length === 0) {
        return "0";
    }
    const whens = priority
        .map((id, index) => `WHEN ${providerColumn} = ${sqlStringLiteral(id)} THEN ${index}`)
        .join(" ");
    return `CASE ${whens} ELSE ${priority.length} END`;
}

function artistArtworkUrl(artistMbid: unknown, ...values: unknown[]): string | null {
    return mapArtistArtworkToLocalUrl({
        artistMbid: artistMbid == null ? null : String(artistMbid),
        preferredCoverTypes: ["Poster", "Headshot"],
        sourceUrls: values.map((value) => value == null ? null : String(value)),
    });
}

/** The wide photo, in full size: it fills the top of a page and only the artist page shows it, so nothing stores a copy. */
function artistPhotoUrl(images: unknown): string | null {
    return mediaCoverProxyUrl(getServarrMetadataArtistImageUrl(imageContainerFromImagesColumn(images == null ? null : String(images)), ["Fanart"]));
}

export interface ArtistListQuery {
    limit: number;
    offset: number;
    search?: string;
    sort?: string;
    dir?: string;
    monitored?: boolean;
    includeDownloadStats?: boolean;
    includeCounts?: boolean;
}

/** Parts of the artist page to read; each one that is left out counts as wanted. */
export interface ArtistPageSections {
    includeReleaseGroups?: boolean;
    includeTracks?: boolean;
    includeVideos?: boolean;
    includeStatistics?: boolean;
}

export interface ArtistActivitySnapshot {
    scanning: boolean;
    curating: boolean;
    downloading: boolean;
    libraryScan: boolean;
    totalActive: number;
    jobs: Array<{ id: number; type: string; status: string }>;
}

function mergeQualityTags(...groups: Array<unknown>): string[] {
    const seen = new Set<string>();
    const merged: string[] = [];
    for (const group of groups) {
        const values = (Array.isArray(group) ? group : group ? [group] : [])
            .flatMap((value) => String(value || "").split(","));
        for (const value of values) {
            const quality = String(value || "").trim();
            const key = quality.toUpperCase();
            if (!quality || seen.has(key)) {
                continue;
            }
            seen.add(key);
            merged.push(quality);
        }
    }
    return merged.sort((a, b) => Number(isSpatialAudioQuality(a)) - Number(isSpatialAudioQuality(b)));
}

function normalizeReleaseGroupPrimaryType(value: unknown): string {
    const normalized = String(value || "Album").trim().toUpperCase();
    if (normalized === "EP") return "EP";
    if (normalized === "SINGLE") return "SINGLE";
    if (normalized === "BROADCAST") return "BROADCAST";
    if (normalized === "OTHER") return "OTHER";
    return "ALBUM";
}

function releaseGroupBucket(row: any): keyof typeof RELEASE_GROUP_BUCKETS {
    const secondaryTypes = parseJsonStringList(row.secondary_types).map((type) => type.toLowerCase());
    if (secondaryTypes.includes("live")) return "LIVE";
    if (secondaryTypes.includes("compilation")) return "COMPILATION";
    if (secondaryTypes.includes("soundtrack")) return "SOUNDTRACK";
    if (secondaryTypes.includes("remix")) return "REMIX";
    if (secondaryTypes.includes("dj-mix")) return "DJ_MIX";
    if (secondaryTypes.includes("mixtape/street")) return "MIXTAPE";
    if (secondaryTypes.includes("demo")) return "DEMO";

    const primaryType = normalizeReleaseGroupPrimaryType(row.primary_type);
    if (primaryType === "EP") return "EP";
    if (primaryType === "SINGLE") return "SINGLE";
    if (primaryType === "BROADCAST") return "BROADCAST";
    if (primaryType === "OTHER") return "OTHER";
    return "ALBUM";
}


export function mapReleaseGroupCard(row: Record<string, any>, options: {
    artistId: string;
    artistName: string;
    includeSpatial: boolean;
    downloadStats?: {
        downloadedPercent?: number;
        isDownloaded?: boolean;
        totalTracks?: number;
        downloadedTracks?: number;
    };
}): any {
    const bucketKey = releaseGroupBucket(row);
    const primaryType = normalizeReleaseGroupPrimaryType(row.primary_type);
    const providerCandidates = albumProviderArtworkCandidatesFromRow(row);
    const providerCover = providerArtworkIdFromCandidates(providerCandidates, "album")
        || row.stereo_cover || row.spatial_cover
        || null;
    const coverUrl = albumCoverLocalUrl({
        albumMbid: row.mbid,
        images: imageContainerFromImagesColumn(row.images),
        providerCandidates,
        skipStoredImageLookup: "images" in row,
    });

    return {
        id: String(row.mbid),
        title: row.title,
        cover_art_url: coverUrl,
        provider_cover_id: providerCover,
        artist_id: options.artistId,
        artist_name: options.artistName,
        release_date: row.first_release_date || null,
        type: primaryType,
        explicit: Boolean(row.explicit),
        quality: row.selected_quality || null,
        selected_provider: row.selected_provider || row.stereo_provider || null,
        selected_provider_id: row.selected_provider_id || null,
        stereo_provider: row.stereo_provider || null,
        stereo_provider_id: row.stereo_provider_id || null,
        stereo_provider_url: row.stereo_provider_url || null,
        stereo_release_mbid: row.stereo_release_mbid || null,
        stereo_quality: row.stereo_quality || null,
        stereo_match_status: row.stereo_match_status || null,
        stereo_plan_relation: row.stereo_plan_relation || null,
        stereo_plan_composition: row.stereo_plan_composition || null,
        stereo_plan_coverage: row.stereo_plan_coverage == null ? null : Number(row.stereo_plan_coverage),
        stereo_plan_target_track_count: row.stereo_plan_target_track_count == null
          ? null
          : Number(row.stereo_plan_target_track_count),
        spatial_provider: options.includeSpatial ? row.spatial_provider || null : null,
        spatial_provider_id: options.includeSpatial ? row.spatial_provider_id || null : null,
        spatial_provider_url: options.includeSpatial ? row.spatial_provider_url || null : null,
        spatial_release_mbid: options.includeSpatial ? row.spatial_release_mbid || null : null,
        spatial_quality: options.includeSpatial ? row.spatial_quality || null : null,
        spatial_match_status: options.includeSpatial ? row.spatial_match_status || null : null,
        spatial_plan_relation: options.includeSpatial ? row.spatial_plan_relation || null : null,
        spatial_plan_composition: options.includeSpatial ? row.spatial_plan_composition || null : null,
        spatial_plan_coverage: !options.includeSpatial || row.spatial_plan_coverage == null
          ? null
          : Number(row.spatial_plan_coverage),
        spatial_plan_target_track_count: !options.includeSpatial || row.spatial_plan_target_track_count == null
          ? null
          : Number(row.spatial_plan_target_track_count),
        is_monitored: Boolean(row.wanted),
        redundant_of: row.wanted ? null : row.redundant_of ?? null,
        downloaded: options.downloadStats?.downloadedPercent ?? 0,
        is_downloaded: options.downloadStats?.isDownloaded ?? false,
        track_file_count: Number(options.downloadStats?.downloadedTracks || 0),
        track_count: Number(options.downloadStats?.totalTracks || 0),
        monitored_lock: Boolean(row.stereo_monitor_lock || row.spatial_monitor_lock),
        module: bucketKey,
        source: "musicbrainz",
    };
}

// Resolve artist release groups via UNION using ArtistReleaseGroups.release_group_id
// directly so SQLite avoids probing Albums.mbid for every credited row (falling back
// to mbid only for rows whose integer FK is still NULL).
const ARTIST_WANTED_RELEASE_GROUPS_UNION_SQL = `
    SELECT id
    FROM Albums
    WHERE artist_mbid = ?
    UNION
    SELECT scope.release_group_id
    FROM ArtistReleaseGroups scope
    WHERE scope.artist_mbid = ?
      AND scope.release_group_id IS NOT NULL
    UNION
    SELECT album.id
    FROM ArtistReleaseGroups scope
    JOIN Albums album ON album.mbid = scope.release_group_mbid
    WHERE scope.artist_mbid = ?
      AND scope.release_group_id IS NULL
`;

function loadArtistReleaseGroupRows(artistMbid: string): any[] {
    const stereoQuality = planQualityExpression("stereo.selected_plan_id");
    const spatialQuality = planQualityExpression("spatial.selected_plan_id");
    const rows = db.prepare(`
      ${releaseGroupLibraryStateCte(ARTIST_WANTED_RELEASE_GROUPS_UNION_SQL)}
      SELECT
        release_group.*,
        COALESCE(stereo.selected_provider, spatial.selected_provider) AS selected_provider,
        COALESCE(stereo.selected_provider_id, spatial.selected_provider_id) AS selected_provider_id,
        stereo.selected_provider AS stereo_provider,
        stereo.selected_provider_id AS stereo_provider_id,
        stereo.provider_url AS stereo_provider_url,
        stereo.selected_release_mbid AS stereo_release_mbid,
        ${stereoQuality} AS stereo_quality,
        stereo.match_status AS stereo_match_status,
        stereo.match_method AS stereo_match_method,
        stereo.match_relation AS stereo_plan_relation,
        stereo.plan_composition AS stereo_plan_composition,
        stereo.plan_coverage AS stereo_plan_coverage,
        stereo.plan_target_track_count AS stereo_plan_target_track_count,
        stereo.cover AS stereo_cover,
        stereo.monitored_lock AS stereo_monitor_lock,
        spatial.selected_provider AS spatial_provider,
        spatial.selected_provider_id AS spatial_provider_id,
        spatial.provider_url AS spatial_provider_url,
        spatial.selected_release_mbid AS spatial_release_mbid,
        ${spatialQuality} AS spatial_quality,
        spatial.match_status AS spatial_match_status,
        spatial.match_method AS spatial_match_method,
        spatial.match_relation AS spatial_plan_relation,
        spatial.plan_composition AS spatial_plan_composition,
        spatial.plan_coverage AS spatial_plan_coverage,
        spatial.plan_target_track_count AS spatial_plan_target_track_count,
        spatial.cover AS spatial_cover,
        spatial.monitored_lock AS spatial_monitor_lock,
        COALESCE(stereo.asset_id, spatial.asset_id) AS provider_asset_id,
        COALESCE(stereo.cover, spatial.cover) AS provider_cover,
        COALESCE(stereo.explicit, spatial.explicit, 0) AS explicit,
        CASE
          WHEN stereo.release_group_id IS NULL AND spatial.release_group_id IS NULL THEN 0
          WHEN stereo.monitored = 1 OR spatial.monitored = 1 THEN 1
          ELSE 0
        END AS wanted,
        (
          SELECT outcome.replacement_title
          FROM LibraryCurationOutcomes outcome
          WHERE outcome.release_group_id = release_group.id
            AND outcome.library_id IN (SELECT id FROM Libraries WHERE enabled = 1)
            AND outcome.outcome = 'replaced'
          LIMIT 1
        ) AS redundant_of
      FROM wanted_groups
      JOIN Albums release_group
        ON release_group.id = wanted_groups.id
      LEFT JOIN library_state stereo
        ON stereo.release_group_id = release_group.id
       AND stereo.library_class = 'stereo'
      LEFT JOIN library_state spatial
        ON spatial.release_group_id = release_group.id
       AND spatial.library_class = 'spatial'
      ORDER BY
        (release_group.first_release_date IS NULL) ASC,
        release_group.first_release_date DESC,
        release_group.title ASC
    `).all(artistMbid, artistMbid, artistMbid) as any[];
    // Derived in JS so SQLite evaluates planQualityExpression once per library class, not twice.
    for (const row of rows) {
        row.selected_quality = row.stereo_quality ?? row.spatial_quality ?? null;
    }
    return rows;
}

/**
 * Compute monitored release-group track completion and primary-artist audio
 * summary from already-loaded release-group rows using integer IDs and
 * covering index `idx_track_files_audio_completion` (zero Albums re-lookups
 * and zero TrackFiles table-heap reads).
 */
function loadArtistReleaseGroupDownloadStats(
    releaseGroupRows: Array<{ id: number; mbid: string; artist_mbid?: string | null; wanted?: number | boolean }>,
    artistMbid: string | null | undefined,
): {
    releaseGroups: Map<string, AlbumDownloadStats>;
    artistAudio: { totalItems: number; downloadedItems: number };
} {
    const wantedIds: number[] = [];
    const metaById = new Map<number, { mbid: string; artistMbid: string | null }>();
    for (const row of releaseGroupRows) {
        if (!row.wanted) continue;
        const id = Number(row.id);
        if (!Number.isInteger(id) || id <= 0 || metaById.has(id)) continue;
        wantedIds.push(id);
        metaById.set(id, {
            mbid: String(row.mbid),
            artistMbid: row.artist_mbid == null ? null : String(row.artist_mbid),
        });
    }
    if (wantedIds.length === 0) {
        return {
            releaseGroups: new Map(),
            artistAudio: { totalItems: 0, downloadedItems: 0 },
        };
    }

    const enabled = getEnabledDownloadLibrarySlots();
    const includeStereo = 1;
    const includeSpatial = enabled.audio.includes("spatial") ? 1 : 0;

    const rows = db.prepare(`
      WITH audio_libraries AS MATERIALIZED (
        SELECT library.id
        FROM Libraries library
        JOIN quality_profiles quality_profile ON quality_profile.id = library.quality_profile_id
        WHERE (
          (? = 1 AND EXISTS (
            SELECT 1
            FROM json_each(COALESCE(quality_profile.allowed_source_formats, '[]')) allowed
            WHERE allowed.value <> 'spatial'
          ))
          OR
          (? = 1 AND EXISTS (
            SELECT 1
            FROM json_each(COALESCE(quality_profile.allowed_source_formats, '[]')) allowed
            WHERE allowed.value = 'spatial'
          ))
        )
        AND library.enabled = 1
      )
      SELECT
        library_group.release_group_id AS release_group_id,
        library_group.library_id AS library_id,
        COUNT(*) AS total_tracks,
        SUM(EXISTS (
          SELECT 1
          FROM TrackFiles release_group_file INDEXED BY idx_track_files_audio_completion
          WHERE release_group_file.library_id = library_release.library_id
            AND release_group_file.track_id = entry.track_id
            AND release_group_file.file_class = 'audio'
        )) AS downloaded_tracks
      FROM json_each(?) target
      CROSS JOIN LibraryAlbums library_group ON library_group.release_group_id = target.value
      CROSS JOIN audio_libraries ON audio_libraries.id = library_group.library_id
      CROSS JOIN AlbumEditions release ON release.release_group_id = library_group.release_group_id
      CROSS JOIN LibraryEditions library_release
        ON library_release.edition_id = release.id
       AND library_release.library_id = library_group.library_id
      CROSS JOIN TrackLibraryIndex entry ON entry.album_edition_id = release.id
      GROUP BY library_group.release_group_id, library_group.library_id
    `).all(includeStereo, includeSpatial, jsonList(wantedIds)) as Array<{
        release_group_id: number;
        library_id: number;
        total_tracks: number;
        downloaded_tracks: number;
    }>;

    const totalsByMbid = new Map<string, { total: number; downloaded: number }>();
    let totalItems = 0;
    let downloadedItems = 0;

    for (const row of rows) {
        const meta = metaById.get(Number(row.release_group_id));
        if (!meta) continue;
        const total = Number(row.total_tracks || 0);
        const downloaded = Number(row.downloaded_tracks || 0);
        const current = totalsByMbid.get(meta.mbid) ?? { total: 0, downloaded: 0 };
        current.total += total;
        current.downloaded += downloaded;
        totalsByMbid.set(meta.mbid, current);

        if (artistMbid && meta.artistMbid === artistMbid) {
            totalItems += 1;
            if (total > 0 && downloaded >= total) {
                downloadedItems += 1;
            }
        }
    }

    const releaseGroups = new Map<string, AlbumDownloadStats>();
    for (const [mbid, totals] of totalsByMbid.entries()) {
        const normalizedTotal = Math.max(0, totals.total);
        const normalizedDownloaded = Math.max(0, totals.downloaded);
        releaseGroups.set(mbid, {
            albumId: mbid,
            totalTracks: normalizedTotal,
            downloadedTracks: normalizedDownloaded,
            downloadedPercent: normalizedTotal > 0
                ? Math.min(100, Math.round((normalizedDownloaded / normalizedTotal) * 100))
                : 0,
            isDownloaded: normalizedTotal > 0 && normalizedDownloaded >= normalizedTotal,
        });
    }

    return {
        releaseGroups,
        artistAudio: { totalItems, downloadedItems },
    };
}

/** Songs you have of albums that are not monitored, such as those a playlist brought. */
function addUnmonitoredAlbumFiles(
    releaseGroupRows: Array<{ id: number; mbid: string; wanted?: number | boolean }>,
    stats: Map<string, AlbumDownloadStats>,
): void {
    const unmonitored = new Map(releaseGroupRows.filter(({ wanted }) => !wanted).map(({ id, mbid }) => [id, mbid]));
    const rows = db.prepare(`
      SELECT file.release_group_id AS id, MAX(edition.track_count) AS total, COUNT(DISTINCT file.recording_id) AS present
      FROM json_each(?) target
      CROSS JOIN TrackFiles file INDEXED BY idx_track_files_release_group_id
        ON file.release_group_id = target.value
      CROSS JOIN Libraries library ON library.id = file.library_id AND library.enabled = 1
      CROSS JOIN AlbumEditions edition ON edition.id = file.album_edition_id
      WHERE file.file_class = 'audio' AND file.missing_since IS NULL
      GROUP BY file.release_group_id
    `).all(jsonList([...unmonitored.keys()])) as Array<{ id: number; total: number | null; present: number }>;
    for (const { id, total, present } of rows) {
        const mbid = unmonitored.get(id)!;
        const totalTracks = Math.max(Number(total ?? 0), present);
        stats.set(mbid, {
            albumId: mbid,
            totalTracks,
            downloadedTracks: present,
            downloadedPercent: Math.round((present / totalTracks) * 100),
            isDownloaded: present === totalTracks,
        });
    }
}

const RELEASE_GROUP_BUCKETS = {
    ALBUM: "ARTIST_ALBUMS",
    EP: "ARTIST_EPS",
    SINGLE: "ARTIST_SINGLES",
    LIVE: "ARTIST_LIVE_ALBUMS",
    COMPILATION: "ARTIST_COMPILATIONS",
    SOUNDTRACK: "ARTIST_SOUNDTRACKS",
    DEMO: "ARTIST_DEMOS",
    REMIX: "ARTIST_REMIXES",
    DJ_MIX: "ARTIST_DJ_MIXES",
    MIXTAPE: "ARTIST_MIXTAPES",
    BROADCAST: "ARTIST_BROADCASTS",
    OTHER: "ARTIST_OTHER_RELEASES",
} as const;

export function releaseGroupModuleRows(releaseGroupCards: any[]): any[] {
    const modules: Record<string, any[]> = {
        ARTIST_ALBUMS: [],
        ARTIST_EPS: [],
        ARTIST_SINGLES: [],
        ARTIST_COMPILATIONS: [],
        ARTIST_APPEARS_ON: [],
        ARTIST_LIVE_ALBUMS: [],
        ARTIST_REMIXES: [],
        ARTIST_SOUNDTRACKS: [],
        ARTIST_DEMOS: [],
        ARTIST_DJ_MIXES: [],
        ARTIST_MIXTAPES: [],
        ARTIST_BROADCASTS: [],
        ARTIST_OTHER_RELEASES: [],
    };
    for (const releaseGroup of releaseGroupCards) {
        const bucket = RELEASE_GROUP_BUCKETS[releaseGroup.module as keyof typeof RELEASE_GROUP_BUCKETS] || "ARTIST_ALBUMS";
        modules[bucket].push(releaseGroup);
    }

    const rows: any[] = [];
    const pushAlbumModule = (title: string, items: any[], type = "ALBUM") => {
        if (items.length === 0) return;
        rows.push({ modules: [{ type, title, items }] });
    };
    pushAlbumModule("Albums", modules.ARTIST_ALBUMS, "ALBUM");
    pushAlbumModule("EPs", modules.ARTIST_EPS.sort((a, b) => (b.release_date || "").localeCompare(a.release_date || "")), "EP");
    pushAlbumModule("Singles", modules.ARTIST_SINGLES.sort((a, b) => (b.release_date || "").localeCompare(a.release_date || "")), "SINGLE");
    pushAlbumModule("Live Albums", modules.ARTIST_LIVE_ALBUMS, "LIVE");
    pushAlbumModule("Compilations", modules.ARTIST_COMPILATIONS, "COMPILATION");
    pushAlbumModule("Soundtracks", modules.ARTIST_SOUNDTRACKS.sort((a, b) => (b.release_date || "").localeCompare(a.release_date || "")), "SOUNDTRACK");
    pushAlbumModule("Remixes", modules.ARTIST_REMIXES.sort((a, b) => (b.release_date || "").localeCompare(a.release_date || "")), "REMIX");
    pushAlbumModule("DJ Mixes", modules.ARTIST_DJ_MIXES.sort((a, b) => (b.release_date || "").localeCompare(a.release_date || "")), "DJ_MIX");
    pushAlbumModule("Mixtapes", modules.ARTIST_MIXTAPES.sort((a, b) => (b.release_date || "").localeCompare(a.release_date || "")), "MIXTAPE");
    pushAlbumModule("Demos", modules.ARTIST_DEMOS.sort((a, b) => (b.release_date || "").localeCompare(a.release_date || "")), "DEMO");
    pushAlbumModule("Broadcasts", modules.ARTIST_BROADCASTS.sort((a, b) => (b.release_date || "").localeCompare(a.release_date || "")), "BROADCAST");
    pushAlbumModule("Other Releases", modules.ARTIST_OTHER_RELEASES.sort((a, b) => (b.release_date || "").localeCompare(a.release_date || "")), "OTHER");
    pushAlbumModule("Appears On", modules.ARTIST_APPEARS_ON, "APPEARS_ON");
    return rows;
}

export class ArtistQueryService {
    static listArtists(input: ArtistListQuery): ArtistsListResponseContract {
        const limit = input.limit;
        const offset = input.offset;
        const search = input.search;
        const sortParam = input.sort || "name";
        const sortDir = (input.dir || "asc").toLowerCase() === "desc" ? "DESC" : "ASC";
        const monitoredFilter = input.monitored;
        const includeDownloadStats = input.includeDownloadStats !== false;
        const includeCounts = input.includeCounts !== false;

        const params: Array<string | number> = [];

        const orderBy = (() => {
            switch (sortParam) {
                case "popularity":
                    return ` ORDER BY COALESCE(a.popularity, 0) ${sortDir}, a.name ASC, a.id ASC`;
                case "size":
                    return ` ORDER BY size_on_disk ${sortDir}, a.name ASC, a.id ASC`;
                case "scannedAt":
                    return ` ORDER BY (last_scanned IS NULL) ASC, last_scanned ${sortDir}, a.id ASC`;
                case "addedAt":
                case "releaseDate":
                    return ` ORDER BY (user_date_added IS NULL) ASC, user_date_added ${sortDir}, a.id ASC`;
                case "name":
                default:
                    return ` ORDER BY a.name ${sortDir}, a.id ASC`;
            }
        })();

        // Driven from LibraryArtists, so the tens of thousands of credited
        // artists in ArtistMetadata are never scanned.
        const where: string[] = [];
        if (monitoredFilter !== undefined) where.push(`managed.followed = ${monitoredFilter ? 1 : 0}`);
        if (search) {
            where.push("a.name LIKE ?");
            params.push(`%${search}%`);
        }
        const query = `
      WITH managed AS (
        SELECT
          membership.artist_metadata_id,
          MAX(membership.metadata_last_checked_at) AS last_scanned,
          MIN(membership.added_at) AS user_date_added,
          MAX(membership.policy <> 'none') AS followed
        FROM LibraryArtists membership
        JOIN Libraries library
          ON library.id = membership.library_id AND library.enabled = 1
        GROUP BY membership.artist_metadata_id
      )
      SELECT
        a.mbid AS id,
        a.id AS artist_metadata_id,
        a.mbid,
        a.name,
        a.sort_name,
        a.picture,
        a.cover_image_url,
        a.popularity,
        a.type,
        a.status,
        managed.last_scanned,
        managed.user_date_added,
        managed.followed AS effective_monitor,
        COALESCE((SELECT MAX(size_on_disk) FROM ArtistStatistics WHERE artist_metadata_id = a.id), 0) AS size_on_disk
      FROM managed
      JOIN ArtistMetadata a ON a.id = managed.artist_metadata_id
      ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
      ${orderBy} LIMIT ? OFFSET ?
    `;

        params.push(limit + 1, offset);

        const artists = db.prepare(query).all(...params) as any[];
        const hasMore = artists.splice(limit).length > 0;
        const membershipsByArtistId = loadArtistLibraryMembershipMap(
            artists.map((artist) => Number(artist.artist_metadata_id)),
        );
        const artistIds = artists.map((artist) => String(artist.mbid || artist.id)).filter(Boolean);
        // Read precomputed statistics only — never compute on the request thread.
        // A missing row stays 0 until the owning artist's next worker refresh.
        // Recomputing here used to stall GET /artists long enough for the UI
        // 15s timeout ("failed to load artists") whenever RefreshArtist held SQLite.
        const artistStatisticsById = includeCounts || includeDownloadStats
            ? ArtistStatisticsService.getStatisticsMap(artistIds)
            : new Map();

        return {
            items: artists.map((artist) => {
                const artistId = String(artist.mbid || artist.id);
                const memberships = membershipsByArtistId.get(Number(artist.artist_metadata_id)) ?? [];
                const policies = [...new Set(memberships.map((membership) => membership.policy))];
                const paths = [...new Set(memberships.map((membership) => membership.path))];
                const statistics = artistStatisticsById.get(artistId);
                const resolvedArtistPicture = artistArtworkUrl(artist.mbid, artist.picture);
                const countFields = includeCounts
                    ? {
                        album_count: Number(statistics?.album_count || 0),
                        monitored_album_count: Number(statistics?.monitored_album_count || 0),
                        downloaded_album_count: Number(statistics?.downloaded_album_count || 0),
                        track_count: Number(statistics?.track_count || 0),
                        monitored_track_count: Number(statistics?.monitored_track_count || 0),
                        track_file_count: Number(statistics?.track_file_count || 0),
                        video_count: Number(statistics?.video_count || 0),
                    }
                    : {};
                const monitoredAlbumCount = Number(statistics?.monitored_album_count || 0);
                const downloadedAlbumCount = Number(statistics?.downloaded_album_count || 0);

                return {
                    ...artist,
                    id: artistId,
                    name: resolveArtistDisplayName(artist.mbid, artist.name ?? "Unknown Artist", artist.sort_name ?? null),
                    picture: resolvedArtistPicture,
                    cover_image_url: artistArtworkUrl(artist.mbid, artist.cover_image_url),
                    effective_monitor: Number(artist.effective_monitor || 0),
                    is_monitored: Boolean(artist.effective_monitor),
                    path: paths.length === 1 ? paths[0] : null,
                    policy: policies.length === 1 ? policies[0] : null,
                    memberships,
                    ...countFields,
                    downloaded: includeDownloadStats
                        ? (monitoredAlbumCount > 0 && downloadedAlbumCount >= monitoredAlbumCount ? 1 : 0)
                        : undefined,
                };
            }),
            limit,
            offset,
            hasMore,
        };
    }

    static getArtistById(artistId: string): ArtistContract | null {
        const artist = loadArtistWithEffectiveMonitor(artistId);
        if (!artist) return null;

        const artistDownloadStats = getArtistDownloadStats(artistId);
        const biography = artist.overview == null
            ? (artist.biography == null ? null : String(artist.biography))
            : String(artist.overview);

        return {
            id: String(artist.id),
            name: resolveArtistDisplayName(artist.mbid, String(artist.name || "Unknown Artist")),
            picture: artistArtworkUrl(artist.mbid, artist.picture),
            cover_image_url: artistPhotoUrl(artist.images),
            last_scanned: artist.last_scanned == null ? null : String(artist.last_scanned),
            bio: biography,
            biography,
            album_count: Number(artist.album_count ?? 0),
            downloaded: artistDownloadStats.downloadedPercent,
            is_monitored: Boolean(artist.effective_monitor),
            policy: artist.policy ?? null,
            memberships: artist.memberships,
            is_downloaded: artistDownloadStats.isDownloaded,
        };
    }

    static getArtistAlbums(artistId: string): any[] {
        const artist = loadArtistWithEffectiveMonitor(artistId);
        const artistMbid = artist?.mbid ? String(artist.mbid) : "";
        if (!artist || !artistMbid) {
            return [];
        }

        const rows = loadArtistReleaseGroupRows(artistMbid);

        const { releaseGroups: downloadStats } = loadArtistReleaseGroupDownloadStats(rows, artistMbid);

        const includeSpatial = getConfigSection("filtering").include_spatial === true;
        const artistName = resolveArtistDisplayName(artist.mbid, String(artist.name || "Unknown Artist"));
        return rows.map((row) => mapReleaseGroupCard(row, {
            artistId: String(artist.id),
            artistName,
            includeSpatial,
            downloadStats: downloadStats.get(String(row.mbid)),
        }));
    }

    static getArtistActivity(artistId: string): ArtistActivitySnapshot {
        const artist = loadArtistWithEffectiveMonitor(artistId);
        const artistMbid = artist?.mbid ? String(artist.mbid) : artistId;
        const directJobs = db.prepare(`
      SELECT id, name, status, ref_id, created_at, started_at
      FROM commands
      WHERE ref_id = ? AND status IN ('queued', 'started')
    `).all(artistId) as any[];

        const releaseGroupJobs = db.prepare(`
      SELECT jq.id, jq.name, jq.status, jq.ref_id, jq.created_at, jq.started_at
      FROM commands jq
      INNER JOIN Albums rg
        ON rg.mbid = jq.ref_id
        OR rg.mbid = json_extract(jq.payload, '$.releaseGroupMbid')
      WHERE rg.artist_mbid = ?
        AND jq.name IN ('DownloadAlbum', 'ImportDownload')
        AND jq.status IN ('queued', 'started')
    `).all(artistMbid) as any[];

        const trackDownloadJobs = db.prepare(`
      SELECT jq.id, jq.name, jq.status, jq.ref_id, jq.created_at, jq.started_at
      FROM commands jq
      INNER JOIN Tracks track
        ON track.id = jq.ref_id
        OR track.mbid = jq.ref_id
        OR track.mbid = json_extract(jq.payload, '$.canonicalTrackMbid')
        OR track.id = json_extract(jq.payload, '$.canonicalTrackId')
      INNER JOIN AlbumEditions release
        ON release.mbid = track.release_mbid
      INNER JOIN Albums rg
        ON rg.mbid = release.release_group_mbid
      WHERE rg.artist_mbid = ?
        AND jq.name IN ('DownloadTrack', 'ImportDownload')
        AND jq.status IN ('queued', 'started')
    `).all(artistMbid) as any[];

        const videoDownloadJobs = db.prepare(`
      SELECT jq.id, jq.name, jq.status, jq.ref_id, jq.created_at, jq.started_at
      FROM commands jq
      INNER JOIN Recordings recording
        ON recording.id = jq.ref_id
        OR recording.id = json_extract(jq.payload, '$.canonicalRecordingId')
        OR recording.mbid = json_extract(jq.payload, '$.canonicalRecordingMbid')
      WHERE recording.is_video = 1
        AND (
          recording.artist_mbid = ?
          OR recording.artist_metadata_id = ?
        )
        AND jq.name IN ('DownloadVideo', 'ImportDownload')
        AND jq.status IN ('queued', 'started')
    `).all(artistMbid, artist?.id ? String(artist.id) : artistId) as any[];

        const libraryRescanJob = db.prepare(`
      SELECT id, name, status, ref_id, created_at, started_at
      FROM commands
      WHERE name = 'RescanFolders'
        AND json_extract(payload, '$.addNewArtists') = 1
        AND status IN ('queued', 'started')
      LIMIT 1
    `).get() as any | undefined;

        const allJobs = new Map<number, any>();
        for (const job of [...directJobs, ...releaseGroupJobs, ...trackDownloadJobs, ...videoDownloadJobs]) {
            allJobs.set(job.id, job);
        }
        if (libraryRescanJob) {
            allJobs.set(libraryRescanJob.id, libraryRescanJob);
        }

        const jobs = Array.from(allJobs.values());

        return {
            scanning: jobs.some((job) => job.name === "RefreshArtist" || job.name === "RescanFolders"),
            curating: jobs.some((job) => job.name === "CurateArtist"),
            downloading: jobs.some((job) => job.name.startsWith("Download") || job.name === "ImportDownload"),
            libraryScan: jobs.some((job) => job.name === "RescanFolders"),
            totalActive: jobs.length,
            jobs: jobs.map((job) => ({ id: job.id, type: job.name, status: job.status })),
        };
    }

    static getArtistPage(artistId: string, options: ArtistPageSections = {}): any | null {
        const includeReleaseGroups = options.includeReleaseGroups !== false;
        const includeTracks = options.includeTracks !== false;
        const includeVideos = options.includeVideos !== false;
        const includeStatistics = options.includeStatistics !== false;
        const artist = loadArtistWithEffectiveMonitor(artistId);
        if (!artist) return null;

        // Scope to this artist's video recordings via a UNION of the two
        // artist-link columns — each branch uses a covering index
        // (artist_metadata_id, is_video) / (artist_mbid, is_video). Monitoring
        // joins LibraryVideos once via UNIQUE(library_id, video_recording_id)
        // driven by enabled libraries so disabled-library video rows are never
        // probed. When TrackFiles holds no video rows at all (O(1) probe on
        // partial covering index idx_track_files_videos), skip the 3-way
        // TrackFiles video completion probes altogether.
        const hasVideoFiles = includeVideos
            ? Boolean(db.prepare(`
                SELECT 1
                FROM TrackFiles INDEXED BY idx_track_files_videos
                WHERE file_type = 'video'
                LIMIT 1
              `).get())
            : false;
        const downloadedVideosCte = hasVideoFiles ? `,
         downloaded_videos(recording_id) AS (
           SELECT DISTINCT artist_videos.id
           FROM artist_videos
           CROSS JOIN TrackFiles file INDEXED BY idx_track_files_videos
           WHERE file.file_type = 'video'
             AND file.recording_id = artist_videos.id

           UNION

           SELECT DISTINCT artist_videos.id
           FROM artist_videos
           JOIN Recordings recording ON recording.id = artist_videos.id
           CROSS JOIN TrackFiles file INDEXED BY idx_track_files_canonical_recording_type
           WHERE recording.mbid IS NOT NULL
             AND file.file_type = 'video'
             AND file.canonical_recording_mbid = recording.mbid

           UNION

           SELECT DISTINCT provider_video.recording_id
           FROM provider_videos provider_video
           CROSS JOIN TrackFiles file INDEXED BY idx_track_files_provider_resource
           WHERE provider_video.rank = 1
             AND file.file_type = 'video'
             AND file.provider = provider_video.provider
             AND file.provider_entity_type = 'video'
             AND file.provider_id = provider_video.provider_id
         )` : "";
        const videos = includeVideos ? db.prepare(`
         WITH artist_videos(id) AS MATERIALIZED (
           SELECT id FROM Recordings WHERE is_video = 1 AND artist_metadata_id = @artistMetadataId
           UNION
           SELECT id FROM Recordings WHERE is_video = 1 AND artist_mbid = @artistMbid
         ),
         enabled_libraries AS MATERIALIZED (
           SELECT id FROM Libraries WHERE enabled = 1
         ),
         monitored_videos AS (
           SELECT
             selected_video.video_recording_id AS recording_id,
             MAX(CASE WHEN selected_video.selection_mode = 'manual' THEN 1 ELSE 0 END) AS monitored_lock
           FROM enabled_libraries
           CROSS JOIN artist_videos
           CROSS JOIN LibraryVideos selected_video
             ON selected_video.library_id = enabled_libraries.id
            AND selected_video.video_recording_id = artist_videos.id
           GROUP BY selected_video.video_recording_id
         ),
         provider_videos AS (
           SELECT
             video_match.recording_id,
             provider_item.provider,
             provider_item.provider_id,
             provider_item.title,
             provider_item.duration_ms / 1000.0 AS duration,
             provider_item.release_date,
             provider_item.version,
             provider_item.explicit,
             provider_item.video_quality AS quality,
             provider_item.cover_id AS asset_id,
             provider_item.provider_url,
             ROW_NUMBER() OVER (
               PARTITION BY video_match.recording_id
               ORDER BY
                 CASE
                   WHEN UPPER(COALESCE(provider_item.video_quality, '')) LIKE '%2160%'
                     OR UPPER(COALESCE(provider_item.video_quality, '')) LIKE '%4K%'
                     OR UPPER(COALESCE(provider_item.video_quality, '')) = 'UHD'
                   THEN 5
                   WHEN UPPER(COALESCE(provider_item.video_quality, '')) LIKE '%1440%'
                     OR UPPER(COALESCE(provider_item.video_quality, '')) LIKE '%QHD%'
                   THEN 4
                   WHEN UPPER(COALESCE(provider_item.video_quality, '')) LIKE '%1080%'
                     OR UPPER(COALESCE(provider_item.video_quality, '')) = 'FHD'
                   THEN 3
                   WHEN UPPER(COALESCE(provider_item.video_quality, '')) LIKE '%720%'
                     OR UPPER(COALESCE(provider_item.video_quality, '')) = 'HD'
                   THEN 2
                   WHEN UPPER(COALESCE(provider_item.video_quality, '')) LIKE '%480%'
                     OR UPPER(COALESCE(provider_item.video_quality, '')) = 'SD'
                   THEN 1
                   ELSE 0
                 END DESC,
                 CASE LOWER(COALESCE(provider_item.provider, ''))
                   WHEN 'youtube-music' THEN 400
                   WHEN 'youtube' THEN 400
                   WHEN 'apple-music' THEN 200
                   WHEN 'tidal' THEN 100
                   ELSE 0
                 END DESC,
                 video_match.confidence DESC,
                 provider_item.updated_at DESC,
                 provider_item.provider_id ASC
             ) AS rank
           FROM artist_videos
           CROSS JOIN ProviderVideoMatches video_match
             ON video_match.recording_id = artist_videos.id
            AND video_match.match_state = 'accepted'
           CROSS JOIN ProviderItems provider_item
             ON provider_item.id = video_match.provider_video_item_id
            AND provider_item.entity_type = 'video'
         )${downloadedVideosCte}
         SELECT
           CAST(recording.id AS TEXT) AS id,
           CASE
             WHEN recording.title IS NOT NULL
               AND TRIM(recording.title) != ''
               AND LOWER(TRIM(recording.title)) != 'unknown video'
             THEN recording.title
             WHEN recording.mbid IS NULL AND recording.metadata_status = 'provider_catalog'
             THEN COALESCE(
               NULLIF(TRIM(provider_item.title), ''),
               NULLIF(TRIM(recording.title), ''),
               'Unknown Video'
             )
             ELSE COALESCE(NULLIF(TRIM(recording.title), ''), 'Unknown Video')
           END AS title,
           CASE
             WHEN COALESCE(recording.length_ms, 0) > 0
             THEN CAST(ROUND(recording.length_ms / 1000.0) AS INT)
             WHEN recording.mbid IS NULL AND recording.metadata_status = 'provider_catalog'
             THEN COALESCE(provider_item.duration, 0)
             ELSE 0
           END AS duration,
           CAST(
             CASE
               WHEN recording.mbid IS NULL AND recording.metadata_status = 'provider_catalog'
               THEN COALESCE(recording.release_date, provider_item.release_date)
               ELSE recording.release_date
             END AS TEXT
           ) AS release_date,
           provider_item.version,
           provider_item.explicit,
           provider_item.provider AS provider,
           CAST(provider_item.provider_id AS TEXT) AS provider_id,
           provider_item.quality AS quality,
           COALESCE(recording.cover_image_id, provider_item.asset_id) AS cover,
           recording.cover_image_url AS cover_art_url,
           provider_item.provider_url AS url,
           CAST(COALESCE(recording.artist_metadata_id, @artistIdNum) AS TEXT) AS artist_id,
           @artistName AS artist_name,
           CASE WHEN monitored_video.recording_id IS NOT NULL THEN 1 ELSE 0 END AS monitored,
           COALESCE(monitored_video.monitored_lock, 0) AS monitored_lock,
           recording.updated_at AS last_scanned,
           COALESCE(recording.popularity, 0) AS video_popularity,
           ${hasVideoFiles ? "CASE WHEN downloaded_video.recording_id IS NOT NULL THEN 1 ELSE 0 END" : "0"} AS is_downloaded
         FROM artist_videos av
         JOIN Recordings recording ON recording.id = av.id
         LEFT JOIN monitored_videos monitored_video
           ON monitored_video.recording_id = recording.id
         LEFT JOIN provider_videos provider_item
           ON provider_item.recording_id = recording.id
          AND provider_item.rank = 1
         ${hasVideoFiles ? "LEFT JOIN downloaded_videos downloaded_video ON downloaded_video.recording_id = recording.id" : ""}
         ORDER BY
           video_popularity DESC,
           (CASE WHEN recording.mbid IS NULL AND recording.metadata_status = 'provider_catalog' THEN COALESCE(recording.release_date, provider_item.release_date) ELSE recording.release_date END IS NULL) ASC,
           CASE WHEN recording.mbid IS NULL AND recording.metadata_status = 'provider_catalog' THEN COALESCE(recording.release_date, provider_item.release_date) ELSE recording.release_date END DESC,
           recording.title ASC,
           recording.id ASC
       `).all({
            artistMetadataId: Number(artist.artist_metadata_id) || -1,
            artistMbid: String(artist.mbid || artistId),
            artistIdNum: Number(artist.artist_metadata_id) || null,
            artistName: (artist as any).name ?? null,
        }) as any[] : [];
        const musicBrainzReleaseGroups = includeReleaseGroups && artist.mbid
            ? loadArtistReleaseGroupRows(String(artist.mbid))
            : [];

        // Similar artists were a provider-exclusive feature (TIDAL's getSimilarArtists);
        // MusicBrainz / the online catalog has no similar-artist concept and Discogenius has no such
        // section, so the feature was removed during the provider-table retirement.

        const artistMetadataId = Number(artist.artist_metadata_id) || null;
        const providerPreferenceOrderSql = buildProviderPreferenceOrderSql("provider_item.provider");
        const topTracks = includeTracks && artistMetadataId != null ? db.prepare(`
      -- Ranking is maintained off the page-read path in ArtistTopTracks. The
      -- request only materializes and enriches a bounded top-100 integer-id
      -- slice, so large discographies do not rescan/sort every edition track.
      -- CROSS JOIN keeps that slice outside each detail lookup. Reordering
      -- these joins previously walked every selected acquisition plan before
      -- checking whether its tracks belonged to the requested artist's page.
      WITH
      library_meta AS MATERIALIZED (
        SELECT
          library.id,
          library.enabled,
          CASE WHEN EXISTS (
            SELECT 1
            FROM json_each(COALESCE(quality_profile.allowed_source_formats, '[]')) allowed
            WHERE allowed.value = 'spatial'
          ) THEN 1 ELSE 0 END AS is_spatial
        FROM Libraries library
        JOIN quality_profiles quality_profile
          ON quality_profile.id = library.quality_profile_id
      ),
      top_tracks AS MATERIALIZED (
        SELECT
          projection.popularity,
          track.mbid AS id,
          track.id AS track_row_id,
          track.album_edition_id AS album_release_row_id,
          track.title,
          track.length_ms,
          track.position,
          track.medium_position,
          track.recording_mbid,
          track.release_mbid,
          track.updated_at,
          release.date AS release_date,
          release_group.id AS release_group_row_id,
          release_group.mbid AS release_group_mbid,
          release_group.title AS release_group_title,
          release_group.first_release_date,
          release_group.images AS album_images,
          artist_metadata.name AS artist_name,
          artist_metadata.mbid AS artist_mbid,
          recording.length_ms AS recording_length_ms,
          recording.id AS recording_row_id,
          recording.credits AS recording_credits
        FROM ArtistTopTracks projection INDEXED BY idx_artist_top_tracks_rank
        JOIN Tracks track ON track.id = projection.track_id
        JOIN AlbumEditions release ON release.id = track.album_edition_id
        JOIN Albums release_group ON release_group.id = release.release_group_id
        LEFT JOIN ArtistMetadata artist_metadata ON artist_metadata.id = release_group.artist_metadata_id
        LEFT JOIN Recordings recording ON recording.id = track.recording_id
        WHERE projection.artist_metadata_id = ?
        ORDER BY projection.rank
        LIMIT ?
      ),
      -- Resolve monitored editions and their current selected plan once so
      -- provider_tracks probes AcquisitionPlanTracks by UNIQUE (plan_id, track_id)
      -- instead of scanning every alternative/stale plan for track_id.
      selected_editions AS MATERIALIZED (
        SELECT
          top_tracks.id AS track_id,
          top_tracks.track_row_id,
          top_tracks.release_group_row_id,
          library_release.id AS library_edition_id,
          library_release.library_id,
          library_release.updated_at AS library_release_updated_at,
          library_meta.is_spatial,
          plan.id AS plan_id
        FROM top_tracks
        CROSS JOIN LibraryEditions library_release
          ON library_release.edition_id = top_tracks.album_release_row_id
        CROSS JOIN library_meta
          ON library_meta.id = library_release.library_id
         AND library_meta.enabled = 1
        LEFT JOIN AcquisitionPlans plan
          ON plan.library_id = library_release.library_id
         AND plan.edition_id = library_release.edition_id
         AND plan.plan_key = library_release.preferred_plan_key
         AND plan.state = 'current'
      ),
      provider_tracks AS (
        SELECT
          selected_editions.track_id,
          provider_item.provider,
          provider_item.provider_id,
          provider_item.explicit,
          COALESCE(
            NULLIF(TRIM(CASE
              WHEN json_valid(plan_track.source_quality_snapshot)
              THEN json_extract(plan_track.source_quality_snapshot, '$.quality')
              ELSE plan_track.source_quality_snapshot
            END), ''),
            NULLIF(TRIM(variant.provider_quality_label), ''),
            variant.quality_class
          ) AS quality,
          ROW_NUMBER() OVER (
            PARTITION BY selected_editions.track_id
            ORDER BY
              selected_editions.is_spatial,
              ${providerPreferenceOrderSql},
              selected_editions.library_release_updated_at DESC,
              plan_track.id DESC
          ) AS rank
        FROM selected_editions
        CROSS JOIN AcquisitionPlanTracks plan_track
          ON plan_track.plan_id = selected_editions.plan_id
         AND plan_track.track_id = selected_editions.track_row_id
        CROSS JOIN ProviderTrackMatches track_match
          ON track_match.id = plan_track.provider_track_match_id
         AND track_match.match_state = 'accepted'
        CROSS JOIN ProviderEditionMembers member
          ON member.id = track_match.provider_edition_member_id
        CROSS JOIN ProviderItems provider_item
          ON provider_item.id = member.member_item_id
        CROSS JOIN ProviderItemAudioVariants variant
          ON variant.id = plan_track.provider_audio_variant_id
        WHERE selected_editions.plan_id IS NOT NULL
      ),
      selected_libraries AS (
        SELECT
          selected_editions.track_id,
          library_group.locked AS monitored_lock,
          ROW_NUMBER() OVER (
            PARTITION BY selected_editions.track_id
            ORDER BY
              selected_editions.is_spatial,
              selected_editions.library_release_updated_at DESC,
              selected_editions.library_edition_id DESC
        ) AS rank
        FROM selected_editions
        CROSS JOIN LibraryAlbums library_group
          ON library_group.library_id = selected_editions.library_id
         AND library_group.release_group_id = selected_editions.release_group_row_id
      ),
      track_files AS MATERIALIZED (
        SELECT
          top_tracks.id AS track_id,
          top_tracks.track_row_id,
          file.id AS file_id,
          file.library_id,
          file.quality
        FROM top_tracks
        CROSS JOIN TrackFiles file INDEXED BY idx_track_files_track_id
          ON file.track_id = top_tracks.track_row_id
        WHERE file.file_class = 'audio' OR file.file_type = 'track'
      ),
      primary_files AS (
        SELECT
          track_files.track_id,
          track_files.quality,
          ROW_NUMBER() OVER (
            PARTITION BY track_files.track_id
            ORDER BY
              library_meta.is_spatial,
              track_files.file_id ASC
          ) AS rank
        FROM track_files
        CROSS JOIN library_meta
          ON library_meta.id = track_files.library_id
      ),
      quality_values(track_id, quality) AS (
        SELECT provider_track.track_id, provider_track.quality
        FROM provider_tracks provider_track
        WHERE provider_track.quality IS NOT NULL
          AND TRIM(provider_track.quality) != ''
        UNION
        SELECT track_files.track_id, track_files.quality
        FROM track_files
        WHERE track_files.quality IS NOT NULL
          AND TRIM(track_files.quality) != ''
      ),
      quality_tags AS (
        SELECT track_id, GROUP_CONCAT(quality) AS tags
        FROM quality_values
        GROUP BY track_id
      ),
      monitored_groups AS (
        SELECT DISTINCT top_tracks.release_group_row_id
        FROM top_tracks
        CROSS JOIN LibraryAlbums library_group
          ON library_group.release_group_id = top_tracks.release_group_row_id
        CROSS JOIN library_meta
          ON library_meta.id = library_group.library_id
         AND library_meta.enabled = 1
      ),
      downloaded_tracks(track_id) AS (
        SELECT DISTINCT track_id
        FROM track_files
        UNION
        SELECT top_tracks.id
        FROM top_tracks
        WHERE top_tracks.recording_row_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1
            FROM track_files
            WHERE track_files.track_row_id = top_tracks.track_row_id
          )
          AND EXISTS (
            SELECT 1
            FROM Libraries library
            CROSS JOIN TrackFiles file INDEXED BY idx_track_files_library_recording
              ON file.library_id = library.id
             AND file.recording_id = top_tracks.recording_row_id
            WHERE library.enabled = 1
              AND file.file_class = 'audio'
          )
      )
      SELECT
        top_tracks.id,
        top_tracks.track_row_id,
        top_tracks.recording_row_id,
        top_tracks.release_group_mbid AS album_id,
        top_tracks.title,
        NULL AS version,
        COALESCE(
          ROUND(COALESCE(top_tracks.length_ms, top_tracks.recording_length_ms, 0) / 1000.0),
          0
        ) AS duration,
        top_tracks.position AS track_number,
        top_tracks.medium_position AS volume_number,
        COALESCE(provider_track.explicit, 0) AS explicit,
        COALESCE(primary_file.quality, provider_track.quality, '') AS quality,
        quality_tags.tags AS quality_tags,
        CASE WHEN monitored_groups.release_group_row_id IS NOT NULL THEN 1 ELSE 0 END AS is_monitored,
        COALESCE(selected_library.monitored_lock, 0) AS monitored_lock,
        top_tracks.popularity AS popularity,
        top_tracks.release_group_title AS album_title,
        top_tracks.album_images AS album_images,
        NULL AS album_cover,
        top_tracks.artist_name,
        top_tracks.artist_mbid AS artist_id,
        top_tracks.recording_credits,
        COALESCE(top_tracks.release_date, top_tracks.first_release_date) AS release_date,
        top_tracks.updated_at AS last_scanned,
        top_tracks.updated_at AS created_at,
        top_tracks.updated_at AS updated_at,
        provider_track.provider AS preview_provider,
        provider_track.provider_id AS preview_provider_track_id,
        top_tracks.id AS musicbrainz_track_id,
        top_tracks.recording_mbid AS musicbrainz_recording_id,
        top_tracks.release_mbid AS musicbrainz_release_id,
        CASE WHEN downloaded_tracks.track_id IS NOT NULL THEN 1 ELSE 0 END AS is_downloaded
      FROM top_tracks
      LEFT JOIN provider_tracks provider_track ON provider_track.track_id = top_tracks.id AND provider_track.rank = 1
      LEFT JOIN selected_libraries selected_library ON selected_library.track_id = top_tracks.id AND selected_library.rank = 1
      LEFT JOIN primary_files primary_file ON primary_file.track_id = top_tracks.id AND primary_file.rank = 1
      LEFT JOIN quality_tags ON quality_tags.track_id = top_tracks.id
      LEFT JOIN monitored_groups ON monitored_groups.release_group_row_id = top_tracks.release_group_row_id
      LEFT JOIN downloaded_tracks ON downloaded_tracks.track_id = top_tracks.id
      ORDER BY popularity DESC, release_date DESC, id ASC
    `).all(artistMetadataId, ARTIST_TOP_TRACK_LIMIT) as any[] : [];

        const {
            releaseGroups: releaseGroupDownloadStats,
            artistAudio: artistAudioStats,
        } = includeReleaseGroups
            ? loadArtistReleaseGroupDownloadStats(
                musicBrainzReleaseGroups,
                artist.mbid ? String(artist.mbid) : null,
            )
            : {
                releaseGroups: new Map(),
                artistAudio: { totalItems: 0, downloadedItems: 0 },
            };
        if (includeReleaseGroups) addUnmonitoredAlbumFiles(musicBrainzReleaseGroups, releaseGroupDownloadStats);
        const artistDownloadStats = (() => {
            if (!includeStatistics) {
                return { downloadedPercent: 0, isDownloaded: false };
            }
            if (!includeReleaseGroups) {
                return getArtistDownloadStats(artistId);
            }
            let totalItems = artistAudioStats.totalItems;
            let downloadedItems = artistAudioStats.downloadedItems;
            if (getEnabledDownloadLibrarySlots().video) {
                if (includeVideos) {
                    for (const video of videos) {
                        if (!video.monitored) continue;
                        totalItems += 1;
                        if (video.is_downloaded) downloadedItems += 1;
                    }
                } else {
                    const videoStats = getArtistVideoDownloadStats(
                        artist.mbid ? String(artist.mbid) : null,
                        artistMetadataId,
                    );
                    totalItems += videoStats.totalItems;
                    downloadedItems += videoStats.downloadedItems;
                }
            }
            return {
                downloadedPercent: totalItems > 0
                    ? Math.min(100, Math.round((downloadedItems / totalItems) * 100))
                    : 0,
                isDownloaded: totalItems > 0 && downloadedItems >= totalItems,
            };
        })();

        // Exclude raw provider albums from modules to restrict discography entirely to MusicBrainz release groups.

        const includeSpatial = getConfigSection("filtering").include_spatial === true;
        const artistName = resolveArtistDisplayName(artist.mbid, String(artist.name || "Unknown Artist"));
        const releaseGroupCards = musicBrainzReleaseGroups.map((row) => mapReleaseGroupCard(row, {
            artistId: String(artist.id),
            artistName,
            includeSpatial,
            downloadStats: releaseGroupDownloadStats.get(String(row.mbid)),
        }));

        const hydratedTopTracks = hydrateTrackRows(topTracks).map((track, index) => {
            const sourceTrack = topTracks[index];

            return {
                ...track,
                qualityTags: mergeQualityTags(track.qualityTags, sourceTrack?.quality_tags, sourceTrack?.quality),
                album: {
                    id: track.album_id == null ? null : String(track.album_id),
                    title: sourceTrack?.album_title || null,
                    cover_id: track.album_cover || null,
                },
            };
        });

        const rows: any[] = [];

        if (topTracks.length > 0) {
            rows.push({
                modules: [{
                    type: "TRACK_LIST",
                    title: "Top Tracks",
                    items: hydratedTopTracks,
                }],
            });
        }

        rows.push(...releaseGroupModuleRows(releaseGroupCards));

        if (videos.length > 0) {
            rows.push({
                modules: [{
                    type: "VIDEO_LIST",
                    title: "Videos",
                    items: videos.map((video) => {
                        const coverArtUrl = videoCoverLocalUrl(video.id, video.cover_art_url);
                        return {
                            ...video,
                            cover: coverArtUrl,
                            cover_id: coverArtUrl,
                            cover_art_url: coverArtUrl,
                            quality: video.quality || null,
                            monitored_lock: Boolean(video.monitored_lock),
                            is_monitored: Boolean(video.monitored),
                            downloaded: video.is_downloaded ? 1 : 0,
                            is_downloaded: Boolean(video.is_downloaded),
                        };
                    }),
                }],
            });
        }

        const bio = artist.overview || null;
        const { images: artistImages, ...artistPayload } = artist;
        const statistics = ArtistStatisticsService.getStatisticsMap([String(artist.mbid)]).get(String(artist.mbid));
        const artistFiles = db.prepare(`
      SELECT id AS id,
        COALESCE(canonical_track_mbid, canonical_recording_mbid, provider_id) AS media_id,
        file_type AS file_type,
        file_path AS file_path,
        relative_path AS relative_path,
        NULL AS filename,
        extension AS extension,
        NULL AS quality,
        library_root AS library_root,
        NULL AS file_size,
        NULL AS bitrate,
        NULL AS sample_rate,
        NULL AS bit_depth,
        NULL AS codec,
        NULL AS duration
      FROM MetadataFiles INDEXED BY idx_metadata_files_artist
      WHERE artist_id = ?
        AND canonical_release_group_mbid IS NULL
        AND canonical_release_mbid IS NULL
        AND canonical_track_mbid IS NULL
        AND canonical_recording_mbid IS NULL
        AND file_type IN ('cover', 'bio')

      UNION ALL

      SELECT id AS id,
        COALESCE(canonical_track_mbid, canonical_recording_mbid, provider_id) AS media_id,
        file_type AS file_type,
        file_path AS file_path,
        relative_path AS relative_path,
        NULL AS filename,
        extension AS extension,
        NULL AS quality,
        library_root AS library_root,
        NULL AS file_size,
        NULL AS bitrate,
        NULL AS sample_rate,
        NULL AS bit_depth,
        NULL AS codec,
        NULL AS duration
      FROM ExtraFiles INDEXED BY idx_extra_files_artist
      WHERE artist_id = ?
        AND canonical_release_group_mbid IS NULL
        AND canonical_release_mbid IS NULL
        AND canonical_track_mbid IS NULL
        AND canonical_recording_mbid IS NULL
        AND file_type IN ('cover', 'bio')
      ORDER BY file_type ASC, id ASC
    `).all(artistId, artistId) as any[];

        return {
            artist: {
                ...artistPayload,
                picture: artistArtworkUrl(artist.mbid, artist.picture),
                cover_image_url: artistPhotoUrl(artistImages),
                bio,
                files: artistFiles,
                downloaded: artistDownloadStats.downloadedPercent,
                is_monitored: Boolean(artist.effective_monitor),
                policy: artist.policy ?? null,
                is_downloaded: artistDownloadStats.isDownloaded,
                monitored_track_count: Number(statistics?.monitored_track_count || 0),
                track_file_count: Number(statistics?.track_file_count || 0),
            },
            rows,
            // Page-load hydration may still refresh stale bios/covers. "Needs scan"
            // is only for artists that have never been ingested — using refresh-due
            // here disabled Download Missing for every artist older than the
            // two-day active refresh window.
            needs_scan: !artist.last_scanned,
            album_count: releaseGroupCards.length,
            monitored_album_count: releaseGroupCards.filter((album) => album.is_monitored).length,
        };
    }
}
