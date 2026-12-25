import { Router } from "express";
import {
    mediaCoverProxyUrl,
    resolveMediaCoverProxyUrl,
} from "../services/metadata/media-cover-service.js";
import { catalogProviderRegistry } from "../services/catalog/index.js";
import { servarrMetadata } from "../services/metadata/servarr-metadata.js";
import { runRead } from "../services/database/read-workers.js";
import {
    formatSearchResult,
    SEARCH_TYPES,
    type SearchType,
} from "../services/music/search-query-service.js";
import type {
    SearchResponseContract,
    SearchResultContract,
} from "../contracts/catalog.js";

const router = Router();

function normalizeSearchTypes(input: unknown): SearchType[] {
    const allSearchTypes: SearchType[] = [...SEARCH_TYPES];
    const requestedTypes: SearchType[] = String(input || "all")
        .split(",")
        .map((value) => value.trim().toLowerCase())
        .flatMap<SearchType>((value) => {
            if (!value || value === "all") return allSearchTypes;
            if (value === "artist") return ["artists"];
            if (value === "album") return ["albums"];
            if (value === "track") return ["tracks"];
            if (value === "video") return ["videos"];
            return SEARCH_TYPES.includes(value as SearchType) ? [value as SearchType] : [];
        });

    return requestedTypes.length > 0 ? [...new Set(requestedTypes)] : allSearchTypes;
}

class CatalogSearchUnavailableError extends Error {
    constructor(cause: unknown) {
        super("Catalog search failed", { cause });
    }
}

router.get("/", async (req, res) => {
    try {
        const query = String(req.query.query ?? "").trim();
        const parsedLimit = Number.parseInt(String(req.query.limit ?? ""), 10);
        const limit = Number.isNaN(parsedLimit) ? 20 : Math.min(Math.max(parsedLimit, 1), 200);
        const requestedTypes = normalizeSearchTypes(req.query.type);
        const requestedTypeSet = new Set(requestedTypes);
        const artistParam = String(req.query.artist ?? "").trim();
        const remoteRequested = ["1", "true", "yes", "on"]
            .includes(String(req.query.remote || "").trim().toLowerCase());
        const includeLocalLibrary = !["0", "false", "no", "off"]
            .includes(String(req.query.local || "").trim().toLowerCase());
        if (!query || query.length < 2) {
            return res.status(400).json({ detail: "Query must be at least 2 characters" });
        }

        const results: Record<SearchType, SearchResultContract[]> = {
            artists: [],
            albums: [],
            tracks: [],
            videos: [],
        };

        const addedArtistMbids = new Set<string>();
        const addedAlbumMbids = new Set<string>();
        // Start the remote catalog request and off-thread local SQLite search
        // together so both overlap without blocking the HTTP event loop.
        const remoteSearchPromise = remoteRequested
            && query.length >= 2
            && (requestedTypeSet.has("artists") || requestedTypeSet.has("albums"))
            ? catalogProviderRegistry.getActive().search(query, { limit, artistsOnly: !requestedTypeSet.has("albums") })
            : null;

        const localSearchPromise = includeLocalLibrary
            ? runRead("localSearch", { query, limit, types: requestedTypes, artist: artistParam })
            : null;

        if (localSearchPromise) {
            const local = await localSearchPromise;
            results.artists.push(...local.artists);
            results.albums.push(...local.albums);
            results.tracks.push(...local.tracks);
            results.videos.push(...local.videos);
            for (const mbid of local.addedArtistMbids) addedArtistMbids.add(mbid);
            for (const mbid of local.addedAlbumMbids) addedAlbumMbids.add(mbid);
        }

        // 2. Remote catalog search (Servarr Metadata Server or local MusicBrainz).
        // Results render with whatever artwork the search payload carries; the
        // response never waits on per-artist artwork lookups.
        if (remoteSearchPromise) {
            const remoteItems = await remoteSearchPromise.catch((error: unknown) => {
                throw new CatalogSearchUnavailableError(error);
            });
            const remoteArtists = requestedTypeSet.has("artists") ? (remoteItems.artists || []) : [];
            const remoteReleaseGroups = requestedTypeSet.has("albums") ? (remoteItems.releaseGroups || []) : [];
            const localStatus = await runRead("remoteSearchLocalStatus", {
                artistMbids: remoteArtists.map((artist) => artist.id).filter(Boolean),
                albumMbids: remoteReleaseGroups.map((releaseGroup) => releaseGroup.mbid).filter(Boolean),
            });
            const localArtistsByMbid = new Map(localStatus.artists.map((row) => [row.mbid, row]));
            const localAlbumsByMbid = new Map(localStatus.albums.map((row) => [row.mbid, row]));

            for (const artist of remoteArtists) {
                const mbid = artist.id;
                if (!mbid || addedArtistMbids.has(mbid)) continue;
                const localArtist = localArtistsByMbid.get(mbid);
                const imageId = [
                    localArtist?.picture,
                    localArtist?.cover_image_url,
                    servarrMetadata.getArtistImageUrl(artist),
                ].map((val) => {
                    const text = val == null ? "" : String(val).trim();
                    if (!text) return null;
                    const resolved = resolveMediaCoverProxyUrl(text);
                    if (resolved) return resolved;
                    return /^\/media-cover-proxy\//i.test(text) ? null : text;
                }).find(Boolean);
                const releaseGroupCount = Array.isArray(artist.Albums) ? artist.Albums.length : 0;
                const details = [
                    String(artist.disambiguation || "").trim() || String(artist.type || "").trim(),
                    releaseGroupCount > 0 ? `${releaseGroupCount} ${releaseGroupCount === 1 ? "album" : "albums"}` : null,
                ].filter(Boolean).join(" · ");

                results.artists.push(formatSearchResult({
                    id: mbid,
                    name: artist.artistname,
                    picture: mediaCoverProxyUrl(imageId) || imageId || null,
                    monitored: localArtist?.monitored ?? false,
                    in_library: localArtist?.in_library ?? false,
                    subtitle: details || null,
                }, "artist"));
                addedArtistMbids.add(mbid);
            }
            for (const releaseGroup of remoteReleaseGroups) {
                const mbid = releaseGroup.mbid;
                if (!mbid || addedAlbumMbids.has(mbid)) continue;
                const localAlbum = localAlbumsByMbid.get(mbid);
                const imageId = servarrMetadata.getAlbumImageUrl({
                    Id: releaseGroup.mbid,
                    Title: releaseGroup.title,
                    ReleaseDate: releaseGroup.releaseDate || undefined,
                    Disambiguation: releaseGroup.disambiguation || undefined,
                    Images: releaseGroup.images || [],
                });

                results.albums.push(formatSearchResult({
                    id: mbid,
                    name: releaseGroup.title,
                    cover_id: mediaCoverProxyUrl(imageId) || imageId || null,
                    artist_name: releaseGroup.artistName || null,
                    release_date: releaseGroup.releaseDate || null,
                    monitored: Boolean(localAlbum?.monitored),
                    in_library: Boolean(localAlbum),
                }, "album"));
                addedAlbumMbids.add(mbid);
            }
        }

        // Limit each category
        results.artists = results.artists.slice(0, limit);
        results.albums = results.albums.slice(0, limit);
        results.tracks = results.tracks.slice(0, limit);
        results.videos = results.videos.slice(0, limit);

        const payload: SearchResponseContract = {
            success: true,
            results,
        };
        res.json(payload);
    } catch (error: any) {
        if (error instanceof CatalogSearchUnavailableError) {
            console.warn("[search] Catalog search failed:", error.cause);
            return res.status(503).json({ detail: "The music catalog is unavailable" });
        }
        console.error("[search] Error:", error);
        res.status(500).json({ detail: "Search request failed" });
    }
});

export default router;
