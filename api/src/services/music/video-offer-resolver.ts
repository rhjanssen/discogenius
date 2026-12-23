import { db } from "../../database.js";
import { providerItemAvailableSql } from "../download/offer-availability.js";
import { streamingProviderManager } from "../providers/index.js";

export type ResolvedVideoOffer = {
    provider: string;
    providerId: string;
    quality: string | null;
    recordingId: string | null;
    recordingMbid: string | null;
};

function findDirectProviderVideoOffer(
    provider: string | null | undefined,
    providerId: string | null | undefined,
): ResolvedVideoOffer | null {
    if (!provider || !providerId) {
        return null;
    }
    const row = db.prepare(`
        SELECT item.provider,
               CAST(item.provider_id AS TEXT) AS provider_id,
               item.video_quality AS quality,
               CAST(match.recording_id AS TEXT) AS recording_id,
               recording.mbid AS recording_mbid
        FROM ProviderItems item
        JOIN ProviderVideoMatches match
          ON match.provider_video_item_id = item.id
         AND match.match_state = 'accepted'
        JOIN Recordings recording ON recording.id = match.recording_id
        WHERE item.entity_type = 'video'
          AND item.provider = ?
          AND item.provider_id = ?
          AND ${providerItemAvailableSql("item.availability", "item.provider")}
        LIMIT 1
    `).get(String(provider), String(providerId)) as {
        provider: string;
        provider_id: string;
        quality: string | null;
        recording_id: string | null;
        recording_mbid: string | null;
    } | undefined;
    return row
        ? {
            provider: row.provider,
            providerId: row.provider_id,
            quality: row.quality ?? null,
            recordingId: row.recording_id ?? null,
            recordingMbid: row.recording_mbid ?? null,
        }
        : null;
}

/** True when (provider, providerId) names an actual provider VIDEO offer. */
export function isKnownProviderVideoOffer(provider: string | null | undefined, providerId: string | null | undefined): boolean {
    return findDirectProviderVideoOffer(provider, providerId) !== null;
}

/**
 * Provider videos of one canonical video, given by Recordings row id or MBID, best first:
 * highest resolution, then codec, then provider priority.
 */
export function listVideoOffers(recordingRef: string | null | undefined): Array<ResolvedVideoOffer & { providerItemId: number }> {
    const key = String(recordingRef ?? "").trim();
    if (!key) return [];
    const offers = db.prepare(`
        SELECT item.id AS providerItemId,
               item.provider,
               CAST(item.provider_id AS TEXT) AS providerId,
               item.video_quality AS quality,
               CAST(match.recording_id AS TEXT) AS recordingId,
               recording.mbid AS recordingMbid
        FROM Recordings recording
        CROSS JOIN ProviderVideoMatches match
          ON match.recording_id = recording.id
         AND match.match_state = 'accepted'
        JOIN ProviderItems item
          ON item.id = match.provider_video_item_id
         AND item.entity_type = 'video'
        WHERE recording.id IN (SELECT id FROM Recordings WHERE id = ? UNION SELECT id FROM Recordings WHERE mbid = ?)
          AND ${providerItemAvailableSql("item.availability", "item.provider")}
    `).all(key, key) as Array<ResolvedVideoOffer & { providerItemId: number }>;
    return offers.sort(compareVideoOffersByQualityThenProvider);
}

function resolvedOffer(offer: (ResolvedVideoOffer & { providerItemId: number }) | undefined): ResolvedVideoOffer | null {
    if (!offer) return null;
    const { providerItemId: _providerItemId, ...resolved } = offer;
    return resolved;
}

/** Resolve a canonical recording reference to a SPECIFIC provider's VIDEO offer, if it has one. */
export function resolveVideoOfferForProvider(provider: string, recordingRef: string | null | undefined): ResolvedVideoOffer | null {
    return resolvedOffer(listVideoOffers(recordingRef).find((offer) => offer.provider === provider));
}

/**
 * Prefer higher video resolution first, then assumed video codec quality, then
 * the user's provider priority. Codec order is AV1 > VP9 > HEVC > h.264.
 *
 * ProviderItems do not store codec yet. Defaults from TrackFiles audit
 * (2026-07 Bastille/Bakermat/Amy Winehouse), excluding YT-fallback-as-Apple
 * rows (apple-music + AV1/VP9 video, or Opus audio — Apple delivers AAC):
 * - YouTube/YTM HD+ overwhelmingly AV1; SD sample too thin → no assumption.
 * - Apple Music QHD+/UHD → HEVC (ffprobe + gamdl: 1440p/4K require h.265);
 *   FHD/below → h.264. (Rejected d0893da Apple UHD→AV1: those rows were YT.)
 * - TIDAL all sampled tiers h.264.
 */
export function videoOfferQualityRank(quality: string | null | undefined): number {
    const normalized = String(quality || "").trim().toUpperCase().replace(/-/g, "_");
    if (!normalized || normalized === "SOURCE" || normalized === "UNKNOWN") return 0;
    if (normalized.includes("4K") || normalized.includes("2160") || normalized === "UHD") return 5;
    if (normalized.includes("1440") || normalized.includes("QHD")) return 4;
    if (normalized.includes("1080") || normalized === "FHD") return 3;
    if (normalized.includes("720") || normalized === "HD") return 2;
    if (
        normalized.includes("480")
        || normalized.includes("360")
        || normalized.includes("240")
        || normalized === "SD"
    ) {
        return 1;
    }
    return 0;
}

/** Higher is better. Explicit codec strings win; otherwise use provider×tier defaults. */
export function videoOfferCodecRank(
    provider: string | null | undefined,
    quality?: string | null,
    codec?: string | null,
): number {
    const explicit = String(codec || "").trim().toLowerCase().replace(/[\s_-]+/gu, "");
    if (explicit.includes("av1") || explicit.includes("av01")) return 400;
    if (explicit.includes("vp9") || explicit.includes("vp09")) return 300;
    if (
        explicit.includes("hevc")
        || explicit.includes("h265")
        || explicit.includes("hev1")
        || explicit.includes("hvc1")
    ) {
        return 200;
    }
    if (
        explicit.includes("avc")
        || explicit.includes("h264")
        || explicit.includes("avc1")
        || explicit === "x264"
    ) {
        return 100;
    }

    const providerId = String(provider || "").trim().toLowerCase();
    const qualityRank = videoOfferQualityRank(quality);
    if (providerId === "youtube" || providerId === "youtube-music") {
        // HD+ → AV1. SD left at 0 (sample too thin to lock h.264 vs AV1).
        // Unknown quality → AV1 (library downloads are FHD-heavy AV1).
        if (qualityRank === 1) return 0;
        return 400;
    }
    if (providerId === "apple-music" || providerId === "apple") {
        // QHD+/UHD → HEVC; FHD/below → h.264 (Apple does not ship AV1 MVs).
        return qualityRank >= 4 ? 200 : 100;
    }
    if (providerId === "tidal") return 100;
    return 0;
}

export function compareVideoOffersByQualityThenProvider(
    left: {
        provider: string;
        quality?: string | null;
        codec?: string | null;
        video_codec?: string | null;
        providerId?: string;
        provider_id?: string;
    },
    right: {
        provider: string;
        quality?: string | null;
        codec?: string | null;
        video_codec?: string | null;
        providerId?: string;
        provider_id?: string;
    },
): number {
    const qualityDelta = videoOfferQualityRank(right.quality) - videoOfferQualityRank(left.quality);
    if (qualityDelta !== 0) return qualityDelta;
    const codecDelta = videoOfferCodecRank(right.provider, right.quality, right.codec ?? right.video_codec)
        - videoOfferCodecRank(left.provider, left.quality, left.codec ?? left.video_codec);
    if (codecDelta !== 0) return codecDelta;
    const providerDelta = streamingProviderManager.getProviderPreferenceRank(left.provider)
        - streamingProviderManager.getProviderPreferenceRank(right.provider);
    if (providerDelta !== 0) return providerDelta;
    const leftId = String(left.providerId ?? left.provider_id ?? "");
    const rightId = String(right.providerId ?? right.provider_id ?? "");
    return leftId.localeCompare(rightId);
}

/**
 * Videos dedupe across providers, so UI references are canonical Recordings
 * ids (row id or MBID) rather than provider catalog ids.
 */
export function resolvePreferredVideoOffer(recordingRef: string | null | undefined): ResolvedVideoOffer | null {
    return resolvedOffer(listVideoOffers(recordingRef)[0]);
}

/**
 * Resolve a queue/playback request without confusing a direct provider id with
 * a canonical Recordings id that happens to contain the same digits. Explicit
 * `(provider, providerId)` identity always wins; canonical preference is only a
 * fallback when that exact offer does not exist.
 */
export function resolveRequestedVideoOffer(
    provider: string | null | undefined,
    providerOrRecordingRef: string | null | undefined,
): ResolvedVideoOffer | null {
    return findDirectProviderVideoOffer(provider, providerOrRecordingRef)
        ?? resolvePreferredVideoOffer(providerOrRecordingRef);
}
