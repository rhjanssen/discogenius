import type Database from "better-sqlite3";
import { jsonList, SQL_JSON_LIST } from "../../utils/sql-id-list.js";
import { Config, getConfigSection } from "../config/config.js";
import type { LibraryCurationResult } from "./library-curation-planner.js";
import {
  applyLibrarySettingsFromConfig,
  ensureDefaultQualityProfiles,
  stereoQualityProfileName,
  type StereoAudioQuality,
} from "./library-settings-sync.js";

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

/** Give the fixed libraries the folders, quality and toggles from Settings, at startup and after every change. */
export function syncLibrariesFromSettings(db: Database.Database): void {
  const filtering = getConfigSection("filtering");
  new LibraryCurationRepository(db).bootstrapDefaultLibraries(
    { stereoRoot: Config.getMusicPath(), spatialRoot: Config.getSpatialPath(), videoRoot: Config.getVideoPath() },
    {
      audioQuality: getConfigSection("quality").audio_quality,
      includeSpatial: filtering.include_spatial === true,
      includeVideos: filtering.include_videos === true,
    },
  );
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
  }): boolean {
    const selectedReleaseIds = new Set(input.result.selectedEditionIds);
    const selectedReleaseGroupIds = new Set<number>();
    for (const editionId of selectedReleaseIds) {
      const releaseGroupId = input.releaseGroupIdByReleaseId.get(editionId);
      if (releaseGroupId == null) throw new Error(`Missing release group for release ${editionId}`);
      selectedReleaseGroupIds.add(releaseGroupId);
    }

    const repMap = new Map<number, number>(input.result.representativeEditionIdByReleaseGroup ?? []);
    if (repMap.size === 0) {
      for (const editionId of selectedReleaseIds) {
        const releaseGroupId = input.releaseGroupIdByReleaseId.get(editionId);
        if (releaseGroupId != null && !repMap.has(releaseGroupId)) {
          repMap.set(releaseGroupId, editionId);
        }
      }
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
    const scopedArtistSet = scopedArtistIds ? new Set(scopedArtistIds) : null;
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

    const sortedSelectedEditionIds = [...selectedReleaseIds].sort((a, b) => a - b);
    const sortedSelectedReleaseGroupIds = [...selectedReleaseGroupIds].sort((a, b) => a - b);

    const existingSelectedEditions = sortedSelectedEditionIds.length === 0
      ? []
      : (this.db.prepare(`
          SELECT id, edition_id, selection_mode, representative, reason, curation_version
          FROM LibraryEditions
          WHERE library_id = ?
            AND edition_id IN ${SQL_JSON_LIST}
        `).all(input.libraryId, jsonList(sortedSelectedEditionIds)) as Array<{
          id: number;
          edition_id: number;
          selection_mode: "auto" | "manual";
          representative: number;
          reason: string | null;
          curation_version: number;
        }>);
    const existingSelectedByEditionId = new Map(
      existingSelectedEditions.map((row) => [row.edition_id, row]),
    );

    const existingAlbums = sortedSelectedReleaseGroupIds.length === 0
      ? []
      : (this.db.prepare(`
          SELECT release_group_id, locked, reason, curation_version
          FROM LibraryAlbums
          WHERE library_id = ?
            AND release_group_id IN ${SQL_JSON_LIST}
        `).all(input.libraryId, jsonList(sortedSelectedReleaseGroupIds)) as Array<{
          release_group_id: number;
          locked: number;
          reason: string | null;
          curation_version: number;
        }>);
    const existingAlbumByRgId = new Map(
      existingAlbums.map((row) => [row.release_group_id, row]),
    );

    const repGroupIds = [...repMap.keys()];
    const existingRepsByRgId = new Map<number, Set<number>>();
    if (repGroupIds.length > 0) {
      const repRows = this.db.prepare(`
        SELECT edition.release_group_id, monitored.edition_id
        FROM LibraryEditions monitored
        JOIN AlbumEditions edition ON edition.id = monitored.edition_id
        WHERE monitored.library_id = ?
          AND monitored.representative = 1
          AND edition.release_group_id IN ${SQL_JSON_LIST}
      `).all(input.libraryId, jsonList(repGroupIds)) as Array<{
        release_group_id: number;
        edition_id: number;
      }>;
      for (const row of repRows) {
        let reps = existingRepsByRgId.get(row.release_group_id);
        if (!reps) {
          reps = new Set<number>();
          existingRepsByRgId.set(row.release_group_id, reps);
        }
        reps.add(row.edition_id);
      }
    }

    const relevantLibraryEditionIds = [...new Set([
      ...automaticRows.map((row) => row.id),
      ...existingSelectedEditions.map((row) => row.id),
    ])];
    const existingScopesByLibEditionId = new Map<
      number,
      Array<{ library_artist_id: number; scope_type: string; reason: string | null }>
    >();
    const existingScopeIdentitySet = new Set<string>();
    if (relevantLibraryEditionIds.length > 0) {
      const existingScopeRows = this.db.prepare(`
        SELECT library_edition_id, library_artist_id, scope_type, reason
        FROM LibraryEditionScopes
        WHERE library_edition_id IN ${SQL_JSON_LIST}
      `).all(jsonList(relevantLibraryEditionIds)) as Array<{
        library_edition_id: number;
        library_artist_id: number;
        scope_type: string;
        reason: string | null;
      }>;
      for (const row of existingScopeRows) {
        let list = existingScopesByLibEditionId.get(row.library_edition_id);
        if (!list) {
          list = [];
          existingScopesByLibEditionId.set(row.library_edition_id, list);
        }
        list.push(row);
        existingScopeIdentitySet.add(`${row.library_edition_id}:${row.library_artist_id}:${row.scope_type}`);
      }
    }

    const scopeFullKey = (editionId: number, artistId: number, type: string, reason: string | null) =>
      `${editionId}:${artistId}:${type}:${reason ?? ""}`;
    const keptScopeKeys = new Set(input.scopes.map((scope) =>
      scopeFullKey(scope.editionId, scope.libraryArtistId, scope.scopeType, scope.reason ?? null)));

    const claimsToRelease: Array<{ libraryEditionId: number; libraryArtistId: number; scopeType: string }> = [];
    const releasedIdentitySet = new Set<string>();
    for (const row of automaticRows) {
      for (const claim of existingScopesByLibEditionId.get(row.id) ?? []) {
        if (scopedArtistSet && !scopedArtistSet.has(claim.library_artist_id)) continue;
        if (keptScopeKeys.has(scopeFullKey(row.edition_id, claim.library_artist_id, claim.scope_type, claim.reason))) {
          continue;
        }
        claimsToRelease.push({
          libraryEditionId: row.id,
          libraryArtistId: claim.library_artist_id,
          scopeType: claim.scope_type,
        });
        releasedIdentitySet.add(`${row.id}:${claim.library_artist_id}:${claim.scope_type}`);
      }
    }

    const deselectedRowIds = automaticRows
      .filter((row) => !selectedReleaseIds.has(row.edition_id))
      .map((row) => row.id);

    const albumsToUpsert = sortedSelectedReleaseGroupIds.filter((releaseGroupId) => {
      const existing = existingAlbumByRgId.get(releaseGroupId);
      if (!existing) return true;
      return existing.locked === 0
        && ((existing.reason ?? null) !== "curation" || existing.curation_version !== input.curationVersion);
    });

    const editionsToUpsert: Array<{ editionId: number; isRep: number; reason: string }> = [];
    for (const editionId of sortedSelectedEditionIds) {
      const releaseGroupId = input.releaseGroupIdByReleaseId.get(editionId);
      const isRep = releaseGroupId != null && repMap.get(releaseGroupId) === editionId ? 1 : 0;
      const editionReason = input.reasonByEditionId?.get(editionId)
        ?? (isRep ? "curation_primary" : "curation_gap_fill");
      const existing = existingSelectedByEditionId.get(editionId);
      if (
        !existing
        || existing.representative !== isRep
        || existing.curation_version !== input.curationVersion
        || (existing.selection_mode === "auto" && (existing.reason ?? null) !== editionReason)
      ) {
        editionsToUpsert.push({ editionId, isRep, reason: editionReason });
      }
    }

    const repGroupsToUpdate: Array<[number, number]> = [];
    for (const [releaseGroupId, repEditionId] of repMap) {
      const currentReps = existingRepsByRgId.get(releaseGroupId);
      if (currentReps?.size === 1 && currentReps.has(repEditionId)) continue;
      repGroupsToUpdate.push([releaseGroupId, repEditionId]);
    }

    const scopesToInsert = input.scopes.filter((scope) => {
      const existingEdition = existingSelectedByEditionId.get(scope.editionId);
      if (!existingEdition) return true;
      const identity = `${existingEdition.id}:${scope.libraryArtistId}:${scope.scopeType}`;
      return !existingScopeIdentitySet.has(identity) || releasedIdentitySet.has(identity);
    });

    // For unscoped passes with no deselections, verify no orphaned empty auto
    // album needs retiring before skipping the write transaction.
    const hasEmptyAutoAlbum = deselectedRowIds.length === 0
      && scopedArtistIds === null
      && this.db.prepare(`
        SELECT 1
        FROM LibraryAlbums
        WHERE library_id = ? AND locked = 0 AND selection_mode = 'auto'
          AND NOT EXISTS (
            SELECT 1
            FROM LibraryEditions monitored_edition
            JOIN AlbumEditions edition ON edition.id = monitored_edition.edition_id
            WHERE monitored_edition.library_id = LibraryAlbums.library_id
              AND edition.release_group_id = LibraryAlbums.release_group_id
          )
        LIMIT 1
      `).get(input.libraryId) !== undefined;

    if (
      claimsToRelease.length === 0
      && deselectedRowIds.length === 0
      && albumsToUpsert.length === 0
      && editionsToUpsert.length === 0
      && repGroupsToUpdate.length === 0
      && scopesToInsert.length === 0
      && !hasEmptyAutoAlbum
    ) {
      return false;
    }

    this.db.transaction(() => {
      const affectedGroupsJson = jsonList([...affectedReleaseGroupIds]);

      // Write only what changed. Replacing a kept row would drop its chosen
      // plan and rebuild the search and track indexes for every track on it.
      if (claimsToRelease.length > 0) {
        const release = this.db.prepare(`
          DELETE FROM LibraryEditionScopes
          WHERE library_edition_id = ? AND library_artist_id = ? AND scope_type = ?
        `);
        for (const claim of claimsToRelease) {
          release.run(claim.libraryEditionId, claim.libraryArtistId, claim.scopeType);
        }
      }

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

      if (albumsToUpsert.length > 0) {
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
        for (const releaseGroupId of albumsToUpsert) {
          insertGroup.run(
            input.libraryId,
            releaseGroupId,
            "curation",
            input.curationVersion,
          );
        }
      }

      if (editionsToUpsert.length > 0) {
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
        for (const { editionId, isRep, reason } of editionsToUpsert) {
          insertRelease.run(
            input.libraryId,
            editionId,
            isRep,
            reason,
            input.curationVersion,
          );
        }
      }

      // An Album row exists because at least one of its Editions is monitored.
      // Retire an automatic album only once none of its editions remain (after
      // replacement editions have been inserted so switching editions within an
      // album keeps its LibraryAlbums row intact). A locked album is a user
      // decision and stays even if its editions leave.
      if (deselectedRowIds.length > 0 || hasEmptyAutoAlbum) {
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
      }

      // Explicit update of representative flag for every selected release group
      if (repGroupsToUpdate.length > 0) {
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
        for (const [releaseGroupId, repEditionId] of repGroupsToUpdate) {
          updateRepresentative.run(repEditionId, input.libraryId, releaseGroupId, repEditionId);
        }
      }

      // The main edition left, and another artist or the user still has one of the same album.
      if (deselectedRowIds.length > 0) {
        this.db.prepare(`
          UPDATE LibraryEditions
          SET representative = 1, updated_at = CURRENT_TIMESTAMP
          WHERE id IN (
            SELECT MIN(remaining.id)
            FROM LibraryEditions remaining
            JOIN AlbumEditions edition ON edition.id = remaining.edition_id
            WHERE remaining.library_id = ?
              AND edition.release_group_id IN ${SQL_JSON_LIST}
            GROUP BY edition.release_group_id
            HAVING MAX(remaining.representative) = 0
          )
        `).run(input.libraryId, affectedGroupsJson);
      }

      if (scopesToInsert.length > 0) {
        const insertScope = this.db.prepare(`
          INSERT OR IGNORE INTO LibraryEditionScopes (
            library_edition_id, library_artist_id, scope_type, reason
          )
          SELECT id, ?, ?, ? FROM LibraryEditions WHERE library_id = ? AND edition_id = ?
        `);
        for (const scope of scopesToInsert) {
          insertScope.run(scope.libraryArtistId, scope.scopeType, scope.reason ?? null, input.libraryId, scope.editionId);
        }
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
    return true;
  }
}
