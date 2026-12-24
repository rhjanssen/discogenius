import { db } from "../../database.js";
import { servarrMetadata } from "../metadata/servarr-metadata.js";
import {
    matchProviderAlbumsToReleaseGroups,
    type ProviderReleaseGroupMatch,
} from "../metadata/provider-release-group-matcher.js";
import type { StreamingProvider, ProviderArtist } from "../providers/streaming-provider.js";
import { ProviderArtistIdentityService } from "../metadata/provider-artist-identity-service.js";

export function buildProviderReleaseGroupMatches(
    artistMbid: string | null,
    albums: any[],
): Map<string, ProviderReleaseGroupMatch> {
    if (!artistMbid || albums.length === 0) {
        return new Map();
    }

    const releaseGroups = servarrMetadata.getCachedReleaseGroupsForArtist(artistMbid);
    if (releaseGroups.length === 0) {
        return new Map();
    }

    return matchProviderAlbumsToReleaseGroups(
        albums.map((album) => ({
            provider: String(album.provider || "tidal"),
            providerId: String(album.provider_id),
            providerUrl: album.url ?? null,
            title: String(album.title || ""),
            version: album.version ?? null,
            artistCredit: [
                album.artist_name,
                ...(Array.isArray(album.artists) ? album.artists.map((artist: { name?: string | null }) => artist?.name) : []),
            ].filter(Boolean).join("\n") || null,
            label: album.label ?? album.copyright ?? null,
            releaseDate: album.release_date ?? null,
            type: album.type ?? null,
            quality: album.quality ?? null,
            qualityTags: Array.isArray(album.qualityTags) ? album.qualityTags : [],
            explicit: album.explicit ?? null,
            upc: album.upc ?? null,
            trackCount: album.num_tracks ?? null,
            volumeCount: album.num_volumes ?? null,
            isrcs: Array.isArray(album._provider_tracks)
                ? album._provider_tracks.map((t: any) => String(t.isrc || "")).filter(Boolean)
                : [],
        })),
        releaseGroups,
    );
}

const ARTIST_PAGE_URLS: Record<string, RegExp> = {
    "apple-music": /^https?:\/\/(?:music|itunes)\.apple\.com\/.*(?:\/|id)(\d+)(?:[/?#]|$)/i,
    deezer: /^https?:\/\/(?:www\.)?deezer\.com\/(?:[a-z]{2}\/)?artist\/(\d+)/i,
    tidal: /^https?:\/\/(?:listen\.)?tidal\.com\/(?:browse\/)?artist\/(\d+)/i,
    "youtube-music": /^https?:\/\/music\.youtube\.com\/channel\/([\w-]+)/i,
};

/** The artist pages on a service that MusicBrainz links to. */
export function getLinkedProviderArtistIds(artistMbid: string, providerId: string): string[] {
    const pageUrl = ARTIST_PAGE_URLS[providerId];
    if (!pageUrl) return [];
    const targets = db.prepare(`
        SELECT json_extract(link.value, '$.target')
        FROM ArtistMetadata artist, json_each(artist.links) link
        WHERE artist.mbid = ? AND json_valid(artist.links)
    `).pluck().all(artistMbid) as Array<string | null>;
    return [...new Set(targets.flatMap((target) => target?.match(pageUrl)?.[1] ?? []))];
}

export function storeProviderArtistMatch(
    provider: Pick<StreamingProvider, "id">,
    artistMbid: string,
    artist: ProviderArtist,
    status: "verified" | "probable",
): void {
    ProviderArtistIdentityService.store(provider.id, {
        providerId: artist.providerId,
        name: artist.name,
        picture: artist.picture || null,
        providerUrl: artist.url || null,
        mbid: artistMbid,
    }, {
        mbid: artistMbid,
        status,
        confidence: status === "verified" ? 1 : 0.75,
        method: "artist-name-search",
    });

    db.prepare(`
        UPDATE ArtistMetadata
        SET picture = COALESCE(?, picture),
            cover_image_url = COALESCE(?, cover_image_url)
        WHERE mbid = ?
    `).run(artist.picture || null, artist.picture || null, artistMbid);
}
