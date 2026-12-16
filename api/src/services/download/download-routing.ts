import fs from "fs";
import path from "path";
import { db } from "../../database.js";
import { Config } from "../config/config.js";
import { streamingProviderManager } from "../providers/index.js";
import { assertPathInsideRoot, assertSafeDownloadResourceId } from "./download-path-safety.js";

export type StreamingSourceId = string;
export type DownloadMediaType = "album" | "track" | "video";

export const LIBRARY_STAGING_DIR_NAME = ".discogenius-staging";

export interface DownloadWorkspaceTargetOptions {
    targetLibraryRoot?: string | null;
    libraryId?: number | null;
    slot?: string | null;
}

const DOWNLOAD_FOLDERS: Record<DownloadMediaType, string> = {
    album: "albums",
    track: "tracks",
    video: "videos",
};

const warnedUnwritableLibraryRoots = new Set<string>();

export function resetStagingFallbackWarningsForTest(): void {
    warnedUnwritableLibraryRoots.clear();
}

export function getDefaultStreamingSource(): StreamingSourceId {
    try {
        return streamingProviderManager.getDefaultStreamingProvider().id;
    } catch {
        return "tidal";
    }
}

export function resolveTargetLibraryRoot(
    type: DownloadMediaType,
    options?: DownloadWorkspaceTargetOptions,
): string | null {
    const explicit = String(options?.targetLibraryRoot || "").trim();
    if (explicit) {
        return path.resolve(explicit);
    }

    if (options?.libraryId != null) {
        try {
            const row = db.prepare("SELECT root_path FROM Libraries WHERE id = ?")
                .get(options.libraryId) as { root_path?: string | null } | undefined;
            const libraryRoot = String(row?.root_path || "").trim();
            if (libraryRoot) {
                return path.resolve(libraryRoot);
            }
        } catch {
            // Fall through to configured root paths when DB is unavailable.
        }
    }

    if (type === "video") {
        return path.resolve(Config.getVideoPath());
    }
    if (options?.slot === "spatial") {
        return path.resolve(Config.getSpatialPath());
    }
    return path.resolve(Config.getMusicPath());
}

/**
 * Resolve the staging root for a download targeting `targetLibraryRoot`.
 * Stages under `<library>/.discogenius-staging` when the library root is
 * writable and on the same filesystem (`stat().dev`), so final placement is an
 * atomic same-device `rename`. Falls back to `Config.getDownloadPath()` once
 * with a single warning per unwritable library root.
 */
export function resolveDownloadStagingBase(
    targetLibraryRoot: string | null | undefined,
    fsOps: Pick<typeof fs, "statSync" | "mkdirSync" | "accessSync"> = fs,
): string {
    const fallbackRoot = path.resolve(Config.getDownloadPath());
    const trimmedTarget = String(targetLibraryRoot || "").trim();
    if (!trimmedTarget) {
        return fallbackRoot;
    }

    const libraryRoot = path.resolve(trimmedTarget);
    const stagingRoot = path.join(libraryRoot, LIBRARY_STAGING_DIR_NAME);
    try {
        fsOps.mkdirSync(stagingRoot, { recursive: true });
        fsOps.accessSync(stagingRoot, fs.constants.W_OK);
        const libraryStat = fsOps.statSync(libraryRoot);
        const stagingStat = fsOps.statSync(stagingRoot);
        if (libraryStat.dev !== stagingStat.dev) {
            throw new Error(`staging dev ${stagingStat.dev} differs from library dev ${libraryStat.dev}`);
        }
        return stagingRoot;
    } catch (error) {
        if (!warnedUnwritableLibraryRoots.has(libraryRoot)) {
            warnedUnwritableLibraryRoots.add(libraryRoot);
            const reason = error instanceof Error ? error.message : String(error);
            console.warn(
                `[DownloadStaging] Library root ${libraryRoot} is not writable for same-filesystem staging (${reason}); `
                + `falling back to ${fallbackRoot}`,
            );
        }
        return fallbackRoot;
    }
}

export function listAllowedStagingRoots(): string[] {
    const roots = new Set<string>();
    roots.add(path.resolve(Config.getDownloadPath()));

    const libraryRoots = new Set<string>([
        Config.getMusicPath(),
        Config.getSpatialPath(),
        Config.getVideoPath(),
    ]);
    try {
        const rows = db.prepare("SELECT root_path FROM Libraries WHERE root_path IS NOT NULL")
            .all() as Array<{ root_path?: string | null }>;
        for (const row of rows) {
            const rootPath = String(row.root_path || "").trim();
            if (rootPath) libraryRoots.add(rootPath);
        }
    } catch {
        // Ignore when called in unit tests without an initialized DB.
    }

    for (const rootPath of libraryRoots) {
        const trimmed = String(rootPath || "").trim();
        if (!trimmed) continue;
        roots.add(path.join(path.resolve(trimmed), LIBRARY_STAGING_DIR_NAME));
    }

    return [...roots];
}

export function getDownloadWorkspacePath(
    type: DownloadMediaType,
    sourceId: string,
    streamingSource?: StreamingSourceId,
    options?: DownloadWorkspaceTargetOptions,
): string {
    const safeSourceId = assertSafeDownloadResourceId(sourceId);
    const downloadRoot = options
        ? resolveDownloadStagingBase(resolveTargetLibraryRoot(type, options))
        : path.resolve(Config.getDownloadPath());
    // New jobs namespace staging by provider so equal catalog IDs cannot share
    // or delete each other's resumable workspace. Keeping the provider optional
    // preserves the legacy path for persisted jobs created before this change.
    if (streamingSource) {
        streamingProviderManager.getStreamingProvider(streamingSource);
        return assertPathInsideRoot(
            downloadRoot,
            path.join(downloadRoot, DOWNLOAD_FOLDERS[type], streamingSource, safeSourceId),
        );
    }

    return assertPathInsideRoot(
        downloadRoot,
        path.join(downloadRoot, DOWNLOAD_FOLDERS[type], safeSourceId),
    );
}

/** Validate a persisted/import payload path before reading or cleaning it. */
export function validateDownloadWorkspacePath(candidate: string): string {
    let lastError: unknown = null;
    for (const allowedRoot of listAllowedStagingRoots()) {
        try {
            return assertPathInsideRoot(allowedRoot, candidate);
        } catch (error) {
            lastError = error;
        }
    }
    throw lastError instanceof Error
        ? lastError
        : new Error("Download workspace must stay inside the configured download root.");
}

export function buildStreamingMediaUrl(
    type: DownloadMediaType,
    sourceId: string,
    streamingSource: StreamingSourceId = getDefaultStreamingSource(),
): string {
    const provider = streamingProviderManager.getStreamingProvider(streamingSource);
    if (provider.getMediaUrl) {
        return provider.getMediaUrl(type, sourceId);
    }

    throw new Error(`Streaming provider ${streamingSource} cannot build media URLs`);
}

export function parseStreamingUrl(url: string): {
    streamingSource: StreamingSourceId;
    type: DownloadMediaType;
    sourceId: string;
} | null {
    const providers = streamingProviderManager.getAllStreamingProviders();
    for (const provider of providers) {
        if (provider.parseMediaUrl) {
            const parsed = provider.parseMediaUrl(url);
            if (parsed) {
                return {
                    streamingSource: provider.id,
                    type: parsed.type as DownloadMediaType,
                    sourceId: parsed.providerId,
                };
            }
        }
    }

    return null;
}
