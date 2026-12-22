import type Database from "better-sqlite3";
import { jsonList, SQL_JSON_LIST } from "../../utils/sql-id-list.js";
import type { LibraryCurationResult } from "./library-curation-planner.js";
import {
  applyLibrarySettingsFromConfig,
  ensureDefaultQualityProfiles,
  stereoQualityProfileName,
  type StereoAudioQuality,
} from "./library-settings-sync.js";

export type CreditedScope = "primary_only" | "release_credit" | "release_and_track_credit";
export type LibraryScopeType = "primary" | "release_credit" | "track_credit";

export interface LibraryBootstrapPaths {
  stereoRoot: string;
  spatialRoot: string;
  videoRoot: string;
}

export interface LibraryBootstrapSettings {
  /** Settings → Audio quality. Defaults to max (product default). */
  audioQuality?: StereoAudioQuality;
  /** Settings → Spatial audio toggle. Defaults to false (product default). */
  includeSpatial?: boolean;
  /** Settings → Music videos toggle. Production supplies the product-default false explicitly. */
  includeVideos?: boolean;
}

export interface LibraryReleaseScopeInput {
  editionId: number;
  libraryArtistId: number;
  scopeType: LibraryScopeType;
  reason?: string | null;
}

export class LibraryCurationRepository {
  constructor(private readonly db: Database.Database) {}

  /**
   * Materialize the fixed Stereo / Spatial / Video libraries.
   *
   * Quality preference for Stereo and the Spatial enabled flag come from
   * Settings (`audioQuality` / `includeSpatial`), not hard-coded High Quality.
   * Path/metadata updates on restart never stomp those Settings-derived fields
   * — `applyLibrarySettingsFromConfig` is the only writer for them.
   */
  bootstrapDefaultLibraries(
    paths: LibraryBootstrapPaths,
    settings: LibraryBootstrapSettings = {},
  ): {
    stereoId: number;
    spatialId: number;
    videoId: number;
  } {
    const audioQuality = settings.audioQuality ?? "max";
    const includeSpatial = settings.includeSpatial === true;
    // Video was enabled before this setting was wired to the fixed library.
    // Preserve that bootstrap default for callers that do not yet provide the
    // optional setting; production config always passes an explicit value.
    const includeVideos = settings.includeVideos ?? true;

    return this.db.transaction(() => {
      this.db.prepare(`
        INSERT OR IGNORE INTO MetadataProfiles (
          name, release_type_policy, explicit_policy,
          require_provider_availability, redundancy_enabled
        ) VALUES ('Default', '{}', 'allow', 1, 0)
      `).run();

      ensureDefaultQualityProfiles(this.db);

      const metadataProfileId = (this.db.prepare(`
        SELECT id FROM MetadataProfiles WHERE name = 'Default'
      `).get() as { id: number }).id;
      const qualityProfileRows = this.db.prepare(`
        SELECT id, name FROM quality_profiles
        WHERE name IN ('Max Quality', 'High Quality', 'Normal Quality', 'Low Quality', 'Spatial', 'Video')
      `).all() as Array<{ id: number; name: string }>;
      const qualityProfileIdByName = new Map(
        qualityProfileRows.map((profile) => [profile.name, profile.id]),
      );
      const stereoProfileName = stereoQualityProfileName(audioQuality);
      const stereoProfileId = qualityProfileIdByName.get(stereoProfileName)
        ?? qualityProfileIdByName.get("Max Quality");
      const spatialQualityProfileId = qualityProfileIdByName.get("Spatial");
      const videoQualityProfileId = qualityProfileIdByName.get("Video");
      if (
        stereoProfileId == null
        || spatialQualityProfileId == null
        || videoQualityProfileId == null
      ) {
        throw new Error("Default library quality profiles were not materialized");
      }

      // Paths/metadata refresh on every boot; quality_profile_id and enabled are
      // owned by Settings sync so a restart never rewrites Max→High.
      const upsertLibrary = this.db.prepare(`
        INSERT INTO Libraries (name, root_path, metadata_profile_id, quality_profile_id, enabled)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET
          root_path = excluded.root_path,
          metadata_profile_id = excluded.metadata_profile_id,
          updated_at = CURRENT_TIMESTAMP
        RETURNING id
      `);
      const stereoId = (upsertLibrary.get(
        "Stereo",
        paths.stereoRoot,
        metadataProfileId,
        stereoProfileId,
        1,
      ) as { id: number }).id;
      const spatialId = (upsertLibrary.get(
        "Spatial",
        paths.spatialRoot,
        metadataProfileId,
        spatialQualityProfileId,
        includeSpatial ? 1 : 0,
      ) as { id: number }).id;
      const videoId = (upsertLibrary.get(
        "Video",
        paths.videoRoot,
        metadataProfileId,
        videoQualityProfileId,
        includeVideos ? 1 : 0,
      ) as { id: number }).id;

      applyLibrarySettingsFromConfig(this.db, { audioQuality, includeSpatial, includeVideos });

      return { stereoId, spatialId, videoId };
    })();
  }

  upsertLibraryArtist(input: {
    libraryId: number;
    managedArtistId: number;
    monitored: boolean;
    creditedScope: CreditedScope;
  }): number {
    // Unmonitor DELETEs the membership row. Policy only exists on a kept row.
    if (!input.monitored) {
      this.db.prepare(`
        DELETE FROM LibraryArtists
        WHERE library_id = ? AND artist_metadata_id = ?
      `).run(input.libraryId, input.managedArtistId);
      return 0;
    }
    const row = this.db.prepare(`
      INSERT INTO LibraryArtists (
        library_id, artist_metadata_id, policy, credited_scope, updated_at
      ) VALUES (?, ?, 'all', ?, CURRENT_TIMESTAMP)
      ON CONFLICT(library_id, artist_metadata_id) DO UPDATE SET
        credited_scope = excluded.credited_scope,
        updated_at = CURRENT_TIMESTAMP
      RETURNING id
    `).get(
      input.libraryId,
      input.managedArtistId,
      input.creditedScope,
    ) as { id: number };
    return row.id;
  }

  /** Drop the claims of this pass's artists that the new decision does not repeat. */
  private releaseClaims(
    rows: ReadonlyArray<{ id: number; edition_id: number }>,
    scopes: readonly LibraryReleaseScopeInput[],
    artistIds: readonly number[] | null,
  ): void {
    const key = (editionId: number, artistId: number, type: string, reason: string | null) =>
      `${editionId}:${artistId}:${type}:${reason ?? ""}`;
    const kept = new Set(scopes.map((scope) =>
      key(scope.editionId, scope.libraryArtistId, scope.scopeType, scope.reason ?? null)));
    const claims = this.db.prepare(`
      SELECT library_artist_id, scope_type, reason FROM LibraryEditionScopes WHERE library_edition_id = ?
    `);
    const release = this.db.prepare(`
      DELETE FROM LibraryEditionScopes
      WHERE library_edition_id = ? AND library_artist_id = ? AND scope_type = ?
    `);
    for (const row of rows) {
      for (const claim of claims.all(row.id) as Array<{ library_artist_id: number; scope_type: string; reason: string | null }>) {
        if (artistIds && !artistIds.includes(claim.library_artist_id)) continue;
        if (kept.has(key(row.edition_id, claim.library_artist_id, claim.scope_type, claim.reason))) continue;
        release.run(row.id, claim.library_artist_id, claim.scope_type);
      }
    }
  }

  replaceAutomaticCuration(input: {
    libraryId: number;
    result: LibraryCurationResult;
    releaseGroupIdByReleaseId: ReadonlyMap<number, number>;
    scopes: readonly LibraryReleaseScopeInput[];
    curationVersion: number;
    reasonByEditionId?: ReadonlyMap<number, string>;
    /**
     * When the pass curated only some LibraryArtists, the rows it may replace
     * are only the ones those artists put there.
     *
     * Without it a pass over one artist would remove every other artist's
     * selections. An Edition another artist still claims is kept.
     */
    scopedLibraryArtistIds?: readonly number[];
  }): void {
    this.db.transaction(() => {
      const selectedReleaseIds = new Set(input.result.selectedEditionIds);
      const selectedReleaseGroupIds = new Set<number>();
      for (const editionId of selectedReleaseIds) {
        const releaseGroupId = input.releaseGroupIdByReleaseId.get(editionId);
        if (releaseGroupId == null) throw new Error(`Missing release group for release ${editionId}`);
        selectedReleaseGroupIds.add(releaseGroupId);
      }

      // Automation reconsiders automatic editions, including ones that already
      // have files. Coverage, not file ownership, decides whether those files
      // go. A manual edition stays. The album lock keeps the album row; it
      // does not freeze automatic editions under it.
      // A scoped pass owns an automatic Edition row only through the artists it
      // curated, and of an artist the user does not follow only the albums the
      // user chose were curated. That set is resolved to ids up front, because the deletes
      // below remove the very scope rows the predicate reads.
      const scopedArtistIds = input.scopedLibraryArtistIds ?? null;
      const artistPlaceholders = scopedArtistIds?.map(() => "?").join(",") ?? "";
      const ownedByThisPass = scopedArtistIds
        ? ` AND monitored_edition.id IN (
              SELECT scope.library_edition_id FROM LibraryEditionScopes scope
              JOIN LibraryArtists library_artist ON library_artist.id = scope.library_artist_id
              JOIN LibraryEditions scoped_edition ON scoped_edition.id = scope.library_edition_id
              JOIN AlbumEditions release ON release.id = scoped_edition.edition_id
              LEFT JOIN LibraryAlbums album
                ON album.library_id = scoped_edition.library_id
               AND album.release_group_id = release.release_group_id
              WHERE scope.library_artist_id IN (${artistPlaceholders})
                AND (library_artist.policy <> 'none' OR album.decision = 'user')
            )`
        : "";
      const automaticRows = this.db.prepare(`
        SELECT monitored_edition.id, monitored_edition.edition_id, edition.release_group_id
        FROM LibraryEditions monitored_edition
        JOIN AlbumEditions edition ON edition.id = monitored_edition.edition_id
        WHERE monitored_edition.library_id = ?
          AND monitored_edition.selection_mode = 'auto'
          ${ownedByThisPass}
      `).all(
        input.libraryId,
        ...(scopedArtistIds ?? []),
      ) as Array<{ id: number; edition_id: number; release_group_id: number }>;

      const affectedReleaseGroupIds = new Set<number>(selectedReleaseGroupIds);
      for (const row of automaticRows) affectedReleaseGroupIds.add(row.release_group_id);
      const affectedGroupsJson = jsonList([...affectedReleaseGroupIds]);

      // Write only what changed. Replacing a kept row would drop its chosen
      // plan and rebuild the search and track indexes for every track on it.
      this.releaseClaims(automaticRows, input.scopes, scopedArtistIds);
      const deselectedRowIds = automaticRows
        .filter((row) => !selectedReleaseIds.has(row.edition_id))
        .map((row) => row.id);
      if (deselectedRowIds.length > 0) {
        const rowIds = jsonList(deselectedRowIds);
        // An Edition two artists both want keeps the other's claim, and goes
        // only once nothing claims it.
        const unclaimed = scopedArtistIds
          ? ` AND NOT EXISTS (
                SELECT 1 FROM LibraryEditionScopes scope
                WHERE scope.library_edition_id = LibraryEditions.id
              )`
          : "";
        // Release the deferred plan reference before the rows go, and note that
        // the plans themselves survive: an Edition that stops being monitored
        // keeps its candidate offers so it can still be offered as an alternative.
        this.db.prepare(`
          UPDATE LibraryEditions
          SET preferred_plan_key = NULL
          WHERE id IN ${SQL_JSON_LIST}${unclaimed}
        `).run(rowIds);
        this.db.prepare(`
          DELETE FROM LibraryEditions
          WHERE id IN ${SQL_JSON_LIST}${unclaimed}
        `).run(rowIds);
      }

      // An Album row exists because at least one of its Editions is monitored.
      // Retire an automatic album only once none of its editions remain. A
      // locked album is a user decision and stays even if its editions leave.
      this.db.prepare(`
        DELETE FROM LibraryAlbums
        WHERE library_id = ? AND locked = 0 AND selection_mode = 'auto'
          ${scopedArtistIds ? `AND release_group_id IN ${SQL_JSON_LIST}` : ""}
          AND NOT EXISTS (
            SELECT 1
            FROM LibraryEditions monitored_edition
            JOIN AlbumEditions edition ON edition.id = monitored_edition.edition_id
            WHERE monitored_edition.library_id = LibraryAlbums.library_id
              AND edition.release_group_id = LibraryAlbums.release_group_id
          )
      `).run(input.libraryId, ...(scopedArtistIds ? [affectedGroupsJson] : []));

      const insertGroup = this.db.prepare(`
        INSERT INTO LibraryAlbums (
          library_id, release_group_id, selection_mode, locked,
          reason, curation_version, updated_at
        ) VALUES (?, ?, 'auto', 0, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(library_id, release_group_id) DO UPDATE SET
          reason = excluded.reason,
          curation_version = excluded.curation_version,
          updated_at = CURRENT_TIMESTAMP
        WHERE LibraryAlbums.locked = 0
          AND (LibraryAlbums.reason IS NOT excluded.reason
            OR LibraryAlbums.curation_version IS NOT excluded.curation_version)
      `);
      for (const releaseGroupId of [...selectedReleaseGroupIds].sort((a, b) => a - b)) {
        insertGroup.run(
          input.libraryId,
          releaseGroupId,
          "curation",
          input.curationVersion,
        );
      }

      const insertRelease = this.db.prepare(`
        INSERT INTO LibraryEditions (
          library_id, edition_id, selection_mode, representative, reason,
          curation_version, selected_at, updated_at
        ) VALUES (?, ?, 'auto', ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
        ON CONFLICT(library_id, edition_id) DO UPDATE SET
          representative = excluded.representative,
          reason = CASE WHEN LibraryEditions.selection_mode = 'auto'
            THEN excluded.reason ELSE LibraryEditions.reason END,
          curation_version = excluded.curation_version,
          updated_at = CURRENT_TIMESTAMP
        WHERE LibraryEditions.representative IS NOT excluded.representative
          OR LibraryEditions.curation_version IS NOT excluded.curation_version
          OR (LibraryEditions.selection_mode = 'auto' AND LibraryEditions.reason IS NOT excluded.reason)
      `);
      const repMap = new Map<number, number>(input.result.representativeEditionIdByReleaseGroup ?? []);
      if (repMap.size === 0) {
        for (const editionId of selectedReleaseIds) {
          const releaseGroupId = input.releaseGroupIdByReleaseId.get(editionId);
          if (releaseGroupId != null && !repMap.has(releaseGroupId)) {
            repMap.set(releaseGroupId, editionId);
          }
        }
      }

      for (const editionId of [...selectedReleaseIds].sort((a, b) => a - b)) {
        const releaseGroupId = input.releaseGroupIdByReleaseId.get(editionId);
        const isRep = releaseGroupId != null && repMap.get(releaseGroupId) === editionId ? 1 : 0;
        const editionReason = input.reasonByEditionId?.get(editionId)
          ?? (isRep ? "curation_primary" : "curation_gap_fill");
        insertRelease.run(
          input.libraryId,
          editionId,
          isRep,
          editionReason,
          input.curationVersion,
        );
      }

      // Explicit update of representative flag for every selected release group
      const updateRepresentative = this.db.prepare(`
        UPDATE LibraryEditions
        SET
          representative = CASE WHEN edition_id = ? THEN 1 ELSE 0 END,
          updated_at = CURRENT_TIMESTAMP
        WHERE library_id = ?
          AND edition_id IN (
            SELECT id
            FROM AlbumEditions
            WHERE release_group_id = ?
          )
          AND representative <> (edition_id = ?)
      `);
      for (const [releaseGroupId, repEditionId] of repMap) {
        updateRepresentative.run(repEditionId, input.libraryId, releaseGroupId, repEditionId);
      }

      const insertScope = this.db.prepare(`
        INSERT OR IGNORE INTO LibraryEditionScopes (
          library_edition_id, library_artist_id, scope_type, reason
        )
        SELECT id, ?, ?, ? FROM LibraryEditions WHERE library_id = ? AND edition_id = ?
      `);
      for (const scope of input.scopes) {
        insertScope.run(scope.libraryArtistId, scope.scopeType, scope.reason ?? null, input.libraryId, scope.editionId);
      }

      // Repository Invariant Checks before completing transaction.
      // Scope checks to affected release groups on per-artist passes so
      // ApplyCuration does not full-scan every LibraryAlbum/LibraryEdition
      // once per artist.
      const affectedRgList = scopedArtistIds ? [...affectedReleaseGroupIds] : null;
      const checkScopeEmpty = affectedRgList !== null && affectedRgList.length === 0;

      if (!checkScopeEmpty) {
        const rgJson = affectedRgList ? affectedGroupsJson : null;
        const editionRgFilter = rgJson ? ` AND edition.release_group_id IN ${SQL_JSON_LIST}` : "";
        const albumRgFilter = rgJson ? ` AND monitored_album.release_group_id IN ${SQL_JSON_LIST}` : "";
        const filterArgs = rgJson ? [rgJson] : [];

        // 1. Every selected release group has exactly one representative
        const repCounts = this.db.prepare(`
          SELECT
            monitored_edition.library_id,
            edition.release_group_id,
            COUNT(*) AS monitored_editions,
            SUM(CASE WHEN monitored_edition.representative = 1 THEN 1 ELSE 0 END) AS representatives
          FROM LibraryEditions monitored_edition
          JOIN AlbumEditions edition ON edition.id = monitored_edition.edition_id
          WHERE monitored_edition.library_id = ?${editionRgFilter}
          GROUP BY monitored_edition.library_id, edition.release_group_id
          HAVING representatives != 1
        `).all(input.libraryId, ...filterArgs) as Array<{ release_group_id: number; representatives: number }>;

        if (repCounts.length > 0) {
          throw new Error(
            `Library curation invariant failure: release group(s) ${repCounts.map((r) => r.release_group_id).join(", ")} do not have exactly 1 representative`,
          );
        }

        // 3. Every selected edition has a corresponding LibraryAlbums row
        const missingAlbums = this.db.prepare(`
          SELECT monitored_edition.edition_id, edition.release_group_id
          FROM LibraryEditions monitored_edition
          JOIN AlbumEditions edition ON edition.id = monitored_edition.edition_id
          LEFT JOIN LibraryAlbums monitored_album
            ON monitored_album.library_id = monitored_edition.library_id
           AND monitored_album.release_group_id = edition.release_group_id
          WHERE monitored_edition.library_id = ?${editionRgFilter}
            AND monitored_album.id IS NULL
        `).all(input.libraryId, ...filterArgs) as Array<{ edition_id: number }>;

        if (missingAlbums.length > 0) {
          throw new Error(
            `Library curation invariant failure: monitored edition(s) ${missingAlbums.map((m) => m.edition_id).join(", ")} have no corresponding LibraryAlbums row`,
          );
        }

        // 4. No automatically managed LibraryAlbums row has zero LibraryEditions rows
        const emptyAutoAlbums = this.db.prepare(`
          SELECT monitored_album.release_group_id
          FROM LibraryAlbums monitored_album
          WHERE monitored_album.library_id = ?${albumRgFilter}
            AND monitored_album.selection_mode = 'auto'
            AND NOT EXISTS (
              SELECT 1
              FROM AlbumEditions edition
              JOIN LibraryEditions monitored_edition
                ON monitored_edition.library_id = monitored_album.library_id
               AND monitored_edition.edition_id = edition.id
              WHERE edition.release_group_id = monitored_album.release_group_id
            )
        `).all(input.libraryId, ...filterArgs) as Array<{ release_group_id: number }>;

        if (emptyAutoAlbums.length > 0) {
          throw new Error(
            `Library curation invariant failure: auto LibraryAlbums row(s) ${emptyAutoAlbums.map((a) => a.release_group_id).join(", ")} have zero monitored editions`,
          );
        }
      }
    })();
  }
}
