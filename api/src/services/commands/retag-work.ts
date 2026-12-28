import { createHash } from "node:crypto";
import { db, withSqliteWriteGate } from "../../database.js";
import { SQL_JSON_LIST, jsonList } from "../../utils/sql-id-list.js";
import { getConfigSection } from "../config/config.js";
import { AudioTagService, syncTrackArtistCredits, type RetagApplyResult, type RetagScopeOptions } from "../mediafiles/audio-tag-service.js";
import { PassProgress } from "../mediafiles/file-pass-pool.js";
import { VideoTagService } from "../mediafiles/video-tag-service.js";
import type { CommandModel } from "./command-model.js";
import type { RetagWorkCheckpoint } from "./command-bodies.js";
import {
    CommandFileWorkRepository as Work,
    albumFolderOf,
    planIsComplete,
    type AlbumOutcome,
    type FileWorkPlan,
} from "./command-file-work-repository.js";
import { fileCheckpointResumePrefix } from "./command-file-checkpoint.js";
import type { CommandHandlerContext } from "./handlers/handler-context.js";
import { CommandQueueManager } from "./command-queue-manager.js";
import { withAlbumFolder, withHddIoPermit, type DiskAdmissionMeta } from "./disk-admission.js";

/** The plan is valid only for the tag settings and the strip/retag mode that
 * built it. A restart must reproduce this exact value and then skip selection. */
export function retagPlanRevision(stripOnly = false): string {
    return createHash("sha256").update(JSON.stringify({
        metadata: getConfigSection("metadata"), quality: getConfigSection("quality"), stripOnly,
    })).digest("hex");
}

export type RetagWorkSource =
    | (() => number[])
    | { kind: "ids"; load: () => number[] }
    | { kind: "scope"; options: RetagScopeOptions; includeVideo?: boolean };

type AlbumFile = { ordinal: number; id: number; fileType: string | null; filePath: string | null };
type RetagSession = {
    apply: (ids: number[], options?: { deferPersistence?: boolean }) => Promise<RetagApplyResult>;
    warmAlbumCovers?: (ids: number[]) => Promise<void>;
    flushAlbum?: () => void;
    warnings?: () => string[];
    close: () => void;
};

const emptyResult = (): RetagApplyResult => ({ retagged: 0, skipped: 0, missing: 0, errors: [] });

function normalizeSource(source: RetagWorkSource): Exclude<RetagWorkSource, () => number[]> {
    if (typeof source === "function") return { kind: "ids", load: source };
    return source;
}

function countScopeFiles(options: RetagScopeOptions, includeVideo: boolean): number {
    const where: string[] = [includeVideo ? "lf.file_type IN ('track', 'video')" : "lf.file_type = 'track'"];
    const params: Array<string | number> = [];

    const artistIds = Array.from(new Set([
        ...(Array.isArray(options.artistIds) ? options.artistIds : []),
        ...(options.artistId ? [options.artistId] : []),
    ].map((id) => String(id).trim()).filter(Boolean)));
    if (artistIds.length > 0) {
        where.push(`lf.artist_metadata_id IN (
            SELECT artist.id
            FROM ArtistMetadata artist
            WHERE artist.id IN ${SQL_JSON_LIST}
               OR artist.mbid IN ${SQL_JSON_LIST}
        )`);
        params.push(jsonList(artistIds), jsonList(artistIds));
    }

    const editionTarget = options.releaseMbid
        ? String(options.releaseMbid).trim()
        : (options.editionId != null ? String(options.editionId).trim() : null);

    if (editionTarget) {
        where.push(`(
            lf.album_edition_id = ?
            OR lf.canonical_release_mbid = ?
            OR lf.album_edition_id IN (
                SELECT ed.id FROM AlbumEditions ed WHERE ed.id = ? OR ed.mbid = ?
            )
        )`);
        params.push(editionTarget, editionTarget, editionTarget, editionTarget);
    } else if (options.albumId) {
        const albumTarget = String(options.albumId).trim();
        where.push(`(
            lf.release_group_id = ?
            OR lf.canonical_release_group_mbid = ?
            OR lf.canonical_release_mbid = ?
            OR lf.album_edition_id IN (
                SELECT ed.id FROM AlbumEditions ed
                JOIN Albums alb ON alb.id = ed.release_group_id
                WHERE alb.id = ? OR alb.mbid = ? OR ed.mbid = ?
            )
        )`);
        params.push(albumTarget, albumTarget, albumTarget, albumTarget, albumTarget, albumTarget);
    }

    const row = db.prepare(`SELECT COUNT(*) AS count FROM TrackFiles lf WHERE ${where.join(" AND ")}`)
        .get(...params) as { count?: number } | undefined;
    return Number(row?.count ?? 0);
}

export function formatRetagProgressLine(options: {
    stripOnly: boolean;
    resumed: string;
    done: number;
    total: number;
    retagged: number;
    skipped: number;
    missing: number;
    errorCount: number;
    progressSummary: string;
    albumFolder?: string | null;
}): string {
    const label = options.stripOnly ? "Strip tags" : "Retag";
    const total = Math.max(options.total, options.done);
    const counts = [
        `${options.retagged.toLocaleString("en-US")} retagged`,
        `${options.skipped.toLocaleString("en-US")} unchanged`,
    ];
    if (options.missing > 0) counts.push(`${options.missing.toLocaleString("en-US")} missing`);
    if (options.errorCount > 0) counts.push(`${options.errorCount.toLocaleString("en-US")} failed`);
    const rateMatch = options.progressSummary.match(/, (\d+) files\/hour, (ETA .+)$/);
    const throughput = rateMatch
        ? `, ${Number(rateMatch[1]).toLocaleString("en-US")} files/hour, ${rateMatch[2]}`
        : "";
    const albumName = options.albumFolder
        ? options.albumFolder.replaceAll("\\", "/").split("/").filter(Boolean).pop() ?? options.albumFolder
        : "";
    const albumSuffix = albumName ? ` — ${albumName}` : "";
    return `${label}: ${options.resumed}${options.done.toLocaleString("en-US")}/${total.toLocaleString("en-US")} files (${counts.join(", ")})${throughput}${albumSuffix}`;
}

/**
 * One album at a time. The first album is inserted and started before the
 * rest of the scope exists in the plan. A complete plan (including one written
 * by the previous process) is not reselected.
 *
 * An unchanged album costs one indexed read and one write: settle the skips,
 * advance the cursor, and append the next album. No file is opened. An album
 * that needs tag writes adds one claim write before the first open, then one
 * settle write after the bytes. Each file takes the album-folder lock and one
 * HDD I/O permit, and drops both before the next file so a waiting import of
 * this album can enter. The permit is never held across the settle write.
 */
export async function runRetagWorkUnit(
    job: CommandModel,
    ctx: CommandHandlerContext,
    source: RetagWorkSource,
    stripOnly = false,
): Promise<RetagApplyResult & { identityChanged?: number[]; identityChangedCount?: number }> {
    if (!job.worker_id) throw new Error("Retag work requires an execution owner");
    const owner = job.worker_id;
    const revision = retagPlanRevision(stripOnly);
    const existing = Work.get(job.id);
    if (existing && existing.config_revision !== revision) {
        throw new Error("Tag settings changed during this retag plan. Start a new retag with the current settings.");
    }
    const normalized = normalizeSource(source);
    let idCache: number[] | null = null;
    const explicitIds = (): number[] => {
        if (idCache) return idCache;
        if (normalized.kind !== "ids") return [];
        idCache = [...new Set(normalized.load())];
        if (idCache.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new Error("Invalid retag file identity");
        return idCache;
    };
    let plan = existing;
    if (plan && planIsComplete(plan) && plan.cursor === plan.total && plan.error_count > 0) {
        plan = await withSqliteWriteGate(() => Work.retryFailed(job.id, owner), "retag:failed-files");
    }
    const session = stripOnly ? null : AudioTagService.createRetagSession();
    const resumed = fileCheckpointResumePrefix(job.payload);
    const prior = (job.payload as { retagWork?: RetagWorkCheckpoint }).retagWork;
    const identityChanged = [...(prior?.identityChanged ?? [])];
    let identityChangedCount = prior?.identityChangedCount ?? identityChanged.length;
    const noteIdentityChange = (fileId: number) => {
        identityChangedCount++;
        if (identityChanged.length < 500 && !identityChanged.includes(fileId)) identityChanged.push(fileId);
        console.warn(`[Retag] File #${fileId} changed catalogue identity during command ${job.id}; re-planned that file only`);
    };
    const meta: DiskAdmissionMeta = { role: "retag", commandId: job.id, reason: "retag album files" };
    let scopeCursorGeneration: number | null = plan ? null : 1;
    let scopeAfterPath: string | undefined = plan ? undefined : "";
    const commitScopeCursor = (generation: number, lastFilePath?: string): void => {
        if (normalized.kind !== "scope" || lastFilePath === undefined) return;
        scopeCursorGeneration = generation;
        scopeAfterPath = lastFilePath;
    };
    const selectAlbum = (generation: number): { folder: string; ids: number[]; lastFilePath?: string } | null => {
        if (plan && planIsComplete(plan) && plan.generation === generation && plan.cursor >= plan.total) return null;
        if (normalized.kind === "scope") {
            const afterPath = scopeCursorGeneration === generation ? scopeAfterPath : undefined;
            return AudioTagService.nextScopeAlbum(job.id, generation, normalized.options, normalized.includeVideo === true, afterPath);
        }
        return nextExplicitAlbum(job.id, generation, explicitIds());
    };
    try {
        if (!plan) {
            const first = selectAlbum(1);
            const prepared = first ? Work.prepare(first.ids) : null;
            await withSqliteWriteGate(() => {
                Work.openPlan(job.id, owner, revision, stripOnly ? "strip" : "retag");
                if (prepared?.length) Work.appendAlbum(job.id, owner, prepared);
                else Work.markPlanComplete(job.id, owner);
            }, "retag:plan");
            commitScopeCursor(1, first?.lastFilePath);
            plan = Work.get(job.id);
            if (!plan) throw new Error("Retag plan was not stored");
        }
        const scopeTotal = planIsComplete(plan)
            ? plan.total
            : normalized.kind === "scope"
                ? countScopeFiles(normalized.options, normalized.includeVideo === true)
                : explicitIds().length;
        const sessionStartCursor = plan.cursor;
        let totalFiles = Math.max(scopeTotal, plan.total, plan.cursor);
        const sessionProgress = new PassProgress(Math.max(0, totalFiles - sessionStartCursor), "files");
        let lastPercent = Math.min(99, Math.max(1, Math.round(job.progress || 0)));
        const emitProgress = (currentPlan: FileWorkPlan, albumFolder?: string | null) => {
            totalFiles = Math.max(totalFiles, currentPlan.total, currentPlan.cursor);
            sessionProgress.done = Math.max(0, currentPlan.cursor - sessionStartCursor);
            const overallPercent = totalFiles > 0
                ? Math.min(99, Math.max(1, Math.round((currentPlan.cursor / totalFiles) * 100)))
                : 1;
            lastPercent = Math.max(lastPercent, overallPercent);
            ctx.updateCommandDescription(job, {
                progress: lastPercent,
                description: formatRetagProgressLine({
                    stripOnly,
                    resumed,
                    done: currentPlan.cursor,
                    total: totalFiles,
                    retagged: currentPlan.retagged,
                    skipped: currentPlan.skipped,
                    missing: currentPlan.missing,
                    errorCount: currentPlan.error_count,
                    progressSummary: sessionProgress.summary(),
                    albumFolder,
                }),
            });
        };
        if (plan.cursor < totalFiles || !planIsComplete(plan)) {
            emitProgress(plan);
        }
        while (plan.cursor < plan.total || !planIsComplete(plan)) {
            if (CommandQueueManager.stopRequested(job.id)) throw new Error("Retag cancellation requested");
            if (!Work.executionOwned(job.id, owner)) throw new Error("Retag execution ownership changed");
            if (plan.cursor >= plan.total) {
                const upcoming = selectAlbum(plan.generation);
                if (!upcoming) {
                    await withSqliteWriteGate(() => Work.markPlanComplete(job.id, owner), "retag:plan-complete");
                    plan = Work.get(job.id)!;
                    break;
                }
                const prepared = Work.prepare(upcoming.ids);
                await withSqliteWriteGate(() => Work.appendAlbum(job.id, owner, prepared), "retag:append");
                commitScopeCursor(plan.generation, upcoming.lastFilePath);
                plan = Work.get(job.id)!;
                continue;
            }
            await ctx.yieldToEventLoop();
            if (!Work.executionOwned(job.id, owner)) throw new Error("Retag execution ownership changed");
            const album = Work.albumFromCursor(job.id);
            if (!album || album.files.length === 0) throw new Error("Retag work cursor does not identify a pending file");
            const pendingScope: { cursor: { generation: number; lastFilePath: string } | null } = { cursor: null };
            plan = await runAlbum(job, ctx, owner, stripOnly, session, meta, album, noteIdentityChange, () => {
                pendingScope.cursor = null;
                const current = Work.get(job.id);
                if (!current || planIsComplete(current)) return null;
                const upcoming: { folder: string; ids: number[]; lastFilePath?: string } | null = normalized.kind === "scope"
                    ? AudioTagService.nextScopeAlbum(
                        job.id,
                        current.generation,
                        normalized.options,
                        normalized.includeVideo === true,
                        scopeCursorGeneration === current.generation ? scopeAfterPath : undefined,
                    )
                    : nextExplicitAlbum(job.id, current.generation, explicitIds());
                if (upcoming?.lastFilePath !== undefined) {
                    pendingScope.cursor = { generation: current.generation, lastFilePath: upcoming.lastFilePath };
                }
                return upcoming ? Work.prepare(upcoming.ids) : null;
            });
            if (pendingScope.cursor) {
                commitScopeCursor(pendingScope.cursor.generation, pendingScope.cursor.lastFilePath);
            }
            emitProgress(plan, album.folder);
            await ctx.yieldToEventLoop();
        }
    } finally {
        session?.close();
    }
    plan = Work.get(job.id) ?? plan;
    if (!plan) return { ...emptyResult(), identityChanged, identityChangedCount };
    return {
        retagged: plan.retagged, skipped: plan.skipped, missing: plan.missing, errors: Work.errors(job.id),
        warnings: session?.warnings?.() ?? [],
        identityChanged, identityChangedCount,
    };
}

async function runAlbum(
    job: CommandModel,
    ctx: CommandHandlerContext,
    owner: string,
    stripOnly: boolean,
    session: RetagSession | null,
    meta: DiskAdmissionMeta,
    album: { folder: string; files: AlbumFile[] },
    noteIdentityChange: (fileId: number) => void,
    nextFiles: () => ReturnType<typeof Work.prepare> | null,
): Promise<FileWorkPlan> {
    const forceOpen = new Set<number>();
    try {
        // Published MusicBrainz track credits decide ARTIST/ARTISTS; refresh them
        // for this album before the unchanged check compares fingerprints. No
        // folder lock or HDD permit is held here.
        if (!stripOnly) await syncTrackArtistCredits(album.files.filter(file => file.fileType === "track").map(file => file.id));
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const unchanged = stripOnly
                ? new Map<number, string>()
                : AudioTagService.unchangedManagedFiles(album.files.map(file => file.id));
            for (const id of forceOpen) unchanged.delete(id);
            const needsIo = (file: AlbumFile) => file.fileType === "video" || file.fileType === null || !unchanged.has(file.id);
            const ioFiles = album.files.filter(needsIo);
            const upcoming = nextFiles();
            if (ioFiles.length === 0) {
                const outcomes: AlbumOutcome[] = album.files.map(file => ({
                    ordinal: file.ordinal,
                    id: file.id,
                    expectFingerprint: unchanged.get(file.id),
                    result: { ...emptyResult(), skipped: 1 },
                }));
                try {
                    return await withAlbumFolder(album.folder, meta, () => withSqliteWriteGate(
                        () => Work.finishAlbum(job.id, owner, outcomes, upcoming),
                        "retag:album-skip",
                    ));
                } catch (error) {
                    if (!recoverableAlbum(error) || attempt === 1) throw error;
                    for (const file of album.files) forceOpen.add(file.id);
                    continue;
                }
            }
            const drifted = await withSqliteWriteGate(
                () => Work.claimAlbum(job.id, owner, ioFiles.map(file => file.ordinal)),
                "retag:album-claim",
            );
            for (const fileId of drifted) noteIdentityChange(fileId);
            if (!Work.executionOwned(job.id, owner)) throw new Error("Retag execution ownership changed");
            const trackIds = ioFiles.filter(file => file.fileType === "track").map(file => file.id);
            if (session?.warmAlbumCovers && trackIds.length > 0) await session.warmAlbumCovers(trackIds);
            const outcomes: AlbumOutcome[] = [];
            for (const file of album.files) {
                if (!needsIo(file)) {
                    outcomes.push({
                        ordinal: file.ordinal,
                        id: file.id,
                        expectFingerprint: unchanged.get(file.id),
                        result: { ...emptyResult(), skipped: 1 },
                    });
                    continue;
                }
                await ctx.yieldToEventLoop();
                if (!Work.executionOwned(job.id, owner)) throw new Error("Retag execution ownership changed");
                const applied = await withAlbumFolder(album.folder, meta, () => withHddIoPermit(meta, () => applyOne(file, stripOnly, session)));
                outcomes.push({
                    ordinal: file.ordinal,
                    id: file.id,
                    result: countsFor(file.id, applied),
                    fact: applied.fileFacts?.[0],
                });
            }
            try {
                return await withAlbumFolder(album.folder, meta, () => withSqliteWriteGate(
                    () => Work.finishAlbum(job.id, owner, outcomes, upcoming),
                    "retag:album-settled",
                ));
            } catch (error) {
                if (!recoverableAlbum(error) || attempt === 1) throw error;
                for (const file of album.files) forceOpen.add(file.id);
            }
        }
        throw new Error("Retag album did not settle");
    } finally {
        session?.flushAlbum?.();
    }
}

function recoverableAlbum(error: unknown): boolean {
    return error instanceof Error && (/fingerprint changed/.test(error.message) || /changed catalogue identity/.test(error.message));
}

function countsFor(id: number, result: RetagApplyResult): RetagApplyResult {
    const errors = result.errors.filter(error => error.id === id);
    if (result.retagged > 0) return { retagged: 1, skipped: 0, missing: 0, errors };
    if (result.missing > 0) return { ...emptyResult(), missing: 1 };
    if (errors.length > 0) return { ...emptyResult(), errors };
    if (result.skipped > 0) return { ...emptyResult(), skipped: 1 };
    return { ...emptyResult(), skipped: 1 };
}

async function applyOne(
    file: AlbumFile,
    stripOnly: boolean,
    session: RetagSession | null,
): Promise<RetagApplyResult> {
    if (file.fileType === null) return { ...emptyResult(), missing: 1 };
    if (stripOnly) return AudioTagService.stripTags([file.id], { deferPersistence: true });
    if (file.fileType === "video") return VideoTagService.apply([file.id], { deferPersistence: true });
    if (!session) return { ...emptyResult(), errors: [{ id: file.id, error: "Retag session is closed" }] };
    return session.apply([file.id], { deferPersistence: true });
}

function nextExplicitAlbum(commandId: number, generation: number, ids: number[]): { folder: string; ids: number[] } | null {
    const planned = new Set((db.prepare(`SELECT track_file_id FROM CommandFileWork
        WHERE command_id = ? AND generation = ?`).all(commandId, generation) as Array<{ track_file_id: number }>)
        .map(row => row.track_file_id));
    const remaining = ids.filter(id => !planned.has(id));
    if (remaining.length === 0) return null;
    const rows = db.prepare(`SELECT id, file_path FROM TrackFiles WHERE id IN (SELECT value FROM json_each(?))`)
        .all(JSON.stringify(remaining)) as Array<{ id: number; file_path: string }>;
    const pathOf = new Map(rows.map(row => [row.id, row.file_path]));
    const folder = albumFolderOf(pathOf.get(remaining[0]) ?? "");
    const album: number[] = [];
    for (const id of remaining) {
        if (albumFolderOf(pathOf.get(id) ?? "") !== folder) break;
        album.push(id);
    }
    return { folder, ids: album };
}
