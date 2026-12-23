import { db, withSqliteWriteGate } from "../../database.js";
import { emitLibraryUpdated } from "../commands/app-events.js";
import { invalidateReleaseGroupDownloadStatus } from "../download/download-state.js";
import { queueAcquisitionPlan } from "./acquisition-plan-executor.js";
import { LibraryFilesService } from "../mediafiles/library-files.js";
import {
    monitorAlbumInLibraries,
    resolveScopedLibraryIds,
    removeArtistWithoutChosenAlbum,
    setAlbumLockInLibraries,
    unmonitorAlbumInLibraries,
    type AlbumLibraryScope,
} from "./library-album-monitoring.js";
import { ArtistStatisticsService } from "./artist-statistics-service.js";
import { clearUserExclusions, followersOfAlbum } from "./library-user-decisions.js";
import { queueArtistWorkflow } from "./artist-workflow.js";
import { CommandPriority, CommandTrigger } from "../commands/command-trigger.js";
import { queueChosenAlbumIntake, unfollowedArtistOfAlbum } from "./artist-monitoring.js";
import { isMusicBrainzMbid } from "../../utils/mbid.js";
import { ensureAlbumInCatalog } from "../metadata/album-hydration.js";

export class AlbumCommandService {
    private static releaseGroupExists(releaseGroupMbid: string): { id: number; mbid: string } | null {
        return db.prepare("SELECT id, mbid FROM Albums WHERE mbid = ?")
            .get(releaseGroupMbid) as { id: number; mbid: string } | null;
    }

    static setReleaseGroupMonitored(
        releaseGroupMbid: string,
        monitored: boolean,
        scope: AlbumLibraryScope,
    ): boolean {
        const releaseGroup = this.releaseGroupExists(releaseGroupMbid);
        if (!releaseGroup) {
            return false;
        }

        const libraryIds = resolveScopedLibraryIds(db, scope);
        db.transaction(() => {
            if (monitored) {
                monitorAlbumInLibraries(db, releaseGroup.id, libraryIds, {
                    reason: "user",
                    actor: "user",
                });
            } else {
                unmonitorAlbumInLibraries(db, releaseGroup.id, libraryIds, { actor: "user" });
            }
        })();

        if (monitored) {
            queueChosenAlbumIntake(releaseGroupMbid);
        } else {
            LibraryFilesService.pruneUnmonitoredForReleaseGroup(releaseGroupMbid, { immediate: true });
            removeArtistWithoutChosenAlbum(db, libraryIds, releaseGroup.id);
        }

        ArtistStatisticsService.refreshForReleaseGroupMbids([releaseGroupMbid]);
        emitLibraryUpdated({
            reason: monitored ? "album-monitored" : "album-unmonitored",
            releaseGroupMbids: [releaseGroupMbid],
            libraryIds,
        });
        return true;
    }

    /**
     * Lock or unlock an Album in the named Libraries.
     *
     * A lock protects an Album that is monitored; it is not a way to record an
     * opinion about one that is not. Locking therefore never creates a
     * `LibraryAlbums` row — an unmonitored Album has nothing to protect, and a
     * row created to hold a lock would claim the Album is monitored.
     */
    private static setReleaseGroupMonitoredLock(
        releaseGroupMbid: string,
        locked: boolean,
        scope: AlbumLibraryScope,
    ): { success: boolean; status?: number; message?: string } {
        const releaseGroup = this.releaseGroupExists(releaseGroupMbid);
        if (!releaseGroup) {
            return { success: false, status: 404, message: "Release group not found" };
        }

        const changes = setAlbumLockInLibraries(db, resolveScopedLibraryIds(db, scope), releaseGroup.id, locked);
        if (changes === 0) {
            return {
                success: false,
                status: 409,
                message: "Cannot change lock on an unmonitored album",
            };
        }

        // One Album-level lock, one meaning, one row. Curation, acquisition
        // planning and the edition-selection UX all read LibraryAlbums.locked;
        // there is no second per-edition lock to propagate to and therefore
        // none to drift out of step with this one. The lock covers the
        // monitored state, the curated edition set, the representative edition
        // and the selected acquisition plan alike.
        invalidateReleaseGroupDownloadStatus(releaseGroupMbid);
        return { success: true };
    }

    /** Search and Discover list albums the catalogue does not hold yet. */
    private static async ensureListedAlbumInCatalog(albumId: string): Promise<void> {
        if (isMusicBrainzMbid(albumId) && !this.releaseGroupExists(albumId)) {
            await ensureAlbumInCatalog(albumId);
        }
    }

    /** Set release-group wanted state in the Libraries the caller named. */
    static async setAlbumMonitored(
        albumId: string,
        monitored: boolean,
        scope: AlbumLibraryScope,
    ): Promise<{ success: boolean; albumId: string; monitored: boolean; message?: string; status?: number }> {
        if (monitored) await this.ensureListedAlbumInCatalog(albumId);
        if (await withSqliteWriteGate(() => this.setReleaseGroupMonitored(albumId, monitored, scope), "route:v1:album")) {
            invalidateReleaseGroupDownloadStatus(albumId);
            return { success: true, albumId, monitored };
        }

        return { success: false, albumId, monitored, message: 'Release group not found', status: 404 };
    }

    /** Mark a release group wanted and queue its selected provider offer. */
    static async addAlbum(albumId: string, shouldDownload: boolean, requestedSlot?: string | null): Promise<{ success: boolean; albumId?: string; commandId?: number | null; commandIds?: number[]; status?: number; message?: string }> {
        await this.ensureListedAlbumInCatalog(albumId);
        return withSqliteWriteGate(() => db.transaction(() => this.addAlbumWithinTransaction(albumId, shouldDownload, requestedSlot))(), "album:add");
    }

    private static addAlbumWithinTransaction(albumId: string, shouldDownload: boolean, requestedSlot?: string | null): { success: boolean; albumId?: string; commandId?: number | null; commandIds?: number[]; status?: number; message?: string } {
        if (!this.releaseGroupExists(albumId)) {
            return { success: false, status: 404, message: 'Release group not found' };
        }

        this.setReleaseGroupMonitored(albumId, true, { kind: "all-audio-libraries" });
        const normalizedPlanIds = (db.prepare(`
            SELECT plan.id
            FROM SelectedAcquisitionPlans plan
            JOIN LibraryEditions library_release
              ON library_release.id = plan.library_edition_id
            JOIN Libraries library ON library.id = library_release.library_id
            JOIN AlbumEditions release ON release.id = library_release.edition_id
            JOIN Albums release_group ON release_group.id = release.release_group_id
            WHERE release_group.mbid = ?
              AND plan.state = 'current'
              AND library.enabled = 1
              AND (
                ? IS NULL
                OR LOWER(library.name) = LOWER(?)
                OR (? = 'stereo' AND LOWER(library.name) NOT LIKE '%spatial%')
              )
            ORDER BY library.id, plan.id
        `).all(
            albumId,
            requestedSlot ?? null,
            requestedSlot ?? null,
            requestedSlot ?? null,
        ) as Array<{ id: number }>).map(({ id }) => id);
        // Its intake is queued: that finds the offers and downloads the album.
        if (shouldDownload && normalizedPlanIds.length === 0 && !unfollowedArtistOfAlbum(albumId)) {
            return {
                success: false,
                status: 409,
                message: requestedSlot
                    ? `No current acquisition plan exists for the ${requestedSlot} library.`
                    : "No current acquisition plan exists for this release group. Connect a provider and refresh the artist before downloading.",
            };
        }
        const commandIds: number[] = [];
        if (shouldDownload) {
            for (const planId of normalizedPlanIds) {
                const queued = queueAcquisitionPlan(db, planId);
                if (queued.commandId != null) commandIds.push(queued.commandId);
            }
        }

        return { success: true, albumId, commandId: commandIds[0] ?? null, commandIds };
    }

    /** Update album monitored and/or monitor_lock state in the named Libraries. */
    static updateAlbum(
        albumId: string,
        monitored: boolean | undefined,
        monitoredLock: boolean | undefined,
        scope: AlbumLibraryScope,
    ): { success: boolean; albumId?: string; monitored?: boolean; status?: number; message?: string } {
        if (monitored === undefined && monitoredLock === undefined) {
            return { success: true };
        }

        if (this.releaseGroupExists(albumId)) {
            if (monitored !== undefined) {
                this.setReleaseGroupMonitored(albumId, monitored, scope);
            }
            if (monitoredLock !== undefined) {
                const lockResult = this.setReleaseGroupMonitoredLock(albumId, monitoredLock, scope);
                if (!lockResult.success) {
                    return {
                        success: false,
                        albumId,
                        monitored,
                        status: lockResult.status,
                        message: lockResult.message,
                    };
                }
            }
            return { success: true, albumId, monitored };
        }
        return { success: false, status: 404, message: 'Release group not found' };
    }

    /**
     * Unlock curation for every album in every library. Monitored editions and
     * user exclusions stay as they are; only the lock and the manual selection
     * mode go, so the next curation pass may choose again. Touches no files.
     */
    static unlockAllAlbums(): { before: number; after: number; unlocked: number } {
        const count = () => (db.prepare("SELECT COUNT(*) AS n FROM LibraryAlbums WHERE locked = 1").get() as { n: number }).n;
        const before = count();
        const unlocked = db.transaction(() => {
            db.prepare(`
                UPDATE LibraryEditions
                SET selection_mode = 'auto', decision = 'curation', updated_at = CURRENT_TIMESTAMP
                WHERE selection_mode = 'manual' OR decision = 'user'
            `).run();
            return db.prepare(`
                UPDATE LibraryAlbums
                SET locked = 0, selection_mode = 'auto', decision = 'curation', updated_at = CURRENT_TIMESTAMP
                WHERE locked = 1 OR selection_mode = 'manual' OR decision = 'user'
            `).run().changes;
        })();
        return { before, after: count(), unlocked };
    }

    /**
     * Clear a user decision and let the active monitoring mode choose again.
     * Exclusions, the album lock, and manual edition choices all go. A chosen
     * album of an artist nobody follows stays chosen: nothing else decides on it.
     */
    static async revertAlbumToAutomatic(albumId: string): Promise<{ success: boolean; status?: number; message?: string }> {
        const releaseGroup = this.releaseGroupExists(albumId);
        if (!releaseGroup) return { success: false, status: 404, message: "Release group not found" };

        const libraryIds = resolveScopedLibraryIds(db, { kind: "all-audio-libraries" });
        await withSqliteWriteGate(() => db.transaction(() => {
            const followers = followersOfAlbum(db, releaseGroup.id);
            const followed = new Set(followers.map((follower) => follower.library_id));
            const clearEdition = db.prepare(`
                UPDATE LibraryEditions
                SET selection_mode = 'auto',
                    decision = 'curation',
                    plan_selection_mode = 'auto',
                    preferred_plan_key = NULL,
                    reason = 'curation',
                    updated_at = CURRENT_TIMESTAMP
                WHERE library_id = ?
                  AND edition_id IN (SELECT id FROM AlbumEditions WHERE release_group_id = ?)
            `);
            const clearAlbum = db.prepare(`
                UPDATE LibraryAlbums
                SET locked = 0,
                    selection_mode = 'auto',
                    decision = 'curation',
                    reason = 'curation',
                    updated_at = CURRENT_TIMESTAMP
                WHERE library_id = ? AND release_group_id = ?
            `);
            for (const libraryId of libraryIds) {
                clearUserExclusions(db, libraryId, releaseGroup.id);
                if (!followed.has(libraryId)) continue;
                clearEdition.run(libraryId, releaseGroup.id);
                clearAlbum.run(libraryId, releaseGroup.id);
            }
            for (const artist of new Map(followers.map((follower) => [follower.artist_mbid, follower])).values()) {
                queueArtistWorkflow({
                    artistId: artist.artist_mbid, artistName: artist.artist_name, workflow: "curation",
                    priority: CommandPriority.Interactive, trigger: CommandTrigger.Manual,
                });
            }
        })(), "album:back-to-automatic");

        invalidateReleaseGroupDownloadStatus(albumId);
        emitLibraryUpdated({
            reason: "album-decision-cleared",
            releaseGroupMbids: [albumId],
            libraryIds,
        });
        return { success: true };
    }

}


