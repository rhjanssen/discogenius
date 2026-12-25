import { ARTIST_ALBUM_MBIDS_SQL } from "./artist-album-scope-sql.js";
import { db, withSqliteWriteGate } from "../../database.js";
import { streamingProviderManager } from "../providers/index.js";
import { firstProviderEditorialText } from "../providers/provider-editorial-text.js";
import type { RefreshOptions } from "./scan-types.js";
import { getLinkedProviderArtistIds, storeProviderArtistMatch } from "./refresh-artist-match.js";
import { isMusicBrainzMbid } from "../../utils/mbid.js";
import { normalizeMatchText } from "./refresh-artist-support.js";
import { ProviderArtistIdentityService, normalizeProviderArtist, scoreDiscographyOverlap } from "../metadata/provider-artist-identity-service.js";
import type { StreamingProvider } from "../providers/streaming-provider.js";

export function artistCatalogFingerprint(artistMbid: string | null): string | null {
    if (!artistMbid) return null;
    const artist = db.prepare("SELECT content_hash FROM ArtistMetadata WHERE mbid = ?")
        .get(artistMbid) as { content_hash?: string | null } | undefined;
    const releaseGroups = db.prepare(`
        SELECT rg.mbid, rg.content_hash
        FROM Albums rg
        WHERE rg.mbid IN (${ARTIST_ALBUM_MBIDS_SQL})
        ORDER BY rg.mbid
    `).all(artistMbid, 1, artistMbid) as Array<{ mbid: string; content_hash: string | null }>;
    return JSON.stringify({ artist: artist?.content_hash || null, releaseGroups });
}

type ArtistPageProvider = Pick<StreamingProvider, "id" | "name" | "search" | "getArtistAlbums" | "listArtistReleaseOffers">;

const SETTLED_METHOD = "artist-page-comparison";
const MAX_SAME_NAME_ARTISTS = 3;

/** How many of the artist's albums these pages of a service have. */
async function countSharedAlbums(provider: ArtistPageProvider, providerArtistIds: string[], artistMbid: string): Promise<number> {
    const titles: string[] = [];
    for (const id of providerArtistIds) {
        const albums = await (provider.listArtistReleaseOffers?.(id) ?? provider.getArtistAlbums(id));
        titles.push(...albums.map((album) => album.title));
    }
    const own = db.prepare("SELECT title AS Title FROM Albums WHERE artist_mbid = ?").all(artistMbid) as Array<{ Title: string }>;
    return scoreDiscographyOverlap(titles, { Albums: own }).matched;
}

async function findArtistByName(provider: ArtistPageProvider, artistName: string, artistMbid: string): Promise<string | null> {
    const { artists = [] } = await provider.search(artistName, { types: ["artists"], limit: 8 });
    const normalizedName = normalizeMatchText(artistName);
    const sameName = artists.filter((artist) => normalizeMatchText(artist.name) === normalizedName).slice(0, MAX_SAME_NAME_ARTISTS);
    let mostShared = 0;
    let selected = sameName[0] ?? artists[0];
    for (const artist of sameName) {
        const shared = await countSharedAlbums(provider, [artist.providerId], artistMbid);
        if (shared > mostShared) {
            mostShared = shared;
            selected = artist;
        }
    }
    if (!selected?.providerId) return null;

    // The albums say more than the name, by which another artist may have this page already.
    const resolution = mostShared > 0
        ? { mbid: artistMbid, status: "probable" }
        : await ProviderArtistIdentityService.resolve(provider.id, normalizeProviderArtist(selected));
    if (resolution.mbid !== artistMbid) {
        console.warn(
            `[RefreshArtistService] Skipping ${provider.name} artist "${selected.name}" (${selected.providerId}) for ${artistName}: ` +
            `provider identity resolved to ${resolution.mbid || resolution.status}, expected ${artistMbid}.`,
        );
        return null;
    }
    await withSqliteWriteGate(() => storeProviderArtistMatch(provider, artistMbid, selected, resolution.status === "verified" ? "verified" : "probable"), "refresh-artist:identity");
    return selected.providerId;
}

/**
 * The pages of an artist on a service, the best first. A name is no proof: Van
 * Morrison was a namesake with two albums. Where MusicBrainz links to another
 * page than the one found by name, the page with most of our albums stays;
 * the links are not always right either. A service that is out of requests has
 * not said that the artist is not there, so then it throws.
 */
export async function resolveProviderArtistIds(
    provider: ArtistPageProvider,
    artistId: string,
    artistMbid: string | null,
): Promise<string[]> {
    if (!artistMbid) {
        return [artistId];
    }

    const accepted = db.prepare(`
        SELECT artist_match.id, CAST(item.provider_id AS TEXT) AS provider_id,
               artist_match.decision_source, artist_match.method
        FROM ProviderItems item
        JOIN ProviderArtistMatches artist_match
          ON artist_match.provider_artist_item_id = item.id
         AND artist_match.match_state = 'accepted'
        JOIN ArtistMetadata canonical_artist
          ON canonical_artist.id = artist_match.artist_id
        WHERE item.provider = ?
          AND item.entity_type = 'artist'
          AND canonical_artist.mbid = ?
        ORDER BY
          CASE artist_match.decision_source WHEN 'manual' THEN 0 ELSE 1 END,
          artist_match.confidence DESC,
          item.updated_at DESC
    `).all(provider.id, artistMbid) as Array<{ id: number; provider_id: string; decision_source: string; method: string }>;
    const acceptedIds = accepted.map((match) => match.provider_id);
    const linkedIds = getLinkedProviderArtistIds(artistMbid, provider.id);

    if (accepted.some((match) => match.method === SETTLED_METHOD)) {
        return acceptedIds;
    }
    const chosenByUser = accepted.some((match) => match.decision_source === "manual");
    if (acceptedIds.length === 0 || chosenByUser || acceptedIds.some((id) => linkedIds.includes(id))) {
        const known = [...new Set([...acceptedIds, ...linkedIds])];
        if (known.length > 0) return known;
    } else if (linkedIds.length === 0) {
        return acceptedIds;
    }

    try {
        if (acceptedIds.length > 0) {
            const inLinked = await countSharedAlbums(provider, linkedIds, artistMbid);
            const inAccepted = await countSharedAlbums(provider, acceptedIds, artistMbid);
            if (inLinked === 0 && inAccepted === 0) return acceptedIds;
            const useLinked = inLinked >= inAccepted;
            await withSqliteWriteGate(() => db.prepare(`
                UPDATE ProviderArtistMatches
                SET match_state = ?, method = ?, updated_at = CURRENT_TIMESTAMP
                WHERE id IN (SELECT value FROM json_each(?))
            `).run(
                useLinked ? "rejected" : "accepted",
                useLinked ? "superseded" : SETTLED_METHOD,
                JSON.stringify(accepted.map((match) => match.id)),
            ), "refresh-artist:identity");
            return useLinked ? linkedIds : acceptedIds;
        }

        const artistName = (db.prepare("SELECT name FROM ArtistMetadata WHERE mbid = ?").pluck().get(artistMbid) as string | undefined)?.trim();
        const found = artistName ? await findArtistByName(provider, artistName, artistMbid) : null;
        return found ? [found] : [];
    } catch (error) {
        if (acceptedIds.length === 0 && (error as { status?: number }).status === 429) throw error;
        console.warn(`[RefreshArtistService] Failed to resolve ${provider.name} artist for ${artistMbid}:`, error);
        return acceptedIds;
    }
}

/**
 * Fetch + store artist biography from streaming providers in
 * `provider_priority` order. First non-empty bio wins. Servarr/MB overview
 * remains the hole-fill fallback when no provider returns text.
 */
export async function refreshArtistBiography(artistId: string, options: RefreshOptions = {}): Promise<void> {
    const existing = db.prepare("SELECT overview, mbid FROM ArtistMetadata WHERE mbid = ? OR id = ?")
        .get(artistId, artistId) as {
            overview?: string | null;
            mbid?: string | null;
        } | undefined;
    const existingBio = String(existing?.overview || "").trim();
    const artistMbid = existing?.mbid || (isMusicBrainzMbid(artistId) ? artistId : null);
    const priority = options.provider
        ? [options.provider, ...streamingProviderManager.getProviderPriority().filter((id) => id !== options.provider)]
        : streamingProviderManager.getProviderPriority();

    const candidates: Array<{ provider: string; providerId: string }> = [];
    for (const providerId of priority) {
        let provider;
        try {
            provider = streamingProviderManager.getStreamingProvider(providerId);
        } catch {
            continue;
        }
        if (typeof provider.getArtistBio !== "function") {
            continue;
        }
        // The refresh asks again and waits for the answer; a biography is not worth that.
        const providerArtistIds = await resolveProviderArtistIds(provider, artistId, artistMbid).catch(() => []);
        for (const providerArtistId of providerArtistIds) {
            candidates.push({ provider: provider.id, providerId: providerArtistId });
        }
    }

    try {
        const editorial = await firstProviderEditorialText({
            kind: "artistBio",
            candidates,
        });

        if (editorial) {
            await withSqliteWriteGate(() => db.prepare(`
                UPDATE ArtistMetadata SET
                    overview = ?,
                    updated_at = CURRENT_TIMESTAMP
                WHERE mbid = ? OR id = ?
            `).run(editorial.text, artistMbid || artistId, artistId), "refresh-artist:biography");
            return;
        }

        if (!existingBio) {
            console.log(`[RefreshArtistService] No provider biography found for ${artistId}`);
        }
    } catch (error) {
        console.warn(`[RefreshArtistService] Failed to fetch bio for ${artistId}:`, error);
    }
}
