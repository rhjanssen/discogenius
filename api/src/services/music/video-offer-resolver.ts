import { db } from "../../database.js";
import { Config } from "../config/config.js";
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

const VIDEO_CODECS = ["h264", "hevc", "vp9", "av1"] as const;

/** The codecs a service has a video in. ProviderItems do not store them. */
function offeredVideoCodecs(provider: string, quality?: string | null): Array<(typeof VIDEO_CODECS)[number]> {
    const above1080p = videoOfferQualityRank(quality) > 3;
    if (provider === "youtube-music") return above1080p ? ["vp9", "av1"] : ["h264", "vp9", "av1"];
    if (provider === "apple-music") return above1080p ? ["hevc"] : ["h264"];
    return ["h264"];
}

/** Higher is better: the preferred codec, else AV1 > VP9 > HEVC > H.264. */
function videoOfferCodecRank(provider: string, quality?: string | null): number {
    const offered = offeredVideoCodecs(provider, quality);
    if (offered.includes(Config.getQualityConfig().video_codec)) return VIDEO_CODECS.length;
    return Math.max(...offered.map((codec) => VIDEO_CODECS.indexOf(codec)));
}

/** Highest resolution first, then codec, then the user's order of services. */
export function compareVideoOffersByQualityThenProvider(
    left: { provider: string; quality?: string | null; providerId?: string; provider_id?: string },
    right: { provider: string; quality?: string | null; providerId?: string; provider_id?: string },
): number {
    const qualityDelta = videoOfferQualityRank(right.quality) - videoOfferQualityRank(left.quality);
    if (qualityDelta !== 0) return qualityDelta;
    const codecDelta = videoOfferCodecRank(right.provider, right.quality) - videoOfferCodecRank(left.provider, left.quality);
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
