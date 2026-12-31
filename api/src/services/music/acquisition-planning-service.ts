import crypto from "node:crypto";
import { isOfferAvailabilityUsable, isYouTubeCookiesConfigured } from "../download/offer-availability.js";
import type Database from "better-sqlite3";
import { getConfigSection } from "../config/config.js";
import { streamingProviderManager } from "../providers/index.js";
import { expectedFactsForOffer } from "../providers/audio-facts.js";
import { createCurationPhaseTimer } from "./curation-profile.js";
import {
  enumerateAcquisitionPlans,
  type AcquisitionQualityProfile,
  type AcquisitionSourceCandidate,
  type NormalizedAudioQuality,
  type OptimizedAcquisitionPlan,
  type PlanExplicitContent,
  planQualityRank,
} from "./acquisition-plan-optimizer.js";
import { AcquisitionPlanRepository } from "./acquisition-plan-repository.js";
import { yieldToEventLoop } from "../../utils/concurrent.js";
import { AcquisitionPlanInUseError } from "./acquisition-plan-ownership.js";
import { enterWriteGate } from "../commands/disk-admission.js";
import { withGlobalSqliteWriteLock } from "../commands/worker/sqlite-write-lock.js";
import { durationsCompatible } from "./coverage-identity.js";
import { loadCoverageUnitsForRecordings } from "./coverage-identity-repository.js";
import { resourceAcquisitionPlanKey, persistedResourceAcquisitionPlanKey } from "./acquisition-plan-identity.js";
import {
  editionMixFormatWithRecordings,
  editionRendition,
  planEligibleForEdition,
  planEligibleForMixFormat,
} from "./rendition-policy.js";

/**
 * Bump when the planner's choice changes without the candidate rows changing.
 *
 * The fingerprint hashes those rows. A stored plan whose rows still match is
 * reused, so an optimizer change such as "one provider item fills one track"
 * never reaches a plan that was already current. Callers persist this version
 * with the plan; a mismatch recomputes.
 *
 * 2: superseded before deploy. It dropped every automatic match older than the
 *    current matcher, which empties the candidate set on a version bump.
 * 3: a stored automatic match of any matcher version stays a candidate. One
 *    provider item the stored matches offer for more than one canonical track
 *    is a candidate for none of them. A duplicate listing of one track stays.
 *    One provider item is still assigned to at most one track.
 * 4: a track without a source may use that of an equal recording.
 */
export const ACQUISITION_PLANNER_VERSION = 5;

const QUALITY_VALUES = new Set<NormalizedAudioQuality>([
  "lossy",
  "lossless",
  "hires-lossless",
  "spatial",
]);

/** The same normalized order exposed by Settings, including factory defaults. */
export function getAcquisitionProviderPriority(): string[] {
  return streamingProviderManager.getProviderPriority();
}

function parseQuality(value: unknown): NormalizedAudioQuality | null {
  const normalized = String(value || "").trim().toLowerCase() as NormalizedAudioQuality;
  return QUALITY_VALUES.has(normalized) ? normalized : null;
}

function parseQualityList(value: unknown): NormalizedAudioQuality[] {
  try {
    const parsed = JSON.parse(String(value || "[]"));
    if (!Array.isArray(parsed)) return [];
    return parsed.map(parseQuality).filter((quality): quality is NormalizedAudioQuality => quality != null);
  } catch {
    return [];
  }
}

function isAvailable(value: unknown): boolean {
  return isOfferAvailabilityUsable(value);
}

interface PlanningContextRow {
  /** Null when this Edition is evaluated but not monitored — plans exist anyway. */
  library_edition_id: number | null;
  selection_mode: "auto" | "manual" | null;
  /** The Album lock, the single authority over both monitoring and planning. */
  locked: number;
  quality_profile_id: number;
  allowed_source_formats: string;
  preference_order: string;
  cutoff: string;
  continue_upgrades: number;
  preferred_plan_key: string | null;
  plan_selection_mode: "auto" | "manual" | null;
  current_primary_provider_edition_match_id: number | null;
  /** MusicBrainz labels some editions clean or explicit; both feed the gate. */
  edition_title: string | null;
  edition_disambiguation: string | null;
}

/**
 * One automatic provider item offered for more than one canonical track is a
 * candidate for none of them. Manual rows stay. A duplicate listing of one
 * track (one track id) stays. Variant rows of the same edge do not multiply
 * the track set.
 */
function dropSharedItemCandidates(rows: readonly CandidateRow[]): CandidateRow[] {
  const automaticTracksByItem = new Map<number, Set<number>>();
  for (const row of rows) {
    if (row.decision_source === "manual") continue;
    const tracks = automaticTracksByItem.get(row.provider_item_id) ?? new Set<number>();
    tracks.add(row.track_id);
    automaticTracksByItem.set(row.provider_item_id, tracks);
  }
  const blocked = new Set<number>();
  for (const [itemId, tracks] of automaticTracksByItem) {
    if (tracks.size > 1) blocked.add(itemId);
  }
  if (blocked.size === 0) return [...rows];
  return rows.filter((row) => row.decision_source === "manual" || !blocked.has(row.provider_item_id));
}

type StoredCandidateRow = Omit<CandidateRow, `${"track" | "release"}_${"codec" | "bitrate"}`>
  & { track_label: string | null; release_label: string | null };

/**
 * What each offer is expected to deliver, from its service and quality. Rows stored
 * before the app kept those facts lack them, and an offer must not win from an equal
 * one because it was stored later.
 */
function withExpectedFacts({ track_label, release_label, ...row }: StoredCandidateRow): CandidateRow {
  const expected = (quality: string | null, label: string | null) => quality == null ? null : expectedFactsForOffer(
    row.provider,
    quality === "spatial" ? "spatial:atmos" : `stereo:${quality}`,
    label,
  );
  const track = expected(row.track_quality, track_label);
  const release = expected(row.release_quality, release_label);
  return {
    ...row,
    track_codec: track?.codec ?? null,
    track_bitrate: track?.bitrateKbps ?? null,
    release_codec: release?.codec ?? null,
    release_bitrate: release?.bitrateKbps ?? null,
  };
}

interface CandidateRow {
  provider: string;
  provider_edition_match_id: number;
  relation: AcquisitionSourceCandidate["relation"];
  source_track_count: number;
  release_explicit: number | null;
  provider_edition_member_id: number;
  provider_item_id: number;
  provider_track_match_id: number;
  matcher_version: number;
  decision_source: string;
  track_id: number;
  track_explicit: number | null;
  track_variant_id: number | null;
  track_quality: string | null;
  track_codec: string | null;
  track_bitrate: number | null;
  track_availability: string | null;
  release_variant_id: number | null;
  release_quality: string | null;
  release_codec: string | null;
  release_bitrate: number | null;
  release_availability: string | null;
  matched_edition_id: number;
  replay_gain: number | null;
  peak: number | null;
}

/**
 * Drop plans whose rendition contradicts the Edition's own label.
 *
 * Demoting them was not enough: with only a conflicting plan available it would
 * still be rank 0, and rank 0 is what curation and the download path execute.
 * A specifically clean Edition filled with explicit audio is the wrong product,
 * and the explicit Edition exists to be monitored instead — so the honest
 * outcome when nothing compatible exists is no plan at all.
 */
export function eligiblePlansForEdition<
  T extends {
    explicitContent: "explicit" | "clean" | "unknown";
    qualityTier?: string | null;
  },
>(
  plans: readonly T[],
  editionTitle: string | null | undefined,
  editionDisambiguation: string | null | undefined,
  /**
   * Comments of the Edition's own Recordings. They settle the channel format
   * only when unanimous — see `editionMixFormatWithRecordings`.
   */
  recordingComments: ReadonlyArray<string | null | undefined> = [],
): T[] {
  const rendition = editionRendition(editionTitle, editionDisambiguation);
  const mixFormat = editionMixFormatWithRecordings(
    editionTitle, editionDisambiguation, recordingComments,
  );
  if (rendition === "unlabelled" && mixFormat === "unlabelled") return [...plans];
  return plans.filter((plan) =>
    planEligibleForEdition(plan.explicitContent, rendition)
    && planEligibleForMixFormat(plan.qualityTier, mixFormat));
}

function loadAcquisitionCandidateRows(
  db: Database.Database, editionId: number, options: { fillHoles?: boolean } = {},
): CandidateRow[] {
  const ytCookies = isYouTubeCookiesConfigured() ? 1 : 0;
  const rows = (db.prepare(EDITION_CANDIDATE_SQL).all(editionId, editionId, ytCookies, ytCookies) as StoredCandidateRow[])
    .map(withExpectedFacts);
  if (rows.length === 0 || options.fillHoles === false) return rows;
  const pairs = equalRecordingSources(db, editionId, new Set(rows.map((row) => row.track_id)));
  if (pairs.length === 0) return rows;
  const usedItems = new Set(rows.map((row) => row.provider_item_id));
  const equal = (db.prepare(EQUAL_RECORDING_CANDIDATE_SQL).all(JSON.stringify(pairs), ytCookies, ytCookies) as StoredCandidateRow[])
    .map(withExpectedFacts);
  return [...rows, ...equal.filter((row) => !usedItems.has(row.provider_item_id))];
}

/** The ways services and MusicBrainz write one title; the index ignores case. */
function titleSpellings(title: string): string[] {
  const straight = title.replace(/[\u2018\u2019]/g, "'").replace(/[\u2010\u2011]/g, "-");
  const spellings = [title, straight, straight.replace(/'/g, "\u2019")];
  return [...new Set(spellings.flatMap((spelling) => [
    spelling,
    spelling.replace(/\(([^()]*)\)$/, "[$1]"),
    spelling.replace(/\[([^[\]]*)\]$/, "($1)"),
  ]))];
}

/**
 * MusicBrainz can hold one performance as two recordings, and a service is
 * matched to only one of them. For the tracks of this edition that have no
 * source: the matches of the recordings that are surely the same music.
 */
function equalRecordingSources(
  db: Database.Database,
  editionId: number,
  tracksWithSource: ReadonlySet<number>,
): Array<[trackId: number, providerTrackMatchId: number]> {
  const targets = (db.prepare(`
    SELECT track.id AS track_id, track.length_ms, recording.id AS recording_id, recording.title, recording.artist_mbid
    FROM Tracks track
    JOIN Recordings recording ON recording.id = track.recording_id AND recording.is_video = 0
    WHERE track.album_edition_id = ?
  `).all(editionId) as Array<{
    track_id: number; length_ms: number | null; recording_id: number; title: string; artist_mbid: string;
  }>).filter((target) => !tracksWithSource.has(target.track_id));
  const matchesOfSiblings = db.prepare(`
    SELECT sibling.id AS recording_id, track_match.id AS match_id, item.duration_ms
    FROM Recordings sibling
    JOIN ProviderTrackMatches track_match ON track_match.recording_id = sibling.id AND track_match.match_state = 'accepted'
    JOIN ProviderItems item ON item.id = track_match.provider_track_item_id
    WHERE sibling.artist_mbid = ? AND sibling.is_video = 0
      AND sibling.title COLLATE NOCASE IN (SELECT value FROM json_each(?))
      AND sibling.id <> ?
  `);
  const pairs = targets.flatMap((target) => (matchesOfSiblings.all(
    target.artist_mbid, JSON.stringify(titleSpellings(target.title)), target.recording_id,
  ) as Array<{ recording_id: number; match_id: number; duration_ms: number | null }>)
    .filter((match) => durationsCompatible(target.length_ms, match.duration_ms))
    .map((match) => ({ target, match })));
  if (pairs.length === 0) return [];
  const { unitByRecording } = loadCoverageUnitsForRecordings(
    db, pairs.flatMap(({ target, match }) => [target.recording_id, match.recording_id]), { unsureIsDifferent: true },
  );
  return pairs
    .filter(({ target, match }) => unitByRecording.get(match.recording_id) === unitByRecording.get(target.recording_id))
    .map(({ target, match }): [number, number] => [target.track_id, match.match_id]);
}

const CANDIDATE_ROW_SQL = `
      SELECT
        release_item.provider,
        release_match.id AS provider_edition_match_id,
        release_match.relation,
        release_match.source_track_count,
        release_item.explicit AS release_explicit,
        member.id AS provider_edition_member_id,
        member.member_item_id AS provider_item_id,
        track_match.id AS provider_track_match_id,
        track_match.matcher_version AS matcher_version,
        track_match.decision_source AS decision_source,
        target_track.id AS track_id,
        member_item.explicit AS track_explicit,
        track_variant.id AS track_variant_id,
        COALESCE(track_variant.delivered_quality_class, track_variant.quality_class) AS track_quality,
        track_variant.provider_quality_label AS track_label,
        track_variant.availability AS track_availability,
        release_variant.id AS release_variant_id,
        COALESCE(release_variant.delivered_quality_class, release_variant.quality_class) AS release_quality,
        release_variant.provider_quality_label AS release_label,
        release_variant.availability AS release_availability,
        release_match.edition_id AS matched_edition_id,
        member_item.replay_gain,
        member_item.peak
      FROM candidate_source source_link
      JOIN Tracks target_track
        ON target_track.id = source_link.track_id
      JOIN ProviderTrackMatches track_match
        ON track_match.id = source_link.provider_track_match_id
      JOIN ProviderEditionMatches release_match
        ON release_match.id = track_match.provider_edition_match_id
       AND release_match.match_state = 'accepted'
      JOIN ProviderItems release_item
        ON release_item.id = release_match.provider_edition_item_id
      JOIN ProviderEditionMembers member
        ON member.id = track_match.provider_edition_member_id
      JOIN ProviderItems member_item
        ON member_item.id = member.member_item_id
      LEFT JOIN ProviderItemAudioVariants track_variant
        ON track_variant.provider_item_id = member.member_item_id
      LEFT JOIN ProviderItemAudioVariants release_variant
        ON release_variant.provider_item_id = release_match.provider_edition_item_id
      WHERE release_item.availability NOT IN (
          'unavailable', 'no_longer_available', 'geography_restricted',
          'entitlement_restricted', 'explicit_policy_ineligible', 'quality_unavailable'
        )
      AND NOT (release_item.availability = 'needs_cookies' AND ? = 0)
      AND member_item.availability NOT IN (
          'unavailable', 'no_longer_available', 'geography_restricted',
          'entitlement_restricted', 'explicit_policy_ineligible', 'quality_unavailable'
        )
      AND NOT (member_item.availability = 'needs_cookies' AND ? = 0)
      ORDER BY release_match.id, target_track.id, track_match.id, track_variant.id, release_variant.id
    `;

/** Bound to `[track, provider track match]` pairs. */
const EQUAL_RECORDING_CANDIDATE_SQL = `
      WITH candidate_source AS MATERIALIZED (
        SELECT CAST(pair.value ->> 0 AS INTEGER) AS track_id, CAST(pair.value ->> 1 AS INTEGER) AS provider_track_match_id
        FROM json_each(?) pair
      )
    ` + CANDIDATE_ROW_SQL;

const EDITION_CANDIDATE_SQL = `
      -- Which provider tracks may source this Edition's Tracks.
      --
      -- Anchored on the target Edition's Recordings, not on provider albums
      -- matched *to* this Edition. A provider album is one product with one
      -- canonical identity; whether it can supply a Track here is a question
      -- about the underlying performance, and asking it this way is what lets a
      -- Hi-Res standard edition source the first eleven Tracks of a deluxe one,
      -- or two provider albums jointly cover a canonical Edition neither of
      -- them matches.
      --
      -- Two tiers of positive evidence here. Anything weaker
      -- (bare title, title+duration) is NOT evidence of the same performance,
      -- and this decides what audio gets written to the user's library, so it
      -- fails closed.
      -- Every CTE below is MATERIALIZED and every join is a rowid or indexed
      -- lookup, both on purpose. Written the obvious way, SQLite drives the ISRC
      -- tier from the (provider, isrc) index and full-scans 76k provider items
      -- per edition: measured at 7.4s for this one release group versus 22ms
      -- without the tier. Shaped as below it is 10ms. Re-check EXPLAIN QUERY PLAN
      -- after editing — a stray SCAN here is a curation-wide regression.
      WITH target_track AS MATERIALIZED (
        SELECT track.id, track.recording_id
        FROM Tracks track
        JOIN Recordings recording
          ON recording.id = track.recording_id
         AND recording.is_video = 0
        WHERE track.album_edition_id = ?
          AND track.recording_id IS NOT NULL
      ),
      -- Tier 1: the same canonical Recording. Strongest and cheapest.
      source_by_recording AS MATERIALIZED (
        SELECT target.id AS track_id, track_match.id AS provider_track_match_id
        FROM target_track target
        JOIN ProviderTrackMatches track_match
          ON track_match.recording_id = target.recording_id
         AND track_match.match_state = 'accepted'
         AND track_match.track_id IS NOT NULL
      ),
      -- Tier 2: two provider tracks carrying the SAME ISRC.
      --
      -- An ISRC identifies a recording, so this is a genuine identity claim, not
      -- a resemblance. It matters because MusicBrainz frequently splits one
      -- album programme into separate Recording rows per edition while the
      -- provider keeps one ISRC throughout — measured on Amy Winehouse's Frank,
      -- where the Japanese and UK Super Deluxe editions share zero Recordings
      -- and the Japanese Recordings carry zero canonical ISRCs, yet 12 of their
      -- 13 core tracks share a TIDAL ISRC with the UK edition and agree on
      -- duration to the second. (The two MusicBrainz durations that *do* differ,
      -- by ±38s across an adjacent pair, are a CD index-point difference: the
      -- provider durations for both are identical.) Without this tier the UK
      -- edition is stuck at LOSSLESS while the same audio sits in a Hi-Res
      -- sibling that the planner cannot see.
      --
      -- Two deliberate limits keep it honest and cheap:
      --   * same provider — two providers' ISRC metadata for one release can
      --     disagree, and this is the identity claim, so take the stricter read;
      --   * same release group — a compilation appearance of the same recording
      --     is a different product decision, not this Edition's material. Lift
      --     this only when a measured case needs it.
      --
      -- It establishes the musical slot, nothing else: explicitness, presentation
      -- and quality are gated downstream exactly as for tier 1.
      target_isrc AS MATERIALIZED (
        SELECT DISTINCT
          anchored.track_id AS track_id,
          anchor_item.provider AS provider,
          anchor_item.isrc AS isrc
        FROM source_by_recording anchored
        JOIN ProviderTrackMatches anchor_match
          ON anchor_match.id = anchored.provider_track_match_id
        -- NOT INDEXED: this is a primary-key lookup, but leaving the partial
        -- (provider, isrc) index eligible is exactly what tempts SQLite into
        -- scanning it instead.
        JOIN ProviderItems anchor_item NOT INDEXED
          ON anchor_item.id = anchor_match.provider_track_item_id
        WHERE anchor_item.isrc IS NOT NULL
          AND anchor_item.isrc <> ''
      ),
      -- Scope first, then compare: the provider tracks of every provider release
      -- matched to any edition of THIS release group. Bounded by the release
      -- group, so the ISRC comparison never sees the whole catalogue.
      sibling_track AS MATERIALIZED (
        SELECT DISTINCT
          sibling_item.provider AS provider,
          sibling_item.isrc AS isrc,
          sibling_match.id AS provider_track_match_id
        FROM AlbumEditions sibling_edition
        JOIN ProviderEditionMatches sibling_release_match
          ON sibling_release_match.edition_id = sibling_edition.id
         AND sibling_release_match.match_state = 'accepted'
        JOIN ProviderEditionMembers sibling_member
          ON sibling_member.provider_edition_item_id = sibling_release_match.provider_edition_item_id
        JOIN ProviderItems sibling_item NOT INDEXED
          ON sibling_item.id = sibling_member.member_item_id
        JOIN ProviderTrackMatches sibling_match
          ON sibling_match.provider_edition_member_id = sibling_member.id
         AND sibling_match.match_state = 'accepted'
        WHERE sibling_edition.release_group_id = (
          SELECT release_group_id FROM AlbumEditions WHERE id = ?
        )
          AND sibling_item.isrc IS NOT NULL
          AND sibling_item.isrc <> ''
      ),
      -- UNION, not UNION ALL: a source reached by both tiers is one candidate.
      candidate_source AS MATERIALIZED (
        SELECT track_id, provider_track_match_id FROM source_by_recording
        UNION
        SELECT anchor.track_id, sibling.provider_track_match_id
        FROM target_isrc anchor
        JOIN sibling_track sibling
          ON sibling.provider = anchor.provider
         AND sibling.isrc = anchor.isrc
      )
    ` + CANDIDATE_ROW_SQL;

/**
 * Peak above loudness per provider release, for releases that state both. The
 * gain is the album's; the peak is the highest of its tracks.
 */
function releaseDynamics(rows: readonly CandidateRow[]): Map<number, number> {
  const loudness = new Map<number, { gain: number; peak: number }>();
  for (const row of rows) {
    if (row.replay_gain == null || !row.peak) continue;
    const known = loudness.get(row.provider_edition_match_id);
    if (!known) loudness.set(row.provider_edition_match_id, { gain: row.replay_gain, peak: row.peak });
    else known.peak = Math.max(known.peak, row.peak);
  }
  const REFERENCE_LUFS = 18;
  return new Map([...loudness].map(([id, { gain, peak }]) => [id, REFERENCE_LUFS + gain + 20 * Math.log10(peak)]));
}

function digestCandidateRows(rows: readonly CandidateRow[]): string {
  const candidateDigest = crypto.createHash("sha256");
  for (const row of rows) {
    candidateDigest.update([
      row.provider_edition_match_id, row.relation, row.source_track_count,
      row.release_explicit, row.provider_edition_member_id, row.provider_item_id,
      row.provider_track_match_id, row.matcher_version, row.decision_source,
      row.track_id, row.track_explicit,
      row.track_variant_id, row.track_quality, row.track_codec, row.track_bitrate,
      row.track_availability,
      row.release_variant_id, row.release_quality, row.release_codec, row.release_bitrate,
      row.release_availability,
    ].join(""));
    candidateDigest.update("");
  }
  return candidateDigest.digest("hex");
}

function policyHashForCandidateRows(input: {
  rows: readonly CandidateRow[];
  trackIds: readonly number[];
  qualityProfileId: number;
  allowedQualities: readonly NormalizedAudioQuality[];
  preferenceOrder: readonly NormalizedAudioQuality[];
  cutoff: NormalizedAudioQuality;
  continueUpgradesAfterCutoff: boolean;
  providerPriority: readonly string[];
  preferredProviderEditionMatchId: number | null;
}): string {
  return crypto.createHash("sha256").update(JSON.stringify({
    candidates: digestCandidateRows(input.rows),
    trackIds: input.trackIds,
    qualityProfileId: input.qualityProfileId,
    allowedQualities: input.allowedQualities,
    preferenceOrder: input.preferenceOrder,
    cutoff: input.cutoff,
    continueUpgradesAfterCutoff: input.continueUpgradesAfterCutoff,
    providerPriority: input.providerPriority,
    preferredProviderEditionMatchId: input.preferredProviderEditionMatchId,
  })).digest("hex");
}

/**
 * Policy hashes for one edition before and after a matcher-version bump.
 *
 * The candidate read stays outside the write gate. `hashAfter` substitutes the
 * new matcher version on the automatic matches the bump will touch, and nothing
 * else, so it is the hash `compute()` would store after that bump. Returns null
 * when the edition has no plannable profile; the caller replans instead.
 */
export function previewEditionPolicyHashes(
  db: Database.Database,
  input: {
    libraryId: number;
    editionId: number;
    providerPriority: readonly string[];
    bumpedTrackMatchIds: ReadonlySet<number>;
    nextMatcherVersion: number;
  },
): { hashBefore: string; hashAfter: string } | null {
  const context = db.prepare(`
    SELECT
      COALESCE(library_album.locked, 0) AS locked,
      library.quality_profile_id,
      profile.allowed_source_formats,
      profile.preference_order,
      profile.cutoff,
      profile.continue_upgrades,
      primary_source.provider_edition_match_id AS current_primary_provider_edition_match_id
    FROM Libraries library
    JOIN AlbumEditions edition ON edition.id = ?
    JOIN quality_profiles profile ON profile.id = library.quality_profile_id
    LEFT JOIN LibraryAlbums library_album
      ON library_album.library_id = library.id
     AND library_album.release_group_id = edition.release_group_id
    LEFT JOIN LibraryEditions monitored_edition
      ON monitored_edition.library_id = library.id
     AND monitored_edition.edition_id = edition.id
    LEFT JOIN AcquisitionPlans current_plan
      ON current_plan.library_id = monitored_edition.library_id
     AND current_plan.edition_id = monitored_edition.edition_id
     AND current_plan.plan_key = monitored_edition.preferred_plan_key
    LEFT JOIN AcquisitionPlanSources primary_source
      ON primary_source.plan_id = current_plan.id
     AND primary_source.role = 'primary'
    WHERE library.id = ?
  `).get(input.editionId, input.libraryId) as {
    locked: number;
    quality_profile_id: number;
    allowed_source_formats: string;
    preference_order: string;
    cutoff: string;
    continue_upgrades: number;
    current_primary_provider_edition_match_id: number | null;
  } | undefined;
  if (!context) return null;
  const orderedTrackIds = (db.prepare(`
    SELECT id FROM Tracks
    WHERE album_edition_id = ?
    ORDER BY medium_position, position, id
  `).all(input.editionId) as Array<{ id: number }>).map(({ id }) => id);
  if (orderedTrackIds.length === 0) return null;
  const allowedQualities = parseQualityList(context.allowed_source_formats);
  const preferenceOrder = parseQualityList(context.preference_order);
  const cutoff = parseQuality(context.cutoff);
  if (allowedQualities.length === 0 || preferenceOrder.length === 0 || !cutoff) return null;
  const rows = dropSharedItemCandidates(loadAcquisitionCandidateRows(db, input.editionId));
  const shared = {
    trackIds: orderedTrackIds,
    qualityProfileId: context.quality_profile_id,
    allowedQualities,
    preferenceOrder,
    cutoff,
    continueUpgradesAfterCutoff: Boolean(context.continue_upgrades),
    providerPriority: input.providerPriority,
    preferredProviderEditionMatchId: context.locked
      ? context.current_primary_provider_edition_match_id
      : null,
  };
  const bumped = rows.map((row) =>
    row.decision_source !== "manual" && input.bumpedTrackMatchIds.has(row.provider_track_match_id)
      ? { ...row, matcher_version: input.nextMatcherVersion }
      : row,
  );
  return {
    hashBefore: policyHashForCandidateRows({ ...shared, rows }),
    hashAfter: policyHashForCandidateRows({ ...shared, rows: bumped }),
  };
}

export interface AcquisitionPlanComputeInput {
  libraryId: number;
  editionId: number;
  providerPriority: readonly string[];
  plannerVersion: number;
  preferredProviderEditionMatchId?: number;
  /** Explicit single-source lock. Never implied by a preference. */
  exclusiveSource?: boolean;
  /** The plan somebody picked just now. */
  chosenPlanKey?: string;
}

export type PreparedAcquisitionPlan =
  | {
      kind: "unchanged";
      needsWrite: false;
      libraryId: number;
      editionId: number;
      selectedPlanId: number | null;
    }
  | {
      kind: "clear";
      needsWrite: true;
      libraryId: number;
      editionId: number;
      selectedPlanId: null;
    }
  | {
      kind: "store";
      needsWrite: true;
      libraryId: number;
      editionId: number;
      plans: OptimizedAcquisitionPlan[];
      targetTrackCount: number;
      preferredPlanKey: string | null;
      lockPreference: boolean;
      plannerVersion: number;
      policyHash: string;
      explicitOverride: boolean;
      contextPlanSelectionMode: "auto" | "manual" | null;
      contextPreferredPlanKey: string | null;
      sourceCount: number;
      planTimer: ReturnType<typeof createCurationPhaseTimer>;
    };

export interface EvaluatedAcquisitionPlans {
  targetTrackCount: number;
  plans: OptimizedAcquisitionPlan[];
  policyHash: string;
  /**
   * Canonical recordings covered by any eligible plan, each with the provider
   * track the best-ranked plan covering it would download.
   */
  sourceItemByRecording: Map<number, number>;
  /** Best-ranked (rank 0) eligible plan summary, if any. */
  bestPlan: {
    explicit_content: PlanExplicitContent;
    quality_rank: number;
    /** Peak above loudness of a single-source plan, in dB. */
    dynamics_db: number | null;
  } | null;
  /** Whether any eligible plan satisfies curation viability (coverage * 2 > targetTrackCount). */
  viable: boolean;
}

export class AcquisitionPlanningService {
  private readonly repository: AcquisitionPlanRepository;

  constructor(private readonly db: Database.Database) {
    this.repository = new AcquisitionPlanRepository(db);
  }

  /**
   * Cheap set-based pre-filter: returns the subset of `editionIds` that have
   * at least one non-video track whose canonical recording has an accepted
   * `ProviderTrackMatches` row. Any edition outside this set is guaranteed to
   * produce zero acquisition plans (both Tier 1 and Tier 2 ISRC require a
   * recording match), so callers can skip per-edition planning completely.
   */
  static editionIdsWithAcceptedMatches(
    db: Database.Database,
    editionIds: readonly number[],
  ): Set<number> {
    const matched = new Set<number>();
    if (editionIds.length === 0) return matched;
    for (let start = 0; start < editionIds.length; start += 800) {
      const chunk = editionIds.slice(start, start + 800);
      const rows = db.prepare(`
        SELECT DISTINCT target.album_edition_id AS edition_id
        FROM Tracks target
        JOIN Recordings recording
          ON recording.id = target.recording_id
         AND recording.is_video = 0
        WHERE target.album_edition_id IN (${chunk.map(() => "?").join(",")})
          AND target.recording_id IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM ProviderTrackMatches track_match
            WHERE track_match.recording_id = target.recording_id
              AND track_match.match_state = 'accepted'
          )
      `).all(...chunk) as Array<{ edition_id: number }>;
      for (const row of rows) matched.add(row.edition_id);
    }
    return matched;
  }

  private loadPlanningContext(libraryId: number, editionId: number): PlanningContextRow {
    const context = this.db.prepare(`
      SELECT
        monitored_edition.id AS library_edition_id,
        monitored_edition.selection_mode,
        COALESCE(library_album.locked, 0) AS locked,
        library.quality_profile_id,
        profile.allowed_source_formats,
        profile.preference_order,
        profile.cutoff,
        profile.continue_upgrades,
        monitored_edition.preferred_plan_key,
        monitored_edition.plan_selection_mode,
        primary_source.provider_edition_match_id AS current_primary_provider_edition_match_id,
        edition.title AS edition_title,
        edition.disambiguation AS edition_disambiguation
      FROM Libraries library
      JOIN AlbumEditions edition ON edition.id = ?
      JOIN quality_profiles profile ON profile.id = library.quality_profile_id
      LEFT JOIN LibraryAlbums library_album
        ON library_album.library_id = library.id
       AND library_album.release_group_id = edition.release_group_id
      LEFT JOIN LibraryEditions monitored_edition
        ON monitored_edition.library_id = library.id
       AND monitored_edition.edition_id = edition.id
      LEFT JOIN AcquisitionPlans current_plan
        ON current_plan.library_id = monitored_edition.library_id
       AND current_plan.edition_id = monitored_edition.edition_id
       AND current_plan.plan_key = monitored_edition.preferred_plan_key
      LEFT JOIN AcquisitionPlanSources primary_source
        ON primary_source.plan_id = current_plan.id
       AND primary_source.role = 'primary'
      WHERE library.id = ?
    `).get(editionId, libraryId) as PlanningContextRow | undefined;
    if (!context) {
      throw new Error(
        `Library ${libraryId} or edition ${editionId} was not found`,
      );
    }
    if (context.preferred_plan_key) {
      const current = this.db.prepare("SELECT id FROM AcquisitionPlans WHERE library_id=? AND edition_id=? AND plan_key=?")
        .get(libraryId, editionId, context.preferred_plan_key) as { id: number } | undefined;
      if (current) context.preferred_plan_key = persistedResourceAcquisitionPlanKey(this.db, current.id) ?? context.preferred_plan_key;
    }
    return context;
  }

  private hasPersistedPlansOrPreference(libraryId: number, editionId: number): boolean {
    const hasPlan = this.db.prepare(`
      SELECT 1 FROM AcquisitionPlans WHERE library_id = ? AND edition_id = ? LIMIT 1
    `).get(libraryId, editionId);
    if (hasPlan) return true;
    const hasPref = this.db.prepare(`
      SELECT 1 FROM LibraryEditions
      WHERE library_id = ? AND edition_id = ? AND preferred_plan_key IS NOT NULL
      LIMIT 1
    `).get(libraryId, editionId);
    return Boolean(hasPref);
  }

  private buildCandidateInputs(input: {
    libraryId: number;
    editionId: number;
    providerPriority: readonly string[];
    preferredProviderEditionMatchId?: number;
    fillHoles?: boolean;
    context: PlanningContextRow;
  }) {
    const trackRows = this.db.prepare(`
      SELECT id, recording_id
      FROM Tracks
      WHERE album_edition_id = ?
      ORDER BY medium_position, position, id
    `).all(input.editionId) as Array<{ id: number; recording_id: number | null }>;
    const orderedTrackIds = trackRows.map(({ id }) => id);
    const recordingByTrackId = new Map<number, number>();
    for (const row of trackRows) {
      if (row.recording_id != null) recordingByTrackId.set(row.id, row.recording_id);
    }

    const allowedQualities = parseQualityList(input.context.allowed_source_formats);
    const preferenceOrder = parseQualityList(input.context.preference_order);
    const cutoff = parseQuality(input.context.cutoff);
    if (allowedQualities.length === 0 || preferenceOrder.length === 0 || !cutoff) {
      throw new Error(`Quality profile ${input.context.quality_profile_id} has invalid normalized policy`);
    }
    const profile: AcquisitionQualityProfile = {
      allowedQualities: new Set(allowedQualities),
      preferenceOrder,
      cutoff,
      continueUpgradesAfterCutoff: Boolean(input.context.continue_upgrades),
    };

    const planTimer = createCurationPhaseTimer();
    const loadedRows = orderedTrackIds.length === 0
      ? []
      : planTimer.phase(`plan:candidate-sql[ed${input.editionId}]`, () =>
          loadAcquisitionCandidateRows(this.db, input.editionId, input));
    // Matcher version is a cache stamp, not a veto. A bump must not empty the
    // candidate set. The shared-item rule is applied to the stored rows: one
    // automatic provider item offered for more than one canonical track is a
    // candidate for none of them. A duplicate listing of one track stays.
    const rows = dropSharedItemCandidates(loadedRows);

    const dynamics = releaseDynamics(rows);
    const sourceById = new Map<number, AcquisitionSourceCandidate>();
    const matchById = new Map<string, AcquisitionSourceCandidate["trackMatches"][number]>();
    for (const row of rows) {
      let source = sourceById.get(row.provider_edition_match_id);
      if (!source) {
        source = {
          provider: row.provider,
          providerEditionMatchId: row.provider_edition_match_id,
          relation: row.relation,
          sourceTrackCount: row.source_track_count,
          albumDownloadSafe: row.relation === "exact",
          releaseExplicit: row.release_explicit == null ? null : Boolean(row.release_explicit),
          isThisEdition: row.matched_edition_id === input.editionId,
          dynamicsDb: dynamics.get(row.provider_edition_match_id) ?? null,
          trackMatches: [],
        };
        sourceById.set(row.provider_edition_match_id, source);
      }
      const trackMatchKey = `${row.provider_track_match_id}:${row.track_id}`;
      let trackMatch = matchById.get(trackMatchKey);
      if (!trackMatch) {
        trackMatch = {
          providerTrackMatchId: row.provider_track_match_id,
          providerEditionMemberId: row.provider_edition_member_id,
          providerItemId: row.provider_item_id,
          trackId: row.track_id,
          explicit: row.track_explicit == null ? null : Boolean(row.track_explicit),
          variants: [],
        };
        (source.trackMatches as Array<typeof trackMatch>).push(trackMatch);
        matchById.set(trackMatchKey, trackMatch);
      }
      const trackQuality = parseQuality(row.track_quality);
      const releaseQuality = parseQuality(row.release_quality);
      // The delivered properties travel with the variant so the optimizer can
      // separate two offers of the same class — a provider tier alone cannot.
      const variant = trackQuality && row.track_variant_id != null
        ? {
          id: row.track_variant_id,
          quality: trackQuality,
          available: isAvailable(row.track_availability),
          codec: row.track_codec,
          bitrateKbps: row.track_bitrate,
        }
        : releaseQuality && row.release_variant_id != null
          ? {
            id: row.release_variant_id,
            quality: releaseQuality,
            available: isAvailable(row.release_availability),
            codec: row.release_codec,
            bitrateKbps: row.release_bitrate,
          }
          : null;
      if (
        variant
        && !trackMatch.variants.some((candidate) =>
          candidate.id === variant.id && candidate.quality === variant.quality)
      ) {
        (trackMatch.variants as Array<typeof variant>).push(variant);
      }
    }

    const policyHash = policyHashForCandidateRows({
      rows,
      trackIds: orderedTrackIds,
      qualityProfileId: input.context.quality_profile_id,
      allowedQualities,
      preferenceOrder,
      cutoff,
      continueUpgradesAfterCutoff: profile.continueUpgradesAfterCutoff,
      providerPriority: input.providerPriority,
      preferredProviderEditionMatchId: input.preferredProviderEditionMatchId ?? (
        input.context.locked
          ? input.context.current_primary_provider_edition_match_id
          : null
      ),
    });

    return {
      orderedTrackIds,
      recordingByTrackId,
      profile,
      planTimer,
      sourceById,
      policyHash,
    };
  }

  private enumerateEligiblePlans(input: {
    editionId: number;
    context: PlanningContextRow;
    orderedTrackIds: number[];
    profile: AcquisitionQualityProfile;
    sourceById: Map<number, AcquisitionSourceCandidate>;
    providerPriority: readonly string[];
    preferredProviderEditionMatchId?: number;
    exclusiveSource?: boolean;
    planTimer: ReturnType<typeof createCurationPhaseTimer>;
  }): OptimizedAcquisitionPlan[] {
    const explicitPreference = input.preferredProviderEditionMatchId;
    const preservedManualPreference = input.context.locked
      ? input.context.current_primary_provider_edition_match_id
      : null;
    const preferredProviderEditionMatchId = explicitPreference ?? preservedManualPreference;
    const sources = [...input.sourceById.values()];
    if (
      preferredProviderEditionMatchId != null
      && !input.sourceById.has(preferredProviderEditionMatchId)
      && explicitPreference != null
    ) {
      throw new Error("The selected provider offer has no accepted track matches for this edition");
    }
    if (sources.length === 0) return [];

    // The preferred offer is the primary source, not an exclusive lock: the
    // optimizer may still cover missing canonical tracks from another accepted
    // Provider Edition of the same provider unless exclusivity was requested.
    const enumerated = input.planTimer.phase(`plan:enumerate[ed${input.editionId}]`, () => enumerateAcquisitionPlans({
      orderedTrackIds: input.orderedTrackIds,
      profile: input.profile,
      sources,
      providerPriority: input.providerPriority,
      preferredProviderEditionMatchId,
      exclusive: input.exclusiveSource === true,
      preferExplicit: getConfigSection("filtering").prefer_explicit !== false,
    }));
    const plans = [...new Map(enumerated.map((plan) => {
      const planKey = resourceAcquisitionPlanKey(this.db, plan);
      return [planKey, { ...plan, planKey }] as const;
    })).values()];
    if (plans.length === 0) return [];

    // A specifically clean or explicit Edition takes only its own rendition.
    // Curation and the download path take rank 0, so this has to happen before
    // a plan is chosen.
    // Some entirely-spatial Editions carry the marker only on their Recordings
    // (155 in the corpus); the comments settle it when unanimous.
    const recordingComments = (this.db.prepare(`
      SELECT recording.disambiguation
      FROM Tracks track
      JOIN Recordings recording ON recording.id = track.recording_id
      WHERE track.album_edition_id = ?
    `).all(input.editionId) as Array<{ disambiguation: string | null }>)
      .map(({ disambiguation }) => disambiguation);
    return eligiblePlansForEdition(
      plans,
      input.context.edition_title,
      input.context.edition_disambiguation,
      recordingComments,
    );
  }

  /**
   * Read-only evaluation of every viable acquisition plan for one canonical
   * Edition in one Library. Never writes to SQLite and needs no write gate.
   *
   * Used by curation (to score candidate editions without persisting plans for
   * unselected pressings) and by the Album availability page (to display the
   * alternatives of an edition).
   */
  evaluate(input: {
    libraryId: number;
    editionId: number;
    providerPriority: readonly string[];
    preferredProviderEditionMatchId?: number;
    exclusiveSource?: boolean;
    /** False leaves out tracks taken from an equal recording: they complete an edition, they are no reason to choose it. */
    fillHoles?: boolean;
  }): EvaluatedAcquisitionPlans {
    const context = this.loadPlanningContext(input.libraryId, input.editionId);
    const {
      orderedTrackIds,
      recordingByTrackId,
      profile,
      planTimer,
      sourceById,
      policyHash,
    } = this.buildCandidateInputs({ ...input, context });
    if (orderedTrackIds.length === 0 || sourceById.size === 0) {
      return {
        targetTrackCount: orderedTrackIds.length,
        plans: [],
        policyHash,
        sourceItemByRecording: new Map(),
        bestPlan: null,
        viable: false,
      };
    }

    const rankedPlans = this.enumerateEligiblePlans({
      editionId: input.editionId,
      context,
      orderedTrackIds,
      profile,
      sourceById,
      providerPriority: input.providerPriority,
      preferredProviderEditionMatchId: input.preferredProviderEditionMatchId,
      exclusiveSource: input.exclusiveSource,
      planTimer,
    });
    const itemByTrackMatchId = new Map<number, number>();
    for (const source of sourceById.values()) {
      for (const match of source.trackMatches) {
        if (match.providerItemId != null) {
          itemByTrackMatchId.set(match.providerTrackMatchId, match.providerItemId);
        }
      }
    }
    const sourceItemByRecording = new Map<number, number>();
    let viable = false;
    for (const plan of rankedPlans) {
      if (orderedTrackIds.length > 0 && plan.coverage * 2 > orderedTrackIds.length) {
        viable = true;
      }
      for (const track of plan.tracks) {
        const recordingId = recordingByTrackId.get(track.trackId);
        const itemId = itemByTrackMatchId.get(track.providerTrackMatchId);
        if (recordingId != null && itemId != null && !sourceItemByRecording.has(recordingId)) {
          sourceItemByRecording.set(recordingId, itemId);
        }
      }
    }
    const top = rankedPlans[0];
    return {
      targetTrackCount: orderedTrackIds.length,
      plans: rankedPlans,
      policyHash,
      sourceItemByRecording,
      bestPlan: top
        ? {
            explicit_content: top.explicitContent,
            quality_rank: planQualityRank(profile, top),
            dynamics_db: top.composition === "single_source" ? sourceById.get(top.sourceIds[0])?.dynamicsDb ?? null : null,
          }
        : null,
      viable,
    };
  }

  /**
   * Read-only plan computation for one canonical Edition in one Library.
   *
   * Runs candidate SQL, set-cover enumeration, rendition filtering, and
   * fingerprint diffing without mutating SQLite so callers can execute it
   * outside `withSqliteWriteGate` and skip the write lock completely when
   * `needsWrite` is false.
   */
  preparePlan(input: AcquisitionPlanComputeInput): PreparedAcquisitionPlan {
    const context = this.loadPlanningContext(input.libraryId, input.editionId);
    const {
      orderedTrackIds,
      profile,
      planTimer,
      sourceById,
      policyHash,
    } = this.buildCandidateInputs({ ...input, context });
    if (orderedTrackIds.length === 0) {
      if (this.hasPersistedPlansOrPreference(input.libraryId, input.editionId)) {
        return {
          kind: "clear",
          needsWrite: true,
          libraryId: input.libraryId,
          editionId: input.editionId,
          selectedPlanId: null,
        };
      }
      return {
        kind: "unchanged",
        needsWrite: false,
        libraryId: input.libraryId,
        editionId: input.editionId,
        selectedPlanId: null,
      };
    }

    // Nothing this plan is derived from has changed, so rebuilding it would
    // reproduce it exactly. Skipping is what makes a refresh cheap without
    // letting curation read a stale plan: an input that *did* change lands in
    // the digest and the plan is rebuilt on the spot.
    //
    // A caller steering the outcome (a picked plan, an explicit provider
    // preference, an exclusive-source lock) is asking for a decision rather than for the
    // cached one, so those always recompute.
    const explicitOverride = input.chosenPlanKey != null
      || input.preferredProviderEditionMatchId != null
      || input.exclusiveSource === true;
    if (!explicitOverride) {
      const unchanged = this.repository.plansMatchFingerprint({
        libraryId: input.libraryId,
        editionId: input.editionId,
        plannerVersion: input.plannerVersion,
        policyHash,
      });
      if (unchanged) {
        planTimer.report(`edition ${input.editionId} (unchanged)`);
        return {
          kind: "unchanged",
          needsWrite: false,
          libraryId: input.libraryId,
          editionId: input.editionId,
          selectedPlanId: unchanged.selectedPlanId,
        };
      }
    }

    const rankedPlans = this.enumerateEligiblePlans({
      editionId: input.editionId,
      context,
      orderedTrackIds,
      profile,
      sourceById,
      providerPriority: input.providerPriority,
      preferredProviderEditionMatchId: input.preferredProviderEditionMatchId,
      exclusiveSource: input.exclusiveSource,
      planTimer,
    });
    if (rankedPlans.length === 0) {
      if (this.hasPersistedPlansOrPreference(input.libraryId, input.editionId)) {
        return {
          kind: "clear",
          needsWrite: true,
          libraryId: input.libraryId,
          editionId: input.editionId,
          selectedPlanId: null,
        };
      }
      return {
        kind: "unchanged",
        needsWrite: false,
        libraryId: input.libraryId,
        editionId: input.editionId,
        selectedPlanId: null,
      };
    }

    return {
      kind: "store",
      needsWrite: true,
      libraryId: input.libraryId,
      editionId: input.editionId,
      plans: rankedPlans,
      targetTrackCount: orderedTrackIds.length,
      // The library's standing plan choice outranks the planner's own ordering,
      // and survives replanning because it is keyed by plan shape, not row id.
      preferredPlanKey: input.chosenPlanKey ?? (context.plan_selection_mode === "manual" || context.locked
        ? context.preferred_plan_key
        : null),
      // The album lock covers the monitored state, the edition choice and the
      // provider/plan choice alike.
      lockPreference: input.chosenPlanKey != null || Boolean(context.locked),
      plannerVersion: input.plannerVersion,
      policyHash,
      explicitOverride,
      contextPlanSelectionMode: context.plan_selection_mode,
      contextPreferredPlanKey: context.preferred_plan_key,
      sourceCount: sourceById.size,
      planTimer,
    };
  }

  /**
   * Persist a plan prepared by `preparePlan()`. Performs zero SQLite writes or
   * transactions when the prepared plan is unchanged.
   */
  commitPreparedPlan(prepared: PreparedAcquisitionPlan): number | null {
    if (!prepared.needsWrite) {
      return prepared.selectedPlanId;
    }
    if (prepared.kind === "clear") {
      if (this.hasPersistedPlansOrPreference(prepared.libraryId, prepared.editionId)) {
        this.repository.clear(prepared.libraryId, prepared.editionId);
      }
      return null;
    }
    if (!prepared.explicitOverride) {
      const alreadyCurrent = this.repository.plansMatchFingerprint({
        libraryId: prepared.libraryId,
        editionId: prepared.editionId,
        plannerVersion: prepared.plannerVersion,
        policyHash: prepared.policyHash,
      });
      if (alreadyCurrent) {
        prepared.planTimer.report(`edition ${prepared.editionId} (unchanged)`);
        return alreadyCurrent.selectedPlanId;
      }
    }
    const result = prepared.planTimer.phase("plan:persist", () => this.repository.storeChosenPlan({
      libraryId: prepared.libraryId,
      editionId: prepared.editionId,
      plans: prepared.plans,
      targetTrackCount: prepared.targetTrackCount,
      preferredPlanKey: prepared.preferredPlanKey,
      lockPreference: prepared.lockPreference,
      plannerVersion: prepared.plannerVersion,
      policyHash: prepared.policyHash,
    }));
    prepared.planTimer.report(
      `edition ${prepared.editionId} (${prepared.sourceCount} source(s), ${prepared.targetTrackCount} track(s))`,
    );
    if (!result) {
      if (this.hasPersistedPlansOrPreference(prepared.libraryId, prepared.editionId)) {
        this.repository.clear(prepared.libraryId, prepared.editionId);
      }
      return null;
    }
    if (result.preferenceUnavailable) {
      console.warn(
        `[AcquisitionPlanning] Locked plan ${prepared.contextPreferredPlanKey} for edition `
        + `${prepared.editionId} in library ${prepared.libraryId} is no longer offered; `
        + "keeping it selected and marked unavailable rather than substituting another",
      );
    } else if (prepared.contextPlanSelectionMode === "manual" && !result.preferenceHonored) {
      // Either the chosen alternative no longer exists, or it still exists but
      // now covers fewer canonical tracks than the best plan. Both are grounds
      // to overrule the user; neither is grounds to do it silently. The row now
      // carries the best-ranked plan; only its provenance needs correcting.
      console.warn(
        `[AcquisitionPlanning] Preferred plan ${prepared.contextPreferredPlanKey} for edition `
        + `${prepared.editionId} in library ${prepared.libraryId} `
        + (result.preferenceLostCoverage
          ? "no longer covers as many tracks as the best plan"
          : "is no longer available")
        + "; using the best-ranked plan",
      );
    }
    return result.selectedPlanId;
  }

  /**
   * Work out the acquisition plans for one canonical Edition in one Library and
   * store the one that runs.
   *
   * Returns the id of the plan the monitored Edition ended up executing, or
   * null when there is no viable plan (or nothing monitored to record a choice
   * on).
   */
  compute(input: AcquisitionPlanComputeInput): number | null {
    return this.commitPreparedPlan(this.preparePlan(input));
  }
}

export interface MonitoredEditionRef {
  libraryId: number;
  editionId: number;
}

/**
 * Rebuild acquisition plans for monitored editions whose selected plan was
 * deleted (provider rematch / re-ingest). Without this, Download Missing sees
 * no current plan and reports "nothing missing" while the album page shows
 * empty local files.
 */
export function replanMonitoredEditions(
  db: Database.Database,
  editions: readonly MonitoredEditionRef[],
  plannerVersion = ACQUISITION_PLANNER_VERSION,
): number {
  if (editions.length === 0) return 0;
  const providerPriority = getAcquisitionProviderPriority();
  const planner = new AcquisitionPlanningService(db);
  const seen = new Set<string>();
  let rebuilt = 0;
  for (const edition of editions) {
    const key = `${edition.libraryId}:${edition.editionId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const monitored = db.prepare(`
      SELECT 1 FROM LibraryEditions
      WHERE library_id = ? AND edition_id = ?
    `).get(edition.libraryId, edition.editionId);
    if (!monitored) continue;
    planner.compute({
      libraryId: edition.libraryId,
      editionId: edition.editionId,
      providerPriority,
      plannerVersion,
    });
    rebuilt += 1;
  }
  return rebuilt;
}

export interface ReplanMonitoredEditionsResult {
  rebuilt: number;
  unchanged: number;
  deferred: MonitoredEditionRef[];
}

/**
 * Per-edition prepare -> gated commit loop for monitored editions.
 *
 * Runs candidate SQL, optimizer enumeration, and fingerprint checks completely
 * outside the SQLite write gate, skips the gate when a plan is unchanged, and
 * defers only busy editions (`AcquisitionPlanInUseError`) so one active
 * download never rolls back sibling editions.
 */
export type AcquisitionPlanWriteGate = <T>(
  work: () => (T extends PromiseLike<unknown> ? never : T),
  label?: string,
) => Promise<T>;

export async function replanMonitoredEditionsAsync(
  db: Database.Database,
  editions: readonly MonitoredEditionRef[],
  options: {
    writeGate?: AcquisitionPlanWriteGate;
    label?: string;
    plannerVersion?: number;
    deferInUse?: boolean;
  } = {},
): Promise<ReplanMonitoredEditionsResult> {
  if (editions.length === 0) return { rebuilt: 0, unchanged: 0, deferred: [] };
  const providerPriority = getAcquisitionProviderPriority();
  const planner = new AcquisitionPlanningService(db);
  const plannerVersion = options.plannerVersion ?? ACQUISITION_PLANNER_VERSION;
  const label = options.label ?? "provider-release-replan";
  const deferInUse = options.deferInUse ?? true;
  const writeGate: AcquisitionPlanWriteGate = options.writeGate ?? (async (work, gateLabel) => {
    await Promise.resolve();
    return enterWriteGate(() => withGlobalSqliteWriteLock(work, undefined, gateLabel));
  });
  const isMonitored = db.prepare(`
    SELECT 1 FROM LibraryEditions
    WHERE library_id = ? AND edition_id = ?
  `);
  const seen = new Set<string>();
  let rebuilt = 0;
  let unchanged = 0;
  const deferred: MonitoredEditionRef[] = [];

  for (const edition of editions) {
    const key = `${edition.libraryId}:${edition.editionId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // An unchanged plan never waits for the gate, and one artist can have hundreds.
    await yieldToEventLoop();
    if (!isMonitored.get(edition.libraryId, edition.editionId)) continue;

    const prepared = planner.preparePlan({
      libraryId: edition.libraryId,
      editionId: edition.editionId,
      providerPriority,
      plannerVersion,
    });
    if (!prepared.needsWrite) {
      unchanged += 1;
      continue;
    }

    try {
      const committed = await writeGate(() => {
        if (!isMonitored.get(edition.libraryId, edition.editionId)) return false;
        planner.commitPreparedPlan(prepared);
        return true;
      }, label);
      if (committed) rebuilt += 1;
    } catch (error) {
      if (deferInUse && error instanceof AcquisitionPlanInUseError) {
        deferred.push(edition);
        console.warn(
          `[AcquisitionPlanning] deferring replan of library ${edition.libraryId} `
          + `edition ${edition.editionId}: ${error.message}`,
        );
        continue;
      }
      throw error;
    }
  }
  return { rebuilt, unchanged, deferred };
}

export function listStrandedMonitoredEditions(
  db: Database.Database,
  artistId?: string,
): MonitoredEditionRef[] {
  return db.prepare(`
    SELECT le.library_id AS libraryId, le.edition_id AS editionId
    FROM LibraryEditions le
    JOIN Libraries library ON library.id = le.library_id
    JOIN AlbumEditions ae ON ae.id = le.edition_id
    JOIN Albums a ON a.id = ae.release_group_id
    JOIN LibraryAlbums la
      ON la.library_id = le.library_id
     AND la.release_group_id = a.id
    WHERE library.enabled = 1
      ${artistId ? "AND a.artist_metadata_id IN (SELECT id FROM ArtistMetadata WHERE id = ? OR mbid = ?)" : ""}
      AND (
        le.preferred_plan_key IS NULL
        OR NOT EXISTS (
          SELECT 1 FROM AcquisitionPlans p
          WHERE p.library_id = le.library_id
            AND p.edition_id = le.edition_id
            AND p.plan_key = le.preferred_plan_key
        )
      )
  `).all(...(artistId ? [artistId, artistId] : [])) as MonitoredEditionRef[];
}
