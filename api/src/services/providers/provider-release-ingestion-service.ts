import type Database from "better-sqlite3";
import { invalidateAcquisitionPlans } from "../music/acquisition-plan-ownership.js";
import {
  ProviderCatalogRepository,
  preservesStoredProviderAvailability,
  type ProviderArtistCreditFacts,
  type ProviderAudioVariantInput,
  type ProviderItemFacts,
  resolveAudioVariantRow,
} from "./provider-catalog-repository.js";
import {
  ProviderMatchRepository,
  type ProviderMatchDecision,
  type ProviderTrackMatchInput,
} from "../music/provider-match-repository.js";
import {
  assignRankedTrackMatches,
  describeTrackMatch,
  hasOtherSongTitle,
  trackMatchMethodRank,
  TRACK_MATCH_THRESHOLD,
  type MatchProviderTrack,
  type MatchTargetTrack,
  type TrackMatchEvidence,
  titleWithReleaseVersion,
} from "../music/provider-track-matcher.js";
import { replanMonitoredEditions, type MonitoredEditionRef } from "../music/acquisition-planning-service.js";
import { PROVIDER_TRACK_MATCHER_VERSION } from "../music/provider-track-matcher.js";
import { jsonList, SQL_JSON_LIST } from "../../utils/sql-id-list.js";
import { imitatesEdition } from "../metadata/derivative-release.js";
import { providerTrackComparableTitle } from "../mediafiles/import-matching-utils.js";
import { getProviderSessionCapabilities } from "../providers/provider-session-capabilities.js";

const MIN_AMBIGUITY_MARGIN = 0.1;
/** A title match with the length or the position to back it. */
const NAMED_TRACK_SCORE = 0.9;

/** Same digit-strip rules as provider-release-group-matcher (UPC identity). */
function normalizeBarcodeDigits(value?: string | null): string {
  const digits = String(value || "").replace(/\D+/g, "");
  if (!digits) return "";
  const stripped = digits.replace(/^0+/, "");
  return stripped || "0";
}

/**
 * Ambiguity is judged *within an evidence tier*. A rival supported by weaker
 * evidence cannot cast doubt on a stronger match however close its score: an
 * ISRC match is not made doubtful by a title coincidence, and a proven
 * medium+position+duration slot is not made doubtful by a same-title track
 * sitting elsewhere on the release. Comparing raw scores across tiers is what
 * used to reject structurally certain matches and leave canonical tracks
 * uncovered.
 */
function marginWithinTier(
  best: TrackMatchEvidence,
  rivals: readonly TrackMatchEvidence[],
): number {
  const bestRank = trackMatchMethodRank(best.method);
  let strongestRival = Number.NEGATIVE_INFINITY;
  for (const rival of rivals) {
    if (trackMatchMethodRank(rival.method) > bestRank) continue;
    if (rival.score > strongestRival) strongestRival = rival.score;
  }
  return strongestRival === Number.NEGATIVE_INFINITY
    ? Number.POSITIVE_INFINITY
    : best.score - strongestRival;
}

/** The best evidence in a list, strongest tier first then highest score. */
function bestEvidence(evidence: readonly TrackMatchEvidence[]): TrackMatchEvidence {
  let best: TrackMatchEvidence = { score: 0, method: "none" };
  for (const candidate of evidence) {
    const better = trackMatchMethodRank(candidate.method) < trackMatchMethodRank(best.method)
      || (trackMatchMethodRank(candidate.method) === trackMatchMethodRank(best.method)
        && candidate.score > best.score);
    if (better) best = candidate;
  }
  return best;
}

/**
 * Persisted margins are score differences, so they live in 0..1. "No rival at
 * this tier" is maximal confidence, recorded as 1 rather than Infinity, which
 * SQLite cannot store.
 */
function persistableMargin(margin: number): number {
  return Number.isFinite(margin) ? Math.max(0, Math.min(1, margin)) : 1;
}

/**
 * Margin of the best evidence in a list against the strongest rival of at least
 * the same tier, excluding the best entry itself.
 */
function tierAwareMargin(evidence: readonly TrackMatchEvidence[]): number {
  const best = bestEvidence(evidence);
  const rivals: TrackMatchEvidence[] = [];
  let skippedBest = false;
  for (const candidate of evidence) {
    if (!skippedBest && candidate === best) {
      skippedBest = true;
      continue;
    }
    rivals.push(candidate);
  }
  return marginWithinTier(best, rivals);
}

export interface ProviderReleaseMemberFacts {
  item: ProviderItemFacts & { entityType: "track" | "video" };
  mediumPosition: number;
  position: number;
  number?: string | null;
  contextualTitle?: string | null;
  contextualDurationMs?: number | null;
  credits?: readonly ProviderArtistCreditFacts[];
  audioVariants?: readonly ProviderAudioVariantInput[];
}

export interface StoredReplayDecision {
  editionId: number;
  write: {
    decision: ProviderMatchDecision;
    targetTrackIds: number[];
    sourceMemberIds: number[];
    trackMatches: ProviderTrackMatchInput[];
  } | null;
}

export interface StoredReplayPlan {
  providerEditionItemId: number;
  matcherVersion: number;
  decisions: StoredReplayDecision[];
}

export interface StoredReplayCommit {
  retired: number;
  replan: MonitoredEditionRef[];
}

export interface ProviderReleaseIngestionInput {
  release: ProviderItemFacts & { entityType: "release" };
  canonicalReleaseId: number;
  releaseCredits?: readonly ProviderArtistCreditFacts[];
  releaseAudioVariants?: readonly ProviderAudioVariantInput[];
  members: readonly ProviderReleaseMemberFacts[];
  matcherVersion: number;
  decisionSource?: ProviderMatchDecision["decisionSource"];
}

interface CanonicalTrack {
  id: number;
  recordingId: number;
  target: MatchTargetTrack;
}

interface EditionMatchWrite {
  decision: ProviderMatchDecision;
  targetTrackIds: number[];
  sourceMemberIds: number[];
  trackMatches: ProviderTrackMatchInput[];
}

export interface StoredProviderItemRow {
  id: number;
  provider: string;
  entity_type: string;
  provider_id: string;
  title: string | null;
  version: string | null;
  provider_type: string | null;
  upc: string | null;
  isrc: string | null;
  duration_ms: number | null;
  release_date: string | null;
  explicit: number | null;
  availability: string;
  availability_reason: string | null;
  checked_at: string | null;
  provider_url: string | null;
  cover_id: string | null;
  artwork_url: string | null;
  volume_count: number | null;
  replay_gain: number | null;
  peak: number | null;
  bpm: number | null;
  musical_key: string | null;
  popularity: number | null;
  video_quality: string | null;
  copyright: string | null;
}

interface StoredProviderMemberRow {
  id: number;
  member_item_id: number;
  medium_position: number;
  position: number;
  number: string | null;
  contextual_title: string | null;
  contextual_duration_ms: number | null;
}

export interface PreparedProviderMemberWrite {
  itemKey: string;
  member: ProviderReleaseMemberFacts;
  existingItemId: number | null;
  itemNeedsUpsert: boolean;
  creditsChanged: boolean;
  variantsChanged: boolean;
}

export interface PreparedProviderReleaseWrites {
  provider: string;
  release: ProviderItemFacts & { entityType: "release" };
  releaseCredits?: readonly ProviderArtistCreditFacts[];
  releaseAudioVariants?: readonly ProviderAudioVariantInput[];
  memberVariantContext?: { provider?: string | null };
  existingReleaseId: number | null;
  releaseItemNeedsUpsert: boolean;
  releaseCreditsChanged: boolean;
  releaseVariantsChanged: boolean;
  artistsToUpsert: Array<{ providerId: string; name: string }>;
  existingArtistIds: Map<string, number>;
  existingItemIds: Map<string, number>;
  memberWritesToPersist: PreparedProviderMemberWrite[];
  membersChanged: boolean;
  sameMemberSlots: boolean;
  matchFactsChanged: boolean;
}

export interface PreparedReleaseIngest {
  input: ProviderReleaseIngestionInput;
  decisionSource: ProviderMatchDecision["decisionSource"];
  writes: PreparedProviderReleaseWrites;
  targetEditionIds: number[];
  upcEditionIds: number[];
  skipMatchCommit: boolean;
  storedResult: {
    providerEditionItemId: number;
    releaseMatchId: number | null;
    acceptedTrackCount: number;
  } | null;
  precomputedMatches: Array<{ editionId: number; write: EditionMatchWrite | null }> | null;
  preparedMatchFacts: string | null;
  preloadedEditions: Map<number, {
    targets: CanonicalTrack[];
    singleTitle: string | null;
    imitates: boolean | null;
  }>;
}

function nullableText(value: string | null | undefined): string | null {
  const normalized = String(value ?? "").trim();
  return normalized || null;
}

function effectiveProviderItemValues(stored: StoredProviderItemRow | undefined, facts: ProviderItemFacts) {
  const incomingAvailability = nullableText(facts.availability) || "unknown";
  const incomingReason = nullableText(facts.availabilityReason);
  const incomingCheckedAt = nullableText(facts.checkedAt);
  const keepRestricted = stored != null && preservesStoredProviderAvailability(stored, {
    availability: incomingAvailability,
    availabilityReason: incomingReason,
    playable: facts.playable,
  });
  return {
    title: nullableText(facts.title) ?? stored?.title ?? null,
    version: nullableText(facts.version) ?? stored?.version ?? null,
    provider_type: nullableText(facts.providerType) ?? stored?.provider_type ?? null,
    upc: nullableText(facts.upc) ?? stored?.upc ?? null,
    isrc: nullableText(facts.isrc) ?? stored?.isrc ?? null,
    duration_ms: facts.durationMs ?? stored?.duration_ms ?? null,
    release_date: nullableText(facts.releaseDate) ?? stored?.release_date ?? null,
    explicit: facts.explicit == null ? (stored?.explicit ?? null) : Number(facts.explicit),
    availability: keepRestricted ? stored.availability : incomingAvailability,
    availability_reason: keepRestricted ? stored.availability_reason : incomingReason,
    checked_at_missing: incomingCheckedAt != null && stored?.checked_at == null,
    provider_url: nullableText(facts.providerUrl) ?? stored?.provider_url ?? null,
    cover_id: nullableText(facts.coverId) ?? stored?.cover_id ?? null,
    artwork_url: nullableText(facts.artworkUrl) ?? stored?.artwork_url ?? null,
    volume_count: facts.volumeCount ?? stored?.volume_count ?? null,
    replay_gain: facts.replayGain ?? stored?.replay_gain ?? null,
    peak: facts.peak ?? stored?.peak ?? null,
    bpm: facts.bpm ?? stored?.bpm ?? null,
    musical_key: nullableText(facts.musicalKey) ?? stored?.musical_key ?? null,
    popularity: facts.popularity ?? stored?.popularity ?? null,
    video_quality: nullableText(facts.videoQuality) ?? stored?.video_quality ?? null,
    copyright: nullableText(facts.copyright) ?? stored?.copyright ?? null,
  };
}

function providerItemNeedsUpsert(stored: StoredProviderItemRow | undefined, facts: ProviderItemFacts): boolean {
  if (!stored) return true;
  const next = effectiveProviderItemValues(stored, facts);
  return next.checked_at_missing
    || next.title !== stored.title
    || next.version !== stored.version
    || next.provider_type !== stored.provider_type
    || next.upc !== stored.upc
    || next.isrc !== stored.isrc
    || next.duration_ms !== stored.duration_ms
    || next.release_date !== stored.release_date
    || next.explicit !== stored.explicit
    || next.availability !== stored.availability
    || next.availability_reason !== stored.availability_reason
    || next.provider_url !== stored.provider_url
    || next.cover_id !== stored.cover_id
    || next.artwork_url !== stored.artwork_url
    || next.volume_count !== stored.volume_count
    || next.replay_gain !== stored.replay_gain
    || next.peak !== stored.peak
    || next.bpm !== stored.bpm
    || next.musical_key !== stored.musical_key
    || next.popularity !== stored.popularity
    || next.video_quality !== stored.video_quality
    || next.copyright !== stored.copyright;
}

function providerReleaseMatchFactsChanged(stored: StoredProviderItemRow | undefined, facts: ProviderItemFacts): boolean {
  if (!stored) return true;
  const next = effectiveProviderItemValues(stored, facts);
  return next.title !== stored.title
    || next.version !== stored.version
    || next.upc !== stored.upc
    || next.explicit !== stored.explicit
    || next.availability !== stored.availability;
}

function providerTrackMatchFactsChanged(stored: StoredProviderItemRow | undefined, facts: ProviderItemFacts): boolean {
  if (!stored) return true;
  const next = effectiveProviderItemValues(stored, facts);
  return next.title !== stored.title
    || next.version !== stored.version
    || next.isrc !== stored.isrc
    || next.duration_ms !== stored.duration_ms
    || next.explicit !== stored.explicit
    || next.availability !== stored.availability;
}

const NOT_REPORTED_REASON = "Not reported by the latest provider refresh";

function providerAudioVariantsDiffer(
  storedRows: ReadonlyArray<unknown[]>,
  variants: readonly ProviderAudioVariantInput[] | undefined,
  context?: { provider?: string | null },
): boolean {
  if (!variants) return false;
  const storedByKey = new Map(storedRows.map((row) => [String(row[0]), row] as const));
  const wantedKeys = new Set<string>();
  const capabilities = getProviderSessionCapabilities(context?.provider);
  for (const variant of variants) {
    wantedKeys.add(variant.variantKey);
    // In the order of the columns that loadStoredVariantsByItem reads.
    const desired = Object.values(resolveAudioVariantRow(variant, context?.provider, capabilities));
    const stored = storedByKey.get(variant.variantKey);
    if (!stored) return true;
    for (let i = 0; i < desired.length; i += 1) {
      if ((stored[i] ?? null) !== (desired[i] ?? null)) return true;
    }
  }
  for (const row of storedRows) {
    if (!wantedKeys.has(String(row[0])) && (row[13] ?? null) !== NOT_REPORTED_REASON) {
      return true;
    }
  }
  return false;
}

function providerCreditsDiffer(
  storedRows: ReadonlyArray<unknown[]>,
  credits: readonly ProviderArtistCreditFacts[] | undefined,
  artistByProviderId: ReadonlyMap<string, StoredProviderItemRow>,
): boolean {
  if (!credits) return false;
  const rows: unknown[][] = [];
  for (const credit of [...credits].sort((left, right) => left.ordinal - right.ordinal)) {
    const artist = artistByProviderId.get(credit.providerId);
    if (!artist || artist.title !== credit.name) return true;
    rows.push([
      artist.id,
      credit.ordinal,
      credit.name,
      credit.joinPhrase || "",
      credit.normalizedRole || "other",
      nullableText(credit.providerRole),
    ]);
  }
  return JSON.stringify(storedRows) !== JSON.stringify(rows);
}

function loadProviderItemsByIds(
  db: Database.Database,
  provider: string,
  entityType: ProviderItemFacts["entityType"],
  providerIds: readonly string[],
): Map<string, StoredProviderItemRow> {
  const unique = [...new Set(providerIds.map((id) => nullableText(id)).filter((id): id is string => Boolean(id)))];
  if (unique.length === 0) return new Map();
  const rows = db.prepare(`
    SELECT id, provider, entity_type, provider_id, title, version, provider_type, upc, isrc,
      duration_ms, release_date, explicit, availability, availability_reason, checked_at,
      provider_url, cover_id, artwork_url, volume_count, replay_gain, peak, bpm,
      musical_key, popularity, video_quality, copyright
    FROM ProviderItems
    WHERE provider = ? AND entity_type = ? AND provider_id IN ${SQL_JSON_LIST}
  `).all(provider, entityType, jsonList(unique)) as StoredProviderItemRow[];
  return new Map(rows.map((row) => [row.provider_id, row] as const));
}

function loadStoredCreditsByItem(
  db: Database.Database,
  itemIds: readonly number[],
): Map<number, unknown[][]> {
  const unique = [...new Set(itemIds)];
  const map = new Map<number, unknown[][]>();
  if (unique.length === 0) return map;
  const rows = db.prepare(`
    SELECT item_id, artist_item_id, ordinal, credited_name, join_phrase, normalized_role, provider_role
    FROM ProviderItemCredits
    WHERE item_id IN ${SQL_JSON_LIST}
    ORDER BY item_id, ordinal
  `).raw().all(jsonList(unique)) as unknown[][];
  for (const row of rows) {
    const itemId = Number(row[0]);
    const list = map.get(itemId) ?? [];
    list.push(row.slice(1));
    map.set(itemId, list);
  }
  return map;
}

function loadStoredVariantsByItem(
  db: Database.Database,
  itemIds: readonly number[],
): Map<number, unknown[][]> {
  const unique = [...new Set(itemIds)];
  const map = new Map<number, unknown[][]>();
  if (unique.length === 0) return map;
  const rows = db.prepare(`
    SELECT provider_item_id, variant_key, quality_class, codec, container, lossless,
      bit_depth, sample_rate, bitrate, channel_count, channel_layout, spatial_format,
      provider_quality_label, availability, availability_reason, verified_at
    FROM ProviderItemAudioVariants
    WHERE provider_item_id IN ${SQL_JSON_LIST}
  `).raw().all(jsonList(unique)) as unknown[][];
  for (const row of rows) {
    const itemId = Number(row[0]);
    const list = map.get(itemId) ?? [];
    list.push(row.slice(1));
    map.set(itemId, list);
  }
  return map;
}

/**
 * Diff an incoming provider release (its artists, items, credits, audio
 * variants, and member slots) against SQLite without taking the write gate.
 */
export function prepareProviderReleaseWrites(
  db: Database.Database,
  release: ProviderItemFacts & { entityType: "release" },
  members: readonly ProviderReleaseMemberFacts[],
  options: {
    releaseCredits?: readonly ProviderArtistCreditFacts[];
    releaseAudioVariants?: readonly ProviderAudioVariantInput[];
    memberVariantContext?: { provider?: string | null };
  } = {},
): PreparedProviderReleaseWrites {
  const provider = release.provider;
  const existingRelease = loadProviderItemsByIds(db, provider, "release", [release.providerId]).get(release.providerId);
  const trackIds = members.filter((m) => m.item.entityType === "track").map((m) => m.item.providerId);
  const videoIds = members.filter((m) => m.item.entityType === "video").map((m) => m.item.providerId);
  const existingTracks = loadProviderItemsByIds(db, provider, "track", trackIds);
  const existingVideos = loadProviderItemsByIds(db, provider, "video", videoIds);
  const existingItemByKey = new Map<string, StoredProviderItemRow>();
  for (const [id, row] of existingTracks) existingItemByKey.set(`track:${id}`, row);
  for (const [id, row] of existingVideos) existingItemByKey.set(`video:${id}`, row);

  const artistProviderIds: string[] = [];
  const collectArtistIds = (credits: readonly ProviderArtistCreditFacts[] | undefined) => {
    if (!credits) return;
    for (const credit of credits) artistProviderIds.push(credit.providerId);
  };
  collectArtistIds(options.releaseCredits);
  for (const member of members) collectArtistIds(member.credits);
  const existingArtists = loadProviderItemsByIds(db, provider, "artist", artistProviderIds);
  const existingArtistIds = new Map<string, number>();
  for (const [providerId, row] of existingArtists) existingArtistIds.set(providerId, row.id);

  const artistsToUpsertMap = new Map<string, { providerId: string; name: string }>();
  const collectArtistUpserts = (credits: readonly ProviderArtistCreditFacts[] | undefined) => {
    if (!credits) return;
    for (const credit of credits) {
      const stored = existingArtists.get(credit.providerId);
      if (!stored || stored.title !== credit.name) {
        artistsToUpsertMap.set(credit.providerId, { providerId: credit.providerId, name: credit.name });
      }
    }
  };
  collectArtistUpserts(options.releaseCredits);
  for (const member of members) collectArtistUpserts(member.credits);

  const existingItemIds = new Map<string, number>();
  for (const [key, row] of existingItemByKey) existingItemIds.set(key, row.id);
  const allItemIds = [
    ...(existingRelease ? [existingRelease.id] : []),
    ...[...existingItemByKey.values()].map((entry) => entry.id),
  ];
  const storedCreditsByItem = loadStoredCreditsByItem(db, allItemIds);
  const storedVariantsByItem = loadStoredVariantsByItem(db, allItemIds);

  const releaseItemNeedsUpsert = providerItemNeedsUpsert(existingRelease, release);
  const releaseCreditsChanged = options.releaseCredits
    ? (!existingRelease || providerCreditsDiffer(storedCreditsByItem.get(existingRelease.id) ?? [], options.releaseCredits, existingArtists))
    : false;
  const releaseVariantsChanged = options.releaseAudioVariants
    ? (!existingRelease || providerAudioVariantsDiffer(
      storedVariantsByItem.get(existingRelease.id) ?? [],
      options.releaseAudioVariants,
      { provider },
    ))
    : false;

  let matchFactsChanged = providerReleaseMatchFactsChanged(existingRelease, release) || releaseVariantsChanged;
  const memberWritesByKey = new Map<string, PreparedProviderMemberWrite>();
  for (const member of members) {
    const itemKey = `${member.item.entityType}:${member.item.providerId}`;
    const storedItem = existingItemByKey.get(itemKey);
    const normalizedItem: ProviderItemFacts & { entityType: "track" | "video" } = { ...member.item, provider };
    const itemNeedsUpsert = providerItemNeedsUpsert(storedItem, normalizedItem);
    const creditsChanged = member.credits
      ? (!storedItem || providerCreditsDiffer(storedCreditsByItem.get(storedItem.id) ?? [], member.credits, existingArtists))
      : false;
    const variantsChanged = member.audioVariants
      ? (!storedItem || providerAudioVariantsDiffer(
        storedVariantsByItem.get(storedItem.id) ?? [],
        member.audioVariants,
        options.memberVariantContext,
      ))
      : false;
    if (providerTrackMatchFactsChanged(storedItem, normalizedItem) || variantsChanged) {
      matchFactsChanged = true;
    }
    if (itemNeedsUpsert || creditsChanged || variantsChanged) {
      const existing = memberWritesByKey.get(itemKey);
      if (existing) {
        memberWritesByKey.set(itemKey, {
          itemKey,
          member: {
            ...existing.member,
            ...member,
            item: itemNeedsUpsert ? normalizedItem : existing.member.item,
            credits: creditsChanged ? member.credits : existing.member.credits,
            audioVariants: variantsChanged ? member.audioVariants : existing.member.audioVariants,
          },
          existingItemId: storedItem?.id ?? null,
          itemNeedsUpsert: existing.itemNeedsUpsert || itemNeedsUpsert,
          creditsChanged: existing.creditsChanged || creditsChanged,
          variantsChanged: existing.variantsChanged || variantsChanged,
        });
      } else {
        memberWritesByKey.set(itemKey, {
          itemKey,
          member: { ...member, item: normalizedItem },
          existingItemId: storedItem?.id ?? null,
          itemNeedsUpsert,
          creditsChanged,
          variantsChanged,
        });
      }
    }
  }
  const memberWritesToPersist = [...memberWritesByKey.values()];

  let sameMemberSlots = false;
  let membersChanged = true;
  if (existingRelease) {
    const storedMembers = db.prepare(`
      SELECT id, member_item_id, medium_position, position, number, contextual_title, contextual_duration_ms
      FROM ProviderEditionMembers
      WHERE provider_edition_item_id = ?
    `).all(existingRelease.id) as StoredProviderMemberRow[];
    const storedByPosition = new Map(storedMembers.map((row) => [`${row.medium_position}:${row.position}`, row] as const));
    if (storedMembers.length === members.length) {
      sameMemberSlots = true;
      membersChanged = false;
      for (const member of members) {
        const storedItem = existingItemByKey.get(`${member.item.entityType}:${member.item.providerId}`);
        const current = storedByPosition.get(`${member.mediumPosition}:${member.position}`);
        if (!storedItem || !current || current.member_item_id !== storedItem.id) {
          sameMemberSlots = false;
          membersChanged = true;
          break;
        }
        const nextNumber = nullableText(member.number);
        const nextTitle = nullableText(member.contextualTitle);
        const nextDuration = member.contextualDurationMs ?? null;
        if (current.contextual_title !== nextTitle || current.contextual_duration_ms !== nextDuration) {
          matchFactsChanged = true;
          membersChanged = true;
        } else if (current.number !== nextNumber) {
          membersChanged = true;
        }
      }
    }
  }

  return {
    provider,
    release,
    releaseCredits: options.releaseCredits,
    releaseAudioVariants: options.releaseAudioVariants,
    memberVariantContext: options.memberVariantContext,
    existingReleaseId: existingRelease?.id ?? null,
    releaseItemNeedsUpsert,
    releaseCreditsChanged,
    releaseVariantsChanged,
    artistsToUpsert: [...artistsToUpsertMap.values()],
    existingArtistIds,
    existingItemIds,
    memberWritesToPersist,
    membersChanged,
    sameMemberSlots,
    matchFactsChanged,
  };
}

type AudioSource = {
  member: ProviderReleaseMemberFacts;
  memberId: number;
};

function normalizeIsrcs(value: string | null): Set<string> {
  try {
    const parsed = JSON.parse(String(value || "[]"));
    return new Set(
      (Array.isArray(parsed) ? parsed : [])
        .map((isrc) => String(isrc || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, ""))
        .filter(Boolean),
    );
  } catch {
    return new Set();
  }
}

/**
 * Adapt a provider edition member into the shared matcher's shape.
 *
 * The member row — not the item — carries this release's structure: an item is
 * one provider track identity that can appear on several releases at different
 * positions, so medium/position/contextual title/duration only mean anything in
 * membership context. Feeding the matcher nulls for them threw away the exact
 * evidence it is built around and left it guessing from the title alone, which
 * is how "Distorted Light Beam (reprise)" on disc 2 went unmatched while the
 * provider had it at precisely disc 2 track 4 with an identical runtime.
 *
 * Contextual fields win when present: a release can retitle or edit a track
 * relative to the standalone item.
 */
function providerTrack(member: ProviderReleaseMemberFacts, singleTitle: string | null): MatchProviderTrack {
  const { item } = member;
  const durationMs = member.contextualDurationMs ?? item.durationMs;
  return {
    mbid: null,
    isrc: item.isrc || null,
    title: member.contextualTitle || item.title || "",
    version: item.version || null,
    trackNumber: member.position,
    volumeNumber: member.mediumPosition,
    durationSec: durationMs == null ? null : durationMs / 1000,
    singleTitle,
  };
}

/** Same tolerance the matcher grants one recording measured twice. */
const SHARED_ITEM_DURATION_GRACE_MS = 10_000;

function normalizedContextTitle(member: ProviderReleaseMemberFacts): string {
  return String(member.contextualTitle || member.item.title || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Sources whose provider item fills several slots of this release that
 * describe different content.
 *
 * YouTube Music substitutes one official music video for every slot it has no
 * audio track for, so its "Everlasting" single lists xBbOVxfFuMc as both
 * "Everlasting" (2:38) and "Everlasting (Extended Mix)" (4:25). Each slot's
 * contextual title and runtime match a different canonical track perfectly,
 * but the item has one piece of audio, which is at most one of them. Matching
 * each slot on its own facts promised two recordings from one download, and the
 * import then rightly refused the file as ambiguous provenance.
 *
 * Which slot the audio really is cannot be read from the listing, so none of
 * them is accepted: the canonical tracks stay open for another provider. A
 * provider listing the same audio twice under the same title and runtime is
 * not a conflict when only one canonical track can claim it. When that same
 * listing is a viable match for two canonical tracks, {@link sharedItemSourcesToDrop}
 * refuses every slot: one download is still one recording.
 */
function sourcesWithConflictingSharedItem(audioSources: readonly AudioSource[]): Set<number> {
  const byItem = new Map<string, number[]>();
  audioSources.forEach((source, sourceIndex) => {
    const key = `${source.member.item.provider}:${source.member.item.providerId}`;
    const indexes = byItem.get(key) ?? [];
    indexes.push(sourceIndex);
    byItem.set(key, indexes);
  });
  const conflicted = new Set<number>();
  for (const indexes of byItem.values()) {
    if (indexes.length < 2) continue;
    const members = indexes.map((index) => audioSources[index].member);
    const titles = new Set(members.map(normalizedContextTitle));
    const durations = members
      .map((member) => member.contextualDurationMs ?? member.item.durationMs)
      .filter((value): value is number => value != null);
    const durationSpread = durations.length > 1
      ? Math.max(...durations) - Math.min(...durations)
      : 0;
    if (titles.size > 1 || durationSpread > SHARED_ITEM_DURATION_GRACE_MS) {
      for (const index of indexes) conflicted.add(index);
    }
  }
  return conflicted;
}

/**
 * Sources to withhold because one provider item is a viable match for more
 * than one canonical track.
 *
 * Version 4 only compared the provider's own slot titles and runtimes, so two
 * listings of the same item with the same title and a runtime inside the 10s
 * grace were both accepted. That is right when they describe one canonical
 * track listed twice, and wrong when they describe two: a multi-disc "Intro"
 * or a deluxe twin. The file that arrives has one identity, and the import
 * refuses it once two offers name that identity.
 *
 * Viability uses the same bar as the assignment edges (threshold, perfect
 * identity, and the tier margin). A duplicate listing of a single track is
 * left to the one-to-one assigner, which keeps one of them.
 */
function sharedItemSourcesToDrop(
  audioSources: readonly { member: ProviderReleaseMemberFacts; sourceIndex: number }[],
  evidence: readonly (readonly TrackMatchEvidence[])[],
  sourceMargins: readonly number[],
  targetMargins: readonly number[],
  alreadyConflicted: ReadonlySet<number>,
): Set<number> {
  const byItem = new Map<string, number[]>();
  for (const source of audioSources) {
    if (alreadyConflicted.has(source.sourceIndex)) continue;
    const key = `${source.member.item.provider}:${source.member.item.providerId}`;
    const indexes = byItem.get(key) ?? [];
    indexes.push(source.sourceIndex);
    byItem.set(key, indexes);
  }
  const dropped = new Set<number>();
  for (const indexes of byItem.values()) {
    if (indexes.length < 2) continue;
    const viableTargets = new Set<number>();
    for (const sourceIndex of indexes) {
      const row = evidence[sourceIndex] ?? [];
      for (let targetIndex = 0; targetIndex < row.length; targetIndex += 1) {
        const score = row[targetIndex]?.score || 0;
        if (score < TRACK_MATCH_THRESHOLD) continue;
        if (score !== 1
          && (sourceMargins[sourceIndex] < MIN_AMBIGUITY_MARGIN
            || targetMargins[targetIndex] < MIN_AMBIGUITY_MARGIN)) {
          continue;
        }
        viableTargets.add(targetIndex);
      }
    }
    if (viableTargets.size > 1) {
      for (const sourceIndex of indexes) dropped.add(sourceIndex);
    }
  }
  return dropped;
}

export class ProviderReleaseIngestionService {
  private readonly catalog: ProviderCatalogRepository;
  private readonly matches: ProviderMatchRepository;

  constructor(private readonly db: Database.Database) {
    this.catalog = new ProviderCatalogRepository(db);
    this.matches = new ProviderMatchRepository(db);
  }

  /**
   * Persist a provider release and publish typed matches against the editions
   * it is allowed to cover.
   *
   * **Identity exclusivity (local-MB / rich metadata):**
   * When the provider release has a UPC that matches one or more
   * `AlbumEditions.barcode` values, only those editions receive matches — no
   * soft title/duration fan-out to other siblings (the Frank Japan problem).
   * Multiple UPC hits are all kept. Track-level ISRC hits similarly lock that
   * provider track to identity targets only (see {@link matchAgainstEdition}).
   *
   * **Soft path (Servarr / no UPC):** primary edition plus fan-out to siblings
   * and same-artist subset hosts, with Munkres-style title/duration assignment.
   *
   * After the match rewrite, monitored editions that lost their cached plan
   * are replanned so Download Missing and the album page still see a current
   * selection.
   *
   * Return stats describe the caller's primary edition for a stable contract.
   */
  ingest(input: ProviderReleaseIngestionInput): {
    providerEditionItemId: number;
    releaseMatchId: number | null;
    acceptedTrackCount: number;
  } {
    let droppedEditions: Array<{ libraryId: number; editionId: number }> = [];
    const result = this.db.transaction(() => {
      const factsBefore = this.matchFacts(input.release.provider, input.release.providerId);
      const providerEditionItemId = this.catalog.upsertItem(input.release);
      if (input.releaseAudioVariants) {
        this.catalog.replaceAudioVariants(providerEditionItemId, input.releaseAudioVariants,
          { provider: input.release.provider });
      }
      if (input.releaseCredits) {
        this.catalog.replaceArtistCredits(providerEditionItemId, input.release.provider, input.releaseCredits);
      }
      const decisionSource = input.decisionSource || "automatic";

      const memberRows = input.members.map((member) => {
        const memberItemId = this.catalog.upsertItem({
          ...member.item,
          provider: input.release.provider,
        });
        if (member.credits) {
          this.catalog.replaceArtistCredits(memberItemId, input.release.provider, member.credits);
        }
        if (member.audioVariants) {
          this.catalog.replaceAudioVariants(memberItemId, member.audioVariants);
        }
        return { member, memberItemId };
      });
      const memberInputs = memberRows.map(({ member, memberItemId }) => ({
        memberItemId,
        mediumPosition: member.mediumPosition,
        position: member.position,
        number: member.number,
        contextualTitle: member.contextualTitle,
        contextualDurationMs: member.contextualDurationMs,
      }));
      // A plan points at the members, so it lets go before one is taken away.
      const sameMembers = this.hasMembers(providerEditionItemId, memberInputs);
      if (!sameMembers) droppedEditions = this.invalidateDependentAcquisitionPlans(providerEditionItemId);
      const memberIds = this.catalog.replaceReleaseMembers(providerEditionItemId, memberInputs);
      if (sameMembers) {
        if (decisionSource === "automatic"
          && factsBefore === this.matchFacts(input.release.provider, input.release.providerId)
          && this.isCurrent(providerEditionItemId, input.canonicalReleaseId)) {
          return this.storedMatch(providerEditionItemId, input.canonicalReleaseId);
        }
        droppedEditions = this.invalidateDependentAcquisitionPlans(providerEditionItemId);
      }

      const audioSources: AudioSource[] = memberRows
        .map(({ member }, index) => ({ member, memberId: memberIds[index] }))
        .filter(({ member }) => member.item.entityType === "track");

      const upcNorm = normalizeBarcodeDigits(input.release.upc);
      const upcEditionIds = upcNorm ? this.findEditionIdsByBarcode(upcNorm) : [];

      // A UPC claims the product: only the editions with that barcode. Otherwise the one edition the caller named.
      const matched = (upcEditionIds.length > 0 ? upcEditionIds : [input.canonicalReleaseId])
        .filter((editionId) => this.matchAgainstEdition({
          providerEditionItemId,
          editionId,
          audioSources,
          matcherVersion: input.matcherVersion,
          decisionSource,
        }));

      return matched.includes(input.canonicalReleaseId)
        ? this.storedMatch(providerEditionItemId, input.canonicalReleaseId)
        : { providerEditionItemId, releaseMatchId: null, acceptedTrackCount: 0 };
    })();
    replanMonitoredEditions(this.db, droppedEditions);
    return result;
  }

  /** Everything matching and planning read of a stored provider release. */
  private matchFacts(provider: string, providerId: string): string {
    return JSON.stringify([
      this.db.prepare(`
        SELECT title, version, upc, explicit, availability
        FROM ProviderItems WHERE provider = ? AND entity_type = 'release' AND provider_id = ?
      `).raw().get(provider, providerId),
      this.db.prepare(`
        SELECT member.id, member.contextual_title, member.contextual_duration_ms,
          item.title, item.version, item.isrc, item.duration_ms, item.explicit, item.availability
        FROM ProviderItems release
        JOIN ProviderEditionMembers member ON member.provider_edition_item_id = release.id
        JOIN ProviderItems item ON item.id = member.member_item_id
        WHERE release.provider = ? AND release.entity_type = 'release' AND release.provider_id = ?
        ORDER BY member.id
      `).raw().all(provider, providerId),
      this.db.prepare(`
        SELECT variant.id, variant.quality_class, variant.codec, variant.lossless, variant.bit_depth,
          variant.sample_rate, variant.bitrate, variant.channel_count, variant.spatial_format, variant.availability
        FROM ProviderItems release
        JOIN ProviderItemAudioVariants variant ON variant.provider_item_id = release.id
          OR variant.provider_item_id IN (
            SELECT member_item_id FROM ProviderEditionMembers WHERE provider_edition_item_id = release.id
          )
        WHERE release.provider = ? AND release.entity_type = 'release' AND release.provider_id = ?
        ORDER BY variant.id
      `).raw().all(provider, providerId),
    ]);
  }

  private hasMembers(
    providerEditionItemId: number,
    members: ReadonlyArray<{ memberItemId: number; mediumPosition: number; position: number }>,
  ): boolean {
    const stored = this.db.prepare(`
      SELECT medium_position || ':' || position || ':' || member_item_id
      FROM ProviderEditionMembers WHERE provider_edition_item_id = ?
    `).pluck().all(providerEditionItemId) as string[];
    const wanted = new Set(members.map((member) =>
      `${member.mediumPosition}:${member.position}:${member.memberItemId}`));
    return stored.length === wanted.size && stored.every((key) => wanted.has(key));
  }

  /** True when matching again would store what is stored, and no plan waits to be remade. */
  private isCurrent(providerEditionItemId: number, canonicalEditionId: number): boolean {
    const replay = this.prepareStoredReplay(providerEditionItemId, { canonicalEditionId });
    return replay !== null && this.storedReplayIsCurrent(replay)
      && this.dependentPlans(providerEditionItemId).every((plan) => plan.state !== "stale");
  }

  /** The match of the edition the caller named. */
  private storedMatch(providerEditionItemId: number, editionId: number) {
    const match = this.db.prepare(`
      SELECT id AS releaseMatchId, matched_track_count AS acceptedTrackCount
      FROM ProviderEditionMatches
      WHERE provider_edition_item_id = ? AND edition_id = ? AND match_state = 'accepted'
    `).get(providerEditionItemId, editionId) as { releaseMatchId: number; acceptedTrackCount: number } | undefined;
    return { providerEditionItemId, ...(match ?? { releaseMatchId: null, acceptedTrackCount: 0 }) };
  }

  /**
   * Read-only preparation for ingesting a provider release outside the write
   * gate: diffs items/credits/variants/members, checks whether existing
   * matches are still current, and preloads/computes edition matching data.
   */
  prepareIngest(input: ProviderReleaseIngestionInput): PreparedReleaseIngest {
    const decisionSource = input.decisionSource || "automatic";
    const writes = prepareProviderReleaseWrites(this.db, input.release, input.members, {
      releaseCredits: input.releaseCredits,
      releaseAudioVariants: input.releaseAudioVariants,
      memberVariantContext: undefined,
    });
    const upcNorm = normalizeBarcodeDigits(input.release.upc);
    const upcEditionIds = upcNorm ? this.findEditionIdsByBarcode(upcNorm) : [];
    const targetEditionIds = upcEditionIds.length > 0 ? upcEditionIds : [input.canonicalReleaseId];
    const audioMemberCount = input.members.filter((member) => member.item.entityType === "track").length;

    let skipMatchCommit = false;
    let storedResult: PreparedReleaseIngest["storedResult"] = null;
    let precomputedMatches: PreparedReleaseIngest["precomputedMatches"] = null;
    let preparedMatchFacts: string | null = null;
    const preloadedEditions = new Map<number, {
      targets: CanonicalTrack[];
      singleTitle: string | null;
      imitates: boolean | null;
    }>();

    const releaseAndMembersUnchanged = writes.existingReleaseId != null
      && writes.sameMemberSlots
      && !writes.membersChanged
      && !writes.releaseItemNeedsUpsert
      && !writes.memberWritesToPersist.some((entry) => entry.itemNeedsUpsert || entry.creditsChanged);

    if (writes.existingReleaseId != null && writes.sameMemberSlots && !writes.matchFactsChanged && decisionSource === "automatic") {
      const replay = this.prepareStoredReplay(writes.existingReleaseId, {
        canonicalEditionId: input.canonicalReleaseId,
      });
      if (replay && this.storedReplayIsCurrent(replay)
        && this.dependentPlans(writes.existingReleaseId).every((plan) => plan.state !== "stale")) {
        skipMatchCommit = true;
        storedResult = this.storedMatch(writes.existingReleaseId, input.canonicalReleaseId);
      }
    }

    if (!skipMatchCommit) {
      if (releaseAndMembersUnchanged && writes.existingReleaseId != null) {
        const storedMembers = this.db.prepare(`
          SELECT member.id AS member_id, member.medium_position, member.position, member.number,
            member.contextual_title, member.contextual_duration_ms,
            item.provider_id, item.title, item.version, item.isrc, item.duration_ms, item.explicit, item.entity_type
          FROM ProviderEditionMembers member
          JOIN ProviderItems item ON item.id = member.member_item_id
          WHERE member.provider_edition_item_id = ?
            AND item.entity_type = 'track'
          ORDER BY member.medium_position, member.position, member.id
        `).all(writes.existingReleaseId) as Array<{
          member_id: number;
          medium_position: number;
          position: number;
          number: string | null;
          contextual_title: string | null;
          contextual_duration_ms: number | null;
          provider_id: string;
          title: string | null;
          version: string | null;
          isrc: string | null;
          duration_ms: number | null;
          explicit: number | null;
        }>;
        const audioSources: AudioSource[] = storedMembers.map((row) => ({
          memberId: row.member_id,
          member: {
            item: {
              provider: input.release.provider,
              entityType: "track",
              providerId: String(row.provider_id),
              title: row.title,
              version: row.version,
              isrc: row.isrc,
              durationMs: row.duration_ms,
              explicit: row.explicit == null ? null : Boolean(row.explicit),
            },
            mediumPosition: Number(row.medium_position || 1),
            position: Number(row.position || 0),
            number: row.number,
            contextualTitle: row.contextual_title,
            contextualDurationMs: row.contextual_duration_ms,
          },
        }));
        precomputedMatches = targetEditionIds.map((editionId) => ({
          editionId,
          write: this.buildEditionMatch({
            providerEditionItemId: writes.existingReleaseId!,
            editionId,
            audioSources,
            matcherVersion: input.matcherVersion,
            decisionSource,
          }),
        }));
        preparedMatchFacts = this.matchFacts(input.release.provider, input.release.providerId);
      } else {
        for (const editionId of targetEditionIds) {
          const singleTitle = audioMemberCount === 1 && decisionSource !== "manual"
            ? (upcEditionIds.includes(editionId) ? null : providerTrackComparableTitle(input.release))
            : null;
          const targets = this.loadCanonicalTracks(editionId, singleTitle != null);
          const imitates = writes.existingReleaseId != null
            && !writes.membersChanged
            && !writes.releaseItemNeedsUpsert
            && !writes.memberWritesToPersist.some((entry) => entry.itemNeedsUpsert || entry.creditsChanged)
            && decisionSource !== "manual"
            ? imitatesEdition(this.db, writes.existingReleaseId, editionId)
            : null;
          preloadedEditions.set(editionId, { targets, singleTitle, imitates });
        }
      }
    }

    return {
      input,
      decisionSource,
      writes,
      targetEditionIds,
      upcEditionIds,
      skipMatchCommit,
      storedResult,
      precomputedMatches,
      preparedMatchFacts,
      preloadedEditions,
    };
  }

  /**
   * Commit membership and matches after item/credit/variant rows are stored.
   * Caller holds the write gate and runs `replanMonitoredEditions` after
   * releasing it so optimizer work never prolongs the ingestion lock.
   */
  commitIngestMatch(
    prepared: PreparedReleaseIngest,
    providerEditionItemId: number,
    memberItemIdsByKey: ReadonlyMap<string, number>,
  ): {
    providerEditionItemId: number;
    releaseMatchId: number | null;
    acceptedTrackCount: number;
    droppedEditions: MonitoredEditionRef[];
  } {
    if (prepared.skipMatchCommit && prepared.storedResult) {
      return { ...prepared.storedResult, droppedEditions: [] };
    }
    const { input, decisionSource, writes } = prepared;
    let droppedEditions: MonitoredEditionRef[] = [];
    const result = this.db.transaction(() => {
      const memberInputs = input.members.map((member) => {
        const key = `${member.item.entityType}:${member.item.providerId}`;
        const memberItemId = memberItemIdsByKey.get(key);
        if (memberItemId == null) {
          throw new Error(`Missing ProviderItems.id for ${input.release.provider}:${key}`);
        }
        return {
          member,
          input: {
            memberItemId,
            mediumPosition: member.mediumPosition,
            position: member.position,
            number: member.number,
            contextualTitle: member.contextualTitle,
            contextualDurationMs: member.contextualDurationMs,
          },
        };
      });

      const currentSameMembers = this.hasMembers(
        providerEditionItemId,
        memberInputs.map((entry) => entry.input),
      );
      const factsUnchanged = prepared.precomputedMatches != null
        && prepared.preparedMatchFacts != null
        && this.matchFacts(input.release.provider, input.release.providerId) === prepared.preparedMatchFacts;

      if (prepared.precomputedMatches && !writes.membersChanged && currentSameMembers && factsUnchanged) {
        droppedEditions = this.invalidateDependentAcquisitionPlans(providerEditionItemId);
        const matched = prepared.precomputedMatches
          .filter((entry): entry is { editionId: number; write: EditionMatchWrite } => entry.write != null)
          .map(({ editionId, write }) => {
            this.matches.replaceReleaseMatch({
              providerEditionItemId,
              editionId,
              decision: write.decision,
              targetTrackIds: new Set(write.targetTrackIds),
              sourceMemberIds: new Set(write.sourceMemberIds),
              trackMatches: write.trackMatches,
            });
            return editionId;
          });
        return matched.includes(input.canonicalReleaseId)
          ? this.storedMatch(providerEditionItemId, input.canonicalReleaseId)
          : { providerEditionItemId, releaseMatchId: null, acceptedTrackCount: 0 };
      }

      const drifted = prepared.precomputedMatches != null && (!currentSameMembers || !factsUnchanged);
      let memberIds: number[];
      if (currentSameMembers && !writes.membersChanged) {
        const byPosition = new Map((this.db.prepare(`
          SELECT id, medium_position, position
          FROM ProviderEditionMembers
          WHERE provider_edition_item_id = ?
        `).all(providerEditionItemId) as Array<{ id: number; medium_position: number; position: number }>)
          .map((row) => [`${row.medium_position}:${row.position}`, row.id] as const));
        const resolvedIds = memberInputs.map(({ input: row }) => byPosition.get(`${row.mediumPosition}:${row.position}`));
        if (resolvedIds.every((id): id is number => id != null)) {
          memberIds = resolvedIds;
          droppedEditions = this.invalidateDependentAcquisitionPlans(providerEditionItemId);
        } else {
          droppedEditions = this.invalidateDependentAcquisitionPlans(providerEditionItemId);
          memberIds = this.catalog.replaceReleaseMembers(
            providerEditionItemId,
            memberInputs.map((entry) => entry.input),
          );
        }
      } else {
        if (!currentSameMembers) {
          droppedEditions = this.invalidateDependentAcquisitionPlans(providerEditionItemId);
        }
        memberIds = this.catalog.replaceReleaseMembers(
          providerEditionItemId,
          memberInputs.map((entry) => entry.input),
        );
        if (currentSameMembers) {
          droppedEditions = this.invalidateDependentAcquisitionPlans(providerEditionItemId);
        }
      }

      const targetEditionIds = drifted
        ? (() => {
          const currentUpc = (this.db.prepare("SELECT upc FROM ProviderItems WHERE id = ?").pluck().get(providerEditionItemId) as string | null) ?? null;
          const upcNorm = normalizeBarcodeDigits(currentUpc);
          const upcEditionIds = upcNorm ? this.findEditionIdsByBarcode(upcNorm) : [];
          return upcEditionIds.length > 0 ? upcEditionIds : [input.canonicalReleaseId];
        })()
        : prepared.targetEditionIds;
      const audioSources: AudioSource[] = memberInputs
        .map(({ member }, index) => ({ member, memberId: memberIds[index] }))
        .filter(({ member }) => member.item.entityType === "track");
      const matched = targetEditionIds.filter((editionId) => {
        const preloaded = drifted ? undefined : prepared.preloadedEditions.get(editionId);
        return this.matchAgainstEdition({
          providerEditionItemId,
          editionId,
          audioSources,
          matcherVersion: input.matcherVersion,
          decisionSource,
          preloadedTargets: preloaded?.targets,
          preloadedSingleTitle: preloaded?.singleTitle,
          precomputedImitates: preloaded?.imitates,
        });
      });

      return matched.includes(input.canonicalReleaseId)
        ? this.storedMatch(providerEditionItemId, input.canonicalReleaseId)
        : { providerEditionItemId, releaseMatchId: null, acceptedTrackCount: 0 };
    })();
    return { ...result, droppedEditions };
  }

  /** Editions whose barcode equals the provider UPC (after digit normalize). */
  private findEditionIdsByBarcode(normalizedUpc: string): number[] {
    if (!normalizedUpc) return [];
    return (this.db.prepare(`
      SELECT edition_id AS id FROM EditionBarcodeIndex WHERE barcode = ?
    `).all(normalizedUpc) as Array<{ id: number }>).map(row => row.id);
  }

  private loadCanonicalTracks(editionId: number, forSingle: boolean): CanonicalTrack[] {
    const canonicalTracks = this.db.prepare(`
      SELECT
        track.id,
        track.recording_id,
        recording.mbid AS recording_mbid,
        recording.isrcs,
        recording.title AS recording_title,
        recording.disambiguation,
        edition.title AS edition_title,
        track.title,
        track.length_ms,
        track.position,
        track.medium_position
      FROM Tracks track
      JOIN Recordings recording ON recording.id = track.recording_id
      JOIN AlbumEditions edition ON edition.id = track.album_edition_id
      WHERE track.album_edition_id = ? AND recording.is_video = 0
      ORDER BY track.medium_position, track.position, track.id
    `).all(editionId) as Array<{
      id: number;
      recording_id: number;
      recording_mbid: string;
      isrcs: string | null;
      recording_title: string | null;
      disambiguation: string | null;
      edition_title: string;
      title: string;
      length_ms: number | null;
      position: number;
      medium_position: number;
    }>;
    const titlesByRecording = new Map<number, string[]>();
    if (canonicalTracks.length > 0) {
      const recordingIds = [...new Set(canonicalTracks.map((track) => track.recording_id))];
      const siblingTitles = this.db.prepare(`
        SELECT sibling.recording_id AS recording_id, sibling.title AS title
        FROM Tracks sibling
        JOIN AlbumEditions sibling_edition ON sibling_edition.id = sibling.album_edition_id
        JOIN AlbumEditions target_edition ON target_edition.id = ?
        WHERE sibling_edition.release_group_id = target_edition.release_group_id
          AND sibling.recording_id IN ${SQL_JSON_LIST}
      `).all(editionId, jsonList(recordingIds)) as Array<{ recording_id: number; title: string | null }>;
      for (const row of siblingTitles) {
        const title = String(row.title || "").trim();
        if (!title) continue;
        const titles = titlesByRecording.get(row.recording_id) ?? [];
        if (!titles.includes(title)) titles.push(title);
        titlesByRecording.set(row.recording_id, titles);
      }
    }
    return canonicalTracks.map((track) => {
      const seen = new Set([String(track.title || "").trim()]);
      const alternateTitles: string[] = [];
      const namedVersions = forSingle
        ? [titleWithReleaseVersion(track.title, track.edition_title), track.disambiguation && `${track.title} (${track.disambiguation})`]
        : [];
      for (const name of [track.recording_title, ...(titlesByRecording.get(track.recording_id) ?? []), ...namedVersions]) {
        const title = String(name || "").trim();
        if (!title || seen.has(title)) continue;
        seen.add(title);
        alternateTitles.push(title);
      }
      return {
        id: track.id,
        recordingId: track.recording_id,
        target: {
          recordingMbid: track.recording_mbid,
          isrcs: normalizeIsrcs(track.isrcs),
          title: track.title,
          alternateTitles,
          trackNumber: track.position,
          volumeNumber: track.medium_position,
          durationSec: track.length_ms == null ? null : track.length_ms / 1000,
        },
      };
    });
  }

  private matchAgainstEdition(input: {
    providerEditionItemId: number;
    editionId: number;
    audioSources: readonly AudioSource[];
    matcherVersion: number;
    decisionSource: ProviderMatchDecision["decisionSource"];
    preloadedTargets?: CanonicalTrack[];
    preloadedSingleTitle?: string | null;
    precomputedImitates?: boolean | null;
  }): boolean {
    const write = this.buildEditionMatch(input);
    if (!write) return false;
    this.matches.replaceReleaseMatch({
      providerEditionItemId: input.providerEditionItemId,
      editionId: input.editionId,
      decision: write.decision,
      targetTrackIds: new Set(write.targetTrackIds),
      sourceMemberIds: new Set(write.sourceMemberIds),
      trackMatches: write.trackMatches,
    });
    return true;
  }

  /** What a one-track release calls itself, unless its barcode already says that it is this edition. */
  private singleTitle(providerEditionItemId: number, editionId: number): string | null {
    return this.isSameProduct(providerEditionItemId, editionId)
      ? null
      : providerTrackComparableTitle(this.db.prepare("SELECT title, version FROM ProviderItems WHERE id = ?")
        .get(providerEditionItemId) as { title: string | null; version: string | null });
  }

  private isSameProduct(providerEditionItemId: number, editionId: number): boolean {
    const barcode = normalizeBarcodeDigits(
      this.db.prepare("SELECT upc FROM ProviderItems WHERE id = ?").pluck().get(providerEditionItemId) as string | null,
    );
    return barcode !== "" && this.findEditionIdsByBarcode(barcode).includes(editionId);
  }

  /**
   * Score one edition from stored member rows. No writes: the caller commits.
   */
  private buildEditionMatch(input: {
    providerEditionItemId: number;
    editionId: number;
    audioSources: readonly AudioSource[];
    matcherVersion: number;
    decisionSource: ProviderMatchDecision["decisionSource"];
    preloadedTargets?: CanonicalTrack[];
    preloadedSingleTitle?: string | null;
    precomputedImitates?: boolean | null;
  }): EditionMatchWrite | null {
    const singleTitle = input.audioSources.length === 1 && input.decisionSource !== "manual"
      ? (input.preloadedSingleTitle !== undefined
        ? input.preloadedSingleTitle
        : this.singleTitle(input.providerEditionItemId, input.editionId))
      : null;
    const targets = input.preloadedTargets ?? this.loadCanonicalTracks(input.editionId, singleTitle != null);
    const imitates = input.decisionSource !== "manual"
      ? (input.precomputedImitates != null
        ? input.precomputedImitates
        : imitatesEdition(this.db, input.providerEditionItemId, input.editionId))
      : false;
    if (targets.length === 0 || input.audioSources.length === 0 || imitates) {
      return null;
    }

    const audioSources = input.audioSources.map((source, sourceIndex) => ({
      ...source,
      sourceIndex,
    }));
    const options = { sameProduct: this.isSameProduct(input.providerEditionItemId, input.editionId) };
    const evidence = audioSources.map(({ member }) =>
      targets.map((target) => describeTrackMatch(target.target, providerTrack(member, singleTitle), options)));

    // Identity exclusivity per provider track: if any target hits via ISRC/MBID
    // (external_id), drop soft edges for that source so Munkres cannot also
    // assign the same track to a different recording by title/duration.
    for (let sourceIndex = 0; sourceIndex < evidence.length; sourceIndex += 1) {
      const hasIdentity = evidence[sourceIndex].some(
        (row) => row.method === "external_id" && row.score >= TRACK_MATCH_THRESHOLD,
      );
      if (!hasIdentity) continue;
      const source = providerTrack(audioSources[sourceIndex].member, singleTitle);
      if (targets.some(({ target }, index) => evidence[sourceIndex][index].method === "external_id" && hasOtherSongTitle(target, source))) {
        const byTitle = targets.map(({ target }) => describeTrackMatch(target, { ...source, isrc: null }, options));
        if (byTitle.some((row) => row.score >= NAMED_TRACK_SCORE)) {
          evidence[sourceIndex] = byTitle;
          continue;
        }
      }
      for (let targetIndex = 0; targetIndex < evidence[sourceIndex].length; targetIndex += 1) {
        if (evidence[sourceIndex][targetIndex].method !== "external_id") {
          evidence[sourceIndex][targetIndex] = { score: 0, method: "none" };
        }
      }
    }

    const conflictedSources = sourcesWithConflictingSharedItem(audioSources);
    const sourceMargins = evidence.map((sourceEvidence) => tierAwareMargin(sourceEvidence));
    const targetMargins = targets.map((_, targetIndex) =>
      tierAwareMargin(evidence.map((sourceEvidence) => sourceEvidence[targetIndex])));
    for (const sourceIndex of sharedItemSourcesToDrop(
      audioSources,
      evidence,
      sourceMargins,
      targetMargins,
      conflictedSources,
    )) {
      conflictedSources.add(sourceIndex);
    }
    const edges = targets.map((_target, targetIndex) =>
      audioSources.map((source) => ({
        sourceKey: String(source.memberId),
        source,
        matchScore: evidence[source.sourceIndex][targetIndex].score || 0,
        method: evidence[source.sourceIndex][targetIndex].method,
      }))
        .filter((edge) => {
          if (conflictedSources.has(edge.source.sourceIndex)) return false;
          if (edge.matchScore < TRACK_MATCH_THRESHOLD) return false;
          if (edge.matchScore === 1) return true;
          return sourceMargins[edge.source.sourceIndex] >= MIN_AMBIGUITY_MARGIN
            && targetMargins[targetIndex] >= MIN_AMBIGUITY_MARGIN;
        })
        .sort((left, right) =>
          trackMatchMethodRank(left.method) - trackMatchMethodRank(right.method)
          || right.matchScore - left.matchScore
          || left.sourceKey.localeCompare(right.sourceKey)),
    );
    const accepted = assignRankedTrackMatches(edges);
    const acceptedSourceIndexes = new Set(
      [...accepted.values()].map((edge) => edge.source.sourceIndex),
    );
    const trackMatches: ProviderTrackMatchInput[] = [];
    for (const [targetIndex, edge] of accepted) {
      const target = targets[targetIndex];
      const durationMs = edge.source.member.contextualDurationMs
        ?? edge.source.member.item.durationMs;
      const targetDurationMs = target.target.durationSec == null
        ? null
        : target.target.durationSec * 1000;
      trackMatches.push({
        providerEditionMemberId: edge.source.memberId,
        trackId: target.id,
        recordingId: target.recordingId,
        matchState: "accepted",
        decisionSource: input.decisionSource,
        confidence: edge.matchScore,
        method: edge.method,
        evidence: { source: "normalized-provider-release-ingestion" },
        matcherVersion: input.matcherVersion,
        durationDeltaMs: durationMs == null || targetDurationMs == null
          ? null
          : Math.round(durationMs - targetDurationMs),
        ambiguityMargin: persistableMargin(Math.min(
          sourceMargins[edge.source.sourceIndex],
          targetMargins[targetIndex],
        )),
      });
    }
    for (let sourceIndex = 0; sourceIndex < audioSources.length; sourceIndex += 1) {
      if (acceptedSourceIndexes.has(sourceIndex)) continue;
      const rankedTargets = targets
        .map((target, targetIndex) => ({
          target,
          score: evidence[sourceIndex][targetIndex].score || 0,
          method: evidence[sourceIndex][targetIndex].method,
          targetIndex,
        }))
        .sort((left, right) =>
          trackMatchMethodRank(left.method) - trackMatchMethodRank(right.method)
          || right.score - left.score
          || left.target.id - right.target.id);
      const best = rankedTargets[0];
      if (!best || best.score < TRACK_MATCH_THRESHOLD) continue;
      trackMatches.push({
        providerEditionMemberId: audioSources[sourceIndex].memberId,
        trackId: null,
        recordingId: best.target.recordingId,
        matchState: "ambiguous",
        decisionSource: input.decisionSource,
        confidence: best.score,
        method: "ambiguous",
        evidence: { source: "normalized-provider-release-ingestion" },
        matcherVersion: input.matcherVersion,
        ambiguityMargin: persistableMargin(Math.min(
          sourceMargins[sourceIndex],
          targetMargins[best.targetIndex],
        )),
      });
    }

    const acceptedTrackCount = trackMatches.filter((match) => match.matchState === "accepted").length;
    const ambiguousTrackCount = trackMatches.filter((match) => match.matchState === "ambiguous").length;
    if (acceptedTrackCount === 0) return null;
    return {
      decision: {
        matchState: "accepted",
        decisionSource: input.decisionSource,
        confidence: acceptedTrackCount / Math.max(targets.length, audioSources.length, 1),
        method: "normalized_track_assignment",
        evidence: { ambiguousTrackCount },
        matcherVersion: input.matcherVersion,
      },
      targetTrackIds: targets.map((target) => target.id),
      sourceMemberIds: audioSources.map((source) => source.memberId),
      trackMatches,
    };
  }

  /**
   * Re-decide one stored provider release from catalogue rows already on disk.
   *
   * No provider traffic and no writes. Identity mode (a UPC that hits edition
   * barcodes) re-decides only those editions, matching ingest. Otherwise every
   * accepted linked edition is re-decided, plus the caller's canonical edition
   * when artist refresh has just selected one that is not linked yet.
   * Returns null only when the item is not a stored release.
   */
  prepareStoredReplay(
    providerEditionItemId: number,
    options?: { canonicalEditionId?: number | null },
  ): StoredReplayPlan | null {
    const release = this.db.prepare(`
      SELECT id, provider, upc
      FROM ProviderItems
      WHERE id = ? AND entity_type = 'release'
    `).get(providerEditionItemId) as { id: number; provider: string; upc: string | null } | undefined;
    if (!release) return null;

    const memberRows = this.db.prepare(`
      SELECT
        member.id AS member_id,
        member.medium_position,
        member.position,
        member.contextual_title,
        member.contextual_duration_ms,
        item.provider_id,
        item.title,
        item.version,
        item.isrc,
        item.duration_ms,
        item.explicit
      FROM ProviderEditionMembers member
      JOIN ProviderItems item ON item.id = member.member_item_id
      WHERE member.provider_edition_item_id = ?
        AND item.entity_type = 'track'
      ORDER BY member.medium_position, member.position, member.id
    `).all(providerEditionItemId) as Array<{
      member_id: number;
      medium_position: number;
      position: number;
      contextual_title: string | null;
      contextual_duration_ms: number | null;
      provider_id: string;
      title: string | null;
      version: string | null;
      isrc: string | null;
      duration_ms: number | null;
      explicit: number | null;
    }>;

    const audioSources: AudioSource[] = memberRows.map((row) => ({
      memberId: row.member_id,
      member: {
        item: {
          provider: release.provider,
          entityType: "track",
          providerId: String(row.provider_id),
          title: row.title,
          version: row.version,
          isrc: row.isrc,
          durationMs: row.duration_ms,
          explicit: row.explicit == null ? null : Boolean(row.explicit),
        },
        mediumPosition: Number(row.medium_position || 1),
        position: Number(row.position || 0),
        contextualTitle: row.contextual_title,
        contextualDurationMs: row.contextual_duration_ms,
      },
    }));

    const upcEditionIds = normalizeBarcodeDigits(release.upc)
      ? this.findEditionIdsByBarcode(normalizeBarcodeDigits(release.upc))
      : [];
    const linkedEditionIds = (this.db.prepare(`
      SELECT DISTINCT edition_id AS id
      FROM ProviderEditionMatches
      WHERE provider_edition_item_id = ?
        AND match_state = 'accepted'
    `).all(providerEditionItemId) as Array<{ id: number }>).map((row) => row.id);
    const editionIds = upcEditionIds.length > 0
      ? upcEditionIds
      : [...new Set([
        ...linkedEditionIds,
        ...(options?.canonicalEditionId ? [options.canonicalEditionId] : []),
      ])];

    const decisions = editionIds.map((editionId) => ({
      editionId,
      write: this.buildEditionMatch({
        providerEditionItemId,
        editionId,
        audioSources,
        matcherVersion: PROVIDER_TRACK_MATCHER_VERSION,
        decisionSource: "automatic",
      }),
    }));
    return { providerEditionItemId, matcherVersion: PROVIDER_TRACK_MATCHER_VERSION, decisions };
  }

  /**
   * True when this replay would store the same automatic assignments that are
   * already on disk. A version bump can then skip match replacement.
   *
   * `write: null` counts as unchanged only when that edition has no automatic
   * rows. A stale automatic match on an edition this pass did not decide is a
   * change: UPC mode leaves those rows for retirement.
   */
  storedReplayAssignmentsUnchanged(plan: StoredReplayPlan): boolean {
    const stored = this.db.prepare(`
      SELECT edition_match.edition_id AS edition_id,
             track_match.provider_edition_member_id AS member_id,
             track_match.track_id AS track_id,
             track_match.recording_id AS recording_id,
             track_match.match_state AS match_state,
             track_match.matcher_version AS matcher_version
      FROM ProviderTrackMatches track_match
      JOIN ProviderEditionMatches edition_match
        ON edition_match.id = track_match.provider_edition_match_id
      WHERE edition_match.provider_edition_item_id = ?
        AND track_match.decision_source = 'automatic'
    `).all(plan.providerEditionItemId) as Array<{
      edition_id: number;
      member_id: number;
      track_id: number | null;
      recording_id: number;
      match_state: string;
      matcher_version: number;
    }>;
    const decided = new Set(plan.decisions.map((decision) => decision.editionId));
    if (stored.some((row) => row.matcher_version < plan.matcherVersion && !decided.has(row.edition_id))) {
      return false;
    }
    const key = (
      memberId: number,
      trackId: number | null,
      recordingId: number,
      matchState: string,
    ) => `${memberId}\u0001${trackId ?? ""}\u0001${recordingId}\u0001${matchState}`;
    for (const decision of plan.decisions) {
      const actual = stored
        .filter((row) => row.edition_id === decision.editionId)
        .map((row) => key(row.member_id, row.track_id, row.recording_id, row.match_state))
        .sort();
      if (!decision.write) {
        if (actual.length > 0) return false;
        continue;
      }
      const proposed = decision.write.trackMatches
        .map((match) => key(
          match.providerEditionMemberId,
          match.trackId,
          match.recordingId,
          match.matchState,
        ))
        .sort();
      if (proposed.join("\u0002") !== actual.join("\u0002")) return false;
    }
    return true;
  }

  /** True when committing this replay would rewrite exactly what is stored, so there is nothing to do. */
  storedReplayIsCurrent(plan: StoredReplayPlan): boolean {
    if (!this.storedReplayAssignmentsUnchanged(plan) || this.staleAutomaticMatchIds(plan).length > 0) return false;
    const stored = this.db.prepare(`
      SELECT source_track_count, target_track_count
      FROM ProviderEditionMatches
      WHERE provider_edition_item_id = ? AND edition_id = ?
        AND (match_state = 'accepted' OR decision_source = 'manual')
    `);
    return plan.decisions.every(({ editionId, write }) => {
      if (!write) return true;
      const counts = stored.get(plan.providerEditionItemId, editionId) as
        { source_track_count: number; target_track_count: number } | undefined;
      return counts?.source_track_count === write.sourceMemberIds.length
        && counts.target_track_count === write.targetTrackIds.length;
    });
  }

  /** Automatic matches of decided editions that a version bump would touch. */
  staleAutomaticMatchIds(plan: StoredReplayPlan): number[] {
    const editionIds = plan.decisions
      .filter((decision) => decision.write)
      .map((decision) => decision.editionId);
    if (editionIds.length === 0) return [];
    return (this.db.prepare(`
      SELECT track_match.id AS id
      FROM ProviderTrackMatches track_match
      JOIN ProviderEditionMatches edition_match
        ON edition_match.id = track_match.provider_edition_match_id
      WHERE edition_match.provider_edition_item_id = ?
        AND edition_match.edition_id IN ${SQL_JSON_LIST}
        AND track_match.decision_source = 'automatic'
        AND track_match.matcher_version < ?
      ORDER BY track_match.id
    `).all(
      plan.providerEditionItemId,
      jsonList(editionIds),
      plan.matcherVersion,
    ) as Array<{ id: number }>).map((row) => row.id);
  }

  /**
   * Stamp the current matcher version onto unchanged automatic rows.
   * Does not invalidate plans. The caller updates policy hashes to match.
   */
  bumpStoredReplayVersion(plan: StoredReplayPlan): void {
    const matchIds = this.staleAutomaticMatchIds(plan);
    if (matchIds.length > 0) {
      this.db.prepare(`
        UPDATE ProviderTrackMatches
        SET matcher_version = ?
        WHERE id IN ${SQL_JSON_LIST}
          AND decision_source = 'automatic'
          AND matcher_version < ?
      `).run(plan.matcherVersion, jsonList(matchIds), plan.matcherVersion);
    }
    const editionIds = plan.decisions
      .filter((decision) => decision.write)
      .map((decision) => decision.editionId);
    if (editionIds.length === 0) return;
    this.db.prepare(`
      UPDATE ProviderEditionMatches
      SET matcher_version = ?, updated_at = CURRENT_TIMESTAMP
      WHERE provider_edition_item_id = ?
        AND decision_source = 'automatic'
        AND match_state = 'accepted'
        AND edition_id IN ${SQL_JSON_LIST}
    `).run(plan.matcherVersion, plan.providerEditionItemId, jsonList(editionIds));
  }

  /**
   * Persist a prepared replay. SQL only: matching already ran outside the
   * write gate. The caller replans the returned editions in the same
   * transaction so a reader never sees the plans marked stale.
   */
  commitStoredReplay(plan: StoredReplayPlan): StoredReplayCommit {
    const run = (): StoredReplayCommit => {
      const before = this.monitoredEditionsForRelease(plan.providerEditionItemId);
      const outdate = this.db.prepare(`
        UPDATE ProviderTrackMatches SET matcher_version = 0
        WHERE decision_source = 'automatic' AND provider_edition_match_id IN (
          SELECT id FROM ProviderEditionMatches WHERE provider_edition_item_id = ? AND edition_id = ?
        )
      `);
      for (const decision of plan.decisions) {
        if (!decision.write) {
          outdate.run(plan.providerEditionItemId, decision.editionId);
          continue;
        }
        this.matches.replaceReleaseMatch({
          providerEditionItemId: plan.providerEditionItemId,
          editionId: decision.editionId,
          decision: decision.write.decision,
          targetTrackIds: new Set(decision.write.targetTrackIds),
          sourceMemberIds: new Set(decision.write.sourceMemberIds),
          trackMatches: decision.write.trackMatches,
        });
      }
      const retired = this.retireStaleTrackMatches(plan.providerEditionItemId, plan.matcherVersion);
      const after = this.monitoredEditionsForRelease(plan.providerEditionItemId);
      const seen = new Set<string>();
      const replan: MonitoredEditionRef[] = [];
      for (const edition of [...before, ...after]) {
        const key = `${edition.libraryId}:${edition.editionId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        replan.push(edition);
      }
      return { retired, replan };
    };
    return this.db.transaction(run)();
  }

  /** Monitored editions whose choice of sources this release can change: linked to it, or with a plan that takes songs from it. */
  monitoredEditionsForRelease(providerEditionItemId: number): MonitoredEditionRef[] {
    const linked = this.db.prepare(`
      SELECT DISTINCT library_edition.library_id AS libraryId,
        library_edition.edition_id AS editionId
      FROM LibraryEditions library_edition
      JOIN ProviderEditionMatches edition_match
        ON edition_match.edition_id = library_edition.edition_id
      WHERE edition_match.provider_edition_item_id = ?
    `).all(providerEditionItemId) as MonitoredEditionRef[];
    const isMonitored = this.db.prepare("SELECT 1 FROM LibraryEditions WHERE library_id = ? AND edition_id = ?");
    const editions = [
      ...linked,
      ...this.dependentPlans(providerEditionItemId).filter((plan) => isMonitored.get(plan.libraryId, plan.editionId)),
    ];
    return [...new Map(editions.map(({ libraryId, editionId }) =>
      [`${libraryId}:${editionId}`, { libraryId, editionId }])).values()];
  }

  /**
   * Retire automatic track matches for this provider release that the current
   * matcher did not reproduce.
   *
   * A provider release can be matched to several canonical Editions, and a
   * replay re-derives the best one — so re-ingesting TIDAL's Frank pointed it
   * at the 16-track Germany/US Edition and left its old match to the Japanese
   * Edition behind, still asserting that a 4:15 "Amy Amy Amy" was the canonical
   * 13:17 "Amy Amy Amy / Outro". Those leftovers are decisions the current
   * matcher declined to make, so a stale version stamp is exactly the right
   * test for them: anything the replay believed was rewritten at the current
   * version moments ago.
   *
   * An Edition match with no surviving tracks is rejected, retaining its identity
   * for selected source provenance. It must not continue asserting a
   * relationship that nothing supports and would otherwise keep offering an
   * Edition the provider cannot actually fill.
   */
  retireStaleTrackMatches(providerEditionItemId: number, matcherVersion: number): number {
    return this.db.transaction(() => {
      const staleIds = (this.db.prepare(`
        SELECT track_match.id
        FROM ProviderTrackMatches track_match
        JOIN ProviderEditionMatches edition_match
          ON edition_match.id = track_match.provider_edition_match_id
        WHERE edition_match.provider_edition_item_id = ?
          AND track_match.decision_source = 'automatic'
          AND track_match.matcher_version < ?
      `).all(providerEditionItemId, matcherVersion) as Array<{ id: number }>).map(({ id }) => id);
      if (staleIds.length === 0) return 0;

      // Same reference to release as the delete path above: a plan built on a
      // match being retired is stale, and the FK will not let it dangle.
      this.invalidateDependentAcquisitionPlans(providerEditionItemId);

      this.db.prepare(`DELETE FROM ProviderTrackMatches WHERE id IN ${SQL_JSON_LIST}`).run(jsonList(staleIds));
      this.db.prepare(`
        UPDATE ProviderEditionMatches SET match_state='rejected', matched_track_count=0,
          source_coverage=0, target_coverage=0, updated_at=CURRENT_TIMESTAMP
        WHERE provider_edition_item_id = ?
          AND decision_source = 'automatic'
          AND NOT EXISTS (
            SELECT 1 FROM ProviderTrackMatches surviving
            WHERE surviving.provider_edition_match_id = ProviderEditionMatches.id
          )
      `).run(providerEditionItemId);
      return staleIds.length;
    })();
  }

  /**
   * The plans that use this release: as a source, by one of its track matches, or
   * by the exact audio variant they would download. None of those keys cascade.
   */
  private dependentPlans(providerEditionItemId: number): Array<{ id: number; libraryId: number; editionId: number; state: string }> {
    return this.db.prepare(`
      SELECT id, library_id AS libraryId, edition_id AS editionId, state
      FROM AcquisitionPlans WHERE id IN (
        SELECT source.plan_id
        FROM AcquisitionPlanSources source
        JOIN ProviderEditionMatches edition_match
          ON edition_match.id = source.provider_edition_match_id
        WHERE edition_match.provider_edition_item_id = @id
        UNION
        SELECT plan_track.plan_id
        FROM AcquisitionPlanTracks plan_track
        JOIN ProviderTrackMatches track_match
          ON track_match.id = plan_track.provider_track_match_id
        JOIN ProviderEditionMatches edition_match
          ON edition_match.id = track_match.provider_edition_match_id
        WHERE edition_match.provider_edition_item_id = @id
        UNION
        SELECT plan_track.plan_id
        FROM AcquisitionPlanTracks plan_track
        JOIN ProviderItemAudioVariants variant
          ON variant.id = plan_track.provider_audio_variant_id
        WHERE variant.provider_item_id = @id
           OR variant.provider_item_id IN (
             SELECT member.member_item_id
             FROM ProviderEditionMembers member
             WHERE member.provider_edition_item_id = @id
           )
      )
    `).all({ id: providerEditionItemId }) as Array<{ id: number; libraryId: number; editionId: number; state: string }>;
  }

  private invalidateDependentAcquisitionPlans(providerEditionItemId: number): Array<{ libraryId: number; editionId: number }> {
    const plans = this.dependentPlans(providerEditionItemId);
    invalidateAcquisitionPlans(this.db, plans.map((plan) => plan.id));
    return plans;
  }
}
