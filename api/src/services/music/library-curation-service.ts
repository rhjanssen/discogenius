import type Database from "better-sqlite3";
import { jsonList, SQL_JSON_LIST } from "../../utils/sql-id-list.js";
import { getConfigSection } from "../config/config.js";
import {
  comparePrimaryEditionCandidates,
  makesEditionRedundant,
  markFlattenedMasters,
  curateLibraryReleases,
  DEFAULT_COMPILATION_POLICY,
  editionTitleMatchesAlbum,
  isCompilation,
  selectPlainLidarrEditions,
  type CanonicalMediumKind,
  type CurationEditionCandidate,
  type CurationEditionDecision,
  type CurationEditionRole,
  type CurationSelectionReason,
  type LibraryCurationResult,
} from "./library-curation-planner.js";
import {
  LibraryCurationRepository,
  type LibraryReleaseScopeInput,
  type LibraryScopeType,
} from "./library-curation-repository.js";
import { AcquisitionPlanningService } from "./acquisition-planning-service.js";
import { loadCoverageUnitsForRecordings, loadDeliveredRecordings } from "./coverage-identity-repository.js";
import type { CreditedScope } from "../../contracts/config.js";
import { PROVIDER_TRACK_MATCHER_VERSION } from "./provider-track-matcher.js";
import {
  excludedEditionIds,
  excludedRecordingIds,
  excludedReleaseGroupIds,
  syncCurationOutcomes,
} from "./library-user-decisions.js";
import { createCurationPhaseTimer } from "./curation-profile.js";
import { editionMixFormat, editionRendition, renditionPreferenceRank } from "./rendition-policy.js";
import { mapRecordingsToCoverageUnits } from "./recording-coverage-units.js";
import {
  planExplicitPreferenceRank,
  type PlanExplicitContent,
} from "./acquisition-plan-optimizer.js";
import {
  getMusicBrainzReleaseGroupIncludeDecision,
  isReleaseStatusIncluded,
  parseMusicBrainzSecondaryTypes,
  releaseStatusPreferenceRank,
} from "../metadata/musicbrainz-release-group-filter.js";

interface LibraryPolicyRow {
  id: number;
  allowed_source_formats: string;
}

interface LibraryArtistRow {
  library_artist_id: number;
  artist_id: number;
  credited_scope: CreditedScope;
  policy: "all" | "new" | "none";
}

interface ReleaseRow {
  edition_id: number;
  release_group_id: number;
  primary_artist_id: number;
  primary_type: string | null;
  secondary_types: string | null;
  status: string | null;
  country: string | null;
  date: string | null;
  media_count: number | null;
  media: string | null;
  title: string;
  disambiguation: string | null;
  album_title: string;
}

interface ScopedCurationSelection {
  libraryArtistId: number;
  editionId: number;
  releaseGroupId: number;
  role: CurationEditionRole;
  reason: CurationSelectionReason;
  contributedUnitIds: number[];
  scopeTypes: LibraryScopeType[];
}

/**
 * Split ids into batches small enough for SQLite's parameter limit (999 by
 * default). Scoped passes bind their edition set into `IN (…)` lists, and a
 * library with a few thousand candidate editions would otherwise fail on the
 * bind rather than on anything meaningful.
 */
function chunked<T>(items: readonly T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    batches.push(items.slice(start, start + size));
  }
  return batches;
}

function releaseTypeRankFor(primaryType: string | null): number {
  switch (String(primaryType || "").trim().toLowerCase()) {
    case "album":
      return 0;
    case "ep":
      return 1;
    case "single":
      return 2;
    case "broadcast":
      return 3;
    default:
      return 4;
  }
}

export interface EvaluatedEditionPlanSummary {
  viable: boolean;
  bestPlan: {
    explicit_content: string;
    quality_rank: number;
    dynamics_db: number | null;
  } | null;
  sourceItemByRecording: Map<number, number>;
}

interface CurationInput {
  libraryId: number;
  providerPriority: string[];
  curationVersion: number;
  /** Curate only these LibraryArtists. Omit for the whole library. */
  scope?: { libraryArtistIds: readonly number[] };
  /** Plan summaries from `evaluateCandidatePlansAsync`. Omit to evaluate here. */
  precomputedPlans?: ReadonlyMap<number, EvaluatedEditionPlanSummary>;
}

const UNMONITORED_PLAN_SQL = `NOT EXISTS (
  SELECT 1 FROM LibraryEditions monitored
  WHERE monitored.library_id = plan.library_id AND monitored.edition_id = plan.edition_id
)`;

/** Everything `applyCuration` needs to write one decision. */
export interface CurationPass {
  libraryId: number;
  curationVersion: number;
  result: LibraryCurationResult;
  releaseGroupIdByReleaseId: ReadonlyMap<number, number>;
  scopes: readonly LibraryReleaseScopeInput[];
  reasonByEditionId: ReadonlyMap<number, string>;
  scopedLibraryArtistIds?: readonly number[];
  evaluatedEditionIds: readonly number[];
  userDecisions: string;
  staleFileEditionIds: ReadonlySet<number>;
  /** Albums not chosen that were monitored, or whose songs are all on chosen ones; null while automatic curation is off. */
  replaceableReleaseGroups: ReadonlyArray<{ releaseGroupId: number; replacementTitle: string | null }> | null;
  /** Every album this pass could choose, so a mark that no longer holds goes. */
  candidateReleaseGroupIds: readonly number[];
}

export class LibraryCurationService {
  private readonly repository: LibraryCurationRepository;

  constructor(
    private readonly db: Database.Database,
    private readonly acquisitionPlanning: AcquisitionPlanningService = new AcquisitionPlanningService(db),
  ) {
    this.repository = new LibraryCurationRepository(db);
  }

  /** The editions this pass evaluates: every candidate edition of the scoped
   * library artists whose release type the filtering settings include. */
  private selectCandidateEditions(
    input: { libraryId: number; scope?: { libraryArtistIds: readonly number[] } },
    filtering: ReturnType<typeof getConfigSection<"filtering">>,
  ): {
    scopedArtistIds: number[] | null;
    libraryArtists: LibraryArtistRow[];
    candidateScopes: Map<number, LibraryReleaseScopeInput[]>;
    evaluatedEditions: ReleaseRow[];
    chosenReleaseGroupIds: Set<number>;
  } | null {
    const scopedArtistIds = input.scope
      ? [...new Set(input.scope.libraryArtistIds)].sort((a, b) => a - b)
      : null;
    if (scopedArtistIds && scopedArtistIds.length === 0) {
      return null;
    }
    const artistFilterSql = scopedArtistIds
      ? ` AND library_artist.id IN (${scopedArtistIds.map(() => "?").join(",")})`
      : "";
    const artistFilterParams = scopedArtistIds ?? [];

    const libraryArtists = this.db.prepare(`
      SELECT
        library_artist.id AS library_artist_id,
        managed.id AS artist_id,
        library_artist.credited_scope,
        library_artist.policy
      FROM LibraryArtists library_artist
      JOIN ArtistMetadata managed ON managed.id = library_artist.artist_metadata_id
      WHERE library_artist.library_id = ?${artistFilterSql}
      ORDER BY library_artist.id
    `).all(input.libraryId, ...artistFilterParams) as LibraryArtistRow[];

    // Policy none: only the albums the user chose count. Policy new: also what
    // is already here, and what came out since the artist was added.
    const counts = (releaseGroupId: string) => `(library_artist.policy = 'all' OR EXISTS (
      SELECT 1 FROM LibraryAlbums present
      WHERE present.library_id = library_artist.library_id AND present.release_group_id = ${releaseGroupId}
        AND (library_artist.policy = 'new' OR present.decision = 'user')
    ) OR (library_artist.policy = 'new' AND EXISTS (
      SELECT 1 FROM Albums newer
      WHERE newer.id = ${releaseGroupId} AND newer.first_release_date >= date(library_artist.added_at)
    )))`;
    const candidateScopes = new Map<number, LibraryReleaseScopeInput[]>();
    if (libraryArtists.length > 0) {
      const hasReleaseCreditScope = libraryArtists.some(
        (artist) => artist.credited_scope === "release_credit" || artist.credited_scope === "release_and_track_credit",
      );
      const hasTrackCreditScope = libraryArtists.some(
        (artist) => artist.credited_scope === "release_and_track_credit",
      );
      const branches: string[] = [
        `SELECT DISTINCT
          release.id AS edition_id,
          library_artist.id AS library_artist_id,
          'primary' AS scope_type
        FROM LibraryArtists library_artist
        JOIN ArtistMetadata managed ON managed.id = library_artist.artist_metadata_id
        JOIN Albums release_group ON release_group.artist_metadata_id = managed.id
        JOIN AlbumEditions release ON release.release_group_id = release_group.id
        WHERE library_artist.library_id = ?${artistFilterSql} AND ${counts("release_group.id")}`,
        `SELECT DISTINCT
          release.id,
          library_artist.id,
          'primary'
        FROM LibraryArtists library_artist
        JOIN ArtistMetadata managed ON managed.id = library_artist.artist_metadata_id
        JOIN ReleaseGroupArtistCredits credit
          ON credit.artist_id = managed.id AND credit.ordinal = 0
        JOIN AlbumEditions release ON release.release_group_id = credit.release_group_id
        WHERE library_artist.library_id = ?${artistFilterSql} AND ${counts("credit.release_group_id")}`,
      ];
      const params: unknown[] = [
        input.libraryId, ...artistFilterParams,
        input.libraryId, ...artistFilterParams,
      ];
      if (hasReleaseCreditScope) {
        branches.push(`SELECT DISTINCT
          credit.edition_id,
          library_artist.id,
          'release_credit'
        FROM LibraryArtists library_artist
        JOIN ArtistMetadata managed ON managed.id = library_artist.artist_metadata_id
        JOIN ReleaseArtistCredits credit ON credit.artist_id = managed.id
        WHERE library_artist.library_id = ?
          AND library_artist.credited_scope IN ('release_credit', 'release_and_track_credit')${artistFilterSql}
          AND ${counts("(SELECT release_group_id FROM AlbumEditions WHERE id = credit.edition_id)")}`);
        params.push(input.libraryId, ...artistFilterParams);
      }
      if (hasTrackCreditScope) {
        branches.push(`SELECT DISTINCT
          track.album_edition_id,
          library_artist.id,
          'track_credit'
        FROM LibraryArtists library_artist
        JOIN ArtistMetadata managed ON managed.id = library_artist.artist_metadata_id
        JOIN TrackArtistCredits credit ON credit.artist_id = managed.id
        JOIN Tracks track ON track.id = credit.track_id
        WHERE library_artist.library_id = ?
          AND library_artist.credited_scope = 'release_and_track_credit'${artistFilterSql}
          AND ${counts("(SELECT release_group_id FROM AlbumEditions WHERE id = track.album_edition_id)")}`);
        params.push(input.libraryId, ...artistFilterParams);
      }
      const scopeRows = this.db.prepare(branches.join("\nUNION\n")).all(...params) as Array<{
        edition_id: number;
        library_artist_id: number;
        scope_type: LibraryScopeType;
      }>;
      for (const row of scopeRows) {
        const scopes = candidateScopes.get(row.edition_id) || [];
        scopes.push({
          editionId: row.edition_id,
          libraryArtistId: row.library_artist_id,
          scopeType: row.scope_type,
          reason: `canonical_${row.scope_type}`,
        });
        candidateScopes.set(row.edition_id, scopes);
      }
    }

    // Only editions that are somebody's candidate can be selected, so those are
    // the only ones worth reading. This used to load every AlbumEdition in the
    // database on every pass, including editions of artists no library monitors.
    const candidateEditionIds = [...candidateScopes.keys()];
    const releases = candidateEditionIds.length === 0
      ? []
      : (chunked(candidateEditionIds, 800).flatMap((chunk) => this.db.prepare(`
          SELECT
            release.id AS edition_id,
            release.release_group_id,
            release_group.artist_metadata_id AS primary_artist_id,
            release_group.primary_type,
            release_group.secondary_types,
            release.status,
            release.country,
            release.date,
            release.media_count,
            release.media,
            release.title,
            release.disambiguation,
            release_group.title AS album_title,
            chosen.decision IS 'user' AS chosen
          FROM AlbumEditions release
          JOIN Albums release_group ON release_group.id = release.release_group_id
          LEFT JOIN LibraryAlbums chosen
            ON chosen.library_id = ? AND chosen.release_group_id = release_group.id
          WHERE release.id IN (${chunk.map(() => "?").join(",")})
        `).all(input.libraryId, ...chunk) as Array<ReleaseRow & { chosen: 0 | 1 }>))
        .sort((left, right) =>
          left.release_group_id - right.release_group_id || left.edition_id - right.edition_id);

    // An album the user chose counts whatever its release type.
    const chosenReleaseGroupIds = new Set(releases
      .filter((release) => release.chosen)
      .map((release) => release.release_group_id));
    const evaluatedEditions = releases.filter((release) => {
      if (chosenReleaseGroupIds.has(release.release_group_id)) return true;
      const { include } = getMusicBrainzReleaseGroupIncludeDecision(
        { primary_type: release.primary_type, secondary_types: release.secondary_types },
        filtering,
      );
      return include;
    });
    return { scopedArtistIds, libraryArtists, candidateScopes, evaluatedEditions, chosenReleaseGroupIds };
  }

  /**
   * Curate a library, either whole or for named artists.
   *
   * Curation is a *library* decision — selecting one Edition of an album can
   * make a whole other Release Group redundant — but the optimiser has always
   * run once per LibraryArtist over that artist's own candidates, so an
   * artist's decisions never depended on another artist's. Everything before
   * the optimiser was library-wide anyway: it read every AlbumEdition in the
   * database and re-planned every one of them.
   *
   * That is why "curate this artist" cost the same as curating everything.
   * Three CurateArtist commands sat at 10% for twenty-five minutes with the
   * oldest heartbeat 294s into a 300s lease, and one of them was a
   * single-album artist. The work was never proportional to the artist.
   *
   * `scope` narrows the inputs to the same set the optimiser was going to use.
   * Unscoped is unchanged: every monitored artist in the library, which is what
   * ApplyCuration and the settings-change rebuild still want.
   */
  /**
   * Read-only evaluation of candidate editions' plans in memory.
   *
   * Never persists `AcquisitionPlans` for unselected editions: editions with no
   * accepted track matches are skipped in one batch query, and matched editions
   * are evaluated read-only. Only editions curation actually selects get
   * persisted plans afterwards.
   */
  evaluateCandidatePlans(input: {
    libraryId: number;
    editionIds: readonly number[];
    providerPriority: readonly string[];
  }): Map<number, EvaluatedEditionPlanSummary> {
    const result = new Map<number, EvaluatedEditionPlanSummary>();
    const matchedIds = AcquisitionPlanningService.editionIdsWithAcceptedMatches(this.db, input.editionIds);
    for (const editionId of matchedIds) {
      const evaluated = this.acquisitionPlanning.evaluate({
        libraryId: input.libraryId,
        editionId,
        providerPriority: input.providerPriority,
        fillHoles: false,
      });
      result.set(editionId, {
        viable: evaluated.viable,
        bestPlan: evaluated.bestPlan,
        sourceItemByRecording: evaluated.sourceItemByRecording,
      });
    }
    return result;
  }

  /** Cooperative async variant of `evaluateCandidatePlans` that yields between batches outside the write gate. */
  async evaluateCandidatePlansAsync(input: {
    libraryId: number;
    editionIds: readonly number[];
    providerPriority: readonly string[];
    yieldToEventLoop?: () => Promise<void>;
  }): Promise<Map<number, EvaluatedEditionPlanSummary>> {
    const yieldFn = input.yieldToEventLoop ?? (() => new Promise<void>((resolve) => setImmediate(resolve)));
    const result = new Map<number, EvaluatedEditionPlanSummary>();
    const matchedIds = [...AcquisitionPlanningService.editionIdsWithAcceptedMatches(this.db, input.editionIds)];
    for (let i = 0; i < matchedIds.length; i += 1) {
      const editionId = matchedIds[i];
      const evaluated = this.acquisitionPlanning.evaluate({
        libraryId: input.libraryId,
        editionId,
        providerPriority: input.providerPriority,
        fillHoles: false,
      });
      result.set(editionId, {
        viable: evaluated.viable,
        bestPlan: evaluated.bestPlan,
        sourceItemByRecording: evaluated.sourceItemByRecording,
      });
      if ((i + 1) % 25 === 0) {
        await yieldFn();
      }
    }
    return result;
  }

  /** Plans of evaluated editions that this pass left unmonitored. */
  unselectedPlanIds(pass: CurationPass): number[] {
    const selected = new Set(pass.result.selectedEditionIds);
    return this.db.prepare(`
      SELECT plan.id FROM AcquisitionPlans plan
      WHERE plan.library_id = ? AND plan.edition_id IN ${SQL_JSON_LIST} AND ${UNMONITORED_PLAN_SQL}
    `).pluck().all(
      pass.libraryId, jsonList(pass.evaluatedEditionIds.filter((id) => !selected.has(id))),
    ) as number[];
  }

  /** Delete one such plan, unless its edition became monitored or a download uses it. */
  discardUnselectedPlan(planId: number): void {
    this.db.prepare(`
      DELETE FROM AcquisitionPlans AS plan
      WHERE plan.id = ? AND ${UNMONITORED_PLAN_SQL}
        AND NOT EXISTS (SELECT 1 FROM DownloadQueue waiting WHERE waiting.plan_id = plan.id)
        AND NOT EXISTS (
          SELECT 1 FROM commands command
          WHERE command.status IN ('queued', 'started')
            AND CAST(json_extract(command.payload, '$.acquisitionPlanId') AS INTEGER) = plan.id
        )
    `).run(planId);
  }

  /** Until a service was looked up, what it has is unknown, and wanting an album must not wait for that. */
  private anyServiceLookedUp(): boolean {
    return this.db.prepare("SELECT 1 FROM ProviderEditionMatches LIMIT 1").get() !== undefined;
  }

  /** The user's decisions and settings a curation decision was based on. */
  private userDecisions(libraryId: number): string {
    const rows = [
      "SELECT release_group_id, locked FROM LibraryAlbums WHERE library_id = ? AND (locked = 1 OR decision = 'user') ORDER BY 1",
      "SELECT edition_id, representative FROM LibraryEditions WHERE library_id = ? AND selection_mode = 'manual' ORDER BY 1",
      "SELECT id, credited_scope, policy FROM LibraryArtists WHERE library_id = ? ORDER BY 1",
      "SELECT enabled, quality_profile_id FROM Libraries WHERE id = ?",
    ].map((sql) => this.db.prepare(sql).raw().all(libraryId));
    return JSON.stringify([
      rows,
      [...excludedReleaseGroupIds(this.db, libraryId)].sort(),
      [...excludedEditionIds(this.db, libraryId)].sort(),
      getConfigSection("filtering"),
    ]);
  }

  /**
   * Whether a decision still fits the database. It was made without the write
   * gate, so meanwhile the user may have chosen something else, an import may
   * have added files, or a refresh may have removed or moved an edition.
   */
  isCurrent(pass: CurationPass): boolean {
    if (pass.userDecisions !== this.userDecisions(pass.libraryId)) return false;
    if (pass.result.selectedEditionIds.length > 0) {
      const groups = new Map((this.db.prepare(`SELECT id, release_group_id FROM AlbumEditions WHERE id IN ${SQL_JSON_LIST}`)
        .raw().all(jsonList(pass.result.selectedEditionIds)) as Array<[number, number]>));
      if (pass.result.selectedEditionIds.some((id) => groups.get(id) !== pass.releaseGroupIdByReleaseId.get(id))) return false;
    }
    return !this.hasUnexpectedStaleFileEdition(
      pass.libraryId,
      pass.scopedLibraryArtistIds ? pass.evaluatedEditionIds : null,
      pass.staleFileEditionIds,
    );
  }

  /**
   * Cheap indexed existence check used inside `"curation:audio-library"`:
   * drives from monitored automatic editions (unique index on `(library_id, edition_id)`),
   * skips entirely when the scoped candidate set is empty or already accounted for,
   * and exits at the first unexpected stale file edition.
   */
  private hasUnexpectedStaleFileEdition(
    libraryId: number,
    editionIds: readonly number[] | null,
    knownStaleEditionIds: ReadonlySet<number>,
  ): boolean {
    if (editionIds !== null) {
      const uncheckedIds = editionIds.filter((id) => !knownStaleEditionIds.has(id));
      if (uncheckedIds.length === 0) return false;
      return this.db.prepare(`
        SELECT 1
        FROM LibraryEditions monitored
        WHERE monitored.library_id = ?
          AND monitored.selection_mode = 'auto'
          AND monitored.edition_id IN ${SQL_JSON_LIST}
          AND EXISTS (
            SELECT 1
            FROM TrackFiles file
            WHERE file.album_edition_id = monitored.edition_id
              AND file.library_id = monitored.library_id
          )
          AND EXISTS (
            SELECT 1
            FROM Tracks track
            JOIN ProviderTrackMatches match
              ON match.track_id = track.id
             AND match.match_state = 'accepted'
             AND match.decision_source = 'automatic'
             AND match.matcher_version < ?
            WHERE track.album_edition_id = monitored.edition_id
          )
        LIMIT 1
      `).get(libraryId, jsonList(uncheckedIds), PROVIDER_TRACK_MATCHER_VERSION) !== undefined;
    }
    const knownStaleIds = Array.from(knownStaleEditionIds);
    const excludeKnownSql = knownStaleIds.length > 0
      ? ` AND monitored.edition_id NOT IN ${SQL_JSON_LIST}`
      : "";
    const params = knownStaleIds.length > 0
      ? [libraryId, jsonList(knownStaleIds), PROVIDER_TRACK_MATCHER_VERSION]
      : [libraryId, PROVIDER_TRACK_MATCHER_VERSION];
    return this.db.prepare(`
      SELECT 1
      FROM LibraryEditions monitored
      WHERE monitored.library_id = ?
        AND monitored.selection_mode = 'auto'${excludeKnownSql}
        AND EXISTS (
          SELECT 1
          FROM TrackFiles file
          WHERE file.album_edition_id = monitored.edition_id
            AND file.library_id = monitored.library_id
        )
        AND EXISTS (
          SELECT 1
          FROM Tracks track
          JOIN ProviderTrackMatches match
            ON match.track_id = track.id
           AND match.match_state = 'accepted'
           AND match.decision_source = 'automatic'
           AND match.matcher_version < ?
          WHERE track.album_edition_id = monitored.edition_id
        )
      LIMIT 1
    `).get(...params) !== undefined;
  }

  /**
   * File-owning automatic editions whose accepted matches predate the current
   * matcher. `editionIds` null means the whole library; drives from indexed
   * `LibraryEditions` so TrackFiles is never scanned once per file.
   */
  private staleFileEditions(libraryId: number, editionIds: readonly number[] | null): Array<{
    edition_id: number;
    release_group_id: number;
    title: string;
  }> {
    if (editionIds !== null && editionIds.length === 0) {
      return [];
    }
    return this.db.prepare(`
      SELECT monitored.edition_id AS edition_id,
             edition.release_group_id AS release_group_id,
             edition.title AS title
      FROM LibraryEditions monitored
      JOIN AlbumEditions edition ON edition.id = monitored.edition_id
      WHERE monitored.library_id = ?
        AND monitored.selection_mode = 'auto'
        ${editionIds ? `AND monitored.edition_id IN ${SQL_JSON_LIST}` : ""}
        AND EXISTS (
          SELECT 1
          FROM TrackFiles file
          WHERE file.album_edition_id = monitored.edition_id
            AND file.library_id = monitored.library_id
        )
        AND EXISTS (
          SELECT 1
          FROM Tracks track
          JOIN ProviderTrackMatches match
            ON match.track_id = track.id
           AND match.match_state = 'accepted'
           AND match.decision_source = 'automatic'
           AND match.matcher_version < ?
          WHERE track.album_edition_id = monitored.edition_id
        )
    `).all(
      libraryId,
      ...(editionIds ? [jsonList(editionIds)] : []),
      PROVIDER_TRACK_MATCHER_VERSION,
    ) as Array<{ edition_id: number; release_group_id: number; title: string }>;
  }

  /** The songs that name this artist. */
  private unitsOfArtist(artistId: number, unitByRecording: ReadonlyMap<number, number>): Set<number> {
    return mapRecordingsToCoverageUnits(this.db.prepare(`
      SELECT id FROM Recordings WHERE artist_metadata_id = @artistId
      UNION SELECT recording_id FROM RecordingArtistCredits WHERE artist_id = @artistId
      UNION SELECT track.recording_id FROM TrackArtistCredits credit
        JOIN Tracks track ON track.id = credit.track_id
        WHERE credit.artist_id = @artistId AND track.recording_id IS NOT NULL
    `).pluck().all({ artistId }) as number[], unitByRecording);
  }

  /**
   * Albums whose songs of this artist are all on other chosen albums, and that would stay only for songs of
   * somebody else which that artist already brings in. One solo song of Michael Jackson is no reason to keep a
   * collection of The Jackson 5. Only the artist of a song counts: an album that brings an own song never goes here,
   * so the song stays whatever the order of the artists.
   */
  private dropAlbumsForSongsOfOthers(
    libraryId: number,
    selections: ScopedCurationSelection[],
    candidates: readonly CurationEditionCandidate[],
    unitByRecording: ReadonlyMap<number, number>,
    ownUnitsByArtist: ReadonlyMap<number, ReadonlySet<number>>,
    chosenReleaseGroupIds: ReadonlySet<number>,
    passArtistIds: readonly number[],
  ): void {
    const candidateById = new Map(candidates.map((candidate) => [candidate.editionId, candidate]));
    const suspects = new Map<string, { of: (selection: ScopedCurationSelection) => boolean; units: Set<number> }>();
    for (const { libraryArtistId, releaseGroupId } of selections) {
      const key = `${libraryArtistId}:${releaseGroupId}`;
      const ownUnits = ownUnitsByArtist.get(libraryArtistId);
      if (!ownUnits || suspects.has(key) || chosenReleaseGroupIds.has(releaseGroupId)) continue;
      const of = (selection: ScopedCurationSelection) =>
        selection.libraryArtistId === libraryArtistId && selection.releaseGroupId === releaseGroupId;
      const editions = selections.filter(of);
      const units = new Set(editions.flatMap((selection) => selection.contributedUnitIds));
      if (units.size > 0 && ![...units].some((unitId) => ownUnits.has(unitId)) && editions.every(({ editionId }) => {
        const candidate = candidateById.get(editionId)!;
        return !candidate.protected && [...candidate.attainableUnitIds].some((unitId) => ownUnits.has(unitId));
      })) suspects.set(key, { of, units });
    }
    if (suspects.size === 0) return;

    const wanted = new Set([...suspects.values()].flatMap(({ units }) => [...units]));
    const recordingIds = [...unitByRecording].filter(([, unitId]) => wanted.has(unitId)).map(([recordingId]) => recordingId);
    const planned = this.db.prepare(`
      SELECT DISTINCT edition.release_group_id, track.recording_id, track_match.provider_track_item_id AS item_id
      FROM Tracks track
      JOIN LibraryEditions monitored ON monitored.edition_id = track.album_edition_id AND monitored.library_id = ?
      JOIN AlbumEditions edition ON edition.id = monitored.edition_id
      JOIN AcquisitionPlans plan
        ON plan.library_id = monitored.library_id AND plan.edition_id = monitored.edition_id AND plan.state = 'current'
      JOIN AcquisitionPlanTracks planned ON planned.plan_id = plan.id AND planned.track_id = track.id
      JOIN ProviderTrackMatches track_match ON track_match.id = planned.provider_track_match_id
      WHERE track.recording_id IN ${SQL_JSON_LIST}
        AND EXISTS (
          SELECT 1 FROM LibraryEditionScopes scope
          JOIN LibraryArtists artist ON artist.id = scope.library_artist_id
          WHERE scope.library_edition_id = monitored.id AND artist.id NOT IN ${SQL_JSON_LIST}
            AND (
              EXISTS (SELECT 1 FROM Recordings recording
                WHERE recording.id = track.recording_id AND recording.artist_metadata_id = artist.artist_metadata_id)
              OR EXISTS (SELECT 1 FROM RecordingArtistCredits credit
                WHERE credit.recording_id = track.recording_id AND credit.artist_id = artist.artist_metadata_id)
              OR EXISTS (SELECT 1 FROM TrackArtistCredits credit
                WHERE credit.track_id = track.id AND credit.artist_id = artist.artist_metadata_id)
            )
        )
    `).all(libraryId, jsonList(recordingIds), jsonList(passArtistIds)) as Array<{
      release_group_id: number; recording_id: number; item_id: number;
    }>;
    const matched = this.db.prepare(`
      SELECT recording_id, provider_track_item_id FROM ProviderTrackMatches
      WHERE match_state = 'accepted' AND recording_id IS NOT NULL AND provider_track_item_id IN ${SQL_JSON_LIST}
    `).raw().all(jsonList(planned.map((row) => row.item_id))) as Array<[number, number]>;
    const delivered = loadDeliveredRecordings(this.db, matched.map((match) => new Map([match])));
    const plannedByOthers = planned.map((row) => ({
      releaseGroupId: row.release_group_id,
      unitId: unitByRecording.get(delivered.get(row.item_id) ?? row.recording_id),
    }));

    for (const { of, units } of suspects.values()) {
      const [suspect] = selections.filter(of);
      const others = selections.filter((selection) => selection.libraryArtistId !== suspect.libraryArtistId
        && selection.releaseGroupId !== suspect.releaseGroupId);
      if ([...units].every((unitId) =>
        plannedByOthers.some((row) => row.unitId === unitId && row.releaseGroupId !== suspect.releaseGroupId)
        || others.some(({ editionId, libraryArtistId }) => ownUnitsByArtist.get(libraryArtistId)?.has(unitId)
          && candidateById.get(editionId)!.attainableUnitIds.has(unitId)))) {
        selections.splice(0, selections.length, ...selections.filter((selection) => !of(selection)));
      }
    }
  }

  /**
   * On a compilation only the artist's own songs count. One duet on "The Very
   * Best of Cher" is no reason to want the other twenty songs of Cher. An
   * artist on the cover is on all of it, except the songs of somebody else on
   * the cover: MusicBrainz often credits only the composer where an orchestra
   * plays, and a DJ mix is the work of who mixed it.
   */
  private countOwnSongsOnly(
    artist: LibraryArtistRow,
    candidates: readonly CurationEditionCandidate[],
    scopes: ReadonlyMap<number, readonly LibraryReleaseScopeInput[]>,
    chosenReleaseGroupIds: ReadonlySet<number>,
    unitByRecording: ReadonlyMap<number, number>,
    ownUnits: ReadonlySet<number>,
  ): CurationEditionCandidate[] {
    const songsOfOthersOnTheCover = this.db.prepare(`
      SELECT track.recording_id
      FROM ReleaseArtistCredits cover
      JOIN Tracks track ON track.album_edition_id = cover.edition_id
      JOIN TrackArtistCredits credit ON credit.track_id = track.id AND credit.artist_id = cover.artist_id
      WHERE cover.edition_id = ? AND cover.artist_id <> ? AND track.recording_id IS NOT NULL
    `).pluck();
    return candidates.map((candidate) => {
      if (!isCompilation(candidate) || candidate.protected || chosenReleaseGroupIds.has(candidate.releaseGroupId)) return candidate;
      const units = [...candidate.attainableUnitIds];
      const credited = units.filter((unitId) => ownUnits.has(unitId));
      let own = new Set(credited);
      if (scopes.get(candidate.editionId)?.some((scope) =>
        scope.libraryArtistId === artist.library_artist_id && scope.scopeType !== "track_credit")) {
        // "Mozart; London Symphony Orchestra" may name the orchestra on none of its tracks.
        if (credited.length === 0) return candidate;
        const others = mapRecordingsToCoverageUnits(
          songsOfOthersOnTheCover.all(candidate.editionId, artist.artist_id) as number[],
          unitByRecording,
        );
        own = new Set(units.filter((unitId) => ownUnits.has(unitId) || !others.has(unitId)));
      }
      return {
        ...candidate,
        attainableUnitIds: own,
        unwantedUnitCount: (candidate.unwantedUnitCount ?? 0) + units.length - own.size,
      };
    });
  }

  /** Work out what this pass would monitor. Reads only, so it needs no write gate. */
  decideCuration(input: CurationInput): CurationPass | null {
    const library = this.db.prepare(`
      SELECT library.id, quality.allowed_source_formats
      FROM Libraries library
      LEFT JOIN quality_profiles quality ON quality.id = library.quality_profile_id
      WHERE library.id = ?
    `).get(input.libraryId) as LibraryPolicyRow | undefined;
    if (!library) throw new Error(`Library ${input.libraryId} does not exist`);
    const timer = createCurationPhaseTimer();
    const userDecisions = this.userDecisions(input.libraryId);

    const filtering = getConfigSection("filtering");
    const requireProviderAvailability = filtering.require_provider_availability !== false
      && this.anyServiceLookedUp();
    const selection = this.selectCandidateEditions(input, filtering);
    if (!selection) {
      return null;
    }
    const { scopedArtistIds, libraryArtists, candidateScopes, evaluatedEditions, chosenReleaseGroupIds } = selection;
    const evaluatedEditionIds = evaluatedEditions.map((release) => release.edition_id);
    const evaluatedReleaseGroupIds = [...new Set(evaluatedEditions.map((release) => release.release_group_id))];

    const preferExplicit = filtering.prefer_explicit !== false;

    const protectionRows = evaluatedReleaseGroupIds.length === 0
      ? []
      : chunked(evaluatedReleaseGroupIds, 800).flatMap((chunk) => this.db.prepare(`
          SELECT
            monitored_edition.edition_id,
            edition.release_group_id,
            COALESCE(library_album.locked, 0) AS locked,
            monitored_edition.selection_mode,
            monitored_edition.representative
          FROM LibraryEditions monitored_edition
          JOIN AlbumEditions edition ON edition.id = monitored_edition.edition_id
          LEFT JOIN LibraryAlbums library_album
            ON library_album.library_id = monitored_edition.library_id
           AND library_album.release_group_id = edition.release_group_id
          WHERE monitored_edition.library_id = ?
            AND edition.release_group_id IN (${chunk.map(() => "?").join(",")})
            AND (COALESCE(library_album.locked, 0) = 1
                 OR monitored_edition.selection_mode = 'manual')
        `).all(input.libraryId, ...chunk) as Array<{
          edition_id: number;
          release_group_id: number;
          locked: number;
          selection_mode: string;
          representative: number;
        }>);

    // The album lock protects the album row. Only a manual edition is frozen.
    const manualEditionIds = new Set(
      protectionRows.filter((row) => row.selection_mode === "manual").map((row) => row.edition_id),
    );
    const existingRepresentativeEditionIdByReleaseGroup = new Map<number, number>();
    for (const row of protectionRows) {
      if (row.representative === 1) {
        existingRepresentativeEditionIdByReleaseGroup.set(row.release_group_id, row.edition_id);
      }
    }

    for (const chunk of chunked(evaluatedReleaseGroupIds, 800)) {
      for (const row of this.db.prepare(`
        SELECT edition.release_group_id AS release_group_id, monitored.edition_id AS edition_id
        FROM LibraryEditions monitored
        JOIN AlbumEditions edition ON edition.id = monitored.edition_id
        WHERE monitored.library_id = ?
          AND monitored.representative = 1
          AND edition.release_group_id IN (${chunk.map(() => "?").join(",")})
      `).all(input.libraryId, ...chunk) as Array<{ release_group_id: number; edition_id: number }>) {
        if (!existingRepresentativeEditionIdByReleaseGroup.has(row.release_group_id)) {
          existingRepresentativeEditionIdByReleaseGroup.set(row.release_group_id, row.edition_id);
        }
      }
    }

    // Evaluate candidate plans read-only in memory — never persist
    // AcquisitionPlans for the ~97% of candidate editions curation does not
    // select. Selected editions get persisted plans after the decision lands.
    const planSummaries = input.precomputedPlans
      ?? timer.phase("evaluate-candidate-plans", () => this.evaluateCandidatePlans({
        libraryId: input.libraryId,
        editionIds: evaluatedEditionIds,
        providerPriority: input.providerPriority,
      }));

    const viableEditionIds = new Set<number>();
    const bestPlanByEdition = new Map<number, {
      explicit_content: string;
      quality_rank: number;
      dynamics_db: number | null;
    }>();
    const sourceItemsByEdition = new Map<number, Map<number, number>>();
    for (const editionId of evaluatedEditionIds) {
      const summary = planSummaries.get(editionId);
      if (!summary) continue;
      if (summary.viable) viableEditionIds.add(editionId);
      if (summary.bestPlan) bestPlanByEdition.set(editionId, summary.bestPlan);
      if (summary.sourceItemByRecording.size > 0) {
        sourceItemsByEdition.set(editionId, summary.sourceItemByRecording);
      }
    }

    const canonicalByRelease = requireProviderAvailability
      ? null
      : this.canonicalRecordingIdsByEdition(evaluatedEditionIds, library);

    // Coverage identity is resolved over the Recordings this scope actually
    // evaluates — the LibraryArtist candidate scope — not the whole catalogue.
    // Recordings belonging to artists this pass never considers cannot change
    // which Editions it selects.
    const scopeRecordingIds = new Set<number>();
    for (const release of evaluatedEditions) {
      const recordingIds = canonicalByRelease
        ? canonicalByRelease.get(release.edition_id)
        : sourceItemsByEdition.get(release.edition_id)?.keys();
      for (const recordingId of recordingIds ?? []) scopeRecordingIds.add(recordingId);
    }
    const { unitByRecording: coverageUnitByRecording, unitsOfKind } =
      timer.phase("coverage-identity", () => loadCoverageUnitsForRecordings(this.db, scopeRecordingIds, {
        singleVersionsAreDuplicates: filtering.skip_single_versions === true,
      }));
    const unwantedUnitIds = new Set([
      ...(filtering.include_live === false ? unitsOfKind.live : []),
      ...(filtering.include_demo === false ? unitsOfKind.demo : []),
      ...(filtering.include_remix === false ? unitsOfKind.remix : []),
    ]);
    const deliveredRecordingByItem = loadDeliveredRecordings(this.db, sourceItemsByEdition.values());
    const redundancyEnabled = filtering.enable_redundancy_filter !== false;
    const compilationPolicy = filtering.compilation_policy ?? DEFAULT_COMPILATION_POLICY;
    const excludedReleaseGroupIdsSet = excludedReleaseGroupIds(this.db, input.libraryId);
    const excludedEditionIdSet = excludedEditionIds(this.db, input.libraryId);
    const suppressedUnitIds = mapRecordingsToCoverageUnits(
      excludedRecordingIds(this.db, input.libraryId),
      coverageUnitByRecording,
    );
    const monitoredEditionRows = evaluatedReleaseGroupIds.length === 0
      ? []
      : chunked(evaluatedReleaseGroupIds, 800).flatMap((chunk) => this.db.prepare(`
          SELECT monitored_edition.edition_id AS edition_id,
                 edition.release_group_id AS release_group_id
          FROM LibraryEditions monitored_edition
          JOIN AlbumEditions edition ON edition.id = monitored_edition.edition_id
          WHERE monitored_edition.library_id = ?
            AND edition.release_group_id IN (${chunk.map(() => "?").join(",")})
        `).all(input.libraryId, ...chunk) as Array<{ edition_id: number; release_group_id: number }>);
    const monitoredEditionIdSet = new Set(monitoredEditionRows.map((row) => row.edition_id));
    const editionTitleById = new Map<number, string>();

    const followedIds = new Set(libraryArtists
      .filter((artist) => artist.policy !== "none")
      .map((artist) => artist.library_artist_id));
    const allCandidates: CurationEditionCandidate[] = [];
    for (const release of evaluatedEditions) {
      const sourceItems = sourceItemsByEdition.get(release.edition_id);
      const wantedRecordingIds = canonicalByRelease
        ? canonicalByRelease.get(release.edition_id) ?? []
        : sourceItems?.keys() ?? [];
      // A provider track matched to several recordings is one file, so an
      // edition is credited with the recording that file really holds.
      const deliveredUnitIds = mapRecordingsToCoverageUnits(
        [...wantedRecordingIds].map((recordingId) =>
          deliveredRecordingByItem.get(sourceItems?.get(recordingId) ?? 0) ?? recordingId),
        coverageUnitByRecording,
      );
      const attainableUnitIds = new Set([...deliveredUnitIds].filter((unitId) => !unwantedUnitIds.has(unitId)));
      // Release status is Edition eligibility for *automatic* curation only.
      // An excluded Edition is skipped as a candidate here and nowhere else: it
      // stays in the database, stays on the Album page, and stays usable as
      // matching evidence — and `isProtected` below lets a manual or locked
      // selection keep it, exactly as it already overrides availability.
      if (
        excludedReleaseGroupIdsSet.has(release.release_group_id)
        || excludedEditionIdSet.has(release.edition_id)
      ) continue;
      const statusEligible = isReleaseStatusIncluded(release.status, filtering);
      const eligible = statusEligible
        && (canonicalByRelease ?? viableEditionIds).has(release.edition_id);
      const isProtected = manualEditionIds.has(release.edition_id);
      // Availability failure is not a reason to drop an edition the library
      // already monitors while automatic curation is off, or that only the
      // user's own choice put there.
      const automatic = redundancyEnabled
        && candidateScopes.get(release.edition_id)!.some((scope) => followedIds.has(scope.libraryArtistId));
      const keepMonitoredDespiteAvailability = !automatic
        && statusEligible
        && monitoredEditionIdSet.has(release.edition_id);
      if (!eligible && !isProtected && !keepMonitoredDespiteAvailability) continue;
      editionTitleById.set(release.edition_id, release.title);

      const editionPreferenceRank = renditionPreferenceRank(
        editionRendition(release.title, release.disambiguation),
        preferExplicit,
      );
      const bestPlan = bestPlanByEdition.get(release.edition_id);
      const hasUsablePlan = bestPlan != null;
      const planPreferenceRank = bestPlan
        ? planExplicitPreferenceRank(
            normalizePlanExplicitContent(bestPlan.explicit_content),
            preferExplicit,
          )
        : 0;

      const isExistingRep = existingRepresentativeEditionIdByReleaseGroup.get(release.release_group_id) === release.edition_id;
      const protectedReason: "manual_selection" | undefined = manualEditionIds.has(release.edition_id)
        ? "manual_selection"
        : undefined;

      allCandidates.push({
        releaseGroupId: release.release_group_id,
        editionId: release.edition_id,
        attainableUnitIds,
        unwantedUnitCount: deliveredUnitIds.size - attainableUnitIds.size,
        statusRank: releaseStatusPreferenceRank(release.status),
        medium: mediumKind(release.media),
        preferredCountry: isPreferredCountry(release.country),
        mediaCount: Math.max(1, Number(release.media_count || 1)),
        releaseDate: release.date,
        releaseTypeRank: releaseTypeRankFor(release.primary_type),
        secondaryTypeRank: secondaryTypeRankFor(release.secondary_types),
        hasUsablePlan,
        planExplicitPreferenceRank: planPreferenceRank,
        editionExplicitPreferenceRank: editionPreferenceRank,
        planQualityRank: bestPlan?.quality_rank ?? Number.MAX_SAFE_INTEGER,
        dynamicsDb: bestPlan?.dynamics_db ?? null,
        protected: isProtected,
        existingRepresentative: isExistingRep,
        albumTitleMatch: editionTitleMatchesAlbum(release.title, release.album_title),
        protectedReason,
      });
    }

    markFlattenedMasters(allCandidates);

    const allScopedSelections: ScopedCurationSelection[] = [];
    const proposedRepresentativesByReleaseGroup = new Map<number, Map<number, CurationEditionCandidate>>();

    // File-owning editions whose accepted automatic matches predate the
    // current matcher stay monitored, but they are not coverage. Planning
    // without them lets a current edition keep the recordings; the stale
    // edition is put back afterwards.
    const staleFileEditions = this.staleFileEditions(
      input.libraryId,
      scopedArtistIds ? evaluatedEditionIds : null,
    );
    const staleFileEditionIds = new Set(staleFileEditions.map((row) => row.edition_id));

    const ownUnitsByArtist = new Map<number, ReadonlySet<number>>();
    for (const libraryArtist of libraryArtists) {
      const scopedCandidates = allCandidates
        .filter((candidate) =>
          (candidateScopes.get(candidate.editionId) || [])
            .some((scope) => scope.libraryArtistId === libraryArtist.library_artist_id),
        )
        .map((candidate) => ({ ...candidate }));

      if (scopedCandidates.length === 0) continue;

      // A file-owning edition whose automatic matches are still from an older
      // matcher does not count as coverage. It is put back after planning, so
      // a current edition of the same recordings is the one curation keeps.
      const automatic = redundancyEnabled && followedIds.has(libraryArtist.library_artist_id);
      const ownUnits = this.unitsOfArtist(libraryArtist.artist_id, coverageUnitByRecording);
      if (automatic) ownUnitsByArtist.set(libraryArtist.library_artist_id, ownUnits);
      const plannerCandidates = automatic
        ? this.countOwnSongsOnly(
          libraryArtist,
          scopedCandidates.filter((candidate) => !staleFileEditionIds.has(candidate.editionId)),
          candidateScopes,
          chosenReleaseGroupIds,
          coverageUnitByRecording,
          ownUnits,
        )
        : scopedCandidates;
      if (plannerCandidates.length === 0) continue;

      const scopedResult = timer.phase("cover-optimisation", () => (
        automatic
          ? curateLibraryReleases(plannerCandidates, true, compilationPolicy, suppressedUnitIds)
          : selectPlainLidarrEditions(plannerCandidates, monitoredEditionIdSet)
      ));
      // An album the user chose is never redundant: it keeps an edition even
      // when other albums hold the same recordings.
      const selectedIds = new Set(scopedResult.decisions.map((decision) => decision.releaseGroupId));
      const chosenResult = selectPlainLidarrEditions(
        plannerCandidates.filter(({ releaseGroupId }) =>
          chosenReleaseGroupIds.has(releaseGroupId) && !selectedIds.has(releaseGroupId)),
        monitoredEditionIdSet,
      );

      for (const [rgId, repEditionId] of [
        ...scopedResult.representativeEditionIdByReleaseGroup,
        ...chosenResult.representativeEditionIdByReleaseGroup,
      ]) {
        const repCand = scopedCandidates.find((c) => c.editionId === repEditionId);
        if (repCand) {
          const mapForRg = proposedRepresentativesByReleaseGroup.get(rgId) || new Map<number, CurationEditionCandidate>();
          mapForRg.set(libraryArtist.library_artist_id, repCand);
          proposedRepresentativesByReleaseGroup.set(rgId, mapForRg);
        }
      }

      for (const decision of [...scopedResult.decisions, ...chosenResult.decisions]) {
        const artistScopes = (candidateScopes.get(decision.editionId) || [])
          .filter((scope) => scope.libraryArtistId === libraryArtist.library_artist_id)
          .map((scope) => scope.scopeType);

        allScopedSelections.push({
          libraryArtistId: libraryArtist.library_artist_id,
          editionId: decision.editionId,
          releaseGroupId: decision.releaseGroupId,
          role: decision.role,
          reason: decision.reason,
          contributedUnitIds: decision.contributedUnitIds,
          scopeTypes: artistScopes,
        });
      }
    }

    if (redundancyEnabled) {
      this.dropAlbumsForSongsOfOthers(
        input.libraryId, allScopedSelections, allCandidates, coverageUnitByRecording, ownUnitsByArtist, chosenReleaseGroupIds,
        libraryArtists.map((artist) => artist.library_artist_id),
      );
      const followed = allScopedSelections.filter((selection) => followedIds.has(selection.libraryArtistId));
      this.shareEditionsBetweenArtists(input.libraryId, followed, allCandidates, candidateScopes);
    }

    for (const row of staleFileEditions) {
      if (excludedReleaseGroupIdsSet.has(row.release_group_id) || excludedEditionIdSet.has(row.edition_id)) continue;
      if (allScopedSelections.some((selection) => selection.editionId === row.edition_id)) continue;
      editionTitleById.set(row.edition_id, row.title);
      const scopes = candidateScopes.get(row.edition_id) ?? [];
      const artistIds = [...new Set(scopes.map((scope) => scope.libraryArtistId))];
      const targets = artistIds.length > 0
        ? artistIds
        : [libraryArtists[0]?.library_artist_id ?? 0];
      for (const libraryArtistId of targets) {
        allScopedSelections.push({
          libraryArtistId,
          editionId: row.edition_id,
          releaseGroupId: row.release_group_id,
          role: "supplemental",
          reason: "release_group_primary",
          contributedUnitIds: [],
          scopeTypes: scopes
            .filter((scope) => scope.libraryArtistId === libraryArtistId)
            .map((scope) => scope.scopeType),
        });
      }
    }

    const selectedEditionIdsSet = new Set(allScopedSelections.map((s) => s.editionId));
    const selectedReleaseGroupIdsSet = new Set(allScopedSelections.map((s) => s.releaseGroupId));

    const reconciledRepresentativeMap = new Map<number, number>();
    for (const rgId of selectedReleaseGroupIdsSet) {
      const proposedMap = proposedRepresentativesByReleaseGroup.get(rgId) || new Map<number, CurationEditionCandidate>();
      const proposedCandidates = [...proposedMap.values()].filter((c) => selectedEditionIdsSet.has(c.editionId));

      let chosenRep: CurationEditionCandidate | undefined = proposedCandidates.find(
        (c) => c.protected && c.protectedReason === "manual_selection" && c.existingRepresentative,
      );

      if (!chosenRep && proposedCandidates.length > 0) {
        const firstId = proposedCandidates[0].editionId;
        const unanimous = proposedCandidates.every((c) => c.editionId === firstId);
        if (unanimous) {
          chosenRep = proposedCandidates[0];
        }
      }

      if (!chosenRep && proposedCandidates.length > 0) {
        const sorted = [...proposedCandidates].sort((left, right) =>
          comparePrimaryEditionCandidates(left, right) || left.editionId - right.editionId);
        chosenRep = sorted[0];
      }

      if (!chosenRep) {
        const candidatesInRg = allCandidates.filter(
          (c) => c.releaseGroupId === rgId && selectedEditionIdsSet.has(c.editionId),
        ).sort((left, right) =>
          comparePrimaryEditionCandidates(left, right) || left.editionId - right.editionId);
        chosenRep = candidatesInRg[0];
      }

      if (chosenRep) {
        reconciledRepresentativeMap.set(rgId, chosenRep.editionId);
      }
    }
    for (const selection of allScopedSelections) {
      if (!reconciledRepresentativeMap.has(selection.releaseGroupId)) {
        reconciledRepresentativeMap.set(selection.releaseGroupId, selection.editionId);
      }
    }

    const selectedEditionIds = [...selectedEditionIdsSet].sort((a, b) => a - b);
    const selectedReleaseGroupIds = [...selectedReleaseGroupIdsSet].sort((a, b) => a - b);
    const supplementalEditionIds = selectedEditionIds.filter(
      (id) => !new Set(reconciledRepresentativeMap.values()).has(id),
    );

    const mergedDecisions: CurationEditionDecision[] = [];
    const reasonByEditionId = new Map<number, string>();

    const reasonStrength: Record<CurationSelectionReason, number> = {
      manual_selection: 3,
      discography_gap_fill: 2,
      release_group_primary: 1,
    };

    for (const editionId of selectedEditionIds) {
      const selections = allScopedSelections.filter((s) => s.editionId === editionId);
      const rgId = selections[0]?.releaseGroupId ?? allCandidates.find((c) => c.editionId === editionId)!.releaseGroupId;
      const isRep = reconciledRepresentativeMap.get(rgId) === editionId;
      const role: CurationEditionRole = isRep ? "representative" : "supplemental";

      const contributedUnitsSet = new Set<number>();
      for (const s of selections) {
        for (const u of s.contributedUnitIds) contributedUnitsSet.add(u);
      }

      let strongestReason: CurationSelectionReason = isRep ? "release_group_primary" : "discography_gap_fill";
      for (const s of selections) {
        if (reasonStrength[s.reason] > reasonStrength[strongestReason]) {
          strongestReason = s.reason;
        }
      }

      mergedDecisions.push({
        editionId,
        releaseGroupId: rgId,
        role,
        reason: strongestReason,
        contributedUnitIds: [...contributedUnitsSet].sort((a, b) => a - b),
      });

      const repoReason = strongestReason === "manual_selection"
        ? "manual_selection"
        : isRep
          ? "curation_primary"
          : "curation_gap_fill";
      reasonByEditionId.set(editionId, repoReason);
    }

    const attainableUnitIdsSet = new Set<number>();
    for (const candidate of allCandidates) {
      if (selectedEditionIdsSet.has(candidate.editionId)) {
        for (const u of candidate.attainableUnitIds) attainableUnitIdsSet.add(u);
      }
    }

    const combinedResult: LibraryCurationResult = {
      representativeEditionIdByReleaseGroup: reconciledRepresentativeMap,
      supplementalEditionIds,
      selectedEditionIds,
      selectedReleaseGroupIds,
      attainableUnitIds: attainableUnitIdsSet,
      decisions: mergedDecisions,
    };

    const selectedScopes: LibraryReleaseScopeInput[] = [];
    const scopeKeySet = new Set<string>();

    for (const s of allScopedSelections) {
      if (!selectedEditionIdsSet.has(s.editionId)) continue;
      for (const st of s.scopeTypes) {
        const key = `${s.editionId}:${s.libraryArtistId}:${st}`;
        if (!scopeKeySet.has(key)) {
          scopeKeySet.add(key);
          selectedScopes.push({
            editionId: s.editionId,
            libraryArtistId: s.libraryArtistId,
            scopeType: st,
            reason: s.reason,
          });
        }
      }
    }

    const releaseGroupIdByReleaseId = new Map(
      allCandidates.map((candidate) => [candidate.editionId, candidate.releaseGroupId]),
    );
    for (const selection of allScopedSelections) {
      if (!releaseGroupIdByReleaseId.has(selection.editionId)) {
        releaseGroupIdByReleaseId.set(selection.editionId, selection.releaseGroupId);
      }
    }

    const monitoredGroupsBefore = new Set(monitoredEditionRows.map((row) => row.release_group_id));
    const candidatesByGroup = new Map<number, CurationEditionCandidate[]>();
    for (const candidate of allCandidates) {
      candidatesByGroup.set(candidate.releaseGroupId, [
        ...(candidatesByGroup.get(candidate.releaseGroupId) ?? []),
        candidate,
      ]);
    }
    const chosenByUnit = new Map<number, CurationEditionCandidate[]>();
    for (const candidate of allCandidates) {
      if (!selectedEditionIdsSet.has(candidate.editionId)) continue;
      for (const unitId of candidate.attainableUnitIds) {
        chosenByUnit.set(unitId, [...(chosenByUnit.get(unitId) ?? []), candidate]);
      }
    }
    const leavesNothingOut = (candidate: CurationEditionCandidate) => candidate.attainableUnitIds.size > 0
      && [...candidate.attainableUnitIds].every((unitId) => attainableUnitIdsSet.has(unitId));
    timer.report(`library ${input.libraryId}: ${evaluatedEditions.length} edition(s)`);
    return {
      libraryId: input.libraryId,
      curationVersion: input.curationVersion,
      result: combinedResult,
      releaseGroupIdByReleaseId,
      scopes: selectedScopes,
      reasonByEditionId,
      scopedLibraryArtistIds: scopedArtistIds ?? undefined,
      evaluatedEditionIds,
      userDecisions,
      staleFileEditionIds,
      replaceableReleaseGroups: redundancyEnabled
        ? [...candidatesByGroup]
          .filter(([id, candidates]) => !reconciledRepresentativeMap.has(id)
            && (monitoredGroupsBefore.has(id) || candidates.every(leavesNothingOut)))
          .map(([releaseGroupId, candidates]) => ({
            releaseGroupId,
            replacementTitle: replacementTitleFor(candidates, chosenByUnit, editionTitleById),
          }))
        : null,
      candidateReleaseGroupIds: [...candidatesByGroup.keys()],
    };
  }

  /**
   * Every artist on an album chooses an edition of it. Where the choice of one is contained in that of another,
   * both take the latter.
   */
  private shareEditionsBetweenArtists(
    libraryId: number,
    selections: readonly ScopedCurationSelection[],
    candidates: readonly CurationEditionCandidate[],
    candidateScopes: ReadonlyMap<number, readonly LibraryReleaseScopeInput[]>,
  ): void {
    const candidateById = new Map(candidates.map((candidate) => [candidate.editionId, candidate]));
    const passArtistIds = [...new Set(selections.map((selection) => selection.libraryArtistId))];
    const claimedByOthers = this.db.prepare(`
      SELECT DISTINCT monitored_edition.edition_id
      FROM LibraryEditions monitored_edition
      JOIN LibraryEditionScopes scope ON scope.library_edition_id = monitored_edition.id
      WHERE monitored_edition.library_id = ? AND monitored_edition.edition_id IN ${SQL_JSON_LIST}
        AND scope.library_artist_id NOT IN ${SQL_JSON_LIST}
    `).pluck().all(libraryId, jsonList(candidates.map((candidate) => candidate.editionId)), jsonList(passArtistIds)) as number[];
    const chosenByAlbum = new Map<number, Set<CurationEditionCandidate>>();
    for (const editionId of [...selections.map((selection) => selection.editionId), ...claimedByOthers]) {
      const candidate = candidateById.get(editionId)!;
      const chosen = chosenByAlbum.get(candidate.releaseGroupId) ?? new Set();
      chosenByAlbum.set(candidate.releaseGroupId, chosen.add(candidate));
    }
    for (const selection of selections) {
      const chosen = candidateById.get(selection.editionId)!;
      if (chosen.protected) continue;
      const scopesOf = (editionId: number) => (candidateScopes.get(editionId) ?? [])
        .filter((scope) => scope.libraryArtistId === selection.libraryArtistId);
      const [shared] = [...chosenByAlbum.get(selection.releaseGroupId)!]
        .filter((other) => makesEditionRedundant(other, chosen) && scopesOf(other.editionId).length > 0)
        .sort((left, right) => right.attainableUnitIds.size - left.attainableUnitIds.size
          || comparePrimaryEditionCandidates(left, right));
      if (!shared) continue;
      selection.editionId = shared.editionId;
      selection.scopeTypes = scopesOf(shared.editionId).map((scope) => scope.scopeType);
    }
  }

  /** Persist a decision. The caller holds the write gate. */
  applyCuration(pass: CurationPass): void {
    this.repository.replaceAutomaticCuration(pass);
    if (pass.replaceableReleaseGroups) {
      const stillMonitored = pass.replaceableReleaseGroups.length === 0
        ? new Set<number>()
        : new Set((this.db.prepare(`
            SELECT release_group_id FROM LibraryAlbums
            WHERE library_id = ? AND release_group_id IN ${SQL_JSON_LIST}
          `).all(
            pass.libraryId,
            jsonList(pass.replaceableReleaseGroups.map((group) => group.releaseGroupId)),
          ) as Array<{ release_group_id: number }>).map((row) => row.release_group_id));
      const replaced = pass.replaceableReleaseGroups.filter((group) => !stillMonitored.has(group.releaseGroupId));
      const replacedIds = new Set(replaced.map((group) => group.releaseGroupId));
      const decidedIds = [...new Set([...pass.candidateReleaseGroupIds, ...pass.result.selectedReleaseGroupIds])];
      const recorded = new Map(this.db.prepare(`
        SELECT release_group_id, replacement_title FROM LibraryCurationOutcomes
        WHERE library_id = ? AND release_group_id IN ${SQL_JSON_LIST}
      `).raw().all(pass.libraryId, jsonList(decidedIds)) as Array<[number, string | null]>);
      const outdated = [...recorded.keys()].filter((id) => !replacedIds.has(id));
      const changed = replaced.filter(({ releaseGroupId, replacementTitle }) =>
        !recorded.has(releaseGroupId) || recorded.get(releaseGroupId) !== replacementTitle);
      if (outdated.length > 0 || changed.length > 0) {
        syncCurationOutcomes(this.db, pass.libraryId, outdated, changed);
      }
    }
  }

  /** The editions `decideCuration` with the same library and scope evaluates. */
  candidateEditionIds(input: { libraryId: number; scope?: { libraryArtistIds: readonly number[] } }): number[] {
    const selection = this.selectCandidateEditions(input, getConfigSection("filtering"));
    return selection ? selection.evaluatedEditions.map((release) => release.edition_id) : [];
  }

  /** What an edition has for this library. A 5.1 or Atmos mix is nothing a stereo library can keep. */
  private canonicalRecordingIdsByEdition(
    editionIds: readonly number[],
    library: LibraryPolicyRow,
  ): Map<number, Set<number>> {
    const allowsSpatial = library.allowed_source_formats?.includes('"spatial"') ?? false;
    const byEdition = new Map<number, Set<number>>();
    const rows = chunked(editionIds, 800).flatMap((chunk) => this.db.prepare(`
      SELECT track.album_edition_id, track.recording_id, recording.title, recording.disambiguation,
             edition.title AS edition_title, edition.disambiguation AS edition_disambiguation
      FROM AlbumEditions edition
      JOIN Tracks track ON track.album_edition_id = edition.id
      JOIN Recordings recording ON recording.id = track.recording_id
      WHERE edition.id IN (${chunk.map(() => "?").join(",")})
    `).all(...chunk) as Array<{
      album_edition_id: number;
      recording_id: number;
      title: string | null;
      disambiguation: string | null;
      edition_title: string | null;
      edition_disambiguation: string | null;
    }>);
    for (const row of rows) {
      if (!allowsSpatial && (
        editionMixFormat(row.edition_title, row.edition_disambiguation) === "spatial"
        || editionMixFormat(row.title, row.disambiguation) === "spatial"
      )) continue;
      const recordingIds = byEdition.get(row.album_edition_id) || new Set<number>();
      recordingIds.add(row.recording_id);
      byEdition.set(row.album_edition_id, recordingIds);
    }
    return byEdition;
  }
}

function normalizePlanExplicitContent(content: string): PlanExplicitContent {
  if (content === "explicit" || content === "clean") return content;
  return "unknown";
}

function mediumKind(raw: string | null): CanonicalMediumKind {
  const value = String(raw || "").toLowerCase();
  if (value.includes("digital") || value.includes("download") || value.includes("stream")) return "digital";
  if (value.includes("cd")) return "cd";
  if (value.includes("vinyl") || value.includes("12\"") || value.includes("7\"") || value.includes("lp")) return "vinyl";
  return "other";
}

function isPreferredCountry(country: string | null): boolean {
  if (!country) return false;
  const upper = country.toUpperCase();
  return upper === "US" || upper === "GB" || upper === "XW";
}

function secondaryTypeRankFor(raw: string | null): number {
  const types = parseMusicBrainzSecondaryTypes(raw);
  if (types.includes("compilation") || types.includes("dj-mix")) return 3;
  if (types.includes("remix")) return 2;
  if (types.includes("live") || types.includes("soundtrack")) return 1;
  return 0;
}

/** Where the songs of an album that leaves are: the album with most of them, and how many more it takes. */
function replacementTitleFor(
  leaving: readonly CurationEditionCandidate[],
  chosenByUnit: ReadonlyMap<number, readonly CurationEditionCandidate[]>,
  editionTitleById: ReadonlyMap<number, string>,
): string | null {
  const dropped = new Set(leaving.flatMap((candidate) => [...candidate.attainableUnitIds]));
  const songsByEdition = new Map<number, number[]>();
  for (const unitId of dropped) {
    for (const { editionId } of chosenByUnit.get(unitId) ?? []) {
      songsByEdition.set(editionId, [...(songsByEdition.get(editionId) ?? []), unitId]);
    }
  }
  let albums = [...songsByEdition]
    .map(([editionId, songs]) => ({ title: editionTitleById.get(editionId), songs }))
    .filter((album) => album.title);
  const titles: string[] = [];
  while (albums.length > 0) {
    const best = albums.reduce((most, album) => album.songs.length > most.songs.length ? album : most);
    titles.push(best.title!);
    const found = new Set(best.songs);
    albums = albums
      .map((album) => ({ ...album, songs: album.songs.filter((unitId) => !found.has(unitId)) }))
      .filter((album) => album.songs.length > 0);
  }
  if (titles.length <= 2) return titles.join(" and ") || null;
  return `${titles[0]} and ${titles.length - 1} other albums`;
}
