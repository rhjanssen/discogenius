import { ARTIST_ALBUM_MBIDS_SQL } from "./artist-album-scope-sql.js";
import { CommandNames } from "../commands/command-names.js";
import { CommandQueueManager } from "../commands/command-queue-manager.js";
import { CommandPriority, CommandTrigger } from "../commands/command-trigger.js";
import { emitLibraryUpdated } from "../commands/app-events.js";
import { db, withSqliteWriteGate } from "../../database.js";
import { invalidateReleaseGroupDownloadStatus, updateArtistDownloadStatus } from "../download/download-state.js";
import {
    addArtistToLibraries,
    isArtistLibraryMonitored,
    listDefaultArtistMonitoringLibraries,
    loadArtistMetadataIdentity,
    removeArtistFromLibraries,
    resolveEnabledArtistLibraryIds,
    resolveArtistMetadataId,
    setArtistLibraryPolicy,
    type ArtistPolicy,
    type ArtistLibraryMembership,
} from "./managed-artists.js";
import { unmonitorAlbumInLibraries } from "./library-album-monitoring.js";
import { RefreshArtistService } from "./refresh-artist-service.js";
import { buildCurateArtistCommand, queueArtistIntake, queueArtistWorkflow } from "./artist-workflow.js";
import { isMusicBrainzMbid } from "../../utils/mbid.js";
import { ArtistStatisticsService } from "./artist-statistics-service.js";
import { VARIOUS_ARTISTS_MBID } from "../metadata/various-artists.js";
import { getCachedCatalogArtist } from "../catalog/catalog-artist-cache.js";

export type ArtistMonitorRow = Record<string, unknown> & {
    id: string;
    artist_metadata_id?: number;
    name?: string | null;
    mbid?: string | null;
    picture?: string | null;
    cover_image_url?: string | null;
    images?: string | null;
    popularity?: number | null;
    overview?: string | null;
    type?: string | null;
    path?: string | null;
    library_origin?: string | null;
    metadata_status?: string | null;
    last_scanned?: string | null;
    added_at?: string | null;
    policy?: ArtistPolicy | null;
    downloaded?: number | null;
    effective_monitor?: number | null;
    artist_types?: string | null;
    memberships: ArtistLibraryMembership[];
};

function identityToMonitorRow(identity: NonNullable<ReturnType<typeof loadArtistMetadataIdentity>>): ArtistMonitorRow {
    return {
        id: String(identity.mbid),
        artist_metadata_id: identity.id,
        name: identity.name,
        mbid: identity.mbid,
        picture: identity.picture,
        cover_image_url: identity.cover_image_url,
        images: identity.images,
        popularity: identity.popularity,
        overview: identity.overview,
        type: identity.type,
        path: identity.path,
        library_origin: identity.library_origin,
        metadata_status: identity.metadata_status,
        last_scanned: identity.last_scanned,
        added_at: identity.added_at,
        policy: identity.policy,
        effective_monitor: identity.in_library,
        artist_types: identity.type ? JSON.stringify([identity.type]) : null,
        memberships: identity.memberships,
    };
}

export function loadArtistWithEffectiveMonitor(artistId: string): ArtistMonitorRow | undefined {
    const identity = loadArtistMetadataIdentity(artistId);
    if (!identity) return undefined;
    return identityToMonitorRow(identity);
}

export function requireArtistName(artistId: string): string {
    const artist = loadArtistWithEffectiveMonitor(artistId);
    const artistName = String(artist?.name || "").trim();

    if (!artistName) {
        throw new Error(`Artist ${artistId} is missing a name`);
    }

    return artistName;
}

function isVariousArtists(artistId: string): boolean {
    return (loadArtistMetadataIdentity(artistId)?.mbid ?? artistId.trim().toLowerCase()) === VARIOUS_ARTISTS_MBID;
}

function refreshArtistProgress(artistMbid: string) {
    const releaseGroupMbids = db.prepare(ARTIST_ALBUM_MBIDS_SQL).pluck().all(artistMbid, 1, artistMbid) as string[];
    for (const mbid of releaseGroupMbids) invalidateReleaseGroupDownloadStatus(mbid);

    updateArtistDownloadStatus(artistMbid);
}

export function applyArtistMonitoringState(artistId: string, monitored: boolean, libraryIds?: number[]) {
    if (monitored && isVariousArtists(artistId)) return 0;
    const scopedLibraryIds = resolveEnabledArtistLibraryIds(libraryIds);
    if (scopedLibraryIds.length === 0) return 0;
    const libraryPlaceholders = scopedLibraryIds.map(() => "?").join(",");
    const applyChanges = db.transaction(() => {
        const metadataId = resolveArtistMetadataId(artistId);
        if (metadataId == null) {
            return 0;
        }
        const identity = loadArtistMetadataIdentity(artistId);
        const artistMbid = identity?.mbid ? String(identity.mbid) : artistId;

        if (monitored) {
            addArtistToLibraries(metadataId, { policy: "all", libraryIds: scopedLibraryIds });
            return 1;
        }

        const affectedAlbums = db.prepare(`
            SELECT DISTINCT
              library_release.library_id AS library_id,
              release.release_group_id AS release_group_id
            FROM LibraryEditions library_release
            JOIN AlbumEditions release ON release.id = library_release.edition_id
            JOIN LibraryEditionScopes scope
              ON scope.library_edition_id = library_release.id
            JOIN LibraryArtists library_artist
              ON library_artist.id = scope.library_artist_id
            WHERE library_artist.artist_metadata_id = ?
              AND library_artist.library_id IN (${libraryPlaceholders})
        `).all(metadataId, ...scopedLibraryIds) as Array<{ library_id: number; release_group_id: number }>;

        db.prepare(`
            DELETE FROM LibraryEditionScopes
            WHERE library_artist_id IN (
              SELECT id FROM LibraryArtists
              WHERE artist_metadata_id = ?
                AND library_id IN (${libraryPlaceholders})
            )
        `).run(metadataId, ...scopedLibraryIds);

        const hasRemainingScope = db.prepare(`
            SELECT 1
            FROM LibraryEditionScopes remaining_scope
            JOIN LibraryEditions remaining_edition
              ON remaining_edition.id = remaining_scope.library_edition_id
            JOIN AlbumEditions remaining_release
              ON remaining_release.id = remaining_edition.edition_id
            WHERE remaining_edition.library_id = ?
              AND remaining_release.release_group_id = ?
            LIMIT 1
        `);
        const automaticallyMonitored = db.prepare(`
            SELECT 1 FROM LibraryAlbums
            WHERE library_id = ?
              AND release_group_id = ?
              AND selection_mode = 'auto'
              AND locked = 0
        `);
        for (const album of affectedAlbums) {
            if (hasRemainingScope.get(album.library_id, album.release_group_id)) continue;
            if (!automaticallyMonitored.get(album.library_id, album.release_group_id)) continue;
            unmonitorAlbumInLibraries(db, album.release_group_id, [album.library_id], { actor: "automation" });
        }

        db.prepare(`
            DELETE FROM LibraryVideos
            WHERE selection_mode = 'auto'
              AND library_id IN (${libraryPlaceholders})
              AND video_recording_id IN (
                SELECT id FROM Recordings WHERE is_video = 1 AND artist_mbid = ?
              )
        `).run(...scopedLibraryIds, artistMbid);

        removeArtistFromLibraries(metadataId, scopedLibraryIds);
        return 1;
    });

    const changes = Number(applyChanges() || 0);
    if (changes > 0) {
        const identity = loadArtistMetadataIdentity(artistId);
        const artistMbid = identity?.mbid ? String(identity.mbid) : artistId;
        refreshArtistProgress(artistMbid);
        ArtistStatisticsService.refresh([artistMbid]);
        emitLibraryUpdated({
            reason: monitored ? "artist-monitored" : "artist-unmonitored",
            artistIds: [artistMbid],
        });
    }

    return changes;
}

export function applyArtistPolicyState(artistId: string, policy: ArtistPolicy, libraryIds?: number[]): number {
    const metadataId = resolveArtistMetadataId(artistId);
    if (metadataId == null) return 0;
    if (!isArtistLibraryMonitored(artistId, libraryIds)) return 0;
    const changes = setArtistLibraryPolicy(metadataId, policy, libraryIds);
    if (changes > 0) {
        const identity = loadArtistMetadataIdentity(artistId);
        emitLibraryUpdated({
            reason: "artist-policy",
            artistIds: [identity?.mbid ? String(identity.mbid) : artistId],
        });
    }
    return changes;
}

export type ArtistLibraryUpdateResult =
    | {
        ok: true;
        artist: ArtistMonitorRow | undefined;
        monitored: boolean;
        policy: ArtistPolicy | null;
        commandId: number;
    }
    | { ok: false; status: 400 | 404 | 409; detail: string };

/**
 * Public artist PATCH semantics: membership (`monitored`) and grab policy are
 * separate. Unmonitor deletes LibraryArtists. Policy `none` pauses on a kept
 * row and never means leave-the-library.
 */
export async function updateArtistLibraryState(options: {
    artistId: string;
    artistName?: string;
    monitored?: boolean;
    policy?: ArtistPolicy;
    priority?: number;
    trigger?: number;
    libraryIds?: number[];
}): Promise<ArtistLibraryUpdateResult> {
    const { artistId, monitored, policy } = options;

    if (monitored === undefined && policy === undefined) {
        const artist = loadArtistWithEffectiveMonitor(artistId);
        return {
            ok: true,
            artist,
            monitored: Boolean(artist?.effective_monitor),
            policy: artist?.policy ?? null,
            commandId: -1,
        };
    }

    if (monitored === false && policy !== undefined) {
        return {
            ok: false,
            status: 400,
            detail: "Cannot set policy while unmonitoring; use policy none to pause without leaving the library",
        };
    }

    let commandId = -1;

    if (monitored !== undefined) {
        const result = await setArtistMonitoredState({
            artistId,
            artistName: options.artistName,
            monitored,
            priority: options.priority,
            trigger: options.trigger,
            libraryIds: options.libraryIds,
        });
        if (!result) {
            return { ok: false, status: 404, detail: "Artist not found" };
        }
        commandId = result.commandId;
    }

    if (policy !== undefined) {
        const chosenAlbumsOnly = isVariousArtists(artistId);
        if (policy !== "none" && chosenAlbumsOnly) {
            return { ok: false, status: 400, detail: "Only chosen albums of 'Various Artists' can be monitored" };
        }
        const identity = loadArtistMetadataIdentity(artistId);
        if (!identity) {
            return { ok: false, status: 404, detail: "Artist not found" };
        }
        if (!isArtistLibraryMonitored(artistId, options.libraryIds)) {
            return {
                ok: false,
                status: 409,
                detail: "Artist is not in the library; monitor before setting policy",
            };
        }
        if (!chosenAlbumsOnly) {
            await withSqliteWriteGate(() => applyArtistPolicyState(artistId, policy, options.libraryIds), "artist:monitoring");
        }
        if (monitored === undefined && policy !== "none" && identity.memberships.some((membership) => membership.policy === "none")) {
            commandId = queueArtistMonitoringIntake({ artistId, priority: options.priority, trigger: options.trigger });
        }
    }

    const artist = loadArtistWithEffectiveMonitor(artistId);
    if (!artist && monitored === undefined) {
        return { ok: false, status: 404, detail: "Artist not found" };
    }

    return {
        ok: true,
        artist,
        monitored: Boolean(artist?.effective_monitor),
        policy: artist?.policy ?? null,
        commandId,
    };
}

export function queueArtistMonitoringIntake(options: {
    artistId: string;
    artistName?: string;
    priority?: number;
    trigger?: number;
}) {
    return queueArtistIntake({
        artistId: options.artistId,
        artistName: String(options.artistName || "").trim() || requireArtistName(options.artistId),
        monitored: true,
        priority: options.priority,
        trigger: options.trigger,
    });
}

/**
 * Choosing an album fetches it now instead of in the next scheduled pass. An
 * artist the user does not follow gets the intake a followed artist gets, and
 * curation keeps to the chosen albums. A followed artist is up to date already:
 * curation picks the edition and queues what is missing.
 */
export function queueChosenAlbumIntake(releaseGroupMbid: string): void {
    const artist = db.prepare(`
        SELECT artist.mbid, artist.name, MAX(library_artist.policy = 'none') AS unfollowed
        FROM Albums album
        JOIN ArtistMetadata artist ON artist.id = album.artist_metadata_id
        JOIN LibraryArtists library_artist ON library_artist.artist_metadata_id = artist.id
        WHERE album.mbid = ?
        GROUP BY artist.id
    `).get(releaseGroupMbid) as { mbid: string; name: string; unfollowed: number } | undefined;
    if (!artist) return;
    if (artist.unfollowed) {
        queueArtistMonitoringIntake({
            artistId: artist.mbid,
            artistName: artist.name,
            priority: CommandPriority.Interactive,
            trigger: CommandTrigger.Manual,
        });
        return;
    }
    CommandQueueManager.push(
        CommandNames.CurateArtist,
        buildCurateArtistCommand({ artistId: artist.mbid, artistName: artist.name, workflow: "monitoring-intake" }),
        artist.mbid,
        CommandPriority.Interactive,
        CommandTrigger.Manual,
    );
}

/**
 * Monitoring writes the artist row, its library memberships and the intake
 * command, nothing else. Catalog sync, artwork and statistics run in the
 * queued RefreshArtist, so the request returns as soon as the row exists.
 */
export async function monitorArtistAndQueueIntake(options: {
    artistId: string;
    artistName?: string;
    priority?: number;
    trigger?: number;
    libraryIds?: number[];
}) {
    const artistId = options.artistId;
    if (isVariousArtists(artistId)) {
        throw new Error("Cannot monitor 'Various Artists'. Please monitor specific compilations instead.");
    }

    const existing = loadArtistWithEffectiveMonitor(artistId);
    let artistName = String(options.artistName || existing?.name || "").trim();
    const insertPendingRow = !existing && isMusicBrainzMbid(artistId);
    if (insertPendingRow) {
        if (!artistName) {
            artistName = String((await getCachedCatalogArtist(artistId)).artistname || "").trim();
        }
    } else if (!existing) {
        // A provider artist id has no canonical row yet; resolving it to a
        // MusicBrainz artist is the only way to create one. Monitoring scope
        // is applied explicitly below, so refresh must not create memberships.
        await RefreshArtistService.refreshArtistMetadata(artistId, { monitorArtist: false });
    }

    const libraryIds = options.libraryIds
        ?? listDefaultArtistMonitoringLibraries().map((library) => library.id);
    // These calls run on the HTTP thread, where a bare write fails at once
    // while any worker holds the writer (a curation pass, for minutes).
    const commandId = await withSqliteWriteGate(() => {
        if (insertPendingRow) {
            if (!artistName) {
                throw new Error(`Artist ${artistId} is missing a name`);
            }
            db.prepare(`
                INSERT INTO ArtistMetadata (mbid, name, sort_name, updated_at)
                VALUES (?, ?, ?, CURRENT_TIMESTAMP)
                ON CONFLICT(mbid) DO NOTHING
            `).run(artistId, artistName, artistName);
        }
        const changes = applyArtistMonitoringState(artistId, true, libraryIds);
        if (changes === 0) {
            throw new Error(`Artist ${artistId} not found`);
        }
        return queueArtistMonitoringIntake({
            artistId,
            artistName,
            priority: options.priority,
            trigger: options.trigger,
        });
    }, "artist:monitoring");

    return {
        artist: loadArtistWithEffectiveMonitor(artistId),
        commandId,
    };
}

export async function setArtistMonitoredState(options: {
    artistId: string;
    artistName?: string;
    monitored: boolean;
    priority?: number;
    trigger?: number;
    libraryIds?: number[];
}): Promise<{ artist: ArtistMonitorRow | undefined; monitored: boolean; commandId: number } | null> {
    if (options.monitored) {
        const result = await monitorArtistAndQueueIntake({
            artistId: options.artistId,
            artistName: options.artistName,
            priority: options.priority,
            trigger: options.trigger,
            libraryIds: options.libraryIds,
        });

        return {
            artist: result.artist,
            monitored: true,
            commandId: result.commandId,
        };
    }

    const changes = await withSqliteWriteGate(() => applyArtistMonitoringState(options.artistId, false, options.libraryIds), "artist:monitoring");
    if (changes === 0) {
        return null;
    }

    const artist = loadArtistWithEffectiveMonitor(options.artistId);
    return {
        artist,
        monitored: Boolean(artist?.effective_monitor),
        commandId: -1,
    };
}

export async function queueArtistRefreshScan(artistId: string, options?: { forceUpdate?: boolean }) {
    let artist = loadArtistWithEffectiveMonitor(artistId);
    if (!artist) {
        await RefreshArtistService.refreshArtistMetadata(artistId);
        artist = loadArtistWithEffectiveMonitor(artistId);
        if (!artist) {
            return null;
        }
    }

    const commandId = await withSqliteWriteGate(() => queueArtistWorkflow({
        artistId,
        artistName: String(artist.name || "").trim(),
        workflow: "refresh-scan",
        forceUpdate: Boolean(options?.forceUpdate),
        trigger: CommandTrigger.Manual,
    }), "artist:queue-refresh-scan");

    return {
        artist,
        commandId,
    };
}
