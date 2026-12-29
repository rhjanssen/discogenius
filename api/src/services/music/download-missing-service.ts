import { db } from "../../database.js";
import {CommandNames} from "../commands/command-names.js";
import { getConfigSection, type FilteringConfig } from "../config/config.js";
import { buildStreamingMediaUrl } from "../download/download-routing.js";
import { getEnabledDownloadLibrarySlots } from "../download/download-library-slots.js";
import { DownloadWaitQueue } from "../download/download-wait-queue.js";
import { yieldToEventLoop } from "../../utils/concurrent.js";
import { buildArtistFollowedSql } from "./managed-artists.js";
import { keptOnlySql } from "./library-album-monitoring.js";
import { queueAcquisitionPlan } from "./acquisition-plan-executor.js";
import { compareVideoOffersByQualityThenProvider } from "./video-offer-resolver.js";
import { resolveVideoTypeSuffix } from "../mediafiles/video-naming.js";
import {
  canVideoPlaceInline,
  requiresAlbumLinkedVideosOnly,
} from "../mediafiles/video-folder-layout.js";
import { isVideoVariantDownloadAllowed } from "./video-type-filter.js";
import {
  listStrandedMonitoredEditions,
} from "./acquisition-planning-service.js";
import { providerItemAvailableSql } from "../download/offer-availability.js";

export interface DownloadMissingResult {
    albums: number;
    tracks: number;
    videos: number;
    alreadyQueued: number;
    missingPlans: number;
}

export class DownloadMissingService {
    static async queueMonitoredItems(
        artistId?: string,
        options: { limit?: number } = {},
    ): Promise<DownloadMissingResult> {
        console.log(`[Queue] Queueing monitored items${artistId ? ` for artist ${artistId}` : ' app-wide'}...`);

        const filteringConfig = getConfigSection("filtering");
        const enabledLibrarySlots = getEnabledDownloadLibrarySlots();
        const allowVideos = enabledLibrarySlots.video;
        // Optional limit remains for tests / callers that want a soft cap; the
        // DownloadMissing command itself queues without chunking (worker
        // concurrency is the active-slot limit, like qBittorrent).
        const maxToQueue = Number.isInteger(options.limit) && Number(options.limit) > 0
            ? Number(options.limit)
            : Number.POSITIVE_INFINITY;
        const queuedTotal = () => albumJobs + trackJobs + videoJobs;
        const hasBatchCapacity = () => queuedTotal() < maxToQueue;

        const hasBufferedJob = (refId: string) => DownloadWaitQueue.getByRefKey(refId) != null;

        let albumJobs = 0;
        const trackJobs = 0;
        let videoJobs = 0;
        let alreadyQueued = 0;

        const stranded = listStrandedMonitoredEditions(db, artistId);
        if (stranded.length > 0) {
            console.warn(
                `[Queue] Skipping ${stranded.length} monitored edition(s) with no current acquisition plan`
                + `${artistId ? ` for artist ${artistId}` : ""}; run curation to rebuild their plans.`,
            );
        }

        const missingPlans = db.prepare(`
            SELECT plan.id,
                   COALESCE(release_group.first_release_date >= date('now', '-1 month'), 0) AS is_new
            FROM SelectedAcquisitionPlans plan
            JOIN LibraryEditions library_release
              ON library_release.id = plan.library_edition_id
            JOIN Libraries library ON library.id = library_release.library_id
            JOIN AlbumEditions release ON release.id = library_release.edition_id
            JOIN Albums release_group ON release_group.id = release.release_group_id
            JOIN LibraryAlbums library_release_group
              ON library_release_group.library_id = library_release.library_id
             AND library_release_group.release_group_id = release.release_group_id
            WHERE plan.state = 'current'
              AND library.enabled = 1
              AND NOT ${keptOnlySql({
                libraryId: "library_release_group.library_id",
                releaseGroupId: "library_release_group.release_group_id",
                decision: "library_release_group.decision",
              })}
              ${artistId ? "AND release_group.artist_metadata_id IN (SELECT id FROM ArtistMetadata WHERE id = ? OR mbid = ?)" : ""}
              AND EXISTS (
                SELECT 1
                FROM AcquisitionPlanTracks plan_track
                JOIN Tracks plan_track_catalog ON plan_track_catalog.id = plan_track.track_id
                WHERE plan_track.plan_id = plan.id
                  AND NOT EXISTS (
                    SELECT 1
                    FROM TrackFiles file
                    WHERE file.library_id = library_release.library_id
                      AND file.album_edition_id = library_release.edition_id
                      AND file.track_id = plan_track.track_id
                      AND file.recording_id = plan_track_catalog.recording_id
                      AND file.file_class = 'audio'
                  )
              )
            ORDER BY is_new DESC, COALESCE(release_group.popularity, 0) DESC,
                     release_group.first_release_date DESC, release_group.title, library.id
            ${Number.isFinite(maxToQueue) ? "LIMIT ?" : ""}
        `).all(
            ...(artistId ? [artistId, artistId] : []),
            ...(Number.isFinite(maxToQueue) ? [Math.max(Number(maxToQueue) * 5, Number(maxToQueue) + 100)] : []),
        ) as Array<{ id: number; is_new: number }>;
        for (const [index, plan] of missingPlans.entries()) {
            const queued = queueAcquisitionPlan(db, plan.id, {
                canQueue: hasBatchCapacity,
                onQueued: () => { albumJobs += 1; },
                position: plan.is_new ? "front" : "back",
                notify: false,
            });
            if (queued.queued && !queued.created) alreadyQueued += 1;
            if (!queued.queued && !hasBatchCapacity()) break;
            if (index > 0 && index % 50 === 0) {
                await yieldToEventLoop();
            }
        }

        if (allowVideos) {
            const pathConfig = getConfigSection("path");
            const inlineOnlyVideos = requiresAlbumLinkedVideosOnly(pathConfig?.video_folder_layout);
            const hasImportedVideoFile = (
                recordingIdColumn: string,
                recordingMbidColumn: string,
                providerColumn: string,
                providerIdColumn: string,
            ) => `
                EXISTS (
                    SELECT 1
                    FROM TrackFiles lf
                    WHERE lf.file_type = 'video'
                      AND (
                        lf.recording_id = ${recordingIdColumn}
                        OR (lf.canonical_recording_mbid IS NOT NULL AND lf.canonical_recording_mbid = ${recordingMbidColumn})
                        OR (
                            lf.provider_entity_type = 'video'
                            AND lf.provider = ${providerColumn}
                            AND lf.provider_id = CAST(${providerIdColumn} AS TEXT)
                        )
                      )
                )
            `;

            let videosQuery = `
                SELECT
                    CAST(r.id AS TEXT) as recording_id,
                    r.mbid as recording_mbid,
                    r.title as video_title,
                    r.video_variant as video_variant,
                    r.artist_mbid as artist_mbid,
                    r.cover_image_url as cover_image_url,
                    artist.name as artist_name,
                    pi.provider,
                    pi.provider_id,
                    pi.video_quality as quality
                FROM Recordings r
                LEFT JOIN ArtistMetadata artist ON artist.mbid = r.artist_mbid
                LEFT JOIN ArtistMetadata managed_artist ON managed_artist.mbid = r.artist_mbid
                JOIN ProviderVideoMatches video_match
                  ON video_match.recording_id = r.id
                 AND video_match.match_state = 'accepted'
                JOIN ProviderItems pi
                  ON pi.id = video_match.provider_video_item_id
                 AND pi.entity_type = 'video'
                WHERE r.is_video = 1
                  -- Recordings has no monitored column on the active schema; a
                  -- video is monitored by being selected into an enabled Video
                  -- library. Reading r.monitored threw at prepare time, so every
                  -- DownloadMissing run failed and nothing was ever queued.
                  AND EXISTS (
                    SELECT 1
                    FROM LibraryVideos selected_video
                    JOIN Libraries selected_video_library
                      ON selected_video_library.id = selected_video.library_id
                     AND selected_video_library.enabled = 1
                    WHERE selected_video.video_recording_id = r.id
                      AND (selected_video.selection_mode = 'manual' OR ${buildArtistFollowedSql("managed_artist")})
                  )
                  AND pi.provider_id IS NOT NULL
                  AND ${providerItemAvailableSql("pi.availability", "pi.provider")}
                  AND NOT ${hasImportedVideoFile('r.id', 'r.mbid', 'pi.provider', 'pi.provider_id')}
            `;
            const videoParams: any[] = [];
            if (artistId) {
                videosQuery += " AND managed_artist.id IN (SELECT id FROM ArtistMetadata WHERE id = ? OR mbid = ?)";
                videoParams.push(artistId, artistId);
            }
            videosQuery += `
                ORDER BY
                  r.title ASC,
                  CASE WHEN video_match.decision_source = 'manual' THEN 0 ELSE 1 END,
                  video_match.confidence DESC,
                  pi.updated_at DESC
                ${Number.isFinite(maxToQueue) ? "LIMIT ?" : ""}
            `;
            if (Number.isFinite(maxToQueue)) {
                videoParams.push(Math.max(Number(maxToQueue) * 5, Number(maxToQueue) + 100));
            }

            const videos = db.prepare(videosQuery).all(...videoParams) as any[];

            // Within one video recording, keep the best provider offer. Then collapse
            // further to one job per related audio track + Plex type suffix so inline
            // layout never queues TIDAL + Apple copies of the same official MV.
            // Distinct lyric/live variants keep different suffixes and stay separate.
            const sortOffers = (
                left: { video: any; index: number },
                right: { video: any; index: number },
            ) =>
                compareVideoOffersByQualityThenProvider(
                    {
                        provider: String(left.video.provider || ""),
                        quality: left.video.quality,
                        provider_id: String(left.video.provider_id || ""),
                    },
                    {
                        provider: String(right.video.provider || ""),
                        quality: right.video.quality,
                        provider_id: String(right.video.provider_id || ""),
                    },
                )
                || left.index - right.index;

            const offersByRecording = new Map<string, Array<{ video: any; index: number }>>();
            videos.forEach((video, index) => {
                const recordingId = String(video.recording_id || "");
                if (!recordingId) return;
                const offers = offersByRecording.get(recordingId) ?? [];
                offers.push({ video, index });
                offersByRecording.set(recordingId, offers);
            });
            const preferredPerRecording = Array.from(offersByRecording.values()).map((offers) => {
                offers.sort(sortOffers);
                return { video: offers[0].video, index: offers[0].index };
            });

            const relatedAudioStmt = db.prepare(`
                SELECT CAST(target_recording_id AS TEXT) AS audio_recording_id
                FROM RecordingRelations
                WHERE source_recording_id = ?
                  AND relation_type = 'provider_video_for'
                ORDER BY COALESCE(confidence, 0) DESC, id ASC
                LIMIT 1
            `);
            const importedVideosForAudioStmt = db.prepare(`
                SELECT
                    COALESCE(r.title, '') AS video_title,
                    r.video_variant AS video_variant
                FROM TrackFiles lf
                LEFT JOIN ProviderItems provider_item
                  ON provider_item.entity_type = 'video'
                 AND provider_item.provider = lf.provider
                 AND provider_item.provider_id = lf.provider_id
                LEFT JOIN ProviderVideoMatches video_match
                  ON video_match.provider_video_item_id = provider_item.id
                 AND video_match.match_state = 'accepted'
                LEFT JOIN Recordings r
                  ON r.id = COALESCE(lf.recording_id, video_match.recording_id)
                JOIN RecordingRelations rr
                  ON CAST(rr.source_recording_id AS TEXT) = CAST(COALESCE(lf.recording_id, video_match.recording_id) AS TEXT)
                 AND rr.relation_type = 'provider_video_for'
                WHERE lf.file_type = 'video'
                  AND rr.target_recording_id = ?
            `);
            const offersByInlineSlot = new Map<string, Array<{ video: any; index: number }>>();
            for (const entry of preferredPerRecording) {
                const recordingId = String(entry.video.recording_id || "");
                const related = relatedAudioStmt.get(recordingId) as { audio_recording_id?: string } | undefined;
                const plexType = resolveVideoTypeSuffix(entry.video.video_title, entry.video.video_variant);
                const slotKey = related?.audio_recording_id
                    ? `audio:${related.audio_recording_id}:${plexType}`
                    : `video:${recordingId}:${plexType}`;
                const bucket = offersByInlineSlot.get(slotKey) ?? [];
                bucket.push(entry);
                offersByInlineSlot.set(slotKey, bucket);
            }
            const preferredVideos = Array.from(offersByInlineSlot.values()).flatMap((offers) => {
                offers.sort(sortOffers);
                const winner = offers[0].video;
                const recordingId = String(winner.recording_id || "");
                const related = relatedAudioStmt.get(recordingId) as { audio_recording_id?: string } | undefined;
                if (related?.audio_recording_id) {
                    const plexType = resolveVideoTypeSuffix(winner.video_title, winner.video_variant);
                    const imported = importedVideosForAudioStmt.all(related.audio_recording_id) as Array<{
                        video_title?: string;
                        video_variant?: string | null;
                    }>;
                    // Slot already filled by another recording (e.g. TIDAL official
                    // MV imported while Apple's sibling still looks "missing").
                    // Upgrades are handled by CheckUpgrades, not download-missing.
                    if (imported.some((row) =>
                        resolveVideoTypeSuffix(row.video_title, row.video_variant) === plexType
                    )) {
                        return [];
                    }
                }
                return [winner];
            });

            for (const video of preferredVideos) {
                if (!hasBatchCapacity()) {
                    break;
                }
                // Type filters skip unchecked variants (lyric/live/OMV). Existing
                // imported files are never deleted by this path.
                if (!isVideoVariantDownloadAllowed(video.video_variant, filteringConfig as FilteringConfig)) {
                    continue;
                }
                // inline_only: skip orphans that would only land in the separated
                // video library (no provider_video_for + monitored stereo RG).
                if (inlineOnlyVideos && !canVideoPlaceInline(video.recording_id)) {
                    continue;
                }
                const recordingId = String(video.recording_id || "");
                const providerId = String(video.provider_id || "");
                const queueRefId = recordingId ? `recording:${recordingId}:video` : `provider:${providerId}:video`;
                if (!recordingId || !providerId) continue;
                if (hasBufferedJob(queueRefId)) {
                    continue;
                }

                const artistName = video.artist_name || 'Unknown';
                const title = video.video_title || 'Unknown Video';
                const provider = video.provider || "tidal";

                const queued = DownloadWaitQueue.enqueue({
                    refKey: queueRefId,
                    mediaKind: "video",
                    commandName: CommandNames.DownloadVideo,
                    provider,
                    providerId,
                    artistId: video.artist_mbid || null,
                    title,
                    artist: artistName,
                    cover: video.cover_image_url || null,
                    quality: video.video_quality || video.quality || null,
                    slot: "video",
                    payload: {
                        url: buildStreamingMediaUrl("video", providerId, provider as any),
                        type: "video",
                        provider,
                        providerId,
                        canonicalRecordingId: recordingId,
                        canonicalRecordingMbid: video.recording_mbid || null,
                        title,
                        artist: artistName,
                        cover: video.cover_image_url || null,
                        quality: video.video_quality || video.quality || null,
                        artists: [artistName],
                        description: `${title} by ${artistName}`,
                    },
                    position: "back",
                    notify: false,
                });
                if (queued.created) {
                    videoJobs++;
                }
            }
        }

        if (albumJobs + videoJobs > 0) {
            DownloadWaitQueue.notifyChanged();
        }

        console.log(`[Queue] Ensured queue has ${albumJobs} albums, ${trackJobs} tracks, ${videoJobs} videos (${alreadyQueued} already waiting).`);
        return {
            albums: albumJobs,
            tracks: trackJobs,
            videos: videoJobs,
            alreadyQueued,
            missingPlans: stranded.length,
        };
    }
}


