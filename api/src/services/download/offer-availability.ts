import type Database from "better-sqlite3";
import { withSqliteWriteGate } from "../../database.js";
import { readIntEnv } from "../../utils/env.js";
import { SQL_JSON_LIST, jsonList } from "../../utils/sql-id-list.js";
import { CommandNames } from "../commands/command-names.js";
import { CommandQueueManager } from "../commands/command-queue-manager.js";
import { CommandPriority, CommandTrigger } from "../commands/command-trigger.js";
import { presentFailure } from "../commands/failure-presentation.js";
import { buildCurateArtistCommand } from "../music/artist-workflow.js";
import { getYouTubeMusicCredentialState } from "../providers/youtube-music/youtube-music-auth.js";

export const REPEATED_OFFER_FAILURE_THRESHOLD = readIntEnv(
  "DISCOGENIUS_OFFER_FAILURE_THRESHOLD",
  3,
  1,
);

export const PERMANENTLY_UNAVAILABLE_STATUSES = [
  "0",
  "false",
  "unavailable",
  "no",
  "",
  "no_longer_available",
  "geography_restricted",
  "entitlement_restricted",
  "explicit_policy_ineligible",
  "quality_unavailable",
] as const;

const UNAVAILABLE_STATUS_SET = new Set<string>(PERMANENTLY_UNAVAILABLE_STATUSES);

const OFFER_FAILURE_KEY_PREFIX = "download.offer_failure.";

export type OfferFailureTarget = {
  provider: string;
  entityType: "track" | "album" | "release" | "video";
  providerId: string;
};

export interface OfferFailureSignature {
  signature: string;
  category: string;
  summary: string;
  detail: string;
}

export interface RepeatedOfferFailureResult {
  count: number;
  markedUnavailable: boolean;
  signature: string | null;
  /** True once this offer has failed often enough to ask the stream probe. */
  thresholdReached?: boolean;
}

export const CONFIRMED_UNAVAILABLE_PREFIX = "Confirmed unavailable: ";
const DOWNLOAD_BUG_KEY_PREFIX = "download.offer_bug.";

export type StreamProbeResult = "playable" | "unavailable" | "inconclusive";

export interface AssessedOfferFailure {
  count: number;
  markedUnavailable: boolean;
  downloadBug: boolean;
  signature: string | null;
}

export function isYouTubeCookiesConfigured(): boolean {
  return getYouTubeMusicCredentialState().cookiesConfigured;
}

export function isOfferAvailabilityUsable(
  value: unknown,
  provider?: string | null,
): boolean {
  const availability = String(value ?? "unknown").trim().toLowerCase();
  if (UNAVAILABLE_STATUS_SET.has(availability)) return false;
  if (availability === "needs_cookies") {
    const normalizedProvider = String(provider ?? "").trim().toLowerCase();
    if (!normalizedProvider || normalizedProvider === "youtube-music") {
      return isYouTubeCookiesConfigured();
    }
    return false;
  }
  return true;
}

/**
 * SQL predicate that drops permanently unavailable offers and, while YouTube
 * cookies are not configured, skips offers marked `needs_cookies`.
 */
export function providerItemAvailableSql(
  availabilityColumn: string,
  providerColumn?: string,
): string {
  const unavailableList = PERMANENTLY_UNAVAILABLE_STATUSES.map((s) => `'${s}'`).join(", ");
  const cookiesClause = isYouTubeCookiesConfigured()
    ? ""
    : providerColumn
      ? ` AND NOT (LOWER(CAST(${providerColumn} AS TEXT)) = 'youtube-music' AND LOWER(CAST(${availabilityColumn} AS TEXT)) = 'needs_cookies')`
      : ` AND LOWER(CAST(${availabilityColumn} AS TEXT)) != 'needs_cookies'`;
  return `(
    ${availabilityColumn} IS NULL
    OR (
      LOWER(CAST(${availabilityColumn} AS TEXT)) NOT IN (${unavailableList})${cookiesClause}
    )
  )`;
}

function normalizeOfferEntityType(entityType: OfferFailureTarget["entityType"]): "track" | "release" | "video" {
  return entityType === "album" ? "release" : entityType;
}

function offerFailureConfigKey(target: OfferFailureTarget): string | null {
  const provider = String(target.provider || "").trim().toLowerCase();
  const providerId = String(target.providerId || "").trim();
  if (!provider || !providerId) return null;
  const entityType = normalizeOfferEntityType(target.entityType);
  return `${OFFER_FAILURE_KEY_PREFIX}${provider}.${entityType}.${providerId}`;
}

function downloadBugConfigKey(target: OfferFailureTarget): string | null {
  const provider = String(target.provider || "").trim().toLowerCase();
  const providerId = String(target.providerId || "").trim();
  if (!provider || !providerId) return null;
  const entityType = normalizeOfferEntityType(target.entityType);
  return `${DOWNLOAD_BUG_KEY_PREFIX}${provider}.${entityType}.${providerId}`;
}

/**
 * Reuse `presentFailure` to classify an offer error into a stable signature for
 * repeated-failure detection. Transient, account, storage, interrupted, and
 * local-import failures return null so they never mark a provider offer
 * unavailable.
 */
export function classifyRepeatableOfferFailure(
  error: unknown,
  provider: string,
): OfferFailureSignature | null {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const presented = presentFailure(raw, { provider });
  if (!presented) return null;

  if (
    presented.category === "network"
    || presented.category === "rate-limit"
    || presented.category === "interrupted"
    || presented.category === "storage"
    || presented.category === "import"
    || presented.category === "account"
  ) {
    return null;
  }

  if (presented.category === "quality" && /plan doesn't include/iu.test(presented.summary)) {
    return null;
  }

  if (
    presented.category === "unknown"
    && (
      /database stayed busy/iu.test(presented.summary)
      || /failed without giving a reason/iu.test(presented.summary)
    )
  ) {
    return null;
  }

  return {
    signature: `${presented.category}:${presented.summary}`,
    category: presented.category,
    summary: presented.summary,
    detail: presented.detail,
  };
}

export function hasOfferFailureStreakOrNeedsCookies(
  database: Database.Database,
  target: OfferFailureTarget,
): boolean {
  const key = offerFailureConfigKey(target);
  if (!key) return false;
  const streak = database.prepare("SELECT 1 FROM config WHERE key = ?").get(key);
  if (streak) return true;
  const provider = String(target.provider || "").trim().toLowerCase();
  const entityType = normalizeOfferEntityType(target.entityType);
  const providerId = String(target.providerId || "").trim();
  const row = database.prepare(`
    SELECT 1 FROM ProviderItems
    WHERE provider = ? AND entity_type = ? AND provider_id = ? AND availability = 'needs_cookies'
  `).get(provider, entityType, providerId);
  return Boolean(row);
}

export function clearOfferFailureStreak(
  database: Database.Database,
  target: OfferFailureTarget,
): void {
  const key = offerFailureConfigKey(target);
  if (!key) return;
  database.prepare("DELETE FROM config WHERE key = ?").run(key);
}

export function clearOfferFailureStateOnSuccess(
  database: Database.Database,
  target: OfferFailureTarget,
): void {
  clearOfferFailureStreak(database, target);
  const provider = String(target.provider || "").trim().toLowerCase();
  const entityType = normalizeOfferEntityType(target.entityType);
  const providerId = String(target.providerId || "").trim();
  if (!provider || !providerId) return;
  database.prepare(`
    UPDATE ProviderItems
    SET availability = 'available', availability_reason = NULL, checked_at = ?
    WHERE provider = ? AND entity_type = ? AND provider_id = ? AND availability IN ('needs_cookies', 'unavailable')
  `).run(new Date().toISOString(), provider, entityType, providerId);
  const bugKey = downloadBugConfigKey(target);
  if (bugKey) database.prepare("DELETE FROM config WHERE key = ?").run(bugKey);
}

/**
 * Record one failed download attempt for a provider offer. Counting stops at
 * the threshold; the caller confirms with a stream probe before any
 * `unavailable` write. Network, account, and interrupted errors do not count.
 */
export function recordRepeatedOfferFailure(
  database: Database.Database,
  input: OfferFailureTarget & { error: unknown; threshold?: number },
): RepeatedOfferFailureResult {
  const key = offerFailureConfigKey(input);
  if (!key) {
    return { count: 0, markedUnavailable: false, signature: null };
  }

  const provider = String(input.provider || "").trim().toLowerCase();
  const classified = classifyRepeatableOfferFailure(input.error, provider);
  if (!classified) {
    return { count: 0, markedUnavailable: false, signature: null, thresholdReached: false };
  }

  const threshold = Math.max(1, input.threshold ?? REPEATED_OFFER_FAILURE_THRESHOLD);
  const existingRow = database.prepare("SELECT value FROM config WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  let previousCount = 0;
  if (existingRow?.value) {
    try {
      const parsed = JSON.parse(existingRow.value) as { signature?: string; count?: number };
      if (parsed.signature === classified.signature && Number.isInteger(parsed.count) && (parsed.count ?? 0) > 0) {
        previousCount = parsed.count!;
      }
    } catch {
      previousCount = 0;
    }
  }

  const nextCount = previousCount + 1;
  const now = new Date().toISOString();
  const thresholdReached = nextCount >= threshold;

  database.prepare(`
    INSERT INTO config (key, value, description, updated_at)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value,
      updated_at = CURRENT_TIMESTAMP
  `).run(
    key,
    JSON.stringify({
      signature: classified.signature,
      count: nextCount,
      lastSeenAt: now,
    }),
    "Consecutive deterministic download failures for a provider offer",
  );
  return { count: nextCount, markedUnavailable: false, signature: classified.signature, thresholdReached };
}

function playbackIsPlayable(info: { type?: string; url?: string; segments?: unknown[] } | null | undefined): boolean {
  if (!info) return false;
  if (info.type === "dash") return Array.isArray(info.segments) && info.segments.length > 0;
  return Boolean(info.url);
}

/**
 * Album and release rows have no single preview. Repeating the same failure
 * is the confirmation. Tracks and videos use the album-page preview.
 */
export async function probeOfferStreamability(target: OfferFailureTarget): Promise<StreamProbeResult> {
  const entityType = normalizeOfferEntityType(target.entityType);
  if (entityType !== "track" && entityType !== "video") return "unavailable";
  try {
    const { streamingProviderManager } = await import("../providers/registry.js");
    const provider = streamingProviderManager.getStreamingProvider(String(target.provider || "").trim().toLowerCase());
    if (entityType === "video") {
      if (!provider.getVideoPlaybackInfo) return "inconclusive";
      const info = await provider.getVideoPlaybackInfo(target.providerId);
      return info?.url ? "playable" : "unavailable";
    }
    if (!provider.getPlaybackInfo) return "inconclusive";
    // Apple Music has a preview clip of a track that it does not play.
    if ((await provider.getTrack(target.providerId)).playable === false) return "unavailable";
    const info = await provider.getPlaybackInfo(target.providerId);
    return playbackIsPlayable(info) ? "playable" : "unavailable";
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    if (/\b404\b|not found|no longer available|nonstreamable|not available/i.test(text)) return "unavailable";
    return "inconclusive";
  }
}

/**
 * Give the artists whose plans take this offer a new choice. Only they are
 * curated: one track that a service dropped says nothing about the other plans.
 */
export function curateArtistsUsingOffer(database: Database.Database, offer: OfferFailureTarget): void {
  const entityType = normalizeOfferEntityType(offer.entityType);
  if (entityType === "video") return;
  const editions = entityType === "track"
    ? `SELECT plan.library_id, plan.edition_id
       FROM ProviderItems item
       JOIN ProviderTrackMatches match ON match.provider_track_item_id = item.id
       JOIN AcquisitionPlanTracks planned ON planned.provider_track_match_id = match.id
       JOIN AcquisitionPlans plan ON plan.id = planned.plan_id`
    : `SELECT plan.library_id, plan.edition_id
       FROM ProviderItems item
       JOIN ProviderEditionMatches match ON match.provider_edition_item_id = item.id
       JOIN AcquisitionPlans plan ON plan.edition_id = match.edition_id
       JOIN AcquisitionPlanSources source ON source.plan_id = plan.id AND source.provider_edition_match_id = match.id`;
  const artists = database.prepare(`
    SELECT DISTINCT artist.mbid, artist.name
    FROM (${editions} WHERE item.provider = ? AND item.entity_type = ? AND item.provider_id = ?) planned
    JOIN LibraryEditions monitored
      ON monitored.library_id = planned.library_id AND monitored.edition_id = planned.edition_id
    JOIN LibraryEditionScopes scope ON scope.library_edition_id = monitored.id
    JOIN LibraryArtists library_artist ON library_artist.id = scope.library_artist_id
    JOIN ArtistMetadata artist ON artist.id = library_artist.artist_metadata_id
  `).all(
    String(offer.provider || "").trim().toLowerCase(),
    entityType,
    String(offer.providerId || "").trim(),
  ) as Array<{ mbid: string; name: string }>;
  for (const artist of artists) {
    CommandQueueManager.push(
      CommandNames.CurateArtist,
      buildCurateArtistCommand({ artistId: artist.mbid, artistName: artist.name, workflow: "curation" }),
      artist.mbid,
      CommandPriority.Normal,
      CommandTrigger.Unspecified,
    );
  }
}

/** Remember what a service said of an offer, also of a playlist track that no artist refresh has stored yet. */
export function storeOfferAvailability(
  database: Database.Database,
  offer: OfferFailureTarget,
  availability: string,
  reason: string,
): void {
  database.prepare(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, availability, availability_reason, checked_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(provider, entity_type, provider_id) DO UPDATE SET
      availability = excluded.availability, availability_reason = excluded.availability_reason, checked_at = excluded.checked_at
  `).run(
    String(offer.provider || "").trim().toLowerCase(),
    normalizeOfferEntityType(offer.entityType),
    String(offer.providerId || "").trim(),
    availability,
    reason.slice(0, 500),
    new Date().toISOString(),
  );
}

function markOfferUnavailable(database: Database.Database, offer: OfferFailureTarget, detail: string): void {
  storeOfferAvailability(database, offer, "unavailable", `${CONFIRMED_UNAVAILABLE_PREFIX}${detail}`);
  curateArtistsUsingOffer(database, offer);
}

/** The service delivered other audio than it lists, so another source has to supply the track. */
export async function rejectDeliveredOffer(
  database: Database.Database,
  offer: OfferFailureTarget,
  detail: string,
): Promise<void> {
  await withSqliteWriteGate(() => markOfferUnavailable(database, offer, detail), "import:offer-other-music");
}

function commitOfferFailureProbe(
  database: Database.Database,
  input: OfferFailureTarget & { error: unknown },
  counted: RepeatedOfferFailureResult,
  verdict: StreamProbeResult,
): AssessedOfferFailure {
  const provider = String(input.provider || "").trim().toLowerCase();
  const entityType = normalizeOfferEntityType(input.entityType);
  const providerId = String(input.providerId || "").trim();
  const detail = input.error instanceof Error ? input.error.message : String(input.error ?? "");
  const streakKey = offerFailureConfigKey(input);
  const bugKey = downloadBugConfigKey(input);
  const base = {
    count: counted.count,
    signature: counted.signature,
    markedUnavailable: false,
    downloadBug: false,
  };

  if (verdict === "playable") {
    if (streakKey) database.prepare("DELETE FROM config WHERE key = ?").run(streakKey);
    if (bugKey) {
      database.prepare(`
        INSERT INTO config (key, value, description, updated_at)
        VALUES (?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(key) DO UPDATE SET
          value = excluded.value,
          updated_at = CURRENT_TIMESTAMP
      `).run(
        bugKey,
        JSON.stringify({ detail, at: new Date().toISOString(), provider, entityType, providerId }),
        "Download failed after the provider preview still played",
      );
    }
    console.warn(
      `[DOWNLOAD] ${provider}:${entityType}:${providerId} preview works but the download failed: ${detail}`,
    );
    return { ...base, downloadBug: true };
  }

  if (verdict === "inconclusive") {
    return base;
  }

  markOfferUnavailable(database, input, detail);
  if (streakKey) database.prepare("DELETE FROM config WHERE key = ?").run(streakKey);
  if (bugKey) database.prepare("DELETE FROM config WHERE key = ?").run(bugKey);
  return { ...base, markedUnavailable: true };
}

/**
 * Count a download failure. On the threshold, one preview/stream check decides:
 * a working preview keeps the offer retryable (our download bug); a failed
 * preview is the only path that writes `unavailable`.
 */
export async function assessOfferDownloadFailure(
  database: Database.Database,
  input: OfferFailureTarget & {
    error: unknown;
    threshold?: number;
    probe?: () => Promise<StreamProbeResult>;
  },
): Promise<AssessedOfferFailure> {
  const counted = await withSqliteWriteGate(
    () => recordRepeatedOfferFailure(database, input),
    "download:offer-failure-count",
  );
  if (!counted.thresholdReached) {
    return {
      count: counted.count,
      markedUnavailable: false,
      downloadBug: false,
      signature: counted.signature,
    };
  }
  let verdict: StreamProbeResult = "inconclusive";
  try {
    verdict = input.probe ? await input.probe() : await probeOfferStreamability(input);
  } catch {
    verdict = "inconclusive";
  }
  return withSqliteWriteGate(
    () => commitOfferFailureProbe(database, input, counted, verdict),
    "download:offer-failure-commit",
  );
}

const OFFER_BUG_RANGE_END = "download.offer_bug/";

function parseOfferBugRow(key: string, value: string | null | undefined): OfferFailureTarget | null {
  if (value) {
    try {
      const parsed = JSON.parse(value) as {
        provider?: unknown;
        entityType?: unknown;
        providerId?: unknown;
      };
      const provider = String(parsed.provider ?? "").trim().toLowerCase();
      const rawType = String(parsed.entityType ?? "").trim().toLowerCase();
      const providerId = String(parsed.providerId ?? "").trim();
      if (provider && providerId && (rawType === "track" || rawType === "album" || rawType === "release" || rawType === "video")) {
        return { provider, entityType: normalizeOfferEntityType(rawType), providerId };
      }
    } catch {
      // Fall back to parsing the config key below.
    }
  }
  if (!key.startsWith(DOWNLOAD_BUG_KEY_PREFIX)) return null;
  const rest = key.slice(DOWNLOAD_BUG_KEY_PREFIX.length);
  const firstDot = rest.indexOf(".");
  if (firstDot <= 0) return null;
  const secondDot = rest.indexOf(".", firstDot + 1);
  if (secondDot <= firstDot + 1 || secondDot >= rest.length - 1) return null;
  const provider = rest.slice(0, firstDot).trim().toLowerCase();
  const rawType = rest.slice(firstDot + 1, secondDot).trim().toLowerCase();
  const providerId = rest.slice(secondDot + 1).trim();
  if (!provider || !providerId) return null;
  if (rawType !== "track" && rawType !== "album" && rawType !== "release" && rawType !== "video") return null;
  return { provider, entityType: normalizeOfferEntityType(rawType), providerId };
}

function librarySlotFromAllowedFormats(allowedSourceFormats: string | null | undefined): "stereo" | "spatial" | null {
  try {
    const parsed = JSON.parse(String(allowedSourceFormats || "[]"));
    if (!Array.isArray(parsed)) return null;
    const formats = new Set(parsed.map((value) => String(value || "").trim().toLowerCase()));
    if (formats.has("spatial")) return "spatial";
    if (["lossy", "lossless", "hires-lossless"].some((format) => formats.has(format))) {
      return "stereo";
    }
  } catch {
    // Ignore malformed quality profiles.
  }
  return null;
}

function loadAudioLibrarySlots(database: Database.Database): Map<number, "stereo" | "spatial"> {
  const slots = new Map<number, "stereo" | "spatial">();
  const rows = database.prepare(`
    SELECT library.id, qp.allowed_source_formats
    FROM Libraries library
    JOIN quality_profiles qp ON qp.id = library.quality_profile_id
    WHERE library.enabled = 1
  `).all() as Array<{ id: number; allowed_source_formats: string | null }>;
  for (const row of rows) {
    const slot = librarySlotFromAllowedFormats(row.allowed_source_formats);
    if (slot) slots.set(Number(row.id), slot);
  }
  return slots;
}

function variantCompatibility(
  database: Database.Database,
  providerItemId: number,
): { hasVariants: boolean; hasStereo: boolean; hasSpatial: boolean } {
  const row = database.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN quality_class = 'spatial' THEN 1 ELSE 0 END) AS spatial_count,
      SUM(CASE WHEN quality_class != 'spatial' THEN 1 ELSE 0 END) AS stereo_count
    FROM ProviderItemAudioVariants
    WHERE provider_item_id = ?
  `).get(providerItemId) as { total: number; spatial_count: number | null; stereo_count: number | null };
  const total = Number(row?.total) || 0;
  return {
    hasVariants: total > 0,
    hasSpatial: Number(row?.spatial_count) > 0,
    hasStereo: Number(row?.stereo_count) > 0,
  };
}

function isSlotCompatibleWithOffer(
  slot: "stereo" | "spatial" | undefined,
  compat: { hasVariants: boolean; hasStereo: boolean; hasSpatial: boolean },
): boolean {
  if (!slot || !compat.hasVariants) return true;
  return slot === "spatial" ? compat.hasSpatial : compat.hasStereo;
}

function editionHasMissingAudioTracks(
  database: Database.Database,
  editionId: number,
  libraryId: number,
): boolean {
  const row = database.prepare(`
    SELECT 1
    FROM Tracks t
    WHERE t.album_edition_id = ?
      AND NOT EXISTS (
        SELECT 1 FROM TrackFiles tf
        WHERE tf.library_id = ?
          AND tf.track_id = t.id
          AND tf.file_class = 'audio'
      )
    LIMIT 1
  `).get(editionId, libraryId);
  return Boolean(row);
}

/**
 * Keys of the `download.offer_bug.*` warnings an import resolved, across ALL
 * providers (e.g. a Deezer `_NoMediaUrl` warning clears once TIDAL delivers the
 * same track or recording in the same audio slot).
 */
export function offerBugsResolvedByImport(
  database: Database.Database,
  input: {
    trackIds?: readonly number[];
    recordingIds?: readonly number[];
    editionIds?: readonly number[];
    libraryId?: number | null;
  },
): string[] {
  const bugRows = database.prepare(`
    SELECT key, value FROM config
    WHERE key >= ? AND key < ?
  `).all(DOWNLOAD_BUG_KEY_PREFIX, OFFER_BUG_RANGE_END) as Array<{ key: string; value: string }>;
  if (bugRows.length === 0) return [];

  const trackIdSet = new Set((input.trackIds ?? []).filter((id) => Number.isInteger(id) && id > 0));
  const recordingIdSet = new Set((input.recordingIds ?? []).filter((id) => Number.isInteger(id) && id > 0));
  const editionIdSet = new Set((input.editionIds ?? []).filter((id) => Number.isInteger(id) && id > 0));
  if (trackIdSet.size === 0 && recordingIdSet.size === 0 && editionIdSet.size === 0) return [];

  const importedSlot = input.libraryId != null
    ? loadAudioLibrarySlots(database).get(Number(input.libraryId))
    : undefined;

  const findItem = database.prepare(`
    SELECT id FROM ProviderItems
    WHERE provider = ? AND entity_type = ? AND provider_id = ?
  `);
  const findTrackMatches = database.prepare(`
    SELECT track_id, recording_id FROM ProviderTrackMatches
    WHERE provider_track_item_id = ? AND match_state = 'accepted'
  `);
  const findVideoMatches = database.prepare(`
    SELECT recording_id FROM ProviderVideoMatches
    WHERE provider_video_item_id = ? AND match_state = 'accepted'
  `);
  const findEditionMatches = database.prepare(`
    SELECT edition_id FROM ProviderEditionMatches
    WHERE provider_edition_item_id = ? AND match_state = 'accepted'
  `);

  const resolved: string[] = [];
  for (const row of bugRows) {
    const target = parseOfferBugRow(row.key, row.value);
    if (!target) continue;
    const item = findItem.get(target.provider, target.entityType, target.providerId) as { id: number } | undefined;
    if (!item) continue;

    if (target.entityType === "track") {
      if (trackIdSet.size === 0 && recordingIdSet.size === 0) continue;
      const matches = findTrackMatches.all(item.id) as Array<{ track_id: number | null; recording_id: number }>;
      if (matches.some((match) => (match.track_id != null && trackIdSet.has(match.track_id)) || recordingIdSet.has(match.recording_id))
        && isSlotCompatibleWithOffer(importedSlot, variantCompatibility(database, item.id))) {
        resolved.push(row.key);
      }
    } else if (target.entityType === "video") {
      if (recordingIdSet.size === 0) continue;
      const matches = findVideoMatches.all(item.id) as Array<{ recording_id: number }>;
      if (matches.some((match) => recordingIdSet.has(match.recording_id))) {
        resolved.push(row.key);
      }
    } else if (target.entityType === "release") {
      if (editionIdSet.size === 0 || input.libraryId == null) continue;
      const matches = findEditionMatches.all(item.id) as Array<{ edition_id: number }>;
      if (matches.some((match) => editionIdSet.has(match.edition_id) && !editionHasMissingAudioTracks(database, match.edition_id, Number(input.libraryId)))
        && isSlotCompatibleWithOffer(importedSlot, variantCompatibility(database, item.id))) {
        resolved.push(row.key);
      }
    }
  }

  return resolved;
}

export function clearOfferBugs(database: Database.Database, keys: readonly string[]): void {
  database.prepare(`DELETE FROM config WHERE key IN ${SQL_JSON_LIST}`).run(jsonList(keys));
}

function collectActiveOfferReferences(database: Database.Database): Set<string> {
  const active = new Set<string>();
  const addRef = (provider: unknown, providerId: unknown) => {
    const p = String(provider ?? "").trim().toLowerCase();
    const id = String(providerId ?? "").trim();
    if (p && id) active.add(`${p}:${id}`);
  };
  const addOffersFromPayload = (rawPayload: string | null) => {
    if (!rawPayload) return;
    try {
      const parsed = JSON.parse(rawPayload) as {
        provider?: unknown;
        providerId?: unknown;
        trackOffers?: Array<{ provider?: unknown; providerTrackId?: unknown }>;
      };
      addRef(parsed.provider, parsed.providerId);
      if (Array.isArray(parsed.trackOffers)) {
        for (const offer of parsed.trackOffers) {
          addRef(offer.provider, offer.providerTrackId);
        }
      }
    } catch {
      // Ignore malformed payloads.
    }
  };

  const commandRows = database.prepare(`
    SELECT payload FROM commands WHERE status IN ('queued', 'started')
  `).all() as Array<{ payload: string | null }>;
  for (const row of commandRows) addOffersFromPayload(row.payload);

  const waitRows = database.prepare(`
    SELECT provider, provider_id, payload FROM DownloadQueue
  `).all() as Array<{ provider: string | null; provider_id: string | null; payload: string | null }>;
  for (const row of waitRows) {
    addRef(row.provider, row.provider_id);
    addOffersFromPayload(row.payload);
  }
  return active;
}

function isTrackOfferStillNeeded(
  database: Database.Database,
  providerItemId: number,
  librarySlots: ReadonlyMap<number, "stereo" | "spatial">,
): boolean {
  const compat = variantCompatibility(database, providerItemId);
  const matches = database.prepare(`
    SELECT ptm.track_id, ptm.recording_id
    FROM ProviderTrackMatches ptm
    WHERE ptm.provider_track_item_id = ? AND ptm.match_state = 'accepted'
  `).all(providerItemId) as Array<{ track_id: number | null; recording_id: number }>;
  if (matches.length === 0) return false;

  const findEditionForTrack = database.prepare(`
    SELECT le.library_id, le.edition_id
    FROM Tracks t
    JOIN LibraryEditions le ON le.edition_id = t.album_edition_id
    WHERE t.id = ?
  `);
  const findEditionsForRecording = database.prepare(`
    SELECT le.library_id, le.edition_id, t.id AS track_id
    FROM Tracks t
    JOIN LibraryEditions le ON le.edition_id = t.album_edition_id
    WHERE t.recording_id = ?
  `);
  const hasTrackFile = database.prepare(`
    SELECT 1 FROM TrackFiles
    WHERE library_id = ? AND track_id = ? AND file_class = 'audio'
    LIMIT 1
  `);

  for (const match of matches) {
    if (match.track_id != null) {
      const editions = findEditionForTrack.all(match.track_id) as Array<{ library_id: number; edition_id: number }>;
      for (const edition of editions) {
        const slot = librarySlots.get(Number(edition.library_id));
        if (!isSlotCompatibleWithOffer(slot, compat)) continue;
        if (!hasTrackFile.get(edition.library_id, match.track_id)) return true;
      }
    } else {
      const editions = findEditionsForRecording.all(match.recording_id) as Array<{
        library_id: number;
        edition_id: number;
        track_id: number;
      }>;
      for (const edition of editions) {
        const slot = librarySlots.get(Number(edition.library_id));
        if (!isSlotCompatibleWithOffer(slot, compat)) continue;
        if (!hasTrackFile.get(edition.library_id, edition.track_id)) return true;
      }
    }
  }
  return false;
}

function isReleaseOfferStillNeeded(
  database: Database.Database,
  providerItemId: number,
  librarySlots: ReadonlyMap<number, "stereo" | "spatial">,
): boolean {
  const compat = variantCompatibility(database, providerItemId);
  const editions = database.prepare(`
    SELECT le.library_id, le.edition_id
    FROM ProviderEditionMatches pem
    JOIN LibraryEditions le ON le.edition_id = pem.edition_id
    WHERE pem.provider_edition_item_id = ? AND pem.match_state = 'accepted'
  `).all(providerItemId) as Array<{ library_id: number; edition_id: number }>;
  for (const edition of editions) {
    const slot = librarySlots.get(Number(edition.library_id));
    if (!isSlotCompatibleWithOffer(slot, compat)) continue;
    if (editionHasMissingAudioTracks(database, edition.edition_id, edition.library_id)) return true;
  }
  return false;
}

function isVideoOfferStillNeeded(
  database: Database.Database,
  providerItemId: number,
): boolean {
  const row = database.prepare(`
    SELECT 1
    FROM ProviderVideoMatches pvm
    JOIN LibraryVideos lv ON lv.video_recording_id = pvm.recording_id
    WHERE pvm.provider_video_item_id = ?
      AND pvm.match_state = 'accepted'
      AND NOT EXISTS (
        SELECT 1 FROM TrackFiles tf
        WHERE tf.recording_id = pvm.recording_id
          AND tf.file_class = 'video'
      )
    LIMIT 1
  `).get(providerItemId);
  return Boolean(row);
}

/**
 * Remove stale `download.offer_bug.*` warnings during housekeeping when the
 * provider item vanished or became unavailable, lost its accepted match, was
 * unmonitored, or has already been fulfilled by any provider.
 */
export async function pruneStaleOfferBugs(
  database: Database.Database,
  yieldToEventLoop: () => Promise<void>,
  options?: { isCancelled?: () => boolean; isTimedOut?: () => boolean },
): Promise<number> {
  const bugRows = database.prepare(`
    SELECT key, value FROM config
    WHERE key >= ? AND key < ?
  `).all(DOWNLOAD_BUG_KEY_PREFIX, OFFER_BUG_RANGE_END) as Array<{ key: string; value: string }>;
  if (bugRows.length === 0) return 0;

  const activeRefs = collectActiveOfferReferences(database);
  const librarySlots = loadAudioLibrarySlots(database);
  const findItem = database.prepare(`
    SELECT id, provider, availability FROM ProviderItems
    WHERE provider = ? AND entity_type = ? AND provider_id = ?
  `);

  const staleKeys: string[] = [];
  for (const row of bugRows) {
    if (options?.isCancelled?.()) throw new Error("Housekeeping cancellation requested");
    if (options?.isTimedOut?.()) return 0;
    const target = parseOfferBugRow(row.key, row.value);
    if (!target) {
      staleKeys.push(row.key);
      continue;
    }
    const item = findItem.get(target.provider, target.entityType, target.providerId) as
      | { id: number; provider: string; availability: string | null }
      | undefined;
    if (!item || !isOfferAvailabilityUsable(item.availability, item.provider)) {
      staleKeys.push(row.key);
      continue;
    }
    if (activeRefs.has(`${target.provider}:${target.providerId}`)) {
      continue;
    }
    const stillNeeded = target.entityType === "track"
      ? isTrackOfferStillNeeded(database, item.id, librarySlots)
      : target.entityType === "release"
        ? isReleaseOfferStillNeeded(database, item.id, librarySlots)
        : isVideoOfferStillNeeded(database, item.id);
    if (!stillNeeded) {
      staleKeys.push(row.key);
    }
  }

  await yieldToEventLoop();
  if (options?.isCancelled?.()) throw new Error("Housekeeping cancellation requested");
  if (options?.isTimedOut?.() || staleKeys.length === 0) return 0;

  return withSqliteWriteGate(() => {
    const deleteStmt = database.prepare("DELETE FROM config WHERE key = ?");
    let deleted = 0;
    for (const key of staleKeys) {
      deleted += deleteStmt.run(key).changes;
    }
    return deleted;
  }, "housekeeping:prune-offer-bugs");
}
