import { CommandTrigger } from "./command-trigger.js";
import { presentFailure } from "./failure-presentation.js";
import { db } from "../../database.js";
import {
    getCommandTypesForQueueCategory,
    type CommandQueueCategory,
} from "./command-registry.js";
import { getArtistWorkflowLabel } from "../music/artist-workflow.js";
import {
    countHistoryEvents,
    listHistoryEventFeedItems,
    type HistoryEventFeedItem,
    type HistoryEventType,
} from "./history-events.js";
import {CommandModel} from "./command-model.js";
import { CommandManager } from "./command.js";
import {CommandName, CommandNames, DOWNLOAD_OR_IMPORT_COMMAND_NAMES} from "./command-names.js";
import {CommandQueueManager} from "./command-queue-manager.js";
import {
    buildDurableQueueOrderClause,
    buildExecutionOrderClause,
} from "./command-ordering.js";
import { formatDisambiguatedTitle, formatTrackDisplayTitle } from "../../utils/display-title.js";

const ALL_ACTIVITY_STATUSES = ["queued", "started", "completed", "failed", "cancelled"] as const;
type ActivityStatus = typeof ALL_ACTIVITY_STATUSES[number];

const DEFAULT_ACTIVITY_CATEGORIES: readonly CommandQueueCategory[] = ["downloads", "scans", "other"];

function normalizeStatusFilterValue(status: string): ActivityStatus | null {
    if (status === "running") {
        return "started";
    }

    return (ALL_ACTIVITY_STATUSES as readonly string[]).includes(status)
        ? status as ActivityStatus
        : null;
}

function getActivityTypesByCategories(categories: readonly CommandQueueCategory[]) {
    const seen = new Set<CommandName>();
    const ordered: CommandName[] = [];

    for (const category of categories) {
        const types = getCommandTypesForQueueCategory(category);
        for (const type of types) {
            if (seen.has(type)) {
                continue;
            }
            seen.add(type);
            ordered.push(type);
        }
    }

    return ordered;
}

function normalizeStatuses(statuses?: readonly string[]) {
    if (!statuses || statuses.length === 0) {
        return [...ALL_ACTIVITY_STATUSES] as ActivityStatus[];
    }

    const requested = new Set(statuses
        .map((value) => normalizeStatusFilterValue(value))
        .filter((value): value is ActivityStatus => value != null));

    return ALL_ACTIVITY_STATUSES.filter((status) => requested.has(status));
}

type ArtistLookupValue = string | null;
type AlbumLookupValue = { title: string | null; version: string | null; artistName: string | null } | null;
type TrackLookupValue = {
    trackTitle: string | null;
    trackVersion: string | null;
    albumTitle: string | null;
    albumVersion: string | null;
    artistName: string | null;
} | null;
type VideoLookupValue = { title: string | null; artistName: string | null } | null;

interface DescriptionLookupContext {
    artistNameById: Map<string, ArtistLookupValue>;
    albumById: Map<string, AlbumLookupValue>;
    trackById: Map<string, TrackLookupValue>;
    videoById: Map<string, VideoLookupValue>;
}

function createDescriptionLookupContext(): DescriptionLookupContext {
    return {
        artistNameById: new Map<string, ArtistLookupValue>(),
        albumById: new Map<string, AlbumLookupValue>(),
        trackById: new Map<string, TrackLookupValue>(),
        videoById: new Map<string, VideoLookupValue>(),
    };
}

function chunkValues<T>(values: readonly T[], size: number): T[][] {
    if (values.length === 0) {
        return [];
    }

    const chunks: T[][] = [];
    for (let index = 0; index < values.length; index += size) {
        chunks.push(values.slice(index, index + size));
    }
    return chunks;
}

function loadMissingArtistNames(ids: readonly string[], context: DescriptionLookupContext): void {
    const missingIds = ids.filter((id) => !context.artistNameById.has(id));
    if (missingIds.length === 0) {
        return;
    }

    for (const chunk of chunkValues(missingIds, 200)) {
        const placeholders = chunk.map(() => "?").join(",");
        const rows = db.prepare(`SELECT id, name FROM ArtistMetadata WHERE id IN (${placeholders})`).all(...chunk) as Array<{
            id: string;
            name: string | null;
        }>;

        const foundIds = new Set<string>();
        for (const row of rows) {
            foundIds.add(String(row.id));
            const normalized = String(row.name || "").trim();
            context.artistNameById.set(String(row.id), normalized || null);
        }

        for (const id of chunk) {
            if (!foundIds.has(id)) {
                context.artistNameById.set(id, null);
            }
        }
    }
}

function loadMissingAlbums(ids: readonly string[], context: DescriptionLookupContext): void {
    const missingIds = ids.filter((id) => !context.albumById.has(id));
    if (missingIds.length === 0) {
        return;
    }

    for (const chunk of chunkValues(missingIds, 200)) {
        const placeholders = chunk.map(() => "?").join(",");
        const rows = db.prepare(`
            SELECT
                pi.provider_id AS id,
                COALESCE(album.title, release.title, pi.title) AS title,
                pi.version AS version,
                artist.name AS artist_name
            FROM ProviderItems pi
            LEFT JOIN ProviderEditionMatches provider_match
              ON provider_match.provider_edition_item_id = pi.id
             AND provider_match.match_state = 'accepted'
            LEFT JOIN AlbumEditions release ON release.id = provider_match.edition_id
            LEFT JOIN Albums album ON album.id = release.release_group_id
            LEFT JOIN ArtistMetadata artist ON artist.id = album.artist_metadata_id
            WHERE pi.entity_type = 'release'
              AND pi.provider_id IN (${placeholders})
        `).all(...chunk) as Array<{
            id: string;
            title: string | null;
            version: string | null;
            artist_name: string | null;
        }>;

        const foundIds = new Set<string>();
        for (const row of rows) {
            const id = String(row.id);
            foundIds.add(id);
            context.albumById.set(id, {
                title: row.title,
                version: row.version,
                artistName: row.artist_name,
            });
        }

        for (const id of chunk) {
            if (!foundIds.has(id)) {
                context.albumById.set(id, null);
            }
        }
    }
}

function loadMissingTracks(ids: readonly string[], context: DescriptionLookupContext): void {
    const missingIds = ids.filter((id) => !context.trackById.has(id));
    if (missingIds.length === 0) {
        return;
    }

    for (const chunk of chunkValues(missingIds, 200)) {
        const placeholders = chunk.map(() => "?").join(",");
        const rows = db.prepare(`
            SELECT
                pi.provider_id AS id,
                COALESCE(track.title, recording.title, pi.title) AS track_title,
                pi.version AS track_version,
                COALESCE(release.title, album.title) AS album_title,
                release.disambiguation AS album_version,
                artist.name AS artist_name
            FROM ProviderItems pi
            LEFT JOIN ProviderEditionMembers member ON member.member_item_id = pi.id
            LEFT JOIN ProviderTrackMatches provider_match
              ON provider_match.provider_edition_member_id = member.id
             AND provider_match.match_state = 'accepted'
             AND provider_match.track_id IS NOT NULL
            LEFT JOIN Tracks track ON track.id = provider_match.track_id
            LEFT JOIN Recordings recording ON recording.id = provider_match.recording_id
            LEFT JOIN AlbumEditions release ON release.id = track.album_edition_id
            LEFT JOIN Albums album ON album.id = release.release_group_id
            LEFT JOIN ArtistMetadata artist ON artist.id = COALESCE(
              recording.artist_metadata_id,
              release.artist_metadata_id,
              album.artist_metadata_id
            )
            WHERE pi.entity_type = 'track'
              AND pi.provider_id IN (${placeholders})
        `).all(...chunk) as Array<{
            id: string;
            track_title: string | null;
            track_version: string | null;
            album_title: string | null;
            album_version: string | null;
            artist_name: string | null;
        }>;

        const foundIds = new Set<string>();
        for (const row of rows) {
            const id = String(row.id);
            foundIds.add(id);
            context.trackById.set(id, {
                trackTitle: row.track_title,
                trackVersion: row.track_version,
                albumTitle: row.album_title,
                albumVersion: row.album_version,
                artistName: row.artist_name,
            });
        }

        for (const id of chunk) {
            if (!foundIds.has(id)) {
                context.trackById.set(id, null);
            }
        }
    }
}

function loadMissingVideos(ids: readonly string[], context: DescriptionLookupContext): void {
    const missingIds = ids.filter((id) => !context.videoById.has(id));
    if (missingIds.length === 0) {
        return;
    }

    for (const chunk of chunkValues(missingIds, 200)) {
        const placeholders = chunk.map(() => "?").join(",");
        const rows = db.prepare(`
            SELECT
                pi.provider_id AS id,
                COALESCE(recording.title, pi.title) AS title,
                artist.name AS artist_name
            FROM ProviderItems pi
            LEFT JOIN ProviderVideoMatches provider_match
              ON provider_match.provider_video_item_id = pi.id
             AND provider_match.match_state = 'accepted'
            LEFT JOIN Recordings recording ON recording.id = provider_match.recording_id
            LEFT JOIN ArtistMetadata artist ON artist.id = recording.artist_metadata_id
            WHERE pi.entity_type = 'video'
              AND pi.provider_id IN (${placeholders})
        `).all(...chunk) as Array<{
            id: string;
            title: string | null;
            artist_name: string | null;
        }>;

        const foundIds = new Set<string>();
        for (const row of rows) {
            const id = String(row.id);
            foundIds.add(id);
            context.videoById.set(id, {
                title: row.title,
                artistName: row.artist_name,
            });
        }

        for (const id of chunk) {
            if (!foundIds.has(id)) {
                context.videoById.set(id, null);
            }
        }
    }
}

function collectDescriptionLookupIds(
    jobs: ReadonlyArray<Pick<CommandModel, "name" | "ref_id" | "payload">>,
): {
    artistIds: string[];
    albumIds: string[];
    trackIds: string[];
    videoIds: string[];
} {
    const artistIds = new Set<string>();
    const albumIds = new Set<string>();
    const trackIds = new Set<string>();
    const videoIds = new Set<string>();

    for (const job of jobs) {
        const payload = job.payload && typeof job.payload === "object" && !Array.isArray(job.payload)
            ? job.payload as Record<string, unknown>
            : {};

        const refId = String(
            job.ref_id
            || payload.providerId
            || payload.artistId
            || payload.albumId
            || "",
        ).trim();

        if (!refId) {
            continue;
        }

        if (
            job.name === CommandNames.RefreshArtist
            || job.name === CommandNames.CurateArtist
            || job.name === CommandNames.RescanFolders
            || job.name === CommandNames.MoveArtist
            || job.name === CommandNames.RenameArtist
            || job.name === CommandNames.RetagArtist
        ) {
            artistIds.add(refId);
        }

        if (job.name === CommandNames.RefreshAlbum || job.name === CommandNames.DownloadAlbum) {
            albumIds.add(refId);
        }

        if (job.name === CommandNames.DownloadTrack) {
            trackIds.add(refId);
        }

        if (job.name === CommandNames.DownloadVideo) {
            videoIds.add(refId);
        }
    }

    return {
        artistIds: [...artistIds],
        albumIds: [...albumIds],
        trackIds: [...trackIds],
        videoIds: [...videoIds],
    };
}

function preloadDescriptionLookups(
    jobs: ReadonlyArray<Pick<CommandModel, "name" | "ref_id" | "payload">>,
    context: DescriptionLookupContext,
): void {
    const ids = collectDescriptionLookupIds(jobs);
    loadMissingArtistNames(ids.artistIds, context);
    loadMissingAlbums(ids.albumIds, context);
    loadMissingTracks(ids.trackIds, context);
    loadMissingVideos(ids.videoIds, context);
}

function resolveAlbumLookup(id: string, context?: DescriptionLookupContext): AlbumLookupValue {
    const lookupContext = context ?? createDescriptionLookupContext();
    if (!lookupContext.albumById.has(id)) {
        loadMissingAlbums([id], lookupContext);
    }
    return lookupContext.albumById.get(id) ?? null;
}

function resolveTrackLookup(id: string, context?: DescriptionLookupContext): TrackLookupValue {
    const lookupContext = context ?? createDescriptionLookupContext();
    if (!lookupContext.trackById.has(id)) {
        loadMissingTracks([id], lookupContext);
    }
    return lookupContext.trackById.get(id) ?? null;
}

function resolveVideoLookup(id: string, context?: DescriptionLookupContext): VideoLookupValue {
    const lookupContext = context ?? createDescriptionLookupContext();
    if (!lookupContext.videoById.has(id)) {
        loadMissingVideos([id], lookupContext);
    }
    return lookupContext.videoById.get(id) ?? null;
}

export const formatAlbumTitle = (title: string, version?: string | null) => {
    return formatDisambiguatedTitle(title, version, "Unknown Album");
};

export const formatTrackTitle = (title: string, version?: string | null) => {
    return formatTrackDisplayTitle(title, null, version);
};

export const buildDescription = (job: CommandModel, context?: DescriptionLookupContext): string => {
    const payload = job.payload || {};
    const jobType = String(job.name || "");
    if (payload.description) return payload.description;

    const providerId = job.ref_id || payload?.providerId || payload?.artistId || payload?.albumId || null;
    const workflowLabel = getArtistWorkflowLabel(payload.workflow);
    const resolveArtistName = () => {
        const direct = String(payload.artistName || "").trim();
        if (direct && direct.toLowerCase() !== "unknown artist") {
            return direct;
        }

        if (providerId) {
            if (context?.artistNameById.has(providerId)) {
                const cached = String(context.artistNameById.get(providerId) || "").trim();
                if (cached && cached.toLowerCase() !== "unknown artist") {
                    return cached;
                }
                return "";
            }

            try {
                const row = db.prepare(`SELECT name FROM ArtistMetadata WHERE id = ?`).get(providerId) as any;
                const resolved = String(row?.name || "").trim();
                context?.artistNameById.set(providerId, resolved || null);
                if (resolved && resolved.toLowerCase() !== "unknown artist") {
                    return resolved;
                }
            } catch { /* ignore */ }
        }

        return "";
    };

    if (jobType === "RefreshArtist") {
        const artistName = resolveArtistName();
        if (artistName) return workflowLabel ? `${workflowLabel}: ${artistName}` : artistName;
        return workflowLabel || "Artist refresh";
    }

    if (jobType === "RefreshAlbum" || jobType === "ScanAlbum") {
        if (payload.albumTitle && payload.artistName) {
            return `${formatAlbumTitle(payload.albumTitle, payload.albumVersion)} by ${payload.artistName}`;
        }
        if (providerId) {
            const cached = resolveAlbumLookup(String(providerId), context);
            if (cached?.title) {
                const albumTitle = formatAlbumTitle(cached.title, cached.version);
                return cached.artistName ? `${albumTitle} by ${cached.artistName}` : albumTitle;
            }
        }
        return "Unknown Album";
    }

    if (jobType === "RefreshMetadata") {
        return payload.expectedArtists
            ? `Metadata refresh for ${payload.expectedArtists} managed artist(s)`
            : (payload.target || "Metadata refresh");
    }

    if (jobType === "ApplyCuration") {
        return payload.expectedArtists
            ? `Curation for ${payload.expectedArtists} managed artist(s)`
            : "Curation";
    }

    if (jobType === "DownloadMissing") {
        return "Queueing monitored missing downloads";
    }

    if (jobType === "CheckUpgrades") {
        return "Checking monitored library upgrades";
    }

    if (jobType === "CurateArtist") {
        const artistName = resolveArtistName();
        if (artistName) return workflowLabel ? `${workflowLabel}: ${artistName}` : `Curate Artist: ${artistName}`;
        return workflowLabel ? `${workflowLabel}: Curate artist` : "Curate Artist";
    }

    if (jobType === "RescanFolders") {
        if (payload?.addNewArtists) {
            return "Scanning library root folders";
        }
        const artistName = resolveArtistName();
        if (artistName) return workflowLabel ? `${workflowLabel}: ${artistName}` : artistName;
        return workflowLabel || "Rescan folders";
    }

    if (job.name === "ConfigPrune") {
        if (job.payload.cleanupArtworkCache === true) return "Cleaning artwork cache";
        return job.payload.refreshArtworkPreference === true
            ? "Updating library artwork and embedded covers"
            : "Applying library metadata settings";
    }

    if (jobType === "MoveArtist") {
        const artistName = resolveArtistName();
        return artistName ? `Move Artist: ${artistName}` : "Move Artist";
    }

    if (jobType === "RenameArtist" || jobType === "RenameFiles" || jobType === "ApplyRenames") {
        return "Applying library rename plan";
    }

    if (jobType === "RetagArtist" || jobType === "RetagFiles" || jobType === "ApplyRetags") {
        return "Applying audio retag plan";
    }

    if (jobType === "BulkRefreshArtist") {
        return "Queueing metadata refresh for all monitored artists";
    }

    if (jobType === "CheckHealth") {
        return "Check Health";
    }

    if (job.name === "Housekeeping") {
        return "Housekeeping";
    }

    if (job.name === "ImportDownload") {
        const resolved = payload?.resolved || {};
        const itemType = payload?.type || null;
        const title = resolved?.title || payload?.title || "Unknown";
        const artist = resolved?.artist || payload?.artist || "";
        const albumTitle = payload?.albumTitle || payload?.album || "";

        if (itemType === "album") {
            return artist ? `${title} by ${artist}` : title;
        }

        if (itemType === "track") {
            const subject = albumTitle
                ? `${title} on ${albumTitle}${artist ? ` by ${artist}` : ""}`
                : `${title}${artist ? ` by ${artist}` : ""}`;
            return subject;
        }

        if (itemType === "video") {
            return artist ? `${title} by ${artist}` : title;
        }

        if (payload?.files?.length) {
            return `Files: ${payload.files.length} item(s)`;
        }
    }

    if (job.name === "DownloadAlbum" && payload.title && payload.artist) {
        return `${payload.title} by ${payload.artist}`;
    }
    if (job.name === "DownloadTrack" && payload.title && payload.artist && (payload.albumTitle || payload.album)) {
        return `${payload.title} on ${payload.albumTitle || payload.album} by ${payload.artist}`;
    }
    if (job.name === "DownloadVideo" && payload.title && payload.artist) {
        return `${payload.title} by ${payload.artist}`;
    }

    if (!providerId) return payload.title || job.name;

    try {
        if (job.name === "DownloadAlbum") {
            const cached = resolveAlbumLookup(String(providerId), context);
            const albumTitle = formatAlbumTitle(cached?.title || payload.title || "Unknown", cached?.version || null);
            const artistName = cached?.artistName || payload.artist || "Unknown";
            return `${albumTitle} by ${artistName}`;
        }

        if (job.name === "DownloadTrack") {
            const cached = resolveTrackLookup(String(providerId), context);
            const trackTitle = cached?.trackTitle
                ? formatTrackTitle(cached.trackTitle, cached.trackVersion || null)
                : (payload.title || "Unknown Track");
            const albumTitle = cached?.albumTitle
                ? formatAlbumTitle(cached.albumTitle, cached.albumVersion || null)
                : (payload.albumTitle || payload.album || "Unknown Album");
            const artistName = cached?.artistName || payload.artist || "Unknown";
            return `${trackTitle} on ${albumTitle} by ${artistName}`;
        }

        if (job.name === "DownloadVideo") {
            const cached = resolveVideoLookup(String(providerId), context);
            const title = cached?.title || payload.title || "Unknown Video";
            const artistName = cached?.artistName || payload.artist || "Unknown";
            return `${title} by ${artistName}`;
        }
    } catch {
        // ignore lookup failures
    }

    return payload.title || job.name;
};

const parseSqliteDate = (value: unknown) => {
    if (!value) return undefined;
    if (typeof value === "string") {
        if (value.includes("Z") || value.includes("T")) return new Date(value).getTime();
        return new Date(value.replace(" ", "T") + "Z").getTime();
    }
    if (typeof value === "number" || value instanceof Date) {
        return new Date(value).getTime();
    }
    return undefined;
};

function describeWait(job: CommandModel): string | undefined {
    if (job.progress_phase === "resumed after restart") return "Resumed after restart";
    if (job.status !== "queued") return undefined;
    if (job.progress_phase === "waiting for download or import") return "Waiting for download or import to finish";
    if (job.progress_phase === "waiting for database") return "Waiting for the database to be free";
    if ((DOWNLOAD_OR_IMPORT_COMMAND_NAMES as readonly string[]).includes(job.name)) return undefined;
    const paused = job.progress_phase === "checkpoint ready" ? `Paused at ${Math.round(job.progress || 0)}%, continues from there` : null;
    const { reason } = CommandManager.canStartCommand(job.name, job.payload, job.ref_id, {
        excludeRunningTypes: DOWNLOAD_OR_IMPORT_COMMAND_NAMES,
    });
    return [paused, reason && `Waiting: ${reason.charAt(0).toLowerCase()}${reason.slice(1)}`].filter(Boolean).join(". ") || undefined;
}

export const mapJob = (job: CommandModel, options: { queuePosition?: number; descriptionContext?: DescriptionLookupContext } = {}) => {
    const downloadState = job.payload?.downloadState && typeof job.payload.downloadState === "object"
        ? job.payload.downloadState as Record<string, unknown>
        : null;
    const outcomeRaw = typeof downloadState?.outcome === "string" ? downloadState.outcome : undefined;
    const outcome = outcomeRaw === "ok" || outcomeRaw === "completedWithWarning"
        ? outcomeRaw as "ok" | "completedWithWarning"
        : undefined;
    const warningMessage = typeof downloadState?.warningMessage === "string"
        ? downloadState.warningMessage
        : (typeof downloadState?.statusMessage === "string" && outcome === "completedWithWarning"
            ? downloadState.statusMessage
            : null);

    const payload = job.payload && typeof job.payload === "object"
        ? {
            providerId: job.ref_id || job.payload.providerId,
            type: job.payload.type,
            title: job.payload.title,
            artist: job.payload.artist,
            albumTitle: job.payload.albumTitle || job.payload.album,
            artistName: job.payload.artistName,
            reason: job.payload.reason,
            files: Array.isArray(job.payload.files) ? job.payload.files : undefined,
            originalJobId: job.payload.originalJobId,
            refreshArtworkPreference: job.name === "ConfigPrune"
                ? job.payload.refreshArtworkPreference === true
                : undefined,
            cleanupArtworkCache: job.name === "ConfigPrune" ? job.payload.cleanupArtworkCache === true : undefined,
            outcome,
            warningMessage,
            downloadState: downloadState
                ? {
                    outcome,
                    warningMessage,
                    statusMessage: typeof downloadState.statusMessage === "string"
                        ? downloadState.statusMessage
                        : undefined,
                }
                : undefined,
            resolved: job.payload.resolved
                ? {
                    title: job.payload.resolved.title,
                    artist: job.payload.resolved.artist,
                    cover: job.payload.resolved.cover,
                }
                : undefined,
        }
        : undefined;

    return {
        id: job.id,
        type: job.name,
        description: buildDescription(job, options.descriptionContext),
        progress: Number(job.progress || 0),
        startTime: parseSqliteDate(job.started_at) ?? parseSqliteDate(job.created_at) ?? Date.now(),
        endTime: parseSqliteDate(job.completed_at),
        status: job.status,
        statusMessage: describeWait(job),
        error: job.error,
        failure: presentFailure(job.error, {
            provider: typeof downloadState?.fallbackProvider === "string"
                ? downloadState.fallbackProvider
                : typeof job.payload?.provider === "string" ? job.payload.provider : null,
        }),
        trigger: job.trigger ?? CommandTrigger.Unspecified,
        queuePosition: options.queuePosition,
        outcome,
        warningMessage,
        phaseTimings: job.payload?.phaseTimings,
        payload,
    };
};

const sortJobsByTriggerThenTimeDesc = (jobs: CommandModel[]) => {
    return jobs.sort((left, right) => {
        const leftTrigger = left.trigger ?? CommandTrigger.Unspecified;
        const rightTrigger = right.trigger ?? CommandTrigger.Unspecified;
        if (leftTrigger !== rightTrigger) return rightTrigger - leftTrigger;

        const leftTime = parseSqliteDate(left.created_at) || 0;
        const rightTime = parseSqliteDate(right.created_at) || 0;
        return rightTime - leftTime;
    });
};

export function getActiveCommands(limit: number = 100) {
    const activeJobs = CommandQueueManager.all("%", "started", limit);
    return sortJobsByTriggerThenTimeDesc(activeJobs)
        .slice(0, limit)
        .map((job) => mapJob(job));
}

export function getCommandHistory(limit: number = 50, offset: number = 0) {
    return CommandQueueManager.getHistory(limit, offset).map((job) => mapJob(job));
}

export interface ActivityQuery {
    limit?: number;
    offset?: number;
    statuses?: readonly ActivityStatus[];
    categories?: readonly CommandQueueCategory[];
    types?: readonly string[];
}

export interface ActivityPage {
    items: ReturnType<typeof mapJob>[];
    total: number;
    limit: number;
    offset: number;
    hasMore: boolean;
}

export interface ActivitySummary {
    queued: number;
    started: number;
    history: number;
}

export type ActivityEventLevel = "info" | "warning" | "error";
export type ActivityEventSource = "task" | "history";

export interface ActivityEventLogItem {
    id: string;
    time: number;
    level: ActivityEventLevel;
    component: string;
    message: string;
    source: ActivityEventSource;
}

export interface ActivityEventsPage {
    items: ActivityEventLogItem[];
    total: number;
    limit: number;
    offset: number;
    hasMore: boolean;
}

function getPendingQueuePositionsForIds(types: readonly CommandName[], pendingIds: readonly number[]): Map<number, number> {
    const queuePositionById = new Map<number, number>();
    if (types.length === 0 || pendingIds.length === 0) {
        return queuePositionById;
    }

    const typePlaceholders = types.map(() => "?").join(",");
    const idPlaceholders = pendingIds.map(() => "?").join(",");
    const usesDurableOrder = types.every((type) => DOWNLOAD_OR_IMPORT_COMMAND_NAMES.includes(
        type as (typeof DOWNLOAD_OR_IMPORT_COMMAND_NAMES)[number],
    ));
    const orderBy = usesDurableOrder
        ? buildDurableQueueOrderClause()
        : buildExecutionOrderClause();
    const rows = db.prepare(`
        WITH ranked AS (
            SELECT
                id,
                ROW_NUMBER() OVER (ORDER BY ${orderBy}) AS queuePosition
            FROM commands
            WHERE status = 'queued'
              AND name IN (${typePlaceholders})
        )
        SELECT id, queuePosition
        FROM ranked
        WHERE id IN (${idPlaceholders})
    `).all(...types, ...pendingIds) as Array<{ id: number; queuePosition: number }>;

    for (const row of rows) {
        queuePositionById.set(Number(row.id), Number(row.queuePosition));
    }

    return queuePositionById;
}

type TaskEventProjectionRow = {
    id: number;
    name: CommandName;
    payload: unknown;
    status: ActivityStatus;
    progress: number;
    trigger: number | null;
    error: string | null;
    ref_id: string | null;
    created_at: string;
    started_at: string | null;
    completed_at: string | null;
};

function parseTaskPayload(raw: unknown): Record<string, unknown> {
    if (!raw) {
        return {};
    }

    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
        return raw as Record<string, unknown>;
    }

    if (typeof raw !== "string") {
        return {};
    }

    try {
        const parsed = JSON.parse(raw);
        return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
            ? parsed as Record<string, unknown>
            : {};
    } catch {
        return {};
    }
}

function toTaskEventTimestamp(job: TaskEventProjectionRow): number {
    return parseSqliteDate(job.completed_at) ?? parseSqliteDate(job.started_at) ?? parseSqliteDate(job.created_at) ?? 0;
}

function getTaskEventLevel(status: ActivityStatus, outcome?: string | null): ActivityEventLevel {
    if (status === "failed") {
        return "error";
    }

    if (status === "completed" && outcome === "completedWithWarning") {
        return "warning";
    }

    return "info";
}

function getTaskEventMessage(job: TaskEventProjectionRow, context?: DescriptionLookupContext): string {
    const payload = parseTaskPayload(job.payload);
    const description = buildDescription({
        ...job,
        trigger: job.trigger ?? CommandTrigger.Unspecified,
        payload,
    } as unknown as CommandModel, context);
    const downloadState = payload.downloadState && typeof payload.downloadState === "object"
        ? payload.downloadState as Record<string, unknown>
        : null;
    const warningMessage = typeof downloadState?.warningMessage === "string"
        ? downloadState.warningMessage.trim()
        : "";

    if (job.status === "queued") {
        return `Queued: ${description}`;
    }

    if (job.status === "started") {
        return `Running: ${description}`;
    }

    if (job.status === "completed") {
        if (downloadState?.outcome === "completedWithWarning" && warningMessage) {
            return `Completed with warning: ${description} (${warningMessage})`;
        }
        return `Completed: ${description}`;
    }

    if (job.status === "cancelled") {
        return `Cancelled: ${description}`;
    }

    if (job.status === "failed") {
        const normalizedError = String(job.error || "").trim();
        return normalizedError
            ? `Failed: ${description} (${normalizedError})`
            : `Failed: ${description}`;
    }

    return description;
}

function getHistoryEventLevel(eventType: HistoryEventType): ActivityEventLevel {
    if (eventType === "DownloadFailed") {
        return "error";
    }

    if (eventType === "AlbumImportIncomplete" || eventType === "DownloadIgnored" || eventType === "Unknown") {
        return "warning";
    }

    return "info";
}

function toHistoryEventMessage(eventType: HistoryEventType, sourceTitle: string | null): string {
    const title = String(sourceTitle || "").trim();
    return title ? `${eventType}: ${title}` : eventType;
}

function compareEventItemsDesc(left: ActivityEventLogItem, right: ActivityEventLogItem): number {
    if (left.time !== right.time) {
        return right.time - left.time;
    }

    if (left.source !== right.source) {
        return left.source === "task" ? -1 : 1;
    }

    const leftNumericId = Number.parseInt(left.id.split(":")[1] || "0", 10);
    const rightNumericId = Number.parseInt(right.id.split(":")[1] || "0", 10);
    if (Number.isFinite(leftNumericId) && Number.isFinite(rightNumericId) && leftNumericId !== rightNumericId) {
        return rightNumericId - leftNumericId;
    }

    return right.id.localeCompare(left.id);
}

function listTaskEventProjectionRows(limit: number, offset: number = 0): TaskEventProjectionRow[] {
    const categories = DEFAULT_ACTIVITY_CATEGORIES;
    const types = getActivityTypesByCategories(categories);
    if (types.length === 0) {
        return [];
    }

    const statusPlaceholders = ALL_ACTIVITY_STATUSES.map(() => "?").join(",");
    const typePlaceholders = types.map(() => "?").join(",");
    const rows = db.prepare(`
        SELECT
            id,
            name,
            payload,
            status,
            progress,
            trigger,
            error,
            ref_id,
            created_at,
            started_at,
            completed_at
        FROM commands
        WHERE name IN (${typePlaceholders})
          AND status IN (${statusPlaceholders})
        ORDER BY datetime(COALESCE(completed_at, started_at, created_at)) DESC, id DESC
        LIMIT ?
                OFFSET ?
    `).all(...types, ...ALL_ACTIVITY_STATUSES, limit, offset) as TaskEventProjectionRow[];

    return rows;
}

function mapTaskEventRows(rows: readonly TaskEventProjectionRow[], context: DescriptionLookupContext): ActivityEventLogItem[] {
    preloadDescriptionLookups(rows.map((row) => ({
        name: row.name,
        ref_id: row.ref_id,
        payload: parseTaskPayload(row.payload),
    })) as Array<Pick<CommandModel, "name" | "ref_id" | "payload">>, context);

    return rows.map((job): ActivityEventLogItem => {
        const payload = parseTaskPayload(job.payload);
        const downloadState = payload.downloadState && typeof payload.downloadState === "object"
            ? payload.downloadState as Record<string, unknown>
            : null;
        const outcome = typeof downloadState?.outcome === "string" ? downloadState.outcome : null;
        return {
            id: `task:${job.id}`,
            time: toTaskEventTimestamp(job),
            level: getTaskEventLevel(job.status, outcome),
            component: `task.${job.name}`,
            message: getTaskEventMessage(job, context),
            source: "task",
        };
    });
}

function mapHistoryEventRows(rows: readonly HistoryEventFeedItem[]): ActivityEventLogItem[] {
    return rows.map((item): ActivityEventLogItem => ({
        id: `history:${item.id}`,
        time: parseSqliteDate(item.date) ?? 0,
        level: getHistoryEventLevel(item.eventType),
        component: `history.${item.eventType}`,
        message: toHistoryEventMessage(item.eventType, item.sourceTitle),
        source: "history",
    }));
}

export function getActivityEventsPage(options: { limit?: number; offset?: number } = {}): ActivityEventsPage {
    const limit = Math.max(1, Math.min(500, options.limit ?? 100));
    const offset = Math.max(0, options.offset ?? 0);

    const taskTypes = getActivityTypesByCategories(DEFAULT_ACTIVITY_CATEGORIES);
    const taskTotal = taskTypes.length > 0
        ? CommandQueueManager.countJobsByTypesAndStatuses(taskTypes, [...ALL_ACTIVITY_STATUSES])
        : 0;
    const historyTotal = countHistoryEvents();

    const total = taskTotal + historyTotal;
    if (offset >= total) {
        return {
            items: [],
            total,
            limit,
            offset,
            hasMore: false,
        };
    }

    const chunkSize = Math.max(limit, 128);
    const descriptionContext = createDescriptionLookupContext();

    let taskOffset = 0;
    let taskIndex = 0;
    let taskBatch: ActivityEventLogItem[] = [];

    let historyOffset = 0;
    let historyIndex = 0;
    let historyBatch: ActivityEventLogItem[] = [];

    const refillTaskBatch = () => {
        while (taskIndex >= taskBatch.length && taskOffset < taskTotal) {
            const rows = listTaskEventProjectionRows(chunkSize, taskOffset);
            taskOffset += rows.length;
            taskBatch = mapTaskEventRows(rows, descriptionContext);
            taskIndex = 0;
            if (rows.length === 0) {
                taskOffset = taskTotal;
                break;
            }
        }
    };

    const refillHistoryBatch = () => {
        while (historyIndex >= historyBatch.length && historyOffset < historyTotal) {
            const rows = listHistoryEventFeedItems(chunkSize, historyOffset);
            historyOffset += rows.length;
            historyBatch = mapHistoryEventRows(rows);
            historyIndex = 0;
            if (rows.length === 0) {
                historyOffset = historyTotal;
                break;
            }
        }
    };

    const merged: ActivityEventLogItem[] = [];
    let mergedOffset = 0;

    while (merged.length < limit) {
        refillTaskBatch();
        refillHistoryBatch();

        const nextTask = taskIndex < taskBatch.length ? taskBatch[taskIndex] : null;
        const nextHistory = historyIndex < historyBatch.length ? historyBatch[historyIndex] : null;

        if (!nextTask && !nextHistory) {
            break;
        }

        const takeTask = nextTask && (!nextHistory || compareEventItemsDesc(nextTask, nextHistory) <= 0);
        const nextItem = takeTask ? nextTask! : nextHistory!;

        if (takeTask) {
            taskIndex += 1;
        } else {
            historyIndex += 1;
        }

        if (mergedOffset < offset) {
            mergedOffset += 1;
            continue;
        }

        merged.push(nextItem);
    }

    return {
        items: merged,
        total,
        limit,
        offset,
        hasMore: offset + merged.length < total,
    };
}

export function getActivityPage(query: ActivityQuery = {}): ActivityPage {
    const limit = Math.max(1, Math.min(500, query.limit ?? 100));
    const offset = Math.max(0, query.offset ?? 0);
    const statuses = normalizeStatuses(query.statuses);
    const categories = query.categories && query.categories.length > 0
        ? query.categories
        : DEFAULT_ACTIVITY_CATEGORIES;

    const categoryTypes = getActivityTypesByCategories(categories);
    const filteredTypes: CommandName[] = query.types && query.types.length > 0
        ? categoryTypes.filter((type) => query.types?.includes(type))
        : categoryTypes;

    if (statuses.length === 0 || filteredTypes.length === 0) {
        return {
            items: [],
            total: 0,
            limit,
            offset,
            hasMore: false,
        };
    }

    const orderBy = statuses.length === 1 && statuses[0] === "queued"
        ? "execution"
        : statuses.every((status) => status === "queued" || status === "started")
            ? "live_activity"
            : statuses.includes("started")
                ? "started_first_created_desc"
                : "created_desc";
    const total = CommandQueueManager.countJobsByTypesAndStatuses(filteredTypes, statuses);
    const jobs = CommandQueueManager.listJobsByTypesAndStatuses(filteredTypes, statuses, limit, offset, {
        orderBy,
    });
    const pendingQueuePositionById = statuses.includes("queued")
        ? getPendingQueuePositionsForIds(
            filteredTypes,
            jobs.filter((job) => job.status === "queued").map((job) => job.id),
        )
        : new Map<number, number>();
    const descriptionContext = createDescriptionLookupContext();
    preloadDescriptionLookups(jobs, descriptionContext);

    return {
        items: jobs.map((job) => mapJob(job, {
            queuePosition: pendingQueuePositionById.get(job.id),
            descriptionContext,
        })),
        total,
        limit,
        offset,
        hasMore: offset + jobs.length < total,
    };
}

export function getActivitySummary(categories: readonly CommandQueueCategory[] = DEFAULT_ACTIVITY_CATEGORIES): ActivitySummary {
    const types = getActivityTypesByCategories(categories);
    if (types.length === 0) {
        return {
            queued: 0,
            started: 0,
            history: 0,
        };
    }

    return {
        queued: CommandQueueManager.countJobsByTypesAndStatuses(types, ["queued"]),
        started: CommandQueueManager.countJobsByTypesAndStatuses(types, ["started"]),
        history: CommandQueueManager.countJobsByTypesAndStatuses(types, ["completed", "failed", "cancelled"]),
    };
}

export const ACTIVITY_FILTERS = {
    statuses: ALL_ACTIVITY_STATUSES,
    categories: ["downloads", "scans", "other"] as const,
};
