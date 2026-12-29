import {
    ArrowSync24Regular,
    ArrowDownload24Regular,
    ArrowSortDownLines24Regular,
    ArrowUp24Regular,
    Broom24Regular,
    FolderSearch24Regular,
    MusicNote224Regular,
    Settings24Regular,
} from "@fluentui/react-icons";
import { tokens } from "@fluentui/react-components";
import { createElement } from "react";

type JobLike = {
    type?: string;
    status?: string;
    endTime?: number | string | null;
    description?: string;
    payload?: unknown;
    error?: string;
};

function getJobPayload(job: JobLike): Record<string, any> | null {
    if (!job?.payload) return null;
    if (typeof job.payload === "string") {
        try {
            return JSON.parse(job.payload);
        } catch {
            return null;
        }
    }
    return typeof job.payload === "object" ? job.payload as Record<string, any> : null;
}

function isActiveJob(job: JobLike): boolean {
    return job?.status === "started";
}

function normalizeDescription(description: string): string {
    return description
        .replace(/^Download(Album|Track|Video):\s*/i, "")
        .replace(/^ImportDownload:\s*/i, "")
        .replace(/^(Downloading|Upgrading|Importing|Processing|Refreshing|Scanning|Curating|Cleaning Up)\s+(?!the\b|library\b)/i, "")
        .replace(/^(Monitoring|Library refresh|Library scan|Metadata refresh|Curation):\s*/i, "")
        .replace(/^album:\s*/i, "Album: ")
        .replace(/^track:\s*/i, "Track: ")
        .replace(/^video:\s*/i, "Video: ")
        .replace(/^artist:\s*/i, "Artist: ")
        .trim();
}

function splitWorkflowDescription(description: string) {
    const trimmed = description.trim();
    if (!trimmed) {
        return { subject: "", detail: "" };
    }

    const [subject, ...rest] = trimmed.split(/\s+-\s+/);
    return {
        subject: subject.trim(),
        detail: rest.join(" - ").trim(),
    };
}



function stripLabel(label: string, value: string): string {
    const trimmed = value.trim();
    if (!trimmed) return "";
    return trimmed.replace(new RegExp(`^${label}:\\s*`, "i"), "").trim();
}

function summarizeQueuedDownloads(description: string): string {
    const trimmed = description.trim();
    const match = trimmed.match(/^Queued\s+(\d+)\s+download\(s\)\s*(\(.+\))$/i);
    if (!match) {
        return trimmed;
    }

    return `${match[1]} total ${match[2]}`;
}

function joinSubject(title: string, artist?: string, album?: string): string {
    const parts = [title];
    if (album) parts.push(`on ${album}`);
    if (artist) parts.push(`by ${artist}`);
    return parts.filter(Boolean).join(" ");
}

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
    return `${count} ${count === 1 ? singular : plural}`;
}

export function formatJobDescription(job: JobLike): string {
    if (!job) return "";

    const type = job.type || "";
    const payload = getJobPayload(job);
    const resolved = payload?.resolved || null;
    const title = resolved?.title || payload?.title || "";
    const artist = resolved?.artist || payload?.artist || payload?.artistName || "";
    const album = payload?.albumTitle || payload?.album || resolved?.albumTitle || "";
    const desc = normalizeDescription(job.description || "");

    switch (type) {
        case "DownloadAlbum":
            return title ? joinSubject(title, artist) : stripLabel("Album", desc);
        case "DownloadTrack":
            return title ? joinSubject(title, artist, album) : stripLabel("Track", desc);
        case "DownloadVideo":
            return title ? joinSubject(title, artist) : stripLabel("Video", desc);
        case "ImportDownload": {
            const importedType = payload?.type;
            if (importedType === "album") return joinSubject(title, artist) || stripLabel("Album", desc);
            if (importedType === "track") return joinSubject(title, artist, album) || stripLabel("Track", desc);
            if (importedType === "video") return joinSubject(title, artist) || stripLabel("Video", desc);
            if (payload?.files?.length) return `Imported ${pluralize(payload.files.length, "file")}`;
            return desc || "Imported files from a completed download";
        }
        case "RefreshArtist":
        case "CurateArtist":
        case "RescanFolders": {
            if (type === "RescanFolders" && payload?.addNewArtists) {
                if (isActiveJob(job) && desc) {
                    const workflowDescription = splitWorkflowDescription(desc);
                    const detail = workflowDescription.detail;
                    if (detail) {
                        return `All root folders · ${detail}`;
                    }
                    return desc;
                }
                return "All root folders";
            }
            const workflowDescription = splitWorkflowDescription(desc);
            const subject = artist || workflowDescription.subject;
            const detail = workflowDescription.detail;
            if (subject && detail) {
                return `${subject} · ${detail}`;
            }
            if (subject) {
                return subject;
            }
            return detail || "Reconcile library folders and sidecars on disk";
        }
        case "RefreshMetadata":
        case "ApplyCuration":
        case "DownloadMissing":
        case "CheckUpgrades": {
            const workflowDescription = splitWorkflowDescription(desc);
            const subject = workflowDescription.subject;
            const detail = workflowDescription.detail;
            if (subject && detail) {
                return `${subject} · ${detail}`;
            }
            if (subject) {
                return type === "DownloadMissing" ? summarizeQueuedDownloads(subject) : subject;
            }

            if (type === "RefreshMetadata") return desc || "MusicBrainz metadata and what the services have";
            if (type === "ApplyCuration") return desc || "Release monitoring and inclusion rules";
            if (type === "DownloadMissing") return summarizeQueuedDownloads(desc) || "Monitored library items";
            return desc || "Check services for higher-quality downloads";
        }
        case "Housekeeping":
            return "Library maintenance and cleanup";
        case "ConfigPrune":
            if (payload?.cleanupArtworkCache === true) return desc || "Cleaning artwork cache";
            return desc || (payload?.refreshArtworkPreference === true
                ? "Updating library artwork and embedded covers"
                : "Reconciling library metadata files");
        case "MoveArtist":
            return desc || "Moving tracked artist files";
        case "RenameArtist":
        case "RenameFiles":
            return (job.status !== "queued" && desc) || "Rename and organize files to match your naming scheme";
        case "RetagArtist":
        case "RetagFiles":
            return (job.status !== "queued" && desc) || "Write embedded metadata tags to media files";
        default:
            return desc;
    }
}

export function formatRelativeTime(value?: number | string | null): string {
    if (!value) return "—";
    const trimmedValue = typeof value === "string" ? value.trim() : "";
    const normalizedValue = trimmedValue && /^\d+$/.test(trimmedValue)
        ? Number(trimmedValue)
        : trimmedValue && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(trimmedValue)
            ? trimmedValue.replace(" ", "T") + "Z"
            : value;
    const date = new Date(normalizedValue);
    if (Number.isNaN(date.getTime())) return "—";
    const now = Date.now();
    let diffMs = now - date.getTime();
    if (diffMs < 0) diffMs = 0;
    const diffMin = Math.floor(diffMs / 60000);
    if (diffMin < 1) return "Just now";
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHrs = Math.floor(diffMin / 60);
    if (diffHrs < 24) return `${diffHrs}h ago`;
    const diffDays = Math.floor(diffHrs / 24);
    if (diffDays < 7) return `${diffDays}d ago`;
    return date.toLocaleDateString();
}

export function matchesActivityFilter(job: any, filter: string): boolean {
    if (filter === 'all') return true;

    const type = job?.type || '';

    switch (filter) {
        case 'downloads':
            return [
                'DownloadAlbum',
                'DownloadTrack',
                'DownloadVideo',
                'DownloadMissing',
                'DownloadPlaylist',
                'CheckUpgrades',
            ].includes(type);
        case 'imports':
            return type === 'ImportDownload';
        case 'metadata':
            return [
                'RefreshArtist',
                'RefreshMetadata',
                'RescanFolders',
                'MoveArtist',
                'RenameArtist',
                'RenameFiles',
                'RetagArtist',
                'RetagFiles',
                'ConvertLossless',
                'BackfillReplayGain',
                'CheckFlacCompression',
                'EnrichImportedFiles',
                'ReconcileLyrics',
                'ReconcileMediaServers',
                'SyncMediaServerPlaylists',
            ].includes(type);
        case 'curation':
            return [
                'ApplyCuration',
                'CurateArtist',
            ].includes(type);
        default:
            return type.includes(filter);
    }
}

const iconStyle = { width: 24, height: 24, color: tokens.colorNeutralForeground3 };

export function getActivityTypeIcon(job: any) {
    const type = job?.type || '';
    const payload = getJobPayload(job);

    if (type.startsWith('Download')) {
        if (payload?.reason === 'upgrade') {
            return createElement(ArrowUp24Regular, { style: { ...iconStyle, color: tokens.colorPaletteBlueForeground2 } });
        }
        return createElement(ArrowDownload24Regular, { style: iconStyle });
    }
    if (type === 'RefreshArtist') {
        return createElement(FolderSearch24Regular, { style: iconStyle });
    }
    if (type === 'RescanFolders') {
        return payload?.addNewArtists
            ? createElement(FolderSearch24Regular, { style: iconStyle })
            : createElement(MusicNote224Regular, { style: iconStyle });
    }
    if (type === 'Housekeeping') {
        return createElement(Broom24Regular, { style: iconStyle });
    }
    if (type === 'ConfigPrune') {
        return createElement(Settings24Regular, { style: iconStyle });
    }
    if (type === 'ApplyCuration' || type === 'CurateArtist') {
        return createElement(ArrowSortDownLines24Regular, { style: iconStyle });
    }
    return createElement(ArrowSync24Regular, { style: iconStyle });
}

export interface ProgressStatusInput {
    progress?: number | null;
    current?: number | null;
    total?: number | null;
    unit?: string;
}

export interface ProgressStatusView {
    /** Defined 0..1 when progress or total is known; undefined renders an indeterminate bar. */
    barValue: number | undefined;
    /** Human-readable percentage and/or count text, null when nothing measurable is known yet. */
    label: string | null;
}

/**
 * Shared Activity/Tasks/Queue progress contract:
 * show rounded percentages only when backed by known progress or total,
 * durable completed/total counts when available, and indeterminate bars otherwise.
 */
export function formatProgressStatus({
    progress,
    current,
    total,
    unit = "files",
}: ProgressStatusInput): ProgressStatusView {
    const hasTotal = typeof total === "number" && Number.isFinite(total) && total > 0;
    const clampedCurrent = hasTotal && typeof current === "number" && Number.isFinite(current)
        ? Math.max(0, Math.min(current, total))
        : null;
    const rawPercent = typeof progress === "number" && Number.isFinite(progress)
        ? progress
        : hasTotal && clampedCurrent !== null
            ? (clampedCurrent / total) * 100
            : null;
    const showPercent = rawPercent !== null && (hasTotal || rawPercent > 0);
    const roundedPercent = showPercent ? Math.max(0, Math.min(100, Math.round(rawPercent))) : null;
    const countPart = hasTotal ? `${clampedCurrent ?? "…"}/${total} ${unit}` : null;
    const parts = [roundedPercent !== null ? `${roundedPercent}%` : null, countPart].filter(Boolean);
    return {
        barValue: showPercent ? Math.max(0, Math.min(1, rawPercent / 100)) : undefined,
        label: parts.length > 0 ? parts.join(" · ") : null,
    };
}
