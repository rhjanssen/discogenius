import { settleArtistFiles } from "../mediafiles/unmonitored-file-settlement.js";
import { ArtistTopTrackService } from "./artist-top-track-service.js";
import { db, runGatedChunkedWrite, withSqliteWriteGate } from "../../database.js";
import { emitLibraryUpdated } from "../commands/app-events.js";
import {
  loadArtistMetadataIdentity,
} from "./managed-artists.js";
import {
  ACQUISITION_PLANNER_VERSION,
  AcquisitionPlanningService,
  getAcquisitionProviderPriority,
} from "./acquisition-planning-service.js";
import { LibraryCurationService, type CurationPass } from "./library-curation-service.js";
import { refreshTrackLibraryPopularity } from "./track-library-index-service.js";
import { curateArtistVideosAsync } from "./video-curation-service.js";
import { RefreshAlbumService } from "./refresh-album-service.js";

interface ArtistCurationIdentity {
  canonicalArtistId: number | null;
  artistMbid: string | null;
}

export class CurationService {
  private static resolveIdentity(inputValue: string): ArtistCurationIdentity {
    const identity = loadArtistMetadataIdentity(inputValue);
    if (!identity) {
      return { canonicalArtistId: null, artistMbid: null };
    }
    return {
      canonicalArtistId: identity.id,
      artistMbid: identity.mbid,
    };
  }

  /**
   * Curate these artists in one audio library. Every decision runs read-only
   * outside the write gate so other writers keep running; the write gate covers
   * only checking that the decision still holds and storing the differences.
   * Stale snapshots always retry outside the gate and never re-decide inside it.
   */
  static async curateLibraryArtists(libraryId: number, libraryArtistIds: readonly number[]): Promise<void> {
    const providerPriority = getAcquisitionProviderPriority();
    const curation = new LibraryCurationService(db);
    const planning = new AcquisitionPlanningService(db);
    const scope = { libraryArtistIds };
    const precomputedPlans = await curation.evaluateCandidatePlansAsync({
      libraryId,
      editionIds: curation.candidateEditionIds({ libraryId, scope }),
      providerPriority,
    });
    const decide = () => curation.decideCuration({
      libraryId, curationVersion: 1, providerPriority, scope, precomputedPlans,
    });
    const maxAttempts = 5;
    let stored: CurationPass | null = null;
    for (let attempt = 1; attempt <= maxAttempts && !stored; attempt += 1) {
      const decided = decide();
      if (!decided) return;
      stored = await withSqliteWriteGate(() => {
        if (!curation.isCurrent(decided)) return null;
        curation.applyCuration(decided);
        return decided;
      }, "curation:audio-library");
      if (!stored && attempt < maxAttempts) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    if (!stored) throw new Error(`Library ${libraryId} kept changing during ${maxAttempts} curation attempts`);
    // Plans stay proportional to the monitored editions.
    await runGatedChunkedWrite(
      curation.unselectedPlanIds(stored), (planId) => curation.discardUnselectedPlan(planId), 50, "curation:discard-plans",
    );
    // Each edition's plan stands alone, so other writers may run in between.
    for (const editionId of stored.result.selectedEditionIds) {
      await withSqliteWriteGate(
        () => planning.compute({ libraryId, editionId, providerPriority, plannerVersion: ACQUISITION_PLANNER_VERSION }),
        "curation:replan-selected",
      );
    }
    emitLibraryUpdated({ reason: "library-curated", libraryIds: [libraryId] });
  }

  static async processAll(
    artistId: string,
  ): Promise<{ newAlbums: number; upgradedAlbums: number }> {
    const identity = this.resolveIdentity(artistId);
    if (identity.canonicalArtistId == null || !identity.artistMbid) {
      return { newAlbums: 0, upgradedAlbums: 0 };
    }

    // Catalog-only / unmonitored artists stay out of LibraryArtists. Curation
    // never manufactures membership — that is add/monitor's job.
    const membership = loadArtistMetadataIdentity(artistId);
    if (!membership?.in_library) {
      return { newAlbums: 0, upgradedAlbums: 0 };
    }

    // AUDIO libraries only. A Video Library has no Albums, no Editions and no
    // acquisition plans to compose — running audio curation for one made the
    // audio planner reject its `video` quality policy and abort the whole cycle
    // before video curation ever ran. Videos are curated separately below.
    const libraries = db.prepare(`
      SELECT library.id
      FROM Libraries library
      JOIN LibraryArtists library_artist ON library_artist.library_id = library.id
      JOIN quality_profiles quality_profile
        ON quality_profile.id = library.quality_profile_id
      WHERE library.enabled = 1
        AND library_artist.artist_metadata_id = ?
        AND (library_artist.policy IN ('all', 'new') OR EXISTS (
          SELECT 1
          FROM LibraryAlbums chosen
          JOIN Albums album ON album.id = chosen.release_group_id
          WHERE chosen.library_id = library.id
            AND chosen.decision = 'user'
            AND album.artist_metadata_id = library_artist.artist_metadata_id
        ))
        AND NOT EXISTS (
          SELECT 1
          FROM json_each(COALESCE(quality_profile.allowed_source_formats, '[]')) allowed
          WHERE allowed.value = 'video'
        )
      ORDER BY library.id
    `).all(identity.canonicalArtistId) as Array<{ id: number }>;
    const selectedBefore = Number((db.prepare(`
      SELECT COUNT(*) AS count
      FROM LibraryEditions release
      JOIN LibraryEditionScopes scope ON scope.library_edition_id = release.id
      JOIN LibraryArtists artist ON artist.id = scope.library_artist_id
      WHERE artist.artist_metadata_id = ?
    `).get(identity.canonicalArtistId) as { count: number }).count);
    if (libraries.length > 0) await RefreshAlbumService.confirmTrackQualities(identity.canonicalArtistId);
    for (const library of libraries) {
      // Curate this artist, not the whole library. The optimiser has always run
      // per LibraryArtist, so the decisions are identical either way — but an
      // unscoped pass re-planned every edition of every monitored artist, which
      // is why curating a one-album artist cost the same as curating everything.
      const libraryArtistIds = (db.prepare(`
        SELECT id FROM LibraryArtists
        WHERE library_id = ? AND artist_metadata_id = ?
      `).all(library.id, identity.canonicalArtistId) as Array<{ id: number }>).map(({ id }) => id);
      if (libraryArtistIds.length === 0) continue;
      await this.curateLibraryArtists(library.id, libraryArtistIds);
    }
    // Videos are curated after the audio editions, because inline placement can
    // only choose among Tracks of Editions that are monitored — which the loop
    // above has just decided.
    const identityMbid = String(identity.artistMbid || "").trim();
    if (identityMbid) {
      for (const summary of await curateArtistVideosAsync(db, identityMbid)) {
        console.log(
          `[Curation] Video library ${summary.libraryId} (${summary.layout}): `
          + `${summary.selected} selected (${summary.inline} inline, `
          + `${summary.separated} separated), ${summary.unselected} left unmonitored`,
        );
      }
      await refreshTrackLibraryPopularity(identityMbid);
      // Only tracks of monitored editions are ranked, and those were just chosen.
      await ArtistTopTrackService.rebuildForArtist(artistId, identityMbid, "curation:top-tracks");
    }

    // The files follow the decision at once: left for housekeeping, an edition
    // that was just replaced would be on disk twice for up to a day.
    await settleArtistFiles(identity.artistMbid, { filesOnly: true });

    const selectedAfter = Number((db.prepare(`
      SELECT COUNT(*) AS count
      FROM LibraryEditions release
      JOIN LibraryEditionScopes scope ON scope.library_edition_id = release.id
      JOIN LibraryArtists artist ON artist.id = scope.library_artist_id
      WHERE artist.artist_metadata_id = ?
    `).get(identity.canonicalArtistId) as { count: number }).count);

    return {
      newAlbums: Math.max(0, selectedAfter - selectedBefore),
      upgradedAlbums: 0,
    };
  }
}
