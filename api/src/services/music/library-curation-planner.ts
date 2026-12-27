import type { CompilationPolicyContract } from "../../contracts/config.js";
import { normalizeTitle } from "../mediafiles/import-matching-utils.js";

export type CanonicalMediumKind = "digital" | "cd" | "vinyl" | "other";

export interface CurationEditionCandidate {
  releaseGroupId: number;
  editionId: number;

  /** Acquisition units this Edition can actually deliver from a usable plan. */
  attainableUnitIds: ReadonlySet<number>;

  /** Live songs, demos or remixes that come along while the user leaves those out. */
  unwantedUnitCount?: number;

  /**
   * Rank by release status, higher is better: 2 Official, 1 any other enabled
   * status, 0 none set.
   *
   * A boolean here used to read `!status || status === 'official'`, which
   * ranked a Release with no status *identically* to a genuine Official issue.
   * They are not the same claim, and with status filtering in place the tie
   * between them is now the common one.
   */
  statusRank: number;
  medium: CanonicalMediumKind;
  preferredCountry: boolean;
  mediaCount: number;
  releaseDate: string | null;

  /** Album < EP < Single < Other. Lower is better. */
  releaseTypeRank: number;

  /** Existing compilation/remix/live demotion. Lower is better. */
  secondaryTypeRank: number;

  hasUsablePlan: boolean;
  planExplicitPreferenceRank: 0 | 1;
  editionExplicitPreferenceRank: number;

  /** Place of the best plan's quality in the library's preference order. Lower is better. */
  planQualityRank: number;

  /** Peak above loudness of the release the best plan downloads, in dB; null when the provider does not say. */
  dynamicsDb?: number | null;

  /** Set by markFlattenedMasters. */
  flattenedMaster?: boolean;

  /** Manual or locked selection. */
  protected: boolean;

  /** This monitored edition is the current representative. */
  existingRepresentative: boolean;

  /**
   * Edition title is the release-group title. A foreign-script or otherwise
   * differently named superset must not become the representative just because
   * it has one more track. Unset means the caller did not compare titles.
   */
  albumTitleMatch?: boolean;

  protectedReason?: "manual_selection";
}

export type CurationEditionRole =
  | "representative"
  | "supplemental";

export type CurationSelectionReason =
  | "release_group_primary"
  | "discography_gap_fill"
  | "manual_selection";

export interface CurationEditionDecision {
  editionId: number;
  releaseGroupId: number;
  role: CurationEditionRole;
  reason: CurationSelectionReason;
  contributedUnitIds: number[];
}

export interface LibraryCurationResult {
  representativeEditionIdByReleaseGroup: ReadonlyMap<number, number>;
  supplementalEditionIds: number[];
  selectedEditionIds: number[];
  selectedReleaseGroupIds: number[];
  attainableUnitIds: Set<number>;
  decisions: CurationEditionDecision[];
}

/**
 * How compilations take part in curation.
 * - original_discography: the artist's own releases come first; a compilation
 *   is only taken for recordings no original release delivers (demos, live or
 *   alternative versions), and never pushes an original out.
 * - fewest_albums: cover every recording with as few releases as possible,
 *   compilations competing on equal terms.
 */
export type CompilationPolicy = CompilationPolicyContract;
export const DEFAULT_COMPILATION_POLICY: CompilationPolicy = "original_discography";

/** secondaryTypeRank of Compilation and DJ-mix releases. */
const COMPILATION_SECONDARY_RANK = 3;
export const isCompilation = (c: CurationEditionCandidate): boolean =>
  (c.secondaryTypeRank ?? 0) >= COMPILATION_SECONDARY_RANK;

const mediumRank: Record<CanonicalMediumKind, number> = {
  digital: 0,
  cd: 1,
  vinyl: 2,
  other: 3,
};

/**
 * True when the edition is the album under another name only by punctuation
 * or a parenthetical. A title that normalizes to nothing (kana, for example)
 * is not a match.
 */
export function editionTitleMatchesAlbum(
  editionTitle: string | null | undefined,
  albumTitle: string | null | undefined,
): boolean {
  const album = normalizeTitle(albumTitle || "");
  if (!album) return false;
  const direct = normalizeTitle(editionTitle || "");
  if (direct && direct === album) return true;
  const withoutParenthetical = normalizeTitle(
    String(editionTitle || "").replace(/\s*\([^)]*\)\s*/g, " "),
  );
  return Boolean(withoutParenthetical) && withoutParenthetical === album;
}

export function comparePrimaryEditionCandidates(
  left: CurationEditionCandidate,
  right: CurationEditionCandidate,
): number {
  const leftUnits = left.attainableUnitIds;
  const rightUnits = right.attainableUnitIds;
  return (left.secondaryTypeRank ?? 0) - (right.secondaryTypeRank ?? 0)
    || Number(Boolean(right.hasUsablePlan)) - Number(Boolean(left.hasUsablePlan))
    || Number(Boolean(right.albumTitleMatch)) - Number(Boolean(left.albumTitleMatch))
    || Number(left.editionExplicitPreferenceRank === 0) - Number(right.editionExplicitPreferenceRank === 0)
    || rightUnits.size - leftUnits.size
    || (left.unwantedUnitCount ?? 0) - (right.unwantedUnitCount ?? 0)
    || (right.statusRank ?? 0) - (left.statusRank ?? 0)
    || (right.planExplicitPreferenceRank ?? 0) - (left.planExplicitPreferenceRank ?? 0)
    || (right.editionExplicitPreferenceRank ?? 0) - (left.editionExplicitPreferenceRank ?? 0)
    || left.planQualityRank - right.planQualityRank
    || Number(left.flattenedMaster ?? false) - Number(right.flattenedMaster ?? false)
    || mediumRank[left.medium] - mediumRank[right.medium]
    || Number(right.preferredCountry) - Number(left.preferredCountry)
    || left.mediaCount - right.mediaCount
    || String(left.releaseDate || "9999-99-99").localeCompare(String(right.releaseDate || "9999-99-99"))
    || left.editionId - right.editionId;
}

/** Less than this is not a clear difference between two masters. */
const CLEARLY_FLATTER_DB = 3;

const unitKey = (candidate: CurationEditionCandidate): string =>
  [...candidate.attainableUnitIds].sort((a, b) => a - b).join(",");

/**
 * Of the editions of an album with the same music, mark those whose master is
 * clearly flatter than the best one. MusicBrainz counts every remaster as the
 * same recording, so what the provider says about loudness is the only thing
 * that tells them apart. An edition without a measurement is never marked.
 */
export function markFlattenedMasters(candidates: readonly CurationEditionCandidate[]): void {
  const best = new Map<string, number>();
  const key = (candidate: CurationEditionCandidate) => `${candidate.releaseGroupId}:${unitKey(candidate)}`;
  const measured = candidates.filter((candidate) => candidate.dynamicsDb != null);
  for (const candidate of measured) best.set(key(candidate), Math.max(best.get(key(candidate)) ?? -Infinity, candidate.dynamicsDb!));
  for (const candidate of measured) candidate.flattenedMaster = best.get(key(candidate))! - candidate.dynamicsDb! >= CLEARLY_FLATTER_DB;
}

export function selectRepresentativeEdition(
  group: readonly CurationEditionCandidate[],
): CurationEditionCandidate | null {
  if (group.length === 0) return null;

  const protectedExisting = group.find(
    (candidate) => candidate.protected && candidate.existingRepresentative,
  );
  if (protectedExisting) return protectedExisting;

  const protectedEditions = group
    .filter((candidate) => candidate.protected)
    .sort(comparePrimaryEditionCandidates);
  if (protectedEditions.length > 0) {
    return protectedEditions[0];
  }

  const optional = group.filter((c) => !c.protected).sort(comparePrimaryEditionCandidates);
  if (optional.length === 0) return null;

  const bestByUnits = new Map<string, CurationEditionCandidate>();
  for (const candidate of optional) {
    const key = unitKey(candidate);
    const existing = bestByUnits.get(key);
    if (!existing || comparePrimaryEditionCandidates(candidate, existing) < 0) {
      bestByUnits.set(key, candidate);
    }
  }

  const peers = [...bestByUnits.values()].sort(comparePrimaryEditionCandidates);
  return peers[0] ?? null;
}

function unionUnits(
  candidates: ReadonlyArray<CurationEditionCandidate>,
): Set<number> {
  const result = new Set<number>();
  for (const candidate of candidates) {
    for (const unitId of candidate.attainableUnitIds) {
      result.add(unitId);
    }
  }
  return result;
}

function candidatesByUnit(
  candidates: ReadonlyArray<CurationEditionCandidate>,
): Map<number, Set<CurationEditionCandidate>> {
  const result = new Map<number, Set<CurationEditionCandidate>>();
  for (const candidate of candidates) {
    for (const unitId of candidate.attainableUnitIds) {
      const covering = result.get(unitId);
      if (covering) covering.add(candidate);
      else result.set(unitId, new Set([candidate]));
    }
  }
  return result;
}

function difference(
  universe: ReadonlySet<number>,
  subtract: ReadonlySet<number>,
): Set<number> {
  const result = new Set<number>();
  for (const item of universe) {
    if (!subtract.has(item)) {
      result.add(item);
    }
  }
  return result;
}

function compareProductPriority(
  left: CurationEditionCandidate,
  right: CurationEditionCandidate,
): number {
  return (left.releaseTypeRank ?? 0) - (right.releaseTypeRank ?? 0)
    || (left.secondaryTypeRank ?? 0) - (right.secondaryTypeRank ?? 0);
}

/** What taking one more edition costs. Every song on it that is not wanted is a duplicate. */
type EditionCost = (candidate: CurationEditionCandidate) => number;
const ONE_EDITION: EditionCost = () => 1;
const ITS_SONGS: EditionCost = (candidate) => candidate.attainableUnitIds.size + (candidate.unwantedUnitCount ?? 0);

function compareSolutionQuality(
  left: CurationEditionCandidate[],
  right: CurationEditionCandidate[],
): number {
  if (left.length !== right.length) return left.length - right.length;

  const leftTypeRank = left.reduce((sum, c) => sum + (c.releaseTypeRank ?? 0), 0);
  const rightTypeRank = right.reduce((sum, c) => sum + (c.releaseTypeRank ?? 0), 0);
  if (leftTypeRank !== rightTypeRank) return leftTypeRank - rightTypeRank;

  const leftSecRank = left.reduce((sum, c) => sum + (c.secondaryTypeRank ?? 0), 0);
  const rightSecRank = right.reduce((sum, c) => sum + (c.secondaryTypeRank ?? 0), 0);
  if (leftSecRank !== rightSecRank) return leftSecRank - rightSecRank;

  const leftPlans = left.filter((c) => c.hasUsablePlan).length;
  const rightPlans = right.filter((c) => c.hasUsablePlan).length;
  if (leftPlans !== rightPlans) return rightPlans - leftPlans;

  const leftSorted = [...left].sort(comparePrimaryEditionCandidates);
  const rightSorted = [...right].sort(comparePrimaryEditionCandidates);
  for (let i = 0; i < leftSorted.length; i += 1) {
    const cmp = comparePrimaryEditionCandidates(leftSorted[i], rightSorted[i]);
    if (cmp !== 0) return cmp;
  }

  const leftIds = [...left].map((c) => c.editionId).sort((a, b) => a - b).join(",");
  const rightIds = [...right].map((c) => c.editionId).sort((a, b) => a - b).join(",");
  return leftIds.localeCompare(rightIds);
}

function exactMinimumCover(
  pool: readonly CurationEditionCandidate[],
  wanted: ReadonlySet<number>,
  costOf: EditionCost,
): CurationEditionCandidate[] | null {
  let best: CurationEditionCandidate[] | null = null;
  let bestCost = Number.POSITIVE_INFINITY;

  const visit = (
    index: number,
    chosen: CurationEditionCandidate[],
    cost: number,
    covered: Set<number>,
  ): void => {
    if (cost > bestCost) return;

    let complete = true;
    for (const unitId of wanted) {
      if (!covered.has(unitId)) {
        complete = false;
        break;
      }
    }

    if (complete) {
      if (!best || cost < bestCost || compareSolutionQuality(chosen, best) < 0) {
        best = [...chosen];
        bestCost = cost;
      }
      return;
    }

    if (index >= pool.length) return;

    const remainingCoverage = new Set(covered);
    for (let i = index; i < pool.length; i += 1) {
      for (const u of pool[i].attainableUnitIds) {
        remainingCoverage.add(u);
      }
    }
    for (const unitId of wanted) {
      if (!remainingCoverage.has(unitId)) return;
    }

    const candidate = pool[index];
    const withCandidateCoverage = new Set(covered);
    for (const u of candidate.attainableUnitIds) withCandidateCoverage.add(u);

    visit(index + 1, [...chosen, candidate], cost + costOf(candidate), withCandidateCoverage);
    visit(index + 1, chosen, cost, covered);
  };

  visit(0, [], 0, new Set());
  return best;
}

function deterministicGreedyCover(
  candidates: ReadonlyArray<CurationEditionCandidate>,
  wanted: ReadonlySet<number>,
  costOf: EditionCost,
): CurationEditionCandidate[] {
  const selected: CurationEditionCandidate[] = [];
  const selectedIds = new Set<number>();
  const covered = new Set<number>();

  while ([...wanted].some((unitId) => !covered.has(unitId))) {
    const next = candidates
      .filter((candidate) => !selectedIds.has(candidate.editionId))
      .map((candidate) => ({
        candidate,
        gain: [...candidate.attainableUnitIds]
          .filter((unitId) => wanted.has(unitId) && !covered.has(unitId)).length,
      }))
      .filter(({ gain }) => gain > 0)
      .sort((left, right) =>
        right.gain / costOf(right.candidate) - left.gain / costOf(left.candidate)
        || right.gain - left.gain
        || (left.candidate.releaseTypeRank ?? 0) - (right.candidate.releaseTypeRank ?? 0)
        || (left.candidate.secondaryTypeRank ?? 0) - (right.candidate.secondaryTypeRank ?? 0)
        || Number(right.candidate.hasUsablePlan) - Number(left.candidate.hasUsablePlan)
        || comparePrimaryEditionCandidates(left.candidate, right.candidate)
        || left.candidate.editionId - right.candidate.editionId)[0];

    if (!next) break;

    selected.push(next.candidate);
    selectedIds.add(next.candidate.editionId);
    for (const unitId of next.candidate.attainableUnitIds) {
      covered.add(unitId);
    }
  }

  return selected;
}

function selectSupplementalCover(
  pool: readonly CurationEditionCandidate[],
  wanted: ReadonlySet<number>,
  costOf: EditionCost,
): CurationEditionCandidate[] {
  if (pool.length === 0 || wanted.size === 0) return [];
  if (pool.length <= 20) {
    const exact = exactMinimumCover(pool, wanted, costOf);
    if (exact) return exact;
  }
  return deterministicGreedyCover(pool, wanted, costOf);
}

function pruneRedundantEditions(
  selected: CurationEditionCandidate[],
  initialRepresentatives: Map<number, CurationEditionCandidate>,
  policy: CompilationPolicy,
): CurationEditionCandidate[] {
  const isRep = (c: CurationEditionCandidate): boolean =>
    initialRepresentatives.get(c.releaseGroupId)?.editionId === c.editionId;

  // Original discography: any release of the artist's own replaces a
  // compilation, a single too. A compilation that then still has to stay
  // replaces singles and EPs, never an album.
  const originalsFirst = policy === "original_discography";
  const mayReplace = (other: CurationEditionCandidate, candidate: CurationEditionCandidate): boolean =>
    originalsFirst && isCompilation(other) !== isCompilation(candidate)
      ? isCompilation(candidate) || (candidate.releaseTypeRank ?? 0) > 0
      : compareProductPriority(other, candidate) <= 0;

  const removable = selected
    .filter((c) => !c.protected)
    .sort((left, right) => {
      if (originalsFirst && isCompilation(left) !== isCompilation(right)) return isCompilation(left) ? -1 : 1;
      const leftTypeRank = left.releaseTypeRank ?? 0;
      const rightTypeRank = right.releaseTypeRank ?? 0;
      if (leftTypeRank !== rightTypeRank) {
        return rightTypeRank - leftTypeRank;
      }
      const leftSecRank = left.secondaryTypeRank ?? 0;
      const rightSecRank = right.secondaryTypeRank ?? 0;
      if (leftSecRank !== rightSecRank) {
        return rightSecRank - leftSecRank;
      }
      const leftRep = isRep(left) ? 1 : 0;
      const rightRep = isRep(right) ? 1 : 0;
      if (leftRep !== rightRep) {
        return leftRep - rightRep;
      }
      const cmp = comparePrimaryEditionCandidates(left, right);
      if (cmp !== 0) {
        return -cmp;
      }
      return right.editionId - left.editionId;
    });

  // One round is enough: a removal only takes cover away, so an edition that
  // had to stay before it still has to stay after it.
  const covering = candidatesByUnit(selected);
  const removed = new Set<CurationEditionCandidate>();
  for (const candidate of removable) {
    // An album that keeps another edition is not replaced, so there anything may have the songs.
    const albumStays = selected.some((other) =>
      other !== candidate && other.releaseGroupId === candidate.releaseGroupId && !removed.has(other));
    const redundant = [...candidate.attainableUnitIds].every((unitId) =>
      [...covering.get(unitId)!].some((other) => other !== candidate && (albumStays || mayReplace(other, candidate))));
    if (!redundant) continue;
    removed.add(candidate);
    for (const unitId of candidate.attainableUnitIds) covering.get(unitId)!.delete(candidate);
  }
  return selected.filter((candidate) => !removed.has(candidate));
}

export function curateLibraryReleases(
  inputCandidates: ReadonlyArray<CurationEditionCandidate>,
  redundancyEnabled: boolean,
  compilationPolicy: CompilationPolicy = DEFAULT_COMPILATION_POLICY,
  suppressedUnitIds: ReadonlySet<number> = new Set(),
): LibraryCurationResult {
  const candidates = inputCandidates
    .filter((candidate) => candidate.attainableUnitIds.size > 0 || candidate.protected)
    .sort((left, right) =>
      left.releaseGroupId - right.releaseGroupId || comparePrimaryEditionCandidates(left, right));

  const groups = new Map<number, CurationEditionCandidate[]>();
  for (const candidate of candidates) {
    const group = groups.get(candidate.releaseGroupId) || [];
    group.push(candidate);
    groups.set(candidate.releaseGroupId, group);
  }

  // Which release groups are anchored with a representative before gap-fill.
  // Original discography: every non-compilation group (and protected picks).
  // Fewest albums: only protected picks; set cover decides the rest.
  const anchored = (group: readonly CurationEditionCandidate[]): boolean => {
    // Automatic curation off: exactly one edition per release group, including
    // compilations. Gap-fill and redundancy pruning are skipped below.
    if (!redundancyEnabled) return true;
    if (group.some((c) => c.protected)) return true;
    if (compilationPolicy === "fewest_albums") return false;
    return !group.every(isCompilation);
  };

  const representatives = new Map<number, CurationEditionCandidate>();
  for (const [rgId, group] of groups) {
    if (!anchored(group)) continue;
    const rep = selectRepresentativeEdition(group);
    if (rep) {
      representatives.set(rgId, rep);
    }
  }

  const protectedEditions = candidates.filter((c) => c.protected);

  const representativeSet = new Set([...representatives.values()].map((c) => c.editionId));
  const selectedMap = new Map<number, CurationEditionCandidate>();
  for (const rep of representatives.values()) {
    selectedMap.set(rep.editionId, rep);
  }
  for (const p of protectedEditions) {
    selectedMap.set(p.editionId, p);
  }

  const coveredByRepresentativesAndProtected = unionUnits([...selectedMap.values()]);

  const allEligibleUnits = unionUnits(candidates);
  const novelSupplementalUnits = difference(
    allEligibleUnits,
    coveredByRepresentativesAndProtected,
  );

  for (const unitId of suppressedUnitIds) novelSupplementalUnits.delete(unitId);

  if (redundancyEnabled && novelSupplementalUnits.size > 0) {
    const isDispreferredEditionOfRepresentative = (candidate: CurationEditionCandidate): boolean => {
      const rep = representatives.get(candidate.releaseGroupId);
      if (!rep || rep.editionId === candidate.editionId) return false;
      return candidate.editionExplicitPreferenceRank === 0
        && rep.editionExplicitPreferenceRank > 0;
    };
    const eligibleSupplemental = candidates.filter(
      (c) =>
        !representativeSet.has(c.editionId)
        && !c.protected
        && !isDispreferredEditionOfRepresentative(c)
        && [...c.attainableUnitIds].some((u) => novelSupplementalUnits.has(u)),
    );

    // Original discography fills gaps from the artist's own releases first;
    // a compilation only covers what is still missing after that.
    const tiers = compilationPolicy === "original_discography"
      ? [eligibleSupplemental.filter((c) => !isCompilation(c)), eligibleSupplemental.filter(isCompilation)]
      : [eligibleSupplemental];
    const costOf = compilationPolicy === "original_discography" ? ITS_SONGS : ONE_EDITION;
    const stillWanted = new Set(novelSupplementalUnits);
    for (const tier of tiers) {
      const reachable = new Set([...stillWanted].filter((u) => tier.some((c) => c.attainableUnitIds.has(u))));
      const pool = tier.filter((c) => [...c.attainableUnitIds].some((u) => reachable.has(u)));
      for (const s of selectSupplementalCover(pool, reachable, costOf)) {
        selectedMap.set(s.editionId, s);
        for (const u of s.attainableUnitIds) stillWanted.delete(u);
      }
    }
  }

  let selected = [...selectedMap.values()];

  if (redundancyEnabled) {
    selected = pruneRedundantEditions(selected, representatives, compilationPolicy);
  }

  const survivingByGroup = new Map<number, CurationEditionCandidate[]>();
  for (const candidate of selected) {
    const group = survivingByGroup.get(candidate.releaseGroupId) || [];
    group.push(candidate);
    survivingByGroup.set(candidate.releaseGroupId, group);
  }

  const finalRepresentativeMap = new Map<number, number>();
  for (const [rgId, group] of survivingByGroup) {
    const prevRep = representatives.get(rgId);
    let chosenRep: CurationEditionCandidate;

    if (prevRep && group.some((c) => c.editionId === prevRep.editionId)) {
      chosenRep = prevRep;
    } else {
      const survivingProtectedRep = group.find(
        (c) => c.protected && c.existingRepresentative,
      );
      if (survivingProtectedRep) {
        chosenRep = survivingProtectedRep;
      } else {
        const sorted = [...group].sort(comparePrimaryEditionCandidates);
        chosenRep = sorted[0];
      }
    }
    finalRepresentativeMap.set(rgId, chosenRep.editionId);
  }

  const finalSelectedIds = selected.map((c) => c.editionId).sort((a, b) => a - b);
  const finalSupplementalIds: number[] = [];
  const decisions: CurationEditionDecision[] = [];
  const covering = candidatesByUnit(selected);

  for (const candidate of selected) {
    const isRep = finalRepresentativeMap.get(candidate.releaseGroupId) === candidate.editionId;
    const role: CurationEditionRole = isRep ? "representative" : "supplemental";
    if (!isRep) {
      finalSupplementalIds.push(candidate.editionId);
    }

    let reason: CurationSelectionReason;
    if (candidate.protected) {
      reason = candidate.protectedReason || "manual_selection";
    } else {
      reason = isRep ? "release_group_primary" : "discography_gap_fill";
    }

    const contributedUnitIds = [...candidate.attainableUnitIds]
      .filter((u) => covering.get(u)!.size === 1)
      .sort((a, b) => a - b);

    decisions.push({
      editionId: candidate.editionId,
      releaseGroupId: candidate.releaseGroupId,
      role,
      reason,
      contributedUnitIds,
    });
  }

  finalSupplementalIds.sort((a, b) => a - b);
  const selectedReleaseGroupIds = [...finalRepresentativeMap.keys()].sort((a, b) => a - b);
  const attainableUnitIds = unionUnits(selected);

  return {
    representativeEditionIdByReleaseGroup: finalRepresentativeMap,
    supplementalEditionIds: finalSupplementalIds,
    selectedEditionIds: finalSelectedIds,
    selectedReleaseGroupIds,
    attainableUnitIds,
    decisions,
  };
}

/** One edition of an album that has everything the other has, and is the better of the two when they are equal. */
export function makesEditionRedundant(other: CurationEditionCandidate, candidate: CurationEditionCandidate): boolean {
  return other.releaseGroupId === candidate.releaseGroupId
    && other.editionId !== candidate.editionId
    && [...candidate.attainableUnitIds].every((unitId) => other.attainableUnitIds.has(unitId))
    && (other.attainableUnitIds.size > candidate.attainableUnitIds.size || comparePrimaryEditionCandidates(other, candidate) < 0);
}

/**
 * Plain Lidarr: one edition per release group, plus every edition the library
 * already monitors. No gap-fill, no compilation drop, no redundancy prune.
 * Callers use this when automatic curation is off so a pass never unmonitors
 * an edition the user or an earlier pass already kept.
 */
export function selectPlainLidarrEditions(
  inputCandidates: readonly CurationEditionCandidate[],
  monitoredEditionIds: ReadonlySet<number>,
): LibraryCurationResult {
  const candidates = [...inputCandidates].sort((left, right) =>
    left.releaseGroupId - right.releaseGroupId || comparePrimaryEditionCandidates(left, right));
  const groups = new Map<number, CurationEditionCandidate[]>();
  for (const candidate of candidates) {
    const group = groups.get(candidate.releaseGroupId) || [];
    group.push(candidate);
    groups.set(candidate.releaseGroupId, group);
  }

  const selected: CurationEditionCandidate[] = [];
  const representativeEditionIdByReleaseGroup = new Map<number, number>();
  for (const [releaseGroupId, group] of groups) {
    const kept = group.filter((candidate) =>
      monitoredEditionIds.has(candidate.editionId) || candidate.protected);
    const chosen = kept.length > 0 ? kept : [];
    if (chosen.length === 0) {
      const representative = selectRepresentativeEdition(group);
      if (!representative) continue;
      chosen.push(representative);
    }
    selected.push(...chosen);
    const representative = chosen.find((candidate) => candidate.existingRepresentative)
      ?? selectRepresentativeEdition(chosen)
      ?? chosen[0];
    representativeEditionIdByReleaseGroup.set(releaseGroupId, representative.editionId);
  }

  const decisions: CurationEditionDecision[] = selected.map((candidate) => {
    const isRepresentative = representativeEditionIdByReleaseGroup.get(candidate.releaseGroupId) === candidate.editionId;
    return {
      editionId: candidate.editionId,
      releaseGroupId: candidate.releaseGroupId,
      role: isRepresentative ? "representative" : "supplemental",
      reason: candidate.protected
        ? (candidate.protectedReason || "manual_selection")
        : "release_group_primary",
      contributedUnitIds: [...candidate.attainableUnitIds].sort((left, right) => left - right),
    };
  });
  const selectedEditionIds = selected.map((candidate) => candidate.editionId).sort((left, right) => left - right);
  const representativeIds = new Set(representativeEditionIdByReleaseGroup.values());
  return {
    representativeEditionIdByReleaseGroup,
    supplementalEditionIds: selectedEditionIds.filter((editionId) => !representativeIds.has(editionId)),
    selectedEditionIds,
    selectedReleaseGroupIds: [...representativeEditionIdByReleaseGroup.keys()].sort((left, right) => left - right),
    attainableUnitIds: unionUnits(selected),
    decisions,
  };
}
